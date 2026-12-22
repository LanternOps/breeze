import type { Context } from 'hono';
import { ERROR_CODES, type AuditResult } from '@breeze/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import * as dbModule from '../../db';
import { users, partnerUsers, organizationUsers, organizations, userPasskeys } from '../../db/schema';
import {
  verifyToken,
  isUserTokenRevoked,
  revokeRefreshTokenJti,
  getTrustedClientIp,
  getRedis,
  rateLimiter,
  verifyPassword,
  getUserEpochs
} from '../../services';
import { envStr } from '../../utils/envStr';
import { getImmediatePeerIpOrUndefined, rateLimitIpKey, trustsForwardedHeadersFrom } from '../../services/clientIp';
import { effectiveRequestScheme, isSameOriginRequest } from '../../services/requestTransport';
import { createAuditLogAsync } from '../../services/auditService';
import { recordFailedLogin } from '../../services/anomalyMetrics';
import { consumeMFAToken } from '../../services/mfa';
import { mintStepUpGrant, validateStepUpGrant, consumeStepUpGrant } from '../../services/mfaStepUpGrant';
import { readMobileDeviceId } from '../../services/mobileDeviceBinding';
import type { AuthContext } from '../../middleware/auth';
import type { RequestLike } from '../../services/auditEvents';
import type { AuthorizedUserSession } from '../../services/userSession';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import {
  decryptMfaTotpSecret,
  decryptMfaTotpSecretForMigration,
  encryptMfaTotpSecret,
  type MfaSecretDecryptionResult
} from '../../services/mfaSecretCrypto';
import { DEFAULT_ALLOWED_ORIGINS, shouldIncludeDefaultOrigins } from '../../services/corsOrigins';
import {
  getRecoveryCodePepper as getRecoveryCodePepperFromService,
  hashRecoveryCode as hashRecoveryCodeWithKdf,
  hashRecoveryCodes as hashRecoveryCodesWithKdf,
} from '../../services/recoveryCodeAuth';
import { assertActiveTenantContext, TenantInactiveError } from '../../services/tenantStatus';
import { getEffectiveMfaPolicy } from '../../services/mfaPolicy';
import type { PublicTokenPayload, UserTokenContext } from './schemas';
import {
  REFRESH_COOKIE_NAME,
  REFRESH_COOKIE_PATH,
  REFRESH_COOKIE_MAX_AGE_SECONDS,
  CSRF_HEADER_NAME,
  CSRF_COOKIE_NAME,
  CSRF_COOKIE_PATH,
  ANONYMOUS_ACTOR_ID,
  ENABLE_2FA
} from './schemas';
import { hasActiveTotpFactor, type TotpFactorRow } from './mfaFactorPredicates';

// #10650: the authenticator-app factor predicate lives in its own module; it
// is re-exported here so route code keeps one import site for auth helpers.
export {
  activeTotpFactorSql,
  canAddBackupTotp,
  hasActiveTotpFactor,
  type TotpFactorRow,
} from './mfaFactorPredicates';

const { db } = dbModule;

export const AUTH_BINDING_COOKIE_NAME = 'breeze_auth_binding';

/**
 * Run `fn` inside the SYSTEM DB access context.
 *
 * FAILS CLOSED when the wrapper is unavailable. This used to degrade silently
 * to a bare `fn()`, which is not a graceful fallback — it is a CONTEXTLESS
 * query, the exact bug class the callers below exist to avoid. Under forced
 * RLS as `breeze_app` a contextless read matches ZERO rows rather than
 * erroring, so the caller sees "no such user / no factors" and hands back the
 * PERMISSIVE answer. {@link userIsMfaProtected} answering `false` that way
 * would open the first-factor-enrollment gate for an account that actually
 * holds factors.
 *
 * The `typeof` check only ever fired under a test mock of `../../db` that
 * omitted the wrapper; production always exports it. Nested inside an existing
 * request context the real `withSystemDbAccessContext` short-circuits on its
 * own — that legitimate case is unchanged, it never reached this branch.
 */
export const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  if (typeof withSystem !== 'function') {
    const message =
      '[auth] runWithSystemDbAccess: withSystemDbAccessContext is unavailable; refusing to run a security probe with no DB access context';
    console.error(message);
    throw new Error(message);
  }
  return withSystem(fn);
};

// Shared floor-the-clock timing equalizer for pre-auth endpoints whose latency
// would otherwise be an account-enumeration oracle (login audit finding H-4;
// forgot-password SR2-22). The slowest legitimate path (real user, SSO/tenant
// joins, argon2) runs materially longer than the cheap "no such account" path;
// flooring every response at a fixed budget collapses that delta. 350ms
// comfortably exceeds the slowest legitimate path while staying below the
// interactive-feel "sluggish" threshold (500ms+). Test/E2E mode skips the floor
// so suites stay fast — unit tests assert state, not wall-clock.
export const AUTH_RESPONSE_FLOOR_MS = 350;

function authResponseFloorDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function authResponseFloorPromise(): Promise<void> {
  if (process.env.NODE_ENV === 'test') return Promise.resolve();
  if (process.env.E2E_MODE === '1' || process.env.E2E_MODE === 'true') return Promise.resolve();
  return authResponseFloorDelay(AUTH_RESPONSE_FLOOR_MS);
}

/**
 * #2153: does the account have at least one usable (non-disabled) passkey?
 *
 * Both callers (the password /login handler and the CF-Access login
 * middleware) use this to advertise a passkey as an ALTERNATE second factor
 * even when the account's primary `mfaMethod` is totp/sms — registering a
 * passkey intentionally does not clobber an existing totp/sms method
 * (passkeys.ts), so login must detect the passkey independently.
 *
 * Runs under system DB access because both callers are PRE-AUTH (no request
 * RLS context): an org-scoped read under `breeze_app` would return 0 rows and
 * silently hide the option.
 *
 * NEVER throws. This is an optional affordance layered on top of the essential
 * login flow — a transient DB error here must not 500 a correctly-authenticated
 * user out of login, so a probe failure fails closed (returns false: the
 * primary factor's prompt is still shown, the passkey alternate is just hidden).
 */
export async function userHasUsablePasskey(userId: string): Promise<boolean> {
  try {
    const rows = await runWithSystemDbAccess(() =>
      db
        .select({ id: userPasskeys.id })
        .from(userPasskeys)
        .where(and(eq(userPasskeys.userId, userId), isNull(userPasskeys.disabledAt)))
        .limit(1)
    );
    return rows.length > 0;
  } catch (err) {
    console.error('[auth] passkey-availability probe failed; hiding passkey alternate:', err);
    return false;
  }
}

// ============================================
// Cookie helpers
// ============================================

export function getClientIP(c: RequestLike): string {
  return getTrustedClientIp(c);
}

export function getClientRateLimitKey(c: RequestLike): string {
  const trustedIp = getClientIP(c);
  if (trustedIp && trustedIp !== 'unknown') {
    const peerIp = getImmediatePeerIpOrUndefined(c);
    if (peerIp === trustedIp) {
      // Direct mode now exposes the authentic socket peer to audit consumers,
      // but limiter keys must retain their existing `socket:` namespace. A
      // deploy must not hand every direct client a fresh parallel bucket merely
      // because attribution stopped returning the `unknown` sentinel.
      return `socket:${rateLimitIpKey(peerIp)}`;
    }
    // rateLimitIpKey, not the raw address: an IPv6 client typically owns its
    // whole /64, so a per-address bucket is free to rotate and the limit means
    // nothing. IPv4 is unchanged. Only the KEY is folded — getClientIP() still
    // returns the real address for audit rows.
    return `ip:${rateLimitIpKey(trustedIp)}`;
  }

  // No proxy-verified client IP. Do NOT fingerprint forwarded IP headers —
  // an attacker rotating X-Forwarded-For from an untrusted peer would mint a
  // fresh bucket per request and evade the per-IP limit (SR2-16). Key on the
  // immediate TCP peer, which cannot be spoofed at L7.
  const peerIp = getImmediatePeerIpOrUndefined(c);
  if (peerIp) {
    return `socket:${rateLimitIpKey(peerIp)}`;
  }

  // Only when even the socket address is unavailable (non-Node runtime / test
  // shim) fall back to a NON-IP fingerprint. Never include x-forwarded-for /
  // x-real-ip / cf-connecting-ip here — they are attacker-controlled.
  const read = (name: string) => c.req.header(name) ?? c.req.header(name.toLowerCase()) ?? '';
  const fingerprintSource = [read('user-agent'), read('accept-language'), read('origin')].join('|');

  const digest = createHash('sha256')
    .update(fingerprintSource || 'no-client-fingerprint')
    .digest('hex')
    .slice(0, 24);

  return `fp:${digest}`;
}

// ============================================
// #4470: rejected-proof responses
// ============================================

/**
 * #4470: a rejected FACTOR PROOF — the TOTP/SMS/recovery code, or the
 * current-password / enrollment grant the user supplied IN THE REQUEST BODY —
 * is a request-validation failure, NOT an authentication failure. It must
 * never share a status with the bearer guard.
 *
 * Why this matters more than HTTP pedantry: every browser client funnels a 401
 * into refresh-and-replay and then `handleSessionExpired` (see
 * `apps/web/src/stores/auth.ts` `fetchWithAuth`). When a mistyped 6-digit code
 * answered 401, that logged the user out mid-enrollment (#4413/#4414). PR
 * #4439 patched it client-side with an opt-in `skipUnauthorizedRetry` flag,
 * which every future caller has to remember; this is the server-side fix that
 * makes the flag unnecessary.
 *
 * The invariant: **401 means "the credential that authenticates THIS request
 * is missing, expired, or invalid"** — the bearer token, or the login
 * challenge's `tempToken`. Everything else the user typed is body data, and a
 * rejection of it is a 400 carrying a stable machine-readable `code`.
 *
 * Clients must branch on `code`, never on the human `error`/`message` text.
 */
export const MFA_CODE_INVALID = 'mfa_code_invalid';
/** A step-up factor proof (TOTP/SMS/passkey) was rejected, or no usable factor exists. */
export const MFA_PROOF_INVALID = 'mfa_proof_invalid';
/** A step-up / enrollment credential (password, SSO re-auth grant) was rejected. */
export const INVALID_CREDENTIALS_CODE = 'invalid_credentials';
/**
 * #4050: the `enroll_first_factor` SSO re-auth grant failed to validate or
 * consume in {@link resolveEnrollmentStepUp} — most commonly its TTL
 * (`TTL_SECONDS` in `services/mfaStepUpGrant.ts`) elapsed during a slow
 * scan-QR-then-type-the-code flow, but this also covers a stale, mismatched,
 * or already-consumed grant. Deliberately distinct from
 * `INVALID_CREDENTIALS_CODE`: unlike the road-selection checks earlier in
 * that function (which must stay opaque to avoid a password/passwordless
 * oracle), this branch only runs once the caller has already committed to
 * the SSO road by presenting a `ssoReauthGrantId` — naming the failure here
 * discloses nothing they don't already know from having reached this point.
 */
