import { ActionError } from './runAction';
import { authenticatorCodeUsable, decisionCodeErrorKind, type DecisionCodeErrorKind } from './intentApprovals';

/**
 * #13133 / #13279: the fresh account re-authentication a critical (L4) approve
 * needs on top of the approver-device proof. The server takes the account
 * password (`reauthPassword`) or a code from the approver's authenticator app
 * (`reauthMfaCode`) and checks it with that one approve; without either it
 * answers 401 `reauth_required`. These helpers are shared by every web surface
 * that approves an intent, so each asks the same way and says the same thing.
 *
 * A secret here lives only in component memory for one approve. Nothing in this
 * module stores, logs or serialises it.
 */

export type ApprovalReauthMode = 'password' | 'totp';

/** One approve's worth of re-auth, taken from a field and sent once. */
export interface ApprovalReauthSecret {
  kind: ApprovalReauthMode;
  value: string;
}

/** What a failed approve means for the re-auth, in the inbox's copy keys (`approvals:errors.*`). */
export type ApprovalReauthErrorKind =
  | 'reauthRequired'
  | 'passwordRejected'
  | 'passwordThrottled'
  | 'passwordUnavailable'
  | DecisionCodeErrorKind;

type ReauthUser = {
  mfaEnabled?: boolean;
  mfaMethod?: string | null;
  totpEnrolled?: boolean;
  hasPassword?: boolean;
} | null | undefined;

/**
 * What this account can re-authenticate a critical approve with. `hasPassword`
 * is tri-state (absent = not yet known), so only an explicit `false` drops the
 * password. A code is offered unless the account is known to have no
 * authenticator app. Empty → the surface says how to get one (an SSO-only
 * account, #8862) instead of a field that can never work.
 */
export function approvalReauthModes(user: ReauthUser): readonly ApprovalReauthMode[] {
  return [
    ...(user?.hasPassword === false ? [] : (['password'] as const)),
    ...(authenticatorCodeUsable(user) === false ? [] : (['totp'] as const)),
  ];
}

/**
 * Turns what was typed into the value to send, or undefined for nothing. A
 * password is sent as typed (it may start or end with a space); only an
 * all-blank one counts as absent. A code is trimmed like the code field's.
 */
export function approvalReauthSecret(kind: ApprovalReauthMode, raw: string): ApprovalReauthSecret | undefined {
  const value = kind === 'password' ? (raw.trim() ? raw : '') : raw.trim();
  return value ? { kind, value } : undefined;
}

/** The `decideIntentApproval` options that carry a taken secret. */
export function approvalReauthDecideOpts(
  secret: ApprovalReauthSecret | undefined,
): { reauthPassword?: string; mfaCode?: string } {
  if (!secret) return {};
  return secret.kind === 'password' ? { reauthPassword: secret.value } : { mfaCode: secret.value };
}

/** The decide route's 401 `reauth_required`: a critical approve that came without a fresh re-auth. */
export function isReauthRequired(err: unknown): boolean {
  if (!(err instanceof ActionError) || err.status !== 401) return false;
  return (err.body as { error?: unknown } | null | undefined)?.error === 'reauth_required';
}

/**
 * The password check's own refusals (routes/auth/helpers.ts
 * requireCurrentPasswordStepUp), or null. Read only for an approve whose POST
 * carried a password. Its 429/503 carry no machine code, but they are answered
 * before the decide core runs: the helper repeats one sentence as `error` and
 * `message` (its 429 adds `retryAfter`), while the decide core's own refusals
 * carry a machine token instead, and a global rate-limit 429 is not a password
 * attempt.
 */
export function reauthPasswordErrorKind(
  err: unknown,
): 'passwordRejected' | 'passwordThrottled' | 'passwordUnavailable' | null {
  if (!(err instanceof ActionError)) return null;
  const body = err.body as { error?: unknown; message?: unknown; retryAfter?: unknown } | null | undefined;
  const helperShaped = typeof body?.message === 'string' && body.message === body.error;
  if (err.status === 401 && decisionCodeErrorKind(err) === 'codeRejected') return 'passwordRejected';
  if (err.status === 429 && helperShaped && typeof body?.retryAfter === 'number') return 'passwordThrottled';
  if (err.status === 503 && helperShaped) return 'passwordUnavailable';
  return null;
}

/**
 * The re-auth meaning of a failed approve, or null when it has none (the
 * caller then handles the failure as before). `sent`: the POST that carried
 * `secret` went out, so the server may have checked (and spent) it.
 */
export function approvalReauthErrorKind(
  err: unknown,
  secret: ApprovalReauthSecret | undefined,
  sent: boolean,
): ApprovalReauthErrorKind | null {
  if (secret && sent) {
    const kind = secret.kind === 'password' ? reauthPasswordErrorKind(err) : decisionCodeErrorKind(err);
    if (kind) return kind;
  }
  if (isReauthRequired(err)) return 'reauthRequired';
  return null;
}
