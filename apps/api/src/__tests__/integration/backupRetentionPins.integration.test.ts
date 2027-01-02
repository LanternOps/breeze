import './setup';
import {listOpenSeedSeries, seriesDisplayColumns} from '../../services/backupSeedReads';
import {backupJobColumns} from '../../routes/backup/helpers';
import { getFirstPartyCoverageForDevices, listBackupHealthRows, summarizeBackupHealth } from '../../services/backupHealthReadModel';

import { describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  backupConfigs,
  configPolicyBackupSettings,
  backupSnapshotAttestations,
  backupJobs,
  backupPolicies,
  backupSeedSeries,
  backupSnapshotFiles,
  backupSnapshots,
  backupSnapshotRetirements,
  backupTreeCheckpoints,
  backupTreeCheckpointEntries,
  configurationPolicies,
  configPolicyFeatureLinks,
  deviceCommands,
  devices,
  organizations,
  partners,
  recoveryTokens,
  restoreJobs,
  sites,
} from '../../db/schema';
import { backupChains } from '../../db/schema/applicationBackup';
import { cleanupExpiredSnapshots } from '../../jobs/backupRetention';
import { processCleanupExpiredSnapshots, __testOnly } from '../../jobs/backupWorker';
import { applyBackupCommandResultToJob } from '../../services/backupResultPersistence';

const runDb = it.runIf(!!process.env.DATABASE_URL);

async function seedOrgDeviceConfig(unique: string) {
  const [partner] = await db.insert(partners).values({ name: `RP ${unique}`, slug: `rp-${unique}`, type: 'msp', plan: 'pro', status: 'active' }).returning({ id: partners.id });
  const [org] = await db.insert(organizations).values({ currencyCode: 'USD', partnerId: partner!.id, name: `RO ${unique}`, slug: `ro-${unique}`, type: 'customer', status: 'active' }).returning({ id: organizations.id });
  const [site] = await db.insert(sites).values({ orgId: org!.id, name: `RS ${unique}` }).returning({ id: sites.id });
  // A device that has reported an older backup helper (unrestricted base
  // selection); one that has not reported yet is only handed attested bases.
  const [device] = await db.insert(devices).values({ orgId: org!.id, siteId: site!.id, agentId: `ra-${unique}`, hostname: `rh-${unique}`, osType: 'windows', osVersion: '11', architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'online', backupReadProtocolVersion: 0, backupIntegrityProtocolVersion: 0, backupWriteProtocolVersion: 0 }).returning({ id: devices.id });
  const [config] = await db.insert(backupConfigs).values({ orgId: org!.id, name: `RC ${unique}`, type: 'file', provider: 'local', providerConfig: { path: `/tmp/gc-test-${unique}` } }).returning({ id: backupConfigs.id });
  return { orgId: org!.id, deviceId: device!.id, configId: config!.id };
}

// Retention keeps a device's newest restorable snapshot whatever its expiry.
// Scenarios about another retention rule first give the device a newer,
// unexpired snapshot under the same configuration, so the row under test is
// never that one.
async function seedNewerSnapshot(orgId: string, deviceId: string, configId: string, unique: string) {
  const [job] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
  await db.insert(backupSnapshots).values({
    orgId, jobId: job!.id, deviceId, configId, snapshotId: `newer-${unique}`, backupType: 'file',
    storageIdentity: `local::/tmp/gc-test-${unique}`,
    timestamp: new Date(Date.now() + 60 * 60 * 1000),
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
  });
  return job!.id;
}

// D18 §3.2: a base-pinned snapshot must survive retention even though its
// expires_at is in the past -- the pin, not the expiry, decides.
runDb("skips an expired snapshot pinned as a running job's base and writes no retirement", async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    await seedNewerSnapshot(orgId, deviceId, configId, unique);
    const [baseJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    const [baseSnap] = await db.insert(backupSnapshots).values({
      orgId, jobId: baseJob!.id, deviceId, configId,
      snapshotId: `base-snap-${unique}`, backupType: 'file', storageIdentity: `local::/tmp/gc-test-${unique}`,
      expiresAt: new Date(Date.now() - 60 * 60 * 1000),
    }).returning({ id: backupSnapshots.id });
    await db.insert(backupJobs).values({
      orgId, configId, deviceId, status: 'running', baseSnapshotId: `base-snap-${unique}`,
      publishLeaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      storageIdentity: `local::/tmp/gc-test-${unique}`,
    }).returning({ id: backupJobs.id });
    return { orgId, baseSnapId: baseSnap!.id };
  });

  const result = await cleanupExpiredSnapshots(ctx.orgId);
  expect(result.skippedPinned).toBeGreaterThanOrEqual(1);

  await withSystemDbAccessContext(async () => {
    const [row] = await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, ctx.baseSnapId));
    expect(row).toBeDefined();
    const retirements = await db.select().from(backupSnapshotRetirements).where(eq(backupSnapshotRetirements.snapshotId, `base-snap-${unique}`));
    expect(retirements.length).toBe(0);
  });
});

// D18 §3.3: an expired, unpinned snapshot is deleted AND its retirement row
// is written in the same commit.
runDb('deletes an unpinned expired snapshot and writes its retirement row', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    await seedNewerSnapshot(orgId, deviceId, configId, unique);
    const [job] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    const [snap] = await db.insert(backupSnapshots).values({
      orgId, jobId: job!.id, deviceId, configId,
      snapshotId: `expired-snap-${unique}`, backupType: 'file', storageIdentity: `local::/tmp/gc-test-${unique}`,
      expiresAt: new Date(Date.now() - 60 * 60 * 1000),
    }).returning({ id: backupSnapshots.id });
    return { orgId, snapId: snap!.id };
  });

  const result = await cleanupExpiredSnapshots(ctx.orgId);
  expect(result.deleted).toBeGreaterThanOrEqual(1);

  await withSystemDbAccessContext(async () => {
    const rows = await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, ctx.snapId));
    expect(rows.length).toBe(0);
    const retirements = await db.select().from(backupSnapshotRetirements).where(eq(backupSnapshotRetirements.snapshotId, `expired-snap-${unique}`));
    expect(retirements.length).toBe(1);
    expect(retirements[0]!.reason).toBe('expired');
  });
});

// D18 §3.7: proves the per-row-commit restructuring -- a later row's failure
// must not undo an earlier row's already-committed retirement. Forced here
// via a duplicate (storage_identity, snapshot_id) unique-constraint
// violation on the SECOND row's retirement insert (a manufactured collision
// against a pre-seeded retirement row) -- the first (non-colliding) row's
// delete+retirement must remain committed regardless of the second's failure.
runDb("one row failing on a unique-constraint collision does not undo an earlier row's committed retirement", async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    await seedNewerSnapshot(orgId, deviceId, configId, unique);
    const identity = `local::/tmp/gc-test-${unique}`;
    const [job1] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    const [collideSnap] = await db.insert(backupSnapshots).values({ orgId, jobId: job1!.id, deviceId, configId, snapshotId: `collide-${unique}`, backupType: 'file', storageIdentity: identity, expiresAt: new Date(Date.now() - 60 * 60 * 1000) }).returning({ id: backupSnapshots.id });
    const [job2] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    const [uniqueSnap] = await db.insert(backupSnapshots).values({ orgId, jobId: job2!.id, deviceId, configId, snapshotId: `unique-${unique}`, backupType: 'file', storageIdentity: identity, expiresAt: new Date(Date.now() - 60 * 60 * 1000) }).returning({ id: backupSnapshots.id });
    // Pre-seed the retirement row the colliding row's own insert will violate.
    await db.insert(backupSnapshotRetirements).values({ orgId, configId, deviceId, snapshotId: `collide-${unique}`, storageIdentity: identity, backupType: 'file', reason: 'manual' });
    return { orgId, collideSnapId: collideSnap!.id, uniqueSnapId: uniqueSnap!.id };
  });

  const result = await cleanupExpiredSnapshots(ctx.orgId);
  expect(result.failed).toBeGreaterThanOrEqual(1);
  expect(result.deleted).toBeGreaterThanOrEqual(1);

  await withSystemDbAccessContext(async () => {
    const uniqueRows = await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, ctx.uniqueSnapId));
    expect(uniqueRows.length).toBe(0); // the non-colliding row committed its delete
    const collideRows = await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, ctx.collideSnapId));
    expect(collideRows.length).toBe(1); // the colliding row's delete never happened -- retried next run
  });
});

// D18 §3.2 restore pin: WITH a command_id, the in-flight status check pins;
// WITHOUT one, only the linger pins (a commandless pending row is instead
// reaped by Task 7's staleCommandReaper rule, not by this pin lasting forever).
runDb('restore pin holds a snapshot with an in-flight, commanded restore', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    await seedNewerSnapshot(orgId, deviceId, configId, unique);
    const [job] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    const [snap] = await db.insert(backupSnapshots).values({ orgId, jobId: job!.id, deviceId, configId, snapshotId: `restore-pin-${unique}`, backupType: 'file', storageIdentity: `local::/tmp/gc-test-${unique}`, expiresAt: new Date(Date.now() - 60 * 60 * 1000) }).returning({ id: backupSnapshots.id });
    const [command] = await db.insert(deviceCommands).values({ deviceId, type: 'backup_restore', payload: {}, status: 'sent' }).returning({ id: deviceCommands.id });
    await db.insert(restoreJobs).values({ orgId, deviceId, snapshotId: snap!.id, restoreType: 'full', status: 'running', commandId: command!.id });
    return { orgId, snapId: snap!.id };
  });

  const result = await cleanupExpiredSnapshots(ctx.orgId);
  expect(result.skippedPinned).toBeGreaterThanOrEqual(1);

  await withSystemDbAccessContext(async () => {
    const rows = await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, ctx.snapId));
    expect(rows.length).toBe(1);
  });
});

runDb('a COMMANDLESS pending restore pins only for the linger, not indefinitely', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    await seedNewerSnapshot(orgId, deviceId, configId, unique);
    const [job] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    const [snap] = await db.insert(backupSnapshots).values({ orgId, jobId: job!.id, deviceId, configId, snapshotId: `commandless-restore-${unique}`, backupType: 'file', storageIdentity: `local::/tmp/gc-test-${unique}`, expiresAt: new Date(Date.now() - 60 * 60 * 1000) }).returning({ id: backupSnapshots.id });
    // commandId NULL, status pending, created recently -- still within the
    // 7-day-default linger, so the row IS pinned (linger, not status).
    await db.insert(restoreJobs).values({ orgId, deviceId, snapshotId: snap!.id, restoreType: 'full', status: 'pending', commandId: null, createdAt: new Date() });
    return { orgId, snapId: snap!.id };
  });

  const result = await cleanupExpiredSnapshots(ctx.orgId);
  expect(result.skippedPinned).toBeGreaterThanOrEqual(1);
});

// D18 §3.2 recovery-token pin: an active/authenticated token, or one not yet
// completed and still within its expiry + linger, pins the snapshot.
runDb('recovery-token pin holds a snapshot with an active BMR token', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    await seedNewerSnapshot(orgId, deviceId, configId, unique);
    const [job] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    const [snap] = await db.insert(backupSnapshots).values({ orgId, jobId: job!.id, deviceId, configId, snapshotId: `recovery-pin-${unique}`, backupType: 'system_image', storageIdentity: `local::/tmp/gc-test-${unique}`, expiresAt: new Date(Date.now() - 60 * 60 * 1000) }).returning({ id: backupSnapshots.id });
    await db.insert(recoveryTokens).values({
      orgId, deviceId, snapshotId: snap!.id, tokenHash: `hash-${unique}`, restoreType: 'bare_metal',
      status: 'active', expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    return { orgId, snapId: snap!.id };
  });

  const result = await cleanupExpiredSnapshots(ctx.orgId);
  expect(result.skippedPinned).toBeGreaterThanOrEqual(1);
});

// D18 §3.2/§4: the maxVersions prune pass must respect the SAME pins as the
// expiry pass -- a pinned row over the version cap is skipped, not pruned.
runDb('the max-versions prune pass respects an active base pin', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    const [oldJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000), completedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) }).returning({ id: backupJobs.id });
    const [oldSnap] = await db.insert(backupSnapshots).values({ orgId, jobId: oldJob!.id, deviceId, configId, snapshotId: `mv-old-${unique}`, backupType: 'file', storageIdentity: `local::/tmp/gc-test-${unique}`, timestamp: new Date(Date.now() - 2 * 60 * 60 * 1000) }).returning({ id: backupSnapshots.id });
    // Pin the OLDER (over-cap) snapshot as an in-flight job's base. Without a
    // configPolicyBackupSettings row carrying retention.maxVersions, the
    // maxVersions branch never fires for any group -- this test only proves
    // the pin check itself works identically in that pass; the group-cap
    // gating (retention lookup) is exercised by the unit suite.
    await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'running', baseSnapshotId: `mv-old-${unique}`, publishLeaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000), storageIdentity: `local::/tmp/gc-test-${unique}` });
    return { orgId, oldSnapId: oldSnap!.id };
  });

  await cleanupExpiredSnapshots(ctx.orgId);

  await withSystemDbAccessContext(async () => {
    const rows = await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, ctx.oldSnapId));
    expect(rows.length).toBe(1); // not expired (no expiresAt) and not pruned -- pin holds either way
  });
});

