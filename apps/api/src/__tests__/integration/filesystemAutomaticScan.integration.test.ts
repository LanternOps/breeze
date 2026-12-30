/**
 * #15467: automatic disk scans of a device with a nearly full disk, played
 * through on real Postgres: heartbeats go through
 * maybeQueueThresholdFilesystemAnalysis, results through
 * handleFilesystemAnalysisCommandResult, both under the agent's org context
 * and as breeze_app. The queued commands are counted and their payloads read.
 *
 * Time passes by moving the stored rows into the past. The clock also moves a
 * few minutes per heartbeat, past the time a process remembers its last answer.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, withDbAccessContext } from '../../db';
import {
  deviceCommands, deviceDisks, deviceFilesystemScanState, deviceFilesystemSnapshots, devices,
} from '../../db/schema';
import {
  handleFilesystemAnalysisCommandResult, maybeQueueThresholdFilesystemAnalysis,
} from '../../routes/agents/helpers';
import { setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

interface Fixture { deviceId: string; orgId: string; userId: string; agentId: string }

let clockOffsetMs = 0;
beforeEach(() => {
  clockOffsetMs = 0;
  const realNow = Date.now.bind(Date);
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs);
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function makeDevice(): Promise<Fixture> {
  const env = await setupTestEnvironment();
  const agentId = `agent-15467-${randomUUID()}`;
  const [device] = await getTestDb().insert(devices).values({
    orgId: env.organization.id, siteId: env.site.id, agentId, hostname: 'automatic-scan-test',
    osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '0.0.0-test',
    status: 'online', enrolledAt: new Date(),
  }).returning({ id: devices.id });
  const fx = { deviceId: device!.id, orgId: env.organization.id, userId: env.user.id, agentId };
  // The other volume comes first and moves on its own: only C: may count.
  await getTestDb().insert(deviceDisks).values([
    { deviceId: fx.deviceId, orgId: fx.orgId, mountPoint: 'D:\\', totalGb: 100, usedGb: 40, freeGb: 60, usedPercent: 40 },
    { deviceId: fx.deviceId, orgId: fx.orgId, mountPoint: 'c:', totalGb: 100, usedGb: 90, freeGb: 10, usedPercent: 90.1 },
  ]);
  return fx;
}

function asAgent<T>(fx: Fixture, fn: () => Promise<T>): Promise<T> {
  return withDbAccessContext({ scope: 'organization', orgId: fx.orgId, accessibleOrgIds: [fx.orgId] }, fn);
}

async function beat(fx: Fixture): Promise<boolean> {
  clockOffsetMs += 6 * 60 * 1000;
  const out = await asAgent(fx, () => maybeQueueThresholdFilesystemAnalysis(
    { id: fx.deviceId, osType: 'windows', orgId: fx.orgId }, 95,
  ));
  return out.queued;
}

async function hoursPass(fx: Fixture, hours: number): Promise<void> {
  const back = sql.raw(`interval '${hours} hours'`);
  const test = getTestDb();
  await test.execute(sql`UPDATE device_commands SET created_at = created_at - ${back},
    completed_at = completed_at - ${back} WHERE device_id = ${fx.deviceId}`);
  await test.execute(sql`UPDATE device_filesystem_snapshots SET captured_at = captured_at - ${back}
    WHERE device_id = ${fx.deviceId}`);
  await test.execute(sql`UPDATE device_filesystem_scan_state SET updated_at = updated_at - ${back},
    last_baseline_completed_at = last_baseline_completed_at - ${back} WHERE device_id = ${fx.deviceId}`);
}

async function diskUsed(fx: Fixture, mountPoint: string, usedPercent: number): Promise<void> {
  await getTestDb().update(deviceDisks).set({ usedPercent })
    .where(and(eq(deviceDisks.deviceId, fx.deviceId), eq(deviceDisks.mountPoint, mountPoint)));
}

async function commands(fx: Fixture) {
  const rows = await getTestDb().select().from(deviceCommands)
    .where(and(eq(deviceCommands.deviceId, fx.deviceId), eq(deviceCommands.type, 'filesystem_analysis')))
    .orderBy(asc(deviceCommands.createdAt));
  return rows.map((row) => ({ ...row, payload: row.payload as Record<string, unknown> }));
}

/** The agent answers the newest command, the way the result transports hand it over. */
async function answer(fx: Fixture, status: 'completed' | 'failed', body?: Record<string, unknown>): Promise<void> {
  const command = (await commands(fx)).at(-1)!;
  await getTestDb().update(deviceCommands).set({ status, completedAt: new Date() }).where(eq(deviceCommands.id, command.id));
  await asAgent(fx, () => handleFilesystemAnalysisCommandResult(
    { ...command, status } as typeof deviceCommands.$inferSelect,
    { commandId: command.id, status, exitCode: status === 'completed' ? 0 : 1, stdout: body ? JSON.stringify(body) : undefined } as never,
    fx.orgId,
    fx.agentId,
  ));
}

