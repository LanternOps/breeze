import './setup';
import { createHash, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  backupJobs, backupSeedSeries, backupSnapshotAttestations, backupSnapshotFiles, backupSnapshots,
  backupStorageSessions, devices,
} from '../../db/schema';
import { applyBackupCommandResultToJob } from '../../services/backupResultPersistence';
import { prepareSeedDispatch, seedFingerprints, stampSeedDispatch } from '../../services/backupSeedBlock';
import { defaultVerifyDeps } from '../../services/backupAttestationVerify';
import { reserveNewSnapshotId } from '../../services/backupSnapshotIdReservations';
import { LEGACY_FLAT_ROOT } from '../../services/backupKeyLayout';
import { createOrganization, createSite } from './db-utils';
import { orgContext, seedBackupJob, seedWriteTenant, WRITE_IDENTITY, type WriteTenant } from './backupWriteFixtures';
import { getTestDb } from './setup';

vi.mock('../../jobs/backupSnapshotAttestationWorker', () => ({enqueueSnapshotAttestationVerification: vi.fn()}));
vi.mock('../../jobs/backupSnapshotFileIndexWorker', () => ({enqueueSnapshotFileIndexHydration: vi.fn()}));

const layout = {storageIdentity: WRITE_IDENTITY, root: LEGACY_FLAT_ROOT, incarnationStartedAt: null, payload: {paths: ['data']}};
const digest = 'a'.repeat(64);
const echoes = {seedSeriesId: null, seedOrdinal: 1, seedBaseEpoch: 0};
const checkpoint = {
  ...echoes, seedCoverageKind: 'seed_checkpoint', seedStopReason: 'slice_time',
  seedCaptureStartedAt: '2026-12-14T00:00:00Z', seedCaptureEndedAt: '2026-12-14T00:01:00Z',
  seedCutoffAt: '2026-12-14T00:01:00Z', seedBytesRemaining: 2, seedFilesCovered: 1, seedBytesCovered: 5,
  seedFilesInventoried: 2, seedBytesInventoried: 7, seedFilesCarried: 1, seedFilesReplaced: 0,
  seedFilesDroppedByFilter: 0, seedFilesDroppedDeleted: 0, seedInventoryComplete: false,
  seedUnknownSubtrees: 0, seedOutstandingFiles: 0, seedLiveRoots: 0,
} as const;
const fit = {...echoes, seedFit: true as const};

async function trial() {
  const tenant = await seedWriteTenant();
  const {orgId, deviceId, configId} = tenant;
  const jobId = await seedBackupJob(orgId, configId, deviceId, 'completed');
  const snapshotId = randomUUID();
  return withSystemDbAccessContext(async () => {
    const [device] = await db.update(devices).set({backupSeedProtocolVersion: 2, backupIntegrityProtocolVersion: 1})
      .where(eq(devices.id, deviceId)).returning();
    const [base] = await db.insert(backupSnapshots).values({
      orgId, deviceId, configId, jobId, snapshotId, fileCount: 1, storageIdentity: WRITE_IDENTITY, backupType: 'file',
    }).returning();
    const statement = JSON.stringify({v: 1, snapshotId});
    await db.insert(backupSnapshotAttestations).values({
      orgId, deviceId, jobId, snapshotDbId: base!.id, providerSnapshotId: snapshotId, storageIdentity: WRITE_IDENTITY,
      keyLayout: 'legacy_flat', verificationMode: 'server_fetched', acceptedVia: 'agent_result', resultReceivedAt: new Date(),
      formatVersion: 1, statement, statementSha256: createHash('sha256').update(statement).digest('hex'), manifestKey: `snapshots/${snapshotId}/manifest.json`,
      manifestSha256: digest, manifestSize: 20, status: 'pending',
    });
    await db.update(backupSnapshotAttestations).set({status: 'verified', verifiedAt: new Date()})
      .where(eq(backupSnapshotAttestations.snapshotDbId, base!.id));
    return {...tenant, agentId: device!.agentId, base: base!};
  });
}

