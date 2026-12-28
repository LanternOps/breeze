/**
 * The devices list's "Attention" counts (#9038): per device, open alerts by
 * severity and open tickets. Read by `GET /devices/attention-counts` (one page
 * of rows at a time) and by the list's CSV export (`deviceListQuery/export.ts`,
 * every agent row of the file).
 *
 * Same "needs a look" semantics as GET /devices/:id/tab-counts:
 *   alerts   active + acknowledged (not resolved/suppressed/dismissed),
 *            behind the same topology-site gate
 *   tickets  not resolved/closed, not soft-deleted
 *
 * Exactly two statements regardless of the number of ids (one GROUP BY per
 * table). Both join the device row and apply the device list's own tenant
 * narrowing (`buildDeviceScope`: org condition + site allowlist) on top of
 * RLS, so an id the caller cannot see in the list yields no entry. Devices
 * with nothing open get no key.
 */
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';

import type { db } from '../db';
import { alerts, devices, tickets, type alertSeverityEnum } from '../db/schema';
import { alertTopologySiteGate } from '../routes/alerts/helpers';
import { buildDeviceScope } from '../routes/devices/scope';
import type { UserPermissions } from './permissions';

// Tied to the DB enum: adding a severity there fails typecheck here (the
// Record in emptyCounts must name every value) instead of silently dropping
// those alerts from the column.
type Severity = (typeof alertSeverityEnum.enumValues)[number];

export type DeviceAttentionCounts = {
  alerts: Record<Severity, number>;
  tickets: number;
};

/** The severities in the order the column and the CSV list them. */
export const ATTENTION_SEVERITY_ORDER: readonly Severity[] = ['critical', 'high', 'medium', 'low', 'info'];

/** What counts as open; the list's Critical filter reads the same (`deviceListQuery/listFields.ts`). */
export const OPEN_ALERT_STATUSES = ['active', 'acknowledged'] as const;
const OPEN_TICKET_STATUSES = ['new', 'open', 'pending', 'on_hold'] as const;

const countExpr = sql<number>`count(*)`;

function emptyCounts(): DeviceAttentionCounts {
  return { alerts: { critical: 0, high: 0, medium: 0, low: 0, info: 0 }, tickets: 0 };
}

/** What reads the counts: the request's `db`, or a bounded transaction. */
export type AttentionCountsReader = Pick<typeof db, 'select'>;

export interface AttentionCountsAuth {
  orgCondition: (col: typeof devices.orgId) => SQL | undefined;
  canAccessOrg: (orgId: string) => boolean;
  /** The caller's site allowlist, for the alerts' topology-site gate. */
  allowedSiteIds?: string[];
}

/** Counts for `ids` (deduped, lower-case UUIDs); a device with nothing open, or out of reach, has no key. */
export async function readDeviceAttentionCounts(
  reader: AttentionCountsReader,
  auth: AttentionCountsAuth,
  permissions: Pick<UserPermissions, 'allowedSiteIds'> | undefined,
  ids: readonly string[],
): Promise<Record<string, DeviceAttentionCounts>> {
  if (ids.length === 0) return {};
  const scoped = buildDeviceScope(auth, permissions as UserPermissions | undefined, undefined);
  // No orgId is passed, so `forbidden` cannot occur; an empty site
  // allowlist sees no devices in the list, so it sees no counts either.
  if (!('scope' in scoped)) return {};

  const alertRows = await reader
    .select({ deviceId: alerts.deviceId, severity: alerts.severity, count: countExpr })
    .from(alerts)
    .innerJoin(devices, eq(devices.id, alerts.deviceId))
    .where(
      and(
        inArray(alerts.deviceId, [...ids]),
        scoped.scope,
        inArray(alerts.status, [...OPEN_ALERT_STATUSES]),
        alertTopologySiteGate(auth.allowedSiteIds),
      ),
    )
    .groupBy(alerts.deviceId, alerts.severity);
  const ticketRows = await reader
    .select({ deviceId: tickets.deviceId, count: countExpr })
    .from(tickets)
    .innerJoin(devices, eq(devices.id, tickets.deviceId))
    .where(
      and(
        inArray(tickets.deviceId, [...ids]),
        scoped.scope,
        isNull(tickets.deletedAt),
        inArray(tickets.status, [...OPEN_TICKET_STATUSES]),
      ),
    )
    .groupBy(tickets.deviceId);

  const counts: Record<string, DeviceAttentionCounts> = {};
  const entryFor = (deviceId: string) => (counts[deviceId] ??= emptyCounts());
  for (const row of alertRows) {
    const n = Number(row.count);
    // device_id is nullable on alerts; the inArray filter already excludes
    // NULLs, so this guard only narrows the type.
    if (!row.deviceId || !(n > 0)) continue;
    entryFor(row.deviceId).alerts[row.severity] += n;
  }
  for (const row of ticketRows) {
    const n = Number(row.count);
    if (!row.deviceId || !(n > 0)) continue;
    entryFor(row.deviceId).tickets += n;
  }
  return counts;
}

/**
 * One device's counts as the CSV writes them, the old Devices export's format
 * (`apps/web/src/components/devices/deviceCsvExport.ts` formatAttentionForCsv):
 * `alerts: critical 2, low 1; tickets: 3`, empty when nothing is open.
 */
export function formatAttentionCell(counts: DeviceAttentionCounts | undefined): string {
  if (!counts) return '';
  const parts: string[] = [];
  const open = ATTENTION_SEVERITY_ORDER.filter((sev) => counts.alerts[sev] > 0).map((sev) => `${sev} ${counts.alerts[sev]}`);
  if (open.length > 0) parts.push(`alerts: ${open.join(', ')}`);
  if (counts.tickets > 0) parts.push(`tickets: ${counts.tickets}`);
  return parts.join('; ');
}
