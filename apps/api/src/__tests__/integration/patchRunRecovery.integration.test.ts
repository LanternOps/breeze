/**
 * Patch runs whose queue jobs are gone, read back from Postgres by the
 * scheduler's one-minute pass: a device that got nothing yet has its turn while
 * the run goes on; what was sent keeps its own result; everything else is closed
 * and says that nothing was sent.
 */
import './setup';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import {
  alerts,
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configPolicyMaintenanceSettings,
  configurationPolicies,
  deviceCommands,
  devicePatches,
  devices,
  patches,
  patchJobResults,
  patchJobs,
} from '../../db/schema';
import {
  __testOnly as executor,
  getPatchJobDeviceQueue,
  getPatchJobQueue,
  selectStaleScheduledJobIds,
} from '../../jobs/patchJobExecutor';
import { recoverPatchRuns } from '../../jobs/patchRunRecovery';
import { givePatchTurns } from '../../jobs/patchRunTurns';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { deleteDeviceCascade } from '../../services/deviceDeletion';
import { closeRedis } from '../../services/redis';
import { setupTestEnvironment } from './db-utils';
import { assignPatchPolicy, assignPolicy, makeCriticalPatch } from './helpers/patchPolicy';
import { getTestDb } from './setup';

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

let env: Awaited<ReturnType<typeof setupTestEnvironment>>;
/** Approved on every device here, so a run that reaches one sends it. */
let approvedPatch: typeof patches.$inferSelect;
let patchPolicyId: string;

/** A maintenance window that is open now. */
async function openWindow(suppressPatching: boolean): Promise<void> {
  const { linkId } = await assignPolicy(env, 'maintenance');
  await getTestDb().insert(configPolicyMaintenanceSettings)
    .values({ featureLinkId: linkId, recurrence: 'daily', durationHours: 24, timezone: 'UTC', windowStart: '00:00', suppressPatching });
}

async function makeDevices(count: number, status: 'online' | 'offline' = 'online'): Promise<string[]> {
  const rows = await getTestDb().insert(devices).values(Array.from({ length: count }, () => ({
    orgId: env.organization.id,
    siteId: env.site.id,
    agentId: `run-recovery-${randomUUID()}`,
    hostname: `host-${randomUUID().slice(0, 8)}`,
    osType: 'windows' as const,
    osVersion: 'test',
    architecture: 'x64',
    agentVersion: '0.0.0-test',
    status,
  }))).returning({ id: devices.id });
  await getTestDb().insert(devicePatches).values(rows.map((row) => ({
    deviceId: row.id, patchId: approvedPatch.id, orgId: env.organization.id, status: 'pending' as const,
    reportedSeverity: approvedPatch.severity, reportedCategory: approvedPatch.category,
  })));
  return rows.map((row) => row.id);
}

async function makeRun(deviceIds: string[], values: Partial<typeof patchJobs.$inferInsert> = {}, rebootPolicy = 'never'): Promise<string> {
  const [row] = await getTestDb().insert(patchJobs).values({
    orgId: env.organization.id,
    name: 'recovery run',
    patches: { patchIds: [approvedPatch.id] },
    targets: { deviceIds, deployment: { rebootPolicy } },
    devicesTotal: deviceIds.length,
    devicesPending: deviceIds.length,
    ...values,
  }).returning({ id: patchJobs.id });
  return row!.id;
}

/** What the scheduler does with unfinished runs in one tick. */
async function tick(): Promise<void> {
  await recoverPatchRuns();
  await givePatchTurns();
}

const runningSince = (minutes: number): Partial<typeof patchJobs.$inferInsert> => ({
  status: 'running', scheduledAt: minutesAgo(minutes), createdAt: minutesAgo(minutes), startedAt: minutesAgo(minutes),
});

/** An install command for a device of the run, and the patch it carries. */
async function sendInstall(runId: string, deviceId: string, values: Partial<typeof deviceCommands.$inferInsert> = {}) {
  const [patch] = await getTestDb().insert(patches)
    .values({ source: 'microsoft', externalId: `KB${randomUUID().slice(0, 8)}`, title: 'recovery patch', requiresReboot: true })
    .returning({ id: patches.id, externalId: patches.externalId });
  const [command] = await getTestDb().insert(deviceCommands).values({
    deviceId,
    type: 'install_patches',
    status: 'sent',
    payload: { patchJobId: runId, patchIds: [patch!.id], patches: [{ id: patch!.id, externalId: patch!.externalId }] },
    ...values,
  }).returning({ id: deviceCommands.id });
  return { commandId: command!.id, patchId: patch!.id, externalId: patch!.externalId };
}

