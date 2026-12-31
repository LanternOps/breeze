/**
 * Differential check of ordinary retention: with every snapshot restorable and
 * no legal hold, `cleanupExpiredSnapshots` retires exactly the rows the
 * earlier two-pass job retired.
 *
 * The earlier job is kept here as a reference model (`referenceRetired`):
 *   1. age pass: every row whose `expires_at` has passed is retired, unless
 *      its immutability window has not ended;
 *   2. version pass: over the rows left, per device and configuration, the
 *      newest `maxVersions` are kept and the rest retired, again except rows
 *      still inside their immutability window.
 *
 * The current job never retires its group's kept restore point: the newest
 * live snapshot, or the newest snapshot when every one has expired. That
 * gives exactly two allowed differences, and every other row must have the
 * same fate under both:
 *   - all expired: when every snapshot of a device and configuration has
 *     expired, the newest one is kept (a device that stopped backing up keeps
 *     its last restore point);
 *   - held newer rows: when newer snapshots have expired but are still inside
 *     their immutability window, the age pass cannot retire them and they
 *     take version slots; the newest live snapshot behind them is kept even
 *     where it falls past `maxVersions` (it is the restore point left once
 *     those windows end). At most one extra row per group.
 * A difference of any other shape fails the test.
 *
 * Generated groups mix ages, retention tiers (a weekly or monthly point that
 * outlives newer daily points), retention windows shortened for newer rows,
 * rows with no expiry, and `maxVersions` values, several groups per
 * organization and several configurations per device. The generator is
 * seeded, so a failure reproduces.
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

/** Deterministic generator (linear congruential), so a failing seed reproduces. */
function seededRandom(seed: number): () => number {
  let x = seed >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 4294967296;
  };
}

interface PlannedRow {
  name: string;
  /** Age of the snapshot: its timestamp is now - ageMs. */
  ageMs: number;
  /** expires_at relative to now; null = no expiry. Never within an hour of now. */
  expiresInMs: number | null;
  /** Inside an immutability window that ends at least a day from now. */
  immutable: boolean;
}

interface PlannedGroup {
  name: string;
  /** null: the group's jobs carry no backup settings at all. */
  retention: Record<string, unknown> | null;
  /** Newest first. */
  rows: PlannedRow[];
  /** Stores the group's snapshots with no configuration. */
  nullConfig: boolean;
}

type ExpiryShape = 'daily' | 'tiers' | 'shortened' | 'none' | 'mixed';
const SHAPES: ExpiryShape[] = ['daily', 'tiers', 'shortened', 'none', 'mixed'];
const MAX_VERSIONS: Array<number | null | 'unset'> = ['unset', null, 0, 1, 1, 2, 2, 3, 5];

/** Keeps an expiry at least an hour away from now, so the run cannot cross it. */
function awayFromNow(ms: number): number {
  if (Math.abs(ms) < HOUR_MS) return ms < 0 ? -HOUR_MS : HOUR_MS;
  return ms;
}

function planGroup(rand: () => number, name: string): PlannedGroup {
  const shape = SHAPES[Math.floor(rand() * SHAPES.length)]!;
  const mv = MAX_VERSIONS[Math.floor(rand() * MAX_VERSIONS.length)]!;
  const retention = mv === 'unset' ? null : mv === null ? { keepDaily: 7 } : { maxVersions: mv };
  const count = 1 + Math.floor(rand() * 8);
  // The device stopped backing up this long ago (0 to 40 days).
  const lastBackupAgoMs = Math.floor(rand() * 40) * DAY_MS + Math.floor(rand() * 20) * HOUR_MS + HOUR_MS;
  const gapMs = (1 + Math.floor(rand() * 7)) * DAY_MS;
  const dailyWindowMs = (3 + Math.floor(rand() * 25)) * DAY_MS;
  // Rows newer than this index were written after the window was shortened.
  const shortenedBefore = Math.floor(rand() * (count + 1));
  const rows: PlannedRow[] = [];
  for (let i = 0; i < count; i++) {
    const ageMs = lastBackupAgoMs + i * gapMs + Math.floor(rand() * 60) * 60_000;
    let windowMs: number | null;
    switch (shape) {
      case 'daily':
        windowMs = dailyWindowMs;
        break;
      case 'tiers': {
        // daily / weekly / monthly / yearly points: an older point of a higher
        // tier outlives newer daily points.
        const tier = rand();
        windowMs = tier < 0.5 ? dailyWindowMs : tier < 0.75 ? 28 * DAY_MS : tier < 0.92 ? 180 * DAY_MS : 3650 * DAY_MS;
        break;
      }
      case 'shortened':
        windowMs = i < shortenedBefore ? Math.max(DAY_MS, Math.floor(dailyWindowMs / 4)) : dailyWindowMs * 3;
        break;
      case 'none':
        windowMs = null;
        break;
      case 'mixed': {
        const pick = rand();
        windowMs = pick < 0.2 ? null : pick < 0.6 ? dailyWindowMs : Math.floor(rand() * 90) * DAY_MS;
        break;
      }
    }
    const expiresInMs = windowMs === null ? null : awayFromNow(windowMs - ageMs);
    rows.push({ name: `${name}r${i + 1}`, ageMs, expiresInMs, immutable: false });
  }
  return { name, retention, rows, nullConfig: rand() < 0.1 };
}

