/**
 * A SQL Server / Hyper-V backup that a policy starts — on its schedule or by
 * "Run now" — is recorded however long it runs, against real Postgres and
 * Redis: the real worker dispatches it, the real agent websocket handlers
 * receive what the helper sends, the real reaper runs between the steps, and
 * the real result job records the end.
 *
 * The worker sends one command per database or machine, each under the id of
 * its own job: the first is the policy's job, the others get a child job.
 * Backups started by hand for one database are in
 * backupManualLongRun.integration.test.ts.
 *
 * Hours are played by moving the row's own clocks back.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { classifyBackupFailure } from '@breeze/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Frame = { id: string; type: string; payload: Record<string, unknown> };
const ws = vi.hoisted(() => ({ frames: [] as Frame[] }));

vi.mock('../../routes/agentWs', async (importOriginal) => {
  const send = vi.fn((_agentId: string, frame: Frame) => { ws.frames.push(frame); return true; });
  return {
    ...(await importOriginal<typeof import('../../routes/agentWs')>()),
    isAgentConnected: vi.fn(() => true),
    sendCommandToAgent: send,
    writeCommandToLocalSocket: (agentId: string, frame: Frame) => (send(agentId, frame) ? 'written' : 'not_connected'),
  };
});

import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  backupChains, backupJobs, backupSnapshots, configPolicyAssignments, configPolicyBackupSettings, configPolicyFeatureLinks, configurationPolicies,
  deviceCommands, devices, hypervVms, sqlInstances,
} from '../../db/schema';
import { findBackupBasePin } from '../../jobs/backupRetention';
import { resetSignalRecordingWindowForTests } from '../../jobs/backupSignalRecording';
import { __testOnly, getBackupQueue } from '../../jobs/backupWorker';
import { reapStaleBackupJobs } from '../../jobs/staleCommandReaper';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { BACKUP_BASE_LEASE_MS_DEFAULT } from '../../services/backupGcKnobs';
import {
  createManualBackupJobIfIdle, createScheduledBackupJobIfAbsent, loadActiveBackupSelections,
} from '../../services/backupJobCreation';
import { resetUnmatchedBackupProgressCache } from '../../services/backupProgress';
import { setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TIMEOUT = 60_000;
const LEASE = BACKUP_BASE_LEASE_MS_DEFAULT;
const fakeWs = { send: () => {} } as unknown as Parameters<ReturnType<typeof createAgentWsHandlers>['onMessage']>[1];
const inSystem = <T>(fn: () => Promise<T>): Promise<T> => runOutsideDbContext(() => withSystemDbAccessContext(fn));

type Mode = 'mssql' | 'hyperv';
const BACKUP_TYPE = { mssql: 'database', hyperv: 'application' } as const;

async function seed(mode: Mode) {
  const env = await setupTestEnvironment({ scope: 'organization' });
  const orgId = env.organization.id;
  const agentId = `agent-${randomUUID()}`;
  const [device] = await getTestDb().insert(devices).values({
    orgId, siteId: env.site.id, agentId, hostname: `host-${randomUUID().slice(0, 8)}`,
    osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0', status: 'online',
    lastSeenAt: new Date(), enrolledAt: new Date(),
    backupWriteProtocolVersion: 1, backupIntegrityProtocolVersion: 1, backupHypervCheckpointProtocolVersion: 1,
  }).returning({ id: devices.id });
  const deviceId = device!.id;
  const configId = randomUUID();
  await getTestDb().execute(sql`
    INSERT INTO backup_configs (id, org_id, name, type, provider, provider_config)
    VALUES (${configId}, ${orgId}, 'Primary', 'file', 'local', ${JSON.stringify({ path: '/backups' })}::jsonb)
  `);
  if (mode === 'mssql') {
    await getTestDb().insert(sqlInstances).values({ orgId, deviceId, instanceName: 'MSSQLSERVER', databases: ['AppDb', 'Second'] });
  } else {
    await getTestDb().insert(hypervVms).values(['AppDb', 'Second'].map((vmName) => ({
      orgId, deviceId, vmId: randomUUID(), vmName, state: 'Running',
    })));
  }
  return { env, orgId, agentId, deviceId, configId, mode };
}
type Fixture = Awaited<ReturnType<typeof seed>>;

/** A policy without a profile: its settings row says what to back up. */
async function addPolicyLink(fx: Fixture): Promise<string> {
  const [policy] = await getTestDb().insert(configurationPolicies).values({ orgId: fx.orgId, name: 'Backup', status: 'active' })
    .returning({ id: configurationPolicies.id });
  const [link] = await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'backup' })
    .returning({ id: configPolicyFeatureLinks.id });
  await getTestDb().insert(configPolicyBackupSettings).values({
    featureLinkId: link!.id, orgId: fx.orgId, backupMode: fx.mode, destinationConfigId: fx.configId,
    schedule: { frequency: 'daily', time: '05:00' },
  });
  await getTestDb().insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'device', targetId: fx.deviceId });
  return link!.id;
}

