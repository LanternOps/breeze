/**
 * How many installs of patches run at one site at the same time, and which
 * device is next. The clock of these tests is the age of the rows: a minute
 * passes by making every row a minute older, so that Postgres sees it as well.
 */
import './setup';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Worker } from 'bullmq';
import { Hono } from 'hono';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configPolicyMaintenanceSettings,
  configurationPolicies,
  deviceCommands,
  devicePatches,
  devices,
  patchJobResults,
  patchJobs,
} from '../../db/schema';
import { __testOnly as executor, getPatchJobDeviceQueue, getPatchJobQueue } from '../../jobs/patchJobExecutor';
import { recoverPatchRuns } from '../../jobs/patchRunRecovery';
import { givePatchTurns } from '../../jobs/patchRunTurns';
import { patchRoutes } from '../../routes/patches';
import { reapStaleDeviceCommands } from '../../jobs/staleCommandReaper';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { handleInstallPatchesResult } from '../../services/patchJobFinalizer';
import * as patchRunPolicy from '../../services/patchRunPolicy';
import { closeRedis, getBullMQConnection } from '../../services/redis';
import { createIntegrationTestClient, createOrganization, createSite, setupTestEnvironment } from './db-utils';
import { assignPatchPolicy, assignPolicy, makeCriticalPatch } from './helpers/patchPolicy';
import { getTestDb } from './setup';

// An ES module namespace cannot be spied on; a copy can.
vi.mock('../../services/patchRunPolicy', async (importActual) => ({
  ...await importActual<typeof import('../../services/patchRunPolicy')>(),
}));

const LIMIT = 10;
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

let env: Awaited<ReturnType<typeof setupTestEnvironment>>;
let patch: Awaited<ReturnType<typeof makeCriticalPatch>>;
let policyId: string;

