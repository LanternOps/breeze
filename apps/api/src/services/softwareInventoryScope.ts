/**
 * Programs that one user installed for themselves (#15396) are in
 * `software_inventory` with `scope = 'user'`. They are observed only: shown,
 * searched and matched against known vulnerabilities, but never judged by a
 * software policy and never the target of an uninstall or update, because the
 * agent runs as SYSTEM and cannot change a user's own installation.
 */
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db';
import { softwareInventory } from '../db/schema';

/** Rows Breeze may act on. NULL is machine-wide or an agent without the field. */
export const machineWideSoftware = () => sql`${softwareInventory.scope} IS DISTINCT FROM 'user'`;

export const PER_USER_SOFTWARE_CODE = 'SOFTWARE_PER_USER_INSTALL' as const;
export const PER_USER_SOFTWARE_MESSAGE =
  'This program is installed for one user of the device only. Breeze cannot update or uninstall it.';

/**
 * Whether the device reports `name` (and `version`, when it reports that
 * version) only as a user's own installation. A name the device does not
 * report at all is not refused here.
 */
export async function isPerUserSoftwareOnly(deviceId: string, name: string, version?: string): Promise<boolean> {
  const rows = await db
    .select({ version: softwareInventory.version, scope: softwareInventory.scope })
    .from(softwareInventory)
    .where(and(eq(softwareInventory.deviceId, deviceId), sql`lower(${softwareInventory.name}) = lower(${name.trim()})`));
  const sameVersion = version ? rows.filter((row) => row.version === version) : [];
  const judged = sameVersion.length > 0 ? sameVersion : rows;
  return judged.length > 0 && judged.every((row) => row.scope === 'user');
}