const sockets = new Map<string, ReturnType<typeof createAgentWsHandlers>>();

async function deliver(fx: Fixture, message: Record<string, unknown>) {
  let handlers = sockets.get(fx.agentId);
  if (!handlers) {
    handlers = createAgentWsHandlers(fx.agentId, {
      agentId: fx.agentId, siteId: fx.env.site.id, installIncarnation: 1, deviceId: fx.deviceId,
      orgId: fx.orgId, partnerId: fx.env.partner.id,
    });
    sockets.set(fx.agentId, handlers);
    await handlers.onOpen({}, fakeWs);
  }
  await handlers.onMessage({ data: JSON.stringify(message) } as MessageEvent, fakeWs);
}

const progress = (fx: Fixture, commandId: string, phase: string) =>
  deliver(fx, { type: 'backup_progress', commandId, progress: { phase, current: 0, total: 0 } });

/** Send a job to the device with the real worker; the device takes every part of it. */
async function dispatch(fx: Fixture, jobId: string, data: Record<string, unknown> = {}) {
  ws.frames = [];
  const out = await __testOnly.processDispatchBackup({
    type: 'dispatch-backup', jobId, configId: fx.configId, orgId: fx.orgId, deviceId: fx.deviceId, ...data,
  } as never);
  expect(out.dispatched).toBe(true);
  expect(ws.frames.map((f) => f.type)).toEqual([`${fx.mode}_backup`, `${fx.mode}_backup`]);
  const child = ws.frames.find((f) => f.id !== jobId)!;
  for (const id of [jobId, child.id]) {
    await deliver(fx, { type: 'command_result', commandId: id, status: 'completed', result: { queued: true } });
  }
  return { jobId, childId: child.id };
}

async function start(mode: Mode, type: 'scheduled' | 'manual' = 'scheduled') {
  const fx = await seed(mode);
  const [job] = await getTestDb().insert(backupJobs).values({
    orgId: fx.orgId, deviceId: fx.deviceId, configId: fx.configId, type, status: 'pending', backupMode: mode, modeTargets: {},
  }).returning({ id: backupJobs.id });
  return { fx, ...await dispatch(fx, job!.id) };
}

async function readJob(id: string) {
  const [job] = await getTestDb().select().from(backupJobs).where(eq(backupJobs.id, id));
  if (!job) throw new Error('no such job');
  return job;
}

async function elapse(ids: string[], ms: number) {
  const by = sql`${ms} * interval '1 millisecond'`;
  for (const id of ids) {
    await getTestDb().execute(sql`
      UPDATE backup_jobs SET created_at = created_at - ${by}, updated_at = updated_at - ${by}, started_at = started_at - ${by},
        last_keepalive_at = last_keepalive_at - ${by}, last_progress_at = last_progress_at - ${by},
        publish_lease_expires_at = publish_lease_expires_at - ${by}
      WHERE id = ${id}
    `);
  }
}

/** Hours in the device's queue: it reports `queued` for every job, and the reaper passes. */
async function waitInQueue(fx: Fixture, ids: string[], total: number, step = 5 * HOUR) {
  for (let left = total; left > 0; left -= step) {
    const all = await getTestDb().select({ id: backupJobs.id }).from(backupJobs).where(eq(backupJobs.deviceId, fx.deviceId));
    await elapse(all.map((j) => j.id), Math.min(step, left));
    for (const id of ids) await progress(fx, id, 'queued');
    await reap();
  }
}

const stopsFor = async (jobId: string) =>
  (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.type, 'backup_stop')))
    .filter((c) => (c.payload as { jobId?: string }).jobId === jobId);

const reap = () => withSystemDbAccessContext(() => reapStaleBackupJobs());

