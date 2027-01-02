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
 * Handing over an install that a version before this one sent: its task waited
 * for the result and is gone, and the device has no rows yet
 * (devices_pending → devices_queued).
 *
 * That can come after the end of the run, when the completion check has already
 * counted every pending device as failed (devices_failed += devices_pending;
 * devices_pending = 0). The hand-over takes the device back out of
 * devices_failed: devices_pending must not go negative, the device is counted
 * once, and its result has a `queued` row to land on.
 *
 * Real Postgres, because the move is one UPDATE under a row lock, which a
 * mocked `db` cannot model.
 */

const FIRST = 10;
const DEVICE_COUNT = FIRST + 1;
const MINUTE_MS = 60 * 1000;

function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return withSystemDbAccessContext(fn);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type HandOffOutcome = { handedOff?: boolean; stillRunning?: boolean; reason?: string };

describe('handing over an install around the end of the run', () => {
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

  /** Past its end, and past the day that the check gives the pass to record sent installs. */
  const LONG_OVER_MINUTES = 31 * 60;

  async function makeRunningJob(deviceIds: string[], minutes = 361) {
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
        // The run is over, so the completion check acts.
        startedAt: new Date(Date.now() - minutes * MINUTE_MS),
      })
      .returning();
    if (!job) throw new Error('patch job fixture insert failed');
    return job;
  }

  /** The install the agent is still working on. */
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

  it('the check fails the device that is not handed over yet, and its own hand-over takes it back', async () => {
    const devs = await makeDevices(DEVICE_COUNT);
    const patch = await makePatch();
    const job = await makeRunningJob(devs.map((d) => d.id), LONG_OVER_MINUTES);
    const commands = await Promise.all(devs.map((d) => makeRunningCommand(d.id, job.id)));

    for (let i = 0; i < FIRST; i++) {
      const outcome = await handOff(job.id, devs[i]!.id, commands[i]!.id, patch.id);
      expect(outcome).toMatchObject({ stillRunning: true });
      expect(outcome.handedOff).not.toBe(false);
    }
    expect(await jobRow(job.id)).toMatchObject({ devicesPending: 1, devicesQueued: FIRST, devicesFailed: 0 });

    // The end of the run: the check fails the eleventh device; the queued ones keep the job open.
    const check = await runCompletionCheck(job.id);
    expect(check).toMatchObject({ timedOut: true, pendingAtTimeout: 1, waitingForQueuedDevices: FIRST });
    expect(await jobRow(job.id)).toMatchObject({ status: 'running', devicesPending: 0, devicesFailed: 1 });

    const late = devs[DEVICE_COUNT - 1]!;
    const outcome = await handOff(job.id, late.id, commands[DEVICE_COUNT - 1]!.id, patch.id);
    expect(outcome.handedOff).not.toBe(false);

    expect(await jobRow(job.id)).toMatchObject({
      status: 'running', devicesPending: 0, devicesQueued: DEVICE_COUNT, devicesFailed: 0, devicesCompleted: 0,
    });
    const rows = await resultRows(job.id);
    expect(rows.filter((r) => r.deviceId === late.id).map((r) => r.status)).toEqual(['queued']);
    expect(rows).toHaveLength(DEVICE_COUNT);

    // A second hand-off of the same device changes nothing.
    expect(await handOff(job.id, late.id, commands[DEVICE_COUNT - 1]!.id, patch.id)).toMatchObject({ handedOff: false });
    expect(await jobRow(job.id)).toMatchObject({ devicesQueued: DEVICE_COUNT, devicesFailed: 0 });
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

  it('the check waits for a sent install that is not recorded yet, and the hand-over then counts it', async () => {
    const [recorded, late] = await makeDevices(2);
    const patch = await makePatch();
    const job = await makeRunningJob([recorded!.id, late!.id]);
    const commands = [await makeRunningCommand(recorded!.id, job.id), await makeRunningCommand(late!.id, job.id)];
    await handOff(job.id, recorded!.id, commands[0]!.id, patch.id);

    expect(await runCompletionCheck(job.id)).toEqual({ waitingForUnrecordedInstalls: 1 });
    expect(await jobRow(job.id)).toMatchObject({ status: 'running', devicesPending: 1, devicesQueued: 1, devicesFailed: 0 });

    await handOff(job.id, late!.id, commands[1]!.id, patch.id);
    expect(await jobRow(job.id)).toMatchObject({ status: 'running', devicesPending: 0, devicesQueued: 2, devicesFailed: 0 });
  });

  it('a late hand-off after the check failed the job gives the device a row, and the job keeps its status', async () => {
    const devs = await makeDevices(DEVICE_COUNT);
    const patch = await makePatch();
    const job = await makeRunningJob(devs.map((d) => d.id), LONG_OVER_MINUTES);
    const late = devs[DEVICE_COUNT - 1]!;
    const command = await makeRunningCommand(late.id, job.id);

    // The others are done; only this one is pending.
    await getTestDb()
      .update(patchJobs)
      .set({ devicesCompleted: FIRST, devicesPending: 1 })
      .where(eq(patchJobs.id, job.id));

    const check = await runCompletionCheck(job.id);
    expect(check).toMatchObject({ timedOut: true, pendingAtTimeout: 1 });
    const failed = await jobRow(job.id);
    expect(failed).toMatchObject({ status: 'failed', devicesPending: 0, devicesFailed: 1, devicesCompleted: FIRST });

    const outcome = await handOff(job.id, late.id, command.id, patch.id);
    expect(outcome.handedOff).not.toBe(false);

    const after = await jobRow(job.id);
    expect(after).toMatchObject({
      status: 'failed',
      devicesPending: 0,
      devicesQueued: 1,
      devicesFailed: 0,
      devicesCompleted: FIRST,
    });
    expect(after.completedAt?.getTime()).toBe(failed.completedAt?.getTime());
    // The other devices of this fixture have neither a command nor a row, and
    // are recorded as not sent. This one has a command.
    const rows = await resultRows(job.id);
    expect(rows.map((row) => `${row.deviceId}:${row.status}:${row.errorMessage}`).sort()).toEqual(devs.map((d) =>
      (d.id === late.id ? `${d.id}:queued:null` : `${d.id}:skipped:run_stopped_before_device`)).sort());
  });

  it('RACE: a hand-off that waits on the completion check sees what it left, and counts the device once', async () => {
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

    // A pre-read of devices_pending would have seen the committed 1; the UPDATE
    // was evaluated again after the check committed.
    expect(outcome.handedOff).not.toBe(false);
    expect(await jobRow(job.id)).toMatchObject({ status: 'failed', devicesPending: 0, devicesQueued: 1, devicesFailed: 0 });
    expect((await resultRows(job.id)).map((row) => row.status)).toEqual(['queued']);
  });

  it('RACE: a completion check that waits on an uncommitted hand-off reads it and keeps the job open', async () => {
    const [dev] = await makeDevices(1);
    const patch = await makePatch();
    const job = await makeRunningJob([dev!.id]);

    let releaseHandOff!: () => void;
    const handOffGate = new Promise<void>((resolve) => { releaseHandOff = resolve; });
    let signalLocked!: () => void;
    const locked = new Promise<void>((resolve) => { signalLocked = resolve; });

    // recordDeviceQueued's row and counter move, in flight.
    const mover = getTestDb().transaction(async (tx) => {
      await tx.insert(patchJobResults).values({ jobId: job.id, deviceId: dev!.id, patchId: patch.id, status: 'queued' });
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
