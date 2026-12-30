import { Hono } from 'hono';
import { ERROR_CODES } from '@breeze/shared';
import { zValidator } from '../../lib/validation';
import { jsonError } from '../../lib/jsonError';
import { eq } from 'drizzle-orm';
import * as dbModule from '../../db';
import { users } from '../../db/schema';
import {
  hashPassword,
  isPasswordStrong,
  rateLimiter,
  forgotPasswordLimiter,
  getRedis,
  invalidateAllUserSessions
} from '../../services';
import { authMiddleware } from '../../middleware/auth';
import {
  getPasswordResetEligibilityForUser,
} from '../../services/passwordResetEligibility';
import { recordFailedLogin } from '../../services/anomalyMetrics';
import { enqueueMailLink, mailLinkError, requestMailLink } from '../../services/mailLinks';
import { captureException } from '../../services/sentry';
import { consumePasswordResetGrant } from '../../services/passwordResetGrant';
import { ENABLE_2FA, forgotPasswordSchema, resetPasswordSchema, changePasswordSchema } from './schemas';
import {
  getClientRateLimitKey,
  revokeCurrentRefreshTokenJti,
  resolveUserAuditOrgId,
  writeAuthAudit,
  authResponseFloorPromise,
  requireCurrentPasswordStepUp
} from './helpers';
import { assertPasswordAuthAllowedBySso, SsoPasswordAuthRequiredError } from './ssoPolicy';
import {
  advanceUserEpochs,
  EpochAdvancePreconditionError,
  revokeAllRefreshFamilies,
  runPostCommitCleanup,
} from '../../services/authLifecycle';
import { cancelPendingEmailChange } from '../../services/pendingEmailCancellation';
import { terminateUserRemoteSessions, TEARDOWN_FAILED } from '../../services/remoteSessionTeardown';

const { db, withSystemDbAccessContext } = dbModule;

export const passwordRoutes = new Hono();

// Forgot password — SR2-22.
//
// This handler does NO conditional work. It does not look the user up, does not
// advance an epoch, does not write a token, does not send mail. Every one of
// those is O(account exists) in wall-clock time, and the delta was measurable
// from the internet: a real user with SSO enforcement resolved a multi-join
// eligibility query and a heavy DB path, an unknown address returned
// immediately. The request now stores one row (services/mailLinks), enqueues its
// id and returns one fixed body; the worker (jobs/authEmailWorker.ts) does the
// conditional work where the requester cannot see it. That relocates ALL of the
// previous in-request work — eligibility, the password_reset_epoch advance, the
// link and what it proves, the mail send, the audit, and the
// reset_tenant_inactive anomaly metric — out of the observable path. The row is
// written for every address alike, and it is what survives: a lost job, a killed
// worker or an empty Redis delays the mail, it does not drop it.
//
// Defense-in-depth (overseer binding decision): structurally branch-free AND an
// explicit timing floor. Even though the handler is now constant-shape, we
// share /login's floor equalizer so a future regression that reintroduces
// existence-dependent work still can't leak a latency delta. The floor is
// kicked off first and awaited before EVERY return. Rate limiting stays, keyed
// on the CLIENT (never the email); its exceeded branch returns the same 200.
passwordRoutes.post('/forgot-password', zValidator('json', forgotPasswordSchema), async (c) => {
  const floorPromise = authResponseFloorPromise();
  const { email } = c.req.valid('json');
  const rateLimitClient = getClientRateLimitKey(c);
  const normalizedEmail = email.toLowerCase().trim();

  const GENERIC_ACCEPTED = {
    success: true as const,
    message: 'If this email exists, a reset link will be sent.',
  };

  const redis = getRedis();
  if (!redis) {
    // Service state, not account state — identical for every address.
    await floorPromise;
    return c.json({ error: 'Service temporarily unavailable' }, 503);
  }
  const rateCheck = await rateLimiter(
    redis,
    `forgot:${rateLimitClient}`,
    forgotPasswordLimiter.limit,
    forgotPasswordLimiter.windowSeconds
  );
  if (!rateCheck.allowed) {
    await floorPromise;
    return c.json(GENERIC_ACCEPTED);
  }

  let requestId: string;
  try {
    requestId = await requestMailLink({ purpose: 'password_reset', address: normalizedEmail, mail: { email: normalizedEmail } });
  } catch (err) {
    // Nothing was accepted, so do not say it was. Service state, identical for
    // every address, like the 503 above.
    const reported = mailLinkError('password reset request not stored', err);
    console.error('[auth]', reported.message);
    captureException(reported, c);
    await floorPromise;
    return c.json({ error: 'Service temporarily unavailable' }, 503);
  }
  // Without the job the timer finds the request; the answer is the same.
  await enqueueMailLink(requestId, 'password_reset');

  await floorPromise;
  return c.json(GENERIC_ACCEPTED);
});

