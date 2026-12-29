/**
 * AI-run helpdesk loop W03 (#4176, sub-issue #12386): the device-link and
 * requester provenance columns on real Postgres.
 *
 * The trigger `breeze_tickets_link_provenance` is exercised as `breeze_app`
 * through RLS (an org-scoped request context), and the backfill is replayed
 * against legacy rows seeded with triggers off.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { contacts, portalUsers, ticketComments, tickets } from '../../db/schema';
import { buildDbAccessContext } from '../../middleware/auth';
import { createTicket, moveTicketOrg, updateTicketFields, type TicketActor } from '../../services/ticketService';
import { mergeTickets } from '../../services/ticketMerge';
import { TicketMergedError } from '../../services/ticketMerge/errors';
import { confirmTicketDevice } from '../../services/ticketDeviceConfirm';
import { isTrustedDeviceLink } from '@breeze/shared';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { replayMigration } from './replayMigration';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type TicketInsert = typeof tickets.$inferInsert;
type TicketSet = Partial<TicketInsert>;

export async function provenanceFixture() {
  const partner = (await createPartner())!;
  const org = (await createOrganization({ partnerId: partner.id }))!;
  const site = (await createSite({ orgId: org.id }))!;
  const d1 = await createDevice({ orgId: org.id, siteId: site.id });
  const d2 = await createDevice({ orgId: org.id, siteId: site.id });
  const u1 = (await createUser({ partnerId: partner.id, email: `lp-u1-${randomUUID()}@example.com` }))!;
  const u2 = (await createUser({ partnerId: partner.id, email: `lp-u2-${randomUUID()}@example.com` }))!;
  return { partner, org, site, d1: d1.id, d2: d2.id, u1: u1.id, u2: u2.id };
}
type Fixture = Awaited<ReturnType<typeof provenanceFixture>>;

async function insertTicket(f: Fixture, values: Partial<TicketInsert> = {}) {
  const [row] = await withSystemDbAccessContext(() =>
    db.insert(tickets).values({
      orgId: f.org.id,
      partnerId: f.partner.id,
      ticketNumber: `LP-${randomUUID().slice(0, 12)}`,
      subject: 'Provenance',
      source: 'manual',
      ...values,
    } as TicketInsert).returning());
  return row!;
}

/** An UPDATE as breeze_app under an org-scoped request context (RLS enforced). */
async function updateTicket(f: Fixture, id: string, set: TicketSet) {
  const ctx = buildDbAccessContext({ scope: 'organization', orgId: f.org.id, accessibleOrgIds: [f.org.id], partnerId: f.partner.id, userId: f.u1 });
  const [row] = await withDbAccessContext(ctx, () => db.update(tickets).set(set).where(eq(tickets.id, id)).returning());
  return row!;
}

async function readTicket(id: string) {
  const [row] = await withSystemDbAccessContext(() => db.select().from(tickets).where(eq(tickets.id, id)));
  return row!;
}

function pgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code ?? e?.cause?.code;
}

async function expectPgCode(p: Promise<unknown>, code: string) {
  let caught: unknown;
  try { await p; } catch (err) { caught = err; }
  expect(caught, 'expected the write to be refused').toBeDefined();
  expect(pgCode(caught)).toBe(code);
}

const stamps = (t: Awaited<ReturnType<typeof readTicket>>) => ({
  source: t.deviceLinkSource,
  by: t.deviceLinkConfirmedBy,
  at: t.deviceLinkConfirmedAt === null ? null : 'set',
});

