import { ilike, or, sql, type SQL } from 'drizzle-orm';
import { deviceHardware, deviceNetwork, devices } from '../../db/schema';
import { escapeLike } from '../../utils/sql';

/**
 * Which device fields a typed search matches:
 * - `'name'` (`GET /devices?search=`): the hostname OR the display name. The
 *   Wisp entity picker (W08) and integrations send a person's typed text here;
 *   a case-sensitive hostname-only match meant "macOS" could not find
 *   "E2E macOS Test Device" (hostname e2e-macos.local).
 * - `'list'` (`POST /devices/query`, feature #13852): also the serial number,
 *   the last user, the WAN address the agent last called from, and any LAN
 *   address an interface reports — what the Devices list's own search box
 *   matches. Agent devices carry no asset tag; manual assets do (their branch
 *   of the list searches it).
 */
export type DeviceSearchFieldSet = 'name' | 'list';

/** Case-insensitive substring match, LIKE wildcards in the text escaped. */
export function deviceSearchCondition(term: string, fields: DeviceSearchFieldSet = 'name'): SQL {
  const pattern = `%${escapeLike(term)}%`;
  const name = [ilike(devices.hostname, pattern), ilike(devices.displayName, pattern)];
  if (fields === 'name') return or(...name) as SQL;
  return or(
    ...name,
    ilike(devices.lastUser, pattern),
    ilike(devices.lastSeenIp, pattern),
    sql`EXISTS (SELECT 1 FROM ${deviceHardware}
                 WHERE ${deviceHardware.deviceId} = ${devices.id}
                   AND ${deviceHardware.serialNumber} ILIKE ${pattern})`,
    sql`EXISTS (SELECT 1 FROM ${deviceNetwork}
                 WHERE ${deviceNetwork.deviceId} = ${devices.id}
                   AND ${deviceNetwork.ipAddress} ILIKE ${pattern})`,
  ) as SQL;
}
