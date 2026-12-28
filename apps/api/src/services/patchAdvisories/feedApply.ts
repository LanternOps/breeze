import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { OUTCOME_FAILURE_CLASSES, providerPackageIdSchema, providerVersionSchema } from '@breeze/shared';
import { db } from '../../db';
import { PATCH_ADVISORY_SEVERITIES, type PatchAdvisorySeverity, type PatchAdvisoryState } from '../../db/schema/patchAdvisories';

/**
 * The patch advisory feed, consumer side (#14129 W5a, spec §10.2 and §10.3): the entry schema and
 * how one verified entry is applied to `patch_advisories`. Configuration: ./feedConfig.ts.
 */

/** The reason a feed withdrawal records; it marks the withdrawal as the feed's, not a local one. */
export const FEED_WITHDRAWAL_REASON = 'Withdrawn by the signed patch advisory feed';

/** One feed entry (spec §10.2). Strict: an unknown key rejects the entry, and so the whole fetch. */
export const feedEntrySchema = z.strictObject({
  id: z.string().regex(/^[0-9a-f]{32}$/, 'id must be 32 lower-case hex characters'),
  revision: z.number().int().min(1).max(2_147_483_647),
  seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  source: z.literal('winget'),
  packageId: providerPackageIdSchema,
  version: providerVersionSchema,
  severity: z.enum(PATCH_ADVISORY_SEVERITIES),
  failureClass: z.enum(OUTCOME_FAILURE_CLASSES).nullable(),
  affectedFromVersions: z.array(providerVersionSchema).max(10).optional(),
  state: z.enum(['active', 'withdrawn']),
  issuedAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
});

export type FeedEntry = z.infer<typeof feedEntrySchema>;

export type FeedApplyResult = {
  /** Entries that changed a row. */
  applied: number;
  /** Package id not in winget_package_index. */
  skippedUnknownPackage: number;
  /** Already past `expiresAt`. */
  skippedExpired: number;
  /** A revision at or below the one the row already holds. */
  skippedStale: number;
  /** A withdrawal for a version this instance has no row for. */
  skippedNoRow: number;
  /**
   * An active entry for a row a platform admin withdrew here: the row keeps its state (still
   * withdrawn, or a candidate the aggregator brought back after the withdrawal).
   */
  keptWithdrawn: number;
};

type ExistingRow = {
  id: string;
  origin: 'instance' | 'feed';
  state: PatchAdvisoryState;
  severity: PatchAdvisorySeverity;
  expires_at: Date | string;
  withdrawn_at: Date | string | null;
  withdrawal_reason: string | null;
  reviewed_by: string | null;
  feed_id: string | null;
  feed_revision: number | null;
};

const toDate = (v: Date | string): Date => (v instanceof Date ? v : new Date(v));

export function feedEntryContentHash(entry: FeedEntry): string {
  return createHash('sha256').update(JSON.stringify(entry)).digest('hex');
}

/** Withdrawn by an earlier feed entry rather than by a platform admin on this instance. */
function withdrawnByFeed(row: ExistingRow): boolean {
  return row.withdrawal_reason === FEED_WITHDRAWAL_REASON && row.reviewed_by === null;
}

/**
 * A platform admin withdrew this row here. The aggregator keeps `withdrawn_at` when new evidence
 * brings such a row back as a candidate and then never activates it automatically; the feed
 * follows the same rule, so only a person on this instance activates it again.
 */
function withdrawnLocally(row: ExistingRow): boolean {
  return row.withdrawn_at !== null && !withdrawnByFeed(row);
}

async function lockRow(packageId: string, version: string): Promise<ExistingRow | undefined> {
  const [row] = [...await db.execute<ExistingRow>(sql`
    SELECT id, origin, state, severity, expires_at, withdrawn_at, withdrawal_reason, reviewed_by, feed_id, feed_revision
      FROM patch_advisories
     WHERE source = 'winget' AND lower(package_id) = lower(${packageId}) AND lower(version) = lower(${version})
     FOR UPDATE
  `)];
  return row;
}

async function indexedPackageId(packageId: string): Promise<string | null> {
  const [row] = [...await db.execute<{ package_id: string }>(sql`
    SELECT package_id FROM winget_package_index
     WHERE lower(package_id) = lower(${packageId})
     ORDER BY package_id
     LIMIT 1
  `)];
  return row?.package_id ?? null;
}

type Outcome = keyof FeedApplyResult;

