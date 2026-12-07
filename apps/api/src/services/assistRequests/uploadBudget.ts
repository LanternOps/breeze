import { principalRateLimitSuffix } from '../helperPrincipalTokens';
import { getRedis } from '../redis';
import { captureException } from '../sentry';

const hourlyFiles = 20;
const hourlyBytes = 50 * 1024 * 1024;
const hourMs = 3_600_000;

// At most twenty entries per device/account. Admit both dimensions together,
// using the Redis clock so the window is shared by all API instances.
const reserve = `
local key = KEYS[1]
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - tonumber(ARGV[1]))
local entries = redis.call('ZRANGE', key, 0, -1)
if #entries >= tonumber(ARGV[2]) then return 0 end
local bytes = tonumber(ARGV[4])
for _, entry in ipairs(entries) do
  bytes = bytes + tonumber(string.match(entry, '^(%d+):'))
end
if bytes > tonumber(ARGV[3]) then return 0 end
redis.call('ZADD', key, now, ARGV[5])
redis.call('PEXPIRE', key, ARGV[1])
return 1`;

/** A committed upload retains its charge, including after a ticket move or deletion. */
export async function reserveUploadBudget(deviceId: string, ownerKey: string, id: string, bytes: number) {
  const redis = getRedis();
  if (!redis) return null;
  const key = `assist_req_upload_hour:${deviceId}:${principalRateLimitSuffix(ownerKey)}`;
  const entry = `${bytes}:${id}`;
  try {
    if (await redis.eval(reserve, 1, key, hourMs, hourlyFiles, hourlyBytes, bytes, entry) !== 1) return null;
  } catch (error) {
    captureException(error);
    return null;
  }
  // Refund only this upload when its object write or database commit fails.
  return async () => {
    try {
      await redis.zrem(key, entry);
    } catch (error) {
      captureException(error);
    }
  };
}
