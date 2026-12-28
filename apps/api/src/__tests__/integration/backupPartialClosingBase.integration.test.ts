import './setup';
import { createHash, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  backupConfigs, backupJobs, backupSeedSeries, backupSnapshotAttestations, backupSnapshots, backupStorageSessions, devices,
} from '../../db/schema';
import { cleanupExpiredSnapshots } from '../../jobs/backupRetention';
import { checkSeedAlerts } from '../../jobs/backupSeedMonitor';
import { latestSuccess } from '../../jobs/backupSlaWorker';
import { __testOnly } from '../../jobs/backupWorker';
import { backupCommandResultSchema, type ParsedBackupCommandResult } from '../../routes/backup/resultSchemas';
import { defaultVerifyDeps } from '../../services/backupAttestationVerify';
import { LEGACY_FLAT_ROOT } from '../../services/backupKeyLayout';
import { createScheduledBackupJobIfAbsent, createSeedContinuation } from '../../services/backupJobCreation';
import { listBackupHealthRows } from '../../services/backupHealthReadModel';
import { applyBackupCommandResultToJob } from '../../services/backupResultPersistence';
import { protectedBaseQuery } from '../../services/backupSeedProtection';
import { reserveNewSnapshotId } from '../../services/backupSnapshotIdReservations';
import { orgContext, seedBackupJob, seedWriteTenant, WRITE_IDENTITY, type WriteTenant } from './backupWriteFixtures';
import { getTestDb } from './setup';

// The closing backup of a series can end `partial` (unreadable files, an
// emptied or unavailable folder). Publish and verify one for real, then run the
// real dispatch. Stop only at storage session issuance and Redis.
vi.mock('../../services/agentWorkExpectation', () => ({recordDispatchedExpectation: vi.fn()}));
vi.mock('../../services/backupStorageWriteDelivery', () => ({
  brokerWorkerBackupPayload: async ({payload}: {payload: unknown}) => ({mode: 'brokered', reason: 'ok', payload}),
}));
// The monitor reads the built-in switch. Dispatch gets it as an argument below.
vi.mock('../../services/backupProgressiveSeedingFlag', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/backupProgressiveSeedingFlag')>()), AUTO_SLICE_ENABLED: true,
}));
vi.mock('../../jobs/backupSnapshotAttestationWorker', () => ({enqueueSnapshotAttestationVerification: vi.fn()}));
vi.mock('../../jobs/backupSnapshotFileIndexWorker', () => ({enqueueSnapshotFileIndexHydration: vi.fn()}));