async function applyOne(entry: FeedEntry, now: Date): Promise<Outcome> {
  if (toDate(entry.expiresAt).getTime() <= now.getTime()) return 'skippedExpired';
  // The public index's casing is the one stored, as the aggregator does.
  const packageId = await indexedPackageId(entry.packageId);
  if (!packageId) return 'skippedUnknownPackage';

  const nowIso = now.toISOString();
  const expiresIso = toDate(entry.expiresAt).toISOString();
  const contentHash = feedEntryContentHash(entry);
  const failureClass = entry.severity === 'fails_to_install' ? entry.failureClass : null;

  let row = await lockRow(packageId, entry.version);
  if (!row) {
    if (entry.state === 'withdrawn') return 'skippedNoRow';
    const inserted = [...await db.execute<{ id: string }>(sql`
      INSERT INTO patch_advisories
        (origin, source, package_id, version, severity, failure_class, state, first_flagged_at, activated_at,
         expires_at, feed_id, feed_revision, content_hash, created_at, updated_at)
      VALUES ('feed', 'winget', ${packageId}, ${entry.version}, ${entry.severity}, ${failureClass}, 'active',
              ${nowIso}::timestamptz, ${nowIso}::timestamptz, ${expiresIso}::timestamptz,
              ${entry.id}, ${entry.revision}, ${contentHash}, ${nowIso}::timestamptz, ${nowIso}::timestamptz)
      ON CONFLICT (source, lower(package_id), lower(version)) DO NOTHING
      RETURNING id
    `)];
    if (inserted.length > 0) return 'applied';
    // The aggregator inserted the same key between the read and the insert: apply to its row.
    row = await lockRow(packageId, entry.version);
    if (!row) throw new Error('patch advisory row vanished after an insert conflict');
  }

  // A revision only moves up.
  if (row.feed_id === entry.id && row.feed_revision !== null && entry.revision <= Number(row.feed_revision)) {
    return 'skippedStale';
  }

  if (entry.state === 'withdrawn') {
    if (row.origin === 'instance') {
      // Instance evidence still stands; only the feed's claim on the row goes.
      await db.execute(sql`
        UPDATE patch_advisories
           SET feed_id = NULL, feed_revision = NULL, content_hash = NULL, updated_at = ${nowIso}::timestamptz
         WHERE id = ${row.id}::uuid
      `);
      return 'applied';
    }
    const withdraw = row.state === 'active' || row.state === 'candidate';
    await db.execute(sql`
      UPDATE patch_advisories
         SET feed_id = ${entry.id}, feed_revision = ${entry.revision}, content_hash = ${contentHash},
             state = ${withdraw ? 'withdrawn' : row.state},
             withdrawn_at = CASE WHEN ${withdraw} THEN ${nowIso}::timestamptz ELSE withdrawn_at END,
             withdrawal_reason = CASE WHEN ${withdraw} THEN ${FEED_WITHDRAWAL_REASON} ELSE withdrawal_reason END,
             reviewed_by = CASE WHEN ${withdraw} THEN NULL ELSE reviewed_by END,
             updated_at = ${nowIso}::timestamptz
       WHERE id = ${row.id}::uuid
    `);
    return 'applied';
  }

  // Active entry. A row a platform admin withdrew on this instance keeps its state; the feed's
  // revision is recorded so it is not offered again.
  if (withdrawnLocally(row)) {
    await db.execute(sql`
      UPDATE patch_advisories
         SET feed_id = ${entry.id}, feed_revision = ${entry.revision}, content_hash = ${contentHash},
             updated_at = ${nowIso}::timestamptz
       WHERE id = ${row.id}::uuid
    `);
    return 'keptWithdrawn';
  }

  // A feed row takes the entry as published. An instance row keeps its own evidence: a live
  // `removes_app` is never downgraded and expiry never moves earlier.
  let severity: PatchAdvisorySeverity = entry.severity;
  let nextFailureClass = failureClass;
  let expires = expiresIso;
  if (row.origin === 'instance') {
    if (row.severity === 'removes_app') {
      severity = 'removes_app';
      nextFailureClass = null;
    }
    expires = new Date(Math.max(toDate(row.expires_at).getTime(), toDate(entry.expiresAt).getTime())).toISOString();
  }
  const wasActive = row.state === 'active';
  await db.execute(sql`
    UPDATE patch_advisories
       SET feed_id = ${entry.id}, feed_revision = ${entry.revision}, content_hash = ${contentHash},
           severity = ${severity},
           failure_class = ${nextFailureClass},
           expires_at = ${expires}::timestamptz,
           state = 'active',
           activated_at = CASE WHEN ${wasActive} THEN activated_at ELSE ${nowIso}::timestamptz END,
           updated_at = ${nowIso}::timestamptz
     WHERE id = ${row.id}::uuid
  `);
  return 'applied';
}

/**
 * Applies verified entries in sequence order. The caller holds a system-scope transaction and
 * writes the cursor in the same transaction, so entries and cursor commit or roll back together.
 *
 * Per entry: skipped when its package is not in winget_package_index or it has already expired.
 * Otherwise upserted on (source, package, version), case-insensitively:
 *   - active entry, no row: a new `active` row with origin `feed`;
 *   - active entry, existing row: `active` (a candidate is promoted, an expired row comes back),
 *     except a row a platform admin withdrew here, which keeps its state (withdrawn, or the
 *     candidate the aggregator brought back after the withdrawal);
 *   - withdrawn entry: an `active` or `candidate` feed row becomes `withdrawn` (an expired or
 *     already withdrawn feed row only records the revision); an `instance` row keeps its state and
 *     only loses the feed fields; no row, nothing;
 *   - `feed_revision` only moves up: an entry at or below the stored revision changes nothing.
 */
export async function applyFeedEntries(entries: readonly FeedEntry[], now: Date = new Date()): Promise<FeedApplyResult> {
  const out: FeedApplyResult = {
    applied: 0,
    skippedUnknownPackage: 0,
    skippedExpired: 0,
    skippedStale: 0,
    skippedNoRow: 0,
    keptWithdrawn: 0,
  };
  for (const entry of [...entries].sort((a, b) => a.seq - b.seq)) {
    out[await applyOne(entry, now)] += 1;
  }
  return out;
}
