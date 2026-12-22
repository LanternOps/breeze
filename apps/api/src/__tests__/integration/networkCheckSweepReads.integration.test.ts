/**
 * #14572 part B: one network-check sweep of one organization resolves a
 * device's monitors once, and hands the result to the evaluation and the
 * verdict handler.
 *
 * The first suite pins the statements against real Postgres; the second that
 * each check still opens its episode on the device its own resolution names,
 * whichever device is the most recently seen.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const recorder = vi.hoisted(() => ({ recording: false, statements: [] as Array<{ query: string; params: unknown }> }));

// Counts what the request pool sends; fixtures use the superuser test client or run while the recorder is off.
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => {
    if (options?.connection?.application_name !== 'breeze-api') return original(url, options);
    return original(url, {
      ...options,
      debug: (_connection: number, query: string, params: unknown) => {
        if (recorder.recording) recorder.statements.push({ query, params });
      },
    });
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '../../db';
import { monitorDefinitions } from '../../db/schema';
import { compileMonitorInTx } from '../../services/monitors/monitorCompiler';
import { evaluateNetworkCheckAlertsForOrg } from '../../services/monitors/networkCheckAlertSweep';
import { resolveNetworkCheckAlertDeviceForMonitor } from '../../services/monitors/networkCheckAlertDevice';
import { alertDevice, alertPolicy, alertTenant, orgOwned, staticGroup, type PolicyOwner } from './alertEvaluationFixtures';
import { FLEET_DEVICES, policyWinnerFleet, setOnline } from './policyWinnerFleet';
import { sys } from './policySetFixtures';
import { getTestDb, getTestRedis } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

// Tables read, not columns: an alert row has a "config_policy_id".
const POLICY_OR_GROUP_TABLE = /(?:from|join) "(config_policy_\w+|configuration_policies|device_groups|device_group_memberships|device_group_admissions)"/;

/** A `network_check` monitor with its managed check, as the monitor routes write it. */
async function networkCheckMonitor(owner: PolicyOwner): Promise<string> {
  return sys(async () => {
    const [monitor] = await db.insert(monitorDefinitions).values({
      ...owner,
      name: `check-${randomUUID().slice(0, 8)}`,
      kind: 'network_check',
      severity: 'high',
      condition: {
        checkType: 'http_check', target: 'https://portal.example.test/health', expectStatus: 200,
        pollingIntervalSeconds: 60, timeoutSeconds: 5, consecutiveFailures: 2,
      },
    }).returning();
    await db.transaction((tx) => compileMonitorInTx(tx, monitor!));
    return monitor!.id;
  });
}

