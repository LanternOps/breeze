import { principalRateLimitSuffix } from '../helperPrincipalTokens';
import { getRedis } from '../redis';
import { captureException } from '../sentry';

const MiB = 1024 * 1024;
const hourMs = 3_600_000;

export class UploadAllowanceUnavailableError extends Error {}

// Both sorted sets use the Redis clock. Each member records the byte charge
// and unique upload ID. Read both allowances before charging either set.
const reserve = `
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
local window = tonumber(ARGV[1])
local bytes = tonumber(ARGV[2])
local entry = ARGV[3]

local function fits(key, fileLimit, byteLimit)
  redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
  local entries = redis.call('ZRANGE', key, 0, -1)
  if #entries >= fileLimit then return false end
  local total = bytes
  for _, member in ipairs(entries) do
    total = total + tonumber(string.match(member, '^(%d+):'))
  end
  return total <= byteLimit
end

if not fits(KEYS[1], tonumber(ARGV[4]), tonumber(ARGV[5])) or
   not fits(KEYS[2], tonumber(ARGV[6]), tonumber(ARGV[7])) then return 0 end
for _, key in ipairs(KEYS) do
  redis.call('ZADD', key, now, entry)
  redis.call('PEXPIRE', key, window)
end
return 1`;

const refund = `
redis.call('ZREM', KEYS[1], ARGV[1])
return redis.call('ZREM', KEYS[2], ARGV[1])`;

/** A committed upload retains its charge, including after a ticket move or deletion. */
export async function reserveUploadBudget(deviceId: string, ownerKey: string, id: string, bytes: number) {
  // A shared hash tag puts this device and its owners on the same Redis shard.
  const deviceKey = `assist_req_upload_hour:{${deviceId}}`;
  const personKey = `${deviceKey}:${principalRateLimitSuffix(ownerKey)}`;
  const entry = `${bytes}:${id}`;
  try {
    const redis = getRedis();
    if (!redis) throw new Error('Upload allowance Redis client unavailable');
    const result = await redis.eval(reserve, 2, personKey, deviceKey, hourMs, bytes, entry, 20, 50 * MiB, 60, 150 * MiB);
    if (result === 0) return null;
    if (result !== 1) throw new Error('Unexpected upload allowance result');

    let refunded: Promise<void> | undefined;
    return () => refunded ??= redis.eval(refund, 2, personKey, deviceKey, entry)
      .then(() => {}).catch(error => { captureException(error); });
  } catch (cause) {
    throw new UploadAllowanceUnavailableError('Upload allowance storage is unavailable', { cause });
  }
}
