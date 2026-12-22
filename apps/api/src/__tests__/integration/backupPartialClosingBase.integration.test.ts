import './setup';
import { createHash, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  backupConfigs, backupJobs, backupSeedSeries, backupSnapshotAttestations, backupSnapshots, backupStorageSessions, devices,
} from '../../db/schema';
import { __testOnly } from '../../jobs/backupWorker';
import { backupCommandResultSchema, type ParsedBackupCommandResult } from '../../routes/backup/resultSchemas';
import { defaultVerifyDeps } from '../../services/backupAttestationVerify';
import { LEGACY_FLAT_ROOT } from '../../services/backupKeyLayout';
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
  if (result.status !== 'ok') throw new Error('Dispatch did not produce a command');
  return result.prepared[0]!.command.payload as {baseSnapshotId: string; seed?: Record<string, unknown>};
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
async function publish(t: Tenant, jobId: string, fields: ParsedBackupCommandResult, agentStatus: Closing) {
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
    parentSnapshotId: base, keyLayout: 'legacy_flat',
    objects: [{role: 'manifest', key: `snapshots/${id}/manifest.json`, sha256: digest, size: 10}]});
  const result = backupCommandResultSchema.parse({
    snapshot: {id, baseSnapshotId: base, formatVersion: 2, size: 5,
      files: [{sourcePath: 'data/a', backupPath: `snapshots/${base}/files/a`, size: 5}]},
    attestation: {statement}, filesBackedUp: 1, bytesBackedUp: 5, referencedFiles: 1, referencedBytes: 5, uploadedBytes: 0,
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
    const echoes = {seedSeriesId: null, seedOrdinal: 1, seedBaseEpoch: 0};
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