// D18 §3.1 late-result fence, through the real applyBackupCommandResultToJob
// path (not the mocked unit test) -- proves the whole chain end to end: a
// result arriving after the job's publish lease has expired is rejected.
runDb('a late result is rejected once its publish lease has expired (real DB)', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    const [job] = await db.insert(backupJobs).values({
      orgId, configId, deviceId, status: 'failed',
      errorLog: '[stale-backup-reaper] reaped: no progress',
      publishLeaseExpiresAt: new Date(Date.now() - 60 * 1000), // already expired
      storageIdentity: `local::/tmp/gc-test-${unique}`,
    }).returning({ id: backupJobs.id });
    return { orgId, deviceId, jobId: job!.id };
  });

  // Mirrors the real caller (jobs/backupWorker.ts's processResults): the
  // write runs inside a system DB access context, opened once by the
  // caller -- applyBackupCommandResultToJob does not open its own.
  const result = await withSystemDbAccessContext(() =>
    applyBackupCommandResultToJob({
      jobId: ctx.jobId, orgId: ctx.orgId, deviceId: ctx.deviceId, resultStatus: 'completed',
      result: { snapshotId: `late-${unique}`, snapshot: { id: `late-${unique}` }, filesBackedUp: 1, bytesBackedUp: 1 } as any,
      source: 'agent',
    })
  );

  expect(result.applied).toBe(true);
  await withSystemDbAccessContext(async () => {
    const [row] = await db.select().from(backupJobs).where(eq(backupJobs.id, ctx.jobId));
    expect(row!.status).toBe('failed');
    expect(row!.errorLog ?? '').toContain('publish_lease_expired');
    // No backup_snapshots row must have been created for the late result.
    const snaps = await db.select().from(backupSnapshots).where(eq(backupSnapshots.snapshotId, `late-${unique}`));
    expect(snaps.length).toBe(0);
  });
});

// D18 §3.1 concurrent dispatch vs retention, on TWO SEPARATE code paths racing
// the SAME snapshot row -- proves the lock order (job then snapshot, dispatch
// side; FOR UPDATE, retention side) leaves no dangling pin: either dispatch
// sees the pin survive (retention skipped it) or retention wins and dispatch
// falls back to a full run, never both "dispatch pinned a row retention also
// deleted."
runDb('concurrent dispatch-vs-retention on the same row never leaves a dangling pin', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    const [job] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    const [snap] = await db.insert(backupSnapshots).values({ orgId, jobId: job!.id, deviceId, configId, snapshotId: `race-${unique}`, backupType: 'file', storageIdentity: `local::/tmp/gc-test-${unique}`, expiresAt: new Date(Date.now() - 60 * 60 * 1000) }).returning({ id: backupSnapshots.id });
    const [dispatchJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'pending' }).returning({ id: backupJobs.id });
    return { orgId, deviceId, configId, snapId: snap!.id, dispatchJobId: dispatchJob!.id };
  });

  const [dispatchOutcome] = await Promise.all([
    withSystemDbAccessContext(() => __testOnly.stampDispatchPinAndIdentity({
      deviceId: ctx.deviceId, configId: ctx.configId, jobId: ctx.dispatchJobId,
      mode: 'file', provider: 'local', providerConfig: { path: `/tmp/gc-test-${unique}` },
    })),
    cleanupExpiredSnapshots(ctx.orgId),
  ]);

  await withSystemDbAccessContext(async () => {
    if (dispatchOutcome.baseSnapshotId === `race-${unique}`) {
      // Dispatch won: the snapshot row must still exist (retention saw the pin).
      const rows = await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, ctx.snapId));
      expect(rows.length).toBe(1);
    } else {
      // Retention won: dispatch must have fallen back to a full run, and the
      // dispatch job's own base_snapshot_id must be NULL, not dangling.
      expect(dispatchOutcome.baseSnapshotId).toBe('');
      const [dispatchJobRow] = await db.select().from(backupJobs).where(eq(backupJobs.id, ctx.dispatchJobId));
      expect(dispatchJobRow!.baseSnapshotId).toBeNull();
    }
  });
});

// D18 §6(6b) / §3.7 -- run through the actual WORKER HANDLER
// (processCleanupExpiredSnapshots: per-org retention loop -> sweep -> the D17
// final throw), not just cleanupExpiredSnapshots directly, proving the
// worker-level restructuring (Task 8) really does leave earlier retirements
// committed even when the run as a whole ends in the D17 throw.
runDb('processCleanupExpiredSnapshots: an org with a failing row still commits every other retirement, then throws', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    await seedNewerSnapshot(orgId, deviceId, configId, unique);
    const identity = `local::/tmp/gc-test-${unique}`;
    const [job1] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    const [okSnap] = await db.insert(backupSnapshots).values({ orgId, jobId: job1!.id, deviceId, configId, snapshotId: `worker-ok-${unique}`, backupType: 'file', storageIdentity: identity, expiresAt: new Date(Date.now() - 60 * 60 * 1000) }).returning({ id: backupSnapshots.id });
    const [job2] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    const [failSnap] = await db.insert(backupSnapshots).values({ orgId, jobId: job2!.id, deviceId, configId, snapshotId: `worker-fail-${unique}`, backupType: 'file', storageIdentity: identity, expiresAt: new Date(Date.now() - 60 * 60 * 1000) }).returning({ id: backupSnapshots.id });
    // Pre-seed the retirement row the second row's own insert will collide on.
    await db.insert(backupSnapshotRetirements).values({ orgId, configId, deviceId, snapshotId: `worker-fail-${unique}`, storageIdentity: identity, backupType: 'file', reason: 'manual' });
    return { orgId, okSnapId: okSnap!.id, failSnapId: failSnap!.id };
  });

  // processCleanupExpiredSnapshots iterates ALL orgs with expired snapshots
  // (module-level, not scoped to ctx.orgId) -- the D17 throw at the end is
  // expected given the seeded collision.
  await expect(processCleanupExpiredSnapshots()).rejects.toThrow(/snapshot row delete\(s\) failed/);

  await withSystemDbAccessContext(async () => {
    const okRows = await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, ctx.okSnapId));
    expect(okRows.length).toBe(0); // committed despite the throw happening after it
    const failRows = await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, ctx.failSnapId));
    expect(failRows.length).toBe(1); // this one legitimately failed and is retried next run
  });
});

// #5421 chain-base pin (live DB): D17 made backup_chains.full_snapshot_id
// ON DELETE SET NULL, so without a pin the DELETE succeeds, Postgres nulls the
// pointer, and the chain keeps reporting is_active/health='active' until the
// next differential runs. These two cases prove the hold and its release
// against real FK behaviour -- the unit suite's mock cannot.
runDb("an ACTIVE MSSQL chain's full snapshot is held by retention and its pointer survives", async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    await seedNewerSnapshot(orgId, deviceId, configId, unique);
    const [job] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    const [snap] = await db.insert(backupSnapshots).values({
      orgId, jobId: job!.id, deviceId, configId, snapshotId: `chain-full-${unique}`, backupType: 'application',
      storageIdentity: `local::/tmp/gc-test-${unique}`, expiresAt: new Date(Date.now() - 60 * 60 * 1000),
    }).returning({ id: backupSnapshots.id });
    const [chain] = await db.insert(backupChains).values({
      orgId, deviceId, configId, chainType: 'mssql', targetName: `db-${unique}`, targetId: `INSTANCE-${unique}`,
      isActive: true, fullSnapshotId: snap!.id, chainMetadata: { health: 'active', continuity: 'ok' },
    }).returning({ id: backupChains.id });
    return { orgId, snapId: snap!.id, chainId: chain!.id };
  });

  const result = await cleanupExpiredSnapshots(ctx.orgId);
  expect(result.skippedChainBase).toBeGreaterThanOrEqual(1);
  expect(result.deleted).toBe(0);

  await withSystemDbAccessContext(async () => {
    const rows = await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, ctx.snapId));
    expect(rows.length).toBe(1);
    const [chain] = await db.select().from(backupChains).where(eq(backupChains.id, ctx.chainId));
    // The whole point: no silent SET NULL behind an "active" chain.
    expect(chain!.fullSnapshotId).toBe(ctx.snapId);
    expect(chain!.isActive).toBe(true);
    const retirements = await db.select().from(backupSnapshotRetirements).where(eq(backupSnapshotRetirements.snapshotId, `chain-full-${unique}`));
    expect(retirements.length).toBe(0);
  });
});

runDb('an INACTIVE chain does not hold its full snapshot -- the hold releases', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    await seedNewerSnapshot(orgId, deviceId, configId, unique);
    const [job] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    const [snap] = await db.insert(backupSnapshots).values({
      orgId, jobId: job!.id, deviceId, configId, snapshotId: `dead-chain-full-${unique}`, backupType: 'application',
      storageIdentity: `local::/tmp/gc-test-${unique}`, expiresAt: new Date(Date.now() - 60 * 60 * 1000),
    }).returning({ id: backupSnapshots.id });
    const [chain] = await db.insert(backupChains).values({
      orgId, deviceId, configId, chainType: 'mssql', targetName: `db-${unique}`, targetId: `INSTANCE-${unique}`,
      isActive: false, fullSnapshotId: snap!.id,
      chainMetadata: { health: 'broken', continuity: 'missing_full_backup' },
    }).returning({ id: backupChains.id });
    return { orgId, snapId: snap!.id, chainId: chain!.id };
  });

  const result = await cleanupExpiredSnapshots(ctx.orgId);
  expect(result.deleted).toBeGreaterThanOrEqual(1);
  expect(result.skippedChainBase).toBe(0);

  await withSystemDbAccessContext(async () => {
    const rows = await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, ctx.snapId));
    expect(rows.length).toBe(0);
    const [chain] = await db.select().from(backupChains).where(eq(backupChains.id, ctx.chainId));
    expect(chain!.fullSnapshotId).toBeNull(); // ON DELETE SET NULL on a chain that is already broken
  });
});

// #6351: an ordinary daily snapshot expires at `taken + keepDaily` (7 days by
// default) while dispatch's publish lease runs to `now + BACKUP_BASE_LEASE_MS`
// (also 7 days). The old candidate filter demanded
// `expires_at > publish_lease_expires_at`, which the newest snapshot missed by
// exactly the gap between the two runs — so EVERY daily backup fell back to a
// full copy. A snapshot that is merely unexpired right now must be picked as
// the base; the pin (proved by the first test in this file) is what keeps it
// alive across the lease.
runDb('picks a base that expires inside the publish-lease window (#6351)', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const identity = `local::/tmp/gc-test-${unique}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    const [baseJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    await db.insert(backupSnapshots).values({
      orgId, jobId: baseJob!.id, deviceId, configId,
      snapshotId: `lease-base-${unique}`, backupType: 'file', storageIdentity: identity,
      // 7 days minus a minute: unexpired now, but short of `now + 7d` lease.
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000 - 60 * 1000),
    });
    const [dispatchJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'pending' }).returning({ id: backupJobs.id });
    return { orgId, deviceId, configId, dispatchJobId: dispatchJob!.id };
  });

  const outcome = await withSystemDbAccessContext(() => __testOnly.stampDispatchPinAndIdentity({
    deviceId: ctx.deviceId, configId: ctx.configId, jobId: ctx.dispatchJobId,
    mode: 'file', provider: 'local', providerConfig: { path: `/tmp/gc-test-${unique}` },
  }));

  expect(outcome.baseSnapshotId).toBe(`lease-base-${unique}`);
  await withSystemDbAccessContext(async () => {
    const [row] = await db.select().from(backupJobs).where(eq(backupJobs.id, ctx.dispatchJobId));
    expect(row!.baseSnapshotId).toBe(`lease-base-${unique}`);
  });
});

// The other half of the same contract: an ALREADY-expired snapshot is still
// not a base, so relaxing the lease comparison did not relax expiry itself.
runDb('still refuses an already-expired snapshot as a base (#6351)', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const identity = `local::/tmp/gc-test-${unique}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    const [baseJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    await db.insert(backupSnapshots).values({
      orgId, jobId: baseJob!.id, deviceId, configId,
      snapshotId: `stale-base-${unique}`, backupType: 'file', storageIdentity: identity,
      expiresAt: new Date(Date.now() - 60 * 1000),
    });
    const [dispatchJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'pending' }).returning({ id: backupJobs.id });
    return { orgId, deviceId, configId, dispatchJobId: dispatchJob!.id };
  });

  const outcome = await withSystemDbAccessContext(() => __testOnly.stampDispatchPinAndIdentity({
    deviceId: ctx.deviceId, configId: ctx.configId, jobId: ctx.dispatchJobId,
    mode: 'file', provider: 'local', providerConfig: { path: `/tmp/gc-test-${unique}` },
  }));

  expect(outcome.baseSnapshotId).toBe('');
  await withSystemDbAccessContext(async () => {
    const [row] = await db.select().from(backupJobs).where(eq(backupJobs.id, ctx.dispatchJobId));
    expect(row!.baseSnapshotId).toBeNull();
  });
});

