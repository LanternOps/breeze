/**
 * The resolution note in the customer portal, on REAL RLS (the portal's own
 * breeze_app context, through the mounted portal routes), with the notes written
 * by the real services; and the migration that adds
 * tickets.resolution_note_portal_visible without a backfill.
 */
import './setup';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, describe, expect, it } from 'vitest';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { portalUsers } from '../../db/schema';
import { portalRoutes } from '../../routes/portal';
import { uniqueInternalNumber } from '../../services/inboundEmail/fixtureNumbering';
import { hashPassword } from '../../services/password';
import { mergeTickets } from '../../services/ticketMerge';
import { changeTicketStatus, type ChangeStatusOptions, type ChangeStatusTarget } from '../../services/ticketService';
import { createOrganization, createPartner, createUser } from './db-utils';
import { getTestDb } from './setup';

const RUN = !!process.env.DATABASE_URL;
const runDb = it.runIf(RUN);
const T = 60_000;
const PASSWORD = 'PortalPass123!';
const NOTE = 'Replaced the fuser.\n\n<script>alert(1)</script>';
const one = async <R>(q: ReturnType<typeof sql>): Promise<R> => ((await getTestDb().execute(q)) as unknown as R[])[0]!;

const app = new Hono();
app.route('/portal', portalRoutes);