beforeEach(async () => {
  env = await setupTestEnvironment({ scope: 'organization' });
  policyId = await assignPatchPolicy(env);
  patch = await makeCriticalPatch();
  await getPatchJobDeviceQueue().obliterate({ force: true });
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterAll(async () => {
  await getPatchJobQueue().close();
  await getPatchJobDeviceQueue().close();
  await closeRedis();
});

const anotherSite = async () => (await createSite({ orgId: env.organization.id }))!.id;

async function makeDevices(count: number, siteId = env.site.id, status: 'online' | 'offline' = 'online', orgId = env.organization.id): Promise<string[]> {
  const rows = await getTestDb().insert(devices).values(Array.from({ length: count }, () => ({
    orgId, siteId, agentId: `site-limit-${randomUUID()}`, hostname: `host-${randomUUID().slice(0, 8)}`,
    osType: 'windows' as const, osVersion: 'test', architecture: 'x64', agentVersion: '0.0.0-test', status,
  }))).returning({ id: devices.id });
  await getTestDb().insert(devicePatches).values(rows.map(({ id }) => ({
    deviceId: id, patchId: patch.id, orgId, status: 'pending' as const, reportedSeverity: patch.severity, reportedCategory: patch.category,
  })));
  return rows.map((row) => row.id);
}

type RunValues = Partial<typeof patchJobs.$inferInsert>;
async function makeRun(deviceIds: string[], minutes = 0, values: RunValues = {}): Promise<string> {
  const at = minutesAgo(minutes);
  const [run] = await getTestDb().insert(patchJobs).values({
    orgId: env.organization.id, name: 'site limit', status: 'running', startedAt: at, scheduledAt: at, createdAt: at, turnsCheckedAt: at,
    patches: { patchIds: [patch.id] },
    targets: { deviceIds, deployment: { rebootPolicy: 'never' } },
    devicesTotal: deviceIds.length, devicesPending: deviceIds.length,
    ...values,
  }).returning({ id: patchJobs.id });
  return run!.id;
}

const runRow = async (id: string) => (await getTestDb().select().from(patchJobs).where(eq(patchJobs.id, id)))[0]!;
const rowsOf = (id: string) => getTestDb().select().from(patchJobResults).where(eq(patchJobResults.jobId, id));
const installs = (deviceIds: string[]) => getTestDb().select().from(deviceCommands)
  .where(and(inArray(deviceCommands.deviceId, deviceIds), eq(deviceCommands.type, 'install_patches')));
const atWork = async (deviceIds: string[]) => (await installs(deviceIds)).filter((c) => c.status === 'pending' || c.status === 'sent');
const evaluate = (patchJobId: string, deviceId: string, more: { orgId?: string; turn?: boolean } = {}) => executor.processExecuteDevice({
  type: 'execute-patch-job-device', patchJobId, deviceId, orgId: env.organization.id, ...more,
});

/** The heartbeat of a device: the test has no socket, so it is what delivers. */
async function heartbeat(deviceId: string): Promise<string[]> {
  const [row] = await getTestDb().select({ agentId: devices.agentId }).from(devices).where(eq(devices.id, deviceId));
  return (await withSystemDbAccessContext(() => claimPendingCommandsForDevice({ deviceId, agentId: row!.agentId!, installIncarnation: 1 })))
    .map((command) => command.id);
}
/** An install that a device has had for some minutes, of a run or of nobody. */
async function installAtWork(deviceId: string, patchJobId: string | null, minutes = 1): Promise<string> {
  const [command] = await getTestDb().insert(deviceCommands).values({
    deviceId, type: 'install_patches', status: 'sent', createdAt: minutesAgo(minutes), executedAt: minutesAgo(minutes),
    payload: { ...(patchJobId ? { patchJobId } : {}), patchIds: [patch.id], patches: [{ id: patch.id, externalId: patch.externalId }] },
  }).returning({ id: deviceCommands.id });
  return command!.id;
}
async function answer(command: typeof deviceCommands.$inferSelect): Promise<void> {
  await getTestDb().update(deviceCommands).set({ status: 'completed', completedAt: new Date() }).where(eq(deviceCommands.id, command.id));
  await withSystemDbAccessContext(() => handleInstallPatchesResult({
    agentId: 'agent', command, commandId: command.id, resolvedDeviceId: command.deviceId, result: { status: 'completed', exitCode: 0 },
    stdout: JSON.stringify({ success: true, installedCount: 1, failedCount: 0, rebootRequired: false }),
  } as never));
}

/** What a worker takes out of the queue next, in its order, without running it. */
async function takeJobs(count: number) {
  const worker = new Worker('patch-job-devices', null, { connection: getBullMQConnection() });
  const token = randomUUID();
  const jobs = [];
  try {
    for (let n = 0; n < count; n += 1) {
      const job = await worker.getNextJob(token, { block: false });
      if (!job) break;
      jobs.push(job);
    }
  } finally {
    await worker.close();
  }
  return { jobs, token };
}
/** Runs everything in the device queue, `slots` at a time, as the workers of several processes do. */
async function work(slots: number): Promise<void> {
  for (;;) {
    const { jobs, token } = await takeJobs(slots);
    if (jobs.length === 0) return;
    await Promise.all(jobs.map(async (job) => {
      await executor.processExecuteDevice(job.data);
      await job.moveToCompleted(null, token, false);
    }));
  }
}
const queuedDevices = async () => (await getPatchJobDeviceQueue().getJobs(['waiting', 'prioritized'])).map((job) => job.data.deviceId as string);

describe('installs at work at a site', () => {
  it('are ten at most, however many devices are prepared at once; the others wait without a job, a row or a command', async () => {
    const targets = await makeDevices(35);
    const run = await makeRun(targets);
    const outcomes = await Promise.all(targets.map((id) => evaluate(run, id))) as Array<{ kind: string }>;
    expect(outcomes.filter((outcome) => outcome.kind === 'queued')).toHaveLength(LIMIT);
    expect(outcomes.filter((outcome) => outcome.kind === 'waiting')).toHaveLength(25);
    expect(await installs(targets)).toHaveLength(LIMIT);
    expect(await rowsOf(run)).toHaveLength(LIMIT);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 25, devicesQueued: LIMIT, devicesFailed: 0 });
  }, 60_000);

  it('count for each site on its own', async () => {
    const [here, there] = [await makeDevices(12), await makeDevices(12, await anotherSite())];
    const run = await makeRun([...here, ...there]);
    await Promise.all([...here, ...there].map((id) => evaluate(run, id)));
    expect([(await installs(here)).length, (await installs(there)).length]).toEqual([LIMIT, LIMIT]);
  }, 60_000);

  it('are also those of another run, of a person, and of a version that keeps no rows', async () => {
    const others = await makeDevices(9);
    for (const [n, id] of others.entries()) await installAtWork(id, n % 2 ? randomUUID() : null);
    const targets = await makeDevices(3);
    const run = await makeRun(targets);
    await Promise.all(targets.map((id) => evaluate(run, id)));
    expect(await installs(targets)).toHaveLength(1);
  });

  it('are not those that wait for an offline device, and an offline device waits for no place', async () => {
    const offline = await makeDevices(12, env.site.id, 'offline');
    const online = await makeDevices(11);
    const run = await makeRun([...offline, ...online]);
    await Promise.all(online.map((id) => evaluate(run, id)));
    for (const id of offline) await evaluate(run, id);
    expect(await installs(offline)).toHaveLength(12);
    expect(await installs(online)).toHaveLength(LIMIT);
  }, 60_000);

  it('are ten at most when many offline devices come back at once; the others get theirs with a later heartbeat', async () => {
    const targets = await makeDevices(14, env.site.id, 'offline');
    const run = await makeRun(targets);
    for (const id of targets) await evaluate(run, id);
    await getTestDb().update(devices).set({ status: 'online' }).where(inArray(devices.id, targets));
    // One that finds the site's lock taken comes back with its next heartbeat.
    for (let n = 0; n < 3; n += 1) await Promise.all(targets.map(heartbeat));
    expect((await installs(targets)).filter((command) => command.status === 'sent').length).toBeLessThanOrEqual(LIMIT);
    for (const id of targets) await heartbeat(id);
    const sent = (await installs(targets)).filter((command) => command.status === 'sent');
    expect(sent).toHaveLength(LIMIT);
    await answer(sent[0]!);
    for (const id of targets) await heartbeat(id);
    expect((await installs(targets)).filter((command) => command.status === 'sent')).toHaveLength(LIMIT);
    expect((await installs(targets)).filter((command) => command.status === 'pending')).toHaveLength(3);
  }, 60_000);

  it('do not grow while another device of the site is just taking a place: the claim comes back with the next heartbeat', async () => {
    const [device] = await makeDevices(1, env.site.id, 'offline') as [string];
    await evaluate(await makeRun([device]), device);
    await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, device));
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`patch-site-installs:${env.site.id}`}, 0))`);
      expect(await heartbeat(device)).toEqual([]);
    });
    expect(await heartbeat(device)).toHaveLength(1);
  });

  it('do not hold back an install that a person sends to a device', async () => {
    const [device, ...others] = await makeDevices(LIMIT + 1) as [string, ...string[]];
    for (const id of others) await installAtWork(id, null);
    await getTestDb().insert(deviceCommands).values({ deviceId: device, type: 'install_patches', payload: { patchIds: [patch.id] } });
    expect(await heartbeat(device)).toHaveLength(1);
  });

  it('keep the place of an install whose push was lost, for some minutes', async () => {
    const targets = await makeDevices(LIMIT + 1);
    const run = await makeRun(targets);
    for (const id of targets.slice(0, LIMIT)) await evaluate(run, id);
    const [first] = await installs(targets.slice(0, 1));
    expect(first).toMatchObject({ status: 'pending' });
    expect(await evaluate(run, targets[LIMIT]!)).toEqual({ kind: 'waiting' });
    expect(await heartbeat(targets[0]!)).toEqual([first!.id]);
    // The other nine never came for theirs.
    await getTestDb().update(deviceCommands).set({ createdAt: minutesAgo(6) }).where(eq(deviceCommands.status, 'pending'));
    expect(await evaluate(run, targets[LIMIT]!)).toMatchObject({ kind: 'queued' });
    // Others have their places by now, so a late one needs a new one.
    for (const id of await makeDevices(LIMIT - 2)) await installAtWork(id, null);
    expect(await heartbeat(targets[1]!)).toEqual([]);
  }, 60_000);

  it('free their places when the devices never answer: the time limit of the command ends them', async () => {
    const [silent, waiting] = [await makeDevices(LIMIT), await makeDevices(LIMIT)];
    const run = await makeRun([...silent, ...waiting], 130, { turnsCheckedAt: new Date() });
    for (const id of silent) await evaluate(run, id);
    for (const id of silent) await heartbeat(id);
    await getTestDb().update(deviceCommands).set({ createdAt: minutesAgo(125), executedAt: minutesAgo(125) });
    await givePatchTurns();
    expect(await queuedDevices()).toEqual([]);
    await withSystemDbAccessContext(() => reapStaleDeviceCommands());
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesFailed: LIMIT, devicesPending: LIMIT, devicesQueued: 0 });
    await givePatchTurns();
    await work(LIMIT);
    expect(await atWork(waiting)).toHaveLength(LIMIT);
  }, 60_000);
});

describe('a whole night', () => {
  /** Every row a minute older: what a minute does to them. */
  async function aMinutePasses(): Promise<void> {
    const minute = sql`interval '1 minute'`;
    await getTestDb().execute(sql`UPDATE device_commands SET created_at = created_at - ${minute}, executed_at = executed_at - ${minute}`);
    await getTestDb().execute(sql`UPDATE patch_jobs SET created_at = created_at - ${minute}, scheduled_at = scheduled_at - ${minute},
      started_at = started_at - ${minute}, turns_checked_at = turns_checked_at - ${minute}`);
  }

  it('60 devices at one site and 60 at another, 20 minutes each: ten at a time, everyone once, nobody failed', async () => {
    const sites = [await makeDevices(60), await makeDevices(60, await anotherSite())];
    const all = sites.flat();
    const run = await makeRun(all, 0, { status: 'scheduled', startedAt: null, turnsCheckedAt: null });
    await executor.processExecutePatchJob({ type: 'execute-patch-job', patchJobId: run });
    await work(20);

    let most = 0;
    let minute = 0;
    for (; minute < 360 && (await runRow(run)).status === 'running'; minute += 1) {
      for (const command of await atWork(all)) {
        if (command.status === 'pending') await heartbeat(command.deviceId);
        else if (command.executedAt!.getTime() <= minutesAgo(20).getTime()) await answer(command);
      }
      await recoverPatchRuns();
      await givePatchTurns();
      await work(20);
      if (minute === 36) await executor.processExecutePatchJob({ type: 'execute-patch-job', patchJobId: run });
      if (minute === 40) await withSystemDbAccessContext(() => executor.processCheckCompletion({ type: 'check-completion', patchJobId: run }));
      const now = await Promise.all(sites.map(async (site) => (await atWork(site)).length));
      most = Math.max(most, ...now);
      await aMinutePasses();
    }
    expect(most).toBe(LIMIT);
    expect((await installs(all)).map((command) => command.deviceId).sort()).toEqual([...all].sort());
    expect(await runRow(run)).toMatchObject({ status: 'completed', devicesCompleted: 120, devicesFailed: 0, devicesPending: 0, devicesQueued: 0 });
    expect(await rowsOf(run)).toHaveLength(120);
    // Six rounds of 20 minutes, and up to two minutes between them.
    expect(minute).toBeGreaterThanOrEqual(110);
    expect(minute).toBeLessThanOrEqual(135);
  }, 300_000);
});

describe('whose turn it is', () => {
  it('a run over 200 devices does not hold up a run of five at another site: its devices are next', async () => {
    const [many, five] = [await makeDevices(200), await makeDevices(5, await anotherSite())];
    const scheduled = { status: 'scheduled' as const, startedAt: null, turnsCheckedAt: null };
    const [large, small] = [await makeRun(many, 0, scheduled), await makeRun(five, 0, scheduled)];
    for (const run of [large, small]) await executor.processExecutePatchJob({ type: 'execute-patch-job', patchJobId: run });
    const { jobs } = await takeJobs(10);
    expect(jobs.filter((job) => job.data.patchJobId === small)).toHaveLength(5);
  }, 60_000);

  it('at one site the free places go to the run that has fewer installs at work there', async () => {
    const targets = await makeDevices(30);
    const large = await makeRun(targets, 20, { turnsCheckedAt: new Date() });
    for (const id of targets.slice(0, 8)) {
      await installAtWork(id, large);
      await getTestDb().insert(patchJobResults).values({ jobId: large, deviceId: id, patchId: patch.id, status: 'queued' });
    }
    const five = await makeDevices(5);
    const small = await makeRun(five, 10, { turnsCheckedAt: new Date() });
    const now = Date.now();
    await givePatchTurns(now);
    const queued = await queuedDevices();
    expect(queued).toHaveLength(2);
    expect(queued.every((id) => five.includes(id))).toBe(true);
    // The same two while they are on their way: a second pass, in another process too, adds nobody.
    await Promise.all([givePatchTurns(now), givePatchTurns(now)]);
    expect((await queuedDevices()).sort()).toEqual(queued.sort());
    expect((await runRow(small)).status).toBe('running');
  }, 60_000);

  it('devices whose preparation always fails do not keep the places from the others of their run', async () => {
    const targets = await makeDevices(60);
    await makeRun(targets, 30, { turnsCheckedAt: new Date() });
    const chosen: string[][] = [];
    for (const minutes of [0, 10, 20]) {
      await givePatchTurns(Date.now() + minutes * 60_000);
      chosen.push((await queuedDevices()).sort());
      await getPatchJobDeviceQueue().obliterate({ force: true });
    }
    expect(chosen.map((ids) => ids.length)).toEqual([LIMIT, LIMIT, LIMIT]);
    expect(new Set(chosen.flat()).size).toBeGreaterThan(LIMIT + 5);
  }, 60_000);

  it('a device that went offline while it waited has its turn at once, and takes no place', async () => {
    for (const id of await makeDevices(LIMIT - 1)) await installAtWork(id, null);
    const targets = await makeDevices(6);
    const run = await makeRun(targets, 30, { turnsCheckedAt: new Date() });
    const offline = targets.slice(0, 4);
    await getTestDb().update(devices).set({ status: 'offline' }).where(inArray(devices.id, offline));
    await givePatchTurns();
    expect(await queuedDevices()).toHaveLength(5);
    await work(LIMIT);
    expect(await installs(offline)).toHaveLength(4);
    expect(await runRow(run)).toMatchObject({ devicesPending: 1, devicesQueued: 5 });
  });

  it('organizations take turns in the queue, whatever the number of their runs and sites', async () => {
    const siteIds = [env.site.id, await anotherSite(), await anotherSite()];
    for (const siteId of siteIds) await makeRun(await makeDevices(12, siteId), 5, { turnsCheckedAt: new Date() });
    const other = await createOrganization({ partnerId: env.partner.id });
    const theirs = await makeDevices(4, (await createSite({ orgId: other.id }))!.id, 'online', other.id);
    await makeRun(theirs, 3, { orgId: other.id, turnsCheckedAt: new Date() });
    await givePatchTurns();
    const { jobs } = await takeJobs(8);
    expect(jobs.filter((job) => job.data.orgId === other.id)).toHaveLength(4);
    expect(new Set(jobs.filter((job) => job.data.orgId !== other.id).map((job) => job.data.patchJobId)).size).toBe(3);
  }, 60_000);
});

describe('a device that waits for its turn', () => {
  /** A site whose places are all taken by other devices. */
  async function fullSite(): Promise<string[]> {
    const others = await makeDevices(LIMIT);
    for (const id of others) await installAtWork(id, null, 30);
    return others;
  }
  const check = (run: string) => withSystemDbAccessContext(() => executor.processCheckCompletion({ type: 'check-completion', patchJobId: run }));

  it('is not failed by the 35-minute check; the check comes back at the end of the run', async () => {
    await fullSite();
    const [device] = await makeDevices(1) as [string];
    const run = await makeRun([device], 40, { turnsCheckedAt: new Date() });
    await evaluate(run, device);
    const { startedAt } = await runRow(run);
    expect(await check(run)).toMatchObject({ notYetDue: true, devicesOpen: 1, dueAt: new Date(startedAt!.getTime() + 6 * 3_600_000).toISOString() });
    await recoverPatchRuns();
    expect(await rowsOf(run)).toEqual([]);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 1, devicesFailed: 0 });
  });

  it.each([
    ['six hours after the start', 361, null],
    ['when the next run of the schedule is due', 90, 1],
  ])('gets nothing more %s, and says so', async (_when, minutes, nextMinutesAgo) => {
    const [device, reached] = await makeDevices(2) as [string, string];
    const run = await makeRun([device, reached], minutes, {
      turnsCheckedAt: new Date(),
      ...(nextMinutesAgo ? { targets: { deviceIds: [device, reached], deployment: { rebootPolicy: 'never' }, scheduleNextOccurrenceAt: minutesAgo(nextMinutesAgo).toISOString() } } : {}),
    });
    await installAtWork(reached, run);
    await getTestDb().insert(patchJobResults).values({ jobId: run, deviceId: reached, patchId: patch.id, status: 'queued' });
    await getTestDb().update(patchJobs).set({ devicesPending: 1, devicesQueued: 1 }).where(eq(patchJobs.id, run));
    await givePatchTurns();
    expect(await queuedDevices()).toEqual([]);
    // Its job, had it been on its way.
    expect(await evaluate(run, device)).toMatchObject({ kind: 'skipped' });
    await recoverPatchRuns();
    expect((await rowsOf(run)).map((row) => `${row.deviceId}:${row.status}:${row.errorMessage}`).sort())
      .toEqual([`${device}:skipped:run_stopped_before_device`, `${reached}:queued:null`].sort());
    // The install under way keeps the run open, and then ends it.
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 0, devicesQueued: 1, devicesFailed: 1 });
    await answer((await installs([reached]))[0]!);
    expect(await runRow(run)).toMatchObject({ status: 'failed', devicesCompleted: 1, devicesFailed: 1 });
  });

  it('that left the organization does not keep the run open', async () => {
    const other = await createOrganization({ partnerId: env.partner.id });
    const [gone] = await makeDevices(1, (await createSite({ orgId: other.id }))!.id, 'online', other.id) as [string];
    const run = await makeRun([gone], 40, { turnsCheckedAt: new Date() });
    await recoverPatchRuns();
    expect(await runRow(run)).toMatchObject({ status: 'failed', devicesPending: 0, devicesFailed: 1 });
  });

  it('is recorded as not sent by the pass over unfinished runs, also when an older version has counted it as failed already', async () => {
    const [waiting, counted, reached] = await makeDevices(3) as [string, string, string];
    const next = await makeRun([waiting], 90, { turnsCheckedAt: new Date(),
      targets: { deviceIds: [waiting], deployment: { rebootPolicy: 'never' }, scheduleNextOccurrenceAt: minutesAgo(1).toISOString() } });
    const old = await makeRun([counted, reached], 361, { turnsCheckedAt: null, devicesPending: 0, devicesFailed: 1, devicesQueued: 1 });
    await installAtWork(reached, old);
    await getTestDb().insert(patchJobResults).values({ jobId: old, deviceId: reached, patchId: patch.id, status: 'queued' });
    // Such a run is looked at in one pass of ten.
    for (let n = 0; n < 10; n += 1) await recoverPatchRuns(Date.now() + n * 60_000);
    expect(await runRow(next)).toMatchObject({ status: 'failed', devicesFailed: 1, devicesPending: 0 });
    expect((await rowsOf(next)).map((row) => row.errorMessage)).toEqual(['run_stopped_before_device']);
    expect((await rowsOf(old)).map((row) => `${row.deviceId}:${row.errorMessage}`).sort()).toEqual([`${counted}:run_stopped_before_device`, `${reached}:null`].sort());
    expect(await runRow(old)).toMatchObject({ status: 'running', devicesFailed: 1, devicesQueued: 1 });
  });

  it('gets no install from a task that read the run before it was stopped: the two wait for each other', async () => {
    const [device] = await makeDevices(1) as [string];
    const run = await makeRun([device], 30, { turnsCheckedAt: new Date() });
    let stopped = false;
    let sending!: Promise<unknown>;
    let stopping!: Promise<unknown>;
    await getTestDb().transaction(async (tx) => {
      // Holds the task back just before it writes anything.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`patch-site-installs:${env.site.id}`}, 0))`);
      sending = evaluate(run, device);
      await vi.waitFor(async () => expect([...await getTestDb().execute(sql`SELECT 1 FROM pg_locks WHERE NOT granted`)].length).toBe(1), { timeout: 10_000, interval: 50 });
      stopping = withSystemDbAccessContext(() => executor.processCheckCompletion({ type: 'check-completion', patchJobId: run, stopWaiting: true }))
        .then(() => { stopped = true; });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(stopped).toBe(false);
    });
    await Promise.all([sending, stopping]);
    expect((await rowsOf(run)).map((row) => row.status)).toEqual(['queued']);
    expect(await installs([device])).toHaveLength(1);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 0, devicesFailed: 0, devicesQueued: 1 });
  });

  it('starts no install while a maintenance window holds patching back; afterwards the site takes ten at a time', async () => {
    const targets = await makeDevices(12);
    const run = await makeRun(targets, 60, { turnsCheckedAt: new Date(), configPolicyId: policyId });
    const { linkId } = await assignPolicy(env, 'maintenance');
    await getTestDb().insert(configPolicyMaintenanceSettings)
      .values({ featureLinkId: linkId, recurrence: 'daily', durationHours: 24, timezone: 'UTC', windowStart: '00:00', suppressPatching: true });
    for (let n = 0; n < 2; n += 1) {
      await givePatchTurns();
      await work(LIMIT);
    }
    for (const id of targets) await heartbeat(id);
    expect((await installs(targets)).map((command) => command.status)).toEqual(Array(12).fill('pending'));
    await getTestDb().update(configPolicyMaintenanceSettings).set({ suppressPatching: false });
    for (const id of targets) await heartbeat(id);
    expect((await installs(targets)).filter((command) => command.status === 'sent')).toHaveLength(LIMIT);
  }, 60_000);

  it('gets nothing when the policy of the run was switched off meanwhile', async () => {
    const [device] = await makeDevices(1) as [string];
    const run = await makeRun([device], 60, { turnsCheckedAt: new Date(), configPolicyId: policyId,
      targets: { deviceIds: [device], deployment: { rebootPolicy: 'never' }, scheduleOccurrenceKey: '2026-12-27T02:00' } });
    await getTestDb().update(configurationPolicies).set({ status: 'inactive' }).where(eq(configurationPolicies.id, policyId));
    await givePatchTurns();
    await work(1);
    expect(await installs([device])).toEqual([]);
    expect((await rowsOf(run)).map((row) => row.errorMessage)).toEqual(['policy_no_longer_applies']);
  });
});

