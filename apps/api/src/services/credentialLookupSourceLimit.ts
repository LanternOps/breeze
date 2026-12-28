/**
 * Per-source request budget for routes that look a presented device
 * credential up before any device is known.
 *
 * `/api/v1/agents/` and `/api/v1/helper/` are skipped by the global per-IP
 * limiter (middleware/globalRateLimit.ts): agent traffic is metered per agent
 * after authentication instead. The routes that authenticate themselves with a
 * bearer token — the certificate renewal routes and every Helper route — would
 * otherwise run their token lookup for any number of requests from one
 * address, and so would every agent REST route (agentAuthMiddleware) before
 * the per-device buckets it charges after the lookup. This budget is charged
 * BEFORE that lookup, keyed on the source
 * address the same way the other unauthenticated agent routes key theirs
 * (enrollment, rebind confirm): `rateLimitIpKey(getTrustedClientIp(c))`, so an
 * IPv6 caller gets one bucket per /64.
 *
 * Sizing rule: a fleet behind one address must not reach the budget in normal
 * use. Each budget below states the per-device rate it is derived from.
 *
 * When the client address cannot be resolved (proxy-header trust is on but
 * the peer is not in TRUSTED_PROXY_CIDRS, or sent no client address), the
 * budget is keyed on the immediate socket peer instead, widened by
 * UNRESOLVED_SOURCE_LIMIT_MULTIPLIER, and refused above that like any other
 * source; with no socket peer at all, every such request shares one
 * `unresolved` bucket at the widened limit. With proxy-header trust off, the
 * socket peer is the client and its own budget applies. Only transport facts
 * (the trust setting, the socket peer and whether it is a trusted proxy)
 * choose the bucket: a forwarded header from a caller the installation does
 * not trust never does. The first request in a process whose address cannot
 * be told apart (including trust off while the request carries proxy-
 * forwarded headers, which usually means a proxy is in front) logs one
 * warning naming the two settings to correct, and refusals of such a source
 * are logged at most once per UNRESOLVED_OVER_BUDGET_WARN_INTERVAL_MS.
 *
 * A refused request is not counted against the budget (`refundOnReject`): a
 * source whose demand stays above the budget still gets the budget each
 * window, rather than every request being refused while it keeps retrying.
 *
 * Like every other Redis-backed agent limiter, a Redis failure fails closed
 * (services/rate-limit.ts).
 */
import type { Context } from 'hono';
import {
  getImmediatePeerIpOrUndefined,
  getTrustedClientIp,
  hasTrustGatedForwardedHeaders,
  proxyHeaderTrustEnabled,
  rateLimitIpKey,
} from './clientIp';
import { rateLimiter, refundRateLimitEntries } from './rate-limit';
import { getRedis } from './redis';

export interface SourceLimit {
  limit: number;
  windowSeconds: number;
}

/**
 * POST /agents/renew-cert, /renew-cert/challenge and /renew-cert/confirm.
 * A device renews once per certificate lifetime (at two thirds of it, or in
 * the self-initiated lead window before expiry) and spends at most three
 * requests doing so; the server's per-device cooldown bounds retries. 3,000 a
 * minute lets 1,000 devices behind one address renew in the same minute — the
 * same per-address fleet the agent WebSocket bucket is sized for.
 */
export const AGENT_RENEW_CERT_SOURCE_LIMIT: SourceLimit = { limit: 3000, windowSeconds: 60 };

/**
 * Every /api/v1/helper/* route (core and extension). The Helper calls the API
 * only while someone uses it; its busiest automatic loop is the endpoint chat
 * fallback poll (one request every 3 s per open window) and chat itself is
 * capped at 30 requests a minute per device. 6,000 a minute covers 200 Helpers
 * at that ceiling behind one address.
 */
export const HELPER_SOURCE_LIMIT: SourceLimit = { limit: 6000, windowSeconds: 60 };

/**
 * Every request through agentAuthMiddleware (the core agent REST routes and
 * every extension's agent namespace), charged before the device lookup. Each
 * device is held to 30 requests a minute per source address by its own
 * per-(device, address) bucket; 30,000 a minute covers 1,000 devices behind
 * one address all at that ceiling — the per-address fleet the renewal and
 * agent WebSocket budgets are sized for.
 */
export const AGENT_LANE_SOURCE_LIMIT: SourceLimit = { limit: 30_000, windowSeconds: 60 };

