/**
 * #15416: a script run never waits for a second connection while the
 * transaction that holds its `script_executions` row is open.
 *
 * The restore-point request, the actor check and the trust check used to open
 * their own connection between that insert and the commit. A lock on the
 * device or organization then left the run waiting for a session that waited
 * for the run. Postgres reports no deadlock for that: the first session is
 * idle in its client, not waiting for a lock.
 *
 * Every case runs a real dispatch on Windows devices whose policy asks for a
 * restore point. `watchHeldWaits` reads `pg_blocking_pids`, reports an app
 * session that stays blocked behind an idle-in-transaction app session, and
 * cancels the waiter so that a hang is a failed assertion, not a timeout.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, withSystemDbAccessContext } from '../../db';
import {
  auditLogs, automationRuns, automations, configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies,
  deviceCommands, deviceRestorePointAttempts, monitorDefinitions, partners, scriptExecutions, scripts,
} from '../../db/schema';
import { processScriptMonitorTick } from '../../jobs/monitorScriptWorker';
import { buildOrgAccessClosures, withAuthDbAccessContext, type AuthContext } from '../../middleware/auth';
import {
  executeAutomationRun, replaceAutomationResourceBindings, resolveAutomationReferencesForOwner, type AutomationAction,
} from '../../services/automationRuntime';
import { PERMISSIONS } from '../../services/permissions';
import { executeScriptOnDevices } from '../../services/scriptExecution';
import { dispatchScriptToDevices } from '../../services/scriptFleetDispatch';
import { alertDevice, alertMonitor, alertPolicy, alertTenant, orgOwned, type AlertTenant } from './alertEvaluationFixtures';
import { assignUserToOrganization, assignUserToPartner, createRole, createUser, grantRolePermissions } from './db-utils';
import { seedEnabledFlowRun } from './helpers/flowSeed';
import { setOnline } from './policyWinnerFleet';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const GATE_KEY = 15416;
/** An app session blocked this long behind an idle one is not passing through. */
const HELD_WAIT_MS = 1_000;

interface HeldWait { waiter: string; via: string | null; holder: string }

type Row = { waiter_pid: number; waiter: string; via: string | null; holder_pid: number; holder: string; since: string };

/** Reports each app session that stays blocked, directly or through one other session, by an idle app transaction. */
function watchHeldWaits() {
  const found: HeldWait[] = [];
  const firstSeen = new Map<string, number>();
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      const rows = Array.from(await getTestDb().execute<Row & Record<string, unknown>>(sql`
        SELECT w.pid AS waiter_pid, w.query AS waiter, v.query AS via, h.pid AS holder_pid, h.query AS holder,
               h.state_change::text AS since
        FROM pg_stat_activity w
        CROSS JOIN LATERAL unnest(pg_blocking_pids(w.pid)) AS b(pid)
        CROSS JOIN LATERAL (
          SELECT b.pid AS pid, NULL::int AS via_pid
          UNION ALL SELECT x.pid, b.pid FROM unnest(pg_blocking_pids(b.pid)) AS x(pid)
        ) AS chain
        JOIN pg_stat_activity h ON h.pid = chain.pid
        LEFT JOIN pg_stat_activity v ON v.pid = chain.via_pid
        WHERE w.datname = current_database() AND w.application_name = 'breeze-api'
          AND h.application_name = 'breeze-api' AND h.pid <> w.pid
          AND h.state LIKE 'idle in transaction%'`));
      const now = Date.now();
      const live = new Set<string>();
      for (const row of rows) {
        const key = `${row.waiter_pid}:${row.holder_pid}:${row.since}`;
        live.add(key);
        const seen = firstSeen.get(key) ?? now;
        firstSeen.set(key, seen);
        if (now - seen < HELD_WAIT_MS) continue;
        found.push({ waiter: statement(row.waiter), via: row.via && statement(row.via), holder: statement(row.holder) });
        await getTestDb().execute(sql`SELECT pg_cancel_backend(${row.waiter_pid}::int)`);
        firstSeen.delete(key);
      }
      for (const key of firstSeen.keys()) if (!live.has(key)) firstSeen.delete(key);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  })();
  return { found, stop: async () => { stopped = true; await loop; } };
}

