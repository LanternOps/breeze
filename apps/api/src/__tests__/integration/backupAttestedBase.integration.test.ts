/**
 * Incremental base selection for helpers that verify their base: a device
 * reporting snapshot integrity protocol >= 1 is only ever handed a base whose
 * attestation the server verified, together with that base manifest's
 * attested digest. Older helpers keep the existing selection. Real Postgres:
 * the selection is one SQL statement joined to the attestation table.
 */
import './setup';

import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { db, withSystemDbAccessContext } from '../../db';
import {
  backupConfigs,
  backupJobs,
  backupSeedSeries,
  backupSnapshotAttestations,
  backupSnapshots,
  devices,
  sites,
} from '../../db/schema';
import { __testOnly } from '../../jobs/backupWorker';
import { normalizeStorageIdentity } from '../../jobs/backupRetention';
import { createOrganization, createPartner } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

async function seed(integrity: number | null, provider: 'local' | 's3' = 'local') {
  const unique = `${Date.now()}${Math.random().toString(36).slice(2, 8)}`;
  const org = await createOrganization({ partnerId: (await createPartner()).id });
  const providerConfig: Record<string, unknown> = provider === 'local'
    ? { path: `/tmp/attested-base-${unique}` }
    : { bucket: `ab-${unique}`, region: 'us-east-1', endpoint: 'https://s3.example.test' };
  const identity = normalizeStorageIdentity(provider, providerConfig);
  return withSystemDbAccessContext(async () => {
    const [site] = await db.insert(sites).values({ orgId: org.id, name: `AB ${unique}` }).returning({ id: sites.id });
    const [device] = await db.insert(devices).values({
      orgId: org.id, siteId: site!.id, agentId: `ab-${unique}`, hostname: `ab-${unique}`, osType: 'windows', osVersion: '11',
      architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'online', backupIntegrityProtocolVersion: integrity,
    }).returning({ id: devices.id });
    const [config] = await db.insert(backupConfigs).values({
      orgId: org.id, name: `AB ${unique}`, type: 'file', provider, providerConfig,
    }).returning({ id: backupConfigs.id });

    /** A completed snapshot `minutesAgo` old, optionally with an attestation in `status`. */
    const snapshot = async (name: string, minutesAgo: number, status?: 'verified' | 'mismatch' | 'pending' | 'producer_only') => {
      const [job] = await db.insert(backupJobs).values({
        orgId: org.id, configId: config!.id, deviceId: device!.id, status: 'completed', startedAt: new Date(), completedAt: new Date(),
      }).returning({ id: backupJobs.id });
      const snapshotId = `${name}-${unique}`;
      const [snap] = await db.insert(backupSnapshots).values({
        orgId: org.id, jobId: job!.id, deviceId: device!.id, configId: config!.id, snapshotId, backupType: 'file',
        storageIdentity: identity, timestamp: new Date(Date.now() - minutesAgo * 60_000),
      }).returning({ id: backupSnapshots.id });
      if (status) {
        const statement = `{"v":1,"snapshotId":"${snapshotId}"}`;
        const [row] = await db.insert(backupSnapshotAttestations).values({
          orgId: org.id, snapshotDbId: snap!.id, jobId: job!.id, deviceId: device!.id, providerSnapshotId: snapshotId,
          storageIdentity: identity, keyLayout: 'legacy_flat',
          verificationMode: status === 'producer_only' ? 'producer_only' : 'server_fetched',
          status: status === 'producer_only' ? 'producer_only' : 'pending',
          acceptedVia: 'agent_result',
          resultReceivedAt: new Date(), formatVersion: 1, statement, statementSha256: sha(statement),
          manifestKey: `snapshots/${snapshotId}/manifest.json`, manifestSha256: sha(`manifest ${snapshotId}`), manifestSize: 321,
        }).returning({ id: backupSnapshotAttestations.id });
        if (status === 'verified' || status === 'mismatch') {
          await db.update(backupSnapshotAttestations).set({ status, verifiedAt: new Date() }).where(eq(backupSnapshotAttestations.id, row!.id));
        }
      }
      return snapshotId;
    };

    /** Re-points a snapshot row at a new job, leaving its attestation on the old one. */
    const reassignJob = async (snapshotId: string) => {
      const [job] = await db.insert(backupJobs).values({
        orgId: org.id, configId: config!.id, deviceId: device!.id, status: 'completed', startedAt: new Date(), completedAt: new Date(),
      }).returning({ id: backupJobs.id });
      await db.update(backupSnapshots).set({ jobId: job!.id }).where(eq(backupSnapshots.snapshotId, snapshotId));
    };

    const [dispatchJob] = await db.insert(backupJobs).values({
      orgId: org.id, configId: config!.id, deviceId: device!.id, status: 'pending',
      backupMode: 'file', modeTargets: { paths: ['C:\\Data'] },
    }).returning({ id: backupJobs.id });
    return {
      orgId: org.id, deviceId: device!.id, configId: config!.id, provider, providerConfig,
      dispatchJobId: dispatchJob!.id, snapshot, reassignJob,
    };
  });
}