async function dispatch(t: Awaited<ReturnType<typeof trial>>, jobId = t.jobId, seriesId?: string) {
  const {orgId, deviceId, configId, base, agentId} = t;
  const id = await withSystemDbAccessContext(() => reserveNewSnapshotId({
    orgId, deviceId, configId, jobId, storageIdentity: WRITE_IDENTITY, keyRoot: LEGACY_FLAT_ROOT,
  }));
  await withSystemDbAccessContext(() => db.transaction(async tx => {
    await tx.update(backupJobs).set({baseSnapshotId: base.snapshotId, seedSeriesId: seriesId})
      .where(eq(backupJobs.id, jobId));
    const plan = await prepareSeedDispatch(tx, {...layout, orgId, deviceId, configId, jobId, autoSlice: true});
    expect(await stampSeedDispatch(tx, plan!, {...base, baseAttestation: {manifestSha256: digest}}))
      .toMatchObject({autoSlice: true, seriesId: null, ordinal: 1, sliceKind: 'reconcile'});
    await tx.insert(backupStorageSessions).values({
      orgId, deviceId, sourceDeviceId: deviceId, configId, storageIdentity: WRITE_IDENTITY, jobId, scope: 'snapshot_write',
      useFileIndex: false, tokenHash: createHash('sha256').update(id).digest('hex'), generation: 1, maxCalls: 10, maxResolvedObjects: 10,
      expiresAt: new Date(Date.now() + 300000), deadline: new Date(Date.now() + 3600000),
      rateCallsAvailable: 1, rateObjectsAvailable: 1, rateRefilledAt: new Date(), reservationSnapshotId: id, reservationGeneration: 1,
    });
  }));
  const statement = JSON.stringify({v: 1, snapshotId: id, jobId, agentId, dispatchedBaseSnapshotId: base.snapshotId,
    parentSnapshotId: base.snapshotId, keyLayout: 'legacy_flat',
    objects: [{role: 'manifest', key: `snapshots/${id}/manifest.json`, sha256: digest, size: 10}]});
  return (fields: typeof checkpoint | typeof fit, owner = orgId) => withDbAccessContext(orgContext(owner), () =>
    applyBackupCommandResultToJob({orgId: owner, deviceId, jobId, dispatchExpectationVerified: true, resultStatus: 'completed',
      agentStatus: fields === checkpoint ? 'partial' : 'completed',
      result: {...fields, snapshot: {id, baseSnapshotId: base.snapshotId, formatVersion: 2, size: 5,
        files: [{sourcePath: 'data/a', backupPath: `snapshots/${id}/files/a`, size: 5}]},
        attestation: {statement}, filesBackedUp: 1, bytesBackedUp: 5, referencedFiles: 1, referencedBytes: 5, uploadedBytes: 0},
    }));
}

const series = (t: WriteTenant) => getTestDb().select().from(backupSeedSeries).where(eq(backupSeedSeries.deviceId, t.deviceId));
const next = (t: WriteTenant) => seedBackupJob(t.orgId, t.configId, t.deviceId);

it('persists a fit once as an ordinary indexed incremental with asynchronous attestation', async () => {
  const t = await trial();
  const publish = await dispatch(t);
  const first = await publish(fit);
  expect(first.snapshotDbId).toBeTruthy();
  expect(await publish(fit)).toMatchObject({applied: false, snapshotDbId: first.snapshotDbId});
  expect(await series(t)).toEqual([]);
  expect(await getTestDb().select().from(backupJobs).where(eq(backupJobs.id, t.jobId))).toMatchObject([{
    status: 'completed', seedOrdinal: null, seedSeriesId: null, seedSliceKind: null, seedBaseEpoch: null,
    seedResult: {uploadCountReported: true}, fileCount: 1, totalSize: 5, transferredSize: 0, referencedSize: 5,
  }]);
  expect(await getTestDb().select().from(backupSnapshots).where(eq(backupSnapshots.jobId, t.jobId)))
    .toMatchObject([{parentSnapshotId: t.base.id, coverageKind: null, isIncremental: true, size: 5, fileCount: 1}]);
  expect(await getTestDb().select().from(backupSnapshotFiles).where(eq(backupSnapshotFiles.snapshotDbId, first.snapshotDbId!))).toHaveLength(1);
  expect(await getTestDb().select().from(backupSnapshotAttestations).where(eq(backupSnapshotAttestations.jobId, t.jobId)))
    .toMatchObject([{status: 'pending', parentProviderSnapshotId: t.base.snapshotId}]);
});

