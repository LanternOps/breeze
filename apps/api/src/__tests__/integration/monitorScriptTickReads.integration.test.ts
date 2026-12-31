/**
 * #14572 part A: one script-monitor tick resolves each online device once.
 *
 * The first suite pins the statements of a tick against real Postgres, the
 * second that the tick probes exactly the devices the monitor resolver names,
 * the third what an offline device costs and gets, the last that two ticks
 * running at the same time probe a due device once.
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import { eq, sql } from 'drizzle-orm';
import { db } from '../../db';
import { monitorDefinitions, scripts } from '../../db/schema';
import { processScriptMonitorTick } from '../../jobs/monitorScriptWorker';
import { resolveMonitorsForDevice } from '../../services/monitors/monitorResolver';
import { alertDevice, alertMonitor, alertPolicy, alertTenant, orgOwned, type PolicyOwner } from './alertEvaluationFixtures';
import { clearStatementFaults, failStatementsOn } from './caughtQueryFaults';
import { policyWinnerFleet, setOnline } from './policyWinnerFleet';
import { sys } from './policySetFixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

// Tables read, not columns: an alert row has a "config_policy_id".
const POLICY_OR_GROUP_TABLE = /(?:from|join) "(config_policy_\w+|configuration_policies|device_groups|device_group_memberships|device_group_admissions)"/;
// Transaction statements, and the type catalogue the driver reads once on its first connection.
const PLUMBING = /^\s*(begin|commit|rollback|savepoint|release|set )|set_config\(|pg_catalog\.pg_type/i;

/** A `script` monitor on a stored script; probes every 5 minutes. */
async function scriptMonitor(owner: PolicyOwner): Promise<string> {
  const [script] = await getTestDb().insert(scripts).values({
    ...owner, name: `probe-${randomUUID().slice(0, 8)}`, osTypes: ['windows'], language: 'powershell', content: 'exit 0',
  }).returning({ id: scripts.id });
  const monitorId = await alertMonitor(owner, 'runsScript');
  await getTestDb().update(monitorDefinitions).set({
    condition: { scriptId: script!.id, intervalMinutes: 5, timeoutSeconds: 60, breachOnNonZeroExit: true },
  }).where(eq(monitorDefinitions.id, monitorId));
  return monitorId;
}

async function recordedTick() {
  recorder.statements = [];
  recorder.recording = true;
  try {
    const result = await processScriptMonitorTick();
    const business = recorder.statements.filter(({ query }) => !PLUMBING.test(query));
    return { result, statements: business.length, policy: business.filter(({ query }) => POLICY_OR_GROUP_TABLE.test(query)).length };
  } finally {
    recorder.recording = false;
  }
}

/** Every probe written so far: device, monitor and the timeout it was sent with. */
async function probes(): Promise<Array<{ device_id: string; monitor_id: string; timeout: number | null }>> {
  return Array.from(await getTestDb().execute<{ device_id: string; monitor_id: string; timeout: number | null }>(sql`
    SELECT e.device_id, e.monitor_id, (c.payload->>'timeoutSeconds')::int AS timeout
    FROM script_executions e
    LEFT JOIN device_commands c ON c.payload->>'executionId' = e.id::text
    WHERE e.monitor_id IS NOT NULL
  `));
}

async function ageProbes(deviceId: string, minutes: number): Promise<void> {
  await getTestDb().execute(sql`
    UPDATE script_executions SET created_at = created_at - make_interval(mins => ${minutes}) WHERE device_id = ${deviceId}::uuid
  `);
}

beforeEach(() => { recorder.recording = false; });
afterEach(clearStatementFaults);