// #6351 review fix: the two contracts this change sits between, chained in
// ONE test instead of proved separately — dispatch selects a base that
// expires inside the lease window, then the REAL retention sweep runs against
// the pin dispatch actually wrote. The base must survive, because the pin
// (not expires_at) is what protects an in-flight run.
runDb('a base selected inside the lease window survives a real retention sweep (#6351)', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const identity = `local::/tmp/gc-test-${unique}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    const [baseJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    const [baseSnap] = await db.insert(backupSnapshots).values({
      orgId, jobId: baseJob!.id, deviceId, configId,
      snapshotId: `chain-base-${unique}`, backupType: 'file', storageIdentity: identity,
      // Unexpired at dispatch, but expired by the time retention runs below.
      expiresAt: new Date(Date.now() + 2000),
    }).returning({ id: backupSnapshots.id });
    const [dispatchJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'pending' }).returning({ id: backupJobs.id });
    return { orgId, deviceId, configId, baseSnapId: baseSnap!.id, dispatchJobId: dispatchJob!.id };
  });

  const outcome = await withSystemDbAccessContext(() => __testOnly.stampDispatchPinAndIdentity({
    deviceId: ctx.deviceId, configId: ctx.configId, jobId: ctx.dispatchJobId,
    mode: 'file', provider: 'local', providerConfig: { path: `/tmp/gc-test-${unique}` },
  }));
  expect(outcome.baseSnapshotId).toBe(`chain-base-${unique}`);

  // Let the base's own expiry pass, then run the real sweep.
  await new Promise((resolve) => setTimeout(resolve, 2500));
  await withSystemDbAccessContext(() => db.update(backupJobs).set({ status: 'running' }).where(eq(backupJobs.id, ctx.dispatchJobId)));
  await cleanupExpiredSnapshots(ctx.orgId);

  await withSystemDbAccessContext(async () => {
    const rows = await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, ctx.baseSnapId));
    expect(rows.length).toBe(1); // pinned by the dispatch above, not reclaimed
    const retirements = await db.select().from(backupSnapshotRetirements).where(eq(backupSnapshotRetirements.snapshotId, `chain-base-${unique}`));
    expect(retirements.length).toBe(0);
  });
});

// #6351 review fix: drive the fallback-reason probe through REAL SQL (the
// pure classifier tests supply the probe object directly and so cannot catch
// a field-mapping or join bug in the query that feeds it).
runDb('logs a classified reason when the only snapshot is already expired (#6351)', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const identity = `local::/tmp/gc-test-${unique}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    const [baseJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    await db.insert(backupSnapshots).values({
      orgId, jobId: baseJob!.id, deviceId, configId,
      snapshotId: `reason-base-${unique}`, backupType: 'file', storageIdentity: identity,
      expiresAt: new Date(Date.now() - 60 * 1000),
    });
    const [dispatchJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'pending' }).returning({ id: backupJobs.id });
    return { deviceId, configId, dispatchJobId: dispatchJob!.id };
  });

  const warnings: string[] = [];
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });
  try {
    await withSystemDbAccessContext(() => __testOnly.stampDispatchPinAndIdentity({
      deviceId: ctx.deviceId, configId: ctx.configId, jobId: ctx.dispatchJobId,
      mode: 'file', provider: 'local', providerConfig: { path: `/tmp/gc-test-${unique}` },
    }));
  } finally {
    warnSpy.mockRestore();
  }

  const fallbackLine = warnings.find((w) => w.includes('will upload a FULL copy'));
  expect(fallbackLine).toBeDefined();
  expect(fallbackLine).toContain('reason=base_expired');
  expect(fallbackLine).toContain(ctx.dispatchJobId);
});

// Same probe path, different first-failing filter: a snapshot written under a
// previous bucket/path must be reported as an identity change, not as expiry.
runDb('logs storage_identity_changed when the newest snapshot is on another identity (#6351)', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    const [baseJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    await db.insert(backupSnapshots).values({
      orgId, jobId: baseJob!.id, deviceId, configId,
      snapshotId: `moved-base-${unique}`, backupType: 'file',
      storageIdentity: `local::/tmp/gc-test-OLD-${unique}`,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    const [dispatchJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'pending' }).returning({ id: backupJobs.id });
    return { deviceId, configId, dispatchJobId: dispatchJob!.id };
  });

  const warnings: string[] = [];
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });
  try {
    await withSystemDbAccessContext(() => __testOnly.stampDispatchPinAndIdentity({
      deviceId: ctx.deviceId, configId: ctx.configId, jobId: ctx.dispatchJobId,
      mode: 'file', provider: 'local', providerConfig: { path: `/tmp/gc-test-${unique}` },
    }));
  } finally {
    warnSpy.mockRestore();
  }

  const fallbackLine = warnings.find((w) => w.includes('will upload a FULL copy'));
  expect(fallbackLine).toBeDefined();
  expect(fallbackLine).toContain('reason=storage_identity_changed');
});

// system_image dispatch over file-only history: proves the mode branch of the
// candidate query against real SQL, not just the pure classifier.
runDb('refuses a file snapshot as a system_image base and says so (#6351)', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const identity = `local::/tmp/gc-test-${unique}`;
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    const [baseJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
    await db.insert(backupSnapshots).values({
      orgId, jobId: baseJob!.id, deviceId, configId,
      snapshotId: `file-base-${unique}`, backupType: 'file', storageIdentity: identity,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    const [dispatchJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'pending' }).returning({ id: backupJobs.id });
    return { deviceId, configId, dispatchJobId: dispatchJob!.id };
  });

  const warnings: string[] = [];
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });
  let outcome;
  try {
    outcome = await withSystemDbAccessContext(() => __testOnly.stampDispatchPinAndIdentity({
      deviceId: ctx.deviceId, configId: ctx.configId, jobId: ctx.dispatchJobId,
      mode: 'system_image', provider: 'local', providerConfig: { path: `/tmp/gc-test-${unique}` },
    }));
  } finally {
    warnSpy.mockRestore();
  }

  expect(outcome!.baseSnapshotId).toBe('');
  expect(warnings.find((w) => w.includes('will upload a FULL copy'))).toContain('reason=backup_type_mismatch');
});

// Snapshot key layout: retention is row-driven and never retires a row whose
// object-key layout this server does not understand (that would hand its
// prefix to storage GC). Legal hold and immutability keep working exactly as
// before for ordinary rows.
runDb('never retires an expired snapshot written in an unsupported key layout; legal hold and immutability are unchanged', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const identity = `local::/tmp/gc-test-${unique}`;
  const past = new Date(Date.now() - 60 * 60 * 1000);
  const ctx = await withSystemDbAccessContext(async () => {
    const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
    await seedNewerSnapshot(orgId, deviceId, configId, unique);
    const insert = async (snapshotId: string, extra: Record<string, unknown>) => {
      const [job] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
      const [row] = await db.insert(backupSnapshots).values({
        orgId, jobId: job!.id, deviceId, configId, snapshotId, backupType: 'file', storageIdentity: identity, expiresAt: past, ...extra,
      }).returning({ id: backupSnapshots.id });
      return row!.id;
    };
    return {
      orgId,
      otherLayoutId: await insert(`other-layout-${unique}`, { keyLayout: 'device_scoped' }),
      heldId: await insert(`held-${unique}`, { legalHold: true, legalHoldReason: 'litigation' }),
      immutableId: await insert(`immutable-${unique}`, { isImmutable: true, immutableUntil: new Date(Date.now() + 24 * 60 * 60 * 1000) }),
      plainId: await insert(`plain-${unique}`, {}),
    };
  });

  const result = await cleanupExpiredSnapshots(ctx.orgId);
  expect(result.skippedUnsupportedLayout).toBe(1);
  expect(result.skippedLegalHold).toBe(1);
  expect(result.skippedImmutable).toBe(1);
  expect(result.deleted).toBe(1);

  await withSystemDbAccessContext(async () => {
    for (const [id, kept] of [[ctx.otherLayoutId, true], [ctx.heldId, true], [ctx.immutableId, true], [ctx.plainId, false]] as const) {
      const rows = await db.select({ id: backupSnapshots.id }).from(backupSnapshots).where(eq(backupSnapshots.id, id));
      expect(rows.length, id).toBe(kept ? 1 : 0);
    }
    const retirements = await db.select().from(backupSnapshotRetirements).where(eq(backupSnapshotRetirements.storageIdentity, identity));
    expect(retirements.map((r) => r.snapshotId)).toEqual([`plain-${unique}`]);
  });
});

// #11027: the reason a run has no incremental base used to live only in a log
// line. These drive the real dispatch stamp against Postgres.
describe('full_backup_reason (#11027)', () => {
  async function stampedReason(
    ctx: { deviceId: string; configId: string; dispatchJobId: string },
    providerConfig: Record<string, unknown>,
    provider = 'local',
  ) {
    const outcome = await withSystemDbAccessContext(() => __testOnly.stampDispatchPinAndIdentity({
      deviceId: ctx.deviceId, configId: ctx.configId, jobId: ctx.dispatchJobId,
      mode: 'file', provider, providerConfig,
    }));
    const row = await withSystemDbAccessContext(async () => {
      const [r] = await db.select().from(backupJobs).where(eq(backupJobs.id, ctx.dispatchJobId));
      return r!;
    });
    return { outcome, row };
  }

  runDb('first dispatch stamps no_prior_snapshot', async () => {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ctx = await withSystemDbAccessContext(async () => {
      const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
      const [dispatchJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'pending' }).returning({ id: backupJobs.id });
      return { deviceId, configId, dispatchJobId: dispatchJob!.id };
    });

    const { outcome, row } = await stampedReason(ctx, { path: `/tmp/gc-test-${unique}` });

    expect(outcome.baseSnapshotId).toBe('');
    expect(row.fullBackupReason).toBe('no_prior_snapshot');
  });

  runDb('an invalid destination prefix stamps invalid_destination_prefix', async () => {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ctx = await withSystemDbAccessContext(async () => {
      const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
      const [dispatchJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'pending' }).returning({ id: backupJobs.id });
      return { deviceId, configId, dispatchJobId: dispatchJob!.id };
    });

    const { outcome, row } = await stampedReason(ctx, { bucket: `b-${unique}`, region: 'us-east-1', prefix: 'msp//acme' }, 's3');

    expect(outcome.baseSnapshotId).toBe('');
    expect(row.fullBackupReason).toBe('invalid_destination_prefix');
  });

  runDb('dispatch with an eligible base leaves it NULL', async () => {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const identity = `local::/tmp/gc-test-${unique}`;
    const ctx = await withSystemDbAccessContext(async () => {
      const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
      const [baseJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
      await db.insert(backupSnapshots).values({
        orgId, jobId: baseJob!.id, deviceId, configId,
        snapshotId: `reason-base-${unique}`, backupType: 'file', storageIdentity: identity,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });
      // A reason left by an earlier dispatch of the same job must not survive
      // a later dispatch that found a base.
      const [dispatchJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'pending', fullBackupReason: 'no_prior_snapshot' }).returning({ id: backupJobs.id });
      return { deviceId, configId, dispatchJobId: dispatchJob!.id };
    });

    const { outcome, row } = await stampedReason(ctx, { path: `/tmp/gc-test-${unique}` });

    expect(outcome.baseSnapshotId).toBe(`reason-base-${unique}`);
    expect(row.baseSnapshotId).toBe(`reason-base-${unique}`);
    expect(row.fullBackupReason).toBeNull();
  });

  runDb('key-root change stamps key_root_changed', async () => {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const identity = `local::/tmp/gc-test-${unique}`;
    const ctx = await withSystemDbAccessContext(async () => {
      const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
      const [baseJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
      // Same device, config and destination, recorded under another prefix.
      await db.insert(backupSnapshots).values({
        orgId, jobId: baseJob!.id, deviceId, configId,
        snapshotId: `reason-root-${unique}`, backupType: 'file', storageIdentity: identity,
        keyLayout: 'prefixed_flat', keyPrefix: 'msp/old',
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });
      const [dispatchJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'pending' }).returning({ id: backupJobs.id });
      return { deviceId, configId, dispatchJobId: dispatchJob!.id };
    });

    const { outcome, row } = await stampedReason(ctx, { path: `/tmp/gc-test-${unique}` });

    expect(outcome.baseSnapshotId).toBe('');
    expect(row.fullBackupReason).toBe('key_root_changed');
  });

  // A helper that verifies its base is only handed an attested one. The
  // transaction stamps no_verified_base; the probe after commit then says why
  // more precisely when it can.
  async function seedAttestedHelper(unique: string, snapshot?: Record<string, unknown>) {
    return withSystemDbAccessContext(async () => {
      const { orgId, deviceId, configId } = await seedOrgDeviceConfig(unique);
      await db.update(devices).set({ backupIntegrityProtocolVersion: 1 }).where(eq(devices.id, deviceId));
      if (snapshot) {
        const [baseJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'completed', startedAt: new Date(), completedAt: new Date() }).returning({ id: backupJobs.id });
        await db.insert(backupSnapshots).values({
          orgId, jobId: baseJob!.id, deviceId, configId,
          snapshotId: `reason-attest-${unique}`, backupType: 'file', storageIdentity: `local::/tmp/gc-test-${unique}`,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
          ...snapshot,
        });
      }
      const [dispatchJob] = await db.insert(backupJobs).values({ orgId, configId, deviceId, status: 'pending' }).returning({ id: backupJobs.id });
      return { deviceId, configId, dispatchJobId: dispatchJob!.id };
    });
  }

  runDb('a verifying helper with no earlier backup at all stamps no_prior_snapshot', async () => {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ctx = await seedAttestedHelper(unique);

    const { row } = await stampedReason(ctx, { path: `/tmp/gc-test-${unique}` });

    expect(row.fullBackupReason).toBe('no_prior_snapshot');
  });

  runDb('a verifying helper whose only candidate is unattested stamps no_verified_base', async () => {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ctx = await seedAttestedHelper(unique, {});

    const { outcome, row } = await stampedReason(ctx, { path: `/tmp/gc-test-${unique}` });

    expect(outcome.baseSnapshotId).toBe('');
    expect(row.fullBackupReason).toBe('no_verified_base');
  });

  runDb('a verifying helper after a prefix change stamps key_root_changed', async () => {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ctx = await seedAttestedHelper(unique, { keyLayout: 'prefixed_flat', keyPrefix: 'msp/old' });

    const { row } = await stampedReason(ctx, { path: `/tmp/gc-test-${unique}` });

    expect(row.fullBackupReason).toBe('key_root_changed');
  });
});

