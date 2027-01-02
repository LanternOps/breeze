import { Hono, type Context } from 'hono';
import { ERROR_CODES } from '@breeze/shared';
import { zValidator } from '../../lib/validation';
import { eq } from 'drizzle-orm';
import * as dbModule from '../../db';
import { users } from '../../db/schema';
import {
  verifyToken,
  verifyPassword,
  rateLimiter,
  refundRateLimitEntries,
  loginLimiter,
  getRefreshRateLimit,
  getRefreshRateWindowSeconds,
  getRedis,
  lookupRefreshTokenJti,
  revokeAllUserTokens,
  revokeRefreshTokenJti,
  markRefreshTokenJtiRotated,
  wasRefreshTokenJtiRecentlyRotated,
  revokeFamily,
  isFamilyRevoked,
  touchFamilyLastUsed,
  isTokenIssuedBeforePasswordChange,
  reserveAccountAttempt,
  releaseAccountAttempt,
  clearAccountFailures,
  getAccountLockoutWindowSeconds,
  getUserEpochs,
  getRefreshFamily,
  beginAuthIssuance,
  finishAuthIssuance,
  cancelAuthIssuance,
  assertAuthIssuanceCapability,
  AuthBindingRotationRequiredError,
  AuthBindingUnavailableError,
  AuthIssuanceConflictError,
  AuthIssuanceCapabilityError,
  RefreshTokenCurrentnessError,
  issueUserSession,
  bindIssuedUserSession,
  type AuthIssuanceCapability,
  type AuthorizedUserSession,
  type UserSessionIdentity,
} from '../../services';
import { advanceUserEpochs } from '../../services/authLifecycle';
import { resolveNoFactorSessionMfa } from '../../services/mfaAssuranceSource';
import { endSignedOutDesktops } from '../../services/deliberateSignOut';
import { performOrdinaryTerminalLogout } from '../../services/terminalLogout';
import { getEmailService } from '../../services/email';
import { issuePasswordResetGrant } from '../../services/passwordResetGrant';
import { createAuditLogAsync } from '../../services/auditService';
import { recordFailedLogin } from '../../services/anomalyMetrics';
import { rateLimitIpKey } from '../../services/clientIp';
import { TenantInactiveError } from '../../services/tenantStatus';
import { nanoid } from 'nanoid';
import { ENABLE_2FA, loginSchema } from './schemas';
import { auditSignOut, noteLateSignOut, readSignOutTrigger, signingOut, signOutAuthMiddleware } from './signOut';
import {
  getClientIP,
  getClientRateLimitKey,
  installAuthorizedUserSessionCookies,
  clearRefreshTokenCookie,
  resolveRefreshToken,
  validateCookieCsrfRequest,
  toPublicTokens,
  genericAuthError,
  isTokenRevokedForUser,
  revokeCurrentRefreshTokenJti,
  resolveCurrentUserTokenContext,
  resolveSessionTokenContextForRefresh,
  NoTenantMembershipError,
  SessionTenantAxisError,
  auditUserLoginFailure,
  auditLogin,
  userRequiresSetup,
  userHasUsablePasskey,
  authResponseFloorPromise,
  mintLoginRegisterGrant,
  validateStrictCookieCsrfRequest,
  hasActiveTotpFactor,
} from './helpers';
import { installAuthBindingReplacement, requestAuthBinding } from './binding';
import { assertPasswordAuthAllowedBySso, SsoPasswordAuthRequiredError } from './ssoPolicy';
import { readMobileDeviceId, carryForwardBinding } from '../../services/mobileDeviceBinding';
import { enforceIpAllowlist, IP_NOT_ALLOWED_BODY, isBlocked } from '../../services/ipAllowlist';
import { captureException } from '../../services/sentry';
import { cfAccessLoginMiddleware } from '../../middleware/cfAccessLogin';
import { getBoundMobileDeviceBlock, mobileDeviceBlockedResponse } from '../../middleware/mobileDeviceBlocked';
import { dbWriteExpectingRows } from '../../db/dbWriteExpectingRows';
import { getEffectiveMfaPolicy } from '../../services/mfaPolicy';
import { waitForAuthTransitionFinalizationTestBarrier } from './authTransitionTestControl';
import { getDummyPasswordHash } from '../../services/password';

const { db, withSystemDbAccessContext } = dbModule;

// The user-not-found branch verifies against a dummy argon2id hash
// (getDummyPasswordHash, services/password.ts — shared with the portal login)
// so response timing does not reveal whether an email exists.

// Task 11: floor-the-clock timing equalizer for /login (audit finding H-4).
//
// The dummy-argon2 verify above equalizes the *password-check phase*. But
// the slowest legitimate denial path (real user with SSO-only enforcement
// or inactive tenant) ALSO runs resolveCurrentUserTokenContext(), which
// does multiple DB joins across partner_users / organization_users /
// organizations / sso_providers — adding ~30-80ms over the cheap
// "unknown email" branch. That delta is observable by a remote attacker
// and lets them distinguish "real user with SSO enforced" from "no such
// user" by measuring response latency.
//
// Rather than try to dummy-resolve a sentinel context on the miss branch
// (fragile — any new denial branch added later silently regresses the
// equalization), we floor the entire handler's wall-clock latency at a
// fixed budget. Every response (success, 401, 429, MFA-required) waits
// until the shared AUTH_RESPONSE_FLOOR_MS budget has elapsed.
//
// SR2-22 shares this exact equalizer (now `authResponseFloorPromise` in
// ./helpers) with /forgot-password rather than defining a second one.
const loginResponseFloorPromise = authResponseFloorPromise;

function authIssuanceAdmissionError(c: Context, error: unknown): Response | null {
  if (error instanceof AuthBindingRotationRequiredError) {
    installAuthBindingReplacement(c, error.replacement);
    return c.json({
      error: error.message,
      reason: 'auth_binding_rotation_required',
    }, 428);
  }
  if (
    error instanceof AuthBindingUnavailableError
    || error instanceof AuthIssuanceConflictError
    || error instanceof AuthIssuanceCapabilityError
  ) {
    return c.json({ error: 'Authentication issuance unavailable' }, 409);
  }
  return null;
}

// POST /refresh ONLY. Losing #4097's per-binding issuance lease raises an
// AuthIssuanceConflictError, which declares itself `retryable` — on this route
// it is the same benign concurrent-refresh race the handler already answers
// two other ways with 401 `refresh_raced`: the loser retries and picks up the
// winner's rotated cookie. The shared helper flattens that retryability into a
// bare 409 that clients can only read as a terminal auth failure, which logged
// users out on every org switch (full reload, whose bootstrap refresh races the
// pre-reload one the unload aborted client-side but the server is still
// executing under the lease). Deliberately NOT applied to /login, /mfa or
// /invite — they have no refresh cookie to retry with, so 409 stays right
// there. AuthBindingUnavailableError and AuthIssuanceCapabilityError keep their
// 409 here too: those are verdicts (a logout won), not races.
function refreshIssuanceAdmissionError(c: Context, error: unknown): Response | null {
  if (error instanceof AuthIssuanceConflictError) {
    return c.json({ error: 'Refresh already in progress', reason: 'refresh_raced' }, 401);
  }
  return authIssuanceAdmissionError(c, error);
}