it('the job shows a device at work as running, and one that is offline as queued', async () => {
  const client = await createIntegrationTestClient(new Hono().route('/patches', patchRoutes), { scope: 'organization' });
  env = client.env;
  await assignPatchPolicy(env);
  const [online] = await makeDevices(1) as [string];
  const [offline] = await makeDevices(1, env.site.id, 'offline') as [string];
  const run = await makeRun([online, offline]);
  for (const id of [online, offline]) await evaluate(run, id);
  await heartbeat(online);
  const { data } = await (await client.get(`/patches/jobs/${run}`)).json() as { data: { results: Array<{ deviceId: string; status: string; startedAt: string | null }> } };
  expect(new Map(data.results.map((row) => [row.deviceId, [row.status, row.startedAt !== null]]))).toEqual(new Map([[online, ['running', true]], [offline, ['queued', false]]]));
});

describe('a task that is lost', () => {
  it('between writing the install and sending it: the device has one install, and gets it with the heartbeat', async () => {
    const [device] = await makeDevices(1) as [string];
    const run = await makeRun([device], 5, { turnsCheckedAt: new Date() });
    // The process ends after the commit: `deliver` is never called.
    await withSystemDbAccessContext(() => executor.prepareDeviceExecution({ type: 'execute-patch-job-device', patchJobId: run, deviceId: device, orgId: env.organization.id }));
    // BullMQ brings the job again, and the pass comes too.
    await Promise.all([evaluate(run, device), evaluate(run, device)]);
    await recoverPatchRuns();
    await givePatchTurns();
    await work(1);
    const [command, ...more] = await installs([device]);
    expect(more).toEqual([]);
    expect((await rowsOf(run)).map((row) => row.status)).toEqual(['queued']);
    expect(await runRow(run)).toMatchObject({ devicesPending: 0, devicesQueued: 1 });
    expect(await heartbeat(device)).toEqual([command!.id]);
    await answer(command!);
    expect(await runRow(run)).toMatchObject({ status: 'completed', devicesCompleted: 1 });
  });

  it('before it was queued: a device that had its turn meanwhile is not counted again as one that could not be queued', async () => {
    const [first, second] = await makeDevices(2) as [string, string];
    const run = await makeRun([first, second], 0, { status: 'scheduled', startedAt: null, turnsCheckedAt: null });
    const queue = getPatchJobDeviceQueue();
    const add = queue.add.bind(queue);
    vi.spyOn(queue, 'add')
      .mockRejectedValueOnce(new Error('Redis was away'))
      .mockImplementationOnce(async (...args) => {
        // The hand-out takes long, and another worker gives the first device its turn.
        await evaluate(run, first, { turn: true });
        return add(...args);
      });
    await executor.processExecutePatchJob({ type: 'execute-patch-job', patchJobId: run });
    expect((await rowsOf(run)).map((row) => `${row.deviceId}:${row.status}`)).toEqual([`${first}:queued`]);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 1, devicesQueued: 1, devicesFailed: 0 });
  });

  it('before it sent anything: the device gets its turn in the next pass', async () => {
    const targets = await makeDevices(2);
    const run = await makeRun(targets, 3);
    await getTestDb().update(patchJobs).set({ turnsCheckedAt: new Date() }).where(eq(patchJobs.id, run));
    await givePatchTurns();
    expect((await queuedDevices()).sort()).toEqual([...targets].sort());
  });
});

