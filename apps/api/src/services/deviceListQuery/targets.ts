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
 *   - `decommissioned` / `status`: its status is one the action skips, or the
 *     action needs a device in maintenance and it is not;
 *   - `admissionState`: a group decision (`group-admit`, `group-dismiss`) does
 *     not apply to its state in the group's review list;
 *   - `noApprovedPatches`: a patch install would take nothing on the device
 *     (`bulkInstallableDeviceSql`, the install's own rule);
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
 * A group decision names its group only through the query's `admission`
 * projection (a 400 without one), so it is resolved against the review list the
 * caller may read and nothing else. Its resolution also returns the group
 * revision the set was read at, which the decision sends back, and the resolved
 * devices with what a person checks before deciding (`reviewDevices`):
 * the decision is made on those devices, not on whatever is proposed later.
 *
 * `deviceReportedFields` names the fields devices report about themselves
 * (`isExecutionRefusedFilterField`, and a projection's filter fields declared
 * `deviceReported`) that chose the set: from the filter, from the search, and
 * from the stored rules of every dynamic group the request names, following
 * the groups those rules reference. A set chosen by its review state is chosen
 * by the reviewed group's rule, so that group's fields are named.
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
  LOCK_MIN_AGENT_VERSION_PARTS,
  LOCK_SUPPORTED_OS,
  type DeviceBulkActionId,
  type DeviceBulkActionLimits,
  type DeviceListQueryInput,
  type DeviceListReviewTarget,
  type GroupAdmissionState,
  type LockSkipReason,
} from '@breeze/shared';
import { deviceGroups, devices, discoveredAssets, manualAssets, organizations, sites } from '../../db/schema';
import { canListGroupMembers } from '../deviceGroupReadAccess';
import { bulkInstallableDeviceSql } from '../patchBulkInstall';
import { groupSiteAllowed } from '../groupSiteAccess';
import { MAX_JUDGED_GROUPS } from '../deviceGroupTargetJudge';
import { deviceInMaintenanceSql } from '../deviceMaintenanceStatus';
import { isExecutionRefusedFilterField } from '../filterEngine';
import { invalidListQuery } from './errors';
import { requestedGroupIds } from './groups';
import type { DeviceListReview } from './projections';
import {
  boundedRead,
  DEVICE_LIST_REQUEST_DEADLINE_MS,
  prepareDeviceListQuery,
  type CompiledDeviceListQuery,
} from './run';
import type { DeviceListAuth, DeviceListPermissions } from './scope';

export type BlockReason = 'mixedOrg' | 'belowMin';
export type SkipReason =
  | 'excluded' | 'notAgent' | 'notManual' | 'decommissioned' | 'status' | 'admissionState'
  | LockSkipReason
  | 'noApprovedPatches';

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
  /** A group decision only: the group's revision the set was resolved at. Absent when the caller has no review list for the group. */
  groupRevision?: number;
  /** A group decision only: the devices of `eligibleIds`, by organization and name. */
  reviewDevices?: DeviceListReviewTarget[];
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

/**
 * The review list the query's `admission` projection names, when one of
 * `actions` is a group decision; the 400 when there is none.
 */
function reviewFor(
  compiled: CompiledDeviceListQuery,
  actions: ReadonlyArray<{ id: DeviceBulkActionId; limits: DeviceBulkActionLimits }>,
): DeviceListReview | null {
  const decision = actions.find(({ limits }) => limits.admissionStates);
  if (!decision) return null;
  const { review } = compiled.projections;
  if (!review) throw invalidListQuery(`Bulk action ${decision.id} needs the admission projection, which names the device group`, ['query', 'include']);
  return review;
}

// ---------------------------------------------------------------------------
// Statements

/**
 * One row per matching row of the requested classes: class, id, organization,
 * site, status, whether it is in maintenance, and with `review` the row's state in that review list.
 */
function matchingRows(compiled: CompiledDeviceListQuery, review: DeviceListReview | null): SQL {
  const state = (value: SQL): SQL => (review ? sql`, ${value} AS admission_state` : sql``);
  const branches = compiled.classes.map((cls) => {
    if (cls === 'agent') {
      return sql`SELECT 'agent'::text AS cls, ${devices.id} AS id, ${devices.orgId} AS org_id, ${devices.siteId} AS site_id,
          ${devices.status}::text AS status, ${deviceInMaintenanceSql()} AS in_maintenance, ${devices.osType}::text AS os_type, ${devices.agentVersion}::text AS agent_version${state(review?.state ?? sql`NULL::text`)} FROM ${devices} WHERE ${compiled.where.agent}`;
    }
    const table = cls === 'network' ? discoveredAssets : manualAssets;
    // A network asset's status is derived at read time and a manual asset's is
    // always unknown: neither is an agent status an action can skip on.
    return sql`SELECT ${cls}::text AS cls, ${table.id} AS id, ${table.orgId} AS org_id, ${table.siteId} AS site_id,
        NULL::text AS status, false AS in_maintenance, NULL::text AS os_type, NULL::text AS agent_version${state(sql`NULL::text`)} FROM ${table} WHERE ${compiled.where[cls]}`;
  });
  return sql.join(branches, sql` UNION ALL `);
}