/** Two failed results of every managed check in `orgId`: over the threshold. */
async function failChecks(orgId: string, proberId: string): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO network_monitor_results (monitor_id, org_id, device_id, status, response_ms, timestamp)
    SELECT m.id, ${orgId}::uuid, ${proberId}::uuid, 'offline', 0, now() - make_interval(secs => n)
    FROM network_monitors m, generate_series(1, 2) n WHERE m.managed_by_monitor_id IS NOT NULL
  `);
}

/** Policy and group statements of one organization's sweep. */
async function policyStatements(orgId: string) {
  recorder.statements = [];
  recorder.recording = true;
  try {
    const result = await sys(() => evaluateNetworkCheckAlertsForOrg(orgId));
    return { result, policy: recorder.statements.filter(({ query }) => POLICY_OR_GROUP_TABLE.test(query)).length };
  } finally {
    recorder.recording = false;
  }
}

beforeEach(() => { recorder.recording = false; });

describe('policy and group statements of one network-check sweep (#14572)', () => {
  /** `checks` failing checks in an organization of `devices` devices, reaching all of them or only the least recently seen. */
  async function sweep(checks: number, devices: number, reach: 'organization' | 'last device') {
    const t = await alertTenant();
    const deviceIds: string[] = [];
    for (let i = 0; i < devices; i++) deviceIds.push(await alertDevice(t));
    // Most recently seen first: deviceIds[0] is the organization's alert device.
    for (const id of [...deviceIds].reverse()) await setOnline([id]);
    const attach: Array<{ monitorId: string }> = [];
    for (let i = 0; i < checks; i++) attach.push({ monitorId: await networkCheckMonitor(orgOwned(t)) });
    await failChecks(t.orgId, deviceIds[0]!);
    await alertPolicy(orgOwned(t), {
      monitors: { attach },
      assignments: [reach === 'organization'
        ? { level: 'organization', targetId: t.orgId }
        : { level: 'device_group', targetId: await staticGroup(t, [deviceIds.at(-1)!]) }],
    });
    const { result, policy } = await policyStatements(t.orgId);
    expect(result).toMatchObject({ checks, devicesEvaluated: 1, checksFailed: 0, devicesFailed: 0, checksWithoutDevice: 0 });
    expect(result.alertIds).toHaveLength(checks);
    return policy;
  }

  // The device's hierarchy, its policy set and the monitor attachments.
  runDb('2 checks, 10 devices: the alert device is resolved once', async () => {
    expect(await sweep(2, 10, 'organization')).toBe(3);
  });

  runDb('1 check, 10 devices: the same', async () => {
    expect(await sweep(1, 10, 'organization')).toBe(3);
  });

  // The scan for a device the checks reach: hierarchy and policy set of each of
  // the ten, attachments of the one that has any. The second check adds none.
  runDb.each([[1], [2]])('%i check(s) that reach only the tenth device: each device is resolved once', async (checks) => {
    expect(await sweep(checks, 10, 'last device')).toBe(21);
  });
});

describe('each check alerts on the device its own resolution names (#14572)', () => {
  runDb('whichever fleet device is the most recently seen', async () => {
    const fleet = await policyWinnerFleet({
      makeMonitor: networkCheckMonitor, groupOverrides: { severity: 'medium' }, deviceOverrides: { severity: 'critical' },
    });
    await failChecks(fleet.tenant.orgId, fleet.devices.plain);
    await failChecks(fleet.siblingTenant.orgId, fleet.devices.sibling);
    const openOn = async (orgId: string, monitorId: string) => Array.from(await getTestDb().execute<{ device_id: string; severity: string }>(sql`
      SELECT s.device_id, a.severity FROM monitor_device_state s
      JOIN alerts a ON a.device_id = s.device_id AND a.monitor_id = s.monitor_id
      WHERE s.org_id = ${orgId}::uuid AND s.monitor_id = ${monitorId}::uuid AND s.current_episode_id IS NOT NULL
    `)).map((row) => `${fleet.nameOf(row.device_id)} ${row.severity}`);

    const seen: Record<string, { first: string[]; second: string[] }> = {};
    // `plain` stays the runner-up: what a check falls back to.
    for (const latest of FLEET_DEVICES) {
      await setOnline([fleet.devices.plain]);
      await setOnline([fleet.devices[latest]], latest === 'admittedOnly' ? 'offline' : 'online');
      const { orgId } = latest === 'sibling' ? fleet.siblingTenant : fleet.tenant;
      // Every step opens its own alerts: no cooldown and no open episode left from the last one.
      await getTestDb().execute(sql`UPDATE monitor_device_state SET current_episode_id = NULL`);
      await getTestDb().execute(sql`DELETE FROM alerts`);
      await getTestRedis().flushdb();
      await sys(() => evaluateNetworkCheckAlertsForOrg(orgId));
      seen[latest] = { first: await openOn(orgId, fleet.monitors.first), second: await openOn(orgId, fleet.monitors.second) };
      for (const which of ['first', 'second'] as const) {
        const own = await sys(() => resolveNetworkCheckAlertDeviceForMonitor({ orgId, assetId: null, monitorId: fleet.monitors[which] }));
        expect(seen[latest]![which].map((entry) => entry.split(' ')[0]), `${latest} ${which}`).toEqual(own ? [fleet.nameOf(own)] : []);
      }
    }
    expect(seen).toEqual({
      plain: { first: ['plain high'], second: ['plain high'] },
      // A check only detects: every stored member and every admitted device is reached by the group's policy.
      admitted: { first: ['admitted medium'], second: ['admitted high'] },
      proposed: { first: ['proposed medium'], second: ['proposed high'] },
      admittedOnly: { first: ['admittedOnly medium'], second: ['admittedOnly high'] },
      overridden: { first: ['overridden critical'], second: ['plain high'] },
      replaced: { first: ['replaced high'], second: ['plain high'] },
      sibling: { first: ['sibling high'], second: [] },
    });
  });

  runDb('a device-level override written between two sweeps counts in the second', async () => {
    const t = await alertTenant();
    const [latest, other] = [await alertDevice(t), await alertDevice(t)];
    await setOnline([other]);
    await setOnline([latest]);
    const monitorId = await networkCheckMonitor(orgOwned(t));
    await alertPolicy(orgOwned(t), { monitors: { attach: [{ monitorId }] }, assignments: [{ level: 'organization', targetId: t.orgId }] });
    await failChecks(t.orgId, latest);
    const episodeDevices = async () => Array.from(await getTestDb().execute<{ device_id: string }>(sql`
      SELECT device_id FROM monitor_device_state WHERE monitor_id = ${monitorId}::uuid AND current_episode_id IS NOT NULL
    `)).map((row) => row.device_id);

    await sys(() => evaluateNetworkCheckAlertsForOrg(t.orgId));
    expect(await episodeDevices()).toEqual([latest]);
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId, enabled: false }] }, assignments: [{ level: 'device', targetId: latest }],
    });
    await sys(() => evaluateNetworkCheckAlertsForOrg(t.orgId));
    expect(await episodeDevices()).toEqual([other]);
  });
});
