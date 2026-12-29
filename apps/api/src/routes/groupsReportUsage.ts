/**
 * `GET /groups/:id/report-usage` (#14717): the reports and report series that
 * name a device group in `config.filters.groupIds`, for the group delete
 * confirmation. Deleting the group stays allowed; a report that names a
 * deleted group fails its next run with a reason (#13138).
 *
 * Counted only among what the caller can read, through the same predicates as
 * the lists that show them:
 *
 *  - reports: `GET /reports`'s tenant and definition scope predicates
 *    (`resolveDefinitionListScope`), so organization access, the caller's site
 *    scope against each report's stored scope, report type permissions and
 *    the audience rule all apply (the three types that accept groups need no
 *    extra permission and suit any audience today); archived reports are
 *    left out, as the list leaves them out by default;
 *  - report series: `GET /reports/series`'s gate (a partner session of the
 *    series' partner with access to every organization of it), narrowed
 *    further to the series types the caller may read.
 *
 * A caller without `reports:read` gets neither key, so no count and no names.
 * When the caller can read series, a series' child reports are counted once,
 * under their series, not again as reports.
 *
 * Called by `routes/groups.ts` after its group read and site gates.
 */
import { and, asc, count, eq, isNull, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { reportSeries, reports } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { hasPermission, PERMISSIONS, type UserPermissions } from '../services/permissions';
import { seriesWriteAllowed } from '../services/reportSeries/store';
import { reportTypePermissionCondition } from '../services/reportTypePermissions';
import { resolveDefinitionListScope } from './reports/core';

/** At most this many names per list; `count` is always the full count. */
export const GROUP_REPORT_USAGE_NAME_LIMIT = 20;

export interface GroupReportUsageList {
  count: number;
  items: Array<{ id: string; name: string }>;
}

export interface GroupReportUsage {
  reports?: GroupReportUsageList;
  reportSeries?: GroupReportUsageList;
}

/**
 * The config names the group. Stored ids may be in any case (the report
 * resolver lower-cases them), and a malformed `groupIds` names nothing here
 * rather than failing the read.
 */
function configNamesGroup(config: AnyColumn, groupId: string): SQL {
  return sql`EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(${config} -> 'filters' -> 'groupIds') = 'array'
        THEN ${config} -> 'filters' -> 'groupIds' ELSE '[]'::jsonb END
    ) AS named(id)
    WHERE lower(named.id) = ${groupId.toLowerCase()}
  )`;
}

async function listOf(
  table: typeof reports | typeof reportSeries,
  where: SQL | undefined,
): Promise<GroupReportUsageList> {
  const [total] = await db.select({ count: count() }).from(table).where(where);
  const items = await db
    .select({ id: table.id, name: table.name })
    .from(table)
    .where(where)
    .orderBy(asc(table.name), asc(table.id))
    .limit(GROUP_REPORT_USAGE_NAME_LIMIT);
  return { count: Number(total?.count ?? 0), items };
}

export async function readGroupReportUsage(
  group: { id: string; orgId: string | null },
  auth: AuthContext,
  permissions: UserPermissions | undefined,
): Promise<GroupReportUsage> {
  if (!permissions || !hasPermission(permissions, PERMISSIONS.REPORTS_READ.resource, PERMISSIONS.REPORTS_READ.action)) {
    return {};
  }
  const usage: GroupReportUsage = {};
  const seriesReadable = seriesWriteAllowed(auth);

  // An organization's group: that organization's reports. A partner-wide
  // group: every organization the caller can read. Partner-owned reports are
  // included exactly as `GET /reports` includes them, although today they
  // refuse `filters.groupIds` (PARTNER_SCOPE_REFUSED_FILTER_SELECTORS).
  const scope = await resolveDefinitionListScope(auth, group.orgId ?? undefined, { includePartnerOwned: true }, permissions);
  if (scope.ok) {
    usage.reports = await listOf(reports, and(
      scope.definitionScopePredicate,
      scope.tenantCondition,
      isNull(reports.archivedAt),
      seriesReadable ? isNull(reports.seriesId) : undefined,
      configNamesGroup(reports.config, group.id),
    ));
  }

  // Only a partner-wide group can be named by a series (#13138 ruling R1),
  // and only the series' own partner reads it.
  if (seriesReadable && group.orgId === null) {
    usage.reportSeries = await listOf(reportSeries, and(
      eq(reportSeries.partnerId, auth.partnerId!),
      reportTypePermissionCondition(permissions, reportSeries.type),
      configNamesGroup(reportSeries.config, group.id),
    ));
  }
  return usage;
}