// Task 10 helper: the account has just been locked (a wrong password on the
// attempt that reached the limit, see reserveAccountAttempt's reachesLimit):
// fire the security notification email + audit event. Exactly one attempt
// reaches the limit each time the counter climbs to it, so this fires once per
// lock. Called fire-and-forget so
// the user still gets their 401 promptly.
// Exported for the #4067 SSO link-confirm ceremony and the signup-link
// password confirmation, which are password oracles of the same class as
// /login and share the same lockout escalation (audit + notify email + reset
// envelope), not just the counter.
export async function notifyAccountLocked(
  c: Context,
  user: { id: string; email: string; name?: string | null },
  consecutiveFailures: number
): Promise<void> {
  try {
    // Audit the lockout itself (separate from the normal `user.login.failed`
    // audit row that the caller already emits). Lets ops correlate the
    // lockout event with the surrounding failure pattern.
    void auditUserLoginFailure(c, {
      userId: user.id,
      email: user.email,
      name: user.name ?? undefined,
      reason: 'account_locked',
      result: 'denied',
      details: {
        method: 'password',
        consecutiveFailures,
        action: 'auth.login.account_locked',
        lockoutWindowSeconds: getAccountLockoutWindowSeconds()
      }
    });

    // Mint a single-use password-reset token + URL so the email gives the
    // user a path back in without waiting out the lockout window. Reuses
    // the same `reset:<hash>` Redis convention as /forgot-password. 1h TTL
    // matches that endpoint.
    //
    // SR2-08: same generation+email envelope as /forgot-password. Pre-auth
    // path (no ambient DB context) — wrap the epoch advance in the system
    // context, same reasoning as /forgot-password.
    // The grant is sealed by the API (services/passwordResetGrant.ts), the
    // same writer the forgot-password worker uses. Without Redis the link
    // carries a token that names no grant, exactly as before.
    let resetToken = nanoid(48);
    const redis = getRedis();
    if (redis) {
      // The generation and its link in one transaction, as the forgot-password
      // mail does: a link stored later than a newer generation would end the
      // newer link without working itself.
      resetToken = await withSystemDbAccessContext(async () => {
        const gen = await db.transaction(async (tx) => advanceUserEpochs(tx, user.id, { passwordReset: true }));
        return issuePasswordResetGrant(redis, {
          userId: user.id,
          passwordResetEpoch: gen.passwordResetEpoch,
          // The lockout path only has the user's live email (not a
          // request-supplied address) — this is always the current one.
          email: user.email.toLowerCase(),
        });
      });
    }
    const appBaseUrl = (process.env.DASHBOARD_URL || process.env.PUBLIC_APP_URL || 'http://localhost:4321').replace(/\/$/, '');
    const resetUrl = `${appBaseUrl}/reset-password?token=${encodeURIComponent(resetToken)}`;

    const emailService = getEmailService();
    if (emailService) {
      try {
        await emailService.sendAccountLocked({
          to: user.email,
          name: user.name ?? undefined,
          resetUrl,
          lockoutMinutes: Math.round(getAccountLockoutWindowSeconds() / 60)
        });
      } catch (err) {
        console.error('[auth] Failed to send account-locked email:', err);
      }
    } else {
      console.warn('[auth] Email service not configured; account-locked email was not sent');
    }
  } catch (err) {
    console.error('[auth] notifyAccountLocked failed:', err);
  }
}

export const loginRoutes = new Hono();

