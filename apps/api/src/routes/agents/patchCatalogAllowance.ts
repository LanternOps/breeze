import type Redis from 'ioredis';
import { getRedis } from '../../services/redis';
import { envInt } from '../../utils/envInt';

/**
 * How many new shared catalog rows (`patches`) one device may create.
 *
 * Every `(source, external_id)` a device reports that the catalog does not
 * have yet becomes a new global row, so without a ceiling one device credential
 * could grow the shared table without bound. Rows that already exist are never
 * limited: a device can always record every update the catalog already knows.
 *
 * - Per device per day: at most `PATCH_CATALOG_NEW_ROWS_PER_DEVICE_DAY`
 *   (default 5,000), counted in Redis in a window that starts at the device's
 *   first counted row and lasts a day. This is the bound on growth.
 * - Per request: at most `PATCH_CATALOG_NEW_ROWS_PER_REQUEST` (default 5,000,
 *   the same as the daily window), so one request may use a whole day's
 *   grant. Agents scan once a day by default, so a lower per-request value
 *   would hold an honest first scan back for days rather than minutes: with
 *   these defaults a device's first scan stores up to 5,000 new entries at
 *   once, which covers a large Windows or macOS install and most neglected
 *   Linux hosts. It is also the only bound when Redis is absent.
 *
 * An entry over the ceiling is deferred: no catalog row and no device row are
 * written for it, and the response reports it in `deferred`. The device sends
 * it again on its next scan — a day later by default, or sooner when someone
 * runs a scan — by when the entries stored this time already exist, so a
 * device with more new entries than one day's grant catches up a grant per
 * day. Deferring never makes the pending sweep unsafe: a device cannot hold a
 * row for a catalog entry that does not exist yet.
 *
 * Without Redis, or on a Redis error, only the per-request ceiling applies.
 */
export const PATCH_CATALOG_NEW_ROWS_PER_REQUEST_DEFAULT = 5000;
export const PATCH_CATALOG_NEW_ROWS_PER_DEVICE_DAY_DEFAULT = 5000;
export const PATCH_CATALOG_NEW_ROWS_WINDOW_SECONDS = 24 * 60 * 60;

/**
 * Grant up to ARGV[1] from the window's remaining ARGV[2], atomically, and set
 * the window's expiry on its first grant. Returns the number granted.
 */
const GRANT_SCRIPT = `
local used = tonumber(redis.call('GET', KEYS[1]) or '0')
local want = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local grant = limit - used
if grant > want then grant = want end
if grant <= 0 then return 0 end
local n = redis.call('INCRBY', KEYS[1], grant)
if n == grant then redis.call('EXPIRE', KEYS[1], ARGV[3]) end
return grant
`;

function positiveEnv(name: string, fallback: number): number {
  const value = envInt(name, fallback);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function newCatalogRowsPerRequest(): number {
  return positiveEnv('PATCH_CATALOG_NEW_ROWS_PER_REQUEST', PATCH_CATALOG_NEW_ROWS_PER_REQUEST_DEFAULT);
}

export function newCatalogRowsPerDeviceDay(): number {
  return positiveEnv('PATCH_CATALOG_NEW_ROWS_PER_DEVICE_DAY', PATCH_CATALOG_NEW_ROWS_PER_DEVICE_DAY_DEFAULT);
}

async function grantFromDailyWindow(redis: Redis | null, deviceId: string, want: number): Promise<number> {
  if (!redis) return want;
  try {
    const granted = await redis.eval(
      GRANT_SCRIPT,
      1,
      `patch_catalog_new_rows:${deviceId}`,
      want,
      newCatalogRowsPerDeviceDay(),
      PATCH_CATALOG_NEW_ROWS_WINDOW_SECONDS,
    );
    const n = Number(granted);
    return Number.isFinite(n) && n >= 0 ? Math.min(n, want) : 0;
  } catch (err) {
    console.error('[PATCHES] new catalog row allowance lookup failed; applying the per-request ceiling only:', err);
    return want;
  }
}

/**
 * One request's allowance of new catalog rows for one device. Shared by the
 * pending and installed batches of the combined route, so the per-request
 * ceiling covers the whole request.
 */
export class NewCatalogRowAllowance {
  private requestLeft: number;
  private deferredCount = 0;

  constructor(
    private readonly deviceId: string,
    private readonly redis: Redis | null = getRedis(),
  ) {
    this.requestLeft = newCatalogRowsPerRequest();
  }

  /** Entries this request did not store because of the ceiling. */
  get deferred(): number {
    return this.deferredCount;
  }

  /**
   * A grant is spent when taken and never refunded: not when the request's
   * transaction rolls back, and not when another device inserted the same key
   * first so this request created nothing. Refunding would need a second
   * Redis write after commit that can itself fail; the cost of not refunding
   * is only that a device's day allows somewhat fewer new rows than the
   * number, never more, which is the safe side of the bound.
   *
   * Admit new catalog keys in the order given (callers pass them in catalog key
   * order, so the same prefix is admitted on every retry). Duplicates count
   * once. Returns the admitted keys.
   */
  async admit(newKeys: readonly string[]): Promise<Set<string>> {
    const unique = [...new Set(newKeys)];
    if (unique.length === 0) return new Set();
    const want = Math.min(unique.length, this.requestLeft);
    const granted = want > 0 ? await grantFromDailyWindow(this.redis, this.deviceId, want) : 0;
    this.requestLeft -= granted;
    this.deferredCount += unique.length - granted;
    return new Set(unique.slice(0, granted));
  }
}