// The one body for every reset link the API will not honour (unknown, used,
// expired, superseded, not issued by it, or ineligible), so the client can only
// learn "this link is dead". Clients key their "request a new link" offer on
// `code`, never on the wording.
const RESET_LINK_INVALID = { error: 'Invalid or expired reset token', code: 'reset_link_invalid' } as const;

// Reset password
passwordRoutes.post('/reset-password', zValidator('json', resetPasswordSchema), async (c) => {
  const { token, password } = c.req.valid('json');

  // Validate password strength
  const passwordCheck = isPasswordStrong(password);
  if (!passwordCheck.valid) {
    return c.json({ error: passwordCheck.errors[0] }, 400);
  }

  const redis = getRedis();
  if (!redis) {
    return c.json({ error: 'Password reset unavailable. Please try again later.' }, 503);
  }
  // The grant binds the token to the generation (password_reset_epoch)
  // and the exact normalized email it was issued for (services/
  // passwordResetGrant.ts). This read uses it up whatever happens next (single
  // use). Only a grant the API wrote for THIS token is honoured; anything else
  // stored for it is refused exactly like an unknown token, and the user
  // requests a new link.
  const consumed = await consumePasswordResetGrant(redis, token);
  if (consumed.status === 'missing') {
    return c.json(RESET_LINK_INVALID, 400);
  }
  if (consumed.status === 'refused') {
    // The value names no account we can trust, so the audit row carries none.
    writeAuthAudit(c, {
      action: 'user.password.reset',
      result: 'denied',
      reason: 'reset_grant_unverified',
      details: { refusal: consumed.reason },
    });
    return c.json(RESET_LINK_INVALID, 400);
  }
  const envelope = consumed.grant;
  const userId = envelope.userId;

  // SR2-08: reload the live generation + email and require BOTH to match
  // the envelope. A newer reset request, a completed reset, or a password
  // change all advance password_reset_epoch — so only the newest generation,
  // bound to the address it was issued for, can redeem. Fails closed even
  // if the token is otherwise unexpired.
  const [live] = await withSystemDbAccessContext(async () =>
    db.select({ passwordResetEpoch: users.passwordResetEpoch, email: users.email })
      .from(users).where(eq(users.id, userId)).limit(1)
  );
  if (!live ||
      live.passwordResetEpoch !== envelope.passwordResetEpoch ||
      live.email.toLowerCase() !== envelope.email.toLowerCase()) {
    // A newer reset was issued, the password already changed, or the address
    // moved — only the newest generation bound to the current address wins.
    return c.json(RESET_LINK_INVALID, 400);
  }

  // Re-evaluate eligibility at consumption time — if the partner was
  // suspended between issuing the token and the user clicking the reset
  // link, we must not let the reset complete. Same policy helper as
  // /forgot-password so the two phases of the flow can't drift (#719).
  const eligibility = await getPasswordResetEligibilityForUser(userId);
  if (!eligibility.allowed) {
    if (eligibility.reason === 'sso_required') {
      writeAuthAudit(c, {
        action: 'user.password.reset',
        result: 'denied',
        reason: 'sso_required',
        userId,
      });
      return c.json({ error: 'Password reset is disabled because your organization requires SSO.' }, 403);
    }

    writeAuthAudit(c, {
      action: 'user.password.reset',
      result: 'denied',
      reason: eligibility.reason,
      userId,
      details: eligibility.detail ? { detail: eligibility.detail } : undefined,
    });
    // #719 residual 2: a tenant that flipped inactive between token-issue and
    // token-consume is exactly the "trap class" we want visibility on. Count
    // it (server-side metric only).
    if (eligibility.reason === 'tenant_inactive') {
      recordFailedLogin('reset_tenant_inactive');
    }
    // For all other ineligible reasons (tenant_inactive, user_disabled,
    // unknown_user) surface the same generic error as an expired token
    // — never leak partner-status to the client.
    return c.json(RESET_LINK_INVALID, 400);
  }

  // Hash new password
  const passwordHash = await hashPassword(password);

  // Pre-auth path: no session means RLS context is empty, and the
  // breeze_user_isolation_update policy on `users` requires partner/org
  // /self context. Without the system-scope wrap, Drizzle issues an
  // UPDATE that matches zero rows and silently returns success — the
  // password never changes, the next login fails, and we ship a broken
  // reset flow. Wrap so RLS is bypassed for this trusted token-gated
  // path. Same fix needed in accept-invite (see invite.ts).
  //
  // SR2-08: the password write, the auth-epoch + password-reset-epoch
  // advance, and the durable refresh-family revoke all land in ONE
  // transaction — a successful reset must atomically supersede every
  // sibling reset token AND every existing session/refresh family.
  try {
    await withSystemDbAccessContext(async () =>
      db.transaction(async (tx) => {
        await tx.update(users)
          .set({
            passwordHash,
            passwordChangedAt: new Date(),
            updatedAt: new Date()
          })
          .where(eq(users.id, userId));
        await advanceUserEpochs(
          tx,
          userId,
          { auth: true, passwordReset: true, credential: true },
          { passwordResetEpoch: envelope.passwordResetEpoch, email: live.email },
        );
        await cancelPendingEmailChange(tx, userId);
        await revokeAllRefreshFamilies(tx, userId, 'password-reset');
      })
    );
  } catch (error) {
    if (!(error instanceof EpochAdvancePreconditionError)) throw error;
    // The password write above is in the same transaction and was rolled back.
    // Treat a generation/email change during hashing exactly like any other
    // superseded reset artifact; never disclose which authorizing fact moved.
    return c.json(RESET_LINK_INVALID, 400);
  }

  // Invalidate all sessions — separate legacy mechanism, not absorbed by the
  // lifecycle service (overseer decision 2026-07-11); best-effort, password
  // is already changed and durably committed above.
  //
  // The `sessions` table is user-scoped RLS (shape 6): the DELETE only matches
  // when breeze_current_user_id() is set or scope is 'system'. This reset flow
  // has no authMiddleware, so there is no ambient DB-access context here — the
  // bare call matched 0 rows and silently left old sessions alive (#1375,
  // Sentry BREEZE-T). Wrap in a system context so the delete actually runs.
  await withSystemDbAccessContext(async () => invalidateAllUserSessions(userId));
  // Kill any live remote-desktop/terminal/tunnel sessions immediately —
  // revoking the JWT/refresh family alone does not touch viewer tokens or a
  // live peer-to-peer WebRTC/terminal/tunnel stream, so without this a
  // password reset (the standard incident-response containment action) would
  // leave an already-open remote-control session live under the old
  // credential. Mirrors
  // the same call on suspend/role-change/membership-removal/MFA-change
  // (routes/users.ts, services/mfaAssurance.ts). Best-effort like the
  // sibling cleanup steps here — the password write above is already
  // durably committed regardless of teardown outcome. Surfaced in the audit
  // details below the same way the admin MFA-reset route surfaces it
  // (routes/users.ts `teardownFailed`), not as a blocking response — the
  // password itself already changed and durably committed.
  const remoteTeardownResult = await terminateUserRemoteSessions(userId);
  // Post-commit cleanup (Redis JWT cutoff + permission-cache clear + MCP
  // OAuth grant sweep) — best-effort and independent per step; the durable
  // revocation above is already committed regardless of outcome here.
  await runPostCommitCleanup(userId);

  // Audit log
  const auditOrgId = await resolveUserAuditOrgId(userId);
  writeAuthAudit(c, {
    orgId: auditOrgId ?? undefined,
    action: 'user.password.reset',
    result: 'success',
    userId,
    details: { teardownFailed: remoteTeardownResult === TEARDOWN_FAILED },
  });

  return c.json({ success: true, message: 'Password reset successfully' });
});

