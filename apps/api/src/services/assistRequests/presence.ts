import { randomUUID } from 'node:crypto';
import { PROMPT_PARTNER_NAME_MAX_CODE_POINTS } from '@breeze/shared/promptCatalog';
import { z } from 'zod';
import { getRedis } from '../redis';
import { assistStaffName } from './staffName';

const PRESENCE_TTL_SECONDS = 45;
const storedPresence = z.object({
  userId: z.string().trim().min(1),
  claimId: z.string().min(1).optional(),
  client: z.enum(['web', 'mobile']).optional(),
  name: z.string().refine(name => name === '' || assistStaffName(name) === name),
});

function presenceKey(ticketId: string): string {
  return `assist:presence:${ticketId}`;
}

function userPresenceKey(userId: string): string {
  return `assist:presence:user:${userId}`;
}

type Live = { name: string };
export type PresenceClient = 'web' | 'mobile';
export type PresenceOp =
  | { mode: 'join'; takeover: boolean; switchTicket: boolean; client: PresenceClient | null }
  | { mode: 'renew'; claimId: string | null };
export type PresenceOk = { claimId: string | null; live: Live; previous: Live | null; expiresInMs: number };
export type PresenceRefusal =
  | { code: 'presence_held' | 'presence_taken' | 'presence_moved'; live: Live }
  | { code: 'live_elsewhere'; ticketId: string };

const PRESENCE_HELPERS = String.raw`
  local function get(key)
    local raw = redis.pcall('GET', key)
    if type(raw) == 'table' and raw.err then
      if raw.err:match('^WRONGTYPE') then return nil end
      error(raw.err)
    end
    return raw
  end

  local function holder(raw)
    if not raw then return nil end
    local ok, row = pcall(cjson.decode, raw)
    if not ok or type(row) ~= 'table' or type(row.userId) ~= 'string' or not row.userId:find('%S') then
      return nil
    end
    if row.claimId ~= nil and (type(row.claimId) ~= 'string' or row.claimId == '') then return nil end
    if row.client ~= nil and row.client ~= 'web' and row.client ~= 'mobile' then return nil end
    local name = row.name
    if type(name) ~= 'string' or name:find('^ ') or name:find(' $') or
       name:find('  ') or name:find('%c') or
       name:find('\194[\128-\159]') or name:find('\226\128[\170-\174]') or name:find('\226\129[\166-\169]') then
      return nil
    end
    -- Each UTF-8 code point starts with one byte outside the continuation range.
    local _, points = name:gsub('[^\128-\191]', '')
    if points > ${PROMPT_PARTNER_NAME_MAX_CODE_POINTS} then return nil end
    return row
  end
`;

// A heartbeat by the holder refreshes the original value. A heartbeat by anyone
// else only reads it. Both the decision and the returned name belong to this EVAL.
const CLAIM_PRESENCE = `${PRESENCE_HELPERS}
  local userId, mode, value, ttl, ticketId, takeover, switchTicket, claimId = unpack(ARGV)
  local old = holder(get(KEYS[1]))
  local claimed = claimId ~= nil
  local other = old and old.userId ~= userId

  if mode == 'renew' and old then
    if other or (not claimed and old.claimId) then return {'taken', old.name} end
    if claimed and old.claimId ~= claimId then return {'moved', old.name} end
    redis.call('EXPIRE', KEYS[1], ttl)
    if claimed then redis.call('SET', KEYS[2], ticketId, 'EX', ttl) end
    return {'renewed', old.name}
  end
  if claimed then
    local elsewhere = get(KEYS[2])
    local otherKey, otherHolder
    if elsewhere and elsewhere ~= ticketId then
      if #elsewhere == 36 and elsewhere:match('^[0-9a-fA-F%-]+$') then
        -- Building the other ticket key from the user key requires single-node Redis.
        otherKey = 'assist:presence:' .. elsewhere
        otherHolder = holder(get(otherKey))
      end
      if not otherHolder or otherHolder.userId ~= userId then
        redis.call('DEL', KEYS[2])
        otherHolder = nil
      end
    end
    if other and takeover ~= '1' then return {'held', old.name} end
    if otherHolder then
      if mode == 'renew' then return {'moved', otherHolder.name} end
      if switchTicket ~= '1' then return {'elsewhere', elsewhere} end
      redis.call('DEL', otherKey)
    end
  end
  redis.call('SET', KEYS[1], value, 'EX', ttl)
  if claimed then redis.call('SET', KEYS[2], ticketId, 'EX', ttl) end
  if other then return {'takeover', old.name} end
  return {'joined'}
`;