describe('statements of one script-monitor tick (#14572)', () => {
  // The single-flight lock, the monitors, their online devices, the three reads
  // of the resolution, and each monitor's newest probes.
  /** `monitors` org-wide monitors over `devices` online devices, all probed once already: the ordinary minute, nothing due. */
  async function quietTick(monitors: number, devices: number) {
    const t = await alertTenant();
    const deviceIds: string[] = [];
    for (let i = 0; i < devices; i++) deviceIds.push(await alertDevice(t));
    await setOnline(deviceIds);
    const attach: Array<{ monitorId: string }> = [];
    for (let i = 0; i < monitors; i++) attach.push({ monitorId: await scriptMonitor(orgOwned(t)) });
    await alertPolicy(orgOwned(t), {
      monitors: { attach }, assignments: [{ level: 'organization', targetId: t.orgId }],
    });
    const first = await recordedTick();
    expect(first.result).toMatchObject({ dispatched: monitors * devices, errors: 0 });
    const quiet = await recordedTick();
    expect(quiet.result).toMatchObject({ dispatched: 0, skipped: monitors * devices, errors: 0 });
    return { statements: quiet.statements, policy: quiet.policy };
  }

  runDb('2 monitors over 10 devices', async () => {
    expect(await quietTick(2, 10)).toEqual({ statements: 8, policy: 3 });
  });

  runDb.each([[1, 10], [2, 3]])('%i monitor(s) over %i devices: the same policy reads', async (monitors, devices) => {
    expect((await quietTick(monitors, devices)).policy).toBe(3);
  });
});

describe('the tick probes what the monitor resolver names (#14572)', () => {
  runDb('reviewed group, replace link, device override, partner-wide policy and a sibling organization', async () => {
    const fleet = await policyWinnerFleet({
      makeMonitor: scriptMonitor, groupOverrides: { timeoutSeconds: 120 }, deviceOverrides: { timeoutSeconds: 180 },
    });
    const { result } = await recordedTick();
    const nameOfMonitor = (id: string) => (id === fleet.monitors.first ? 'first' : 'second');
    const sent = (await probes()).map((p) => `${fleet.nameOf(p.device_id)} ${nameOfMonitor(p.monitor_id)} ${p.timeout}`).sort();

    expect(sent).toEqual([
      'admitted first 120', 'admitted second 60',
      'admittedOnly first 120', 'admittedOnly second 60',
      'overridden first 180',
      'plain first 60', 'plain second 60',
      'proposed first 60', 'proposed second 60',
      'replaced first 60',
      'sibling first 60',
    ]);
    expect(result).toMatchObject({ dispatched: 11, errors: 0 });

    // The same answer as each device's own resolution.
    const own: string[] = [];
    for (const [name, deviceId] of Object.entries(fleet.devices)) {
      const resolution = await sys(() => resolveMonitorsForDevice(deviceId, db));
      if (resolution.kind !== 'resolved') throw new Error(`fixture: ${name} is ${resolution.kind}`);
      for (const m of resolution.monitors.filter((candidate) => candidate.enabled)) {
        own.push(`${name} ${nameOfMonitor(m.monitorId)} ${(m.overrides as { timeoutSeconds?: number } | null)?.timeoutSeconds ?? 60}`);
      }
    }
    expect(sent).toEqual(own.sort());
  });
});

describe('an offline device (#14572)', () => {
  async function onePerOrg() {
    const t = await alertTenant();
    const [online, offline] = [await alertDevice(t), await alertDevice(t)];
    await setOnline([online]);
    await setOnline([offline], 'offline');
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId: await scriptMonitor(orgOwned(t)) }] }, assignments: [{ level: 'organization', targetId: t.orgId }],
    });
    const probesOf = async (deviceId: string) => (await probes()).filter((p) => p.device_id === deviceId).length;
    return { online, offline, probesOf };
  }

  runDb('is not resolved and gets no probe; no statement names it', async () => {
    const { online, offline, probesOf } = await onePerOrg();
    await recordedTick();
    const named = (id: string) => recorder.statements.filter(({ params }) => JSON.stringify(params ?? []).includes(id)).length;
    expect(named(online)).toBeGreaterThan(0);
    expect(named(offline)).toBe(0);
    expect({ online: await probesOf(online), offline: await probesOf(offline) }).toEqual({ online: 1, offline: 0 });
  });

  runDb('that comes online between two ticks is probed on the next one, once however many it missed', async () => {
    const { offline, probesOf } = await onePerOrg();
    for (let i = 0; i < 3; i++) await processScriptMonitorTick();
    expect(await probesOf(offline)).toBe(0);
    await setOnline([offline]);
    await processScriptMonitorTick();
    expect(await probesOf(offline), 'the first tick after it came online').toBe(1);
    await processScriptMonitorTick();
    expect(await probesOf(offline), 'no burst').toBe(1);
  });

  runDb('keeps its interval across the ticks it missed', async () => {
    const { online: device, probesOf } = await onePerOrg();
    await processScriptMonitorTick();
    await setOnline([device], 'offline');
    await ageProbes(device, 3);
    await processScriptMonitorTick();
    await setOnline([device]);
    await processScriptMonitorTick();
    expect(await probesOf(device), '3 of 5 minutes gone: not due yet').toBe(1);
    await ageProbes(device, 3);
    await processScriptMonitorTick();
    expect(await probesOf(device), '6 minutes: due once').toBe(2);
  });

  runDb('a policy change between two ticks counts in the second', async () => {
    const { online, probesOf } = await onePerOrg();
    await getTestDb().execute(sql`UPDATE configuration_policies SET status = 'inactive'`);
    await processScriptMonitorTick();
    expect(await probesOf(online)).toBe(0);
    await getTestDb().execute(sql`UPDATE configuration_policies SET status = 'active'`);
    await processScriptMonitorTick();
    expect(await probesOf(online)).toBe(1);
  });
});

