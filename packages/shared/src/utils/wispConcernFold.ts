/**
 * #11426 / #12946 — the one rule for which live concerns stand on their own.
 *
 * The rollup pass (apps/api services/wisp/concernRollup.ts) folds ≥ 3 live
 * device concerns of one org that share a pattern under one org-level parent
 * ("N devices: <pattern>"). The children stay live, so every surface that
 * counts or lists live concerns has to fold them under that parent, or one
 * problem counts N + 1 times. The brief and the rail's list use this rule; the
 * server's needs-you count mirrors it in SQL (`needsYouCountForCeiling` in
 * services/wisp/concerns.ts), pinned to it by wispNeedsYouCount.integration.test.ts.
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
 * The ids in `live` folded under an OPEN rollup parent of their own org. The
 * parent stands for them in the counts; they are listed under it. A snoozed
 * parent folds nothing, so its children count on their own (the brief counts
 * only open concerns, so there the snoozed parent counts nowhere; the
 * needs-you count counts open and snoozed, so there it counts as well).
 */
export function foldedUnderRollup(
  live: ReadonlyArray<Pick<Concern, 'id' | 'status' | 'orgId' | 'subject' | 'evidence' | 'childConcernIds'>>,
): Set<string> {
  const orgOf = new Map(live.map((c) => [c.id, c.orgId]));
  const folded = new Set<string>();
  for (const c of live) {
    if (c.status !== 'open' || !isConcernRollup(c)) continue;
    for (const id of c.childConcernIds) if (orgOf.get(id) === c.orgId) folded.add(id);
  }
  return folded;
}

/**
 * Wisp's own "what I can / cannot do in this org" note (#10386) at info
 * level. Listed with the concerns, never counted as something that needs you.
 */
export function isReadinessNote(c: { subject: ConcernSubject; severity: ConcernSeverity }): boolean {
  return c.subject.kind === 'readiness' && c.severity === 'info';
}

/** Nothing needs you: every severity zero. */
export function emptyNeedsYouCount(): WispNeedsYouCount {
  return {
    total: 0,
    bySeverity: Object.fromEntries(CONCERN_SEVERITIES.map((s) => [s, 0])) as WispNeedsYouCount['bySeverity'],
  };
}