async function requester(orgId: string) {
  const email = `portal-note-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const [u] = await getTestDb().insert(portalUsers)
    .values({ browserAccess: 'granted', orgId, email, name: 'Customer', passwordHash: await hashPassword(PASSWORD), status: 'active' })
    .returning();
  const res = await app.request('/portal/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD, orgId }),
  });
  expect(res.status).toBe(200);
  return { id: u!.id, token: (await res.json()).accessToken as string };
}

async function seed() {
  const partner = await createPartner({ name: 'PortalNote-Partner' });
  const org = await createOrganization({ partnerId: partner.id, name: 'PortalNote-Org' });
  const staff = await createUser({ partnerId: partner.id });
  const customer = await requester(org.id);
  const ctx: DbAccessContext = {
    scope: 'partner', orgId: null, accessibleOrgIds: [org.id], accessiblePartnerIds: [partner.id],
    currentPartnerId: partner.id, userId: staff.id,
  };
  const actor = { kind: 'user' as const, userId: staff.id, name: 'Tess Tech' };
  const ticket = async () => (await one<{ id: string }>(sql`
    INSERT INTO tickets (org_id, partner_id, subject, description, source, priority, status, ticket_number, internal_number, submitted_by)
    VALUES (${org.id}::uuid, ${partner.id}::uuid, 'Printer jams', 'Every page', 'portal', 'normal', 'open',
            ${`PN${crypto.randomUUID().slice(0, 8).toUpperCase()}`}, ${uniqueInternalNumber()}, ${customer.id}::uuid)
    RETURNING id`)).id;
  const status = (id: string, target: ChangeStatusTarget, opts: ChangeStatusOptions = {}) =>
    withDbAccessContext(ctx, () => changeTicketStatus(id, target, opts, actor));
  const read = async (id: string, token = customer.token) => {
    const res = await app.request(`/portal/tickets/${id}`, { headers: { Authorization: `Bearer ${token}` } });
    return { status: res.status, body: await res.json() };
  };
  const note = async (id: string) => {
    const r = await read(id);
    expect(r.status).toBe(200);
    return r.body.ticket.resolutionNote as string | null;
  };
  const stored = (id: string) => one<{ note: string | null; visible: boolean }>(
    sql`SELECT resolution_note AS note, resolution_note_portal_visible AS visible FROM tickets WHERE id = ${id}::uuid`);
  return { partner, org, staff, customer, ctx, actor, ticket, status, read, note, stored };
}

describe('the resolution note in the customer portal (real RLS)', () => {
  runDb('a note written before the upgrade never appears, resolved or closed later', async () => {
    const s = await seed();
    const id = await s.ticket();
    // The row as the migration leaves it: a note, the flag at its default.
    await getTestDb().execute(sql`UPDATE tickets SET status = 'resolved', resolution_note = 'Old internal wording' WHERE id = ${id}::uuid`);
    expect(await s.note(id)).toBeNull();
    await s.status(id, { status: 'closed' });
    const { body } = await s.read(id);
    expect(body.ticket.status).toBe('closed');
    expect(JSON.stringify(body)).not.toContain('Old internal wording');
  }, T);

  runDb('resolve, reopen, close directly, reopen, resolve again: only the current resolution shows', async () => {
    const s = await seed();
    const id = await s.ticket();
    expect(await s.note(id)).toBeNull();
    await s.status(id, { status: 'resolved' }, { resolutionNote: NOTE });
    expect(await s.note(id)).toBe(NOTE);
    await s.status(id, { status: 'closed' });
    expect(await s.note(id)).toBe(NOTE);
    await s.status(id, { status: 'open' });
    expect(await s.note(id)).toBeNull();
    await s.status(id, { status: 'closed' });
    expect(await s.note(id)).toBeNull();
    // Staff still have it.
    expect(await s.stored(id)).toEqual({ note: NOTE, visible: false });
    await s.status(id, { status: 'open' });
    await s.status(id, { status: 'resolved' }, { resolutionNote: 'Replaced the whole printer.' });
    expect(await s.note(id)).toBe('Replaced the whole printer.');
  }, T);

  runDb('changing the note of a resolved ticket shows the new note; emptying it shows none', async () => {
    const s = await seed();
    const id = await s.ticket();
    await getTestDb().execute(sql`UPDATE tickets SET status = 'resolved', resolution_note = 'Old wording' WHERE id = ${id}::uuid`);
    const draft = async (content: string) => (await one<{ id: string }>(sql`
      INSERT INTO ticket_drafts (org_id, ticket_id, kind, content, state)
      VALUES (${s.org.id}::uuid, ${id}::uuid, 'resolution_note', ${content}, 'active') RETURNING id`)).id;
    await s.status(id, { status: 'resolved' }, { aiDraftId: await draft('Draft'), resolutionNote: 'New wording' });
    expect(await s.note(id)).toBe('New wording');
    await s.status(id, { status: 'resolved' }, { aiDraftId: await draft('  ') });
    expect(await s.stored(id)).toEqual({ note: '  ', visible: false });
    expect(await s.note(id)).toBeNull();
  }, T);

  runDb('a staff-only note is stored and not shown', async () => {
    const s = await seed();
    const id = await s.ticket();
    await s.status(id, { status: 'resolved' }, { resolutionNote: NOTE, resolutionNoteStaffOnly: true });
    expect(await s.stored(id)).toEqual({ note: NOTE, visible: false });
    expect(await s.note(id)).toBeNull();
  }, T);

  runDb('a merged ticket answers the merged payload only, its flag cleared; the survivor shows its own note', async () => {
    const s = await seed();
    const [source, survivor] = [await s.ticket(), await s.ticket()];
    await s.status(source, { status: 'resolved' }, { resolutionNote: 'Note of the duplicate' });
    await s.status(survivor, { status: 'resolved' }, { resolutionNote: 'Note of the survivor' });
    await getTestDb().execute(sql`UPDATE tickets SET status = 'open' WHERE id = ${source}::uuid`);
    await withDbAccessContext(s.ctx, () => mergeTickets({ sourceTicketId: source, intoTicketId: survivor, notifyRequester: false }, s.actor));
    expect((await s.stored(source)).visible).toBe(false);
    const { body } = await s.read(source);
    expect(Object.keys(body).sort()).toEqual(['merged', 'mergedAt', 'mergedInto']);
    expect(await s.note(survivor)).toBe('Note of the survivor');
  }, T);

  runDb('a requester whose ticket was merged in reads the survivor\'s visible note, never a hidden one', async () => {
    const s = await seed();
    const [source, survivor] = [await s.ticket(), await s.ticket()];
    const second = await requester(s.org.id);
    await getTestDb().execute(sql`UPDATE tickets SET submitted_by = ${second.id}::uuid WHERE id = ${source}::uuid`);
    await withDbAccessContext(s.ctx, () => mergeTickets({ sourceTicketId: source, intoTicketId: survivor, notifyRequester: false }, s.actor));
    await s.status(survivor, { status: 'resolved' }, { resolutionNote: NOTE });
    expect((await s.read(survivor, second.token)).body.ticket.resolutionNote).toBe(NOTE);
    await getTestDb().execute(sql`UPDATE tickets SET resolution_note_portal_visible = false WHERE id = ${survivor}::uuid`);
    expect((await s.read(survivor, second.token)).body.ticket.resolutionNote).toBeNull();
  }, T);

  runDb('a colleague and another organization cannot read the ticket, the list carries no note, the detail keys are exact', async () => {
    const s = await seed();
    const id = await s.ticket();
    await s.status(id, { status: 'resolved' }, { resolutionNote: NOTE });
    const other = await createOrganization({ partnerId: s.partner.id, name: 'PortalNote-Other' });
    for (const orgId of [s.org.id, other.id]) {
      const r = await s.read(id, (await requester(orgId)).token);
      expect(r.status).toBe(404);
      expect(JSON.stringify(r.body)).not.toContain('fuser');
    }
    const list = await app.request('/portal/tickets', { headers: { Authorization: `Bearer ${s.customer.token}` } });
    const listed = await list.json();
    expect(listed.data.map((t: { id: string }) => t.id)).toEqual([id]);
    expect(JSON.stringify(listed)).not.toMatch(/fuser|resolutionNote/i);
    expect(Object.keys((await s.read(id)).body.ticket).sort()).toEqual([
      'comments', 'createdAt', 'description', 'id', 'priority', 'resolutionNote', 'sla', 'startedBy',
      'status', 'statusName', 'subject', 'ticketNumber', 'ticketType', 'updatedAt',
    ]);
  }, T);
});

describe.skipIf(!RUN)('2027-03-03-100000-ticket-resolution-note-portal.sql', () => {
  const migration = readFileSync(join(__dirname, '../../../migrations/2027-03-03-100000-ticket-resolution-note-portal.sql'), 'utf8');
  const admin = postgres(process.env.DATABASE_URL ?? '', { max: 1, onnotice: () => {} });
  afterAll(async () => { await admin.end({ timeout: 5 }); });
  class Rollback extends Error {}

  // Rolled back: it drops the column to recreate the shape before the upgrade.
  it('leaves a note that existed before it hidden, and a replay keeps a later true', async () => {
    const s = await seed();
    const id = await s.ticket();
    const seen: unknown[] = [];
    await admin.begin(async (tx) => {
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      await tx`ALTER TABLE tickets DROP COLUMN resolution_note_portal_visible`;
      await tx`UPDATE tickets SET status = 'resolved', resolution_note = 'Old' WHERE id = ${id}`;
      const flag = async () => seen.push((await tx`SELECT resolution_note_portal_visible AS v FROM tickets WHERE id = ${id}`)[0]!.v);
      await tx.unsafe(migration);
      await flag();
      await tx`UPDATE tickets SET resolution_note_portal_visible = true WHERE id = ${id}`;
      await tx.unsafe(migration);
      await flag();
      throw new Rollback();
    }).catch((err) => { if (!(err instanceof Rollback)) throw err; });
    expect(seen).toEqual([false, true]);
    const [col] = await admin`
      SELECT data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'tickets' AND column_name = 'resolution_note_portal_visible'`;
    expect(col).toEqual({ data_type: 'boolean', is_nullable: 'NO', column_default: 'false' });
  }, T);
});
