/**
 * GET /security/scans against real Postgres: the newest scans of all devices the
 * caller may see. Each kind of caller has scans on more than thirty devices, so
 * that a list which reads only the first devices cannot pass.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, arrayContains, eq, sql } from 'drizzle-orm';

import { deviceCommands, devices, organizationUsers, partnerUsers, securityScans, securityScanSweeps, users } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { securityRoutes } from '../../routes/security';
import { clearPermissionCache } from '../../services/permissions';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createOrganization,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
  setupTestEnvironment,
} from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Item = {
  id: string; deviceId: string; deviceName: string; deviceDisplayName: string | null; orgId: string; orgName: string | null;
  status: string; sweepId: string | null; failureReason: string | null; waitingForDevice: boolean; startedAt: string | null; finishedAt: string | null;
};
type Body = { data: Item[]; pagination: { page: number; limit: number; total: number; totalPages: number }; asOf: string; error?: string };

const app = new Hono();
app.use(authMiddleware);
app.route('/security', securityRoutes);

async function call(token: string, path: string, method = 'GET') {
  const res = await app.request(`/security${path}`, { method, headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Body };
}

const tokenFor = (user: { id: string; email: string }, roleId: string, scope: 'organization' | 'partner', partnerId: string, orgId: string | null) =>
  createAccessToken({ sub: user.id, email: user.email, roleId, orgId, partnerId, scope, mfa: false, aep: 1, mep: 1, sid: randomUUID() });

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

async function addDevices(
  orgId: string, siteId: string, label: string, count: number,
  extra: Partial<Pick<typeof devices.$inferInsert, 'status' | 'isEphemeral'>> = {},
  db: Pick<ReturnType<typeof getTestDb>, 'insert'> = getTestDb(),
) {
  return db.insert(devices).values(Array.from({ length: count }, (_, i) => ({
    orgId, siteId, agentId: `${label}-${i}-${randomUUID()}`, hostname: `${label}-${String(i).padStart(2, '0')}`,
    osType: 'windows' as const, osVersion: '11', architecture: 'x86_64', agentVersion: 'test', status: 'online' as const, ...extra,
  }))).returning({ id: devices.id, orgId: devices.orgId, hostname: devices.hostname });
}

type Device = Awaited<ReturnType<typeof addDevices>>[number];

async function addScans(rows: Array<{ device: Device; status?: string; startedAt?: Date; completedAt?: Date | null; commandId?: string; sweepId?: string }>) {
  return getTestDb().insert(securityScans).values(rows.map(({ device, status = 'completed', startedAt = minutesAgo(60), completedAt, commandId, sweepId }) => ({
    deviceId: device.id, orgId: device.orgId, scanType: 'quick', status, startedAt, commandId, sweepId,
    completedAt: completedAt !== undefined ? completedAt : ['queued', 'running'].includes(status) ? null : new Date(startedAt.getTime() + 30_000),
  }))).returning({ id: securityScans.id, deviceId: securityScans.deviceId });
}

/** Organization one has two sites, two has one, three is of the same partner, foreign of another. One finished scan a device. */
async function seedFleet() {
  const env = await setupTestEnvironment({ scope: 'partner' });
  const partnerId = env.partner.id;
  const one = env.organization;
  const two = await createOrganization({ partnerId, name: 'Two' });
  const three = await createOrganization({ partnerId, name: 'Three' });
  const foreign = await setupTestEnvironment({ scope: 'organization' });
  const secondSite = await createSite({ orgId: one.id, name: 'second' });
  const siteTwo = await createSite({ orgId: two.id });
  const siteThree = await createSite({ orgId: three.id });

  const groups = {
    firstSite: await addDevices(one.id, env.site.id, 'one-first', 33),
    secondSite: await addDevices(one.id, secondSite.id, 'one-second', 31),
    two: await addDevices(two.id, siteTwo.id, 'two', 34),
    three: await addDevices(three.id, siteThree.id, 'three', 32),
    foreign: await addDevices(foreign.organization.id, foreign.site.id, 'foreign', 31),
  };
  let minute = 60;
  for (const group of Object.values(groups)) {
    await addScans(group.map((device) => ({ device, startedAt: minutesAgo((minute += 1)) })));
  }

  const makeUser = async (orgId: string | null) => createUser({ partnerId, orgId, email: `scans-${randomUUID()}@example.com` });
  const limited = await makeUser(null);
  await assignUserToPartner(limited.id, partnerId, env.role.id, 'selected');
  await getTestDb().update(partnerUsers).set({ orgIds: [one.id, two.id] }).where(eq(partnerUsers.userId, limited.id));
  const orgRole = await createRole({ scope: 'organization', orgId: one.id, partnerId });
  await grantRolePermissions(orgRole.id, [{ resource: '*', action: '*' }]);
  const orgUser = await makeUser(one.id);
  const siteUser = await makeUser(one.id);
  for (const user of [orgUser, siteUser]) await assignUserToOrganization(user.id, one.id, orgRole.id);
  await getTestDb().update(organizationUsers).set({ siteIds: [env.site.id] })
    .where(and(eq(organizationUsers.userId, siteUser.id), eq(organizationUsers.orgId, one.id)));
  for (const user of [limited, orgUser, siteUser]) await clearPermissionCache(user.id);

  return {
    env, one, two, three, foreign, groups,
    tokens: {
      partner: env.token,
      limited: await tokenFor(limited, env.role.id, 'partner', partnerId, null),
      org: await tokenFor(orgUser, orgRole.id, 'organization', partnerId, one.id),
      site: await tokenFor(siteUser, orgRole.id, 'organization', partnerId, one.id),
    },
  };
}