/** The helper's answer, through the socket and the result job it queues. */
async function finish(fx: Fixture, jobId: string, database: string) {
  const snapshotId = `snap-${randomUUID()}`;
  await getBackupQueue().drain();
  await deliver(fx, {
    type: 'command_result', commandId: jobId, status: 'completed',
    result: {
      snapshotId, filesBackedUp: 1, bytesBackedUp: 4096, backupType: BACKUP_TYPE[fx.mode],
      metadata: fx.mode === 'mssql' ? {
        backupKind: 'mssql_database', instance: 'MSSQLSERVER', database, backupSubtype: 'full',
        backupFileName: `${database}.bak`, firstLsn: '100', lastLsn: '200', databaseBackupLsn: '100',
        storagePrefix: `snapshots/${snapshotId}`,
      } : { backupKind: 'hyperv_export', vmName: database, storagePrefix: `snapshots/${snapshotId}` },
      snapshot: {
        id: snapshotId, timestamp: new Date().toISOString(), size: 4096,
        files: [{ sourcePath: database, backupPath: `snapshots/${snapshotId}/files/${database}`, size: 4096 }],
      },
    },
  });
  await vi.waitFor(async () => { // queued after the commit
    const queued = (await getBackupQueue().getJobs(['waiting', 'delayed', 'prioritized']))
      .filter((q) => (q.data as { jobId?: string }).jobId === jobId);
    expect(queued).toHaveLength(1);
  });
  await __testOnly.recordStoredResult(jobId);
  return snapshotId;
}

async function expectRecorded(jobId: string, snapshotId: string) {
  const job = await readJob(jobId);
  expect(job.status, job.errorLog ?? '').toBe('completed');
  expect(job.publishLeaseExpiresAt).toBeNull();
  const snapshots = await getTestDb().select().from(backupSnapshots).where(eq(backupSnapshots.jobId, jobId));
  expect(snapshots.map((s) => s.snapshotId)).toEqual([snapshotId]);
}

afterEach(async () => {
  for (const handlers of sockets.values()) await handlers.onClose({}, fakeWs);
  sockets.clear();
});

beforeEach(() => {
  resetSignalRecordingWindowForTests(0);
  resetUnmatchedBackupProgressCache();
});

afterEach(() => vi.unstubAllEnvs());

