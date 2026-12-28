/**
 * `software_inventory.scope` marks what Breeze observes only: programs that one
 * user installed for themselves (`user`, #15396) and Store apps (`store`,
 * #15369). They are shown and searched, but never judged by a software policy
 * and never the target of an uninstall or update.
 */
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db';
import { softwareInventory } from '../db/schema';

/** Rows Breeze may act on. NULL is machine-wide or an agent without the field. */
export const machineWideSoftware = () => sql`coalesce(${softwareInventory.scope}, 'machine') = 'machine'`;

/** The same for a row that is already read. */
export const isMachineWideScope = (scope: string | null | undefined) => (scope ?? 'machine') === 'machine';

/**
 * Rows that are matched against known vulnerabilities. Store apps are not yet:
 * their package names (`Microsoft.WindowsNotepad`) must only match through
 * curated entries, not by shared words.
 */
export const vulnerabilityMatchedSoftware = () => sql`${softwareInventory.scope} IS DISTINCT FROM 'store'`;

const REFUSALS = {
  user: {
    code: 'SOFTWARE_PER_USER_INSTALL',
    message: 'This program is installed for one user of the device only. Breeze cannot update or uninstall it.',
  },
  store: {
    code: 'SOFTWARE_STORE_APP',
    message: 'This is a Microsoft Store app. Breeze cannot update or uninstall it.',
  },
} as const;

export type ObservedOnlyRefusal = (typeof REFUSALS)[keyof typeof REFUSALS];

/**
 * Why Breeze cannot act on `name` (and `version`, when the device reports that
 * version): every matching row is observed only. Null when it can, and for a
 * name the device does not report at all.
 */
export async function observedOnlyRefusal(deviceId: string, name: string, version?: string): Promise<ObservedOnlyRefusal | null> {
  const rows = await db
    .select({ version: softwareInventory.version, scope: softwareInventory.scope })
    .from(softwareInventory)
    .where(and(eq(softwareInventory.deviceId, deviceId), sql`lower(${softwareInventory.name}) = lower(${name.trim()})`));
  const sameVersion = version ? rows.filter((row) => row.version === version) : [];
  const judged = sameVersion.length > 0 ? sameVersion : rows;
  const scopes = judged.map((row) => row.scope);
  if (scopes.length === 0 || !scopes.every((scope) => scope === 'user' || scope === 'store')) return null;
  return scopes.includes('user') ? REFUSALS.user : REFUSALS.store;
}
