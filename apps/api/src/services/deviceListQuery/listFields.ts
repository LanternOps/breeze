/**
 * Two catalog fields the device list reads its own way, so a filter or a
 * quick chip finds exactly the rows whose cell shows what it names:
 *
 * - `status`: the status the badge shows (`shownDeviceStatusSql`);
 * - `alerts.critical`: the open alerts the Attention column counts
 *   (`deviceAttentionCounts.ts`): active and acknowledged, behind the same
 *   topology-site gate.
 *
 * The shared engine (`filterEngine.ts`) also compiles stored rules, whose
 * members must not change with the list, so it keeps its own reading. The
 * request check (`validateDeviceListFilter`) treats both as the catalog
 * fields they are.
 */
import { and, sql } from 'drizzle-orm';
import type { FilterOperator, FilterValue } from '@breeze/shared';
import { alerts, devices } from '../../db/schema';
import { alertTopologySiteGate } from '../../routes/alerts/helpers';
import { OPEN_ALERT_STATUSES } from '../deviceAttentionCounts';
import { shownDeviceStatusSql } from '../deviceMaintenanceStatus';
import { applyOperator } from '../filterEngine';
import type { ProjectionLeafCompiler } from './projections/compile';
import type { DeviceListPermissions } from './scope';

/**
 * Literals, not bind parameters: the planner uses the partial index
 * `idx_alerts_open_critical` only where it can see that these values are its own.
 */
const OPEN_ALERTS = sql.raw(OPEN_ALERT_STATUSES.map((status) => `'${status}'`).join(', '));

const criticalAlerts = (permissions: DeviceListPermissions): ProjectionLeafCompiler => (operator, value) => {
  const open = sql`EXISTS (SELECT 1 FROM ${alerts} WHERE ${alerts.deviceId} = ${devices.id} AND ${alerts.severity} = 'critical' AND ${and(
    sql`${alerts.status} IN (${OPEN_ALERTS})`,
    alertTopologySiteGate(permissions?.allowedSiteIds),
  )})`;
  // The engine's yes/no polarity (`buildConditionSQL`).
  const negative = value === false || value === 'no' || value === 'false';
  return (operator === 'notEquals') !== negative ? sql`NOT (${open})` : open;
};

/** The leaf compilers of a list request: the list's own fields, then its projections'. */
export function listFilterFields(
  projectionFields: ReadonlyMap<string, ProjectionLeafCompiler>,
  permissions: DeviceListPermissions,
): ReadonlyMap<string, ProjectionLeafCompiler> {
  return new Map<string, ProjectionLeafCompiler>([
    ['status', (operator, value) => applyOperator(shownDeviceStatusSql(), operator as FilterOperator, value as FilterValue)],
    ['alerts.critical', criticalAlerts(permissions)],
    ...projectionFields,
  ]);
}