async function seedCheckpointBase() {
  return withSystemDbAccessContext(async () => {
    const unique = crypto.randomUUID();
    const key = await seedOrgDeviceConfig(unique);
    const storageIdentity = `local::/tmp/gc-test-${unique}`;
    const [series] = await db.insert(backupSeedSeries).values({
      ...key, storageIdentity, phase: 'seeding', layoutFingerprint: 'a'.repeat(64), filterFingerprint: 'b'.repeat(64),
    }).returning();
    const seriesId = series!.id;
    const slice = async (ordinal: number, paths: string[]) => {
      const stamp = { ...key, storageIdentity, seedSeriesId: seriesId, seedOrdinal: ordinal };
      const [job] = await db.insert(backupJobs).values({
        ...stamp, status: 'checkpointed', seedResult: { seedFilesDroppedByFilter: 0, seedFilesDroppedDeleted: 0 },
      }).returning();
      const [row] = await db.insert(backupSnapshots).values({
        ...stamp, snapshotId: `slice-${ordinal}-${unique}`, jobId: job!.id, coverageKind: 'seed_checkpoint',
        captureEndedAt: new Date(Date.now() - 60_000), seedPromotedAt: ordinal === 1 ? new Date() : null,
        fileIndexStatus: ordinal === 1 ? 'complete' : 'none', fileCount: paths.length,
      }).returning();
      await db.insert(backupSnapshotFiles).values(paths.map(sourcePath => ({
        snapshotDbId: row!.id, sourcePath, backupPath: sourcePath,
      })));
      return row!;
    };
    const base = await slice(1, ['keep', 'remove']);
    return { key, unique, storageIdentity, seriesId, base, slice };
  });
}

async function seedCheckpointPair() {
  return withSystemDbAccessContext(async () => {
    const { key, unique, seriesId, base, slice } = await seedCheckpointBase();
    const next = await slice(2, ['keep', 'added']);
    const setPointers = (baseSnapshotDbId: string, pendingSnapshotDbId: string | null) =>
      db.update(backupSeedSeries).set({ baseSnapshotDbId, pendingSnapshotDbId }).where(eq(backupSeedSeries.id, seriesId));
    await setPointers(base.id, next.id);
    const promote = async () => {
      await setPointers(next.id, null);
      await db.update(backupSnapshots).set({ seedPromotedAt: new Date() }).where(eq(backupSnapshots.id, next.id));
    };
    const cleanup = () => cleanupExpiredSnapshots(key.orgId);
    const remaining = () => withSystemDbAccessContext(async () =>
      (await db.select().from(backupSnapshots).where(eq(backupSnapshots.orgId, key.orgId))).map(row => row.id));
    const ready = async () => {
      await promote();
      await db.update(backupSnapshots).set({ fileIndexStatus: 'complete' }).where(eq(backupSnapshots.id, next.id));
      await db.update(backupJobs).set({ seedResult: { seedFilesDroppedByFilter: 1, seedFilesDroppedDeleted: 0 } })
        .where(eq(backupJobs.id, next.jobId));
    };
    return { ...key, unique, base, next, seriesId, promote, cleanup, remaining, ready, slice, setPointers };
  });
}

runDb('retains the promoted and pending pair through promotion, indexing, drop accounting and legal hold', async () => {
  const f = await seedCheckpointPair();
  expect((await f.cleanup()).deleted).toBe(0);
  await withSystemDbAccessContext(f.promote);
  expect((await f.cleanup()).deleted).toBe(0);
  await withSystemDbAccessContext(() => db.update(backupSnapshots).set({ fileIndexStatus: 'complete' })
    .where(eq(backupSnapshots.id, f.next.id)));
  expect((await f.cleanup()).deleted).toBe(0); // same total, one unaccounted path
  await withSystemDbAccessContext(async () => {
    await db.update(backupJobs).set({ seedResult: { seedFilesDroppedByFilter: 1, seedFilesDroppedDeleted: 0 } })
      .where(eq(backupJobs.id, f.next.jobId));
    await db.update(backupSnapshots).set({ legalHold: true }).where(eq(backupSnapshots.id, f.base.id));
  });
  expect((await f.cleanup()).skippedLegalHold).toBe(1);
  await withSystemDbAccessContext(() => db.update(backupSnapshots).set({ legalHold: false }).where(eq(backupSnapshots.id, f.base.id)));
  expect((await f.cleanup()).deleted).toBe(1);
  expect(await f.remaining()).toEqual([f.next.id]);
});

runDb('a pinned first slice keeps the second until both can retire in order', async () => {
  const f = await seedCheckpointPair();
  const third = await withSystemDbAccessContext(async () => {
    await f.ready();
    const last = await f.slice(3, ['keep', 'added']);
    await db.update(backupSnapshots).set({ seedPromotedAt: new Date(), fileIndexStatus: 'complete' })
      .where(eq(backupSnapshots.id, last.id));
    await f.setPointers(last.id, null);
    await db.insert(restoreJobs).values({
      orgId: f.orgId, deviceId: f.deviceId, snapshotId: f.base.id, restoreType: 'selective', status: 'running',
    });
    return last;
  });
  expect(await f.cleanup()).toMatchObject({ deleted: 0, skippedPinned: 1, seedRetained: { olderCheckpoint: 1 } });
  await withSystemDbAccessContext(() => db.delete(restoreJobs).where(eq(restoreJobs.snapshotId, f.base.id)));
  expect((await f.cleanup()).deleted).toBe(2);
  expect(await f.remaining()).toEqual([third.id]);
});

runDb('delta inherits keep, tombstones remove and accounts for dropped directory and symlink entries', async () => {
  const f = await seedCheckpointPair();
  await withSystemDbAccessContext(async () => {
    await f.ready();
    await db.insert(backupSnapshotFiles).values((['dir', 'symlink'] as const).map(kind => ({
      snapshotDbId: f.base.id, sourcePath: kind, backupPath: '', kind,
    })));
    await db.update(backupSnapshots).set({ fileCount: 4 }).where(eq(backupSnapshots.id, f.base.id));
    const [header] = await db.insert(backupTreeCheckpoints).values({
      orgId: f.orgId, deviceId: f.deviceId, configId: f.configId, storageIdentity: f.base.storageIdentity!,
      backupType: 'file', keyLayout: 'legacy_flat', entryCount: 2, sourceManifestSha256: 'a'.repeat(64),
    }).returning();
    await db.insert(backupTreeCheckpointEntries).values(['keep', 'remove'].map((sourcePath, i) => ({
      checkpointId: header!.id, entryNo: i + 1, sourcePath, backupPath: sourcePath,
    })));
    await db.delete(backupSnapshotFiles).where(eq(backupSnapshotFiles.snapshotDbId, f.next.id));
    await db.insert(backupSnapshotFiles).values([
      { snapshotDbId: f.next.id, sourcePath: 'remove', backupPath: '', checkpointEntryNo: 2 },
      { snapshotDbId: f.next.id, sourcePath: 'added', backupPath: 'added' },
    ]);
    await db.update(backupSnapshots).set({ fileIndexFormat: 'delta', fileIndexCheckpointId: header!.id })
      .where(eq(backupSnapshots.id, f.next.id));
  });
  expect(await f.cleanup()).toMatchObject({ deleted: 0, seedRetained: { indexMismatch: 1 } });
  await withSystemDbAccessContext(() => db.update(backupJobs)
    .set({ seedResult: { seedFilesDroppedByFilter: 1, seedFilesDroppedDeleted: 2 } })
    .where(eq(backupJobs.id, f.next.jobId)));
  expect((await f.cleanup()).deleted).toBe(1);
  expect(await f.remaining()).toEqual([f.next.id]);
});

runDb('a locked series defers an otherwise releasable predecessor until the next pass', async () => {
  const f = await seedCheckpointPair();
  await withSystemDbAccessContext(f.ready);
  await withSystemDbAccessContext(async () => {
    await db.select().from(backupSeedSeries).where(eq(backupSeedSeries.id, f.seriesId)).for('update');
    expect(await runOutsideDbContext(f.cleanup)).toMatchObject({ deleted: 0, failed: 0 });
  });
  expect((await f.cleanup()).deleted).toBe(1);
  expect(await f.remaining()).toEqual([f.next.id]);
});

runDb('retention does not wait for the promoting transaction', async () => {
  const f = await seedCheckpointPair();
  await withSystemDbAccessContext(async () => {
    // Pause the promoting transaction before its FK update takes a key-share
    // lock on the pending snapshot. Cleanup must defer to the series lock.
    await db.select().from(backupSeedSeries).where(eq(backupSeedSeries.id, f.seriesId)).for('update');
    expect(await runOutsideDbContext(f.cleanup)).toMatchObject({ deleted: 0, failed: 0 });
    await f.promote();
  });
  expect(await f.remaining()).toEqual(expect.arrayContaining([f.base.id, f.next.id]));
});

runDb('superseded base waits for the same selection and a dropped pending row respects a restore pin', async () => {
  const f = await seedCheckpointPair();
  const laterJobId = await withSystemDbAccessContext(async () => {
    await db.update(backupSeedSeries).set({ phase: 'superseded', closedAt: new Date(), pendingSnapshotDbId: null })
      .where(eq(backupSeedSeries.id, f.seriesId));
    await db.update(backupSnapshots).set({ seedDroppedAt: new Date() }).where(eq(backupSnapshots.id, f.next.id));
    await db.insert(restoreJobs).values({
      orgId: f.orgId, deviceId: f.deviceId, snapshotId: f.next.id, restoreType: 'selective', status: 'running',
    });
    const jobId = await seedNewerSnapshot(f.orgId, f.deviceId, f.configId, f.unique);
    await db.update(backupJobs).set({ backupMode: 'file' }).where(eq(backupJobs.id, jobId));
    return jobId;
  });
  expect(await f.cleanup()).toMatchObject({ deleted: 0, skippedPinned: 1 });
  const linkId = await withSystemDbAccessContext(async () => {
    await db.update(backupJobs).set({ backupMode: null }).where(eq(backupJobs.id, laterJobId));
    await db.update(backupSnapshots).set({ configId: null }).where(eq(backupSnapshots.jobId, laterJobId));
    const [policy] = await db.insert(configurationPolicies).values({
      orgId: f.orgId, name: 'Other selection', status: 'active',
    }).returning();
    const [link] = await db.insert(configPolicyFeatureLinks).values({
      configPolicyId: policy!.id, featureType: 'backup',
    }).returning();
    return link!.id;
  });
  expect((await f.cleanup()).deleted).toBe(0); // only config differs
  await withSystemDbAccessContext(async () => {
    await db.update(backupSnapshots).set({ configId: f.configId }).where(eq(backupSnapshots.jobId, laterJobId));
    await db.update(backupJobs).set({ featureLinkId: linkId }).where(eq(backupJobs.id, laterJobId));
  });
  expect((await f.cleanup()).deleted).toBe(0); // only feature link differs
  await withSystemDbAccessContext(() => db.update(backupJobs).set({ featureLinkId: null }).where(eq(backupJobs.id, laterJobId)));
  expect((await f.cleanup()).deleted).toBe(1);
  expect(await f.remaining()).not.toContain(f.base.id);
});

runDb('an orphan ages from its capture end using the job policy even without a series', async () => {
  const f = await seedCheckpointPair();
  await withSystemDbAccessContext(async () => {
    await db.delete(backupSeedSeries).where(eq(backupSeedSeries.id, f.seriesId));
    const [policy] = await db.insert(backupPolicies).values({
      orgId: f.orgId, configId: f.configId, name: 'orphan', schedule: {}, retention: {}, targets: {},
      gfsConfig: { retentionDays: 2 },
    }).returning();
    await db.update(backupJobs).set({ policyId: policy!.id }).where(eq(backupJobs.id, f.base.jobId));
  });
  expect((await f.cleanup()).deleted).toBe(0);
  await withSystemDbAccessContext(() => db.update(backupSnapshots).set({ captureEndedAt: new Date(Date.now() - 3 * 86_400_000) })
    .where(eq(backupSnapshots.id, f.base.id)));
  expect((await f.cleanup()).deleted).toBe(1);
  expect(await f.remaining()).not.toContain(f.base.id);
});

