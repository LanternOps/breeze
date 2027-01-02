/**
 * #14572: policy sets and monitor resolutions read for many devices at once
 * equal the ones read device by device, against real Postgres: in the workers'
 * system context, and through the route that lists a monitor's devices for its callers.
 */
import './setup';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

const recorder = vi.hoisted(() => ({ queries: null as string[] | null }));

// Records what the request pool sends; fixtures use the superuser test client.
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) =>
    original(url, options?.connection?.application_name === 'breeze-api'
      ? { ...options, debug: (_connection: number, query: string) => { recorder.queries?.push(query); } }
      : options);
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

// Runs between the read of the devices and the read of their policies.
const beforeSets = vi.hoisted(() => ({ run: null as (() => Promise<unknown>) | null }));
vi.mock('../../services/devicePolicySetBatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/devicePolicySetBatch')>();
  return {
    ...actual,
    loadDevicePolicySets: async (...args: Parameters<typeof actual.loadDevicePolicySets>) => {
      await beforeSets.run?.();
      return actual.loadDevicePolicySets(...args);
    },
  };
});

import { withDbAccessContext, type DbAccessContext } from '../../db';
import { devices, deviceTimeStatus } from '../../db/schema';
import { monitorDefinitionRoutes } from '../../routes/monitorDefinitions';
import { timeStatusRoutes } from '../../routes/timeStatus';
import { loadDeviceHierarchies, loadDeviceHierarchy } from '../../services/deviceHierarchy';
import { DevicePolicySetFeatureNotReadError, loadDevicePolicySet, requireFeatureRead } from '../../services/devicePolicySet';
import { loadDevicePolicySets, POLICY_SET_BATCH_SIZE } from '../../services/devicePolicySetBatch';
import { resolveSystemProtectionForDevice } from '../../services/featureConfigResolver';
import { resolveMonitorsForDevices } from '../../services/monitors/monitorBatchResolver';
import { resolveMonitorsForDevice, type MonitorResolution } from '../../services/monitors/monitorResolver';
import { resolveDeviceTimeSyncSettings } from '../../services/timeSync/settings';
import { getDeviceTimeStatusView, getDeviceTimeStatusViews } from '../../services/timeSync/view';
import {
  alertDevice, alertMonitor, alertPolicy, alertTenant, orgOwned, partnerOwned, reviewedGroup, staticGroup, type MonitorShape,
} from './alertEvaluationFixtures';
import { createOrganization, createSite } from './db-utils';
import { orgCaller, partnerCaller, type Caller } from './deviceListQuery.fixtures';
import { policyWinnerFleet } from './policyWinnerFleet';
import { orgCtxFor, seedDevice, seedPolicy, sys, SYSTEM_CTX, type SeedAssignment, type SeedLink } from './policySetFixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const GONE = '00000000-0000-4000-8000-000000014572';

/** Neither read orders the monitors, and no caller depends on it. */
const sorted = (r: MonitorResolution | undefined) => (r?.kind === 'resolved'
  ? { ...r, monitors: [...r.monitors].sort((a, b) => a.monitorId.localeCompare(b.monitorId)) }
  : r);

/** Every device resolved both ways; returns `device: level[ off]` per monitor of the batch's answer. */
async function agreed(deviceIds: string[]): Promise<string[][]> {
  const batch = await sys(() => resolveMonitorsForDevices(deviceIds));
  expect(batch.size).toBe(new Set(deviceIds).size);
  for (const id of deviceIds) {
    expect(sorted(batch.get(id))).toEqual(sorted(await sys(() => resolveMonitorsForDevice(id))));
  }
  return deviceIds.map((id) => {
    const r = batch.get(id)!;
    return r.kind === 'resolved' ? r.monitors.map((m) => `${m.sourceLevel}${m.enabled ? '' : ' off'}`).sort() : [r.kind];
  });
}

