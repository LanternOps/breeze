// A device deletes its copy of a finished backup when the server acknowledges
// it. So the server stores the result first, whatever Redis does, says so when
// it could not, and turns it into one restore point however often it arrives.
import './setup';

import { randomUUID } from 'node:crypto';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { db, withSystemDbAccessContext } from '../../db';
import { backupConfigs, backupJobs, backupSnapshots, devices } from '../../db/schema';
import { __testOnly, getBackupQueue } from '../../jobs/backupWorker';
import { resetSignalRecordingWindowForTests } from '../../jobs/backupSignalRecording';
import { offersSettledForTests } from '../../jobs/offerEach';
import { reapStaleBackupJobs, runStaleCommandReaperCycle } from '../../jobs/staleCommandReaper';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { backupPublishLeaseExpiresAt } from '../../services/backupGcKnobs';
import { reconcileBackupStartup } from '../../services/backupStartup';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const dbCase = it.runIf(!!process.env.DATABASE_URL);
const TIMEOUT = 60_000;
const allow = (table: string) => getTestDb().execute(sql.raw(`DROP TRIGGER IF EXISTS test_refuse_row ON ${table}`));
const MINUTE = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const reaperPass = async () => {
  await runStaleCommandReaperCycle();
  await offersSettledForTests();
};

type Job = typeof backupJobs.$inferSelect;