runDb.each([true, false])('result persistence leaves checkpoint tags and expiry unset (private %s)', async privateSeries => {
  await withSystemDbAccessContext(async () => {
    // Publication inserts slice two itself. Start just after promotion of slice one.
    const { key, unique, storageIdentity, seriesId, base } = await seedCheckpointBase();
    if (privateSeries) {
      await db.update(backupJobs).set({baseSnapshotId: 'original'}).where(eq(backupJobs.id, base.jobId));
    }
    const stamp = { seedSeriesId: seriesId, seedOrdinal: 2, seedBaseEpoch: 1 };
    await db.update(backupSeedSeries).set({
      baseSnapshotDbId: base.id, epoch: stamp.seedBaseEpoch, nextOrdinal: stamp.seedOrdinal,
    }).where(eq(backupSeedSeries.id, seriesId));
    const [job] = await db.insert(backupJobs).values({
      ...key, ...stamp, storageIdentity, status: 'running', seedSliceKind: 'seed', baseSnapshotId: base.snapshotId,
    }).returning();
    const snapshotId = `slice-2-${unique}`;
    const outcome = await applyBackupCommandResultToJob({
      jobId: job!.id, deviceId: key.deviceId, orgId: key.orgId, resultStatus: 'completed',
      dispatchExpectationVerified: true,
      result: {
        ...stamp, snapshotId, metadata: {privateSeedCheckpoint: !privateSeries}, filesBackedUp: 2, seedCoverageKind: 'seed_checkpoint',
        seedCaptureStartedAt: new Date(Date.now() - 30_000).toISOString(), seedCaptureEndedAt: new Date().toISOString(),
        seedFilesCovered: 2, seedBytesCovered: 10, seedFilesInventoried: 5, seedBytesInventoried: 20,
        // Carry "keep", filter out "remove", and add one new file outside the base count.
        seedFilesCarried: 1, seedFilesReplaced: 0, seedFilesDroppedByFilter: 1, seedFilesDroppedDeleted: 0,
        seedInventoryComplete: false, seedStopReason: 'slice_time',
        seedUnknownSubtrees: 0, seedOutstandingFiles: 0, seedLiveRoots: 0,
      },
    });
    const [row] = await db.select().from(backupSnapshots).where(eq(backupSnapshots.jobId, job!.id));
    expect(row).toMatchObject({
      snapshotId, coverageKind: 'seed_checkpoint', parentSnapshotId: base.id, gfsTags: null, expiresAt: null,
    });
    expect((row!.metadata as Record<string, unknown>).privateSeedCheckpoint).toBe(privateSeries || undefined);
    expect(outcome.snapshotDbId).toBe(row!.id);
    const [series] = await db.select().from(backupSeedSeries).where(eq(backupSeedSeries.id, seriesId));
    expect(series!.pendingSnapshotDbId).toBe(row!.id);
  });
});

async function laterBackup(expired = true) {
  const unique = crypto.randomUUID();
  const time = new Date(Date.now() - 120 * 86_400_000);
  return withSystemDbAccessContext(async () => {
    const key = await seedOrgDeviceConfig(unique);
    const storageIdentity = `local::/tmp/gc-test-${unique}`;
    const link = async () => {
      const [policy] = await db.insert(configurationPolicies).values({
        orgId: key.orgId, name: crypto.randomUUID(), status: 'active',
      }).returning();
      const [row] = await db.insert(configPolicyFeatureLinks).values({
        configPolicyId: policy!.id, featureType: 'backup',
      }).returning();
      await db.insert(configPolicyBackupSettings).values({
        orgId: key.orgId, featureLinkId: row!.id, retention: {maxVersions: 1, keepDaily: 1, retentionDays: 1},
      });
      return row!.id;
    };
    const selection = {...key, storageIdentity, featureLinkId: await link(), backupMode: 'file' as const};
    const [job] = await db.insert(backupJobs).values({...selection, status: 'completed', startedAt: time, completedAt: time}).returning();
    const [base] = await db.insert(backupSnapshots).values({
      ...key, storageIdentity, jobId: job!.id, snapshotId: unique, timestamp: time, backupType: 'file',
      expiresAt: expired ? time : null, gfsTags: {daily: true},
    }).returning();
    const [series] = await db.insert(backupSeedSeries).values({
      ...selection, phase: 'reconciling', layoutFingerprint: 'layout', filterFingerprint: 'filter',
      openedAt: time, baseSnapshotDbId: base!.id,
    }).returning();
    const seedSeriesId = series!.id;
    const [first] = await db.insert(backupJobs).values({
      ...selection, status: 'checkpointed', seedSeriesId, seedOrdinal: 1, baseSnapshotId: unique,
    }).returning();
    const [checkpoint] = await db.insert(backupSnapshots).values({
      ...key, storageIdentity, jobId: first!.id, snapshotId: crypto.randomUUID(), seedSeriesId,
      seedOrdinal: 1, coverageKind: 'seed_checkpoint', metadata: {privateSeedCheckpoint: true},
    }).returning();
    await db.update(backupSeedSeries).set({pendingSnapshotDbId: checkpoint!.id})
      .where(eq(backupSeedSeries.id, seedSeriesId));
    const other = await seedNewerSnapshot(key.orgId, key.deviceId, key.configId, unique);
    await db.update(backupJobs).set({featureLinkId: await link(), backupMode: 'file', storageIdentity,
      startedAt: new Date(+time - 1000), completedAt: new Date(+time - 1000)})
      .where(eq(backupJobs.id, other));
    const cleanup = () => cleanupExpiredSnapshots(key.orgId);
    const retained = () => withSystemDbAccessContext(async () =>
      (await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, base!.id))).length === 1);
    return {selection, seedSeriesId, time, checkpoint: checkpoint!, cleanup, retained, base: base!, first: first!};
  });
}

runDb.each([true, false])('protects the same base across two links and policy changes (expired %s)', async expired => {
  const f = await laterBackup(expired);
  const {orgId} = f.selection;
  expect((await f.cleanup()).skippedPinned).toBeGreaterThan(0);
  for (const hold of [null, 'paused', 'stalled', 'waiting_for_window', 'helper_downgraded', 'unsupported_destination']) {
    await withSystemDbAccessContext(async () => {
      await db.update(backupSnapshots).set({seedPromotedAt: new Date()}).where(eq(backupSnapshots.id, f.checkpoint.id));
      await db.update(backupSeedSeries).set({hold, holdReason: hold === 'paused' ? 'seeding_disabled' : null,
        epoch: 1, nextOrdinal: 2, baseSnapshotDbId: f.checkpoint.id, pendingSnapshotDbId: null})
        .where(eq(backupSeedSeries.id, f.seedSeriesId));
      const {rows} = await listBackupHealthRows({orgIds: [orgId]}, {page: {limit: 5}});
      expect(rows[0]?.lastSuccessAt).toBe(f.time.toISOString());
      expect(rows[0]?.seed).toBeNull();
      expect(rows[0]?.largeBackupInParts).toBe(true);
      expect(await listOpenSeedSeries({orgId}, f.selection.deviceId))
        .toMatchObject([{laterSeries: true, restorePointAt: f.time, baseSnapshotDbId: null}]);
    });
    expect((await f.cleanup()).skippedPinned).toBeGreaterThan(0);
    expect(await f.retained()).toBe(true);
  }
  await withSystemDbAccessContext(() => db.delete(configPolicyFeatureLinks)
    .where(eq(configPolicyFeatureLinks.id, f.selection.featureLinkId)));
  await f.cleanup();
  expect(await f.retained()).toBe(true);
});

runDb('keeps a first backup in progress after its first part', async () => {
  const {key, base} = await seedCheckpointBase();
  await withSystemDbAccessContext(async () => {
    expect(await db.select(backupJobColumns()).from(backupJobs).where(eq(backupJobs.id, base.jobId!)))
      .toMatchObject([{laterSeries: false}]);
    expect(await listOpenSeedSeries({orgId: key.orgId}, key.deviceId))
      .toMatchObject([{laterSeries: false, restorePointAt: null}]);
    const {rows} = await listBackupHealthRows({orgIds: [key.orgId]}, {page: {limit: 5}});
    expect(rows[0]).toMatchObject({status: 'in_progress', seed: {phase: 'seeding'}, lastSuccessAt: null});
    expect(rows[0]?.largeBackupInParts).toBeUndefined();
  });
});

runDb('reports the complete selection while a later part waits for verification', async () => {
  const f = await laterBackup();
  const {orgId, deviceId} = f.selection;
  const read = () => listOpenSeedSeries({orgId}, deviceId);
  await withSystemDbAccessContext(async () => {
    await db.update(backupJobs).set({startedAt: new Date(Date.now() + 60_000)}).where(eq(backupJobs.id, f.first.id));
    expect(await db.select(backupJobColumns()).from(backupJobs).where(eq(backupJobs.id, f.first.id)))
      .toMatchObject([{laterSeries: true}]);
    expect(await read()).toMatchObject([{laterSeries: true, restorePointAt: f.time}]);
    for (const hold of ['paused', null]) {
      const result = await db.update(backupSeedSeries).set({hold}).where(eq(backupSeedSeries.id, f.seedSeriesId))
        .returning(seriesDisplayColumns);
      expect(result).toMatchObject([{laterSeries: true, restorePointAt: f.time}]);
    }
    const {rows} = await listBackupHealthRows({orgIds: [orgId]}, {page: {limit: 5}});
    expect(rows[0]).toMatchObject({seed: null, status: 'completed', lastSuccessAt: f.time.toISOString()});
  });
  await verifiedOrdinary(f, {...f.selection, storageIdentity: 'other'});
  await withSystemDbAccessContext(async () => {
    expect(await read()).toMatchObject([{restorePointAt: f.time}]);
  });
  const next = await verifiedOrdinary(f);
  await withSystemDbAccessContext(async () => {
    await db.update(backupSnapshots).set({fileIndexStatus: 'none', fileIndexManifestSha256: null})
      .where(eq(backupSnapshots.id, next.id));
    expect(await read()).toMatchObject([{restorePointAt: next.timestamp}]);
    expect(await listOpenSeedSeries({orgId})).toMatchObject([{restorePointAt: next.timestamp}]);
  });
});

runDb.each(['system image', 'another policy', 'the same selection'])(
  'names the restore point of its own selection after a verified backup of %s', async of => {
    const f = await laterBackup();
    const {orgId, deviceId} = f.selection;
    const [other] = await withSystemDbAccessContext(() => db.select({link: backupJobs.featureLinkId}).from(backupJobs)
      .where(sql`${backupJobs.deviceId} = ${deviceId} and ${backupJobs.featureLinkId} <> ${f.selection.featureLinkId}`));
    const next = await verifiedOrdinary(f, {...f.selection,
      ...(of === 'system image' ? {backupMode: 'system_image' as const} : {}),
      ...(of === 'another policy' ? {featureLinkId: other!.link} : {})});
    const restorePointAt = of === 'the same selection' ? next.timestamp : f.time;
    await withSystemDbAccessContext(async () => {
      for (const scope of [deviceId, undefined]) {
        expect(await listOpenSeedSeries({orgId}, scope)).toMatchObject([{laterSeries: true, restorePointAt}]);
      }
    });
  });

runDb.each(['failed check', 'dropped', 'part'])('omits a restore date when the original base is a %s', async state => {
  const f = await laterBackup();
  const {orgId, deviceId} = f.selection;
  await withSystemDbAccessContext(async () => {
    await db.update(backupSnapshots).set(state === 'part' ? {coverageKind: 'seed_checkpoint'}
      : state === 'dropped' ? {seedDroppedAt: new Date()} : {integrityStatus: 'attestation_failed'})
      .where(eq(backupSnapshots.id, f.base.id));
    for (const scope of [deviceId, undefined]) {
      expect(await listOpenSeedSeries({orgId}, scope)).toMatchObject([{laterSeries: true, restorePointAt: null}]);
    }
  });
});

runDb.each([null, 'stalled', 'paused'])('counts nightly completions without proof during a later series (hold %s)', async hold => {
  const f = await laterBackup();
  const {orgId, deviceId} = f.selection;
  const completedAt = new Date();
  await withSystemDbAccessContext(async () => {
    await db.update(backupSeedSeries).set({hold}).where(eq(backupSeedSeries.id, f.seedSeriesId));
    const [job] = await db.insert(backupJobs).values({...f.selection, status: 'completed',
      startedAt: new Date(+completedAt - 60_000), completedAt}).returning();
    await db.insert(backupSnapshots).values({...f.selection, jobId: job!.id, timestamp: job!.startedAt!,
      snapshotId: crypto.randomUUID(), integrityStatus: 'unattested'});
    const {rows} = await listBackupHealthRows({orgIds: [orgId]}, {page: {limit: 5}});
    expect(rows[0]?.lastSuccessAt).toBe(completedAt.toISOString());
    expect((await getFirstPartyCoverageForDevices(orgId, [deviceId])).get(deviceId)?.lastSuccessAt)
      .toBe(completedAt.toISOString());
    expect((await summarizeBackupHealth({orgIds: [orgId]})).endpoints.covered).toBe(1);
    expect(await listOpenSeedSeries({orgId})).toMatchObject([{restorePointAt: f.time}]);
  });
  await f.cleanup();
  expect(await f.retained()).toBe(true);
});

