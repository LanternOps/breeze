/**
 * Where an identity provider re-authentication (`POST /sso/reauth/start`)
 * returns to. The caller names a page from a fixed list; the path itself is
 * always a constant from here, stored on the `sso_sessions` row and read back
 * through `reauthReturnPath`, so neither a request nor a stored value can
 * turn the callback into an open redirect.
 *
 * The return page is presentation only. Which grant the callback mints, and for
 * whom, does not depend on it.
 */
import { and, eq, isNotNull } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { db, withSystemDbAccessContext } from '../db';
import { ssoSessions } from '../db/schema';

const RETURN_PATHS = {
  profile: '/settings/profile',
  // The (forced) MFA enrollment page. An enrollment-only session can open it;
  // it cannot use the profile page.
  mfa_enrollment: '/auth/mfa/setup',
} as const;

/**
 * The browser keeps the signed state cookie for longer than the transaction
 * lives (`sso_sessions.expires_at`, which alone decides whether the trip can
 * still complete), so a person who took too long is recognised and returned to
 * their page with a reason.
 */
export const REAUTH_STATE_COOKIE_MAX_AGE_SECONDS = 60 * 60;

const reauthStartSchema = z.object({
  returnTo: z.enum(['profile', 'mfa_enrollment']).default('profile'),
});

/**
 * Reads the optional start body. An absent body is the profile page's request.
 * Returns the return path, or null when the body is not acceptable.
 */
export function parseReauthStartBody(raw: string): string | null {
  let body: unknown = {};
  if (raw.trim() !== '') {
    try {
      body = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const parsed = reauthStartSchema.safeParse(body);
  return parsed.success ? RETURN_PATHS[parsed.data.returnTo] : null;
}

function reauthReturnPath(stored: string): string {
  return stored === RETURN_PATHS.mfa_enrollment ? RETURN_PATHS.mfa_enrollment : RETURN_PATHS.profile;
}

/**
 * Ends a re-authentication that cannot complete (the provider refused, or the
 * trip outlived its transaction) and says where it started. Null when `state`
 * does not belong to a re-authentication. The caller must have verified the
 * signed state cookie first.
 */
async function endReauthTransaction(state: string): Promise<string | null> {
  try {
    const [row] = await withSystemDbAccessContext(() =>
      db
        .delete(ssoSessions)
        .where(and(eq(ssoSessions.state, state), isNotNull(ssoSessions.reauthUserId)))
        .returning({ redirectUrl: ssoSessions.redirectUrl })
    );
    return row ? row.redirectUrl ?? '' : null;
  } catch (err) {
    // Only the landing page is at stake: the caller falls back to /login.
    console.error('[sso] could not end a re-authentication transaction:', err);
    return null;
  }
}

declare module 'hono' {
  interface ContextVariableMap {
    /** Set by the SSO callback once it has claimed a re-authentication. */
    ssoReauthReturnUrl?: string;
  }
}

/** Coarse public code for a callback failure that names a sign-in reason. */
const LOGIN_REASON_TO_REAUTH_CODE: Record<string, string> = {
  provider_not_found: 'provider_inactive',
  sso_no_id_token: 'idp_verify_failed',
  sso_provider_unverified: 'idp_verify_failed',
  sso_subject_mismatch: 'idp_verify_failed',
  sso_no_subject: 'idp_verify_failed',
  domain_not_allowed: 'domain_not_allowed',
};

/**
 * Runs around the SSO callback and sends the outcome of a re-authentication,
 * good or bad, to the page it started from. The person is signed in, so a
 * failure belongs on that page and not on /login. It only rewrites the redirect
 * the callback already decided on: what the callback proves, mints or refuses
 * does not depend on it. Sign-ins, account links and provider tests pass
 * through untouched.
 */
export function createReauthReturn(deps: {
  isValidStateCookie: (state: string, cookieHeader: string | undefined) => boolean;
}): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const location = c.res.headers.get('location');
    if (!location) return;
    const [target = '', fragment] = location.split('#', 2);
    const [path, query] = target.split('?', 2);
    const params = new URLSearchParams(query);
    const loginReason = path === '/login' ? params.get('error') ?? '' : null;

    const claimed = c.get('ssoReauthReturnUrl');
    if (claimed !== undefined) {
      const page = reauthReturnPath(claimed);
      if (fragment?.startsWith('ssoReauthGrant=')) {
        // Fragment, not query: never sent to the server, never in an access log.
        c.header('Location', `${page}#${fragment}`);
        return;
      }
      const code = loginReason !== null
        ? LOGIN_REASON_TO_REAUTH_CODE[loginReason] ?? 'reauth_failed'
        : params.get('ssoReauthError') ?? 'reauth_failed';
      c.header('Location', `${page}?ssoReauthError=${encodeURIComponent(code)}`);
      return;
    }

    // The callback ended before it claimed a transaction: the provider answered
    // with an error, or the transaction is no longer live. Only a browser that
    // holds the signed cookie for this `state` is told anything about it.
    const code = loginReason === 'sso_error'
      ? 'provider_refused'
      : loginReason === 'session_expired' ? 'reauth_expired' : null;
    const state = c.req.query('state');
    if (!code || !state || !deps.isValidStateCookie(state, c.req.header('cookie'))) return;
    const ended = await endReauthTransaction(state);
    if (ended !== null) c.header('Location', `${reauthReturnPath(ended)}?ssoReauthError=${code}`);
  };
}
