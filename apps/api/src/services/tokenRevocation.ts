import { eq, sql } from 'drizzle-orm';
import { getRedis } from './redis';
import * as dbModule from '../db';
import { refreshTokenFamilies } from '../db/schema/refreshTokenFamilies';

const REFRESH_JTI_LOOKUP_TIMEOUT_MS = 2_000;
const ACCESS_TOKEN_REVOCATION_TTL_SECONDS = 15 * 60;
const REFRESH_TOKEN_REVOCATION_TTL_SECONDS = 7 * 24 * 60 * 60;
const USER_REVOCATION_TTL_SECONDS = REFRESH_TOKEN_REVOCATION_TTL_SECONDS + ACCESS_TOKEN_REVOCATION_TTL_SECONDS;
// Family revocation sentinel must outlive the refresh token itself: a token
// minted just before revocation could otherwise survive past the sentinel's
// expiry. Match the user-revocation buffer pattern.
const REFRESH_FAMILY_REVOCATION_TTL_SECONDS = USER_REVOCATION_TTL_SECONDS;
// jti → familyId mapping. Stored alongside the refresh token so a stolen
// token's family can be looked up without a DB round-trip on the hot
// /refresh path. TTL matches the refresh token expiry + slop.
const REFRESH_JTI_FAMILY_TTL_SECONDS = REFRESH_TOKEN_REVOCATION_TTL_SECONDS + ACCESS_TOKEN_REVOCATION_TTL_SECONDS;
// Rotation-grace window. When a refresh jti is legitimately rotated we drop a
// short-lived marker so that a benign concurrent/double-fired replay of the
// SAME jti (multi-tab, the 5-min heartbeat, or a page reload fired while a
// refresh was already in flight) is recognised as a race instead of an attack.
// Within this window we suppress the family-wide reuse-detection kill — the
// replayed jti is already revoked and cannot mint anything, so the only thing
// suppressed is the escalation, never a real mint. 15s comfortably covers the
// concurrency window (multi-tab, heartbeat, reload-mid-flight + one client
// retry) while keeping the relaxed period — and thus the attack surface —
// small. This is the standard "refresh-token rotation leeway / reuse interval"
// pattern (cf. Auth0, IdentityServer). Overridable via env for ops tuning;
// set REFRESH_ROTATION_GRACE_SECONDS=0 to restore strict, no-leeway
// reuse-detection. Read per call so the value is runtime-tunable + testable.
const DEFAULT_REFRESH_ROTATION_GRACE_SECONDS = 15;