export const ENROLLMENT_GRANT_EXPIRED_CODE = 'enrollment_grant_expired';
/**
 * #4045: a passwordless account offered NO proof to a factor-management route
 * (recovery-code rotation, passkey deletion, MFA disable). The body carries
 * `reauthUrl`, the one action that resolves it. Disclosure is the same as
 * `enrollment_proof_required`: the caller is authenticated AS this account and
 * `/users/me` already reports `hasPassword`.
 */
export const SSO_REAUTH_REQUIRED_CODE = 'sso_reauth_required';
/**
 * #4045: the `sso_reauth_manage_factor` grant failed to validate or consume in
 * {@link resolveFactorManagementStepUp} / {@link consumeFactorManagementReauthGrant}
 * — expired, already spent, minted in another session, or invalidated by a
 * factor/epoch change since. Same reasoning as
 * {@link ENROLLMENT_GRANT_EXPIRED_CODE}: the caller has already committed to the
 * SSO road, so naming the failure discloses nothing.
 */
export const SSO_REAUTH_GRANT_EXPIRED_CODE = 'sso_reauth_grant_expired';

/** The status a rejected body-supplied proof answers with. */
export type ProofRejectionStatus = 400 | 401;

/**
 * Build the uniform rejected-proof body: `{ error, message, code }`.
 *
 * `error` and `message` are BOTH populated because the existing clients read
 * `data.error ?? data.message`; `code` is the stable contract.
 *
 * `status` is a parameter rather than a constant because the shared step-up
 * helpers below are also used by routes whose clients still key on 401 (mobile
 * `approvals.ts` maps a 401 decision to `STEP_UP_FAILED`). Those keep 401 by
 * default; the MFA factor-management routes opt in to 400.
 */
export function rejectProof(
  c: Context,
  message: string,
  code: string,
  status: ProofRejectionStatus,
  extra?: Record<string, unknown>,
): Response {
  return c.json({ error: message, message, code, ...extra }, status);
}

/**
 * #4746: both non-rejection failure bodies of the step-up helpers populate
 * `error` AND `message`, exactly as {@link rejectProof} does, because clients
 * are split on which key they read. The web profile form renders
 * `data.message` and — unlike its siblings in the same file — does NOT fall
 * back to `data.error`, so it shows a generic "Failed to change password" when
 * `message` is absent (`apps/web/src/components/settings/ProfilePage.tsx`).
 *
 * That makes both of these indistinguishable from a mistyped password unless
 * `message` is set: a throttle the user cannot see is a throttle they will keep
 * hammering, and a Redis outage the user cannot see is one they will retry as
 * though they got their own password wrong. `/auth/change-password` acquired
 * both branches when it moved onto this helper, so both are fixed together.
 */
const STEP_UP_THROTTLED_MESSAGE = 'Too many attempts. Please try again later.';
const STEP_UP_UNAVAILABLE_MESSAGE = 'Service temporarily unavailable';
// Machine codes on the authenticator-code check's own refusals, so a client
// can tell them apart from any other 403/429/503 the same request may answer.
export const MFA_CHECK_UNAVAILABLE_CODE = 'mfa_check_unavailable';
export const MFA_CHECK_THROTTLED_CODE = 'mfa_check_throttled';
export const MFA_METHOD_NOT_PERMITTED_CODE = 'mfa_method_not_permitted';

export async function requireCurrentPasswordStepUp(
  c: Context,
  userId: string,
  currentPassword: string,
  keyPrefix = 'auth:pwd-stepup',
  /**
   * #4470: MFA factor-management routes pass 400 so a mistyped password is not
   * mistaken for bearer expiry by the web client's generic 401 handler.
   * Defaults to 401 for every pre-existing caller whose client contract keys
   * on it (approvals/PAM step-up, users email-change). The authenticator
   * register-grant route moved to 400 with #9007.
   */
  opts: {
    rejectionStatus?: ProofRejectionStatus;
    /**
     * #4746: user-facing text for a rejected password. Defaults to the opaque
     * 'Invalid credentials' every step-up caller has always sent, because on a
     * step-up the specific reason is not the caller's to disclose.
     *
     * `/auth/change-password` overrides it: the request is already
     * authenticated AS the account being changed, so opacity buys nothing
     * there, and the web client renders `message` verbatim on the profile form
     * (`apps/web/src/components/settings/ProfilePage.tsx`). Answering
     * "Invalid credentials" to a mistyped current password would read as a
     * dead session — the exact confusion #4660/#4739 just removed.
     */
    invalidMessage?: string;
    /**
     * Text for an account that has no password hash at all. Defaults to
     * `invalidMessage`, keeping the two cases indistinguishable for callers
     * that do not opt in.
     */
    noPasswordMessage?: string;
  } = {},
): Promise<Response | null> {
  const rejectionStatus = opts.rejectionStatus ?? 401;
  const invalidMessage = opts.invalidMessage ?? 'Invalid credentials';
  const noPasswordMessage = opts.noPasswordMessage ?? invalidMessage;
  const redis = getRedis();
  if (!redis) {
    return c.json({ error: STEP_UP_UNAVAILABLE_MESSAGE, message: STEP_UP_UNAVAILABLE_MESSAGE }, 503);
  }

  const rateCheck = await rateLimiter(redis, `${keyPrefix}:${userId}`, 5, 5 * 60);
  if (!rateCheck.allowed) {
    return c.json({
      error: STEP_UP_THROTTLED_MESSAGE,
      message: STEP_UP_THROTTLED_MESSAGE,
      retryAfter: Math.ceil((rateCheck.resetAt.getTime() - Date.now()) / 1000)
    }, 429);
  }

  const [user] = await db
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!user?.passwordHash) {
    return rejectProof(c, noPasswordMessage, INVALID_CREDENTIALS_CODE, rejectionStatus);
  }

  const valid = await verifyPassword(user.passwordHash, currentPassword);
  if (!valid) {
    return rejectProof(c, invalidMessage, INVALID_CREDENTIALS_CODE, rejectionStatus);
  }

  return null;
}

/**
 * L4 (critical) re-auth fallback for SSO-only / passwordless accounts that have
 * no password to satisfy {@link requireCurrentPasswordStepUp}. Verifies a fresh
 * TOTP code against the user's enrolled MFA secret. Mirrors the password
 * step-up's shape (rate limit → lookup → verify) and returns the same opaque
 * rejection/429/503 responses so callers can `if (err) return err` uniformly. Only
 * TOTP step-up is supported here; SMS/passkey L4 re-auth is out of scope.
 */
export async function requireFreshMfaStepUp(
  c: Context,
  userId: string,
  code: string,
  keyPrefix = 'auth:mfa-stepup',
  /**
   * Status for a rejected code. Defaults to 401 for the approval and
   * elevation re-auth callers, whose client contract keys on it.
   * `checkProvenSecondFactor` passes 400 so a mistyped code is not read as
   * an expired session (#4470). The BODY is uniform with the siblings so a
   * client sees one shape.
   */
  opts: { rejectionStatus?: ProofRejectionStatus } = {},
): Promise<Response | null> {
  const rejectionStatus: ProofRejectionStatus = opts.rejectionStatus ?? 401;
  const redis = getRedis();
  if (!redis) {
    return c.json({ error: STEP_UP_UNAVAILABLE_MESSAGE, message: STEP_UP_UNAVAILABLE_MESSAGE, code: MFA_CHECK_UNAVAILABLE_CODE }, 503);
  }

  const rateCheck = await rateLimiter(redis, `${keyPrefix}:${userId}`, 5, 5 * 60);
  if (!rateCheck.allowed) {
    return c.json({
      error: STEP_UP_THROTTLED_MESSAGE,
      message: STEP_UP_THROTTLED_MESSAGE,
      code: MFA_CHECK_THROTTLED_CODE,
      retryAfter: Math.ceil((rateCheck.resetAt.getTime() - Date.now()) / 1000)
    }, 429);
  }

  const auth = c.get('auth') as AuthContext | undefined;
  if (!auth || auth.user.id !== userId) {
    return rejectProof(c, 'Invalid credentials', INVALID_CREDENTIALS_CODE, rejectionStatus);
  }
  const policy = await getEffectiveMfaPolicy({
    scope: auth.scope,
    userId,
    orgId: auth.orgId ?? null,
    partnerId: auth.partnerId ?? null,
  }, { failClosedMethods: true });
  if (!policy.allowedMethods.totp) {
    const message = 'This MFA method is not permitted';
    return c.json({ error: message, message, code: MFA_METHOD_NOT_PERMITTED_CODE }, 403);
  }

  const [user] = await db
    .select({ mfaEnabled: users.mfaEnabled, mfaSecret: users.mfaSecret, mfaMethod: users.mfaMethod })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  // Only TOTP step-up is supported here; SMS/passkey L4 re-auth is out of scope.
  // The shared predicate is an allowlist on the method (not a denylist): a
  // TOTP primary, a backup beside a passkey primary (#10650), or a legacy
  // enabled row whose mfa_method was never written qualifies, and
  // a stale secret beside an SMS primary or on an MFA-off row never does.
  if (!user || !hasActiveTotpFactor(user) || !user.mfaSecret) {
    return rejectProof(c, 'Invalid credentials', INVALID_CREDENTIALS_CODE, rejectionStatus);
  }

  const secret = decryptMfaTotpSecret(user.mfaSecret);
  if (!secret) {
    return rejectProof(c, 'Invalid credentials', INVALID_CREDENTIALS_CODE, rejectionStatus);
  }

  // consumeMFAToken (not verifyMFAToken): enforce single-use of the TOTP step
  // so a sniffed live code cannot re-authorize multiple critical actions within
  // its validity window. This L4 path had no other single-use binding. (sec review #2)
  const valid = await consumeMFAToken(secret, code, userId);
  if (!valid) {
    return rejectProof(c, 'Invalid credentials', INVALID_CREDENTIALS_CODE, rejectionStatus);
  }

  return null;
}

// ============================================
// Existing-factor step-up for protected-account MFA mutations
// ============================================

/**
 * True when the account already has ANY active MFA factor (TOTP, SMS, or a
 * non-disabled passkey). Drives the SR2-20 gate: initial enrollment (no
 * factor yet) stays password-only; adding a factor to an ALREADY-PROTECTED
 * account additionally requires a fresh existing-factor step-up grant.
 *
 * Runs under system DB access: several callers (e.g. `/mfa/enable`,
 * `/passkeys/register/*`) call this from within their own request-scoped
 * (user-id-scoped) RLS context, where it would still resolve correctly, but
 * system context keeps this probe uniform regardless of caller context.
 *
 * THROWS when the row is missing rather than reporting `false`. Every caller
 * is authenticated, so the row must exist; a zero-row read means the probe did
 * not run as intended (lost DB access context, a row vanishing mid-request),
 * and `false` is the PERMISSIVE answer on every gate that consumes this — it
 * says "no factor yet, initial enrollment, password-only is enough" for an
 * account that may hold factors. Failing loud pushes those gates onto their
 * error path (a 500) instead of silently waving the caller through. Today the
 * `!user -> 401` probe in {@link resolveEnrollmentStepUp} happens to fire
 * first, but that is call ordering, not a designed control.
 */
