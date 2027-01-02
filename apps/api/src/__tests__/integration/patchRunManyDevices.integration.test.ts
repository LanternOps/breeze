/**
 * A patch run over more devices than there are workers. A worker is free again
 * as soon as it has sent an install, however long the install takes: every
 * device is patched, once, and has its own row.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { withSystemDbAccessContext } from '../../db';
import { deviceCommands, devicePatches, devices, patchJobResults, patchJobs } from '../../db/schema';
import { __testOnly as executor } from '../../jobs/patchJobExecutor';
import { handleInstallPatchesResult } from '../../services/patchJobFinalizer';
import { createSite, setupTestEnvironment } from './db-utils';
import { assignPatchPolicy, makeCriticalPatch } from './helpers/patchPolicy';
import { getTestDb } from './setup';

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

let env: Awaited<ReturnType<typeof setupTestEnvironment>>;
let patchId: string;

beforeEach(async () => {
  env = await setupTestEnvironment({ scope: 'organization' });
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});

/** Ten at a site at most, so that each of them has a place. */
async function makeDevices(count: number, offline: number): Promise<string[]> {
  await assignPatchPolicy(env);
  const siteIds = [env.site.id];
  while (siteIds.length * 10 < count) siteIds.push((await createSite({ orgId: env.organization.id }))!.id);
  const patch = await makeCriticalPatch();
  patchId = patch.id;
  const rows = await getTestDb().insert(devices).values(Array.from({ length: count }, (_, n) => ({
    orgId: env.organization.id, siteId: siteIds[n % siteIds.length]!, agentId: `many-${randomUUID()}`, hostname: `host-${n}`,
    osType: 'windows' as const, osVersion: 'test', architecture: 'x64', agentVersion: '0.0.0-test',
    status: n < offline ? 'offline' as const : 'online' as const,
  }))).returning({ id: devices.id });
  await getTestDb().insert(devicePatches).values(rows.map(({ id }) => ({ deviceId: id, patchId, orgId: env.organization.id, status: 'pending' as const, reportedSeverity: patch.severity, reportedCategory: patch.category })));
  return rows.map((row) => row.id);
}

async function makeRun(deviceIds: string[], rebootPolicy = 'never'): Promise<string> {
  const [run] = await getTestDb().insert(patchJobs).values({
    orgId: env.organization.id, name: 'many devices', status: 'running', startedAt: new Date(), scheduledAt: new Date(),
    patches: { patchIds: [patchId] },
    targets: { deviceIds, deployment: { rebootPolicy } },
    devicesTotal: deviceIds.length, devicesPending: deviceIds.length,
  }).returning({ id: patchJobs.id });
  return run!.id;
}

const startedAgo = (run: string, minutes: number) =>
  getTestDb().update(patchJobs).set({ startedAt: minutesAgo(minutes), scheduledAt: minutesAgo(minutes), createdAt: minutesAgo(minutes) }).where(eq(patchJobs.id, run));
const installs = (deviceIds: string[]) => getTestDb().select().from(deviceCommands)
  .where(and(inArray(deviceCommands.deviceId, deviceIds), eq(deviceCommands.type, 'install_patches')));
const rowsOf = (run: string) => getTestDb().select().from(patchJobResults).where(eq(patchJobResults.jobId, run));
const runRow = async (run: string) => (await getTestDb().select().from(patchJobs).where(eq(patchJobs.id, run)))[0]!;
/** The workers' part. No device answers meanwhile. */
const work = (run: string, deviceIds: string[]) => Promise.all(deviceIds.map((deviceId) => executor.processExecuteDevice(
  { type: 'execute-patch-job-device', patchJobId: run, deviceId, orgId: env.organization.id })));
const checkCompletion = (run: string) =>
  withSystemDbAccessContext(() => executor.processCheckCompletion({ type: 'check-completion', patchJobId: run }));
const SUCCESS = { success: true, installedCount: 1, failedCount: 0, rebootRequired: false };
const answer = async (command: typeof deviceCommands.$inferSelect, summary: object = SUCCESS) => {
  await getTestDb().update(deviceCommands).set({ status: 'completed', completedAt: new Date() }).where(eq(deviceCommands.id, command.id));
  await withSystemDbAccessContext(() => handleInstallPatchesResult({
    agentId: 'agent', command, commandId: command.id, resolvedDeviceId: command.deviceId,
    result: { status: 'completed', exitCode: 0 }, stdout: JSON.stringify(summary),
  } as never));
};

