/**
 * The OAuth provider models that have no Postgres table (pushed authorization
 * requests, replay-detection records, registration and initial access tokens,
 * and the like) when Redis is configured: one record per id, with the TTL the
 * provider gave it, read and written by every API process (#13656 W4e). Without
 * a configured Redis the adapter keeps them in its own memory.
 *
 * - For most of these models the id IS the value a client presents, so the key
 *   holds its sha256 and the payload's copy of it (`jti`) is left out and put
 *   back on read, as for refresh tokens.
 * - A record is sealed by the API and bound to its key (`serverSealedGrant`,
 *   purpose `oauth-provider-model`). A value that does not open reads as no
 *   record, so the provider treats its token as unknown. A replay record still
 *   refuses its second save, which looks at the key alone. A registration
 *   access token has no lifetime: it opens until the encryption key it was
 *   sealed under leaves the keyring, and the client then registers again.
 * - A model with a cap also has an index of its records in insertion order, so
 *   the oldest are dropped beyond the cap, whichever process wrote them, and an
 *   index of when each expires, so expired records leave first.
 * - While Redis does not answer, every operation fails with
 *   `temporarily_unavailable`. Nothing falls back to memory: another process
 *   could not see it.
 */
import { createHash, randomUUID } from 'node:crypto';
import { errors } from 'oidc-provider';
import type Redis from 'ioredis';
import { getRedis } from '../services/redis';
import { openServerSealedGrant, sealServerSealedGrant } from '../services/serverSealedGrant';
import { warnRedisStoreError } from '../services/redisStoreWarning';

type Payload = Record<string, unknown>;
export interface StoredModel { payload: Payload; expiresAt: Date | null }

const idHash = (id: string) => createHash('sha256').update(id).digest('hex');
const entryPrefix = (model: string) => `oauth:model:${model}:`;
const indexKey = (model: string) => `oauth:model-index:${model}`;
/** The same members as the index, scored by when each record expires (+inf for a record without a TTL). */
const expiryKey = (model: string) => `oauth:model-expiry:${model}`;

/** 503 with the RFC 6749 code a client retries on; never says what is down. */
export class OAuthModelStoreUnavailableError extends errors.OIDCProviderError {
  constructor() {
    super(503, 'temporarily_unavailable');
    // The provider answers a 5xx with an opaque server_error unless it may be shown.
    this.expose = true;
    this.error_description = 'the authorization server is temporarily unavailable, try again shortly';
  }
}

async function withRedis<T>(act: (redis: Redis) => Promise<T>): Promise<T> {
  // getRedis() commands carry the shared deadline (REDIS_COMMAND_TIMEOUT_MS).
  const redis = getRedis();
  if (!redis) throw new OAuthModelStoreUnavailableError();
  try {
    return await act(redis);
  } catch (err) {
    warnRedisStoreError('[oauth] model store failed:', err);
    throw new OAuthModelStoreUnavailableError();
  }
}

// KEYS: record, index, expiry index. ARGV: value, TTL in ms or '', cap, record
// key prefix, id hash. Ordered by the Redis clock, so processes whose clocks
// differ agree on "oldest" and on "expired".
// Records that have expired leave the index before any record is dropped for
// room (#14376), so with mixed TTLs a live older record is never dropped while
// an expired newer one still counts. Their records are already gone by TTL.
// Both indexes live as long as the longest-lived record, or without end once a
// record without a TTL is in them.
// Every member of the index has an expiry score, so the two hold as many
// members. Members the previous release indexed have none (#14376): when the
// sizes differ, each member without a score is scored from its record's own
// TTL, or leaves the index when its record is gone, and an expiry entry whose
// member left the index goes too. That previous release held the index at the
// cap, so this is one pass over at most the cap's worth of members, and once
// the sizes agree it does not run again. While a previous-release process still
// writes, a member it adds goes unscored until the next pass.
const SAVE_CAPPED_LUA = `
local index_ttl = redis.call('PTTL', KEYS[2])
if ARGV[2] == '' then
  redis.call('SET', KEYS[1], ARGV[1])
else
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
end
local now = redis.call('TIME')
local now_ms = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
if redis.call('ZCARD', KEYS[2]) ~= redis.call('ZCARD', KEYS[3]) then
  for _, member in ipairs(redis.call('ZRANGE', KEYS[2], 0, -1)) do
    if not redis.call('ZSCORE', KEYS[3], member) then
      local ttl = redis.call('PTTL', ARGV[4] .. member)
      if ttl == -2 then
        redis.call('ZREM', KEYS[2], member)
      elseif ttl == -1 then
        redis.call('ZADD', KEYS[3], '+inf', member)
      else
        redis.call('ZADD', KEYS[3], now_ms + ttl, member)
      end
    end
  end
  for _, member in ipairs(redis.call('ZRANGE', KEYS[3], 0, -1)) do
    if not redis.call('ZSCORE', KEYS[2], member) then redis.call('ZREM', KEYS[3], member) end
  end
end
local expired = redis.call('ZRANGEBYSCORE', KEYS[3], '-inf', now_ms)
for i = 1, #expired, 1000 do
  redis.call('ZREM', KEYS[2], unpack(expired, i, math.min(i + 999, #expired)))
end
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now_ms)
redis.call('ZADD', KEYS[2], now[1] * 1000000 + now[2], ARGV[5])
if ARGV[2] == '' then
  redis.call('ZADD', KEYS[3], '+inf', ARGV[5])
else
  redis.call('ZADD', KEYS[3], now_ms + tonumber(ARGV[2]), ARGV[5])
end
local over = redis.call('ZCARD', KEYS[2]) - tonumber(ARGV[3])
if over > 0 then
  local dropped = redis.call('ZPOPMIN', KEYS[2], over)
  for i = 1, #dropped, 2 do
    redis.call('DEL', ARGV[4] .. dropped[i])
    redis.call('ZREM', KEYS[3], dropped[i])
  end
end
if ARGV[2] == '' then
  redis.call('PERSIST', KEYS[2])
  redis.call('PERSIST', KEYS[3])
elseif index_ttl ~= -1 then
  local ttl = math.max(index_ttl, tonumber(ARGV[2]))
  redis.call('PEXPIRE', KEYS[2], ttl)
  redis.call('PEXPIRE', KEYS[3], ttl)
end
return 1
`;