// Login. cfAccessLoginMiddleware runs first; on a valid Cloudflare Access JWT
// it short-circuits with a minted session. On any failure (trust disabled,
// header absent, invalid JWT, JWKS down, user not found, etc.) it calls
// next() and the password handler below validates the body normally.
// See Discussion #702 and apps/api/src/middleware/cfAccessLogin.ts.
loginRoutes.post('/login', cfAccessLoginMiddleware, zValidator('json', loginSchema), async (c) => {
  const { email, password } = c.req.valid('json');
  const ip = getClientIP(c);
  const rateLimitClient = getClientRateLimitKey(c);
  const normalizedEmail = email.toLowerCase();

  // Task 11: kick off the timing-floor promise at the very top so every
  // branch below — including the cheap "no Redis" 503 and the cheap
  // "unknown email" 401 — is measured against the same starting line.
  // Every return path awaits this before responding; the 503 (Redis-down)
  // branch awaits it too so attackers can't observationally distinguish
  // "Redis is down right now" from any other denial outcome.
  const floorPromise = loginResponseFloorPromise();
  // Rate limit by IP + email combination - fail closed for security
  // In E2E mode, skip rate limiting entirely
  const e2eMode = process.env.E2E_MODE === '1' || process.env.E2E_MODE === 'true';
  if (!e2eMode) {
    const redis = getRedis();
    if (!redis) {
      await floorPromise;
      return c.json({ error: 'Service temporarily unavailable' }, 503);
    }

    // First, IP-only bucket — guards against credential stuffing where the
    // attacker rotates email each attempt to keep the per-(IP,email) bucket
    // fresh. Tightened in Task 10 from 30 to 10 attempts per 5min per IP:
    // an RMM admin console has no legitimate use-case for double-digit
    // login attempts in 5 minutes from one IP, and against a moderate
    // botnet (50 IPs × 10/5min = 6,000/hr vs the prior 18,000/hr) this
    // is a meaningful cut. Real shared-NAT users still get 10 attempts
    // before they're forced to wait — well above any human's miss rate.
    const ipRateKey = `login:ip:${rateLimitIpKey(ip)}`;
    const ipRateCheck = await rateLimiter(redis, ipRateKey, 10, 5 * 60);
    if (!ipRateCheck.allowed) {
      recordFailedLogin('rate_limited_ip');
      // Task 11: floor rate-limit responses too. Without this, the
      // attacker can detect whether they've crossed the per-IP bucket
      // (cheap rate-limit 429, ~5ms) vs the per-(IP,email) bucket
      // (cheap, ~5ms) vs a real password check (~200ms). Flooring keeps
      // all 4xx responses indistinguishable.
      await floorPromise;
      return c.json({
        error: 'Too many login attempts. Please try again later.',
        code: ERROR_CODES.RATE_LIMITED,
        retryAfter: Math.ceil((ipRateCheck.resetAt.getTime() - Date.now()) / 1000)
      }, 429);
    }

    const rateKey = `login:${rateLimitClient}:${normalizedEmail}`;
    const rateCheck = await rateLimiter(redis, rateKey, loginLimiter.limit, loginLimiter.windowSeconds);

    if (!rateCheck.allowed) {
      recordFailedLogin('rate_limited_account');
      await floorPromise;
      return c.json({
        error: 'Too many login attempts. Please try again later.',
        code: ERROR_CODES.RATE_LIMITED,
        retryAfter: Math.ceil((rateCheck.resetAt.getTime() - Date.now()) / 1000)
      }, 429);
    }
  }

  // Find user — pre-auth lookup, must run under system scope since no
  // request context has set breeze.scope yet. The `users` table is under
  // RLS; without this wrap the lookup returns empty for real emails under
  // breeze_app, and login would always 401 regardless of password.
  const [user] = await withSystemDbAccessContext(async () =>
    db
      .select()
      .from(users)
      .where(eq(users.email, normalizedEmail))
      .limit(1)
  );

  if (!user || !user.passwordHash) {
    // Constant-time response: run one argon2 verify against a dummy hash
    // so the handler's latency matches the found-user branch. This blunts
    // email enumeration via timing side-channel. We deliberately do NOT
    // bump the per-account failure counter here — that would let an
    // attacker lock arbitrary emails out of the system just by knowing
    // them, turning a security control into a DoS amplifier.
    await verifyPassword(await getDummyPasswordHash(), password).catch(() => false);
    if (user) {
      void auditUserLoginFailure(c, {
        userId: user.id,
        email: user.email,
        name: user.name,
        reason: 'password_auth_not_available',
        details: { method: 'password' }
      });
    }
    await floorPromise;
    return c.json(genericAuthError(), 401);
  }

  // Task 10: per-account lockout. Runs AFTER the user lookup so a locked vs
  // unlocked email isn't observable via timing — the timing already says
  // "this email exists" since we run a real argon2 verify below on the
  // user-found branch. DENYING the login even when the password is correct is
  // the whole point — a locked account means "we don't trust this session
  // right now", not "your password is wrong". The response shape is the
  // generic 401, but the denial stands. The lockout window expires
  // automatically; the user can also unblock themselves by completing a
  // password reset.
  //
  // The attempt is RESERVED before the password is checked (one atomic Redis
  // step), so concurrent guesses each take their own slot and at most
  // LOGIN_ACCOUNT_LOCKOUT_MAX password results are honoured per window. A
  // reservation past the limit is the locked case. Redis down or failing
  // denies (fail-closed), as the lockout check always has; the route already
  // answers 503 when there is no Redis client at all.
  //
  // The reservation is a FLAG, not an early return: the argon2 verify
  // below runs on every branch so a locked account is not measurably faster.
  const reservation = e2eMode
    ? { allowed: true, count: 0, reachesLimit: false }
    : await reserveAccountAttempt(getRedis(), normalizedEmail);

  // Verify password. Runs unconditionally — see the SR2-23 note above; the
  // result is discarded on the locked branch (a locked account is denied
  // regardless of whether the password was right).
  const validPassword = await verifyPassword(user.passwordHash, password);

  if (!reservation.allowed) {
    void auditUserLoginFailure(c, {
      userId: user.id,
      email: user.email,
      name: user.name,
      reason: 'account_locked',
      result: 'denied',
      details: { method: 'password' }
    });
    // SR2-23: the public response is the SAME generic 401 an unknown email or
    // a wrong password gets — same status, same body, same headers, floored on
    // the same clock. Unknown emails never lock (we deliberately do not count
    // their attempts — see the miss branch above), so a distinct body would
    // prove the address had an account without guessing the password.
    //
    // The owner is still told — out of band, in the lockout email that
    // notifyAccountLocked sends to the address itself, which is the only
    // channel that proves ownership. Ops still get the audit row + the
    // anomaly metric; only the public response carries no signal.
    //
    // Attempts made while locked are counted but never move the window's
    // expiry (set on the first attempt only), so trying again cannot keep an
    // account locked. No second notice is sent.
    await floorPromise;
    return c.json(genericAuthError(), 401);
  }

  if (!validPassword) {
    // Task 10: the attempt is already counted. If it was the one that reached
    // the limit, the account is now locked: fire the lockout-notice email and
    // audit row (once per window). Fire-and-forget — never blocks the
    // response (we still want the generic 401 to come back fast).
    if (!e2eMode && reservation.reachesLimit) {
      void notifyAccountLocked(c, user, reservation.count);
    }
    void auditUserLoginFailure(c, {
      userId: user.id,
      email: user.email,
      name: user.name,
      reason: 'invalid_password',
      details: { method: 'password' }
    });
    await floorPromise;
    return c.json(genericAuthError(), 401);
  }

  // The password was right: give the reserved attempt back so the counter
  // keeps measuring failed passwords only (a later denial below for account,
  // tenant or network state must not count toward the lock). A completed
  // sign-in still clears the counter further down.
  if (!e2eMode) {
    void releaseAccountAttempt(getRedis(), normalizedEmail);
  }

  // Check account status. Avoid response-content differentiation here: a
  // distinct 403 "Account is not active" lets attackers enumerate which
  // emails are valid + active vs suspended. Return the SAME generic 401
  // used for invalid creds, but keep the rich audit trail (status, reason)
  // so ops can still see why a real user was bounced.
  if (user.status !== 'active') {
    // #719 residual 2: auditUserLoginFailure feeds the anomaly metric
    // (recordFailedLogin) internally, so repeated inactive-account login
    // denials are alertable WITHOUT double-counting. Server-side counter
    // only — the response stays a generic 401, so this leaks nothing to
    // the client.
    void auditUserLoginFailure(c, {
      userId: user.id,
      email: user.email,
      name: user.name,
      reason: 'account_inactive',
      result: 'denied',
      details: { accountStatus: user.status, method: 'password' }
    });
    await floorPromise;
    return c.json(genericAuthError(), 401);
  }

  // Look up user's partner/org context
  let context;
  try {
    context = await resolveCurrentUserTokenContext(user.id);
    await assertPasswordAuthAllowedBySso(context);
  } catch (err) {
    if (
      !(err instanceof TenantInactiveError) &&
      !(err instanceof SsoPasswordAuthRequiredError) &&
      !(err instanceof NoTenantMembershipError)
    ) throw err;
    // #719 residual 2: auditUserLoginFailure feeds the anomaly metric
    // (recordFailedLogin) internally, so a sudden spike in inactive-tenant
    // denials (e.g. a billing-state change trapping a cohort of users) is
    // alertable WITHOUT double-counting. Metric only — the client still
    // gets the generic 401.
    void auditUserLoginFailure(c, {
      userId: user.id,
      email: user.email,
      name: user.name,
      reason: err instanceof SsoPasswordAuthRequiredError ? 'sso_required' : 'tenant_inactive',
      result: 'denied',
      details: { method: 'password' }
    });
    await floorPromise;
    return c.json(genericAuthError(), 401);
  }

  // Partner IP allowlist: block before issuing tokens so the login form shows
  // a precise error. Platform admins bypass; an untrusted/undeterminable
  // client IP now FAILS CLOSED (deny) inside enforceIpAllowlist (SR2-16).
  let ipDecision;
  try {
    ipDecision = await enforceIpAllowlist(c, {
      partnerId: context.partnerId,
      isPlatformAdmin: user.isPlatformAdmin === true,
      actorId: user.id,
      actorEmail: user.email,
    });
  } catch (err) {
    console.error('[auth] IP allowlist check failed during login:', err);
    captureException(err, c);
    await floorPromise;
    return c.json(genericAuthError(), 401);
  }
  if (isBlocked(ipDecision)) {
    void auditUserLoginFailure(c, {
      userId: user.id,
      email: user.email,
      name: user.name,
      reason: 'ip_not_allowed',
      result: 'denied',
      details: { method: 'password' },
    });
    await floorPromise;
    return c.json(IP_NOT_ALLOWED_BODY, 403);
  }

  let capability: AuthIssuanceCapability;
  try {
    capability = await beginAuthIssuance(requestAuthBinding(c));
    await waitForAuthTransitionFinalizationTestBarrier(c);
  } catch (error) {
    const response = authIssuanceAdmissionError(c, error);
    if (!response) throw error;
    await floorPromise;
    return response;
  }

  // Check if MFA is required. This happens after the SSO-only check so an
  // org-enforced SSO user cannot obtain an MFA temp token through password auth.
  if (ENABLE_2FA && user.mfaEnabled && (hasActiveTotpFactor(user) || user.mfaMethod === 'sms' || user.mfaMethod === 'passkey')) {
    const tempToken = nanoid(32);
    const mfaMethod = user.mfaMethod || 'totp';

    // #2153: a passkey is a valid ALTERNATE second factor even when the
    // account's primary `mfaMethod` is totp/sms. Registering a passkey
    // deliberately does NOT clobber an existing totp/sms `mfaMethod` (see
    // passkeys.ts register/verify — that would strand the working
    // authenticator and risk lockout), so login must independently detect
    // whether the account has any usable passkey and offer it as a choice.
    // This ADDS an option; it never removes the primary factor's prompt.
    // The helper reads under system scope (pre-auth) and fails closed — a
    // probe error hides the alternate, it never blocks this login.
    const passkeyAvailable = await userHasUsablePasskey(user.id);

    // SR2-06: bind the pending record to the live auth/mfa epochs + status +
    // effective allowed methods at login time, so every completion path
    // (mfa.ts TOTP/SMS, passkeys.ts) can detect a factor/status change that
    // happened during the 5-minute MFA window and reject rather than mint
    // stale assurance.
    const pendingEpochs = await getUserEpochs(user.id);
    if (!pendingEpochs) {
      await floorPromise;
      return c.json(genericAuthError(), 401);
    }
    const pendingPolicy = await getEffectiveMfaPolicy({
      scope: context.scope, userId: user.id, orgId: context.orgId, partnerId: context.partnerId,
    });
    const allowedMethods = {
      // #10650: the shared predicate, so a backup authenticator beside a
      // passkey primary is offered and a stale secret beside SMS is not.
      totp: hasActiveTotpFactor(user) && pendingPolicy.allowedMethods.totp,
      sms: user.mfaMethod === 'sms' && Boolean(user.phoneNumber) && pendingPolicy.allowedMethods.sms,
      passkey: passkeyAvailable && pendingPolicy.allowedMethods.passkey,
    };
    const recoveryAvailable = Array.isArray(user.mfaRecoveryCodes)
      && user.mfaRecoveryCodes.length > 0;
    if (!allowedMethods.totp && !allowedMethods.sms && !allowedMethods.passkey && !recoveryAvailable) {
      await cancelAuthIssuance(capability).catch(() => undefined);
      await floorPromise;
      return c.json(genericAuthError(), 401);
    }
    // #6177: the pending MFA record lives only in Redis, and the top-of-handler
    // Redis check can be stale by now (DB lookup + password compare sit in
    // between, and E2E mode skips it entirely). Fail CLOSED with the same
    // retryable 503 as the rate-limit branch — never skip MFA, never crash —
    // and release the admitted capability rather than finishing it.
    const pendingRedis = getRedis();
    if (!pendingRedis) {
      // Log so this 503 is distinguishable in monitoring from the sibling
      // write-rejection 503 below (both report the same generic body).
      console.error('[auth] Redis unavailable at the MFA branch — failing closed');
      await cancelAuthIssuance(capability).catch(() => undefined);
      await floorPromise;
      return c.json({ error: 'Service temporarily unavailable' }, 503);
    }
    const guardedCapability = capability;
    let pendingTransition: { transitionId: string; browserGeneration: number };
    try {
      pendingTransition = await finishAuthIssuance(guardedCapability, async (tx) => {
        await assertAuthIssuanceCapability(tx, guardedCapability);
        return {
          transitionId: guardedCapability.transitionId,
          browserGeneration: guardedCapability.generation,
        };
      });
    } catch (error) {
      await cancelAuthIssuance(guardedCapability).catch(() => undefined);
      const response = authIssuanceAdmissionError(c, error);
      if (!response) throw error;
      await floorPromise;
      return response;
    }
    const PENDING_TTL_SECONDS = 300;
    const pendingRecord = {
      userId: user.id,
      mfaMethod,
      // Server-authoritative: the passkey MFA endpoints gate on this flag, so
      // the client can't self-elevate to the passkey path without an actually
      // registered credential (and /verify still re-checks credential
      // ownership + assertion regardless).
      passkeyAvailable: allowedMethods.passkey,
      recoveryAvailable,
      authEpoch: pendingEpochs.authEpoch,
      mfaEpoch: pendingEpochs.mfaEpoch,
      statusExpectation: user.status,
      allowedMethods,
      ...pendingTransition,
      expiresAt: Date.now() + PENDING_TTL_SECONDS * 1000,
    };
    try {
      await pendingRedis.setex(`mfa:pending:${tempToken}`, PENDING_TTL_SECONDS, JSON.stringify(pendingRecord));
    } catch (err) {
      // A rejected write (connection drop, or OOM under the compose files'
      // `noeviction` policy) means no pending record exists, so the tempToken
      // would be unredeemable. Don't hand it out; answer with a retryable 503.
      console.error('[auth] failed to write pending MFA record:', err);
      captureException(err, c);
      await floorPromise;
      return c.json({ error: 'Service temporarily unavailable' }, 503);
    }

    // Task 10: the password was verified correctly — clear the per-account
    // failure counter even though MFA still has to succeed. This keeps the
    // counter honestly measuring "consecutive failed *password* attempts",
    // which is the threat the lockout is designed to mitigate. MFA brute
    // force is gated separately by mfaLimiter.
    if (!e2eMode) {
      void clearAccountFailures(getRedis(), normalizedEmail).catch((err) => {
        console.error('[auth] clear failures failed (mfa branch):', err);
      });
    }

    // Task 11: floor the MFA-required response too. Otherwise "your
    // password was right, MFA is next" returns measurably faster than
    // any 401 path, leaking which emails have valid creds without MFA
    // enrolled vs with — useful intel for an attacker pivoting from a
    // password-stuffing list.
    await floorPromise;
    return c.json({
      mfaRequired: true,
      tempToken,
      mfaMethod,
      allowedMethods,
      recoveryAvailable,
      // #2153: lets the login MFA screen offer "use a passkey instead" alongside
      // the primary factor's prompt when the account has a registered passkey.
      passkeyAvailable: allowedMethods.passkey,
      phoneLast4: user.phoneNumber?.slice(-4) || null,
      user: null,
      tokens: null
    });
  }
  const roleId = context.roleId;
  const partnerId = context.partnerId;
  const orgId = context.orgId;
  const scope = context.scope;

  // Resolve effective policy. A user who reaches here is NOT MFA-enrolled (the
  // enrolled branch above returns early). If policy requires MFA we must NOT
  // grant vacuous assurance: mint mfa=false and tell the client to enroll. The
  // middleware exempt paths (/auth/mfa/*, /users/me) still admit the enrollment
  // flow; every other route 428s until they enroll.
  const policy = await getEffectiveMfaPolicy({ scope, userId: user.id, orgId, partnerId });
  // Shared with accept-invite and registration auto-login (#11854), so every
  // no-factor mint records the same state for the same user and policy.
  const sessionMfa = resolveNoFactorSessionMfa({
    twoFactorEnabled: ENABLE_2FA,
    userMfaEnabled: user.mfaEnabled === true,
    policyRequired: policy.required,
  });
  const mfaEnrollmentRequired = sessionMfa.mfaEnrollmentRequired;

  // Task 7: mint a fresh refresh-token family for this login. The family id
  // is embedded in the refresh token's `fam` claim and tracked in
  // refresh_token_families. Every subsequent /refresh inherits this family;
  // if a revoked jti from this chain is ever replayed, the WHOLE chain
  // (every descendant + the current valid token) gets revoked, not just the
  // replayed jti — closing the OAuth 2.1 token-reuse race described in
  // RFC 9700 §4.13.2.
  //
  // The helper is shared by every authenticated token-mint path (login,
  // mfa-verify, register-partner, accept-invite, sso) — one source of
  // truth so no future path can quietly opt out of reuse-detection.
  const identity: UserSessionIdentity = {
    userId: user.id,
    email: user.email,
    roleId,
    orgId,
    partnerId,
    scope,
    mfa: sessionMfa.mfa,
    // The enrolled branch returned early above, so anyone minting here proved
    // no factor: `mfa: true` here is policy-admitted, never factor-earned.
    mfaSrc: sessionMfa.mfaSrc,
    // SR-001: bind the token to the mobile install id when the client sends
    // it. Web/SSO clients don't send the header → mdid stays absent → no
    // behaviour change for them.
    mobileDeviceId: readMobileDeviceId(c) ?? undefined,
  };

  let tokens: ReturnType<typeof toPublicTokens>;
  let familyId: string;
  let installSessionCookies: () => void;
  const guardedCapability = capability;
  let issued: AuthorizedUserSession;
  try {
    issued = await finishAuthIssuance(guardedCapability, async (tx) => {
        const session = await issueUserSession(identity, {
          tx,
          capability: guardedCapability,
          expectedEpochs: { authEpoch: user.authEpoch, mfaEpoch: user.mfaEpoch },
        });
        await dbWriteExpectingRows('users.last_login_at', () =>
          tx
            .update(users)
            .set({ lastLoginAt: new Date() })
            .where(eq(users.id, user.id))
            .returning({ id: users.id })
        );
        return session;
    });
  } catch (error) {
    await cancelAuthIssuance(guardedCapability).catch(() => undefined);
    const response = authIssuanceAdmissionError(c, error);
    if (!response) throw error;
    await floorPromise;
    return response;
  }
  await bindIssuedUserSession(issued);
  tokens = toPublicTokens(issued);
  familyId = issued.familyId;
  installSessionCookies = () => installAuthorizedUserSessionCookies(c, issued);

  // Task 10: clear the per-account failure counter on successful login so
  // a real user with one fat-finger doesn't slowly approach a lockout over
  // weeks of normal usage. Best-effort — a Redis error here logs but
  // doesn't fail the login (the counter expires naturally at the end of
  // the 15-minute window anyway).
  if (!e2eMode) {
    void clearAccountFailures(getRedis(), normalizedEmail).catch((err) => {
      console.error('[auth] clear failures failed:', err);
    });
  }

  auditLogin(c, { orgId: orgId ?? null, partnerId: partnerId ?? null, userId: user.id, email: user.email, name: user.name, mfa: false, scope, ip });

  installSessionCookies();

  const requiresSetup = userRequiresSetup(user);

  // Task 11: floor the success response too. If success returned faster
  // than every 401 branch, an attacker could observe "correct credentials"
  // by latency alone even though the response body is the same JSON
  // shape. The floor is calibrated above the slowest legitimate denial
  // path so a successful login is no faster than any other outcome.
  await floorPromise;

  // #2707: mobile-only best-effort mint of a register_approver_device grant,
  // so the app can register its approver key promptlessly right after login.
  // Gated inside mintLoginRegisterGrant on the mobile device-id header — web
  // logins never get a value here.
  const authenticatorRegisterGrantId = await mintLoginRegisterGrant(c, user.id, familyId);

  return c.json({
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      mfaEnabled: ENABLE_2FA ? user.mfaEnabled : false,
      avatarUrl: user.avatarUrl,
      // The web sidebar gates platform-admin-only nav (and its badge fetch) on
      // this flag from the auth store, which is seeded from THIS payload on
      // password login — omit it and platform admins lose that nav entirely.
      isPlatformAdmin: user.isPlatformAdmin === true
    },
    tokens,
    mfaRequired: false,
    requiresSetup,
    mfaEnrollmentRequired,
    // #5306 — non-null while this user's role-forced enrolment is inside its
    // grace window: they are let in, but the clock is running.
    mfaGraceEndsAt: policy.pendingEnrollment?.deadline ?? null,
    enrollUrl: mfaEnrollmentRequired ? '/auth/mfa/setup' : undefined,
    ...(authenticatorRegisterGrantId ? { authenticatorRegisterGrantId } : {})
  });
});