function stamp(f: Awaited<ReturnType<typeof seed>>, progressive = false) {
  return withSystemDbAccessContext(() => __testOnly.stampDispatchPinAndIdentity({
    deviceId: f.deviceId, configId: f.configId, jobId: f.dispatchJobId,
    mode: 'file', provider: f.provider, providerConfig: f.providerConfig,
    ...(progressive ? { dispatch: { orgId: f.orgId, payload: { paths: ['data'] } } } : {}),
  }));
}

async function progressiveFixture() {
  const f = await seed(1, 's3');
  await withSystemDbAccessContext(() => db.update(devices).set({ backupSeedProtocolVersion: 1 })
    .where(eq(devices.id, f.deviceId)));
  return f;
}

runDb('progressive dispatch opens one series for a first backup and reuses it on retry', async () => {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
  try {
    const f = await progressiveFixture();
    const first = await stamp(f, true);
    expect(first.seed?.seriesId).toBeTruthy();
    expect((await stamp(f, true)).seed?.seriesId).toBe(first.seed?.seriesId);
    await withSystemDbAccessContext(async () => {
      const [job] = await db.select().from(backupJobs).where(eq(backupJobs.id, f.dispatchJobId));
      expect(job).toMatchObject({ seedSeriesId: first.seed!.seriesId, seedOrdinal: 1, fullBackupReason: null });
      expect(await db.select().from(backupSeedSeries).where(eq(backupSeedSeries.configId, f.configId))).toHaveLength(1);
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

runDb('progressive dispatch pins a verified complete base without starting another series', async () => {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
  try {
    const f = await progressiveFixture();
    const base = await withSystemDbAccessContext(async () => {
      const id = await f.snapshot('complete', 30, 'verified');
      await db.update(backupJobs).set({ backupMode: 'file' }).where(eq(backupJobs.configId, f.configId));
      return id;
    });
    const outcome = await stamp(f, true);
    expect(outcome.seed).toBeUndefined();
    expect(outcome.baseSnapshotId).toBe(base);
    expect(outcome.baseAttestation?.manifestSha256).toBe(sha(`manifest ${base}`));
    await withSystemDbAccessContext(async () => {
      const [job] = await db.select().from(backupJobs).where(eq(backupJobs.id, f.dispatchJobId));
      expect(job).toMatchObject({ baseSnapshotId: base, fullBackupReason: null,
        seedSeriesId: null, seedOrdinal: null, seedResult: null });
      expect(await db.select().from(backupSeedSeries).where(eq(backupSeedSeries.configId, f.configId))).toEqual([]);
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

runDb('a capable helper gets the newest VERIFIED base and its attested manifest digest', async () => {
  const f = await seed(1);
  const older = await withSystemDbAccessContext(() => f.snapshot('older', 120, 'verified'));
  await withSystemDbAccessContext(() => f.snapshot('newest-unattested', 10));
  await withSystemDbAccessContext(() => f.snapshot('newer-pending', 30, 'pending'));
  await withSystemDbAccessContext(() => f.snapshot('newer-mismatch', 60, 'mismatch'));

  const outcome = await stamp(f);
  expect(outcome.baseSnapshotId).toBe(older);
  expect(outcome.baseAttestation).toEqual({
    manifestKey: `snapshots/${older}/manifest.json`,
    manifestSha256: sha(`manifest ${older}`),
    manifestSize: 321,
  });
  const [job] = await withSystemDbAccessContext(() => db.select().from(backupJobs).where(eq(backupJobs.id, f.dispatchJobId)));
  expect(job!.baseSnapshotId).toBe(older);
});

runDb('a capable helper with no verified base gets a full run and no base attestation', async () => {
  const f = await seed(1);
  await withSystemDbAccessContext(() => f.snapshot('unattested', 10));
  await withSystemDbAccessContext(() => f.snapshot('mismatch', 20, 'mismatch'));

  const outcome = await stamp(f);
  expect(outcome.baseSnapshotId).toBe('');
  expect(outcome.baseAttestation).toBeNull();
  const [job] = await withSystemDbAccessContext(() => db.select().from(backupJobs).where(eq(backupJobs.id, f.dispatchJobId)));
  expect(job!.baseSnapshotId).toBeNull();
});

runDb('a helper that has not reported its integrity protocol is only handed a verified base', async () => {
  const f = await seed(null);
  const older = await withSystemDbAccessContext(() => f.snapshot('older', 120, 'verified'));
  await withSystemDbAccessContext(() => f.snapshot('newest-unattested', 10));

  const outcome = await stamp(f);
  expect(outcome.baseSnapshotId).toBe(older);
  expect(outcome.baseAttestation).not.toBeNull();
});

runDb('an older helper keeps the newest eligible base and gets no base attestation', async () => {
  const f = await seed(0);
  await withSystemDbAccessContext(() => f.snapshot('older-verified', 120, 'verified'));
  const newest = await withSystemDbAccessContext(() => f.snapshot('newest-unattested', 10));

  const outcome = await stamp(f);
  expect(outcome.baseSnapshotId).toBe(newest);
  expect(outcome.baseAttestation).toBeNull();
});

async function dispatchPayload(f: Awaited<ReturnType<typeof seed>>) {
  const [config] = await withSystemDbAccessContext(() => db.select().from(backupConfigs).where(eq(backupConfigs.id, f.configId)));
  const prepared = await withSystemDbAccessContext(() =>
    __testOnly.prepareBackupDispatchTargets(
      { type: 'dispatch-backup', jobId: f.dispatchJobId, configId: f.configId, orgId: f.orgId, deviceId: f.deviceId },
      config!,
    ),
  );
  expect(prepared.status).toBe('ok');
  return (prepared.status === 'ok' ? prepared.prepared[0]!.command.payload : {}) as Record<string, unknown>;
}

runDb('the backup_run payload carries the base attestation for a capable helper only', async () => {
  const capable = await seed(1);
  const base = await withSystemDbAccessContext(() => capable.snapshot('verified', 60, 'verified'));
  const payload = await dispatchPayload(capable);
  expect(payload.baseSnapshotId).toBe(base);
  expect(payload.baseAttestation).toEqual({
    manifestKey: `snapshots/${base}/manifest.json`, manifestSha256: sha(`manifest ${base}`), manifestSize: 321,
  });

  const older = await seed(0);
  const legacyBase = await withSystemDbAccessContext(() => older.snapshot('verified', 60, 'verified'));
  const legacyPayload = await dispatchPayload(older);
  expect(legacyPayload.baseSnapshotId).toBe(legacyBase);
  expect(legacyPayload).not.toHaveProperty('baseAttestation');
});

runDb('a verified attestation recorded for another job than the snapshot row names is not a base', async () => {
  const f = await seed(1);
  const older = await withSystemDbAccessContext(() => f.snapshot('older', 120, 'verified'));
  const reused = await withSystemDbAccessContext(() => f.snapshot('reused', 10, 'verified'));
  await withSystemDbAccessContext(() => f.reassignJob(reused));
  const outcome = await stamp(f);
  expect(outcome.baseSnapshotId).toBe(older);
});

runDb('a device-local destination accepts the same device\u2019s producer_only snapshot as a base', async () => {
  const f = await seed(1, 'local');
  const base = await withSystemDbAccessContext(() => f.snapshot('local-base', 10, 'producer_only'));
  const outcome = await stamp(f);
  expect(outcome.baseSnapshotId).toBe(base);
  expect(outcome.baseAttestation).toEqual({
    manifestKey: `snapshots/${base}/manifest.json`, manifestSha256: sha(`manifest ${base}`), manifestSize: 321,
  });
});

runDb('a producer_only snapshot is never a base on a destination the server reads', async () => {
  const f = await seed(1, 's3');
  await withSystemDbAccessContext(() => f.snapshot('not-local', 10, 'producer_only'));
  const outcome = await stamp(f);
  expect(outcome.baseSnapshotId).toBe('');
  expect(outcome.baseAttestation).toBeNull();
});

runDb('#8318 §5.4: after a reattach, a snapshot of an earlier install is never the base; the next run is full', async () => {
  for (const integrity of [1, 0] as const) {
    const f = await seed(integrity);
    await withSystemDbAccessContext(() => f.snapshot('old-install', 120, 'verified'));
    // The boundary advanced the device to its next install 60 minutes ago.
    await withSystemDbAccessContext(() => db.update(devices)
      .set({ installIncarnation: 2, incarnationStartedAt: new Date(Date.now() - 60 * 60_000) })
      .where(eq(devices.id, f.deviceId)));

    const full = await stamp(f);
    expect(full.baseSnapshotId).toBe('');

    // A snapshot the new install produced is a base again.
    const fresh = await withSystemDbAccessContext(() => f.snapshot('new-install', 10, 'verified'));
    const incremental = await stamp(f);
    expect(incremental.baseSnapshotId).toBe(fresh);
  }
});

runDb('ordinary dispatch ignores checkpoint coverage and a series pins only its promoted verified base', async () => {
  const f = await seed(1, 's3');
  const ordinary = await withSystemDbAccessContext(() => f.snapshot('ordinary', 30, 'verified'));
  const { seriesId, base, pending } = await withSystemDbAccessContext(async () => {
    const [series] = await db.insert(backupSeedSeries).values({
      orgId: f.orgId, configId: f.configId, deviceId: f.deviceId, backupMode: 'file',
      storageIdentity: normalizeStorageIdentity(f.provider, f.providerConfig),
      layoutFingerprint: sha('layout'), filterFingerprint: sha('filters'), phase: 'seeding',
    }).returning();
    const checkpoint = async (name: string, age: number, verified: boolean) => {
      const snapshotId = await f.snapshot(name, age, verified ? 'verified' : 'pending');
      const [row] = await db.update(backupSnapshots).set({
        coverageKind: 'seed_checkpoint', seedSeriesId: series!.id, seedPromotedAt: new Date(),
      }).where(eq(backupSnapshots.snapshotId, snapshotId)).returning();
      // Leave the newest row completed to exercise the independent coverage filter.
      if (name !== 'mixed') await db.update(backupJobs).set({
        status: 'checkpointed', seedSeriesId: series!.id,
      }).where(eq(backupJobs.id, row!.jobId));
      return row!;
    };
    const base = await checkpoint('base', 60, true);
    const pending = await checkpoint('unverified', 20, false);
    await checkpoint('mixed', 10, true);
    await db.update(backupSeedSeries).set({ baseSnapshotDbId: base.id }).where(eq(backupSeedSeries.id, series!.id));
    return { seriesId: series!.id, base, pending };
  });
  expect((await stamp(f)).baseSnapshotId).toBe(ordinary);
  await withSystemDbAccessContext(() => db.update(backupJobs).set({ seedSeriesId: seriesId, seedOrdinal: 2 })
    .where(eq(backupJobs.id, f.dispatchJobId)));
  expect(await stamp(f)).toMatchObject({
    baseSnapshotId: base.snapshotId, baseAttestation: { manifestSha256: sha(`manifest ${base.snapshotId}`) },
  });
  await withSystemDbAccessContext(() => db.update(backupSeedSeries).set({ baseSnapshotDbId: pending.id })
    .where(eq(backupSeedSeries.id, seriesId)));
  await expect(stamp(f)).rejects.toThrow('base_unavailable');
});

runDb('without segment support, both SQL NULL metadata and a non-v4 marker remain eligible behind a newer v4 base', async () => {
  for (const metadata of [null, { manifestFormatVersion: 3 }]) {
    const f = await seed(1);
    const eligible = await withSystemDbAccessContext(async () => {
      await db.update(devices).set({ backupManifestProtocolVersion: 0 }).where(eq(devices.id, f.deviceId));
      const single = await f.snapshot('single', 20, 'verified');
      const segmented = await f.snapshot('segmented', 10, 'verified');
      await db.update(backupSnapshots).set({ metadata }).where(eq(backupSnapshots.snapshotId, single));
      await db.update(backupSnapshots).set({ metadata: { manifestFormatVersion: 4 } })
        .where(eq(backupSnapshots.snapshotId, segmented));
      return single;
    });
    expect((await stamp(f)).baseSnapshotId).toBe(eligible);
  }
});

runDb('only a v4 reader pins the newest segmented base, older helpers pin the eligible single object', async () => {
  for (const version of [null, 0, 1, 2]) {
    const f = await seed(1);
    const { older, newest } = await withSystemDbAccessContext(async () => {
      await db.update(devices).set({ backupManifestProtocolVersion: version }).where(eq(devices.id, f.deviceId));
      const older = await f.snapshot('single', 20, 'verified');
      const newest = await f.snapshot('segmented', 10, 'verified');
      await db.update(backupSnapshots).set({ metadata: { manifestFormatVersion: 4 } })
        .where(eq(backupSnapshots.snapshotId, newest));
      return { older, newest };
    });
    expect((await stamp(f)).baseSnapshotId).toBe(version === 1 ? newest : older);
  }
});

runDb('retries an expired verified base only when the epoch-zero series owns it', async () => {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
  try {
    const f = await progressiveFixture();
    const {seedFingerprints} = await import('../../services/backupSeedBlock');
    const key = {orgId: f.orgId, deviceId: f.deviceId, configId: f.configId, backupMode: 'file' as const,
      storageIdentity: normalizeStorageIdentity(f.provider, f.providerConfig)};
    const base = await withSystemDbAccessContext(async () => {
      await db.update(devices).set({backupSeedProtocolVersion: 2}).where(eq(devices.id, f.deviceId));
      const id = await f.snapshot('retry', 60, 'verified');
      const [row] = await db.update(backupSnapshots).set({expiresAt: new Date(0)})
        .where(eq(backupSnapshots.snapshotId, id)).returning();
      await db.update(backupJobs).set({backupMode: 'file'}).where(eq(backupJobs.id, row!.jobId));
      return row!;
    });
    expect((await stamp(f)).baseSnapshotId).toBe('');
    await withSystemDbAccessContext(async () => {
      const [series] = await db.insert(backupSeedSeries).values({
        ...key, baseSnapshotDbId: base.id, phase: 'reconciling',
        ...seedFingerprints({...key, incarnationStartedAt: null, payload: {paths: ['data']},
          root: {layout: 'legacy_flat', prefix: null}}),
      }).returning();
      await db.insert(backupJobs).values({...key, seedSeriesId: series!.id, status: 'checkpointed',
        seedOrdinal: 1, baseSnapshotId: base.snapshotId});
      await db.update(backupJobs).set({seedSeriesId: series!.id}).where(eq(backupJobs.id, f.dispatchJobId));
    });
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_LATER', 'on');
    expect(await stamp(f, true)).toMatchObject({
      baseSnapshotId: base.snapshotId, seed: {autoSlice: true, ordinal: 1, baseEpoch: 0},
    });
  } finally {
    vi.unstubAllEnvs();
  }
});