it.each(['fit', 'checkpoint'])('publishes one competing checkpoint, replays it and retries the dropped first part as %s', async retryKind => {
  const t = await trial();
  const publish = await dispatch(t);
  const other = await dispatch(t, await next(t));
  const outcomes = await Promise.all([publish(checkpoint), other(checkpoint)]);
  const accepted = outcomes.findIndex(row => row.snapshotDbId !== null);
  expect(outcomes.filter(row => row.snapshotDbId)).toHaveLength(1);
  const id = outcomes[accepted]!.snapshotDbId!;
  expect(await (accepted === 0 ? publish : other)(checkpoint)).toMatchObject({applied: false, snapshotDbId: id});
  const rows = await series(t);
  expect(rows).toMatchObject([{...seedFingerprints(layout), phase: 'reconciling', epoch: 0, baseSnapshotDbId: t.base.id, pendingSnapshotDbId: id}]);
  const [attestation] = await getTestDb().select().from(backupSnapshotAttestations)
    .where(eq(backupSnapshotAttestations.snapshotDbId, id));
  expect(await defaultVerifyDeps.finish({attestationId: attestation!.id, snapshotDbId: id,
    status: 'mismatch', verifyError: 'manifest_digest_mismatch'})).toBe('mismatch');
  expect(await series(t)).toMatchObject([{pendingSnapshotDbId: null, epoch: 0, nextOrdinal: 1}]);
  await getTestDb().update(backupSeedSeries).set({nextEligibleAt: new Date(0)}).where(eq(backupSeedSeries.id, rows[0]!.id));
  const retry = await dispatch(t, await next(t), rows[0]!.id);
  const retried = await retry(retryKind === 'fit' ? fit : checkpoint);
  expect(retried.snapshotDbId).toBeTruthy();
  expect(await series(t)).toMatchObject([{id: rows[0]!.id, epoch: 0, ...(retryKind === 'fit'
    ? {phase: 'superseded', pendingSnapshotDbId: null, closeReason: 'ordinary_backup_completed'}
    : {phase: 'reconciling', pendingSnapshotDbId: retried.snapshotDbId})}]);
});

it.each(['completed', 'moved', 'parent changed'] as const)('refuses a late result after %s', async reason => {
  const t = await trial();
  const publish = await dispatch(t);
  let owner = t.orgId;
  if (reason === 'moved') {
    const org = await createOrganization({partnerId: t.partnerId});
    owner = org.id;
    const site = await createSite({orgId: org.id});
    await getTestDb().execute(sql`UPDATE devices SET org_id = ${org.id}, site_id = ${site.id} WHERE id = ${t.deviceId}`);
  } else if (reason === 'completed') {
    const newer = await dispatch(t, await next(t));
    expect((await newer(fit)).snapshotDbId).toBeTruthy();
  } else {
    await getTestDb().update(backupJobs).set({baseSnapshotId: randomUUID()}).where(eq(backupJobs.id, t.jobId));
  }
  expect((await publish(reason === 'parent changed' ? fit : checkpoint, owner)).snapshotDbId).toBeNull();
  expect(await series(t)).toEqual([]);
  expect(await getTestDb().select().from(backupJobs).where(eq(backupJobs.id, t.jobId)))
    .toMatchObject([{orgId: owner, status: 'failed', errorLog: expect.stringMatching(/retry/i)}]);
  expect(await getTestDb().select().from(backupSnapshots).where(eq(backupSnapshots.jobId, t.jobId))).toEqual([]);
});