const scanned = (filesScanned: number, pending: string[] = []) => ({
  path: 'C:\\', partial: pending.length > 0, summary: { filesScanned },
  checkpoint: pending.length > 0 ? { pendingDirs: pending.map((path) => ({ path, depth: 1 })) } : undefined,
});

async function state(fx: Fixture) {
  const [row] = await getTestDb().select().from(deviceFilesystemScanState)
    .where(and(eq(deviceFilesystemScanState.deviceId, fx.deviceId), eq(deviceFilesystemScanState.scanPath, 'C:\\')));
  return row!;
}

describe('automatic disk scans on real Postgres (#15467)', () => {
  runDb('full scan, quiet day, 3 points more, unfinished scan, continuation, finished', async () => {
    const fx = await makeDevice();

    // A device never scanned: one full scan from the root, on two workers.
    expect(await beat(fx)).toBe(true);
    expect(await beat(fx)).toBe(false);
    let queued = await commands(fx);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.payload).toMatchObject({
      path: 'C:\\', trigger: 'threshold', scanMode: 'baseline', workers: 2, resumeAttempt: 0, autoContinue: true,
    });
    expect(queued[0]!.payload.checkpoint).toBeUndefined();
    await answer(fx, 'completed', scanned(100));
    expect((await state(fx)).lastDiskUsedPercent).toBeCloseTo(90.1, 3);

    // The disk stays nearly full; the other volume fills up. Nothing to do.
    await diskUsed(fx, 'D:\\', 80);
    await hoursPass(fx, 3);
    expect(await beat(fx)).toBe(false);

    // Exactly 3 points on the scanned volume: a new full scan before the day is over.
    await diskUsed(fx, 'c:', 93.1);
    expect(await beat(fx)).toBe(true);
    queued = await commands(fx);
    expect(queued).toHaveLength(2);
    expect(queued[1]!.payload).toMatchObject({ scanMode: 'baseline', workers: 2, resumeAttempt: 0 });
    expect(queued[1]!.payload.checkpoint).toBeUndefined();

    // It stops at a checkpoint, the next run of the chain fails.
    await answer(fx, 'completed', scanned(10, ['C:\\Users', 'C:\\Data']));
    queued = await commands(fx);
    expect(queued).toHaveLength(3);
    expect(queued[2]!.payload).toMatchObject({ workers: 2, resumeAttempt: 1 });
    await answer(fx, 'failed');
    expect(await beat(fx)).toBe(false);

    // Two hours later the heartbeat continues the chain where it stopped.
    await hoursPass(fx, 3);
    expect(await beat(fx)).toBe(true);
    queued = await commands(fx);
    expect(queued).toHaveLength(4);
    expect(queued[3]!.payload).toMatchObject({
      path: 'C:\\', trigger: 'threshold', scanMode: 'baseline', workers: 2, resumeAttempt: 2,
      checkpoint: { pendingDirs: [{ path: 'C:\\Users', depth: 1 }, { path: 'C:\\Data', depth: 1 }] },
    });
    expect((await state(fx)).scanGeneration).toBe(queued[3]!.id);

    // Finished: the runs are one picture, and the device is quiet again.
    await answer(fx, 'completed', scanned(5));
    const [snapshot] = await getTestDb().select().from(deviceFilesystemSnapshots)
      .where(eq(deviceFilesystemSnapshots.deviceId, fx.deviceId)).orderBy(desc(deviceFilesystemSnapshots.capturedAt)).limit(1);
    expect(snapshot!.summary).toMatchObject({ filesScanned: 15 });
    expect((await state(fx)).checkpoint).toEqual({});
    await hoursPass(fx, 3);
    expect(await beat(fx)).toBe(false);
    expect(await commands(fx)).toHaveLength(4);

    // The interval is over: the next full scan.
    await hoursPass(fx, 24);
    expect(await beat(fx)).toBe(true);
    expect(await commands(fx)).toHaveLength(5);
  });

  runDb('continues a scan a person left unfinished, in nobody\'s name', async () => {
    const fx = await makeDevice();
    await getTestDb().insert(deviceCommands).values({
      deviceId: fx.deviceId, type: 'filesystem_analysis', status: 'sent', createdBy: fx.userId,
      payload: { path: 'C:\\', trigger: 'on_demand', scanMode: 'baseline', workers: 8, followSymlinks: true, autoContinue: false, resumeAttempt: 0 },
    });
    await answer(fx, 'completed', scanned(10, ['C:\\Users']));
    expect(await beat(fx)).toBe(false);
    await hoursPass(fx, 3);
    expect(await beat(fx)).toBe(true);
    const [, continuation] = await commands(fx);
    expect(continuation).toMatchObject({ createdBy: null, authorizationSubject: null });
    expect(continuation!.payload).toMatchObject({
      trigger: 'threshold', workers: 2, followSymlinks: false, resumeAttempt: 1,
      checkpoint: { pendingDirs: [{ path: 'C:\\Users', depth: 1 }] },
    });
  });

  runDb('scans of another volume in between do not stop the continuation', async () => {
    const fx = await makeDevice();
    expect(await beat(fx)).toBe(true);
    await answer(fx, 'completed', scanned(10, ['C:\\Users']));
    await answer(fx, 'failed');
    await hoursPass(fx, 1);
    for (let i = 0; i < 3; i += 1) {
      await getTestDb().insert(deviceCommands).values({
        deviceId: fx.deviceId, type: 'filesystem_analysis', status: 'completed', completedAt: new Date(),
        payload: { path: 'D:\\', trigger: 'on_demand', scanMode: 'baseline', resumeAttempt: 200 },
      });
    }
    await hoursPass(fx, 1);
    expect(await beat(fx)).toBe(false);
    await hoursPass(fx, 2);
    expect(await beat(fx)).toBe(true);
    expect((await commands(fx)).at(-1)!.payload).toMatchObject({
      path: 'C:\\', resumeAttempt: 2, checkpoint: { pendingDirs: [{ path: 'C:\\Users', depth: 1 }] },
    });
  });

  runDb('starts new when the checkpoint is older than seven days, without the old sums', async () => {
    const fx = await makeDevice();
    expect(await beat(fx)).toBe(true);
    await answer(fx, 'completed', scanned(10, ['C:\\Users']));
    await answer(fx, 'failed');
    await hoursPass(fx, 8 * 24);
    expect(await beat(fx)).toBe(true);
    const fresh = (await commands(fx)).at(-1)!;
    expect(fresh.payload).toMatchObject({ resumeAttempt: 0 });
    expect(fresh.payload.checkpoint).toBeUndefined();
    await answer(fx, 'completed', scanned(100));
    const [snapshot] = await getTestDb().select().from(deviceFilesystemSnapshots)
      .where(eq(deviceFilesystemSnapshots.deviceId, fx.deviceId)).orderBy(desc(deviceFilesystemSnapshots.capturedAt)).limit(1);
    expect(snapshot!.summary).toMatchObject({ filesScanned: 100 });
  });

  runDb('two heartbeats at the same moment queue one scan', async () => {
    const fx = await makeDevice();
    const once = () => asAgent(fx, async () => {
      const out = await maybeQueueThresholdFilesystemAnalysis({ id: fx.deviceId, osType: 'windows', orgId: fx.orgId }, 95);
      // Keep the transaction open so the other heartbeat cannot see this row yet.
      await db.execute(sql`SELECT pg_sleep(0.3)`);
      return out.queued;
    });
    const answers = await Promise.all([once(), once(), once()]);
    expect(answers.filter(Boolean)).toHaveLength(1);
    expect(await commands(fx)).toHaveLength(1);
  });
});
