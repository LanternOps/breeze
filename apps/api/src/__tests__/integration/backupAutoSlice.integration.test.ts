import './setup';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { eq, sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  backupJobs, backupSeedSeries, backupSnapshotAttestations, backupSnapshotFiles, backupSnapshots,
  backupStorageSessions, devices, STALE_BACKUP_REAP_MARKER,
} from '../../db/schema';
import { autoPublicationRefusal } from '../../services/backupAutoSlice';
import { settlePendingSeedSnapshot } from '../../services/backupSeedPromotion';
import { applyBackupCommandResultToJob } from '../../services/backupResultPersistence';
import { prepareSeedDispatch, seedFingerprints, stampSeedDispatch } from '../../services/backupSeedBlock';
import { backupCommandResultSchema, type ParsedBackupCommandResult } from '../../routes/backup/resultSchemas';
import { checkSeedDelivery } from '../../services/backupProgressiveSeedingFlag';
import { backupSeedProtocolColumnWrite } from '../../services/backupHelperProtocols';
import { intentionalSeedStop } from '../../services/backupSeedOutcome';
import { CommandDeliveryDeferredError } from '../../services/commandDeliveryRefusal';
import { defaultVerifyDeps, verifySnapshotAttestation } from '../../services/backupAttestationVerify';
import { reserveNewSnapshotId } from '../../services/backupSnapshotIdReservations';
import { LEGACY_FLAT_ROOT } from '../../services/backupKeyLayout';
import { createOrganization, createSite } from './db-utils';
import { expectSqlState, orgContext, seedBackupJob, seedWriteDevice, seedWriteTenant, WRITE_IDENTITY, type WriteTenant } from './backupWriteFixtures';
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

const ordinary = {...echoes, seedDeclinedReason: 'ordinary_run'} as const;
const legacy = {...echoes, seedStopReason: 'base_unavailable'} as const;

async function trial(verifyBase = true) {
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
    if (verifyBase) await db.update(backupSnapshotAttestations).set({status: 'verified', verifiedAt: new Date()})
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
  const publish = (fields: ParsedBackupCommandResult, options: {
    owner?: string; device?: string; verified?: boolean; parent?: string | null; agentStatus?: string;
    manifest?: Buffer; source?: 'reconcile'; snapshot?: Partial<ParsedBackupCommandResult['snapshot']>;
  } = {}) => {
    const {owner = orgId, device = deviceId, verified = true, parent = base.snapshotId, manifest, source} = options;
    const statement = JSON.stringify({v: 1, snapshotId: id, jobId, agentId, dispatchedBaseSnapshotId: base.snapshotId,
      parentSnapshotId: parent, keyLayout: 'legacy_flat', objects: [{role: 'manifest', key: `snapshots/${id}/manifest.json`,
        sha256: manifest ? createHash('sha256').update(manifest).digest('hex') : digest, size: manifest?.length ?? 10}]});
    const result = backupCommandResultSchema.parse({
      snapshot: {id, baseSnapshotId: parent ?? undefined, formatVersion: parent ? 2 : 3, size: 5,
        files: [{sourcePath: 'data/a', backupPath: `snapshots/${id}/files/a`, size: 5}], ...options.snapshot},
      ...(source ? {} : {attestation: {statement}}), filesBackedUp: 1, bytesBackedUp: 5,
      ...(parent ? {referencedFiles: 1, referencedBytes: 5, uploadedBytes: 0} : {uploadedBytes: 5}), ...fields,
    });
    return withDbAccessContext(orgContext(owner), () => applyBackupCommandResultToJob({
      orgId: owner, deviceId: device, jobId, dispatchExpectationVerified: verified, resultStatus: 'completed', source,
      agentStatus: options.agentStatus ?? (fields.seedCoverageKind ? 'partial' : 'completed'), result,
    }));
  };
  return Object.assign(publish, {id, jobId});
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
  expect(await series(t)).toMatchObject([{id: rows[0]!.id, epoch: 0, phase: 'reconciling',
    pendingSnapshotDbId: retried.snapshotDbId, closedAt: null, baseSnapshotDbId: t.base.id}]);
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
  expect((await publish(reason === 'parent changed' ? fit : checkpoint, {owner})).snapshotDbId).toBeNull();
  expect(await series(t)).toEqual([]);
  expect(await getTestDb().select().from(backupJobs).where(eq(backupJobs.id, t.jobId)))
    .toMatchObject([{orgId: owner, status: 'failed',
      errorLog: reason === 'completed' ? expect.not.stringMatching(/retry/i) : expect.stringMatching(/retry/i),
      seedResult: {autoRefusal: reason === 'completed' ? 'newer_backup' : reason === 'moved' ? 'device_changed' : 'parent_mismatch'}}]);
  expect(await getTestDb().select().from(backupSnapshots).where(eq(backupSnapshots.jobId, t.jobId))).toEqual([]);
});

