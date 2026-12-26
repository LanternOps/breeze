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