// Logout
loginRoutes.post('/logout', signOutAuthMiddleware, async (c) => {
  const csrfError = validateStrictCookieCsrfRequest(c);
  if (csrfError) return c.json({ error: csrfError }, 403);

  const { who, token } = signingOut(c);
  if (
    !token
    || typeof token.aep !== 'number'
    || typeof token.mep !== 'number'
    || !token.sid
  ) {
    clearRefreshTokenCookie(c);
    return c.json({ error: 'Invalid or expired token' }, 401);
  }

  const signOut = await readSignOutTrigger(c);
  let durableOk = false;
  try {
    const result = await performOrdinaryTerminalLogout({
      binding: requestAuthBinding(c),
      access: {
        userId: who.id,
        authEpoch: token.aep,
        mfaEpoch: token.mep,
        familyId: token.sid,
      },
      refreshToken: resolveRefreshToken(c),
      deliberate: signOut === 'user_request',
    });
    installAuthBindingReplacement(c, result.replacement);
    durableOk = true;
  } catch {
    console.error(
      '[auth] Durable terminal logout failed',
      { name: 'TerminalLogoutError', reason: 'durable_revocation_failed' },
    );
  }
  if (signOut === 'user_request') {
    if (durableOk) endSignedOutDesktops(who.id);
    // Another sign-out may have ended this sign-in while the request ran.
    else await noteLateSignOut(c, who, token.aep);
  }

  // Always clear the local cookie — even on durable failure the client should
  // drop its credential; the durable revoke is retried by ops via the audit.
  // Runs BEFORE the audit write so "cookie always cleared" holds even against
  // a synchronous throw from the audit call.
  clearRefreshTokenCookie(c);

  auditSignOut(c, who, durableOk
    ? { result: 'success', details: { signOut } }
    : { result: 'failure', details: { signOut, reason: 'durable_revocation_failed' } });

  if (!durableOk) {
    return c.json({ error: 'Logout could not be fully completed. Please try again.' }, 500);
  }
  return c.json({ success: true });
});