// KEYS: record. ARGV: value (unique per save), TTL in ms or ''. 0 when another
// save of the id came first. The client may send a command again when the
// connection drops before its answer; that repeat finds its own value.
const SAVE_ONCE_LUA = `
local saved
if ARGV[2] == '' then
  saved = redis.call('SET', KEYS[1], ARGV[1], 'NX')
else
  saved = redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2], 'NX')
end
if saved or redis.call('GET', KEYS[1]) == ARGV[1] then return 1 end
return 0
`;

/**
 * `cap` bounds how many records of the model are kept; null for a model whose
 * live records are never dropped (replay detection), which is bounded by expiry
 * and saved only once per id: a second save is the same proof or assertion
 * presented again, refused even when both presentations passed the read.
 */
export async function saveRedisModel(
  model: string,
  id: string,
  payload: Payload,
  options: { expiresInSeconds?: number; cap: number | null },
): Promise<void> {
  const ttlMs = options.expiresInSeconds === undefined ? null : Math.ceil(options.expiresInSeconds * 1000);
  // Already expired: no read would return it.
  if (ttlMs !== null && ttlMs <= 0) return;
  const { jti, ...rest } = payload;
  const hash = idHash(id);
  const key = entryPrefix(model) + hash;
  // The record's own deadline is `expiresAt`; the seal's is the next whole second.
  const value = sealServerSealedGrant('oauth-provider-model', key, {
    payload: jti === id ? rest : payload,
    restoreJti: jti === id,
    save: randomUUID(),
    expiresAt: ttlMs === null ? null : Date.now() + ttlMs,
  }, { ttlSeconds: ttlMs === null ? null : Math.ceil(ttlMs / 1000) + 1 });
  if (options.cap !== null) {
    const { cap } = options;
    await withRedis((redis) => redis.eval(
      SAVE_CAPPED_LUA, 3, key, indexKey(model), expiryKey(model), value, ttlMs ?? '', cap, entryPrefix(model), hash,
    ));
    return;
  }
  const saved = await withRedis((redis) => redis.eval(SAVE_ONCE_LUA, 1, key, value, ttlMs ?? ''));
  if (saved !== 1) throw new errors.InvalidRequest('proof or assertion was already used');
}

export async function findRedisModel(model: string, id: string): Promise<StoredModel | undefined> {
  const key = entryPrefix(model) + idHash(id);
  const raw = await withRedis((redis) => redis.get(key));
  if (raw === null) return undefined;
  const opened = openServerSealedGrant('oauth-provider-model', key, raw);
  if (!opened.ok) {
    if (opened.reason !== 'expired') console.warn(`[oauth] a stored ${model} record was refused: ${opened.reason}`);
    return undefined;
  }
  const stored = opened.claims as { payload: Payload; restoreJti: boolean; expiresAt: number | null };
  return {
    payload: stored.restoreJti ? { ...stored.payload, jti: id } : stored.payload,
    expiresAt: stored.expiresAt === null ? null : new Date(stored.expiresAt),
  };
}

export async function destroyRedisModel(model: string, id: string): Promise<void> {
  const hash = idHash(id);
  await withRedis(async (redis) => {
    const results = await redis.multi()
      .del(entryPrefix(model) + hash)
      .zrem(indexKey(model), hash)
      .zrem(expiryKey(model), hash)
      .exec();
    const failure = results?.find(([error]) => error);
    if (!results || failure) throw failure?.[0] ?? new Error('Unexpected Redis transaction result');
  });
}
