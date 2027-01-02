/**
 * The evaluation of a policy commits its remediation runs and queues them
 * afterwards. A process that ends in between: the one-minute scan queues the
 * runs nobody executes, once, for as long as they are still what the policy
 * asks for, and closes the others.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, eq, sql } from 'drizzle-orm';
import { withSystemDbAccessContext } from '../../db';
import { automationActionResults, automationPolicies, automationRuns, automations, deviceCommands, devices } from '../../db/schema';
import { __testOnly, enqueueAutomationRun, getAutomationQueue } from '../../jobs/automationWorker';
import { __processEvaluatePolicy, __processScanDuePolicies, shutdownPolicyEvaluationWorker } from '../../jobs/policyEvaluationWorker';
import { CLOSED_BECAUSE } from '../../jobs/policyRemediationRunSweep';
import { leaveOutRunDevicesInMaintenance } from '../../services/automationRunExecutionClaim';
import { evaluatePolicy } from '../../services/policyEvaluationService';
import { closeRedis } from '../../services/redis';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

let partnerId: string;
let orgId: string;
let policyId: string;
let automationId: string;
let deviceIds: string[];

beforeEach(async () => {
  for (const method of ['warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  ({ id: partnerId } = await createPartner());
  ({ id: orgId } = await createOrganization({ partnerId }));
  const site = await createSite({ orgId });
  deviceIds = (await getTestDb().insert(devices).values(Array.from({ length: 3 }, (_, n) => ({
    orgId, siteId: site.id, agentId: `sweep-${randomUUID()}`, hostname: `sweep-${n}`, osType: 'windows' as const,
    osVersion: '10.0.19045', architecture: 'amd64', agentVersion: '1.0.0', status: 'online' as const,
  }))).returning({ id: devices.id })).map((row) => row.id);
  automationId = await remediation();
  const [policy] = await getTestDb().insert(automationPolicies).values({
    orgId, name: 'sweep', enabled: true, enforcement: 'enforce', checkIntervalMinutes: 60, targets: { deviceIds },
    // No device here satisfies it.
    rules: [{ type: 'os_version', minOsVersion: '99.0.0', remediationAutomationId: automationId }],
  }).returning({ id: automationPolicies.id });
  policyId = policy!.id;
});
afterAll(async () => {
  await shutdownPolicyEvaluationWorker();
  await getAutomationQueue().close();
  await closeRedis();
});

async function remediation(): Promise<string> {
  const [row] = await getTestDb().insert(automations).values({
    orgId, name: `remediation ${randomUUID()}`, enabled: true, trigger: { type: 'manual' },
    actions: [{ type: 'run_script', scriptId: randomUUID() }], onFailure: 'stop',
  }).returning({ id: automations.id });
  return row!.id;
}
/** An evaluation whose process ends after its commit: `afterCommit` never runs. */
async function evaluateAndDie(): Promise<string[]> {
  const [policy] = await getTestDb().select().from(automationPolicies).where(eq(automationPolicies.id, policyId));
  const result = await withSystemDbAccessContext(() => evaluatePolicy(policy!, { source: 'policy-evaluation-worker', requestRemediation: true, deferEnqueue: true }));
  expect(result.afterCommit).toBeTypeOf('function');
  return result.results.map((row) => row.remediationRunId!);
}
const jobOf = async (runId: string) => (await getAutomationQueue().getJob(`automation-run-${runId}`)) ?? null;
const runsOf = () => getTestDb().select().from(automationRuns).orderBy(asc(automationRuns.createdAt));
const change = (values: Partial<typeof automationPolicies.$inferInsert>) => getTestDb().update(automationPolicies).set(values).where(eq(automationPolicies.id, policyId));