describe('a run over more devices than workers, with installs of more than 35 minutes', () => {
  it('sends every device its install at once and once, and tells the outcome of each', async () => {
    const targets = await makeDevices(23, 1);
    const offline = targets[0]!;
    const run = await makeRun(targets);
    // Ends although no device has answered.
    await work(run, targets);
    await startedAgo(run, 36);
    await checkCompletion(run);

    const sent = await installs(targets);
    expect(sent.map((command) => command.deviceId).sort()).toEqual([...targets].sort());
    const waiting = await rowsOf(run);
    expect(waiting.map((row) => `${row.deviceId}:${row.status}`).sort()).toEqual(targets.map((id) => `${id}:queued`).sort());
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 0, devicesQueued: targets.length, devicesFailed: 0, devicesCompleted: 0 });

    for (const command of sent) if (command.deviceId !== offline) await answer(command);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 0, devicesQueued: 1, devicesFailed: 0, devicesCompleted: targets.length - 1 });
    await answer(sent.find((command) => command.deviceId === offline)!);
    expect(await runRow(run)).toMatchObject({ status: 'completed', devicesQueued: 0, devicesFailed: 0, devicesCompleted: targets.length });
    expect(new Set((await rowsOf(run)).map((row) => row.status))).toEqual(new Set(['completed']));
  }, 30_000);

  it('does not fail, 36 minutes after its start, the devices no worker has reached yet', async () => {
    const targets = await makeDevices(4, 0);
    const run = await makeRun(targets);
    await work(run, targets.slice(0, 2));
    for (const command of await installs(targets)) await answer(command);
    await startedAgo(run, 36);
    await checkCompletion(run);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 2, devicesFailed: 0, devicesCompleted: 2 });
    await work(run, targets.slice(2));
    for (const command of await installs(targets.slice(2))) await answer(command);
    expect(await runRow(run)).toMatchObject({ status: 'completed', devicesCompleted: 4, devicesFailed: 0 });
  }, 30_000);

  it('that is over sends nothing more, says so for each device left, and keeps the result of one at work', async () => {
    const targets = await makeDevices(3, 0) as [string, string, string];
    const [done, atWork, waiting] = targets;
    const run = await makeRun(targets);
    await work(run, [done, atWork]);
    await answer((await installs([done]))[0]!);
    await startedAgo(run, 6 * 60 + 1);
    await checkCompletion(run);
    await work(run, [waiting]);
    expect((await rowsOf(run)).map((row) => `${row.deviceId}:${row.status}:${row.errorMessage}`).sort()).toEqual([
      `${done}:completed:null`, `${atWork}:queued:null`, `${waiting}:skipped:run_stopped_before_device`,
    ].sort());
    expect(await installs([waiting])).toEqual([]);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 0, devicesQueued: 1, devicesFailed: 1, devicesCompleted: 1 });

    await answer((await installs([atWork]))[0]!);
    expect(await runRow(run)).toMatchObject({ status: 'failed', devicesPending: 0, devicesQueued: 0, devicesFailed: 1, devicesCompleted: 2 });
  }, 60_000);

  it('is not closed over a task that is just sending: that device is not reported as "not sent"', async () => {
    const [device] = await makeDevices(1, 0) as [string];
    const run = await makeRun([device]);
    let commit!: () => void;
    const held = new Promise<void>((resolve) => { commit = resolve; });
    let prepared!: () => void;
    const sending = new Promise<void>((resolve) => { prepared = resolve; });
    const task = withSystemDbAccessContext(async () => {
      await executor.prepareDeviceExecution({ type: 'execute-patch-job-device', patchJobId: run, deviceId: device, orgId: env.organization.id });
      prepared();
      await held;
    });
    await sending;
    const check = withSystemDbAccessContext(() => executor.processCheckCompletion({ type: 'check-completion', patchJobId: run, stopWaiting: true }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    commit();
    await Promise.all([task, check]);
    expect(await installs([device])).toHaveLength(1);
    expect((await rowsOf(run)).map((row) => row.status)).toEqual(['queued']);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesQueued: 1, devicesFailed: 0 });
  });
});

describe('a real result for a device that was recorded as "not sent"', () => {
  /** A job that ended with that row, and an install that was under way all the same. */
  async function stoppedOver(device: string, run: string): Promise<void> {
    await getTestDb().insert(patchJobResults).values({ jobId: run, deviceId: device, patchId: null, status: 'skipped', errorMessage: 'run_stopped_before_device', completedAt: new Date() });
    await getTestDb().update(patchJobs).set({ status: 'failed', completedAt: new Date(), devicesPending: 0, devicesFailed: 1 }).where(eq(patchJobs.id, run));
  }

  it.each([
    [{ ...SUCCESS, rebootRequired: true }, { status: 'completed', devicesCompleted: 1, devicesFailed: 0 }, 'completed', 1],
    [{ success: false, installedCount: 0, failedCount: 1, rebootRequired: false }, { status: 'failed', devicesCompleted: 0, devicesFailed: 1 }, 'failed', 0],
  ])('that the agent reports (%o) replaces it, once, with the restart it owes', async (summary, job, row, restarts) => {
    const [device] = await makeDevices(1, 0) as [string];
    const run = await makeRun([device], 'if_required');
    const [command] = await getTestDb().insert(deviceCommands).values({
      deviceId: device, type: 'install_patches', status: 'sent', payload: { patchJobId: run, patchIds: [patchId], patches: [{ id: patchId, externalId: 'KB1' }] },
    }).returning();
    await stoppedOver(device, run);
    await answer(command!, summary);
    await answer(command!, summary);
    expect(await rowsOf(run)).toEqual([expect.objectContaining({ deviceId: device, patchId, status: row })]);
    expect(await runRow(run)).toMatchObject({ ...job, devicesPending: 0, devicesQueued: 0 });
    expect(await getTestDb().select().from(deviceCommands).where(and(eq(deviceCommands.deviceId, device), eq(deviceCommands.type, 'schedule_reboot')))).toHaveLength(restarts);
  });
});
