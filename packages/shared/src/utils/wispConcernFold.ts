/**
 * #11426 / #12946 — the one rule for which live concerns stand on their own.
 *
 * The rollup pass (apps/api services/wisp/concernRollup.ts) folds ≥ 3 live
 * device concerns of one org that share a pattern under one org-level parent
 * ("N devices: <pattern>"). The children stay live, so every surface that
 * counts or lists live concerns has to fold them under that parent, or one
 * problem counts N + 1 times. The brief, the rail's list and the server's
 * needs-you count all use this rule; the count's SQL mirror
 * (`needsYouCountForCeiling` in services/wisp/concerns.ts) is pinned to it by
 * an integration test.
 */
import { CONCERN_SEVERITIES, type Concern, type ConcernSeverity, type ConcernSubject, type WispNeedsYouCount } from '../types/wispConcerns';

/** `evidence.rollup` of a parent the rollup pass made. */
export const CONCERN_ROLLUP_KIND = 'device_pattern';

/** A parent the rollup pass made: an org-level `incident` with `evidence.rollup`. */
export function isConcernRollup(c: {
  orgId: string | null;
  subject: ConcernSubject;
  evidence: Record<string, unknown> | null | undefined;
}): boolean {
  return c.orgId !== null && c.subject.kind === 'incident' && c.evidence?.rollup === CONCERN_ROLLUP_KIND;
}

/**
 * The ids folded under an OPEN rollup parent in `live`. The parent stands for
 * them in every count; they are listed under it. A snoozed parent folds
 * nothing: it counts nowhere, so its children must count on their own.
 */
export function foldedUnderRollup(
  live: ReadonlyArray<Pick<Concern, 'status' | 'orgId' | 'subject' | 'evidence' | 'childConcernIds'>>,
): Set<string> {
  const folded = new Set<string>();
  for (const c of live) {
    if (c.status === 'open' && isConcernRollup(c)) for (const id of c.childConcernIds) folded.add(id);
  }
  return folded;
}

/**
 * Wisp's own "what I can / cannot do in this org" note (#10386) at info
 * level. Listed with the concerns, never counted as something that needs you.
 */
export function isReadinessNote(c: { subject: Pick<ConcernSubject, 'kind'>; severity: ConcernSeverity }): boolean {
  return c.subject.kind === 'readiness' && c.severity === 'info';
}

/** Nothing needs you: every severity zero. */
export function emptyNeedsYouCount(): WispNeedsYouCount {
  return {
    total: 0,
    bySeverity: Object.fromEntries(CONCERN_SEVERITIES.map((s) => [s, 0])) as WispNeedsYouCount['bySeverity'],
  };
}
