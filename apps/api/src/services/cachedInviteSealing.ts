/**
 * One-time step: seal the staff and portal invites stored by a release before
 * invites were sealed, so they keep working for the rest of their seven days.
 *
 * Runs detached at API start (src/index.ts, `runCachedInviteSealing`). For
 * every key of the shape an invite is written under (`invite:<sha256>`,
 * `portal:invite:<sha256>`), found with SCAN (never KEYS), it reads the value
 * and its remaining lifetime, checks the value is an invite the readers honour
 * today (staff: a user id; portal: a v2 invite or a legacy `{portalUserId}`),
 * and moves it, sealed by the API with that remaining lifetime, to its sealed
 * key (`invite:sealed:<sha256>`, `portal:invite:sealed:<sha256>`; see
 * serverSealedGrant `sealedGrantKey`), removing the earlier key. A release
 * before sealing never reads the sealed key, so after a rollback it finds no
 * such invite rather than failing on, or consuming, a sealed value. When the
 * whole keyspace has been walked it records completion in the database
 * (`system_one_time_tasks`). From then on the readers refuse an unsealed
 * invite like an unknown token.
 *
 * The readers stop honouring unsealed invites at the latest a fixed time after
 * this version first started (`UNSEALED_INVITE_WINDOW_SECONDS` in
 * `cachedInviteSealingState.ts`), whether or not this step ever finishes. The
 * step reads that limit from the database before the walk and after every
 * page, and seals nothing once it has passed.
 *
 * Failures:
 *   - A key it cannot read as a string (another type) or whose value is not an
 *     invite is skipped and counted (`unreadable`, `skipped`); the count of
 *     unreadable keys is logged once at the end. Neither blocks completion.
 *   - Any other cache or database error ends the attempt; the runner retries
 *     in the running process with backoff (and so does the cache being
 *     unavailable at start), until the step completes or the time limit has
 *     passed. Each attempt resumes cheaply: values already sealed are skipped.
 *
 * Safety:
 *   - Each write is a compare-and-move in one Lua step: it writes the sealed
 *     key and removes the earlier key only if that still holds exactly the
 *     value read, and keeps its remaining lifetime. A value accepted,
 *     re-issued or removed in between is left alone (`contended`). The
 *     readers look under the earlier key first, so they never miss a value
 *     being moved.
 *   - Several instances may run it at once: a key is sealed at most once (the
 *     second compare-and-move no longer matches), a sealed value is skipped, and
 *     each instance stops at its next page once another records completion.
 *   - Re-running is a no-op once completion is recorded (one database read).
 *     Completion lives in the database, not the cache, so clearing the cache
 *     cannot make the step run again and seal values written after it.
 *   - A value without a lifetime, with a lifetime longer than an invite's, or
 *     of any other shape is not sealed (`skipped`); the readers refuse it once
 *     completion is recorded or the time limit has passed.
 *   - Only counts are logged, never keys or values.
 *
 * Cost on a large keyspace: SCAN visits every key in the database once, in
 * pages of `scanCount` (default 1000) with MATCH applied server-side, so a
 * keyspace of N keys costs about N / scanCount round trips per pattern plus
 * three commands per invite found, without blocking Redis the way KEYS would.
 * The check between pages adds one indexed database read per page. Measured
 * against a local cache and database: SCAN over one million keys about 5 s,
 * and about 0.6 ms per invite sealed (1,020,000 keys holding 20,000 invites:
 * about 18 s), so tens of millions of keys and a few hundred thousand invites
 * still finish in minutes, well inside the time limit.
 */
import type Redis from 'ioredis';
import { getRedis } from './redis';
import { sealedGrantKey } from './serverSealedGrant';
import { claimInviteSealingLimitReport, markInviteSealingComplete, monotonicMs, readInviteSealingWindow, UNSEALED_INVITE_WINDOW_SECONDS } from './cachedInviteSealingState';
import {
  STAFF_INVITE_GRANT_TTL_SECONDS,
  inviteUserRedisKey,
  isLegacyStaffInviteValue,
  isStaffInviteGrantKey,
  sealStaffInviteGrant,
} from './staffInviteGrant';
import {
  isPortalInviteGrantKey,
  portalInviteClaimsFromUnsealedValue,
  sealPortalInviteGrant,
} from '../routes/portal/capabilityTokens';
import { INVITE_TTL_SECONDS as PORTAL_INVITE_TTL_SECONDS } from '../routes/portal/schemas';

export interface InviteSealingStats {
  /** Invite keys the walk reached. */
  scanned: number;
  /** Values written back sealed. */
  sealed: number;
  /** Values that were already sealed. */
  alreadySealed: number;
  /** Values changed or removed between read and write (left alone). */
  contended: number;
  /** Values not sealed: wrong shape, no lifetime, or a lifetime longer than an invite's. */
  skipped: number;
  /** Keys holding another type than a string (cannot be an invite; left alone). */
  unreadable: number;
}