export async function userIsMfaProtected(userId: string): Promise<boolean> {
  const [row] = await runWithSystemDbAccess(() =>
    db
      .select({
        mfaEnabled: users.mfaEnabled,
        passkeyCount: sql<number>`(SELECT COUNT(*)::int FROM user_passkeys WHERE user_id = ${userId} AND disabled_at IS NULL)`,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
  );
  if (!row) {
    const message = `[auth] userIsMfaProtected: no users row for ${userId}; refusing to report the account unprotected`;
    console.error(message);
    throw new Error(message);
  }
  return row.mfaEnabled === true || Number(row.passkeyCount ?? 0) > 0;
}

/**
 * Enforce an operation-bound existing-factor step-up on a protected-account
 * MFA mutation.
 * No-factor accounts (initial enrollment) pass with password-only (returns
 * null) — this avoids a chicken-and-egg lockout. Already-protected accounts
 * must present a fresh grant bound to the live epochs + this session's
 * `sid`; the binding is re-checked against the LIVE row here (not just at
 * mint time) so a factor change since the grant was minted (which bumps
 * `mfa_epoch` + revokes refresh families) invalidates it.
 *
 * Every protected mutation calls this TWICE, in two phases:
 *
 * `opts.consume: false` = non-consuming validate, at the gate. Runs before the
 * factor proof (TOTP/SMS code, WebAuthn assertion) so a missing/bogus/stale
 * grant 403s without burning the consuming TOTP verifier's time-step.
 * `opts.consume: true` = single-use consume, immediately before the terminal
 * write, once the factor proof has validated. A wrong code therefore leaves the
 * grant intact for a retry, while a successful add burns it exactly once (the
 * consume re-checks the binding against the LIVE epochs and fails CLOSED, so
 * one grant can never authorize two writes).
 *
 * Returns a 403/503 Response to short-circuit the caller, or null to proceed.
 */
export async function enforceExistingFactorStepUp(
  c: Context,
  auth: AuthContext,
  grantId: string | undefined,
  opts: {
    consume: boolean;
    operation?: 'add_factor' | 'rotate_recovery_codes' | 'delete_passkey' | 'remove_totp';
    resourceDigest?: string;
  },
): Promise<Response | null> {
  if (!(await userIsMfaProtected(auth.user.id))) return null;

  const epochs = await getUserEpochs(auth.user.id);
  if (!epochs || !auth.token?.sid) {
    return c.json({ error: 'Service temporarily unavailable' }, 503);
  }

  const bind = {
    userId: auth.user.id,
    operation: opts.operation ?? 'add_factor',
    authEpoch: epochs.authEpoch,
    mfaEpoch: epochs.mfaEpoch,
    sid: auth.token.sid,
    resourceDigest: opts.resourceDigest,
  };

  const ok = grantId
    ? (opts.consume ? await consumeStepUpGrant(grantId, bind) : await validateStepUpGrant(grantId, bind))
    : false;

  if (!ok) {
    return c.json({ error: 'existing_factor_step_up_required', stepUpUrl: '/auth/mfa/step-up' }, 403);
  }
  return null;
}

// ============================================
// First-factor enrollment step-up (#4018)
// ============================================

/**
 * The "user at the keyboard" leg of installing an MFA factor: the FIRST one,
 * or (#7369) an additional one on a passwordless account. It is never the
 * whole gate for an account that already holds a factor — see below.
 *
 * Two roads, never both:
 *   - password — the historical path, unchanged, and evaluated FIRST.
 *   - SSO re-auth grant — for accounts with `password_hash IS NULL`, which have
 *     no password to prove and previously could not enroll at all (#4018). The
 *     grant is minted only by the SSO re-auth callback (`GET /sso/callback`,
 *     reauth mode) after a forced, fresh IdP authentication.
 *
 * The SSO road is refused outright for an account that HAS a password: two
 * roads of differing strength to the same door is how a step-up gets bypassed.
 *
 * Which grant the SSO road accepts follows the account's factor state, via
 * {@link userIsMfaProtected} — the same predicate the callback uses to pick
 * the purpose it mints, and the one SR2-20 uses — so the three can never
 * drift apart:
 *   - no factor yet: only `enroll_first_factor`. That grant installs a FIRST
 *     factor or (#9007) is exchanged once at `POST /authenticator/register-grant`
 *     for a `register_approver_device` grant, and nothing else; an account
 *     that already holds a factor can never spend it (bindsMatch compares the
 *     operation, and the factor write bumped `mfa_epoch` anyway), so it cannot
 *     be used to side-step {@link enforceExistingFactorStepUp} (SR2-20).
 *   - already protected: only `sso_reauth_manage_factor` (#4045), and ONLY as
 *     the stand-in for the PASSWORD leg — exactly the role the password plays
 *     for a password account adding a second factor. The existing-factor leg
 *     is not decided here: every caller also runs
 *     {@link enforceExistingFactorStepUp}, which for a protected account
 *     demands a fresh `add_factor` grant proving the factor it already holds.
 *     Before #7369 this road refused a protected passwordless account outright,
 *     and with no password to take the other road it could never add a second
 *     factor at all — SR2-20 was never reached.
 *
 * #9007: `POST /authenticator/register-grant` is the one caller that is not a
 * factor write. It spends whichever SSO grant this road accepts (one GETDEL,
 * so still one spend in total) on a single exchange for a
 * `register_approver_device` grant, standing in for the password proof that
 * route takes from password accounts. That route runs its stronger-factor gate
 * ({@link userHasStrongerReauthFactor}) first, so a protected account reaches
 * this road from there only when that gate reports no TOTP/passkey: SMS-only,
 * `ENABLE_2FA=false`, or a factor shape the gate does not count (it checks
 * `mfaMethod === 'totp'` and live passkeys only). The
 * approver-registration routes themselves still accept ONLY a
 * `register_approver_device` grant; an SSO grant presented to them directly
 * fails bindsMatch on the operation.
 *
 * Every rejection is the same opaque `Invalid credentials` response the
 * password path already returns — SAME status, same body, whichever road was
 * refused (#4470 moved that status behind `opts.rejectionStatus`, so it is
 * uniform per call site rather than globally). The response never reveals
 * whether the account has
 * a password, has a factor, or exists at all — with ONE deliberate exception:
 * a passwordless account that offered NO proof at all gets
 * `enrollment_proof_required`. That case is not a failed authentication
 * attempt, it is a client that has lost its single-use grant (a reload while
 * the QR was on screen, a restored session, a second tab), and a generic
 * `Invalid credentials` renders on a screen with no password field and no way
 * to retry. It discloses nothing: the caller is already authenticated AS this
 * account and `/users/me` already tells them `hasPassword`.
 *
 * `opts.consume` mirrors the {@link validateStepUpGrant}/{@link consumeStepUpGrant}
 * split the SR2-20 grant already uses: `false` at the gate of a two-step flow
 * (`/mfa/setup`, `/passkeys/register/options`), `true` at the terminal factor
 * write (`/mfa/enable`, `/passkeys/register/verify`), so one SSO round-trip
 * yields exactly one enrollment and a fat-fingered TOTP code does not burn the
 * grant.
 *
 * `opts.passwordAlreadyProven` is for the TERMINAL call of such a two-step
 * flow, whose GATE already ran this function and satisfied the password road
 * (re-verifying there would double-charge the per-user step-up rate limit, and
 * `/passkeys/register/verify` carries no password field at all). It ONLY
 * short-circuits the password road; the SSO road still consumes the grant.
 * Never set it on an endpoint that is not downstream of such a gate.
 */
export async function resolveEnrollmentStepUp(
  c: Context,
  auth: AuthContext,
  input: { currentPassword?: string; ssoReauthGrantId?: string },
  opts: {
    keyPrefix: string;
    consume: boolean;
    passwordAlreadyProven?: boolean;
    /**
     * #4470: the status EVERY rejection below answers with. It must stay
     * uniform within a call site or the status itself becomes the oracle the
     * opacity rule above exists to close. MFA factor-management routes pass
     * 400; callers that have not migrated their clients keep the 401 default.
     */
    rejectionStatus?: ProofRejectionStatus;
  },
): Promise<Response | null> {
  const rejectionStatus = opts.rejectionStatus ?? 401;
  // Road 1, FIRST and byte-for-byte the historical path: a password was
  // offered, so a password is what must check out. requireCurrentPasswordStepUp
  // already returns the same opaque 401 when the account has no hash at all, so
  // a passwordless account that offers a password is rejected here rather than
  // sliding onto the SSO road — one request, one road, chosen by what it sent.
  if (input.currentPassword) {
    return requireCurrentPasswordStepUp(c, auth.user.id, input.currentPassword, opts.keyPrefix, { rejectionStatus });
  }

  // No password offered. Decide whether this account is even eligible for the
  // SSO road before looking at the grant.
  //
  // System DB access, same idiom and same reason as {@link userIsMfaProtected}:
  // the `/mfa/verify` Case-2 caller runs with NO ambient access context (its
  // `await authMiddleware(c, async () => {})` tears the context down when that
  // empty `next` returns — see the I3 note there). A contextless read under
  // forced RLS as `breeze_app` matches ZERO rows rather than erroring, so an
  // unwrapped probe would land on `!user` and 401 EVERY caller of that path,
  // password accounts included. Nested inside a request context this is a
  // no-op, so the other callers are unaffected.
  const [user] = await runWithSystemDbAccess(() =>
    db
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, auth.user.id))
      .limit(1)
  );
  if (!user) return rejectProof(c, 'Invalid credentials', INVALID_CREDENTIALS_CODE, rejectionStatus);

  if (user.passwordHash != null) {
    // The gate of this flow already verified the password; nothing is left for
    // the terminal call to do. Deliberately still a live DB read rather than an
    // assumption that the gate ran — this must fail CLOSED for a passwordless
    // account that reaches a terminal write with no grant.
    if (opts.passwordAlreadyProven) return null;
    return rejectProof(c, 'Invalid credentials', INVALID_CREDENTIALS_CODE, rejectionStatus);
  }

  if (!input.ssoReauthGrantId) {
    // Distinguishable ON PURPOSE — see the doc comment. `reauthUrl` mirrors the
    // `stepUpUrl` affordance enforceExistingFactorStepUp already returns, so a
    // client can offer the one action that resolves this.
    // #4470: shares `rejectionStatus` with every sibling rejection above. A
    // status that differed here would re-open the password/passwordless oracle
    // through the status line even though the BODY is distinguishable on
    // purpose.
    return c.json({ error: 'enrollment_proof_required', reauthUrl: '/sso/reauth/start' }, rejectionStatus);
  }

  // The grant's PURPOSE follows the account's factor state — see the doc
  // comment above. Same predicate the mint site in `routes/sso.ts` uses to
  // pick the purpose, so a grant can only ever match the road it was minted
  // for: `enroll_first_factor` for a first factor, `sso_reauth_manage_factor`
  // (the password leg ONLY) once the account holds one. The existing-factor
  // leg for a protected account is NOT decided here; every enrollment route
  // enforces it separately via enforceExistingFactorStepUp (SR2-20).
  const operation = (await userIsMfaProtected(auth.user.id))
    ? 'sso_reauth_manage_factor' as const
    : 'enroll_first_factor' as const;

  const epochs = await getUserEpochs(auth.user.id);
  const sid = auth.token?.sid;
  if (!epochs || !sid) {
    return c.json({ error: 'Service temporarily unavailable' }, 503);
  }

  // Must reconstruct the mint-site tuple in `routes/sso.ts` (reauth branch)
  // MEMBER FOR MEMBER: bindsMatch fails closed on any difference, so a
  // divergence here would silently reject every legitimate grant.
  const bind = {
    userId: auth.user.id,
    operation,
    authEpoch: epochs.authEpoch,
    mfaEpoch: epochs.mfaEpoch,
    sid,
  };

  const ok = opts.consume
    ? await consumeStepUpGrant(input.ssoReauthGrantId, bind)
    : await validateStepUpGrant(input.ssoReauthGrantId, bind);
  if (!ok) {
    // #4050: distinct code+message from the opaque `Invalid credentials`
    // above — see ENROLLMENT_GRANT_EXPIRED_CODE's doc comment for why that's
    // safe here. `reauthUrl` mirrors the `enrollment_proof_required`
    // affordance above so the client can offer the one action that resolves
    // it: starting the SSO re-authentication over.
    return rejectProof(
      c,
      'Your identity verification has expired. Please verify with your identity provider again.',
      ENROLLMENT_GRANT_EXPIRED_CODE,
      rejectionStatus,
      { reauthUrl: '/sso/reauth/start' },
    );
  }

  return null;
}

