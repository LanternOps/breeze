/**
 * Why a run failed or was blocked, in words, from `ai_agent_runs.error_code`.
 * Literal keys, so the keyUsage guard can check each one. A code this list
 * does not know is shown as it is: the page never hides that there is a reason.
 */
export function runFailureReason(
  t: (key: string, options?: Record<string, unknown>) => string,
  code: string | null,
): string {
  if (!code) return t('aiAgentsRuns.detail.failure.notRecorded');
  switch (code) {
    case 'wall_clock_exceeded':
      return t('aiAgentsRuns.detail.failure.wallClock');
    case 'budget_exceeded':
      return t('aiAgentsRuns.detail.failure.budget');
    case 'org_budget_exceeded':
      return t('aiAgentsRuns.detail.failure.orgBudget');
    case 'max_turns_exceeded':
      return t('aiAgentsRuns.detail.failure.maxTurns');
    case 'llm_unavailable':
    case 'model_unavailable':
      return t('aiAgentsRuns.detail.failure.modelUnavailable');
    case 'model_refused':
      return t('aiAgentsRuns.detail.failure.modelRefused');
    case 'tool_profile_underpowered':
      return t('aiAgentsRuns.detail.failure.modelUnderpowered');
    case 'sdk_error':
      return t('aiAgentsRuns.detail.failure.modelError');
    case 'sdk_output_error':
      return t('aiAgentsRuns.detail.failure.badOutput');
    case 'stalled':
      return t('aiAgentsRuns.detail.failure.stalled');
    case 'enqueue_failed':
      return t('aiAgentsRuns.detail.failure.notStarted');
    case 'grant_inactive':
      return t('aiAgentsRuns.detail.failure.grantInactive');
    case 'ownership_mismatch':
      return t('aiAgentsRuns.detail.failure.ownership');
    case 'design_evidence_unavailable':
    case 'patch_evidence_unavailable':
    case 'research_device_unavailable':
      return t('aiAgentsRuns.detail.failure.evidence');
    case 'run_failed':
      return t('aiAgentsRuns.detail.failure.unexpected');
    default:
      return t('aiAgentsRuns.detail.failure.other', { code });
  }
}
