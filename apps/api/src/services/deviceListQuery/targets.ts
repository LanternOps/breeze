/**
 * "Select all matching" resolved on the server (feature #13852 W3a1,
 * contract C7, OD-3): the device list's matching set, under the caller's
 * scope, turned into the device ids one bulk action may run on.
 *
 * The matching set is the list's own compile (`compileDeviceListQuery`): the
 * same organizations, sites, exclusions, filter, search and groups as the
 * page the user saw, for the classes the query lists. Each matching row is
 * then classified for the action, first match wins:
 *   - `excluded`: the user unticked it (`excluded` row ids);
 *   - `notAgent` / `notManual`: its class is not one the action takes;
 *   - `decommissioned` / `status`: its status is one the action skips;
 *   - otherwise eligible.
 *
 * Preflight (`countOnly`) counts the eligible rows of every requested action
 * in one read, so the bulk bar can disable an action over its cap or blocked
 * before the click. Resolution reads the skip counts, the eligible count and
 * at most `maxTargets + 1` eligible ids in ONE statement, so the counts and
 * the ids describe the same set; over the cap, or blocked (`mixedOrg` for an
 * action whose targets must share one organization, `belowMin` under its
 * minimum), no id is returned. The bulk endpoint then receives the ids and
 * applies its own checks, as for ticked rows.
 *
 * `deviceReportedFields` names the fields devices report about themselves
 * (`isExecutionRefusedFilterField`, and a projection's filter fields declared
 * `deviceReported`) that chose the set: from the filter, from the search, and
 * from the stored rules of every dynamic group the request names, following
 * the groups those rules reference.
 *
 * `query.include` is accepted: a projection's filter fields and sort key mean
 * here what they mean on the list, so the set is the rows the user saw. Its
 * value is never read (the statements select ids, organizations, sites and
 * statuses only), and no projection column is returned. A group whose rules the
 * caller may not read (a partner group seen from an organization session, a
 * referenced group the caller cannot see, or one outside a site-restricted
 * caller's sites) contributes `group:hidden` and none of its fields.
 */
import { inArray, sql, type SQL } from 'drizzle-orm';
import {
  DEVICE_BULK_ACTIONS,
  type DeviceBulkActionId,
  type DeviceBulkActionLimits,
  type DeviceListQueryInput,
} from '@breeze/shared';
import { deviceGroups, devices, discoveredAssets, manualAssets } from '../../db/schema';
import { canListGroupMembers } from '../deviceGroupReadAccess';
import { groupSiteAllowed } from '../groupSiteAccess';
import { MAX_JUDGED_GROUPS } from '../deviceGroupTargetJudge';
import { isExecutionRefusedFilterField } from '../filterEngine';
import { invalidListQuery } from './errors';
import { requestedGroupIds } from './groups';
import {
  assertCompiledGroupsReadable,
  boundedRead,
  compileDeviceListQuery,
  DEVICE_LIST_REQUEST_DEADLINE_MS,
  type CompiledDeviceListQuery,
} from './run';
import type { DeviceListAuth, DeviceListPermissions } from './scope';

export type BlockReason = 'mixedOrg' | 'belowMin';
export type SkipReason = 'excluded' | 'notAgent' | 'notManual' | 'decommissioned' | 'status';

export interface MatchingCount {
  eligible: number;
  overCap: boolean;
  blockReason: BlockReason | null;
}

export interface MatchingResolution {
  eligibleIds: string[];
  eligibleCount: number;
  maxTargets: number;
  overCap: boolean;
  blockReason: BlockReason | null;
  skipped: Partial<Record<SkipReason, number>>;
  /** Move site only: each eligible device's current site (the bulk move's expected site). */
  moveFacts?: Array<{ id: string; siteId: string }>;
  deviceReportedFields: string[];
}

/** The fields the list search matches on an agent device (`deviceSearchCondition(…, 'list')`). */
const LIST_SEARCH_FIELDS = ['hostname', 'displayName', 'lastUser', 'lastSeenIp', 'hardware.serialNumber', 'network.ipAddress'];

export const GROUP_HIDDEN = 'group:hidden';