describe('breeze_tickets_link_provenance trigger', () => {
  runDb('insert: a device with no source stamps unknown; no device clears every stamp; no verification stamps none', async () => {
    const f = await provenanceFixture();
    const withDevice = await insertTicket(f, { deviceId: f.d1 });
    expect(withDevice.deviceLinkSource).toBe('unknown');
    expect(withDevice.requesterVerification).toBe('none');

    const noDevice = await insertTicket(f, { deviceLinkSource: 'technician', deviceLinkConfirmedBy: f.u1, deviceLinkConfirmedAt: new Date() });
    expect(stamps(noDevice)).toEqual({ source: null, by: null, at: null });
  });

  runDb('changing device_id without restamping drops the confirmation and downgrades technician to unknown', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'technician', deviceLinkConfirmedBy: f.u1, deviceLinkConfirmedAt: new Date('2027-01-01T00:00:00Z') });
    await updateTicket(f, t.id, { deviceId: f.d2 });
    expect(stamps(await readTicket(t.id))).toEqual({ source: 'unknown', by: null, at: null });
  });

  runDb('replacing the device on an Assist ticket clears the Assist trust', async () => {
    const f = await provenanceFixture();
    const ticket = await insertTicket(f, { source: 'assist', deviceId: f.d1, deviceLinkSource: 'assist' });
    expect(isTrustedDeviceLink(ticket)).toBe(true);
    expect(ticket.requesterVerification).toBe('none');

    const moved = await updateTicket(f, ticket.id, { deviceId: f.d2 });
    expect(stamps(moved)).toEqual({ source: 'unknown', by: null, at: null });
    expect(isTrustedDeviceLink(moved)).toBe(false);
  });

  runDb('an alert link moved to another device by an unstamped write becomes unknown', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { source: 'alert', deviceId: f.d1, deviceLinkSource: 'alert' });
    await updateTicket(f, t.id, { deviceId: f.d2 });
    expect(stamps(await readTicket(t.id))).toEqual({ source: 'unknown', by: null, at: null });
  });

  runDb('a trusted source written without a re-attestation does not stick (device change or insert)', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'ai' });
    await updateTicket(f, t.id, { deviceId: f.d2, deviceLinkSource: 'technician' });
    expect(stamps(await readTicket(t.id))).toEqual({ source: 'unknown', by: null, at: null });
    await updateTicket(f, t.id, { deviceId: f.d1, deviceLinkSource: 'alert' });
    expect(stamps(await readTicket(t.id))).toEqual({ source: 'unknown', by: null, at: null });
    const inserted = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'technician' });
    expect(stamps(inserted)).toEqual({ source: 'unknown', by: null, at: null });
  });

  runDb('an ai write that stamps its own source keeps ai and loses the old confirmation', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'technician', deviceLinkConfirmedBy: f.u1, deviceLinkConfirmedAt: new Date() });
    await updateTicket(f, t.id, { deviceId: f.d2, deviceLinkSource: 'ai' });
    expect(stamps(await readTicket(t.id))).toEqual({ source: 'ai', by: null, at: null });
  });

  runDb('an ai write that keeps the old confirmation columns untouched still loses them', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'ai' });
    await updateTicket(f, t.id, { deviceLinkConfirmedBy: f.u1, deviceLinkConfirmedAt: new Date() });
    await updateTicket(f, t.id, { deviceId: f.d2, deviceLinkSource: 'ai' });
    expect(stamps(await readTicket(t.id))).toEqual({ source: 'ai', by: null, at: null });
  });

  runDb('a technician re-attesting a new device keeps technician and the new confirmation', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'technician', deviceLinkConfirmedBy: f.u1, deviceLinkConfirmedAt: new Date('2027-01-01T00:00:00Z') });
    const t1 = new Date('2027-01-02T00:00:00Z');
    await updateTicket(f, t.id, { deviceId: f.d2, deviceLinkSource: 'technician', deviceLinkConfirmedBy: f.u2, deviceLinkConfirmedAt: t1 });
    const after = await readTicket(t.id);
    expect(after.deviceLinkSource).toBe('technician');
    expect(after.deviceLinkConfirmedBy).toBe(f.u2);
    expect(after.deviceLinkConfirmedAt?.toISOString()).toBe(t1.toISOString());
  });

  runDb('clearing the device clears every stamp (device-deletion detach statement)', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'technician', deviceLinkConfirmedBy: f.u1, deviceLinkConfirmedAt: new Date() });
    // The detach statement services/deviceDeletion issues: device_id only.
    await withSystemDbAccessContext(() => db.execute(sql`UPDATE tickets SET device_id = NULL WHERE device_id = ${f.d1}`));
    expect(stamps(await readTicket(t.id))).toEqual({ source: null, by: null, at: null });
  });

  runDb('changing the source without changing the device is refused with 23514; confirming alone is allowed', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'ai' });
    await expectPgCode(updateTicket(f, t.id, { deviceLinkSource: 'technician' }), '23514');
    await updateTicket(f, t.id, { deviceLinkConfirmedBy: f.u1, deviceLinkConfirmedAt: new Date() });
    const after = await readTicket(t.id);
    expect(after.deviceLinkSource).toBe('ai');
    expect(after.deviceLinkConfirmedBy).toBe(f.u1);
  });

  runDb('a confirmation without a time is refused with 23514', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'ai' });
    await expectPgCode(updateTicket(f, t.id, { deviceLinkConfirmedBy: f.u1 }), '23514');
  });

  runDb('a value outside the lists is refused with 23514', async () => {
    const f = await provenanceFixture();
    await expectPgCode(insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'Technician' as never }), '23514');
    await expectPgCode(insertTicket(f, { requesterVerification: 'verified' as never }), '23514');
  });

  runDb('setting matched_contact or portal_user on UPDATE is refused with 23514', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, {});
    expect(t.requesterVerification).toBe('none');
    await expectPgCode(updateTicket(f, t.id, { requesterVerification: 'matched_contact' }), '23514');
    await expectPgCode(updateTicket(f, t.id, { requesterVerification: 'portal_user' }), '23514');
    // An unverified value may be stamped.
    await updateTicket(f, t.id, { requesterVerification: 'staff_selected' });
    expect((await readTicket(t.id)).requesterVerification).toBe('staff_selected');
  });

  runDb('a requester edit that does not restamp demotes matched_contact to none; a name-only edit keeps it', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { submitterEmail: 'a@example.com', submitterName: 'A', requesterVerification: 'matched_contact' });
    await updateTicket(f, t.id, { submitterName: 'A. Person' });
    expect((await readTicket(t.id)).requesterVerification).toBe('matched_contact');
    await updateTicket(f, t.id, { submitterEmail: 'b@example.com' });
    expect((await readTicket(t.id)).requesterVerification).toBe('none');
  });

  runDb('a requester edit that restamps staff_selected keeps staff_selected', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { submitterEmail: 'a@example.com', requesterVerification: 'created_contact' });
    await updateTicket(f, t.id, { submitterEmail: 'b@example.com', requesterVerification: 'staff_selected' });
    expect((await readTicket(t.id)).requesterVerification).toBe('staff_selected');
  });

  runDb('deleting the requester contact demotes matched_contact to none (FK SET NULL fires the trigger)', async () => {
    const f = await provenanceFixture();
    const [c] = await withSystemDbAccessContext(() =>
      db.insert(contacts).values({ orgId: f.org.id, email: `lp-${randomUUID()}@example.com`, createdVia: 'staff' }).returning());
    const t = await insertTicket(f, { requesterContactId: c!.id, requesterVerification: 'matched_contact' });
    await withSystemDbAccessContext(() => db.delete(contacts).where(eq(contacts.id, c!.id)));
    const after = await readTicket(t.id);
    expect(after.requesterContactId).toBeNull();
    expect(after.requesterVerification).toBe('none');
  });

  runDb('the device org-move statement nulling requester_contact_id demotes portal_user to none', async () => {
    const f = await provenanceFixture();
    const [c] = await withSystemDbAccessContext(() =>
      db.insert(contacts).values({ orgId: f.org.id, email: `lp-${randomUUID()}@example.com`, createdVia: 'portal' }).returning());
    const [pu] = await getTestDb().insert(portalUsers).values({
      orgId: f.org.id, email: `lp-pu-${randomUUID()}@example.com`, authMethod: 'password', browserAccess: 'granted', contactId: c!.id,
    } as never).returning({ id: portalUsers.id });
    const t = await insertTicket(f, { submittedBy: pu!.id, requesterContactId: c!.id, requesterVerification: 'portal_user', deviceId: f.d1 });
    // The statement moveDeviceOrgInTransaction issues (requester detach).
    await withSystemDbAccessContext(() => db.execute(sql`
      UPDATE tickets SET requester_contact_id = NULL
       WHERE device_id = ${f.d1} AND requester_contact_id IS NOT NULL`));
    expect((await readTicket(t.id)).requesterVerification).toBe('none');
  });

  runDb('deleting the confirming user leaves an unconfirmed, untrusted link', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'ai' });
    await updateTicket(f, t.id, { deviceLinkConfirmedBy: f.u2, deviceLinkConfirmedAt: new Date() });
    await getTestDb().execute(sql`DELETE FROM users WHERE id = ${f.u2}`);
    const after = await readTicket(t.id);
    expect(after.deviceLinkConfirmedBy).toBeNull();
    expect(after.deviceLinkConfirmedAt).not.toBeNull();
    expect(after.deviceLinkSource).toBe('ai');
  });
});

