// What a run's status, trigger and verdict are called, in the list and in its filters.
// Literal keys (not dynamic t()) so the keyUsage guard can verify every one.
import type { AgentRunVerdict, AiAgentRunStatus } from '@breeze/shared';

type T = (key: string) => string;

export function statusLabel(t: T, value: AiAgentRunStatus | (string & {})): string {
  switch (value) {
    case 'queued':
      return t('settings:aiAgentsPage.runs.statuses.queued');
    case 'running':
      return t('settings:aiAgentsPage.runs.statuses.running');
    case 'awaiting_approval':
      return t('settings:aiAgentsPage.runs.statuses.awaiting_approval');
    case 'completed':
      return t('settings:aiAgentsPage.runs.statuses.completed');
    case 'failed':
      return t('settings:aiAgentsPage.runs.statuses.failed');
    case 'cancelled':
      return t('settings:aiAgentsPage.runs.statuses.cancelled');
    case 'expired':
      return t('settings:aiAgentsPage.runs.statuses.expired');
    case 'skipped':
      return t('settings:aiAgentsPage.runs.statuses.skipped');
    case 'blocked':
      return t('settings:aiAgentsPage.runs.statuses.blocked');
    default:
      return value;
  }
}

export function triggerLabel(t: T, value: string): string {
  switch (value) {
    case 'alert':
      return t('settings:aiAgentsPage.runs.triggers.alert');
    case 'manual':
      return t('settings:aiAgentsPage.runs.triggers.manual');
    case 'schedule':
      return t('settings:aiAgentsPage.runs.triggers.schedule');
    case 'ticket':
      return t('settings:aiAgentsPage.runs.triggers.ticket');
    case 'anomaly':
      return t('settings:aiAgentsPage.runs.triggers.anomaly');
    default:
      return value;
  }
}

/** A verdict by its name; anything else is a run without one. */
export function verdictName(t: T, value: AgentRunVerdict | (string & {})): string {
  switch (value) {
    case 'remediated':
      return t('settings:aiAgentsPage.runs.verdicts.remediated');
    case 'needs_attention':
      return t('settings:aiAgentsPage.runs.verdicts.needs_attention');
    case 'partial':
      return t('settings:aiAgentsPage.runs.verdicts.partial');
    case 'no_action':
      return t('settings:aiAgentsPage.runs.verdicts.no_action');
    default:
      return t('settings:aiAgentsPage.runs.verdicts.none');
  }
}
