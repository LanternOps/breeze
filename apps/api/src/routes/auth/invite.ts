import { Hono } from 'hono';
import type { Context } from 'hono';
import { zValidator } from '../../lib/validation';
import { and, eq } from 'drizzle-orm';
import * as dbModule from '../../db';
import { users, partners, organizations } from '../../db/schema';
import {
  hashPassword,
  isPasswordStrong,
  getRedis,
  rateLimiter,
  getEffectiveMfaPolicy,
} from '../../services';
import { resolveNoFactorSessionMfa } from '../../services/mfaAssuranceSource';
import {
  AuthBindingRotationRequiredError,
  AuthBindingUnavailableError,
  AuthIssuanceCapabilityError,
  AuthIssuanceConflictError,
  beginAuthIssuance,
  cancelAuthIssuance,
  finishAuthIssuance,
} from '../../services/authBrowserTransition';
import {
  bindIssuedUserSession,
  issueUserSession,
  type UserSessionIdentity,
} from '../../services/userSession';
import {
  advanceUserEpochs,
  lockActiveRefreshFamiliesForUsers,
  revokeAllRefreshFamilies,
} from '../../services/authLifecycle';
import { acceptInviteSchema, invitePreviewSchema, ENABLE_2FA } from './schemas';
import {
  getClientRateLimitKey,
  resolveCurrentUserTokenContext,
  resolveUserAuditOrgId,
  writeAuthAudit,
  toPublicTokens,
  hashInviteToken,
  inviteUserRedisKey,
  installAuthorizedUserSessionCookies,
} from './helpers';
import { markMailLinkUsed } from '../../services/mailLinks/store';
import { readMobileDeviceId } from '../../services/mobileDeviceBinding';
import { deleteRefusedStaffInviteGrant, readStaffInviteGrant, staffInviteGrantKeys, type StaffInviteGrantRead } from '../../services/staffInviteGrant';
import { installAuthBindingReplacement, requestAuthBinding } from './binding';

const { db, withSystemDbAccessContext } = dbModule;

export const inviteRoutes = new Hono();

function inviteIssuanceError(c: Context, error: unknown): Response | null {
  if (error instanceof AuthBindingRotationRequiredError) {
    installAuthBindingReplacement(c, error.replacement);
    return c.json({
      error: 'Authentication binding refresh required',
      reason: 'binding_refresh',
    }, 428);
  }
  if (
    error instanceof AuthBindingUnavailableError
    || error instanceof AuthIssuanceConflictError
    || error instanceof AuthIssuanceCapabilityError
  ) {
    return c.json({ error: 'Authentication temporarily unavailable' }, 409);
  }
  return null;
}

/**
 * Something is stored for the invite's token but the API did not write it for
 * that token (or, once unsealed invites are no longer honoured, it is not
 * sealed at all). The caller answers exactly as for an unknown token; this
 * writes the audit row. The value names no account we can trust, so the row
 * carries none.
 */
function auditRefusedInvite(c: Context, action: 'user.invite.accepted' | 'user.invite.preview', refused: Extract<StaffInviteGrantRead, { status: 'refused' }>): void {
  writeAuthAudit(c, {
    action,
    result: 'denied',
    reason: 'invite_grant_unverified',
    details: { refusal: refused.reason },
  });
}

function setInviteTokenNoStore(c: Context): void {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
}

async function handleInvitePreview(c: Context, token: string) {
  setInviteTokenNoStore(c);
  if (!token) return c.json({ error: 'missing token' }, 400);

  const rateLimitClient = getClientRateLimitKey(c);
  const redis = getRedis();
  if (!redis) return c.json({ error: 'unavailable' }, 503);

  const rateCheck = await rateLimiter(redis, `invite-preview:${rateLimitClient}`, 30, 600);
  if (!rateCheck.allowed) return c.json({ error: 'rate_limited' }, 429);

  const tokenHash = hashInviteToken(token);
  const grant = await readStaffInviteGrant(redis, tokenHash);
  if (grant.status === 'unavailable') return c.json({ error: 'unavailable' }, 503);
  if (grant.status === 'refused') auditRefusedInvite(c, 'user.invite.preview', grant);
  if (grant.status !== 'ok') return c.json({ error: 'invalid_or_expired' }, 404);
  const userId = grant.userId;

  const [row] = await withSystemDbAccessContext(async () =>
    db
      .select({
        email: users.email,
        name: users.name,
        status: users.status,
        partnerName: partners.name,
        orgName: organizations.name,
      })
      .from(users)
      .leftJoin(partners, eq(partners.id, users.partnerId))
      .leftJoin(organizations, eq(organizations.id, users.orgId))
      .where(eq(users.id, userId))
      .limit(1),
  );

  if (!row) return c.json({ error: 'invalid_or_expired' }, 404);
  if (row.status !== 'invited') return c.json({ error: 'already_accepted' }, 410);

  return c.json({
    email: row.email,
    name: row.name,
    partnerName: row.partnerName ?? undefined,
    orgName: row.orgName ?? undefined,
  });
}