class RefreshRateLimitStoreUnavailable extends Error {}

// #13023: every non-200 from /refresh names its exit on the request log line
// (`reason=`), since most of them answer the same generic 401. Low-cardinality
// on purpose: never token material, user ids or addresses.
type RefreshRejectReason =
  | 'no_cookie' | 'csrf' | 'invalid_token' | 'legacy_token' | 'mobile_device_blocked'
  | 'store_unavailable' | 'rate_limited' | 'refresh_raced' | 'reuse_detected'
  | 'family_revoked' | 'family_expired' | 'user_tokens_revoked' | 'user_inactive'
  | 'password_changed' | 'epoch_mismatch' | 'tenant_inactive' | 'tenant_axis_lost'
  | 'ip_check_failed' | 'ip_not_allowed' | 'auth_binding_rotation_required'
  | 'issuance_unavailable' | 'predecessor_revocation_failed';

function refreshRejected(c: Context, reason: RefreshRejectReason, response: Response): Response {
  c.set('rejectReason', reason);
  return response;
}

function refreshStoreUnavailable(c: Context) {
  recordFailedLogin('refresh_store_unavailable');
  c.header('Retry-After', '1');
  return refreshRejected(c, 'store_unavailable', c.json({ error: 'Service temporarily unavailable' }, 503));
}

