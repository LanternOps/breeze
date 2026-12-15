import { createHash } from 'node:crypto';
import { __testOnly } from '../jobs/backupWorker';
import type { ParsedBackupCommandResult } from '../routes/backup/resultSchemas';
import { applyBackupCommandResultToJob } from './backupResultPersistence';
import { defaultVerifyDeps } from './backupAttestationVerify';
import * as promotion from './backupSeedPromotion';
import { settlePendingSeedSnapshot } from './backupSeedPromotion';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withDbTransaction, withSystemDbAccessContext } from '../db';
import {
  backupSeedSeries, backupSnapshots, backupSnapshotAttestations,
  backupConfigs,
  backupJobs,
  devices,
  organizations,
  partners,
  sites,
} from '../db/schema';
import { getTestDb } from '../__tests__/integration/setup';
import { applyBackupProgress, applyBackupStartedAck } from './backupProgress';

// Real-Postgres proof for the queue lifecycle guards in applyBackupProgress /
// applyBackupStartedAck (#4923). The mocked unit suite only substring-matches
// the generated `CASE WHEN last_progress_at IS NULL ...` fragments; it cannot
// tell a wrong cast, inverted branch, or lost race from a correct one. This
// drives the production functions against the migrated schema (real
// backup_status enum, real devices join for the agent ownership check).
const runDb = describe.runIf(!!process.env.DATABASE_URL);

