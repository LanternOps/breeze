/**
 * Server-controlled ends of device group admissions (#13824): events after
 * which a device no longer is what a person admitted, so its decisions end
 * without review. Each path deletes the rows in the caller's transaction and
 * writes `device_group.admission.ended` per row, with a system actor and the
 * cause, once that transaction has committed.
 *
 * The database ends the same rows for every other writer: the device-org
 * trigger, the organization reparent trigger and the decommission status
 * trigger (2027-02-17-110000-device-group-admissions.sql). Those write no
 * audit row, so the decommission and org-move paths delete BEFORE the
 * statement that fires their trigger. Site changes have no trigger.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { db } from '../db';
import { runAfterDbContextCommit } from '../db';
import { createAuditLogAsync } from './auditService';
import { ANONYMOUS_ACTOR_ID } from './auditEvents';
import { runOutsideAuditRequestTracking } from './auditRequestTracking';

export const ADMISSION_ENDED_ACTION = 'device_group.admission.ended';

export type AdmissionEndCause =
  | 'device_decommissioned'
  | 'device_org_move'
  | 'device_site_move'
  | 'group_site_change';

export interface EndedAdmission {
  groupId: string;
  deviceId: string;
  orgId: string;
  state: 'admitted' | 'dismissed';
}

/** A request or system transaction, or the ambient `db` inside one. */
export type AdmissionEndExecutor = Pick<typeof db, 'execute'>;

async function deleteReturning(executor: AdmissionEndExecutor, query: SQL): Promise<EndedAdmission[]> {
  const rows = await executor.execute<{ group_id: string; device_id: string; org_id: string; state: EndedAdmission['state'] }>(query);
  return Array.from(rows, (row) => ({ groupId: row.group_id, deviceId: row.device_id, orgId: row.org_id, state: row.state }));
}

/** Every admission of the device, in any group. */
export function deleteDeviceAdmissions(executor: AdmissionEndExecutor, deviceId: string): Promise<EndedAdmission[]> {
  return deleteReturning(executor, sql`
    DELETE FROM device_group_admissions WHERE device_id = ${deviceId}::uuid
    RETURNING group_id, device_id, org_id, state
  `);
}

/** The device's admissions in groups bound to a site other than `siteId`. */
export function deleteDeviceAdmissionsOutsideSite(
  executor: AdmissionEndExecutor,
  deviceId: string,
  siteId: string,
): Promise<EndedAdmission[]> {
  return deleteReturning(executor, sql`
    DELETE FROM device_group_admissions a
     USING device_groups g
     WHERE g.id = a.group_id
       AND a.device_id = ${deviceId}::uuid
       AND g.site_id IS NOT NULL
       AND g.site_id <> ${siteId}::uuid
    RETURNING a.group_id, a.device_id, a.org_id, a.state
  `);
}

/** The group's admissions of devices outside `siteId`, the group's new site. */
export function deleteGroupAdmissionsOutsideSite(
  executor: AdmissionEndExecutor,
  groupId: string,
  siteId: string,
): Promise<EndedAdmission[]> {
  return deleteReturning(executor, sql`
    DELETE FROM device_group_admissions a
     USING devices d
     WHERE d.id = a.device_id
       AND a.group_id = ${groupId}::uuid
       AND d.site_id IS DISTINCT FROM ${siteId}::uuid
    RETURNING a.group_id, a.device_id, a.org_id, a.state
  `);
}

/**
 * One `device_group.admission.ended` row per ended admission, written once the
 * caller's outermost transaction commits (dropped on a rollback). Call it after
 * the state change is final: work registered inside a savepoint that rolls
 * back still runs when the outer transaction commits. Detached from the
 * request's audit tracking, so it never stands in for the request's own audit.
 */
export function auditEndedAdmissions(ended: readonly EndedAdmission[], cause: AdmissionEndCause): void {
  if (ended.length === 0) return;
  const rows = [...ended];
  runAfterDbContextCommit(`deviceGroupAdmission.ended.${cause}`, () =>
    runOutsideAuditRequestTracking(() => Promise.all(rows.map((row) => createAuditLogAsync({
      orgId: row.orgId,
      actorType: 'system',
      actorId: ANONYMOUS_ACTOR_ID,
      action: ADMISSION_ENDED_ACTION,
      resourceType: 'device_group',
      resourceId: row.groupId,
      result: 'success',
      details: { deviceId: row.deviceId, state: row.state, cause },
    })))));
}
