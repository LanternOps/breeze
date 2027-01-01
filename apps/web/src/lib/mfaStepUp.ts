import {
  startAuthentication,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { fetchWithAuth } from '../stores/auth';
import { i18n } from './i18n';

/**
 * Mint an operation-bound, single-use step-up grant (RMM-QA-176 D10).
 *
 * Extracted from stores/authenticator.ts's `mintRegisterGrant` so the
 * maintenance dialog and approver-device registration cannot drift on the
 * ceremony or on 401 handling (since #4470 / #9007 neither road sets
 * `skipUnauthorizedRetry`). The store's `password` and `sso` branches stay
 * there: they target a different endpoint (/authenticator/register-grant), and
 * neither is a valid step-up method for a resource-bound operation.
 */
export type StepUpReauth =
  | { method: 'totp'; code: string }
  /** A code sent first with {@link sendStepUpSmsCode} to the account's own verified phone. */
  | { method: 'sms'; code: string }
  | { method: 'passkey' };

export class StepUpMintError extends Error {
  constructor(
    readonly code: 'invalid_factor' | 'unavailable',
    message: string,
    /** Preserved so the approver-device store can keep exposing `status` to
     * its callers, which map 400/401/403/429 to distinct copy. */
    readonly status?: number,
    readonly responseCode?: string,
  ) {
    super(message);
    this.name = 'StepUpMintError';
  }
}

async function postOrThrow(
  path: string,
  body: unknown,
  fallback: string,
): Promise<Record<string, any>> {
  const response = await fetchWithAuth(path, {
    method: 'POST',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    // Proof rejection is 400 mfa_proof_invalid (#4470). A 401 comes from
    // authentication before the proof is consumed, so allow token refresh.
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new StepUpMintError(
      data?.code === 'mfa_proof_invalid' || response.status === 403 ? 'invalid_factor' : 'unavailable',
      (data as { error?: string } | null)?.error ?? fallback,
      response.status,
      typeof data?.code === 'string' ? data.code : undefined,
    );
  }
  // A 2xx with an unparseable body (empty body, truncated proxy response) must
  // not resolve to `null`: every caller immediately reads a field off the
  // result, which would throw a raw TypeError deep in the ceremony instead of
  // a catchable StepUpMintError. Parity with the store's `jsonOrThrow`.
  try {
    return await response.json();
  } catch {
    throw new StepUpMintError('unavailable', i18n.t('common:stepUp.errors.unexpectedResponse'), response.status);
  }
}

export async function mintStepUpGrant(opts: {
  operation: string;
  resource?: unknown;
  reauth: StepUpReauth;
}): Promise<string> {
  let body: Record<string, unknown>;
  if (opts.reauth.method === 'totp' || opts.reauth.method === 'sms') {
    body = { method: opts.reauth.method, code: opts.reauth.code, operation: opts.operation };
  } else {
    // Passkey: fetch an authenticated step-up challenge, run the assertion
    // ceremony, then prove it to /auth/mfa/step-up.
    const challengeData = await postOrThrow(
      '/auth/mfa/step-up/options',
      undefined,
      i18n.t('common:stepUp.errors.passkeyStart'),
    );
    const optionsJSON: PublicKeyCredentialRequestOptionsJSON =
      challengeData.options ?? challengeData.optionsJSON ?? (challengeData as never);
    const credential = await startAuthentication({ optionsJSON });
    body = { method: 'passkey', credential, operation: opts.operation };
  }
  // Only set when present: the mint route 400s a resource on an operation that
  // is not in RESOURCE_BOUND_OPERATIONS (routes/auth/mfa.ts).
  if (opts.resource !== undefined) body.resource = opts.resource;

  const data = await postOrThrow('/auth/mfa/step-up', body, i18n.t('common:stepUp.errors.failed'));
  if (!data?.stepUpGrantId) throw new StepUpMintError('unavailable', i18n.t('common:stepUp.errors.failed'));
  return data.stepUpGrantId as string;
}

/**
 * Send a step-up code to the signed-in account's own verified phone (the
 * server never takes a number from the client). The code is then proven with
 * `mintStepUpGrant({ reauth: { method: 'sms', code } })`.
 */
export async function sendStepUpSmsCode(): Promise<void> {
  const response = await fetchWithAuth('/auth/mfa/step-up/sms/send', { method: 'POST' });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new StepUpMintError(
      'unavailable',
      (data as { error?: string } | null)?.error ?? i18n.t('common:stepUp.errors.codeSend'),
      response.status,
      typeof data?.code === 'string' ? data.code : undefined,
    );
  }
}
