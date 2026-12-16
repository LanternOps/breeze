/**
 * Tenant scope and time bounds as SQL, shared by the module's readers (#14216 W2a-2).
 *
 * Every read applies the whole `TenantScope` (orgs, and the caller's site and
 * device restrictions when present) before it aggregates, and runs on the
 * ambient `db`, so it stays inside the caller's DB access context.
 */
import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { db } from '../../../db';
import { devices, organizations } from '../../../db/schema';
import type { TenantScope } from '../types';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The org ids a caller reaches. `accessibleOrgIds: null` is system scope (no
 * org filter today), which resolves to every org the caller's context can
 * read, so a read always names its orgs: the per-org coverage switch of a
 * later wave needs them. A caller with no org list falls back to its own
 * `orgId`, as the routes' token condition does.
 *
 * `selectedOrgId` (an org switcher's choice) only ever narrows: outside the
 * caller's reach it yields no org.
 */
export async function scopeOrgIds(
  caller: { accessibleOrgIds?: readonly string[] | null; orgId?: string | null } | undefined,
  selectedOrgId?: string | null,
): Promise<string[]> {
  const accessible =
    caller?.accessibleOrgIds !== undefined ? caller.accessibleOrgIds : caller?.orgId ? [caller.orgId] : null;
  if (selectedOrgId) return accessible === null || accessible.includes(selectedOrgId) ? [selectedOrgId] : [];
  if (accessible !== null) return [...accessible];
  const rows = await db.select({ id: organizations.id }).from(organizations);
  return rows.map((row) => row.id);
}

/**
 * Upper bound for a caller that had none: one day past `now`. Rollup buckets
 * never start after the job's window, and a raw sample stamped more than a day
 * ahead is a clock error, so the answers are today's while the query stays
 * bounded.
 */
export function openEndedTo(now: Date = new Date()): Date {
  return new Date(now.getTime() + DAY_MS);
}

/**
 * The exclusive end equal to an inclusive `<= end`. The API writes raw sample
 * times from JavaScript Dates (millisecond precision) and rollup buckets are
 * whole seconds, so nothing lies strictly between `end` and `end + 1 ms`.
 */
export function inclusiveEnd(end: Date): Date {
  return new Date(end.getTime() + 1);
}

/** `column = id` for one org, `column IN (...)` for several (the token condition's shape), `false` for none. */
function orgIdsCondition(column: PgColumn, ids: readonly string[]): SQL {
  if (ids.length === 0) return sql`false`;
  if (ids.length === 1) return eq(column, ids[0]!);
  return inArray(column, [...ids]);
}

/** `column IN (...)`, or `false` for an empty list. */
function idsCondition(column: PgColumn, ids: readonly string[]): SQL {
  return ids.length === 0 ? sql`false` : inArray(column, [...ids]);
}

/** The same for a raw SQL column reference (`sql\`mr.org_id\``). */
export function sqlIdsCondition(column: SQL, ids: readonly string[]): SQL {
  if (ids.length === 0) return sql`false`;
  if (ids.length === 1) return sql`${column} = ${ids[0]!}`;
  return sql`${column} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`;
}

export function assertTenantScope(scope: TenantScope): void {
  if (scope.orgIds.length === 0) {
    throw new Error('metricsStore: a read needs at least one org id; answer "no orgs" before calling');
  }
}

/**
 * Every restriction of `scope` as conditions on the read's columns. A read
 * without a site column (the rollups) applies a site restriction through the
 * device's current site.
 */
export function scopeConditions(
  scope: TenantScope,
  columns: { orgId: PgColumn; deviceId: PgColumn; siteId?: PgColumn },
): SQL[] {
  assertTenantScope(scope);
  const conditions: SQL[] = [orgIdsCondition(columns.orgId, scope.orgIds)];
  if (scope.siteIds) {
    conditions.push(
      columns.siteId
        ? idsCondition(columns.siteId, scope.siteIds)
        : sql`${columns.deviceId} IN (SELECT ${devices.id} FROM ${devices} WHERE ${idsCondition(devices.siteId, scope.siteIds)})`,
    );
  }
  if (scope.deviceIds) conditions.push(idsCondition(columns.deviceId, scope.deviceIds));
  return conditions;
}

/** Intersection of the device restrictions present; `undefined` when none is. */
export function intersectDeviceIds(
  ...lists: ReadonlyArray<readonly string[] | null | undefined>
): string[] | undefined {
  const present = lists.filter((list): list is readonly string[] => Array.isArray(list));
  if (present.length === 0) return undefined;
  const [first, ...rest] = present;
  return [...new Set(first)].filter((id) => rest.every((list) => list.includes(id)));
}