const succeeded = (finishedMinutesAgo: number): Partial<typeof deviceCommands.$inferInsert> => ({
  status: 'completed',
  completedAt: minutesAgo(finishedMinutesAgo),
  result: { status: 'completed', exitCode: 0, stdout: JSON.stringify({ success: true, installedCount: 1, failedCount: 0, rebootRequired: true }) },
});

async function runRow(id: string) {
  const [row] = await getTestDb().select().from(patchJobs).where(eq(patchJobs.id, id));
  return row!;
}
const rowsOf = (id: string) => getTestDb().select().from(patchJobResults).where(eq(patchJobResults.jobId, id));
const commandsOf = (deviceId: string, type: string) => getTestDb().select().from(deviceCommands)
  .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, type)));
const deviceJob = async (runId: string, deviceId: string) =>
  (await getPatchJobDeviceQueue().getJob(`patch-job-device-${runId}-${deviceId}`))?.getState() ?? null;

beforeEach(async () => {
  env = await setupTestEnvironment({ scope: 'organization' });
  patchPolicyId = await assignPatchPolicy(env);
  approvedPatch = await makeCriticalPatch();
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterAll(async () => {
  await getPatchJobQueue().close();
  await getPatchJobDeviceQueue().close();
  await closeRedis();
});

describe('a run that did not start', () => {
  it('is queued again while it is less than 30 minutes late, and not after that', async () => {
    const [device] = await makeDevices(1);
    const recent = await makeRun([device!], { scheduledAt: minutesAgo(29), createdAt: minutesAgo(29) });
    const late = await makeRun([device!], { scheduledAt: minutesAgo(31), createdAt: minutesAgo(31) });
    const ids = (await withSystemDbAccessContext(() => selectStaleScheduledJobIds())).map((job) => job.id);
    expect(ids).toContain(recent);
    expect(ids).not.toContain(late);
  });

  it('is closed after 30 minutes and says so for each device', async () => {
    const targets = await makeDevices(2);
    const run = await makeRun(targets, { scheduledAt: minutesAgo(31), createdAt: minutesAgo(31) });
    await recoverPatchRuns();
    await recoverPatchRuns();
    expect(await runRow(run)).toMatchObject({ status: 'failed', startedAt: null, devicesPending: 0, devicesFailed: 2 });
    const rows = await rowsOf(run);
    expect(rows.map((row) => row.deviceId).sort()).toEqual([...targets].sort());
    expect(new Set(rows.map((row) => `${row.status}:${row.errorMessage}`))).toEqual(new Set(['skipped:run_not_started_in_time']));
  });

  it('counts from the scheduled minute when the row of an occurrence was made late', async () => {
    const [device] = await makeDevices(1);
    const targets = { deviceIds: [device!], deployment: { rebootPolicy: 'never' }, scheduleOccurrenceKey: '2026-12-27T02:00' };
    const run = await makeRun([device!], { scheduledAt: minutesAgo(31), createdAt: minutesAgo(17), targets });
    await executor.processExecutePatchJob({ type: 'execute-patch-job', patchJobId: run });
    expect(await runRow(run)).toMatchObject({ status: 'failed', startedAt: null });
    const second = await makeRun([device!], { scheduledAt: minutesAgo(31), createdAt: minutesAgo(17), targets });
    expect((await withSystemDbAccessContext(() => selectStaleScheduledJobIds())).map((job) => job.id)).not.toContain(second);
    await recoverPatchRuns();
    expect((await runRow(second)).status).toBe('failed');
  });

  it('is not closed while its time is still to come, or when it was made for a time already past', async () => {
    const [device] = await makeDevices(1);
    const future = await makeRun([device!], { scheduledAt: new Date(Date.now() + 60_000), createdAt: minutesAgo(600) });
    const madeNow = await makeRun([device!], { scheduledAt: minutesAgo(600), createdAt: minutesAgo(1) });
    await recoverPatchRuns();
    expect((await runRow(future)).status).toBe('scheduled');
    expect((await runRow(madeNow)).status).toBe('scheduled');
  });

  it('is closed, not started, by a queue job that comes hours late', async () => {
    const [device] = await makeDevices(1);
    const run = await makeRun([device!], { scheduledAt: minutesAgo(300), createdAt: minutesAgo(300) });
    await executor.processExecutePatchJob({ type: 'execute-patch-job', patchJobId: run });
    expect(await runRow(run)).toMatchObject({ status: 'failed', startedAt: null });
    expect(await deviceJob(run, device!)).toBeNull();
  });
});

/** An open run past its deadline is looked at in one pass of ten. */
async function tenPasses(): Promise<void> {
  for (let n = 0; n < 10; n += 1) await recoverPatchRuns(Date.now() + n * 60_000);
}

describe('a started run whose device jobs are gone', () => {
  it('queues them again, once', async () => {
    const targets = await makeDevices(2);
    const run = await makeRun(targets, runningSince(5));
    await tick();
    await tick();
    for (const device of targets) expect(await deviceJob(run, device)).toBe('prioritized');
    expect(await getPatchJobDeviceQueue().getPrioritizedCount()).toBe(2);
    expect((await runRow(run)).status).toBe('running');
  });

  it('queues nothing when its own jobs are still on the way', async () => {
    const [device] = await makeDevices(1);
    const run = await makeRun([device!], runningSince(1));
    await tick();
    expect(await deviceJob(run, device!)).toBeNull();
    expect(await rowsOf(run)).toEqual([]);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 1 });
  });

  it('that is open past the first check leaves a device alone whose job still waits for a worker', async () => {
    const [reached, waiting] = await makeDevices(2) as [string, string];
    const run = await makeRun([reached, waiting], runningSince(120));
    await sendInstall(run, reached);
    await getPatchJobDeviceQueue().add('execute-patch-job-device',
      { type: 'execute-patch-job-device', patchJobId: run, deviceId: waiting, orgId: env.organization.id },
      { jobId: `patch-job-device-${run}-${waiting}` });
    await recoverPatchRuns();
    await tenPasses();
    expect((await rowsOf(run)).map((row) => row.deviceId)).toEqual([reached]);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 1, devicesQueued: 1, devicesFailed: 0 });
  });

  describe('of a configuration policy', () => {
    const occurrence = (devicesOfRun: string[]) => ({ deviceIds: devicesOfRun, deployment: { rebootPolicy: 'never' }, scheduleOccurrenceKey: '2026-12-27T02:00' });
    /** The policy, its settings and its assignment are older than the run. */
    async function policyIsOlder(): Promise<void> {
      await getTestDb().update(configurationPolicies).set({ updatedAt: minutesAgo(600) });
      await getTestDb().update(configPolicyFeatureLinks).set({ updatedAt: minutesAgo(600) });
      await getTestDb().update(configPolicyAssignments).set({ createdAt: minutesAgo(600) });
    }
    const changes = {
      nothing: async () => {},
      'the policy was switched off': () => getTestDb().update(configurationPolicies).set({ status: 'inactive' }),
      'the policy was changed since': () => getTestDb().update(configurationPolicies).set({ updatedAt: minutesAgo(2) }),
      'the assignment is gone': () => getTestDb().delete(configPolicyAssignments),
    };

    it.each([
      ['a scheduled run', 'nothing', true],
      ['a scheduled run', 'the policy was switched off', false],
      ['a scheduled run', 'the policy was changed since', false],
      ['a scheduled run', 'the assignment is gone', false],
      ['a run a person started', 'nothing', true],
      ['a run a person started', 'the policy was switched off', false],
      ['a run a person started', 'the policy was changed since', false],
      // Its devices were named by the person, not by the assignment.
      ['a run a person started', 'the assignment is gone', true],
    ] as const)('%s, after "%s": started again %s', async (kind, change, again) => {
      const [device] = await makeDevices(1) as [string];
      await policyIsOlder();
      const targets = kind === 'a scheduled run' ? { targets: occurrence([device]) } : {};
      const started = await makeRun([device], { ...runningSince(5), configPolicyId: patchPolicyId, ...targets });
      const unstarted = await makeRun([device], { scheduledAt: minutesAgo(5), createdAt: minutesAgo(5), configPolicyId: patchPolicyId, ...targets, ...(targets.targets ? { targets: { ...targets.targets, scheduleOccurrenceKey: '2026-12-27T02:01' } } : {}) });
      await changes[change]();
      await tick();
      expect(await deviceJob(started, device)).toBe(again ? 'prioritized' : null);
      expect((await withSystemDbAccessContext(() => selectStaleScheduledJobIds())).map((job) => job.id)).toEqual(again ? [unstarted] : []);
      expect(await runRow(started)).toMatchObject({ status: 'running', devicesPending: 1 });
    });

    it.each([['as before', 1, null], ['to a closer policy', 0, 'policy_no_longer_applies']] as const)(
      'that starts late asks which policy the device has: %s', async (now, installs, reason) => {
        const [device] = await makeDevices(1, 'offline') as [string];
        if (now === 'to a closer policy') {
          const closer = await assignPatchPolicy(env);
          await getTestDb().update(configPolicyAssignments).set({ level: 'device', targetId: device }).where(eq(configPolicyAssignments.configPolicyId, closer));
        }
        const run = await makeRun([device], { ...runningSince(1), scheduledAt: minutesAgo(6), createdAt: minutesAgo(6), configPolicyId: patchPolicyId, targets: occurrence([device]) });
        await executor.processExecuteDevice({ type: 'execute-patch-job-device', patchJobId: run, deviceId: device, orgId: env.organization.id });
        expect(await commandsOf(device, 'install_patches')).toHaveLength(installs);
        expect((await rowsOf(run)).map((row) => row.errorMessage)).toEqual([reason]);
      });
  });

  describe('and a pass that runs out of time', () => {
    /** Every look at the queue takes half a minute of the 40 seconds a pass has. */
    async function slowQueue(work: (looked: string[]) => Promise<void>): Promise<void> {
      const queue = getPatchJobDeviceQueue();
      const getJob = queue.getJob.bind(queue);
      const looked: string[] = [];
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
      const spy = vi.spyOn(queue, 'getJob').mockImplementation(async (id) => {
        vi.setSystemTime(Date.now() + 30_000);
        looked.push(id.slice('patch-job-device-'.length, 'patch-job-device-'.length + 36));
        return getJob(id);
      });
      try {
        await work(looked);
      } finally {
        spy.mockRestore();
        vi.useRealTimers();
      }
    }
    const runWithId = (n: number, targets: string[]) =>
      makeRun(targets, { ...runningSince(10), id: `00000000-0000-4000-8000-00000000000${n}` });

    it('is left in the middle; the next pass begins with the run behind it', async () => {
      const targets = await makeDevices(4);
      const large = await runWithId(1, targets.slice(0, 3));
      const small = await runWithId(2, targets.slice(3));
      for (const [n, device] of targets.entries()) await sendInstall(n < 3 ? large : small, device);
      await slowQueue(async (looked) => {
        await recoverPatchRuns();
        expect(looked).toEqual([large, large]);
        await recoverPatchRuns();
        expect(looked).toEqual([large, large, small, large]);
        await recoverPatchRuns();
        expect(looked).toHaveLength(4);
      });
      expect([(await rowsOf(large)).length, (await rowsOf(small)).length]).toEqual([3, 1]);
    });

    it('does not end a run whose installs it has not all recorded, also when the run is over', async () => {
      const targets = await makeDevices(3);
      const run = await makeRun(targets, runningSince(6 * 60 + 5));
      for (const device of targets) await sendInstall(run, device, succeeded(5 * 60));
      await slowQueue(async () => {
        await recoverPatchRuns();
        expect(await runRow(run)).toMatchObject({ status: 'running', devicesFailed: 0 });
        await recoverPatchRuns();
      });
      expect(await runRow(run)).toMatchObject({ status: 'completed', devicesCompleted: 3, devicesFailed: 0, devicesPending: 0 });
    });
  });

  it('queues the others when one device cannot be queued, and that one in the next pass', async () => {
    const targets = await makeDevices(3);
    const run = await makeRun(targets, runningSince(5));
    vi.spyOn(getPatchJobDeviceQueue(), 'add').mockRejectedValueOnce(new Error('Redis was away'));
    await tick();
    expect((await Promise.all(targets.map((device) => deviceJob(run, device)))).filter((state) => state === 'prioritized')).toHaveLength(2);
    await tick();
    for (const device of targets) expect(await deviceJob(run, device)).toBe('prioritized');
  });

  it('hands a device over once, also when the task that sent its install is still there', async () => {
    const [first, second] = await makeDevices(2) as [string, string];
    const run = await makeRun([first, second], runningSince(10));
    const install = await sendInstall(run, first);
    await recoverPatchRuns();
    // The task's own wait ends now, and it hands the device over as well.
    await withSystemDbAccessContext(() => executor.handOffRunningDevice(
      { type: 'execute-patch-job-device', patchJobId: run, deviceId: first, orgId: env.organization.id },
      { kind: 'prepared', commandId: install.commandId, targets: {}, approvedPatches: [{ patchId: install.patchId, externalId: install.externalId, requiresReboot: false }] },
      {},
    ));
    expect(await rowsOf(run)).toHaveLength(1);
    expect(await runRow(run)).toMatchObject({ devicesPending: 1, devicesQueued: 1 });
  });

  it('goes on with the others when a device was reached; at its end the rest is recorded as not sent', async () => {
    const [reached, unreached] = await makeDevices(2) as [string, string];
    const run = await makeRun([reached, unreached], runningSince(10));
    const install = await sendInstall(run, reached);

    await tick();
    expect(await deviceJob(run, unreached)).toBe('prioritized');
    // The install on its way keeps its own result: it waits for the agent's answer now.
    expect(await rowsOf(run)).toEqual([expect.objectContaining({ deviceId: reached, patchId: install.patchId, status: 'queued' })]);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 1, devicesQueued: 1 });

    await getTestDb().update(patchJobs).set({ startedAt: minutesAgo(6 * 60 + 1) }).where(eq(patchJobs.id, run));
    await tick();
    expect((await rowsOf(run)).find((row) => row.deviceId === unreached))
      .toMatchObject({ status: 'skipped', patchId: null, errorMessage: 'run_stopped_before_device' });
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 0, devicesQueued: 1, devicesFailed: 1 });
    expect(await commandsOf(unreached, 'install_patches')).toEqual([]);
  });

  it('records an install that already finished with its own result', async () => {
    const [device] = await makeDevices(1) as [string];
    const run = await makeRun([device], runningSince(60));
    const install = await sendInstall(run, device, succeeded(50));
    await recoverPatchRuns();
    expect(await runRow(run)).toMatchObject({ status: 'completed', devicesCompleted: 1, devicesFailed: 0, devicesPending: 0, devicesQueued: 0 });
    expect((await rowsOf(run)).filter((row) => row.patchId === install.patchId)).toEqual([expect.objectContaining({ status: 'completed' })]);
  });

  it('restarts a device for an install that just finished, and holds the restart for one that finished long ago', async () => {
    const [fresh, old] = await makeDevices(2) as [string, string];
    const freshRun = await makeRun([fresh], runningSince(20), 'if_required');
    await sendInstall(freshRun, fresh, succeeded(2));
    const oldRun = await makeRun([old], runningSince(60), 'if_required');
    await sendInstall(oldRun, old, succeeded(50));

    await recoverPatchRuns();
    await recoverPatchRuns();

    expect(await commandsOf(fresh, 'schedule_reboot')).toHaveLength(1);
    expect(await commandsOf(old, 'schedule_reboot')).toEqual([]);
    expect((await rowsOf(oldRun)).filter((row) => row.restartHoldReason !== null))
      .toEqual([expect.objectContaining({ patchId: null, restartHoldReason: 'install_recorded_late' })]);
  });

  it.each([[50, 1], [25 * 60, 0]])('in an open window restarts for an install that ended %i minutes ago: %i', async (minutes, restarts) => {
    await openWindow(false);
    const [device] = await makeDevices(1) as [string];
    const run = await makeRun([device], runningSince(minutes + 10), 'maintenance_window');
    await sendInstall(run, device, succeeded(minutes));
    await recoverPatchRuns();
    expect(await commandsOf(device, 'schedule_reboot')).toHaveLength(restarts);
    expect((await rowsOf(run)).filter((row) => row.restartHoldReason !== null)).toHaveLength(1 - restarts);
  });

  it.each([[50, 1], [25 * 60, 0]])('raises an alert for an install that failed %i minutes ago: %i', async (minutes, raised) => {
    const [device] = await makeDevices(1) as [string];
    const run = await makeRun([device], runningSince(minutes + 10));
    await sendInstall(run, device, { status: 'failed', completedAt: minutesAgo(minutes), result: { status: 'failed', exitCode: 1, error: 'failed' } });
    await recoverPatchRuns();
    expect(await runRow(run)).toMatchObject({ status: 'failed', devicesFailed: 1 });
    expect(await getTestDb().select({ id: alerts.id }).from(alerts).where(eq(alerts.deviceId, device))).toHaveLength(raised);
  });

  it('records an install that finished also when the first look at it failed and the run is over', async () => {
    const [device] = await makeDevices(1) as [string];
    const run = await makeRun([device], runningSince(6 * 60 + 5));
    await sendInstall(run, device, succeeded(5 * 60));
    vi.spyOn(getPatchJobDeviceQueue(), 'getJob').mockRejectedValueOnce(new Error('Redis was away'));
    await recoverPatchRuns();
    await recoverPatchRuns();
    expect(await runRow(run)).toMatchObject({ status: 'completed', devicesCompleted: 1, devicesFailed: 0 });
  });

  it('records an install that finished also when the run was interrupted for so long that it is stopped', async () => {
    const [device] = await makeDevices(1) as [string];
    const run = await makeRun([device], runningSince(60));
    await sendInstall(run, device, succeeded(50));
    await givePatchTurns();
    await tick();
    expect(await runRow(run)).toMatchObject({ status: 'completed', devicesCompleted: 1, devicesFailed: 0 });
  });

  it('ends a run whose sent install can never be recorded, a day after its end', async () => {
    const [device] = await makeDevices(1) as [string];
    const run = await makeRun([device], runningSince(31 * 60));
    await sendInstall(run, device);
    vi.spyOn(getPatchJobDeviceQueue(), 'getJob').mockRejectedValue(new Error('Redis cannot say'));
    await recoverPatchRuns();
    vi.mocked(getPatchJobDeviceQueue().getJob).mockRestore();
    expect(await runRow(run)).toMatchObject({ status: 'failed', devicesPending: 0, devicesFailed: 1 });
  });

  it.each([[1, 'failed', 0], [2, 'running', 1]] as const)(
    'does not wait for a device that was deleted during its install (%i sent)', async (sent, status, queued) => {
      const targets = await makeDevices(sent);
      const run = await makeRun(targets, runningSince(60));
      for (const device of targets) await sendInstall(run, device);
      await recoverPatchRuns();
      expect(await runRow(run)).toMatchObject({ devicesPending: 0, devicesQueued: sent });
      await withSystemDbAccessContext(() => db.transaction((tx) => deleteDeviceCascade(tx as never, targets[0]!)));
      await tenPasses();
      expect(await runRow(run)).toMatchObject({ status: 'running', devicesQueued: sent });

      await getTestDb().update(patchJobs).set({ startedAt: minutesAgo(6 * 60 + 5) }).where(eq(patchJobs.id, run));
      await tenPasses();
      expect(await runRow(run)).toMatchObject({ status, devicesQueued: queued, devicesFailed: 1 });
    });

  it('leaves a run alone whose device jobs are still in the queue', async () => {
    const [sent, waiting] = await makeDevices(2) as [string, string];
    const run = await makeRun([sent, waiting], runningSince(10));
    await sendInstall(run, sent);
    for (const deviceId of [sent, waiting]) {
      await getPatchJobDeviceQueue().add('execute-patch-job-device',
        { type: 'execute-patch-job-device', patchJobId: run, deviceId, orgId: env.organization.id },
        { jobId: `patch-job-device-${run}-${deviceId}` });
    }
    await recoverPatchRuns();
    expect(await rowsOf(run)).toEqual([]);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 2 });
  });

  it('closes an old run nobody finished, with one row per device however often it is asked', async () => {
    const targets = await makeDevices(3);
    const run = await makeRun(targets, runningSince(60 * 24 * 30));
    await Promise.all([recoverPatchRuns(), recoverPatchRuns()]);
    await recoverPatchRuns();
    expect(await runRow(run)).toMatchObject({ status: 'failed', devicesFailed: 3, devicesPending: 0 });
    expect(await rowsOf(run)).toHaveLength(3);
    for (const device of targets) expect(await commandsOf(device, 'install_patches')).toEqual([]);
  });
});

