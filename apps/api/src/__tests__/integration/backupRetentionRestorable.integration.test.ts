/**
 * Retention keeps the newest snapshot that can still be restored, and honours
 * the legal hold in effect now for the device.
 *
 *   - The newest restorable snapshot of a device and configuration is never
 *     retired, by the age pass or the version pass, whatever `maxVersions`
 *     says. "Restorable" is the restore gate's own definition
 *     (services/backupRestoreGate.ts): a snapshot the gate refuses outright
 *     (it did not match its attestation, or is still being checked) is not.
 *   - Snapshots the gate refuses outright do not count toward `maxVersions`.
 *   - A backup-policy or configuration-policy legal hold in effect for the
 *     device protects every snapshot of that device, including ones written
 *     before the hold was set (their stored `legal_hold` flag is false).
 *     Removing the policy hold makes those rows eligible again; a row whose
 *     own flag is set stays held, as before.
 *   - Ordinary retention (every row restorable, no hold) retires exactly the
 *     rows it retired before.
 *
 * Real Postgres and the real `cleanupExpiredSnapshots`.
 */
import './setup';

import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { getTestDb } from './setup';
import { cleanupExpiredSnapshots } from '../../jobs/backupRetention';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

async function exec<T = Record<string, unknown>>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return (await getTestDb().execute(statement)) as unknown as T[];
}

