/**
 * Staff invite grants: which account an invitation link activates, and where it
 * is kept. Writer: user invite / resend (routes/userMembers/invite.ts). Readers:
 * POST /auth/invite/preview and POST /auth/accept-invite.
 *
 * An invitation is kept in `mail_links` (services/mailLinks) under the SHA-256 of
 * its token, for seven days. A new one ends the account's earlier ones.
 *
 * It names the account and nothing else about it. Whether it may still be accepted
 * is read when it is used: the account must be `invited`, and on a team, at that
 * moment. A changed address, role or team does not end it, and an account that was
 * disabled and is `invited` again can use it again.
 *
 * INVITATIONS OF EARLIER VERSIONS are in Redis and keep working: a token that is
 * not in `mail_links` is looked up there. See services/mailLinks/redisLinks.ts for
 * when that part can go. They come in two forms:
 *   - `invite:sealed:<sha256(token)>`, sealed by the API (`serverSealedGrant`,
 *     purpose `staff-invite`), with a per-user index `invite-user:<userId>` that
 *     holds `sealed:<sha256>`;
 *   - `invite:<sha256(token)>`, unsealed, from before sealing. Those are sealed
 *     once by `services/cachedInviteSealing.ts` when the API starts. Until that
 *     step has finished, or at most a fixed time after a sealing version first
 *     started (`cachedInviteSealingState.ts`), an unsealed value that names a user
 *     id is still honoured (`legacy: true`); after that it is refused like an
 *     unknown token.
 */
import { createHash } from 'node:crypto';
import { nanoid } from 'nanoid';
import { readUnsealedInvitesRefused } from './cachedInviteSealingState';
import { dropRedisLinks, replacedInRedis } from './mailLinks/redisLinks';
import { createMailLink, type MailClaim, peekMailLink, replacedSince } from './mailLinks/store';
import { openServerSealedGrant, sealedGrantKey, sealServerSealedGrant, takeStoredGrant, type ServerSealedGrantRefusal } from './serverSealedGrant';

export const STAFF_INVITE_GRANT_TTL_SECONDS = 7 * 24 * 60 * 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAFF_INVITE_KEY = /^invite:[0-9a-f]{64}$/;
/** Index values naming a sealed grant (`invite:` + the value is its key). */
const SEALED_INDEX_PREFIX = 'sealed:';

type GrantReader = { get: (key: string) => Promise<string | null>; ttl: (key: string) => Promise<number> };
type GrantRemover = { eval: (script: string, numKeys: number, ...args: string[]) => Promise<unknown> };

/** Deletes the key only while it still holds the value that was judged. */
const DELETE_IF_UNCHANGED_LUA = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

export type StaffInviteGrantRead =
  | { status: 'missing' }
  /**
   * `redis`: the stored value that was judged and the key it was found under, for
   * `deleteRefusedStaffInviteGrant`; absent for an invitation in `mail_links`.
   * `superseded`: written for this token, but a newer invitation replaced it.
   */
  | { status: 'refused'; reason: ServerSealedGrantRefusal | 'claims' | 'superseded'; redis?: { raw: string; key: string } }
  /** Whether an unsealed value is still honoured could not be read; answer a retryable error and keep the value. */
  | { status: 'unavailable' }
  /**
   * `linkId`: the invitation in `mail_links`, which accepting it must use up.
   * `legacy`: an unsealed value still honoured (the sealing step has not finished
   * and its time limit has not passed).
   */
  | { status: 'ok'; userId: string; linkId?: string; legacy: boolean };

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

/** Every key an earlier version may have stored an invite for `tokenHash` under, for removal. */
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

/** What the invitation mail says besides the link, kept so that it can be sent again. */
export interface StaffInviteMailContext {
  /** Whose team the account joins. */
  scope: { scope: 'partner'; partnerId: string } | { scope: 'organization'; orgId: string };
  inviterName?: string;
}

/**
 * Make an invitation for `userId`, end the account's earlier ones and return the
 * token, the only copy. The caller mails it and then settles `claim`
 * (services/mailLinks). Runs in the caller's transaction when there is one, because
 * the invited account may not be committed yet. Once that has committed, the mail
 * link pass sends a new one if the caller never settles.
 */
