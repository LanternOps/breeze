import './setup';
import { createHash, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, expect, it, vi } from 'vitest';
import { withSystemDbAccessContext } from '../../db';
import {
  backupConfigs, backupJobs, backupSeedSeries, backupSnapshotAttestations, backupSnapshots, devices,
} from '../../db/schema';
import {
  createManualBackupJobIfIdle, createScheduledBackupJobIfAbsent, createSeedContinuation, seedCatchUpDue,
} from '../../services/backupJobCreation';
import { __testOnly } from '../../jobs/backupWorker';
import { recordDispatchedExpectation } from '../../services/agentWorkExpectation';
import { getTestDb } from './setup';
import { seedBackupJob, seedWriteTenant, WRITE_IDENTITY, type WriteTenant } from './backupWriteFixtures';

// Exercise the worker through command preparation, including its real selection
// lock, base pin and job stamp. Stop at storage session issuance and Redis.
vi.mock('../../services/agentWorkExpectation', () => ({recordDispatchedExpectation: vi.fn()}));
vi.mock('../../services/backupStorageWriteDelivery', () => ({
  brokerWorkerBackupPayload: async ({payload}: {payload: unknown}) => ({mode: 'brokered', reason: 'ok', payload}),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

const digest = 'a'.repeat(64);
const fileSelection = {backupMode: 'file' as const, modeTargets: {paths: ['data']}};

async function fixture(capability: number | null, withBase: boolean) {
  const db = getTestDb();
  const t = await seedWriteTenant({jobStatus: 'pending'});
  const {orgId, deviceId, configId} = t;
  await db.update(devices).set({backupIntegrityProtocolVersion: 1, backupSeedProtocolVersion: capability})
    .where(eq(devices.id, deviceId));
  await db.update(backupJobs).set(fileSelection).where(eq(backupJobs.id, t.jobId));
  if (!withBase) return {...t, base: null};
  const jobId = await seedBackupJob(orgId, configId, deviceId, 'completed');
  await db.update(backupJobs).set({...fileSelection, completedAt: new Date(Date.now() - 60_000)})
    .where(eq(backupJobs.id, jobId));
  const snapshotId = randomUUID();
  const [base] = await db.insert(backupSnapshots).values({
    orgId, deviceId, configId, jobId, snapshotId, storageIdentity: WRITE_IDENTITY, backupType: 'file',
  }).returning();
  const statement = JSON.stringify({v: 1, snapshotId});
  await db.insert(backupSnapshotAttestations).values({
    orgId, deviceId, jobId, snapshotDbId: base!.id, providerSnapshotId: snapshotId, storageIdentity: WRITE_IDENTITY,
    keyLayout: 'legacy_flat', verificationMode: 'server_fetched', acceptedVia: 'agent_result', resultReceivedAt: new Date(),
    formatVersion: 1, statement, statementSha256: createHash('sha256').update(statement).digest('hex'),
    manifestKey: `snapshots/${snapshotId}/manifest.json`, manifestSha256: digest, manifestSize: 20, status: 'pending',
  });
  await db.update(backupSnapshotAttestations).set({status: 'verified', verifiedAt: new Date()})
    .where(eq(backupSnapshotAttestations.snapshotDbId, base!.id));
  return {...t, base: base!};
}

async function dispatch({jobId, configId, deviceId, orgId}: WriteTenant, enabled?: boolean) {
  const db = getTestDb();
  const [config] = await db.select().from(backupConfigs).where(eq(backupConfigs.id, configId));
  const result = await withSystemDbAccessContext(() => __testOnly.prepareBackupDispatchTargets(
    {type: 'dispatch-backup', jobId, configId, orgId, deviceId}, config!, 1, null, enabled,
  ));
  expect(result.status).toBe('ok');
  if (result.status !== 'ok') throw new Error('Dispatch did not produce a command');
  expect(recordDispatchedExpectation).toHaveBeenCalledWith('backup', deviceId, jobId);
  const payload = result.prepared[0]!.command.payload as {
    baseSnapshotId: string; seed?: {layoutFingerprint: string; filterFingerprint: string};
  };
  const [job] = await db.select().from(backupJobs).where(eq(backupJobs.id, jobId));
  const series = await db.select().from(backupSeedSeries).where(eq(backupSeedSeries.deviceId, deviceId));
  return {payload, job, series};
}

const auto = {autoSlice: true, seriesId: null, sliceKind: 'reconcile', ordinal: 1, baseEpoch: 0,
  sliceMaxSeconds: 28800, baseManifestSha256: digest};
const ordinary = {seedOrdinal: null, seedSeriesId: null, seedSliceKind: null, seedBaseEpoch: null, seedResult: null};

for (const flag of ['on', 'off']) for (const base of [true, false]) {
  it.each([null, 0, 1, 2, 3])(`dispatches with flag ${flag}, verified base ${base}, capability %s`, async capability => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', flag);
    const t = await fixture(capability, base);
    const {payload, job, series} = await dispatch(t, true);
    expect(payload.baseSnapshotId).toBe(t.base?.snapshotId ?? '');
    expect(job?.baseSnapshotId).toBe(t.base?.snapshotId ?? null);
    if (flag === 'on' && capability === 2 && t.base) {
      expect(payload.seed).toMatchObject({...auto, baseSnapshotId: t.base.snapshotId});
      expect(job).toMatchObject({seedOrdinal: 1, seedSliceKind: 'reconcile', seedBaseEpoch: 0, seedSeriesId: null,
        seedResult: {dispatch: {autoSlice: true, orgId: t.orgId, baseSnapshotDbId: t.base.id, baseManifestSha256: digest}}});
      expect(series).toHaveLength(0);
    } else if (flag === 'on' && !base && (capability === 1 || capability === 2)) {
      expect(series).toMatchObject([{phase: 'inventorying', epoch: 0, baseSnapshotDbId: null}]);
      expect(payload.seed).toMatchObject({seriesId: series[0]!.id, sliceKind: 'seed', ordinal: 1, sliceMaxSeconds: 3600});
      expect(payload.seed).not.toHaveProperty('autoSlice');
      expect(job).toMatchObject({seedOrdinal: 1, seedSeriesId: series[0]!.id, seedSliceKind: 'seed'});
    } else {
      expect(payload.seed).toBeUndefined();
      expect(job).toMatchObject(ordinary);
      expect(series).toHaveLength(0);
    }
  });
}

it('leaves automatic slicing off by default', async () => {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
  const t = await fixture(2, true);
  const {payload, job} = await dispatch(t);
  expect(payload.seed).toBeUndefined();
  expect(job).toMatchObject({...ordinary, baseSnapshotId: t.base!.snapshotId});
});

async function retry() {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
  const db = getTestDb();
  const t = await fixture(2, true);
  const {orgId, configId, deviceId} = t;
  const {payload} = await dispatch(t, true);
  const {layoutFingerprint, filterFingerprint} = payload.seed!;
  const [series] = await db.insert(backupSeedSeries).values({
    orgId, configId, deviceId, backupMode: 'file', storageIdentity: WRITE_IDENTITY, phase: 'reconciling',
    baseSnapshotDbId: t.base!.id, layoutFingerprint, filterFingerprint,
  }).returning();
  await db.update(backupJobs).set({status: 'failed', completedAt: new Date()}).where(eq(backupJobs.id, t.jobId));
  const jobId = await seedBackupJob(orgId, configId, deviceId, 'pending');
  await db.update(backupJobs).set({...fileSelection, seedSeriesId: series!.id}).where(eq(backupJobs.id, jobId));
  return {...t, jobId, seriesId: series!.id};
}

it.each([false, true])('retries from the protected complete snapshot (expired %s)', async expired => {
  const t = await retry();
  if (expired) await getTestDb().update(backupSnapshots).set({expiresAt: new Date(Date.now() - 60_000)})
    .where(eq(backupSnapshots.id, t.base!.id));
  const {payload, job, series} = await dispatch(t, true);
  expect(payload.seed).toMatchObject({...auto, baseSnapshotId: t.base!.snapshotId});
  expect(job).toMatchObject({seedSeriesId: t.seriesId, seedResult: {dispatch: {retrySeriesId: t.seriesId}}});
  expect(series).toMatchObject([{id: t.seriesId, closedAt: null, epoch: 0, baseSnapshotDbId: t.base!.id}]);
});

it.each(['server switch', 'organization flag', 'helper downgrade'])('sends an ordinary incremental after %s changes', async change => {
  const t = await retry();
  if (change === 'organization flag') vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'off');
  if (change === 'helper downgrade') await getTestDb().update(devices).set({backupSeedProtocolVersion: 1})
    .where(eq(devices.id, t.deviceId));
  const {payload, job, series} = await dispatch(t, change !== 'server switch');
  expect(payload.seed).toBeUndefined();
  expect(job).toMatchObject({...ordinary, baseSnapshotId: t.base!.snapshotId, status: 'pending'});
  expect(series).toMatchObject([{id: t.seriesId, closedAt: null, epoch: 0, baseSnapshotDbId: t.base!.id}]);
});

it.each([['off', 1, 'seeding_disabled'], ['on', 0, 'helper_downgraded']] as const)(
  'cancels a first backup closed before dispatch (%s)', async (flag, capability, reason) => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', flag);
    const {orgId, configId, deviceId, jobId} = await fixture(capability, false);
    const db = getTestDb();
    const [closed] = await db.insert(backupSeedSeries).values({
      orgId, configId, deviceId, backupMode: 'file', storageIdentity: WRITE_IDENTITY, phase: 'superseded',
      layoutFingerprint: digest, filterFingerprint: digest, closedAt: new Date(),
    }).returning();
    await db.update(backupJobs).set({seedSeriesId: closed!.id}).where(eq(backupJobs.id, jobId));
    const [config] = await db.select().from(backupConfigs).where(eq(backupConfigs.id, configId));
    await withSystemDbAccessContext(() => __testOnly.prepareBackupDispatchTargets(
      {type: 'dispatch-backup', jobId, configId, orgId, deviceId}, config!, 1, null,
    ));
    expect(await db.select().from(backupJobs).where(eq(backupJobs.id, jobId)))
      .toMatchObject([{status: 'cancelled', errorLog: reason}]);
  },
);