describe('contact origin columns', () => {
  runDb('created_via defaults to unknown and refuses a value outside the list with 23514', async () => {
    const f = await provenanceFixture();
    const [c] = await withSystemDbAccessContext(() =>
      db.insert(contacts).values({ orgId: f.org.id, email: `co-${randomUUID()}@example.com` }).returning());
    expect(c!.createdVia).toBe('unknown');
    await expectPgCode(withSystemDbAccessContext(() =>
      db.insert(contacts).values({ orgId: f.org.id, email: `co-${randomUUID()}@example.com`, createdVia: 'robot' as never })), '23514');
  });

  runDb('a confirmation without a time is refused; deleting the confirming user leaves the contact unconfirmed', async () => {
    const f = await provenanceFixture();
    await expectPgCode(withSystemDbAccessContext(() =>
      db.insert(contacts).values({ orgId: f.org.id, email: `co-${randomUUID()}@example.com`, requesterConfirmedBy: f.u1 })), '23514');
    const [c] = await withSystemDbAccessContext(() =>
      db.insert(contacts).values({ orgId: f.org.id, email: `co-${randomUUID()}@example.com`, createdVia: 'email', requesterConfirmedBy: f.u2, requesterConfirmedAt: new Date() }).returning());
    await getTestDb().execute(sql`DELETE FROM users WHERE id = ${f.u2}`);
    const [after] = await withSystemDbAccessContext(() => db.select().from(contacts).where(eq(contacts.id, c!.id)));
    expect(after!.requesterConfirmedBy).toBeNull();
  });
});