/** A bulk action id, or the 400. `matching: false` actions are offered on ticked rows only. */
export function matchingAction(id: string, path: Array<string | number>): { id: DeviceBulkActionId; limits: DeviceBulkActionLimits } {
  if (!Object.prototype.hasOwnProperty.call(DEVICE_BULK_ACTIONS, id)) throw invalidListQuery(`Unknown bulk action: ${id}`, path);
  const limits = DEVICE_BULK_ACTIONS[id as DeviceBulkActionId];
  if (!limits.matching) throw invalidListQuery(`Bulk action ${id} takes selected rows only, not all matching`, path);
  return { id: id as DeviceBulkActionId, limits };
}

// ---------------------------------------------------------------------------
// Statements

/** One row per matching row of the requested classes: class, id, organization, site, status. */
function matchingRows(compiled: CompiledDeviceListQuery): SQL {
  const branches = compiled.classes.map((cls) => {
    if (cls === 'agent') {
      return sql`SELECT 'agent'::text AS cls, ${devices.id} AS id, ${devices.orgId} AS org_id, ${devices.siteId} AS site_id,
          ${devices.status}::text AS status FROM ${devices} WHERE ${compiled.where.agent}`;
    }
    const table = cls === 'network' ? discoveredAssets : manualAssets;
    // A network asset's status is derived at read time and a manual asset's is
    // always unknown: neither is an agent status an action can skip on.
    return sql`SELECT ${cls}::text AS cls, ${table.id} AS id, ${table.orgId} AS org_id, ${table.siteId} AS site_id,
        NULL::text AS status FROM ${table} WHERE ${compiled.where[cls]}`;
  });
  return sql.join(branches, sql` UNION ALL `);
}

const textList = (values: readonly string[]): SQL => sql.join(values.map((value) => sql`${value}`), sql`, `);

/** The skip reason of a `matching` row for one action, NULL when eligible. */
function skipReason(limits: DeviceBulkActionLimits, excluded: readonly string[]): SQL {
  const arms: SQL[] = [];
  if (excluded.length > 0) {
    arms.push(sql`WHEN (matching.cls || ':' || matching.id::text) IN (${textList(excluded)}) THEN 'excluded'`);
  }
  const classMiss = limits.classes.includes('agent') ? 'notAgent' : 'notManual';
  arms.push(sql`WHEN matching.cls NOT IN (${textList(limits.classes)}) THEN ${classMiss}::text`);
  if (limits.excludeStatuses.length > 0) {
    arms.push(sql`WHEN matching.status IN (${textList(limits.excludeStatuses)})
      THEN CASE WHEN matching.status = 'decommissioned' THEN 'decommissioned' ELSE 'status' END`);
  }
  return sql`(CASE ${sql.join(arms, sql` `)} END)`;
}

/**
 * Resolution in one statement: one row per skip reason (NULL: eligible) with
 * its count and, for the eligible rows, how many organizations they span;
 * then at most `maxTargets + 1` eligible ids with their sites.
 */
export function resolutionStatement(compiled: CompiledDeviceListQuery, limits: DeviceBulkActionLimits, excluded: readonly string[]): SQL {
  return sql`
    WITH matching AS (${matchingRows(compiled)}),
    classified AS (
      SELECT matching.id, matching.org_id, matching.site_id, ${skipReason(limits, excluded)} AS skip FROM matching
    )
    SELECT 'count'::text AS kind, classified.skip AS skip, count(*)::int AS n,
           count(DISTINCT classified.org_id)::int AS orgs, NULL::uuid AS id, NULL::uuid AS site_id
      FROM classified GROUP BY classified.skip
    UNION ALL
    (SELECT 'id'::text, NULL::text, NULL::int, NULL::int, classified.id, classified.site_id
       FROM classified WHERE classified.skip IS NULL
      ORDER BY classified.id
      LIMIT ${limits.maxTargets + 1})`;
}

/** Preflight in one statement: each action's eligible count and the organizations it spans. */
export function preflightStatement(
  compiled: CompiledDeviceListQuery,
  actions: ReadonlyArray<{ limits: DeviceBulkActionLimits }>,
  excluded: readonly string[],
): SQL {
  const columns = actions.map(({ limits }, i) => {
    const eligible = sql`${skipReason(limits, excluded)} IS NULL`;
    return sql`count(*) FILTER (WHERE ${eligible})::int AS ${sql.raw(`eligible_${i}`)},
      count(DISTINCT matching.org_id) FILTER (WHERE ${eligible})::int AS ${sql.raw(`orgs_${i}`)}`;
  });
  return sql`WITH matching AS (${matchingRows(compiled)}) SELECT ${sql.join(columns, sql`, `)} FROM matching`;
}