export function getRotationGraceSeconds(): number {
  const raw = Number.parseInt(process.env.REFRESH_ROTATION_GRACE_SECONDS ?? '', 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_REFRESH_ROTATION_GRACE_SECONDS;
}

function getRevokedAccessKey(userId: string): string {
  return `token:revoked:${userId}`;
}

function getRevokedAfterKey(userId: string): string {
  return `token:revoked_after:${userId}`;
}

function getRevokedRefreshKey(jti: string): string {
  return `token:refresh:revoked:${jti}`;
}

function getRefreshJtiFamilyKey(jti: string): string {
  return `refresh-jti-fam:${jti}`;
}

function getRevokedFamilyKey(familyId: string): string {
  return `refresh-fam-revoked:${familyId}`;
}

function getRotationGraceKey(jti: string): string {
  return `refresh-rotated-grace:${jti}`;
}

/** What the shared store says about a user-wide sign-out: `unavailable` means it could not be asked. */
export type RevocationLookup = 'clear' | 'revoked' | 'unavailable';

export async function lookupUserRevocation(userId: string, tokenIssuedAt?: number): Promise<RevocationLookup> {
  const redis = getRedis();
  if (!redis) {
    console.error('[token-revocation] Redis unavailable: the user revocation state cannot be read');
    return 'unavailable';
  }

  try {
    const revoked = await redis.get(getRevokedAccessKey(userId));
    if (revoked) {
      // Blanket revocation is active (set during logout).  However, if the
      // token was issued AFTER the revocation timestamp it belongs to a new
      // login session and must be allowed through.
      if (typeof tokenIssuedAt === 'number' && Number.isFinite(tokenIssuedAt)) {
        const revokedAfterRaw = await redis.get(getRevokedAfterKey(userId));
        if (revokedAfterRaw) {
          const revokedAfter = Number.parseInt(revokedAfterRaw, 10);
          if (Number.isFinite(revokedAfter) && tokenIssuedAt > revokedAfter) {
            return 'clear'; // token from a new session — valid
          }
        }
      }
      return 'revoked';
    }

    if (typeof tokenIssuedAt !== 'number' || !Number.isFinite(tokenIssuedAt)) {
      return 'clear';
    }

    const revokedAfterRaw = await redis.get(getRevokedAfterKey(userId));
    if (!revokedAfterRaw) {
      return 'clear';
    }

    const revokedAfter = Number.parseInt(revokedAfterRaw, 10);
    if (!Number.isFinite(revokedAfter)) {
      return 'clear';
    }

    return tokenIssuedAt <= revokedAfter ? 'revoked' : 'clear';
  } catch (error) {
    console.error('[token-revocation] Failed to read the user revocation state:', error);
    return 'unavailable';
  }
}

// Fail-closed: when Redis is unavailable we treat access tokens as revoked.
// This ensures that a Redis outage
// cannot silently re-enable revoked user sessions.  The trade-off is that
// all authenticated traffic is blocked during a Redis outage, but this is
// the correct security posture — revocation is a critical control, not a
// best-effort optimization.
export async function isUserTokenRevoked(userId: string, tokenIssuedAt?: number): Promise<boolean> {
  return await lookupUserRevocation(userId, tokenIssuedAt) !== 'clear';
}

/**
 * Millisecond-precision variant of `isUserTokenRevoked` for callers whose
 * "issued at" value is a real Date/timestamp (e.g. a DB row's `createdAt`),
 * not a JWT `iat`. `isUserTokenRevoked`'s default 1-second grace exists
 * specifically for JWT `iat`, which is itself second-granular and needs
 * slack to allow a same-second re-login; applying that same grace to a
 * millisecond-precision timestamp lets a value created in the same UTC
 * second as the revocation — even strictly before it — read as "created
 * after," which is the wrong answer.
 *
 * This fails closed at the boundary instead: a timestamp in the same
 * second as the revocation, or earlier, is treated as revoked. Only a
 * timestamp in a later whole second is treated as issued after.
 *
 * Unlike `isUserTokenRevoked` it reports an unreadable store as such, and the
 * caller decides what that means.
 */
export async function lookupTimestampRevocation(
  userId: string,
  createdAtMs: number,
): Promise<RevocationLookup> {
  const boundSeconds = Math.floor(createdAtMs / 1000) - 1;
  return lookupUserRevocation(userId, boundSeconds);
}

export interface RevokeAllUserTokensOptions {
  /**
   * Unix seconds of the moment a REPLACEMENT session was minted for this user
   * by the same operation that is revoking everything else (MFA enrollment,
   * recovery-code rotation). The cutoff is clamped strictly below it so the
   * caller cannot revoke the very token it just handed back.
   *
   * The default one-second grace below is not enough on its own: the
   * replacement JWT's `iat` is stamped inside the transaction, and any stall
   * over a second between that mint and this post-commit cleanup makes
   * `iat <= now - 1` true — at which point `/auth/refresh` rejects the fresh
   * refresh token as revoked and the user is signed out anyway (#4480).
   */
  preserveTokensIssuedAtOrAfter?: number;
}

export async function revokeAllUserTokens(
  userId: string,
  options?: RevokeAllUserTokensOptions,
): Promise<void> {
  const redis = getRedis();
  if (!redis) {
    throw new Error('[token-revocation] Redis unavailable — cannot revoke user tokens');
  }

  // Subtract 1 so tokens minted in the same second as the revocation (e.g.
  // an immediate re-login after password change) are treated as valid.
  // Specific token JTI revocation still covers the exact old token.
  const defaultCutoff = Math.floor(Date.now() / 1000) - 1;
  const preserveFrom = options?.preserveTokensIssuedAtOrAfter;
  // Only ever NARROWS the cutoff — a caller can protect its own replacement
  // token but can never extend revocation forward over sessions the default
  // would have spared.
  const cutoff = Number.isFinite(preserveFrom)
    ? Math.min(defaultCutoff, (preserveFrom as number) - 1)
    : defaultCutoff;
  try {
    await redis
      .multi()
      .setex(getRevokedAccessKey(userId), ACCESS_TOKEN_REVOCATION_TTL_SECONDS, '1')
      .setex(getRevokedAfterKey(userId), USER_REVOCATION_TTL_SECONDS, String(cutoff))
      .exec();
  } catch (error) {
    console.error('[token-revocation] Failed to revoke user tokens:', error);
    throw error;
  }
}

/**
 * Durable backstop for password reset/change invalidation. Redis revocation is
 * still the hot path for access tokens, but password changes must also survive a
 * Redis outage or flush. Revoking every refresh-token family for the user makes
 * existing refresh cookies fail through `isFamilyRevoked()`'s Postgres check.
 */
export async function revokeAllRefreshTokenFamiliesForUser(
  userId: string,
  reason: string
): Promise<void> {
  const truncatedReason = reason.length > 64 ? reason.slice(0, 64) : reason;

  await dbModule.withSystemDbAccessContext(async () => {
    await dbModule.db
      .update(refreshTokenFamilies)
      .set({
        revokedAt: sql`COALESCE(revoked_at, now())`,
        revokedReason: sql`COALESCE(revoked_reason, ${truncatedReason})`,
      })
      .where(eq(refreshTokenFamilies.userId, userId));
  });
}

// `passwordChangedAt` is a Drizzle read of `users.password_changed_at`
// (`timestamp`, no tz). Drizzle decodes that column as UTC, so the Date is
// already the stored instant on any host and is compared as is. A string must
// carry an explicit offset (e.g. an already-serialized `toISOString()` value).
export function isTokenIssuedBeforePasswordChange(
  tokenIssuedAt: number | undefined,
  passwordChangedAt: Date | string | null | undefined
): boolean {
  if (!passwordChangedAt) return false;

  const changedAtMs = new Date(passwordChangedAt).getTime();
  if (!Number.isFinite(changedAtMs)) return false;

  // A token with no sane iat cannot prove it was minted after the password
  // changed, so fail closed once passwordChangedAt is set.
  if (typeof tokenIssuedAt !== 'number' || !Number.isFinite(tokenIssuedAt)) {
    return true;
  }

  // JWT iat is second-granularity. Use a strict comparison so a legitimate
  // immediate re-login in the same second as the password change is not rejected.
  return tokenIssuedAt < Math.floor(changedAtMs / 1000);
}

export async function lookupRefreshTokenJti(jti: string): Promise<'clean' | 'revoked' | 'unavailable'> {
  const redis = getRedis();
  if (redis) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const marker = await Promise.race([
        redis.get(getRevokedRefreshKey(jti)),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), REFRESH_JTI_LOOKUP_TIMEOUT_MS);
        }),
      ]);
      if (marker === null) return 'clean';
      if (marker === '1') return 'revoked';
    } catch {
      // All unavailable outcomes share one identifier-free operational warning.
    } finally {
      clearTimeout(timer);
    }
  }
  console.warn('[token-revocation] Refresh token lookup unavailable');
  return 'unavailable';
}

