import type { TFunction } from 'i18next';
import type { DeployKeyIneligibleReason } from '../../../lib/deployKeyResource';

const INELIGIBLE_REASONS: readonly DeployKeyIneligibleReason[] = [
  'platform_disabled',
  'partner_not_trusted',
  'enrollment_switch_off',
  'payment_method_missing',
  'billing_status_contradicts_payment',
];

/** Why a deploy key cannot be issued now, in the user's language. */
export function deployKeyIneligibleMessage(t: TFunction, reason: DeployKeyIneligibleReason | string | null | undefined): string {
  switch (reason) {
    case 'platform_disabled': return t('devices:deployKeys.ineligible.platformDisabled');
    case 'partner_not_trusted': return t('devices:deployKeys.ineligible.partnerNotTrusted');
    case 'enrollment_switch_off': return t('devices:deployKeys.ineligible.enrollmentSwitchOff');
    case 'payment_method_missing': return t('devices:deployKeys.ineligible.paymentMethodMissing');
    case 'billing_status_contradicts_payment': return t('devices:deployKeys.ineligible.billingStatus');
    default: return t('devices:deployKeys.ineligible.unknown');
  }
}

export function isDeployKeyIneligibleReason(value: unknown): value is DeployKeyIneligibleReason {
  return typeof value === 'string' && (INELIGIBLE_REASONS as readonly string[]).includes(value);
}

/**
 * The known refusals of the deploy-key and switch routes, for runAction's
 * `friendly`. Undefined leaves the server's message.
 */
export function deployKeyRefusalMessage(t: TFunction, code: string, body?: unknown): string | undefined {
  switch (code) {
    case 'DEPLOY_KEY_NOT_ELIGIBLE': {
      const reason = body && typeof body === 'object' ? (body as { reason?: unknown }).reason : undefined;
      return deployKeyIneligibleMessage(t, isDeployKeyIneligibleReason(reason) ? reason : null);
    }
    case 'ACTIVE_KEY_LIMIT_REACHED': return t('devices:deployKeys.errors.activeKeyLimit');
    case 'PARTNER_ACTIVE_KEY_LIMIT_REACHED': return t('devices:deployKeys.errors.partnerActiveKeyLimit');
    case 'DEPLOY_KEY_REVOKED': return t('devices:deployKeys.errors.keyRevoked');
    case 'DEPLOY_KEY_NOT_FOUND': return t('devices:deployKeys.errors.keyNotFound');
    case 'PRE_ASSIGNMENT_PLATFORM_DISABLED': return t('devices:deployKeys.errors.platformDisabled');
    case 'STEP_UP_REQUIRED': return t('devices:deployKeys.stepUp.intro');
    case 'MFA_REQUIRED': return t('devices:unassignedDevices.mfaRequired.action');
    default: return undefined;
  }
}