describe('a run that nobody looked after', () => {
  /** The policy, its settings and its assignment are older than the run. */
  async function policyIsOlder(): Promise<void> {
    await getTestDb().update(configurationPolicies).set({ updatedAt: minutesAgo(600) });
    await getTestDb().update(configPolicyFeatureLinks).set({ updatedAt: minutesAgo(600) });
    await getTestDb().update(configPolicyAssignments).set({ createdAt: minutesAgo(600) });
  }

  it.each([
    [10, 'nothing changed', 1], [10, 'the policy was changed', 0], [2, 'the policy was changed', 1],
  ])('for %i minutes, and %s: %i device(s) get their turn', async (minutes, what, turns) => {
    const [device] = await makeDevices(1) as [string];
    await policyIsOlder();
    const run = await makeRun([device], 100, { configPolicyId: policyId, turnsCheckedAt: minutesAgo(minutes) });
    if (what !== 'nothing changed') await getTestDb().update(configurationPolicies).set({ updatedAt: minutesAgo(1) });
    // The second pass must not take the first one for a sign of life.
    for (let n = 0; n < 2; n += 1) await givePatchTurns();
    expect(await queuedDevices()).toHaveLength(turns);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 1 });
  });

  it.each([
    [10, 'nothing changed', 1], [10, 'the policy was changed', 0], [2, 'the policy was changed', 1],
  ])('for %i minutes, and %s: a queue job that outlived the outage sends %i install(s)', async (minutes, what, sent) => {
    const [device] = await makeDevices(1) as [string];
    await policyIsOlder();
    const run = await makeRun([device], 100, { configPolicyId: policyId, turnsCheckedAt: minutesAgo(minutes) });
    if (what !== 'nothing changed') await getTestDb().update(configurationPolicies).set({ updatedAt: minutesAgo(1) });
    await evaluate(run, device);
    expect(await installs([device])).toHaveLength(sent);
    expect(await rowsOf(run)).toHaveLength(sent);
  });

  it('of which only the installs are left is not stopped, however often the pass comes', async () => {
    const [failed, reached] = await makeDevices(2) as [string, string];
    const run = await makeRun([failed, reached], 100, { turnsCheckedAt: minutesAgo(50), devicesPending: 0, devicesFailed: 1, devicesQueued: 1 });
    await getTestDb().insert(patchJobResults).values([
      { jobId: run, deviceId: failed, patchId: patch.id, status: 'failed' }, { jobId: run, deviceId: reached, patchId: patch.id, status: 'queued' },
    ]);
    expect(await givePatchTurns()).toEqual({ queued: 0, stoppedRuns: 0 });
    expect((await runRow(run)).status).toBe('running');
  });

  it('does not stop the pass for the others when it cannot be read', async () => {
    const [first, second] = await makeDevices(2) as [string, string];
    await policyIsOlder();
    await makeRun([first], 101, { configPolicyId: policyId, turnsCheckedAt: minutesAgo(10) });
    await makeRun([second], 100, { configPolicyId: policyId, turnsCheckedAt: minutesAgo(10) });
    vi.spyOn(patchRunPolicy, 'patchRunPolicyStands').mockRejectedValueOnce(new Error('the database was away'));
    await givePatchTurns();
    expect(await queuedDevices()).toEqual([second]);
  });

  it('for half an hour is not continued: what was sent keeps its result, the rest is recorded as not sent', async () => {
    const [reached, waiting, onItsWay] = await makeDevices(3) as [string, string, string];
    const run = await makeRun([reached, waiting, onItsWay], 100, { turnsCheckedAt: minutesAgo(31), devicesPending: 2, devicesQueued: 1 });
    await installAtWork(reached, run);
    await getTestDb().insert(patchJobResults).values({ jobId: run, deviceId: reached, patchId: patch.id, status: 'queued' });
    // Its queue job outlived the outage and comes before the pass.
    expect(await evaluate(run, onItsWay)).toEqual({ kind: 'waiting' });
    expect((await givePatchTurns()).stoppedRuns).toBe(1);
    expect((await givePatchTurns()).stoppedRuns).toBe(0);
    expect(await installs([waiting, onItsWay])).toEqual([]);
    expect((await rowsOf(run)).map((row) => `${row.deviceId}:${row.errorMessage}`).sort())
      .toEqual([`${reached}:null`, `${waiting}:run_stopped_before_device`, `${onItsWay}:run_stopped_before_device`].sort());
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 0, devicesFailed: 2, devicesQueued: 1 });
  });
});

