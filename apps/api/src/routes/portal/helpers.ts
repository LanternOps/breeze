import type { Context, MiddlewareHandler } from 'hono';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import type Redis from 'ioredis';
import { envStr } from '../../utils/envStr';
import { getTrustedClientIp, getTrustedClientIpOrUndefined } from '../../services/clientIp';
import { isRequestConnectionSecure } from '../auth/helpers';
import { writeAuditEvent } from '../../services/auditEvents';
import { DEFAULT_ALLOWED_ORIGINS } from '../../services/corsOrigins';
import { getRedis } from '../../services/redis';
import { portalBase } from '../../services/portalUrl';
import type { PortalSession } from './schemas';
import { isSameOriginRequest } from '../../services/requestTransport';
import {
  PORTAL_SESSION_COOKIE_NAME,
  PORTAL_SESSION_COOKIE_PATH,
  SESSION_TTL_SECONDS,
  CSRF_HEADER_NAME,
  PORTAL_CSRF_COOKIE_NAME,
  PORTAL_CSRF_COOKIE_PATH,
  PORTAL_SESSION_CAP,
  PORTAL_RESET_TOKEN_CAP,
  STATE_SWEEP_INTERVAL_MS,
  PORTAL_USE_REDIS,
  PORTAL_REDIS_KEYS,
  PORTAL_INVITE_TOKEN_CAP,
  PORTAL_SELF_REGISTER_TOKEN_CAP,
} from './schemas';
import {
  capMapByOldest,
  checkRateLimit,
  portalRateLimitBuckets,
} from '../../services/portal/rateLimit';

// The rate limiter moved to services/portal/rateLimit.ts (see its header);
// re-exported so the auth routes and tests keep importing it from here.
export { capMapByOldest, checkRateLimit, portalRateLimitBuckets };

// ============================================
// In-memory state
// ============================================

export const portalSessions = new Map<string, PortalSession>();
/**
 * In-memory capability-token store (used only when Redis is off), keyed by the
 * sha256 of the raw token. `payload` is the serialized purpose-bound payload
 * written and consumed by ./capabilityTokens.ts.
 */
export type PortalTokenEntry = { payload: string; expiresAt: Date; createdAt: Date };
export const portalResetTokens = new Map<string, PortalTokenEntry>();
export const portalInviteTokens = new Map<string, PortalTokenEntry>();
/** Self-registration links (W6, plan D8); same entry shape, 30-minute expiry. */
export const portalSelfRegisterTokens = new Map<string, PortalTokenEntry>();
/**
 * In-memory twins (Redis off) of the portal OIDC flow state and the Entra
 * tenant proof-run links (W4), keyed by the sha256 of the raw value, the same
 * entry shape as the capability tokens. Written and consumed by
 * services/portalOidc/stateStore.ts and the proof-run link routes.
 */
export const portalOidcStates = new Map<string, PortalTokenEntry>();
export const portalEntraProofRuns = new Map<string, PortalTokenEntry>();
export const PORTAL_OIDC_STATE_CAP = 20000;
export const PORTAL_ENTRA_PROOF_RUN_CAP = 5000;
let lastStateSweepAtMs = 0;

// ============================================
// Utility functions
// ============================================

export { getPagination } from '../../utils/pagination';

export function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

export function getClientIp(c: Context): string {
  return getTrustedClientIp(c);
}

/** Who presented a portal token, for the capability refusal audit row. */
export function capabilityRequestMeta(c: Context): { ipAddress?: string; userAgent?: string } {
  return { ipAddress: getTrustedClientIpOrUndefined(c), userAgent: c.req.header('user-agent') ?? undefined };
}

export type PortalCachePolicy = {
  scope: 'private' | 'public';
  browserMaxAgeSeconds: number;
  staleWhileRevalidateSeconds: number;
  sharedMaxAgeSeconds?: number;
  vary?: string[];
};

