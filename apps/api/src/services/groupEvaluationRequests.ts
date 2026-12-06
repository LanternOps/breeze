/**
 * One entry point for callers that hold a group of either owner kind (#13184
 * contract C3): a partner-owned group goes to the per-organization partner
 * queue after commit, an org-owned group to the org-group evaluation queue.
 */
import { requestPartnerGroupEvaluationAfterCommit } from '../jobs/partnerGroupEvaluationJobs';
import { requestOrgGroupEvaluation, type OrgGroupEvaluationReason } from '../jobs/orgGroupEvaluationJobs';

export async function requestGroupEvaluation(
  group: { id: string; orgId: string | null },
  reason: OrgGroupEvaluationReason,
): Promise<void> {
  if (group.orgId === null) {
    requestPartnerGroupEvaluationAfterCommit(group.id, reason);
    return;
  }
  await requestOrgGroupEvaluation(group.id, reason);
}
