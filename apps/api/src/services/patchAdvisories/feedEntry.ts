import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { OUTCOME_FAILURE_CLASSES, providerPackageIdSchema, providerVersionSchema, type OutcomeFailureClass } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { PATCH_ADVISORY_SEVERITIES, type PatchAdvisorySeverity, type PatchAdvisoryState } from '../../db/schema/patchAdvisories';
import { eligiblePartnerPredicate } from './eligibility';
import { advisoryThresholds } from './thresholds';

/**
 * The patch advisory feed, publisher side (#14138, plan W5b Task 1, spec §10.1, §10.2 and §11): what
 * this instance exports for the publisher workflow to merge, number, sign and upload.
 *
 * Only rows a platform admin approved for publication are exported (`publish_state = 'approved'`,
 * origin `instance`). An approved row withdrawn later is exported as `withdrawn` so the feed can
 * withdraw it too; a revoked approval drops the row from the export.
 *
 * An entry is exactly the keys of `FeedEntryDraft`: a public winget package id and version, a
 * severity, a failure class, the versions it replaced, a state and two timestamps. No uuid, no
 * tenant identity, no count of partners or devices and no free text (not the withdrawal reason).
 * `id`, `revision` and `seq` belong to the publisher.
 */

export const MAX_AFFECTED_FROM_VERSIONS = 10;
/**
 * A from-version is exported only when devices of at least this many eligible partners reported it:
 * a version string is device-reported, so one partner alone never puts one in the public feed.
 */
export const MIN_PARTNERS_PER_FROM_VERSION = 2;

/** The publisher refuses any uuid-shaped value; one never leaves this instance either. */
const UUID_SHAPED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The eight keys every draft carries, in order. */
export const FEED_ENTRY_DRAFT_REQUIRED_KEYS = [
  'source', 'packageId', 'version', 'severity', 'failureClass', 'state', 'issuedAt', 'expiresAt',
] as const;

/** Every key a draft may carry, in serialization order: the eight above plus the optional one. */
export const FEED_ENTRY_DRAFT_KEYS = [
  'source', 'packageId', 'version', 'severity', 'failureClass', 'affectedFromVersions', 'state', 'issuedAt', 'expiresAt',
] as const;

export type FeedEntryDraft = {
  source: 'winget';
  packageId: string;
  version: string;
  severity: PatchAdvisorySeverity;
  failureClass: OutcomeFailureClass | null;
  affectedFromVersions?: string[];
  state: 'active' | 'withdrawn';
  issuedAt: string;
  expiresAt: string;
};

/** Strict: an unknown key fails. The publisher applies the same rules to every export file. */
export const feedEntryDraftSchema = z.strictObject({
  source: z.literal('winget'),
  packageId: providerPackageIdSchema,
  version: providerVersionSchema,
  severity: z.enum(PATCH_ADVISORY_SEVERITIES),
  failureClass: z.enum(OUTCOME_FAILURE_CLASSES).nullable(),
  affectedFromVersions: z.array(providerVersionSchema).min(1).max(MAX_AFFECTED_FROM_VERSIONS).optional(),
  state: z.enum(['active', 'withdrawn']),
  issuedAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
});

export type FeedExport = { schemaVersion: 1; generatedAt: string; entries: FeedEntryDraft[] };

/** The columns `toFeedEntryDraft` reads. Any other property on the row is ignored. */
export type ExportableAdvisoryRow = {
  source: string;
  package_id: string;
  version: string;
  severity: PatchAdvisorySeverity;
  failure_class: string | null;
  state: PatchAdvisoryState;
  first_flagged_at: Date | string;
  activated_at: Date | string | null;
  expires_at: Date | string;
};

const iso = (v: Date | string): string => (v instanceof Date ? v : new Date(v)).toISOString();

/** Distinct versions that pass the public version pattern and are not uuid-shaped, first ten kept. */
function affectedFrom(fromVersions: readonly string[]): string[] {
  const out: string[] = [];
  for (const v of fromVersions) {
    if (out.length >= MAX_AFFECTED_FROM_VERSIONS) break;
    if (typeof v !== 'string' || UUID_SHAPED.test(v) || out.includes(v)) continue;
    if (providerVersionSchema.safeParse(v).success) out.push(v);
  }
  return out;
}