// ============================================
// Factor-management step-up (#4045)
// ============================================

/**
 * Which "user at the keyboard" proof a factor-management request presented.
 * Only {@link resolveFactorManagementStepUp} produces one, so the terminal
 * {@link consumeFactorManagementReauthGrant} can never be told "the password
 * was proven" by anything other than a gate that actually verified it.
 */
export type FactorManagementProof =
  | { road: 'password' }
  | { road: 'sso'; grantId: string };

const SSO_REAUTH_URL = '/sso/reauth/start';
const SSO_REAUTH_GRANT_EXPIRED_MESSAGE =
  'Your identity verification has expired. Please verify with your identity provider again.';

function ssoReauthGrantExpired(c: Context, rejectionStatus: ProofRejectionStatus): Response {
  return rejectProof(c, SSO_REAUTH_GRANT_EXPIRED_MESSAGE, SSO_REAUTH_GRANT_EXPIRED_CODE, rejectionStatus, {
    reauthUrl: SSO_REAUTH_URL,
  });
}

/**
 * The `sso_reauth_manage_factor` bind tuple for this caller, reconstructed
 * against the LIVE epochs. Must match the mint site in `routes/sso.ts` (reauth
 * branch) MEMBER FOR MEMBER — bindsMatch fails closed on any difference.
 */
async function manageFactorGrantBind(auth: AuthContext) {
  const epochs = await getUserEpochs(auth.user.id);
  const sid = auth.token?.sid;
  if (!epochs || !sid) return null;
  return {
    userId: auth.user.id,
    operation: 'sso_reauth_manage_factor' as const,
    authEpoch: epochs.authEpoch,
    mfaEpoch: epochs.mfaEpoch,
    sid,
  };
}

/**
 * The GATE of a factor-management request: recovery-code rotation
 * (`POST /mfa/recovery-codes`), passkey deletion (`DELETE /passkeys/:id`) and
 * MFA disable (`POST /mfa/disable`). Decides the "user at the keyboard" proof
 * that sits ALONGSIDE each route's own existing-factor proof — it never
 * replaces that proof.
 *
 * Two roads, never both, the same shape as {@link resolveEnrollmentStepUp}:
 *   - password — evaluated FIRST and byte-for-byte the historical path
 *     ({@link requireCurrentPasswordStepUp}, same key prefix, same limiter).
 *   - SSO re-auth grant — ONLY for an account with `password_hash IS NULL`
 *     that already holds a factor, and ONLY a grant minted for
 *     `sso_reauth_manage_factor`. An `enroll_first_factor` grant never
 *     satisfies this (bindsMatch compares the operation), and this grant never
 *     satisfies enrollment. The SSO road is refused outright for an account
 *     that has a password: two roads of differing strength to one door is how
 *     a step-up gets bypassed.
 *
 * The SSO road is charged the SAME per-user limiter as the password road
 * (`${keyPrefix}:${userId}`, 5 per 5 min). That budget is load-bearing:
 * `/mfa/disable` verifies a TOTP/SMS code AFTER this gate, the code verifier
 * has no guess budget of its own, and a validated (not yet consumed) grant
 * survives a wrong code — without the charge the SSO road would be an
 * unthrottled code oracle.
 *
 * Non-consuming: returns the proof for {@link consumeFactorManagementReauthGrant}
 * to spend at the terminal write, so a mistyped code does not burn the grant.
 *
 * Rejections stay opaque (`invalid_credentials`) wherever they would otherwise
 * reveal whether the account has a password or a factor, with two deliberate
 * exceptions that only a passwordless caller can reach and that disclose
 * nothing `/users/me` does not: `sso_reauth_required` (no proof offered) and
 * `sso_reauth_grant_expired` (the grant it offered is dead). Both carry
 * `reauthUrl` so the client can offer the one action that fixes them.
 */
export async function resolveFactorManagementStepUp(
  c: Context,
  auth: AuthContext,
  input: { currentPassword?: string; ssoReauthGrantId?: string },
  opts: { keyPrefix: string; rejectionStatus?: ProofRejectionStatus },
): Promise<{ error: Response } | { proof: FactorManagementProof }> {
  const rejectionStatus = opts.rejectionStatus ?? 401;

  if (input.currentPassword) {
    const passwordError = await requireCurrentPasswordStepUp(
      c, auth.user.id, input.currentPassword, opts.keyPrefix, { rejectionStatus },
    );
    return passwordError ? { error: passwordError } : { proof: { road: 'password' } };
  }

  // Same system-context idiom as resolveEnrollmentStepUp: a contextless read
  // under forced RLS matches zero rows rather than erroring.
  const [user] = await runWithSystemDbAccess(() =>
    db
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, auth.user.id))
      .limit(1)
  );
  if (!user || user.passwordHash != null) {
    return { error: rejectProof(c, 'Invalid credentials', INVALID_CREDENTIALS_CODE, rejectionStatus) };
  }

  if (!input.ssoReauthGrantId) {
    const message = 'This account has no password. Verify with your identity provider to confirm this change.';
    return {
      error: rejectProof(c, message, SSO_REAUTH_REQUIRED_CODE, rejectionStatus, { reauthUrl: SSO_REAUTH_URL }),
    };
  }

  // Managing a factor presupposes holding one. Checked BEFORE the grant is
  // touched; the grant is only ever minted for a protected account anyway.
  if (!(await userIsMfaProtected(auth.user.id))) {
    return { error: rejectProof(c, 'Invalid credentials', INVALID_CREDENTIALS_CODE, rejectionStatus) };
  }

  const redis = getRedis();
  if (!redis) {
    return { error: c.json({ error: STEP_UP_UNAVAILABLE_MESSAGE, message: STEP_UP_UNAVAILABLE_MESSAGE }, 503) };
  }
  const rateCheck = await rateLimiter(redis, `${opts.keyPrefix}:${auth.user.id}`, 5, 5 * 60);
  if (!rateCheck.allowed) {
    return {
      error: c.json({
        error: STEP_UP_THROTTLED_MESSAGE,
        message: STEP_UP_THROTTLED_MESSAGE,
        retryAfter: Math.ceil((rateCheck.resetAt.getTime() - Date.now()) / 1000),
      }, 429),
    };
  }

  const bind = await manageFactorGrantBind(auth);
  if (!bind) {
    return { error: c.json({ error: 'Service temporarily unavailable' }, 503) };
  }
  if (!(await validateStepUpGrant(input.ssoReauthGrantId, bind))) {
    return { error: ssoReauthGrantExpired(c, rejectionStatus) };
  }

  return { proof: { road: 'sso', grantId: input.ssoReauthGrantId } };
}

/**
 * The TERMINAL half of {@link resolveFactorManagementStepUp}: spend the SSO
 * grant exactly once, immediately before the factor write, re-checking the
 * binding against the LIVE epochs (a factor change since the gate kills it).
 * The password road has nothing to spend — the gate that produced the proof
 * already verified it in this same request.
 *
 * Returns a Response to short-circuit the caller, or null to proceed.
 */
export async function consumeFactorManagementReauthGrant(
  c: Context,
  auth: AuthContext,
  proof: FactorManagementProof,
  opts: { rejectionStatus?: ProofRejectionStatus },
): Promise<Response | null> {
  if (proof.road === 'password') return null;
  const rejectionStatus = opts.rejectionStatus ?? 401;

  if (!(await userIsMfaProtected(auth.user.id))) {
    return rejectProof(c, 'Invalid credentials', INVALID_CREDENTIALS_CODE, rejectionStatus);
  }
  const bind = await manageFactorGrantBind(auth);
  if (!bind) {
    return c.json({ error: 'Service temporarily unavailable' }, 503);
  }
  if (!(await consumeStepUpGrant(proof.grantId, bind))) {
    return ssoReauthGrantExpired(c, rejectionStatus);
  }
  return null;
}

/**
 * True when the account holds a re-auth factor STRONGER than a password that
 * the browser register UI can actually exercise: TOTP MFA or an active
 * passkey. Deliberately excludes SMS because the authenticator-device
 * registration UI does not exercise the authenticated SMS sender;
 * SMS-method users use the password path there (see the #2707 spec).
 * Gates POST /authenticator/register-grant: password re-auth is refused when
 * this returns true, keeping the server tiering identical to the UI tiering.
 */