type Trial = Awaited<ReturnType<typeof trial>>;
const job = async (id: string) => (await getTestDb().select().from(backupJobs).where(eq(backupJobs.id, id)))[0]!;
const snapshots = (id: string) => getTestDb().select().from(backupSnapshots).where(eq(backupSnapshots.jobId, id));

async function openSeries(t: Trial, phase: 'inventorying' | 'reconciling' = 'reconciling') {
  const [row] = await getTestDb().insert(backupSeedSeries).values({
    orgId: t.orgId, deviceId: t.deviceId, configId: t.configId, storageIdentity: WRITE_IDENTITY,
    phase, baseSnapshotDbId: phase === 'reconciling' ? t.base.id : null, ...seedFingerprints(layout),
  }).returning();
  return row!.id;
}

async function unstamp(id: string) {
  await getTestDb().update(backupJobs).set({
    seedSeriesId: null, seedOrdinal: null, seedBaseEpoch: null, seedSliceKind: null, seedResult: null,
  }).where(eq(backupJobs.id, id));
}

async function finish(snapshotDbId: string, status: 'verified' | 'mismatch') {
  const [att] = await getTestDb().select().from(backupSnapshotAttestations)
    .where(eq(backupSnapshotAttestations.snapshotDbId, snapshotDbId));
  expect(att?.status).toBe('pending');
  expect(await defaultVerifyDeps.finish({attestationId: att!.id, snapshotDbId, status,
    verifyError: status === 'verified' ? null : 'manifest_digest_mismatch'})).toBe(status);
}

it.each([
  {kind: 'declined incremental', fields: ordinary, full: false},
  {kind: 'declined full', fields: ordinary, full: true},
  {kind: 'legacy full', fields: legacy, full: true},
])('records a $kind as an ordinary backup', async ({fields, full}) => {
  const t = await trial();
  const publish = await dispatch(t);
  const out = await publish(fields, {parent: full ? null : t.base.snapshotId});
  expect(out.snapshotDbId).toBeTruthy();
  expect(await job(t.jobId)).toMatchObject({status: 'completed', seedSeriesId: null, seedOrdinal: null});
  expect(await snapshots(t.jobId)).toMatchObject([{snapshotId: publish.id, coverageKind: null,
    parentSnapshotId: full ? null : t.base.id, isIncremental: !full}]);
  expect(await series(t)).toEqual([]);
});

it.each(['ordinary', 'older seed'])('keeps the original full fallback for an %s job', async kind => {
  const t = await trial();
  const publish = await dispatch(t);
  if (kind === 'ordinary') await unstamp(t.jobId);
  else await getTestDb().update(backupJobs).set({seedSliceKind: 'seed', seedResult: {dispatch: seedFingerprints(layout)}})
    .where(eq(backupJobs.id, t.jobId));
  await publish(kind === 'ordinary' ? {} : legacy, {parent: null, snapshot: {formatVersion: 1}});
  expect(await job(t.jobId)).toMatchObject({status: 'completed'});
  expect(await snapshots(t.jobId)).toMatchObject([{isIncremental: false, parentSnapshotId: null, coverageKind: null}]);
});

