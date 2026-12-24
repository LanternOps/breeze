import { and, eq, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { backupSnapshots, devices } from '../db/schema';

/**
 * How many restore points an organization has, and the devices behind them.
 * A device that is decommissioned is left out of `deviceIds`; its restore
 * points still count. A checkpoint of an unfinished first backup is neither.
 */
export async function readRestorePoints(orgId: string, deviceScope?: SQL): Promise<{ count: number; deviceIds: string[] }> {
  const [row] = await db
    .select({
      count: sql<number>`count(*)::int`,
      deviceIds: sql<string[] | null>`jsonb_agg(distinct ${backupSnapshots.deviceId}) filter (where exists (
        select 1 from ${devices} where ${devices.id} = ${backupSnapshots.deviceId} and ${devices.status} <> 'decommissioned'))`,
    })
    .from(backupSnapshots)
    .where(and(eq(backupSnapshots.orgId, orgId), deviceScope, sql`${backupSnapshots.coverageKind} is distinct from 'seed_checkpoint'`));
  return { count: row?.count ?? 0, deviceIds: row?.deviceIds ?? [] };
}