export async function userHasStrongerReauthFactor(userId: string): Promise<boolean> {
  // #2707 review: with 2FA disabled cluster-wide (ENABLE_2FA=false), the
  // step-up endpoint (POST /auth/mfa/step-up) that would normally satisfy a
  // "stronger factor" is dead — every requireMfa() gate in the API is
  // disabled along with it (see the ENABLE_2FA warning in ./schemas). If this
  // still reported true for a user with a leftover TOTP secret or passkey
  // row, the password-fallback mint (POST /authenticator/register-grant)
  // would refuse them with no route left to satisfy the alternative,
  // permanently locking that account out of approver-device registration.
  // Fail open on the gate (not the grant itself — the grant is still
  // required) by always reporting no stronger factor when 2FA is off.
  if (!ENABLE_2FA) return false;

  const [row] = await runWithSystemDbAccess(() =>
    db
      .select({
        mfaEnabled: users.mfaEnabled,
        mfaMethod: users.mfaMethod,
        passkeyCount: sql<number>`(SELECT COUNT(*)::int FROM user_passkeys WHERE user_id = ${userId} AND disabled_at IS NULL)`,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
  );
  return (row?.mfaEnabled === true && row?.mfaMethod === 'totp') || Number(row?.passkeyCount ?? 0) > 0;
}

/**
 * #2707: enforce a register_approver_device grant on the approver-device
 * registration routes. Same two-phase validate/consume contract as
 * `enforceExistingFactorStepUp` above, with one CRITICAL difference: NO
 * `userIsMfaProtected` bypass. Registration is deferred-proof-of-possession —
 * a stolen bearer token must never be able to register an approver key, so
 * the grant is required for EVERY account, MFA-protected or not.
 */
export async function enforceApproverRegisterStepUp(
  c: Context,
  auth: AuthContext,
  grantId: string | undefined,
  opts: { consume: boolean },
): Promise<Response | null> {
  const epochs = await getUserEpochs(auth.user.id);
  if (!epochs || !auth.token?.sid) {
    return c.json({ error: 'Service temporarily unavailable' }, 503);
  }

  const bind = {
    userId: auth.user.id,
    operation: 'register_approver_device' as const,
    authEpoch: epochs.authEpoch,
    mfaEpoch: epochs.mfaEpoch,
    sid: auth.token.sid,
  };

  const ok = grantId
    ? (opts.consume ? await consumeStepUpGrant(grantId, bind) : await validateStepUpGrant(grantId, bind))
    : false;

  if (!ok) {
    // Registration is deferred-proof-of-possession with no other write-time
    // check — a denial here is the only signal an operator gets that someone
    // tried to register an approver key without a valid grant (stolen
    // token, replayed/expired grant, etc). NEVER include the grant value —
    // only whether one was presented.
    writeAuthAudit(c, {
      orgId: auth.orgId ?? undefined,
      action: 'auth.authenticator.register.denied',
      result: 'failure',
      reason: 'register_step_up_required',
      userId: auth.user.id,
      email: auth.user.email,
      details: { hadGrantId: Boolean(grantId) },
    });
    return c.json({ error: 'register_step_up_required' }, 403);
  }
  return null;
}

/**
 * #2707: best-effort login-time mint of a register_approver_device grant,
 * returned to the MOBILE client as `authenticatorRegisterGrantId` so the app
 * can register its approver key promptlessly right after login.
 *
 * Gated on the mobile device-id header: web logins hit the same endpoints and
 * must NEVER receive a live register grant — an XSS on the web app COULD
 * redeem it directly against `POST /authenticator/devices` (arbitrary SPKI,
 * no further ceremony) to register an attacker-controlled approver key. Only
 * a genuine mobile client (proven by the device-id header) is ever handed
 * one.
 *
 * NEVER throws: every failure mode (missing epochs, Redis down, or any other
 * unexpected rejection from a collaborator) is caught here and mapped to
 * null, so a mint failure can never 500 an otherwise-successful login — the
 * phone simply registers on a later login. When the mobile header IS
 * present and the mint declines for any reason, an operator-visible error is
 * logged (the grant value itself is NEVER logged) so a systemic failure
 * (e.g. Redis down) is observable instead of silently degrading every mobile
 * login.
 *
 * NEVER call this from the /auth/refresh handler: a stolen refresh token
 * would then mint a fresh register grant on every rotation, defeating the
 * stolen-session protection the grant exists to provide.
 */
export async function mintLoginRegisterGrant(
  c: Context,
  userId: string,
  sid: string
): Promise<string | null> {
  if (!readMobileDeviceId(c)) return null;
  try {
    const epochs = await getUserEpochs(userId);
    if (!epochs) {
      console.error(`[auth] mintLoginRegisterGrant: epochs unavailable for user ${userId}; login proceeds without a grant`);
      return null;
    }
    const grantId = await mintStepUpGrant({
      userId,
      operation: 'register_approver_device',
      authEpoch: epochs.authEpoch,
      mfaEpoch: epochs.mfaEpoch,
      sid,
    });
    if (!grantId) {
      console.error(`[auth] mintLoginRegisterGrant: mint declined (Redis unavailable?) for user ${userId}; login proceeds without a grant`);
    }
    return grantId;
  } catch (err) {
    console.error(`[auth] mintLoginRegisterGrant: unexpected failure minting register grant for user ${userId}; login proceeds without a grant:`, err);
    return null;
  }
}

export function isSecureCookieEnvironment(): boolean {
  return process.env.NODE_ENV === 'production';
}

/**
 * Whether the browser's connection to us actually arrived over HTTPS.
 *
 * #1618: the auth cookies' `Secure` flag MUST track the real transport, not
 * `NODE_ENV`. A production deploy the browser reaches over plain HTTP — ACME
 * failed (port 80 blocked / DNS not pointed), the site is opened via `http://`,
 * or the browser's path to us has a plain-HTTP hop end-to-end (TLS-stripping
 * proxy) — would otherwise stamp `Secure` on the refresh cookie, which the
 * browser then *silently discards*. Login still "succeeds" (the access token
 * rides back in the JSON body and lives in memory), but every reload 401s
 * because the refresh cookie was never stored. That is exactly the "persistent
 * login" failure reporters hit, with no diagnostic anywhere.
 *
 * Resolution order:
 * 1. `X-Forwarded-Proto` (first, client-facing hop) — but only when the
 *    immediate TCP peer passes the same TRUST_PROXY_HEADERS /
 *    TRUSTED_PROXY_CIDRS gate as forwarded-ip headers (`clientIp.ts`).
 *    Without the gate, any client that can reach the API around the proxy
 *    could send `X-Forwarded-Proto: http` over genuine TLS and strip `Secure`
 *    from its own cookies. The stock compose topology trusts Caddy's static
 *    IP out of the box (locked by `config/proxyTrustCompose.test.ts`). Note
 *    Caddy REPLACES `X-Forwarded-*` from untrusted clients but PASSES THROUGH
 *    values from `CADDY_TRUSTED_PROXIES`: in the hosted Cloudflare-Tunnel
 *    topology the `https` the API sees originates at the Cloudflare edge and
 *    is passed through by Caddy, whose own inbound hop (cloudflared → Caddy)
 *    is plain HTTP — the fix *relies* on that passthrough.
 * 2. An `https://` request URL as a positive-only signal (direct-to-API TLS,
 *    no proxy in front).
 * 3. `NODE_ENV` as the safe default, with a throttled production breadcrumb
 *    (`warnAmbiguousCookieTransport`) because this branch is genuinely blind:
 *    a proxy that never sends `X-Forwarded-Proto` (or isn't in
 *    TRUSTED_PROXY_CIDRS) with a browser on plain HTTP lands here and still
 *    gets `Secure` — the pre-fix #1618 behavior — so we leave a grep-able
 *    trail instead of failing silently.
 *
 * The URL scheme is only ever a POSITIVE signal: in the standard topology the
 * request URL's *scheme* reflects the internal plain-HTTP Caddy→API hop
 * (`http://<original-host>/...` — Caddy preserves the Host header), which does
 * NOT reflect the browser's transport. So an `http` URL with no trusted
 * `X-Forwarded-Proto` is ambiguous — we fall back to `NODE_ENV` rather than
 * downgrading a genuinely HTTPS deployment whose proxy strips the header.
 *
 * Security remediation Wave 5, Task 8 (TRANSPORT-001): the trusted-proxy gate
 * and scheme resolution below are delegated to `effectiveRequestScheme`
 * (`services/requestTransport.ts`) — the same authority `middleware/security.ts`
 * uses for the force-HTTPS redirect, so the two surfaces can never disagree
 * about what counts as a trusted forwarded signal. The presence check on the
 * raw header here is NOT re-deriving that trust decision; it only decides
 * whether this call has a CONFIDENT signal (trusted proxy sent a proto,
 * whatever it says) versus an ambiguous one that still needs the NODE_ENV
 * fallback + breadcrumb below.
 */
export function isRequestConnectionSecure(c: Context): boolean {
  const forwardedProto = c.req.header('x-forwarded-proto');
  const hasTrustedForwardedSignal = Boolean(forwardedProto) && trustsForwardedHeadersFrom(c);
  const scheme = effectiveRequestScheme(c);
  if (hasTrustedForwardedSignal) {
    return scheme === 'https';
  }
  if (scheme === 'https') {
    return true;
  }
  warnAmbiguousCookieTransport(c, forwardedProto);
  return isSecureCookieEnvironment();
}

type SameSiteValue = 'Lax' | 'Strict' | 'None';

function normalizeSameSite(raw: string | undefined): SameSiteValue {
  const value = raw?.trim().toLowerCase();
  if (value === 'strict') return 'Strict';
  if (value === 'none') return 'None';
  return 'Lax';
}

/**
 * The AUTH_-prefixed override wins over the generic name only when it is
 * actually CONFIGURED.
 *
 * `??` was safe while neither name was threaded through Compose, and stopped
 * being safe the moment both were (#3239). Compose renders an unset variable as
 * `VAR: ""`, so the container sees `AUTH_COOKIE_SAME_SITE=''` — and `''` is not
 * nullish, so `??` returns it and never consults COOKIE_SAME_SITE. An operator
 * setting only `COOKIE_SAME_SITE=None` would have been silently downgraded back
 * to `Lax` (and, via shouldSetSecureCookie, lost the implied `Secure`).
 * `envStr` treats empty/whitespace-only as absent, which is the precedence the
 * two-name pair was always meant to express.
 */
function resolveAuthCookieSameSite(): SameSiteValue {
  return normalizeSameSite(envStr('AUTH_COOKIE_SAME_SITE', envStr('COOKIE_SAME_SITE', '')));
}

function forceSecureCookie(): boolean {
  const forceSecure = envStr('AUTH_COOKIE_FORCE_SECURE', envStr('COOKIE_FORCE_SECURE', '')).toLowerCase();
  return forceSecure === '1' || forceSecure === 'true';
}

function shouldSetSecureCookie(sameSite: SameSiteValue, connectionSecure: boolean): boolean {
  if (sameSite === 'None') {
    // Browsers require Secure when SameSite=None.
    return true;
  }
  if (forceSecureCookie()) {
    return true;
  }
  return connectionSecure;
}

function buildCookieSecuritySuffix(sameSite: SameSiteValue, connectionSecure: boolean): string {
  const secure = shouldSetSecureCookie(sameSite, connectionSecure) ? '; Secure' : '';
  return `; SameSite=${sameSite}${secure}`;
}

// `connectionSecure` is required on every build* function so no caller can
// silently fall back to the pre-#1618 NODE_ENV heuristic — derive it from the
// request via isRequestConnectionSecure(c), or use the set/clear entry points
// below, which also emit the misconfiguration warnings.
export function buildRefreshTokenCookie(refreshToken: string, connectionSecure: boolean): string {
  const sameSite = resolveAuthCookieSameSite();
  return `${REFRESH_COOKIE_NAME}=${encodeURIComponent(refreshToken)}; Path=${REFRESH_COOKIE_PATH}; HttpOnly${buildCookieSecuritySuffix(sameSite, connectionSecure)}; Max-Age=${REFRESH_COOKIE_MAX_AGE_SECONDS}`;
}

export function buildAuthBindingCookie(value: string, connectionSecure: boolean): string {
  const sameSite = resolveAuthCookieSameSite();
  return `${AUTH_BINDING_COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; HttpOnly${buildCookieSecuritySuffix(sameSite, connectionSecure)}; Max-Age=${REFRESH_COOKIE_MAX_AGE_SECONDS}`;
}

export function buildCsrfTokenCookie(csrfToken: string, connectionSecure: boolean): string {
  const sameSite = resolveAuthCookieSameSite();
  return `${CSRF_COOKIE_NAME}=${encodeURIComponent(csrfToken)}; Path=${CSRF_COOKIE_PATH}${buildCookieSecuritySuffix(sameSite, connectionSecure)}; Max-Age=${REFRESH_COOKIE_MAX_AGE_SECONDS}`;
}

export function buildClearRefreshTokenCookie(connectionSecure: boolean): string {
  const sameSite = resolveAuthCookieSameSite();
  return `${REFRESH_COOKIE_NAME}=; Path=${REFRESH_COOKIE_PATH}; HttpOnly${buildCookieSecuritySuffix(sameSite, connectionSecure)}; Max-Age=0`;
}

export function buildClearAuthBindingCookie(connectionSecure: boolean): string {
  const sameSite = resolveAuthCookieSameSite();
  return `${AUTH_BINDING_COOKIE_NAME}=; Path=/; HttpOnly${buildCookieSecuritySuffix(sameSite, connectionSecure)}; Max-Age=0`;
}

export function buildClearCsrfTokenCookie(connectionSecure: boolean): string {
  const sameSite = resolveAuthCookieSameSite();
  return `${CSRF_COOKIE_NAME}=; Path=${CSRF_COOKIE_PATH}${buildCookieSecuritySuffix(sameSite, connectionSecure)}; Max-Age=0`;
}

// Throttled warnings so a busy misconfigured deployment logs periodically
// without flooding. Keyed per warning kind (a small fixed set — never by
// host/peer) so one misconfiguration class can't suppress reports of another.
// Module-scoped; resets on process restart.
const AUTH_COOKIE_WARN_INTERVAL_MS = 10 * 60 * 1000;
const authCookieLastWarnAt = new Map<string, number>();

function warnAuthCookieThrottled(kind: string, message: string): void {
  const now = Date.now();
  const last = authCookieLastWarnAt.get(kind);
  if (last !== undefined && now - last < AUTH_COOKIE_WARN_INTERVAL_MS) {
    return;
  }
  authCookieLastWarnAt.set(kind, now);
  console.warn(message);
}

export function _resetAuthCookieWarnStateForTests(): void {
  authCookieLastWarnAt.clear();
}

function describeCookieTransport(c: Context): string {
  const host = c.req.header('host') ?? 'unknown-host';
  const observedProto = c.req.header('x-forwarded-proto');
  return `host "${host}", X-Forwarded-Proto ${observedProto ? `"${observedProto}"` : 'absent'}`;
}

// Production breadcrumb for the blind NODE_ENV fallback in
// isRequestConnectionSecure: nothing told us the browser's transport, we are
// about to assume HTTPS, and if that assumption is wrong the browser discards
// the Secure cookie with no other diagnostic anywhere (the original #1618).
function warnAmbiguousCookieTransport(c: Context, forwardedProto: string | undefined): void {
  if (!isSecureCookieEnvironment()) {
    return;
  }
  const cause = forwardedProto
    ? `\`X-Forwarded-Proto: ${forwardedProto}\` was IGNORED because the TCP peer is not a trusted proxy (TRUST_PROXY_HEADERS / TRUSTED_PROXY_CIDRS)`
    : 'no `X-Forwarded-Proto` header was present';
  warnAuthCookieThrottled(
    'ambiguous-transport',
    `[auth] Cannot determine the browser's transport for auth cookies (${describeCookieTransport(c)}): ${cause}, ` +
    'and the request URL is not https. Assuming HTTPS because NODE_ENV=production, so cookies get `Secure`. ' +
    'If users cannot stay logged in (issue #1618), the browser is likely reaching Breeze over plain HTTP: ' +
    'make your reverse proxy forward `X-Forwarded-Proto` and list its IP in TRUSTED_PROXY_CIDRS.'
  );
}

// Keyed off the ACTUAL Secure decision, not just the transport: `Secure` can be
// forced onto an insecure transport (AUTH_COOKIE_FORCE_SECURE / SameSite=None),
// and that case breaks login outright — the warning must say so, not claim the
// cookies are non-Secure.
function warnOnAuthCookieTransportMismatch(c: Context, sameSite: SameSiteValue, connectionSecure: boolean, secure: boolean): void {
  if (connectionSecure) {
    return;
  }
  if (secure) {
    // Explicit config forces `Secure` onto a transport the browser will reject
    // it on. Only reachable via deliberate configuration, so warn in every
    // environment — this is the #1618 symptom by operator choice.
    const cause = sameSite === 'None'
      ? 'AUTH_COOKIE_SAME_SITE=None requires the Secure attribute'
      : 'AUTH_COOKIE_FORCE_SECURE is set';
    warnAuthCookieThrottled(
      'forced-secure-over-http',
      `[auth] Issuing \`Secure\` auth cookies over a NON-HTTPS request (${describeCookieTransport(c)}) because ${cause}. ` +
      'The browser WILL silently discard them and persistent login WILL break (issue #1618). Fix TLS so the ' +
      'browser reaches Breeze over https, or remove that configuration.'
    );
    return;
  }
  // Non-Secure cookies over HTTP: login works, but credentials transit
  // unencrypted. Dev-over-http is the normal local flow — only warn when
  // deployed (production).
  if (!isSecureCookieEnvironment()) {
    return;
  }
  warnAuthCookieThrottled(
    'insecure-transport',
    `[auth] Issuing NON-Secure auth cookies: this production request arrived over HTTP (${describeCookieTransport(c)}). ` +
    'Persistent login will work, but the connection is not encrypted. If Breeze should be served over HTTPS, ' +
    'fix TLS / your reverse proxy so the browser reaches it over https and the proxy forwards ' +
    '`X-Forwarded-Proto: https` (see issue #1618).'
  );
}

export function setRefreshTokenCookie(c: Context, refreshToken: string): void {
  const connectionSecure = isRequestConnectionSecure(c);
  const sameSite = resolveAuthCookieSameSite();
  warnOnAuthCookieTransportMismatch(c, sameSite, connectionSecure, shouldSetSecureCookie(sameSite, connectionSecure));
  const csrfToken = randomBytes(32).toString('hex');
  c.header('Set-Cookie', buildRefreshTokenCookie(refreshToken, connectionSecure), { append: true });
  c.header('Set-Cookie', buildCsrfTokenCookie(csrfToken, connectionSecure), { append: true });
}

export function installAuthorizedUserSessionCookies(c: Context, issued: AuthorizedUserSession): void {
  setRefreshTokenCookie(c, issued.refreshToken);
}

export function clearRefreshTokenCookie(c: Context): void {
  // Derive from the same request so the clearing cookie's attributes match the
  // set cookie's within this transport (a `Secure` clear sent over HTTP would
  // itself be ignored by the browser, stranding the cookie).
  const connectionSecure = isRequestConnectionSecure(c);
  c.header('Set-Cookie', buildClearRefreshTokenCookie(connectionSecure), { append: true });
  c.header('Set-Cookie', buildClearCsrfTokenCookie(connectionSecure), { append: true });
}

export function getCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const target = `${name}=`;

  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(target)) {
      const value = trimmed.slice(target.length);
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
  }

  return null;
}

