import type { Context, Next } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { SIGN_OUT_TRIGGERS, type SignOutTrigger } from '@breeze/shared';
import { authMiddleware } from '../../middleware/auth';
import { createAuditLogAsync } from '../../services/auditService';
import { endSignedOutDesktops, recordLateDeliberateSignOut } from '../../services/deliberateSignOut';
import { verifyToken, type TokenPayload } from '../../services/jwt';
import { captureException } from '../../services/sentry';
import { lookupUserRevocation } from '../../services/tokenRevocation';
import { getClientIP, validateStrictCookieCsrfRequest } from './helpers';

/**
 * Who started the sign-out, from the request body. An older app or a script
 * sends nothing, and an unreadable or unknown value counts the same: a sign-out
 * is never refused for it, and only a clear `user_request` ends a desktop.
 */
export async function readSignOutTrigger(c: Context): Promise<SignOutTrigger | 'not_stated'> {
  const body: unknown = await c.req.json().catch(() => null);
  const trigger = (body as { trigger?: unknown } | null)?.trigger;
  return SIGN_OUT_TRIGGERS.find((known) => known === trigger) ?? 'not_stated';
}

type SignOutRoutePerson = Readonly<{ id: string; email: string; name?: string; orgId: string | null }>;

/** The audit row of a sign-out, with which kind it was. */
export function auditSignOut(
  c: Context,
  who: SignOutRoutePerson,
  outcome: { result: 'success' | 'failure'; details: { signOut: SignOutTrigger | 'not_stated' } & Record<string, unknown> },
): void {
  void createAuditLogAsync({
    orgId: who.orgId ?? undefined,
    actorId: who.id,
    actorEmail: who.email,
    action: 'user.logout',
    resourceType: 'user',
    resourceId: who.id,
    resourceName: who.name,
    ipAddress: getClientIP(c),
    userAgent: c.req.header('user-agent'),
    ...outcome,
  });
}

/**
 * The person signed out of a sign-in that was already over. Nothing is left to
 * sign out of, but their desktops still have to end. Never throws: the request
 * is being answered with its own error already.
 */
export async function noteLateSignOut(
  c: Context,
  who: SignOutRoutePerson,
  authEpoch: number,
): Promise<void> {
  try {
    if (!await recordLateDeliberateSignOut(who.id, authEpoch)) return;
    endSignedOutDesktops(who.id);
    auditSignOut(c, who, { result: 'success', details: { signOut: 'user_request', alreadySignedOut: true } });
  } catch (err) {
    // Reported to the operators; the answer to the request stays the same.
    console.error(`[auth] Recording a late sign-out of user ${who.id} failed:`, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
}

/** Who signs out, and the access token they do it with. Behind signOutAuthMiddleware. */
export function signingOut(c: Context): { who: SignOutRoutePerson; token: TokenPayload | null } {
  const token = c.get('signOutToken');
  if (token) return { who: { id: token.sub, email: token.email, orgId: token.orgId }, token };
  const auth = c.get('auth');
  return {
    who: { id: auth.user.id, email: auth.user.email, name: auth.user.name, orgId: auth.orgId },
    token: auth.token,
  };
}

declare module 'hono' {
  interface ContextVariableMap {
    /** Set instead of `auth` when a sign-out goes on without Redis. */
    signOutToken?: TokenPayload;
  }
}

/**
 * authMiddleware for the sign-out routes, which must do their work in two cases
 * where it answers 401:
 *
 * - Redis is away, and nobody can say whether the token was revoked. Postgres
 *   can: the sign-out itself compares the token with the live user row, under
 *   its lock, and gives no authority to a token that is over.
 * - The sign-in is over already, because the inactivity sign-out of another tab
 *   came first. The 401 stands, but when the person pressed "Sign out" there, it
 *   counts for their desktops. The CSRF cookie is not asked for: that other
 *   sign-out cleared it for the whole browser, and the bearer token is a proof
 *   no other site can make the browser send.
 *
 * The token must be genuine and not expired in both.
 */
export async function signOutAuthMiddleware(c: Context, next: Next): Promise<void | Response> {
  let admitted = false;
  try {
    return await authMiddleware(c, async () => {
      admitted = true;
      await next();
    });
  } catch (err) {
    if (admitted || !(err instanceof HTTPException) || err.status !== 401) throw err;
    const bearer = /^Bearer (.+)$/.exec(c.req.header('Authorization') ?? '')?.[1];
    const token = bearer ? await verifyToken(bearer) : null;
    if (token?.type !== 'access' || typeof token.aep !== 'number') throw err;

    if (
      validateStrictCookieCsrfRequest(c) === null
      && await lookupUserRevocation(token.sub, token.iat) === 'unavailable'
    ) {
      c.set('signOutToken', token);
      return next();
    }
    if (await readSignOutTrigger(c) === 'user_request') {
      await noteLateSignOut(c, { id: token.sub, email: token.email, orgId: token.orgId }, token.aep);
    }
    throw err;
  }
}
