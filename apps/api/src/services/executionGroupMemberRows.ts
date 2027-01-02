/**
 * The row reads behind the shared execution member reader
 * (`executionGroupMembers.ts`): stored memberships, admitted rows and group
 * revisions. Only that reader calls these; every other execution path asks
 * the reader, which judges the groups before it reads their members.
 *
 * Every read runs in the ambient DB access context (or the executor given),
 * as the caller's own membership read did.
 */
import { and, eq, exists, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { deviceGroupAdmissions, deviceGroupMemberships, deviceGroups, devices, organizations } from '../db/schema';
import type { DbExecutor } from './monitors/monitorCompiler';
import { notHoldingOrgCondition } from './unassignedPool/selectorPredicate';

/** One device's row in one group, with the group's `filter_revision` when the group is visible here. */
export interface DeviceGroupRow { deviceId: string; groupId: string; revision: number | null }

/** One member of one group. */
export interface GroupMemberRow { groupId: string; deviceId: string }

/** Which table a row of {@link readStoredAndAdmittedDeviceGroupRows} came from. */
type RowSource = 'stored' | 'admitted';

function storedDeviceGroupRowsQuery(executor: DbExecutor, deviceIds: readonly string[], groupIds: readonly string[] | undefined) {
  return executor
    .select({
      deviceId: deviceGroupMemberships.deviceId,
      groupId: deviceGroupMemberships.groupId,
      revision: deviceGroups.filterRevision,
      source: sql<RowSource>`'stored'`.as('source'),
    })
    .from(deviceGroupMemberships)
    .leftJoin(deviceGroups, eq(deviceGroups.id, deviceGroupMemberships.groupId))
    .where(and(
      inArray(deviceGroupMemberships.deviceId, [...deviceIds]),
      groupIds ? inArray(deviceGroupMemberships.groupId, [...groupIds]) : undefined,
    ));
}

const withoutSource = (rows: Array<DeviceGroupRow & { source: RowSource }>): DeviceGroupRow[] =>
  rows.map(({ deviceId, groupId, revision }) => ({ deviceId, groupId, revision }));

/**
 * The stored `device_group_memberships` rows of `deviceIds`, optionally only
 * in `groupIds`. A row whose group this context cannot see is still returned
 * (revision null): the membership exists, and the judge refuses that group.
 */
export async function readStoredDeviceGroupRows(
  deviceIds: readonly string[],
  options: { groupIds?: readonly string[]; executor?: DbExecutor } = {},
): Promise<DeviceGroupRow[]> {
  if (deviceIds.length === 0 || options.groupIds?.length === 0) return [];
  return withoutSource(await storedDeviceGroupRowsQuery(options.executor ?? db, deviceIds, options.groupIds));
}

/**
 * The stored `device_group_memberships` rows of `deviceIds`, without revisions:
 * for a caller that only needs which groups each device is stored in.
 */
export async function readStoredGroupIds(
  deviceIds: readonly string[],
  executor: DbExecutor = db,
): Promise<Array<{ deviceId: string; groupId: string }>> {
  if (deviceIds.length === 0) return [];
  return executor
    .select({ deviceId: deviceGroupMemberships.deviceId, groupId: deviceGroupMemberships.groupId })
    .from(deviceGroupMemberships)
    .where(inArray(deviceGroupMemberships.deviceId, [...deviceIds]));
}

/**
 * Where an `admitted` row counts: the device is not decommissioned, is in the
 * group's site when the group is site-bound, and is in the group's
 * organization (an org group) or in an organization of the group's partner (a
 * partner group) other than its holding organization (a parked device is not
 * managed yet).
 */
function admissionInEffect(): SQL {
  return and(
    eq(deviceGroupAdmissions.state, 'admitted'),
    ne(devices.status, 'decommissioned'),
    notHoldingOrgCondition(),
    or(isNull(deviceGroups.siteId), eq(deviceGroups.siteId, devices.siteId)),
    or(
      eq(deviceGroups.orgId, devices.orgId),
      and(isNull(deviceGroups.orgId), eq(deviceGroups.partnerId, organizations.partnerId)),
    ),
  )!;
}

function admittedDeviceGroupRowsQuery(executor: DbExecutor, deviceIds: readonly string[], groupIds: readonly string[] | undefined) {
  return executor
    .select({
      deviceId: deviceGroupAdmissions.deviceId,
      groupId: deviceGroupAdmissions.groupId,
      revision: deviceGroups.filterRevision,
      source: sql<RowSource>`'admitted'`.as('source'),
    })
    .from(deviceGroupAdmissions)
    .innerJoin(devices, and(eq(devices.id, deviceGroupAdmissions.deviceId), eq(devices.orgId, deviceGroupAdmissions.orgId)))
    .innerJoin(deviceGroups, eq(deviceGroups.id, deviceGroupAdmissions.groupId))
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(and(
      inArray(deviceGroupAdmissions.deviceId, [...deviceIds]),
      groupIds ? inArray(deviceGroupAdmissions.groupId, [...groupIds]) : undefined,
      admissionInEffect(),
    ));
}

/** The admitted rows of `deviceIds` that are in effect, optionally only in `groupIds`. */
export async function readAdmittedDeviceGroupRows(
  deviceIds: readonly string[],
  options: { groupIds?: readonly string[]; executor?: DbExecutor } = {},
): Promise<DeviceGroupRow[]> {
  if (deviceIds.length === 0 || options.groupIds?.length === 0) return [];
  return withoutSource(await admittedDeviceGroupRowsQuery(options.executor ?? db, deviceIds, options.groupIds));
}

/**
 * {@link readStoredDeviceGroupRows} and {@link readAdmittedDeviceGroupRows} in
 * one statement, so both come from one snapshot and a device's read (the
 * agent heartbeat's policy resolution among them) costs one round trip.
 */
export async function readStoredAndAdmittedDeviceGroupRows(
  deviceIds: readonly string[],
  options: { groupIds?: readonly string[]; executor?: DbExecutor } = {},
): Promise<{ stored: DeviceGroupRow[]; admitted: DeviceGroupRow[] }> {
  if (deviceIds.length === 0 || options.groupIds?.length === 0) return { stored: [], admitted: [] };
  const executor = options.executor ?? db;
  const rows = await storedDeviceGroupRowsQuery(executor, deviceIds, options.groupIds)
    .unionAll(admittedDeviceGroupRowsQuery(executor, deviceIds, options.groupIds));
  return {
    stored: withoutSource(rows.filter((row) => row.source === 'stored')),
    admitted: withoutSource(rows.filter((row) => row.source === 'admitted')),
  };
}

/** Devices in `siteIds` only, when given. */
function inSites(deviceId: typeof devices.id | typeof deviceGroupMemberships.deviceId, siteIds: readonly string[] | null | undefined) {
  if (!siteIds) return undefined;
  if (siteIds.length === 0) return sql`false`;
  return inArray(
    deviceId,
    db.select({ id: devices.id }).from(devices).where(inArray(devices.siteId, [...siteIds])),
  );
}

/** The stored members of `groupIds`, as `device_group_memberships` holds them. */
export async function readGroupMemberRows(
  groupIds: readonly string[],
  options: { siteIds?: readonly string[] | null; deviceIds?: readonly string[] } = {},
): Promise<GroupMemberRow[]> {
  if (groupIds.length === 0 || options.deviceIds?.length === 0) return [];
  return db
    .select({ groupId: deviceGroupMemberships.groupId, deviceId: deviceGroupMemberships.deviceId })
    .from(deviceGroupMemberships)
    .where(and(
      inArray(deviceGroupMemberships.groupId, [...groupIds]),
      inSites(deviceGroupMemberships.deviceId, options.siteIds),
      options.deviceIds ? sql`${deviceGroupMemberships.deviceId} = ANY(${uuidArray(options.deviceIds)})` : undefined,
    ));
}

/** One array parameter, however many ids: a filter can name a whole fleet. */
function uuidArray(ids: readonly string[]): SQL {
  return sql`${sql.param([...ids])}::uuid[]`;
}

/** The admitted members of `groupIds` that are in effect. */
export async function readAdmittedMemberRows(
  groupIds: readonly string[],
  options: { siteIds?: readonly string[] | null; deviceIds?: readonly string[] } = {},
): Promise<GroupMemberRow[]> {
  if (groupIds.length === 0 || options.deviceIds?.length === 0) return [];
  return db
    .select({ groupId: deviceGroupAdmissions.groupId, deviceId: deviceGroupAdmissions.deviceId })
    .from(deviceGroupAdmissions)
    .innerJoin(devices, and(eq(devices.id, deviceGroupAdmissions.deviceId), eq(devices.orgId, deviceGroupAdmissions.orgId)))
    .innerJoin(deviceGroups, eq(deviceGroups.id, deviceGroupAdmissions.groupId))
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(and(
      inArray(deviceGroupAdmissions.groupId, [...groupIds]),
      admissionInEffect(),
      options.siteIds ? (options.siteIds.length === 0 ? sql`false` : inArray(devices.siteId, [...options.siteIds])) : undefined,
      options.deviceIds ? sql`${deviceGroupAdmissions.deviceId} = ANY(${uuidArray(options.deviceIds)})` : undefined,
    ));
}

/**
 * A predicate on `devices` (correlated: the surrounding statement selects from
 * `devices`): the device holds an `admitted` row in effect for `groupId`,
 * recorded in `orgId`. For a caller that compiles group membership into its
 * own device statement (the flows gate).
 */
export function admittedMembersPredicate(groupId: string, orgId: string): SQL {
  return exists(db
    .select({ one: sql`1` })
    .from(deviceGroupAdmissions)
    .innerJoin(deviceGroups, eq(deviceGroups.id, deviceGroupAdmissions.groupId))
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(and(
      eq(deviceGroupAdmissions.groupId, groupId),
      eq(deviceGroupAdmissions.deviceId, devices.id),
      eq(deviceGroupAdmissions.orgId, devices.orgId),
      eq(deviceGroupAdmissions.orgId, orgId),
      admissionInEffect(),
    )));
}

/**
 * A scalar on `devices` (correlated: the surrounding statement selects from
 * `devices`): the jsonb array of groups the device holds an `admitted` row in
 * effect for. For a caller that loads a device's groups in its own statement
 * (the device hierarchy the agent heartbeat loads).
 */
export function admittedGroupIdsOfDeviceAggregate(): SQL {
  return sql`coalesce((
    select jsonb_agg(${deviceGroupAdmissions.groupId})
    from ${deviceGroupAdmissions}
    inner join ${deviceGroups} on ${deviceGroups.id} = ${deviceGroupAdmissions.groupId}
    inner join ${organizations} on ${organizations.id} = ${devices.orgId}
    where ${deviceGroupAdmissions.deviceId} = ${devices.id}
      and ${deviceGroupAdmissions.orgId} = ${devices.orgId}
      and ${admissionInEffect()}
  ), '[]'::jsonb)`;
}

/**
 * Per group, the stored members with no `admitted` row: the rule's proposals.
 *
 * Written as EXCEPT, not as NOT EXISTS: on a table with no statistics yet the
 * planner estimates a group's admissions at one row and plans NOT EXISTS as a
 * nested loop that re-reads every admission for every member (seconds at
 * 10,000 members). A set operation is hashed or sorted, never a nested loop,
 * so its cost stays linear whatever the statistics say. EXCEPT removes
 * duplicates, which changes no count: both tables are keyed on (group_id,
 * device_id) and neither column is nullable.
 */
export async function countNotAdmitted(groupIds: readonly string[]): Promise<Map<string, number>> {
  if (groupIds.length === 0) return new Map();
  const ids = uuidArray(groupIds);
  const rows = Array.from(await db.execute<{ group_id: string; n: number }>(sql`
    SELECT group_id, count(*)::int AS n FROM (
      SELECT group_id, device_id FROM device_group_memberships WHERE group_id = ANY(${ids})
      EXCEPT
      SELECT group_id, device_id FROM device_group_admissions WHERE group_id = ANY(${ids}) AND state = 'admitted'
    ) not_admitted
    GROUP BY group_id
  `));
  return new Map(rows.map((row) => [row.group_id.toLowerCase(), Number(row.n)]));
}

/** `filter_revision` of each of `groupIds` this context can see, by lower-case id. */
export async function readGroupRevisions(groupIds: readonly string[]): Promise<Map<string, number>> {
  if (groupIds.length === 0) return new Map();
  const rows = await db
    .select({ id: deviceGroups.id, revision: deviceGroups.filterRevision })
    .from(deviceGroups)
    .where(inArray(deviceGroups.id, [...groupIds]));
  return new Map(rows.map((row) => [row.id.toLowerCase(), row.revision]));
}

/** Per group (lower-case id), how many stored members it has, as the caller's context sees them. */
export async function countStoredMembers(groupIds: readonly string[]): Promise<Map<string, number>> {
  if (groupIds.length === 0) return new Map();
  const rows = await db
    .select({ groupId: deviceGroupMemberships.groupId, n: sql<number>`count(*)::int` })
    .from(deviceGroupMemberships)
    .where(inArray(deviceGroupMemberships.groupId, [...groupIds]))
    .groupBy(deviceGroupMemberships.groupId);
  return new Map(rows.map((row) => [row.groupId.toLowerCase(), Number(row.n)]));
}

/** Per group (lower-case id), how many admitted rows are in effect. */
export async function countAdmittedInEffect(groupIds: readonly string[]): Promise<Map<string, number>> {
  if (groupIds.length === 0) return new Map();
  const rows = await db
    .select({ groupId: deviceGroupAdmissions.groupId, n: sql<number>`count(*)::int` })
    .from(deviceGroupAdmissions)
    .innerJoin(devices, and(eq(devices.id, deviceGroupAdmissions.deviceId), eq(devices.orgId, deviceGroupAdmissions.orgId)))
    .innerJoin(deviceGroups, eq(deviceGroups.id, deviceGroupAdmissions.groupId))
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(and(inArray(deviceGroupAdmissions.groupId, [...groupIds]), admissionInEffect()))
    .groupBy(deviceGroupAdmissions.groupId);
  return new Map(rows.map((row) => [row.groupId.toLowerCase(), Number(row.n)]));
}