async function verifiedOrdinary(f: Awaited<ReturnType<typeof laterBackup>>,
  selection: Omit<typeof f.selection, 'featureLinkId' | 'backupMode'> & {featureLinkId: string | null; backupMode: 'file' | 'system_image'} = f.selection) {
  return withSystemDbAccessContext(async () => {
    const at = new Date();
    const [job] = await db.insert(backupJobs).values({...selection, status: 'completed', startedAt: at, completedAt: at}).returning();
    const [row] = await db.insert(backupSnapshots).values({
      ...selection, timestamp: at, jobId: job!.id, snapshotId: crypto.randomUUID(), fileCount: 2_000_000,
      integrityStatus: 'attested', fileIndexStatus: 'complete', fileIndexManifestSha256: 'c'.repeat(64), legalHold: true,
    }).returning();
    await db.insert(backupSnapshotAttestations).values({
      ...selection, jobId: job!.id, snapshotDbId: row!.id, providerSnapshotId: row!.snapshotId,
      verificationMode: 'server_fetched', keyLayout: 'legacy_flat', status: 'verified', acceptedVia: 'agent_result',
      resultReceivedAt: at, verifiedAt: at, formatVersion: 1, statement: '{}', statementSha256: 'a'.repeat(64),
      manifestKey: `snapshots/${row!.snapshotId}/manifest.json`, manifestSha256: 'c'.repeat(64), manifestSize: 42,
    });
    return row!;
  });
}

runDb.each(['paused', 'helper_downgraded', 'stalled'])('advances health during a long %s series without releasing the base', async hold => {
  const f = await laterBackup();
  const next = await verifiedOrdinary(f);
  await withSystemDbAccessContext(async () => {
    await db.update(backupSeedSeries).set({hold, holdReason: hold === 'paused' ? 'seeding_disabled' : hold})
      .where(eq(backupSeedSeries.id, f.seedSeriesId));
    for (const fileIndexStatus of ['complete', 'none', 'failed', 'hydrating'] as const) {
      await db.update(backupSnapshots).set({fileIndexStatus}).where(eq(backupSnapshots.id, next.id));
      const {rows} = await listBackupHealthRows({orgIds: [f.selection.orgId]}, {page: {limit: 5}});
      expect(rows[0]?.lastSuccessAt).toBe(next.timestamp.toISOString());
    }
  });
  await f.cleanup();
  expect(await f.retained()).toBe(true);
});

runDb('opens and resolves both SLA events using job completion without waiting for proof or the file index', async () => {
  const f = await laterBackup();
  const {orgId, deviceId, configId, featureLinkId} = f.selection;
  const {backupSlaConfigs, backupSlaEvents} = await import('../../db/schema');
  const {checkCompliance, resolveEvents} = await import('../../jobs/backupSlaWorker');
  const resolver = await import('../../services/featureConfigResolver');
  const settings = await withSystemDbAccessContext(async () => {
    await db.insert(backupSlaConfigs).values({orgId, name: 'Daily', targetDevices: [deviceId],
      rpoTargetMinutes: 60, rtoTargetMinutes: 60, alertOnBreach: false});
    const [row] = await db.select().from(configPolicyBackupSettings).where(eq(configPolicyBackupSettings.featureLinkId, featureLinkId));
    return row!;
  });
  const scheduled = vi.spyOn(resolver, 'resolveAllBackupAssignedDevices').mockResolvedValue([{
    deviceId, configId, featureLinkId, inlineSettings: null, selectionSpecs: null, selectionError: null, resolvedTimezone: 'UTC',
    settings: {...settings, schedule: {frequency: 'daily', time: '01:00'}},
  }]);
  try {
    await withSystemDbAccessContext(async () => {
      await checkCompliance();
      const events = await db.select().from(backupSlaEvents).where(eq(backupSlaEvents.orgId, orgId));
      expect(events.map(event => event.eventType).sort()).toEqual(['missed_backup', 'rpo_breach']);
      expect(await resolveEvents()).toEqual({resolved: 0});
    });
    await withSystemDbAccessContext(async () => {
      const completedAt = new Date();
      const [job] = await db.insert(backupJobs).values({...f.selection, startedAt: completedAt, completedAt,
        status: 'completed'}).returning();
      await db.insert(backupSnapshots).values({...f.selection, jobId: job!.id, snapshotId: crypto.randomUUID(),
        timestamp: completedAt, integrityStatus: 'unattested', fileIndexStatus: 'failed'});
      expect(await resolveEvents()).toEqual({resolved: 2});
      expect((await checkCompliance()).breaches).toBe(0);
    });
  } finally {
    scheduled.mockRestore();
  }
});

runDb.each(['open', 'layout_changed', 'selection_changed', 'older', 'same capture', 'early job', 'dropped', 'storage', 'verified'])(
  'checks the replacement before releasing the base (%s)', async scenario => {
    const f = await laterBackup();
    const next = await verifiedOrdinary(f, {...f.selection, storageIdentity:
      scenario === 'storage' ? 'other' : f.selection.storageIdentity});
    await withSystemDbAccessContext(async () => {
      if (scenario === 'storage') {
        const {rows} = await listBackupHealthRows({orgIds: [f.selection.orgId]}, {page: {limit: 5}});
        expect(rows[0]?.lastSuccessAt).toBe(next.timestamp.toISOString());
      }
      if (scenario !== 'open') await db.update(backupSeedSeries).set({
        closedAt: new Date(), pendingSnapshotDbId: null, phase: 'superseded',
        closeReason: scenario === 'layout_changed' || scenario === 'selection_changed' ? scenario : 'base_lost',
      }).where(eq(backupSeedSeries.id, f.seedSeriesId));
      if (scenario === 'early job') await db.update(backupJobs).set({completedAt: new Date(+f.time + 1000)})
        .where(eq(backupJobs.id, next.jobId));
      if (scenario === 'older' || scenario === 'same capture' || scenario === 'dropped') {
        await db.update(backupSnapshots).set(scenario === 'dropped' ? {seedDroppedAt: new Date()} :
          {timestamp: new Date(+f.time - (scenario === 'older' ? 1000 : 0))}).where(eq(backupSnapshots.id, next.id));
      }
    });
    await f.cleanup();
    expect(await f.retained()).toBe(scenario !== 'verified');
  });

runDb.each(['failed', 'none'])('bounds the wait for a %s index from closure', async fileIndexStatus => {
  const f = await laterBackup();
  const next = await verifiedOrdinary(f);
  await withSystemDbAccessContext(() => db.update(backupSnapshots).set({
    fileIndexStatus, fileIndexManifestSha256: null,
  }).where(eq(backupSnapshots.id, next.id)));
  for (const days of [6, 7]) {
    await withSystemDbAccessContext(() => db.update(backupSeedSeries).set({
      createdAt: new Date(Date.now() - 9 * 86400000), closedAt: new Date(Date.now() - days * 86400000),
      phase: 'superseded', closeReason: 'base_lost', pendingSnapshotDbId: null,
    }).where(eq(backupSeedSeries.id, f.seedSeriesId)));
    await f.cleanup();
    expect(await f.retained()).toBe(days < 7);
  }
});

runDb.each(['deleted', 'reassigned'])('accepts a newer verified backup of the same mode after the link is %s', async change => {
  const f = await laterBackup();
  const {orgId} = f.selection;
  const featureLinkId = await withSystemDbAccessContext(async () => {
    const [policy] = await db.insert(configurationPolicies).values({orgId, name: crypto.randomUUID(), status: 'active'}).returning();
    const [link] = await db.insert(configPolicyFeatureLinks).values({configPolicyId: policy!.id, featureType: 'backup'}).returning();
    return link!.id;
  });
  const next = await verifiedOrdinary(f, {...f.selection, featureLinkId, storageIdentity: 'other'});
  await withSystemDbAccessContext(async () => {
    const {rows} = await listBackupHealthRows({orgIds: [orgId]}, {page: {limit: 5}});
    expect(rows[0]?.lastSuccessAt).toBe(next.timestamp.toISOString());
    if (change === 'deleted') await db.delete(configPolicyFeatureLinks).where(eq(configPolicyFeatureLinks.id, f.selection.featureLinkId));
    else await db.update(backupSeedSeries).set({closedAt: new Date(), phase: 'superseded', closeReason: 'policy_changed'})
      .where(eq(backupSeedSeries.id, f.seedSeriesId));
    await db.update(backupJobs).set({backupMode: 'system_image'}).where(eq(backupJobs.id, next.jobId));
  });
  await f.cleanup();
  expect(await f.retained()).toBe(true);
  await withSystemDbAccessContext(() => db.update(backupJobs).set({backupMode: 'file'}).where(eq(backupJobs.id, next.jobId)));
  await f.cleanup();
  expect(await f.retained()).toBe(false);
});

runDb('waits for promotion, server verification, matching index and an unlocked successor', async () => {
  const f = await laterBackup();
  const digest = 'c'.repeat(64);
  const next = await withSystemDbAccessContext(async () => {
    const [job] = await db.insert(backupJobs).values({...f.selection, status: 'completed',
      seedSeriesId: f.seedSeriesId, seedOrdinal: 2, completedAt: new Date()}).returning();
    const [row] = await db.insert(backupSnapshots).values({
      ...f.selection, jobId: job!.id, snapshotId: crypto.randomUUID(), coverageKind: 'selection_complete',
      seedSeriesId: f.seedSeriesId, seedOrdinal: 2, integrityStatus: 'pending', legalHold: true,
    }).returning();
    await db.insert(backupSnapshotAttestations).values({
      ...f.selection, jobId: job!.id, snapshotDbId: row!.id, providerSnapshotId: row!.snapshotId,
      verificationMode: 'server_fetched', keyLayout: 'legacy_flat', status: 'pending', acceptedVia: 'agent_result',
      resultReceivedAt: new Date(), formatVersion: 1, statement: '{}', statementSha256: 'a'.repeat(64),
      manifestKey: `snapshots/${row!.snapshotId}/manifest.json`, manifestSha256: digest, manifestSize: 42,
    });
    return row!;
  });
  const check = async () => { await f.cleanup(); expect(await f.retained()).toBe(true); };
  await check();
  const update = (fields: Partial<typeof backupSnapshots.$inferInsert>) => withSystemDbAccessContext(() =>
    db.update(backupSnapshots).set(fields).where(eq(backupSnapshots.id, next.id)));
  await update({fileIndexStatus: 'complete', fileIndexManifestSha256: digest});
  await check();
  await update({seedPromotedAt: new Date()});
  await withSystemDbAccessContext(() => db.update(backupSeedSeries).set({
    baseSnapshotDbId: next.id, pendingSnapshotDbId: null,
  }).where(eq(backupSeedSeries.id, f.seedSeriesId)));
  await check();
  await withSystemDbAccessContext(() => db.update(backupSeedSeries).set({
    phase: 'protected', closedAt: new Date(),
  }).where(eq(backupSeedSeries.id, f.seedSeriesId)));
  await check();
  await withSystemDbAccessContext(() => db.update(backupSnapshotAttestations).set({status: 'verified', verifiedAt: new Date()})
    .where(eq(backupSnapshotAttestations.snapshotDbId, next.id)));
  await update({integrityStatus: 'attested', fileIndexStatus: 'none', fileIndexManifestSha256: null});
  await check();
  await update({fileIndexStatus: 'complete', fileIndexManifestSha256: 'b'.repeat(64)});
  await check();
  await update({fileIndexManifestSha256: digest});
  const changeSelection = (fields: Partial<typeof backupJobs.$inferInsert>) => withSystemDbAccessContext(() =>
    db.update(backupJobs).set(fields).where(eq(backupJobs.id, next.jobId)));
  await changeSelection({featureLinkId: null});
  await check();
  await changeSelection({featureLinkId: f.selection.featureLinkId, backupMode: 'system_image'});
  await check();
  await changeSelection({backupMode: 'file'});
  await withSystemDbAccessContext(async () => {
    await db.execute(sql`select id from backup_snapshots where id = ${next.id} for update`);
    // No wait on the second snapshot while the first one is locked.
    await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      const { protectedBaseQuery } = await import('../../services/backupSeedProtection');
      expect(await db.execute(protectedBaseQuery({snapshotId: f.base.id}))).toHaveLength(1);
    }));
  });
  await f.cleanup();
  expect(await f.retained()).toBe(false);
});

