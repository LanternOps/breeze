import { PROMPT_PARTNER_NAME_MAX_CODE_POINTS } from '@breeze/shared/promptCatalog';
import { z } from 'zod';
import { getRedis } from '../redis';
import { assistStaffName } from './staffName';

const PRESENCE_TTL_SECONDS = 45;
const storedPresence = z.object({
  userId: z.string().trim().min(1),
  name: z.string().refine(name => name === '' || assistStaffName(name) === name),
});

function presenceKey(ticketId: string): string {
  return `assist:presence:${ticketId}`;
}

type Live = { name: string };
type PresenceResult = { live: Live; previous: Live | null; expiresInMs: number }
  | { code: 'presence_taken'; live: Live };

// A heartbeat by the holder refreshes the original value. A heartbeat by anyone
// else only reads it. Both the decision and the returned name belong to this EVAL.
const CLAIM_PRESENCE = String.raw`
  local function holder(raw)
    if not raw then return nil end
    local ok, row = pcall(cjson.decode, raw)
    if not ok or type(row) ~= 'table' or type(row.userId) ~= 'string' or not row.userId:find('%S') then
      return nil
    end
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

  local raw = redis.pcall('GET', KEYS[1])
  if type(raw) == 'table' and raw.err then
    if not raw.err:match('^WRONGTYPE') then return redis.error_reply(raw.err) end
    raw = false
  end
  local old = holder(raw)
  if ARGV[2] == 'renew' and old then
    if old.userId ~= ARGV[1] then return {'taken', old.name} end
    redis.call('EXPIRE', KEYS[1], ARGV[4])
    return {'renewed', old.name}
  end
  redis.call('SET', KEYS[1], ARGV[3], 'EX', ARGV[4])
  if old and old.userId ~= ARGV[1] then return {'takeover', old.name} end
  return {'joined'}
`;

export async function setAssistPresence(
  ticketId: string, userId: string, name: string, mode: 'join' | 'renew',
): Promise<PresenceResult | null> {
  try {
    const redis = getRedis();
    if (!redis) return null;
    const result = await redis.eval(CLAIM_PRESENCE, 1, presenceKey(ticketId), userId, mode,
      JSON.stringify({ userId, name }), PRESENCE_TTL_SECONDS);
    const expiresInMs = PRESENCE_TTL_SECONDS * 1000;
    if (!Array.isArray(result)) return null;
    const [status, storedName] = result;
    if (status === 'joined') return { live: { name }, previous: null, expiresInMs };
    if (typeof storedName !== 'string') return null;
    const holder = { name: assistStaffName(storedName) ?? '' };
    if (status === 'taken') return { code: 'presence_taken', live: holder };
    if (status === 'renewed') return { live: holder, previous: null, expiresInMs };
    if (status === 'takeover') return { live: { name }, previous: holder, expiresInMs };
    return null;
  } catch {
    return null;
  }
}

// Compare and delete in one Redis operation so a leave preserves the latest join.
const CLEAR_IF_HOLDER = `
  local raw = redis.call('GET', KEYS[1])
  if raw then
    local ok, presence = pcall(cjson.decode, raw)
    if ok and type(presence) == 'table' and presence.userId == ARGV[1] then
      return redis.call('DEL', KEYS[1])
    end
  end
  return 0
`;

export async function clearAssistPresence(ticketId: string, userId: string): Promise<void> {
  try {
    await getRedis()?.eval(CLEAR_IF_HOLDER, 1, presenceKey(ticketId), userId);
  } catch {
    // Expiry completes the leave when the store is unavailable.
  }
}

export async function readAssistPresence(ticketId: string): Promise<{ name: string } | null> {
  try {
    const raw = await getRedis()?.get(presenceKey(ticketId));
    if (!raw) return null;
    const value = storedPresence.safeParse(JSON.parse(raw));
    return value.success ? { name: value.data.name } : null;
  } catch {
    return null;
  }
}