describe('ticket link provenance backfill', () => {
  /** Legacy rows: inserted with every trigger (and FK check) off, as rows written before W03. */
  async function legacy<T>(fn: (tx: ReturnType<typeof getTestDb>) => Promise<T>): Promise<T> {
    return getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      return fn(tx as unknown as ReturnType<typeof getTestDb>);
    });
  }

  runDb('the migration replays cleanly and backfills alert/unknown on tickets', async () => {
    const f = await provenanceFixture();
    const base = { orgId: f.org.id, partnerId: f.partner.id, subject: 'legacy' };
    const ids = await legacy(async (tx) => {
      const mk = async (v: Record<string, unknown>) => {
        const [r] = await tx.insert(tickets).values({ ...base, ticketNumber: `LG-${randomUUID().slice(0, 12)}`, ...v } as TicketInsert).returning({ id: tickets.id });
        await tx.execute(sql`UPDATE tickets SET device_link_source = NULL, requester_verification = NULL WHERE id = ${r!.id}`);
        return r!.id;
      };
      const alertClean = await mk({ source: 'alert', deviceId: f.d1, fieldProvenance: {} });
      const alertTouched = await mk({ source: 'alert', deviceId: f.d1, fieldProvenance: { deviceId: 'user' } });
      const alertSurvivor = await mk({ source: 'alert', deviceId: f.d1, fieldProvenance: {} });
      await mk({ source: 'alert', deviceId: null, mergedIntoTicketId: alertSurvivor, mergedAt: new Date() });
      const manual = await mk({ source: 'manual', deviceId: f.d2 });
      const noDevice = await mk({ source: 'alert', deviceId: null });
      return { alertClean, alertTouched, alertSurvivor, manual, noDevice };
    });

    await replayMigration('2027-02-08-100300-ticket-link-provenance.sql');
    await replayMigration('2027-02-08-100310-ticket-link-provenance-backfill.sql');
    await replayMigration('2027-02-08-100320-ticket-link-provenance-validate.sql');
    // A second pass is a no-op.
    await replayMigration('2027-02-08-100310-ticket-link-provenance-backfill.sql');

    expect((await readTicket(ids.alertClean)).deviceLinkSource).toBe('alert');
    expect((await readTicket(ids.alertTouched)).deviceLinkSource).toBe('unknown');
    expect((await readTicket(ids.alertSurvivor)).deviceLinkSource).toBe('unknown');
    expect((await readTicket(ids.manual)).deviceLinkSource).toBe('unknown');
    expect((await readTicket(ids.noDevice)).deviceLinkSource).toBeNull();
    for (const id of Object.values(ids)) {
      expect((await readTicket(id)).requesterVerification).toBeNull();
      expect((await readTicket(id)).deviceLinkConfirmedBy).toBeNull();
    }
  });

  runDb('the backfill derives import, staff, email, ai and portal from existing signals and leaves the rest unknown', async () => {
    const f = await provenanceFixture();
    const t0 = new Date('2027-01-10T10:00:00Z');
    const mkContact = async (v: Record<string, unknown> = {}) => {
      const [c] = await getTestDb().insert(contacts).values({ orgId: f.org.id, email: `bf-${randomUUID()}@example.com`, createdAt: t0, ...v } as never).returning({ id: contacts.id });
      return c!.id;
    };
    const dest = async (contactId: string, source: string, setAt: Date) => {
      await getTestDb().execute(sql`
        INSERT INTO caller_verification_destinations (org_id, contact_id, kind, value_hash, value_redacted, set_at, source)
        VALUES (${f.org.id}, ${contactId}, 'email', ${'a'.repeat(64)}, 'b***@example.com', ${setAt.toISOString()}::timestamptz, ${source}::caller_verification_destination_source)`);
    };
    const imported = await mkContact();
    await getTestDb().execute(sql`INSERT INTO contact_external_links (contact_id, org_id, system, external_id) VALUES (${imported}, ${f.org.id}, 'connectwise', 'ext-1')`);
    const viaTech = await mkContact(); await dest(viaTech, 'technician', t0);
    const viaEmail = await mkContact(); await dest(viaEmail, 'inbound_email', new Date(t0.getTime() + 20_000));
    const viaAi = await mkContact(); await dest(viaAi, 'ai_tool', t0);
    const viaPortal = await mkContact(); await dest(viaPortal, 'portal_self_service', t0);
    // A destination set long after creation says nothing about the origin.
    const lateDest = await mkContact(); await dest(lateDest, 'technician', new Date(t0.getTime() + 3_600_000));
    const siteRole = await mkContact({ roles: ['site'] });
    const createdBy = await mkContact({ createdBy: f.u1 });
    const nothing = await mkContact();
    const alreadyStamped = await mkContact({ createdVia: 'email', createdBy: f.u1 });

    await replayMigration('2027-02-08-100310-ticket-link-provenance-backfill.sql');

    const viaOf = async (id: string) => (await getTestDb().select({ v: contacts.createdVia }).from(contacts).where(eq(contacts.id, id)))[0]!.v;
    expect(await viaOf(imported)).toBe('import');
    expect(await viaOf(viaTech)).toBe('staff');
    expect(await viaOf(viaEmail)).toBe('email');
    expect(await viaOf(viaAi)).toBe('ai');
    expect(await viaOf(viaPortal)).toBe('portal');
    expect(await viaOf(lateDest)).toBe('unknown');
    expect(await viaOf(siteRole)).toBe('staff');
    expect(await viaOf(createdBy)).toBe('staff');
    expect(await viaOf(nothing)).toBe('unknown');
    expect(await viaOf(alreadyStamped)).toBe('email');
  });
});