function unique(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

interface Seed {
  partnerId: string;
  orgId: string;
  deviceId: string;
  configId: string;
  identity: string;
}

async function seed(): Promise<Seed> {
  const u = unique();
  const [partner] = await exec<{ id: string }>(sql`
    INSERT INTO partners (name, slug, status, created_at, updated_at)
    VALUES (${`Keep Partner ${u}`}, ${`keep-partner-${u}`}, 'active', now(), now())
    RETURNING id
  `);
  const [org] = await exec<{ id: string }>(sql`
    INSERT INTO organizations (partner_id, name, slug, status, currency_code, created_at, updated_at)
    VALUES (${partner!.id}, ${`Keep Org ${u}`}, ${`keep-org-${u}`}, 'active', 'USD', now(), now())
    RETURNING id
  `);
  const [site] = await exec<{ id: string }>(sql`
    INSERT INTO sites (org_id, name) VALUES (${org!.id}, ${`Keep Site ${u}`}) RETURNING id
  `);
  const [device] = await exec<{ id: string }>(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
    VALUES (${org!.id}, ${site!.id}, ${`keep-agent-${u}`}, ${`keep-host-${u}`}, 'windows', '11', 'x86_64', '0.0.0-test', 'online')
    RETURNING id
  `);
  const [config] = await exec<{ id: string }>(sql`
    INSERT INTO backup_configs (org_id, name, type, provider, provider_config)
    VALUES (${org!.id}, ${`Keep Config ${u}`}, 'file', 'local', ${JSON.stringify({ path: `/tmp/keep-${u}` })}::jsonb)
    RETURNING id
  `);
  return {
    partnerId: partner!.id,
    orgId: org!.id,
    deviceId: device!.id,
    configId: config!.id,
    identity: `local::/tmp/keep-${u}`,
  };
}

/** A backup feature link whose inline settings carry `retention`. */
async function featureLinkWithRetention(s: Seed, retention: Record<string, unknown>): Promise<string> {
  const [policy] = await exec<{ id: string }>(sql`
    INSERT INTO configuration_policies (org_id, name, status) VALUES (${s.orgId}, ${`Backups ${unique()}`}, 'active') RETURNING id
  `);
  const [link] = await exec<{ id: string }>(sql`
    INSERT INTO config_policy_feature_links (config_policy_id, feature_type) VALUES (${policy!.id}, 'backup') RETURNING id
  `);
  await exec(sql`
    INSERT INTO config_policy_backup_settings (feature_link_id, org_id, retention)
    VALUES (${link!.id}, ${s.orgId}, ${JSON.stringify(retention)}::jsonb)
  `);
  return link!.id;
}

/** Assigns an active configuration policy whose backup settings set a legal hold, at organization level. */
async function assignHeldConfigurationPolicy(s: Seed): Promise<{ settingsLinkId: string }> {
  const [policy] = await exec<{ id: string }>(sql`
    INSERT INTO configuration_policies (org_id, name, status) VALUES (${s.orgId}, 'Held backups', 'active') RETURNING id
  `);
  const [link] = await exec<{ id: string }>(sql`
    INSERT INTO config_policy_feature_links (config_policy_id, feature_type) VALUES (${policy!.id}, 'backup') RETURNING id
  `);
  await exec(sql`
    INSERT INTO config_policy_backup_settings (feature_link_id, org_id, retention)
    VALUES (${link!.id}, ${s.orgId}, ${JSON.stringify({ legalHold: true, legalHoldReason: 'records request' })}::jsonb)
  `);
  await exec(sql`
    INSERT INTO config_policy_assignments (config_policy_id, level, target_id) VALUES (${policy!.id}, 'organization', ${s.orgId})
  `);
  return { settingsLinkId: link!.id };
}

async function insertBackupPolicy(s: Seed, legalHold: boolean): Promise<string> {
  const [row] = await exec<{ id: string }>(sql`
    INSERT INTO backup_policies (org_id, config_id, name, schedule, retention, targets, legal_hold, legal_hold_reason)
    VALUES (${s.orgId}, ${s.configId}, ${`policy-${unique()}`}, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
            ${legalHold}, ${legalHold ? 'records request' : null})
    RETURNING id
  `);
  return row!.id;
}

interface SnapOpts {
  /** Age of the snapshot (its timestamp is now - ageMs). */
  ageMs: number;
  /** expires_at relative to now; negative = already expired; null = no expiry. */
  expiresInMs?: number | null;
  integrityStatus?: string;
  featureLinkId?: string | null;
  policyId?: string | null;
  legalHold?: boolean;
  /** Object-key layout the row was written in (default legacy_flat). */
  keyLayout?: string;
  /** Immutable until now + this many ms (default: not immutable). */
  immutableForMs?: number;
}

async function insertSnapshot(s: Seed, name: string, opts: SnapOpts): Promise<string> {
  // Raw sql parameters take strings. backup_snapshots.timestamp is a
  // `timestamp` column holding UTC wall-clock time.
  const ts = new Date(Date.now() - opts.ageMs).toISOString();
  const [job] = await exec<{ id: string }>(sql`
    INSERT INTO backup_jobs (org_id, config_id, device_id, status, started_at, completed_at, feature_link_id, policy_id)
    VALUES (${s.orgId}, ${s.configId}, ${s.deviceId}, 'completed', ${ts}::timestamptz, ${ts}::timestamptz,
            ${opts.featureLinkId ?? null}, ${opts.policyId ?? null})
    RETURNING id
  `);
  const expiresAt = opts.expiresInMs === undefined || opts.expiresInMs === null
    ? null
    : new Date(Date.now() + opts.expiresInMs).toISOString();
  const immutableUntil = opts.immutableForMs === undefined ? null : new Date(Date.now() + opts.immutableForMs).toISOString();
  const [row] = await exec<{ id: string }>(sql`
    INSERT INTO backup_snapshots (org_id, job_id, device_id, config_id, snapshot_id, backup_type, storage_identity,
                                  timestamp, expires_at, integrity_status, legal_hold, key_layout,
                                  is_immutable, immutable_until)
    VALUES (${s.orgId}, ${job!.id}, ${s.deviceId}, ${s.configId}, ${`${name}-${unique()}`}, 'file', ${s.identity},
            (${ts}::timestamptz AT TIME ZONE 'UTC'), (${expiresAt}::timestamptz AT TIME ZONE 'UTC'), ${opts.integrityStatus ?? 'unattested_legacy'}, ${opts.legalHold ?? false},
            ${opts.keyLayout ?? 'legacy_flat'},
            ${immutableUntil !== null}, (${immutableUntil}::timestamptz AT TIME ZONE 'UTC'))
    RETURNING id
  `);
  return row!.id;
}

/** Records an attestation in `status` for a seeded snapshot, bound to the row as it is. */
async function attest(snapshotDbId: string, status: 'pending' | 'verified' | 'mismatch'): Promise<void> {
  const [snap] = await exec<{ org_id: string; job_id: string; device_id: string; snapshot_id: string; storage_identity: string }>(sql`
    SELECT org_id, job_id, device_id, snapshot_id, storage_identity FROM backup_snapshots WHERE id = ${snapshotDbId}
  `);
  const statement = JSON.stringify({ v: 1, snapshotId: snap!.snapshot_id });
  await exec(sql`
    INSERT INTO backup_snapshot_attestations (org_id, snapshot_db_id, job_id, device_id, provider_snapshot_id, storage_identity,
      key_layout, verification_mode, accepted_via, result_received_at, format_version, statement, statement_sha256,
      manifest_key, manifest_sha256, manifest_size, status)
    VALUES (${snap!.org_id}, ${snapshotDbId}, ${snap!.job_id}, ${snap!.device_id}, ${snap!.snapshot_id}, ${snap!.storage_identity},
      'legacy_flat', 'server_fetched', 'agent_result', now(), 1, ${statement}, ${'b'.repeat(64)},
      ${`snapshots/${snap!.snapshot_id}/manifest.json`}, ${'a'.repeat(64)}, 1, 'pending')
  `);
  if (status !== 'pending') {
    await exec(sql`
      UPDATE backup_snapshot_attestations SET status = ${status}, verified_at = now() WHERE snapshot_db_id = ${snapshotDbId}
    `);
    await exec(sql`
      UPDATE backup_snapshots SET integrity_status = ${status === 'verified' ? 'attested' : 'attestation_failed'} WHERE id = ${snapshotDbId}
    `);
  }
}

/** Names (snapshot_id prefix before the first '-') of the device's rows still present. */
async function remaining(s: Seed): Promise<string[]> {
  const rows = await exec<{ snapshot_id: string }>(sql`
    SELECT snapshot_id FROM backup_snapshots WHERE device_id = ${s.deviceId} ORDER BY timestamp DESC
  `);
  return rows.map((r) => r.snapshot_id.split('-')[0]!);
}

async function retired(s: Seed): Promise<string[]> {
  const rows = await exec<{ snapshot_id: string }>(sql`
    SELECT snapshot_id FROM backup_snapshot_retirements WHERE device_id = ${s.deviceId}
  `);
  return rows.map((r) => r.snapshot_id.split('-')[0]!).sort();
}

describe('retention keeps the newest restorable snapshot', () => {
  runDb('version pass: failed newer snapshots do not count toward maxVersions and do not push out usable ones', async () => {
    const s = await seed();
    const link = await featureLinkWithRetention(s, { maxVersions: 2 });
    await insertSnapshot(s, 'fail1', { ageMs: 1 * HOUR_MS, integrityStatus: 'attestation_failed', featureLinkId: link });
    await insertSnapshot(s, 'fail2', { ageMs: 2 * HOUR_MS, integrityStatus: 'attestation_failed', featureLinkId: link });
    await insertSnapshot(s, 'good3', { ageMs: 3 * HOUR_MS, featureLinkId: link });
    await insertSnapshot(s, 'good4', { ageMs: 4 * HOUR_MS, featureLinkId: link });
    await insertSnapshot(s, 'good5', { ageMs: 5 * HOUR_MS, featureLinkId: link });

    const result = await cleanupExpiredSnapshots(s.orgId);

    // Two usable versions are kept; the failed rows newer than them stay too.
    expect(await remaining(s)).toEqual(['fail1', 'fail2', 'good3', 'good4']);
    expect(await retired(s)).toEqual(['good5']);
    expect(result.prunedByMaxVersions).toBe(1);
  });

  runDb('version pass with maxVersions 1: a failed newest snapshot never retires the last usable one', async () => {
    const s = await seed();
    const link = await featureLinkWithRetention(s, { maxVersions: 1 });
    await insertSnapshot(s, 'fail1', { ageMs: 1 * HOUR_MS, integrityStatus: 'attestation_failed', featureLinkId: link });
    await insertSnapshot(s, 'good2', { ageMs: 2 * HOUR_MS, featureLinkId: link });

    await cleanupExpiredSnapshots(s.orgId);

    expect(await remaining(s)).toEqual(['fail1', 'good2']);
    expect(await retired(s)).toEqual([]);
  });

  runDb('age pass: the newest usable snapshot is kept even after it expires', async () => {
    const s = await seed();
    await insertSnapshot(s, 'fail1', { ageMs: 1 * HOUR_MS, integrityStatus: 'attestation_failed', expiresInMs: 10 * DAY_MS });
    await insertSnapshot(s, 'good2', { ageMs: 40 * DAY_MS, expiresInMs: -10 * DAY_MS });
    await insertSnapshot(s, 'good3', { ageMs: 41 * DAY_MS, expiresInMs: -11 * DAY_MS });

    const result = await cleanupExpiredSnapshots(s.orgId);

    expect(await remaining(s)).toEqual(['fail1', 'good2']);
    expect(await retired(s)).toEqual(['good3']);
    expect(result.skippedLastRestorable).toBe(1);
  });

  runDb('age pass: when every snapshot has expired the newest usable one stays', async () => {
    const s = await seed();
    await insertSnapshot(s, 'good1', { ageMs: 40 * DAY_MS, expiresInMs: -10 * DAY_MS });
    await insertSnapshot(s, 'good2', { ageMs: 41 * DAY_MS, expiresInMs: -11 * DAY_MS });

    await cleanupExpiredSnapshots(s.orgId);

    expect(await remaining(s)).toEqual(['good1']);
    expect(await retired(s)).toEqual(['good2']);
  });

  runDb('several failed newest snapshots with maxVersions 1 keep exactly one usable snapshot', async () => {
    const s = await seed();
    const link = await featureLinkWithRetention(s, { maxVersions: 1 });
    await insertSnapshot(s, 'fail1', { ageMs: 1 * HOUR_MS, integrityStatus: 'attestation_failed', featureLinkId: link });
    await insertSnapshot(s, 'fail2', { ageMs: 2 * HOUR_MS, integrityStatus: 'attestation_failed', featureLinkId: link });
    await insertSnapshot(s, 'good3', { ageMs: 3 * HOUR_MS, featureLinkId: link });
    await insertSnapshot(s, 'good4', { ageMs: 4 * HOUR_MS, featureLinkId: link });

    await cleanupExpiredSnapshots(s.orgId);

    // One usable version is kept. A failed row is kept only where it sits
    // inside the newest maxVersions rows, as it always was.
    expect(await remaining(s)).toEqual(['fail1', 'good3']);
    expect(await retired(s)).toEqual(['fail2', 'good4']);
  });

  runDb('attestation state: a snapshot still being checked or one that did not match does not count; a verified one does', async () => {
    const s = await seed();
    const link = await featureLinkWithRetention(s, { maxVersions: 1 });
    await attest(await insertSnapshot(s, 'pending1', { ageMs: 1 * HOUR_MS, featureLinkId: link }), 'pending');
    await attest(await insertSnapshot(s, 'mismatch2', { ageMs: 2 * HOUR_MS, featureLinkId: link }), 'mismatch');
    await attest(await insertSnapshot(s, 'verified3', { ageMs: 3 * HOUR_MS, featureLinkId: link }), 'verified');
    await attest(await insertSnapshot(s, 'mismatch4', { ageMs: 4 * HOUR_MS, featureLinkId: link }), 'mismatch');
    await insertSnapshot(s, 'legacy5', { ageMs: 5 * HOUR_MS, featureLinkId: link });

    await cleanupExpiredSnapshots(s.orgId);

    // The one counted version stays. A row that does not count stays only
    // inside the newest maxVersions rows; everything else goes.
    expect(await remaining(s)).toEqual(['pending1', 'verified3']);
    expect(await retired(s)).toEqual(['legacy5', 'mismatch2', 'mismatch4']);
  });
});

describe('ordinary retention is unchanged (every row restorable, no hold)', () => {
  runDb('age pass retires exactly the expired rows behind a fresh newest snapshot', async () => {
    const s = await seed();
    await insertSnapshot(s, 'new1', { ageMs: 1 * HOUR_MS, expiresInMs: 29 * DAY_MS });
    await insertSnapshot(s, 'mid2', { ageMs: 10 * DAY_MS, expiresInMs: 20 * DAY_MS });
    await insertSnapshot(s, 'old3', { ageMs: 31 * DAY_MS, expiresInMs: -1 * DAY_MS });
    await insertSnapshot(s, 'old4', { ageMs: 32 * DAY_MS, expiresInMs: -2 * DAY_MS });

    const result = await cleanupExpiredSnapshots(s.orgId);

    expect(await remaining(s)).toEqual(['new1', 'mid2']);
    expect(await retired(s)).toEqual(['old3', 'old4']);
    expect(result.deleted).toBe(2);
  });

  runDb('version pass retires exactly the rows past maxVersions', async () => {
    const s = await seed();
    const link = await featureLinkWithRetention(s, { maxVersions: 2 });
    for (let i = 1; i <= 5; i++) {
      await insertSnapshot(s, `v${i}`, { ageMs: i * HOUR_MS, featureLinkId: link });
    }

    const result = await cleanupExpiredSnapshots(s.orgId);

    expect(await remaining(s)).toEqual(['v1', 'v2']);
    expect(await retired(s)).toEqual(['v3', 'v4', 'v5']);
    expect(result.prunedByMaxVersions).toBe(3);
  });
});

describe('the kept restorable snapshot and refused rows in the version pass', () => {
  runDb('an expired newest snapshot with a live older one: both passes retire what they retired before', async () => {
    const s = await seed();
    const link = await featureLinkWithRetention(s, { maxVersions: 1 });
    // A weekly point outlives the newer daily one.
    await insertSnapshot(s, 'daily1', { ageMs: 10 * DAY_MS, expiresInMs: -3 * DAY_MS, featureLinkId: link });
    await insertSnapshot(s, 'weekly2', { ageMs: 12 * DAY_MS, expiresInMs: 16 * DAY_MS, featureLinkId: link });
    await insertSnapshot(s, 'weekly3', { ageMs: 19 * DAY_MS, expiresInMs: 9 * DAY_MS, featureLinkId: link });

    const result = await cleanupExpiredSnapshots(s.orgId);

    // A live restorable snapshot remains, so the expired one goes and the
    // version cap counts the live ones only.
    expect(await remaining(s)).toEqual(['weekly2']);
    expect(await retired(s)).toEqual(['daily1', 'weekly3']);
    expect(result.skippedLastRestorable).toBe(0);
  });

  runDb('a snapshot kept only as the last restorable one takes no maxVersions slot', async () => {
    const s = await seed();
    const link = await featureLinkWithRetention(s, { maxVersions: 1 });
    await insertSnapshot(s, 'good1', { ageMs: 10 * DAY_MS, expiresInMs: -3 * DAY_MS, featureLinkId: link });
    await insertSnapshot(s, 'fail2', { ageMs: 11 * DAY_MS, expiresInMs: 16 * DAY_MS, integrityStatus: 'attestation_failed', featureLinkId: link });
    await insertSnapshot(s, 'fail3', { ageMs: 12 * DAY_MS, expiresInMs: 16 * DAY_MS, integrityStatus: 'attestation_failed', featureLinkId: link });

    const result = await cleanupExpiredSnapshots(s.orgId);

    // good1 is the only restorable snapshot: kept, outside the version count.
    // Of the rest, the newest maxVersions rows stay, as they always did.
    expect(await remaining(s)).toEqual(['good1', 'fail2']);
    expect(await retired(s)).toEqual(['fail3']);
    expect(result.skippedLastRestorable).toBe(1);
  });

  runDb('a newer expired snapshot held by its immutability window keeps the live restorable one behind it', async () => {
    const s = await seed();
    const link = await featureLinkWithRetention(s, { maxVersions: 1 });
    // The newest snapshot has expired but its immutability window has not
    // ended, so the age pass cannot retire it and it takes the one version
    // slot. The live snapshot behind it is the newest one that will still be
    // restorable once that window ends: kept, one row past maxVersions.
    await insertSnapshot(s, 'locked1', { ageMs: 10 * DAY_MS, expiresInMs: -3 * DAY_MS, immutableForMs: 5 * DAY_MS, featureLinkId: link });
    await insertSnapshot(s, 'live2', { ageMs: 11 * DAY_MS, expiresInMs: 16 * DAY_MS, featureLinkId: link });
    await insertSnapshot(s, 'live3', { ageMs: 12 * DAY_MS, expiresInMs: 16 * DAY_MS, featureLinkId: link });

    const result = await cleanupExpiredSnapshots(s.orgId);

    expect(await remaining(s)).toEqual(['locked1', 'live2']);
    expect(await retired(s)).toEqual(['live3']);
    expect(result.skippedImmutable).toBe(1);
    expect(result.skippedLastRestorable).toBe(1);
  });

  runDb('refused rows past maxVersions are retired when the group has fewer usable rows than maxVersions', async () => {
    const s = await seed();
    const link = await featureLinkWithRetention(s, { maxVersions: 2 });
    await insertSnapshot(s, 'good1', { ageMs: 1 * HOUR_MS, featureLinkId: link });
    for (let i = 2; i <= 6; i++) {
      await insertSnapshot(s, `fail${i}`, { ageMs: i * HOUR_MS, integrityStatus: 'attestation_failed', featureLinkId: link });
    }

    await cleanupExpiredSnapshots(s.orgId);

    expect(await remaining(s)).toEqual(['good1', 'fail2']);
    expect(await retired(s)).toEqual(['fail3', 'fail4', 'fail5', 'fail6']);
  });

  runDb('a device that keeps producing failed snapshots does not accumulate them', async () => {
    const s = await seed();
    const link = await featureLinkWithRetention(s, { maxVersions: 2 });
    await insertSnapshot(s, 'good1', { ageMs: 100 * HOUR_MS, featureLinkId: link });
    await insertSnapshot(s, 'good2', { ageMs: 101 * HOUR_MS, featureLinkId: link });

    const counts: number[] = [];
    for (let round = 1; round <= 6; round++) {
      // Each round one more failed snapshot, newer than everything before it.
      await insertSnapshot(s, `fail${round}`, { ageMs: (50 - round) * HOUR_MS, integrityStatus: 'attestation_failed', featureLinkId: link });
      await cleanupExpiredSnapshots(s.orgId);
      const left = await remaining(s);
      counts.push(left.length);
      // Both usable snapshots always stay.
      expect(left).toEqual(expect.arrayContaining(['good1', 'good2']));
    }

    // At most maxVersions failed rows (the newest ones) beside the usable ones.
    expect(Math.max(...counts)).toBeLessThanOrEqual(4);
    expect(await remaining(s)).toEqual(['fail6', 'fail5', 'good1', 'good2']);
  });

  runDb('a snapshot in a key layout this server cannot read is never the one kept as the last restorable', async () => {
    const s = await seed();
    await insertSnapshot(s, 'unreadable1', { ageMs: 40 * DAY_MS, expiresInMs: -10 * DAY_MS, keyLayout: 'device_scoped' });
    await insertSnapshot(s, 'good2', { ageMs: 41 * DAY_MS, expiresInMs: -11 * DAY_MS });
    await insertSnapshot(s, 'good3', { ageMs: 42 * DAY_MS, expiresInMs: -12 * DAY_MS });

    const result = await cleanupExpiredSnapshots(s.orgId);

    // The unreadable row is never retired (as before), and good2 is kept as
    // the newest snapshot this server can restore.
    expect(await remaining(s)).toEqual(['unreadable1', 'good2']);
    expect(await retired(s)).toEqual(['good3']);
    expect(result.skippedUnsupportedLayout).toBe(1);
    expect(result.skippedLastRestorable).toBe(1);
  });
});

describe('retention does not wait on a snapshot another transaction holds', () => {
  runDb('a locked newest restorable snapshot leaves the candidate for the next run instead of waiting', async () => {
    const s = await seed();
    const keeperId = await insertSnapshot(s, 'new1', { ageMs: 1 * HOUR_MS, expiresInMs: 29 * DAY_MS });
    await insertSnapshot(s, 'old2', { ageMs: 31 * DAY_MS, expiresInMs: -1 * DAY_MS });

    // Another transaction (as organization erasure or device purge does)
    // holds the newest snapshot's row while retention runs.
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
    const holder = getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM backup_snapshots WHERE id = ${keeperId} FOR UPDATE`);
      locked();
      await released;
    });
    await lockTaken;

    const run = cleanupExpiredSnapshots(s.orgId);
    const outcome = await Promise.race([
      run.then((result) => ({ kind: 'done' as const, result })),
      new Promise<{ kind: 'waited' }>((resolve) => setTimeout(() => resolve({ kind: 'waited' }), 8_000)),
    ]);
    release();
    await holder;
    const result = await run;

    expect(outcome.kind).toBe('done');
    expect(result.failed).toBe(0);
    expect(result.skippedLastRestorable).toBe(1);
    expect(await remaining(s)).toEqual(['new1', 'old2']);

    // Once the other transaction is gone, the next run retires it.
    await cleanupExpiredSnapshots(s.orgId);
    expect(await remaining(s)).toEqual(['new1']);
    expect(await retired(s)).toEqual(['old2']);
  }, 30_000);
});

