import type { TFunction } from 'i18next';
import type { LaunchOutcome } from '@/lib/remoteDesktop/launchTransaction';

export type LaunchFailure = Extract<LaunchOutcome, { kind: 'failed' }>;

// Keys carry their namespace: this file has no useTranslation for the key check to read it from.

/** The codes this page has words for. Any other gives the general text. */
function textForCode(t: TFunction<'remote'>, code: string): string {
  switch (code) {
    case 'REMOTE_ACCESS_PERMISSION_REQUIRED': return t('remote:browserDesktop.failed.permission');
    case 'REMOTE_ACCESS_POLICY_DENIED': return t('remote:browserDesktop.failed.policy');
    case 'ACCESS_DENIED':
    case 'NOT_FOUND': return t('remote:browserDesktop.failed.noAccess');
    case 'DEVICE_PENDING_ASSIGNMENT': return t('remote:browserDesktop.failed.unassigned');
    case 'MFA_REQUIRED': return t('remote:browserDesktop.failed.mfa');
    case 'agent_upgrade_required': return t('remote:browserDesktop.failed.agentUpdate');
    case 'lease_unavailable': return t('remote:browserDesktop.failed.server');
    default: return t('remote:browserDesktop.failed.general');
  }
}

/** What went wrong and what the person can do. Never the server's own words. */
export function launchFailureText(t: TFunction<'remote'>, { step, reason, status, code }: LaunchFailure): string {
  if (reason === 'unreachable') return t('remote:browserDesktop.failed.tooLate');
  if (code) return textForCode(t, code);
  // Creating a session answers 400, without a code, for a device in any status but online.
  if (step === 'create' && status === 400) return t('remote:browserDesktop.failed.deviceStatus');
  if (status === 403) return t('remote:browserDesktop.failed.refused');
  if (status === 429) return t('remote:browserDesktop.failed.tooMany');
  if (status !== undefined && status >= 500) return t('remote:browserDesktop.failed.server');
  return t('remote:browserDesktop.failed.general');
}