/**
 * Gives some groups rows inside an immutability window. Drawn from its own
 * seeded stream, so the groups' ages, expiries and `maxVersions` are the same
 * as without it.
 */
function addImmutability(rand: () => number, group: PlannedGroup): void {
  const pick = rand();
  if (pick < 0.15) {
    // Scattered: any row may be inside a window.
    for (const row of group.rows) row.immutable = rand() < 0.4;
  } else if (pick < 0.55) {
    // The newest rows: windows set for a while, then dropped from the policy.
    const count = 1 + Math.floor(rand() * 3);
    group.rows.slice(0, count).forEach((row) => { row.immutable = true; });
  }
}

function isExpired(row: PlannedRow): boolean {
  return row.expiresInMs !== null && row.expiresInMs < 0;
}

/**
 * The earlier job, as a model: retire every expired row, then keep the newest
 * `maxVersions` of what is left; a row inside its immutability window is
 * never retired and keeps its version slot.
 */
function referenceRetired(group: PlannedGroup): Set<string> {
  const retired = new Set<string>();
  const left: PlannedRow[] = [];
  for (const row of group.rows) {
    if (isExpired(row) && !row.immutable) retired.add(row.name);
    else left.push(row);
  }
  const mv = typeof group.retention?.maxVersions === 'number' ? group.retention.maxVersions : null;
  if (mv && mv >= 1 && left.length > mv) {
    for (const row of left.slice(mv)) if (!row.immutable) retired.add(row.name);
  }
  return retired;
}

function everyRowExpired(group: PlannedGroup): boolean {
  return group.rows.every(isExpired);
}

/** The newest live snapshot, else the newest one: the current job never retires it. */
function keptRestorePoint(group: PlannedGroup): PlannedRow {
  return group.rows.find((row) => !isExpired(row)) ?? group.rows[0]!;
}

type AllowedDifference = 'allExpired' | 'heldNewerRows';

/**
 * Which allowed difference applies to the group, if any: the reference
 * retires the kept restore point, and the group has one of the two named
 * shapes. Throws on any other shape, so the rule cannot widen silently.
 */
function allowedDifference(group: PlannedGroup): AllowedDifference | null {
  const keeper = keptRestorePoint(group);
  if (!referenceRetired(group).has(keeper.name)) return null;
  if (everyRowExpired(group)) return 'allExpired';
  // Every row newer than the kept one has expired. The age pass retired those
  // outside a window; the ones inside a window are what fill the version slots.
  const newer = group.rows.slice(0, group.rows.indexOf(keeper));
  const held = newer.filter((row) => isExpired(row) && row.immutable).length;
  const mv = typeof group.retention?.maxVersions === 'number' ? group.retention.maxVersions : 0;
  if (newer.every(isExpired) && mv >= 1 && held >= mv) return 'heldNewerRows';
  throw new Error(`${group.name}: the reference retires the kept restore point in an unnamed shape`);
}

/** The current job's expected outcome: the reference, less the kept restore point in the two allowed shapes. */
function expectedRetired(group: PlannedGroup): Set<string> {
  const retired = referenceRetired(group);
  if (allowedDifference(group) !== null) retired.delete(keptRestorePoint(group).name);
  return retired;
}

async function seedOrg(label: string): Promise<{ orgId: string; siteId: string }> {
  const u = unique();
  const [partner] = await exec<{ id: string }>(sql`
    INSERT INTO partners (name, slug, status, created_at, updated_at)
    VALUES (${`Diff Partner ${label} ${u}`}, ${`diff-partner-${label}-${u}`}, 'active', now(), now())
    RETURNING id
  `);
  const [org] = await exec<{ id: string }>(sql`
    INSERT INTO organizations (partner_id, name, slug, status, currency_code, created_at, updated_at)
    VALUES (${partner!.id}, ${`Diff Org ${label} ${u}`}, ${`diff-org-${label}-${u}`}, 'active', 'USD', now(), now())
    RETURNING id
  `);
  const [site] = await exec<{ id: string }>(sql`
    INSERT INTO sites (org_id, name) VALUES (${org!.id}, ${`Diff Site ${u}`}) RETURNING id
  `);
  return { orgId: org!.id, siteId: site!.id };
}