describe('writers stamp the device link and requester', () => {
  const userActor = (f: Fixture): TicketActor => ({ kind: 'user', userId: f.u1, name: 'Tess Tech' });
  type CreateInput = Parameters<typeof createTicket>[0];
  const create = (f: Fixture, input: Partial<CreateInput>, actor: TicketActor = userActor(f)) =>
    withSystemDbAccessContext(() => createTicket({ orgId: f.org.id, subject: 'Writer', source: 'manual', ...input } as CreateInput, actor));

  runDb('a staff create from an interactive session (technician): confirmed by that user', async () => {
    const f = await provenanceFixture();
    const t = await create(f, { deviceId: f.d1, deviceLinkSource: 'technician' });
    const row = await readTicket(t.id);
    expect(row.deviceLinkSource).toBe('technician');
    expect(row.deviceLinkConfirmedBy).toBe(f.u1);
    expect(row.deviceLinkConfirmedAt).not.toBeNull();
  });

  runDb('a staff create through an API key (api): unconfirmed', async () => {
    const f = await provenanceFixture();
    const t = await create(f, { deviceId: f.d1, deviceLinkSource: 'api' });
    expect(stamps(await readTicket(t.id))).toEqual({ source: 'api', by: null, at: null });
  });

  runDb('a create from a Wisp chat carries ai even though the actor is a user', async () => {
    const f = await provenanceFixture();
    const t = await create(f, { source: 'ai', deviceId: f.d1, deviceLinkSource: 'ai' });
    expect(stamps(await readTicket(t.id))).toEqual({ source: 'ai', by: null, at: null });
  });

  runDb('an alert create stamps alert', async () => {
    const f = await provenanceFixture();
    const t = await create(f, { source: 'alert', deviceId: f.d1, deviceLinkSource: 'alert' }, { kind: 'system', source: 'alert' } as never);
    expect(stamps(await readTicket(t.id))).toEqual({ source: 'alert', by: null, at: null });
  });

  runDb('createTicket with a deviceId and no source stamps unknown', async () => {
    const f = await provenanceFixture();
    const t = await create(f, { deviceId: f.d1 });
    expect(stamps(await readTicket(t.id))).toEqual({ source: 'unknown', by: null, at: null });
  });

  runDb('a portal create stamps portal_user', async () => {
    const f = await provenanceFixture();
    const [pu] = await getTestDb().insert(portalUsers).values({
      orgId: f.org.id, email: `wr-pu-${randomUUID()}@example.com`, authMethod: 'password', browserAccess: 'granted',
    } as never).returning({ id: portalUsers.id });
    const t = await create(f, { source: 'portal', submittedBy: pu!.id, requesterVerification: 'portal_user' },
      { kind: 'portal_user', portalUserId: pu!.id });
    expect((await readTicket(t.id)).requesterVerification).toBe('portal_user');
  });

  runDb('a staff create naming a requester contact stamps staff_selected; none named stamps none; a machine actor stamps none', async () => {
    const f = await provenanceFixture();
    const [c] = await withSystemDbAccessContext(() =>
      db.insert(contacts).values({ orgId: f.org.id, email: `wr-${randomUUID()}@example.com`, createdVia: 'staff' }).returning());
    const named = await create(f, { requesterContactId: c!.id });
    expect((await readTicket(named.id)).requesterVerification).toBe('staff_selected');
    const unnamed = await create(f, {});
    expect((await readTicket(unnamed.id)).requesterVerification).toBe('none');
    const machine = await create(f, { requesterContactId: c!.id, source: 'api' },
      { kind: 'service_principal', principalId: randomUUID(), keyId: null, name: 'svc' });
    expect((await readTicket(machine.id)).requesterVerification).toBe('none');
  });
});

