/**
 * #14572: policy sets and monitor resolutions read for many devices at once
 * equal the ones read device by device, against real Postgres in the workers'
 * system context.
 */
import './setup';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { loadDeviceHierarchies, loadDeviceHierarchy } from '../../services/deviceHierarchy';
import { DevicePolicySetFeatureNotReadError, loadDevicePolicySet, requireFeatureRead } from '../../services/devicePolicySet';
import { loadDevicePolicySets, POLICY_SET_BATCH_SIZE } from '../../services/devicePolicySetBatch';
import { resolveMonitorsForDevices } from '../../services/monitors/monitorBatchResolver';
import { resolveMonitorsForDevice, type MonitorResolution } from '../../services/monitors/monitorResolver';
import {
  alertDevice, alertMonitor, alertPolicy, alertTenant, orgOwned, partnerOwned, reviewedGroup, staticGroup, type MonitorShape,
} from './alertEvaluationFixtures';
import { createOrganization, createSite } from './db-utils';
import { policyWinnerFleet } from './policyWinnerFleet';
import { seedDevice, sys } from './policySetFixtures';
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
        .map(({ links, ...candidate }) => ({ ...candidate, monitors: links.monitors }));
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