/**
 * One exported entry, built key by key from the named columns only, then checked against the strict
 * schema. Throws for a candidate (never published) or a value that fails the public patterns: an
 * export is refused rather than sent with a row missing, because the publisher reads a missing row
 * as a revoked approval.
 */
export function toFeedEntryDraft(row: ExportableAdvisoryRow, fromVersions: readonly string[]): FeedEntryDraft {
  if (row.state === 'candidate') throw new Error('a candidate advisory is never exported');
  const failureClass = row.severity === 'fails_to_install'
    && (OUTCOME_FAILURE_CLASSES as readonly string[]).includes(row.failure_class ?? '')
    ? (row.failure_class as OutcomeFailureClass)
    : null;
  const versions = affectedFrom(fromVersions);
  const draft: FeedEntryDraft = {
    source: row.source as 'winget',
    packageId: row.package_id,
    version: row.version,
    severity: row.severity,
    failureClass,
    ...(versions.length > 0 ? { affectedFromVersions: versions } : {}),
    state: row.state === 'withdrawn' ? 'withdrawn' : 'active',
    issuedAt: iso(row.activated_at ?? row.first_flagged_at),
    expiresAt: iso(row.expires_at),
  };
  const checked = feedEntryDraftSchema.safeParse(draft);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    throw new Error(`advisory ${row.package_id} ${row.version} cannot be exported: ${issue?.path.join('.')}: ${issue?.message}`);
  }
  return draft;
}

type ExportRow = ExportableAdvisoryRow & { from_versions: string[] | null };

/** How many candidate from-versions one row reads before the pattern filter keeps ten. */
const FROM_VERSION_CANDIDATES = 50;

/**
 * Every approved instance advisory, as drafts. Runs in a fresh system context (outcome rows are
 * org-scoped and candidate rows system-only). Read only.
 *
 * `affectedFromVersions` are the `from_version` values of the bound `missing` installs behind the
 * advisory: eligible partners, inside the aggregation window, reported by at least
 * `MIN_PARTNERS_PER_FROM_VERSION` of them, most devices first.
 */
export async function loadFeedExport(now: Date = new Date()): Promise<FeedExport> {
  const t = advisoryThresholds();
  const since = new Date(now.getTime() - t.windowDays * 24 * 60 * 60 * 1000).toISOString();
  const eligible = eligiblePartnerPredicate(now, { alias: 'p', minPartnerAgeDays: t.minPartnerAgeDays });
  const rows = await runOutsideDbContext(() => withSystemDbAccessContext(() => db.execute<ExportRow>(sql`
    SELECT a.source, a.package_id, a.version, a.severity, a.failure_class, a.state,
           a.first_flagged_at, a.activated_at, a.expires_at,
           ARRAY(
             SELECT fv.from_version FROM (
               SELECT o.from_version, count(DISTINCT o.device_id) AS devices
                 FROM patch_install_outcomes o
                 JOIN organizations org ON org.id = o.org_id
                 JOIN partners p ON p.id = org.partner_id
                WHERE o.kind = 'install'
                  AND o.bound
                  AND o.outcome = 'missing'
                  AND o.from_version IS NOT NULL
                  AND o.source = a.source
                  AND lower(o.package_id) = lower(a.package_id)
                  AND lower(o.acted_version) = lower(a.version)
                  AND o.created_at >= ${since}::timestamptz
                  AND ${eligible}
                GROUP BY o.from_version
               HAVING count(DISTINCT org.partner_id) >= ${MIN_PARTNERS_PER_FROM_VERSION}
                ORDER BY devices DESC, o.from_version
                LIMIT ${FROM_VERSION_CANDIDATES}
             ) fv
           ) AS from_versions
      FROM patch_advisories a
     WHERE a.publish_state = 'approved'
       AND a.origin = 'instance'
       AND a.state IN ('active', 'withdrawn', 'expired')
     ORDER BY a.source, lower(a.package_id), lower(a.version)
  `), 'patchAdvisoryFeedExport'));
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    entries: [...rows].map((r) => toFeedEntryDraft(r, r.from_versions ?? [])),
  };
}