describe('remediation runs that were never queued', () => {
  it('are queued by the next scan, once, each for its own device', async () => {
    const runs = await evaluateAndDie();
    expect(await Promise.all(runs.map(jobOf))).toEqual([null, null, null]);
    await __processScanDuePolicies();
    await __processScanDuePolicies();
    const jobs = await Promise.all(runs.map(jobOf));
    expect(jobs.map((job) => (job?.data as { targetDeviceIds: string[] }).targetDeviceIds[0]).sort()).toEqual([...deviceIds].sort());
    expect(await getAutomationQueue().getWaitingCount()).toBe(3);
    expect((await runsOf()).map((run) => run.status)).toEqual(['running', 'running', 'running']);
  });

  it('are the only ones queued when the process ended after some', async () => {
    const [first, ...rest] = await evaluateAndDie();
    await enqueueAutomationRun(first!);
    const before = (await jobOf(first!))!.timestamp;
    await __processScanDuePolicies();
    expect((await jobOf(first!))!.timestamp).toBe(before);
    for (const run of rest) expect(await jobOf(run)).not.toBeNull();
    expect(await getAutomationQueue().getWaitingCount()).toBe(3);
  });

  it('that have begun are left alone', async () => {
    const [begun] = await evaluateAndDie();
    const [run] = await getTestDb().select().from(automationRuns).where(eq(automationRuns.id, begun!));
    await getTestDb().insert(automationActionResults).values({ runId: begun!, deviceId: run!.targetDeviceIds![0]!, orgId, actionIndex: 0, actionType: 'run_script', status: 'running' });
    await __processScanDuePolicies();
    expect(await jobOf(begun!)).toBeNull();
    expect((await runsOf()).map((row) => row.status)).toEqual(['running', 'running', 'running']);
  });

  it('whose device was only left out for its maintenance window sent nothing, so they are queued again', async () => {
    const [leftOut] = await evaluateAndDie();
    const [run] = await getTestDb().select().from(automationRuns).where(eq(automationRuns.id, leftOut!));
    // The process ended after it left the device out, before it closed the run.
    await leaveOutRunDevicesInMaintenance(leftOut!, run!.targetDeviceIds!);
    await __processScanDuePolicies();
    expect(await jobOf(leftOut!)).not.toBeNull();
  });

  it('wait while the next evaluation is owed, which decides about them', async () => {
    const earlier = await evaluateAndDie();
    await change({ lastEvaluatedAt: new Date(Date.now() - 61 * 60_000) });
    await __processScanDuePolicies();
    expect(await Promise.all(earlier.map(jobOf))).toEqual([null, null, null]);
    expect((await runsOf()).map((run) => run.status)).toEqual(['running', 'running', 'running']);
    await __processEvaluatePolicy(policyId);
    await __processScanDuePolicies();
    // One remediation for each device: that of the later evaluation.
    expect(await Promise.all(earlier.map(jobOf))).toEqual([null, null, null]);
    expect(await getAutomationQueue().getWaitingCount()).toBe(3);
  });

  it.each([
    ['more than an hour old', () => getTestDb().update(automationRuns).set({ createdAt: new Date(Date.now() - 61 * 60_000) }), CLOSED_BECAUSE.late],
    ['of a policy that was switched off', () => change({ enabled: false }), CLOSED_BECAUSE.policy],
    ['of a policy that only monitors now', () => change({ enforcement: 'monitor' }), CLOSED_BECAUSE.policy],
    ['of a policy with another remediation now', async () => change({ rules: [{ type: 'os_version', minOsVersion: '99.0.0', remediationAutomationId: await remediation() }] }), CLOSED_BECAUSE.policy],
    ['whose automation was switched off', () => getTestDb().update(automations).set({ enabled: false }), CLOSED_BECAUSE.policy],
  ])('%s are closed, and say why', async (_which, happened, reason) => {
    const runs = await evaluateAndDie();
    await happened();
    await __processScanDuePolicies();
    expect(await Promise.all(runs.map(jobOf))).toEqual([null, null, null]);
    for (const run of await runsOf()) {
      expect(run).toMatchObject({ status: 'failed', completedAt: expect.any(Date) });
      expect((run.logs as Array<{ message: string }>).at(-1)!.message).toBe(reason);
    }
  });

  it('are closed for a device that the policy does not apply to any more, and queued for the others', async () => {
    const runs = await evaluateAndDie();
    await change({ targets: { deviceIds: deviceIds.slice(1) } });
    await __processScanDuePolicies();
    const byDevice = new Map((await runsOf()).map((run) => [run.targetDeviceIds![0]!, run]));
    const gone = byDevice.get(deviceIds[0]!)!;
    expect(gone).toMatchObject({ status: 'failed', completedAt: expect.any(Date) });
    expect((gone.logs as Array<{ message: string }>).at(-1)!.message).toBe(CLOSED_BECAUSE.device);
    expect(await jobOf(gone.id)).toBeNull();
    for (const id of runs.filter((run) => run !== gone.id)) expect(await jobOf(id)).not.toBeNull();
  });

  it('are closed for a device that moved to another organization, also when the automation is for the whole partner', async () => {
    await getTestDb().update(automations).set({ orgId: null, partnerId }).where(eq(automations.id, automationId));
    const runs = await evaluateAndDie();
    expect(runs).toHaveLength(3);
    const other = await createOrganization({ partnerId });
    const site = await createSite({ orgId: other.id });
    await getTestDb().transaction(async (tx) => {
      // Only where the device is matters here, not what a move does besides.
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.update(devices).set({ orgId: other.id, siteId: site.id }).where(eq(devices.id, deviceIds[0]!));
    });
    await __processScanDuePolicies();
    const moved = (await runsOf()).find((run) => run.targetDeviceIds![0] === deviceIds[0])!;
    expect(moved.status).toBe('failed');
    expect(await jobOf(moved.id)).toBeNull();
    expect(await getAutomationQueue().getWaitingCount()).toBe(2);
  });

  it('of an evaluation that a later one followed are closed; the later one has its own', async () => {
    const earlier = await evaluateAndDie();
    const later = await evaluateAndDie();
    await __processScanDuePolicies();
    expect(await Promise.all(earlier.map(jobOf))).toEqual([null, null, null]);
    for (const run of later) expect(await jobOf(run)).not.toBeNull();
    const status = new Map((await runsOf()).map((run) => [run.id, run.status]));
    expect(earlier.map((id) => status.get(id))).toEqual(['failed', 'failed', 'failed']);
    expect(later.map((id) => status.get(id))).toEqual(['running', 'running', 'running']);
  });
});