describe('device updates', () => {
  const userActor = (f: Fixture): TicketActor => ({ kind: 'user', userId: f.u1, name: 'Tess Tech' });
  type Fields = Parameters<typeof updateTicketFields>[1];
  const update = (f: Fixture, id: string, fields: Fields, source?: 'technician' | 'api' | 'ai', actor: TicketActor = userActor(f)) =>
    withSystemDbAccessContext(() => updateTicketFields(id, fields, actor, undefined, source ? { deviceLinkSource: source } : {}));

  runDb('a staff device set in an interactive session: technician + confirmed; replacing it again stays technician', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, {});
    await update(f, t.id, { deviceId: f.d1 }, 'technician');
    const first = await readTicket(t.id);
    expect(first.deviceLinkSource).toBe('technician');
    expect(first.deviceLinkConfirmedBy).toBe(f.u1);
    await update(f, t.id, { deviceId: f.d2 }, 'technician');
    const second = await readTicket(t.id);
    expect(second.deviceId).toBe(f.d2);
    expect(second.deviceLinkSource).toBe('technician');
    expect(second.deviceLinkConfirmedBy).toBe(f.u1);
  });

  runDb('a device set through an API key or the Partner API: api, no confirmation', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'technician', deviceLinkConfirmedBy: f.u1, deviceLinkConfirmedAt: new Date() });
    await update(f, t.id, { deviceId: f.d2 }, 'api');
    expect(stamps(await readTicket(t.id))).toEqual({ source: 'api', by: null, at: null });
  });

  runDb('an attended update_fields device set: ai, and field_provenance.deviceId is still user', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, {});
    await update(f, t.id, { deviceId: f.d1 }, 'ai');
    const row = await readTicket(t.id);
    expect(stamps(row)).toEqual({ source: 'ai', by: null, at: null });
    expect((row.fieldProvenance as Record<string, string>).deviceId).toBe('user');
  });

  runDb('a device set with no source stamps unknown; a no-op device save writes no stamp', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'ai' });
    await update(f, t.id, { deviceId: f.d1, subject: 'renamed' }, 'technician');
    expect(stamps(await readTicket(t.id))).toEqual({ source: 'ai', by: null, at: null });
    await update(f, t.id, { deviceId: f.d2 });
    expect(stamps(await readTicket(t.id))).toEqual({ source: 'unknown', by: null, at: null });
  });

  runDb('a staff requester edit on a portal_user ticket stamps staff_selected; a name-only edit keeps portal_user', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { submitterEmail: 'a@example.com', submitterName: 'A', requesterVerification: 'portal_user' });
    await update(f, t.id, { submitterName: 'A. Person' });
    expect((await readTicket(t.id)).requesterVerification).toBe('portal_user');
    await update(f, t.id, { submitterEmail: 'other@example.com' });
    expect((await readTicket(t.id)).requesterVerification).toBe('staff_selected');
  });

  runDb('a staff edit that clears the requester names nobody: none, not staff_selected', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { submitterEmail: 'a@example.com', submitterName: 'A', requesterVerification: 'portal_user' });
    await update(f, t.id, { submitterEmail: null, submitterName: null });
    expect((await readTicket(t.id)).requesterVerification).toBe('none');
  });

  runDb('a machine requester edit demotes a verified requester to none', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { submitterEmail: 'a@example.com', requesterVerification: 'matched_contact' });
    await update(f, t.id, { submitterEmail: 'other@example.com' }, undefined,
      { kind: 'service_principal', principalId: randomUUID(), keyId: null, name: 'svc' });
    expect((await readTicket(t.id)).requesterVerification).toBe('none');
  });

  runDb('merge: a device-less survivor takes the source device as merge; a survivor with a device keeps its own stamps', async () => {
    const f = await provenanceFixture();
    const ctx = buildDbAccessContext({ scope: 'partner', orgId: null, accessibleOrgIds: [f.org.id], partnerId: f.partner.id, userId: f.u1 });
    const actor = userActor(f);
    const dstA = await insertTicket(f, { createdAt: new Date(Date.now() - 3_600_000) });
    const srcA = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'technician', deviceLinkConfirmedBy: f.u1, deviceLinkConfirmedAt: new Date() });
    await withDbAccessContext(ctx, () => mergeTickets({ sourceTicketId: srcA.id, intoTicketId: dstA.id }, actor));
    const survivorA = await readTicket(dstA.id);
    expect(survivorA.deviceId).toBe(f.d1);
    expect(stamps(survivorA)).toEqual({ source: 'merge', by: null, at: null });

    const dstB = await insertTicket(f, { deviceId: f.d2, deviceLinkSource: 'alert', source: 'alert', createdAt: new Date(Date.now() - 3_600_000) });
    const srcB = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'ai' });
    await withDbAccessContext(ctx, () => mergeTickets({ sourceTicketId: srcB.id, intoTicketId: dstB.id }, actor));
    const survivorB = await readTicket(dstB.id);
    expect(survivorB.deviceId).toBe(f.d2);
    expect(stamps(survivorB)).toEqual({ source: 'alert', by: null, at: null });
    expect(stamps(await readTicket(srcB.id))).toEqual({ source: null, by: null, at: null });
  });

  runDb('move-org clears the device and its stamps, and demotes the requester', async () => {
    const f = await provenanceFixture();
    const orgB = (await createOrganization({ partnerId: f.partner.id }))!;
    const [c] = await withSystemDbAccessContext(() =>
      db.insert(contacts).values({ orgId: f.org.id, email: `mv-${randomUUID()}@example.com`, createdVia: 'staff' }).returning());
    const t = await insertTicket(f, {
      deviceId: f.d1, deviceLinkSource: 'technician', deviceLinkConfirmedBy: f.u1, deviceLinkConfirmedAt: new Date(),
      requesterContactId: c!.id, requesterVerification: 'matched_contact',
    });
    await withSystemDbAccessContext(() => moveTicketOrg(t.id, orgB.id, userActor(f)));
    const row = await readTicket(t.id);
    expect(row.orgId).toBe(orgB.id);
    expect(stamps(row)).toEqual({ source: null, by: null, at: null });
    expect(row.requesterVerification).not.toBe('matched_contact');
  });
});