it.each([
  {kind: 'fit', fields: fit, full: false, verdict: 'verified'},
  {kind: 'fit', fields: fit, full: false, verdict: 'mismatch'},
  {kind: 'partial', fields: {...fit, errorCount: 3}, full: false, verdict: 'mismatch'},
  {kind: 'declined incremental', fields: ordinary, full: false, verdict: 'verified'},
  {kind: 'declined full', fields: ordinary, full: true, verdict: 'verified'},
  {kind: 'declined full', fields: ordinary, full: true, verdict: 'mismatch'},
  {kind: 'legacy full', fields: legacy, full: true, verdict: 'verified'},
  {kind: 'legacy full', fields: legacy, full: true, verdict: 'mismatch'},
] as const)('keeps the base pending verification of a $kind retry ($verdict)', async ({kind, fields, full, verdict}) => {
  const t = await trial();
  const seriesId = await openSeries(t);
  const retry = await dispatch(t, t.jobId, seriesId);
  const status = kind === 'partial' ? 'partial' : 'completed';
  const {snapshotDbId} = await retry(fields, {parent: full ? null : t.base.snapshotId, agentStatus: status});
  expect(snapshotDbId).toBeTruthy();
  expect(await job(t.jobId)).toMatchObject({status});
  expect(await snapshots(t.jobId)).toMatchObject([{id: snapshotDbId, coverageKind: null, integrityStatus: 'pending'}]);
  const open = {id: seriesId, phase: 'reconciling', epoch: 0, closedAt: null, baseSnapshotDbId: t.base.id, hold: null};
  expect(await series(t)).toMatchObject([{...open, pendingSnapshotDbId: snapshotDbId}]);
  await finish(snapshotDbId!, verdict);
  if (verdict === 'verified') {
    expect(await series(t)).toMatchObject([{id: seriesId, pendingSnapshotDbId: null, phase: 'protected',
      closedAt: expect.any(Date), closeReason: 'selection_complete', baseSnapshotDbId: snapshotDbId}]);
  } else {
    expect(await series(t)).toMatchObject([{...open, pendingSnapshotDbId: null, nextOrdinal: 1}]);
    expect(await snapshots(t.jobId)).toMatchObject([{integrityStatus: 'attestation_failed', seedDroppedAt: expect.any(Date)}]);
    expect(await job(t.jobId)).toMatchObject({status: 'failed'});
  }
});

it.each([
  {auto: true, hours: null}, {auto: true, hours: 107}, {auto: true, hours: 108},
  {auto: false, hours: null}, {auto: false, hours: 107},
])('respects late publication after reaping (automatic $auto, hours abandoned $hours)', async ({auto, hours}) => {
  const t = await trial();
  const publish = await dispatch(t);
  if (!auto) await unstamp(t.jobId);
  await getTestDb().update(backupJobs).set({status: 'failed', errorLog: `${STALE_BACKUP_REAP_MARKER} no progress`,
    publishLeaseExpiresAt: new Date(Date.now() + 86400000)}).where(eq(backupJobs.id, t.jobId));
  if (hours !== null) await getTestDb().execute(sql`UPDATE backup_snapshot_id_reservations
    SET state = 'abandoned', updated_at = now() - ${hours}::int * interval '1 hour' WHERE snapshot_id = ${publish.id}`);
  const out = await publish(auto ? fit : {});
  if (hours === 108) {
    expect(out.snapshotDbId).toBeNull();
    expect(await snapshots(t.jobId)).toEqual([]);
    expect((await job(t.jobId)).status).toBe('failed');
  } else {
    expect(out.snapshotDbId).toBeTruthy();
    expect(await snapshots(t.jobId)).toMatchObject([{id: out.snapshotDbId, snapshotId: publish.id}]);
    expect((await job(t.jobId)).status).toBe('completed');
  }
});