function verdict(limits: DeviceBulkActionLimits, eligible: number, orgs: number): MatchingCount {
  const blockReason: BlockReason | null = limits.sameOrg && orgs > 1
    ? 'mixedOrg'
    : eligible < limits.minTargets ? 'belowMin' : null;
  return { eligible, overCap: eligible > limits.maxTargets, blockReason };
}

// ---------------------------------------------------------------------------
// Entry points

export interface TargetsRequest {
  query: DeviceListQueryInput;
  /** Row ids (`class:id`) the user unticked. */
  excluded: readonly string[];
}

const normalizeExcluded = (excluded: readonly string[]): string[] => [...new Set(excluded.map((rowId) => rowId.toLowerCase()))];

export async function preflightMatchingTargets(
  auth: DeviceListAuth,
  permissions: DeviceListPermissions,
  request: TargetsRequest & { actions: readonly string[] },
  clock: () => number = Date.now,
): Promise<{ counts: Record<string, MatchingCount> }> {
  const deadline = clock() + DEVICE_LIST_REQUEST_DEADLINE_MS;
  const actions = [...new Set(request.actions)].map((id, i) => matchingAction(id, ['actions', i]));
  const compiled = compileDeviceListQuery(auth, permissions, request.query);
  await assertCompiledGroupsReadable(compiled, auth, permissions, deadline, clock);
  const excluded = normalizeExcluded(request.excluded);
  const [row] = await boundedRead(deadline, clock, (tx) =>
    tx.execute<Record<string, unknown>>(preflightStatement(compiled, actions, excluded)));
  const counts: Record<string, MatchingCount> = {};
  actions.forEach(({ id, limits }, i) => {
    counts[id] = verdict(limits, Number(row?.[`eligible_${i}`] ?? 0), Number(row?.[`orgs_${i}`] ?? 0));
  });
  return { counts };
}

export async function resolveMatchingTargets(
  auth: DeviceListAuth,
  permissions: DeviceListPermissions,
  request: TargetsRequest & { action: string },
  clock: () => number = Date.now,
): Promise<MatchingResolution> {
  const deadline = clock() + DEVICE_LIST_REQUEST_DEADLINE_MS;
  const { id: actionId, limits } = matchingAction(request.action, ['action']);
  const compiled = compileDeviceListQuery(auth, permissions, request.query);
  await assertCompiledGroupsReadable(compiled, auth, permissions, deadline, clock);
  const deviceReportedFields = await readDeviceReportedFields(
    auth, permissions, request.query, compiled.projections.deviceReportedFields, deadline, clock,
  );

  const statement = resolutionStatement(compiled, limits, normalizeExcluded(request.excluded));
  const rows = await boundedRead(deadline, clock, (tx) => tx.execute<{
    kind: 'count' | 'id'; skip: SkipReason | null; n: unknown; orgs: unknown; id: string | null; site_id: string | null;
  }>(statement));

  const skipped: Partial<Record<SkipReason, number>> = {};
  let eligibleCount = 0;
  let eligibleOrgs = 0;
  const ids: Array<{ id: string; siteId: string }> = [];
  for (const row of rows) {
    if (row.kind === 'id') {
      ids.push({ id: String(row.id), siteId: String(row.site_id) });
    } else if (row.skip === null) {
      eligibleCount = Number(row.n);
      eligibleOrgs = Number(row.orgs);
    } else {
      skipped[row.skip] = Number(row.n);
    }
  }

  const { overCap, blockReason } = verdict(limits, eligibleCount, eligibleOrgs);
  const returned = overCap || blockReason !== null ? [] : ids;
  return {
    eligibleIds: returned.map((entry) => entry.id),
    eligibleCount,
    maxTargets: limits.maxTargets,
    overCap,
    blockReason,
    skipped,
    ...(actionId === 'move-site' ? { moveFacts: returned } : {}),
    deviceReportedFields,
  };
}

// ---------------------------------------------------------------------------
// Device-reported fields

