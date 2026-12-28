/**
 * Device groups a report is scoped to (#13138): `config.filters.groupIds`.
 *
 * A report may name a group of its own organization or a partner-wide group of
 * that organization's partner (plan decision 3). Members are always read inside
 * the report's organization by the generators (`managedDeviceConditions`), so a
 * partner-wide group yields only that organization's members.
 *
 * {@link resolveReportDeviceGroups} is the check every generation runs
 * (on-demand and scheduled). A scheduled run is in system scope, where RLS
 * filters nothing, so ownership and, for a restricted scope, the group's site
 * are checked here explicitly against the execution authority. The save path
 * adds the caller's own group-read checks
 * ({@link assertReportGroupsReadableByCaller}), the same pair the Devices list
 * applies (`deviceListQuery/groups.ts`).
 *
 * Every refusal is the one {@link ReportDeviceGroupUnavailableError}: a deleted
 * group and a group the caller may not read look the same.
 */
import { inArray, sql } from 'drizzle-orm';
import { db } from '../db';
import { deviceGroups, organizations } from '../db/schema';
import { canListGroupMembers, type GroupReadAuth } from './deviceGroupReadAccess';
import { groupEvaluationState } from './deviceGroupEvaluationState';
import { hasEvaluableRule } from './deviceGroupFilterShape';
import { groupSiteAllowed } from './groupSiteAccess';
import type { UserPermissions } from './permissions';
import { ReportDeviceGroupUnavailableError, UnexecutableReportScopeError } from './reportErrors';
import type { SiteScopeV1 } from './siteScope';
import { PG_UUID_REGEX } from '../utils/uuid';

export interface ReportDeviceGroupRef {
  id: string;
  name: string;
  owner: 'organization' | 'partner';
  evaluationState: 'pending' | 'partial' | 'current';
  evaluatedAt: string | null;
  /** No rule in effect: the members are the ones added by hand. */
  static: boolean;
}

/**
 * The distinct group ids a report config names, lower-cased. The config
 * schemas refuse a malformed list on every write; a stored one that is not a
 * list of uuids anyway (written by other means) is refused here rather than
 * read as "no groups", which would report on every device.
 */
export function reportGroupIds(config: Record<string, unknown>): string[] {
  const filters = config?.filters;
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) return [];
  const raw = (filters as Record<string, unknown>).groupIds;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || !raw.every((id) => typeof id === 'string' && PG_UUID_REGEX.test(id))) {
    throw new UnexecutableReportScopeError('filters.groupIds is malformed');
  }
  return [...new Set((raw as string[]).map((id) => id.toLowerCase()))];
}

type ReportGroupRow = Awaited<ReturnType<typeof readReportGroups>>[number];

type GroupReader = Pick<typeof db, 'select'>;

/** One batched read of the named groups, each carrying the report
 *  organization's partner for the ownership check. */
async function readReportGroups(orgId: string, ids: readonly string[], executor: GroupReader = db) {
  return executor
    .select({
      id: deviceGroups.id,
      orgId: deviceGroups.orgId,
      partnerId: deviceGroups.partnerId,
      siteId: deviceGroups.siteId,
      name: deviceGroups.name,
      type: deviceGroups.type,
      filterConditions: deviceGroups.filterConditions,
      filterRevision: deviceGroups.filterRevision,
      evaluatedRevision: deviceGroups.evaluatedRevision,
      evaluatedAt: deviceGroups.evaluatedAt,
      evaluationFailedOrgs: deviceGroups.evaluationFailedOrgs,
      evaluationFailedAt: deviceGroups.evaluationFailedAt,
      orgPartnerId: sql<string | null>`(SELECT ${organizations.partnerId} FROM ${organizations} WHERE ${organizations.id} = ${orgId}::uuid)`,
    })
    .from(deviceGroups)
    .where(inArray(deviceGroups.id, [...ids]));
}

/** A group of the report's organization, or a partner-wide group of its partner. */
function ownedByReportOrg(row: ReportGroupRow, orgId: string): boolean {
  if (row.orgId !== null) return row.orgId === orgId;
  return row.partnerId !== null && row.orgPartnerId !== null && row.partnerId === row.orgPartnerId;
}

/** Rows keyed by lower-cased id, or the refusal when any named id is missing. */
function rowsById(rows: ReportGroupRow[], ids: readonly string[]): Map<string, ReportGroupRow> {
  const byId = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
  if (ids.some((id) => !byId.has(id))) throw new ReportDeviceGroupUnavailableError();
  return byId;
}

function toRef(row: ReportGroupRow): ReportDeviceGroupRef {
  const evaluation = groupEvaluationState(row);
  return {
    id: row.id,
    name: row.name,
    owner: row.orgId === null ? 'partner' : 'organization',
    evaluationState: evaluation.state,
    evaluatedAt: evaluation.evaluatedAt,
    static: !hasEvaluableRule(row.type, row.filterConditions),
  };
}

function normalizeIds(groupIds: readonly string[]): string[] {
  return [...new Set(groupIds.map((id) => id.toLowerCase()))];
}

/**
 * Checks every named group against the report's organization and the execution
 * scope, and returns them in the order named. A restricted scope admits only a
 * group bound to one of its sites (an org-wide or partner-wide group fails
 * closed, the `groupSiteAllowed` rule). Throws
 * {@link ReportDeviceGroupUnavailableError}.
 */
export async function resolveReportDeviceGroups(
  orgId: string,
  groupIds: readonly string[],
  scope: SiteScopeV1,
): Promise<ReportDeviceGroupRef[]> {
  const ids = normalizeIds(groupIds);
  if (ids.length === 0) return [];
  if ((scope.kind !== 'unrestricted' && scope.kind !== 'restricted') || scope.orgId !== orgId) {
    throw new ReportDeviceGroupUnavailableError();
  }
  const byId = rowsById(await readReportGroups(orgId, ids), ids);
  return ids.map((id) => {
    const row = byId.get(id)!;
    if (!ownedByReportOrg(row, orgId)) throw new ReportDeviceGroupUnavailableError();
    if (scope.kind === 'restricted' && (row.siteId === null || !scope.siteIds.includes(row.siteId))) {
      throw new ReportDeviceGroupUnavailableError();
    }
    return toRef(row);
  });
}

/**
 * The save-path check (create and PUT, under the caller's RLS): ownership as
 * above, plus the caller's own read of each group, {@link canListGroupMembers}
 * and {@link groupSiteAllowed}, the pair the Devices list applies. `executor`
 * is the route's transaction handle when it holds one (PUT).
 */
export async function assertReportGroupsReadableByCaller(
  orgId: string,
  groupIds: readonly string[],
  auth: GroupReadAuth,
  permissions: UserPermissions | undefined,
  executor?: GroupReader,
): Promise<void> {
  const ids = normalizeIds(groupIds);
  if (ids.length === 0) return;
  const byId = rowsById(await readReportGroups(orgId, ids, executor), ids);
  for (const id of ids) {
    const row = byId.get(id)!;
    if (!ownedByReportOrg(row, orgId) || !groupSiteAllowed(row, permissions) || !(await canListGroupMembers(row, auth))) {
      throw new ReportDeviceGroupUnavailableError();
    }
  }
}