/** A row's review state is looked up once, however many arms of the classification read it. */
const onceRead = (review: DeviceListReview | null): SQL => (review ? sql`MATERIALIZED ` : sql``);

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
  if (limits.inMaintenance) arms.push(sql`WHEN NOT matching.in_maintenance THEN 'status'`);
  if (limits.admissionStates) {
    arms.push(sql`WHEN matching.admission_state IS NULL OR matching.admission_state NOT IN (${textList(limits.admissionStates)}) THEN 'admissionState'`);
  }
  if (limits.lockable) arms.push(...lockArms());
  // #14586: the install's own rule, so the count names the devices it queues.
  if (limits.patchInstallable) {
    arms.push(sql`WHEN NOT ${bulkInstallableDeviceSql({ id: sql`matching.id`, orgId: sql`matching.org_id`, status: sql`matching.status` })} THEN 'noApprovedPatches'`);
  }
  return sql`(CASE ${sql.join(arms, sql` `)} END)`;
}

/**
 * Lock (#14375): the shared rule of `lockSkipReason` (@breeze/shared
 * utils/deviceLock.ts) in SQL, so "all matching" counts and caps only devices
 * Lock can run on. The OS first (macOS named, anything else "this device"),
 * then the agent version, failing closed like `agentSupportsLock`: the trimmed
 * version must be semverCompare's MAJOR.MINOR.PATCH[-suffix] of ASCII digits,
 * the suffix ignored, at or above LOCK_MIN_AGENT_VERSION.
 */
function lockArms(): SQL[] {
  // Integers from code, never input, inlined so the array has one type.
  const [major, minor, patch] = LOCK_MIN_AGENT_VERSION_PARTS.map((n) => Math.trunc(n));
  // JavaScript's trim() strips this whitespace (and rarer Unicode spaces).
  const version = sql`btrim(matching.agent_version, ' ' || chr(9) || chr(10) || chr(11) || chr(12) || chr(13))`;
  return [
    sql`WHEN matching.os_type IS NULL OR matching.os_type NOT IN (${textList(LOCK_SUPPORTED_OS)})
      THEN CASE WHEN matching.os_type = 'macos' THEN 'lockMacos' ELSE 'lockOsNotSupported' END`,
    sql`WHEN matching.agent_version IS NULL
      OR ${version} !~ '^[0-9]+[.][0-9]+[.][0-9]+(-[A-Za-z0-9_.]+)?$'
      OR (regexp_match(${version}, '^([0-9]+)[.]([0-9]+)[.]([0-9]+)'))::numeric[]
         < ARRAY[${sql.raw(`${major}, ${minor}, ${patch}`)}]::numeric[]
      THEN 'lockAgentUpgrade'`,
  ];
}

/**
 * Resolution in one statement: one row per skip reason (NULL: eligible) with
 * its count and, for the eligible rows, how many organizations they span;
 * then at most `maxTargets + 1` eligible ids with their sites. A group decision
 * (`review`) also reads each eligible device as the confirmation lists it, in
 * the same statement, so the devices listed are exactly the ids returned, with
 * the organization and site the scope matched them in.
 */
export function resolutionStatement(
  compiled: CompiledDeviceListQuery,
  limits: DeviceBulkActionLimits,
  excluded: readonly string[],
  review: DeviceListReview | null = null,
): SQL {
  return sql`
    WITH matching AS ${onceRead(review)}(${matchingRows(compiled, review)}),
    classified AS (
      SELECT matching.id, matching.org_id, matching.site_id, ${review ? sql`matching.admission_state` : sql`NULL::text`} AS state, ${skipReason(limits, excluded)} AS skip FROM matching
    )
    SELECT 'count'::text AS kind, classified.skip AS skip, count(*)::int AS n,
           count(DISTINCT classified.org_id)::int AS orgs, NULL::uuid AS id, NULL::uuid AS site_id, NULL::text AS state${review ? sql`,
           NULL::text AS name, NULL::text AS org_name, NULL::text AS site_name, NULL::text AS enrolled_at` : sql``}
      FROM classified GROUP BY classified.skip
    UNION ALL
    (SELECT 'id'::text, NULL::text, NULL::int, NULL::int, classified.id, classified.site_id, classified.state${review ? reviewDeviceColumns : sql``}
       FROM classified${review ? reviewDeviceJoins : sql``} WHERE classified.skip IS NULL
      ORDER BY classified.id
      LIMIT ${limits.maxTargets + 1})`;
}

/**
 * What the confirmation of a group decision shows of a device: its name, and
 * what a person checks a proposal by (organization, site and enrollment time,
 * which the device does not report). `enrolled_at` is stored in UTC.
 */