/**
 * Atomically claim revocation of a refresh-token jti.
 *
 * Returns `true` when this caller won the claim (the key did not exist and we
 * just wrote it), `false` when another caller — typically a concurrent /refresh
 * racing on the same cookie — already revoked the jti.
 *
 * The /refresh hot path MUST treat `false` as a concurrent-refresh signal and
 * refuse to mint a new pair. An unconditional SETEX would let both racers
 * believe they were the first to revoke, leaving two parallel valid descendant
 * chains on the same family for up to the refresh TTL. This is exactly the
 * TOCTOU the family-revocation scheme was meant to close.
 *
 * Throws only on Redis unavailability or write errors. Idempotent at the
 * Redis-key level: re-claiming an already-claimed jti returns `false` without
 * extending the TTL (`NX` skips writes for existing keys).
 */
export async function revokeRefreshTokenJti(jti: string): Promise<boolean> {
  const redis = getRedis();
  if (!redis) {
    throw new Error('[token-revocation] Redis unavailable — cannot revoke refresh token');
  }

  try {
    const result = await redis.set(
      getRevokedRefreshKey(jti),
      '1',
      'EX',
      REFRESH_TOKEN_REVOCATION_TTL_SECONDS,
      'NX'
    );
    return result === 'OK';
  } catch (error) {
    console.error('[token-revocation] Failed to revoke refresh token:', error);
    throw error;
  }
}

/**
 * Marks a refresh-token jti as having just been legitimately rotated. Read by
 * `wasRefreshTokenJtiRecentlyRotated` during reuse-detection to tell a benign
 * concurrent/double-fired replay apart from a true token-reuse attack.
 *
 * Best-effort: a Redis outage means the marker is absent, so a concurrent
 * replay falls through to the (conservative) family-revocation path — the
 * safe direction. Set this BEFORE revoking the old jti so the marker is
 * already present whenever the revoked state becomes visible to a racer.
 */
export async function markRefreshTokenJtiRotated(jti: string): Promise<void> {
  const graceSeconds = getRotationGraceSeconds();
  if (graceSeconds <= 0) return; // strict mode — no leeway marker
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.setex(getRotationGraceKey(jti), graceSeconds, '1');
  } catch (error) {
    console.warn('[token-revocation] Failed to set refresh rotation-grace marker:', error);
  }
}

