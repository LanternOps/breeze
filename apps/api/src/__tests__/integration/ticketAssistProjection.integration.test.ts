// #13240 W05 (plan Task 27): the technician's view of an Assist request, read
// through the real ticket routes with real tokens under forced RLS.
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { ticketsRoutes } from '../../routes/tickets';
import { createAccessToken } from '../../services/jwt';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { mergeTickets } from '../../services/ticketMerge';
import { moveTicketOrg, type TicketActor } from '../../services/ticketService';
import { uniqueInternalNumber } from '../../services/inboundEmail/fixtureNumbering';
import {
  assignUserToOrganization, createDevice, createOrganization, createRole, createSite, createUser,
  grantRolePermissions, setupTestEnvironment,
} from './db-utils';

const app = new Hono();
app.route('/tickets', ticketsRoutes);

const OWNER_KEY_MARKER = 'win:S-1-5-21-OWNERKEYMARKER';

async function get(token: string, path: string) {
  const res = await app.request(path, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json() as any };
}

async function world() {
  const env = await setupTestEnvironment({ scope: 'partner' });
  const partnerId = env.partner.id;
  const orgA = env.organization.id;
  const siteA = env.site.id;
  const siteA2 = (await createSite({ orgId: orgA })).id;
  const orgB = (await createOrganization({ partnerId })).id;
  const siteB = (await createSite({ orgId: orgB })).id;
  const devA1 = (await createDevice({ orgId: orgA, siteId: siteA, hostname: 'HOST-A1' })).id;
  const devA2 = (await createDevice({ orgId: orgA, siteId: siteA2, hostname: 'HOST-A2' })).id;
  const actor: TicketActor = { kind: 'user', userId: env.user.id, name: env.user.name };

  async function orgUser(orgId: string, siteIds: string[] | null) {
    const user = await createUser({ partnerId, orgId, email: `w05-${randomUUID()}@example.test` });
    const role = await createRole({ scope: 'organization', orgId });
    await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
    await assignUserToOrganization(user.id, orgId, role.id);
    if (siteIds) {
      await getTestDb().execute(sql`
        UPDATE organization_users SET site_ids = ${sql.raw(`ARRAY[${siteIds.map((s) => `'${s}'::uuid`).join(',')}]`)}
        WHERE user_id = ${user.id}`);
    }
    return createAccessToken({
      sub: user.id, email: user.email, roleId: role.id, orgId, partnerId, scope: 'organization',
      mfa: false, aep: 1, mep: 1, sid: randomUUID(),
    });
  }

  async function ticket(orgId: string, deviceId: string | null) {
    const id = randomUUID();
    const internalNumber = uniqueInternalNumber();
    await getTestDb().execute(sql`
      INSERT INTO tickets (id, org_id, partner_id, device_id, subject, source, ticket_number, internal_number)
      VALUES (${id}, ${orgId}, ${partnerId}, ${deviceId}, 'Printer offline', 'assist', ${`REQ-${id.slice(0, 8)}`}, ${internalNumber})`);
    return { id, internalNumber };
  }

  async function request(orgId: string, ticketId: string, originDeviceId: string, nonce = randomUUID()) {
    const [b] = await getTestDb().execute<{ agent_id: string; ownership_epoch: number }>(sql`
      SELECT agent_id, ownership_epoch FROM devices WHERE id = ${originDeviceId}`);
    const [row] = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO assist_requests (org_id, ticket_id, origin_device_id, origin_agent_id, origin_ownership_epoch,
        owner_key, owner_kind, owner_display_name, entry_point, client_nonce, contact_hint, blocking, wants_person)
      VALUES (${orgId}, ${ticketId}, ${originDeviceId}, ${b!.agent_id}, ${b!.ownership_epoch},
        ${OWNER_KEY_MARKER}, 'windows_sid', 'dlopez', 'form', ${nonce}, 'Teams, after 2pm', true, true)
      RETURNING id`);
    return row!.id;
  }

  /** A ticket with its request row. */
  async function assistTicket(orgId: string, deviceId: string | null, originDeviceId: string) {
    const t = await ticket(orgId, deviceId);
    return { ...t, requestId: await request(orgId, t.id, originDeviceId) };
  }

  const fold = (from: string, to: string) =>
    getTestDb().execute(sql`UPDATE assist_requests SET folded_into_request_id = ${to} WHERE id = ${from}`);

  /** `count` tickets where each request is folded into the next one. */
  async function chain(count: number) {
    const links = [];
    for (let i = 0; i < count; i++) links.push(await assistTicket(orgA, null, devA1));
    for (let i = 0; i < count - 1; i++) await fold(links[i]!.requestId, links[i + 1]!.requestId);
    return links;
  }

  return {
    env, partnerId, orgA, orgB, siteA, siteA2, siteB, devA1, devA2, actor,
    partner: env.token, orgUser, ticket, request, assistTicket, fold, chain,
  };
}

const detail = async (token: string, ticketId: string) => get(token, `/tickets/${ticketId}`);

describe('ticket routes: the Assist request block and continuedAs (#13240 W05)', () => {
  it('shows a legacy email with no matched sender as a participant in ticket detail', async () => {
    const w = await world();
    const t = await w.assistTicket(w.orgA, w.devA1, w.devA1);
    await getTestDb().execute(sql`
      INSERT INTO ticket_comments (ticket_id, author_type, content)
      VALUES (${t.id}, 'email', 'Unmatched email')`);
    const res = await detail(w.partner, t.id);
    expect(res.status).toBe(200);
    expect(res.body.data.comments).toContainEqual(expect.objectContaining({
      content: 'Unmatched email', authorRole: 'participant',
    }));
  }, 120_000);

  it('a site-restricted technician keeps the block but sees the origin hostname and the live ticket only inside its sites', async () => {
    const w = await world();
    const siteRestricted = await w.orgUser(w.orgA, [w.siteA]);
    const unrestricted = await w.orgUser(w.orgA, null);

    // Ticket device in site A, request sent from a site-A2 computer; and a deviceless ticket from site A2.
    const deviceBound = await w.assistTicket(w.orgA, w.devA1, w.devA2);
    const deviceless = await w.assistTicket(w.orgA, null, w.devA2);
    for (const t of [deviceBound, deviceless]) {
      const restricted = await detail(siteRestricted, t.id);
      expect(restricted.status).toBe(200);
      expect(restricted.body.data.assist).toEqual({
        entryPoint: 'form', startedBy: null, wantsPerson: true, blocking: true, ownerDisplayName: 'dlopez',
        deviceHostname: null, contactHint: 'Teams, after 2pm', hasConversation: false, live: null,
      });
      expect((await detail(unrestricted, t.id)).body.data.assist.deviceHostname).toBe('HOST-A2');
    }

    // Continued onto a ticket in site A: named for the restricted caller.
    const inSiteOld = await w.assistTicket(w.orgA, w.devA1, w.devA1);
    const inSiteHead = await w.assistTicket(w.orgA, w.devA1, w.devA1);
    await w.fold(inSiteOld.requestId, inSiteHead.requestId);
    expect((await detail(siteRestricted, inSiteOld.id)).body.data.continuedAs)
      .toEqual({ ticketId: inSiteHead.id, ticketNumber: inSiteHead.internalNumber });

    // Continued onto a ticket bound to a site-A2 device: null for the restricted caller only.
    const outOld = await w.assistTicket(w.orgA, null, w.devA2);
    const outHead = await w.assistTicket(w.orgA, w.devA2, w.devA2);
    await w.fold(outOld.requestId, outHead.requestId);
    expect((await detail(siteRestricted, outOld.id)).body.data.continuedAs).toBeNull();
    expect((await detail(unrestricted, outOld.id)).body.data.continuedAs)
      .toEqual({ ticketId: outHead.id, ticketNumber: outHead.internalNumber });
  }, 120_000);

  it('a chain of two hops names the head, not the first hop; the head itself has no continuedAs', async () => {
    const w = await world();
    const [first, middle, head] = await w.chain(3);

    const old = await detail(w.partner, first!.id);
    expect(old.status).toBe(200);
    expect(old.body.data.continuedAs).toEqual({ ticketId: head!.id, ticketNumber: head!.internalNumber });
    expect((await detail(w.partner, middle!.id)).body.data.continuedAs)
      .toEqual({ ticketId: head!.id, ticketNumber: head!.internalNumber });
    const live = await detail(w.partner, head!.id);
    expect(live.body.data.assist).not.toBeNull();
    expect(live.body.data.continuedAs).toBeNull();
  }, 120_000);

  it('a merged request tombstone names the surviving ticket', async () => {
    const w = await world();
    const source = await w.assistTicket(w.orgA, w.devA1, w.devA1);
    const survivor = await w.assistTicket(w.orgA, w.devA1, w.devA1);
    await withDbAccessContext({
      scope: 'partner', orgId: null, currentPartnerId: w.partnerId, accessiblePartnerIds: [w.partnerId],
      accessibleOrgIds: [w.orgA, w.orgB], userId: w.env.user.id,
    }, () => mergeTickets({ sourceTicketId: source.id, intoTicketId: survivor.id, notifyRequester: false }, w.actor));

    const tombstone = await detail(w.partner, source.id);
    expect(tombstone.status).toBe(200);
    expect(tombstone.body.data.mergedIntoTicketId).toBe(survivor.id);
    expect(tombstone.body.data.continuedAs).toEqual({ ticketId: survivor.id, ticketNumber: survivor.internalNumber });
  }, 120_000);

  it('a head moved to another org is named only to a caller who can open it there', async () => {
    const w = await world();
    const orgAUser = await w.orgUser(w.orgA, null);
    const orgBUser = await w.orgUser(w.orgB, null);
    const [old, head] = await w.chain(2);
    await withSystemDbAccessContext(() => moveTicketOrg(head!.id, w.orgB, w.actor));

    expect((await detail(w.partner, old!.id)).body.data.continuedAs)
      .toEqual({ ticketId: head!.id, ticketNumber: head!.internalNumber });
    const orgA = await detail(orgAUser, old!.id);
    expect(orgA.status).toBe(200);
    expect(orgA.body.data.continuedAs).toBeNull();
    expect((await detail(orgBUser, old!.id)).status).toBe(404);
  }, 120_000);

  it('a fold cycle and a deleted head report no continuedAs', async () => {
    const w = await world();
    const [a, b] = await w.chain(2);
    await w.fold(b!.requestId, a!.requestId);
    const cycle = await detail(w.partner, a!.id);
    expect(cycle.status).toBe(200);
    expect(cycle.body.data.continuedAs).toBeNull();

    const [old, deletedHead] = await w.chain(2);
    await getTestDb().execute(sql`UPDATE tickets SET deleted_at = now() WHERE id = ${deletedHead!.id}`);
    expect((await detail(w.partner, old!.id)).body.data.continuedAs).toBeNull();
  }, 120_000);

  it('follows at most 64 hops: a 64-hop chain resolves its head and a 65-hop chain reports null', async () => {
    const w = await world();
    const links = await w.chain(66);
    const head = links[65]!;
    expect((await detail(w.partner, links[1]!.id)).body.data.continuedAs)
      .toEqual({ ticketId: head.id, ticketNumber: head.internalNumber });
    expect((await detail(w.partner, links[0]!.id)).body.data.continuedAs).toBeNull();
  }, 240_000);

  it('the list carries assist without continuedAs and never returns the owner key or the nonce', async () => {
    const w = await world();
    const nonce = randomUUID();
    const t = await w.ticket(w.orgA, w.devA1);
    await w.request(w.orgA, t.id, w.devA1, nonce);
    const plain = await w.ticket(w.orgA, w.devA1);

    const list = await get(w.partner, '/tickets?limit=100');
    expect(list.status).toBe(200);
    const rows = list.body.data as Array<Record<string, unknown>>;
    expect(rows.find((r) => r.id === t.id)?.assist).toMatchObject({ ownerDisplayName: 'dlopez', deviceHostname: 'HOST-A1' });
    expect(rows.find((r) => r.id === plain.id)?.assist).toBeNull();
    expect(rows.some((r) => 'continuedAs' in r)).toBe(false);
    const raw = JSON.stringify(list.body);
    expect(raw).not.toContain('OWNERKEYMARKER');
    expect(raw).not.toContain(nonce);

    const one = JSON.stringify((await detail(w.partner, t.id)).body);
    expect(one).not.toContain('OWNERKEYMARKER');
    expect(one).not.toContain(nonce);
  }, 120_000);

  it('shows no hostname once the origin computer has moved to another org', async () => {
    const w = await world();
    // A detached ticket stays in org A when its origin device moves to org B.
    const t = await w.assistTicket(w.orgA, null, w.devA1);
    expect((await detail(w.partner, t.id)).body.data.assist.deviceHostname).toBe('HOST-A1');

    await withSystemDbAccessContext(() => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
      deviceId: w.devA1, sourceOrgId: w.orgA, targetOrgId: w.orgB, targetSiteId: w.siteB,
      targetOrgName: 'Org B', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
      actor: { userId: w.env.user.id, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
    })));

    const after = await detail(w.partner, t.id);
    expect(after.status).toBe(200);
    expect(after.body.data.assist).toMatchObject({ ownerDisplayName: 'dlopez', deviceHostname: null });
  }, 120_000);
});