export async function setAssistPresence(
  ticketId: string, userId: string, name: string, op: PresenceOp,
): Promise<PresenceOk | PresenceRefusal | null> {
  try {
    const redis = getRedis();
    if (!redis) return null;
    const client = op.mode === 'join' ? op.client : null;
    const claimId = op.mode === 'renew' ? op.claimId : client ? randomUUID() : null;
    const value = JSON.stringify({ userId, name, claimId: claimId ?? undefined, client: client ?? undefined });
    const result = await redis.eval(CLAIM_PRESENCE, 2, presenceKey(ticketId), userPresenceKey(userId),
      userId, op.mode, value, PRESENCE_TTL_SECONDS, ticketId,
      op.mode === 'join' && op.takeover ? '1' : '0', op.mode === 'join' && op.switchTicket ? '1' : '0',
      ...(claimId === null ? [] : [claimId]));
    const expiresInMs = PRESENCE_TTL_SECONDS * 1000;
    if (!Array.isArray(result)) return null;
    const [status, detail] = result;
    if (status === 'joined') return { claimId, live: { name }, previous: null, expiresInMs };
    if (typeof detail !== 'string') return null;
    if (status === 'elsewhere') return { code: 'live_elsewhere', ticketId: detail };
    const holder = { name: assistStaffName(detail) ?? '' };
    if (status === 'held') return { code: 'presence_held', live: holder };
    if (status === 'moved') return { code: 'presence_moved', live: holder };
    if (status === 'taken') return { code: 'presence_taken', live: holder };
    if (status === 'renewed') return { claimId, live: holder, previous: null, expiresInMs };
    if (status === 'takeover') return { claimId, live: { name }, previous: holder, expiresInMs };
    return null;
  } catch {
    return null;
  }
}

// Compare and delete in one Redis operation so a leave preserves the latest join.
const CLEAR_IF_HOLDER = `${PRESENCE_HELPERS}
  local old = holder(get(KEYS[1]))
  local userId, ticketId, claimId = unpack(ARGV)
  if old and old.userId == userId and old.claimId == claimId then
    if get(KEYS[2]) == ticketId then redis.call('DEL', KEYS[2]) end
    return redis.call('DEL', KEYS[1])
  end
  return 0
`;

export async function clearAssistPresence(ticketId: string, userId: string, claimId: string | null): Promise<void> {
  try {
    await getRedis()?.eval(CLEAR_IF_HOLDER, 2, presenceKey(ticketId), userPresenceKey(userId),
      userId, ticketId, ...(claimId === null ? [] : [claimId]));
  } catch {
    // Expiry completes the leave when the store is unavailable.
  }
}

export async function readAssistPresence(ticketId: string): Promise<{ name: string } | null> {
  const holder = await readAssistPresenceHolder(ticketId);
  return holder && { name: holder.name };
}

/**
 * A store failure reads as nobody live. `onStoreError` hears about the failed
 * store call only (not an absent client or a malformed value), so a caller
 * that should log it can.
 */
export async function readAssistPresenceHolder(
  ticketId: string, onStoreError?: (err: unknown) => void,
): Promise<{ userId: string; name: string } | null> {
  let raw: string | null | undefined;
  try {
    raw = await getRedis()?.get(presenceKey(ticketId));
  } catch (err) {
    try {
      onStoreError?.(err);
    } catch {
      // Reporting a failed read must not fail the read.
    }
    return null;
  }
  if (!raw) return null;
  try {
    const value = storedPresence.safeParse(JSON.parse(raw));
    return value.success ? { userId: value.data.userId, name: value.data.name } : null;
  } catch {
    return null;
  }
}