describe('policy sets read in one batch (#14572)', () => {
  runDb('each device gets the assignments read for it alone, and nothing of another organization', async () => {
    const fleet = await policyWinnerFleet({ makeMonitor: (owner) => alertMonitor(owner), groupOverrides: { value: 91 }, deviceOverrides: { value: 92 } });
    const ids = Object.values(fleet.devices);
    const sets = await sys(() => loadDevicePolicySets([...ids, GONE, ids[0]!], ['monitors', 'security']));
    expect([...sets.keys()].sort()).toEqual([...ids].sort());
    for (const id of ids) {
      const own = await sys(async () => loadDevicePolicySet((await loadDeviceHierarchy(id))!));
      // The heartbeat's set reads more features, and returns a policy that has none of them.
      const shape = (set: typeof own) => set.candidates.filter((c) => c.links.monitors)
        // Only the batch reads the link's own policy and time.
        .map(({ links, ...candidate }) => ({ ...candidate, monitors: { ...links.monitors, sourcePolicyId: undefined, updatedAt: undefined } }));
      expect(shape(sets.get(id)!)).toEqual(shape(own));
      expect(sets.get(id)!.hierarchy).toEqual(own.hierarchy);
      expect(sets.get(id)!.candidates.map((c) => c.policyId)).not.toContain(fleet.policies.stranger);
    }
    expect(sets.get(fleet.devices.plain)!.candidates.length).toBeGreaterThan(0);
  });

  runDb('a set is refused for a feature the batch was not read for', async () => {
    const deviceId = await alertDevice(await alertTenant());
    const set = (await sys(() => loadDevicePolicySets([deviceId], ['security']))).get(deviceId)!;
    expect(() => requireFeatureRead(set, 'monitors')).toThrow(DevicePolicySetFeatureNotReadError);
  });

  runDb('no devices, or only devices that are gone', async () => {
    expect((await sys(() => loadDevicePolicySets([], ['monitors']))).size).toBe(0);
    expect((await sys(() => loadDevicePolicySets([GONE], ['monitors']))).size).toBe(0);
    expect(await sys(() => loadDeviceHierarchies([]))).toEqual([]);
    expect((await sys(() => resolveMonitorsForDevices([GONE]))).get(GONE)).toEqual({ kind: 'device_missing' });
  });
});

