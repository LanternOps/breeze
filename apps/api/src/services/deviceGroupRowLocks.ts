/**
 * The device group row lock that every whole-group evaluation takes first.
 *
 * Lock order (READ COMMITTED): group rows FOR NO KEY UPDATE in id order, then
 * the organization's membership export lock, then membership rows. A save
 * (`deviceGroupSave.ts`) that may change members first takes the exclusive
 * (group, org) membership keys of the groups it evaluates, before any row
 * (#13917; see "Org group lock order" in partnerGroupEvaluation.ts). It then
 * locks the saved group and the groups that reference it before its first
 * write; the org-group evaluation queue
 * (`orgGroupEvaluation.ts`) locks its group before it evaluates. An
 * evaluation stamps the group row after its membership writes
 * (`evaluateGroupMembership`), so the row must already be locked by then:
 * taking it there would come after the export lock that a save waits for
 * while holding the row.
 *
 * FOR NO KEY UPDATE, never FOR UPDATE: a membership writer that holds the
 * export lock can still insert a membership row, whose foreign key check
 * takes a key-share lock on the group row.
 */
import { asc, inArray } from 'drizzle-orm';
import { db } from '../db';
import { deviceGroups } from '../db/schema';

/** Locks the given group rows FOR NO KEY UPDATE in id order and returns them. */
export async function lockGroupRows(ids: string[]) {
  return db.select({ id: deviceGroups.id, siteId: deviceGroups.siteId, filterConditions: deviceGroups.filterConditions, filterFieldsUsed: deviceGroups.filterFieldsUsed })
    .from(deviceGroups)
    .where(inArray(deviceGroups.id, ids))
    .orderBy(asc(deviceGroups.id))
    .for('no key update');
}