const statement = (query: string) => query.replace(/\s+/g, ' ').slice(0, 60);

/** The test's own sessions, outside the pool under test. */
let side: ReturnType<typeof postgres>;

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  side = postgres(process.env.DATABASE_URL!, { max: 3, connection: { application_name: 'side-session' } });
});

afterEach(async () => {
  await getTestDb().execute(sql`DROP TRIGGER IF EXISTS zz_test_script_run_gate ON script_executions`);
  await getTestDb().execute(sql`DROP FUNCTION IF EXISTS test_script_run_gate()`);
  await getTestDb().execute(sql`DROP TRIGGER IF EXISTS zz_test_refuse_command ON device_commands`);
  await getTestDb().execute(sql`DROP FUNCTION IF EXISTS test_refuse_command()`);
  await getTestDb().execute(sql`DROP SEQUENCE IF EXISTS test_refused_commands`);
  vi.unstubAllEnvs();
  await side.end({ timeout: 5 });
  vi.restoreAllMocks();
});

async function until(what: string, condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out: ${what}`);
}

/**
 * Runs `work`, stops it right after its first `script_executions` insert (its
 * foreign-key locks are held by then), queues `third` behind it, proves with
 * `pg_blocking_pids` that `third` waits for it, and lets the run go on.
 */
async function withThirdSessionQueued<T>(third: (tx: postgres.TransactionSql) => Promise<unknown>, work: () => Promise<T>): Promise<T> {
  await getTestDb().execute(sql`
    CREATE FUNCTION test_script_run_gate() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_advisory_xact_lock_shared(15416); RETURN NULL; END $$`);
  await getTestDb().execute(sql`
    CREATE TRIGGER zz_test_script_run_gate AFTER INSERT ON script_executions
    FOR EACH ROW EXECUTE FUNCTION test_script_run_gate()`);
  const gate = await side.reserve();
  await gate`SELECT pg_advisory_lock(${GATE_KEY})`;
  let release = async () => { await gate`SELECT pg_advisory_unlock(${GATE_KEY})`; release = async () => undefined; };
  const running = work();
  running.catch(() => undefined);
  let queued: Promise<unknown> = Promise.resolve();
  try {
    let runPid = 0;
    await until('the run reaches its execution insert', async () => {
      const [row] = await side<{ pid: number }[]>`
        SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND objid = ${GATE_KEY} AND NOT granted`;
      runPid = row?.pid ?? 0;
      return runPid > 0;
    });
    let thirdPid = 0;
    queued = side.begin(async (tx) => {
      await tx`SET LOCAL lock_timeout = '15s'`;
      [{ pid: thirdPid }] = await tx<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
      await third(tx);
    });
    queued.catch(() => undefined);
    await until('the third session waits for the run', async () => {
      const [row] = await getTestDb().execute<{ blocked: boolean }>(
        sql`SELECT ${runPid}::int = ANY(pg_blocking_pids(${thirdPid}::int)) AS blocked`);
      return row?.blocked === true;
    });
    await release();
    return await running;
  } finally {
    await release();
    gate.release();
    await running.catch(() => undefined);
    // The third session gets its lock once the run has committed.
    await queued;
  }
}

async function windowsFleet(count: number) {
  const t = await alertTenant();
  const ids: string[] = [];
  for (let i = 0; i < count; i++) ids.push(await alertDevice(t));
  await setOnline(ids);
  const testDb = getTestDb();
  const [policy] = await testDb.insert(configurationPolicies)
    .values({ ...orgOwned(t), name: `restore points ${randomUUID()}`, status: 'active' }).returning();
  await testDb.insert(configPolicyFeatureLinks).values({
    configPolicyId: policy!.id, featureType: 'system_protection', inlineSettings: { beforeScripts: true },
  });
  await testDb.insert(configPolicyAssignments).values({
    configPolicyId: policy!.id, level: 'organization', targetId: t.orgId, priority: 0,
  });
  const [script] = await testDb.insert(scripts).values({
    orgId: t.orgId, partnerId: t.partnerId, name: `hold-${randomUUID().slice(0, 8)}`, language: 'powershell', osTypes: ['windows'], content: 'exit 0',
  }).returning();
  return { t, ids: ids.sort(), script: script! };
}
type Fleet = Awaited<ReturnType<typeof windowsFleet>>;

async function operator(t: AlertTenant): Promise<string> {
  const user = await createUser({ partnerId: t.partnerId, orgId: t.orgId, email: `op-${randomUUID()}@example.test` });
  await withSystemDbAccessContext(async () => {
    const role = await createRole({ scope: 'organization', orgId: t.orgId });
    await grantRolePermissions(role.id, [PERMISSIONS.SCRIPTS_EXECUTE]);
    await assignUserToOrganization(user.id, t.orgId, role.id);
  });
  return user.id;
}

async function partnerOperator(t: AlertTenant): Promise<string> {
  const user = await createUser({ partnerId: t.partnerId, orgId: null, email: `op-${randomUUID()}@example.test` });
  await withSystemDbAccessContext(async () => {
    const role = await createRole({ scope: 'partner', partnerId: t.partnerId });
    await grantRolePermissions(role.id, [PERMISSIONS.SCRIPTS_EXECUTE]);
    await assignUserToPartner(user.id, t.partnerId, role.id);
  });
  return user.id;
}

async function manualRunAs(scope: 'organization' | 'partner', { t, ids, script }: Fleet): Promise<() => Promise<unknown>> {
  const userId = await (scope === 'partner' ? partnerOperator(t) : operator(t));
  const orgId = scope === 'partner' ? null : t.orgId;
  const { orgCondition, canAccessOrg } = buildOrgAccessClosures([t.orgId]);
  const auth = {
    principal: { kind: 'user_session' },
    user: { id: userId, email: `${userId}@example.test`, name: 'Operator', isPlatformAdmin: false },
    token: { sub: userId, email: `${userId}@example.test`, roleId: null, orgId, partnerId: t.partnerId, scope, type: 'access', mfa: true },
    partnerId: t.partnerId, orgId, scope, accessibleOrgIds: [t.orgId], orgCondition, canAccessOrg,
  } as unknown as AuthContext;
  return () => executeScriptOnDevices({
    scriptId: script.id, deviceIds: ids, auth, runInDbContext: (fn) => withAuthDbAccessContext(auth, fn),
  });
}

const manualRun = (fleet: Fleet) => manualRunAs('organization', fleet);
const partnerManualRun = (fleet: Fleet) => manualRunAs('partner', fleet);

async function automationRun({ t, ids, script }: Fleet): Promise<() => Promise<unknown>> {
  const [automation] = await getTestDb().insert(automations).values({
    orgId: t.orgId, name: `hold ${randomUUID()}`, trigger: { type: 'manual' }, conditions: { type: 'devices', deviceIds: ids },
    actions: [{ type: 'run_script', scriptId: script.id }], onFailure: 'stop', createdBy: await operator(t),
  }).returning();
  // What the create route does for a script the automation names.
  const axes = { orgId: t.orgId, partnerId: null };
  await withSystemDbAccessContext(() => db.transaction(async (tx) => {
    const resolved = await resolveAutomationReferencesForOwner(tx, axes, automation!.actions as AutomationAction[], undefined);
    await replaceAutomationResourceBindings(tx, automation!.id, axes, resolved);
  }));
  const [run] = await getTestDb().insert(automationRuns).values({
    automationId: automation!.id, triggeredBy: 'hold-integration', status: 'running', devicesTargeted: ids.length, targetDeviceIds: ids,
  }).returning();
  return () => executeAutomationRun(run!.id, ids);
}

async function monitorTick({ t, script }: Fleet): Promise<() => Promise<unknown>> {
  const monitorId = await alertMonitor(orgOwned(t), 'runsScript');
  await getTestDb().update(monitorDefinitions).set({
    condition: { scriptId: script.id, intervalMinutes: 5, timeoutSeconds: 60, breachOnNonZeroExit: true },
  }).where(eq(monitorDefinitions.id, monitorId));
  await alertPolicy(orgOwned(t), {
    monitors: { attach: [{ monitorId }] }, assignments: [{ level: 'organization', targetId: t.orgId }],
  });
  return () => processScriptMonitorTick();
}

async function flowRun({ t, ids, script }: Fleet): Promise<() => Promise<unknown>> {
  const userId = await operator(t);
  const seeded = await seedEnabledFlowRun({
    orgId: t.orgId, partnerId: t.partnerId, delegatorUserId: userId, tool: 'run_script_on_targets', stepId: 'seeded',
    pin: { stepId: 'seeded', tool: 'run_script_on_targets', source: 'core', tier: 3, approvalScope: null },
  });
  return () => dispatchScriptToDevices({
    run: { id: seeded.runId, orgId: t.orgId, partnerId: t.partnerId }, stepId: 'fleet', leaseToken: null,
    auth: { aiOrigin: { kind: 'flow', flowRunId: seeded.runId } } as never, delegatorUserId: userId, script,
    parameters: {}, runAs: null, offlinePolicy: 'queue', deviceIds: ids, variableScope: undefined,
  });
}

const CALLERS = [
  ['a manual run', manualRun],
  ['a manual run by a partner-level person', partnerManualRun],
  ['an automation', automationRun],
  ['a script monitor tick', monitorTick],
  ['a flow run', flowRun],
] as const;

/** Every device has one execution, one command and one restore-point row, and they name each other. */
async function expectRunRows(ids: string[]) {
  const testDb = getTestDb();
  const executions = await testDb.select().from(scriptExecutions).where(inArray(scriptExecutions.deviceId, ids));
  const commands = await testDb.select().from(deviceCommands).where(inArray(deviceCommands.deviceId, ids));
  const attempts = await testDb.select().from(deviceRestorePointAttempts).where(inArray(deviceRestorePointAttempts.deviceId, ids));
  expect(executions.map((e) => e.deviceId).sort()).toEqual(ids);
  expect(commands.map((c) => c.deviceId).sort()).toEqual(ids);
  expect(attempts.map((a) => a.deviceId).sort()).toEqual(ids);
  for (const attempt of attempts) {
    const command = commands.find((c) => c.deviceId === attempt.deviceId)!;
    const payload = command.payload as { executionId?: string; restorePoint?: { requestId?: string } };
    expect(attempt).toMatchObject({ status: 'requested', trigger: 'script', deviceCommandId: command.id });
    expect(attempt.scriptExecutionId).toBe(executions.find((e) => e.deviceId === attempt.deviceId)!.id);
    expect(payload).toMatchObject({ executionId: attempt.scriptExecutionId, restorePoint: { requestId: attempt.requestId } });
  }
}

/** Nothing of a run that did not go out is left behind. */
async function expectNoRunRows(ids: string[]) {
  const testDb = getTestDb();
  const executions = await testDb.select().from(scriptExecutions).where(inArray(scriptExecutions.deviceId, ids));
  expect(executions.filter((e) => e.status === 'pending')).toEqual([]);
  expect(await testDb.select().from(deviceCommands).where(inArray(deviceCommands.deviceId, ids))).toEqual([]);
  expect(await testDb.select().from(deviceRestorePointAttempts).where(inArray(deviceRestorePointAttempts.deviceId, ids))).toEqual([]);
}

async function setPartnerTrust(t: AlertTenant, trustState: 'trusted' | 'probation') {
  vi.stubEnv('IS_HOSTED', 'true');
  vi.stubEnv('PARTNER_TRUST_MODE', 'enforce');
  await getTestDb().update(partners).set({ trustState }).where(eq(partners.id, t.partnerId));
}

async function runWatched(work: () => Promise<unknown>): Promise<HeldWait[]> {
  const watch = watchHeldWaits();
  try {
    // A cancelled waiter fails the run; the held wait is what the test reports.
    await work().catch((err: unknown) => { if (watch.found.length === 0) throw err; });
  } finally {
    await watch.stop();
  }
  return watch.found;
}

describe('a script run waits for no second connection while its transaction is open (#15416)', () => {
  runDb.each(CALLERS)('%s with no other session', async (_name, prepare) => {
    const fleet = await windowsFleet(2);
    const work = await prepare(fleet);
    expect(await runWatched(work)).toEqual([]);
    await expectRunRows(fleet.ids);
  }, 60_000);

  runDb.each(CALLERS)('%s while a schema change queues on devices', async (_name, prepare) => {
    const fleet = await windowsFleet(2);
    const work = await prepare(fleet);
    expect(await runWatched(() => withThirdSessionQueued((tx) => tx`LOCK TABLE devices IN ACCESS EXCLUSIVE MODE`, work))).toEqual([]);
    await expectRunRows(fleet.ids);
  }, 60_000);

  runDb.each(CALLERS)('%s while a schema change queues on organizations', async (_name, prepare) => {
    const fleet = await windowsFleet(2);
    const work = await prepare(fleet);
    expect(await runWatched(() => withThirdSessionQueued((tx) => tx`LOCK TABLE organizations IN ACCESS EXCLUSIVE MODE`, work))).toEqual([]);
    await expectRunRows(fleet.ids);
  }, 60_000);

  runDb.each(CALLERS)('%s with partner trust enforced, while a schema change queues on organizations', async (_name, prepare) => {
    const fleet = await windowsFleet(2);
    const work = await prepare(fleet);
    await setPartnerTrust(fleet.t, 'trusted');
    expect(await runWatched(() => withThirdSessionQueued((tx) => tx`LOCK TABLE organizations IN ACCESS EXCLUSIVE MODE`, work))).toEqual([]);
    await expectRunRows(fleet.ids);
  }, 60_000);
});

describe('a script run that does not go out leaves no pending execution, command or restore-point row (#15416)', () => {
  runDb.each(CALLERS)('%s refused by partner trust', async (_name, prepare) => {
    const fleet = await windowsFleet(2);
    const work = await prepare(fleet);
    await setPartnerTrust(fleet.t, 'probation');
    expect(await runWatched(() => work().catch(() => undefined))).toEqual([]);
    await expectNoRunRows(fleet.ids);
    // The run got as far as the trust check, and its denial is on record.
    await until('the denial is audited', async () => (await getTestDb().select().from(auditLogs).where(and(
      eq(auditLogs.action, 'partner.trust.capability_denied'), eq(auditLogs.resourceId, fleet.t.partnerId), eq(auditLogs.result, 'denied'),
    ))).length > 0);
  }, 60_000);

  runDb.each(CALLERS)('%s whose command insert fails', async (_name, prepare) => {
    const fleet = await windowsFleet(2);
    const work = await prepare(fleet);
    // A sequence keeps its value when the failed insert rolls back.
    await getTestDb().execute(sql`CREATE SEQUENCE test_refused_commands`);
    await getTestDb().execute(sql`
      CREATE FUNCTION test_refuse_command() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN PERFORM nextval('test_refused_commands'); RAISE EXCEPTION 'test: no command'; END $$`);
    await getTestDb().execute(sql`
      CREATE TRIGGER zz_test_refuse_command BEFORE INSERT ON device_commands
      FOR EACH ROW EXECUTE FUNCTION test_refuse_command()`);
    expect(await runWatched(() => work().catch(() => undefined))).toEqual([]);
    await expectNoRunRows(fleet.ids);
    const [refused] = await getTestDb().execute<{ is_called: boolean }>(sql`SELECT is_called FROM test_refused_commands`);
    expect(refused?.is_called).toBe(true);
  }, 60_000);
});