describe('monitors resolved in one batch (#14572)', () => {
  runDb.each<[MonitorShape, string[][]]>([
    ['detects', [
      ['organization', 'partner'], ['device_group', 'organization'], ['device_group', 'organization'], ['device_group', 'organization'],
      ['device', 'device off'], ['partner'], ['partner'],
    ]],
    // Acts on the device: the reviewed group brings it only to admitted devices.
    ['runsScript', [
      ['organization', 'partner'], ['device_group', 'organization'], ['organization', 'partner'], ['device_group', 'organization'],
      ['device', 'device off'], ['partner'], ['partner'],
    ]],
    ['responds', [
      ['organization', 'partner'], ['device_group', 'organization'], ['organization', 'partner'], ['device_group', 'organization'],
      ['device', 'device off'], ['partner'], ['partner'],
    ]],
  ])('the fleet, with monitors that are "%s"', async (shape, expected) => {
    const fleet = await policyWinnerFleet({ makeMonitor: (owner) => alertMonitor(owner, shape), groupOverrides: {}, deviceOverrides: {} });
    expect(await agreed(Object.values(fleet.devices))).toEqual(expected);
  });

  runDb('parents, filters, an ordinary group and devices of the partner\'s special organizations', async () => {
    const t = await alertTenant();
    const [inherits, member, outsider] = [await alertDevice(t), await alertDevice(t), await alertDevice(t)];
    const special: string[] = [];
    for (const type of ['quick_support', 'unassigned_pool'] as const) {
      const orgId = (await createOrganization({ partnerId: t.partnerId, type })).id;
      special.push(await seedDevice(orgId, (await createSite({ orgId })).id, type));
    }
    const attach = async (shape: MonitorShape = 'detects') => ({ attach: [{ monitorId: await alertMonitor(orgOwned(t), shape) }] });
    const parentPolicyId = await alertPolicy(orgOwned(t), { status: 'inactive', monitors: await attach() });
    await alertPolicy(orgOwned(t), { parentPolicyId, assignments: [{ level: 'device', targetId: inherits }] });
    await alertPolicy(orgOwned(t), { parentPolicyId, monitors: await attach(), assignments: [{ level: 'device', targetId: member }] });
    await alertPolicy(orgOwned(t), {
      monitors: await attach('runsScript'), assignments: [{ level: 'device_group', targetId: await staticGroup(t, [member]) }],
    });
    await alertPolicy(orgOwned(t), {
      monitors: await attach(), assignments: [{ level: 'site', targetId: t.siteId, osFilter: ['linux'] }],
    });
    await alertPolicy(partnerOwned(t), {
      monitors: { attach: [{ monitorId: await alertMonitor(partnerOwned(t)) }] }, assignments: [{ level: 'partner', targetId: t.partnerId }],
    });
    expect(await agreed([inherits, member, outsider, ...special, GONE])).toEqual([
      ['device', 'partner'], ['device', 'device', 'device_group', 'partner'], ['partner'], [], [], ['device_missing'],
    ]);
  });

  runDb('equal level, priority and time: the lowest assignment id wins, whatever the order of the groups', async () => {
    const t = await alertTenant();
    const deviceId = await alertDevice(t);
    const groups = [await staticGroup(t, [deviceId]), await staticGroup(t, [deviceId])];
    const createdAt = new Date(Date.UTC(2026, 0, 1));
    const expected: Record<string, string> = {};
    // Each group brings the lower id for one of the two monitors, so no order of the groups passes for both.
    for (const lowGroup of [0, 1]) {
      const monitorId = await alertMonitor(orgOwned(t));
      for (const [prefix, group] of [['ffffffff', 1 - lowGroup], ['11111111', lowGroup]] as const) {
        expected[monitorId] = await alertPolicy(orgOwned(t), {
          monitors: { attach: [{ monitorId }] },
          assignments: [{ id: `${prefix}-0000-4000-800${lowGroup}-000000014572`, level: 'device_group', targetId: groups[group]!, createdAt }],
        });
      }
    }
    await agreed([deviceId]);
    const resolution = (await sys(() => resolveMonitorsForDevices([deviceId]))).get(deviceId)!;
    expect(resolution.kind === 'resolved' && Object.fromEntries(resolution.monitors.map((m) => [m.monitorId, m.sourcePolicyId]))).toEqual(expected);
  });

  runDb('a fleet larger than one batch', async () => {
    const t = await alertTenant();
    const rows = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
      SELECT ${t.orgId}::uuid, ${t.siteId}::uuid, 'agent-' || gen_random_uuid(), 'host-' || n, 'windows', '11', 'amd64', '2.0.0'
      FROM generate_series(1, ${POLICY_SET_BATCH_SIZE + 1}::int) n RETURNING id
    `);
    const ids = Array.from(rows).map((row) => row.id);
    const groupId = await reviewedGroup(t, { members: [ids[0]!, ids.at(-1)!], admitted: [ids.at(-1)!] });
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId: await alertMonitor(orgOwned(t), 'runsScript') }] },
      assignments: [{ level: 'device_group', targetId: groupId }],
    });
    const batch = await sys(() => resolveMonitorsForDevices(ids));
    const reached = ids.filter((id) => { const r = batch.get(id); return r?.kind === 'resolved' && r.monitors.length > 0; });
    expect(batch.size).toBe(POLICY_SET_BATCH_SIZE + 1);
    expect(reached).toEqual([ids.at(-1)]);
  });
});

/** Devices reached at every level, by the reviewed group with and without admission, by a parent's link and by nothing. */
async function scriptFleet() {
  const t = await alertTenant();
  const site2 = (await createSite({ orgId: t.orgId })).id;
  const otherOrg = (await createOrganization({ partnerId: t.partnerId })).id;
  const names = ['plain', 'admitted', 'proposed', 'grouped', 'own', 'inherits'] as const;
  const devices = {} as Record<(typeof names)[number] | 'site2' | 'linux' | 'otherOrg', string>;
  for (const name of names) devices[name] = await alertDevice(t);
  devices.site2 = await seedDevice(t.orgId, site2, 'site2');
  devices.linux = await seedDevice(t.orgId, t.siteId, 'linux', 'linux');
  devices.otherOrg = await seedDevice(otherOrg, (await createSite({ orgId: otherOrg })).id, 'other');
  const reviewed = await reviewedGroup(t, { members: [devices.admitted, devices.proposed], admitted: [devices.admitted] });
  const grouped = await staticGroup(t, [devices.grouped]);
  const levels: Record<string, SeedAssignment> = {
    partner: { level: 'partner', targetId: t.partnerId },
    site: { level: 'site', targetId: site2 },
    reviewed: { level: 'device_group', targetId: reviewed },
    group: { level: 'device_group', targetId: grouped },
    linux: { level: 'organization', targetId: t.orgId, osFilter: ['linux'] },
    device: { level: 'device', targetId: devices.own },
  };
  return { t, devices, levels };
}

describe('what a script run reads for its devices in one batch', () => {
  runDb('the system protection settings equal the ones read device by device', async () => {
    const { t, devices, levels } = await scriptFleet();
    const link = (labelPrefix: string) => [{ featureType: 'system_protection' as const, inlineSettings: { beforeScripts: true, labelPrefix } }] satisfies SeedLink[];
    await seedPolicy({ owner: partnerOwned(t), links: link('partner'), assignments: [levels.partner!] });
    for (const level of ['site', 'reviewed', 'group', 'linux', 'device']) {
      await seedPolicy({ owner: orgOwned(t), links: link(level), assignments: [levels[level]!] });
    }
    const parentPolicyId = await seedPolicy({ owner: orgOwned(t), status: 'inactive', links: link('parent') });
    await seedPolicy({ owner: orgOwned(t), parentPolicyId, assignments: [{ level: 'device', targetId: devices.inherits }] });

    const ids = Object.values(devices);
    const sets = await sys(() => loadDevicePolicySets(ids, ['system_protection']));
    const found = new Set<string>();
    for (const id of ids) {
      const fromSet = await sys(() => resolveSystemProtectionForDevice(id, { policySet: sets.get(id)! }));
      expect(fromSet).toEqual(await sys(() => resolveSystemProtectionForDevice(id)));
      found.add(JSON.stringify(fromSet));
    }
    // Not all the same answer: partner, site, reviewed, group, linux, device, parent.
    expect(found.size).toBeGreaterThanOrEqual(7);
  });

  runDb('system protection with equal level, priority and time: the lowest assignment id wins in both reads', async () => {
    const t = await alertTenant();
    const deviceId = await alertDevice(t);
    const createdAt = new Date(Date.UTC(2026, 0, 1));
    for (const id of ['ffffffff-0000-4000-8000-000000014572', '11111111-0000-4000-8000-000000014572']) {
      await seedPolicy({
        owner: orgOwned(t),
        links: [{ featureType: 'system_protection', inlineSettings: { beforeScripts: true, labelPrefix: id.slice(0, 8) } }],
        assignments: [{ id, level: 'device', targetId: deviceId, createdAt }],
      });
    }
    const policySet = (await sys(() => loadDevicePolicySets([deviceId], ['system_protection']))).get(deviceId)!;
    const fromSet = await sys(() => resolveSystemProtectionForDevice(deviceId, { policySet }));
    expect(JSON.stringify(fromSet)).toContain('11111111');
    expect(await sys(() => resolveSystemProtectionForDevice(deviceId))).toEqual(fromSet);
  });
});

describe('time status views read in one batch', () => {
  const failed = {
    resultId: '11111111-1111-4111-8111-111111111111', fingerprint: 'f', at: '2026-01-01T00:00:00Z',
    outcome: 'failed', reason: 'exec_failed', before: {}, after: {}, error: 'e',
  };
  const report = (deviceId: string, orgId: string, values: Partial<typeof deviceTimeStatus.$inferInsert> = {}) =>
    getTestDb().insert(deviceTimeStatus).values({
      deviceId, orgId, collectedAt: new Date(), receivedAt: new Date(), statusMethod: 'events',
      timezoneWindowsId: 'UTC', timezoneAutoUpdate: 'off', enforcement: { ntp: failed, timezone: null } as never, ...values,
    });
  const link = (pinnedTimezone: string): SeedLink[] => [{ featureType: 'time_sync', ntpServers: [`${pinnedTimezone.split('/')[1]!.toLowerCase().replace('_', '-')}.example`], pinnedTimezone }];

  /** Every device read both ways; returns the time zone its policy pins. */
  async function agreedViews(ids: string[], ctx: DbAccessContext): Promise<Array<string | null | undefined>> {
    return withDbAccessContext(ctx, async () => {
      const views = await getDeviceTimeStatusViews(ids);
      for (const id of ids) expect(views.get(id) ?? null).toEqual(await getDeviceTimeStatusView(id));
      const sets = await loadDevicePolicySets([...views.keys()], ['time_sync']);
      for (const [id, policySet] of sets) {
        expect(await resolveDeviceTimeSyncSettings(id, { policySet })).toEqual(await resolveDeviceTimeSyncSettings(id));
      }
      return ids.map((id) => { const view = views.get(id); return view && (view.timezone?.expected?.iana ?? null); });
    });
  }

  runDb('every level, filter, parent, empty link and caller equals the view of one device', async () => {
    const { t, devices: fleet, levels } = await scriptFleet();
    const [silent, silentLinux, emptyLink] = [await alertDevice(t), await seedDevice(t.orgId, t.siteId, 'silent', 'linux'), await alertDevice(t)];
    const ids = [...Object.values(fleet), emptyLink, silent, silentLinux, GONE];
    const otherOrgId = (await getTestDb().select({ orgId: devices.orgId }).from(devices).where(eq(devices.id, fleet.otherOrg)))[0]!.orgId;
    for (const id of [...Object.values(fleet), emptyLink]) await report(id, id === fleet.otherOrg ? otherOrgId : t.orgId);
    const partnerCtx: DbAccessContext = {
      scope: 'partner', orgId: null, accessibleOrgIds: [t.orgId, otherOrgId], accessiblePartnerIds: [t.partnerId], userId: null, currentPartnerId: t.partnerId,
    };
    const none = ids.map((id) => (id === GONE ? undefined : null));
    expect(await agreedViews(ids, SYSTEM_CTX)).toEqual(none);

    await seedPolicy({ owner: partnerOwned(t), links: link('Europe/Paris'), assignments: [levels.partner!] });
    const zones = { site: 'Europe/London', reviewed: 'America/New_York', group: 'America/Chicago', linux: 'America/Denver', device: 'Asia/Tokyo' };
    for (const [level, zone] of Object.entries(zones)) {
      await seedPolicy({ owner: orgOwned(t), links: link(zone), assignments: [levels[level]!] });
    }
    const parentPolicyId = await seedPolicy({ owner: orgOwned(t), status: 'inactive', links: link('Asia/Seoul') });
    await seedPolicy({ owner: orgOwned(t), parentPolicyId, assignments: [{ level: 'device', targetId: fleet.inherits }] });
    // None of these may win: no settings row, inactive, for servers only.
    await seedPolicy({ owner: orgOwned(t), links: [{ featureType: 'time_sync', ntpServers: [], withoutSettings: true }], assignments: [{ level: 'device', targetId: emptyLink }] });
    await seedPolicy({ owner: orgOwned(t), status: 'inactive', links: link('Asia/Kolkata'), assignments: [{ level: 'device', targetId: fleet.plain }] });
    await seedPolicy({ owner: orgOwned(t), links: link('Asia/Kolkata'), assignments: [{ level: 'device', targetId: fleet.plain, roleFilter: ['server'] }] });

    // The time settings do not ask for admission, so the proposed device has the reviewed group's zone.
    const expected = Object.keys(fleet).map((name) => ({
      admitted: zones.reviewed, proposed: zones.reviewed, grouped: zones.group, own: zones.device, inherits: 'Asia/Seoul', site2: zones.site, linux: zones.linux,
    } as Record<string, string>)[name] ?? 'Europe/Paris').concat('Europe/Paris');
    const all = [...expected, null, null, undefined];
    expect(await agreedViews(ids, SYSTEM_CTX)).toEqual(all);
    expect(await agreedViews(ids, partnerCtx)).toEqual(all);
    // The organization's own caller does not see the device of the other organization.
    expect(await agreedViews(ids, orgCtxFor(t.orgId, t.partnerId)))
      .toEqual(all.map((zone, i) => (ids[i] === fleet.otherOrg ? undefined : zone)));

    const app = new Hono().route('/time-status', timeStatusRoutes);
    const site2 = (await getTestDb().select({ siteId: devices.siteId }).from(devices).where(eq(devices.id, fleet.site2)))[0]!.siteId;
    // The list leaves out the two Linux devices and the one that does not exist.
    for (const [caller, reach] of [
      [await partnerCaller(t.partnerId), ids.length - 3],
      [await orgCaller(t.partnerId, t.orgId), ids.length - 4],
      [await orgCaller(t.partnerId, t.orgId, [site2]), 1],
    ] as const) {
      const res = await app.request('/time-status', { headers: { Authorization: `Bearer ${caller.token}` } });
      const { data } = await res.json() as { data: Array<{ deviceId: string; view: unknown }> };
      expect(data).toHaveLength(reach);
      for (const row of data) expect(row.view).toEqual(await sys(() => getDeviceTimeStatusView(row.deviceId)));
    }
  });

  runDb('equal level, priority and time: the lowest assignment id wins in both reads', async () => {
    const t = await alertTenant();
    const deviceId = await alertDevice(t);
    await report(deviceId, t.orgId);
    for (const [id, zone] of [['ffffffff-0000-4000-8000-000000014572', 'Asia/Seoul'], ['11111111-0000-4000-8000-000000014572', 'Asia/Tokyo']] as const) {
      await seedPolicy({ owner: orgOwned(t), links: link(zone), assignments: [{ id, level: 'device', targetId: deviceId, createdAt: new Date(Date.UTC(2026, 0, 1)) }] });
    }
    expect(await agreedViews([deviceId], SYSTEM_CTX)).toEqual(['Asia/Tokyo']);
  });

  runDb('a device deleted between the two reads has no view', async () => {
    const t = await alertTenant();
    const [stays, goes] = [await alertDevice(t), await alertDevice(t)];
    for (const id of [stays, goes]) await report(id, t.orgId);
    beforeSets.run = () => getTestDb().delete(devices).where(eq(devices.id, goes));
    try {
      const views = await sys(() => getDeviceTimeStatusViews([stays, goes]));
      expect([...views.keys()]).toEqual([stays]);
    } finally {
      beforeSets.run = null;
    }
  });

  runDb('the list, the filters and both exports send the same statements for one device and for many', async () => {
    const t = await alertTenant();
    const caller = await orgCaller(t.partnerId, t.orgId);
    await seedPolicy({ owner: orgOwned(t), links: link('Asia/Tokyo'), assignments: [{ level: 'organization', targetId: t.orgId }] });
    const app = new Hono().route('/time-status', timeStatusRoutes);
    const day = new Date().toISOString().slice(0, 10);
    const add = async () => report(await alertDevice(t), t.orgId, { findings: ['source_local_clock'] });
    const statements = async (path: string, devicesShown: number) => {
      recorder.queries = [];
      try {
        const res = await app.request(`/time-status${path}`, { headers: { Authorization: `Bearer ${caller.token}` } });
        const text = await res.text();
        expect(res.status, text).toBe(200);
        expect(path.includes('export') ? text.trim().split('\r\n').length - 2 : JSON.parse(text).total).toBe(devicesShown);
        return recorder.queries.filter((query) => /(?:from|join) "(devices|device_time_status|sites|config_policy_\w+)"/.test(query)).length;
      } finally {
        recorder.queries = null;
      }
    };
    const paths = ['', '?finding=timezone_mismatch', '?health=critical', '?sort=health', '/export', `/history/export?from=${day}&to=${day}`];
    await add();
    const one: number[] = [];
    for (const path of paths) one.push(await statements(path, 1));
    for (let i = 0; i < 4; i++) await add();
    for (const [i, path] of paths.entries()) expect(await statements(path, 5), path).toBe(one[i]);
  });

  runDb('a fleet larger than one batch', async () => {
    const t = await alertTenant();
    const rows = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
      SELECT ${t.orgId}::uuid, ${t.siteId}::uuid, 'agent-' || gen_random_uuid(), 'host-' || n, 'windows', '11', 'amd64', '2.0.0'
      FROM generate_series(1, ${POLICY_SET_BATCH_SIZE + 1}::int) n RETURNING id
    `);
    const ids = Array.from(rows).map((row) => row.id);
    await getTestDb().insert(deviceTimeStatus).values(ids.map((deviceId) => ({
      deviceId, orgId: t.orgId, collectedAt: new Date(), receivedAt: new Date(), statusMethod: 'events' as const, timezoneAutoUpdate: 'off' as const,
    })));
    await seedPolicy({ owner: orgOwned(t), links: link('Asia/Tokyo'), assignments: [{ level: 'organization', targetId: t.orgId }] });
    const views = await sys(() => getDeviceTimeStatusViews(ids));
    expect(ids.filter((id) => views.get(id)?.timezone?.expected?.iana === 'Asia/Tokyo')).toHaveLength(POLICY_SET_BATCH_SIZE + 1);
  });
});

