/**
 * Assessment autonomy (#12956): the one resolver for an assessment's level.
 *
 * How far Wisp may act on what an assessment finds is the MINIMUM of every
 * term that bears on it: the run's admitted level, the grant's live level and
 * the level its pinned revision allows, and the rollout term (W03b: while
 * `wispActingAvailable(orgId)` is false, nothing above `ask`). The result is
 * then clamped to the highest level that is built
 * (`ASSESSMENT_AUTONOMY_BUILT_LEVELS`). A person sets the level on the grant;
 * Wisp cannot raise its own, so no term here can lift the result above the
 * grantor's live choice.
 *
 * Every caller that needs an assessment's level goes through
 * `resolveAssessmentAutonomy`; never read a single term alone as the level.
 * The resolver stays about the LEVEL: the agent policy, promotion, history,
 * exposure and observation checks are terms of the eligibility function
 * (wave map C11), each with its own reason, never collapsed into a level here.
 * W05 adds its full-auto flag to `AssessmentAutonomyTerms` and the tie order.
 */
import { eq, sql } from 'drizzle-orm';
import {
  ASSESSMENT_AUTONOMY_BUILT_LEVELS,
  ASSESSMENT_AUTONOMY_RANK,
  ASSESSMENT_AUTONOMY_TERMS,
  toAssessmentAutonomyLevel,
  type AssessmentAutonomyLevel,
} from '@breeze/shared';
import { db } from '../../db';
import { wispGrants } from '../../db/schema/wisp';
import { inSystemContext, type GrantCeiling } from './grantAuthority';

export type AssessmentAutonomyTerm = (typeof ASSESSMENT_AUTONOMY_TERMS)[number];

export interface AssessmentAutonomyTerms {
  /** ceiling_snapshot.assessmentAutonomy of the run's pinned revision; null = absent = 'ask'. */
  revisionMax: AssessmentAutonomyLevel | null;
  /** wisp_grants.assessment_autonomy, read live. */
  live: AssessmentAutonomyLevel;
  /** the run's policy_snapshot.wispAssessmentAutonomy.level; null at admission itself. */
  admitted: AssessmentAutonomyLevel | null;
  /** canonicalPolicyKey of the proposal; null at admission. Unused until an operation term lands. */
  opKey: string | null;
  /**
   * W03b (#12956, D13): `wispActingAvailable(orgId)` for the org the run's grant
   * targets, read at call time. False → the `rollout_flag` term limits any level
   * above `ask` to `ask`. Required, so no caller can forget it.
   */
  actingAvailable: boolean;
}

export interface AssessmentAutonomyResolution {
  level: AssessmentAutonomyLevel;
  /** the term that set `level` below the grantor's live choice; null when nothing did. */
  limitedBy: AssessmentAutonomyTerm | null;
  /** stable machine code, ≤ 200 chars, e.g. 'grant_live:record_only', 'not_built:act_within_policy'. */
  reason: string;
}

/** A value outside the four levels (a corrupt snapshot or row) reads as the lowest, never higher. */
const asLevel = toAssessmentAutonomyLevel;

/** The highest level that is built (may be stored on a grant); anything above it is not built. */
const HIGHEST_BUILT: AssessmentAutonomyLevel = ASSESSMENT_AUTONOMY_BUILT_LEVELS.reduce<AssessmentAutonomyLevel>(
  (hi, level) => (ASSESSMENT_AUTONOMY_RANK[level] > ASSESSMENT_AUTONOMY_RANK[hi] ? level : hi),
  'record_only',
);

export function resolveAssessmentAutonomy(terms: AssessmentAutonomyTerms): AssessmentAutonomyResolution {
  const live = asLevel(terms.live);
  // Tie order: on equal rank the earliest term here is the one named:
  // admission, grant_live, grant_revision, agent_policy (none today),
  // rollout_flag, operation (none today), then the not_built clamp.
  const candidates: Array<{ term: AssessmentAutonomyTerm; value: AssessmentAutonomyLevel }> = [];
  if (terms.admitted !== null) candidates.push({ term: 'admission', value: asLevel(terms.admitted) });
  candidates.push({ term: 'grant_live', value: live });
  candidates.push({ term: 'grant_revision', value: terms.revisionMax === null ? 'ask' : asLevel(terms.revisionMax) });
  // Acting not available: nothing above `ask`. Anything but an explicit `true` is unavailable.
  if (terms.actingAvailable !== true) candidates.push({ term: 'rollout_flag', value: 'ask' });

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
  opts: {
    admitted: AssessmentAutonomyLevel | null;
    live?: AssessmentAutonomyLevel;
    opKey: string | null;
    /** `wispActingAvailable(<the org the run's grant targets>)`, read at call time. */
    actingAvailable: boolean;
  },
): AssessmentAutonomyTerms {
  return {
    revisionMax: ceiling.assessmentAutonomy.pinned,
    live: opts.live ?? ceiling.assessmentAutonomy.live,
    admitted: opts.admitted,
    opKey: opts.opKey,
    actingAvailable: opts.actingAvailable,
  };
}

/**
 * One-row read of the grant's live level under system context. A missing,
 * non-active or expired grant, or a value outside the four levels, reads as
 * 'record_only'. Expiry is judged by the database clock (`clock_timestamp()`,
 * in the read), never this process's clock.
 */
export async function readLiveAssessmentAutonomy(grantId: string): Promise<AssessmentAutonomyLevel> {
  const [grant] = await inSystemContext(() =>
    db
      .select({
        status: wispGrants.status,
        unexpired: sql<boolean>`(${wispGrants.expiresAt} > clock_timestamp())`,
        assessmentAutonomy: wispGrants.assessmentAutonomy,
      })
      .from(wispGrants)
      .where(eq(wispGrants.id, grantId))
      .limit(1),
  );
  if (!grant || grant.status !== 'active') return 'record_only';
  if (grant.unexpired !== true) return 'record_only';
  return asLevel(grant.assessmentAutonomy);
}