runDb('hands off the running pin to the publishing transaction while retention waits for the base', async () => {
  const { getTestDb } = await import('./setup');
  const { publishSeedSnapshot, seedPublishSchema } = await import('../../services/backupSeedPromotion');
  const f = await laterBackup();
  const {orgId, deviceId, configId, storageIdentity} = f.selection;
  const job = await withSystemDbAccessContext(async () => {
    await db.delete(backupSnapshots).where(eq(backupSnapshots.id, f.checkpoint.id));
    await db.update(backupSnapshots).set({fileCount: 1}).where(eq(backupSnapshots.id, f.base.id));
    const [running] = await db.update(backupJobs).set({status: 'running', seedBaseEpoch: 0, seedSliceKind: 'reconcile'})
      .where(eq(backupJobs.id, f.first.id)).returning();
    return running!;
  });
  let cleanup: ReturnType<typeof f.cleanup> | undefined;
  await withSystemDbAccessContext(async () => {
    const now = new Date().toISOString();
    const result = seedPublishSchema.parse({
      seedCoverageKind: 'seed_checkpoint', seedOrdinal: 1, seedBaseEpoch: 0, seedSeriesId: f.seedSeriesId,
      seedCaptureStartedAt: now, seedCaptureEndedAt: now, seedInventoryComplete: false, seedStopReason: 'slice_time',
      seedFilesCovered: 1, seedBytesCovered: 1, seedFilesInventoried: 2, seedBytesInventoried: 2,
      seedFilesCarried: 1, seedFilesReplaced: 0, seedFilesDroppedByFilter: 0, seedFilesDroppedDeleted: 0,
      seedUnknownSubtrees: 0, seedOutstandingFiles: 0, seedLiveRoots: 0, seedCutoffAt: now, seedBytesRemaining: 1,
    });
    const snapshot = await publishSeedSnapshot(job, result, {
      orgId, deviceId, configId, storageIdentity, jobId: job.id, snapshotId: crypto.randomUUID(),
    }, {completedAt: new Date()}, eq(backupJobs.status, 'running'), 'unused');
    expect(snapshot?.metadata).toMatchObject({privateSeedCheckpoint: true});
    const [me] = await db.execute<{pid: number}>(sql`select pg_backend_pid() as pid`);
    cleanup = runOutsideDbContext(f.cleanup);
    await vi.waitFor(async () => {
      expect((await getTestDb().execute(sql`select pid from pg_stat_activity
        where ${me!.pid}::int = any(pg_blocking_pids(pid))`)).length).toBeGreaterThan(0);
    }, {timeout: 10_000});
  });
  expect((await cleanup)?.skippedPinned).toBeGreaterThan(0);
  expect(await f.retained()).toBe(true);
});

runDb('keeps the original row and private marker after a device move detaches the series', async () => {
  const f = await laterBackup();
  const {target, siteId, configId} = await withSystemDbAccessContext(async () => {
    const [source] = await db.select().from(organizations).where(eq(organizations.id, f.selection.orgId));
    const [org] = await db.insert(organizations).values({partnerId: source!.partnerId, name: 'Moved',
      slug: crypto.randomUUID(), currencyCode: 'USD', type: 'customer', status: 'active'}).returning();
    const [site] = await db.insert(sites).values({orgId: org!.id, name: 'Destination'}).returning();
    const [config] = await db.insert(backupConfigs).values({
      orgId: org!.id, name: 'Backup', type: 'file', provider: 'local', providerConfig: {path: '/data'},
    }).returning();
    return {target: org!.id, siteId: site!.id, configId: config!.id};
  });
  // Its own transaction: the move locks both organizations in id order, and
  // creating the site above already holds one of them.
  await withSystemDbAccessContext(() => db.update(devices).set({orgId: target, siteId}).where(eq(devices.id, f.selection.deviceId)));
  expect((await cleanupExpiredSnapshots(target)).skippedPinned).toBeGreaterThan(0);
  expect(await f.retained()).toBe(true);
  await withSystemDbAccessContext(async () => {
    const [row] = await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, f.checkpoint.id));
    expect(row).toMatchObject({orgId: target, seedSeriesId: null, metadata: {privateSeedCheckpoint: true}});
  });
  await verifiedOrdinary(f, {...f.selection, orgId: target, configId, featureLinkId: null, storageIdentity: 'new'});
  await cleanupExpiredSnapshots(target);
  expect(await f.retained()).toBe(false);
});

runDb('transfers the original base and private checkpoint rule when a new layout reuses a complete backup', async () => {
  const {prepareSeedDispatch, stampSeedDispatch} = await import('../../services/backupSeedBlock');
  const {privateSeriesQuery, protectedBaseQuery} = await import('../../services/backupSeedProtection');
  const f = await laterBackup();
  const {orgId, deviceId, configId} = f.selection;
  await withSystemDbAccessContext(async () => {
    await db.update(backupJobs).set({featureLinkId: null}).where(eq(backupJobs.featureLinkId, f.selection.featureLinkId));
    await db.update(backupSeedSeries).set({featureLinkId: null, pendingSnapshotDbId: null, epoch: 1,
      nextOrdinal: 2, baseSnapshotDbId: f.checkpoint.id}).where(eq(backupSeedSeries.id, f.seedSeriesId));
    const [job] = await db.insert(backupJobs).values({...f.selection, featureLinkId: null,
      status: 'pending', seedSeriesId: f.seedSeriesId}).returning();
    const plan = await db.transaction(tx => prepareSeedDispatch(tx, {
      orgId, deviceId, configId, jobId: job!.id, storageIdentity: f.selection.storageIdentity, autoSlice: true,
      root: {layout: 'legacy_flat', prefix: null}, incarnationStartedAt: null, payload: {paths: ['next']},
    }));
    expect(plan?.seriesId).toBeNull();
    const block = await db.transaction(tx => stampSeedDispatch(tx, plan!, {
      id: f.base.id, snapshotId: f.base.snapshotId, baseAttestation: {manifestSha256: 'a'.repeat(64)},
    }));
    expect(block).toMatchObject({autoSlice: true, seriesId: null, baseSnapshotId: f.base.snapshotId});
    const [retry] = await db.select().from(backupJobs).where(eq(backupJobs.id, job!.id));
    const seriesId = retry!.seedSeriesId!;
    expect(seriesId).toBeTruthy();
    expect(seriesId).not.toBe(f.seedSeriesId);
    expect(await db.execute(privateSeriesQuery(seriesId, orgId, deviceId))).toMatchObject([{privateSeries: true}]);
    expect(await db.execute(protectedBaseQuery({orgId: sql`${orgId}`, deviceId: sql`${deviceId}`, seriesId})))
      .toHaveLength(1);
  });
  expect((await f.cleanup()).skippedPinned).toBeGreaterThan(0);
  expect(await f.retained()).toBe(true);
});

runDb('builds checkpoint membership once for a page of jobs', async () => {
  const {laterCheckpointSql} = await import('../../services/backupSeedProtection');
  const f = await laterBackup();
  await withSystemDbAccessContext(async () => {
    await db.insert(backupJobs).values({...f.selection, status: 'checkpointed', seedSeriesId: f.seedSeriesId, seedOrdinal: 2});
    const plan = await db.execute(sql`explain (analyze, format json, timing off)
      select ${laterCheckpointSql()} from backup_jobs where org_id = ${f.selection.orgId}`);
    const repeated: string[] = [];
    JSON.parse(JSON.stringify(plan[0]), (_, node) => {
      if (node?.['Parent Relationship'] === 'SubPlan' && node['Actual Loops'] > 1) repeated.push(node['Subplan Name']);
      return node;
    });
    expect(JSON.stringify(plan[0])).toContain('Actual Loops');
    expect(repeated).toEqual([]);
  });
});

runDb('never reads jobs for health when the device has no series', async () => {
  const {openSeedSql} = await import('../../services/backupHealthReadModel');
  await withSystemDbAccessContext(async () => {
    const {deviceId} = await seedOrgDeviceConfig(crypto.randomUUID());
    const plan = await db.execute(sql`explain (analyze, format json, timing off)
      select ${openSeedSql(sql`devices.org_id`, sql`devices.id`, new Date())}
      from devices where id = ${deviceId}`);
    const visits: number[] = [];
    JSON.parse(JSON.stringify(plan[0]), (_, node) => {
      if (node?.['Relation Name'] === 'backup_jobs') visits.push(node['Actual Loops']);
      return node;
    });
    expect(visits.length).toBeGreaterThan(0);
    expect(visits.every(count => count === 0)).toBe(true);
  });
});

runDb.each(['destination', 'org default', 'legacy destination', 'bucket', 'removed mode', 'both modes', 'legacy to profile'])('reports job completion after a change to %s', async change => {
  const f = await laterBackup();
  const {orgId, configId, featureLinkId} = f.selection;
  const {backupProfiles} = await import('../../db/schema');
  const selection = await withSystemDbAccessContext(async () => {
    // Exercise the period before the monitor closes an obsolete series.
    await db.update(backupJobs).set({startedAt: f.time}).where(eq(backupJobs.deviceId, f.selection.deviceId));
    if (change === 'destination' || change === 'org default' || change === 'legacy destination') {
      const [config] = await db.insert(backupConfigs).values({orgId, name: 'Second', provider: 's3', type: 'file',
        isDefault: change === 'org default', providerConfig: {bucket: 'next'}}).returning();
      if (change === 'destination') await db.update(configPolicyBackupSettings).set({destinationConfigId: config!.id})
        .where(eq(configPolicyBackupSettings.featureLinkId, featureLinkId));
      if (change === 'legacy destination') {
        await db.delete(configPolicyBackupSettings).where(eq(configPolicyBackupSettings.featureLinkId, featureLinkId));
        await db.update(configPolicyFeatureLinks).set({featurePolicyId: config!.id})
          .where(eq(configPolicyFeatureLinks.id, featureLinkId));
      }
      return {...f.selection, configId: config!.id, storageIdentity: 's3::::next'};
    }
    if (change === 'bucket') {
      await db.update(backupConfigs).set({provider: 's3', providerConfig: {bucket: 'next'}}).where(eq(backupConfigs.id, configId));
      return {...f.selection, storageIdentity: 's3::::next'};
    }
    if (change === 'legacy to profile') {
      await db.update(backupJobs).set({backupMode: null}).where(eq(backupJobs.id, f.first.id));
      await db.update(backupSeedSeries).set({backupMode: null}).where(eq(backupSeedSeries.id, f.seedSeriesId));
    }
    const [profile] = await db.insert(backupProfiles).values({orgId, name: 'Sources',
      selections: {file: {enabled: change !== 'removed mode', paths: ['data']}, system_image: {enabled: true}}}).returning();
    // The database requires the link and its settings to name the same profile.
    await db.update(configPolicyFeatureLinks).set({featurePolicyId: profile!.id})
      .where(eq(configPolicyFeatureLinks.id, featureLinkId));
    await db.update(configPolicyBackupSettings).set({backupProfileId: profile!.id, destinationConfigId: configId})
      .where(eq(configPolicyBackupSettings.featureLinkId, featureLinkId));
    if (change === 'legacy to profile') return f.selection;
    return {...f.selection, backupMode: 'system_image' as const};
  });
  const next = await verifiedOrdinary(f, selection);
  await withSystemDbAccessContext(async () => {
    const completedAt = new Date(+next.timestamp + 1000);
    await db.update(backupJobs).set({startedAt: next.timestamp, completedAt}).where(eq(backupJobs.id, next.jobId));
    const health = async () => (await listBackupHealthRows({orgIds: [orgId]}, {page: {limit: 5}})).rows[0]?.lastSuccessAt;
    expect(await health()).toBe(completedAt.toISOString());
    await db.update(backupSeedSeries).set({closedAt: new Date(), closeReason: 'selection_complete', phase: 'protected',
      pendingSnapshotDbId: null}).where(eq(backupSeedSeries.id, f.seedSeriesId));
    expect(await health()).toBe(completedAt.toISOString());
  });
});

runDb('waits for a verified and indexed replacement after the bucket changes in place', async () => {
  const {closeSeriesForOrdinaryBackup} = await import('../../services/backupSeedPromotion');
  const f = await laterBackup();
  const {configId, deviceId} = f.selection;
  const storageIdentity = 's3::::next';
  const previous = await verifiedOrdinary(f);
  await withSystemDbAccessContext(async () => {
    await db.update(backupConfigs).set({provider: 's3', providerConfig: {bucket: 'next'}}).where(eq(backupConfigs.id, configId));
    await db.update(backupSeedSeries).set({hold: 'stalled', pendingSnapshotDbId: null}).where(eq(backupSeedSeries.id, f.seedSeriesId));
    await closeSeriesForOrdinaryBackup(previous.id, deviceId, f.selection.storageIdentity);
    expect(await db.select().from(backupSeedSeries).where(eq(backupSeedSeries.id, f.seedSeriesId)))
      .toMatchObject([{closedAt: null, hold: 'stalled'}]);
  });
  const next = await verifiedOrdinary(f, {...f.selection, storageIdentity});
  await withSystemDbAccessContext(async () => {
    await db.update(backupSnapshots).set({fileIndexStatus: 'none', fileIndexManifestSha256: null})
      .where(eq(backupSnapshots.id, next.id));
    await closeSeriesForOrdinaryBackup(next.id, deviceId, storageIdentity);
    expect(await db.select().from(backupSeedSeries).where(eq(backupSeedSeries.id, f.seedSeriesId)))
      .toMatchObject([{closeReason: 'selection_complete', baseSnapshotDbId: next.id}]);
  });
  await f.cleanup();
  expect(await f.retained()).toBe(true);
  await withSystemDbAccessContext(() => db.update(backupSnapshots).set({
    fileIndexStatus: 'complete', fileIndexManifestSha256: 'c'.repeat(64),
  }).where(eq(backupSnapshots.id, next.id)));
  await f.cleanup();
  expect(await f.retained()).toBe(false);
});

