/**
 * Staff invite grants: the single place that writes and reads
 * `invite:sealed:<sha256(token)>` (and its per-user index
 * `invite-user:<userId>`), and reads `invite:<sha256(token)>`, the key a
 * release before sealing used.
 *
 * The grant names the invited user and is sealed by the API
 * (`serverSealedGrant`, purpose `staff-invite`) and bound to its own storage
 * key, so the invite routes only honour an invite the API itself issued for
 * that token. Writer: user invite / resend (routes/users.ts). Readers:
 * POST /auth/invite/preview and POST /auth/accept-invite.
 *
 * Invites live seven days, so invites stored by a release before sealing are
 * sealed once by `services/cachedInviteSealing.ts` when the API starts. Until
 * that step has finished, or at most a fixed time after this version first
 * started (`cachedInviteSealingState.ts`), an unsealed value that names a user
 * id is still honoured (`legacy: true`); after that, an unsealed value is
 * refused like an unknown token.
 *
 * Sealed grants live under their own key (`serverSealedGrant.sealedGrantKey`),
 * which a release before sealing never reads: during a rolling deploy or after
 * a rollback it answers "invalid or expired" for a sealed invite instead of
 * failing on the value. The per-user index holds `sealed:<sha256>`, so that
 * release's resend (`DEL invite:<index value>`) still revokes it.
 */
import { createHash } from 'node:crypto';
import { nanoid } from 'nanoid';
import { readUnsealedInvitesRefused } from './cachedInviteSealingState';
import { openServerSealedGrant, sealedGrantKey, sealServerSealedGrant, takeStoredGrant, type ServerSealedGrantRefusal } from './serverSealedGrant';

export const STAFF_INVITE_GRANT_TTL_SECONDS = 7 * 24 * 60 * 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAFF_INVITE_KEY = /^invite:[0-9a-f]{64}$/;
/** Index values naming a sealed grant (`invite:` + the value is its key). */
const SEALED_INDEX_PREFIX = 'sealed:';

type GrantWriter = {
  get: (key: string) => Promise<string | null>;
  del: (...keys: string[]) => Promise<unknown>;
  setex: (key: string, seconds: number, value: string) => Promise<unknown>;
};
type GrantReader = { get: (key: string) => Promise<string | null> };
type GrantRemover = { eval: (script: string, numKeys: number, ...args: string[]) => Promise<unknown> };

/** Deletes the key only while it still holds the value that was judged. */
const DELETE_IF_UNCHANGED_LUA = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

export type StaffInviteGrantRead =
  | { status: 'missing' }
  /**
   * `raw`: the stored value that was judged, and `key`: the key it was found
   * under (the earlier `invite:` key or the sealed one), for
   * `deleteRefusedStaffInviteGrant`.
   */
  /** `superseded`: sealed for this token, but the user's index no longer names it (re-issued since). */
  | { status: 'refused'; reason: ServerSealedGrantRefusal | 'claims' | 'superseded'; raw: string; key: string }
  /** Whether an unsealed value is still honoured could not be read; answer a retryable error and keep the value. */
  | { status: 'unavailable' }
  /** `legacy`: an unsealed value still honoured (the sealing step has not finished and its time limit has not passed). */
  | { status: 'ok'; userId: string; legacy: boolean };

export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** The key a release before sealing stored (and still reads) an invite under. */
export function inviteRedisKey(tokenHash: string): string {
  return `invite:${tokenHash}`;
}

/** The key a sealed invite is stored under (`invite:sealed:<sha256>`). */
export function sealedInviteRedisKey(tokenHash: string): string {
  return sealedGrantKey(inviteRedisKey(tokenHash));
}

/** Every key an invite for `tokenHash` may be stored under, for removal. */
export function staffInviteGrantKeys(tokenHash: string): [string, string] {
  return [inviteRedisKey(tokenHash), sealedInviteRedisKey(tokenHash)];
}

export function inviteUserRedisKey(userId: string): string {
  return `invite-user:${userId}`;
}

/** True for a key of the shape a release before sealing wrote invites under (`invite:<64 hex>`). */
export function isStaffInviteGrantKey(key: string): boolean {
  return STAFF_INVITE_KEY.test(key);
}