it.each([undefined, null, 0])('checks a first-backup delivery after capability report %s', async reported => {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
  try {
    const t = await trial();
    const seriesId = await openSeries(t, 'inventorying');
    await getTestDb().update(devices).set({backupSeedProtocolVersion: backupSeedProtocolColumnWrite(reported)})
      .where(eq(devices.id, t.deviceId));
    await getTestDb().update(backupJobs).set({seedSeriesId: seriesId, seedOrdinal: 1, seedBaseEpoch: 0,
      seedSliceKind: 'seed', seedResult: {dispatch: seedFingerprints(layout)}}).where(eq(backupJobs.id, t.jobId));
    const delivery = checkSeedDelivery(t.jobId, t.deviceId);
    if (reported !== null) {
      expect(await delivery).toBe('helper_downgraded');
      expect(await job(t.jobId)).toMatchObject({status: 'cancelled'});
      expect(await series(t)).toMatchObject([{hold: 'helper_downgraded'}]);
    } else {
      await expect(delivery).rejects.toBeInstanceOf(CommandDeliveryDeferredError);
      expect(await job(t.jobId)).toMatchObject({status: 'running', seedSeriesId: seriesId, errorLog: null});
      expect(await series(t)).toMatchObject([{hold: null}]);
      expect(await checkSeedDelivery(t.jobId, t.deviceId, 1)).toBeNull();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  {name: 'wrong ordinal', fields: {...fit, seedOrdinal: 2}},
  {name: 'wrong epoch', fields: {...fit, seedBaseEpoch: 1}},
  {name: 'wrong series', fields: {...fit, seedSeriesId: randomUUID()}},
  {name: 'wrong job', fields: {...fit, jobId: randomUUID()}},
  {name: 'conflicting snapshot ids', fields: {...fit, snapshotId: randomUUID()}},
  {name: 'unreserved snapshot', fields: fit, options: {snapshot: {id: randomUUID()}}},
  {name: 'fit with coverage', fields: {...fit, seedCoverageKind: 'seed_checkpoint'}},
  {name: 'fit with nested coverage', fields: fit, options: {snapshot: {coverageKind: 'selection_complete'}}},
  {name: 'fit with the wrong parent', fields: fit, options: {parent: randomUUID()}},
  {name: 'fit without a parent', fields: fit, options: {parent: null}},
  {name: 'fit without dispatch expectation', fields: fit, options: {verified: false}},
  {name: 'decline without dispatch expectation', fields: ordinary, options: {verified: false}},
  {name: 'decline with a different parent', fields: ordinary, options: {parent: randomUUID()}},
  {name: 'decline with coverage', fields: ordinary, options: {snapshot: {coverageKind: 'seed_checkpoint'}}},
  {name: 'decline with fit', fields: {...fit, ...ordinary}},
  {name: 'legacy fallback with parent', fields: legacy},
  {name: 'legacy fallback without dispatch expectation', fields: legacy, options: {verified: false, parent: null}},
  {name: 'echoes alone', fields: echoes},
  {name: 'missing echoes', fields: {}},
  {name: 'checkpoint without dispatch expectation', fields: checkpoint, options: {verified: false}},
  {name: 'checkpoint without cutoff', fields: {...checkpoint, seedCutoffAt: undefined}},
  {name: 'checkpoint claiming completion', fields: {...checkpoint, seedCoverageKind: 'selection_complete'}},
  {name: 'checkpoint with the wrong base count', fields: {...checkpoint, seedFilesCarried: 2}},
] as const)('refuses $name', async entry => {
  const t = await trial();
  const publish = await dispatch(t);
  const result = await publish(entry.fields, 'options' in entry ? entry.options : {});
  expect(result.snapshotDbId).toBeNull();
  expect(await snapshots(t.jobId)).toEqual([]);
  expect(await series(t)).toEqual([]);
  expect(await job(t.jobId)).toMatchObject({status: 'failed', errorLog: expect.any(String)});
});

it.each(['unstamped', 'cancelled', 'failed', 'other device', 'other organization'])('leaves no fit for %s', async kind => {
  const t = await trial();
  const publish = await dispatch(t);
  if (kind === 'unstamped') await unstamp(t.jobId);
  if (kind === 'cancelled' || kind === 'failed') {
    await getTestDb().update(backupJobs).set({status: kind, errorLog: 'Stopped'}).where(eq(backupJobs.id, t.jobId));
  }
  const owner = kind === 'other organization' ? (await seedWriteTenant()).orgId : t.orgId;
  const device = kind === 'other device' ? await seedWriteDevice(t.orgId, t.siteId) : t.deviceId;
  const before = await job(t.jobId);
  expect((await publish(fit, {device, owner})).snapshotDbId).toBeNull();
  expect(await snapshots(t.jobId)).toEqual([]);
  expect(await series(t)).toEqual([]);
  if (kind === 'unstamped') expect((await job(t.jobId)).status).toBe('failed');
  else expect(await job(t.jobId)).toEqual(before);
});

it('accepts a fit without an attestation as an ordinary backup', async () => {
  const t = await trial();
  const publish = await dispatch(t);
  expect((await publish({...fit, attestation: undefined})).snapshotDbId).toBeTruthy();
  expect(await snapshots(t.jobId)).toMatchObject([{coverageKind: null, parentSnapshotId: t.base.id}]);
  expect(await series(t)).toEqual([]);
});

it.each(['ordinary', 'fit', 'declined'])('keeps a %s snapshot when its attestation cannot be read', async kind => {
  const t = await trial();
  const publish = await dispatch(t);
  if (kind === 'ordinary') await unstamp(t.jobId);
  expect((await publish({...(kind === 'fit' ? fit : kind === 'declined' ? ordinary : {}), attestation: {statement: '{"v":2}'}})).snapshotDbId).toBeTruthy();
  expect(await job(t.jobId)).toMatchObject({status: 'completed'});
  expect(await snapshots(t.jobId)).toHaveLength(1);
});

it.each(['mismatch', 'retired', 'dropped'])('rejects a fit with an unavailable base (%s)', async reason => {
  // A verified attestation is immutable. Exercise mismatch by deciding a pending
  // attestation after the dispatch stamp has been written.
  const t = await trial(reason !== 'mismatch');
  const publish = await dispatch(t);
  if (reason === 'mismatch') await finish(t.base.id, 'mismatch');
  if (reason === 'retired') await getTestDb().execute(sql`INSERT INTO backup_snapshot_retirements
    (org_id, storage_identity, snapshot_id, backup_type, reason) VALUES (${t.orgId}, ${WRITE_IDENTITY}, ${t.base.snapshotId}, 'file', 'expired')`);
  if (reason === 'dropped') await getTestDb().update(backupSnapshots).set({seedDroppedAt: new Date()})
    .where(eq(backupSnapshots.id, t.base.id));
  expect((await publish(fit)).snapshotDbId).toBeNull();
  expect((await job(t.jobId)).status).toBe('failed');
  expect(await snapshots(t.jobId)).toEqual([]);
});

it('accepts one of eight concurrent fits for one selection', async () => {
  const t = await trial();
  const runs = [await dispatch(t)];
  while (runs.length < 8) runs.push(await dispatch(t, await next(t)));
  const outcomes = await Promise.all(runs.map(publish => publish(fit)));
  expect(outcomes.filter(out => out.snapshotDbId)).toHaveLength(1);
  const stored = await Promise.all(runs.map(run => snapshots(run.jobId)));
  expect(stored.flat()).toHaveLength(1);
  expect(await series(t)).toEqual([]);
}, 30_000);

it('publishes only one of a competing fit and checkpoint', async () => {
  const t = await trial();
  const a = await dispatch(t);
  const b = await dispatch(t, await next(t));
  const outcomes = await Promise.all([a(fit), b(checkpoint)]);
  expect(outcomes.filter(out => out.snapshotDbId)).toHaveLength(1);
  expect(await series(t)).toHaveLength(outcomes[1].snapshotDbId ? 1 : 0);
}, 30_000);

it('rolls back the checkpoint and series together, leaving the job ready to retry', async () => {
  const t = await trial();
  const publish = await dispatch(t);
  const before = await job(t.jobId);
  await expect(withDbAccessContext(orgContext(t.orgId), async () => {
    expect((await publish(checkpoint)).snapshotDbId).toBeTruthy();
    throw new Error('Roll back publication');
  })).rejects.toThrow('Roll back publication');
  expect(await job(t.jobId)).toEqual(before);
  expect(await series(t)).toEqual([]);
  expect(await snapshots(t.jobId)).toEqual([]);
  const retried = await publish(checkpoint);
  expect(retried.snapshotDbId).toBeTruthy();
  expect(await series(t)).toMatchObject([{pendingSnapshotDbId: retried.snapshotDbId}]);
});

it('allows a heartbeat update and holds the device for publication until commit', async () => {
  const t = await trial();
  const publish = await dispatch(t);
  const current = await job(t.jobId);
  // Observe the publication lock before the snapshot insert takes its own FK locks.
  await withDbAccessContext(orgContext(t.orgId), () => db.transaction(async tx => {
    expect(await autoPublicationRefusal(tx, current, {
      ...fit, snapshot: {id: publish.id, baseSnapshotId: t.base.snapshotId, formatVersion: 2},
    }, t.orgId, false)).toBeNull();
    await getTestDb().transaction(async tx => {
      await tx.execute(sql`SET LOCAL lock_timeout = '700ms'`);
      const changed = await tx.update(devices).set({lastSeenAt: new Date()}).where(eq(devices.id, t.deviceId))
        .returning({id: devices.id});
      expect(changed).toEqual([{id: t.deviceId}]);
    });
    expect(await expectSqlState(() => getTestDb().transaction(async tx => {
      await tx.execute(sql`SET LOCAL lock_timeout = '700ms'`);
      await tx.execute(sql`SELECT id FROM devices WHERE id = ${t.deviceId} FOR UPDATE`);
    }))).toBe('55P03');
  }));
}, 15_000);

it.each(['stop', 'ordinary stop', 'wrong ordinal', 'refused deferral'])('classifies an epoch-zero retry (%s)', async kind => {
  const t = await trial();
  const seriesId = await openSeries(t);
  await dispatch(t, t.jobId, seriesId);
  if (kind === 'ordinary stop') await getTestDb().update(backupJobs).set({seedResult: {dispatch: seedFingerprints(layout)}})
    .where(eq(backupJobs.id, t.jobId));
  const refused = kind === 'refused deferral';
  const intentional = kind === 'stop' || kind === 'ordinary stop';
  await withDbAccessContext(orgContext(t.orgId), () => applyBackupCommandResultToJob({
    orgId: t.orgId, deviceId: t.deviceId, jobId: t.jobId, dispatchExpectationVerified: true,
    resultStatus: refused ? 'completed' : 'failed', agentStatus: refused ? 'completed' : 'stopped',
    result: {...echoes, seedSeriesId: kind === 'ordinary stop' ? seriesId : null, seedOrdinal: intentional ? 1 : 7,
      seedStopReason: refused ? 'deferred_for_update' : 'stop_requested', error: 'Backup stopped'},
  }));
  const [out] = await getTestDb().select({intentional: intentionalSeedStop(), status: backupJobs.status,
    errorLog: backupJobs.errorLog, series: backupJobs.seedSeriesId}).from(backupJobs).where(eq(backupJobs.id, t.jobId));
  expect(out).toMatchObject({status: 'failed', intentional, series: seriesId});
  if (refused) expect(out!.errorLog).toMatch(/retry/i);
});

it('rejects a checkpoint manifest during verification of a reported fit', async () => {
  const t = await trial();
  const publish = await dispatch(t);
  const {id} = publish;
  const manifest = Buffer.from(JSON.stringify({id, timestamp: new Date().toISOString(), size: 5, formatVersion: 2,
    files: [{sourcePath: 'data/a', backupPath: `snapshots/${id}/files/a`, size: 5}], baseSnapshotId: t.base.snapshotId,
    coverageKind: 'seed_checkpoint', coverage: {seriesId: null, ordinal: 1}}));
  const out = await publish(fit, {manifest});
  expect(out.snapshotDbId).toBeTruthy();
  await getTestDb().execute(sql`UPDATE backup_snapshot_id_reservations SET state = 'published', sealed_until = now()
    WHERE snapshot_id = ${id}`);
  expect(await verifySnapshotAttestation(out.snapshotDbId!, {
    ...defaultVerifyDeps, openObject: async () => Readable.from([manifest]),
  })).toMatchObject({outcome: 'mismatch', reason: 'seed_coverage_mismatch'});
  expect(await snapshots(t.jobId)).toMatchObject([{coverageKind: null, integrityStatus: 'attestation_failed'}]);
});

it.each([undefined, 'seed_checkpoint', 'selection_complete'] as const)(
  'recovers a lost result only without manifest coverage (%s)', async coverageKind => {
    const t = await trial();
    const publish = await dispatch(t);
    await getTestDb().update(backupJobs).set({status: 'failed', errorLog: STALE_BACKUP_REAP_MARKER})
      .where(eq(backupJobs.id, t.jobId));
    const out = await publish({}, {source: 'reconcile', verified: false, snapshot: {coverageKind}});
    if (coverageKind) {
      expect(out.snapshotDbId).toBeNull();
      expect(await snapshots(t.jobId)).toEqual([]);
    } else {
      expect(out.snapshotDbId).toBeTruthy();
      expect(await snapshots(t.jobId)).toMatchObject([{id: out.snapshotDbId, resultProvenance: 'reconcile',
        parentSnapshotId: t.base.id, coverageKind: null, integrityStatus: 'unattested'}]);
      expect(await job(t.jobId)).toMatchObject({status: 'completed', seedSeriesId: null, seedOrdinal: null});
    }
    expect(await series(t)).toEqual([]);
  },
);

it('checks the original parent again when settling a verified retry', async () => {
  const t = await trial();
  const seriesId = await openSeries(t);
  const publish = await dispatch(t, t.jobId, seriesId);
  const {snapshotDbId} = await publish(fit);
  await getTestDb().update(backupJobs).set({baseSnapshotId: randomUUID()}).where(eq(backupJobs.id, t.jobId));
  await finish(snapshotDbId!, 'verified');
  expect(await series(t)).toMatchObject([{closedAt: null, pendingSnapshotDbId: null, baseSnapshotDbId: t.base.id}]);
  expect(await job(t.jobId)).toMatchObject({status: 'failed'});
});

it.each([false, true])('adopts an ordinary manifest after command failure (retry %s)', async retry => {
  const t = await trial();
  const seriesId = retry ? await openSeries(t) : undefined;
  const publish = await dispatch(t, t.jobId, seriesId);
  await withDbAccessContext(orgContext(t.orgId), () => applyBackupCommandResultToJob({
    orgId: t.orgId, deviceId: t.deviceId, jobId: t.jobId, dispatchExpectationVerified: true,
    resultStatus: 'failed', agentStatus: 'failed', result: echoes,
  }));
  expect(await job(t.jobId)).toMatchObject({status: 'failed', seedResult: {dispatch: {autoSlice: true}}});
  const adopted = await publish({}, {source: 'reconcile', verified: false});
  expect(adopted.snapshotDbId).toBeTruthy();
  expect(await job(t.jobId)).toMatchObject({status: 'completed'});
  if (seriesId) expect(await series(t)).toMatchObject([{pendingSnapshotDbId: adopted.snapshotDbId}]);
});

it.each(['fit', 'decline', 'adopted'])('preserves a %s retry until late verification', async kind => {
  const t = await trial();
  const id = await openSeries(t);
  const publish = await dispatch(t, t.jobId, id);
  if (kind === 'adopted') await getTestDb().update(backupJobs).set({status: 'failed'}).where(eq(backupJobs.id, t.jobId));
  const outcome = kind === 'adopted' ? await publish({}, {source: 'reconcile', verified: false})
    : await publish(kind === 'fit' ? fit : ordinary);
  expect(outcome.snapshotDbId).toBeTruthy();
  await getTestDb().update(backupSeedSeries).set({pendingSince: new Date(0)}).where(eq(backupSeedSeries.id, id));
  const expired = Date.now();
  await settlePendingSeedSnapshot(id, outcome.snapshotDbId!, 'monitor');
  expect(+(await series(t))[0]!.nextEligibleAt!).toBeGreaterThanOrEqual(expired + 86_400_000);
  expect(await series(t)).toMatchObject([{pendingSnapshotDbId: null, closedAt: null}]);
  expect(await snapshots(t.jobId)).toMatchObject([{seedDroppedAt: null}]);
  expect(await job(t.jobId)).toMatchObject({status: 'completed'});
  if (kind === 'adopted') await publish(fit);
  await finish(outcome.snapshotDbId!, 'verified');
  expect(await series(t)).toMatchObject([{closeReason: 'selection_complete', baseSnapshotDbId: outcome.snapshotDbId}]);
});

it.each(['stalled', 'paused', 'unsupported_destination'])('closes a %s later series only on verified ordinary completion', async hold => {
  const t = await trial();
  const publish = await dispatch(t);
  await unstamp(t.jobId);
  const id = await openSeries(t);
  await getTestDb().update(backupSeedSeries).set({hold}).where(eq(backupSeedSeries.id, id));
  const {snapshotDbId} = await publish({});
  expect(await series(t)).toMatchObject([{closedAt: null}]);
  await finish(snapshotDbId!, 'verified');
  expect(await series(t)).toMatchObject([{closeReason: 'selection_complete', closedAt: expect.any(Date)}]);
});

it.each([false, true])('finishes skipped ordinary runs without publishing (retry %s)', async retry => {
  const t = await trial();
  const id = retry ? await openSeries(t) : undefined;
  await dispatch(t, t.jobId, id);
  const now = Date.now();
  await withDbAccessContext(orgContext(t.orgId), () => applyBackupCommandResultToJob({
    orgId: t.orgId, deviceId: t.deviceId, jobId: t.jobId, dispatchExpectationVerified: true,
    resultStatus: 'completed', agentStatus: 'skipped', result: {...ordinary, uploadedBytes: 0, filesBackedUp: 0},
  }));
  expect(await job(t.jobId)).toMatchObject({status: 'completed', seedSeriesId: null, seedOrdinal: null});
  expect(await snapshots(t.jobId)).toEqual([]);
  const rows = await series(t);
  if (!retry) expect(rows).toEqual([]);
  else {
    expect(rows).toMatchObject([{closedAt: null, pendingSnapshotDbId: null, hold: null}]);
    expect(rows[0]!.nextEligibleAt!.getTime()).toBeGreaterThan(now + 300_000);
  }
});

it.each(['fit', 'decline', 'adopted', 'checkpoint'])('handles a %s after an ordinary verification closed the retry series', async kind => {
  const t = await trial();
  const other = await dispatch(t);
  await unstamp(t.jobId);
  const id = await openSeries(t);
  const complete = await other({});
  const retry = await dispatch(t, await next(t), id);
  await finish(complete.snapshotDbId!, 'verified');
  expect(await series(t)).toMatchObject([{closeReason: 'selection_complete'}]);
  if (kind === 'adopted') await getTestDb().update(backupJobs).set({status: 'failed'}).where(eq(backupJobs.id, retry.jobId));
  const outcome = kind === 'adopted' ? await retry({}, {source: 'reconcile', verified: false})
    : await retry(kind === 'fit' ? fit : kind === 'decline' ? ordinary : checkpoint);
  if (kind === 'checkpoint') {
    expect(outcome.snapshotDbId).toBeNull();
    expect(await job(retry.jobId)).toMatchObject({status: 'failed'});
  } else {
    expect(outcome.snapshotDbId).toBeTruthy();
    expect(await job(retry.jobId)).toMatchObject({status: 'completed', seedSeriesId: null, seedOrdinal: null});
    expect(await snapshots(retry.jobId)).toMatchObject([{seedSeriesId: null, coverageKind: null, parentSnapshotId: t.base.id}]);
  }
  expect(await series(t)).toMatchObject([{id, baseSnapshotDbId: complete.snapshotDbId, pendingSnapshotDbId: null}]);
});

it('waits for the next weekly occurrence when verification remains undecided', async () => {
  const t = await trial();
  const {configurationPolicies, configPolicyAssignments, configPolicyFeatureLinks, configPolicyBackupSettings} =
    await import('../../db/schema');
  const fixture = getTestDb();
  const [policy] = await fixture.insert(configurationPolicies).values({orgId: t.orgId, name: 'Weekly'}).returning();
  const [link] = await fixture.insert(configPolicyFeatureLinks).values({
    configPolicyId: policy!.id, featureType: 'backup',
  }).returning();
  const featureLinkId = link!.id;
  await fixture.insert(configPolicyBackupSettings).values({orgId: t.orgId, featureLinkId, destinationConfigId: t.configId,
    schedule: {frequency: 'weekly', dayOfWeek: 2, time: '05:35', timezone: 'UTC'}, targets: {paths: ['data']}});
  await fixture.insert(configPolicyAssignments).values({configPolicyId: policy!.id, level: 'device', targetId: t.deviceId});
  const id = await openSeries(t);
  await fixture.update(backupSeedSeries).set({featureLinkId}).where(eq(backupSeedSeries.id, id));
  await fixture.update(backupJobs).set({featureLinkId}).where(eq(backupJobs.deviceId, t.deviceId));
  const retry = await dispatch(t, t.jobId, id);
  const out = await retry(fit);
  expect(out.snapshotDbId).toBeTruthy();
  await fixture.update(backupSeedSeries).set({pendingSince: new Date(0)}).where(eq(backupSeedSeries.id, id));
  const now = Date.now();
  await settlePendingSeedSnapshot(id, out.snapshotDbId!, 'monitor');
  const due = (await series(t))[0]!.nextEligibleAt!;
  expect(+due).toBeGreaterThan(now);
  expect(due.getUTCDay()).toBe(2);
  expect(due.toISOString()).toContain('T05:35:00.000Z');
});
