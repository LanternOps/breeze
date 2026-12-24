/**
 * #13083: the duration of a `script` monitor against real Postgres.
 *
 * The handler's rules are unit-tested on a mocked history; here the rows are
 * real, so these cases cover what the reads select and in which order, and
 * what an alert does while the duration has not been reached.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db } from '../../db';
import { alerts, monitorDefinitions, scriptExecutions, scripts } from '../../db/schema';
import { evaluateConditions } from '../../services/alertConditions';
import { checkAutoResolve, evaluateDeviceAlerts } from '../../services/alertService';
import { compileMonitorInTx } from '../../services/monitors/monitorCompiler';
import { alertDevice, alertPolicy, alertTenant, orgOwned, type AlertTenant } from './alertEvaluationFixtures';
import { sys } from './policySetFixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Outcome = 'fail' | 'pass' | 'timeout' | 'running';
interface World { t: AlertTenant; deviceId: string; scriptId: string; monitorId: string }

/** A compiled script monitor, probing every 5 minutes, attached to the organization of one device. */
async function world(durationMinutes: number, overrides?: Record<string, unknown>): Promise<World> {
  const t = await alertTenant();
  const deviceId = await alertDevice(t);
  const [script] = await getTestDb().insert(scripts).values({
    orgId: t.orgId, partnerId: t.partnerId, name: `probe-${randomUUID().slice(0, 8)}`, osTypes: ['windows'], language: 'powershell', content: 'exit 0',
  }).returning({ id: scripts.id });
  const monitorId = await addMonitor(t, script!.id, durationMinutes);
  await alertPolicy(orgOwned(t), {
    monitors: { attach: [{ monitorId, overrides }] }, assignments: [{ level: 'organization', targetId: t.orgId }],
  });
  return { t, deviceId, scriptId: script!.id, monitorId };
}

async function addMonitor(t: AlertTenant, scriptId: string, durationMinutes: number): Promise<string> {
  return sys(async () => {
    const [monitor] = await db.insert(monitorDefinitions).values({
      orgId: t.orgId, partnerId: null, name: `script-duration-${randomUUID().slice(0, 8)}`, kind: 'script', severity: 'high',
      cooldownMinutes: 0, autoResolve: true,
      condition: { scriptId, intervalMinutes: 5, timeoutSeconds: 60, breachOnNonZeroExit: true, durationMinutes },
    }).returning();
    await db.transaction((tx) => compileMonitorInTx(tx, monitor!));
    return monitor!.id;
  });
}

/** Runs as `[outcome, minutes since it finished]`, all relative to one instant so equal ages are equal timestamps. */
async function addRuns(w: World, runs: Array<[Outcome, number]>, on: { deviceId?: string; monitorId?: string } = {}) {
  const now = Date.now();
  await getTestDb().insert(scriptExecutions).values(runs.map(([outcome, ago]) => {
    const at = new Date(now - ago * 60_000);
    return {
      scriptId: w.scriptId, orgId: w.t.orgId, deviceId: w.deviceId, monitorId: w.monitorId, ...on,
      triggerType: 'monitor' as const, createdAt: at,
      completedAt: outcome === 'running' ? null : at,
      status: ({ fail: 'failed', pass: 'completed', timeout: 'timeout', running: 'running' } as const)[outcome],
      exitCode: ({ fail: 1, pass: 0, timeout: -1, running: null } as const)[outcome],
      errorMessage: outcome === 'timeout' ? 'execution timed out after 60 seconds' : null,
    };
  }));
}

const evaluate = (w: World, durationMinutes: number) => sys(() => evaluateConditions({
  type: 'script_monitor', monitorId: w.monitorId, intervalMinutes: 5, breachOnNonZeroExit: true, durationMinutes,
}, w.deviceId));

const every5 = (count: number, outcome: Outcome = 'fail'): Array<[Outcome, number]> =>
  Array.from({ length: count }, (_, i) => [outcome, i * 5]);

