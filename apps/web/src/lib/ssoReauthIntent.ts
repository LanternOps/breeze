/**
 * #4055 — which card started the IdP re-verification round-trip.
 *
 * A passwordless (SSO-provisioned) account can start the same
 * `POST /sso/reauth/start` trip from several places on the profile page: the
 * TOTP setup card and the "Add a passkey" card, and (#4045) the recovery-code,
 * disable-MFA and delete-passkey actions. All of them leave the origin entirely
 * (`window.location.assign(<IdP url>)`), so every scrap of React state is gone
 * by the time the SSO callback redirects back to
 * `/settings/profile#ssoReauthGrant=<id>` — and that return URL is minted
 * server-side, so the client cannot hang anything off it.
 *
 * Hence sessionStorage rather than this repo's usual `window.location.hash`
 * convention for UI state: the hash convention covers in-page state on a URL we
 * control, and neither half of that holds here. Same shape, and the same
 * private-mode caveat, as `orgSwitch.ts`'s switch-toast stash — carry one small
 * fact across a full-page navigation, then consume it.
 *
 * Deliberately NOT round-tripped through the API: the re-auth state row is
 * security-relevant (epochs, sid, single-use grant), and a purely presentational
 * "which card do I go back to" preference has no business on it.
 */

/**
 * `totp` / `passkey`: the two ENROLLMENT cards (#4055) — the grant that comes
 * back is `enroll_first_factor` for an account with no factor yet, and
 * `sso_reauth_manage_factor` for one that already holds a factor (#7369: it
 * stands in for the password while the card still demands the existing-factor
 * step-up). The callback picks the purpose from the factor state, not from this
 * intent, which only decides where the user lands.
 * `recovery_codes` / `disable_mfa` / `delete_passkey` (#4045) and
 * `remove_totp` (#10650, removing the authenticator app on its own): the
 * factor-MANAGEMENT actions of an account that already holds a factor — the
 * grant that comes back is `sso_reauth_manage_factor` and stands in for the
 * password on that one action.
 * `approver_device` (#9007): the Approval-security "Register this browser"
 * form. The grant that comes back is the same `enroll_first_factor` /
 * `sso_reauth_manage_factor` one; the approver section exchanges it once at
 * `POST /authenticator/register-grant` for a `register_approver_device` grant.
 * `mfa_enrollment`: the MFA enrollment page (`/auth/mfa/setup`). The server
 * returns that trip to its own page, so this value only marks a stashed grant as
 * that page's; the profile page leaves it alone.
 */
export type SsoReauthIntent = 'totp' | 'passkey' | 'recovery_codes' | 'disable_mfa' | 'delete_passkey' | 'remove_totp' | 'approver_device' | 'mfa_enrollment';

/** The #4045 factor-management subset of {@link SsoReauthIntent}. */
export type SsoReauthManageIntent = Extract<SsoReauthIntent, 'recovery_codes' | 'disable_mfa' | 'delete_passkey' | 'remove_totp'>;

const INTENTS: readonly SsoReauthIntent[] = ['totp', 'passkey', 'recovery_codes', 'disable_mfa', 'delete_passkey', 'remove_totp', 'approver_device', 'mfa_enrollment'];

export const SSO_REAUTH_INTENT_KEY = 'breeze.ssoReauth.intent';

export function isSsoReauthIntent(value: unknown): value is SsoReauthIntent {
  return typeof value === 'string' && (INTENTS as readonly string[]).includes(value);
}

/** Record the originating card immediately before navigating to the IdP. */
export function stashSsoReauthIntent(intent: SsoReauthIntent): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(SSO_REAUTH_INTENT_KEY, intent);
  } catch {
    // Private mode / blocked storage / quota. The intent only decides which
    // card the user lands on; never fail the enrollment trip over it. The
    // reader's `null` fallback keeps the historical TOTP road.
  }
}

/**
 * Read and CONSUME the recorded intent.
 *
 * Consuming matters as much as reading: the grant is single-use, so a value
 * left behind would misroute the NEXT round-trip. An unrecognized value is
 * cleared too — otherwise a stale or foreign write sits there poisoning every
 * later read. `null` means "not recorded", and callers must treat that as the
 * pre-#4055 default (TOTP) so a storage-blocked browser behaves as it always
 * did rather than losing the QR screen.
 */
export function takeSsoReauthIntent(): SsoReauthIntent | null {
  if (typeof window === 'undefined') return null;
  try {
    const stored = window.sessionStorage.getItem(SSO_REAUTH_INTENT_KEY);
    if (stored !== null) window.sessionStorage.removeItem(SSO_REAUTH_INTENT_KEY);
    return isSsoReauthIntent(stored) ? stored : null;
  } catch {
    return null;
  }
}