export function resolveRefreshToken(c: Context): string | null {
  return getCookieValue(c.req.header('cookie'), REFRESH_COOKIE_NAME);
}

// ============================================
// CORS / CSRF helpers
// ============================================

export function getAllowedOrigins(): Set<string> {
  const configuredOrigins = (process.env.CORS_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  // Gate dev-only origins on environment, mirroring corsOrigins.ts.
  // In production, do NOT merge localhost defaults unless
  // CORS_INCLUDE_DEFAULT_ORIGINS=true is explicitly set.
  const nodeEnv = process.env.NODE_ENV ?? 'development';
  const includeDefaults = shouldIncludeDefaultOrigins(nodeEnv);
  const defaults = includeDefaults ? DEFAULT_ALLOWED_ORIGINS : [];

  return new Set<string>([...defaults, ...configuredOrigins]);
}

export function isAllowedOrigin(origin: string): boolean {
  const allowList = getAllowedOrigins();
  if (allowList.has(origin)) {
    return true;
  }

  if (process.env.NODE_ENV !== 'production') {
    try {
      const parsed = new URL(origin);
      if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
        return true;
      }
    } catch {
      return false;
    }
  }

  return false;
}

export function validateCookieCsrfRequest(c: Context): string | null {
  const csrfHeader = c.req.header(CSRF_HEADER_NAME)?.trim();
  if (!csrfHeader || csrfHeader.length === 0) {
    return 'Missing CSRF header';
  }

  const csrfCookie = getCookieValue(c.req.header('cookie'), CSRF_COOKIE_NAME);
  if (!csrfCookie) {
    // Backward compatibility for non-browser clients that do not expose cookie APIs.
    // Browsers are still protected by Origin/Sec-Fetch-Site checks below.
    const hasOrigin = Boolean(c.req.header('origin'));
    const fetchSite = c.req.header('sec-fetch-site');
    const isBrowserSignal = hasOrigin || Boolean(fetchSite);
    if (csrfHeader === '1' && !isBrowserSignal) {
      return null;
    }
    return 'Missing CSRF cookie';
  }
  if (!safeCompareTokens(csrfHeader, csrfCookie)) {
    return 'Invalid CSRF token';
  }

  // A same-origin request (SSH tunnel / LAN name that is not the configured
  // public URL) is not CSRF even when its Origin is outside the allowlist —
  // see isSameOriginRequest.
  const origin = c.req.header('origin');
  if (origin && !isAllowedOrigin(origin) && !isSameOriginRequest(c, origin)) {
    return 'Invalid request origin';
  }

  // Defense-in-depth: block cross-site requests when the browser provides Sec-Fetch-Site
  const fetchSite = c.req.header('sec-fetch-site');
  if (fetchSite) {
    const normalized = fetchSite.toLowerCase();
    if (normalized !== 'same-origin' && normalized !== 'same-site') {
      return 'Cross-site request blocked';
    }
  }

  return null;
}

/** Terminal browser mutations never accept the legacy non-browser sentinel. */
export function validateStrictCookieCsrfRequest(c: Context): string | null {
  const csrfHeader = c.req.header(CSRF_HEADER_NAME)?.trim();
  if (!csrfHeader) return 'Missing CSRF header';

  const csrfCookie = getCookieValue(c.req.header('cookie'), CSRF_COOKIE_NAME);
  if (!csrfCookie) return 'Missing CSRF cookie';
  if (csrfHeader === '1' || csrfCookie === '1' || !safeCompareTokens(csrfHeader, csrfCookie)) {
    return 'Invalid CSRF token';
  }

  const origin = c.req.header('origin');
  if (!origin) return 'Missing request origin';
  if (!isAllowedOrigin(origin) && !isSameOriginRequest(c, origin)) return 'Invalid request origin';

  const fetchSite = c.req.header('sec-fetch-site');
  if (fetchSite) {
    const normalized = fetchSite.toLowerCase();
    if (normalized !== 'same-origin' && normalized !== 'same-site') {
      return 'Cross-site request blocked';
    }
  }
  return null;
}

