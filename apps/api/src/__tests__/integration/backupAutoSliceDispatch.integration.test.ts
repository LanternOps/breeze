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
import { seedBackupJob, seedWriteTenant, WRITE_DESTINATION, WRITE_IDENTITY, type WriteTenant } from './backupWriteFixtures';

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

async function dispatch({jobId, configId, deviceId, orgId}: WriteTenant, later: string | undefined = 'on') {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_LATER', later);
  const db = getTestDb();
  const [config] = await db.select().from(backupConfigs).where(eq(backupConfigs.id, configId));
  const result = await withSystemDbAccessContext(() => __testOnly.prepareBackupDispatchTargets(
    {type: 'dispatch-backup', jobId, configId, orgId, deviceId}, config!, 1, null,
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
    const {payload, job, series} = await dispatch(t);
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

it.each(['', 'off', 'yes', 'canary'])('leaves later backups in one piece for the setting %p', async later => {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
  const t = await fixture(2, true);
  const {payload, job} = await dispatch(t, later);
  expect(payload.seed).toBeUndefined();
  expect(job).toMatchObject({...ordinary, baseSnapshotId: t.base!.snapshotId});
});

async function retry() {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
  const db = getTestDb();
  const t = await fixture(2, true);
  const {orgId, configId, deviceId} = t;
  const {payload} = await dispatch(t);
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
  const {payload, job, series} = await dispatch(t);
  expect(payload.seed).toMatchObject({...auto, baseSnapshotId: t.base!.snapshotId});
  expect(job).toMatchObject({seedSeriesId: t.seriesId, seedResult: {dispatch: {retrySeriesId: t.seriesId}}});
  expect(series).toMatchObject([{id: t.seriesId, closedAt: null, epoch: 0, baseSnapshotDbId: t.base!.id}]);
});

it.each(['server switch', 'organization flag', 'helper downgrade'])('sends an ordinary incremental after %s changes', async change => {
  const t = await retry();
  if (change === 'organization flag') vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'off');
  if (change === 'helper downgrade') await getTestDb().update(devices).set({backupSeedProtocolVersion: 1})
    .where(eq(devices.id, t.deviceId));
  const {payload, job, series} = await dispatch(t, change === 'server switch' ? 'off' : 'on');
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

it.each([0, 1])('reuses the protected complete base after adding a folder at epoch %i', async epoch => {
  const t = await retry();
  const {orgId, deviceId, configId, seriesId} = t;
  const db = getTestDb();
  await db.update(backupSnapshots).set({expiresAt: new Date(0)}).where(eq(backupSnapshots.id, t.base!.id));
  const [origin] = await db.insert(backupJobs).values({...fileSelection, orgId, deviceId, configId, seedSeriesId: seriesId,
    seedOrdinal: 1, status: 'checkpointed', storageIdentity: WRITE_IDENTITY, baseSnapshotId: t.base!.snapshotId}).returning();
  const [part] = await db.insert(backupSnapshots).values({orgId, deviceId, configId, jobId: origin!.id,
    snapshotId: randomUUID(), storageIdentity: WRITE_IDENTITY, coverageKind: 'seed_checkpoint', seedOrdinal: 1,
    seedSeriesId: seriesId, ...(epoch ? {seedPromotedAt: new Date()} : {seedDroppedAt: new Date()})}).returning();
  await db.update(backupSeedSeries).set({epoch, nextOrdinal: epoch + 1, baseSnapshotDbId: epoch ? part!.id : t.base!.id})
    .where(eq(backupSeedSeries.id, seriesId));
  await db.update(backupJobs).set({modeTargets: {paths: ['data', 'additional']}}).where(eq(backupJobs.id, t.jobId));
  const {payload, series} = await dispatch(t);
  expect(payload.seed).toMatchObject({...auto, baseSnapshotId: t.base!.snapshotId});
  expect(series.find(s => s.id === seriesId)?.closedAt).toBeInstanceOf(Date);
  expect(series.some(s => s.phase === 'inventorying')).toBe(false);
});

it('uses ordinary full dispatch when the new bucket has no compatible base', async () => {
  const t = await retry();
  await getTestDb().update(backupConfigs).set({providerConfig: {...WRITE_DESTINATION, bucket: 'replacement'}})
    .where(eq(backupConfigs.id, t.configId));
  const {payload, job, series} = await dispatch(t);
  expect(payload.seed).toBeUndefined();
  expect(payload.baseSnapshotId).toBe('');
  expect(job).toMatchObject({...ordinary, baseSnapshotId: null});
  expect(series).toMatchObject([{id: t.seriesId, phase: 'superseded', closedAt: expect.any(Date)}]);
});

it.each(['backoff', 'pending', 'skipped', 'first backup'])('checks a manual start during %s', async state => {
  const t = await retry();
  const db = getTestDb();
  const {orgId, configId, deviceId, seriesId} = t;
  const key = {orgId, configId, deviceId, featureLinkId: null, ...fileSelection};
  await db.update(backupJobs).set({status: 'completed'}).where(eq(backupJobs.id, t.jobId));
  await db.update(backupSeedSeries).set({
    ...(state === 'first backup' ? {phase: 'inventorying', baseSnapshotDbId: null} : {}),
    ...(state === 'pending' ? {pendingSnapshotDbId: t.base!.id, pendingSince: new Date()}
      : {nextEligibleAt: new Date(Date.now() + (state === 'skipped' ? 86400_000 : 900_000))}),
  }).where(eq(backupSeedSeries.id, seriesId));
  const start = () => withSystemDbAccessContext(() => createManualBackupJobIfIdle({...key, reportSeedNotDue: true}));
  const manual = await start();
  if (state === 'first backup') {
    expect(manual).toMatchObject({created: false, reason: 'seed_not_due'});
    return;
  }
  expect(manual).toMatchObject({created: true, job: {seedSeriesId: null}});
  const jobId = manual!.job!.id;
  expect(await start()).toMatchObject({created: false, job: {id: jobId}});
  expect((await dispatch({...t, jobId})).payload.seed).toBeUndefined();
});

it.each([true, false])('keeps an inactive assignment open and handles its removal (later %s)', async later => {
  const {configurationPolicies, configPolicyAssignments, configPolicyFeatureLinks, configPolicyBackupSettings} =
    await import('../../db/schema');
  const db = getTestDb();
  const t = await retry();
  const {orgId, configId, deviceId, seriesId} = t;
  const [policy] = await db.insert(configurationPolicies).values({orgId, name: 'Daily', status: 'inactive'}).returning();
  const [link] = await db.insert(configPolicyFeatureLinks).values({
    configPolicyId: policy!.id, featureType: 'backup',
  }).returning();
  await db.insert(configPolicyBackupSettings).values({orgId, featureLinkId: link!.id, destinationConfigId: configId,
    schedule: {frequency: 'daily', time: '01:00'}, targets: {paths: ['data']}});
  await db.insert(configPolicyAssignments).values({configPolicyId: policy!.id, level: 'device', targetId: deviceId});
  await db.update(backupSeedSeries).set({featureLinkId: link!.id, backupMode: null,
    ...(later ? {} : {phase: 'seeding', baseSnapshotDbId: null})}).where(eq(backupSeedSeries.id, seriesId));
  const tick = async () => {
    expect(await withSystemDbAccessContext(() => createSeedContinuation({
      orgId, configId, deviceId, id: seriesId, backupVersion: null, featureLinkId: link!.id, backupMode: null,
    }, new Date(), async () => {}))).toBeNull();
    return (await db.select().from(backupSeedSeries).where(eq(backupSeedSeries.id, seriesId)))[0]!;
  };
  expect((await tick()).closedAt).toBeNull();
  await db.delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, policy!.id));
  expect((await tick()).closeReason).toBe(later ? 'policy_changed' : null);
});

it.each(['stalled', 'attempts used up', 'manual during backoff', 'helper downgrade', 'no seed support',
  'organization off', 'switch off', 'epoch zero', 'closed', 'other policy', 'other mode', 'other bucket', 'other parent', 'first backup'])(
  'checks the expired complete parent for an ordinary run (%s)', async state => {
    const db = getTestDb();
    const t = await retry();
    const {orgId, deviceId, configId, seriesId, jobId} = t;
    const base = t.base!;
    await db.update(backupSnapshots).set({expiresAt: new Date(0)}).where(eq(backupSnapshots.id, base.id));
    const [origin] = await db.insert(backupJobs).values({
      ...fileSelection, orgId, deviceId, configId, seedSeriesId: seriesId, seedOrdinal: 1,
      status: 'checkpointed', storageIdentity: WRITE_IDENTITY,
      baseSnapshotId: state === 'first backup' ? null : state === 'other parent' ? randomUUID() : base.snapshotId,
    }).returning();
    const [part] = await db.insert(backupSnapshots).values({
      orgId, deviceId, configId, jobId: origin!.id, snapshotId: randomUUID(), storageIdentity: WRITE_IDENTITY,
      coverageKind: 'seed_checkpoint', seedOrdinal: 1, seedSeriesId: seriesId, seedPromotedAt: new Date(),
    }).returning();
    await db.update(backupSeedSeries).set({
      epoch: 1, nextOrdinal: 2, baseSnapshotDbId: part!.id,
      hold: state === 'stalled' ? 'stalled' : null,
      reconcileAttempts: state === 'attempts used up' ? 3 : 0,
      nextEligibleAt: state === 'manual during backoff' ? new Date(Date.now() + 900_000) : null,
      ...(state === 'closed' ? {closedAt: new Date(), phase: 'superseded'} : {}),
      ...(state === 'other mode' ? {backupMode: null} : {}),
      ...(state === 'other bucket' ? {storageIdentity: 's3::::other'} : {}),
    }).where(eq(backupSeedSeries.id, seriesId));
    if (state === 'epoch zero') {
      await db.update(backupSeedSeries).set({epoch: 0, nextOrdinal: 1, baseSnapshotDbId: base.id})
        .where(eq(backupSeedSeries.id, seriesId));
      await db.update(backupSnapshots).set({seedPromotedAt: null, seedDroppedAt: new Date()})
        .where(eq(backupSnapshots.id, part!.id));
    }
    if (state === 'other policy') {
      const {configurationPolicies, configPolicyFeatureLinks} = await import('../../db/schema');
      const [policy] = await db.insert(configurationPolicies).values({orgId, name: 'Other'}).returning();
      const [link] = await db.insert(configPolicyFeatureLinks).values({
        configPolicyId: policy!.id, featureType: 'backup',
      }).returning();
      await db.update(backupSeedSeries).set({featureLinkId: link!.id}).where(eq(backupSeedSeries.id, seriesId));
      await db.update(backupJobs).set({featureLinkId: link!.id}).where(eq(backupJobs.id, origin!.id));
    }
    await db.update(backupJobs).set({
      type: state === 'manual during backoff' ? 'manual' : 'scheduled',
      seedSeriesId: state === 'attempts used up' ? seriesId : null,
    }).where(eq(backupJobs.id, jobId));
    if (state === 'organization off') vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'off');
    if (state === 'helper downgrade' || state === 'no seed support') {
      await db.update(devices).set({backupSeedProtocolVersion: state === 'helper downgrade' ? 1 : 0})
        .where(eq(devices.id, deviceId));
    }
    const {payload, job} = await dispatch(t, state === 'switch off' ? 'off' : 'on');
    const eligible = !['closed', 'other policy', 'other mode', 'other bucket', 'other parent', 'first backup'].includes(state);
    expect(payload.seed).toBeUndefined();
    expect(payload.baseSnapshotId).toBe(eligible ? base.snapshotId : '');
    expect(job).toMatchObject({...ordinary, baseSnapshotId: eligible ? base.snapshotId : null,
      publishLeaseExpiresAt: expect.any(Date)});
  });
