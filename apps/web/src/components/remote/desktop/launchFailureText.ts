import type { TFunction } from 'i18next';
import type { LaunchOutcome } from '@/lib/remoteDesktop/launchTransaction';

export type LaunchFailure = Extract<LaunchOutcome, { kind: 'failed' }>;

/** The codes this page has words for. Any other gives the general text. */
function textForCode(t: TFunction<'remote'>, code: string): string {
  switch (code) {
    case 'REMOTE_ACCESS_PERMISSION_REQUIRED': return t('browserDesktop.failed.permission');
    case 'REMOTE_ACCESS_POLICY_DENIED': return t('browserDesktop.failed.policy');
    case 'ACCESS_DENIED':
    case 'NOT_FOUND': return t('browserDesktop.failed.noAccess');
    case 'DEVICE_PENDING_ASSIGNMENT': return t('browserDesktop.failed.unassigned');
    case 'MFA_REQUIRED': return t('browserDesktop.failed.mfa');
    case 'agent_upgrade_required': return t('browserDesktop.failed.agentUpdate');
    case 'lease_unavailable': return t('browserDesktop.failed.server');
    default: return t('browserDesktop.failed.general');
  }
}

/** What went wrong and what the person can do. Never the server's own words. */
export function launchFailureText(t: TFunction<'remote'>, { step, reason, status, code }: LaunchFailure): string {
  if (reason === 'unreachable') return t('browserDesktop.failed.tooLate');
  if (code) return textForCode(t, code);
  // Creating a session answers 400 for a device that is not online, without a code.
  if (step === 'create' && status === 400) return t('browserDesktop.failed.offline');
  if (status === 403) return t('browserDesktop.failed.refused');
  if (status === 429) return t('browserDesktop.failed.tooMany');
  if (status !== undefined && status >= 500) return t('browserDesktop.failed.server');
  return t('browserDesktop.failed.general');
}
