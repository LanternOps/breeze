/**
 * Device groups on the dashboard (#13139 W1), against real Postgres as
 * `breeze_app` with real access tokens: the GET/PUT/DELETE routes of
 * `users.preferences.dashboardGroups`, their concurrency with the other
 * preference writers, the read under the caller's current access, and that a
 * dashboard count (`POST /devices/query/counts`) equals the Devices list's
 * total for the same group and caller. The routers are mounted in the same
 * order as index.ts.
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { MAX_DASHBOARD_GROUPS } from '@breeze/shared';
import { deviceGroupMemberships, deviceGroups, organizationUsers, partnerUsers, users } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { __resetHotPathCachesForTests } from '../../services/hotPathCacheRegistry';
import { deviceRoutes } from '../../routes/devices';
import { userDashboardGroupRoutes } from '../../routes/userDashboardGroups';
import { userListPreferenceRoutes } from '../../routes/userListPreferences';
import { userRoutes } from '../../routes/users';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createRole,
  createUser,
  grantRolePermissions,
  userEpochs,
} from './db-utils';
import { insertDevices, seedTwoPartners, type TwoPartners } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const app = new Hono()
  .route('/users', userDashboardGroupRoutes)
  .route('/users', userListPreferenceRoutes)
  .route('/users', userRoutes)
  .route('/devices', deviceRoutes);

const PATH = '/users/me/preferences/dashboard-groups';

interface Person {
  id: string;
  send(method: string, path: string, body?: unknown): Promise<Response>;
}

/** A token minted per request, so a change to the user's access never leaves a stale epoch behind. */
function person(user: { id: string; email: string }, claims: { roleId: string; scope: 'organization' | 'partner'; partnerId: string; orgId: string | null }): Person {
  return {
    id: user.id,
    send: async (method, path, body) => {
      const epochs = await userEpochs(user.id);
      const token = await createAccessToken({
        sub: user.id,
        email: user.email,
        roleId: claims.roleId,
        orgId: claims.orgId,
        partnerId: claims.partnerId,
        scope: claims.scope,
        mfa: false,
        aep: epochs.authEpoch,
        mep: epochs.mfaEpoch,
        sid: randomUUID(),
      });
      return app.request(path, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    },
  };
}

async function orgPerson(partnerId: string, orgId: string, siteIds?: string[]): Promise<Person> {
  const user = await createUser({ partnerId, orgId, email: `dash-org-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  return person(user, { roleId: role.id, scope: 'organization', partnerId, orgId });
}

async function partnerPerson(partnerId: string, orgAccess: 'all' | 'selected' | 'none' = 'all', orgIds?: string[]): Promise<Person> {
  const user = await createUser({ partnerId, email: `dash-partner-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToPartner(user.id, partnerId, role.id, orgAccess);
  if (orgIds) await setPartnerAccess(user.id, orgAccess, orgIds);
  return person(user, { roleId: role.id, scope: 'partner', partnerId, orgId: null });
}

async function setPartnerAccess(userId: string, orgAccess: 'all' | 'selected' | 'none', orgIds: string[] | null = null): Promise<void> {
  await getTestDb().update(partnerUsers).set({ orgAccess, orgIds }).where(eq(partnerUsers.userId, userId));
  __resetHotPathCachesForTests();
}

async function group(values: { orgId: string | null; partnerId?: string | null; siteId?: string | null; name?: string; type?: 'static' | 'dynamic' }): Promise<string> {
  const [row] = await getTestDb().insert(deviceGroups)
    .values({ name: `Group ${randomUUID().slice(0, 6)}`, ...values })
    .returning({ id: deviceGroups.id });
  return row!.id;
}

async function members(groupId: string, rows: Array<{ deviceId: string; orgId: string }>): Promise<void> {
  await getTestDb().insert(deviceGroupMemberships).values(rows.map((row) => ({ ...row, groupId })));
}

async function stored(userId: string): Promise<any> {
  const [row] = await getTestDb().select({ preferences: users.preferences }).from(users).where(eq(users.id, userId));
  return row!.preferences;
}

async function seed(userId: string, preferences: unknown): Promise<void> {
  await getTestDb().update(users).set({ preferences: sql`${JSON.stringify(preferences)}::jsonb` }).where(eq(users.id, userId));
}

const shown = (groupIds: string[]) => ({ v: 1, groupIds });
const put = (who: Person, groupId: string) => who.send('PUT', `${PATH}/${groupId}`);
const remove = (who: Person, groupId: string) => who.send('DELETE', `${PATH}/${groupId}`);
async function readIds(who: Person): Promise<string[]> {
  const res = await who.send('GET', PATH);
  if (res.status !== 200) throw new Error(`GET ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { data: Array<{ id: string }> }).data.map((row) => row.id);
}

// Holds the user row locked until `count` other statements are waiting on it,
// so the requests are in flight together whatever the connection timing. A
// read-then-write implementation has read its stale copy by then.
async function raceOnRow<T>(userId: string, count: number, start: () => Promise<T>[]): Promise<T[]> {
  let locked!: () => void;
  let release!: () => void;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  const holder = getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`);
    locked();
    await released;
  });
  await isLocked;
  const requests = Promise.all(start());
  try {
    await vi.waitFor(async () => {
      const rows = await getTestDb().execute(sql`SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      expect(Number((rows as unknown as { waiting: number }[])[0]!.waiting)).toBeGreaterThanOrEqual(count);
    }, { timeout: 10_000, interval: 25 });
  } finally {
    release();
    await holder;
  }
  return requests;
}

describe('dashboard group writes', () => {
  runDb('PUT appends in order, a re-add is 200 with nothing changed, DELETE is idempotent', async () => {
    const f = await seedTwoPartners();
    const [a, b] = [await group({ orgId: f.p1.orgA }), await group({ orgId: f.p1.orgA })];
    const me = await orgPerson(f.p1.id, f.p1.orgA);
    await seed(me.id, { theme: 'dark' });

    expect(await (await put(me, a)).json()).toEqual({ data: { groupIds: [a] } });
    expect(await (await put(me, b.toUpperCase())).json()).toEqual({ data: { groupIds: [a, b] } });
    const again = await put(me, a);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ data: { groupIds: [a, b] } });
    expect(await stored(me.id)).toEqual({ theme: 'dark', dashboardGroups: shown([a, b]) });

    for (let i = 0; i < 2; i++) {
      const res = await remove(me, a);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: { groupIds: [b] } });
    }
    expect(await stored(me.id)).toEqual({ theme: 'dark', dashboardGroups: shown([b]) });
  });

  runDb('two concurrent PUTs of different groups both survive', async () => {
    const f = await seedTwoPartners();
    const [a, b] = [await group({ orgId: f.p1.orgA }), await group({ orgId: f.p1.orgA })];
    const me = await orgPerson(f.p1.id, f.p1.orgA);
    const results = await raceOnRow(me.id, 2, () => [put(me, a), put(me, b)]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(new Set((await stored(me.id)).dashboardGroups.groupIds)).toEqual(new Set([a, b]));
  });

  runDb('a PATCH /users/me carrying a stale dashboardGroups changes nothing in it', async () => {
    const f = await seedTwoPartners();
    const a = await group({ orgId: f.p1.orgA });
    const me = await orgPerson(f.p1.id, f.p1.orgA);
    expect((await put(me, a)).status).toBe(200);
    const res = await me.send('PATCH', '/users/me', { preferences: { theme: 'light', dashboardGroups: shown([]) } });
    expect(res.status).toBe(200);
    expect(await stored(me.id)).toEqual({ theme: 'light', dashboardGroups: shown([a]) });
  });

  runDb('a PUT and a list PATCH racing keep both', async () => {
    const f = await seedTwoPartners();
    const a = await group({ orgId: f.p1.orgA });
    const me = await orgPerson(f.p1.id, f.p1.orgA);
    const list = { v: 1, columns: [{ id: 'hostname', visible: true }], pageSize: 50 };
    const results = await raceOnRow(me.id, 2, () => [put(me, a), me.send('PATCH', '/users/me/preferences/lists/devices', list)]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await stored(me.id)).toEqual({ lists: { devices: list }, dashboardGroups: shown([a]) });
  });

  runDb(`the ${MAX_DASHBOARD_GROUPS + 1}th PUT is 409 and changes nothing`, async () => {
    const f = await seedTwoPartners();
    const ids: string[] = [];
    for (let i = 0; i <= MAX_DASHBOARD_GROUPS; i++) ids.push(await group({ orgId: f.p1.orgA }));
    const me = await orgPerson(f.p1.id, f.p1.orgA);
    for (const id of ids.slice(0, MAX_DASHBOARD_GROUPS)) expect((await put(me, id)).status).toBe(200);
    const before = await stored(me.id);

    const res = await put(me, ids[MAX_DASHBOARD_GROUPS]!);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'DASHBOARD_GROUPS_LIMIT' });
    expect(await stored(me.id)).toEqual(before);
    // At the cap, a group already shown is still a 200.
    expect((await put(me, ids[0]!)).status).toBe(200);
  });

  runDb('a PUT prunes a deleted group and a group in an organization the user lost', async () => {
    const f = await seedTwoPartners();
    const inA = await group({ orgId: f.p1.orgA });
    const inB = await group({ orgId: f.p1.orgB });
    const deleted = await group({ orgId: f.p1.orgA });
    const next = await group({ orgId: f.p1.orgA });
    const me = await partnerPerson(f.p1.id, 'selected', [f.p1.orgA, f.p1.orgB]);
    for (const id of [inA, inB, deleted]) expect((await put(me, id)).status).toBe(200);

    await getTestDb().delete(deviceGroups).where(eq(deviceGroups.id, deleted));
    await setPartnerAccess(me.id, 'selected', [f.p1.orgA]);

    const res = await put(me, next);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { groupIds: [inA, next] } });
  });

  runDb('a PUT that would push the row past 64 KB is 400 PREFERENCES_TOO_LARGE and changes nothing', async () => {
    const f = await seedTwoPartners();
    const a = await group({ orgId: f.p1.orgA });
    const me = await orgPerson(f.p1.id, f.p1.orgA);
    const before = { blob: 'x'.repeat(65_480) };
    await seed(me.id, before);
    const res = await put(me, a);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'PREFERENCES_TOO_LARGE' });
    expect(await stored(me.id)).toEqual(before);
  });

  runDb('a PUT on a group the caller cannot read is 404 and writes nothing', async () => {
    const f = await seedTwoPartners();
    const sibling = await group({ orgId: f.p1.orgB });
    const foreign = await group({ orgId: null, partnerId: f.p2.id });
    const me = await orgPerson(f.p1.id, f.p1.orgA);
    for (const id of [sibling, foreign, randomUUID()]) {
      const res = await put(me, id);
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'DEVICE_GROUP_NOT_FOUND' });
    }
    expect(await stored(me.id)).toBeNull();
  });

  runDb('a stored value the read shows as empty is replaced, not extended', async () => {
    const f = await seedTwoPartners();
    const [a, b] = [await group({ orgId: f.p1.orgA }), await group({ orgId: f.p1.orgA })];
    const me = await orgPerson(f.p1.id, f.p1.orgA);
    for (const malformed of [
      { v: 2, groupIds: [a] },
      { v: 1, groupIds: [a], extra: true },
      { v: 1, groupIds: [a, a.toUpperCase()] },
      { v: 1, groupIds: [a, 'not-a-group'] },
      { v: 1, groupIds: a },
    ]) {
      await seed(me.id, { dashboardGroups: malformed });
      expect({ malformed, ids: await readIds(me) }).toEqual({ malformed, ids: [] });
      expect({ malformed, body: await (await put(me, b)).json() }).toEqual({ malformed, body: { data: { groupIds: [b] } } });
    }
  });

  runDb('two concurrent PUTs at 7 groups: one is 200, the other 409, and 8 are stored', async () => {
    const f = await seedTwoPartners();
    const ids: string[] = [];
    for (let i = 0; i < MAX_DASHBOARD_GROUPS + 1; i++) ids.push(await group({ orgId: f.p1.orgA }));
    const me = await orgPerson(f.p1.id, f.p1.orgA);
    await seed(me.id, { dashboardGroups: shown(ids.slice(0, MAX_DASHBOARD_GROUPS - 1)) });
    const results = await raceOnRow(me.id, 2, () => [put(me, ids[MAX_DASHBOARD_GROUPS - 1]!), put(me, ids[MAX_DASHBOARD_GROUPS]!)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await stored(me.id)).dashboardGroups.groupIds).toHaveLength(MAX_DASHBOARD_GROUPS);
  });

  runDb('at the cap, a PUT takes the slot of a stored group that was deleted', async () => {
    const f = await seedTwoPartners();
    const ids: string[] = [];
    for (let i = 0; i < MAX_DASHBOARD_GROUPS + 1; i++) ids.push(await group({ orgId: f.p1.orgA }));
    const me = await orgPerson(f.p1.id, f.p1.orgA);
    await seed(me.id, { dashboardGroups: shown(ids.slice(0, MAX_DASHBOARD_GROUPS)) });
    await getTestDb().delete(deviceGroups).where(eq(deviceGroups.id, ids[2]!));
    const res = await put(me, ids[MAX_DASHBOARD_GROUPS]!);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { groupIds: [...ids.slice(0, MAX_DASHBOARD_GROUPS).filter((id) => id !== ids[2]), ids[MAX_DASHBOARD_GROUPS]] } });
  });

  runDb('a site-restricted user cannot show a group of another site or a partner-wide group', async () => {
    const f = await seedTwoPartners();
    const otherSite = await group({ orgId: f.p1.orgA, siteId: f.p1.siteA2 });
    const orgWide = await group({ orgId: f.p1.orgA });
    const wide = await group({ orgId: null, partnerId: f.p1.id });
    const own = await group({ orgId: f.p1.orgA, siteId: f.p1.siteA1 });
    const me = await orgPerson(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    for (const id of [otherSite, orgWide, wide]) {
      const res = await put(me, id);
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'DEVICE_GROUP_NOT_FOUND' });
    }
    expect(await stored(me.id)).toBeNull();
    expect((await put(me, own)).status).toBe(200);
  });

  runDb('DELETE takes the id in any case', async () => {
    const f = await seedTwoPartners();
    const a = await group({ orgId: f.p1.orgA });
    const me = await orgPerson(f.p1.id, f.p1.orgA);
    expect((await put(me, a)).status).toBe(200);
    expect(await (await remove(me, a.toUpperCase())).json()).toEqual({ data: { groupIds: [] } });
  });

  runDb('writes only the caller row', async () => {
    const f = await seedTwoPartners();
    const a = await group({ orgId: f.p1.orgA });
    const me = await orgPerson(f.p1.id, f.p1.orgA);
    const other = await orgPerson(f.p1.id, f.p1.orgA);
    await seed(other.id, { theme: 'dark' });
    expect((await put(me, a)).status).toBe(200);
    expect((await remove(me, a)).status).toBe(200);
    expect(await stored(other.id)).toEqual({ theme: 'dark' });
  });
});

describe('dashboard group read', () => {
  runDb('GET omits a deleted group, an org group outside a site-restricted user\'s sites, and a partner group after partner access is none', async () => {
    const f = await seedTwoPartners();
    // Site-restricted organization user.
    const siteA1 = await group({ orgId: f.p1.orgA, siteId: f.p1.siteA1 });
    const siteA2 = await group({ orgId: f.p1.orgA, siteId: f.p1.siteA2 });
    const deleted = await group({ orgId: f.p1.orgA, siteId: f.p1.siteA1 });
    const restricted = await orgPerson(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    await seed(restricted.id, { dashboardGroups: shown([siteA2, deleted, siteA1]) });
    await getTestDb().delete(deviceGroups).where(eq(deviceGroups.id, deleted));
    const res = await restricted.send('GET', PATH);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: Array<{ id: string }> }).data.map((row) => row.id)).toEqual([siteA1]);
    // Left out, not removed: the read writes nothing.
    expect((await stored(restricted.id)).dashboardGroups.groupIds).toHaveLength(3);

    // Partner user whose partner access becomes none.
    const wide = await group({ orgId: null, partnerId: f.p1.id });
    const orgGroup = await group({ orgId: f.p1.orgA });
    const partner = await partnerPerson(f.p1.id);
    for (const id of [wide, orgGroup]) expect((await put(partner, id)).status).toBe(200);
    expect(await readIds(partner)).toEqual([wide, orgGroup]);
    await setPartnerAccess(partner.id, 'none');
    expect(await readIds(partner)).toEqual([]);
  });

  runDb('GET answers the group fields, and evaluation null for a partner group read in an organization session', async () => {
    const f = await seedTwoPartners();
    const wide = await group({ orgId: null, partnerId: f.p1.id, name: 'All laptops' });
    const own = await group({ orgId: f.p1.orgA, siteId: f.p1.siteA1, name: 'Front desk' });
    const me = await orgPerson(f.p1.id, f.p1.orgA);
    for (const id of [own, wide]) expect((await put(me, id)).status).toBe(200);
    const { data } = (await (await me.send('GET', PATH)).json()) as { data: Array<Record<string, unknown>> };
    expect(data).toEqual([
      { id: own, name: 'Front desk', ownerScope: 'organization', orgId: f.p1.orgA, siteId: f.p1.siteA1, type: 'static', evaluation: expect.objectContaining({ state: 'current' }) },
      { id: wide, name: 'All laptops', ownerScope: 'partner', orgId: null, siteId: null, type: 'static', evaluation: null },
    ]);
    // The same partner group read by a partner user is not redacted.
    const partner = await partnerPerson(f.p1.id);
    expect((await put(partner, wide)).status).toBe(200);
    const partnerRead = (await (await partner.send('GET', PATH)).json()) as { data: Array<Record<string, unknown>> };
    expect(partnerRead.data[0]!.evaluation).not.toBeNull();
  });

  runDb('GET writes nothing', async () => {
    const f = await seedTwoPartners();
    const a = await group({ orgId: f.p1.orgA });
    const me = await orgPerson(f.p1.id, f.p1.orgA);
    expect((await put(me, a)).status).toBe(200);
    // A stored group the caller can no longer read would be pruned by a write.
    await getTestDb().delete(deviceGroups).where(eq(deviceGroups.id, a));
    const row = async () => (await getTestDb().execute(sql`SELECT updated_at::text AS "updatedAt", preferences::text AS bytes, xmin::text AS version FROM users WHERE id = ${me.id}`))[0];
    const before = await row();
    expect((await me.send('GET', PATH)).status).toBe(200);
    expect(await row()).toEqual(before);
  });
});

describe('dashboard counts equal the Devices list', () => {
  /**
   * Members: one in each organization site, plus a decommissioned one, a Quick
   * Support one and one in site A2. Every caller reads both groups.
   */
  async function fixture(f: TwoPartners) {
    const [a1, a2, decommissioned, quickSupport, b1] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA2 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'decommissioned' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, isEphemeral: true },
      { orgId: f.p1.orgB, siteId: f.p1.siteB1 },
    ]);
    const all = [a1, a2, decommissioned, quickSupport].map((deviceId) => ({ deviceId: deviceId!, orgId: f.p1.orgA }));
    const siteGroup = await group({ orgId: f.p1.orgA, siteId: f.p1.siteA1 });
    await members(siteGroup, all);
    const wide = await group({ orgId: null, partnerId: f.p1.id });
    await members(wide, [...all, { deviceId: b1!, orgId: f.p1.orgB }]);
    return { siteGroup, wide };
  }

  // The request W2b's card sends (plan contract C3) and the list state its link opens.
  const groupReference = (id: string) => ({ operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: id }] });
  const listState = (scope: Record<string, unknown>, id: string) => ({ scope, class: 'agent', filter: groupReference(id), page: 1, pageSize: 50 });
  const countsRequest = (scope: Record<string, unknown>, ids: string[]) => ({
    query: { scope, class: 'agent', page: 1, pageSize: 50 },
    counts: ids.map((id, i) => ({ key: `g${i}`, filter: groupReference(id) })),
  });

  async function expectParity(who: Person, scope: Record<string, unknown>, expected: Record<string, number>) {
    // The card shows what the read answers; counts are read for those groups only.
    const ids = await readIds(who);
    expect(ids).toEqual(Object.keys(expected));
    const countsRes = await who.send('POST', '/devices/query/counts', countsRequest(scope, ids));
    if (countsRes.status !== 200) throw new Error(`counts ${countsRes.status}: ${await countsRes.text()}`);
    const { counts } = (await countsRes.json()) as { counts: Record<string, number> };
    for (const [i, id] of ids.entries()) {
      const listRes = await who.send('POST', '/devices/query', listState(scope, id));
      if (listRes.status !== 200) throw new Error(`list ${listRes.status}: ${await listRes.text()}`);
      const list = (await listRes.json()) as { data: unknown[]; pagination: { total: number } };
      expect({ id, count: counts[`g${i}`] }).toEqual({ id, count: list.pagination.total });
      expect(list.data).toHaveLength(list.pagination.total);
      expect(list.pagination.total).toBe(expected[id]);
    }
  }

  runDb('an organization user', async () => {
    const f = await seedTwoPartners();
    const { siteGroup, wide } = await fixture(f);
    const me = await orgPerson(f.p1.id, f.p1.orgA);
    for (const id of [siteGroup, wide]) expect((await put(me, id)).status).toBe(200);
    // a1, a2: the decommissioned and Quick Support members are not listed;
    // the partner-wide group counts only this organization's members.
    await expectParity(me, {}, { [siteGroup]: 2, [wide]: 2 });
    await expectParity(me, { orgIds: [f.p1.orgA] }, { [siteGroup]: 2, [wide]: 2 });
  });

  runDb('a site-restricted user', async () => {
    const f = await seedTwoPartners();
    const { siteGroup } = await fixture(f);
    const me = await orgPerson(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    expect((await put(me, siteGroup)).status).toBe(200);
    // a2 sits in a site outside the user's sites.
    await expectParity(me, {}, { [siteGroup]: 1 });
  });

  runDb('an organization user with their partner\'s partner-wide group', async () => {
    const f = await seedTwoPartners();
    const { wide } = await fixture(f);
    const me = await orgPerson(f.p1.id, f.p1.orgB);
    expect((await put(me, wide)).status).toBe(200);
    await expectParity(me, {}, { [wide]: 1 });
  });

  runDb('a partner user in all organizations', async () => {
    const f = await seedTwoPartners();
    const { siteGroup, wide } = await fixture(f);
    const me = await partnerPerson(f.p1.id);
    for (const id of [siteGroup, wide]) expect((await put(me, id)).status).toBe(200);
    await expectParity(me, {}, { [siteGroup]: 2, [wide]: 3 });
    // One organization selected in the switcher.
    await expectParity(me, { orgIds: [f.p1.orgB] }, { [siteGroup]: 0, [wide]: 1 });
  });
});