describe('confirm device', () => {
  const userActor = (f: Fixture): TicketActor => ({ kind: 'user', userId: f.u1, name: 'Tess Tech' });
  const confirm = (f: Fixture, id: string, deviceId: string, actor: TicketActor = userActor(f)) => {
    const ctx = buildDbAccessContext({ scope: 'partner', orgId: null, accessibleOrgIds: [f.org.id], partnerId: f.partner.id, userId: f.u1 });
    return withDbAccessContext(ctx, () => confirmTicketDevice(id, { deviceId }, actor));
  };

  runDb('a confirm sets confirmed_by and confirmed_at, keeps the source, and makes the link trusted', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'ai' });
    const out = await confirm(f, t.id, f.d1);
    expect(out).toMatchObject({ id: t.id, deviceId: f.d1, deviceLinkConfirmedBy: f.u1 });
    const row = await readTicket(t.id);
    expect(row.deviceLinkSource).toBe('ai');
    expect(row.deviceLinkConfirmedBy).toBe(f.u1);
    expect(isTrustedDeviceLink(row)).toBe(true);
    const feed = await withSystemDbAccessContext(() =>
      db.select({ content: ticketComments.content, isPublic: ticketComments.isPublic, newValue: ticketComments.newValue })
        .from(ticketComments).where(eq(ticketComments.ticketId, t.id)));
    expect(feed).toEqual([expect.objectContaining({ isPublic: false, newValue: f.d1 })]);
    expect(feed[0]!.content).toMatch(/^Confirmed device /);
  });

  runDb('a stale deviceId gets 409 and writes nothing', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'ai' });
    await expect(confirm(f, t.id, f.d2)).rejects.toMatchObject({ status: 409, code: 'TICKET_DEVICE_CHANGED' });
    expect(stamps(await readTicket(t.id))).toEqual({ source: 'ai', by: null, at: null });
    const noDevice = await insertTicket(f, {});
    await expect(confirm(f, noDevice.id, f.d1)).rejects.toMatchObject({ status: 409, code: 'TICKET_DEVICE_CHANGED' });
  });

  runDb('a device change after a confirm clears it again', async () => {
    const f = await provenanceFixture();
    const t = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'ai' });
    await confirm(f, t.id, f.d1);
    await updateTicket(f, t.id, { deviceId: f.d2, deviceLinkSource: 'ai' });
    expect(stamps(await readTicket(t.id))).toEqual({ source: 'ai', by: null, at: null });
  });

  runDb('a merged tombstone is refused, and a machine actor is refused', async () => {
    const f = await provenanceFixture();
    const survivor = await insertTicket(f, {});
    const tombstone = await insertTicket(f, { mergedIntoTicketId: survivor.id, mergedAt: new Date() });
    await expect(confirm(f, tombstone.id, f.d1)).rejects.toBeInstanceOf(TicketMergedError);
    const t = await insertTicket(f, { deviceId: f.d1, deviceLinkSource: 'ai' });
    await expect(confirm(f, t.id, f.d1, { kind: 'ai_agent', agentId: randomUUID() }))
      .rejects.toMatchObject({ status: 403, code: 'HUMAN_SESSION_REQUIRED' });
    expect(stamps(await readTicket(t.id))).toEqual({ source: 'ai', by: null, at: null });
  });
});
