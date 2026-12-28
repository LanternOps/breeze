import { sql } from 'drizzle-orm';
import { VERSION_FAULT_FAILURE_CLASSES, type OutcomeFailureClass, type PatchProvider } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import type { PatchAdvisorySeverity, PatchAdvisoryState } from '../../db/schema/patchAdvisories';
import { decideAdvisory } from './decide';
import { eligiblePartnerPredicate } from './eligibility';
import { advisoryAutoActivate, readAdvisoryThresholds, type AdvisoryThresholds } from './thresholds';

/**
 * The instance-advisory aggregation (#14129, plan W4a Task 3, spec §9 and §13). One run is one
 * system-scope transaction: a failure anywhere rolls the whole run back, so existing advisories stay
 * as they were until their own expiry.
 *
 * Evidence: bound `install` rows in the window, from eligible partners only (eligibility.ts),
 * grouped by (provider, package, version) case-insensitively, counting each device and each partner
 * once. Package id and version come from the stored outcome rows (validated at ingestion), never
 * from the shared `patches` row; a package not in `winget_package_index` gets nothing, and the
 * stored package id takes the public index's casing. For a `withdrawn` advisory only evidence newer
 * than its withdrawal counts.
 *
 * Per qualifying key (decide.ts):
 *   - no row: insert a `candidate` (an `active` row when auto-activation is on) expiring
 *     `advisoryDays` from now;
 *   - `candidate` / `active`: renew. Expiry moves to `advisoryDays` after the newest damaging row
 *     when that is later than the current expiry, so old evidence never extends it. A live
 *     `removes_app` is never downgraded. With auto-activation on, a candidate becomes `active`,
 *     except one a platform admin withdrew before: that one waits for a human;
 *   - `expired`: back as a new candidate (or active with auto-activation on);
 *   - `withdrawn`: back as a candidate only, never activated automatically, and only on damage newer
 *     than the withdrawal (re-checked under the row lock).
 *   An `expired` or `withdrawn` row that comes back loses its publication approval (#14138): a
 *   platform admin approves each evidence cycle for the signed feed. Renewals and a severity raise
 *   within an active cycle keep it.
 * A broken `PATCH_ADVISORY_THRESHOLDS` turns automatic activation off for the run.
 * Then every `candidate` / `active` row past its expiry becomes `expired`.
 *
 * No notification and no event: a candidate is shadow-only, and activation is a platform decision.
 */

export type AdvisoryAggregationResult = { created: number; renewed: number; activated: number; expired: number };