function safeCompareTokens(headerToken: string, cookieToken: string): boolean {
  const headerBuffer = Buffer.from(headerToken, 'utf8');
  const cookieBuffer = Buffer.from(cookieToken, 'utf8');
  if (headerBuffer.length !== cookieBuffer.length) {
    return false;
  }
  return timingSafeEqual(headerBuffer, cookieBuffer);
}

// ============================================
// Token helpers
// ============================================

export function toPublicTokens(tokens: { accessToken: string; expiresInSeconds: number }): PublicTokenPayload {
  return {
    accessToken: tokens.accessToken,
    expiresInSeconds: tokens.expiresInSeconds
  };
}

// ============================================
// MFA crypto helpers
// ============================================

export function encryptMfaSecret(secret: string | null | undefined): string | null {
  return encryptMfaTotpSecret(secret);
}

export function decryptMfaSecret(secret: string | null | undefined): string | null {
  if (!secret) return null;
  try {
    return decryptMfaTotpSecret(secret);
  } catch (error) {
    console.error('[auth] Failed to decrypt MFA secret — user may need to re-enroll MFA:', error);
    return null;
  }
}

export function decryptMfaSecretForMigration(secret: string | null | undefined): MfaSecretDecryptionResult {
  if (!secret) return { plaintext: null, migratedSecret: null };
  try {
    return decryptMfaTotpSecretForMigration(secret);
  } catch (error) {
    console.error('[auth] Failed to decrypt MFA secret — user may need to re-enroll MFA:', error);
    return { plaintext: null, migratedSecret: null };
  }
}

export function getRecoveryCodePepper(): string {
  return getRecoveryCodePepperFromService();
}

export function hashRecoveryCode(code: string): string {
  return hashRecoveryCodeWithKdf(code);
}

export function hashRecoveryCodes(codes: string[]): string[] {
  return hashRecoveryCodesWithKdf(codes);
}

// ============================================
// Pending MFA session helpers (SR2-06)
// ============================================

export interface PendingMfaRecord {
  userId: string;
  mfaMethod: 'totp' | 'sms' | 'passkey';
  passkeyAvailable: boolean;
  recoveryAvailable: boolean;
  authEpoch: number;
  mfaEpoch: number;
  transitionId: string;
  browserGeneration: number;
  statusExpectation: string;
  allowedMethods: { totp: boolean; sms: boolean; passkey: boolean };
  expiresAt: number;
  /**
   * #4067: set when this MFA step is the continuation of a link-on-first-SSO-
   * login ceremony (the sso:pendinglink token hash). On successful factor
   * verification the completion endpoints finalize the SSO link + SSO-style
   * mint instead of the password-login mint.
   */
  ssoLinkTokenHash?: string;
}

/**
 * Strict parse of a `mfa:pending:<tempToken>` value. Returns null for the
 * legacy bare-userId form or any record missing the epoch/status binding
 * (SR2-06): those predate this rollout and must force a fresh login rather than
 * complete with no live re-check.
 */
export function parsePendingMfa(raw: string): PendingMfaRecord | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null; // legacy bare-userId string
  }
  const method = parsed.mfaMethod;
  const am = parsed.allowedMethods as Record<string, unknown> | undefined;
  const isNonNegativeInteger = (value: unknown): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value >= 0;
  if (
    typeof parsed.userId !== 'string' ||
    (method !== 'totp' && method !== 'sms' && method !== 'passkey') ||
    typeof parsed.passkeyAvailable !== 'boolean' ||
    typeof parsed.recoveryAvailable !== 'boolean' ||
    !isNonNegativeInteger(parsed.authEpoch) ||
    !isNonNegativeInteger(parsed.mfaEpoch) ||
    typeof parsed.transitionId !== 'string' ||
    !isNonNegativeInteger(parsed.browserGeneration) ||
    typeof parsed.statusExpectation !== 'string' ||
    typeof parsed.expiresAt !== 'number' ||
    !Number.isFinite(parsed.expiresAt) ||
    parsed.expiresAt <= Date.now() ||
    !am || typeof am !== 'object' ||
    typeof am.totp !== 'boolean' ||
    typeof am.sms !== 'boolean' ||
    typeof am.passkey !== 'boolean'
  ) {
    return null;
  }
  // #4067: a PRESENT-but-malformed link pointer must reject the whole record,
  // never be silently dropped — dropping it would downgrade an SSO-link
  // continuation into a plain password-login mint, on the one path whose
  // password check deliberately bypasses assertPasswordAuthAllowedBySso.
  if ('ssoLinkTokenHash' in parsed
      && (typeof parsed.ssoLinkTokenHash !== 'string' || parsed.ssoLinkTokenHash.length === 0)) {
    return null;
  }
  return {
    userId: parsed.userId,
    mfaMethod: method,
    passkeyAvailable: parsed.passkeyAvailable,
    recoveryAvailable: parsed.recoveryAvailable,
    authEpoch: parsed.authEpoch,
    mfaEpoch: parsed.mfaEpoch,
    transitionId: parsed.transitionId,
    browserGeneration: parsed.browserGeneration,
    statusExpectation: parsed.statusExpectation,
    allowedMethods: {
      totp: am.totp,
      sms: am.sms,
      passkey: am.passkey,
    },
    expiresAt: parsed.expiresAt,
    ...(typeof parsed.ssoLinkTokenHash === 'string' && parsed.ssoLinkTokenHash.length > 0
      ? { ssoLinkTokenHash: parsed.ssoLinkTokenHash }
      : {}),
  };
}

/**
 * Compare a pending record against the live user row. MFA assurance is valid
 * only for the current MFA config + status (invariants 6/7). Any factor change
 * bumps mfa_epoch; any account-wide change bumps auth_epoch; a suspend flips
 * status — all of which must invalidate an in-flight MFA session.
 */
export function evaluatePendingMfa(
  record: PendingMfaRecord,
  live: { status: string; authEpoch: number; mfaEpoch: number },
): { ok: true } | { ok: false; reason: 'expired' | 'epoch_mismatch' | 'status_changed' } {
  if (record.expiresAt <= Date.now()) return { ok: false, reason: 'expired' };
  if (record.authEpoch !== live.authEpoch || record.mfaEpoch !== live.mfaEpoch) {
    return { ok: false, reason: 'epoch_mismatch' };
  }
  if (live.status !== 'active' || record.statusExpectation !== live.status) {
    return { ok: false, reason: 'status_changed' };
  }
  return { ok: true };
}

export type PendingMfaVerificationMethod = 'totp' | 'sms' | 'recovery';

export type PendingMfaMethodVerdict =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'pending_method_not_allowed'
        | 'factor_not_enrolled'
        | 'recovery_not_available'
        | 'live_policy_disallowed';
      terminal: boolean;
    };

/**
 * Authorize a client-selected MFA continuation against both the immutable
 * challenge snapshot and live account policy/enrollment. Only live-policy
 * drift is terminal; an unavailable selection reveals no authority and may
 * be retried with another method from the same challenge.
 */
export function evaluatePendingMfaMethod(
  pending: PendingMfaRecord,
  method: PendingMfaVerificationMethod,
  liveUser: TotpFactorRow & { phoneNumber: string | null },
  liveAllowedMethods: PendingMfaRecord['allowedMethods'],
): PendingMfaMethodVerdict {
  if (method === 'recovery') {
    return pending.recoveryAvailable
      ? { ok: true }
      : { ok: false, reason: 'recovery_not_available', terminal: false };
  }

  if (!pending.allowedMethods[method]) {
    return { ok: false, reason: 'pending_method_not_allowed', terminal: false };
  }

  const enrolled = method === 'totp'
    ? hasActiveTotpFactor(liveUser)
    : liveUser.mfaMethod === 'sms' && Boolean(liveUser.phoneNumber);
  if (!enrolled) {
    return { ok: false, reason: 'factor_not_enrolled', terminal: false };
  }

  if (!liveAllowedMethods[method]) {
    return { ok: false, reason: 'live_policy_disallowed', terminal: true };
  }

  return { ok: true };
}

// ============================================
// Invite token helpers
// ============================================

// The staff invite grant service owns these keys (services/staffInviteGrant.ts).
export { hashInviteToken, inviteRedisKey, inviteUserRedisKey } from '../../services/staffInviteGrant';

// ============================================
// Error response helpers
// ============================================

export function genericAuthError() {
  return { error: 'Invalid email or password', code: ERROR_CODES.INVALID_CREDENTIALS };
}

export function registrationDisabledResponse(c: Context): Response {
  return c.json({ error: 'Not Found' }, 404);
}

export function mfaDisabledResponse(c: Context): Response {
  return c.json({ error: 'Not Found' }, 404);
}

// ============================================
// Token/session helpers
// ============================================

export async function isTokenRevokedForUser(userId: string, tokenIssuedAt?: number): Promise<boolean> {
  return isUserTokenRevoked(userId, tokenIssuedAt);
}

export async function revokeCurrentRefreshTokenJti(c: Context, expectedUserId?: string): Promise<void> {
  const refreshToken = resolveRefreshToken(c);
  if (!refreshToken) {
    return;
  }

  const payload = await verifyToken(refreshToken);
  if (!payload || payload.type !== 'refresh' || !payload.jti) {
    return;
  }

  if (expectedUserId && payload.sub !== expectedUserId) {
    return;
  }

  await revokeRefreshTokenJti(payload.jti);
}

// ============================================
// User context helpers
// ============================================

/**
 * Thrown by resolveCurrentUserTokenContext when a user has no partner or org
 * membership and is NOT a platform admin. Such a principal must never be issued
 * a token (it would otherwise default to scope:'system', which short-circuits
 * RLS to full cross-tenant access). Login entry points map this to a generic
 * 401. (security review #2)
 */
export class NoTenantMembershipError extends Error {
  constructor(userId: string) {
    super(`User ${userId} has no tenant membership and is not a platform admin`);
    this.name = 'NoTenantMembershipError';
  }
}

