/**
 * The return leg of `POST /sso/reauth/start`: the SSO callback comes back to the
 * page the trip started from with `#ssoReauthGrant=<id>` or
 * `?ssoReauthError=<code>`. Shared by the profile page and the MFA enrollment
 * page.
 */
import { replaceUrl } from './replaceUrl';

// NAMESPACED, matching ConnectSsoCard's `ssoLinkError`. A bare `error` param is
// a name every other feature on these pages could reasonably claim, and this
// handler would show SSO copy for any of them.
const SSO_REAUTH_ERROR_PARAM = 'ssoReauthError';

// Typed reason codes the callback redirects back with. Anything not listed
// falls back to the generic copy — the server is free to add codes without this
// going silent.
const SSO_REAUTH_ERROR_KEYS: Record<string, string> = {
  // The IdP answered without honouring prompt=login / max_age=0, so nothing was
  // actually re-verified. This is the one an admin can fix, so it says so.
  reauth_not_fresh: 'settings:profilePage.ssoReauthNotFresh',
  identity_mismatch: 'settings:profilePage.ssoReauthIdentityMismatch',
  session_invalid: 'settings:profilePage.ssoReauthSessionInvalid',
  password_set: 'settings:profilePage.ssoReauthPasswordSet',
  reauth_unavailable: 'settings:profilePage.ssoReauthUnavailable',
  // Reached when the provider is disabled, or its config_version is bumped by
  // an admin edit mid-flight.
  provider_inactive: 'settings:profilePage.ssoReauthProviderInactive',
  config_changed: 'settings:profilePage.ssoReauthConfigChanged',
  email_unverified: 'settings:profilePage.ssoReauthEmailUnverified',
  // #8862: the IdP's id_token failed verification (signature/issuer/expiry).
  // The API logs the token's timing claims, so the copy points there.
  idp_verify_failed: 'settings:profilePage.ssoReauthIdpVerifyFailed',
  // The provider itself answered with an error, a cancelled prompt included.
  provider_refused: 'settings:profilePage.ssoReauthProviderRefused',
  reauth_expired: 'settings:profilePage.ssoReauthTimedOut',
  reauth_failed: 'settings:profilePage.ssoReauthNoAnswer',
  domain_not_allowed: 'settings:profilePage.ssoReauthDomainNotAllowed',
};

/** The i18n key of the message for a callback code. */
export function ssoReauthErrorKey(code: string): string {
  return Object.hasOwn(SSO_REAUTH_ERROR_KEYS, code)
    ? SSO_REAUTH_ERROR_KEYS[code]!
    : 'settings:profilePage.ssoReauthFailed';
}

/** Reads and CONSUMES `?ssoReauthError=<code>` from the query string.
 *
 *  Stripping is not cosmetic: `showToast` has no dedupe by design, so a handler
 *  that leaves the param in place re-toasts on every reload and on every shared
 *  link — and, because react-i18next swaps `t`'s identity once its resources
 *  finish loading, fires TWICE on a single page load. Consuming the param makes
 *  the effect idempotent regardless of how often it runs. Same pattern as
 *  M365MailboxCard's `ticketMailbox`. The fragment and every other query param
 *  are preserved — only ours is removed. */
export function takeSsoReauthErrorFromQuery(): string | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const code = params.get(SSO_REAUTH_ERROR_PARAM);
  if (!code) return null;
  params.delete(SSO_REAUTH_ERROR_PARAM);
  const qs = params.toString();
  replaceUrl(`${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`);
  return code;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Reads and CONSUMES the `#ssoReauthGrant=<id>` fragment the SSO callback
 *  redirects back with. The grant is single-use, so the fragment is stripped in
 *  the same tick it is read: leaving it in the address bar invites a confusing
 *  second attempt against a proof that has already been spent (a reload would
 *  replay it and fail). The query string is preserved — only the fragment is
 *  ours to clear. */
export function takeSsoReauthGrantFromHash(): string | null {
  if (typeof window === 'undefined') return null;
  const match = /^#ssoReauthGrant=(.+)$/.exec(window.location.hash);
  if (!match) return null;
  let grantId: string | null;
  try {
    grantId = decodeURIComponent(match[1]!);
  } catch {
    grantId = null;
  }
  replaceUrl(`${window.location.pathname}${window.location.search}`);
  // A hand-edited or mangled fragment is not a grant: the server would 400 it
  // ("Invalid UUID") and the user would see that raw. Ignore it.
  return grantId && UUID_RE.test(grantId) ? grantId : null;
}
