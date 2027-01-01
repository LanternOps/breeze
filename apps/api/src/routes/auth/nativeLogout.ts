import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { users } from '../../db/schema';
import { createAuditLogAsync } from '../../services/auditService';
import {
  AuthBindingRotationRequiredError,
  AuthBindingUnavailableError,
  NATIVE_AUTH_BINDING_HEADER,
} from '../../services/authBrowserTransition';
import { performNativeTerminalLogout } from '../../services/terminalLogout';
import { clearRefreshTokenCookie, getClientIP } from './helpers';

export const nativeLogoutRoutes = new Hono();

/**
 * Sign-out for the phone app.
 *
 * The credential is the signed native binding: a secret only this phone holds,
 * which names exactly one session. No access token is needed. Being a custom
 * header it cannot be sent by a cross-site form, and any request with browser
 * signals is refused.
 */
nativeLogoutRoutes.post('/native/logout', async (c) => {
  if (c.req.header('origin') || c.req.header('sec-fetch-site')) {
    return c.json({ error: 'This sign-out is for the mobile app' }, 403);
  }

  const value = c.req.header(NATIVE_AUTH_BINDING_HEADER)?.trim() ?? '';
  let ended: Awaited<ReturnType<typeof performNativeTerminalLogout>>;
  try {
    ended = await performNativeTerminalLogout({ kind: 'native', value });
  } catch (error) {
    if (error instanceof AuthBindingRotationRequiredError || error instanceof AuthBindingUnavailableError) {
      return c.json({ error: 'Invalid authentication binding' }, 401);
    }
    console.error(
      '[auth] Durable native logout failed',
      { name: 'TerminalLogoutError', reason: 'durable_revocation_failed' },
    );
    return c.json({ error: 'Logout could not be fully completed. Please try again.' }, 500);
  }

  clearRefreshTokenCookie(c);
  if (ended.userId && !ended.alreadyEnded) {
    await auditNativeLogout(ended.userId, getClientIP(c), c.req.header('user-agent'));
  }
  return c.json({ success: true });
});

/** The session is already ended here, so a failed lookup must not fail the request. */
async function auditNativeLogout(userId: string, ipAddress: string, userAgent: string | undefined) {
  let user: { email: string; name: string; orgId: string | null } | undefined;
  try {
    [user] = await withSystemDbAccessContext(() => db
      .select({ email: users.email, name: users.name, orgId: users.orgId })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1));
  } catch {
    console.error('[auth] Native logout could not read the user for its audit entry');
  }
  createAuditLogAsync({
    orgId: user?.orgId ?? undefined,
    actorId: userId,
    actorEmail: user?.email,
    action: 'user.logout',
    resourceType: 'user',
    resourceId: userId,
    resourceName: user?.name,
    ipAddress,
    userAgent,
    result: 'success',
    details: { client: 'mobile' },
  });
}