/**
 * Returns true when the given jti was legitimately rotated within the
 * rotation-grace window. A `true` result means a replay of this jti is a
 * benign race (multi-tab / heartbeat / reload-mid-flight), not an attack.
 *
 * Fails toward `false` (treat as a genuine replay) on any Redis error — the
 * conservative choice that preserves reuse-detection.
 */
export async function wasRefreshTokenJtiRecentlyRotated(jti: string): Promise<boolean> {
  if (getRotationGraceSeconds() <= 0) return false; // strict mode — never benign
  const redis = getRedis();
  if (!redis) return false;
  try {
    return Boolean(await redis.get(getRotationGraceKey(jti)));
  } catch (error) {
    console.warn('[token-revocation] Failed to read refresh rotation-grace marker:', error);
    return false;
  }
}

// ============================================================================
// Refresh-Token Families (OAuth 2.1 reuse detection)
//
// Each /login mints a fresh familyId; every refresh token in the resulting
// rotation chain carries the same `fam` claim. When a revoked jti is
// replayed, the whole family is killed so the legitimate user's later
// refresh can't continue silently in parallel with the attacker's.
//
// Source-of-truth split:
//   - Redis (`refresh-fam-revoked:<familyId>`) is the hot-path lookup.
//   - Postgres (`refresh_token_families.revoked_at`) is the durable audit
//     trail, surviving Redis flushes.
// Both are written on every revoke; reads prefer Redis and fall back to PG.
// ============================================================================

/**
 * Remembers the mapping from a freshly-minted refresh-token jti to its
 * family id. Stored in Redis only (not PG) because the lookup is hot-path
 * and the mapping naturally expires with the token; on Redis loss we fall
 * back to the `fam` claim that's already embedded in the verified JWT.
 *
 * Idempotent. Best-effort: a Redis outage here just means a slightly slower
 * /refresh next time (we'll fall through to the JWT claim).
 */
export async function rememberJtiFamily(jti: string, familyId: string): Promise<void> {
  const redis = getRedis();
  if (!redis) {
    // Not fatal — the family id is also encoded in the JWT `fam` claim, so
    // the family-revocation check still works from the verified payload.
    return;
  }
  try {
    await redis.setex(getRefreshJtiFamilyKey(jti), REFRESH_JTI_FAMILY_TTL_SECONDS, familyId);
  } catch (error) {
    console.warn('[token-revocation] Failed to remember jti→family mapping:', error);
  }
}

/**
 * Hot-path lookup of the family for a given jti. Returns null on miss.
 * Callers should fall back to the verified JWT's `fam` claim — Redis is
 * an accelerator, not the source of truth.
 */
export async function getFamilyForJti(jti: string): Promise<string | null> {
  const redis = getRedis();
  if (!redis) return null;
  try {
    return await redis.get(getRefreshJtiFamilyKey(jti));
  } catch (error) {
    console.warn('[token-revocation] Failed to look up jti→family mapping:', error);
    return null;
  }
}

export interface FamilyRevocationResult {
  /** Acknowledges the expiring Redis sentinel, not durable containment. */
  redis: 'confirmed' | 'unavailable' | 'failed';
  /** Confirmed only after a matching row update and transaction completion. */
  database: 'confirmed' | 'not_found' | 'failed';
}

/**
 * Writes the hot-path sentinel and reports which of the three terminal states
 * actually happened. `unavailable` (no client) and `failed` (the client
 * rejected the write) are deliberately distinct: only `confirmed` means a
 * reader will see the sentinel, and a caller that reports containment must be
 * able to tell "we never tried" from "we tried and it did not land".
 */
async function writeFamilyRevocationSentinel(
  familyId: string,
): Promise<FamilyRevocationResult['redis']> {
  const redis = getRedis();
  if (!redis) {
    console.error('[token-revocation] Redis unavailable while revoking family — sentinel not published');
    return 'unavailable';
  }
  try {
    await redis.setex(
      getRevokedFamilyKey(familyId),
      REFRESH_FAMILY_REVOCATION_TTL_SECONDS,
      '1'
    );
    return 'confirmed';
  } catch (error) {
    console.error('[token-revocation] Failed to write family-revoked sentinel to Redis:', error);
    return 'failed';
  }
}

/**
 * Publish only the hot-path family sentinel after a caller's durable transaction
 * commits. Returns true only when the sentinel was actually accepted by Redis.
 */
export async function publishFamilyRevocationSentinel(familyId: string): Promise<boolean> {
  return await writeFamilyRevocationSentinel(familyId) === 'confirmed';
}