// Change password (requires auth)
passwordRoutes.post('/change-password', authMiddleware, zValidator('json', changePasswordSchema), async (c) => {
  const auth = c.get('auth');
  const { currentPassword, newPassword } = c.req.valid('json');

  // authMiddleware requires and validates this live generation for every user
  // session. Retain it as the final mutation precondition so a password reset,
  // status transition, or competing password change that commits while this
  // request performs Argon2 work wins rather than being overwritten.
  const expectedAuthEpoch = auth.token?.aep;
  if (!Number.isSafeInteger(expectedAuthEpoch)) {
    return c.json({ error: 'Invalid or expired token' }, 401);
  }

  try {
    await assertPasswordAuthAllowedBySso({
      scope: auth.scope,
      orgId: auth.orgId,
      partnerId: auth.partnerId
    });
  } catch (error) {
    if (!(error instanceof SsoPasswordAuthRequiredError)) throw error;
    return c.json({
      error: 'Password changes are disabled because your organization requires SSO.',
      message: 'Password changes are disabled because your organization requires SSO.'
    }, 403);
  }

  // #4746: the current-password check runs through the SHARED step-up helper
  // rather than a bare `verifyPassword`, so this route inherits the per-user
  // rate limit (5 attempts / 5 min) every sibling that validates a
  // body-supplied password already had — account deletion has its own
  // `rateLimiter` call, and the MFA/passkey/phone factor routes come through
  // this same helper. Without it a stolen access token could brute-force the
  // current password at one argon2 verify per request and, on a hit, set a new
  // one: account takeover with no lockout and no step-up cost. The limiter
  // runs BEFORE the hash lookup and the verify, so a throttled guess costs an
  // attacker a Redis round trip instead of an argon2 evaluation.
  //
  // The two rejection bodies are passed in explicitly to preserve this route's
  // existing contract verbatim (#4660/#4739): both stay 400 with
  // `code: 'invalid_credentials'`, and each keeps its own specific message —
  // the helper's default opaque 'Invalid credentials' would surface on the web
  // profile form, where it reads as a dead session rather than a typo. 400 (not
  // 401) because `currentPassword` arrived in the request BODY: it is data this
  // handler validates, not the credential that authenticates the request (that
  // is the bearer, already checked by `authMiddleware` above), and the web
  // client's `fetchWithAuth` funnels every 401 into refresh-and-replay and then
  // `handleSessionExpired`.
  const passwordError = await requireCurrentPasswordStepUp(
    c,
    auth.user.id,
    currentPassword,
    'pwd:change',
    {
      rejectionStatus: 400,
      invalidMessage: 'Current password is incorrect',
      noPasswordMessage: 'Password authentication is not available for this account',
    },
  );
  if (passwordError) return passwordError;

  const passwordCheck = isPasswordStrong(newPassword);
  if (!passwordCheck.valid) {
    const message = passwordCheck.errors[0] || 'Password is too weak';
    return c.json({ error: message, message }, 400);
  }

  const passwordHash = await hashPassword(newPassword);
  // SR2-08: same in-transaction epoch-advance + durable family revoke as
  // /reset-password. This path runs authenticated as the user themselves,
  // so the user-id-scoped refresh_token_families RLS policy admits the
  // write and the `users` self-update passes the self policy — no
  // system-context wrap needed (unlike the two pre-auth paths above).
  try {
    await db.transaction(async (tx) => {
      await tx.update(users)
        .set({
          passwordHash,
          passwordChangedAt: new Date(),
          updatedAt: new Date()
        })
        .where(eq(users.id, auth.user.id));
      await advanceUserEpochs(
        tx,
        auth.user.id,
        { auth: true, passwordReset: true, credential: true },
        { authEpoch: expectedAuthEpoch },
      );
      await cancelPendingEmailChange(tx, auth.user.id);
      await revokeAllRefreshFamilies(tx, auth.user.id, 'password-change');
    });
  } catch (error) {
    if (!(error instanceof EpochAdvancePreconditionError)) throw error;
    // The verified password belonged to an older credential generation. The
    // attempted write rolled back with the failed CAS, so answer exactly like
    // a current-password mismatch and perform no post-commit cleanup/audit.
    return c.json({
      error: 'Current password is incorrect',
      message: 'Current password is incorrect',
      code: 'invalid_credentials',
    }, 400);
  }

  // Invalidate all sessions — separate legacy mechanism, not absorbed by the
  // lifecycle service (overseer decision 2026-07-11); best-effort, password
  // is already changed and durably committed above.
  await invalidateAllUserSessions(auth.user.id);
  // Cheap hot-path marker for the caller's own cookie — decoupled from the
  // durable per-family revoke above so a Redis blip here can't roll it back.
  await revokeCurrentRefreshTokenJti(c, auth.user.id).catch((error) =>
    console.error('[auth] Failed to revoke current refresh token after password change:', error),
  );
  // See /reset-password above — kill live remote-desktop/terminal/tunnel
  // sessions so this containment action isn't asymmetric with suspend/role
  // change/membership removal/MFA change, all of which already do this.
  // Surfaced in the audit details, not as a blocking response — same
  // treatment as /reset-password and the admin MFA-reset route.
  const remoteTeardownResult = await terminateUserRemoteSessions(auth.user.id);
  // Post-commit cleanup (Redis JWT cutoff + permission-cache clear + MCP
  // OAuth grant sweep) — best-effort and independent per step; the durable
  // revocation above is already committed regardless of outcome here.
  await runPostCommitCleanup(auth.user.id);

  // Audit log
  const changeAuditOrgId = await resolveUserAuditOrgId(auth.user.id);
  writeAuthAudit(c, {
    orgId: changeAuditOrgId ?? undefined,
    action: 'user.password.change',
    result: 'success',
    userId: auth.user.id,
    email: auth.user.email,
    details: { teardownFailed: remoteTeardownResult === TEARDOWN_FAILED },
  });

  return c.json({ success: true, message: 'Password changed successfully' });
});