beforeEach(() => { vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on'); });
afterEach(() => { vi.unstubAllEnvs(); });

const digest = 'a'.repeat(64);
const fileSelection = {backupMode: 'file' as const, modeTargets: {paths: ['data']}};
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);

type Tenant = WriteTenant & {agentId: string};
type Closing = 'partial' | 'completed';

async function tenant(): Promise<Tenant> {
  const t = await seedWriteTenant({jobStatus: 'pending'});
  const [device] = await getTestDb().update(devices).set({backupIntegrityProtocolVersion: 1, backupSeedProtocolVersion: 2})
    .where(eq(devices.id, t.deviceId)).returning();
  await getTestDb().update(backupJobs).set(fileSelection).where(eq(backupJobs.id, t.jobId));
  return {...t, agentId: device!.agentId};
}

// A verified snapshot of an earlier job.
async function snapshot(t: Tenant, at: Date, job: Partial<typeof backupJobs.$inferInsert>,
  fields: Partial<typeof backupSnapshots.$inferInsert> = {}) {
  const fixture = getTestDb();
  const {orgId, deviceId, configId} = t;
  const jobId = await seedBackupJob(orgId, configId, deviceId, 'completed');
  await fixture.update(backupJobs).set({...fileSelection, completedAt: at, ...job}).where(eq(backupJobs.id, jobId));
  const snapshotId = randomUUID();
  const [row] = await fixture.insert(backupSnapshots).values({
    orgId, deviceId, configId, jobId, snapshotId, storageIdentity: WRITE_IDENTITY, backupType: 'file',
    fileCount: 1, timestamp: at, ...fields,
  }).returning();
  const statement = JSON.stringify({v: 1, snapshotId});
  await fixture.insert(backupSnapshotAttestations).values({
    orgId, deviceId, jobId, snapshotDbId: row!.id, providerSnapshotId: snapshotId, storageIdentity: WRITE_IDENTITY,
    keyLayout: 'legacy_flat', verificationMode: 'server_fetched', acceptedVia: 'agent_result', resultReceivedAt: at,
    formatVersion: 1, statement, statementSha256: createHash('sha256').update(statement).digest('hex'),
    manifestKey: `snapshots/${snapshotId}/manifest.json`, manifestSha256: digest, manifestSize: 20, status: 'pending',
  });
  await fixture.update(backupSnapshotAttestations).set({status: 'verified', verifiedAt: at})
    .where(eq(backupSnapshotAttestations.snapshotDbId, row!.id));
  await fixture.update(backupSnapshots).set({integrityStatus: 'attested'}).where(eq(backupSnapshots.id, row!.id));
  return row!;
}

async function dispatch(t: Tenant, jobId: string, auto: boolean) {
  const [config] = await getTestDb().select().from(backupConfigs).where(eq(backupConfigs.id, t.configId));
  const result = await withSystemDbAccessContext(() => __testOnly.prepareBackupDispatchTargets(
    {type: 'dispatch-backup', jobId, configId: t.configId, orgId: t.orgId, deviceId: t.deviceId}, config!, 1, null, auto,
  ));
  if (result.status !== 'ok' || !result.prepared[0]) {
    throw new Error(`Dispatch did not produce a command: ${result.status === 'ok' ? result.parentFailureDetail : result.status}`);
  }
  return result.prepared[0].command.payload as {baseSnapshotId: string; seed?: Record<string, unknown>};
}

const job = async (id: string) => (await getTestDb().select().from(backupJobs).where(eq(backupJobs.id, id)))[0]!;
const stored = async (id: string) => (await getTestDb().select().from(backupSnapshots).where(eq(backupSnapshots.id, id)))[0]!;
const seriesOf = (t: Tenant) => getTestDb().select().from(backupSeedSeries).where(eq(backupSeedSeries.deviceId, t.deviceId))
  .orderBy(backupSeedSeries.createdAt);
const isProtected = (id: string) => withSystemDbAccessContext(async () =>
  (await db.execute(protectedBaseQuery({snapshotId: id}))).length > 0);

async function nextJob(t: Tenant) {
  const jobId = await seedBackupJob(t.orgId, t.configId, t.deviceId, 'pending');
  await getTestDb().update(backupJobs).set(fileSelection).where(eq(backupJobs.id, jobId));
  return jobId;
}

// Publish the result of a dispatched job through the production result path.
async function publish(t: Tenant, jobId: string, fields: ParsedBackupCommandResult, agentStatus: Closing, full = false) {
  const {orgId, deviceId, configId} = t;
  const base = (await job(jobId)).baseSnapshotId!;
  const id = await withSystemDbAccessContext(() => reserveNewSnapshotId({
    orgId, deviceId, configId, jobId, storageIdentity: WRITE_IDENTITY, keyRoot: LEGACY_FLAT_ROOT,
  }));
  await getTestDb().insert(backupStorageSessions).values({
    orgId, deviceId, sourceDeviceId: deviceId, configId, storageIdentity: WRITE_IDENTITY, jobId, scope: 'snapshot_write',
    useFileIndex: false, tokenHash: createHash('sha256').update(id).digest('hex'), generation: 1, maxCalls: 10, maxResolvedObjects: 10,
    expiresAt: new Date(Date.now() + 300_000), deadline: new Date(Date.now() + HOUR),
    rateCallsAvailable: 1, rateObjectsAvailable: 1, rateRefilledAt: new Date(), reservationSnapshotId: id, reservationGeneration: 1,
  });
  const statement = JSON.stringify({v: 1, snapshotId: id, jobId, agentId: t.agentId, dispatchedBaseSnapshotId: base,
    parentSnapshotId: full ? null : base, keyLayout: 'legacy_flat',
    objects: [{role: 'manifest', key: `snapshots/${id}/manifest.json`, sha256: digest, size: 10}]});
  const result = backupCommandResultSchema.parse({
    snapshot: {id, ...(full ? {formatVersion: 3} : {baseSnapshotId: base, formatVersion: 2}), size: 5,
      files: [{sourcePath: 'data/a', backupPath: `snapshots/${full ? id : base}/files/a`, size: 5}]},
    attestation: {statement}, filesBackedUp: 1, bytesBackedUp: 5,
    ...(full ? {uploadedBytes: 5} : {referencedFiles: 1, referencedBytes: 5, uploadedBytes: 0}),
    ...fields,
  });
  return withDbAccessContext(orgContext(orgId), () => applyBackupCommandResultToJob({
    orgId, deviceId, jobId, dispatchExpectationVerified: true, resultStatus: 'completed', agentStatus, result,
  }));
}

async function verify(snapshotDbId: string, status: 'verified' | 'mismatch' = 'verified') {
  const [proof] = await getTestDb().select().from(backupSnapshotAttestations)
    .where(eq(backupSnapshotAttestations.snapshotDbId, snapshotDbId));
  expect(await defaultVerifyDeps.finish({attestationId: proof!.id, snapshotDbId, status,
    verifyError: status === 'verified' ? null : 'manifest_digest_mismatch'})).toBe(status);
}

const counts = {
  seedCaptureStartedAt: '2026-12-14T00:00:00Z', seedCaptureEndedAt: '2026-12-14T00:01:00Z',
  seedCutoffAt: '2026-12-14T00:01:00Z', seedFilesCovered: 1, seedBytesCovered: 5, seedFilesInventoried: 1, seedBytesInventoried: 5,
  seedFilesCarried: 1, seedFilesReplaced: 0, seedFilesDroppedByFilter: 0, seedFilesDroppedDeleted: 0,
  seedUnknownSubtrees: 1, seedOutstandingFiles: 0, seedLiveRoots: 0,
} as const;

/** A series with one promoted part, and its closing backup published with the given job status. */
async function closedSeries(kind: 'first backup' | 'later', status: Closing, before?: (t: Tenant) => Promise<void>) {
  const t = await tenant();
  const fixture = getTestDb();
  const base = kind === 'later' ? await snapshot(t, ago(48), {}) : null;
  await before?.(t);
  const {orgId, deviceId, configId} = t;
  const [series] = await fixture.insert(backupSeedSeries).values({
    orgId, deviceId, configId, backupMode: 'file', storageIdentity: WRITE_IDENTITY, phase: 'reconciling',
    layoutFingerprint: digest, filterFingerprint: digest, openedAt: ago(24), createdAt: ago(24),
  }).returning();
  const seriesId = series!.id;
  const part = await snapshot(t, ago(24), {status: 'checkpointed', seedSeriesId: seriesId, seedOrdinal: 1, seedBaseEpoch: 0,
    seedSliceKind: base ? 'reconcile' : 'seed', baseSnapshotId: base?.snapshotId ?? null},
  {coverageKind: 'seed_checkpoint', seedSeriesId: seriesId, seedOrdinal: 1, seedPromotedAt: ago(24)});
  await fixture.update(backupSeedSeries).set({epoch: 1, nextOrdinal: 2, baseSnapshotDbId: part.id})
    .where(eq(backupSeedSeries.id, seriesId));
  await fixture.update(backupJobs).set({status: 'running', seedSeriesId: seriesId, seedOrdinal: 2, seedBaseEpoch: 1,
    seedSliceKind: 'reconcile', baseSnapshotId: part.snapshotId}).where(eq(backupJobs.id, t.jobId));
  const out = await publish(t, t.jobId, {...counts, seedCoverageKind: 'selection_complete', seedStopReason: 'inventory_exhausted',
    seedSeriesId: seriesId, seedOrdinal: 2, seedBaseEpoch: 1, seedInventoryComplete: true, seedBytesRemaining: 0,
    ...(status === 'partial' ? {errorCount: 3} : {})}, status);
  expect(out.snapshotDbId).toBeTruthy();
  expect(await job(t.jobId)).toMatchObject({status});
  return {t, base, part, seriesId, closingId: out.snapshotDbId!};
}

describe.each(['first backup', 'later'] as const)('after the closing backup of a %s series', kind => {
  it.each(['partial', 'completed'] as const)('starts the next ordinary run from it (%s)', async status => {
    const {t, closingId, seriesId} = await closedSeries(kind, status);
    await verify(closingId);
    const closing = await stored(closingId);
    expect(closing).toMatchObject({coverageKind: 'selection_complete', seedPromotedAt: expect.any(Date), integrityStatus: 'attested'});
    const jobId = await nextJob(t);
    const payload = await dispatch(t, jobId, false);
    expect(payload.baseSnapshotId).toBe(closing.snapshotId);
    expect(payload.seed).toBeUndefined();
    expect(await job(jobId)).toMatchObject({baseSnapshotId: closing.snapshotId, fullBackupReason: null, seedOrdinal: null});
    expect(await seriesOf(t)).toMatchObject([{id: seriesId, closeReason: 'selection_complete', baseSnapshotDbId: closingId}]);
  });

  it.each(['fit', 'part'] as const)('accepts the result of an automatic run that used a partial one as its base (%s)', async outcome => {
    const {t, closingId, seriesId} = await closedSeries(kind, 'partial');
    await verify(closingId);
    const closing = await stored(closingId);
    const jobId = await nextJob(t);
    const payload = await dispatch(t, jobId, true);
    expect(payload).toMatchObject({baseSnapshotId: closing.snapshotId, seed: {autoSlice: true, baseSnapshotId: closing.snapshotId}});
    const out = await publish(t, jobId, outcome === 'fit' ? {...echoes, seedFit: true} : {...echoes, ...counts,
      seedCoverageKind: 'seed_checkpoint', seedStopReason: 'slice_time', seedInventoryComplete: false, seedBytesRemaining: 2},
    outcome === 'fit' ? 'completed' : 'partial');
    expect(await job(jobId)).toMatchObject({status: outcome === 'fit' ? 'completed' : 'checkpointed', errorLog: null});
    expect(out.snapshotDbId).toBeTruthy();
    expect((await stored(out.snapshotDbId!)).parentSnapshotId).toBe(closingId);
    const rows = await seriesOf(t);
    if (outcome === 'fit') expect(rows).toHaveLength(1);
    else {
      // The new series now protects the partial closing backup it started from.
      expect(rows.find(row => row.id !== seriesId)).toMatchObject({phase: 'reconciling', baseSnapshotDbId: closingId});
      expect(await isProtected(closingId)).toBe(true);
    }
  });

  it.each(['unverified', 'mismatch', 'not promoted', 'dropped', 'expired', 'retired', 'other bucket', 'other mode', 'earlier installation'] as const)(
    'never uses a partial one that is %s', async state => {
      const {t, base, closingId} = await closedSeries(kind, 'partial');
      const fixture = getTestDb();
      if (state !== 'unverified') await verify(closingId, state === 'mismatch' ? 'mismatch' : 'verified');
      const closing = await stored(closingId);
      // Close a still open series, so that the run searches for an ordinary base.
      await fixture.update(backupSeedSeries).set({closedAt: new Date(), phase: 'superseded'})
        .where(sql`${backupSeedSeries.deviceId} = ${t.deviceId} and ${backupSeedSeries.closedAt} is null`);
      if (state === 'not promoted') await fixture.update(backupSnapshots).set({seedPromotedAt: null}).where(eq(backupSnapshots.id, closingId));
      if (state === 'dropped') await fixture.update(backupSnapshots).set({seedDroppedAt: new Date()}).where(eq(backupSnapshots.id, closingId));
      if (state === 'expired') await fixture.update(backupSnapshots).set({expiresAt: ago(1)}).where(eq(backupSnapshots.id, closingId));
      if (state === 'retired') await fixture.execute(sql`INSERT INTO backup_snapshot_retirements
        (org_id, storage_identity, snapshot_id, backup_type, reason) VALUES (${t.orgId}, ${WRITE_IDENTITY}, ${closing.snapshotId}, 'file', 'expired')`);
      if (state === 'other bucket') await fixture.update(backupSnapshots).set({storageIdentity: 's3::::other'}).where(eq(backupSnapshots.id, closingId));
      if (state === 'other mode') await fixture.update(backupJobs).set({backupMode: null}).where(eq(backupJobs.id, t.jobId));
      if (state === 'earlier installation') await fixture.update(devices).set({installIncarnation: 2, incarnationStartedAt: new Date()}).where(eq(devices.id, t.deviceId));
      const payload = await dispatch(t, await nextJob(t), true);
      expect(payload.baseSnapshotId).not.toBe(closing.snapshotId);
      expect(payload.baseSnapshotId).toBe(state === 'earlier installation' ? '' : base?.snapshotId ?? '');
    });
});

it.each([false, true])('leaves an ordinary partial backup out of the base search (older complete backup %s)', async older => {
  const t = await tenant();
  const base = older ? await snapshot(t, ago(48), {}) : null;
  await snapshot(t, ago(1), {status: 'partial', errorCount: 3});
  const payload = await dispatch(t, t.jobId, true);
  expect(payload.baseSnapshotId).toBe(base?.snapshotId ?? '');
  expect(await job(t.jobId)).toMatchObject({fullBackupReason: older ? null : 'base_job_not_completed'});
});

it.each(['partial', 'completed'] as const)('releases the older protected backup once the %s closing backup is verified and indexed', async status => {
  const {t, base, closingId, seriesId} = await closedSeries('later', status);
  expect(await isProtected(base!.id)).toBe(true);
  await verify(closingId);
  // Still waiting for the file index of its replacement.
  expect(await isProtected(base!.id)).toBe(true);
  await getTestDb().update(backupSnapshots).set({fileIndexStatus: 'complete', fileIndexManifestSha256: digest})
    .where(eq(backupSnapshots.id, closingId));
  expect(await isProtected(base!.id)).toBe(false);
  expect(await seriesOf(t)).toMatchObject([{id: seriesId, closeReason: 'selection_complete'}]);
});

it('keeps the older protected backup when only an ordinary partial backup follows', async () => {
  const {t, base, closingId} = await closedSeries('later', 'partial');
  await verify(closingId, 'mismatch');
  await getTestDb().update(backupSeedSeries).set({closedAt: new Date(), closeReason: 'selection_complete', phase: 'protected'})
    .where(eq(backupSeedSeries.deviceId, t.deviceId));
  await snapshot(t, new Date(), {status: 'partial'}, {fileIndexStatus: 'complete', fileIndexManifestSha256: digest});
  expect(await isProtected(base!.id)).toBe(true);
});

it.each(['partial', 'completed'] as const)('refuses a late part once a %s closing backup has finished', async status => {
  let late = '';
  const {t, closingId, seriesId} = await closedSeries('later', status, async t => {
    late = await nextJob(t);
    expect((await dispatch(t, late, true)).seed).toMatchObject({autoSlice: true});
    await getTestDb().update(backupJobs).set({status: 'running'}).where(eq(backupJobs.id, late));
  });
  await verify(closingId);
  const out = await publish(t, late, {...counts, seedSeriesId: null, seedOrdinal: 1, seedBaseEpoch: 0,
    seedCoverageKind: 'seed_checkpoint', seedStopReason: 'slice_time', seedInventoryComplete: false, seedBytesRemaining: 2}, 'partial');
  expect(out.snapshotDbId).toBeNull();
  expect(await job(late)).toMatchObject({status: 'failed', seedResult: {autoRefusal: 'newer_backup'}});
  expect(await seriesOf(t)).toMatchObject([{id: seriesId}]);
});

const echoes = {seedSeriesId: null, seedOrdinal: 1, seedBaseEpoch: 0} as const;
const fit = {...echoes, seedFit: true as const};
const ordinaryRun = {...echoes, seedDeclinedReason: 'ordinary_run' as const};
const firstPart = {...echoes, ...counts, seedCoverageKind: 'seed_checkpoint' as const, seedStopReason: 'slice_time' as const,
  seedInventoryComplete: false, seedBytesRemaining: 2};

describe('a retry of a later series that ran as an ordinary backup and ended partial', () => {
  // The first part of the series did not pass its check, so every run retries
  // from the complete backup the series protects.
  async function laterSeries() {
    const t = await tenant();
    const base = await snapshot(t, ago(48), {});
    await getTestDb().update(backupSnapshots).set({expiresAt: ago(1)}).where(eq(backupSnapshots.id, base.id));
    const fixture = getTestDb();
    const [row] = await fixture.insert(backupSeedSeries).values({
      orgId: t.orgId, deviceId: t.deviceId, configId: t.configId, backupMode: 'file', storageIdentity: WRITE_IDENTITY,
      phase: 'reconciling', baseSnapshotDbId: base.id, layoutFingerprint: digest, filterFingerprint: digest,
      openedAt: ago(24), createdAt: ago(24),
    }).returning();
    const seriesId = row!.id;
    await snapshot(t, ago(24), {status: 'checkpointed', seedSeriesId: seriesId, seedOrdinal: 1, seedBaseEpoch: 0,
      seedSliceKind: 'reconcile', baseSnapshotId: base.snapshotId},
    {coverageKind: 'seed_checkpoint', seedSeriesId: seriesId, seedOrdinal: 1, seedDroppedAt: ago(23)});
    await fixture.update(backupJobs).set({status: 'cancelled'}).where(eq(backupJobs.id, t.jobId));
    // Take the fingerprints of the selection from a trial of the real dispatch.
    const probe = await nextJob(t);
    await fixture.update(backupSeedSeries).set({closedAt: new Date()}).where(eq(backupSeedSeries.id, seriesId));
    await fixture.update(backupSnapshots).set({expiresAt: null}).where(eq(backupSnapshots.id, base.id));
    const {layoutFingerprint, filterFingerprint} = (await dispatch(t, probe, true)).seed as Record<string, string>;
    await fixture.delete(backupJobs).where(eq(backupJobs.id, probe));
    await fixture.update(backupSeedSeries).set({closedAt: null, layoutFingerprint, filterFingerprint})
      .where(eq(backupSeedSeries.id, seriesId));
    await fixture.update(backupSnapshots).set({expiresAt: ago(1)}).where(eq(backupSnapshots.id, base.id));
    return {t, base, seriesId};
  }
  const key = (t: Tenant) => ({orgId: t.orgId, configId: t.configId, deviceId: t.deviceId, featureLinkId: null, ...fileSelection});
  const due = (id: string) => getTestDb().update(backupSeedSeries).set({nextEligibleAt: ago(1)}).where(eq(backupSeedSeries.id, id));
  async function scheduled(t: Tenant) {
    // The scheduler takes jobs of the same minute for one occurrence.
    await getTestDb().update(backupJobs).set({createdAt: sql`${backupJobs.createdAt} - interval '10 minutes'`})
      .where(eq(backupJobs.deviceId, t.deviceId));
    const out = await withSystemDbAccessContext(() => createScheduledBackupJobIfAbsent({
      ...key(t), createdAt: new Date(), occurrenceKey: randomUUID(),
    }));
    if (!out?.created) throw new Error(`No scheduled backup was created: ${out?.job.errorLog}`);
    return out.job;
  }
  async function retry(t: Tenant, fields: ParsedBackupCommandResult, status: Closing, full = false) {
    const created = await scheduled(t);
    const payload = await dispatch(t, created.id, true);
    const out = await publish(t, created.id, fields, status, full);
    expect(out.snapshotDbId).toBeTruthy();
    return {jobId: created.id, joined: created.seedSeriesId, payload, snapshotDbId: out.snapshotDbId!};
  }

  it.each([
    ['fit', fit, false], ['ordinary incremental', ordinaryRun, false], ['ordinary full', ordinaryRun, true],
  ] as const)('keeps the series open and its base usable (%s)', async (_name, fields, full) => {
    const {t, base, seriesId} = await laterSeries();
    const first = await retry(t, fields, 'partial', full);
    expect(first).toMatchObject({joined: seriesId, payload: {baseSnapshotId: base.snapshotId, seed: {autoSlice: true}}});
    await verify(first.snapshotDbId);
    await getTestDb().update(backupSnapshots).set({fileIndexStatus: 'complete', fileIndexManifestSha256: digest})
      .where(eq(backupSnapshots.id, first.snapshotDbId));
    const [row] = await seriesOf(t);
    expect(row).toMatchObject({id: seriesId, closedAt: null, closeReason: null, phase: 'reconciling', epoch: 0, nextOrdinal: 1,
      hold: null, pendingSnapshotDbId: null, pendingSince: null, baseSnapshotDbId: base.id, reconcileAttempts: 1});
    // Not at once again: the next attempt waits for the next scheduled run.
    expect(+row!.nextEligibleAt!).toBeGreaterThan(Date.now() + 23 * HOUR);
    // The partial backup itself stays an ordinary restore point.
    expect(await stored(first.snapshotDbId)).toMatchObject({coverageKind: null, seedDroppedAt: null, integrityStatus: 'attested'});
    expect(await job(first.jobId)).toMatchObject({status: 'partial'});
    expect(await isProtected(base.id)).toBe(true);
    await due(seriesId);
    const second = await scheduled(t);
    expect(second.seedSeriesId).toBe(seriesId);
    expect(await dispatch(t, second.id, true)).toMatchObject({baseSnapshotId: base.snapshotId, seed: {autoSlice: true}});
  });

  it('shows the series as stalled after three of them and goes on with ordinary backups', async () => {
    const {t, base, seriesId} = await laterSeries();
    for (const attempt of [1, 2, 3]) {
      await verify((await retry(t, fit, 'partial')).snapshotDbId);
      expect(await seriesOf(t)).toMatchObject([{closedAt: null, epoch: 0, nextOrdinal: 1, reconcileAttempts: attempt}]);
      await due(seriesId);
    }
    const tick = () => withSystemDbAccessContext(() => createSeedContinuation({
      ...key(t), id: seriesId, backupVersion: null,
    }, new Date(), async (row, now, countWindow) => { await checkSeedAlerts(row, now, countWindow); }));
    await getTestDb().update(devices).set({status: 'online'}).where(eq(devices.id, t.deviceId));
    expect(await tick()).toBeNull();
    expect(await seriesOf(t)).toMatchObject([{closedAt: null, hold: 'stalled', holdReason: 'not_converging', stalledSince: expect.any(Date)}]);
    // The schedule goes on with ordinary backups from the protected base.
    const next = await scheduled(t);
    expect(next.seedSeriesId).toBeNull();
    const payload = await dispatch(t, next.id, true);
    expect(payload).toMatchObject({baseSnapshotId: base.snapshotId});
    expect(payload.seed).toBeUndefined();
    const partial = await publish(t, next.id, {errorCount: 3}, 'partial');
    await verify(partial.snapshotDbId!);
    expect(await seriesOf(t)).toMatchObject([{closedAt: null, hold: 'stalled', reconcileAttempts: 3}]);
    expect(await isProtected(base.id)).toBe(true);
    // The first complete one ends the series.
    const last = await scheduled(t);
    await dispatch(t, last.id, true);
    const complete = await publish(t, last.id, {}, 'completed');
    await verify(complete.snapshotDbId!);
    expect(await seriesOf(t)).toMatchObject([{closeReason: 'selection_complete', baseSnapshotDbId: complete.snapshotDbId}]);
  });

  it('forgets the partial attempts once a part is saved', async () => {
    const {t, seriesId} = await laterSeries();
    for (const _ of [1, 2]) {
      await verify((await retry(t, fit, 'partial')).snapshotDbId);
      await due(seriesId);
    }
    const part = await retry(t, firstPart, 'partial');
    await verify(part.snapshotDbId);
    expect(await seriesOf(t)).toMatchObject([{closedAt: null, epoch: 1, nextOrdinal: 2, baseSnapshotDbId: part.snapshotDbId, reconcileAttempts: 0}]);
  });

  it('counts a partial one once when its check finishes after the time limit', async () => {
    const {t, base, seriesId} = await laterSeries();
    const {snapshotDbId, jobId} = await retry(t, fit, 'partial');
    await getTestDb().update(backupSeedSeries).set({pendingSince: new Date(0)}).where(eq(backupSeedSeries.id, seriesId));
    const {settlePendingSeedSnapshot} = await import('../../services/backupSeedPromotion');
    await settlePendingSeedSnapshot(seriesId, snapshotDbId, 'monitor');
    const open = {closedAt: null, epoch: 0, nextOrdinal: 1, pendingSnapshotDbId: null, baseSnapshotDbId: base.id, reconcileAttempts: 1};
    expect(await seriesOf(t)).toMatchObject([open]);
    await verify(snapshotDbId);
    expect(await seriesOf(t)).toMatchObject([open]);
    expect(await stored(snapshotDbId)).toMatchObject({seedDroppedAt: null, integrityStatus: 'attested'});
    expect(await job(jobId)).toMatchObject({status: 'partial'});
  });

  it('still closes the series for a complete one', async () => {
    const {t} = await laterSeries();
    const {snapshotDbId} = await retry(t, {...fit, errorCount: 1}, 'completed');
    await verify(snapshotDbId);
    expect(await seriesOf(t)).toMatchObject([{closeReason: 'selection_complete', baseSnapshotDbId: snapshotDbId}]);
  });
});

describe('an ordinary partial backup and a first backup in parts', () => {
  // The machine finished in one run, so it does not need parts. In a series its
  // earlier backup could be retired while only parts exist.
  it.each([1, 2])('stays an ordinary full backup after it (capability %i)', async capability => {
    const t = await tenant();
    await getTestDb().update(devices).set({backupSeedProtocolVersion: capability}).where(eq(devices.id, t.deviceId));
    await snapshot(t, ago(20), {status: 'partial', errorCount: 3});
    const payload = await dispatch(t, t.jobId, true);
    expect(payload.baseSnapshotId).toBe('');
    expect(payload.seed).toBeUndefined();
    expect(await seriesOf(t)).toEqual([]);
    expect(await job(t.jobId)).toMatchObject({fullBackupReason: 'base_job_not_completed', seedOrdinal: null});
  });

  it.each(['off', 'no capability'])('stays an ordinary full backup with seeding %s', async state => {
    if (state === 'off') vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'off');
    const t = await tenant();
    if (state === 'no capability') await getTestDb().update(devices).set({backupSeedProtocolVersion: 0}).where(eq(devices.id, t.deviceId));
    await snapshot(t, ago(20), {status: 'partial', errorCount: 3});
    const payload = await dispatch(t, t.jobId, true);
    expect(payload.baseSnapshotId).toBe('');
    expect(payload.seed).toBeUndefined();
    expect(await seriesOf(t)).toEqual([]);
    expect(await job(t.jobId)).toMatchObject({fullBackupReason: 'base_job_not_completed', seedOrdinal: null});
  });

  // Today's rule for a backup whose check has not finished: it counts, or a
  // second series would open beside it. The first series can be gone by then.
  it.each(['partial', 'completed'] as const)('opens no second series while a %s closing backup waits for its check', async status => {
    const {t, closingId, seriesId} = await closedSeries('first backup', status);
    await getTestDb().update(backupSeedSeries).set({closedAt: new Date(), phase: 'superseded'}).where(eq(backupSeedSeries.id, seriesId));
    expect(await stored(closingId)).toMatchObject({seedPromotedAt: null, seedDroppedAt: null});
    const payload = await dispatch(t, await nextJob(t), true);
    expect(payload.baseSnapshotId).toBe('');
    expect(payload.seed).toBeUndefined();
    expect(await seriesOf(t)).toHaveLength(1);
  });

  it.each(['completed', 'completed_with_errors', 'partial'] as const)(
    'ends a first-backup series after an ordinary %s backup that finished while seeding was off', async status => {
      const t = await tenant();
      await dispatch(t, t.jobId, true);
      const [open] = await seriesOf(t);
      await getTestDb().update(backupJobs).set({status: 'failed', completedAt: new Date()}).where(eq(backupJobs.id, t.jobId));
      const done = await snapshot(t, new Date(), {status, ...(status === 'completed' ? {} : {errorCount: 3})});
      const jobId = await nextJob(t);
      await getTestDb().update(backupJobs).set({seedSeriesId: open!.id}).where(eq(backupJobs.id, jobId));
      const payload = await dispatch(t, jobId, true);
      expect(payload.baseSnapshotId).toBe(status === 'partial' ? '' : done.snapshotId);
      expect((await job(jobId)).fullBackupReason).toBe(status === 'partial' ? 'base_job_not_completed' : null);
      if (status === 'partial') expect(payload.seed).toBeUndefined();
      expect(await seriesOf(t)).toMatchObject([{id: open!.id, closeReason: 'ordinary_backup_completed'}]);
    });

  // The series was open first. The ordinary backup ran while seeding was off.
  it('keeps the partial backup as the restore point and the last backup date beside a saved part', async () => {
    const t = await tenant();
    const {orgId, deviceId} = t;
    const at = ago(20 * 24);
    await dispatch(t, t.jobId, true);
    const old = await snapshot(t, at, {status: 'partial', errorCount: 3}, {expiresAt: ago(1)});
    const [open] = await seriesOf(t);
    await getTestDb().update(backupJobs).set({status: 'checkpointed', completedAt: new Date()}).where(eq(backupJobs.id, t.jobId));
    const part = await snapshot(t, new Date(), {status: 'checkpointed', seedSeriesId: open!.id, seedOrdinal: 1},
      {coverageKind: 'seed_checkpoint', seedSeriesId: open!.id, seedOrdinal: 1, seedPromotedAt: new Date()});
    await getTestDb().update(backupSeedSeries).set({epoch: 1, nextOrdinal: 2, baseSnapshotDbId: part.id}).where(eq(backupSeedSeries.id, open!.id));
    const result = await cleanupExpiredSnapshots(orgId);
    expect(result).toMatchObject({deleted: 0, skippedLastRestorable: 1});
    expect(await stored(old.id)).toMatchObject({id: old.id, seedDroppedAt: null});
    await withSystemDbAccessContext(async () => {
      expect(await latestSuccess(orgId, deviceId)).toEqual({completedAt: at});
      const {rows} = await listBackupHealthRows({orgIds: [orgId]}, {page: {limit: 5}});
      expect(rows[0]).toMatchObject({lastSuccessAt: at.toISOString(), covered: false, health: 'warning', seed: {stalled: false, overdue: false}});
    });
    // An operator still sees a series that cannot go on.
    await getTestDb().update(backupSeedSeries).set({hold: 'stalled'}).where(eq(backupSeedSeries.id, open!.id));
    await withSystemDbAccessContext(async () => {
      expect((await listBackupHealthRows({orgIds: [orgId]}, {page: {limit: 5}})).rows[0]).toMatchObject({health: 'critical'});
    });
  });
});