describe('the failing streak as Postgres returns it (#13083)', () => {
  runDb('a streak longer than one page is read to its end', async () => {
    const w = await world(1440);
    // 50 failures = 245 minutes, over three pages; the pass before them ends the streak.
    await addRuns(w, [...every5(50), ['pass', 250], ['fail', 255], ['fail', 260]]);
    expect((await evaluate(w, 245)).triggered).toBe(true);
    const short = await evaluate(w, 246);
    expect(short).toMatchObject({ triggered: false, dataState: 'unknown' });
    expect(short.conditionsNotMet).toEqual(['Failing for 245 of 246 minutes: Script exited with code 1']);
  });

  runDb('runs that finished in the same instant are each read, across a page boundary too', async () => {
    const w = await world(30);
    // One pass among 40 failures of the same instant, with the id that sorts last: it is on the third page.
    await addRuns(w, [['fail', 0], ...Array.from({ length: 40 }, (): [Outcome, number] => ['fail', 5]), ['pass', 5], ['fail', 10]]);
    await getTestDb().update(scriptExecutions).set({ id: '00000000-0000-4000-8000-000000000000' }).where(eq(scriptExecutions.exitCode, 0));
    expect((await evaluate(w, 6)).conditionsNotMet).toEqual(['Failing for 5 of 6 minutes: Script exited with code 1']);
    // Without the pass the same rows are one streak.
    await getTestDb().delete(scriptExecutions).where(eq(scriptExecutions.exitCode, 0));
    expect((await evaluate(w, 6)).triggered).toBe(true);
  });

  runDb('a run in flight beside the finished ones changes nothing', async () => {
    const w = await world(10);
    await addRuns(w, [['running', 0], ['fail', 1], ['fail', 6], ['running', 8], ['fail', 11], ['pass', 16]]);
    expect((await evaluate(w, 10)).triggered).toBe(true);
    expect((await evaluate(w, 11)).conditionsNotMet).toEqual(['Failing for 10 of 11 minutes: Script exited with code 1']);
  });

  runDb('another device\'s and another monitor\'s runs do not count', async () => {
    const w = await world(10);
    await addRuns(w, [['fail', 0], ['fail', 5], ['pass', 8]]);
    await addRuns(w, [['fail', 7], ['fail', 10]], { deviceId: await alertDevice(w.t) });
    await addRuns(w, [['fail', 7], ['fail', 10]], { monitorId: await addMonitor(w.t, w.scriptId, 10) });
    expect((await evaluate(w, 10)).conditionsNotMet).toEqual(['Failing for 5 of 10 minutes: Script exited with code 1']);
  });
});

describe('the alert of a script monitor with a duration (#13083)', () => {
  const alertsOf = (w: World) => getTestDb().select({ id: alerts.id, status: alerts.status }).from(alerts).where(eq(alerts.deviceId, w.deviceId));
  const check = (w: World) => sys(() => evaluateDeviceAlerts(w.deviceId));
  const age = (w: World, minutes: number) => getTestDb().execute(sql`
    UPDATE script_executions SET completed_at = completed_at - make_interval(mins => ${minutes}) WHERE device_id = ${w.deviceId}::uuid`);

  runDb('opens when the duration is reached, outlives a restarted streak, resolves on one pass', async () => {
    const w = await world(10);
    await addRuns(w, [['fail', 0], ['fail', 5], ['pass', 10]]);
    await check(w);
    expect(await alertsOf(w)).toEqual([]);

    await age(w, 5);
    await addRuns(w, [['fail', 0]]);
    await check(w);
    const [open] = await alertsOf(w);
    expect(open).toMatchObject({ status: 'active' });

    // A gap of an hour, then one failure: a new streak, too short to breach.
    await age(w, 60);
    await addRuns(w, [['fail', 0]]);
    await check(w);
    expect(await sys(() => checkAutoResolve(open!.id))).toBe(false);
    expect(await alertsOf(w)).toEqual([open]);

    await age(w, 5);
    await addRuns(w, [['pass', 0]]);
    expect(await sys(() => checkAutoResolve(open!.id))).toBe(true);
    expect(await alertsOf(w)).toEqual([{ id: open!.id, status: 'resolved' }]);
  });

  runDb('a policy override changes the duration for its devices', async () => {
    const w = await world(10, { durationMinutes: 5 });
    await addRuns(w, [['fail', 0], ['fail', 5], ['pass', 10]]);
    await check(w);
    expect(await alertsOf(w)).toHaveLength(1);
  });
});