describe('the result of a finished backup', () => {
  let agent: { agentId: string; deviceId: string; orgId: string; partnerId: string; siteId: string; configId: string };

  beforeEach(async () => {
    if (!process.env.DATABASE_URL) return;
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const agentId = `stored-${randomUUID().slice(0, 8)}`;
    const [device] = await getTestDb().insert(devices).values({
      orgId: org.id, siteId: site.id, agentId, hostname: 'stored', osType: 'windows', osVersion: '11', architecture: 'x86_64',
      agentVersion: 'test', status: 'online', lastSeenAt: new Date(), enrolledAt: new Date(),
    }).returning({ id: devices.id });
    const [config] = await getTestDb().insert(backupConfigs).values({
      orgId: org.id, name: 'Destination', type: 'file', provider: 'local', providerConfig: { path: '/stored' },
    }).returning({ id: backupConfigs.id });
    agent = { agentId, deviceId: device!.id, orgId: org.id, partnerId: partner.id, siteId: site.id, configId: config!.id };
    await getBackupQueue().drain();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    if (process.env.DATABASE_URL) for (const table of ['backup_jobs', 'backup_snapshots']) await allow(table);
  });

  /** A backup as the worker leaves it once the command is out. No Redis key is written: it may be lost. */
  async function sentBackup(row: Partial<typeof backupJobs.$inferInsert> = {}): Promise<string> {
    const [job] = await getTestDb().insert(backupJobs).values({
      orgId: agent.orgId, configId: agent.configId, deviceId: agent.deviceId, status: 'running', type: 'scheduled', backupMode: 'file',
      modeTargets: { paths: ['C:\\Data'] }, startedAt: new Date(), storageIdentity: 'local::/stored',
      publishLeaseExpiresAt: backupPublishLeaseExpiresAt(new Date()), ...row,
    }).returning({ id: backupJobs.id });
    return job!.id;
  }
  const details = (snapshotId: string) => ({
    snapshotId, status: 'completed', filesBackedUp: 1, bytesBackedUp: 4096, backupType: 'file',
    snapshot: { id: snapshotId, timestamp: new Date().toISOString(), size: 4096, files: [{ sourcePath: 'C:\\Data\\a.txt', backupPath: `snapshots/${snapshotId}/files/a.txt`, size: 4096 }] },
  });
  const completed = (snapshotId: string) => ({ status: 'completed', exitCode: 0, stdout: JSON.stringify(details(snapshotId)) });

  /** The database refuses to write rows of `table` for which `when` holds. */
  async function refuse(table: string, when: string): Promise<void> {
    await getTestDb().execute(sql.raw(`CREATE OR REPLACE FUNCTION public.test_refuse_row() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'storage fault'; END $$`));
    await getTestDb().execute(sql.raw(`CREATE TRIGGER test_refuse_row BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW
      WHEN (${when}) EXECUTE FUNCTION public.test_refuse_row()`));
  }

  /** The real socket handler of the agent. `send` delivers one result and returns what the server answers. */
  async function openSocket() {
    const answers: Array<Record<string, unknown>> = [];
    const socket = { send: (text: string) => { answers.push(JSON.parse(text)); }, close: () => undefined } as never;
    const { configId: _configId, ...identity } = agent;
    const handlers = createAgentWsHandlers(agent.agentId, { ...identity, installIncarnation: 1 });
    await handlers.onOpen({}, socket);
    return {
      send: async (commandId: string, result: Record<string, unknown>) => {
        answers.length = 0;
        await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId, ...result }) } as MessageEvent, socket);
        return answers.filter((answer) => answer.commandId === commandId);
      },
      close: () => handlers.onClose({}, socket),
    };
  }
  async function deliver(commandId: string, result: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
    const socket = await openSocket();
    const answers = await socket.send(commandId, result);
    await socket.close();
    return answers;
  }
  const job = async (id: string): Promise<Job> => (await getTestDb().select().from(backupJobs).where(eq(backupJobs.id, id)))[0]!;
  const restorePoints = (id: string) => getTestDb().select().from(backupSnapshots).where(eq(backupSnapshots.jobId, id));
  const queued = async (id: string) => (await getBackupQueue().getJobs(['waiting', 'delayed', 'prioritized']))
    .filter((entry) => ['process-results', 'record-backup-result'].includes(entry.name) && (entry.data as { jobId?: string }).jobId === id);
  /** Queued after the commit, and not awaited by the socket handler. */
  const entryOf = (id: string) => vi.waitFor(async () => {
    const [entry] = await queued(id);
    expect(entry).toBeDefined();
    return entry!;
  });
  /** The new process of the agent reports that it runs no backup. */
  const agentRestarted = () => withSystemDbAccessContext(() => reconcileBackupStartup(
    db, { deviceId: agent.deviceId, agentId: agent.agentId, installIncarnation: 1 }, '[]', new Date()));
  const process_ = (data: unknown) => __testOnly.recordStoredResult((data as { jobId: string }).jobId);
  /** What the queue does with an entry: the handler of this version. */
  const work = (entry: Awaited<ReturnType<typeof entryOf>>) => __testOnly.processBackupQueueJob(entry as never);
  /** The time of its next try has come. */
  const due = (id: string) => getTestDb().update(backupJobs).set({ resultNextTryAt: ago(1000) }).where(eq(backupJobs.id, id));

  dbCase('is stored, acknowledged and recorded although Redis lost the note of its dispatch', async () => {
    const id = await sentBackup();
    expect(await deliver(id, completed('snap-1'))).toEqual([{ type: 'ack', commandId: id }]);
    expect(await job(id)).toMatchObject({ status: 'running', resultReceivedAt: expect.any(Date) });
    const entry = await entryOf(id);
    await process_(entry!.data);
    expect(await job(id)).toMatchObject({ status: 'completed', receivedResult: null, resultReceivedAt: expect.any(Date) });
    expect(await restorePoints(id)).toMatchObject([{ snapshotId: 'snap-1' }]);
  }, TIMEOUT);

  dbCase('is offered again when the queue did not take it', async () => {
    const id = await sentBackup();
    vi.spyOn(getBackupQueue(), 'add').mockRejectedValue(new Error('Redis is not reachable'));
    expect(await deliver(id, completed('snap-1'))).toEqual([{ type: 'ack', commandId: id }]);
    expect(await queued(id)).toHaveLength(0);
    expect((await job(id)).receivedResult).toBeTruthy();

    vi.restoreAllMocks();
    await reaperPass();
    expect(await queued(id)).toHaveLength(0); // the job of the socket may still be on its way
    await getTestDb().update(backupJobs).set({ resultNextTryAt: ago(1000) }).where(eq(backupJobs.id, id));
    await reaperPass();
    const entry = await entryOf(id);
    await process_(entry!.data);
    expect(await job(id)).toMatchObject({ status: 'completed', receivedResult: null });
    expect(await restorePoints(id)).toHaveLength(1);
    await reaperPass();
    await getBackupQueue().drain();
    await reaperPass();
    expect(await queued(id)).toHaveLength(0);
  }, TIMEOUT);

  dbCase('is not acknowledged while it cannot be stored, so the device sends it again', async () => {
    const id = await sentBackup();
    await refuse('backup_jobs', `NEW.id = '${id}'`);
    expect(await deliver(id, completed('snap-1'))).toMatchObject([{ type: 'error', code: 'RESULT_PROCESSING_FAILED', commandId: id }]);

    await allow('backup_jobs');
    expect(await deliver(id, completed('snap-1'))).toEqual([{ type: 'ack', commandId: id }]);
    await process_((await entryOf(id)).data);
    expect(await restorePoints(id)).toHaveLength(1);
  }, TIMEOUT);

  dbCase('gives one restore point when it arrives twice and is processed twice at once', async () => {
    const id = await sentBackup();
    expect(await deliver(id, completed('snap-1'))).toEqual([{ type: 'ack', commandId: id }]);
    const first = await job(id);
    expect(await deliver(id, completed('snap-other'))).toEqual([{ type: 'ack', commandId: id }]);
    expect(await job(id)).toMatchObject({ receivedResult: first.receivedResult, resultReceivedAt: first.resultReceivedAt });

    const entry = await entryOf(id);
    await Promise.allSettled([process_(entry!.data), process_(entry!.data), process_(entry!.data)]);
    await process_(entry!.data);
    expect(await restorePoints(id)).toMatchObject([{ snapshotId: 'snap-1' }]);
    expect(await job(id)).toMatchObject({ status: 'completed', receivedResult: null });

    expect(await deliver(id, { status: 'failed', exitCode: 1, error: 'late copy' })).toEqual([{ type: 'ack', commandId: id }]);
    expect(await job(id)).toMatchObject({ status: 'completed', receivedResult: null });
  }, TIMEOUT);

  dbCase('is refused for a backup that was never sent', async () => {
    const id = await sentBackup({ status: 'pending', publishLeaseExpiresAt: null, storageIdentity: null, startedAt: null });
    expect(await deliver(id, completed('snap-1'))).toEqual([{ type: 'ack', commandId: id }]);
    expect(await queued(id)).toHaveLength(0);
    expect(await job(id)).toMatchObject({ status: 'pending', receivedResult: null, resultReceivedAt: null });
  }, TIMEOUT);

  dbCase('keeps text that Postgres cannot hold from blocking it', async () => {
    const id = await sentBackup();
    expect(await deliver(id, { status: 'failed', exitCode: 1, error: 'bad path C:\\u0000dir and a \u0000 byte' })).toEqual([{ type: 'ack', commandId: id }]);
    await process_((await entryOf(id)).data);
    expect(await job(id)).toMatchObject({ status: 'failed', errorLog: 'bad path C:\\u0000dir and a  byte' });
  }, TIMEOUT);

  dbCase('is not overtaken by the check for silent backups', async () => {
    const silent = { startedAt: ago(3 * 60 * MINUTE), lastKeepaliveAt: ago(2 * 60 * MINUTE), lastProgressAt: ago(2 * 60 * MINUTE) };
    const waiting = await sentBackup({ ...silent, receivedResult: JSON.stringify(details('snap-1')), resultReceivedAt: ago(5 * MINUTE) });
    const dead = await sentBackup(silent);
    resetSignalRecordingWindowForTests(0);
    await withSystemDbAccessContext(() => reapStaleBackupJobs());
    expect(await job(waiting)).toMatchObject({ status: 'running' });
    expect(await job(dead)).toMatchObject({ status: 'failed' });
  }, TIMEOUT);

  dbCase('is taken after storage reconciliation completed the job, which released its deadline', async () => {
    const id = await sentBackup({ status: 'completed', completedAt: ago(MINUTE), snapshotId: 'snap-1', publishLeaseExpiresAt: null });
    await getTestDb().insert(backupSnapshots).values({
      orgId: agent.orgId, jobId: id, deviceId: agent.deviceId, configId: agent.configId, snapshotId: 'snap-1', resultProvenance: 'reconcile',
    });
    expect(await deliver(id, completed('snap-1'))).toEqual([{ type: 'ack', commandId: id }]);
    const entry = await entryOf(id);
    await process_(entry!.data);
    expect(await job(id)).toMatchObject({ status: 'completed', receivedResult: null, resultReceivedAt: expect.any(Date) });
    expect(await restorePoints(id)).toHaveLength(1);
  }, TIMEOUT);

  dbCase('does not hold up the reaper while Redis does not answer', async () => {
    const id = await sentBackup({ receivedResult: JSON.stringify(details('snap-1')), resultReceivedAt: ago(5 * MINUTE), resultNextTryAt: ago(4 * MINUTE) });
    let answer!: () => void;
    const lookup = vi.spyOn(getBackupQueue(), 'getJob').mockReturnValue(new Promise((resolve) => { answer = () => resolve(undefined); }) as never);
    await runStaleCommandReaperCycle();
    await runStaleCommandReaperCycle();
    expect(lookup).toHaveBeenCalledTimes(1); // the pass that waits is not joined by a second one
    lookup.mockRestore();
    answer();
    await offersSettledForTests();
    expect(await queued(id)).toHaveLength(1);
  }, TIMEOUT);

  dbCase('is queued whole, so that a worker of the version before this one records it too', async () => {
    const id = await sentBackup();
    await deliver(id, completed('snap-1'));
    const entry = await entryOf(id);
    // The entry of v0.134.0: its worker parses this strictly and records it without a look at the job row.
    expect(entry).toMatchObject({
      name: 'process-results', id: `backup-result-${id}`, opts: { attempts: 3, backoff: { type: 'exponential', delay: 1000 } },
      data: {
        type: 'process-results', jobId: id, orgId: agent.orgId, deviceId: agent.deviceId, dispatchExpectationVerified: true,
        result: { status: 'completed', agentStatus: 'completed', snapshotId: 'snap-1', snapshot: { id: 'snap-1' } },
      },
    });

    // That worker leaves the stored copy. The sweep offers it once more, and the job keeps what was recorded.
    const { result, receivedAt } = { result: (await job(id)).receivedResult, receivedAt: (await job(id)).resultReceivedAt };
    await getTestDb().update(backupJobs).set({ receivedResult: null, resultReceivedAt: null }).where(eq(backupJobs.id, id));
    await withSystemDbAccessContext(() => __testOnly.processResults(entry.data as never));
    await getTestDb().update(backupJobs).set({ receivedResult: result, resultReceivedAt: receivedAt }).where(eq(backupJobs.id, id));
    const recorded = await job(id);
    await entry.remove();
    await due(id);
    await reaperPass();
    await work(await entryOf(id));
    expect(await job(id)).toMatchObject({ status: 'completed', completedAt: recorded.completedAt, receivedResult: null });
    expect(await restorePoints(id)).toHaveLength(1);
  }, TIMEOUT);

  dbCase('is recorded from the job row, whichever entry the queue holds', async () => {
    const id = await sentBackup();
    await deliver(id, completed('snap-1'));
    const entry = await entryOf(id);
    expect(await work(entry)).toEqual({ processed: true });
    expect(await job(id)).toMatchObject({ status: 'completed', receivedResult: null });
    expect(await work(entry)).toEqual({ processed: false });

    const byId = await sentBackup({ receivedResult: JSON.stringify(details('snap-2')), resultReceivedAt: ago(MINUTE), resultTries: 1 });
    const added = await getBackupQueue().add('record-backup-result', { type: 'record-backup-result', jobId: byId });
    expect(await work(added as never)).toEqual({ processed: true });
    expect(await restorePoints(byId)).toHaveLength(1);

    // An API process of the version before this one stores nothing on the row.
    const old = await sentBackup();
    const whole = await getBackupQueue().add('process-results', {
      type: 'process-results', jobId: old, orgId: agent.orgId, deviceId: agent.deviceId,
      result: { ...details('snap-3'), agentStatus: 'completed' }, dispatchExpectationVerified: true,
    });
    expect(await work(whole as never)).toEqual({ processed: true });
    expect(await restorePoints(old)).toHaveLength(1);
  }, TIMEOUT);

  dbCase('of a backup by hand is not taken here: its own command records it', async () => {
    const id = await sentBackup({
      type: 'manual', backupMode: 'mssql', modeTargets: { onDemand: true, instance: 'SQL', database: 'app' },
    });
    expect(await deliver(id, { status: 'failed', exitCode: 1, error: 'unrelated answer' })).toEqual([{ type: 'ack', commandId: id }]);
    expect(await queued(id)).toHaveLength(0);
    expect(await job(id)).toMatchObject({ status: 'running', receivedResult: null, resultReceivedAt: null });
  }, TIMEOUT);

  dbCase('is given up after five tries with growing waits, reported once', async () => {
    const id = await sentBackup();
    await refuse('backup_snapshots', `NEW.job_id = '${id}'`);
    await deliver(id, completed('snap-1'));
    await entryOf(id);
    const waits: number[] = [];
    let thrown = 0;
    for (let round = 0; round < 8 && (await job(id)).receivedResult; round += 1) {
      const [entry] = await queued(id);
      if (entry) {
        await process_(entry.data).catch(() => { thrown += 1; });
        await entry.remove();
      }
      waits.push(Math.round(((await job(id)).resultNextTryAt!.getTime() - Date.now()) / MINUTE));
      expect((await job(id)).status).toBe('running');
      await due(id);
      await reaperPass();
    }
    expect(waits).toEqual([1, 5, 15, 45, 5]);
    expect(thrown).toBe(1); // only the last try reaches the error report of the worker
    expect(await job(id)).toMatchObject({ status: 'failed', receivedResult: null, errorLog: expect.stringContaining('could not be recorded') });
  }, TIMEOUT);

  dbCase('is not hidden behind 200 others that cannot be recorded', async () => {
    const [seed] = await getTestDb().select().from(backupJobs).where(eq(backupJobs.id, await sentBackup()));
    const { id: _id, ...row } = seed!;
    await getTestDb().insert(backupJobs).values(Array.from({ length: 200 }, () => ({
      ...row, receivedResult: '{"status":', resultReceivedAt: ago(10 * MINUTE), resultTries: 2, resultNextTryAt: ago(9 * MINUTE),
    })));
    const good = await sentBackup({ receivedResult: JSON.stringify(details('snap-1')), resultReceivedAt: ago(2 * MINUTE), resultTries: 1, resultNextTryAt: ago(MINUTE) });
    await reaperPass();
    await reaperPass();
    expect(await queued(good)).toHaveLength(1);
  }, TIMEOUT);

  dbCase('is not held in memory while Redis does not answer: 300 results of 0.8 MB', async () => {
    const collect = () => { (globalThis as { gc?: () => void }).gc!(); return process.memoryUsage().heapUsed / 1e6; };
    setFlagsFromString('--expose-gc');
    (globalThis as { gc?: unknown }).gc ??= runInNewContext('gc');
    const ids: string[] = [];
    for (let i = 0; i < 300; i += 1) ids.push(await sentBackup());
    const big = (i: number) => ({
      status: 'completed', exitCode: 0, stdout: JSON.stringify({ ...details(`snap-big-${i}`), warning: 'x'.repeat(800_000) }),
    });
    // The queue answers nothing from here on: each call to it stays open.
    vi.spyOn(getBackupQueue(), 'getJob').mockReturnValue(new Promise(() => undefined) as never);
    const { send } = await openSocket();
    for (let i = 0; i < 20; i += 1) await send(ids[i]!, big(i));
    const before = collect();
    for (let i = 20; i < 300; i += 1) await send(ids[i]!, big(i));
    expect(collect() - before).toBeLessThan(25);
    expect((await job(ids[299]!)).receivedResult!.length).toBeGreaterThan(800_000);
  }, 240_000);

  dbCase('is acknowledged although the queue does not answer', async () => {
    const id = await sentBackup();
    vi.spyOn(getBackupQueue(), 'getJob').mockReturnValue(new Promise(() => undefined) as never);
    expect(await deliver(id, completed('snap-1'))).toEqual([{ type: 'ack', commandId: id }]);
    expect((await job(id)).receivedResult).toBeTruthy();
  }, TIMEOUT);

  dbCase('keeps its job from being ended as interrupted when the agent restarts', async () => {
    const before = { startedAt: ago(60 * MINUTE), lastKeepaliveAt: ago(10 * MINUTE) };
    const finished = await sentBackup({ ...before, receivedResult: JSON.stringify(details('snap-1')), resultReceivedAt: ago(MINUTE) });
    const interrupted = await sentBackup(before);
    await agentRestarted();
    expect(await job(finished)).toMatchObject({ status: 'running' });
    expect(await job(interrupted)).toMatchObject({ status: 'failed' });
  }, TIMEOUT);

  dbCase('that nothing can read does not keep the others waiting', async () => {
    const late = await sentBackup({ receivedResult: JSON.stringify(details('snap-0')), resultReceivedAt: ago(25 * 60 * MINUTE) });
    const unreadable = await sentBackup({ receivedResult: '{"status":', resultReceivedAt: ago(10 * MINUTE), resultNextTryAt: ago(9 * MINUTE) });
    const good = await sentBackup();
    await deliver(good, completed('snap-1'));
    await getBackupQueue().drain();
    await getTestDb().update(backupJobs).set({ resultNextTryAt: ago(1000) }).where(eq(backupJobs.id, good));
    await reaperPass();
    expect(await queued(good)).toHaveLength(1);
    expect(await process_({ jobId: unreadable })).toEqual({ processed: false });
    expect(await job(late)).toMatchObject({ status: 'failed', receivedResult: null });
  }, TIMEOUT);

  dbCase('is dropped after a day also when its job ended before it, and the job keeps its end', async () => {
    const id = await sentBackup({ status: 'cancelled', completedAt: ago(26 * 60 * MINUTE), receivedResult: '{"status":', resultReceivedAt: ago(25 * 60 * MINUTE) });
    await reaperPass();
    expect(await job(id)).toMatchObject({ status: 'cancelled', receivedResult: null, errorLog: null });
  }, TIMEOUT);

  dbCase('ends the job with a reason when it could not be recorded for a day', async () => {
    const id = await sentBackup({ receivedResult: JSON.stringify(details('snap-1')), resultReceivedAt: ago(25 * 60 * MINUTE) });
    await reaperPass();
    expect(await queued(id)).toHaveLength(0);
    expect(await job(id)).toMatchObject({ status: 'failed', receivedResult: null, errorLog: expect.stringContaining('could not be recorded') });
  }, TIMEOUT);
});