async function insertDevice(orgId: string, siteId: string): Promise<string> {
  const u = unique();
  const [device] = await exec<{ id: string }>(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
    VALUES (${orgId}, ${siteId}, ${`diff-agent-${u}`}, ${`diff-host-${u}`}, 'windows', '11', 'x86_64', '0.0.0-test', 'online')
    RETURNING id
  `);
  return device!.id;
}

async function insertGroup(orgId: string, deviceId: string, group: PlannedGroup): Promise<void> {
  const u = unique();
  const [config] = await exec<{ id: string }>(sql`
    INSERT INTO backup_configs (org_id, name, type, provider, provider_config)
    VALUES (${orgId}, ${`Diff Config ${group.name} ${u}`}, 'file', 'local', ${JSON.stringify({ path: `/tmp/diff-${u}` })}::jsonb)
    RETURNING id
  `);
  let linkId: string | null = null;
  if (group.retention) {
    const [policy] = await exec<{ id: string }>(sql`
      INSERT INTO configuration_policies (org_id, name, status) VALUES (${orgId}, ${`Diff ${group.name} ${u}`}, 'active') RETURNING id
    `);
    const [link] = await exec<{ id: string }>(sql`
      INSERT INTO config_policy_feature_links (config_policy_id, feature_type) VALUES (${policy!.id}, 'backup') RETURNING id
    `);
    await exec(sql`
      INSERT INTO config_policy_backup_settings (feature_link_id, org_id, retention)
      VALUES (${link!.id}, ${orgId}, ${JSON.stringify(group.retention)}::jsonb)
    `);
    linkId = link!.id;
  }
  const identity = `local::/tmp/diff-${u}`;
  const snapshotConfigId = group.nullConfig ? null : config!.id;
  for (const row of group.rows) {
    const ts = new Date(Date.now() - row.ageMs).toISOString();
    const [job] = await exec<{ id: string }>(sql`
      INSERT INTO backup_jobs (org_id, config_id, device_id, status, started_at, completed_at, feature_link_id)
      VALUES (${orgId}, ${config!.id}, ${deviceId}, 'completed', ${ts}::timestamptz, ${ts}::timestamptz, ${linkId})
      RETURNING id
    `);
    const expiresAt = row.expiresInMs === null ? null : new Date(Date.now() + row.expiresInMs).toISOString();
    const immutableUntil = row.immutable ? new Date(Date.now() + 30 * DAY_MS).toISOString() : null;
    await exec(sql`
      INSERT INTO backup_snapshots (org_id, job_id, device_id, config_id, snapshot_id, backup_type, storage_identity,
                                    timestamp, expires_at, integrity_status, legal_hold, is_immutable, immutable_until)
      VALUES (${orgId}, ${job!.id}, ${deviceId}, ${snapshotConfigId}, ${`${row.name}-${unique()}`}, 'file', ${identity},
              (${ts}::timestamptz AT TIME ZONE 'UTC'), (${expiresAt}::timestamptz AT TIME ZONE 'UTC'),
              'unattested_legacy', false, ${row.immutable}, (${immutableUntil}::timestamptz AT TIME ZONE 'UTC'))
    `);
  }
}

/** Snapshot names (prefix before the first '-') still present in the org. */
async function presentNames(orgId: string): Promise<Set<string>> {
  const rows = await exec<{ snapshot_id: string }>(sql`
    SELECT snapshot_id FROM backup_snapshots WHERE org_id = ${orgId}
  `);
  return new Set(rows.map((r) => r.snapshot_id.split('-')[0]!));
}

async function retiredNames(orgId: string): Promise<Set<string>> {
  const rows = await exec<{ snapshot_id: string }>(sql`
    SELECT snapshot_id FROM backup_snapshot_retirements WHERE org_id = ${orgId}
  `);
  return new Set(rows.map((r) => r.snapshot_id.split('-')[0]!));
}

function describeGroup(group: PlannedGroup): string {
  const rows = group.rows
    .map((r) => `${r.name}:${r.expiresInMs === null ? 'no-expiry' : r.expiresInMs < 0 ? 'expired' : 'live'}${r.immutable ? '+immutable' : ''}`)
    .join(' ');
  return `${group.name} retention=${JSON.stringify(group.retention)} ${rows}`;
}

const SEED = 20261205;
const IMMUTABILITY_SEED = 20261206;
const ORGS = 6;
const GROUPS_PER_ORG = 16;

describe('ordinary retention matches the earlier job (every row restorable, no hold)', () => {
  runDb('generated groups: the same rows are retired, except the kept restore point in the two named shapes', async () => {
    const rand = seededRandom(SEED);
    const immutabilityRand = seededRandom(IMMUTABILITY_SEED);
    const orgs: Array<{ orgId: string; groups: PlannedGroup[] }> = [];
    for (let o = 0; o < ORGS; o++) {
      const { orgId, siteId } = await seedOrg(`o${o}`);
      const groups: PlannedGroup[] = [];
      let deviceId = await insertDevice(orgId, siteId);
      for (let g = 0; g < GROUPS_PER_ORG; g++) {
        // About a third of the groups share the previous group's device
        // under another configuration.
        if (g > 0 && rand() >= 0.35) deviceId = await insertDevice(orgId, siteId);
        const group = planGroup(rand, `o${o}g${g}`);
        // One null-configuration group per organization at most.
        if (group.nullConfig && groups.some((prev) => prev.nullConfig)) group.nullConfig = false;
        addImmutability(immutabilityRand, group);
        await insertGroup(orgId, deviceId, group);
        groups.push(group);
      }
      orgs.push({ orgId, groups });
    }

    for (const { orgId } of orgs) {
      const result = await cleanupExpiredSnapshots(orgId);
      expect(result.failed).toBe(0);
    }

    const retiredButReferenceKept: string[] = [];
    const mismatches: string[] = [];
    let groupsCompared = 0;
    let rowsCompared = 0;
    let newestExpiredOlderLive = 0;
    let allExpired = 0;
    let versionPassBinding = 0;
    let withImmutability = 0;
    const differences: Record<AllowedDifference, number> = { allExpired: 0, heldNewerRows: 0 };
    for (const { orgId, groups } of orgs) {
      const present = await presentNames(orgId);
      const tombstoned = await retiredNames(orgId);
      for (const group of groups) {
        groupsCompared++;
        rowsCompared += group.rows.length;
        const reference = referenceRetired(group);
        const expected = expectedRetired(group);
        const actual = new Set(group.rows.map((r) => r.name).filter((n) => !present.has(n)));
        for (const name of actual) {
          // Every retired row carries a retirement record.
          expect(tombstoned.has(name), `${name} retired without a retirement record`).toBe(true);
        }
        const extra = [...actual].filter((n) => !reference.has(n));
        if (extra.length > 0) {
          retiredButReferenceKept.push(`${describeGroup(group)} -> retired ${extra.join(',')} that the earlier job kept`);
        }
        const same = actual.size === expected.size && [...actual].every((n) => expected.has(n));
        if (!same) {
          mismatches.push(
            `${describeGroup(group)} -> expected retired [${[...expected].sort().join(',')}], got [${[...actual].sort().join(',')}]`,
          );
        }
        const newest = group.rows[0]!;
        if (newest.expiresInMs !== null && newest.expiresInMs < 0 && group.rows.some((r) => r.expiresInMs === null || r.expiresInMs > 0)) {
          newestExpiredOlderLive++;
        }
        if (everyRowExpired(group)) allExpired++;
        if (group.rows.some((r) => r.immutable)) withImmutability++;
        const difference = allowedDifference(group);
        if (difference) differences[difference]++;
        const mv = typeof group.retention?.maxVersions === 'number' ? group.retention.maxVersions : 0;
        if (mv >= 1 && group.rows.filter((r) => r.expiresInMs === null || r.expiresInMs > 0).length > mv) versionPassBinding++;
      }
    }

    process.stderr.write(
      `[retention differential] seed ${SEED}: ${groupsCompared} groups, ${rowsCompared} rows compared; ` +
      `${newestExpiredOlderLive} with an expired newest row and a live older row, ${allExpired} all expired, ` +
      `${versionPassBinding} where maxVersions binds after the age pass, ${withImmutability} with immutable rows; ` +
      `allowed differences: ${differences.allExpired} all expired, ${differences.heldNewerRows} held newer rows\n`,
    );

    // The generator must reach the shapes that matter, or the comparison proves little.
    expect(newestExpiredOlderLive).toBeGreaterThanOrEqual(5);
    expect(allExpired).toBeGreaterThanOrEqual(3);
    expect(versionPassBinding).toBeGreaterThanOrEqual(10);
    expect(withImmutability).toBeGreaterThanOrEqual(10);
    expect(differences.heldNewerRows).toBeGreaterThanOrEqual(2);

    // Never retire a row the earlier job kept.
    expect(retiredButReferenceKept).toEqual([]);
    // And retire exactly what it retired, but for the kept restore point in the two named shapes.
    expect(mismatches).toEqual([]);
  }, 240_000);
});
