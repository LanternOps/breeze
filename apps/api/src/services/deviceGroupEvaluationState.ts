/**
 * When a device group's stored members were last brought in line with its
 * rule (#13184 contract C2), as the group routes answer it.
 */
import type { deviceGroups } from '../db/schema';
import { hasEvaluableRule } from './deviceGroupFilterShape';

export interface GroupEvaluation {
  state: 'pending' | 'partial' | 'current';
  evaluatedAt: string | null;
  failedOrgs: number;
  /**
   * When an evaluation of the group last failed, if none has succeeded since
   * (#13430). `state` and `evaluatedAt` still describe the last evaluation
   * that succeeded.
   */
  failedAt: string | null;
}

export type GroupEvaluationRow = Pick<typeof deviceGroups.$inferSelect,
  'orgId' | 'type' | 'filterConditions' | 'filterRevision' | 'evaluatedRevision' | 'evaluatedAt' | 'evaluationFailedOrgs'
  | 'evaluationFailedAt'>;

/**
 * A partner group reports its per-organization run (`partial` when some
 * organizations failed). An org group is `pending` while its evaluated
 * revision is behind its rule revision; a save evaluates it in the same
 * transaction, so only a group not yet stamped since this field existed, or
 * one whose queued evaluation has not run, reads `pending`. An org group with
 * no rule in effect (static, dynamic with no rule, or dynamic with a stored
 * value that is not a rule) has nothing to evaluate: `current`, with no
 * evaluated time and no failure.
 */
export function groupEvaluationState(group: GroupEvaluationRow): GroupEvaluation {
  if (group.orgId !== null && !hasEvaluableRule(group.type, group.filterConditions)) {
    return { state: 'current', evaluatedAt: null, failedOrgs: 0, failedAt: null };
  }
  const failedOrgs = group.orgId === null ? group.evaluationFailedOrgs : 0;
  return {
    state: group.evaluatedRevision < group.filterRevision ? 'pending' : failedOrgs > 0 ? 'partial' : 'current',
    evaluatedAt: group.evaluatedAt?.toISOString() ?? null,
    failedOrgs,
    failedAt: group.evaluationFailedAt?.toISOString() ?? null,
  };
}
