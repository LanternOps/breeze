import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

/** Why a stored result says nothing about the device; `reason` is null when the scan gave none. */
export type CisScanFailure = { kind: 'failed' | 'nothing_evaluated'; reason: string | null };

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

/**
 * The failure of a scan, from its stored row; null for a scan that measured
 * the device. A command that did not complete and an output that could not be
 * read are stored as one failed check with score 0, and a scan that evaluated
 * no check with score 100: neither is a score of the device.
 */
export function cisScanFailure(row: {
  totalChecks?: number | null;
  summary?: unknown;
}): CisScanFailure | null {
  const summary = (row.summary && typeof row.summary === 'object' ? row.summary : {}) as Record<string, unknown>;
  const parseError = text(summary.parseError);
  const commandStatus = text(summary.commandStatus);
  if (parseError || (commandStatus !== null && commandStatus !== 'completed')) {
    return { kind: 'failed', reason: text(summary.error) ?? text(summary.stderr) ?? parseError };
  }
  const total = row.totalChecks;
  if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) {
    return { kind: 'nothing_evaluated', reason: null };
  }
  return null;
}

/** `cisScanFailure(...) === null` in SQL. */
export function cisMeasuredSql(row: { totalChecks: SQLWrapper; summary: SQLWrapper }): SQL<boolean> {
  return sql<boolean>`(${row.totalChecks} > 0
    and coalesce(nullif(btrim(${row.summary} ->> 'commandStatus'), ''), 'completed') = 'completed'
    and coalesce(btrim(${row.summary} ->> 'parseError'), '') = '')`;
}

/**
 * The single definition of "average CIS score" (#9606). Both the CIS Hardening
 * page summary and the posture report's hardening aggregate average the stored
 * per-device `cis_baseline_results.score` of each device's latest result and
 * round once at the end — never an average of already-rounded percentages.
 * Returns null when there is nothing to average: no results means no score (the
 * page says nothing was scanned yet, the report shows "not assessed").
 */
export function averageCisScore(scores: readonly number[]): number | null {
  if (scores.length === 0) return null;
  return Math.round(scores.reduce((sum, s) => sum + s, 0) / scores.length);
}

/**
 * One device's CIS score from its latest result row. Prefers the stored numeric
 * `score`; when that is missing/non-finite it is derived from
 * `passedChecks / totalChecks` (rounded once). Returns null — "not assessed" —
 * when the scan failed or evaluated no check (see `cisScanFailure`). Never
 * returns NaN.
 */
export function cisDeviceScore(row: {
  score?: number | null;
  passedChecks?: number | null;
  totalChecks?: number | null;
  summary?: unknown;
}): number | null {
  if (cisScanFailure(row)) return null;
  const total = row.totalChecks as number;
  if (typeof row.score === 'number' && Number.isFinite(row.score)) return row.score;
  const passed = row.passedChecks;
  if (typeof passed !== 'number' || !Number.isFinite(passed)) return null;
  return Math.round((passed / total) * 100);
}