describe.each(['mssql', 'hyperv'] as const)('a %s backup of a policy', (mode) => {
  runDb.each(['scheduled', 'manual'] as const)('(%s) completes after three hours, and so does the one that waited for it', async (type) => {
    const { fx, jobId, childId } = await start(mode, type);
    for (const id of [jobId, childId]) {
      const job = await readJob(id);
      expect(job.backupType).toBe(BACKUP_TYPE[mode]);
      // The whole lease, not only the day a backup may run.
      expect(job.publishLeaseExpiresAt!.getTime()).toBeGreaterThan(Date.now() + LEASE - MINUTE);
      expect(job.publishLeaseExpiresAt!.getTime()).toBeLessThanOrEqual(Date.now() + LEASE);
      // Both wait in the device's queue: no start time yet.
      expect(job).toMatchObject({ status: 'pending', startedAt: null });
      // No base, so the lease holds back no cleanup.
      expect(job.baseSnapshotId).toBeNull();
    }

    await progress(fx, jobId, 'starting');
    for (let at = 0; at < 3 * HOUR; at += 10 * MINUTE) {
      await elapse([jobId, childId], 10 * MINUTE);
      await reap();
      await progress(fx, jobId, 'executing');
      await progress(fx, childId, 'queued');
    }
    await expectRecorded(jobId, await finish(fx, jobId, 'AppDb'));

    await progress(fx, childId, 'starting');
    for (let at = 0; at < 3 * HOUR; at += 10 * MINUTE) {
      await elapse([childId], 10 * MINUTE);
      await reap();
      await progress(fx, childId, 'executing');
    }
    await expectRecorded(childId, await finish(fx, childId, 'Second'));

    const chains = await getTestDb().select().from(backupChains).where(eq(backupChains.deviceId, fx.deviceId));
    expect(chains).toHaveLength(mode === 'mssql' ? 2 : 0);
    const stops = await getTestDb().select().from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, fx.deviceId), eq(deviceCommands.type, 'backup_stop')));
    expect(stops).toHaveLength(0);
  }, TIMEOUT);

  runDb('is ended by silence, holds back no cleanup then, and its late success is recorded', async () => {
    const { fx, jobId, childId } = await start(mode);
    const kept = await finish(fx, jobId, 'AppDb');
    await progress(fx, childId, 'starting');
    await elapse([childId], 16 * MINUTE);
    await reap();
    const silent = await readJob(childId);
    expect(silent.status).toBe('failed');
    expect(silent.errorLog).toContain('no agent signal since');
    expect(silent.publishLeaseExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    const pin = await inSystem(() => findBackupBasePin(kept, silent.storageIdentity!, new Date(Date.now() - HOUR)));
    expect(pin).toBeUndefined();
    await expectRecorded(childId, await finish(fx, childId, 'Second'));
  }, TIMEOUT);

  runDb('ends after 24 hours when the helper reports "executing" for ever', async () => {
    const { fx, jobId } = await start(mode);
    await progress(fx, jobId, 'starting');
    await elapse([jobId], 24 * HOUR + MINUTE);
    await progress(fx, jobId, 'executing');
    await reap();
    expect((await readJob(jobId)).errorLog).toContain('no completion after 24h');
    expect(await stopsFor(jobId)).toHaveLength(1);
  }, TIMEOUT);

  runDb('of a daily policy waits four days for a busy device; the later runs are skipped, and it is recorded', async () => {
    const { fx, jobId, childId } = await start(mode);
    const tick = (day: number) => inSystem(() => createScheduledBackupJobIfAbsent({
      orgId: fx.orgId, deviceId: fx.deviceId, configId: fx.configId, featureLinkId: null, backupMode: mode, modeTargets: {},
      occurrenceKey: `day-${day}`, createdAt: new Date(), dedupeWindowMinutes: 5, helperQueues: true,
    }));
    for (let day = 1; day <= 4; day++) {
      await waitInQueue(fx, [jobId, childId], 24 * HOUR);
      for (const id of [jobId, childId]) {
        const job = await readJob(id);
        expect(job.status, `day ${day}: ${job.errorLog}`).toBe('pending');
      }
      const next = await tick(day);
      expect(next).toMatchObject({ created: false, job: { status: 'cancelled' }, skippedFor: { id: jobId } });
    }
    for (const [id, database] of [[jobId, 'AppDb'], [childId, 'Second']] as const) {
      await progress(fx, id, 'starting');
      await elapse([id], 20 * HOUR);
      await progress(fx, id, 'executing');
      await reap();
      await expectRecorded(id, await finish(fx, id, database));
    }
    // A day later the policy runs again.
    const rows = await getTestDb().select({ id: backupJobs.id }).from(backupJobs).where(eq(backupJobs.deviceId, fx.deviceId));
    await elapse(rows.map((row) => row.id), 24 * HOUR);
    expect((await tick(5))?.created).toBe(true);
  }, TIMEOUT);

  runDb('caught up 19 hours after its schedule waits like any other', async () => {
    const fx = await seed(mode);
    const featureLinkId = await addPolicyLink(fx);
    const [job] = await getTestDb().insert(backupJobs).values({
      orgId: fx.orgId, deviceId: fx.deviceId, configId: fx.configId, featureLinkId, type: 'scheduled', status: 'pending', backupMode: mode,
      modeTargets: {}, createdAt: new Date(Date.now() - 19 * HOUR), catchUpUntil: new Date(Date.now() + HOUR),
    }).returning({ id: backupJobs.id });
    const { jobId } = await dispatch(fx, job!.id, { catchUpDispatch: true });
    for (const hours of [12, 18]) {
      await waitInQueue(fx, [jobId], hours * HOUR);
      const waiting = await readJob(jobId);
      expect(waiting.status, waiting.errorLog ?? '').toBe('pending');
    }
    await progress(fx, jobId, 'starting');
    await expectRecorded(jobId, await finish(fx, jobId, 'AppDb'));
  }, TIMEOUT);

  runDb('ends when its lease runs out before it could start, and the device is told', async () => {
    const { fx, jobId } = await start(mode);
    await waitInQueue(fx, [jobId], LEASE - HOUR, 24 * HOUR);
    expect((await readJob(jobId)).status).toBe('pending');
    expect(await stopsFor(jobId)).toHaveLength(0);
    await waitInQueue(fx, [jobId], HOUR + MINUTE);
    const job = await readJob(jobId);
    expect(job.status).toBe('failed');
    expect(job.errorLog).toContain('Backup timed out: it was still waiting to start when the time for its result ran out (limit 168h)');
    expect(classifyBackupFailure(job)).toBe('timeout');
    expect(await stopsFor(jobId)).toHaveLength(1);
  }, TIMEOUT);

  // The worker stamps these jobs like one backed up by hand, and without a
  // profile they carry no mode either: they must still count as the run.
  runDb('of a policy without a profile, started by "Run now", still holds back the next run', async () => {
    const fx = await seed(mode);
    const featureLinkId = await addPolicyLink(fx);
    const selection = { deviceId: fx.deviceId, configId: fx.configId, featureLinkId };
    const runNow = () => inSystem(() => createManualBackupJobIfIdle({ ...selection, orgId: fx.orgId, helperQueues: true }));
    const first = await runNow();
    expect(first?.created).toBe(true);
    const { jobId } = await dispatch(fx, first!.job.id);
    await progress(fx, jobId, 'starting');
    // Only this job can answer.
    await getTestDb().update(backupJobs).set({ status: 'completed' })
      .where(and(eq(backupJobs.deviceId, fx.deviceId), sql`${backupJobs.id} <> ${jobId}`));

    expect(await inSystem(async () => (await loadActiveBackupSelections(fx.orgId))(selection, true))).toBe(true);
    const again = await runNow();
    expect(again).toMatchObject({ created: false, job: { id: jobId } });
    const nightly = await inSystem(() => createScheduledBackupJobIfAbsent({
      ...selection, orgId: fx.orgId, occurrenceKey: 'occ-1', createdAt: new Date(Date.now() + HOUR), dedupeWindowMinutes: 5,
      helperQueues: true,
    }));
    expect(nightly?.skippedFor?.id).toBe(jobId);
  }, TIMEOUT);
});