// Get current user (requires auth)
passwordRoutes.get('/me', authMiddleware, async (c) => {
  const auth = c.get('auth');

  const [user] = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      avatarUrl: users.avatarUrl,
      mfaEnabled: users.mfaEnabled,
      mfaMethod: users.mfaMethod,
      phoneNumber: users.phoneNumber,
      phoneVerified: users.phoneVerified,
      status: users.status,
      lastLoginAt: users.lastLoginAt,
      createdAt: users.createdAt,
      // #4018: selected ONLY to derive the `hasPassword` boolean below. It is
      // destructured out of the response object in the same statement that
      // computes the flag, exactly as `phoneNumber` is, so the hash itself is
      // never serialized. Asserted by password.test.ts.
      passwordHash: users.passwordHash
    })
    .from(users)
    .where(eq(users.id, auth.user.id))
    .limit(1);

  if (!user) {
    return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'User not found');
  }

  const { phoneNumber: rawPhone, passwordHash, ...userWithoutPhone } = user;
  const effectiveMfaEnabled = ENABLE_2FA ? user.mfaEnabled : false;
  return c.json({
    user: {
      ...userWithoutPhone,
      // Whether a password step-up is even possible for this account. An
      // SSO-provisioned (JIT) user has no password, so the profile UI must
      // offer the IdP re-authentication road instead of a password prompt.
      hasPassword: passwordHash != null,
      mfaEnabled: effectiveMfaEnabled,
      mfaMethod: effectiveMfaEnabled ? (user.mfaMethod || 'totp') : null,
      phoneLast4: ENABLE_2FA ? (rawPhone?.slice(-4) || null) : null
    }
  });
});