runDb('backup queue lifecycle (real PostgreSQL)', () => {
  // The shared integration setup truncates between tests, so every test
  // seeds its own partner → org → site → device → config chain.
  async function seedFixture() {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const agentId = `queue-agent-${unique}`;
    return withSystemDbAccessContext(async () => {
      const [partner] = await db
        .insert(partners)
        .values({ name: `Queue Partner ${unique}`, slug: `queue-partner-${unique}`, type: 'msp', plan: 'pro', status: 'active' })
        .returning({ id: partners.id });
      const [org] = await db
        .insert(organizations)
        .values({ currencyCode: 'USD', partnerId: partner!.id, name: `Queue Org ${unique}`, slug: `queue-org-${unique}`, type: 'customer', status: 'active' })
        .returning({ id: organizations.id });
      const [site] = await db.insert(sites).values({ orgId: org!.id, name: `Queue Site ${unique}` }).returning({ id: sites.id });
      const [device] = await db
        .insert(devices)
        .values({
          orgId: org!.id,
          siteId: site!.id,
          agentId,
          hostname: `queue-host-${unique}`,
          osType: 'windows',
          osVersion: '2022',
          architecture: 'x86_64',
          agentVersion: '0.110.0',
          backupVersion: '0.110.0',
          status: 'online',
        })
        .returning({ id: devices.id });
      const [config] = await db
        .insert(backupConfigs)
        .values({ orgId: org!.id, name: `Queue Config ${unique}`, type: 'file', provider: 'local', providerConfig: {} })
        .returning({ id: backupConfigs.id });
      return { unique, agentId, orgId: org!.id, configId: config!.id, deviceId: device!.id };
    });
  }
  type Fixture = Awaited<ReturnType<typeof seedFixture>>;

  /** Fresh job row in the given status; dispatch-time running marker optional. */
  async function seedJob(
    f: Fixture, status: 'pending' | 'running', startedAt: Date | null, type: 'manual' | 'scheduled' = 'manual',
  ): Promise<string> {
    return withSystemDbAccessContext(async () => {
      const [job] = await db
        .insert(backupJobs)
        .values({ orgId: f.orgId, configId: f.configId, deviceId: f.deviceId, status, type, startedAt, lastProgressAt: null })
        .returning({ id: backupJobs.id });
      return job!.id;
    });
  }
  const row = (jobId: string) => withSystemDbAccessContext(async () => {
    const [r] = await db.select().from(backupJobs).where(eq(backupJobs.id, jobId));
    return r!;
  });
  const progress = (f: Fixture, jobId: string, phase: string, who = f.agentId) =>
    withSystemDbAccessContext(() => applyBackupProgress({ agentId: who, commandId: jobId, progress: { phase } }));
  const admission = (f: Fixture, jobId: string) =>
    withSystemDbAccessContext(() => applyBackupStartedAck({ jobId, deviceId: f.deviceId, queued: true }));

  it('queued admission demotes the dispatch-time running marker; starting promotes once; late queued pings never reset it', async () => {
    // backupWorker's post-send write marks the row running/startedAt before
    // the helper has admitted it.
    const f = await seedFixture();
    const jobId = await seedJob(f, 'running', new Date('2026-01-01T00:00:00Z'));

    expect(await admission(f, jobId)).toBe(true);
    let r = await row(jobId);
    expect(r.status).toBe('pending');
    expect(r.startedAt).toBeNull();
    // #2798: admission is liveness, not transfer progress.
    expect(r.lastKeepaliveAt).not.toBeNull();
    expect(r.lastProgressAt).toBeNull();

    expect(await progress(f, jobId, 'queued')).toMatchObject({ applied: true });
    r = await row(jobId);
    expect(r.status).toBe('pending');
    expect(r.startedAt).toBeNull();

    expect(await progress(f, jobId, 'starting')).toMatchObject({ applied: true });
    r = await row(jobId);
    expect(r.status).toBe('running');
    const started = r.startedAt;
    expect(started).toBeInstanceOf(Date);

    // A delayed duplicate admission / queued ping racing the start must not
    // demote or restamp the execution start.
    await Promise.all([admission(f, jobId), progress(f, jobId, 'queued'), progress(f, jobId, 'starting')]);
    r = await row(jobId);
    expect(r.status).toBe('running');
    expect(r.startedAt?.getTime()).toBe(started!.getTime());
  });

  it('starting before the admission ack wins, and a terminal row rejects every lifecycle signal', async () => {
    const f = await seedFixture();
    const jobId = await seedJob(f, 'pending', null);

    await progress(f, jobId, 'starting');
    const started = (await row(jobId)).startedAt;
    expect(started).toBeInstanceOf(Date);

    expect(await admission(f, jobId)).toBe(true);
    let r = await row(jobId);
    expect(r.status).toBe('running');
    expect(r.startedAt?.getTime()).toBe(started!.getTime());

    await withSystemDbAccessContext(() =>
      db.update(backupJobs).set({ status: 'completed', completedAt: new Date() }).where(eq(backupJobs.id, jobId)),
    );
    expect(await admission(f, jobId)).toBe(false);
    expect(await progress(f, jobId, 'queued')).toMatchObject({ applied: false, reason: 'terminal-status' });
    r = await row(jobId);
    expect(r.status).toBe('completed');
    expect(r.startedAt?.getTime()).toBe(started!.getTime());
  });

  it('legacy helper progress (no starting phase) promotes a pending row and stamps startedAt', async () => {
    const f = await seedFixture();
    const jobId = await seedJob(f, 'pending', null);
    expect(await progress(f, jobId, 'uploading')).toMatchObject({ applied: true });
    const r = await row(jobId);
    expect(r.status).toBe('running');
    expect(r.startedAt).toBeInstanceOf(Date);
  });

  it('#2798: a keepalive with unchanged counters refreshes liveness but never last_progress_at; only a real byte/file increase does', async () => {
    const f = await seedFixture();
    const jobId = await seedJob(f, 'running', new Date(Date.now() - 60 * 60 * 1000));
    const send = (p: Record<string, unknown>) =>
      withSystemDbAccessContext(() => applyBackupProgress({ agentId: f.agentId, commandId: jobId, progress: p }));
    const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
    const backdate = () => withSystemDbAccessContext(() =>
      db.update(backupJobs).set({ lastProgressAt: old, lastKeepaliveAt: old }).where(eq(backupJobs.id, jobId)),
    );
    const expectProgressAdvanced = async (advanced: boolean) => {
      const r = await row(jobId);
      // Liveness moves on every applied message, advanced or not.
      expect(r.lastKeepaliveAt!.getTime()).toBeGreaterThan(old.getTime());
      if (advanced) expect(r.lastProgressAt!.getTime()).toBeGreaterThan(old.getTime());
      else expect(r.lastProgressAt!.getTime()).toBe(old.getTime());
      return r;
    };

    // The whole-run keepalive during VSS/scan sends 0,0,0,0: alive, no progress.
    expect(await send({ current: 0, total: 0, filesDone: 0, filesTotal: 0 })).toMatchObject({ applied: true });
    let r = await row(jobId);
    expect(r.lastKeepaliveAt).toBeInstanceOf(Date);
    expect(r.lastProgressAt).toBeNull();

    await send({ phase: 'uploading', current: 100, total: 1000, filesDone: 1, filesTotal: 10 });
    r = await row(jobId);
    expect(r.lastProgressAt).toBeInstanceOf(Date);

    // The upload-loop keepalive re-sends the same counters (the wedged-upload
    // signature from the issue): liveness only.
    await backdate();
    await send({ phase: 'uploading', current: 100, total: 1000, filesDone: 1, filesTotal: 10 });
    await expectProgressAdvanced(false);

    // A bare ping with no counters: liveness only.
    await backdate();
    await send({});
    await expectProgressAdvanced(false);

    // Bytes advanced.
    await backdate();
    await send({ current: 200, filesDone: 1 });
    await expectProgressAdvanced(true);

    // Files advanced with bytes flat (e.g. empty files).
    await backdate();
    await send({ current: 200, filesDone: 2 });
    await expectProgressAdvanced(true);

    // A counter regression (journal resume restarting its count) is not
    // progress, but the new values are still stored so the next increase is
    // measured from them.
    await backdate();
    await send({ current: 50, filesDone: 0 });
    r = await expectProgressAdvanced(false);
    expect(r.transferredSize).toBe(50);
    expect(r.fileCount).toBe(0);
    await backdate();
    await send({ current: 60, filesDone: 0 });
    await expectProgressAdvanced(true);
  });

  it('#2798 upgrade: the migration seeds liveness on in-flight rows so the first post-upgrade ping keeps started_at', async () => {
    // A job running across the upgrade has last_progress_at (old liveness)
    // but no last_keepalive_at. Without the seed, the "first signal" guard
    // (last_keepalive_at IS NULL) would restamp its started_at.
    const f = await seedFixture();
    const started = new Date('2026-01-01T00:00:00Z');
    const lastPing = new Date(Date.now() - 60 * 1000);
    const runningId = await seedJob(f, 'running', started);
    const doneId = await seedJob(f, 'running', started);
    await withSystemDbAccessContext(async () => {
      await db.update(backupJobs).set({ lastProgressAt: lastPing, lastKeepaliveAt: null }).where(eq(backupJobs.id, runningId));
      await db.update(backupJobs).set({ status: 'completed', lastProgressAt: lastPing, lastKeepaliveAt: null }).where(eq(backupJobs.id, doneId));
    });

    const migration = readFileSync(
      resolve(__dirname, '../../migrations/2026-11-02-100400-backup-jobs-last-keepalive-at.sql'),
      'utf8',
    );
    // Replayed as the owner role, the way autoMigrate runs it.
    const replay = () => getTestDb().transaction(async (tx) => { await tx.execute(sql.raw(migration)); });
    await replay();

    let r = await row(runningId);
    expect(r.lastKeepaliveAt?.getTime()).toBe(lastPing.getTime());
    // Terminal history is left alone.
    expect((await row(doneId)).lastKeepaliveAt).toBeNull();

    await progress(f, runningId, 'uploading');
    r = await row(runningId);
    expect(r.startedAt?.getTime()).toBe(started.getTime());

    // Re-applying is a no-op.
    await replay();
    expect((await row(runningId)).startedAt?.getTime()).toBe(started.getTime());
  });

  it('rejects lifecycle messages from an agent that does not own the device', async () => {
    const f = await seedFixture();
    const jobId = await seedJob(f, 'pending', null);
    expect(await progress(f, jobId, 'starting', `other-agent-${f.unique}`)).toMatchObject({ applied: false, reason: 'agent-mismatch' });
    const r = await row(jobId);
    expect(r.status).toBe('pending');
    expect(r.lastProgressAt).toBeNull();
    expect(r.lastKeepaliveAt).toBeNull();
  });

  describe('progressive seeding', () => {
    const storageIdentity = 's3::seed-test';
    async function open() {
      const f = await seedFixture();
      return withSystemDbAccessContext(async () => {
        const {orgId, deviceId, configId} = f;
        const [series] = await db.insert(backupSeedSeries).values({
          orgId, deviceId, configId, storageIdentity, phase: 'inventorying',
          layoutFingerprint: 'a'.repeat(64), filterFingerprint: 'b'.repeat(64),
        }).returning();
        return {...f, seriesId: series!.id};
      });
    }
    type Selection = Awaited<ReturnType<typeof open>>;
    async function slice(f: Selection, baseSnapshotId: string | null = null) {
      const jobId = await seedJob(f, 'running', new Date());
      const seedOrdinal = baseSnapshotId ? 2 : 1;
      const stamp = {seedSeriesId: f.seriesId, seedOrdinal, seedBaseEpoch: seedOrdinal - 1};
      await withSystemDbAccessContext(() => db.update(backupJobs).set({
        ...stamp, seedSliceKind: 'seed', storageIdentity, baseSnapshotId,
      }).where(eq(backupJobs.id, jobId)));
      const snapshotId = 'snap-' + jobId;
      const bytes = Buffer.from(JSON.stringify({id: snapshotId, files: [], coverageKind: 'seed_checkpoint'}));
      const statement = JSON.stringify({
        v: 1, snapshotId, jobId, agentId: f.agentId, dispatchedBaseSnapshotId: baseSnapshotId,
        parentSnapshotId: baseSnapshotId, keyLayout: 'legacy_flat',
        objects: [{role: 'manifest', key: `snapshots/${snapshotId}/manifest.json`,
          sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length}],
      });
      const result = {
        ...stamp, snapshotId, filesBackedUp: 2, attestation: {statement}, seedCoverageKind: 'seed_checkpoint' as const,
        seedCaptureStartedAt: '2026-12-14T00:00:00Z', seedCaptureEndedAt: '2026-12-14T00:01:00Z',
        seedFilesCovered: 2, seedBytesCovered: 10, seedFilesInventoried: 5, seedBytesInventoried: 20,
        seedFilesCarried: baseSnapshotId ? 2 : 0, seedFilesReplaced: 0, seedFilesDroppedDeleted: 0,
        seedFilesDroppedByFilter: 0, seedInventoryComplete: false, seedStopReason: 'slice_time' as const,
        seedUnknownSubtrees: 0, seedOutstandingFiles: 0, seedLiveRoots: 0,
      };
      const publish = (body: ParsedBackupCommandResult = result, source: 'agent' | 'reconcile' = 'agent') =>
        withSystemDbAccessContext(() => applyBackupCommandResultToJob({
          jobId, deviceId: f.deviceId, orgId: f.orgId, source, dispatchExpectationVerified: true,
          resultStatus: 'completed', result: body,
        }));
      return {jobId, snapshotId, result, publish};
    }
    const series = (f: Selection) => withSystemDbAccessContext(async () =>
      (await db.select().from(backupSeedSeries).where(eq(backupSeedSeries.id, f.seriesId)))[0]!);
    async function decide(snapshotDbId: string, status: 'verified' | 'mismatch') {
      const [att] = await withSystemDbAccessContext(() => db.select().from(backupSnapshotAttestations)
        .where(eq(backupSnapshotAttestations.snapshotDbId, snapshotDbId)));
      expect(att?.status).toBe('pending');
      expect(await defaultVerifyDeps.finish({attestationId: att!.id, snapshotDbId, status,
        verifyError: status === 'verified' ? null : 'manifest_digest_mismatch'})).toBe(status);
    }

    it('races two publishers and commits exactly one job, snapshot and pending pointer', async () => {
      const f = await open();
      const a = await slice(f);
      const b = await slice(f);
      const outcomes = await Promise.all([a.publish(), b.publish()]);
      const pending = (await series(f)).pendingSnapshotDbId;
      expect(pending).toBeTruthy();
      expect(outcomes.map(o => o.snapshotDbId).filter(Boolean)).toEqual([pending]);
      const jobs = [await row(a.jobId), await row(b.jobId)];
      expect(jobs.map(j => j.status).sort()).toEqual(['checkpointed', 'failed']);
      expect(jobs.find(j => j.status === 'failed')!.errorLog).toBe('seed_epoch_conflict');
      const snapshots = await withSystemDbAccessContext(() => db.select().from(backupSnapshots)
        .where(eq(backupSnapshots.seedSeriesId, f.seriesId)));
      expect(snapshots.map(s => s.id)).toEqual([pending]);
    });

    it('keeps progress job-local, promotes once and preserves the base after a rejected successor', async () => {
      const f = await open();
      const a = await slice(f);
      await withSystemDbAccessContext(() => applyBackupProgress({
        agentId: f.agentId, commandId: a.jobId, progress: {seedFilesInventoried: 5, seedPhase: 'inventorying'},
      }));
      expect((await row(a.jobId)).seedResult).toMatchObject({seedFilesInventoried: 5});
      expect(await series(f)).toMatchObject({epoch: 0, filesInventoried: null, lastAdvanceAt: null});
      const first = (await a.publish()).snapshotDbId!;
      expect(await a.publish()).toMatchObject({applied: false, snapshotDbId: first});
      expect(await series(f)).toMatchObject({epoch: 0, pendingSnapshotDbId: first, baseSnapshotDbId: null});
      await decide(first, 'verified');
      await settlePendingSeedSnapshot(f.seriesId);
      expect(await series(f)).toMatchObject({epoch: 1, baseSnapshotDbId: first, nextOrdinal: 2, filesCovered: 2});
      const bad = await slice(f, a.snapshotId);
      await bad.publish({...bad.result, seedFilesCarried: 1});
      expect(await row(bad.jobId)).toMatchObject({status: 'failed', errorLog: 'seed_checkpoint_mismatch'});
      const b = await slice(f, a.snapshotId);
      const second = (await b.publish()).snapshotDbId!;
      await decide(second, 'mismatch');
      expect(await series(f)).toMatchObject({epoch: 1, pendingSnapshotDbId: null, baseSnapshotDbId: first});
      const [dropped] = await withSystemDbAccessContext(() => db.select().from(backupSnapshots).where(eq(backupSnapshots.id, second)));
      expect(dropped!.seedDroppedAt).toBeInstanceOf(Date);
    });

    it('refuses a different device even in the same org', async () => {
      const f = await open();
      const [other] = await withSystemDbAccessContext(async () => {
        const [d] = await db.select().from(devices).where(eq(devices.id, f.deviceId));
        return db.insert(devices).values({
          orgId: f.orgId, siteId: d!.siteId, agentId: 'other-' + f.unique, hostname: 'other-' + f.unique,
          osType: 'windows', osVersion: '11', architecture: 'x86_64', agentVersion: '0.110.0',
        }).returning();
      });
      const a = await slice({...f, deviceId: other!.id, agentId: other!.agentId});
      expect((await a.publish()).snapshotDbId).toBeNull();
      expect(await row(a.jobId)).toMatchObject({status: 'failed', errorLog: 'seed_epoch_conflict'});
      expect((await series(f)).pendingSnapshotDbId).toBeNull();
    });

    it('never adopts a lost acknowledgment through storage or a tier-four success', async () => {
      const f = await open();
      const a = await slice(f);
      await a.publish({snapshotId: a.snapshotId});
      expect(await row(a.jobId)).toMatchObject({status: 'failed', errorLog: 'seed_result_missing'});
      expect((await a.publish({snapshotId: a.snapshotId}, 'reconcile')).applied).toBe(false);
      expect(await series(f)).toMatchObject({epoch: 0, pendingSnapshotDbId: null});
    });

    it.each(['verified', 'mismatch'] as const)('commits %s when the settlement savepoint fails', async status => {
      const f = await open();
      const id = (await (await slice(f)).publish()).snapshotDbId!;
      const settle = vi.spyOn(promotion, 'settlePendingSeedSnapshot').mockImplementationOnce(async () => {
        await withDbTransaction(async () => {
          await db.update(backupSeedSeries).set({pendingSnapshotDbId: null}).where(eq(backupSeedSeries.id, f.seriesId));
          await db.execute(sql`SELECT 1 / 0`);
        });
      });
      try {
        await decide(id, status);
        expect(settle).toHaveBeenCalledWith(f.seriesId, id);
        expect((await series(f)).pendingSnapshotDbId).toBe(id);
        const [decision] = await withSystemDbAccessContext(() => db.select({
          status: backupSnapshotAttestations.status, integrity: backupSnapshots.integrityStatus,
        }).from(backupSnapshots).innerJoin(backupSnapshotAttestations, eq(backupSnapshotAttestations.snapshotDbId, backupSnapshots.id))
          .where(eq(backupSnapshots.id, id)));
        expect(decision).toEqual({status, integrity: status === 'verified' ? 'attested' : 'attestation_failed'});
      } finally {
        settle.mockRestore();
      }
    });

    it.each(['expired ordinary base', 'deleted checkpoint'])('closes a series after loss (%s) and dispatches twice without seeding', async loss => {
      const f = await seedFixture();
      const {deviceId, configId, orgId} = f;
      const pin = (jobId: string) => withSystemDbAccessContext(() => __testOnly.stampDispatchPinAndIdentity({
        deviceId, configId, jobId, mode: 'file', provider: 's3',
        providerConfig: {bucket: 'seed-test', endpoint: 'https://s3.example.test', region: 'us-east-1'},
        dispatch: {orgId, payload: {paths: ['/data']}},
      }));
      vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
      try {
        await withSystemDbAccessContext(() => db.update(devices).set({
          backupSeedProtocolVersion: 1, backupIntegrityProtocolVersion: 1,
        }).where(eq(devices.id, deviceId)));
        const first = await seedJob(f, 'pending', null);
        const seriesId = (await pin(first)).seed!.seriesId!;
        const selection = {...f, seriesId};
        const identity = (await series(selection)).storageIdentity;
        const checkpoint = loss === 'deleted checkpoint';
        const prior = checkpoint ? first : await seedJob(f, 'running', new Date());
        await withSystemDbAccessContext(async () => {
          await db.update(backupJobs).set({status: 'checkpointed'}).where(eq(backupJobs.id, first));
          if (!checkpoint) await db.update(backupJobs).set({status: 'completed'}).where(eq(backupJobs.id, prior));
          const [base] = await db.insert(backupSnapshots).values({
            orgId, deviceId, configId, jobId: prior, snapshotId: 'base-' + prior, storageIdentity: identity,
            ...(checkpoint ? {seedSeriesId: seriesId, seedOrdinal: 1, coverageKind: 'seed_checkpoint', seedPromotedAt: new Date()}
              : {expiresAt: new Date(0)}),
          }).returning();
          await db.update(backupSeedSeries).set({
            baseSnapshotDbId: base!.id, epoch: checkpoint ? 1 : 0, nextOrdinal: checkpoint ? 2 : 1,
          }).where(eq(backupSeedSeries.id, seriesId));
          if (checkpoint) await db.delete(backupSnapshots).where(eq(backupSnapshots.id, base!.id));
          else {
            // Expiry alone excludes this otherwise eligible, verified ordinary base.
            await db.insert(backupSnapshotAttestations).values({
              orgId, deviceId, jobId: prior, snapshotDbId: base!.id, providerSnapshotId: base!.snapshotId,
              storageIdentity: identity, keyLayout: 'legacy_flat', verificationMode: 'server_fetched',
              acceptedVia: 'agent_result', resultReceivedAt: new Date(), formatVersion: 1,
              statement: '{}', statementSha256: createHash('sha256').update('{}').digest('hex'),
              manifestKey: `snapshots/${base!.snapshotId}/manifest.json`, manifestSha256: 'a'.repeat(64),
              manifestSize: 10, status: 'verified', verifiedAt: new Date(),
            });
            await db.insert(backupSnapshots).values({
              orgId, deviceId, configId, jobId: first, snapshotId: 'dropped-' + first, storageIdentity: identity,
              seedSeriesId: seriesId, seedOrdinal: 1, coverageKind: 'seed_checkpoint', seedDroppedAt: new Date(),
            });
          }
        });
        if (checkpoint) expect((await series(selection)).baseSnapshotDbId).toBeNull();
        for (let run = 0; run < 2; run++) {
          const jobId = await seedJob(f, 'pending', null, 'scheduled');
          expect(await pin(jobId)).toEqual({baseSnapshotId: '', publishLeaseExpiresAt: expect.any(Date), baseAttestation: null});
          expect(await row(jobId)).toMatchObject({status: 'pending', seedSeriesId: null, seedOrdinal: null,
            seedBaseEpoch: null, seedSliceKind: null, seedResult: null});
          expect(await series(selection)).toMatchObject({closedAt: expect.any(Date), closeReason: 'base_lost', phase: 'superseded'});
          await withSystemDbAccessContext(async () => {
            await db.update(backupJobs).set({status: 'completed'}).where(eq(backupJobs.id, jobId));
            await db.insert(backupSnapshots).values({orgId, deviceId, configId, jobId,
              snapshotId: 'ordinary-' + jobId, storageIdentity: identity});
          });
        }
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each([0, 1])('gates a first dispatch on helper capability %i', async capability => {
      const f = await seedFixture();
      const jobId = await seedJob(f, 'pending', null);
      vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
      try {
        await withSystemDbAccessContext(() => db.update(devices).set({
          backupSeedProtocolVersion: capability, backupIntegrityProtocolVersion: 1,
        }).where(eq(devices.id, f.deviceId)));
        const pin = await withSystemDbAccessContext(() => __testOnly.stampDispatchPinAndIdentity({
          deviceId: f.deviceId, configId: f.configId, jobId, mode: 'file', provider: 's3',
          providerConfig: {bucket: 'seed-test', endpoint: 'https://s3.example.test', region: 'us-east-1'},
          dispatch: {orgId: f.orgId, payload: {paths: ['C:\\Data']}},
        }));
        expect(pin.seed?.ordinal).toBe(capability ? 1 : undefined);
        expect((await row(jobId)).seedSeriesId).toBe(pin.seed?.seriesId ?? null);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});
