/**
 * The status of a standalone maintenance window, as it is read.
 *
 * Nothing writes a row when a window's time is over: the stored status stays
 * `scheduled`, and an occurrence that was started by hand stays `active`. What
 * asks whether a device is in maintenance compares the times itself
 * (maintenanceService, deploymentEngine, softwareDeploymentScheduler); whatever
 * shows a status reads it here, so that ended means `completed` everywhere. An
 * end time that is now still counts as open, as in those checks.
 */
import { and, gte, inArray } from 'drizzle-orm';
import { db } from '../db';
import { maintenanceOccurrences, type maintenanceWindows } from '../db/schema/maintenance';

export type MaintenanceStatus = (typeof maintenanceWindows.$inferSelect)['status'];

/** The stored statuses that the clock ends. */
const ENDED_BY_TIME: MaintenanceStatus[] = ['scheduled', 'active'];

export function occurrenceStatusNow(
  occurrence: { status: MaintenanceStatus; endTime: Date },
  now = new Date(),
): MaintenanceStatus {
  return ENDED_BY_TIME.includes(occurrence.status) && occurrence.endTime < now ? 'completed' : occurrence.status;
}

/**
 * The same windows with the status they have now. A window's own end is the end
 * of its first occurrence, so a recurring one has ended only when none of its
 * occurrences is open or still to come. A one-time window ends at its own end:
 * changing its times does not change the occurrence that was made for it.
 */
export async function withStatusNow<T extends { id: string; status: MaintenanceStatus; endTime: Date; recurrence: (typeof maintenanceWindows.$inferSelect)['recurrence'] }>(
  windows: T[],
  now = new Date(),
): Promise<T[]> {
  const past = windows.filter((window) => occurrenceStatusNow(window, now) !== window.status);
  if (past.length === 0) return windows;
  const recurring = past.filter((window) => window.recurrence !== 'once');
  const rows = recurring.length === 0 ? [] : await db
    .select({ windowId: maintenanceOccurrences.windowId })
    .from(maintenanceOccurrences)
    .where(and(
      inArray(maintenanceOccurrences.windowId, recurring.map((window) => window.id)),
      inArray(maintenanceOccurrences.status, ENDED_BY_TIME),
      gte(maintenanceOccurrences.endTime, now),
    ));
  const goesOn = new Set(rows.map((row) => row.windowId));
  const ended = new Set(past.filter((window) => !goesOn.has(window.id)).map((window) => window.id));
  return windows.map((window) => (ended.has(window.id) ? { ...window, status: 'completed' } : window));
}

/** The stored statuses that can read as `status`: the filter for the query, before the answer is read. */
export function storedStatusesFor(status: MaintenanceStatus): MaintenanceStatus[] {
  return status === 'completed' ? [...ENDED_BY_TIME, 'completed'] : [status];
}