it.each([false, true])('allows ordinary starts after a stall only for a series with a complete origin (%s)', async later => {
  const t = await retry();
  const db = getTestDb();
  const {orgId, configId, deviceId, jobId, seriesId} = t;
  const key = {orgId, configId, deviceId, featureLinkId: null, ...fileSelection};
  await db.update(backupJobs).set({status: 'checkpointed', seedOrdinal: 1, baseSnapshotId: later ? t.base!.snapshotId : null})
    .where(eq(backupJobs.id, jobId));
  await db.update(backupSeedSeries).set({epoch: 1, nextOrdinal: 2, hold: 'stalled', holdReason: 'not_converging'})
    .where(eq(backupSeedSeries.id, seriesId));
  const createdAt = new Date(Date.now() + 86_400_000);
  const scheduled = await withSystemDbAccessContext(() => createScheduledBackupJobIfAbsent({
    ...key, createdAt, occurrenceKey: randomUUID(),
  }));
  if (later) {
    expect(scheduled).toMatchObject({created: true, job: {seedSeriesId: null}});
    const id = scheduled!.job.id;
    await db.update(backupJobs).set({catchUpUntil: new Date(+createdAt + 3600000)}).where(eq(backupJobs.id, id));
    expect(await withSystemDbAccessContext(() => seedCatchUpDue({...key, jobId: id}))).toBe(true);
    await db.update(backupJobs).set({status: 'cancelled'}).where(eq(backupJobs.id, id));
  } else expect(scheduled).toBeNull();
  expect(await withSystemDbAccessContext(() => createSeedContinuation({
    ...key, id: seriesId, backupVersion: null,
  }, createdAt, async () => {}))).toBeNull();
  const manual = await withSystemDbAccessContext(() => createManualBackupJobIfIdle({...key, createdAt, reportSeedNotDue: true}));
  expect(manual).toMatchObject(later ? {created: true, job: {seedSeriesId: null}} : {created: false, reason: 'seed_not_due'});
});