export function applyPortalCacheHeaders(c: Context, policy: PortalCachePolicy): void {
  if (policy.scope === 'public') {
    const sharedMaxAge = policy.sharedMaxAgeSeconds ?? policy.browserMaxAgeSeconds;
    c.header(
      'Cache-Control',
      `public, max-age=${policy.browserMaxAgeSeconds}, s-maxage=${sharedMaxAge}, stale-while-revalidate=${policy.staleWhileRevalidateSeconds}`
    );
    c.header(
      'CDN-Cache-Control',
      `public, max-age=${sharedMaxAge}, stale-while-revalidate=${policy.staleWhileRevalidateSeconds}`
    );
  } else {
    c.header(
      'Cache-Control',
      `private, max-age=${policy.browserMaxAgeSeconds}, stale-while-revalidate=${policy.staleWhileRevalidateSeconds}`
    );
  }

  if (policy.vary && policy.vary.length > 0) {
    c.header('Vary', policy.vary.join(', '));
  }
}

export function buildWeakEtag(payload: unknown): string {
  const serialized = JSON.stringify(payload) ?? '';
  const digest = createHash('sha1').update(serialized).digest('base64url');
  return `W/"${digest}"`;
}

export function isEtagFresh(ifNoneMatchHeader: string | undefined, etag: string): boolean {
  if (!ifNoneMatchHeader) {
    return false;
  }

  return ifNoneMatchHeader
    .split(',')
    .map((tag) => tag.trim())
    .includes(etag);
}

export function respondWithPortalPrivateCache(c: Context, payload: unknown) {
  applyPortalCacheHeaders(c, {
    scope: 'private',
    browserMaxAgeSeconds: 30,
    staleWhileRevalidateSeconds: 0,
    vary: ['Authorization', 'Cookie'],
  });

  // `asOf` changes on every request and does not describe the underlying data.
  // Exclude it from the ETag so an unchanged payload can revalidate to 304.
  const etagPayload = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? { ...(payload as Record<string, unknown>), asOf: undefined }
    : payload;
  const etag = buildWeakEtag(etagPayload);
  c.header('ETag', etag);
  if (isEtagFresh(c.req.header('if-none-match'), etag)) {
    return new Response(null, { status: 304, headers: c.res.headers });
  }
  return c.json(payload);
}

// ============================================
// Cookie helpers
// ============================================

export function isSecureCookieEnvironment(): boolean {
  return process.env.NODE_ENV === 'production';
}

type SameSiteValue = 'Lax' | 'Strict' | 'None';

function normalizeSameSite(raw: string | undefined): SameSiteValue {
  const value = raw?.trim().toLowerCase();
  if (value === 'strict') return 'Strict';
  if (value === 'none') return 'None';
  return 'Lax';
}

/**
 * PORTAL_-prefixed override wins over the generic name only when CONFIGURED —
 * `''` must fall through, not shadow. Same reasoning (and same #3239 fix) as
 * resolveAuthCookieSameSite() in ../auth/helpers.ts; see the note there.
 */
function resolvePortalCookieSameSite(): SameSiteValue {
  return normalizeSameSite(envStr('PORTAL_COOKIE_SAME_SITE', envStr('COOKIE_SAME_SITE', '')));
}

function forcePortalSecureCookie(): boolean {
  const forceSecure = envStr('PORTAL_COOKIE_FORCE_SECURE', envStr('COOKIE_FORCE_SECURE', '')).toLowerCase();
  return forceSecure === '1' || forceSecure === 'true';
}

function shouldSetSecureCookie(sameSite: SameSiteValue, connectionSecure: boolean): boolean {
  if (sameSite === 'None') {
    // Browsers require Secure when SameSite=None.
    return true;
  }
  if (forcePortalSecureCookie()) {
    return true;
  }
  return connectionSecure;
}

function buildCookieSecuritySuffix(sameSite: SameSiteValue, connectionSecure: boolean): string {
  const secure = shouldSetSecureCookie(sameSite, connectionSecure) ? '; Secure' : '';
  return `; SameSite=${sameSite}${secure}`;
}

// `connectionSecure` is required on every build* function so no caller can
// silently fall back to the pre-#1618 NODE_ENV heuristic (#2611 — the portal
// surface had its own copy of that footgun). Derive it from the request via
// isRequestConnectionSecure(c), or use the set/clear entry points below, which
// also emit the misconfiguration warnings.
export function buildPortalSessionCookie(token: string, connectionSecure: boolean): string {
  const sameSite = resolvePortalCookieSameSite();
  return `${PORTAL_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=${PORTAL_SESSION_COOKIE_PATH}; HttpOnly${buildCookieSecuritySuffix(sameSite, connectionSecure)}; Max-Age=${SESSION_TTL_SECONDS}`;
}