interface RuleWalk {
  fields: string[];
  groupIds: string[];
  /** The rules are not a shape the walk can read. */
  unreadable: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** At most this many nodes of one stored rule are read; a larger rule is unreadable here. */
const MAX_RULE_NODES = 1000;

/** The fields and referenced group ids of a filter or a stored rule, walked without recursion. */
function walkRules(rules: unknown): RuleWalk {
  const fields = new Set<string>();
  const groupIds = new Set<string>();
  const stack: unknown[] = [rules];
  let seen = 0;
  while (stack.length > 0) {
    const node = stack.pop();
    if (++seen > MAX_RULE_NODES || !isRecord(node)) return { fields: [], groupIds: [], unreadable: true };
    if (Array.isArray(node.conditions)) {
      stack.push(...node.conditions);
      continue;
    }
    if (typeof node.field !== 'string') return { fields: [], groupIds: [], unreadable: true };
    fields.add(node.field);
    if (node.field === 'groupId') {
      for (const value of Array.isArray(node.value) ? node.value : [node.value]) {
        if (typeof value === 'string') groupIds.add(value.toLowerCase());
      }
    }
  }
  return { fields: [...fields], groupIds: [...groupIds], unreadable: false };
}

/**
 * The device-reported fields that chose the matching set. One batched group
 * read per level of references, each under the request's bounded budget, at
 * most `MAX_JUDGED_GROUPS` groups in all (more is `group:hidden`).
 */
async function readDeviceReportedFields(
  auth: DeviceListAuth,
  permissions: DeviceListPermissions,
  query: DeviceListQueryInput,
  /** The included projections' filter fields whose values devices report. */
  projectionReported: ReadonlySet<string>,
  deadline: number,
  clock: () => number,
): Promise<string[]> {
  const reported = new Set<string>();
  const addRefused = (fields: readonly string[]) => {
    for (const field of fields) if (isExecutionRefusedFilterField(field)) reported.add(field);
  };
  if (query.filter) {
    const { fields } = walkRules(query.filter);
    addRefused(fields);
    // Only the request's own filter can name a projection field: stored group
    // rules are checked against the catalog, which has none.
    for (const field of fields) if (projectionReported.has(field)) reported.add(field);
  }
  if (query.search) addRefused(LIST_SEARCH_FIELDS);

  let hidden = false;
  const visited = new Set<string>();
  let frontier = requestedGroupIds(query.scope.groupIds, query.filter);
  while (frontier.length > 0) {
    if (visited.size + frontier.length > MAX_JUDGED_GROUPS) {
      hidden = true;
      break;
    }
    frontier.forEach((id) => visited.add(id));
    const ids = frontier;
    const rows = await boundedRead(deadline, clock, (tx) => tx
      .select({
        id: deviceGroups.id,
        orgId: deviceGroups.orgId,
        partnerId: deviceGroups.partnerId,
        siteId: deviceGroups.siteId,
        type: deviceGroups.type,
        filterConditions: deviceGroups.filterConditions,
        filterFieldsUsed: deviceGroups.filterFieldsUsed,
      })
      .from(deviceGroups)
      .where(inArray(deviceGroups.id, ids)));
    const byId = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
    const next = new Set<string>();
    for (const id of ids) {
      const group = byId.get(id);
      // Not visible, not readable through the group routes (organization,
      // partner and site axes, as `assertReadableGroups`), or a partner rule an
      // organization session sees redacted.
      if (
        !group
        || !(await canListGroupMembers(group, auth))
        || !groupSiteAllowed(group, permissions)
        || (group.orgId === null && auth.scope !== 'partner' && auth.scope !== 'system')
      ) {
        hidden = true;
        continue;
      }
      if (group.type !== 'dynamic') continue;
      const walk = walkRules(group.filterConditions);
      if (walk.unreadable) {
        hidden = true;
        continue;
      }
      addRefused([...(group.filterFieldsUsed ?? []), ...walk.fields]);
      for (const ref of walk.groupIds) if (!visited.has(ref)) next.add(ref);
    }
    frontier = [...next];
  }
  if (hidden) reported.add(GROUP_HIDDEN);
  return [...reported].sort();
}

/** A list row id: `class:id` (the route validates `excluded` with it). */
export const ROW_ID_PATTERN = /^(agent|network|manual):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