// An ordinary partial backup is not a complete one for the rules around it.
it('accepts a part although an ordinary partial backup finished after its start', async () => {
  const t = await tenant();
  const base = await snapshot(t, ago(48), {});
  expect((await dispatch(t, t.jobId, true)).seed).toMatchObject({autoSlice: true});
  await getTestDb().update(backupJobs).set({status: 'running'}).where(eq(backupJobs.id, t.jobId));
  await snapshot(t, new Date(), {status: 'partial', errorCount: 3});
  const part = await publish(t, t.jobId, firstPart, 'partial');
  expect(await job(t.jobId)).toMatchObject({status: 'checkpointed', errorLog: null});
  expect(part.snapshotDbId).toBeTruthy();
  expect(await seriesOf(t)).toMatchObject([{closedAt: null, baseSnapshotDbId: base.id, pendingSnapshotDbId: part.snapshotDbId}]);
});

it('keeps the parts of a closed series after an ordinary partial backup and releases them after a complete one', async () => {
  const t = await tenant();
  await dispatch(t, t.jobId, true);
  const [open] = await seriesOf(t);
  await getTestDb().update(backupJobs).set({status: 'failed', completedAt: ago(72)}).where(eq(backupJobs.id, t.jobId));
  const at = ago(48);
  const part = await snapshot(t, at, {status: 'checkpointed', seedSeriesId: open!.id, seedOrdinal: 1, seedBaseEpoch: 0},
    {coverageKind: 'seed_checkpoint', seedSeriesId: open!.id, seedOrdinal: 1, seedPromotedAt: at, captureStartedAt: at, captureEndedAt: at});
  await getTestDb().update(backupSeedSeries).set({epoch: 1, nextOrdinal: 2, baseSnapshotDbId: part.id,
    phase: 'superseded', closeReason: 'base_lost', closedAt: ago(40)}).where(eq(backupSeedSeries.id, open!.id));
  const indexed = {fileIndexStatus: 'complete' as const, fileIndexManifestSha256: digest};
  await snapshot(t, ago(24), {status: 'partial', errorCount: 3}, indexed);
  expect((await cleanupExpiredSnapshots(t.orgId)).deleted).toBe(0);
  expect(await stored(part.id)).toMatchObject({id: part.id});
  await snapshot(t, ago(12), {}, indexed);
  expect((await cleanupExpiredSnapshots(t.orgId)).deleted).toBe(1);
  expect(await stored(part.id)).toBeUndefined();
});