export const UNRESOLVED_SOURCE_LIMIT_MULTIPLIER = 20;
export const UNRESOLVED_OVER_BUDGET_WARN_INTERVAL_MS = 5 * 60_000;
let unresolvedSourceWarned = false;
let lastOverBudgetWarnAt = -Infinity;

/** Test-only: forget that the unresolved-source warnings fired. */
export function __resetUnresolvedSourceWarningForTests(): void {
  unresolvedSourceWarned = false;
  lastOverBudgetWarnAt = -Infinity;
}

/**
 * Whether this request's client address cannot be told apart from other
 * callers' (see the module comment). Used only to decide whether to log;
 * it never chooses the bucket.
 */
function sourceLooksUnresolved(c: Context, identity: SourceIdentity | null): boolean {
  if (!identity || identity.widened) return true;
  return !proxyHeaderTrustEnabled() && hasTrustGatedForwardedHeaders(c);
}

interface SourceIdentity {
  key: string;
  widened: boolean;
}

/**
 * The limiter identity of the caller: its resolved client address, else its
 * socket peer (`widened`), else one shared `unresolved` identity (`widened`).
 * Derived only from the trust setting and the socket peer, never from a
 * header the installation does not trust.
 */
export function credentialLookupSourceIdentity(c: Context): SourceIdentity {
  const ip = getTrustedClientIp(c, 'unknown');
  if (ip !== 'unknown') return { key: rateLimitIpKey(ip), widened: false };
  const peer = getImmediatePeerIpOrUndefined(c);
  return peer ? { key: `peer:${rateLimitIpKey(peer)}`, widened: true } : { key: 'unresolved', widened: true };
}

/**
 * Charge one request to `bucket` for the caller's source address. Returns
 * null when the request may proceed, or a ready 429 (with Retry-After) the
 * caller returns as is.
 */
export async function enforceCredentialLookupSourceLimit(
  c: Context,
  bucket: string,
  config: SourceLimit,
): Promise<Response | null> {
  return (await chargeCredentialLookupSource(c, bucket, config)).refusal;
}

export interface CredentialLookupSourceCharge {
  /** A ready 429 (with Retry-After) the caller returns as is, or null to proceed. */
  refusal: Response | null;
  /**
   * Give the slot back. A caller whose presented credential then matched
   * calls this, so only failed lookups spend the budget the callers behind
   * one address share. Best-effort; a no-op after a refusal.
   */
  refund: () => Promise<void>;
}

/** {@link enforceCredentialLookupSourceLimit}, with a way to give the slot back. */
export async function chargeCredentialLookupSource(
  c: Context,
  bucket: string,
  config: SourceLimit,
): Promise<CredentialLookupSourceCharge> {
  const identity = credentialLookupSourceIdentity(c);
  const unresolved = sourceLooksUnresolved(c, identity);
  if (unresolved && !unresolvedSourceWarned) {
    unresolvedSourceWarned = true;
    console.warn(
      `[credential-lookup] the client address of a ${bucket} request cannot be resolved, so certificate renewal and Helper requests are limited per proxy address rather than per client. Put the reverse proxy's address in TRUSTED_PROXY_CIDRS and set TRUST_PROXY_HEADERS=true.`,
    );
  }
  const key = `${bucket}:ip:${identity.key}`;
  const limit = identity.widened ? config.limit * UNRESOLVED_SOURCE_LIMIT_MULTIPLIER : config.limit;
  // A refused request gives its slot back, so demand held above the budget
  // is throttled to the budget instead of locking the source out, and the
  // stored window never holds more than `limit` entries per source.
  const redis = getRedis();
  const check = await rateLimiter(redis, key, limit, config.windowSeconds, 1, { refundOnReject: true });
  if (check.allowed) {
    const entries = check.entries ?? [];
    return {
      refusal: null,
      refund: async () => {
        await refundRateLimitEntries(redis, key, entries);
      },
    };
  }
  if (unresolved) {
    const now = Date.now();
    if (now - lastOverBudgetWarnAt >= UNRESOLVED_OVER_BUDGET_WARN_INTERVAL_MS) {
      lastOverBudgetWarnAt = now;
      console.warn(
        `[credential-lookup] source ${identity.key} is over its budget for ${bucket} (${limit} per ${config.windowSeconds}s) and is being refused; callers behind it share this budget because their own addresses are not known.`,
      );
    }
  }
  const retryAfter = Math.max(1, Math.ceil((check.resetAt.getTime() - Date.now()) / 1000));
  c.header('Retry-After', String(retryAfter));
  return {
    refusal: c.json({ error: 'Too many requests from this address; retry later' }, 429),
    refund: async () => undefined,
  };
}