runDb.each([
  ['final part', 'verified'], ['final part', 'mismatch'], ['final part', 'missing'], ['final part', 'promoted'], ['final part', 'dropped'],
  ['fit', 'verified'], ['fit', 'mismatch'],
] as const)('distinguishes an unpromoted final part from a one-run backup (%s, %s)', async (kind, verdict) => {
  const {closeSeriesForOrdinaryBackup} = await import('../../services/backupSeedPromotion');
  const {defaultVerifyDeps} = await import('../../services/backupAttestationVerify');
  const fit = kind === 'fit';
  const seedOrdinal = fit ? 1 : 2;
  const f = await laterBackup();
  const {orgId, deviceId, storageIdentity} = f.selection;
  const completedAt = new Date();
  const health = () => withSystemDbAccessContext(async () =>
    (await listBackupHealthRows({orgIds: [orgId]}, {page: {limit: 5}})).rows[0]?.lastSuccessAt);
  const final = await withSystemDbAccessContext(async () => {
    // Leave only the protected job as a success before the final part.
    await db.update(backupJobs).set({status: 'failed'}).where(sql`org_id = ${orgId} and device_id = ${deviceId}
      and feature_link_id <> ${f.selection.featureLinkId}`);
    const [job] = await db.insert(backupJobs).values({...f.selection, status: 'completed', seedOrdinal,
      seedResult: fit ? {ordinaryComplete: true} : {seedCoverageKind: 'selection_complete'},
      seedSeriesId: f.seedSeriesId, startedAt: completedAt, completedAt}).returning();
    const [row] = await db.insert(backupSnapshots).values({...f.selection, jobId: job!.id,
      snapshotId: crypto.randomUUID(), seedSeriesId: f.seedSeriesId, seedOrdinal,
      coverageKind: fit ? null : 'selection_complete', integrityStatus: 'pending', expiresAt: null}).returning();
    await db.update(backupSnapshots).set(fit ? {seedDroppedAt: completedAt} : {seedPromotedAt: completedAt}).where(eq(backupSnapshots.id, f.checkpoint.id));
    await db.update(backupSeedSeries).set({epoch: seedOrdinal - 1, nextOrdinal: seedOrdinal,
      baseSnapshotDbId: fit ? f.base.id : f.checkpoint.id,
      pendingSnapshotDbId: row!.id, pendingSince: completedAt}).where(eq(backupSeedSeries.id, f.seedSeriesId));
    return row!;
  });
  expect(await health()).toBe((fit ? completedAt : f.time).toISOString());
  if (verdict === 'dropped') {
    await withSystemDbAccessContext(async () => {
      await db.update(backupSnapshots).set({seedDroppedAt: new Date()}).where(eq(backupSnapshots.id, final.id));
      await db.update(backupJobs).set({status: 'failed', errorLog: 'seed_snapshot_dropped'}).where(eq(backupJobs.id, final.jobId));
      const {rows} = await listBackupHealthRows({orgIds: [orgId]}, {page: {limit: 5}});
      expect(rows[0]).toMatchObject({status: 'failed', lastSuccessAt: f.time.toISOString()});
    });
    return;
  }
  if (verdict === 'promoted') {
    await withSystemDbAccessContext(() => db.update(backupSnapshots).set({seedPromotedAt: completedAt})
      .where(eq(backupSnapshots.id, final.id)));
    expect(await health()).toBe(completedAt.toISOString());
    return;
  }
  const next = await verifiedOrdinary(f);
  await closeSeriesForOrdinaryBackup(next.id, deviceId, storageIdentity);
  if (verdict !== 'missing') {
    const [proof] = await withSystemDbAccessContext(() => db.insert(backupSnapshotAttestations).values({
      ...f.selection, jobId: final.jobId, snapshotDbId: final.id, providerSnapshotId: final.snapshotId,
      verificationMode: 'server_fetched', keyLayout: 'legacy_flat', status: 'pending', acceptedVia: 'agent_result',
      resultReceivedAt: completedAt, formatVersion: 1, statement: '{}', statementSha256: 'a'.repeat(64),
      manifestKey: `snapshots/${final.snapshotId}/manifest.json`, manifestSha256: 'c'.repeat(64), manifestSize: 42,
    }).returning());
    expect(await defaultVerifyDeps.finish({attestationId: proof!.id, snapshotDbId: final.id, status: verdict,
      verifyError: verdict === 'verified' ? null : 'manifest_digest_mismatch'})).toBe(verdict);
    if (fit) {
      await withSystemDbAccessContext(async () => {
        expect(await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, final.id))).toMatchObject([{
          integrityStatus: verdict === 'verified' ? 'attested' : 'attestation_failed', seedDroppedAt: null,
        }]);
        expect(await db.select().from(backupSeedSeries).where(eq(backupSeedSeries.id, f.seedSeriesId)))
          .toMatchObject([{baseSnapshotDbId: next.id, closeReason: 'selection_complete'}]);
      });
      return;
    }
  }
  await f.cleanup();
  await withSystemDbAccessContext(async () => {
    expect(await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, final.id))).toEqual([]);
    expect(await db.select().from(backupJobs).where(eq(backupJobs.id, final.jobId))).toMatchObject([{status: 'checkpointed'}]);
    // It never continues, unlike the first part of the same series.
    expect(await db.select(backupJobColumns()).from(backupJobs).where(eq(backupJobs.id, final.jobId)))
      .toMatchObject([{laterSeries: true, partUnused: true}]);
    expect(await db.select(backupJobColumns()).from(backupJobs).where(eq(backupJobs.id, f.first.id)))
      .toMatchObject([{laterSeries: true, partUnused: false}]);
  });
});

runDb.each([
  ['later', 'mismatch'], ['later', 'verified'], ['first backup', 'mismatch'],
] as const)('settles the check of a final part after its policy link was deleted (%s, %s)', async (series, verdict) => {
  const {defaultVerifyDeps} = await import('../../services/backupAttestationVerify');
  const f = await laterBackup();
  const {orgId} = f.selection;
  const at = new Date();
  const [final, proof] = await withSystemDbAccessContext(async () => {
    if (series === 'first backup') await db.update(backupSnapshots).set({metadata: {}}).where(eq(backupSnapshots.id, f.checkpoint.id));
    const [job] = await db.insert(backupJobs).values({...f.selection, status: 'completed', seedOrdinal: 2,
      seedSeriesId: f.seedSeriesId, startedAt: at, completedAt: at}).returning();
    const [row] = await db.insert(backupSnapshots).values({...f.selection, jobId: job!.id, snapshotId: crypto.randomUUID(),
      parentSnapshotId: f.checkpoint.id, seedSeriesId: f.seedSeriesId, seedOrdinal: 2,
      coverageKind: 'selection_complete', integrityStatus: 'pending'}).returning();
    const [attestation] = await db.insert(backupSnapshotAttestations).values({
      ...f.selection, jobId: job!.id, snapshotDbId: row!.id, providerSnapshotId: row!.snapshotId,
      verificationMode: 'server_fetched', keyLayout: 'legacy_flat', status: 'pending', acceptedVia: 'agent_result',
      resultReceivedAt: at, formatVersion: 1, statement: '{}', statementSha256: 'a'.repeat(64),
      manifestKey: `snapshots/${row!.snapshotId}/manifest.json`, manifestSha256: 'c'.repeat(64), manifestSize: 42,
    }).returning();
    return [row!, attestation!] as const;
  });
  await withSystemDbAccessContext(() => db.delete(configPolicyFeatureLinks)
    .where(eq(configPolicyFeatureLinks.id, f.selection.featureLinkId)));
  expect(await defaultVerifyDeps.finish({attestationId: proof.id, snapshotDbId: final.id, status: verdict,
    verifyError: verdict === 'verified' ? null : 'manifest_digest_mismatch'})).toBe(verdict);
  const dropped = series === 'later' && verdict === 'mismatch';
  await withSystemDbAccessContext(async () => {
    expect(await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, final.id))).toMatchObject([{
      seedSeriesId: null, seedDroppedAt: dropped ? expect.any(Date) : null,
      seedPromotedAt: verdict === 'verified' ? expect.any(Date) : null,
    }]);
    // The same outcome as while the series is there.
    expect(await db.select().from(backupJobs).where(eq(backupJobs.id, final.jobId))).toMatchObject([dropped
      ? {status: 'failed', errorLog: 'seed_snapshot_dropped', errorCount: 1} : {status: 'completed', errorLog: null}]);
    const {rows} = await listBackupHealthRows({orgIds: [orgId]}, {page: {limit: 5}});
    expect(rows[0]?.lastSuccessAt).toBe((dropped ? f.time : at).toISOString());
  });
  if (verdict === 'verified') return;
  await f.cleanup();
  await withSystemDbAccessContext(async () => {
    expect(await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, final.id))).toHaveLength(dropped ? 0 : 1);
  });
  // Without a usable final part the complete backup stays the restore point.
  if (dropped) expect(await f.retained()).toBe(true);
});

runDb.each(['inventorying', 'reconciling'])('retires an unconfirmed part after ordinary completion (%s)', async phase => {
  const {closeSeriesForOrdinaryBackup} = await import('../../services/backupSeedPromotion');
  const f = await laterBackup();
  const {deviceId, storageIdentity} = f.selection;
  const part = () => withSystemDbAccessContext(() =>
    db.select().from(backupSnapshots).where(eq(backupSnapshots.id, f.checkpoint.id)));
  await withSystemDbAccessContext(async () => {
    // Earlier servers published the first part without private checkpoint metadata.
    if (phase === 'inventorying') await db.update(backupSnapshots).set({metadata: {}})
      .where(eq(backupSnapshots.id, f.checkpoint.id));
    await db.update(backupSeedSeries).set({phase, pendingSince: new Date(), createdAt: new Date(Date.now() - 60_000)})
      .where(eq(backupSeedSeries.id, f.seedSeriesId));
  });
  await f.cleanup();
  expect(await part()).toHaveLength(1);
  const next = await verifiedOrdinary(f);
  const [run] = await withSystemDbAccessContext(() => db.insert(backupJobs).values({
    ...f.selection, status: 'running', baseSnapshotId: f.checkpoint.snapshotId,
  }).returning());
  await closeSeriesForOrdinaryBackup(next.id, deviceId, storageIdentity);
  await withSystemDbAccessContext(async () => {
    expect(await db.select().from(backupSeedSeries).where(eq(backupSeedSeries.id, f.seedSeriesId)))
      .toMatchObject([{pendingSnapshotDbId: null, closeReason: 'selection_complete'}]);
  });
  await f.cleanup();
  expect(await part()).toHaveLength(1);
  await withSystemDbAccessContext(() => db.update(backupJobs).set({status: 'cancelled'})
    .where(eq(backupJobs.id, run!.id)));
  await f.cleanup();
  expect(await part()).toEqual([]);
});

runDb.each(['local', 'hyperv', 'mssql', 'no proof'] as const)(
  'uses normal job times before and after a later series ends (%s)', async change => {
    const f = await laterBackup();
    const {orgId, deviceId} = f.selection;
    const {backupSlaConfigs} = await import('../../db/schema');
    const {checkCompliance} = await import('../../jobs/backupSlaWorker');
    const previous = await verifiedOrdinary(f);
    const verifiedTime = new Date(Date.now() - 3 * 86_400_000);
    await withSystemDbAccessContext(async () => {
      await db.update(backupSnapshots).set({timestamp: verifiedTime}).where(eq(backupSnapshots.id, previous.id));
      await db.update(backupJobs).set({startedAt: f.time, completedAt: f.time}).where(eq(backupJobs.deviceId, deviceId));
      const completedAt = new Date();
      const [job] = await db.insert(backupJobs).values({
        ...f.selection, status: 'completed', startedAt: new Date(+completedAt - 60_000), completedAt,
        backupMode: change === 'hyperv' || change === 'mssql' ? change : 'file',
        storageIdentity: change === 'local' ? 'local::/backups' : f.selection.storageIdentity,
      }).returning();
      const [snapshot] = await db.insert(backupSnapshots).values({
        orgId, deviceId, configId: job!.configId, jobId: job!.id, snapshotId: crypto.randomUUID(),
        storageIdentity: job!.storageIdentity, timestamp: job!.startedAt!,
      }).returning();
      if (change === 'local') await db.insert(backupSnapshotAttestations).values({
        orgId, deviceId, jobId: job!.id, snapshotDbId: snapshot!.id, providerSnapshotId: snapshot!.snapshotId,
        storageIdentity: job!.storageIdentity!, keyLayout: 'legacy_flat', verificationMode: 'producer_only',
        acceptedVia: 'agent_result', resultReceivedAt: completedAt, formatVersion: 1, statement: '{}',
        statementSha256: 'a'.repeat(64), manifestKey: `snapshots/${snapshot!.snapshotId}/manifest.json`,
        manifestSha256: 'c'.repeat(64), manifestSize: 42, status: 'producer_only',
      });
      const health = async () => (await listBackupHealthRows({orgIds: [orgId]}, {page: {limit: 5}})).rows[0]?.lastSuccessAt;
      expect(await health()).toBe(completedAt.toISOString());
      await db.update(backupSeedSeries).set({phase: 'protected', closedAt: completedAt, closeReason: 'selection_complete',
        baseSnapshotDbId: previous.id, pendingSnapshotDbId: null}).where(eq(backupSeedSeries.id, f.seedSeriesId));
      expect(await health()).toBe(completedAt.toISOString());
      await db.insert(backupSlaConfigs).values({orgId, name: 'Daily', targetDevices: [deviceId],
        rpoTargetMinutes: 60, rtoTargetMinutes: 60, alertOnBreach: false});
      expect(await checkCompliance()).toMatchObject({checked: 1, breaches: 0});
    });
  });