export async function issueStaffInviteGrant(userId: string, mail: StaffInviteMailContext): Promise<{ token: string; claim: MailClaim }> {
  const token = nanoid(48);
  const claim = await createMailLink({
    subject: { purpose: 'staff_invite', userId },
    claims: { userId },
    mail: { ...mail },
    token,
    delivery: 'mail',
  });
  await dropRedisLinks(async (redis) => {
    const indexKey = inviteUserRedisKey(userId);
    const index = await redis.get(indexKey);
    if (!index) return [];
    return [indexKey, ...staffInviteGrantKeys(index.startsWith(SEALED_INDEX_PREFIX) ? index.slice(SEALED_INDEX_PREFIX.length) : index)];
  });
  return { token, claim };
}

/**
 * Read (without consuming) the grant stored for `tokenHash`. `missing` = no
 * such token; `refused` = a value is there but the API did not seal it for this
 * token (or, once unsealed invites are no longer honoured, it is not sealed
 * at all).
 */
export async function readStaffInviteGrant(redis: GrantReader, tokenHash: string): Promise<StaffInviteGrantRead> {
  const link = await peekMailLink('staff_invite', tokenHash);
  if (link.status === 'refused') return { status: 'refused', reason: 'signature' };
  if (link.status === 'ok') {
    const { userId } = link.claims;
    if (typeof userId !== 'string' || !UUID.test(userId)) return { status: 'refused', reason: 'claims' };
    if (await replacedInRedis(redis, inviteUserRedisKey(userId), STAFF_INVITE_GRANT_TTL_SECONDS, link.createdAt)) {
      return { status: 'refused', reason: 'superseded' };
    }
    return { status: 'ok', userId, linkId: link.id, legacy: false };
  }
  const found = await takeStoredGrant((key) => redis.get(key), inviteRedisKey(tokenHash));
  if (!found) return { status: 'missing' };
  const { raw, key } = found;
  /** A newer invitation in `mail_links` replaced this one, which Redis kept because it was away then. */
  const isReplaced = async (userId: string) => {
    const ageSeconds = STAFF_INVITE_GRANT_TTL_SECONDS - await redis.ttl(key);
    return replacedSince({ purpose: 'staff_invite', userId }, new Date(Date.now() - ageSeconds * 1000));
  };

  const opened = openServerSealedGrant('staff-invite', key, raw);
  if (opened.ok) {
    const userId = opened.claims.userId;
    if (typeof userId !== 'string' || !isLegacyStaffInviteValue(userId)) return { status: 'refused', reason: 'claims', redis: { raw, key } };
    // The user's index must still name this invite. A resend by a release
    // before sealing reads the index and deletes `invite:<hash>` in separate
    // steps; if the sealing step moved the invite in between, the moved
    // invite survives the resend, and only the index shows it was replaced.
    // Every writer stores the index after the invite with the same lifetime,
    // so an honoured invite always has one.
    const indexed = await redis.get(inviteUserRedisKey(userId));
    if ((indexed !== `${SEALED_INDEX_PREFIX}${tokenHash}` && indexed !== tokenHash) || await isReplaced(userId)) {
      return { status: 'refused', reason: 'superseded', redis: { raw, key } };
    }
    return { status: 'ok', userId, legacy: false };
  }
  if (opened.reason !== 'unsealed') return { status: 'refused', reason: opened.reason, redis: { raw, key } };

  let refused: boolean;
  try {
    refused = await readUnsealedInvitesRefused();
  } catch (err) {
    console.error('[staff-invite] Could not read whether unsealed invites are still honoured:', err instanceof Error ? err.message : err);
    return { status: 'unavailable' };
  }
  if (refused) return { status: 'refused', reason: 'unsealed', redis: { raw, key } };
  if (!isLegacyStaffInviteValue(raw)) return { status: 'refused', reason: 'malformed', redis: { raw, key } };
  if (await isReplaced(raw)) return { status: 'refused', reason: 'superseded', redis: { raw, key } };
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