export async function resolveCurrentUserTokenContext(userId: string): Promise<UserTokenContext> {
  return runWithSystemDbAccess(async () => {
    let roleId: string | null = null;
    let partnerId: string | null = null;
    let orgId: string | null = null;
    let scope: 'system' | 'partner' | 'organization' = 'system';

    let partnerUsersTable:
      | { partnerId?: unknown; roleId?: unknown; userId?: unknown }
      | undefined;
    try {
      partnerUsersTable = partnerUsers as unknown as { partnerId?: unknown; roleId?: unknown; userId?: unknown } | undefined;
    } catch {
      partnerUsersTable = undefined;
    }

    if (partnerUsersTable?.partnerId && partnerUsersTable?.roleId && partnerUsersTable?.userId) {
      const [partnerAssoc] = await db
        .select({
          partnerId: partnerUsers.partnerId,
          roleId: partnerUsers.roleId
        })
        .from(partnerUsers)
        .where(eq(partnerUsers.userId, userId))
        .limit(1);

      if (partnerAssoc?.partnerId && partnerAssoc?.roleId) {
        await assertActiveTenantContext({
          scope: 'partner',
          partnerId: partnerAssoc.partnerId,
          orgId: null
        });
        return {
          roleId: partnerAssoc.roleId,
          partnerId: partnerAssoc.partnerId,
          orgId: null,
          scope: 'partner'
        };
      }
    }

    let organizationUsersTable:
      | { orgId?: unknown; roleId?: unknown; userId?: unknown }
      | undefined;
    try {
      organizationUsersTable = organizationUsers as unknown as { orgId?: unknown; roleId?: unknown; userId?: unknown } | undefined;
    } catch {
      organizationUsersTable = undefined;
    }

    if (organizationUsersTable?.orgId && organizationUsersTable?.roleId && organizationUsersTable?.userId) {
      const [orgAssoc] = await db
        .select({
          orgId: organizationUsers.orgId,
          roleId: organizationUsers.roleId
        })
        .from(organizationUsers)
        .where(eq(organizationUsers.userId, userId))
        .limit(1);

      if (orgAssoc?.orgId && orgAssoc?.roleId) {
        orgId = orgAssoc.orgId;
        roleId = orgAssoc.roleId;
        scope = 'organization';

        const [org] = await db
          .select({ partnerId: organizations.partnerId })
          .from(organizations)
          .where(eq(organizations.id, orgAssoc.orgId))
          .limit(1);

        partnerId = org?.partnerId ?? null;
        await assertActiveTenantContext({
          scope: 'organization',
          partnerId,
          orgId
        });
      }
    }

    // No partner or org membership resolved. The ONLY legitimate membership-less
    // system-scope principal is a platform admin; every other such user is an
    // orphaned / partially-provisioned account (e.g. the #1367 class). Handing
    // them the default scope:'system' grants full cross-tenant access because
    // the RLS helpers (breeze_has_org_access/_partner_access) short-circuit TRUE
    // for system scope. Fail closed unless the user is a platform admin.
    // (security review #2)
    if (scope === 'system') {
      const [u] = await db
        .select({ isPlatformAdmin: users.isPlatformAdmin })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      if (u?.isPlatformAdmin !== true) {
        throw new NoTenantMembershipError(userId);
      }
    }

    return { roleId, partnerId, orgId, scope };
  });
}

/**
 * Thrown by resolveSessionTokenContextForRefresh when the user no longer holds
 * a membership on the exact tenant axis the session was minted with (or the
 * presented claims do not name one). The session must end; it never moves to
 * another axis.
 */
export class SessionTenantAxisError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionTenantAxisError';
  }
}

/** The tenant axis recorded in a signed refresh token at mint time. */
export type MintedSessionAxis = Readonly<{
  scope: unknown;
  orgId: unknown;
  partnerId: unknown;
}>;

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Membership reads for a refresh run under system scope even when a caller is
 * already inside a narrower request context: there, the nested system wrapper
 * would reuse the ambient context, RLS could hide the membership row, and an
 * empty read would be taken as a lost membership (revoking a valid family).
 * Same pattern as services/tenantStatus.ts readAsSystem.
 */
function readSessionMembershipAsSystem<T>(fn: () => Promise<T>): Promise<T> {
  const ambient = dbModule.getCurrentDbAccessContext();
  if (ambient && ambient.scope !== 'system') {
    return dbModule.runOutsideDbContext(() => runWithSystemDbAccess(fn));
  }
  return runWithSystemDbAccess(fn);
}

/**
 * Token context for a refresh: the same scope and tenant the session was
 * minted with, re-validated against live state.
 *
 * resolveCurrentUserTokenContext picks an axis for a NEW sign-in (partner
 * membership first, then any org membership). A refresh must not re-pick: an
 * organization session minted by that org's SSO provider stays on that org
 * even when the user also holds a partner membership or another org's
 * membership. The axis comes from the signed refresh token (the family row
 * does not record it); the role and the org's owning partner are re-read, so
 * role changes still take effect on refresh.
 *
 * Throws SessionTenantAxisError when the membership on that exact axis is
 * gone (or a system session's user now holds any membership),
 * TenantInactiveError when a partner/organization tenant is no longer active,
 * and NoTenantMembershipError for a system session whose user is no longer a
 * platform admin.
 */
export async function resolveSessionTokenContextForRefresh(
  userId: string,
  minted: MintedSessionAxis,
): Promise<UserTokenContext> {
  if (minted.scope === 'system') {
    // A system session exists only for a platform admin with no tenant
    // membership. Re-derive and require the same answer: a platform admin who
    // has since gained a membership signs in again rather than keeping
    // system scope that a fresh sign-in would not grant.
    let context: UserTokenContext;
    try {
      context = await resolveCurrentUserTokenContext(userId);
    } catch (err) {
      // The resolver only checks tenant status after finding a membership, so
      // an inactive tenant here means the admin now holds one: the system
      // session can never be re-issued, inactive tenant or not.
      if (err instanceof TenantInactiveError) {
        throw new SessionTenantAxisError('System session user now holds a tenant membership');
      }
      throw err;
    }
    if (context.scope !== 'system') {
      throw new SessionTenantAxisError('System session user now holds a tenant membership');
    }
    return context;
  }

  if (minted.scope === 'partner') {
    if (!nonEmptyString(minted.partnerId)) {
      throw new SessionTenantAxisError('Partner session names no partner');
    }
    const partnerId = minted.partnerId;
    return readSessionMembershipAsSystem(async () => {
      const [membership] = await db
        .select({ roleId: partnerUsers.roleId })
        .from(partnerUsers)
        .where(and(eq(partnerUsers.userId, userId), eq(partnerUsers.partnerId, partnerId)))
        .limit(1);
      if (!membership?.roleId) {
        throw new SessionTenantAxisError('Partner membership for this session is gone');
      }
      await assertActiveTenantContext({ scope: 'partner', partnerId, orgId: null });
      return { roleId: membership.roleId, partnerId, orgId: null, scope: 'partner' as const };
    });
  }

  if (minted.scope === 'organization') {
    if (!nonEmptyString(minted.orgId)) {
      throw new SessionTenantAxisError('Organization session names no organization');
    }
    const orgId = minted.orgId;
    return readSessionMembershipAsSystem(async () => {
      const [membership] = await db
        .select({ roleId: organizationUsers.roleId })
        .from(organizationUsers)
        .where(and(eq(organizationUsers.userId, userId), eq(organizationUsers.orgId, orgId)))
        .limit(1);
      if (!membership?.roleId) {
        throw new SessionTenantAxisError('Organization membership for this session is gone');
      }
      // The owning partner is re-read, never taken from the token: older
      // organization tokens carry no partnerId, and the issuer pins it anyway.
      const [org] = await db
        .select({ partnerId: organizations.partnerId })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .limit(1);
      const partnerId = org?.partnerId ?? null;
      await assertActiveTenantContext({ scope: 'organization', partnerId, orgId });
      return { roleId: membership.roleId, partnerId, orgId, scope: 'organization' as const };
    });
  }

  throw new SessionTenantAxisError('Session names an unknown scope');
}

export async function resolveUserAuditOrgId(userId: string): Promise<string | null> {
  return runWithSystemDbAccess(async () => {
    try {
      const orgUsersTable = organizationUsers as unknown as { orgId?: unknown; userId?: unknown } | undefined;
      if (!orgUsersTable?.orgId || !orgUsersTable?.userId) {
        return null;
      }

      // Savepoint: the catch is inside the context, so without one the failure
      // rethrows when the context's transaction ends (#11225).
      const [orgAssoc] = await dbModule.withDbTransaction(() => db
        .select({ orgId: organizationUsers.orgId })
        .from(organizationUsers)
        .where(eq(organizationUsers.userId, userId))
        .limit(1));

      return orgAssoc?.orgId ?? null;
    } catch (err) {
      console.error('[audit] Failed to resolve orgId for user:', userId, err);
      return null;
    }
  });
}

// ============================================
// Audit helpers
// ============================================

export function writeAuthAudit(
  c: RequestLike,
  opts: {
    orgId?: string;
    partnerId?: string;
    action: string;
    result: AuditResult;
    reason?: string;
    userId?: string;
    email?: string;
    name?: string;
    details?: Record<string, unknown>;
  }
): void {
  createAuditLogAsync({
    orgId: opts.orgId,
    partnerId: opts.partnerId,
    actorType: opts.userId ? 'user' : 'system',
    actorId: opts.userId ?? ANONYMOUS_ACTOR_ID,
    actorEmail: opts.email,
    action: opts.action,
    resourceType: 'user',
    resourceId: opts.userId,
    resourceName: opts.name,
    details: {
      ...opts.details,
      reason: opts.reason
    },
    ipAddress: getClientIP(c),
    userAgent: c.req.header('user-agent'),
    result: opts.result
  });
}

export async function auditUserLoginFailure(
  c: RequestLike,
  opts: {
    userId: string;
    email?: string;
    name?: string;
    reason: string;
    result?: 'failure' | 'denied';
    details?: Record<string, unknown>;
  }
): Promise<void> {
  const orgId = await resolveUserAuditOrgId(opts.userId);

  recordFailedLogin(opts.reason, orgId);

  writeAuthAudit(c, {
    orgId: orgId ?? undefined,
    action: 'user.login.failed',
    result: opts.result ?? 'failure',
    reason: opts.reason,
    userId: opts.userId,
    email: opts.email,
    name: opts.name,
    details: opts.details
  });
}

export function auditLogin(
  c: RequestLike,
  opts: { orgId: string | null; partnerId?: string | null; userId: string; email: string; name: string; mfa: boolean; scope: string; ip: string; method?: string }
): void {
  createAuditLogAsync({
    orgId: opts.orgId ?? undefined,
    // Partner-axis rows (orgId null) must carry partnerId or they are
    // invisible in the partner audit view; persistAuditLog drops it when orgId is set.
    partnerId: opts.partnerId ?? undefined,
    actorId: opts.userId,
    actorEmail: opts.email,
    action: 'user.login',
    resourceType: 'user',
    resourceId: opts.userId,
    resourceName: opts.name,
    details: { method: opts.method ?? 'password', mfa: opts.mfa, scope: opts.scope },
    ipAddress: opts.ip,
    userAgent: c.req.header('user-agent'),
    result: 'success'
  });
}

/**
 * Check if a user requires the first-login setup wizard.
 * Triggers for the bootstrap admin on first login (before they complete setup).
 * New partner registrations get their org/site created at registration time
 * and have setupCompletedAt set, so they skip the wizard.
 */
export function userRequiresSetup(user: {
  setupCompletedAt: Date | string | null;
  email: string;
  preferences?: unknown;
}): boolean {
  if (user.setupCompletedAt) return false;

  if (user.email === 'admin@breeze.local') return true;

  if (
    user.preferences &&
    typeof user.preferences === 'object' &&
    !Array.isArray(user.preferences) &&
    (user.preferences as { bootstrapSetupRequired?: unknown }).bootstrapSetupRequired === true
  ) {
    return true;
  }

  return false;
}