describe('a run that the version before this one started', () => {
  const add = (run: string, deviceId: string) => getPatchJobDeviceQueue().add('execute-patch-job-device',
    { type: 'execute-patch-job-device', patchJobId: run, deviceId, orgId: env.organization.id }, { jobId: `patch-job-device-${run}-${deviceId}` });

  it('goes on: its queue jobs show that it is alive, and its later devices wait for their turn', async () => {
    const targets = await makeDevices(LIMIT + 3);
    const run = await makeRun(targets, 120, { turnsCheckedAt: null });
    // Ten are at work, sent by tasks of that version that wait for the result: no rows.
    for (const id of targets.slice(0, LIMIT)) { await installAtWork(id, run); await add(run, id); }
    const later = targets.slice(LIMIT);
    for (const id of later) await add(run, id);
    const { jobs, token } = await takeJobs(LIMIT);
    expect(jobs.map((job) => job.data.deviceId).sort()).toEqual(targets.slice(0, LIMIT).sort());

    await givePatchTurns();
    await work(3);
    expect(await installs(later)).toEqual([]);
    await recoverPatchRuns();
    expect(await rowsOf(run)).toEqual([]);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: LIMIT + 3, devicesFailed: 0 });

    // The old workers stop. Their installs are recorded, and end, and the later devices follow.
    for (const job of jobs) await job.moveToCompleted(null, token, false);
    await recoverPatchRuns();
    expect(await runRow(run)).toMatchObject({ devicesPending: 3, devicesQueued: LIMIT });
    for (const command of await installs(targets.slice(0, 4))) await answer(command);
    await givePatchTurns();
    await work(3);
    expect(await atWork(later)).toHaveLength(3);
  }, 60_000);

  it('goes on also when its last queue job is done before the first pass', async () => {
    for (const id of await makeDevices(LIMIT)) await installAtWork(id, null);
    const [device] = await makeDevices(1) as [string];
    const [reached] = await makeDevices(1, await anotherSite()) as [string];
    const run = await makeRun([reached, device], 120, { turnsCheckedAt: null });
    // The run sent an install some minutes ago.
    await installAtWork(reached, run, 10);
    expect(await evaluate(run, device)).toEqual({ kind: 'waiting' });
    await givePatchTurns();
    expect(await rowsOf(run)).toEqual([]);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 2, turnsCheckedAt: expect.any(Date) });
  });

  it.each(['the pass', 'its queue job'] as const)('and that sent nothing for half an hour starts nothing more, also with queue jobs left (%s is first)', async (first) => {
    const [reached, waiting] = await makeDevices(2) as [string, string];
    for (const id of await makeDevices(LIMIT - 1)) await installAtWork(id, null);
    const run = await makeRun([reached, waiting], 120, { turnsCheckedAt: null });
    await installAtWork(reached, run, 45);
    await add(run, waiting);
    if (first === 'its queue job') {
      expect(await evaluate(run, waiting)).toEqual({ kind: 'waiting' });
      expect((await runRow(run)).turnsCheckedAt).toBeNull();
    }
    await givePatchTurns();
    await work(1);
    expect(await installs([waiting])).toEqual([]);
    expect((await runRow(run)).turnsCheckedAt).toBeNull();
    // The install that has no row yet gets one first, and then the run ends for the others.
    await recoverPatchRuns();
    await givePatchTurns();
    await work(1);
    expect(await installs([waiting])).toEqual([]);
    expect((await rowsOf(run)).filter((row) => row.deviceId === waiting).map((row) => row.errorMessage)).toEqual(['run_stopped_before_device']);
    expect((await runRow(run)).turnsCheckedAt).toBeNull();
  });

  it('and whose policy was changed since starts nothing more, also with queue jobs left', async () => {
    const [reached, waiting] = await makeDevices(2) as [string, string];
    const run = await makeRun([reached, waiting], 120, { turnsCheckedAt: null, configPolicyId: policyId });
    await installAtWork(reached, run, 10);
    await add(run, waiting);
    // The policy was written just now, after the time of the run.
    await givePatchTurns();
    await work(1);
    expect(await installs([waiting])).toEqual([]);
    expect((await runRow(run)).turnsCheckedAt).toBeNull();
  });

  it('whose completion check has counted the waiting devices as failed gets them back', async () => {
    const [reached, waiting] = await makeDevices(2) as [string, string];
    const run = await makeRun([reached, waiting], 50, { turnsCheckedAt: new Date(), devicesPending: 0, devicesFailed: 1, devicesQueued: 1 });
    await installAtWork(reached, run);
    await getTestDb().insert(patchJobResults).values({ jobId: run, deviceId: reached, patchId: patch.id, status: 'queued' });
    await givePatchTurns();
    await work(1);
    expect(await runRow(run)).toMatchObject({ status: 'running', devicesPending: 0, devicesFailed: 0, devicesQueued: 2 });
  });

  it('and that has no queue job left is not started again hours later', async () => {
    const targets = await makeDevices(2);
    const run = await makeRun(targets, 120, { turnsCheckedAt: null });
    await givePatchTurns();
    expect(await queuedDevices()).toEqual([]);
    expect(await runRow(run)).toMatchObject({ status: 'failed', devicesPending: 0, devicesFailed: 2 });
    expect((await rowsOf(run)).map((row) => row.errorMessage)).toEqual(['run_stopped_before_device', 'run_stopped_before_device']);
  });
});