// The limit does not depend on the kind of backup.
describe.each(['file', 'system_image', 'database', 'application'] as const)('a %s job that only reports "queued"', (backupType) => {
  async function waitingJob(values: Partial<typeof backupJobs.$inferInsert>) {
    const fx = await seed('mssql');
    const [job] = await getTestDb().insert(backupJobs).values({
      orgId: fx.orgId, deviceId: fx.deviceId, configId: fx.configId, type: 'scheduled', status: 'pending', backupType,
      lastKeepaliveAt: new Date(), ...values,
    }).returning({ id: backupJobs.id });
    return { fx, id: job!.id };
  }
  const ago = (ms: number) => new Date(Date.now() - ms);

  runDb('waits 30 hours and then runs', async () => {
    const { fx, id } = await waitingJob({ publishLeaseExpiresAt: new Date(Date.now() + LEASE) });
    await waitInQueue(fx, [id], 30 * HOUR);
    const job = await readJob(id);
    expect(job.status, job.errorLog ?? '').toBe('pending');
    await progress(fx, id, 'starting');
    expect((await readJob(id)).status).toBe('running');
  }, TIMEOUT);

  runDb('is held to its lease, whenever it was created', async () => {
    const live = await waitingJob({ createdAt: ago(LEASE + 24 * HOUR), publishLeaseExpiresAt: new Date(Date.now() + MINUTE) });
    const over = await waitingJob({ createdAt: ago(2 * HOUR), publishLeaseExpiresAt: ago(1000) });
    await reap();
    expect((await readJob(live.id)).status).toBe('pending');
    expect((await readJob(over.id)).errorLog).toContain('when the time for its result ran out');
    expect(await stopsFor(over.id)).toHaveLength(1);
  }, TIMEOUT);

  runDb('without a lease is held to the same length from its creation, and the setting changes it', async () => {
    const { id } = await waitingJob({ createdAt: ago(49 * HOUR) });
    await reap();
    expect((await readJob(id)).status).toBe('pending');
    vi.stubEnv('BACKUP_BASE_LEASE_MS', String(48 * HOUR));
    await reap();
    const job = await readJob(id);
    expect(job.status).toBe('failed');
    expect(job.errorLog).toContain('ran out (limit 48h)');
  }, TIMEOUT);

  runDb('that goes silent still ends by the dispatch limit', async () => {
    const { id } = await waitingJob({
      createdAt: ago(2 * HOUR), lastKeepaliveAt: ago(16 * MINUTE), publishLeaseExpiresAt: new Date(Date.now() + LEASE),
    });
    await reap();
    expect((await readJob(id)).errorLog).toContain('Backup dispatch never completed');
  }, TIMEOUT);
});