export type AdvisoryAggregationOptions = {
  thresholds?: AdvisoryThresholds;
  autoActivate?: boolean;
  /** Test seam: runs inside the transaction after every write, before commit. */
  afterWrites?: (written: AdvisoryAggregationResult) => Promise<void>;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const RUN_LOCK = 'patch-advisory-aggregator';

type EvidenceRow = {
  source: PatchProvider;
  package_id: string;
  version: string;
  missing_partners: number | string;
  failing_partners: number | string;
  failing_devices: number | string;
  failure_class: OutcomeFailureClass | null;
  last_evidence_at: Date | string;
  partner_attempts: Array<{ failed: number | string; attempted: number | string }> | null;
};

type ExistingRow = {
  id: string;
  state: PatchAdvisoryState;
  severity: PatchAdvisorySeverity;
  expires_at: Date | string;
  withdrawn_at: Date | string | null;
};

const toDate = (v: Date | string): Date => (v instanceof Date ? v : new Date(v));

/** Qualifying evidence per key, in one statement. Caller holds system scope. */
async function loadEvidence(now: Date, t: AdvisoryThresholds): Promise<EvidenceRow[]> {
  const since = new Date(now.getTime() - t.windowDays * DAY_MS).toISOString();
  const versionFault = sql.join(VERSION_FAULT_FAILURE_CLASSES.map((c) => sql`${c}`), sql`, `);
  const eligible = eligiblePartnerPredicate(now, { alias: 'p', minPartnerAgeDays: t.minPartnerAgeDays });
  const rows = await db.execute<EvidenceRow>(sql`
    WITH ev AS (
      SELECT o.source,
             lower(o.package_id) AS pk,
             lower(o.acted_version) AS v,
             o.acted_version,
             o.device_id,
             org.partner_id,
             o.outcome,
             o.failure_class,
             o.created_at,
             (o.failure_class IN (${versionFault})) AS fault
        FROM patch_install_outcomes o
        JOIN organizations org ON org.id = o.org_id
        JOIN partners p ON p.id = org.partner_id
        LEFT JOIN patch_advisories a
          ON a.source = o.source
         AND lower(a.package_id) = lower(o.package_id)
         AND lower(a.version) = lower(o.acted_version)
       WHERE o.kind = 'install'
         AND o.bound
         AND o.acted_version IS NOT NULL
         AND o.created_at >= ${since}::timestamptz
         AND ${eligible}
         -- A withdrawn advisory is never revived by evidence from before its withdrawal.
         AND (a.state IS DISTINCT FROM 'withdrawn' OR o.created_at > a.withdrawn_at)
    ),
    damaged AS (
      SELECT DISTINCT source, pk, v FROM ev WHERE outcome = 'missing' OR fault
    ),
    evk AS (
      SELECT ev.* FROM ev JOIN damaged d ON d.source = ev.source AND d.pk = ev.pk AND d.v = ev.v
    ),
    per_partner AS (
      SELECT source, pk, v, partner_id,
             count(DISTINCT device_id) FILTER (WHERE fault) AS failed,
             count(DISTINCT device_id) AS attempted
        FROM evk
       GROUP BY source, pk, v, partner_id
    ),
    per_key AS (
      SELECT source, pk, v,
             min(acted_version) AS version,
             count(DISTINCT partner_id) FILTER (WHERE outcome = 'missing') AS missing_partners,
             count(DISTINCT partner_id) FILTER (WHERE fault) AS failing_partners,
             count(DISTINCT device_id) FILTER (WHERE fault) AS failing_devices,
             max(created_at) FILTER (WHERE outcome = 'missing' OR fault) AS last_evidence_at,
             mode() WITHIN GROUP (ORDER BY failure_class) FILTER (WHERE fault) AS failure_class
        FROM evk
       GROUP BY source, pk, v
    )
    SELECT k.source, w.package_id, k.version, k.missing_partners, k.failing_partners, k.failing_devices,
           k.failure_class, k.last_evidence_at,
           (SELECT json_agg(json_build_object('failed', pp.failed, 'attempted', pp.attempted))
              FROM per_partner pp
             WHERE pp.source = k.source AND pp.pk = k.pk AND pp.v = k.v) AS partner_attempts
      FROM per_key k
      -- Public index only; its casing is the one stored.
      JOIN LATERAL (
        SELECT wi.package_id FROM winget_package_index wi
         WHERE lower(wi.package_id) = k.pk
         ORDER BY wi.package_id
         LIMIT 1
      ) w ON k.source = 'winget'
     ORDER BY k.source, k.pk, k.v
  `);
  return [...rows];
}

async function applyKey(
  e: EvidenceRow,
  severity: PatchAdvisorySeverity,
  now: Date,
  t: AdvisoryThresholds,
  autoActivate: boolean,
  out: AdvisoryAggregationResult,
): Promise<void> {
  const nowIso = now.toISOString();
  const freshExpiry = new Date(now.getTime() + t.advisoryDays * DAY_MS).toISOString();
  const failureClass = severity === 'fails_to_install' ? e.failure_class : null;
  const [existing] = [...await db.execute<ExistingRow>(sql`
    SELECT id, state, severity, expires_at, withdrawn_at
      FROM patch_advisories
     WHERE source = ${e.source} AND lower(package_id) = lower(${e.package_id}) AND lower(version) = lower(${e.version})
     FOR UPDATE
  `)];

  if (!existing) {
    const state: PatchAdvisoryState = autoActivate ? 'active' : 'candidate';
    const inserted = [...await db.execute<{ id: string }>(sql`
      INSERT INTO patch_advisories
        (origin, source, package_id, version, severity, failure_class, state, first_flagged_at, activated_at,
         expires_at, created_at, updated_at)
      VALUES ('instance', ${e.source}, ${e.package_id}, ${e.version}, ${severity}, ${failureClass}, ${state},
              ${nowIso}::timestamptz, ${autoActivate ? nowIso : null}::timestamptz, ${freshExpiry}::timestamptz,
              ${nowIso}::timestamptz, ${nowIso}::timestamptz)
      ON CONFLICT (source, lower(package_id), lower(version)) DO NOTHING
      RETURNING id
    `)];
    if (inserted.length > 0) {
      out.created += 1;
      if (autoActivate) out.activated += 1;
    }
    return;
  }

  // The evidence was read before this row was locked; an admin may have withdrawn it since. Only
  // evidence newer than the withdrawal can bring a withdrawn row back.
  if (existing.state === 'withdrawn'
    && (existing.withdrawn_at === null || toDate(e.last_evidence_at) <= toDate(existing.withdrawn_at))) {
    return;
  }

  if (existing.state === 'expired' || existing.state === 'withdrawn') {
    // Back as a new flag. After a withdrawal only a human activates it again. A publication
    // approval covered the previous cycle only (#14138): the new one needs its own.
    const activate = autoActivate && existing.state === 'expired' && existing.withdrawn_at === null;
    await db.execute(sql`
      UPDATE patch_advisories
         SET state = ${activate ? 'active' : 'candidate'},
             publish_state = 'none',
             severity = ${severity},
             failure_class = ${failureClass},
             first_flagged_at = ${nowIso}::timestamptz,
             activated_at = ${activate ? nowIso : null}::timestamptz,
             reviewed_by = NULL,
             expires_at = ${freshExpiry}::timestamptz,
             updated_at = ${nowIso}::timestamptz
       WHERE id = ${existing.id}::uuid
    `);
    out.created += 1;
    if (activate) out.activated += 1;
    return;
  }

  // candidate / active: renew on fresh evidence, never downgrade a live removes_app.
  const nextSeverity: PatchAdvisorySeverity = existing.severity === 'removes_app' ? 'removes_app' : severity;
  const evidenceExpiry = toDate(e.last_evidence_at).getTime() + t.advisoryDays * DAY_MS;
  const currentExpiry = toDate(existing.expires_at).getTime();
  const nextExpiry = Math.max(currentExpiry, evidenceExpiry);
  const activate = existing.state === 'candidate' && autoActivate && existing.withdrawn_at === null;
  const severityChanged = nextSeverity !== existing.severity;
  if (nextExpiry === currentExpiry && !activate && !severityChanged) return;

  await db.execute(sql`
    UPDATE patch_advisories
       SET severity = ${nextSeverity},
           failure_class = ${nextSeverity === 'fails_to_install' ? e.failure_class : null},
           expires_at = ${new Date(nextExpiry).toISOString()}::timestamptz,
           state = ${activate ? 'active' : existing.state},
           activated_at = CASE WHEN ${activate} THEN ${nowIso}::timestamptz ELSE activated_at END,
           updated_at = ${nowIso}::timestamptz
     WHERE id = ${existing.id}::uuid
  `);
  if (nextExpiry > currentExpiry) out.renewed += 1;
  if (activate) out.activated += 1;
}

/**
 * One aggregation run. Returns what changed. A concurrent run (another worker process) is skipped
 * rather than queued: the next tick sees the same evidence. Throws on failure, after rolling back.
 */
export async function runAdvisoryAggregation(
  now: Date = new Date(),
  opts: AdvisoryAggregationOptions = {},
): Promise<AdvisoryAggregationResult> {
  const read = opts.thresholds ? { thresholds: opts.thresholds, overrideValid: true } : readAdvisoryThresholds();
  const t = read.thresholds;
  // A broken threshold override must never widen enforcement: with it, nothing is activated
  // automatically (candidates are still recorded at the default thresholds).
  const autoActivate = (opts.autoActivate ?? advisoryAutoActivate()) && read.overrideValid;
  if (!read.overrideValid && (opts.autoActivate ?? advisoryAutoActivate())) {
    console.warn('[patchAdvisories] PATCH_ADVISORY_THRESHOLDS is invalid; automatic activation is off for this run');
  }
  return runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const out: AdvisoryAggregationResult = { created: 0, renewed: 0, activated: 0, expired: 0 };
    const [lock] = [...await db.execute<{ locked: boolean }>(sql`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${RUN_LOCK}, 0)) AS locked
    `)];
    if (!lock?.locked) {
      console.warn('[patchAdvisories] another aggregation run holds the lock; skipping this one');
      return out;
    }

    for (const e of await loadEvidence(now, t)) {
      const severity = decideAdvisory({
        missingPartners: Number(e.missing_partners),
        failingPartners: Number(e.failing_partners),
        failingDevices: Number(e.failing_devices),
        partnerAttempts: (e.partner_attempts ?? []).map((p) => ({ failed: Number(p.failed), attempted: Number(p.attempted) })),
      }, t);
      if (severity) await applyKey(e, severity, now, t, autoActivate, out);
    }

    const expired = [...await db.execute<{ id: string }>(sql`
      UPDATE patch_advisories
         SET state = 'expired', updated_at = ${now.toISOString()}::timestamptz
       WHERE state IN ('candidate', 'active')
         AND expires_at <= ${now.toISOString()}::timestamptz
      RETURNING id
    `)];
    out.expired = expired.length;

    if (opts.afterWrites) await opts.afterWrites({ ...out });
    return out;
  }, 'patchAdvisoryAggregation'));
}