describe('a legal hold in effect now protects existing snapshots', () => {
  runDb('a configuration-policy hold set after a snapshot was written protects it from the age pass', async () => {
    const s = await seed();
    await insertSnapshot(s, 'new1', { ageMs: 1 * HOUR_MS, expiresInMs: 29 * DAY_MS });
    await insertSnapshot(s, 'old2', { ageMs: 31 * DAY_MS, expiresInMs: -1 * DAY_MS, legalHold: false });
    await assignHeldConfigurationPolicy(s);

    const result = await cleanupExpiredSnapshots(s.orgId);

    expect(await remaining(s)).toEqual(['new1', 'old2']);
    expect(await retired(s)).toEqual([]);
    expect(result.skippedLegalHold).toBe(1);
  });

  runDb('a configuration-policy hold protects older rows from the version pass', async () => {
    const s = await seed();
    const link = await featureLinkWithRetention(s, { maxVersions: 1 });
    await insertSnapshot(s, 'v1', { ageMs: 1 * HOUR_MS, featureLinkId: link });
    await insertSnapshot(s, 'v2', { ageMs: 2 * HOUR_MS, featureLinkId: link });
    await assignHeldConfigurationPolicy(s);

    const result = await cleanupExpiredSnapshots(s.orgId);

    expect(await remaining(s)).toEqual(['v1', 'v2']);
    expect(result.skippedLegalHold).toBe(1);
  });

  runDb('a held backup policy the device\'s backups ran under protects rows written before the hold', async () => {
    const s = await seed();
    const policyId = await insertBackupPolicy(s, false);
    await insertSnapshot(s, 'new1', { ageMs: 1 * HOUR_MS, expiresInMs: 29 * DAY_MS, policyId });
    await insertSnapshot(s, 'old2', { ageMs: 31 * DAY_MS, expiresInMs: -1 * DAY_MS, policyId, legalHold: false });
    await exec(sql`UPDATE backup_policies SET legal_hold = true, legal_hold_reason = 'records request' WHERE id = ${policyId}`);

    const result = await cleanupExpiredSnapshots(s.orgId);

    expect(await remaining(s)).toEqual(['new1', 'old2']);
    expect(result.skippedLegalHold).toBe(1);
  });

  runDb('removing the policy hold makes unstamped rows eligible again; a row with its own hold stays', async () => {
    const s = await seed();
    const policyId = await insertBackupPolicy(s, true);
    await insertSnapshot(s, 'new1', { ageMs: 1 * HOUR_MS, expiresInMs: 29 * DAY_MS, policyId });
    await insertSnapshot(s, 'old2', { ageMs: 31 * DAY_MS, expiresInMs: -1 * DAY_MS, policyId, legalHold: false });
    await insertSnapshot(s, 'old3', { ageMs: 32 * DAY_MS, expiresInMs: -2 * DAY_MS, policyId, legalHold: true });

    await cleanupExpiredSnapshots(s.orgId);
    expect(await remaining(s)).toEqual(['new1', 'old2', 'old3']);

    await exec(sql`UPDATE backup_policies SET legal_hold = false, legal_hold_reason = NULL WHERE id = ${policyId}`);
    await cleanupExpiredSnapshots(s.orgId);

    expect(await remaining(s)).toEqual(['new1', 'old3']);
    expect(await retired(s)).toEqual(['old2']);
  });

  runDb('a hold on another device of the same org does not protect this device', async () => {
    const s = await seed();
    const [otherDevice] = await exec<{ id: string }>(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
      SELECT org_id, site_id, ${`other-agent-${unique()}`}, ${`other-host-${unique()}`}, 'windows', '11', 'x86_64', '0.0.0-test', 'online'
        FROM devices WHERE id = ${s.deviceId}
      RETURNING id
    `);
    const [policy] = await exec<{ id: string }>(sql`
      INSERT INTO configuration_policies (org_id, name, status) VALUES (${s.orgId}, 'Held for one device', 'active') RETURNING id
    `);
    const [link] = await exec<{ id: string }>(sql`
      INSERT INTO config_policy_feature_links (config_policy_id, feature_type) VALUES (${policy!.id}, 'backup') RETURNING id
    `);
    await exec(sql`
      INSERT INTO config_policy_backup_settings (feature_link_id, org_id, retention)
      VALUES (${link!.id}, ${s.orgId}, ${JSON.stringify({ legalHold: true })}::jsonb)
    `);
    await exec(sql`
      INSERT INTO config_policy_assignments (config_policy_id, level, target_id) VALUES (${policy!.id}, 'device', ${otherDevice!.id})
    `);
    await insertSnapshot(s, 'new1', { ageMs: 1 * HOUR_MS, expiresInMs: 29 * DAY_MS });
    await insertSnapshot(s, 'old2', { ageMs: 31 * DAY_MS, expiresInMs: -1 * DAY_MS });

    await cleanupExpiredSnapshots(s.orgId);

    expect(await remaining(s)).toEqual(['new1']);
    expect(await retired(s)).toEqual(['old2']);
  });
});
