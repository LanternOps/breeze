import './setup';

import { randomUUID } from 'node:crypto';

import { eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { withSystemDbAccessContext } from '../../db';
import { deviceCommands, devices, patchJobResults, patchJobs, patches } from '../../db/schema';
import { __testOnly as patchExecutorTestOnly } from '../../jobs/patchJobExecutor';
import { setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

/**
 * The per-device task hands an install still running at the end of its
 * 30-minute poll to the deferred doors (devices_pending → devices_queued).
 *
 * The device worker runs 10 devices at a time, so in a job with more devices
 * than that the eleventh onward start late, and reach the hand-off after the
 * 35-minute completion check has already force-failed every pending device
 * (devices_failed += devices_pending; devices_pending = 0). That hand-off must
 * be refused: devices_pending must not go negative, the device must not be
 * counted twice, and no `queued` rows may land on the job.
 *
 * Real Postgres, because the guard is a fenced UPDATE and a row lock, which a
 * mocked `db` cannot model.
 */

const WORKER_CONCURRENCY = 10;
const DEVICE_COUNT = WORKER_CONCURRENCY + 1;
const MINUTE_MS = 60 * 1000;

function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return withSystemDbAccessContext(fn);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type HandOffOutcome = { handedOff?: boolean; stillRunning?: boolean; reason?: string };

describe('poll hand-off after the completion check, more devices than the worker concurrency', () => {
  let env: Awaited<ReturnType<typeof setupTestEnvironment>>;

  beforeEach(async () => {
    env = await setupTestEnvironment({ scope: 'organization' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  async function makeDevices(count: number) {
    const rows = await getTestDb()
      .insert(devices)
      .values(
        Array.from({ length: count }, () => ({
          orgId: env.organization.id,
          siteId: env.site.id,
          agentId: `handoff-${randomUUID()}`,
          hostname: `host-${randomUUID().slice(0, 8)}`,
          osType: 'windows' as const,
          osVersion: 'test',
          architecture: 'x64',
          agentVersion: '0.0.0-test',
          status: 'online' as const,
        })),
      )
      .returning();
    return rows;
  }

  async function makePatch() {
    const [patch] = await getTestDb()
      .insert(patches)
      .values({ source: 'microsoft', externalId: `KB${randomUUID().slice(0, 8)}`, title: 'handoff patch', requiresReboot: false })
      .returning();
    if (!patch) throw new Error('patch fixture insert failed');
    return patch;
  }

  async function makeRunningJob(deviceIds: string[]) {
    const [job] = await getTestDb()
      .insert(patchJobs)
      .values({
        orgId: env.organization.id,
        name: 'handoff job',
        status: 'running',
        patches: { ringId: null, autoApprove: {} },
        targets: { deviceIds, deployment: { rebootPolicy: 'never' } },
        devicesTotal: deviceIds.length,
        devicesPending: deviceIds.length,
        // Past the 35-minute deadline, so the completion check acts.
        startedAt: new Date(Date.now() - 36 * MINUTE_MS),
      })
      .returning();
    if (!job) throw new Error('patch job fixture insert failed');
    return job;
  }

  /** The install the agent is still working on when the poll closes. */
  async function makeRunningCommand(deviceId: string, jobId: string) {
    const [command] = await getTestDb()
      .insert(deviceCommands)
      .values({ deviceId, type: 'install_patches', status: 'sent', payload: { patchJobId: jobId } })
      .returning();
    if (!command) throw new Error('command fixture insert failed');
    return command;
  }

  function handOff(jobId: string, deviceId: string, commandId: string, patchId: string) {
    return asSystem(() =>
      patchExecutorTestOnly.handOffRunningDevice(
        { type: 'execute-patch-job-device', patchJobId: jobId, deviceId, orgId: env.organization.id },
        {
          kind: 'prepared',
          commandId,
          approvedPatches: [{ patchId, externalId: 'KB-handoff', requiresReboot: false }] as never,
          targets: { deployment: { rebootPolicy: 'never' } },
        },
        // Reboot policy `never`: no restart is owed, so nothing is pushed after the commit.
        {},
      ),
    ) as Promise<HandOffOutcome>;
  }

  function runCompletionCheck(jobId: string) {
    return asSystem(() =>
      patchExecutorTestOnly.processCheckCompletion({ type: 'check-completion', patchJobId: jobId }),
    ) as Promise<Record<string, unknown>>;
  }

  async function jobRow(jobId: string) {
    const [row] = await getTestDb().select().from(patchJobs).where(eq(patchJobs.id, jobId)).limit(1);
    if (!row) throw new Error('job row missing');
    return row;
  }

  async function resultRows(jobId: string) {
    return getTestDb().select().from(patchJobResults).where(eq(patchJobResults.jobId, jobId));
  }

  it('the first wave hands off, the check fails the late device, and its own hand-off is refused', async () => {
    const devs = await makeDevices(DEVICE_COUNT);
    const patch = await makePatch();
    const job = await makeRunningJob(devs.map((d) => d.id));
    const commands = await Promise.all(devs.map((d) => makeRunningCommand(d.id, job.id)));

    // The first WORKER_CONCURRENCY devices started at once and are still
    // installing when their polls close at minute 30: each is parked queued.
    for (let i = 0; i < WORKER_CONCURRENCY; i++) {
      const outcome = await handOff(job.id, devs[i]!.id, commands[i]!.id, patch.id);
      expect(outcome).toMatchObject({ stillRunning: true });
      expect(outcome.handedOff).not.toBe(false);
    }
    expect(await jobRow(job.id)).toMatchObject({ devicesPending: 1, devicesQueued: WORKER_CONCURRENCY, devicesFailed: 0 });

    // Minute 35: the eleventh device, which only got a worker slot late, is
    // still pending. The check force-fails it; the queued devices keep the job open.
    const check = await runCompletionCheck(job.id);
    expect(check).toMatchObject({ timedOut: true, pendingAtTimeout: 1, waitingForQueuedDevices: WORKER_CONCURRENCY });
    expect(await jobRow(job.id)).toMatchObject({ status: 'running', devicesPending: 0, devicesFailed: 1 });

    // Later: the eleventh device's own poll closes with the install still live.
    const late = devs[DEVICE_COUNT - 1]!;
    const outcome = await handOff(job.id, late.id, commands[DEVICE_COUNT - 1]!.id, patch.id);
    expect(outcome).toMatchObject({ handedOff: false, reason: 'job_timed_out_device' });

    const after = await jobRow(job.id);
    expect(after.devicesPending).toBe(0);
    expect(after.devicesQueued).toBe(WORKER_CONCURRENCY);
    expect(after.devicesFailed).toBe(1);
    expect(after.devicesCompleted).toBe(0);
    expect(after.status).toBe('running');
    const rows = await resultRows(job.id);
    expect(rows.filter((r) => r.deviceId === late.id)).toHaveLength(0);
    expect(rows).toHaveLength(WORKER_CONCURRENCY);
  });

  it('holds the command until its own rows are committed, so nothing closes the command in between', async () => {
    const [device] = await makeDevices(1);
    const patch = await makePatch();
    const job = await makeRunningJob([device!.id]);
    const command = await makeRunningCommand(device!.id, job.id);
    let handing!: Promise<HandOffOutcome>;

    await getTestDb().transaction(async (tx) => {
      // The hand-off reads the command first and then waits here, for the job's counters.
      await tx.execute(sql`SELECT 1 FROM patch_jobs WHERE id = ${job.id} FOR UPDATE`);
      handing = handOff(job.id, device!.id, command.id, patch.id);
      await vi.waitFor(async () => {
        expect([...await getTestDb().execute(sql`SELECT 1 FROM pg_locks WHERE NOT granted`)].length).toBeGreaterThan(0);
      }, { timeout: 5_000, interval: 50 });

      const free = await getTestDb().execute(sql`SELECT id FROM device_commands WHERE id = ${command.id} FOR UPDATE SKIP LOCKED`);
      expect([...free]).toEqual([]);
    });

    expect(await handing).toMatchObject({ stillRunning: true });
    expect((await resultRows(job.id)).map((r) => r.status)).toEqual(['queued']);
  });

  it('a late hand-off after the check failed the job writes nothing to the failed job', async () => {
    const devs = await makeDevices(DEVICE_COUNT);
    const patch = await makePatch();
    const job = await makeRunningJob(devs.map((d) => d.id));
    const late = devs[DEVICE_COUNT - 1]!;
    const command = await makeRunningCommand(late.id, job.id);

    // The first wave finished inside its poll; only the late starter is pending.
    await getTestDb()
      .update(patchJobs)
      .set({ devicesCompleted: WORKER_CONCURRENCY, devicesPending: 1 })
      .where(eq(patchJobs.id, job.id));

    const check = await runCompletionCheck(job.id);
    expect(check).toMatchObject({ timedOut: true, pendingAtTimeout: 1 });
    const failed = await jobRow(job.id);
    expect(failed).toMatchObject({ status: 'failed', devicesPending: 0, devicesFailed: 1, devicesCompleted: WORKER_CONCURRENCY });

    const outcome = await handOff(job.id, late.id, command.id, patch.id);
    expect(outcome).toMatchObject({ handedOff: false });

    const after = await jobRow(job.id);
    expect(after).toMatchObject({
      status: 'failed',
      devicesPending: 0,
      devicesQueued: 0,
      devicesFailed: 1,
      devicesCompleted: WORKER_CONCURRENCY,
    });
    expect(after.completedAt?.getTime()).toBe(failed.completedAt?.getTime());
    expect(await resultRows(job.id)).toHaveLength(0);
  });

  it('RACE: a hand-off that waits on the completion check sees the zeroed counter and is refused', async () => {
    const [dev] = await makeDevices(1);
    const patch = await makePatch();
    const job = await makeRunningJob([dev!.id]);
    const command = await makeRunningCommand(dev!.id, job.id);

    let releaseCheck!: () => void;
    const checkGate = new Promise<void>((resolve) => { releaseCheck = resolve; });
    let signalLocked!: () => void;
    const locked = new Promise<void>((resolve) => { signalLocked = resolve; });

    // The completion check's write, in flight: the job row is locked and
    // devices_pending zeroed, not yet committed.
    const checker = getTestDb().transaction(async (tx) => {
      await tx
        .update(patchJobs)
        .set({
          status: 'failed',
          completedAt: new Date(),
          devicesFailed: sql`${patchJobs.devicesFailed} + ${patchJobs.devicesPending}`,
          devicesPending: 0,
        })
        .where(eq(patchJobs.id, job.id));
      signalLocked();
      await checkGate;
    });
    await locked;

    const outcomePromise = handOff(job.id, dev!.id, command.id, patch.id);
    await sleep(500);
    releaseCheck();
    await checker;
    const outcome = await outcomePromise;

    // A pre-read of devices_pending would have seen the committed 1 and moved
    // the device; the fence re-evaluated after the check committed.
    expect(outcome).toMatchObject({ handedOff: false });
    expect(await jobRow(job.id)).toMatchObject({ status: 'failed', devicesPending: 0, devicesQueued: 0, devicesFailed: 1 });
    expect(await resultRows(job.id)).toHaveLength(0);
  });

  it('RACE: a completion check that waits on an uncommitted hand-off reads it and keeps the job open', async () => {
    const [dev] = await makeDevices(1);
    const job = await makeRunningJob([dev!.id]);

    let releaseHandOff!: () => void;
    const handOffGate = new Promise<void>((resolve) => { releaseHandOff = resolve; });
    let signalLocked!: () => void;
    const locked = new Promise<void>((resolve) => { signalLocked = resolve; });

    // recordDeviceQueued's counter move, in flight.
    const mover = getTestDb().transaction(async (tx) => {
      await tx
        .update(patchJobs)
        .set({
          devicesPending: sql`${patchJobs.devicesPending} - 1`,
          devicesQueued: sql`${patchJobs.devicesQueued} + 1`,
        })
        .where(eq(patchJobs.id, job.id));
      signalLocked();
      await handOffGate;
    });
    await locked;

    const checkPromise = runCompletionCheck(job.id);
    await sleep(500);
    releaseHandOff();
    await mover;
    const check = await checkPromise;

    // Without FOR UPDATE the check reads the committed pending=1 / queued=0,
    // decides to terminalise, and flips the job to `failed` with a queued
    // device on it once its UPDATE gets the row.
    expect(check).toEqual({ waitingForQueuedDevices: 1 });
    expect(await jobRow(job.id)).toMatchObject({ status: 'running', devicesPending: 0, devicesQueued: 1, devicesFailed: 0 });
  });
});
