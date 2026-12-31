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
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, withDbAccessContext } from '../../db';
import {
  deviceCommands, deviceDisks, deviceFilesystemScanState, deviceFilesystemSnapshots, devices,
} from '../../db/schema';
import {
  handleFilesystemAnalysisCommandResult, maybeQueueThresholdFilesystemAnalysis,
} from '../../routes/agents/helpers';
import { automaticScanFactsQuery, loadAutomaticScanFacts } from '../../services/filesystemAutomaticScan';
import { heartbeatRoutes } from '../../routes/agents/heartbeat';
import { setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

interface Fixture { deviceId: string; orgId: string; userId: string; agentId: string; siteId: string; partnerId: string }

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
  const fx = { deviceId: device!.id, orgId: env.organization.id, userId: env.user.id, agentId, siteId: env.site.id, partnerId: env.partner.id };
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

  /** `count` finished scans of D:, one per minute, the newest `newestMinutesAgo` ago. */
  async function scansOfD(fx: Fixture, count: number, newestMinutesAgo: number, status = 'completed'): Promise<void> {
    await getTestDb().execute(sql`
      INSERT INTO device_commands (device_id, type, status, payload, created_at, completed_at)
      SELECT ${fx.deviceId}, 'filesystem_analysis', ${status},
        jsonb_build_object('path', 'D:\\', 'trigger', 'on_demand', 'scanMode', 'baseline', 'resumeAttempt', n),
        at, at
      FROM (SELECT n, now()::timestamp - make_interval(mins => ${newestMinutesAgo}::int + n) AS at
        FROM generate_series(0, ${count}::int - 1) n) runs`);
  }

  runDb.each([50, 300])('%i newer scans of another volume do not hide the unfinished one', async (count) => {
    const fx = await makeDevice();
    expect(await beat(fx)).toBe(true);
    await answer(fx, 'completed', scanned(10, ['C:\\Users']));
    // The chain's next run fails: one failure is tried again.
    await answer(fx, 'failed');
    await hoursPass(fx, 12);
    await scansOfD(fx, count, 125);
    expect(await beat(fx)).toBe(true);
    const continuation = (await commands(fx)).at(-1)!;
    expect(continuation.payload).toMatchObject({
      path: 'C:\\', resumeAttempt: 2, checkpoint: { pendingDirs: [{ path: 'C:\\Users', depth: 1 }] },
    });
    // The second failure in a row, behind as many scans again: now it waits.
    await answer(fx, 'failed');
    await hoursPass(fx, 8);
    await scansOfD(fx, count, 125);
    expect(await beat(fx)).toBe(false);
  });

  runDb('the prepared statement of the decision reads the scans of this device by index, volume by volume', async () => {
    const fx = await makeDevice();
    const other = await makeDevice();
    await scansOfD(fx, 300, 125);
    await getTestDb().execute(sql`
      INSERT INTO device_commands (device_id, type, status, payload, created_at, completed_at)
      SELECT CASE WHEN n % 2 = 0 THEN ${fx.deviceId}::uuid ELSE ${other.deviceId}::uuid END, 'script',
        CASE WHEN n % 20 = 1 THEN 'pending' ELSE 'completed' END, '{}', now(), now()
      FROM generate_series(1, 20000) n`);
    await getTestDb().execute(sql`ANALYZE device_commands`);

    const { sql: text, params } = automaticScanFactsQuery(fx.deviceId, 'windows', 'C:\\').toSQL();
    const client = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
    try {
      await client.unsafe(`PREPARE decision AS ${text}`);
      const values = params.map((value) => `'${String(value).replaceAll("'", "''")}'`).join(', ');
      for (const mode of ['force_generic_plan', 'force_custom_plan']) {
        await client.unsafe(`SET plan_cache_mode = ${mode}`);
        const [row] = await client.unsafe(`EXPLAIN (FORMAT JSON) EXECUTE decision(${values})`);
        const reads: string[] = [];
        const conditions: string[] = [];
        const visit = (node: Record<string, unknown>): void => {
          // A bitmap's heap node names no index; the index is on the node below it.
          const index = node['Index Name'] as string | undefined;
          if (index?.includes('device_commands') || (node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'device_commands')) {
            reads.push(index ?? 'Seq Scan');
            conditions.push(String(node['Index Cond'] ?? ''));
          }
          for (const child of (node.Plans ?? []) as Array<Record<string, unknown>>) visit(child);
        };
        visit((row!['QUERY PLAN'] as [{ Plan: Record<string, unknown> }])[0].Plan);
        expect(reads, mode).toEqual(['idx_device_commands_filesystem_scan', 'idx_device_commands_filesystem_scan']);
        expect(conditions.filter((condition) => condition.includes('"left"')), mode).toHaveLength(1);
        // The generic plan is made without the values.
        expect(conditions.every((condition) => /device_id = \$\d/.test(condition)), mode).toBe(mode === 'force_generic_plan');
      }
    } finally {
      await client.end({ timeout: 5 });
    }
  });

  runDb.each([
    ['c:/', { path: 'c:/' }],
    ['C:', { path: 'C:' }],
    ['no path', {}],
    ['an empty path', { path: '' }],
  ])('a stored scan of the system volume written as %s is found, and continued', async (_label, path) => {
    const fx = await makeDevice();
    await getTestDb().insert(deviceCommands).values({
      deviceId: fx.deviceId, type: 'filesystem_analysis', status: 'sent',
      payload: { ...path, trigger: 'on_demand', scanMode: 'baseline', autoContinue: false, resumeAttempt: 6 },
    });
    await answer(fx, 'completed', scanned(10, ['C:\\Users']));
    await scansOfD(fx, 60, 1);
    await hoursPass(fx, 3);
    expect(await beat(fx)).toBe(true);
    expect((await commands(fx)).at(-1)!.payload).toMatchObject({
      path: 'C:\\', resumeAttempt: 7, checkpoint: { pendingDirs: [{ path: 'C:\\Users', depth: 1 }] },
    });
  });

  runDb('the two newest runs are the newest of all spellings', async () => {
    const fx = await makeDevice();
    const at = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    await getTestDb().insert(deviceCommands).values([['C:\\', 30], ['c:/', 20], ['C:', 10]].map(([path, minutes], n) => ({
      id: ids[n], deviceId: fx.deviceId, type: 'filesystem_analysis', status: 'failed', payload: { path, resumeAttempt: n },
      createdAt: at(minutes as number), completedAt: at(minutes as number),
    })));
    const facts = await asAgent(fx, () => loadAutomaticScanFacts(fx.deviceId, 'windows', 'C:\\'));
    expect(facts!.volumeRuns).toEqual([{ id: ids[2], resumeAttempt: 2 }, { id: ids[1], resumeAttempt: 1 }]);
  });

  runDb('two long paths with the same first 200 characters are two paths', async () => {
    const fx = await makeDevice();
    const long = `C:\\${'a'.repeat(250)}`;
    const [first, second] = [randomUUID(), randomUUID()];
    await getTestDb().insert(deviceCommands).values([
      { id: first, deviceId: fx.deviceId, type: 'filesystem_analysis', status: 'completed', payload: { path: `c:/${'a'.repeat(250)}/one/` } },
      { id: second, deviceId: fx.deviceId, type: 'filesystem_analysis', status: 'completed', payload: { path: `${long}\\two` } },
    ]);
    const runsOf = async (path: string) => (await asAgent(fx, () => loadAutomaticScanFacts(fx.deviceId, 'windows', path)))!.volumeRuns.map((run) => run.id);
    expect(await runsOf(`${long}\\one`)).toEqual([first]);
    expect(await runsOf(`${long}\\two`)).toEqual([second]);
  });

  runDb('a scan of a very long path can still be queued', async () => {
    const fx = await makeDevice();
    const path = `C:\\${Array.from({ length: 2000 }, (_, n) => String.fromCodePoint(0x4e00 + n)).join('')}`;
    await getTestDb().insert(deviceCommands).values({ deviceId: fx.deviceId, type: 'filesystem_analysis', status: 'completed', payload: { path } });
    expect(await commands(fx)).toHaveLength(1);
  });

  runDb('a completed run without a usable result counts as a failed one', async () => {
    const fx = await makeDevice();
    expect(await beat(fx)).toBe(true);
    await answer(fx, 'completed', scanned(10, ['C:\\Users']));
    await answer(fx, 'completed');
    await hoursPass(fx, 3);
    expect(await beat(fx)).toBe(true);
    await answer(fx, 'completed');
    await hoursPass(fx, 3);
    expect(await beat(fx)).toBe(false);
  });

  runDb('a short scan leaves the figure of the complete one, so a slow change counts in full', async () => {
    const fx = await makeDevice();
    await diskUsed(fx, 'c:', 90);
    expect(await beat(fx)).toBe(true);
    await answer(fx, 'completed', scanned(100));
    await hoursPass(fx, 3);
    await diskUsed(fx, 'c:', 92);
    await getTestDb().insert(deviceCommands).values({
      deviceId: fx.deviceId, type: 'filesystem_analysis', status: 'sent', createdBy: fx.userId,
      payload: { path: 'C:\\', trigger: 'on_demand', scanMode: 'incremental', targetDirectories: ['C:\\Users'], resumeAttempt: 0 },
    });
    await answer(fx, 'completed', scanned(5));
    // What `auto` compares 94 with (routes/devices/filesystem.test.ts), and the automatic scan too.
    expect((await state(fx)).lastDiskUsedPercent).toBe(90);
    await hoursPass(fx, 3);
    expect(await beat(fx)).toBe(false);
    await diskUsed(fx, 'c:', 94);
    expect(await beat(fx)).toBe(true);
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

  runDb('two heartbeats of one device at the same time queue one scan', async () => {
    const fx = await makeDevice();
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('agent', {
        deviceId: fx.deviceId, agentId: fx.agentId, orgId: fx.orgId, siteId: fx.siteId,
        partnerId: fx.partnerId, role: 'agent', isPreAssignment: false,
      } as never);
      await next();
    });
    app.route('/agents', heartbeatRoutes);
    const heartbeat = () => Promise.resolve(app.request(`/agents/${fx.agentId}/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        status: 'ok', agentVersion: '0.0.0-test',
        metrics: { cpuPercent: 1, ramPercent: 1, ramUsedMb: 1, diskPercent: 95, diskUsedGb: 95 },
      }),
    }));

    // Both have started before either can finish: a third transaction holds the
    // row of the device until the two wait.
    let beats: Promise<Response[]> | undefined;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM devices WHERE id = ${fx.deviceId} FOR NO KEY UPDATE`);
      beats = Promise.all([heartbeat(), heartbeat()]);
      await vi.waitFor(async () => {
        const [row] = await getTestDb().execute<{ waiting: number }>(sql`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        expect(row!.waiting).toBe(2);
      }, { timeout: 10_000, interval: 50 });
    });
    expect((await beats!).map((response) => response.status)).toEqual([200, 200]);
    expect(await commands(fx)).toHaveLength(1);
  });
});