describe('a remediation run that starts', () => {
  beforeEach(async () => {
    await getTestDb().update(automations).set({ actions: [{ type: 'execute_command', command: 'synthetic-remediation' }] }).where(eq(automations.id, automationId));
  });
  const start = async (runId: string) => {
    await enqueueAutomationRun(runId);
    return __testOnly.processExecuteRun((await jobOf(runId))!.data as never);
  };
  const lastLog = (run: { logs: unknown }) => (run.logs as Array<{ message: string }>).at(-1)!.message;
  const commandsOf = (deviceId: string) => getTestDb().select({ id: deviceCommands.id }).from(deviceCommands).where(eq(deviceCommands.deviceId, deviceId));
  const runOf = async (runId: string) => (await getTestDb().select().from(automationRuns).where(eq(automationRuns.id, runId)))[0]!;

  it('while it waited in the queue the policy stopped applying to its device: it is closed, and nothing is sent', async () => {
    const [first] = await evaluateAndDie();
    const [deviceId] = (await runOf(first!)).targetDeviceIds!;
    await change({ targets: { deviceIds: deviceIds.filter((id) => id !== deviceId) } });
    await start(first!);
    const run = await runOf(first!);
    expect(run).toMatchObject({ status: 'failed', completedAt: expect.any(Date) });
    expect(lastLog(run)).toBe(CLOSED_BECAUSE.device);
    expect(await commandsOf(deviceId!)).toEqual([]);
  });

  it('is started for a device that the policy still applies to', async () => {
    const [first] = await evaluateAndDie();
    await start(first!);
    const run = await runOf(first!);
    expect(JSON.stringify(run.logs)).not.toContain(CLOSED_BECAUSE.device);
    expect(await commandsOf(run.targetDeviceIds![0]!)).toHaveLength(1);
  });

  it('that had begun already is left to its own job', async () => {
    const [first] = await evaluateAndDie();
    const [deviceId] = (await runOf(first!)).targetDeviceIds!;
    await getTestDb().insert(automationActionResults).values({ runId: first!, deviceId: deviceId!, orgId, actionIndex: 0, actionType: 'execute_command', status: 'running' });
    await change({ targets: { deviceIds: deviceIds.filter((id) => id !== deviceId) } });
    await start(first!);
    expect(JSON.stringify((await runOf(first!)).logs)).not.toContain(CLOSED_BECAUSE.device);
  });
});