describe('two ticks at the same time (#14572)', () => {
  /**
   * Run `during` while a first tick has read its due devices and is stopped at its first probe:
   * SHARE mode lets the ticks read `script_executions` but not write it.
   */
  async function whileTickIsStopped(during: () => Promise<void>) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const holder = getTestDb().transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE script_executions IN SHARE MODE`);
      locked();
      await released;
    });
    await isLocked;
    const first = processScriptMonitorTick();
    try {
      await waitingWrites(1);
      await during();
    } finally {
      release();
      await holder;
    }
    return first;
  }

  /** Wait until `count` transactions are stopped at the table. */
  async function waitingWrites(count: number) {
    await vi.waitFor(async () => {
      const [row] = Array.from(await getTestDb().execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM pg_locks WHERE relation = 'script_executions'::regclass AND NOT granted
      `));
      expect(row!.n).toBe(count);
    }, { timeout: 5_000, interval: 25 });
  }

  runDb('probe each due device once; the tick after the skipped one catches up without a burst', async () => {
    const t = await alertTenant();
    const due = [await alertDevice(t), await alertDevice(t), await alertDevice(t)];
    const late = await alertDevice(t);
    await setOnline(due);
    const attach = [{ monitorId: await scriptMonitor(orgOwned(t)) }, { monitorId: await scriptMonitor(orgOwned(t)) }];
    await alertPolicy(orgOwned(t), { monitors: { attach }, assignments: [{ level: 'organization', targetId: t.orgId }] });
    const perDevice = async () => {
      const sent = await probes();
      return [...due, late].map((id) => attach.map(({ monitorId }) =>
        sent.filter((p) => p.device_id === id && p.monitor_id === monitorId).length));
    };

    let second!: ReturnType<typeof processScriptMonitorTick>;
    const first = await whileTickIsStopped(async () => {
      // Due since the first tick read its devices: only a later tick can probe it.
      await setOnline([late]);
      second = processScriptMonitorTick();
      // Either it gives way, or it stops at its own first probe.
      await Promise.race([second, waitingWrites(2)]);
    });

    const secondResult = await second;
    expect(await perDevice()).toEqual([[1, 1], [1, 1], [1, 1], [0, 0]]);
    expect(first).toMatchObject({ overlapped: false, dispatched: 6, errors: 0 });
    expect(secondResult).toEqual({ overlapped: true, monitorsConsidered: 0, devicesConsidered: 0, dispatched: 0, skipped: 0, errors: 0 });

    expect(await processScriptMonitorTick()).toMatchObject({ overlapped: false, dispatched: 2, errors: 0 });
    expect(await perDevice()).toEqual([[1, 1], [1, 1], [1, 1], [1, 1]]);
  });

  runDb('a tick that fails gives the lock back', async () => {
    const t = await alertTenant();
    const device = await alertDevice(t);
    await setOnline([device]);
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId: await scriptMonitor(orgOwned(t)) }] }, assignments: [{ level: 'organization', targetId: t.orgId }],
    });
    // A read made once for all monitors: a failure of one monitor does not end a tick.
    await failStatementsOn('config_policy_monitors');
    await expect(processScriptMonitorTick()).rejects.toThrow();
    await clearStatementFaults();
    expect(await processScriptMonitorTick()).toMatchObject({ overlapped: false, dispatched: 1 });
  });
});