/**
 * Independently attempts the Redis sentinel and durable Postgres revocation.
 * These writes are not atomic across stores, and failures are not retried here.
 * Callers must report the returned acknowledgements, not assume containment.
 * COALESCE preserves the first revocation timestamp/reason on repeated calls.
 *
 * The family must come from verified authority (the signed refresh JWT at the
 * current caller). A fresh system transaction supports pre-auth revocation and
 * ensures confirmation does not depend on a later ambient transaction commit —
 * without `runOutsideDbContext` a caller inside a request transaction that
 * later rolls back would be told the revocation was durable when it was not.
 */
export async function revokeFamily(familyId: string, reason: string): Promise<FamilyRevocationResult> {
  const truncatedReason = reason.length > 64 ? reason.slice(0, 64) : reason;
  const result: FamilyRevocationResult = { redis: 'unavailable', database: 'failed' };

  // Best-effort Redis flip first. Failure here is logged but the DB update
  // is still attempted — fail-closed lookup semantics live in isFamilyRevoked,
  // which prefers Redis but falls back to PG on Redis miss.
  result.redis = await writeFamilyRevocationSentinel(familyId);

  // The durable row is also an enforcement source on Redis miss/eviction.
  // A missing row is fail-closed at lookup, but is not a confirmed write.
  try {
    const rows = await dbModule.runOutsideDbContext(() => dbModule.withSystemDbAccessContext(async () =>
      dbModule.db
        .update(refreshTokenFamilies)
        .set({
          revokedAt: sql`COALESCE(revoked_at, now())`,
          revokedReason: sql`COALESCE(revoked_reason, ${truncatedReason})`,
        })
        .where(eq(refreshTokenFamilies.familyId, familyId))
        .returning({ familyId: refreshTokenFamilies.familyId }),
    ));
    result.database = rows.length > 0 ? 'confirmed' : 'not_found';
    if (result.database === 'not_found') {
      console.error('[token-revocation] No matching family row; durable revocation unconfirmed');
    }
  } catch (error) {
    // Redis-only acknowledgement blocks while the sentinel survives. It is
    // not durable confirmation, and neither-store failure leaves no retry.
    console.error('[token-revocation] Failed to persist family revocation to DB:', error);
  }
  return result;
}

/**
 * Returns true if the family has been revoked. Hot-path check uses Redis;
 * on Redis miss/error, falls back to the PG audit row.
 *
 * Fail-closed: if BOTH Redis and PG are unreachable, returns true. The
 * trade-off matches `isUserTokenRevoked` — a brief outage blocks all
 * refreshes rather than silently re-enabling a compromised family.
 */
export async function isFamilyRevoked(familyId: string): Promise<boolean> {
  const redis = getRedis();
  if (redis) {
    try {
      const sentinel = await redis.get(getRevokedFamilyKey(familyId));
      if (sentinel) return true;
      // Redis says "not revoked" — but the sentinel could have been evicted
      // (no maxmemory eviction-policy guarantee). Confirm against PG before
      // declaring the family alive. This is cheap: indexed PK lookup.
    } catch (error) {
      console.warn(
        '[token-revocation] Family-revoked Redis lookup failed — falling back to DB:',
        error
      );
    }
  }

  try {
    const rows = await dbModule.withSystemDbAccessContext(async () =>
      dbModule.db
        .select({ revokedAt: refreshTokenFamilies.revokedAt })
        .from(refreshTokenFamilies)
        .where(eq(refreshTokenFamilies.familyId, familyId))
        .limit(1)
    );
    const row = rows[0];
    if (!row) {
      // No row at all → fail-closed. A valid /refresh path always has a row
      // (created during /login). A missing row means either Redis is also
      // wiped (token from another deployment generation) or the JWT was
      // forged; either way we reject.
      return true;
    }
    return row.revokedAt !== null;
  } catch (error) {
    console.error(
      '[token-revocation] Family-revoked DB lookup failed — failing closed:',
      error
    );
    return true;
  }
}

/**
 * Best-effort lastUsedAt update. Called on every successful /refresh. Not
 * critical to the security model — used for analytics + dashboards only
 * (e.g. "this session has been silent for 30d"). System-scoped for the
 * same reason as revokeFamily.
 */
export async function touchFamilyLastUsed(familyId: string): Promise<void> {
  try {
    await dbModule.withSystemDbAccessContext(async () => {
      await dbModule.db
        .update(refreshTokenFamilies)
        .set({ lastUsedAt: sql`now()` })
        .where(eq(refreshTokenFamilies.familyId, familyId));
    });
  } catch (error) {
    // Pure telemetry; do not block the refresh.
    console.warn('[token-revocation] Failed to update family lastUsedAt:', error);
  }
}
