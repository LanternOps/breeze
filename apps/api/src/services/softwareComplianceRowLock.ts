/**
 * One lock order for the paths that settle several compliance rows in one
 * transaction (#14841): every row in one statement, by ascending id, after
 * the caller's commands are locked and before the first row is settled. Two
 * such paths then wait for each other and never deadlock. The cancel
 * propagation itself settles one row per command, in the order it meets them.
 */
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { deviceCommands } from '../db/schema';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The compliance rows the commands matching `where` name. Read them once the commands are locked. */
export async function complianceRowIdsOfCommands(where: SQL): Promise<string[]> {
  const rows = await db
    .select({ id: sql<string | null>`${deviceCommands.payload} ->> 'complianceStatusId'` })
    .from(deviceCommands)
    .where(where);
  return [...new Set(rows.flatMap(({ id }) => (id && UUID_RE.test(id) ? [id] : [])))];
}

/** Locks the compliance rows `ids`, and those matching `also`, until the transaction ends. */
export async function lockComplianceRows(ids: readonly string[], also?: SQL): Promise<void> {
  const conditions = [
    ...(ids.length > 0 ? [sql`id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`] : []),
    ...(also ? [also] : []),
  ];
  if (conditions.length === 0) return;
  await db.execute(sql`
    SELECT id FROM software_compliance_status WHERE ${sql.join(conditions, sql` OR `)} ORDER BY id FOR UPDATE`);
}
