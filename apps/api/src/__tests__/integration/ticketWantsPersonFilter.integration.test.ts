// #13240 W07 (plan Task 31): the ticket list's "Wants a person" filter, read
// through the real ticket routes with real tokens under forced RLS.
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { ticketsRoutes } from '../../routes/tickets';
import { createAccessToken } from '../../services/jwt';
import { uniqueInternalNumber } from '../../services/inboundEmail/fixtureNumbering';
import {
  assignUserToOrganization, createDevice, createOrganization, createRole, createSite, createUser,
  grantRolePermissions, setupTestEnvironment,
} from './db-utils';

const app = new Hono();
app.route('/tickets', ticketsRoutes);

async function list(token: string, query: string) {
  const res = await app.request(`/tickets?${query}`, { headers: { Authorization: `Bearer ${token}` } });
  const body = await res.json() as { data: Array<{ id: string; assist: { wantsPerson: boolean } | null }>; pagination: { total: number } };
  return { status: res.status, ids: new Set(body.data?.map((r) => r.id)), body };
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
  const devB = (await createDevice({ orgId: orgB, siteId: siteB, hostname: 'HOST-B' })).id;

  async function orgUser(orgId: string, siteIds: string[] | null) {
    const user = await createUser({ partnerId, orgId, email: `w07-${randomUUID()}@example.test` });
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

  async function ticket(orgId: string, deviceId: string | null, opts: { subject?: string; status?: string; assignedTo?: string } = {}) {
    const id = randomUUID();
    await getTestDb().execute(sql`
      INSERT INTO tickets (id, org_id, partner_id, device_id, subject, source, status, assigned_to, ticket_number, internal_number)
      VALUES (${id}, ${orgId}, ${partnerId}, ${deviceId}, ${opts.subject ?? 'Printer offline'}, 'assist',
        ${opts.status ?? 'new'}, ${opts.assignedTo ?? null}, ${`REQ-${id.slice(0, 8)}`}, ${uniqueInternalNumber()})`);
    return id;
  }

  async function request(orgId: string, ticketId: string, originDeviceId: string, wantsPerson: boolean) {
    const [b] = await getTestDb().execute<{ agent_id: string; ownership_epoch: number }>(sql`
      SELECT agent_id, ownership_epoch FROM devices WHERE id = ${originDeviceId}`);
    const [row] = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO assist_requests (org_id, ticket_id, origin_device_id, origin_agent_id, origin_ownership_epoch,
        owner_key, owner_kind, owner_display_name, entry_point, client_nonce, wants_person)
      VALUES (${orgId}, ${ticketId}, ${originDeviceId}, ${b!.agent_id}, ${b!.ownership_epoch},
        'win:S-1-5-21-W07', 'windows_sid', 'dlopez', 'form', ${randomUUID()}, ${wantsPerson})
      RETURNING id`);
    return row!.id;
  }

  /** A ticket with its request row. */
  async function assistTicket(orgId: string, deviceId: string | null, originDeviceId: string, wantsPerson: boolean, opts: Parameters<typeof ticket>[2] = {}) {
    const id = await ticket(orgId, deviceId, opts);
    return { id, requestId: await request(orgId, id, originDeviceId, wantsPerson) };
  }

  const fold = (from: string, to: string) =>
    getTestDb().execute(sql`UPDATE assist_requests SET folded_into_request_id = ${to} WHERE id = ${from}`);

  return { env, partnerId, orgA, orgB, siteA, siteA2, devA1, devA2, devB, partner: env.token, orgUser, ticket, assistTicket, fold };
}

describe('GET /tickets?wantsPerson (#13240 W07)', () => {
  it('true lists only tickets whose live request wants a person; false lists the rest; the totals match', async () => {
    const w = await world();
    const wants = await w.assistTicket(w.orgA, w.devA1, w.devA1, true);
    const doesNot = await w.assistTicket(w.orgA, w.devA1, w.devA1, false);
    const plain = await w.ticket(w.orgA, w.devA1);
    // A folded row: its request continued on `head`, so the old ticket no longer wants a person.
    const folded = await w.assistTicket(w.orgA, null, w.devA1, true);
    const head = await w.assistTicket(w.orgA, null, w.devA1, false);
    await w.fold(folded.requestId, head.requestId);

    const yes = await list(w.partner, 'wantsPerson=true&limit=100');
    expect(yes.status).toBe(200);
    expect([...yes.ids]).toEqual([wants.id]);
    expect(yes.body.pagination.total).toBe(1);
    expect(yes.body.data[0]!.assist?.wantsPerson).toBe(true);

    const no = await list(w.partner, 'wantsPerson=false&limit=100');
    expect(no.status).toBe(200);
    expect(no.ids).toEqual(new Set([doesNot.id, plain, folded.id, head.id]));
    expect(no.body.pagination.total).toBe(4);

    const all = await list(w.partner, 'limit=100');
    expect(all.body.pagination.total).toBe(yes.body.pagination.total + no.body.pagination.total);
  }, 120_000);

  it('composes with status, assignee, search and paging', async () => {
    const w = await world();
    const open = await w.assistTicket(w.orgA, w.devA1, w.devA1, true, { subject: 'VPN drops every hour' });
    const closed = await w.assistTicket(w.orgA, w.devA1, w.devA1, true, { subject: 'VPN drops at lunch', status: 'closed' });
    const mine = await w.assistTicket(w.orgA, w.devA1, w.devA1, true, { assignedTo: w.env.user.id });
    await w.assistTicket(w.orgA, w.devA1, w.devA1, false, { subject: 'VPN never connects', assignedTo: w.env.user.id });

    expect((await list(w.partner, 'wantsPerson=true&statusGroup=open&limit=100')).ids).toEqual(new Set([open.id, mine.id]));
    expect((await list(w.partner, 'wantsPerson=true&statusGroup=closed&limit=100')).ids).toEqual(new Set([closed.id]));
    expect((await list(w.partner, 'wantsPerson=true&assignee=me&limit=100')).ids).toEqual(new Set([mine.id]));
    const search = await list(w.partner, 'wantsPerson=true&search=VPN&limit=100');
    expect(search.ids).toEqual(new Set([open.id, closed.id]));
    expect(search.body.pagination.total).toBe(2);

    const page1 = await list(w.partner, 'wantsPerson=true&sort=newest&limit=2&page=1');
    const page2 = await list(w.partner, 'wantsPerson=true&sort=newest&limit=2&page=2');
    expect(page1.ids.size).toBe(2);
    expect(page2.ids.size).toBe(1);
    expect(page1.body.pagination.total).toBe(3);
    expect(page2.body.pagination.total).toBe(3);
    expect(new Set([...page1.ids, ...page2.ids])).toEqual(new Set([open.id, closed.id, mine.id]));
  }, 120_000);

  it('keeps the caller\'s org and site scope: another org\'s or another partner\'s ticket never appears', async () => {
    const w = await world();
    const other = await world();
    const inSite = await w.assistTicket(w.orgA, w.devA1, w.devA1, true);
    const inSiteNo = await w.assistTicket(w.orgA, w.devA1, w.devA1, false);
    const outOfSite = await w.assistTicket(w.orgA, w.devA2, w.devA2, true);
    const deviceless = await w.assistTicket(w.orgA, null, w.devA2, true);
    const orgB = await w.assistTicket(w.orgB, w.devB, w.devB, true);
    const otherPartner = await other.assistTicket(other.orgA, other.devA1, other.devA1, true);

    const restricted = await list(await w.orgUser(w.orgA, [w.siteA]), 'wantsPerson=true&limit=100');
    expect(restricted.status).toBe(200);
    expect(restricted.ids).toEqual(new Set([inSite.id, deviceless.id]));
    expect(restricted.body.pagination.total).toBe(2);
    expect((await list(await w.orgUser(w.orgA, [w.siteA]), 'wantsPerson=false&limit=100')).ids).toEqual(new Set([inSiteNo.id]));

    const orgAUser = await list(await w.orgUser(w.orgA, null), 'wantsPerson=true&limit=100');
    expect(orgAUser.ids).toEqual(new Set([inSite.id, outOfSite.id, deviceless.id]));

    const partner = await list(w.partner, 'wantsPerson=true&limit=100');
    expect(partner.ids).toEqual(new Set([inSite.id, outOfSite.id, deviceless.id, orgB.id]));
    expect(partner.ids.has(otherPartner.id)).toBe(false);
    expect((await list(w.partner, 'wantsPerson=false&limit=100')).ids.has(otherPartner.id)).toBe(false);
  }, 120_000);
});
