/**
 * Integration: the audit log list reads device names in a second query and finds
 * the newest entries through time windows. Rows, order and names must be those of
 * the plain joined query, for every kind of caller, under real row security.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { auditLogs, devices, organizationUsers, users } from '../../db/schema';
import { auditLogRoutes } from '../../routes/auditLogs';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization, assignUserToPartner, createDevice, createOrganization, createPartner,
  createRole, createSite, createUser, deviceAgentId, grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const app = new Hono().route('/audit-logs', auditLogRoutes);
const HOUR = 3_600_000;

type Entry = { id: string; user: { name: string } };
type Row = { id: string; at: number; name: string; agentId: string };

async function reader(scope: 'system' | 'partner' | 'organization', partnerId: string, orgId: string, siteIds?: string[]) {
  const user = await createUser({ partnerId, orgId: scope === 'organization' ? orgId : null, email: `audit-names-${randomUUID()}@example.com` });
  const role = await createRole({
    scope, partnerId: scope === 'partner' ? partnerId : undefined, orgId: scope === 'organization' ? orgId : undefined,
  });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  if (scope === 'system') await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, user.id));
  if (scope === 'partner') await assignUserToPartner(user.id, partnerId, role.id, 'all');
  if (scope === 'organization') await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: scope === 'organization' ? orgId : null,
    partnerId: scope === 'system' ? null : partnerId, scope, mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  return async (path: string, body?: unknown) => {
    const res = await app.request(path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    expect(res.status, await res.clone().text()).toBe(200);
    return res;
  };
}

async function fixture() {
  const [partner, other] = [await createPartner(), await createPartner()];
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const foreignOrg = await createOrganization({ partnerId: other.id });
  const siteA = await createSite({ orgId: orgA.id });
  const siteA2 = await createSite({ orgId: orgA.id });
  const siteForeign = await createSite({ orgId: foreignOrg.id });
  const agentOf = async (orgId: string, siteId: string, hostname: string) => deviceAgentId((await createDevice({ orgId, siteId, hostname })).id);
  const shown = await agentOf(orgA.id, siteA.id, 'shown-host');
  const labelled = await agentOf(orgA.id, siteA2.id, 'labelled-host');
  await getTestDb().update(devices).set({ displayName: 'Front desk' }).where(eq(devices.agentId, labelled));
  const hidden = await agentOf(foreignOrg.id, siteForeign.id, 'hidden-host');
  const deleted = await agentOf(orgA.id, siteA.id, 'deleted-host');
  await getTestDb().delete(devices).where(eq(devices.agentId, deleted));

  const now = Date.now();
  const rows: Record<'a' | 'b' | 'partner', Row[]> = { a: [], b: [], partner: [] };
  const add = async (where: keyof typeof rows, hoursAgo: number, details: Record<string, unknown> | null, name: string, actorType: 'agent' | 'system' = 'agent') => {
    const at = now - hoursAgo * HOUR;
    const [row] = await getTestDb().insert(auditLogs).values({
      orgId: where === 'partner' ? null : where === 'a' ? orgA.id : orgB.id,
      partnerId: where === 'partner' ? partner.id : null,
      timestamp: new Date(at), actorType, actorId: randomUUID(), action: 'names.test', resourceType: 'device', details, result: 'success',
    }).returning({ id: auditLogs.id });
    rows[where].push({ id: row!.id, at, name, agentId: String(details?.rawActorId ?? '') });
  };
  // Ages on both sides of every window (1, 24 and 512 hours), with ties.
  await add('a', 0.2, { rawActorId: shown }, 'Agent (shown-host)');
  await add('b', 0.2, { rawActorId: shown }, 'Agent (shown-host)');
  await add('a', 0.5, { rawActorId: labelled }, 'Agent (Front desk)');
  await add('a', 5, { rawActorId: hidden }, `Agent ${hidden.slice(0, 8)}`);
  await add('b', 5, { rawActorId: deleted }, `Agent ${deleted.slice(0, 8)}`);
  await add('partner', 5, { rawActorId: shown }, 'System', 'system');
  await add('a', 30, {}, 'Agent');
  await add('b', 30, null, 'Agent');
  await add('a', 300, { rawActorId: 42 }, 'Agent');
  await add('b', 300, { rawActorId: '' }, 'Agent');
  await add('a', 2000, { rawActorId: shown }, 'Agent (shown-host)');
  await add('b', 2000, { rawActorId: labelled }, 'Agent (Front desk)');
  await add('a', 2000, { rawActorId: shown }, 'Agent (shown-host)');
  return { partner, orgA, orgB, siteA, hidden, rows, to: new Date(now + HOUR).toISOString() };
}

const sorted = (rows: Row[]) =>
  [...rows].sort((x, y) => y.at - x.at || (x.id < y.id ? 1 : -1)).map(({ id, name }) => [id, name]);

describe('audit log list: device names, order and pages', () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  beforeEach(async () => { f = await fixture(); });

  const listed = async (get: Awaited<ReturnType<typeof reader>>, query: string, key: 'entries' | 'data') =>
    (((await (await get(`/audit-logs${key === 'data' ? '/logs' : ''}?${query}`)).json()) as Record<string, Entry[]>)[key]!)
      .map((e) => [e.id, e.user.name]);

  async function expectAll(get: Awaited<ReturnType<typeof reader>>, rows: Row[], scope = '') {
    const want = sorted(rows);
    const to = `to=${encodeURIComponent(f.to)}&skipCount=true${scope}`;
    for (const limit of [1, 2, 3, 5, 50]) {
      const seen: string[][] = [];
      for (let page = 1; page <= Math.ceil(want.length / limit); page++) {
        seen.push(...await listed(get, `page=${page}&limit=${limit}&${to}`, 'entries'));
      }
      expect(seen, `pages of ${limit}`).toEqual(want);
    }
    expect(await listed(get, `page=9&limit=50&${to}`, 'entries')).toEqual([]);
    expect(await listed(get, `limit=50&skipCount=true${scope}`, 'data'), 'per-organization path').toEqual(want);
    const counted = await (await get(`/audit-logs?limit=2&page=2${scope}`)).json() as { pagination: { total: number } };
    expect(counted.pagination.total).toBe(want.length);
  }

  it('partner: every organization and its own entries', async () => {
    await expectAll(await reader('partner', f.partner.id, f.orgA.id), [...f.rows.a, ...f.rows.b, ...f.rows.partner]);
  });

  it('partner with one organization pinned', async () => {
    await expectAll(await reader('partner', f.partner.id, f.orgA.id), f.rows.a, `&orgId=${f.orgA.id}`);
  });

  it('organization: a device in another organization has no name', async () => {
    await expectAll(await reader('organization', f.partner.id, f.orgA.id), f.rows.a);
    // Both named devices belong to organization A, so B sees only the start of their agent id.
    await expectAll(await reader('organization', f.partner.id, f.orgB.id), f.rows.b.map((r) => (
      r.name.startsWith('Agent (') ? { ...r, name: `Agent ${r.agentId.slice(0, 8)}` } : r
    )));
  });

  it('site-limited organization user: the same entries as the rest of the organization', async () => {
    await expectAll(await reader('organization', f.partner.id, f.orgA.id, [f.siteA.id]), f.rows.a);
  });

  it('system: names the device the others may not see', async () => {
    const get = await reader('system', f.partner.id, f.orgA.id);
    const mine = new Set(Object.values(f.rows).flat().map((r) => r.id));
    const seen = (await listed(get, `limit=100&action=names.test&skipCount=true`, 'entries')).filter(([id]) => mine.has(id!));
    expect(seen).toEqual(sorted(Object.values(f.rows).flat().map((r) => (
      r.name === `Agent ${f.hidden.slice(0, 8)}` && r === f.rows.a[2] ? { ...r, name: 'Agent (hidden-host)' } : r
    ))));
  });

  describe('the list names the person and the object as the search does, with their ids', () => {
    const SEEN = { a: 'in organization A', partner: 'of the whole partner' };
    type Linked = { id: string; user: unknown; resource: unknown };

    it.each([
      ['a person of the whole partner', 'partner', false, [SEEN.partner, SEEN.a]],
      ['a person of one organization', 'organization', false, [SEEN.a]],
      ['a person limited to one site', 'organization', true, [SEEN.a]],
    ] as const)('%s', async (_who, scope, siteLimited, seen) => {
      // A person of organization A: each of the three may read their name.
      const actor = await createUser({ partnerId: f.partner.id, orgId: f.orgA.id, email: `audit-links-${randomUUID()}@example.com` });
      const objects = { [SEEN.a]: randomUUID(), [SEEN.partner]: randomUUID() };
      await getTestDb().insert(auditLogs).values([
        { orgId: f.orgA.id, partnerId: null, resourceName: SEEN.a, timestamp: new Date(Date.now() - 2 * HOUR) },
        { orgId: null, partnerId: f.partner.id, resourceName: SEEN.partner, timestamp: new Date(Date.now() - HOUR) },
      ].map((row) => ({
        ...row, actorType: 'user' as const, actorId: actor.id, actorEmail: actor.email,
        action: 'links.test', resourceType: 'ticket', resourceId: objects[row.resourceName], result: 'success' as const,
      })));

      const get = await reader(scope, f.partner.id, f.orgA.id, siteLimited ? [f.siteA.id] : undefined);
      const read = async (path: string, key: string) => ((await (await get(path)).json()) as Record<string, Linked[]>)[key]!
        .map(({ id, user, resource }) => ({ id, user, resource }));
      const listed = await read('/audit-logs?action=links.test', 'entries');
      expect(listed).toEqual(await read('/audit-logs/search?q=links.test', 'data'));
      expect(listed.map(({ user, resource }) => ({ user, resource }))).toEqual(seen.map((name) => ({
        user: { id: actor.id, name: actor.name, email: actor.email, role: 'user' },
        resource: { type: 'ticket', id: objects[name], name },
      })));
    });
  });

  it('search and export give the same names', async () => {
    const get = await reader('partner', f.partner.id, f.orgA.id);
    const want = sorted([...f.rows.a, ...f.rows.b, ...f.rows.partner]);
    const found = await (await get('/audit-logs/search?q=names.test&limit=50&skipCount=true')).json() as { data: Entry[] };
    expect(found.data.map((e) => [e.id, e.user.name])).toEqual(want);
    const csv = await (await get('/audit-logs/export', { format: 'csv', columns: ['id', 'actorName'], to: f.to })).text();
    for (const [id, name] of want) expect(csv).toContain(`"${id}","${name}"`);
  });
});