inviteRoutes.post('/invite/preview', zValidator('json', invitePreviewSchema), async (c) => {
  const { token } = c.req.valid('json');
  return handleInvitePreview(c, token);
});

inviteRoutes.get('/invite/preview/:token', async (c) => {
  if (process.env.AUTH_LEGACY_INVITE_PREVIEW_PATH !== '1') {
    setInviteTokenNoStore(c);
    return c.json({ error: 'Invite preview tokens must be submitted in the request body' }, 410);
  }
  return handleInvitePreview(c, c.req.param('token'));
});

inviteRoutes.post('/accept-invite', zValidator('json', acceptInviteSchema), async (c) => {
  setInviteTokenNoStore(c);
  const { token, password } = c.req.valid('json');
  const rateLimitClient = getClientRateLimitKey(c);

  const redis = getRedis();
  if (!redis) {
    return c.json({ error: 'Service temporarily unavailable' }, 503);
  }

  // Rate limit by IP
  const rateCheck = await rateLimiter(redis, `accept-invite:${rateLimitClient}`, 10, 3600);
  if (!rateCheck.allowed) {
    return c.json({ error: 'Too many attempts. Please try again later.' }, 429);
  }

  const passwordCheck = isPasswordStrong(password);
  if (!passwordCheck.valid) {
    return c.json({ error: passwordCheck.errors[0] }, 400);
  }

  // Only an invite the API wrote for THIS token is honoured (and, until the
  // one-time sealing step has finished or its time limit has passed, an
  // unsealed one from an earlier release). Anything else is refused exactly
  // like an unknown token, removed when it came from Redis (only while the key
  // still holds the value that was judged), and audited. When whether an unsealed invite is still
  // honoured cannot be read, the invite is neither accepted nor removed.
  const tokenHash = hashInviteToken(token);
  const grant = await readStaffInviteGrant(redis, tokenHash);
  if (grant.status === 'unavailable') {
    return c.json({ error: 'Service temporarily unavailable' }, 503);
  }
  if (grant.status === 'refused') {
    auditRefusedInvite(c, 'user.invite.accepted', grant);
    if (grant.redis) {
      await deleteRefusedStaffInviteGrant(redis, grant.redis.key, grant.redis.raw).catch((err: unknown) => {
        console.error('[AcceptInvite] Failed to delete a refused invite value:', err);
      });
    }
  }
  if (grant.status !== 'ok') {
    return c.json({ error: 'Invalid or expired invite token' }, 400);
  }
  const { userId, linkId } = grant;

  // Pre-auth lookup — wrap in system scope so the `users` RLS policy
  // doesn't deny the read before the real request scope is applied.
  const [user] = await withSystemDbAccessContext(async () =>
    db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        status: users.status,
        authEpoch: users.authEpoch,
        mfaEpoch: users.mfaEpoch,
        mfaEnabled: users.mfaEnabled,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
  );

  if (!user) {
    return c.json({ error: 'User not found' }, 400);
  }

  if (user.status !== 'invited') {
    return c.json({ error: 'This invite has already been accepted' }, 400);
  }

  const context = await resolveCurrentUserTokenContext(userId);
  // #11854: record the same MFA state a fresh /auth/login would for this user
  // under this policy. Setting a password proves no factor, so this is the
  // login route's no-factor arm: policy-admitted when the effective policy
  // does not require MFA, locked to enrollment (mfa:false) when it does, and
  // never assured for an account that already holds a factor it did not prove
  // here (a re-invited account can keep its factors).
  //
  // Fail closed on a settings-read error, as registration auto-login does:
  // this one-time mint used to be unconditionally mfa:false, so a read blip
  // costs at most an unassured session (the old outcome), never an assured
  // session the tenant's policy would refuse.
  const policy = await getEffectiveMfaPolicy({
    scope: context.scope,
    userId: user.id,
    orgId: context.orgId,
    partnerId: context.partnerId,
  }, { failClosed: true });
  const sessionMfa = resolveNoFactorSessionMfa({
    twoFactorEnabled: ENABLE_2FA,
    userMfaEnabled: user.mfaEnabled === true,
    policyRequired: policy.required,
  });
  const identity: UserSessionIdentity = {
    userId: user.id,
    email: user.email,
    roleId: context.roleId,
    orgId: context.orgId,
    partnerId: context.partnerId,
    scope: context.scope,
    mfa: sessionMfa.mfa,
    mfaSrc: sessionMfa.mfaSrc,
    // As at a login: signing out finds the push registration of the phone by it.
    mobileDeviceId: readMobileDeviceId(c) ?? undefined,
  };
  const passwordHash = await hashPassword(password);

  let capability;
  try {
    capability = await beginAuthIssuance(requestAuthBinding(c));
    const guardedCapability = capability;
    const issued = await finishAuthIssuance(guardedCapability, async (tx) => {
      // This update decides between two accepts at the same moment: the second
      // waits for the account's row and then finds it no longer invited.
      const activated = await tx
        .update(users)
        .set({
          passwordHash,
          status: 'active',
          passwordChangedAt: new Date(),
          // Accepting signs the person in (`issueUserSession` below), as a login does.
          lastLoginAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(
          eq(users.id, userId),
          eq(users.status, 'invited'),
          eq(users.authEpoch, user.authEpoch),
          eq(users.mfaEpoch, user.mfaEpoch),
        ))
        .returning({ id: users.id });
      if (activated.length !== 1) throw new AuthIssuanceCapabilityError();
      // The invitation is used up together with the activation, or not at all.
      // After the account, as everybody who ends an invitation does: the other
      // order can deadlock with a deletion or with an invitation sent again.
      if (linkId && !(await markMailLinkUsed(linkId, tokenHash, tx))) throw new AuthIssuanceCapabilityError();

      const epochs = await advanceUserEpochs(tx, userId, { auth: true, passwordReset: true, credential: true });
      await lockActiveRefreshFamiliesForUsers(tx, [userId]);
      await revokeAllRefreshFamilies(tx, userId, 'invite_accepted');
      return issueUserSession(identity, {
        tx,
        capability: guardedCapability,
        expectedEpochs: { authEpoch: epochs.authEpoch, mfaEpoch: epochs.mfaEpoch },
      });
    });

    await bindIssuedUserSession(issued);
    // An invitation an earlier version kept in Redis; without one this deletes nothing.
    await redis.del(...staffInviteGrantKeys(tokenHash)).catch((err: unknown) => {
      console.error('[AcceptInvite] Failed to delete invite token after commit:', err);
    });
    await redis.del(inviteUserRedisKey(userId)).catch((err: unknown) => {
      console.error('[AcceptInvite] Failed to delete invite-user key after commit:', err);
    });
    installAuthorizedUserSessionCookies(c, issued);

    const auditOrgId = await resolveUserAuditOrgId(userId);
    writeAuthAudit(c, {
      orgId: auditOrgId ?? undefined,
      action: 'user.invite.accepted',
      result: 'success',
      userId: user.id,
      email: user.email,
      name: user.name,
    });
    writeAuthAudit(c, {
      orgId: auditOrgId ?? undefined,
      action: 'user.password.set',
      result: 'success',
      userId: user.id,
      email: user.email,
      name: user.name,
    });

    return c.json({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        mfaEnabled: ENABLE_2FA ? user.mfaEnabled === true : false,
      },
      tokens: toPublicTokens(issued),
      // Same enrollment signal /auth/login returns for a no-factor session.
      mfaEnrollmentRequired: sessionMfa.mfaEnrollmentRequired,
      enrollUrl: sessionMfa.mfaEnrollmentRequired ? '/auth/mfa/setup' : undefined,
    });
  } catch (err) {
    if (capability) await cancelAuthIssuance(capability).catch(() => undefined);
    const response = inviteIssuanceError(c, err);
    if (response) return response;
    console.error(`[AcceptInvite] Failed guarded activation for ${userId}:`, err);
    return c.json({ error: 'Failed to activate account. Please try again.' }, 500);
  }
});