const reviewDeviceColumns = sql`,
           coalesce(nullif(btrim(review_device.display_name), ''), review_device.hostname)::text AS name,
           review_org.name::text AS org_name, review_site.name::text AS site_name,
           to_char(review_device.enrolled_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS enrolled_at`;
const reviewDeviceJoins = sql`
       JOIN ${devices} review_device ON review_device.id = classified.id
       LEFT JOIN ${organizations} review_org ON review_org.id = classified.org_id
       LEFT JOIN ${sites} review_site ON review_site.id = classified.site_id`;

/** Preflight in one statement: each action's eligible count and the organizations it spans. */
export function preflightStatement(
  compiled: CompiledDeviceListQuery,
  actions: ReadonlyArray<{ limits: DeviceBulkActionLimits }>,
  excluded: readonly string[],
  review: DeviceListReview | null = null,
): SQL {
  const columns = actions.map(({ limits }, i) => {
    const eligible = sql`${skipReason(limits, excluded)} IS NULL`;
    return sql`count(*) FILTER (WHERE ${eligible})::int AS ${sql.raw(`eligible_${i}`)},
      count(DISTINCT matching.org_id) FILTER (WHERE ${eligible})::int AS ${sql.raw(`orgs_${i}`)}`;
  });
  return sql`WITH matching AS ${onceRead(review)}(${matchingRows(compiled, review)}) SELECT ${sql.join(columns, sql`, `)} FROM matching`;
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
  const compiled = await prepareDeviceListQuery(auth, permissions, request.query, deadline, clock);
  const review = reviewFor(compiled, actions);
  const excluded = normalizeExcluded(request.excluded);
  const [row] = await boundedRead(deadline, clock, (tx) =>
    tx.execute<Record<string, unknown>>(preflightStatement(compiled, actions, excluded, review)));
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
  const compiled = await prepareDeviceListQuery(auth, permissions, request.query, deadline, clock);
  const review = reviewFor(compiled, [{ id: actionId, limits }]);
  const deviceReportedFields = await readDeviceReportedFields(
    auth, permissions, request.query, compiled.projections, review !== null, deadline, clock,
  );

  const statement = resolutionStatement(compiled, limits, normalizeExcluded(request.excluded), review);
  const rows = await boundedRead(deadline, clock, (tx) => tx.execute<{
    kind: 'count' | 'id'; skip: SkipReason | null; n: unknown; orgs: unknown; id: string | null; site_id: string | null; state: GroupAdmissionState | null;
    name?: string | null; org_name?: string | null; site_name?: string | null; enrolled_at?: string | null;
  }>(statement));

  const skipped: Partial<Record<SkipReason, number>> = {};
  let eligibleCount = 0;
  let eligibleOrgs = 0;
  const ids: Array<{ id: string; siteId: string }> = [];
  const reviewDevices: DeviceListReviewTarget[] = [];
  for (const row of rows) {
    if (row.kind === 'id') {
      ids.push({ id: String(row.id), siteId: String(row.site_id) });
      if (review) {
        reviewDevices.push({
          id: String(row.id),
          name: row.name ?? '',
          orgName: row.org_name ?? '',
          siteName: row.site_name ?? null,
          enrolledAt: row.enrolled_at ?? null,
          state: row.state!,
        });
      }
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
    ...(review ? { reviewDevices: returned.length === 0 ? [] : reviewDevices.sort(byOrgThenName) } : {}),
    ...(review && review.revision !== null ? { groupRevision: review.revision } : {}),
  };
}

/** The confirmation's order: by organization, then name. */
const byOrgThenName = (a: DeviceListReviewTarget, b: DeviceListReviewTarget): number =>
  a.orgName.localeCompare(b.orgName) || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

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
  projections: Pick<CompiledDeviceListQuery['projections'], 'deviceReportedFields' | 'review'>,
  /** The action takes devices by their review state. */
  byReviewState: boolean,
  deadline: number,
  clock: () => number,
): Promise<string[]> {
  const reported = new Set<string>();
  const addRefused = (fields: readonly string[]) => {
    for (const field of fields) if (isExecutionRefusedFilterField(field)) reported.add(field);
  };
  const { review } = projections;
  let reviewed = byReviewState;
  if (query.filter) {
    const { fields } = walkRules(query.filter);
    if (review && fields.includes(review.field)) reviewed = true;
    addRefused(fields);
    // Only the request's own filter can name a projection field: stored group
    // rules are checked against the catalog, which has none.
    for (const field of fields) if (projections.deviceReportedFields.has(field)) reported.add(field);
  }
  if (query.search) addRefused(LIST_SEARCH_FIELDS);

  let hidden = false;
  const visited = new Set<string>();
  let frontier = requestedGroupIds(query.scope.groupIds, query.filter);
  // Only a group the caller reviews: one it does not chose nothing, and says nothing.
  const reviewGroupId = reviewed ? review?.groupId?.toLowerCase() : undefined;
  if (reviewGroupId && !frontier.includes(reviewGroupId)) frontier.push(reviewGroupId);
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
