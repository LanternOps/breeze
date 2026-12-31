import { and, inArray, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { patches } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { catalogRowVisibleSql } from '../../services/patchReportedAttributes';
import { resolveOutstandingDeviceScope } from '../../services/patchOutstandingDevices';

/**
 * The ids among `ids` the caller may approve, decline or defer: catalog rows a
 * device in the caller's device scope reported, the same rule as GET /patches
 * (services/patchReportedAttributes.ts). System scope keeps the whole catalog.
 */
export async function visibleCatalogIds(auth: AuthContext, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const conditions: SQL[] = [inArray(patches.id, [...ids])];
  if (auth.scope !== 'system') conditions.push(catalogRowVisibleSql(resolveOutstandingDeviceScope(auth, {})));
  const rows = await db.select({ id: patches.id }).from(patches).where(and(...conditions));
  return new Set(rows.map((row) => row.id));
}