export function buildPortalCsrfCookie(token: string, connectionSecure: boolean): string {
  const sameSite = resolvePortalCookieSameSite();
  return `${PORTAL_CSRF_COOKIE_NAME}=${encodeURIComponent(token)}; Path=${PORTAL_CSRF_COOKIE_PATH}${buildCookieSecuritySuffix(sameSite, connectionSecure)}; Max-Age=${SESSION_TTL_SECONDS}`;
}

export function buildClearPortalSessionCookie(connectionSecure: boolean): string {
  const sameSite = resolvePortalCookieSameSite();
  return `${PORTAL_SESSION_COOKIE_NAME}=; Path=${PORTAL_SESSION_COOKIE_PATH}; HttpOnly${buildCookieSecuritySuffix(sameSite, connectionSecure)}; Max-Age=0`;
}

export function buildClearPortalCsrfCookie(connectionSecure: boolean): string {
  const sameSite = resolvePortalCookieSameSite();
  return `${PORTAL_CSRF_COOKIE_NAME}=; Path=${PORTAL_CSRF_COOKIE_PATH}${buildCookieSecuritySuffix(sameSite, connectionSecure)}; Max-Age=0`;
}

// Throttled warnings so a busy misconfigured deployment logs periodically
// without flooding. Keyed per warning kind (a small fixed set — never by
// host/peer) so one misconfiguration class can't suppress reports of another.
// Module-scoped; resets on process restart. Mirrors the admin-app pattern
// (routes/auth/helpers.ts) on the portal surface (#2611).
const PORTAL_COOKIE_WARN_INTERVAL_MS = 10 * 60 * 1000;
const portalCookieLastWarnAt = new Map<string, number>();

function warnPortalCookieThrottled(kind: string, message: string): void {
  const now = Date.now();
  const last = portalCookieLastWarnAt.get(kind);
  if (last !== undefined && now - last < PORTAL_COOKIE_WARN_INTERVAL_MS) {
    return;
  }
  portalCookieLastWarnAt.set(kind, now);
  console.warn(message);
}

export function _resetPortalCookieWarnStateForTests(): void {
  portalCookieLastWarnAt.clear();
}

function describePortalCookieTransport(c: Context): string {
  const host = c.req.header('host') ?? 'unknown-host';
  const observedProto = c.req.header('x-forwarded-proto');
  return `host "${host}", X-Forwarded-Proto ${observedProto ? `"${observedProto}"` : 'absent'}`;
}

