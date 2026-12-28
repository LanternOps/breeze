import type Redis from 'ioredis';
import { createAuditLogAsync } from './auditService';
import { rateLimitIpKey } from './clientIp';

/**
 * Change records (`agent.source.ip.changed` audit rows) one device can cause in
 * one window. An honest roaming laptop crosses a handful of networks a day
 * (home, office, a café, a phone hotspot, VPN on and off), so 24 leaves wide
 * room while keeping the rows a single credential can write fixed.
 */
export const AGENT_SOURCE_ADDRESS_CHANGE_LIMIT = 24;
/** The window is anchored at the device's first counted change and lasts a day. */
export const AGENT_SOURCE_ADDRESS_CHANGE_WINDOW_SECONDS = 24 * 60 * 60;
/**
 * How long the count of changes left unwritten waits for the next window's
 * first change row to report it. A device that never changes address again
 * within this time still has the window's summary row.
 */
const UNWRITTEN_CARRY_SECONDS = 7 * 24 * 60 * 60;

/** INCR that sets the key's expiry on first write, atomically. */
const COUNT_SCRIPT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return n
`;

/** Read a counter and delete it in one step. */
const TAKE_SCRIPT = `
local v = redis.call('GET', KEYS[1])
if v then redis.call('DEL', KEYS[1]) end
return tonumber(v) or 0
`;

export type SourceAddressChangeDevice = {
  id: string;
  orgId: string;
  hostname: string | null;
  lastSeenIp: string;
};

/**
 * Records that a device's credential was used from a source address other
 * than the one last seen, within a fixed number of records per device per day:
 *
 * - repeats are suppressed per address *group*, the same grouping the per-source
 *   request bucket uses (IPv6 folded to its /64), so walking addresses inside
 *   one routed prefix is one change, not one per address;
 * - the first {@link AGENT_SOURCE_ADDRESS_CHANGE_LIMIT} distinct groups in a
 *   window each get a row; the next one gets a single summary row; after that
 *   changes are only counted, with no row and no per-group key, and the count
 *   is reported on the first change row of the next window.
 *
 * Callers run this only for an admitted request (after the per-agent bucket),
 * so a refused request records nothing. Without Redis nothing is recorded,
 * which keeps the old fail-quiet behaviour. Never throws.
 */
export async function recordAgentSourceAddressChange(
  redis: Redis | null,
  device: SourceAddressChangeDevice,
  sourceIp: string,
): Promise<void> {
  if (!redis) return;
  const windowKey = `agent_ip_change_count:${device.id}`;
  const unwrittenKey = `agent_ip_change_unwritten:${device.id}`;

  try {
    const used = Number((await redis.get(windowKey)) ?? 0);
    if (used > AGENT_SOURCE_ADDRESS_CHANGE_LIMIT) {
      // Summary already written for this window: count only.
      await redis.eval(COUNT_SCRIPT, 1, unwrittenKey, UNWRITTEN_CARRY_SECONDS);
      return;
    }

    const fresh = await redis.set(
      `agent_ip_change:${device.id}:${rateLimitIpKey(sourceIp)}`,
      '1',
      'EX',
      AGENT_SOURCE_ADDRESS_CHANGE_WINDOW_SECONDS,
      'NX',
    );
    if (fresh !== 'OK') return;

    const n = Number(await redis.eval(COUNT_SCRIPT, 1, windowKey, AGENT_SOURCE_ADDRESS_CHANGE_WINDOW_SECONDS));
    const base = {
      orgId: device.orgId,
      actorType: 'agent' as const,
      actorId: device.id,
      resourceType: 'device',
      resourceId: device.id,
      resourceName: device.hostname ?? undefined,
      ipAddress: sourceIp,
      result: 'success' as const,
    };

    if (n <= AGENT_SOURCE_ADDRESS_CHANGE_LIMIT) {
      const details: Record<string, unknown> = { previousIp: device.lastSeenIp, newIp: sourceIp };
      if (n === 1) {
        const unwritten = Number(await redis.eval(TAKE_SCRIPT, 1, unwrittenKey));
        if (unwritten > 0) details.unwrittenChangesPreviousWindow = unwritten;
      }
      void createAuditLogAsync({ ...base, action: 'agent.source.ip.changed', details });
      return;
    }

    if (n === AGENT_SOURCE_ADDRESS_CHANGE_LIMIT + 1) {
      void createAuditLogAsync({
        ...base,
        action: 'agent.source.ip.change_limit_reached',
        details: {
          previousIp: device.lastSeenIp,
          newIp: sourceIp,
          limit: AGENT_SOURCE_ADDRESS_CHANGE_LIMIT,
          windowSeconds: AGENT_SOURCE_ADDRESS_CHANGE_WINDOW_SECONDS,
        },
      });
      return;
    }

    // Concurrent requests that read the counter just below the limit.
    await redis.eval(COUNT_SCRIPT, 1, unwrittenKey, UNWRITTEN_CARRY_SECONDS);
  } catch (err) {
    // Lookup failure: skip the record rather than risk a flood. The next
    // request from a changed address tries again.
    console.error('[agentAuth] ip-change dedup lookup failed:', err);
  }
}

/**
 * On calls metered separately from the general agent buckets (storage
 * sessions, proxy results), at most one `last_seen_ip` update per device per
 * this many seconds.
 */
export const LAST_SEEN_IP_WRITE_INTERVAL_SECONDS = 60;

/**
 * Claims the device's `last_seen_ip` update slot for the current interval.
 * True once per device per {@link LAST_SEEN_IP_WRITE_INTERVAL_SECONDS}; false
 * while the slot is taken, and without Redis or on a Redis error (the address
 * is then written by the next request that gets the slot or by a general-path
 * request). Never throws.
 */
export async function claimLastSeenIpWrite(redis: Redis | null, deviceId: string): Promise<boolean> {
  if (!redis) return false;
  try {
    const claimed = await redis.set(
      `agent_last_seen_ip_write:${deviceId}`, '1', 'EX', LAST_SEEN_IP_WRITE_INTERVAL_SECONDS, 'NX',
    );
    return claimed === 'OK';
  } catch (err) {
    console.error('[agentAuth] last_seen_ip write slot lookup failed:', err);
    return false;
  }
}