async function everyPage(token: string, filters: string, limit = 20) {
  const first = await call(token, `/scans?limit=${limit}${filters}`);
  expect(first.status).toBe(200);
  const items = [...first.body.data];
  for (let page = 2; page <= first.body.pagination.totalPages; page += 1) {
    const next = await call(token, `/scans?limit=${limit}${filters}&page=${page}&asOf=${encodeURIComponent(first.body.asOf)}`);
    expect(next.status).toBe(200);
    expect(next.body.pagination.total).toBe(first.body.pagination.total);
    items.push(...next.body.data);
  }
  return { items, total: first.body.pagination.total };
}

const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();
const deviceIds = (rows: Item[]) => rows.map((row) => row.deviceId).sort();

describe('GET /security/scans', () => {
  let fleet: Awaited<ReturnType<typeof seedFleet>>;
  // The setup empties the tables before each test.
  beforeEach(async () => { if (process.env.DATABASE_URL) fleet = await seedFleet(); });

  runDb('shows each caller the scans of every device they may see, and of no other', async () => {
    const { firstSite, secondSite, two, three } = fleet.groups;
    const expected = {
      partner: [...firstSite, ...secondSite, ...two, ...three],
      limited: [...firstSite, ...secondSite, ...two],
      org: [...firstSite, ...secondSite],
      site: firstSite,
    };
    for (const [caller, seen] of Object.entries(expected)) {
      const { items, total } = await everyPage(fleet.tokens[caller as keyof typeof expected], '');
      expect(seen.length, caller).toBeGreaterThan(30);
      expect(total, caller).toBe(seen.length);
      expect(deviceIds(items), caller).toEqual(ids(seen));
    }
  });

  runDb('applies the organization of the request, and refuses one the caller has no access to', async () => {
    const two = await everyPage(fleet.tokens.partner, `&orgId=${fleet.two.id}`);
    expect(deviceIds(two.items)).toEqual(ids(fleet.groups.two));
    expect(new Set(two.items.map((item) => item.orgName))).toEqual(new Set(['Two']));

    expect((await call(fleet.tokens.limited, `/scans?orgId=${fleet.three.id}`)).status).toBe(403);
    expect((await call(fleet.tokens.org, `/scans?orgId=${fleet.two.id}`)).status).toBe(403);
    expect((await call(fleet.tokens.partner, `/scans?orgId=${fleet.foreign.organization.id}`)).status).toBe(403);
  });

  runDb('filters by device; a device outside the caller\'s sites or organizations has nothing to show', async () => {
    const mine = fleet.groups.firstSite[0]!;
    const own = await call(fleet.tokens.site, `/scans?deviceId=${mine.id}`);
    expect(own.body.data.map((item) => item.deviceId)).toEqual([mine.id]);
    expect(own.body.data[0]).toMatchObject({ deviceName: mine.hostname, orgId: fleet.one.id });

    for (const other of [fleet.groups.secondSite[0]!, fleet.groups.two[0]!, fleet.groups.foreign[0]!]) {
      const { status, body } = await call(fleet.tokens.site, `/scans?deviceId=${other.id}`);
      expect(status).toBe(200);
      expect(body.pagination.total).toBe(0);
    }
  });

  runDb('tells running from ended scans, newest first, and names one that waits for its device', async () => {
    const [a, b, c, d] = fleet.groups.two as [Device, Device, Device, Device];
    const [pending, sent] = await getTestDb().insert(deviceCommands).values([
      { deviceId: b.id, type: 'security_scan', payload: {}, status: 'pending' },
      { deviceId: c.id, type: 'security_scan', payload: {}, status: 'sent' },
    ]).returning({ id: deviceCommands.id });
    const made = await addScans([
      { device: a, status: 'queued', startedAt: minutesAgo(1) },
      { device: b, status: 'running', startedAt: minutesAgo(2), commandId: pending!.id },
      { device: c, status: 'running', startedAt: minutesAgo(3), commandId: sent!.id },
      ...['failed', 'timed_out', 'cancelled', 'expired'].map((status, i) => ({ device: d, status, startedAt: minutesAgo(4 + i) })),
    ]);
    const madeIds = made.map((scan) => scan.id);

    const active = (await call(fleet.tokens.partner, '/scans?state=active')).body;
    expect(active.data.map((item) => item.id)).toEqual(madeIds.slice(0, 3));
    expect(active.data.map((item) => item.waitingForDevice)).toEqual([false, true, false]);
    expect(active.pagination.total).toBe(3);

    const ended = (await call(fleet.tokens.partner, '/scans?state=ended&limit=100')).body;
    expect(ended.data.slice(0, 4).map((item) => item.id)).toEqual(madeIds.slice(3));
    expect(ended.pagination.total).toBe(130 + 4);
    const times = ended.data.map((item) => Date.parse(item.startedAt!));
    expect(times).toEqual([...times].sort((x, y) => y - x));

    expect((await call(fleet.tokens.partner, '/scans?limit=3')).body.data.map((item) => item.id)).toEqual(madeIds.slice(0, 3));
  });

  runDb('pages without gaps or repeats while scans start and end', async () => {
    const token = fleet.tokens.partner;
    const { firstSite, two } = fleet.groups;
    const [running] = await addScans([{ device: two[0]!, status: 'running', startedAt: minutesAgo(90) }]);
    const before = (await everyPage(token, '&state=ended', 100)).items.map((item) => item.id);

    const first = (await call(token, '/scans?state=ended&limit=25')).body;
    const seen = first.data.map((item) => item.id);
    for (let page = 2; page <= first.pagination.totalPages; page += 1) {
      // New scans arrive at the top, and one that ran since long ago ends in the middle.
      const now = new Date(Date.parse(first.asOf) + page * 1000);
      await addScans(firstSite.slice(0, 5).map((device) => ({ device, startedAt: now, completedAt: now })));
      if (page === 2) {
        await getTestDb().update(securityScans).set({ status: 'completed', completedAt: now }).where(eq(securityScans.id, running!.id));
      }
      const { body } = await call(token, `/scans?state=ended&limit=25&page=${page}&asOf=${encodeURIComponent(first.asOf)}`);
      expect(body.asOf).toBe(first.asOf);
      seen.push(...body.data.map((item) => item.id));
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(before);
  });

  runDb('orders scans of one moment the same on every page', async () => {
    const at = minutesAgo(5);
    await addScans(fleet.groups.three.map((device) => ({ device, startedAt: at })));
    const { items } = await everyPage(fleet.tokens.partner, `&orgId=${fleet.three.id}`, 7);
    expect(items).toHaveLength(64);
    expect(new Set(items.map((item) => item.id)).size).toBe(64);
  });

  runDb('leaves out a removed device, and shows a moved one in the organization it is in now', async () => {
    const [gone] = await addDevices(fleet.two.id, (await createSite({ orgId: fleet.two.id, name: 'x' })).id, 'gone', 1, { status: 'decommissioned' });
    await addScans([{ device: gone! }]);
    expect((await call(fleet.tokens.partner, `/scans?deviceId=${gone!.id}`)).body.pagination.total).toBe(0);

    const moved = fleet.groups.secondSite[0]!;
    const site = await createSite({ orgId: fleet.two.id, name: 'arrivals' });
    await getTestDb().update(securityScans).set({ orgId: fleet.two.id }).where(eq(securityScans.deviceId, moved.id));
    await getTestDb().update(devices).set({ orgId: fleet.two.id, siteId: site.id }).where(eq(devices.id, moved.id));
    const there = (await call(fleet.tokens.partner, `/scans?deviceId=${moved.id}&orgId=${fleet.two.id}`)).body;
    expect(there.data).toHaveLength(1);
    expect(there.data[0]).toMatchObject({ orgId: fleet.two.id, orgName: 'Two' });
    expect((await call(fleet.tokens.org, `/scans?deviceId=${moved.id}`)).body.pagination.total).toBe(0);
  });

  runDb('shows the devices of the device list: a quarantined one, but no Quick Support session and no parked device', async () => {
    const { env, one } = fleet;
    const partnerId = env.partner.id;
    const [quarantined] = await addDevices(one.id, env.site.id, 'quarantined', 1, { status: 'quarantined' });
    const [session] = await addDevices(one.id, env.site.id, 'session', 1, { isEphemeral: true });
    const holding = await createOrganization({ partnerId, name: 'Holding', type: 'unassigned_pool' });
    const holdingSite = await createSite({ orgId: holding.id });
    // Only enrollment admission may create a device in a holding org.
    const [parked] = await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('breeze.parked_device_admission', 'enrollment', true)`);
      return addDevices(holding.id, holdingSite.id, 'parked', 1, {}, tx);
    });
    await addScans([quarantined!, session!, parked!].map((device) => ({ device, status: 'running', startedAt: minutesAgo(1) })));

    const platformUser = await createUser({ partnerId, orgId: null, email: `scans-${randomUUID()}@example.com` });
    await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, platformUser.id));
    const role = await createRole({ scope: 'system' });
    await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
    const platform = await createAccessToken({
      sub: platformUser.id, email: platformUser.email, roleId: role.id, orgId: null, partnerId: null, scope: 'system', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
    });
    for (const [caller, token] of Object.entries({ ...fleet.tokens, platform })) {
      const { status, body } = await call(token, '/scans?state=active');
      expect(status, caller).toBe(200);
      expect(body.data.map((item) => item.deviceName), caller).toEqual([quarantined!.hostname]);
      expect(body.pagination.total, caller).toBe(1);
    }
    // The platform user has the scans of every partner.
    expect((await call(platform, `/scans?orgId=${fleet.foreign.organization.id}`)).body.pagination.total).toBe(31);
  });

  runDb('a caller limited to no site has nothing to show, with any filter', async () => {
    const siteUserId = (await getTestDb().select({ id: organizationUsers.userId }).from(organizationUsers)
      .where(and(eq(organizationUsers.orgId, fleet.one.id), arrayContains(organizationUsers.siteIds, [fleet.env.site.id]))))[0]!.id;
    await getTestDb().update(organizationUsers).set({ siteIds: [] }).where(eq(organizationUsers.userId, siteUserId));
    await clearPermissionCache(siteUserId);
    for (const filters of ['', '&state=active', '&state=ended', `&orgId=${fleet.one.id}`, `&deviceId=${fleet.groups.firstSite[0]!.id}`]) {
      const { status, body } = await call(fleet.tokens.site, `/scans?limit=5${filters}`);
      expect(status, filters).toBe(200);
      expect(body.data, filters).toEqual([]);
      expect(body.pagination, filters).toMatchObject({ total: 0, totalPages: 1 });
    }
  });

  /** A finished sweep of an organization, with the numbers its row shows. */
  const addSweep = async (orgId: string) => (await getTestDb().insert(securityScanSweeps).values({
    orgId, groupId: randomUUID(), ruleSetIds: [randomUUID()], ruleSetPins: [], scanType: 'quick', scope: { kind: 'all' }, targetedCount: 4, state: 'completed',
    origin: 'web', expiresAt: new Date(Date.now() + 3_600_000), dedupeKey: randomUUID(), createdBy: fleet.env.user.id,
  }).returning({ id: securityScanSweeps.id }))[0]!.id;

  runDb('lists the failed scans a sweep counts, and only of the devices the caller may see', async () => {
    const { firstSite, secondSite, two } = fleet.groups;
    const [mine, other, elsewhere] = [await addSweep(fleet.one.id), await addSweep(fleet.one.id), await addSweep(fleet.two.id)];
    await addScans([
      { device: firstSite[0]!, status: 'failed', sweepId: mine },
      { device: firstSite[1]!, status: 'failed', sweepId: mine },
      { device: secondSite[0]!, status: 'failed', sweepId: mine },
      { device: firstSite[2]!, status: 'completed', sweepId: mine },
      { device: firstSite[3]!, status: 'timed_out', sweepId: mine },
      { device: firstSite[0]!, status: 'failed', sweepId: other },
      { device: firstSite[1]!, status: 'failed' },
      { device: two[0]!, status: 'failed', sweepId: elsewhere },
    ]);
    const expected: Record<string, Device[]> = {
      partner: [firstSite[0]!, firstSite[1]!, secondSite[0]!],
      limited: [firstSite[0]!, firstSite[1]!, secondSite[0]!],
      org: [firstSite[0]!, firstSite[1]!, secondSite[0]!],
      site: [firstSite[0]!, firstSite[1]!],
    };
    for (const [caller, seen] of Object.entries(expected)) {
      const token = fleet.tokens[caller as keyof typeof fleet.tokens];
      const { body } = await call(token, `/scans?state=ended&status=failed&sweepId=${mine}`);
      expect(deviceIds(body.data), caller).toEqual(ids(seen));
      expect(body.data.every((item) => item.status === 'failed' && item.sweepId === mine), caller).toBe(true);
      // The number on the sweep's row and the list it opens are of the same scans.
      const sweep = (await call(token, `/sweeps/${mine}`)).body as unknown as { data: { progress: { failed: number } } };
      expect(sweep.data.progress.failed, caller).toBe(body.pagination.total);
    }
    expect((await call(fleet.tokens.partner, `/scans?sweepId=${mine}`)).body.pagination.total).toBe(5);
    // A sweep of another organization is no way around the limits of the list.
    for (const caller of ['org', 'site'] as const) {
      expect((await call(fleet.tokens[caller], `/scans?sweepId=${elsewhere}`)).body.data, caller).toEqual([]);
    }
    expect((await call(fleet.tokens.partner, `/scans?orgId=${fleet.two.id}&sweepId=${mine}`)).body.data).toEqual([]);
  });

  runDb('pages the scans of one ended status as they were, while one of them ends', async () => {
    const { firstSite } = fleet.groups;
    for (const filters of ['&status=failed', '&state=ended&status=failed']) {
      const sweep = await addSweep(fleet.one.id);
      const failed = await addScans(firstSite.slice(0, 5).map((device, i) => ({ device, status: 'failed', startedAt: minutesAgo(10 + i), sweepId: sweep })));
      // It began after them: when it fails, it stands at the top of the first page.
      const [running] = await addScans([{ device: firstSite[5]!, status: 'running', startedAt: minutesAgo(5), sweepId: sweep }]);
      const path = `/scans?limit=3&sweepId=${sweep}${filters}`;
      const first = (await call(fleet.tokens.partner, path)).body;
      const now = new Date(Date.parse(first.asOf) + 1000);
      await getTestDb().update(securityScans).set({ status: 'failed', completedAt: now }).where(eq(securityScans.id, running!.id));
      const second = (await call(fleet.tokens.partner, `${path}&page=2&asOf=${encodeURIComponent(first.asOf)}`)).body;
      expect([...first.data, ...second.data].map((item) => item.id), filters).toEqual(failed.map((scan) => scan.id));
      expect(second.pagination.total, filters).toBe(5);
    }
  });

  runDb('joins state and status: a status of the other state has nothing, and one without a state is found', async () => {
    const [a, b] = fleet.groups.two as [Device, Device];
    const sweep = await addSweep(fleet.two.id);
    const [failed, running] = await addScans([
      { device: a, status: 'failed', startedAt: minutesAgo(2), sweepId: sweep },
      { device: b, status: 'running', startedAt: minutesAgo(1), sweepId: sweep },
    ]);
    for (const [filters, expected] of [
      ['state=ended&status=failed', [failed!.id]], ['state=active&status=failed', []], ['status=failed', [failed!.id]],
      ['state=active&status=running', [running!.id]], ['state=ended&status=running', []], ['status=running', [running!.id]],
    ] as const) {
      const { body } = await call(fleet.tokens.partner, `/scans?sweepId=${sweep}&${filters}`);
      expect(body.data.map((item) => item.id), filters).toEqual(expected);
    }
  });

  runDb('says why a scan failed where its device said so', async () => {
    const [a, b, c, d] = fleet.groups.two as [Device, Device, Device, Device];
    const command = (device: Device, result: unknown, submittedOrgId: string | null = fleet.two.id) =>
      ({ deviceId: device.id, type: 'security_scan', payload: {}, status: 'failed', result, submittedOrgId });
    const reason = 'custom scan requires one or more paths';
    const [told, silent, former, fine] = await getTestDb().insert(deviceCommands).values([
      command(a, { status: 'failed', error: reason }),
      command(b, { status: 'failed' }),
      // Queued while the device was in another organization: that one's answer.
      command(c, { status: 'failed', error: 'C:\\Former\\Customer' }, fleet.one.id),
      command(d, { status: 'completed', error: 'not a failure' }),
    ]).returning({ id: deviceCommands.id });
    await addScans([
      { device: a, status: 'failed', startedAt: minutesAgo(1), commandId: told!.id },
      { device: b, status: 'failed', startedAt: minutesAgo(2), commandId: silent!.id },
      { device: c, status: 'failed', startedAt: minutesAgo(3), commandId: former!.id },
      { device: d, status: 'completed', startedAt: minutesAgo(4), commandId: fine!.id },
    ]);
    const { body } = await call(fleet.tokens.partner, `/scans?state=ended&orgId=${fleet.two.id}&limit=4`);
    expect(body.data.map((item) => item.failureReason)).toEqual([reason, null, null, null]);
  });

  runDb('a caller without organizations has an empty list, not a failure', async () => {
    await getTestDb().update(partnerUsers).set({ orgAccess: 'none' }).where(eq(partnerUsers.userId, fleet.env.user.id));
    await clearPermissionCache(fleet.env.user.id);
    const { status, body } = await call(fleet.tokens.partner, '/scans');
    expect(status).toBe(200);
    expect(body.data).toEqual([]);
    expect(body.pagination).toMatchObject({ total: 0, totalPages: 1 });
  });

  runDb('a scan it shows can be cancelled', async () => {
    const last = fleet.groups.two.at(-1)!;
    await addScans([{ device: last, status: 'queued', startedAt: minutesAgo(1) }]);
    const [shown] = (await call(fleet.tokens.partner, '/scans?state=active')).body.data;
    expect((await call(fleet.tokens.partner, `/scans/${shown!.id}/cancel`, 'POST')).status).toBe(200);
    expect((await call(fleet.tokens.partner, '/scans?state=active')).body.data).toEqual([]);
    expect((await call(fleet.tokens.partner, `/scans?state=ended&deviceId=${last.id}`)).body.data[0]).toMatchObject({ id: shown!.id, status: 'cancelled' });
  });

  runDb('needs the permission the scans of one device need, and refuses what it cannot read', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: [{ resource: 'tickets', action: 'read' }] });
    expect((await call(env.token, '/scans')).status).toBe(403);
    expect((await call(env.token, `/scans/${randomUUID()}`)).status).toBe(403);
    for (const bad of ['asOf=yesterday', 'state=done', 'deviceId=x', 'sweepId=x', 'status=broken']) {
      expect((await call(fleet.tokens.partner, `/scans?${bad}`)).status, bad).toBe(400);
    }
  });
});
