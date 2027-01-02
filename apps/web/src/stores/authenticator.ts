import {
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { fetchWithAuth } from './auth';
import { i18n } from '../lib/i18n';
import { mintStepUpGrant, StepUpMintError } from '../lib/mfaStepUp';
import type { ApprovalBatchScope, AssertionProof } from '@breeze/shared';

/**
 * Browser-approver (Breeze Authenticator Phase 2) client helpers.
 *
 * Mirror the proven 3-step `apiVerifyPasskeyMFA` pattern in `stores/auth.ts`:
 * fetch options/challenge → run the WebAuthn ceremony via `@simplewebauthn/browser`
 * → POST the resulting attestation/assertion. All requests go through the app's
 * `fetchWithAuth` (bearer + org-id injection + token refresh).
 *
 * These are typed service-layer functions; the components that call them
 * (ProfilePage section, PamRespondModal, approvals) wrap the mutations in
 * `runAction` so success/failure surfaces to the user.
 */

export interface ApproverDevice {
  id: string;
  label: string | null;
  kind: string;
  isPlatformBound: boolean;
  /**
   * WHY this key counts as platform-bound (#1374). The boolean above is NOT the
   * L4 gate on its own — `L4_TRUSTED_PLATFORM_BOUND_BASES` on the server is —
   * so any UI that describes a device's assurance must read this, not
   * `isPlatformBound`. `webauthn_backup_flags` in particular means
   * `singleDevice && !backedUp`, i.e. backup-eligibility flags rather than a
   * hardware attestation.
   *
   * Optional so a client running against an API from before #1374 W02 still
   * type-checks. The honest attested/unattested badge that consumes it is W07.
   */
  platformBoundBasis?:
    | 'unattested'
    | 'legacy_unattested'
    | 'webauthn_backup_flags'
    | 'ios_keychain_rsa_app_attest'
    | 'ios_se_p256_app_attest'
    | 'android_tee_key_attestation'
    | 'android_strongbox_key_attestation';
  createdAt: string;
  lastUsedAt: string | null;
  // The list endpoint already filters to active devices server-side, so the DTO
  // omits this; kept optional for callers that defensively filter.
  disabledAt?: string | null;
}

export type RegisterReauth =
  | { method: 'passkey' }
  | { method: 'totp'; code: string }
  | { method: 'password'; password: string }
  // #9007: a passwordless account's SSO re-auth grant, exchanged once at
  // register-grant for a `register_approver_device` grant.
  | { method: 'sso'; ssoReauthGrantId: string };

class RegisterStepError extends Error {
  status?: number;
  /**
   * #4470: the API's stable machine code for a rejected proof
   * (`mfa_proof_invalid`, `invalid_credentials`, ...). Carried through so the
   * UI can branch on it instead of string-matching the human message, which
   * was the only discriminator available while every rejection was a 401.
   */
  code?: string;
  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function jsonOrThrow(response: Response, fallback: string): Promise<any> {
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new RegisterStepError(
      data?.error ?? fallback,
      response.status,
      typeof data?.code === 'string' ? data.code : undefined,
    );
  }
  // A 2xx with an unparseable body (empty body, truncated proxy response) must
  // not silently resolve to `null` — every caller immediately reads a field
  // off the result (e.g. `data.registerGrantId`), which would throw a raw
  // TypeError deep in the ceremony instead of surfacing a clean, catchable
  // RegisterStepError the UI can map to a toast.
  try {
    return await response.json();
  } catch {
    throw new RegisterStepError(i18n.t('auth:authenticator.errors.unexpectedResponse'));
  }
}

/**
 * Mint a single-use register_approver_device grant with whichever re-auth
 * factor the caller proved (#2707 — spec: strongest available factor;
 * register-grant 403s `stronger_factor_required` if TOTP/passkey exist).
 */
async function mintRegisterGrant(reauth: RegisterReauth): Promise<string> {
  if (reauth.method === 'password' || reauth.method === 'sso') {
    // POST /authenticator/register-grant takes exactly one proof: the current
    // password, or (#9007, passwordless accounts) the SSO re-auth grant. A
    // rejected proof answers 400 with a stable `code` (`invalid_credentials`,
    // `enrollment_grant_expired`) or the bare `enrollment_proof_required`
    // token; 401 means only that the bearer is dead.
    const body = reauth.method === 'password'
      ? { currentPassword: reauth.password }
      : { ssoReauthGrantId: reauth.ssoReauthGrantId };
    // #9007: no `skipUnauthorizedRetry` any more (the #4470 move
    // `apiEnableTotpMfa` made). It dates from #2707, when this route answered
    // a wrong password with 401 and a replay would just resubmit it. A 401 is
    // now only the auth middleware refusing the bearer, before the body is
    // read, so refreshing and replaying is safe on both roads, and it keeps a
    // still-valid single-use SSO grant from costing a fresh IdP round-trip.
    const data = await jsonOrThrow(
      await fetchWithAuth('/authenticator/register-grant', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
      i18n.t('auth:authenticator.errors.verificationFailed')
    );
    if (!data?.registerGrantId) throw new RegisterStepError(i18n.t('auth:authenticator.errors.verificationFailed'));
    return data.registerGrantId;
  }

  // TOTP/passkey both mint through /auth/mfa/step-up, which is now shared with
  // the device-maintenance dialog (RMM-QA-176 D10) — one ceremony preserving
  // #4470 proof-error codes and token-refresh behavior. The endpoint names it
  // stepUpGrantId; the register routes take it as registerGrantId — same
  // value, different field name.
  try {
    return await mintStepUpGrant({ operation: 'register_approver_device', reauth });
  } catch (err) {
    // The store's callers branch on RegisterStepError (and read `.status` /
    // `.code` to map 400/401/403/429), so keep that contract across the
    // delegation.
    throw new RegisterStepError(
      err instanceof Error ? err.message : i18n.t('auth:authenticator.errors.verificationFailed'),
      err instanceof StepUpMintError ? err.status : undefined,
      err instanceof StepUpMintError ? err.responseCode : undefined,
    );
  }
}

export interface RegisterApproverDeviceHooks {
  /**
   * #9007: the re-auth proof has been spent and a register grant minted. For
   * the SSO road this is the moment the single-use SSO grant is consumed
   * server-side, so the caller stops advertising it. It fires before the
   * WebAuthn ceremony, so a dismissed Touch ID / Hello prompt still counts.
   */
  onRegisterGrantMinted?: () => void;
}

/**
 * Register the current browser/platform authenticator as an approver device.
 * re-auth mint → options (validates the grant) → Windows Hello / Touch ID
 * registration ceremony → verify (consumes the grant).
 */
export async function registerApproverDevice(
  label: string,
  reauth: RegisterReauth,
  hooks: RegisterApproverDeviceHooks = {},
): Promise<void> {
  const registerGrantId = await mintRegisterGrant(reauth);
  hooks.onRegisterGrantMinted?.();

  const optionsData = await jsonOrThrow(
    await fetchWithAuth('/authenticator/devices/webauthn/options', {
      method: 'POST',
      body: JSON.stringify({ registerGrantId }),
    }),
    i18n.t('auth:authenticator.errors.registrationStart')
  );
  const optionsJSON: PublicKeyCredentialCreationOptionsJSON =
    optionsData.options ?? optionsData.optionsJSON ?? optionsData;

  const response = await startRegistration({ optionsJSON });

  await jsonOrThrow(
    await fetchWithAuth('/authenticator/devices/webauthn/verify', {
      method: 'POST',
      body: JSON.stringify({ registerGrantId, label, response }),
    }),
    i18n.t('auth:authenticator.errors.registrationFailed')
  );
}

/** List the caller's active approver devices. */
export async function listApproverDevices(): Promise<ApproverDevice[]> {
  const response = await fetchWithAuth('/me/approver-devices');
  // Throw on a server error so the caller shows its retry/error state rather
  // than rendering an empty list (fetchWithAuth doesn't throw on non-2xx).
  if (!response.ok) throw new Error(i18n.t('auth:authenticator.errors.devicesLoad'));
  // The route returns `{ devices: [...] }` (GET /me/approver-devices). Unwrap
  // it; tolerate a bare array for forward-compat.
  const data = await response.json();
  return Array.isArray(data) ? data : (data?.devices ?? []);
}

/** Revoke (disable) one of the caller's approver devices. */
export async function revokeApproverDevice(id: string): Promise<Response> {
  return fetchWithAuth(`/me/approver-devices/${id}/revoke`, { method: 'POST' });
}

/** Rename one of the caller's approver devices. */
export async function renameApproverDevice(id: string, label: string): Promise<Response> {
  return fetchWithAuth(`/me/approver-devices/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ label }),
  });
}

/**
 * A challenge the server REFUSED, carrying the machine token it answered with
 * (`batch_not_homogeneous`, `step_up_required`, …) alongside the status.
 *
 * The batch challenge route re-validates the whole set before minting anything,
 * so the 422 a raced set produces arrives here rather than at the decide call —
 * without the token the caller could only report a generic "verification
 * failed" and the approver would never learn the set had drifted. `message` is
 * unchanged from the pre-existing plain `Error`, so the single-card callers see
 * exactly what they always did.
 */
export class AssertionChallengeError extends Error {
  status: number;
  token?: string;
  /** Issue #4459 — the `offending` approval-request ids the server's
   *  `batch_not_homogeneous` 422 carries (`loadHomogeneousBatch`,
   *  `services/approvals/batchDecide.ts`). The challenge route re-validates
   *  the whole set BEFORE minting anything, so on an APPROVE this is where a
   *  drifted set is usually refused — the later `/batch/decide` 422 is only
   *  reached on a DENY (which skips the challenge/proof round-trip
   *  entirely). Without carrying this through, only the deny path could ever
   *  tell the inbox which cards to deselect. */
  offending?: string[];
  /** The body's machine `code`, when the refusal carries one beside a prose
   *  `error` (the second-factor refusal: `code: 'MFA_REQUIRED'`). */
  code?: string;
  /** #13572: a refused challenge's parsed body (undefined when it was not
   *  JSON), so a caller can read fields beyond the token — e.g. the
   *  single-card route's 410 for a request whose target was removed names
   *  `reason: 'target_removed'`, as the decide route does. */
  body?: unknown;
  constructor(
    message: string,
    status: number,
    token?: string,
    offending?: string[],
    code?: string,
    body?: unknown,
  ) {
    super(message);
    this.name = 'AssertionChallengeError';
    this.status = status;
    this.token = token;
    this.offending = offending;
    this.code = code;
    this.body = body;
  }
}

/**
 * Everything after the challenge POST: validate the body, detect the
 * device-less case, run the WebAuthn ceremony, shape the proof.
 *
 * Shared by the single-card and batch entry points so the two can never drift —
 * a batch that skipped, say, the `NoApproverDeviceError` branch would fire a
 * Windows Hello prompt the technician cannot satisfy, and one that skipped the
 * malformed-2xx guard would tell a user who HAS a registered authenticator to
 * go register one.
 */
async function completeAssertionCeremony(
  challengeResponse: Response,
): Promise<AssertionProof> {
  const challengeData = await challengeResponse.json().catch(() => null);
  // A genuine server error (500/404/403) must surface as a REAL error — NOT be
  // misclassified as the device-less case below (which would silently downgrade
  // a real outage to an L1 approval). Only a 2xx with no allowCredentials is the
  // benign "no registered device" fallback. (fetchWithAuth doesn't throw on non-2xx.)
  if (!challengeResponse.ok) {
    const token = typeof challengeData?.error === 'string' ? challengeData.error : undefined;
    const offending = Array.isArray(challengeData?.offending)
      ? challengeData.offending.filter((id: unknown): id is string => typeof id === 'string')
      : undefined;
    const code = typeof challengeData?.code === 'string' ? challengeData.code : undefined;
    throw new AssertionChallengeError(
      token ?? i18n.t('auth:authenticator.errors.challengeHttp', { status: challengeResponse.status }),
      challengeResponse.status,
      token,
      offending,
      code,
      challengeData ?? undefined,
    );
  }
  // A 2xx whose body isn't a usable challenge (empty body, truncated proxy
  // response, a future field rename) must NOT fall through to the device-less
  // branch below — that would tell a user who HAS a registered authenticator to
  // go register one, and in PamRespondModal it silently downgrades the approve
  // to a proofless L1. Require the device-less case to be explicit: a real
  // options object carrying a `challenge`, whose allowCredentials is empty.
  const optionsJSON: PublicKeyCredentialRequestOptionsJSON | null =
    challengeData && typeof challengeData === 'object'
      ? (challengeData.options ?? challengeData.optionsJSON ?? challengeData)
      : null;
  if (
    !optionsJSON ||
    typeof optionsJSON !== 'object' ||
    typeof optionsJSON.challenge !== 'string' ||
    optionsJSON.challenge.length === 0
  ) {
    throw new Error(i18n.t('auth:authenticator.errors.challengeUnusable'));
  }

  // No registered approver device → the challenge carries no allowCredentials.
  // Signal this distinctly (name='NoApproverDeviceError') BEFORE the ceremony so
  // callers can fall back to an L1 (session-tap) approval instead of firing a
  // Windows Hello prompt the technician can't satisfy. Thrown before
  // startAuthentication, so it can never be confused with a ceremony failure
  // (which callers treat as a genuine cancel/abort). P2 is opt-in, not required
  // (enforcement is Phase 4).
  if (!optionsJSON.allowCredentials || optionsJSON.allowCredentials.length === 0) {
    const err = new Error(i18n.t('auth:authenticator.errors.noDevice'));
    err.name = 'NoApproverDeviceError';
    throw err;
  }

  const response = await startAuthentication({ optionsJSON });

  return {
    type: 'webauthn_platform',
    credentialId: response.id,
    authenticatorData: response.response.authenticatorData,
    clientDataJSON: response.response.clientDataJSON,
    signature: response.response.signature,
    userHandle: response.response.userHandle ?? null,
  };
}

/**
 * Run the approval-scoped assertion ceremony and return the proof body to attach
 * to an approve call. `basePath` is the decide resource — e.g. `/approvals` or
 * `/pam/elevation-requests`. challenge → Windows Hello → assertion proof.
 */
export async function getApprovalAssertion(basePath: string, id: string): Promise<AssertionProof> {
  return completeAssertionCeremony(
    await fetchWithAuth(`${basePath}/${id}/assertion-challenge`, { method: 'POST' }),
  );
}

/**
 * P2-2 (#4189): ONE ceremony for a whole homogeneous set of supervised,
 * agent-originated cards — a scheduled sweep fans one card out per device, so
 * deciding a fleet-wide finding otherwise costs one Touch ID prompt per device.
 *
 * The challenge the server mints is bound to the exact set AND direction
 * (`batchAssertionKey` in `services/approvals/batchDecide.ts`), so the proof
 * this returns can only be spent on `decision` over `ids` — never replayed to
 * flip an approve into a deny, nor to sweep in a card that was not signed for.
 * `decision` therefore uses the SERVER's spelling (`approved`/`denied`), since
 * it is part of that binding rather than a UI label.
 *
 * The route re-validates homogeneity before minting, so a set that has drifted
 * (a row decided elsewhere, an org moved) rejects here with 422
 * `batch_not_homogeneous` — surfaced as an `AssertionChallengeError` carrying
 * that token so the caller can say so precisely.
 */
export async function getBatchApprovalAssertion(
  basePath: string,
  ids: string[],
  decision: 'approved' | 'denied',
  /** `cross_org` must reach the server here AND on the decide call: the scope
   *  is folded into the challenge key, so a proof minted under one scope never
   *  verifies under the other. Sent only when cross-org, so every same-org
   *  request body stays exactly what it was before scopes existed. */
  scope?: ApprovalBatchScope,
): Promise<AssertionProof> {
  const body: Record<string, unknown> = { approvalRequestIds: ids, decision };
  if (scope === 'cross_org') body.scope = scope;
  return completeAssertionCeremony(
    await fetchWithAuth(`${basePath}/batch/assertion-challenge`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  );
}