describe('GET /monitor-definitions/:id/devices', () => {
  const app = new Hono().route('/monitor-definitions', monitorDefinitionRoutes);
  async function listed(caller: Caller, monitorId: string): Promise<Array<Record<string, unknown> & { deviceId: string }>> {
    const res = await app.request(`/monitor-definitions/${monitorId}/devices`, { headers: { Authorization: `Bearer ${caller.token}` } });
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json() as { data: Array<Record<string, unknown> & { deviceId: string }> }).data;
  }

  runDb('partner, organization and site-limited callers get what each device resolves to alone', async () => {
    const fleet = await policyWinnerFleet({ makeMonitor: (owner) => alertMonitor(owner, 'runsScript'), groupOverrides: { value: 91 }, deviceOverrides: { value: 92 } });
    const { tenant: t, siblingTenant } = fleet;
    const otherSite = (await createSite({ orgId: t.orgId })).id;
    await getTestDb().update(devices).set({ siteId: otherSite }).where(eq(devices.id, fleet.devices.overridden));
    const all = Object.values(fleet.devices);
    const inOrg = all.filter((id) => id !== fleet.devices.sibling);
    const partnerCtx: DbAccessContext = {
      scope: 'partner', orgId: null, accessibleOrgIds: [t.orgId, siblingTenant.orgId], accessiblePartnerIds: [t.partnerId], userId: null, currentPartnerId: t.partnerId,
    };
    const orgCtx = orgCtxFor(t.orgId, t.partnerId);
    const seen: number[][] = [];
    for (const [caller, ctx, reach] of [
      [await partnerCaller(t.partnerId), partnerCtx, all],
      [await orgCaller(t.partnerId, t.orgId), orgCtx, inOrg],
      [await orgCaller(t.partnerId, t.orgId, [otherSite]), orgCtx, [fleet.devices.overridden]],
    ] as const) {
      const batch = await withDbAccessContext(ctx, () => resolveMonitorsForDevices(all));
      const alone = new Map<string, MonitorResolution>();
      for (const id of all) alone.set(id, await withDbAccessContext(ctx, () => resolveMonitorsForDevice(id)));
      for (const id of all) expect(sorted(batch.get(id))).toEqual(sorted(alone.get(id)));

      const counts: number[] = [];
      for (const monitorId of [fleet.monitors.first, fleet.monitors.second]) {
        const expected = reach.flatMap((deviceId) => {
          const r = alone.get(deviceId)!;
          const m = r.kind === 'resolved' ? r.monitors.find((candidate) => candidate.monitorId === monitorId) : undefined;
          return m ? [{ deviceId, enabled: m.enabled, overrides: m.overrides, sourcePolicyId: m.sourcePolicyId, sourceLevel: m.sourceLevel }] : [];
        });
        const rows = await listed(caller, monitorId);
        expect(rows).toHaveLength(expected.length);
        expect(rows).toEqual(expect.arrayContaining(expected.map((row) => expect.objectContaining(row))));
        counts.push(rows.length);
      }
      seen.push(counts);
    }
    expect(seen).toEqual([[7, 5], [6, 5], [1, 1]]);
  });

  runDb('looks at the first 1,000 devices by name, says when there are more, and gives whose device it is', async () => {
    const t = await alertTenant();
    const caller = await orgCaller(t.partnerId, t.orgId);
    const monitorId = await alertMonitor(orgOwned(t));
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId }] }, assignments: [{ level: 'organization', targetId: t.orgId, osFilter: ['linux'] }],
    });
    // Stored from the last name to the first; the monitor applies to the three of Linux only.
    // The first is named by its display name, and two share a name.
    await getTestDb().execute(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, display_name, os_type, os_version, architecture, agent_version, status)
      SELECT ${t.orgId}::uuid, ${t.siteId}::uuid, 'agent-' || gen_random_uuid(),
        CASE n WHEN 1 THEN 'zz-last' WHEN 1000 THEN 'host-0999' ELSE 'host-' || lpad(n::text, 4, '0') END, CASE n WHEN 1 THEN 'A first' ELSE '' END,
        (CASE WHEN n IN (1, 999, 1000) THEN 'linux' ELSE 'windows' END)::os_type, '11', 'amd64', '2.0.0', 'offline'
      FROM generate_series(1001, 1, -1) n
    `);
    const read = async () => {
      const res = await app.request(`/monitor-definitions/${monitorId}/devices`, { headers: { Authorization: `Bearer ${caller.token}` } });
      expect(res.status, await res.clone().text()).toBe(200);
      return await res.json() as { data: Array<{ deviceId: string; deviceName: string }>; hasMore: boolean };
    };
    const first = await read();
    expect(first.hasMore).toBe(true);
    expect(first.data.map((row) => row.deviceName)).toEqual(['A first', 'host-0999', 'host-0999']);
    expect(first.data[1]!.deviceId < first.data[2]!.deviceId).toBe(true);
    for (const row of first.data) {
      expect(row).toMatchObject({ orgId: t.orgId });
      // Nothing reads them from here: the page takes both from the device options.
      expect(row).not.toHaveProperty('siteId');
      expect(row).not.toHaveProperty('status');
    }
    expect(await read()).toEqual(first);

    await getTestDb().delete(devices).where(eq(devices.hostname, 'host-1001'));
    expect(await read()).toEqual({ ...first, hasMore: false });
  });

  runDb('reads the policies once, however many devices the monitor reaches', async () => {
    const t = await alertTenant();
    const caller = await orgCaller(t.partnerId, t.orgId);
    const monitorId = await alertMonitor(orgOwned(t));
    await alertPolicy(orgOwned(t), { monitors: { attach: [{ monitorId }] }, assignments: [{ level: 'organization', targetId: t.orgId }] });
    const policyReads = async (deviceCount: number) => {
      recorder.queries = [];
      try {
        expect(await listed(caller, monitorId)).toHaveLength(deviceCount);
        return recorder.queries.filter((query) => /(?:from|join) "(config_policy_\w+|configuration_policies)"/.test(query)).length;
      } finally {
        recorder.queries = null;
      }
    };
    await alertDevice(t);
    const one = await policyReads(1);
    for (let i = 0; i < 4; i++) await alertDevice(t);
    expect(one).toBeGreaterThan(0);
    expect(await policyReads(5)).toBe(one);
  });
});
