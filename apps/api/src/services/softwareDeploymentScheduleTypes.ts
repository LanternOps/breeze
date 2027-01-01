/**
 * The schedule types of a software deployment that waits for a maintenance
 * window. Both vocabularies are in the wild: the canonical create route stores
 * 'maintenance' (`createDeploymentSchema`) while the legacy /software/deploy
 * route uses 'maintenance_window'. Either way the row links a
 * maintenance_window_id, so both are accepted.
 */
export const MAINTENANCE_SCHEDULE_TYPES = ['maintenance_window', 'maintenance'] as const;

export function isMaintenanceScheduleType(scheduleType: string): boolean {
  return (MAINTENANCE_SCHEDULE_TYPES as readonly string[]).includes(scheduleType);
}

/**
 * The schedule type of a software deployment in which each device waits for the
 * maintenance window of its own Configuration Policy. It links no
 * maintenance_window_id and is not a maintenance schedule type, so the step
 * that admits those never takes it.
 */
export const POLICY_WINDOW_SCHEDULE_TYPE = 'policy_window';

export function isPolicyWindowScheduleType(scheduleType: string): boolean {
  return scheduleType === POLICY_WINDOW_SCHEDULE_TYPE;
}

/** What createDeploymentSchema (softwareDeploymentOps.ts) accepts as `scheduleType`. */
export const SOFTWARE_DEPLOYMENT_SCHEDULE_TYPES = ['immediate', 'scheduled', 'maintenance', POLICY_WINDOW_SCHEDULE_TYPE] as const;

export type SoftwareDeploymentScheduleType = (typeof SOFTWARE_DEPLOYMENT_SCHEDULE_TYPES)[number];