function refreshIssuanceRejected(c: Context, error: unknown): Response | null {
  const response = refreshIssuanceAdmissionError(c, error);
  if (!response) return null;
  return refreshRejected(
    c,
    error instanceof AuthIssuanceConflictError ? 'refresh_raced'
      : error instanceof AuthBindingRotationRequiredError ? 'auth_binding_rotation_required'
        : 'issuance_unavailable',
    response,
  );
}

/** How long a chain that looks reused is given before it ends. See rotationJustFinished. */
const REUSE_SECOND_LOOK_MS = 500;

/**
 * A second look before the family row ends a chain. The row holds the time a
 * rotation was written, not the time it committed: when the transaction stalled
 * in between for longer than the grace, a sibling that reads right after the
 * commit sees an old rotation. The winner records its rotation again right after
 * the commit (the grace marker, then last_used_at), so look for that, once more
 * after a moment. A token that really was reused waits half a second longer for
 * its refusal.
 */
async function rotationJustFinished(
  familyId: string,
  presented: { jti: string; iat?: number },
): Promise<boolean> {
  if (await wasRefreshTokenJtiRecentlyRotated(presented.jti)) return true;
  await new Promise((resolve) => setTimeout(resolve, REUSE_SECOND_LOOK_MS));
  if (await wasRefreshTokenJtiRecentlyRotated(presented.jti)) return true;
  const family = await getRefreshFamily(familyId, presented);
  return family !== null && !family.presentedAgain;
}

/**
 * A refresh token that was already exchanged, outside the rotation grace. The
 * holder of the newer token and the holder of this one cannot be told apart, so
 * the whole chain ends and the person signs in again. `detection` says which
 * record knew: the Redis marker of the token, or the family row in Postgres.
 */
async function rejectReusedRefreshToken(
  c: Context,
  payload: { sub: string; email: string; jti?: string },
  familyId: string,
  detection: 'revoked' | 'family_record',
): Promise<Response> {
  const familyRevocation = await revokeFamily(familyId, 'reuse-detected');
  createAuditLogAsync({
    actorType: 'user',
    actorId: payload.sub,
    actorEmail: payload.email,
    action: 'auth.refresh.reuse_detected',
    resourceType: 'refresh_token_family',
    resourceId: familyId,
    details: {
      replayedJti: payload.jti,
      detection,
      familyRevocation,
      reason: familyRevocation.database === 'confirmed'
        ? 'Refresh token rejected outside rotation grace; durable family revocation confirmed'
        : 'Refresh token rejected outside rotation grace; durable family revocation unconfirmed',
    },
    ipAddress: getClientIP(c),
    userAgent: c.req.header('user-agent'),
    result: 'denied',
  });
  clearRefreshTokenCookie(c);
  return refreshRejected(c, 'reuse_detected', c.json({ error: 'Invalid refresh token' }, 401));
}

/**
 * The marker store cannot answer. The family row still proves one thing: a
 * token that was exchanged longer ago than the rotation grace is a reuse, with
 * or without the store (#13513). Everything else stays retryable, a failed read
 * of the row included.
 */
async function refreshWithoutMarkerStore(
  c: Context,
  payload: { sub: string; email: string; jti?: string },
  familyId: string,
  presented: { jti: string; iat?: number },
): Promise<Response> {
  try {
    const family = await getRefreshFamily(familyId, presented);
    if (!family?.presentedAgain) return refreshStoreUnavailable(c);
    if (family.revokedAt !== null) {
      clearRefreshTokenCookie(c);
      return refreshRejected(c, 'family_revoked', c.json({ error: 'Invalid refresh token' }, 401));
    }
    if (await rotationJustFinished(familyId, presented)) return refreshStoreUnavailable(c);
  } catch (error) {
    console.error('[auth] Could not read the refresh family while the marker store is unavailable:', error);
    return refreshStoreUnavailable(c);
  }
  recordFailedLogin('refresh_store_unavailable');
  return rejectReusedRefreshToken(c, payload, familyId, 'family_record');
}

