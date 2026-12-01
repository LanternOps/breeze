/**
 * Assessment autonomy (#12956): the one resolver for an assessment's level.
 *
 * How far Wisp may act on what an assessment finds is the MINIMUM of every
 * term that bears on it: the run's admitted level, the grant's live level and
 * the level its pinned revision allows. The result is then clamped to the
 * highest level that is built (`ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS`). A
 * person sets the level on the grant; Wisp cannot raise its own, so no term
 * here can lift the result above the grantor's live choice.
 *
 * Every caller that needs an assessment's level goes through
 * `resolveAssessmentAutonomy`; never read a single term alone as the level.
 * Later waves add terms (agent policy, rollout flags, the operation's own
 * standing) to `AssessmentAutonomyTerms` and to the tie order below.
 */
import { eq } from 'drizzle-orm';
import {
  ASSESSMENT_AUTONOMY_LEVELS,
  ASSESSMENT_AUTONOMY_RANK,
  ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS,
  type AssessmentAutonomyLevel,
} from '@breeze/shared';
import { db } from '../../db';
import { wispGrants } from '../../db/schema/wisp';
import { inSystemContext, type GrantCeiling } from './grantAuthority';

export type AssessmentAutonomyTerm =
  | 'agent_policy' | 'grant_revision' | 'grant_live' | 'admission'
  | 'operation' | 'rollout_flag' | 'not_built';

export interface AssessmentAutonomyTerms {
  /** ceiling_snapshot.assessmentAutonomy of the run's pinned revision; null = absent = 'ask'. */
  revisionMax: AssessmentAutonomyLevel | null;
  /** wisp_grants.assessment_autonomy, read live. */
  live: AssessmentAutonomyLevel;
  /** the run's policy_snapshot.wispAssessmentAutonomy.level; null at admission itself. */
  admitted: AssessmentAutonomyLevel | null;
  /** canonicalPolicyKey of the proposal; null at admission. */
  opKey: string | null;
}

export interface AssessmentAutonomyResolution {
  level: AssessmentAutonomyLevel;
  /** the term that set `level` below the grantor's live choice; null when nothing did. */
  limitedBy: AssessmentAutonomyTerm | null;
  /** stable machine code, ≤ 200 chars, e.g. 'grant_live:record_only', 'not_built:act_within_policy'. */
  reason: string;
}

const LEVEL_SET: ReadonlySet<string> = new Set(ASSESSMENT_AUTONOMY_LEVELS);

/** A value outside the four levels (a corrupt snapshot or row) reads as the lowest, never higher. */
function asLevel(value: unknown): AssessmentAutonomyLevel {
  return typeof value === 'string' && LEVEL_SET.has(value) ? (value as AssessmentAutonomyLevel) : 'record_only';
}

/** The highest level a person may choose today; anything above it is not built. */
const HIGHEST_BUILT: AssessmentAutonomyLevel = ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS.reduce<AssessmentAutonomyLevel>(
  (hi, level) => (ASSESSMENT_AUTONOMY_RANK[level] > ASSESSMENT_AUTONOMY_RANK[hi] ? level : hi),
  'record_only',
);

export function resolveAssessmentAutonomy(terms: AssessmentAutonomyTerms): AssessmentAutonomyResolution {
  const live = asLevel(terms.live);
  // Tie order: on equal rank the earliest term here is the one named.
  const candidates: Array<{ term: AssessmentAutonomyTerm; value: AssessmentAutonomyLevel }> = [];
  if (terms.admitted !== null) candidates.push({ term: 'admission', value: asLevel(terms.admitted) });
  candidates.push({ term: 'grant_live', value: live });
  candidates.push({ term: 'grant_revision', value: terms.revisionMax === null ? 'ask' : asLevel(terms.revisionMax) });

  let winner = candidates[0]!;
  for (const c of candidates) {
    if (ASSESSMENT_AUTONOMY_RANK[c.value] < ASSESSMENT_AUTONOMY_RANK[winner.value]) winner = c;
  }

  // Clamp to what is built; the reason names the level that was asked for.
  let level = winner.value;
  let term = winner.term;
  if (ASSESSMENT_AUTONOMY_RANK[level] > ASSESSMENT_AUTONOMY_RANK[HIGHEST_BUILT]) {
    level = HIGHEST_BUILT;
    term = 'not_built';
  }

  const limitedBy = level === live ? null : term;
  return { level, limitedBy, reason: limitedBy === null ? `grant_live:${level}` : `${limitedBy}:${winner.value}` };
}

/**
 * The terms for one resolution from a resolved grant ceiling. `live` replaces
 * the ceiling's live level with a fresher read (the finalizer re-reads it
 * before each proposal).
 */
export function termsFromCeiling(
  ceiling: Pick<GrantCeiling, 'assessmentAutonomy'>,
  opts: { admitted: AssessmentAutonomyLevel | null; live?: AssessmentAutonomyLevel; opKey: string | null },
): AssessmentAutonomyTerms {
  return {
    revisionMax: ceiling.assessmentAutonomy.pinned,
    live: opts.live ?? ceiling.assessmentAutonomy.live,
    admitted: opts.admitted,
    opKey: opts.opKey,
  };
}

/**
 * One-row read of the grant's live level under system context. A missing,
 * non-active or expired grant, or a value outside the four levels, reads as
 * 'record_only'.
 */
export async function readLiveAssessmentAutonomy(grantId: string): Promise<AssessmentAutonomyLevel> {
  const [grant] = await inSystemContext(() =>
    db
      .select({
        status: wispGrants.status,
        expiresAt: wispGrants.expiresAt,
        assessmentAutonomy: wispGrants.assessmentAutonomy,
      })
      .from(wispGrants)
      .where(eq(wispGrants.id, grantId))
      .limit(1),
  );
  if (!grant || grant.status !== 'active') return 'record_only';
  if (!(grant.expiresAt instanceof Date) || grant.expiresAt.getTime() <= Date.now()) return 'record_only';
  return asLevel(grant.assessmentAutonomy);
}