export type InviteSealingOutcome =
  | { status: 'already_complete' }
  | { status: 'no_redis' }
  /**
   * The time limit passed: nothing more is sealed and completion is not
   * recorded. `firstReport` (set by the runner) is true only for the first
   * boot on this deployment to see it, so it is reported once.
   */
  | { status: 'expired'; stats?: InviteSealingStats; firstReport?: boolean }
  /** Another instance recorded completion while this one was walking. */
  | { status: 'superseded'; stats: InviteSealingStats }
  /** Walked everything and recorded completion. */
  | { status: 'done'; stats: InviteSealingStats; recorded: true };

export type InviteSealingRunOutcome =
  | InviteSealingOutcome
  /** This process stopped retrying after the time limit by its own clock (the readers rely on the database's). */
  | { status: 'gave_up' };

export interface InviteSealingOptions {
  redis?: Redis | null;
  scanCount?: number;
  logger?: Pick<Console, 'error' | 'warn'>;
  /** Test seam: the clock used for the time limit between database reads (default: monotonic). */
  now?: () => number;
  /** Test seam: runs between reading a value and its compare-and-set write. */
  beforeWrite?: (key: string) => Promise<void>;
}

/**
 * Only if KEYS[1] still holds ARGV[1]: write ARGV[2] to KEYS[2] with KEYS[1]'s
 * remaining lifetime and remove KEYS[1]. With a third key (an index entry),
 * KEYS[3] is rewritten from ARGV[3] to ARGV[4], keeping its own lifetime, only
 * while it still holds ARGV[3].
 */
const MOVE_SEALED_IF_UNCHANGED_LUA = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
local ttl = redis.call('PTTL', KEYS[1])
if ttl <= 0 then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'PX', ttl)
redis.call('DEL', KEYS[1])
if KEYS[3] and redis.call('GET', KEYS[3]) == ARGV[3] then
  local indexTtl = redis.call('PTTL', KEYS[3])
  if indexTtl > 0 then redis.call('SET', KEYS[3], ARGV[4], 'PX', indexTtl) end
