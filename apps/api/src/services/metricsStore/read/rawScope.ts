import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

import type { TenantScope } from '../types';

const inIds = (column: SQLWrapper, ids: readonly string[]): SQL => sql`${column} = ANY(${sql.param([...ids])}::uuid[])`;

/**
 * Every restriction in `scope`, as one condition on a raw table's columns. An
 * empty site or device list matches nothing: it is a restriction, not its absence.
 */
export function rawScopeSql(scope: TenantScope, columns: { orgId: SQLWrapper; deviceId: SQLWrapper }): SQL {
  if (scope.orgIds.length === 0) throw new Error('metricsStore: the tenant scope has no org');
  const conditions = [
    scope.orgIds.length === 1 ? sql`${columns.orgId} = ${scope.orgIds[0]}` : inIds(columns.orgId, scope.orgIds),
  ];
  if (scope.deviceIds) conditions.push(inIds(columns.deviceId, scope.deviceIds));
  if (scope.siteIds) {
    conditions.push(
      sql`${columns.deviceId} IN (SELECT scope_d.id FROM devices scope_d WHERE ${inIds(sql.raw('scope_d.site_id'), scope.siteIds)})`,
    );
  }
  return sql.join(conditions, sql` AND `);
}