describe('a device job that runs again, or late', () => {
  const runDevice = (runId: string, deviceId: string) => executor.processExecuteDevice({
    type: 'execute-patch-job-device', patchJobId: runId, deviceId, orgId: env.organization.id,
  });

  it('counts a device without approved patches once', async () => {
    const [first, second] = await makeDevices(2) as [string, string];
    const run = await makeRun([first, second], { ...runningSince(1), patches: { ringId: null, autoApprove: {} } });
    await runDevice(run, first);
    await runDevice(run, first);
    expect(await rowsOf(run)).toHaveLength(1);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 1, devicesCompleted: 1 });
  });

  it.each([[36, 1], [300, 1], [361, 0]])('%i minutes after the start sends %i install(s)', async (minutes, installs) => {
    const [device, other] = await makeDevices(2, 'offline') as [string, string];
    const run = await makeRun([device, other], { ...runningSince(minutes), turnsCheckedAt: new Date() });
    await runDevice(run, device);
    expect(await commandsOf(device, 'install_patches')).toHaveLength(installs);
    expect((await rowsOf(run)).map((row) => `${row.status}:${row.errorMessage}`)).toEqual([installs ? 'queued:null' : 'skipped:run_stopped_before_device']);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 1, devicesQueued: installs, devicesFailed: 1 - installs, devicesCompleted: 0 });
  });

  it('sends nothing for a run that no pass looked after since its start 36 minutes ago', async () => {
    const [device] = await makeDevices(1, 'offline') as [string];
    const run = await makeRun([device], runningSince(36));
    await runDevice(run, device);
    expect(await commandsOf(device, 'install_patches')).toEqual([]);
    expect(await rowsOf(run)).toEqual([]);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 1 });
  });

  it('of a run whose row the scheduler wrote minutes after the slot is not late: it had just asked', async () => {
    await openWindow(true);
    const [device] = await makeDevices(1, 'offline') as [string];
    const run = await makeRun([device], { ...runningSince(1), scheduledAt: minutesAgo(6), createdAt: minutesAgo(1), configPolicyId: patchPolicyId,
      targets: { deviceIds: [device], deployment: { rebootPolicy: 'never' }, scheduleOccurrenceKey: '2026-12-27T02:00' } });
    await runDevice(run, device);
    expect(await commandsOf(device, 'install_patches')).toHaveLength(1);
    expect((await rowsOf(run)).map((row) => row.status)).toEqual(['queued']);
  });

  it('of a run on time, that waited for a worker until patching is held, sends the install, and the device gets it afterwards', async () => {
    await openWindow(true);
    const [device] = await makeDevices(1, 'offline') as [string];
    const run = await makeRun([device], { ...runningSince(120), turnsCheckedAt: new Date(), configPolicyId: patchPolicyId });
    await runDevice(run, device);
    const [command] = await commandsOf(device, 'install_patches');
    expect((await rowsOf(run)).map((row) => row.status)).toEqual(['queued']);
    const [row] = await getTestDb().select({ agentId: devices.agentId }).from(devices).where(eq(devices.id, device));
    const claim = () => withSystemDbAccessContext(() => claimPendingCommandsForDevice({ deviceId: device, agentId: row!.agentId!, installIncarnation: 1 }));
    expect(await claim()).toEqual([]);
    await getTestDb().update(configPolicyMaintenanceSettings).set({ suppressPatching: false });
    expect((await claim()).map((claimed) => claimed.id)).toEqual([command!.id]);
  });

  it.each([[true, 0], [false, 1]])('of a run that started late, with patching held in a window (%s), sends %i install(s)', async (held, installs) => {
    await openWindow(held);
    const [device] = await makeDevices(1, 'offline') as [string];
    const run = await makeRun([device], { ...runningSince(1), scheduledAt: minutesAgo(6), createdAt: minutesAgo(6), configPolicyId: patchPolicyId });
    await runDevice(run, device);
    await runDevice(run, device);
    expect(await commandsOf(device, 'install_patches')).toHaveLength(installs);
    expect((await rowsOf(run)).map((row) => row.errorMessage)).toEqual([held ? 'maintenance_window' : null]);
  });

  it('hands an install over at once that an earlier task sent', async () => {
    const [device] = await makeDevices(1) as [string];
    const run = await makeRun([device], runningSince(5));
    const install = await sendInstall(run, device);
    await runDevice(run, device);
    expect(await rowsOf(run)).toEqual([expect.objectContaining({ patchId: install.patchId, status: 'queued' })]);
    expect(await runRow(run)).toMatchObject({ devicesPending: 0, devicesQueued: 1 });
    expect(await commandsOf(device, 'install_patches')).toHaveLength(1);
  });
});