end
return 1
`;

interface InviteFamily {
  match: string;
  isKey: (key: string) => boolean;
  maxTtlSeconds: number;
  /** The value sealed for `sealedKey` from an unsealed `raw`, or null when `raw` is not an invite of this family. */
  seal: (sealedKey: string, raw: string, ttlSeconds: number) => string | null;
  /**
   * An index entry naming the earlier key, rewritten in the same step to name
   * the sealed key, so a release before sealing that revokes through the index
   * (`DEL invite:<index value>`) still reaches the moved invite.
   */
  index?: (key: string, raw: string) => { key: string; from: string; to: string };
}

const FAMILIES: readonly InviteFamily[] = [
  {
    match: 'invite:*',
    isKey: isStaffInviteGrantKey,
    maxTtlSeconds: STAFF_INVITE_GRANT_TTL_SECONDS,
    seal: (key, raw, ttl) => (isLegacyStaffInviteValue(raw) ? sealStaffInviteGrant(key, raw, ttl) : null),
    index: (key, raw) => {
      const tokenHash = key.slice('invite:'.length);
      return { key: inviteUserRedisKey(raw), from: tokenHash, to: `sealed:${tokenHash}` };
    },
  },
  {
    match: 'portal:invite:*',
    isKey: isPortalInviteGrantKey,
    maxTtlSeconds: PORTAL_INVITE_TTL_SECONDS,
    seal: (key, raw, ttl) => {
      const claims = portalInviteClaimsFromUnsealedValue(raw);
      return claims ? sealPortalInviteGrant(key, claims, ttl) : null;
    },
  },
];

function emptyStats(): InviteSealingStats {
  return { scanned: 0, sealed: 0, alreadySealed: 0, contended: 0, skipped: 0, unreadable: 0 };
}

/** The cache refused the command because the key holds another type: that key can never be an invite. */
function isOtherTypeError(err: unknown): boolean {
  return err instanceof Error && /\bWRONGTYPE\b/.test(err.message);
}

/** Seal one key. Returns false when the time limit passed before the write (nothing written). */
async function sealOne(
  redis: Redis,
  family: InviteFamily,
  key: string,
  stats: InviteSealingStats,
  opts: InviteSealingOptions,
  beforeDeadline: () => boolean,
): Promise<boolean> {
  stats.scanned += 1;
  const [raw, pttl] = await Promise.all([redis.get(key), redis.pttl(key)]);
  if (raw === null) {
    stats.contended += 1;
    return true;
  }
  if (raw.startsWith('sg1.')) {
    stats.alreadySealed += 1;
    return true;
  }
  // A key the API wrote always carries an invite's lifetime or less.
  if (pttl <= 0 || pttl > family.maxTtlSeconds * 1000) {
    stats.skipped += 1;
    return true;
  }
  const sealedKey = sealedGrantKey(key);
  const sealed = family.seal(sealedKey, raw, Math.max(1, Math.ceil(pttl / 1000)));
  if (!sealed) {
    stats.skipped += 1;
    return true;
  }
  await opts.beforeWrite?.(key);
  if (!beforeDeadline()) return false;
  const index = family.index?.(key, raw);
  const written = index
    ? await redis.eval(MOVE_SEALED_IF_UNCHANGED_LUA, 3, key, sealedKey, index.key, raw, sealed, index.from, index.to)
    : await redis.eval(MOVE_SEALED_IF_UNCHANGED_LUA, 2, key, sealedKey, raw, sealed);
  if (written === 1) stats.sealed += 1;
  else stats.contended += 1;
  return true;
}

/**
 * One attempt. Throws on a cache or database error (the runner retries);
 * returns `no_redis` when no cache client is available.
 */
export async function sealCachedInvites(opts: InviteSealingOptions = {}): Promise<InviteSealingOutcome> {
  const now = opts.now ?? monotonicMs;
  const first = await readInviteSealingWindow();
  if (first.completed) return { status: 'already_complete' };
  if (first.remainingMs <= 0) return { status: 'expired' };
  const redis = opts.redis === undefined ? getRedis() : opts.redis;
  if (!redis) return { status: 'no_redis' };

  const logger = opts.logger ?? console;
  const scanCount = Math.max(10, Math.min(opts.scanCount ?? 1000, 10_000));
  const stats = emptyStats();
  // Re-synchronised with the database clock after every page.
  let deadline = now() + first.remainingMs;
  const beforeDeadline = () => now() < deadline;

  for (const family of FAMILIES) {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', family.match, 'COUNT', scanCount);
      cursor = next;
      for (const key of keys) {
        if (!family.isKey(key)) continue;
        if (!beforeDeadline()) return { status: 'expired', stats };
        try {
          if (!(await sealOne(redis, family, key, stats, opts, beforeDeadline))) return { status: 'expired', stats };
        } catch (err) {
          if (!isOtherTypeError(err)) throw err;
          stats.unreadable += 1;
        }
      }
      // Another instance finished, or the time limit passed: stop sealing, so
      // nothing written after that is sealed by this walk. A database error
      // here throws and the attempt is retried.
      const window = await readInviteSealingWindow();
      if (window.completed) return { status: 'superseded', stats };
      if (window.remainingMs <= 0) return { status: 'expired', stats };
      deadline = now() + window.remainingMs;
    } while (cursor !== '0');
  }

  if (stats.unreadable > 0) {
    logger.warn(`[invite-sealing] ${stats.unreadable} key(s) under an invite name hold another type than a string and were left alone`);
  }
  await markInviteSealingComplete();
  return { status: 'done', stats, recorded: true };
}

/** Whether this boot reports the time limit passing; reports when that cannot be read. */
async function firstToReportLimit(): Promise<boolean> {
  try {
    return await claimInviteSealingLimitReport();
  } catch {
    return true;
  }
}

/** Backoff between attempts: 5 s, doubling, at most 5 min. */
export const INVITE_SEALING_RETRY_BASE_MS = 5_000;
export const INVITE_SEALING_RETRY_MAX_MS = 5 * 60_000;

/**
 * Startup wiring: run the step, retrying in this process with backoff after
 * any error or while the cache is unavailable, until it completes, another
 * instance completes it, or the time limit passes. Never rejects.
 */
export async function runCachedInviteSealing(
  opts: InviteSealingOptions & { sleep?: (ms: number) => Promise<void> } = {},
): Promise<InviteSealingRunOutcome> {
  const now = opts.now ?? monotonicMs;
  const logger = opts.logger ?? console;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); }));
  // A local bound on retrying when the database cannot even be read; the
  // readers' own limit is the database's and does not depend on this.
  const stopRetryingAt = now() + UNSEALED_INVITE_WINDOW_SECONDS * 1000;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const outcome = await sealCachedInvites(opts);
      if (outcome.status === 'expired') return { ...outcome, firstReport: await firstToReportLimit() };
      if (outcome.status !== 'no_redis') return outcome;
      logger.error(`[invite-sealing] Attempt ${attempt + 1}: the cache is unavailable`);
    } catch (err) {
      logger.error(`[invite-sealing] Attempt ${attempt + 1} failed:`, err instanceof Error ? err.message : 'unknown error');
    }
    if (now() >= stopRetryingAt) return { status: 'gave_up' };
    await sleep(Math.min(INVITE_SEALING_RETRY_BASE_MS * 2 ** attempt, INVITE_SEALING_RETRY_MAX_MS));
  }
}
