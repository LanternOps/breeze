/**
 * One path for "a stored schedule cannot be evaluated": its time zone is not
 * one `Intl` knows, its cron expression matches no minute, or a value in it
 * cannot be read. A loop over stored schedules skips such a row, and this names
 * it once a day, so a scan that runs every minute does not repeat the line.
 *
 * The log line and the Sentry message carry the row's kind, its id and the
 * fault, and never the stored text.
 */
import { cronScheduleFault, type CronScheduleFault } from './cronDue';
import { captureMessage } from './sentry';

export type ScheduleRowKind =
  | 'automation'
  | 'config_policy_automation'
  | 'sensitive_data_policy'
  | 'security_scan_policy'
  | 'discovery_profile'
  | 'ai_agent_schedule'
  | 'flow'
  | 'report'
  /** By the policy's backup feature link. */
  | 'backup_policy_link'
  | 'cloud_backup_config';

export interface ScheduleRow {
  kind: ScheduleRowKind;
  id: string;
}

export type ScheduleFault =
  | CronScheduleFault
  | 'malformed_trigger'
  /** A value in the schedule cannot be read as what its field holds. */
  | 'malformed_schedule'
  /** The zone comes from the partner's settings, not from the row. The schedule runs in UTC. */
  | 'unknown_partner_time_zone';

/** Rows of one kind named per day and process. Past it one line says that more were left out. */
const MAX_REPORTED = 1_000;

/** Of the rows named, how many per kind, day and process also send a Sentry event. */
const MAX_SENT = 50;

/** The rows named on `reportedDay` (a UTC date), by kind; dropped when the day changes. */
const reported = new Map<ScheduleRowKind, Set<string>>();
let reportedDay = '';

function describeFault(fault: ScheduleFault): string {
  return fault === 'unknown_partner_time_zone'
    ? `the time zone in the partner's settings is not known (${fault}); the schedule runs in UTC`
    : `the stored schedule cannot be evaluated (${fault}); it does not run until it is corrected`;
}

/** True when the row was named: its first report today. */
export function reportUnevaluableSchedule(row: ScheduleRow, fault: ScheduleFault): boolean {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== reportedDay) {
    reported.clear();
    reportedDay = today;
  }
  let ids = reported.get(row.kind);
  if (!ids) reported.set(row.kind, ids = new Set());
  if (ids.has(row.id) || ids.size > MAX_REPORTED) return false;
  ids.add(row.id);
  if (ids.size > MAX_REPORTED) {
    console.error(`[Schedules] more than ${MAX_REPORTED} stored schedules of kind ${row.kind} cannot be evaluated; the rest are not named today`);
    return false;
  }
  console.error(`[Schedules] ${row.kind} ${row.id}: ${describeFault(fault)}`);
  if (ids.size > MAX_SENT) return true;
  captureMessage('A stored schedule cannot be evaluated', {
    eventCode: 'schedule_not_evaluable',
    level: 'warning',
    tags: { schedule_kind: row.kind, schedule_row_id: row.id, schedule_fault: fault },
    fingerprint: ['schedule_not_evaluable', row.kind, fault],
  });
  return true;
}

/**
 * Whether a stored cron schedule can be evaluated. When it cannot, the row is
 * reported and the caller skips it.
 */
export function scheduleIsEvaluable(row: ScheduleRow, cronExpression: string, timeZone: string): boolean {
  const fault = cronScheduleFault(cronExpression, timeZone);
  if (!fault) return true;
  reportUnevaluableSchedule(row, fault);
  return false;
}

export function resetUnevaluableScheduleReportsForTest(): void {
  reported.clear();
  reportedDay = '';
}
