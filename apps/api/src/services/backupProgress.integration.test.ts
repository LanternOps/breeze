import { backupJobColumns } from '../routes/backup/helpers';
import { reconcileBackupStartup } from './backupStartup';
import { createHash } from 'node:crypto';
import { __testOnly } from '../jobs/backupWorker';
import type { ParsedBackupCommandResult } from '../routes/backup/resultSchemas';
import { applyBackupCommandResultToJob } from './backupResultPersistence';
import { getEventBus } from './eventBus';
import { reapStaleBackupJobs, reapStaleDeviceCommands } from '../jobs/staleCommandReaper';
import { processSeedMonitor } from '../jobs/backupSeedMonitor';
import * as enqueue from '../jobs/backupEnqueue';
import { cleanupExpiredSnapshots } from '../jobs/backupRetention';
import { createManualBackupJobIfIdle, createScheduledBackupJobIfAbsent } from './backupJobCreation';
import { defaultVerifyDeps, MAX_VERIFY_ATTEMPTS } from './backupAttestationVerify';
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
  backupStorageSessions, backupVerifications, deviceCommands, restoreJobs,
  configurationPolicies, configPolicyAssignments, configPolicyBackupSettings, configPolicyFeatureLinks,
  backupJobs,
  devices,
  organizations,
  partners,
  sites,
} from '../db/schema';
import { createPartner } from '../__tests__/integration/db-utils';
import { seedHoldingOrg, seedParkedDevice } from '../__tests__/integration/unassignedPoolFixtures';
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

  it('extends a progressing file restore beyond the initial deadline and reaps its idle peer', async () => {
    const { agentId, orgId, deviceId, configId, unique } = await seedFixture();
    await withSystemDbAccessContext(async () => {
      const minute = 60_000;
      const now = Date.now();
      const executedAt = new Date(now - 30 * minute);
      const storageIdentity = `local::/tmp/restore-${unique}`;
      const [job] = await db.insert(backupJobs).values({
        orgId, deviceId, configId, status: 'completed', completedAt: executedAt,
      }).returning({ id: backupJobs.id });
      const [snapshot] = await db.insert(backupSnapshots).values({
        orgId, deviceId, configId, jobId: job!.id, snapshotId: `restore-${unique}`, storageIdentity, backupType: 'file',
      }).returning({ id: backupSnapshots.id });
      const snapshotId = snapshot!.id;
      const createRestore = async () => {
        const [command] = await db.insert(deviceCommands).values({
          deviceId, type: 'backup_restore', payload: {}, status: 'sent', createdAt: executedAt, executedAt,
        }).returning({ id: deviceCommands.id });
        const commandId = command!.id;
        await db.insert(restoreJobs).values({ orgId, deviceId, snapshotId, restoreType: 'full', status: 'running', commandId });
        return commandId;
      };
      const active = await createRestore();
      const idle = await createRestore();
      const expiresAt = new Date(now + minute);
      await db.insert(backupStorageSessions).values({
        orgId, deviceId, sourceDeviceId: deviceId, commandId: active, snapshotId, configId, storageIdentity,
        useFileIndex: true, tokenHash: createHash('sha256').update(active).digest('hex'), generation: 1,
        maxCalls: 10, maxResolvedObjects: 10, rateCallsAvailable: 10, rateObjectsAvailable: 10,
        createdAt: executedAt, rateRefilledAt: executedAt, expiresAt, deadline: new Date(now + 5 * minute),
      });
      expect(await applyBackupProgress({
        agentId, commandId: active, progress: { filesRestored: 2, bytesRestored: 100 },
      })).toEqual({ applied: true });
      const [session] = await db.select().from(backupStorageSessions).where(eq(backupStorageSessions.commandId, active));
      expect(session!.deadline.getTime()).toBeGreaterThanOrEqual(now + 35 * minute);
      expect(session!.expiresAt).toEqual(expiresAt);

      // Advance both claims past the initial 35 minutes. Only the active
      // command has a persisted progress offset extending that window.
      const earlier = new Date(now - 40 * minute);
      for (const id of [active, idle]) {
        await db.update(deviceCommands).set({ executedAt: earlier, createdAt: earlier }).where(eq(deviceCommands.id, id));
      }
      await reapStaleDeviceCommands();
      for (const [id, status, jobStatus] of [[active, 'sent', 'running'], [idle, 'failed', 'failed']] as const) {
        const [command] = await db.select().from(deviceCommands).where(eq(deviceCommands.id, id));
        const [restore] = await db.select().from(restoreJobs).where(eq(restoreJobs.commandId, id));
        expect(command!.status).toBe(status);
        expect(restore!.status).toBe(jobStatus);
      }
    });
  });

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

  it.each([undefined, 'One file was skipped'])('projects live activity and keeps only the completion warning (%s)', async warning => {
    const f = await seedFixture();
    const jobId = await seedJob(f, 'running', new Date());
    const send = (activity?: string, writerWaitUntil?: string) => withSystemDbAccessContext(() =>
      applyBackupProgress({ agentId: f.agentId, commandId: jobId, progress: { phase: 'uploading', activity, writerWaitUntil } }));
    const view = () => withSystemDbAccessContext(async () => {
      const [job] = await db.select(backupJobColumns()).from(backupJobs).where(eq(backupJobs.id, jobId));
      return job;
    });
    await send();
    expect(await view()).toMatchObject({ phase: null, writerPhase: null });
    expect((await row(jobId)).seedResult).toBeNull();
    const deadline = '2027-01-01T01:00:00Z';
    const wait = 'waiting_for_previous_writer';
    await send(wait, deadline);
    expect(await view()).toMatchObject({ phase: wait, writerPhase: wait, writerWaitUntil: deadline });
    for (const activity of ['checking', 'checking', 'uploading']) {
      expect(await send(activity)).toMatchObject({ applied: true });
      expect((await row(jobId)).seedResult).toEqual({ jobPhase: activity });
      expect(await view()).toMatchObject({ phase: activity, writerPhase: null, writerWaitUntil: null });
    }
    await withSystemDbAccessContext(() => applyBackupCommandResultToJob({
      jobId, deviceId: f.deviceId, orgId: f.orgId, dispatchExpectationVerified: true,
      resultStatus: 'completed', result: { snapshot: { id: 'completed-' + jobId }, warning },
    }));
    expect((await row(jobId)).seedResult).toEqual(warning ? { warning } : null);
    expect(await view()).toMatchObject({ status: 'completed', phase: null, writerPhase: null,
      writerWaitUntil: null, warning: warning ?? null });
  });

  it('matches restore and verification commands by device and claim time on startup', async () => {
    const f = await seedFixture();
    const {deviceId, orgId} = f;
    const backupJobId = await seedJob(f, 'running', new Date());
    await withSystemDbAccessContext(async () => {
      await db.update(backupJobs).set({status: 'completed'}).where(eq(backupJobs.id, backupJobId));
      const received = new Date();
      const prior = new Date(+received - 1000);
      const command = async (type: string, executedAt = prior) => {
        const [entry] = await db.insert(deviceCommands).values({
          deviceId, type, status: 'sent', createdAt: prior, executedAt, payload: {},
        }).returning({id: deviceCommands.id});
        return entry!.id;
      };
      const restore = await command('backup_restore');
      const verify = await command('backup_verify');
      const listed = await command('backup_test_restore');
      const newer = await command('backup_restore', new Date(+received + 1000));
      await db.insert(restoreJobs).values({orgId, deviceId, restoreType: 'full', status: 'running', commandId: restore});
      await db.insert(backupVerifications).values({
        orgId, deviceId, backupJobId, status: 'pending', verificationType: 'integrity',
        startedAt: prior, details: {commandId: verify},
      });
      await reconcileBackupStartup(db, {...f, installIncarnation: 1}, JSON.stringify([listed]), received);
      for (const id of [restore, verify, listed, newer]) {
        const [entry] = await db.select().from(deviceCommands).where(eq(deviceCommands.id, id));
        if (id === listed || id === newer) expect(entry!.status).toBe('sent');
        else expect(entry).toMatchObject({status: 'failed', result: {status: 'timeout', timedOutBy: 'server'}});
      }
      const [job] = await db.select().from(restoreJobs).where(eq(restoreJobs.commandId, restore));
      expect(job).toMatchObject({status: 'failed', targetConfig: {result: {timedOutBy: 'server'}}});
      const [check] = await db.select().from(backupVerifications).where(eq(backupVerifications.backupJobId, backupJobId));
      expect(check).toMatchObject({status: 'failed', details: {commandId: verify, reasonCode: 'agent_restarted'}});
    });
  });

  it('refuses a late agent success after a confirmed failure cleared the lease', async () => {
    const f = await seedFixture();
    const jobId = await seedJob(f, 'running', new Date());
    const job = {jobId, orgId: f.orgId, deviceId: f.deviceId, dispatchExpectationVerified: true};
    await withSystemDbAccessContext(async () => {
      await db.update(backupJobs).set({publishLeaseExpiresAt: new Date(Date.now() + 3600_000)})
        .where(eq(backupJobs.id, jobId));
      await applyBackupCommandResultToJob({...job, resultStatus: 'failed', agentStatus: 'failed',
        result: {error: 'Backup stopped'}});
    });
    expect(await row(jobId)).toMatchObject({status: 'failed', publishLeaseExpiresAt: null});
    const late = await withSystemDbAccessContext(() => applyBackupCommandResultToJob({
      ...job, resultStatus: 'completed', result: {snapshotId: 'late-' + jobId},
    }));
    expect(late.applied).toBe(false);
    expect(await row(jobId)).toMatchObject({status: 'failed', snapshotId: null});
  });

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
    async function slice(f: Selection, baseSnapshotId: string | null = null, pendingJobId?: string) {
      const jobId = pendingJobId ?? await seedJob(f, 'running', new Date());
      const seedOrdinal = baseSnapshotId ? 2 : 1;
      const stamp = {seedSeriesId: f.seriesId, seedOrdinal, seedBaseEpoch: seedOrdinal - 1};
      await withSystemDbAccessContext(() => db.update(backupJobs).set({
        ...stamp, seedSliceKind: 'seed', storageIdentity, baseSnapshotId, publishLeaseExpiresAt: new Date(Date.now() + 60_000),
        ...(pendingJobId ? {status: 'running' as const, startedAt: new Date()} : {}),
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

    it('promotes while a late result holds a reaped job lock and leaves that lease intact', async () => {
      const f = await open();
      const stale = await slice(f);
      await withSystemDbAccessContext(() => db.update(backupJobs).set({
        status: 'failed', completedAt: new Date(), errorLog: '[stale-backup-reaper]',
      }).where(eq(backupJobs.id, stale.jobId)));
      const retry = await slice(f);
      const pending = (await retry.publish()).snapshotDbId!;
      await withSystemDbAccessContext(async () => {
        await db.select({id: backupJobs.id}).from(backupJobs).where(eq(backupJobs.id, stale.jobId)).for('update');
        // finish opens its own transaction. Bound the wait so a regression releases the lock.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            decide(pending, 'verified'),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('Promotion waited for the reaped job')), 3000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      });
      expect((await series(f)).epoch).toBe(1);
      expect((await row(stale.jobId)).publishLeaseExpiresAt).toBeInstanceOf(Date);
    });

    it('settles lost slices once and keeps the late publication fence', async () => {
      const f = await open();
      const other = await open();
      const interrupted = await slice(f);
      const lease = (await row(interrupted.jobId)).publishLeaseExpiresAt;
      const received = new Date(Date.now() + 1);
      const report = (subject: Selection, ids?: string[]) => withSystemDbAccessContext(() =>
        reconcileBackupStartup(db, {...subject, installIncarnation: 1}, JSON.stringify(ids), received));
      await report(f);
      await report(other, []);
      await report(f, [interrupted.jobId]);
      expect((await row(interrupted.jobId)).status).toBe('running');
      await Promise.all([report(f, []), report(f, [])]);
      expect(await row(interrupted.jobId)).toMatchObject({
        status: 'failed', publishLeaseExpiresAt: lease,
        errorLog: expect.stringContaining('[stale-backup-reaper] Backup stopped'),
      });
      expect((await interrupted.publish()).snapshotDbId).toBeTruthy();
      await report(f, []);
      expect((await row(interrupted.jobId)).status).not.toBe('failed');
    });

    it('keeps the lease of a slice reaped at the newly promoted epoch', async () => {
      const f = await open();
      const first = await slice(f);
      const pending = (await first.publish()).snapshotDbId!;
      await decide(pending, 'verified');
      const current = await slice(f, first.snapshotId);
      const lease = (await row(current.jobId)).publishLeaseExpiresAt;
      expect(lease).toBeInstanceOf(Date);
      await withSystemDbAccessContext(async () => {
        const startedAt = new Date(Date.now() - 25 * 3600_000);
        await db.update(devices).set({status: 'offline', lastSeenAt: startedAt}).where(eq(devices.id, f.deviceId));
        await db.update(backupJobs).set({startedAt}).where(eq(backupJobs.id, current.jobId));
        await reapStaleBackupJobs();
      });
      await settlePendingSeedSnapshot(f.seriesId, pending);
      expect(await row(current.jobId)).toMatchObject({
        status: 'failed', errorLog: expect.stringContaining('[stale-backup-reaper]'),
        seedBaseEpoch: (await series(f)).epoch, publishLeaseExpiresAt: lease,
      });
    });

    it.each(['failed', 'cancelled'] as const)('releases a %s slice only when promotion advances its epoch', async status => {
      const f = await open();
      const a = await slice(f);
      await decide((await a.publish()).snapshotDbId!, 'verified');
      const interrupted = await slice(f, a.snapshotId);
      await withSystemDbAccessContext(async () => {
        await db.update(backupSnapshots).set({fileIndexStatus: 'complete'}).where(eq(backupSnapshots.seedSeriesId, f.seriesId));
        await db.update(backupJobs).set({
          status, completedAt: new Date(), errorLog: status === 'failed' ? '[stale-backup-reaper]' : null,
          publishLeaseExpiresAt: new Date(Date.now() + 3600_000),
        }).where(eq(backupJobs.id, interrupted.jobId));
      });
      const retry = await slice(f, a.snapshotId);
      const pending = (await retry.publish()).snapshotDbId!;
      expect((await row(interrupted.jobId)).publishLeaseExpiresAt).toBeInstanceOf(Date);
      await decide(pending, 'verified');
      await withSystemDbAccessContext(() => db.update(backupSnapshots).set({fileIndexStatus: 'complete'})
        .where(eq(backupSnapshots.id, pending)));
      expect((await row(interrupted.jobId)).publishLeaseExpiresAt).toBeNull();
      expect((await cleanupExpiredSnapshots(f.orgId)).deleted).toBe(1);
    });

    it('uses the smaller cumulative selection for progress, publication and promotion', async () => {
      const f = await open();
      const a = await slice(f);
      await decide((await a.publish()).snapshotDbId!, 'verified');
      const b = await slice(f, a.snapshotId);
      const progress = {seedBytesCovered: 3, seedBytesCoveredCumulative: true, seedFilesCovered: 1};
      await withSystemDbAccessContext(async () => {
        await applyBackupProgress({agentId: f.agentId, commandId: b.jobId, progress});
        await applyBackupProgress({agentId: f.agentId, commandId: b.jobId, progress: {total: 10}});
      });
      expect(await row(b.jobId)).toMatchObject({totalSize: 3, seedResult: progress});
      const id = (await b.publish({...b.result, ...progress, seedFilesCarried: 1,
        seedFilesDroppedDeleted: 1, filesBackedUp: 1})).snapshotDbId!;
      expect(await row(b.jobId)).toMatchObject({totalSize: 3});
      const [snapshot] = await withSystemDbAccessContext(() => db.select().from(backupSnapshots)
        .where(eq(backupSnapshots.id, id)));
      expect(snapshot?.size).toBe(3);
      await decide(id, 'verified');
      expect(await series(f)).toMatchObject({bytesCovered: 3, filesCovered: 1});
    });

    it('keeps running and uncertain pins but releases a finished slice before retention', async () => {
      const f = await open();
      const a = await slice(f);
      const first = (await a.publish()).snapshotDbId!;
      await decide(first, 'verified');
      const b = await slice(f, a.snapshotId);
      await withSystemDbAccessContext(() => applyBackupProgress({
        agentId: f.agentId, commandId: b.jobId, progress: {seedBytesCovered: 3},
      }));
      expect((await row(b.jobId)).seedResult).toMatchObject({seedBytesCovered: 10});
      expect((await row(b.jobId)).publishLeaseExpiresAt).toBeInstanceOf(Date);
      const second = (await b.publish({...b.result, seedBytesCovered: 3, bytesBackedUp: 3})).snapshotDbId!;
      expect((await row(b.jobId)).publishLeaseExpiresAt).toBeNull();
      await decide(second, 'verified');
      expect((await series(f)).bytesCovered).toBe(10);
      const other = await seedJob(f, 'running', new Date());
      const expires = new Date(Date.now() + 3600_000);
      await withSystemDbAccessContext(async () => {
        await db.update(backupSnapshots).set({fileIndexStatus: 'complete'}).where(eq(backupSnapshots.seedSeriesId, f.seriesId));
        await db.update(backupJobs).set({baseSnapshotId: a.snapshotId, storageIdentity})
          .where(eq(backupJobs.id, other));
      });
      expect((await cleanupExpiredSnapshots(f.orgId)).skippedPinned).toBe(1);
      for (const status of ['cancelled', 'failed'] as const) {
        await withSystemDbAccessContext(() => db.update(backupJobs).set({
          status, publishLeaseExpiresAt: expires, errorLog: status === 'failed' ? '[stale-backup-reaper]' : null,
        }).where(eq(backupJobs.id, other)));
        expect((await cleanupExpiredSnapshots(f.orgId)).skippedPinned).toBe(1);
      }
      await withSystemDbAccessContext(() => db.update(backupJobs).set({publishLeaseExpiresAt: new Date(0)})
        .where(eq(backupJobs.id, other)));
      expect((await cleanupExpiredSnapshots(f.orgId)).deleted).toBe(1);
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

    it('never updates or continues a parked selection', async () => {
      const admin = getTestDb();
      const {orgId, siteId} = await seedHoldingOrg((await createPartner()).id);
      const {id: deviceId} = await seedParkedDevice(orgId, siteId);
      const [config] = await admin.insert(backupConfigs).values({
        orgId, name: 'Parked', type: 'file', provider: 's3', providerConfig: {},
      }).returning();
      const [parked] = await admin.insert(backupSeedSeries).values({
        orgId, deviceId, configId: config!.id, storageIdentity, phase: 'inventorying',
        layoutFingerprint: 'a'.repeat(64), filterFingerprint: 'b'.repeat(64),
      }).returning();
      // With the gate off a managed series would acquire seeding_disabled.
      await processSeedMonitor();
      expect(await admin.select().from(backupSeedSeries).where(eq(backupSeedSeries.id, parked!.id)))
        .toEqual([parked]);
      expect(await admin.select().from(backupJobs).where(eq(backupJobs.deviceId, deviceId))).toHaveLength(0);
    });

    async function enable(f: Selection) {
      vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
      await withSystemDbAccessContext(() => db.update(devices).set({backupSeedProtocolVersion: 1})
        .where(eq(devices.id, f.deviceId)));
      return vi.spyOn(enqueue, 'enqueueBackupDispatch').mockResolvedValue('queued');
    }
    const jobsFor = (f: Selection) => withSystemDbAccessContext(() =>
      db.select().from(backupJobs).where(eq(backupJobs.seedSeriesId, f.seriesId)));

    it('queues one replacement at the first monitor check after a restart without charging a failure', async () => {
      const f = await open();
      const dispatch = await enable(f);
      try {
        const interrupted = await slice(f);
        await withSystemDbAccessContext(async () => {
          await db.update(backupSeedSeries).set({consecutiveFailures: 2}).where(eq(backupSeedSeries.id, f.seriesId));
          await db.update(backupJobs).set({seedResult: {seedFilesCovered: 1}}).where(eq(backupJobs.id, interrupted.jobId));
          await reconcileBackupStartup(db, {...f, installIncarnation: 1}, '[]', new Date(Date.now() + 1));
        });
        expect((await row(interrupted.jobId)).status).toBe('failed');
        await processSeedMonitor(f.seriesId);
        expect(dispatch).toHaveBeenCalledOnce();
        await processSeedMonitor(f.seriesId);
        expect((await jobsFor(f)).filter(job => job.status === 'pending')).toHaveLength(1);
        expect((await series(f)).consecutiveFailures).toBe(2);
      } finally {
        dispatch.mockRestore();
        vi.unstubAllEnvs();
      }
    });

    it.each(['attempts', 'timeout'])('monitor drops and retention retires a pending snapshot at %s', async reason => {
      const f = await open();
      const a = await slice(f);
      const id = (await a.publish({...a.result, seedCoverageKind: 'selection_complete'})).snapshotDbId!;
      await withSystemDbAccessContext(async () => {
        if (reason === 'timeout') {
          await db.update(backupSeedSeries).set({pendingSince: new Date(Date.now() - 6 * 3600_000)})
            .where(eq(backupSeedSeries.id, f.seriesId));
        } else {
          await db.update(backupSnapshotAttestations).set({attemptCount: MAX_VERIFY_ATTEMPTS})
            .where(eq(backupSnapshotAttestations.snapshotDbId, id));
        }
      });
      await processSeedMonitor();
      expect(await series(f)).toMatchObject({epoch: 0, pendingSnapshotDbId: null, consecutiveFailures: 1});
      expect(await row(a.jobId)).toMatchObject({status: 'failed', errorLog: 'seed_snapshot_dropped'});
      expect((await cleanupExpiredSnapshots(f.orgId)).deleted).toBe(1);
      expect(await withSystemDbAccessContext(() => db.select().from(backupSnapshots)
        .where(eq(backupSnapshots.id, id)))).toHaveLength(0);
    });

    it('retires a six-hour pending snapshot with a mismatched job ordinal and preserves the base', async () => {
      const f = await open();
      const first = await slice(f);
      const base = (await first.publish()).snapshotDbId!;
      await decide(base, 'verified');
      const next = await slice(f, first.snapshotId);
      const id = (await next.publish()).snapshotDbId!;
      await withSystemDbAccessContext(async () => {
        await db.update(backupJobs).set({seedOrdinal: 3}).where(eq(backupJobs.id, next.jobId));
        await db.update(backupSeedSeries).set({pendingSince: new Date(Date.now() - 7 * 3600_000)})
          .where(eq(backupSeedSeries.id, f.seriesId));
      });
      await processSeedMonitor();
      expect(await series(f)).toMatchObject({epoch: 1, pendingSnapshotDbId: null, pendingSince: null, baseSnapshotDbId: base});
      expect(await withSystemDbAccessContext(() => db.select().from(backupSnapshots)
        .where(eq(backupSnapshots.id, id)))).toMatchObject([{seedDroppedAt: expect.any(Date)}]);
    });

    it('commits an overdue slice even if alert publication fails and retries the same event', async () => {
      const f = await open();
      const dispatch = await enable(f);
      const publish = vi.spyOn(getEventBus(), 'publish').mockRejectedValueOnce(Error('offline')).mockResolvedValue('sent');
      try {
        await withSystemDbAccessContext(() => db.update(backupSeedSeries).set({openedAt: new Date(0)})
          .where(eq(backupSeedSeries.id, f.seriesId)));
        await processSeedMonitor();
        expect(await jobsFor(f)).toMatchObject([{status: 'pending'}]);
        expect(dispatch).toHaveBeenCalledOnce();
        expect(publish).toHaveBeenCalledOnce();
        await processSeedMonitor();
        await processSeedMonitor();
        expect(await jobsFor(f)).toHaveLength(1);
        expect(publish).toHaveBeenCalledTimes(2);
        expect(publish.mock.calls[0]![0]).toBe('backup.seed_overdue');
        expect(publish.mock.calls[0]![4]?.eventId).toBe(publish.mock.calls[1]![4]?.eventId);
      } finally {
        publish.mockRestore();
        dispatch.mockRestore();
        vi.unstubAllEnvs();
      }
    });

    it('promotion dispatches after commit and a tick recovers a lost enqueue with the same job', async () => {
      const f = await open();
      const dispatch = await enable(f);
      try {
        const a = await slice(f);
        const id = (await a.publish()).snapshotDbId!;
        dispatch.mockRejectedValueOnce(new Error('lost enqueue'));
        await decide(id, 'verified');
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
        await processSeedMonitor();
        const pending = (await jobsFor(f)).filter(j => j.status === 'pending');
        expect(pending).toHaveLength(1);
        expect(dispatch).toHaveBeenCalledTimes(2);
        expect(dispatch.mock.calls.map(([jobId]) => jobId)).toEqual([pending[0]!.id, pending[0]!.id]);
        expect(await series(f)).toMatchObject({epoch: 1, nextOrdinal: 2, baseSnapshotDbId: id});
      } finally {
        dispatch.mockRestore();
        vi.unstubAllEnvs();
      }
    });

    it('creates one continuation when a promotion wake-up races the periodic tick', async () => {
      const f = await open();
      const dispatch = await enable(f);
      try {
        await Promise.all([processSeedMonitor(f.seriesId), processSeedMonitor()]);
        const pending = (await jobsFor(f)).filter(j => j.status === 'pending');
        expect(pending).toHaveLength(1);
        // BullMQ receives the same deterministic dispatch id on recovery.
        expect(new Set(dispatch.mock.calls.map(([jobId]) => jobId))).toEqual(new Set([pending[0]!.id]));
      } finally {
        dispatch.mockRestore();
        vi.unstubAllEnvs();
      }
    });

    it('serializes a scheduled occurrence against continuation and counts a waiting catch-up as active', async () => {
      const f = await open();
      const dispatch = await enable(f);
      try {
        await Promise.all([processSeedMonitor(), withSystemDbAccessContext(() =>
          createScheduledBackupJobIfAbsent({...f, featureLinkId: null, occurrenceKey: 'today'}))]);
        const pending = (await jobsFor(f)).filter(j => j.status === 'pending');
        expect(pending).toHaveLength(1);
        await withSystemDbAccessContext(() => db.update(backupJobs).set({catchUpUntil: new Date(Date.now() + 3600000)})
          .where(eq(backupJobs.id, pending[0]!.id)));
        expect(await withSystemDbAccessContext(() => createManualBackupJobIfIdle({...f, featureLinkId: null})))
          .toMatchObject({created: false, job: {id: pending[0]!.id}});
        dispatch.mockClear();
        await processSeedMonitor();
        expect(dispatch).not.toHaveBeenCalled();
      } finally {
        dispatch.mockRestore();
        vi.unstubAllEnvs();
      }
    });

    it.each(['completed', 'failed'] as const)('preserves a reaped job after a late %s stop', async resultStatus => {
      const f = await open();
      const {jobId} = await slice(f);
      const completedAt = new Date(Date.now() - 60000);
      const errorLog = '[stale-backup-reaper] reaped: no progress';
      await withSystemDbAccessContext(() => db.update(backupJobs).set({
        status: 'failed', errorLog, completedAt, publishLeaseExpiresAt: new Date(Date.now() + 60000),
      }).where(eq(backupJobs.id, jobId)));
      await withSystemDbAccessContext(() => applyBackupCommandResultToJob({
        jobId, deviceId: f.deviceId, orgId: f.orgId, resultStatus,
        result: {seedSeriesId: f.seriesId, seedOrdinal: 1, seedBaseEpoch: 0, seedStopReason: 'stop_requested'},
      }));
      expect(await row(jobId)).toMatchObject({status: 'failed', errorLog, completedAt, seedResult: null});
    });

    it.each([true, false])('checks echoes on an early failed stop (matching %s)', async matches => {
      const f = await open();
      const dispatch = await enable(f);
      try {
        const {jobId} = await slice(f);
        await withSystemDbAccessContext(() => applyBackupCommandResultToJob({
          jobId, deviceId: f.deviceId, orgId: f.orgId, resultStatus: 'failed',
          result: {seedSeriesId: f.seriesId, seedOrdinal: matches ? 1 : 2, seedBaseEpoch: 0, seedStopReason: 'stop_requested'},
        }));
        await processSeedMonitor();
        expect(await series(f)).toMatchObject({consecutiveFailures: matches ? 0 : 1, nextOrdinal: 1});
      } finally {
        dispatch.mockRestore();
        vi.unstubAllEnvs();
      }
    });

    it('retries empty slices once per job, ignores stops and resets the streak on promotion', async () => {
      const f = await open();
      const dispatch = await enable(f);
      try {
        for (const [seedStopReason, failures] of [
          ['slice_time', 0], ['stop_requested', 0], ['calls', 0], ['objects', 1], ['hard_stop', 2],
        ] as const) {
          const a = await slice(f);
          const empty = {seedSeriesId: f.seriesId, seedOrdinal: 1, seedBaseEpoch: 0, seedStopReason};
          expect(await a.publish(empty)).toMatchObject({applied: true, snapshotDbId: null});
          expect((await a.publish(empty)).applied).toBe(false);
          const job = await row(a.jobId);
          expect(job).toMatchObject({status: 'failed', errorLog: 'seed_empty_slice'});
          await processSeedMonitor();
          await processSeedMonitor();
          expect(await series(f)).toMatchObject({
            epoch: 0, nextOrdinal: 1, baseSnapshotDbId: null, pendingSnapshotDbId: null,
            consecutiveFailures: failures,
            nextEligibleAt: new Date(+job.completedAt! + (failures === 2 ? 30 : 15) * 60000),
          });
          await withSystemDbAccessContext(async () => {
            await db.update(backupJobs).set({completedAt: new Date(+job.completedAt! - 3600000)})
              .where(eq(backupJobs.id, a.jobId));
            await db.update(backupSeedSeries).set({nextEligibleAt: new Date(Date.now() - 1000)})
              .where(eq(backupSeedSeries.id, f.seriesId));
          });
        }
        expect(await withSystemDbAccessContext(() => db.select().from(backupSnapshots)
          .where(eq(backupSnapshots.deviceId, f.deviceId)))).toHaveLength(0);
        const first = await slice(f);
        // A stop is excluded from streak history even when it publishes a checkpoint.
        // Only the new ordinal and epoch separate this attempt from the earlier empties.
        const id = (await first.publish({...first.result, seedStopReason: 'stop_requested'})).snapshotDbId!;
        await decide(id, 'verified');
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());
        const next = await slice(f, first.snapshotId, dispatch.mock.calls[0]![0]);
        await next.publish({seedSeriesId: f.seriesId, seedOrdinal: 2, seedBaseEpoch: 1, seedStopReason: 'calls'});
        await processSeedMonitor();
        expect(await series(f)).toMatchObject({epoch: 1, nextOrdinal: 2, baseSnapshotDbId: id, consecutiveFailures: 0});
      } finally {
        dispatch.mockRestore();
        vi.unstubAllEnvs();
      }
    });

    it('records a later full fallback as an ordinary snapshot without opening a series', async () => {
      const f = await seedFixture();
      const jobId = await seedJob(f, 'running', new Date());
      const echoes = {seedSeriesId: null, seedOrdinal: 1, seedBaseEpoch: 0};
      await withSystemDbAccessContext(() => db.update(backupJobs).set({
        ...echoes, seedSliceKind: 'seed', storageIdentity, baseSnapshotId: 'missing',
      }).where(eq(backupJobs.id, jobId)));
      const snapshotId = 'full-' + jobId;
      const outcome = await withSystemDbAccessContext(() => applyBackupCommandResultToJob({
        jobId, deviceId: f.deviceId, orgId: f.orgId, resultStatus: 'completed',
        result: {...echoes, snapshot: {id: snapshotId}, seedStopReason: 'base_unavailable'},
      }));
      expect(await row(jobId)).toMatchObject({status: 'completed', seedResult: {...echoes, seedStopReason: 'base_unavailable'}});
      await withSystemDbAccessContext(async () => {
        expect(await db.select().from(backupSnapshots).where(eq(backupSnapshots.jobId, jobId)))
          .toMatchObject([{id: outcome.snapshotDbId, snapshotId, coverageKind: null, seedSeriesId: null, parentSnapshotId: null}]);
        expect(await db.select().from(backupSeedSeries).where(eq(backupSeedSeries.deviceId, f.deviceId))).toHaveLength(0);
      });
    });

    it('retries ordinal one, doubles once per failure, defers without incrementing and resets on promotion', async () => {
      const f = await open();
      const dispatch = await enable(f);
      try {
        for (const [reason, failures, minutes] of [
          ['disk_full', 1, 15], ['disk_full', 2, 30], ['deferred_for_update', 2, 15],
        ] as const) {
          const job = await withSystemDbAccessContext(() => createManualBackupJobIfIdle({...f, featureLinkId: null}));
          expect(job).toMatchObject({created: true, job: {seedSeriesId: f.seriesId}});
          const completedAt = new Date();
          await withSystemDbAccessContext(() => db.update(backupJobs).set({
            status: 'failed', completedAt, seedOrdinal: 1, seedBaseEpoch: 0, seedResult: {seedStopReason: reason},
          }).where(eq(backupJobs.id, job!.job.id)));
          await processSeedMonitor();
          await processSeedMonitor();
          expect(await series(f)).toMatchObject({nextOrdinal: 1, consecutiveFailures: failures,
            nextEligibleAt: new Date(+completedAt + minutes * 60_000)});
          expect(dispatch).not.toHaveBeenCalled();
          // Advance past this deadline without moving the DB clock.
          await withSystemDbAccessContext(async () => {
            await db.update(backupJobs).set({completedAt: new Date(0)}).where(eq(backupJobs.id, job!.job.id));
            await db.update(backupSeedSeries).set({nextEligibleAt: new Date(1)}).where(eq(backupSeedSeries.id, f.seriesId));
          });
        }
        const a = await slice(f);
        await decide((await a.publish()).snapshotDbId!, 'verified');
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());
        expect(await series(f)).toMatchObject({nextOrdinal: 2, consecutiveFailures: 0});
      } finally {
        dispatch.mockRestore();
        vi.unstubAllEnvs();
      }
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
      await processSeedMonitor();
      expect(await series(f)).toMatchObject({pendingSnapshotDbId: null,
        baseSnapshotDbId: status === 'verified' ? id : null});
    });

    it('bounds a first slice by the effective policy window at dispatch', async () => {
      const f = await seedFixture();
      const {deviceId, orgId, configId} = f;
      const jobId = await seedJob(f, 'pending', null);
      await withSystemDbAccessContext(async () => {
        const [policy] = await db.insert(configurationPolicies).values({
          orgId, name: 'Seed window policy', status: 'active',
        }).returning();
        const [link] = await db.insert(configPolicyFeatureLinks).values({
          configPolicyId: policy!.id, featureType: 'backup',
        }).returning();
        await db.insert(configPolicyBackupSettings).values({
          orgId, featureLinkId: link!.id, backupMode: 'file', destinationConfigId: configId,
          schedule: {frequency: 'daily', time: '00:00', windowStart: '00:00', windowEnd: '02:00', timezone: 'UTC'},
          targets: {paths: ['/data']},
        });
        await db.insert(configPolicyAssignments).values({configPolicyId: policy!.id, level: 'device', targetId: deviceId});
        await db.update(backupJobs).set({featureLinkId: link!.id}).where(eq(backupJobs.id, jobId));
        await db.update(devices).set({backupSeedProtocolVersion: 1, backupIntegrityProtocolVersion: 1})
          .where(eq(devices.id, deviceId));
      });
      vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
      vi.useFakeTimers({toFake: ['Date']});
      vi.setSystemTime(new Date('2026-12-14T01:45:30Z'));
      try {
        const pin = await withSystemDbAccessContext(() => __testOnly.stampDispatchPinAndIdentity({
          deviceId, configId, jobId, mode: 'file', provider: 's3',
          providerConfig: {bucket: 'seed-test', endpoint: 'https://s3.example.test', region: 'us-east-1'},
          dispatch: {orgId, payload: {paths: ['/data']}},
        }));
        expect(pin.seed).toMatchObject({sliceMaxSeconds: 870, windowClosesAt: '2026-12-14T02:00:00.000Z'});
        vi.setSystemTime(new Date('2026-12-14T10:00:00Z'));
        const {featureLinkId} = await row(jobId);
        await withSystemDbAccessContext(async () => {
          await db.update(backupJobs).set({status: 'cancelled'}).where(eq(backupJobs.id, jobId));
          await db.update(backupSeedSeries).set({hold: 'unsupported_destination'})
            .where(eq(backupSeedSeries.id, pin.seed!.seriesId!));
        });
        for (const type of ['manual', 'scheduled'] as const) {
          const ordinary = await seedJob(f, 'pending', null, type);
          await withSystemDbAccessContext(async () => {
            await db.update(backupJobs).set({featureLinkId}).where(eq(backupJobs.id, ordinary));
            const result = await __testOnly.stampDispatchPinAndIdentity({
              deviceId, configId, jobId: ordinary, mode: 'file', provider: 's3',
              providerConfig: {bucket: 'seed-test', endpoint: 'https://s3.example.test', region: 'us-east-1'},
              dispatch: {orgId, payload: {paths: ['/data']}},
            });
            expect(result.seed).toBeUndefined();
            await db.update(backupJobs).set({status: 'cancelled'}).where(eq(backupJobs.id, ordinary));
          });
        }
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
    });

    it('keeps a filter edit and restarts a changed layout under the same selection lock', async () => {
      const f = await seedFixture();
      const {deviceId, configId, orgId} = f;
      vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
      try {
        await withSystemDbAccessContext(() => db.update(devices).set({
          backupSeedProtocolVersion: 1, backupIntegrityProtocolVersion: 1,
        }).where(eq(devices.id, deviceId)));
        const pin = async (path: string, excludes: string[], seedSeriesId?: string | null) => {
          const jobId = await seedJob(f, 'pending', null);
          return withSystemDbAccessContext(async () => {
            if (seedSeriesId) await db.update(backupJobs).set({seedSeriesId}).where(eq(backupJobs.id, jobId));
            const result = await __testOnly.stampDispatchPinAndIdentity({
              deviceId, configId, jobId, mode: 'file', provider: 's3',
              providerConfig: {bucket: 'seed-test', endpoint: 'https://s3.example.test', region: 'us-east-1'},
              dispatch: {orgId, payload: {paths: [path], excludes}},
            });
            await db.update(backupJobs).set({status: 'cancelled'}).where(eq(backupJobs.id, jobId));
            return result.seed!;
          });
        };
        const first = await pin('/data', []);
        const edited = await pin('/data', ['cache'], first.seriesId);
        expect(edited.seriesId).toBe(first.seriesId);
        const key = {...f, seriesId: first.seriesId!};
        expect((await series(key)).filterFingerprint).toBe(edited.filterFingerprint);
        expect(edited.filterFingerprint).not.toBe(first.filterFingerprint);
        await withSystemDbAccessContext(() => db.update(backupSeedSeries).set({bytesCovered: 512})
          .where(eq(backupSeedSeries.id, key.seriesId)));
        const replacement = await pin('/other', ['cache'], first.seriesId);
        expect(replacement.ordinal).toBe(1);
        expect(replacement.seriesId).not.toBe(first.seriesId);
        expect(await series(key)).toMatchObject({phase: 'superseded', closeReason: 'layout_changed'});
        expect(await series({...f, seriesId: replacement.seriesId!})).toMatchObject({restartedFromBytes: 512, openedAt: (await series(key)).openedAt});
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each(['stale', 'lost'])('uses an ordinary verified base after the series becomes %s', async why => {
      const f = await seedFixture();
      const {deviceId, configId, orgId} = f;
      vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
      try {
        await withSystemDbAccessContext(() => db.update(devices).set({
          backupSeedProtocolVersion: 1, backupIntegrityProtocolVersion: 1,
        }).where(eq(devices.id, deviceId)));
        const pin = (jobId: string) => withSystemDbAccessContext(() => __testOnly.stampDispatchPinAndIdentity({
          deviceId, configId, jobId, mode: 'file', provider: 's3',
          providerConfig: {bucket: 'seed-test', endpoint: 'https://s3.example.test', region: 'us-east-1'},
          dispatch: {orgId, payload: {paths: ['/data']}},
        }));
        const first = await seedJob(f, 'pending', null);
        const seriesId = (await pin(first)).seed!.seriesId!;
        const key = {...f, seriesId};
        const storageIdentity = (await series(key)).storageIdentity;
        const prior = await seedJob(f, 'pending', null);
        const next = await seedJob(f, 'pending', null);
        await withSystemDbAccessContext(async () => {
          await db.update(backupJobs).set({status: 'cancelled'}).where(eq(backupJobs.id, first));
          await db.update(backupJobs).set({status: 'completed', completedAt: new Date()}).where(eq(backupJobs.id, prior));
          const [base] = await db.insert(backupSnapshots).values({
            orgId, deviceId, configId, jobId: prior, snapshotId: 'ordinary', storageIdentity,
          }).returning();
          await db.insert(backupSnapshotAttestations).values({
            orgId, deviceId, jobId: prior, snapshotDbId: base!.id, providerSnapshotId: base!.snapshotId,
            storageIdentity, keyLayout: 'legacy_flat', verificationMode: 'server_fetched',
            acceptedVia: 'agent_result', resultReceivedAt: new Date(), formatVersion: 1,
            statement: '{}', statementSha256: createHash('sha256').update('{}').digest('hex'),
            manifestKey: 'snapshots/ordinary/manifest.json', manifestSha256: 'a'.repeat(64),
            manifestSize: 10, status: 'verified', verifiedAt: new Date(),
          });
          if (why === 'lost') {
            await db.update(backupSeedSeries).set({epoch: 1, nextOrdinal: 2}).where(eq(backupSeedSeries.id, seriesId));
            await db.update(backupJobs).set({seedSeriesId: seriesId, seedOrdinal: 1, seedBaseEpoch: 0, seedSliceKind: 'seed'})
              .where(eq(backupJobs.id, next));
          } else {
            await db.update(backupJobs).set({seedSeriesId: seriesId}).where(eq(backupJobs.id, next));
          }
        });
        const result = await pin(next);
        expect(result.baseSnapshotId).toBe('ordinary');
        expect(result.seed?.seriesId ?? null).toBeNull();
        expect((await series(key)).closeReason).toBe(why === 'lost' ? 'base_lost' : 'ordinary_backup_completed');
        if (why === 'lost') expect(await row(next)).toMatchObject({
          seedSeriesId: null, seedOrdinal: null, seedBaseEpoch: null, seedSliceKind: null, seedResult: null,
        });
      } finally {
        vi.unstubAllEnvs();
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
          if (run === 0) await withSystemDbAccessContext(() => db.update(backupJobs).set({seedSeriesId: seriesId})
            .where(eq(backupJobs.id, jobId)));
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
