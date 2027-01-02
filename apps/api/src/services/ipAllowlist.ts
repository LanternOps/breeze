import { eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { partners } from '../db/schema/orgs';
import { ipMatchesAny } from './ipMatch';
import { getTrustedClientIpOrUndefined } from './clientIp';
import { writeAuditEvent, type RequestLike } from './auditEvents';
import { captureException } from './sentry';
import { registerClusterInvalidator } from './clusterInvalidator';
import { getConfig, isConfigInitialized } from '../config/validate';

export type IpAllowlistMode = 'enforce' | 'off';

export type IpAllowlistDecision =
  | { decision: 'allow' }
  | { decision: 'deny'; reason: 'not_in_list' | 'untrusted_ip' }
  | { decision: 'skip'; reason: 'mode_off' | 'empty_list' | 'platform_admin' | 'no_partner' };

export const IP_NOT_ALLOWED_BODY = {
  code: 'ip_not_allowed',
  error: 'Access denied from this IP address',
} as const;

export function isBlocked(d: IpAllowlistDecision): d is Extract<IpAllowlistDecision, { decision: 'deny' }> {
  return d.decision === 'deny';
}

/** Pure decision. `clientIp === undefined` means the IP is not trustable. */
export function evaluateIpAllowlist(params: {
  mode: IpAllowlistMode;
  allowlist: string[] | undefined;
  clientIp: string | undefined;
  isPlatformAdmin: boolean;
}): IpAllowlistDecision {
  const { mode, allowlist, clientIp, isPlatformAdmin } = params;
  if (mode === 'off') return { decision: 'skip', reason: 'mode_off' };
  if (!allowlist || allowlist.length === 0) return { decision: 'skip', reason: 'empty_list' };
  if (isPlatformAdmin) return { decision: 'skip', reason: 'platform_admin' };
  if (clientIp === undefined) return { decision: 'deny', reason: 'untrusted_ip' };
  return ipMatchesAny(clientIp, allowlist)
    ? { decision: 'allow' }
    : { decision: 'deny', reason: 'not_in_list' };
}

let warnedPreBootModeRead = false;

/**
 * Global enforcement mode.
 *
 * Reads the VALIDATED config, so the value the `z.enum` accepted at boot is the
 * one the request path honours. A raw `process.env` read here let the two
 * disagree: `getConfig()` reported the schema default while the runtime acted on
 * whatever string the operator set (issue #2896).
 *
 * Before `validateConfig()` has run there is no validated value to read — unit
 * tests, one-off scripts and the integration harness all call into this without
 * booting the API. Fall back to the raw env read in that window only, keeping
 * the original fail-closed semantics: anything other than an exact `off`
 * enforces.
 */
export function ipAllowlistMode(): IpAllowlistMode {
  if (!isConfigInitialized()) {
    // No request path can reach here in production — bootstrap() calls
    // validateConfig() before serve(). Say so out loud anyway rather than
    // silently reading unvalidated env: a future module-scope or preflight
    // caller would otherwise reintroduce exactly the divergence this function
    // was changed to close. Tests deliberately live on this branch (the unit
    // setup sets the variable and never boots config), so stay quiet there.
    if (!warnedPreBootModeRead && process.env.NODE_ENV !== 'test') {
      warnedPreBootModeRead = true;
      console.warn(
        '[ipAllowlist] enforcement mode read before validateConfig(); '
        + 'falling back to unvalidated process.env for this process.',
      );
    }
    return process.env.IP_ALLOWLIST_ENFORCEMENT_MODE === 'off' ? 'off' : 'enforce';
  }
  return getConfig().IP_ALLOWLIST_ENFORCEMENT_MODE;
}

// --- Per-partner allowlist read with a short in-process cache -----------------
// All read paths (per-request guard and login) share this cache. A save
// invalidates it on every API instance through the W05 cluster cache bus
// (#8636), after the writer commits; with Redis down, other instances converge
// within the TTL.

const CACHE_TTL_MS = 30_000;
const cache = new Map<string, { value: string[]; expiresAt: number }>();
// Bumped by every invalidation: a read that started before it is not cached.
let cacheGeneration = 0;
const INACTIVE_ALLOWLIST_WARN_INTERVAL_MS = 60_000;
const inactiveAllowlistWarnedAt = new Map<string, number>();

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function cachedPartnerAllowlist(partnerId: string, now = Date.now()): string[] | undefined {
  const hit = cache.get(partnerId);
  return hit && hit.expiresAt > now ? hit.value : undefined;
}

export async function readPartnerAllowlist(partnerId: string): Promise<string[]> {
  const now = Date.now();
  const cached = cachedPartnerAllowlist(partnerId, now);
  if (cached) return cached;
  const generationAtStart = cacheGeneration;

  const [row] = await db
    .select({ settings: partners.settings })
    .from(partners)
    .where(eq(partners.id, partnerId))
    .limit(1);

  if (!row) {
    throw new Error(`ipAllowlist: partner ${partnerId} not found`);
  }

  const security = asRecord(asRecord(row?.settings).security);
  const raw = security.ipAllowlist;
  const value = Array.isArray(raw) ? raw.filter((e): e is string => typeof e === 'string') : [];

  if (generationAtStart === cacheGeneration) cache.set(partnerId, { value, expiresAt: now + CACHE_TTL_MS });
  return value;
}

const allowlistInvalidator = registerClusterInvalidator('partner-ip-allowlist', (partnerId?: string) => {
  cacheGeneration += 1;
  if (partnerId) cache.delete(partnerId);
  else cache.clear();
});

/**
 * Drop the cached allowlist for `partnerId` on this instance now, and on every
 * other API instance once the caller's transaction commits.
 */
export function clearPartnerAllowlistCache(partnerId: string): void {
  allowlistInvalidator.invalidateAroundCommit(partnerId);
}

function warnInactiveAllowlist(partnerId: string): void {
  const now = Date.now();
  const lastWarnedAt = inactiveAllowlistWarnedAt.get(partnerId) ?? 0;
  if (now - lastWarnedAt < INACTIVE_ALLOWLIST_WARN_INTERVAL_MS) return;

  inactiveAllowlistWarnedAt.set(partnerId, now);
  const message = `[ipAllowlist] configured but inactive: client IP not trusted for partner ${partnerId}`;
  console.warn(message);
  captureException(new Error(message));
}

/**
 * Full enforcement for a request. Reads mode, allowlist, and trusted client IP,
 * evaluates, and writes audit on deny / platform-admin bypass. Returns the
 * decision so callers can return their own response (guard/API key/login).
 */
export async function enforceIpAllowlist(
  c: RequestLike,
  params: { partnerId: string | null; isPlatformAdmin: boolean; actorId?: string | null; actorEmail?: string | null },
): Promise<IpAllowlistDecision> {
  if (!params.partnerId) return { decision: 'skip', reason: 'no_partner' };

  const partnerId = params.partnerId;
  const mode = ipAllowlistMode();
  // The partner-settings read must NOT run under the request's RLS context:
  // org-scoped callers have an empty accessible_partner_ids, so the partners
  // row is invisible to them and the read throws "partner not found" (which
  // the guard converts to a 503 — locking every customer-org user out).
  // `withSystemDbAccessContext` alone is not enough: inside an active request
  // context it is a no-op that inherits the caller's RLS scope, so the
  // AsyncLocalStorage context has to be exited first.
  const readList = () =>
    runOutsideDbContext(() => withSystemDbAccessContext(() => readPartnerAllowlist(partnerId)));
  // Look in the cache first: opening the context costs a transaction even when
  // there is nothing to read.
  const allowlist = mode === 'off' ? [] : cachedPartnerAllowlist(partnerId) ?? await readList();
  const clientIp = getTrustedClientIpOrUndefined(c);

  const decision = evaluateIpAllowlist({
    mode,
    allowlist,
    clientIp,
    isPlatformAdmin: params.isPlatformAdmin,
  });

  if (isBlocked(decision)) {
    // untrusted_ip denies also fire the loud operator warning: this combination
    // (allowlist configured, true client IP undeterminable) almost always means
    // TRUST_PROXY_HEADERS/TRUSTED_PROXY_CIDRS is unconfigured or stale (#2364),
    // and the partner is now locked out rather than silently bypassed (SR2-16).
    if (decision.reason === 'untrusted_ip') warnInactiveAllowlist(params.partnerId);
    writeAuditEvent(c, {
      orgId: null,
      action: 'ip_allowlist.denied',
      resourceType: 'partner',
      resourceId: params.partnerId,
      result: 'denied',
      actorType: 'user',
      actorId: params.actorId ?? null,
      actorEmail: params.actorEmail ?? undefined,
      details: { clientIp: clientIp ?? null, reason: decision.reason },
    });
  } else if (decision.decision === 'skip' && decision.reason === 'platform_admin') {
    writeAuditEvent(c, {
      orgId: null,
      action: 'ip_allowlist.bypass_platform_admin',
      resourceType: 'partner',
      resourceId: params.partnerId,
      result: 'success',
      actorType: 'user',
      actorId: params.actorId ?? null,
      actorEmail: params.actorEmail ?? undefined,
      details: { clientIp: clientIp ?? null },
    });
  }

  return decision;
}
