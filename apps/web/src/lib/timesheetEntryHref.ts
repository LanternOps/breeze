import { timesheetWeekOf } from '../components/time/timeEntryDay';

/**
 * The address of a time entry on the timesheet, which marks it and brings it
 * into view. `day` is the day the timesheet lists it under (`timesheetDayOf`).
 * Without `technicianId` it is the timesheet of whoever opens the link; that
 * of a colleague opens for an administrator only.
 */
export function timesheetEntryHref(entryId: string, day: string, technicianId?: string | null): string {
  const tech = technicianId ? `&tech=${encodeURIComponent(technicianId)}` : '';
  return `/timesheet#week=${timesheetWeekOf(day)}${tech}&entry=${encodeURIComponent(entryId)}`;
}