// Keyed off the ACTUAL Secure decision, not just the transport: `Secure` can be
// forced onto an insecure transport (PORTAL_COOKIE_FORCE_SECURE / SameSite=None),
// and that case breaks portal login outright — the warning must say so, not
// claim the cookies are non-Secure. The blind NODE_ENV fallback breadcrumb is
// emitted by the shared isRequestConnectionSecure().
function warnOnPortalCookieTransportMismatch(c: Context, sameSite: SameSiteValue, connectionSecure: boolean, secure: boolean): void {
  if (connectionSecure) {
    return;
  }
  if (secure) {
    // Explicit config forces `Secure` onto a transport the browser will reject
    // it on. Only reachable via deliberate configuration, so warn in every
    // environment — this is the #1618/#2611 symptom by operator choice.
    const cause = sameSite === 'None'
      ? 'PORTAL_COOKIE_SAME_SITE=None requires the Secure attribute'
      : 'PORTAL_COOKIE_FORCE_SECURE is set';
    warnPortalCookieThrottled(
      'forced-secure-over-http',
      `[portal] Issuing \`Secure\` session cookies over a NON-HTTPS request (${describePortalCookieTransport(c)}) because ${cause}. ` +
      'The browser WILL silently discard them and portal login WILL break (issue #2611). Fix TLS so the ' +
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
  warnPortalCookieThrottled(
    'insecure-transport',
    `[portal] Issuing NON-Secure session cookies: this production request arrived over HTTP (${describePortalCookieTransport(c)}). ` +
    'Persistent login will work, but the connection is not encrypted. If Breeze should be served over HTTPS, ' +
    'fix TLS / your reverse proxy so the browser reaches it over https and the proxy forwards ' +
    '`X-Forwarded-Proto: https` (see issue #2611).'
  );
}

/**
 * The SameSite and Secure attributes portal cookies carry on this request:
 * PORTAL_COOKIE_SAME_SITE, the connection test isRequestConnectionSecure(c)
 * and PORTAL_COOKIE_FORCE_SECURE, as for the session and CSRF cookies. For
 * other portal-page cookies (the Checkout return cookie) so they behave like
 * the session cookie in every deployment the portal supports.
 */
export function portalCookieAttributes(c: Context): { sameSite: SameSiteValue; secure: boolean; connectionSecure: boolean } {
  const connectionSecure = isRequestConnectionSecure(c);
  const sameSite = resolvePortalCookieSameSite();
  return { sameSite, secure: shouldSetSecureCookie(sameSite, connectionSecure), connectionSecure };
}

export function setPortalSessionCookies(c: Context, sessionToken: string): void {
  const { connectionSecure, sameSite, secure } = portalCookieAttributes(c);
  warnOnPortalCookieTransportMismatch(c, sameSite, connectionSecure, secure);
  c.header('Set-Cookie', buildPortalSessionCookie(sessionToken, connectionSecure), { append: true });
  c.header('Set-Cookie', buildPortalCsrfCookie(randomBytes(32).toString('hex'), connectionSecure), { append: true });
}

export function clearPortalSessionCookies(c: Context): void {
  // Derive from the same request so the clearing cookie's attributes match the
  // set cookie's within this transport (a `Secure` clear sent over HTTP would
  // itself be ignored by the browser, stranding the cookie).
  const connectionSecure = isRequestConnectionSecure(c);
  c.header('Set-Cookie', buildClearPortalSessionCookie(connectionSecure), { append: true });
  c.header('Set-Cookie', buildClearPortalCsrfCookie(connectionSecure), { append: true });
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

// ============================================
// Map cap / sweep helpers
// ============================================

export function sweepPortalState(nowMs: number = Date.now()) {
  if (nowMs - lastStateSweepAtMs < STATE_SWEEP_INTERVAL_MS) {
    return;
  }

  lastStateSweepAtMs = nowMs;

  for (const [token, session] of portalSessions.entries()) {
    if (session.expiresAt.getTime() <= nowMs) {
      portalSessions.delete(token);
    }
  }

  for (const [tokenHash, reset] of portalResetTokens.entries()) {
    if (reset.expiresAt.getTime() <= nowMs) {
      portalResetTokens.delete(tokenHash);
    }
  }

  for (const [tokenHash, invite] of portalInviteTokens.entries()) {
    if (invite.expiresAt.getTime() <= nowMs) {
      portalInviteTokens.delete(tokenHash);
    }
  }

  for (const map of [portalOidcStates, portalEntraProofRuns, portalSelfRegisterTokens]) {
    for (const [hash, entry] of map.entries()) {
      if (entry.expiresAt.getTime() <= nowMs) {
        map.delete(hash);
      }
    }
  }

  capMapByOldest(portalSessions, PORTAL_SESSION_CAP, (session) => session.createdAt.getTime());
  capMapByOldest(portalResetTokens, PORTAL_RESET_TOKEN_CAP, (token) => token.createdAt.getTime());
  capMapByOldest(portalInviteTokens, PORTAL_INVITE_TOKEN_CAP, (token) => token.createdAt.getTime());
  capMapByOldest(portalOidcStates, PORTAL_OIDC_STATE_CAP, (entry) => entry.createdAt.getTime());
  capMapByOldest(portalEntraProofRuns, PORTAL_ENTRA_PROOF_RUN_CAP, (entry) => entry.createdAt.getTime());
  capMapByOldest(portalSelfRegisterTokens, PORTAL_SELF_REGISTER_TOKEN_CAP, (entry) => entry.createdAt.getTime());
}

// ============================================
// Single-use values on Redis
// ============================================

/** GET then DEL in one server-side step: exactly one concurrent consumer sees the value. */
const GET_DEL_LUA = "local v=redis.call('GET',KEYS[1]) if v then redis.call('DEL',KEYS[1]) end return v";

/**
 * Atomically read and delete `key`: of any number of concurrent callers,
 * exactly one gets the value and the rest get null. The consume step of every
 * single-use portal value on Redis — capability tokens (./capabilityTokens.ts),
 * OIDC flow state and proof-run links (W4). The in-memory twins get the same
 * guarantee from a get + delete in one synchronous tick.
 */
export async function luaGetDel(redis: Redis, key: string): Promise<string | null> {
  const value = await redis.eval(GET_DEL_LUA, 1, key);
  return typeof value === 'string' ? value : null;
}

// ============================================
// Rate limiting (implementation: services/portal/rateLimit.ts)
// ============================================

export async function clearRateLimitKeys(keys: string[]) {
  if (PORTAL_USE_REDIS) {
    const redis = getRedis();
    if (redis) {
      const redisKeys = keys.flatMap((k) => [
        PORTAL_REDIS_KEYS.rlAttempts(k),
        PORTAL_REDIS_KEYS.rlBlock(k),
      ]);
      if (redisKeys.length > 0) {
        await redis.del(...redisKeys);
      }
    }
    return;
  }
  for (const key of keys) {
    portalRateLimitBuckets.delete(key);
  }
}

// ============================================
// Payload / audit helpers
// ============================================

export function buildPortalUserPayload(user: {
  id: string;
  orgId: string;
  orgName?: string | null;
  email: string;
  name: string | null;
  receiveNotifications: boolean;
  status: string;
}) {
  return {
    id: user.id,
    orgId: user.orgId,
    orgName: user.orgName ?? null,
    organizationId: user.orgId,
    organizationName: user.orgName ?? 'Organization',
    email: user.email,
    name: user.name,
    receiveNotifications: user.receiveNotifications,
    status: user.status
  };
}

export function writePortalAudit(
  c: Context,
  event: Parameters<typeof writeAuditEvent>[1]
) {
  if (process.env.NODE_ENV === 'test') {
    return;
  }
  writeAuditEvent(c, event);
}

// ============================================
// CORS / CSRF helpers
// ============================================

function getAllowedOrigins(): Set<string> {
  const configuredOrigins = (process.env.CORS_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  return new Set<string>([...DEFAULT_ALLOWED_ORIGINS, ...configuredOrigins]);
}

function isAllowedOrigin(origin: string): boolean {
  const allowedOrigins = getAllowedOrigins();
  if (allowedOrigins.has(origin)) {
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

export function validatePortalCookieCsrfRequest(c: Context): string | null {
  const auth = c.get('portalAuth');
  if (auth.authMethod !== 'cookie') {
    return null;
  }

  const csrfHeader = c.req.header(CSRF_HEADER_NAME)?.trim();
  if (!csrfHeader || csrfHeader.length === 0) {
    return 'Missing CSRF header';
  }

  const csrfCookie = getCookieValue(c.req.header('cookie'), PORTAL_CSRF_COOKIE_NAME);
  if (!csrfCookie) {
    return 'Missing CSRF cookie';
  }
  if (!safeCompareTokens(csrfHeader, csrfCookie)) {
    return 'Invalid CSRF token';
  }

  // Same-origin requests (tunnel / LAN name outside the allowlist) are not
  // CSRF — see services/requestTransport.ts isSameOriginRequest.
  const origin = c.req.header('origin');
  if (origin && !isAllowedOrigin(origin) && !isSameOriginRequest(c, origin)) {
    return 'Invalid request origin';
  }

  const fetchSite = c.req.header('sec-fetch-site');
  if (fetchSite) {
    const normalized = fetchSite.toLowerCase();
    if (normalized !== 'same-origin' && normalized !== 'same-site') {
      return 'Cross-site request blocked';
    }
  }

  return null;
}

/**
 * Shared boundary guard for the portal quote/invoice mutation routers.
 * Cookie sessions must prove the double-submit CSRF token, while bearer-token
 * API clients remain exempt. Mutations with a JSON body must also reject form
 * submissions before Hono's JSON validator attempts to parse them.
 */
export const portalFinancialMutationGuard: MiddlewareHandler = async (c, next) => {
  if (c.req.method !== 'POST') {
    await next();
    return;
  }

  const csrfError = validatePortalCookieCsrfRequest(c);
  if (csrfError) {
    return c.json({ error: csrfError }, 403);
  }

  const requiresJsonBody =
    /\/quotes\/[^/]+\/(?:accept|decline)$/.test(c.req.path)
    || /\/agreements\/[^/]+\/(?:accept|decline)$/.test(c.req.path)
    || /\/invoices\/[^/]+\/(?:settle|autopay-confirmation)$/.test(c.req.path)
    || /\/payment-methods\/(?:setup-session|setup-return)$/.test(c.req.path)
    || /\/autopay\/stop$/.test(c.req.path);
  if (requiresJsonBody) {
    const contentType = c.req.header('content-type')?.toLowerCase() ?? '';
    if (!contentType.startsWith('application/json')) {
      return c.json({ error: 'Content-Type must be application/json' }, 415);
    }
  }

  await next();
};

function safeCompareTokens(headerToken: string, cookieToken: string): boolean {
  const headerBuffer = Buffer.from(headerToken, 'utf8');
  const cookieBuffer = Buffer.from(cookieToken, 'utf8');
  if (headerBuffer.length !== cookieBuffer.length) {
    return false;
  }
  return timingSafeEqual(headerBuffer, cookieBuffer);
}

// ============================================
// Portal URL
// ============================================

/**
 * Absolute base for portal-hosted pages in outbound emails (reset, invite).
 * The portal is served under /portal on the main domain, so links MUST include
 * that segment — delegated to the shared portalBase() resolver, which appends
 * the portal base path to app-origin fallbacks and rejects malformed values.
 */
export function buildPortalUrl(path: string): string {
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${portalBase()}${suffix}`;
}

// Invite and reset tokens: see ./capabilityTokens.ts (purpose-bound, atomically consumed).

/**
 * Drop every live portal session belonging to a set of portal users, across
 * both storage backends. Used by the org-merge fence
 * (`services/orgMerge.ts`) so portal principals stop writing under an org the
 * moment it is fenced, instead of at the end of their sliding session TTL.
 *
 * The `userSessions` set is the index the login path maintains
 * (`auth.ts` sadd's each token into it), so it is the only way to find a
 * user's tokens without scanning the keyspace. Deleting the set itself as
 * well leaves no dangling index entries behind.
 *
 * Lives here rather than in the merge engine because this module owns the key
 * layout and the in-memory map; a copy in the engine would rot the first time
 * either changes. Best-effort by design — the durable control is the
 * org-status gate in `portalAuthMiddleware`, which rejects a surviving session
 * on its next request regardless of what this purge managed to delete.
 */
export async function purgePortalSessionsForUsers(portalUserIds: string[]): Promise<number> {
  if (portalUserIds.length === 0) return 0;
  const targets = new Set(portalUserIds);
  let purged = 0;

  if (PORTAL_USE_REDIS) {
    const redis = getRedis();
    if (redis) {
      for (const userId of targets) {
        try {
          const indexKey = PORTAL_REDIS_KEYS.userSessions(userId);
          const tokens = await redis.smembers(indexKey);
          const keys = tokens.map((t) => PORTAL_REDIS_KEYS.session(t));
          if (keys.length > 0) {
            await redis.del(...keys);
            purged += keys.length;
          }
          await redis.del(indexKey);
        } catch (err) {
          console.error('[portal] Failed to purge sessions for portal user:', {
            portalUserId: userId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }

  // The in-memory map is authoritative only when Redis is disabled, but sweep
  // it unconditionally: a deployment that flips PORTAL_USE_REDIS mid-process
  // would otherwise leave live entries behind.
  for (const [token, session] of portalSessions) {
    if (targets.has(session.portalUserId)) {
      portalSessions.delete(token);
      purged++;
    }
  }

  return purged;
}