// Refresh token
loginRoutes.post('/refresh', async (c) => {
  const refreshToken = resolveRefreshToken(c);

  if (!refreshToken) {
    clearRefreshTokenCookie(c);
    return refreshRejected(c, 'no_cookie', c.json({ error: 'Invalid refresh token' }, 401));
  }

  const csrfError = validateCookieCsrfRequest(c);
  if (csrfError) {
    clearRefreshTokenCookie(c);
    // `code` lets the web client tell an origin misconfiguration (operator
    // opened Breeze at an address outside CORS_ALLOWED_ORIGINS) apart from a
    // dead session, instead of showing "session expired" for both.
    return refreshRejected(c, 'csrf', c.json(
      csrfError === 'Invalid request origin'
        ? { error: csrfError, code: 'invalid_request_origin' }
        : { error: csrfError },
      403,
    ));
  }

  const payload = await verifyToken(refreshToken);

  if (!payload || payload.type !== 'refresh' || !payload.jti) {
    clearRefreshTokenCookie(c);
    return refreshRejected(c, 'invalid_token', c.json({ error: 'Invalid refresh token' }, 401));
  }

  // #917 L-1: hard-reject refresh tokens minted before the family/reuse-detection
  // rollout (Task 7). A token without a `fam` claim pre-dates families and would
  // silently skip family-wide reuse-detection — an attacker replaying a stolen
  // legacy token could keep refreshing undetected. The backwards-compat window
  // was time-gated to one refresh-token TTL (7d) past the rollout; that window
  // has now elapsed, so every still-valid refresh token carries a `fam`. Reject
  // the claimless remainder rather than fall through to the legacy per-jti path.
  //
  // Emit a counter so the cohort is observable: this rejection's safety rests on
  // the compat window having fully closed. A non-trivial `refresh_fam_missing`
  // rate in production would mean that assumption is wrong (clock skew, a late-
  // upgraded self-hosted instance) and real users are being silently logged out
  // — this metric is the only signal that distinguishes that from ordinary
  // expiry, since the response is a generic 401 like every other invalid token.
  if (!payload.fam) {
    recordFailedLogin('refresh_fam_missing');
    clearRefreshTokenCookie(c);
    return refreshRejected(c, 'legacy_token', c.json({ error: 'Invalid refresh token' }, 401));
  }
  const presented = { jti: payload.jti, iat: payload.iat };

  // Refresh is pre-auth and therefore does not pass through authMiddleware.
  // Enforce the signed installation binding before rate limiting, replay
  // checks, rotation or issuance, and attempt to durably revoke the presented
  // family so the block survives this request. The block itself is terminal
  // here regardless of the stores — but an unacknowledged durable write means
  // the family may still be live for a later code path that reads the row, so
  // surface it rather than treating the revocation as completed.
  if (payload.mdid) {
    const block = await getBoundMobileDeviceBlock(payload.sub, payload.mdid);
    if (block) {
      const familyRevocation = await revokeFamily(payload.fam, 'mobile-device-blocked');
      if (familyRevocation.database !== 'confirmed') {
        console.error('[auth] Mobile-device block could not durably revoke the refresh family', {
          familyId: payload.fam,
          ...familyRevocation,
        });
      }
      clearRefreshTokenCookie(c);
      return refreshRejected(c, 'mobile_device_blocked', mobileDeviceBlockedResponse(c, block));
    }
  }

  // Rate limit per refresh-token FAMILY (one browser profile's session chain —
  // `fam` is preserved across rotation). See getRefreshRateLimit() for why the
  // budget is what it is: `apps/web` is an Astro MPA, so every navigation
  // spends exactly one refresh, and a per-USER budget sized for an SPA capped
  // an operator at ten page views per minute AND let one wedged tab starve the
  // same person's other devices (#3696).
  const e2eMode = process.env.E2E_MODE === '1' || process.env.E2E_MODE === 'true';
  const redis = e2eMode ? null : getRedis();
  const refreshRateKey = `refresh:fam:${payload.fam}`;
  let admittedEntries: string[] | undefined;
  if (!e2eMode) {
    if (!redis) return refreshWithoutMarkerStore(c, payload, payload.fam, presented);
    const refreshRateCheck = await rateLimiter(
      redis,
      refreshRateKey,
      getRefreshRateLimit(),
      getRefreshRateWindowSeconds(),
      1,
      // Rejected attempts must not consume the window, or the `Retry-After` we
      // advertise below is unhonourable: it is derived from the OLDEST entry,
      // so a client that waits exactly that long can still be rejected by its
      // own queued-up rejections and be pushed further out each time (#3696).
      {
        refundOnReject: true,
        onStoreUnavailable: cause => { throw new RefreshRateLimitStoreUnavailable('Refresh limiter unavailable', { cause }); },
      }
    ).catch(error => {
      if (error instanceof RefreshRateLimitStoreUnavailable) return null;
      throw error;
    });
    if (!refreshRateCheck) return refreshWithoutMarkerStore(c, payload, payload.fam, presented);
    if (!refreshRateCheck.allowed) {
      // Clamp to >=1: `resetAt` can round to 0 when the oldest entry in the
      // sliding window is about to age out, and a `Retry-After: 0` reads as
      // "retry immediately", which is exactly the hammering we're rejecting.
      const retryAfter = Math.max(
        1,
        Math.ceil((refreshRateCheck.resetAt.getTime() - Date.now()) / 1000)
      );
      // Standard header as well as the JSON field: the web client reads the
      // header so it can honour the throttle without parsing the body, and
      // proxies/monitoring understand it (#3696).
      c.header('Retry-After', String(retryAfter));
      return refreshRejected(c, 'rate_limited', c.json({
        error: 'Too many refresh attempts. Please try again later.',
        code: ERROR_CODES.RATE_LIMITED,
        retryAfter
      }, 429));
    }
    admittedEntries = refreshRateCheck.entries;
  }

  // Task 7: the family id comes from the verified JWT claim (`fam`) — it's
  // cryptographically signed and can't be tampered with. The claimless legacy
  // path was retired in #917 L-1 (rejected above), so every token reaching here
  // carries a family and the Redis jti→family fallback is no longer needed.
  const familyId: string = payload.fam;

  const jtiStatus = await lookupRefreshTokenJti(payload.jti);
  if (jtiStatus === 'unavailable') {
    if (admittedEntries?.length) {
      // Start the refund before responding and keep the retry deadline independent of Redis.
      void refundRateLimitEntries(redis, refreshRateKey, admittedEntries).catch(() => {});
    }
    return refreshWithoutMarkerStore(c, payload, payload.fam, presented);
  }
  if (jtiStatus === 'revoked') {
    // Distinguish a benign concurrent/double-fired refresh from a true
    // token-reuse attack. The same cookie replayed within seconds of its own
    // legitimate rotation (multiple tabs sharing the cookie jar, the periodic
    // heartbeat refresh, or a page reload fired while a refresh was already in
    // flight) is NOT an attack: the winning sibling already minted a fresh
    // cookie this browser shares. We must NOT revoke the family and must NOT
    // clear the cookie — clearing it would wipe the winner's valid token and
    // log the user out (issue #1107). The loser just retries and picks up the
    // winner's new token. Only a replay OUTSIDE the grace window (an old,
    // long-rotated jti) is treated as reuse and attempts family revocation.
    if (await wasRefreshTokenJtiRecentlyRotated(payload.jti)) {
      return refreshRejected(c, 'refresh_raced', c.json({ error: 'Refresh already in progress', reason: 'refresh_raced' }, 401));
    }
    return rejectReusedRefreshToken(c, payload, familyId, jtiStatus);
  }

  // Family-revoked sentinel check: covers the descendant case. If a sibling
  // refresh on this family already triggered reuse-detection, this token —
  // although its own jti hasn't been revoked — must also fail.
  if (await isFamilyRevoked(familyId)) {
    clearRefreshTokenCookie(c);
    return refreshRejected(c, 'family_revoked', c.json({ error: 'Invalid refresh token' }, 401));
  }

  // Belt-and-braces: isFamilyRevoked above may be answered from its Redis
  // sentinel, which can lag the durable Postgres row. getRefreshFamily reads
  // the authoritative row directly — cheap here since /refresh already reads
  // Postgres for the user lookup below — and also enforces the absolute
  // (non-sliding) expiry on the family.
  const familyRow = await getRefreshFamily(familyId, { jti: payload.jti, iat: payload.iat });
  if (!familyRow || familyRow.revokedAt !== null || familyRow.absoluteExpiresAt.getTime() <= Date.now()) {
    clearRefreshTokenCookie(c);
    return refreshRejected(
      c,
      familyRow?.revokedAt ? 'family_revoked' : 'family_expired',
      c.json({ error: 'Invalid refresh token' }, 401),
    );
  }

  // The same decision as for the jti marker above, taken from the family row in
  // Postgres. Judged here, before this
  // request rotates anything: a token that was still current at this read and
  // loses the rotation below lost a race, which is never reuse.
  if (familyRow.presentedAgain) {
    if (await rotationJustFinished(familyId, { jti: payload.jti, iat: payload.iat })) {
      return refreshRejected(c, 'refresh_raced', c.json({ error: 'Refresh already in progress', reason: 'refresh_raced' }, 401));
    }
    return rejectReusedRefreshToken(c, payload, familyId, 'family_record');
  }

  if (await isTokenRevokedForUser(payload.sub, payload.iat)) {
    clearRefreshTokenCookie(c);
    return refreshRejected(c, 'user_tokens_revoked', c.json({ error: 'Invalid refresh token' }, 401));
  }

  // Check if user still exists and is active — pre-auth, wrap in system scope.
  const [user] = await withSystemDbAccessContext(async () =>
    db
      .select({
        id: users.id,
        email: users.email,
        status: users.status,
        passwordChangedAt: users.passwordChangedAt,
        authEpoch: users.authEpoch,
        mfaEpoch: users.mfaEpoch,
        isPlatformAdmin: users.isPlatformAdmin,
      })
      .from(users)
      .where(eq(users.id, payload.sub))
      .limit(1)
  );

  if (!user || user.status !== 'active') {
    clearRefreshTokenCookie(c);
    return refreshRejected(c, 'user_inactive', c.json({ error: 'Invalid refresh token' }, 401));
  }

  if (isTokenIssuedBeforePasswordChange(payload.iat, user.passwordChangedAt)) {
    clearRefreshTokenCookie(c);
    return refreshRejected(c, 'password_changed', c.json({ error: 'Invalid refresh token' }, 401));
  }

  // Epoch gate: a refresh token minted before an auth/mfa state change must not
  // rotate into a fresh access token (deliberate global sign-out). Legacy tokens
  // lack aep/mep entirely → undefined !== number → rejected. Placed BEFORE the
  // jti rotation-claim dance below so a denied refresh never burns rotation state.
  if (payload.aep !== user.authEpoch || payload.mep !== user.mfaEpoch) {
    recordFailedLogin('refresh_epoch_mismatch');
    clearRefreshTokenCookie(c);
    return refreshRejected(c, 'epoch_mismatch', c.json({ error: 'Invalid refresh token' }, 401));
  }

  // A refresh re-issues the session's own tenant scope: the scope and tenant
  // come from the signed refresh token, and the membership on that exact axis
  // is re-validated. It never re-picks an axis the way a fresh sign-in does,
  // so an organization session stays on its org even when the user also holds
  // a partner (or another org's) membership.
  let context;
  try {
    context = await resolveSessionTokenContextForRefresh(user.id, {
      scope: payload.scope,
      orgId: payload.orgId,
      partnerId: payload.partnerId,
    });
  } catch (err) {
    if (err instanceof TenantInactiveError) {
      recordFailedLogin('refresh_tenant_inactive');
      clearRefreshTokenCookie(c);
      return refreshRejected(c, 'tenant_inactive', c.json({ error: 'Invalid refresh token' }, 401));
    }
    // The session's own tenant axis no longer holds: the membership it was
    // minted on is gone, or a system session's user is no longer a
    // membership-less platform admin. End the session: falling back to another
    // membership would hand out a scope this sign-in never established.
    // (sec review #2 covers the membership-less case.)
    if (!(err instanceof SessionTenantAxisError) && !(err instanceof NoTenantMembershipError)) throw err;
    const familyRevocation = await revokeFamily(familyId, 'tenant-axis-lost');
    if (familyRevocation.database !== 'confirmed') {
      console.error('[auth] Refresh refused for a lost tenant axis; durable family revocation unconfirmed', {
        familyId,
        ...familyRevocation,
      });
    }
    recordFailedLogin('refresh_tenant_axis_lost');
    createAuditLogAsync({
      actorType: 'user',
      actorId: user.id,
      actorEmail: user.email,
      action: 'auth.refresh.tenant_axis_lost',
      resourceType: 'refresh_token_family',
      resourceId: familyId,
      details: {
        mintedScope: typeof payload.scope === 'string' ? payload.scope : null,
        reason: err instanceof SessionTenantAxisError
          ? err.message
          : 'System session user is no longer a platform admin',
        familyRevocation,
      },
      ipAddress: getClientIP(c),
      userAgent: c.req.header('user-agent'),
      result: 'denied',
    });
    clearRefreshTokenCookie(c);
    return refreshRejected(c, 'tenant_axis_lost', c.json({ error: 'Invalid refresh token' }, 401));
  }

  let ipDecision;
  try {
    ipDecision = await enforceIpAllowlist(c, {
      partnerId: context.partnerId,
      isPlatformAdmin: user.isPlatformAdmin === true,
      actorId: user.id,
      actorEmail: user.email,
    });
  } catch (err) {
    console.error('[auth] IP allowlist check failed during refresh:', err);
    captureException(err, c);
    return refreshRejected(c, 'ip_check_failed', c.json({ code: 'ip_check_failed', error: 'Access temporarily unavailable' }, 503));
  }
  if (isBlocked(ipDecision)) {
    return refreshRejected(c, 'ip_not_allowed', c.json(IP_NOT_ALLOWED_BODY, 403));
  }

  let capability: AuthIssuanceCapability;
  try {
    capability = await beginAuthIssuance(requestAuthBinding(c));
    await waitForAuthTransitionFinalizationTestBarrier(c);
  } catch (error) {
    const response = refreshIssuanceRejected(c, error);
    if (!response) throw error;
    return response;
  }

  // Refresh uses the durable family current-JTI CAS below as the authority
  // decision. Redis rotated/revoked markers accelerate replay classification
  // after commit; a failed predecessor revocation marker must still prevent
  // delivery of the committed successor below.
  const identity: UserSessionIdentity = {
    userId: user.id,
    email: user.email,
    roleId: context.roleId,
    orgId: context.orgId,
    partnerId: context.partnerId,
    scope: context.scope,
    mfa: ENABLE_2FA ? payload.mfa : false,
    // Carry the assurance SOURCE forward exactly as the binding below: a
    // refresh re-issues what the prior signed token said, never recomputes it,
    // and never upgrades 'policy' to 'factor'. Absent stays absent.
    mfaSrc: ENABLE_2FA && payload.mfa ? payload.mfa_src : undefined,
    // SR-001: preserve the device binding from the prior (signed) refresh
    // token. Deliberately NOT re-read from the header — a refresh must not be
    // able to drop the binding by omitting it.
    mobileDeviceId: carryForwardBinding(payload),
  };

  let tokens: ReturnType<typeof toPublicTokens>;
  let installSessionCookies: () => void;
  const guardedCapability = capability;
  let issued: AuthorizedUserSession;
  try {
    issued = await finishAuthIssuance(guardedCapability, (tx) =>
        issueUserSession(identity, {
          tx,
          capability: guardedCapability,
          expectedEpochs: { authEpoch: user.authEpoch, mfaEpoch: user.mfaEpoch },
          familyId,
          refreshRotation: {
            presentedJti: payload.jti!,
          },
        })
    );
  } catch (error) {
    await cancelAuthIssuance(guardedCapability).catch(() => undefined);
    if (error instanceof RefreshTokenCurrentnessError) {
      return refreshRejected(c, 'refresh_raced', c.json({ error: 'Refresh already in progress', reason: 'refresh_raced' }, 401));
    }
    const response = refreshIssuanceRejected(c, error);
    if (!response) throw error;
    return response;
  }
  await bindIssuedUserSession(issued);
  await markRefreshTokenJtiRotated(payload.jti).catch((error) => {
      console.error('[auth] Failed to write post-commit refresh rotation marker:', error);
  });
  try {
    await revokeRefreshTokenJti(payload.jti);
  } catch (error) {
    // The durable CAS above has already advanced the family to `issued`, but
    // that credential has not left this process yet. The family row records
    // the rotation as well (`presentedAgain` above), but a rotation that Redis
    // did not take is answered conservatively: strand the unreturned successor
    // and terminate this browser session. A
    // later login creates a fresh family; retrying the old cookie cannot mint
    // because it no longer matches current_refresh_jti_digest.
    console.error('[auth] Refusing to return refresh successor — old jti revocation failed:', error);
    clearRefreshTokenCookie(c);
    return refreshRejected(c, 'predecessor_revocation_failed', c.json({ error: 'Invalid refresh token' }, 401));
  }
  tokens = toPublicTokens(issued);
  installSessionCookies = () => installAuthorizedUserSessionCookies(c, issued);

  // Telemetry: bump lastUsedAt on the family row. Fire-and-forget — never
  // blocks the refresh.
  void touchFamilyLastUsed(familyId);

  installSessionCookies();
  return c.json({ tokens });
});
