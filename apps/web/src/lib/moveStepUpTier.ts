import type { ReauthTier } from '../components/settings/StepUpPrompt';
import { apiGetMfaEnrollmentOptions, fetchWithAuth } from '../stores/auth';
import { discoverReauthTier, ReauthDiscoveryError } from './reauthTier';

/** `ReauthTier`, with a text-message code for an account that has nothing stronger. */
export type MoveStepUpTier = ReauthTier | 'sms';

/**
 * The factor the two move dialogs (`device_move_org`, `user_move_org`) confirm
 * with. A text-message code comes last, and only where the server would send
 * and accept one: SMS is the account's method, its phone is verified, and the
 * policy allows SMS. Not part of `discoverReauthTier`, whose other callers have
 * no way to send a code.
 */
export async function discoverMoveStepUpTier(): Promise<MoveStepUpTier> {
  const tier = await discoverReauthTier();
  if (tier !== 'password') return tier;
  const [userResponse, mfa] = await Promise.all([fetchWithAuth('/users/me'), apiGetMfaEnrollmentOptions()]);
  if (!userResponse.ok || !mfa.success) throw new ReauthDiscoveryError(false);
  const user = await userResponse.json() as { mfaEnabled?: boolean | null; mfaMethod?: string | null } | null;
  const usable = user?.mfaEnabled === true && user.mfaMethod === 'sms'
    && mfa.options.phoneConfigured && mfa.options.allowedMethods.sms;
  return usable ? 'sms' : 'password';
}