/** The value an unsealed invite from an earlier release holds: the bare user id. */
export function isLegacyStaffInviteValue(raw: string): boolean {
  return UUID.test(raw);
}

/** Seal the grant for `userId` under `storageKey` (also used by the one-time sealing step). */
export function sealStaffInviteGrant(storageKey: string, userId: string, ttlSeconds: number): string {
  return sealServerSealedGrant('staff-invite', storageKey, { userId }, { ttlSeconds });
}

/**
 * Mint an invite token for `userId`, revoke the user's previous invite, store
 * the sealed grant and the per-user index, and return the raw token (the only
 * copy; only its sha256 is stored).
 */
export async function issueStaffInviteGrant(redis: GrantWriter, userId: string): Promise<string> {
  const existing = await redis.get(inviteUserRedisKey(userId));
  if (existing) {
    const existingHash = existing.startsWith(SEALED_INDEX_PREFIX) ? existing.slice(SEALED_INDEX_PREFIX.length) : existing;
    await redis.del(...staffInviteGrantKeys(existingHash));
  }
  const token = nanoid(48);
  const tokenHash = hashInviteToken(token);
  const key = sealedInviteRedisKey(tokenHash);
  await redis.setex(key, STAFF_INVITE_GRANT_TTL_SECONDS, sealStaffInviteGrant(key, userId, STAFF_INVITE_GRANT_TTL_SECONDS));
  await redis.setex(inviteUserRedisKey(userId), STAFF_INVITE_GRANT_TTL_SECONDS, `${SEALED_INDEX_PREFIX}${tokenHash}`);
  return token;
}

/**
 * Read (without consuming) the grant stored for `tokenHash`. `missing` = no
 * such token; `refused` = a value is there but the API did not seal it for this
 * token (or, once unsealed invites are no longer honoured, it is not sealed
 * at all).
 */
export async function readStaffInviteGrant(redis: GrantReader, tokenHash: string): Promise<StaffInviteGrantRead> {
  const found = await takeStoredGrant((key) => redis.get(key), inviteRedisKey(tokenHash));
  if (!found) return { status: 'missing' };
  const { raw, key } = found;

  const opened = openServerSealedGrant('staff-invite', key, raw);
  if (opened.ok) {
    const userId = opened.claims.userId;
    if (typeof userId !== 'string' || !isLegacyStaffInviteValue(userId)) return { status: 'refused', reason: 'claims', raw, key };
    // The user's index must still name this invite. A resend by a release
    // before sealing reads the index and deletes `invite:<hash>` in separate
    // steps; if the sealing step moved the invite in between, the moved
    // invite survives the resend, and only the index shows it was replaced.
    // Every writer stores the index after the invite with the same lifetime,
    // so an honoured invite always has one.
    const indexed = await redis.get(inviteUserRedisKey(userId));
    if (indexed !== `${SEALED_INDEX_PREFIX}${tokenHash}` && indexed !== tokenHash) {
      return { status: 'refused', reason: 'superseded', raw, key };
    }
    return { status: 'ok', userId, legacy: false };
  }
  if (opened.reason !== 'unsealed') return { status: 'refused', reason: opened.reason, raw, key };

  let refused: boolean;
  try {
    refused = await readUnsealedInvitesRefused();
  } catch (err) {
    console.error('[staff-invite] Could not read whether unsealed invites are still honoured:', err instanceof Error ? err.message : err);
    return { status: 'unavailable' };
  }
  if (refused) return { status: 'refused', reason: 'unsealed', raw, key };
  if (!isLegacyStaffInviteValue(raw)) return { status: 'refused', reason: 'malformed', raw, key };
  return { status: 'ok', userId: raw, legacy: true };
}

/**
 * Remove a refused value, but only while `key` (the key the read found it
 * under) still holds the `raw` value that was judged: a value written since
 * (a newly sealed invite) is left in place. Returns true when the value was
 * removed.
 */
export async function deleteRefusedStaffInviteGrant(redis: GrantRemover, key: string, raw: string): Promise<boolean> {
  const removed = await redis.eval(DELETE_IF_UNCHANGED_LUA, 1, key, raw);
  return removed === 1;
}
