/**
 * The shared member reader for execution paths (#13824, contract C5 in
 * docs/superpowers/plans/devices/2026-12-11-reviewed-group-membership-and-multiple-triggers.md).
 *
 * An execution path that resolves device groups into devices, or a device into
 * the groups whose assignments apply to it, asks here. The reader judges the
 * groups as execution targets (`executionTargetGating.ts`) and reads their
 * members in one call:
 *  - an ordinary group (one the judge accepts) runs on its stored members,
 *    `device_group_memberships`, as those paths read them before;
 *  - a reviewed group (refused only because a field the device reports decides
 *    who is in it) runs on the devices a person admitted, and only while
 *    {@link reviewedGroupsExecute} is on. While it is off such a group is
 *    refused exactly as before: same reason, same fields, same cause.
 *
 * While reviewed groups run, a group whose `filter_revision` changed between
 * the judgement and the member read (or that was deleted meanwhile) is judged
 * and read once more; if it changed again it is refused as `unavailable` for
 * this call. Only the requested groups' own revisions are compared, and only
 * once. While reviewed groups do not run, each group is judged once and read,
 * as the callers did before.
 *
 * Device scope returns two sets. A feature that grants a capability (runs
 * something, installs something, widens what a device may do) chooses by
 * `executionGroupIds`. A feature that restricts or protects keeps reading
 * `storedGroupIds`, so a device stays under a restrictive policy for every
 * group it is a stored member of, admitted or not.
 */
import {
  CHANGED_WHILE_READ_EXECUTION_GROUP_FIELD, createDeviceRowsBatch, createExecutionTargetScan, forgetScannedGroups, judgeExecutionTargetGroups,
} from './executionTargetGating';
import type { ExecutionGroupJudgement, ExecutionTargetScan, RefusedExecutionGroup } from './executionTargetGating';
import { sql, type SQL } from 'drizzle-orm';
import {
  admittedGroupIdsOfDeviceAggregate,
  admittedMembersPredicate,
  countAdmittedInEffect,
  countNotAdmitted,
  countStoredMembers,
  readAdmittedDeviceGroupRows,
  readAdmittedMemberRows,
  readStoredAndAdmittedDeviceGroupRows,
  readGroupMemberRows,
  readGroupRevisions,
  readStoredDeviceGroupRows,
  readStoredGroupIds,
  type DeviceGroupRow,
} from './executionGroupMemberRows';
import type { DbExecutor } from './monitors/monitorCompiler';

let reviewedGroupsExecuteOverride: boolean | null = null;

/**
 * Whether a reviewed group runs on its admitted devices: on since a person can
 * admit devices (`routes/groupsAdmissions.ts`). Tests compare with the answers
 * from before through {@link __setReviewedGroupsExecuteForTest}.
 */
export function reviewedGroupsExecute(): boolean {
  return reviewedGroupsExecuteOverride ?? true;
}

/** Test hook: turn reviewed groups on or off, `null` for the default. Throws outside a test run. */
export function __setReviewedGroupsExecuteForTest(value: boolean | null): void {
  if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
    throw new Error('__setReviewedGroupsExecuteForTest is for tests only');
  }
  reviewedGroupsExecuteOverride = value;
}

export interface ExecutionGroupMembers {
  groupId: string;
  /** `members`: stored memberships (an ordinary group). `admissions`: admitted devices (a reviewed group). */
  source: 'members' | 'admissions';
  deviceIds: string[];
  /** For a reviewed group, its stored members with no admitted row (proposals); 0 otherwise. */
  notAdmitted: number;
}

export interface ExecutionGroupReadResult {
  /** The groups that run, in request order. */
  groups: ExecutionGroupMembers[];
  /** The groups that do not, as `resolveExecutionSafeGroupIds` names them. */
  refusedGroups: RefusedExecutionGroup[];
}

export interface DeviceExecutionGroups {
  /** Every group the device is a stored member of (within the candidates, when given). For restrictive features. */
  storedGroupIds: string[];
  /** The groups whose assignments may grant the device a capability. For capability-granting features. */
  executionGroupIds: string[];
  /** The device's groups that do not run for it, as `resolveExecutionSafeGroupIds` names them. */
  refusedGroups: RefusedExecutionGroup[];
  /**
   * While reviewed groups run: the device's reviewed groups no person admitted
   * it to. Not refusals (nothing is audited): the device waits in the group's
   * review list. Empty while reviewed groups do not run (they are refusals).
   */
  notAdmittedGroupIds: string[];
}

/** How the judge checks a static group's members: the device's own rows, or the whole group (`executionTargetGating.ts`). */
export type DeviceGroupJudgeScope = 'device' | 'group';

const key = (id: string) => id.toLowerCase();
/** An id no device has. */
const NO_DEVICE_ID = '00000000-0000-0000-0000-000000000000';

/** A group whose rules changed while it was being read: refused for this call, and reported (never "not found"). */
function changedWhileRead(id: string): RefusedExecutionGroup {
  return { id, refusedFields: [CHANGED_WHILE_READ_EXECUTION_GROUP_FIELD], reason: 'unavailable', causeGroupId: id };
}

/** Groups (lower-case ids) judged at a revision other than the one `seen` read them at. */
function revisionDrift(judgement: ExecutionGroupJudgement, seen: ReadonlyMap<string, number | null>, ids: readonly string[]): string[] {
  return ids.filter((id) => {
    const judged = judgement.revisions.get(key(id));
    // Only the groups the read asked about. `null`: a row whose group this context
    // cannot see (the judge refuses that group itself). `undefined`: the group was
    // not found at the read (deleted meanwhile).
    if (!seen.has(key(id))) return false;
    const read = seen.get(key(id));
    return judged !== undefined && read !== null && judged !== read;
  });
}

/**
 * Judge `groupIds` for one call, re-judging once the groups `drifted` names.
 * Returns the final judgement and the groups that drifted twice.
 */
async function judgeWithRecheck(
  groupIds: string[],
  judge: () => Promise<ExecutionGroupJudgement>,
  read: (judgement: ExecutionGroupJudgement) => Promise<ReadonlyMap<string, number | null> | null>,
  scan: ExecutionTargetScan | undefined,
): Promise<{ judgement: ExecutionGroupJudgement; unstable: Set<string> }> {
  let judgement = await judge();
  const seen = await read(judgement);
  // No revisions read: no recheck (reviewed groups do not run).
  if (seen === null) return { judgement, unstable: new Set() };
  const drifted = revisionDrift(judgement, seen, groupIds);
  if (drifted.length === 0) return { judgement, unstable: new Set() };
  if (scan) forgetScannedGroups(scan, drifted);
  judgement = await judge();
  return { judgement, unstable: new Set(revisionDrift(judgement, (await read(judgement)) ?? new Map(), drifted).map(key)) };
}

/**
 * The devices each of `groupIds` runs on, for a caller that acts on whole
 * groups (group-scope judgement). `orgId` requires every requested group to
 * belong to that organization; `siteIds` keeps only devices in those sites
 * (null or absent: every site); `deviceIds` keeps only those devices, for a
 * caller that asks whether some devices are still targeted (the judgement is
 * still of the whole group); `scan` shares group reads, and whole-group
 * admitted rows, across the calls of one pass.
 */
export async function readExecutionGroupMembers(
  groupIds: string[],
  options: { orgId?: string; scan?: ExecutionTargetScan; siteIds?: string[] | null; deviceIds?: readonly string[] } = {},
): Promise<ExecutionGroupReadResult> {
  const requested = [...new Map(groupIds.map((id) => [key(id), id])).values()];
  if (requested.length === 0) return { groups: [], refusedGroups: [] };
  const { scan, siteIds, deviceIds } = options;
  const reviewedRun = reviewedGroupsExecute();

  let members = new Map<string, string[]>();
  let admitted = new Map<string, string[]>();
  const readMembers = async (judgement: ExecutionGroupJudgement) => {
    const ordinary = judgement.allowedGroupIds;
    const reviewed = reviewedRun ? judgement.reviewableGroupIds : [];
    members = groupBy(await readGroupMemberRows(ordinary, { siteIds, deviceIds }));
    admitted = await readAdmitted(reviewed, { siteIds, deviceIds }, scan);
    // Read after the members, so an unchanged revision means the members were read under the judged rules.
    if (!reviewedRun) return null;
    const asked = [...ordinary, ...reviewed];
    const revisions = await readGroupRevisions(asked);
    // Every group asked about has an entry; a missing revision (deleted) is `undefined`.
    return new Map(asked.map((id) => [key(id), revisions.get(key(id))] as const)) as Map<string, number | null>;
  };
  const { judgement, unstable } = await judgeWithRecheck(
    requested,
    () => judgeExecutionTargetGroups(requested, { members: { scope: 'group', ...(scan ? { scan } : {}) }, ...(options.orgId ? { orgId: options.orgId } : {}) }),
    readMembers,
    scan,
  );

  const notAdmitted = reviewedRun ? await countNotAdmitted(judgement.reviewableGroupIds.filter((id) => !unstable.has(key(id)))) : new Map<string, number>();
  const allowed = new Set(judgement.allowedGroupIds.map(key));
  const reviewed = new Set(reviewedRun ? judgement.reviewableGroupIds.map(key) : []);
  const groups: ExecutionGroupMembers[] = [];
  const refusedGroups: RefusedExecutionGroup[] = [];
  for (const id of requested) {
    const k = key(id);
    if (unstable.has(k)) refusedGroups.push(changedWhileRead(id));
    else if (allowed.has(k)) groups.push({ groupId: id, source: 'members', deviceIds: members.get(k) ?? [], notAdmitted: 0 });
    else if (reviewed.has(k)) groups.push({ groupId: id, source: 'admissions', deviceIds: admitted.get(k) ?? [], notAdmitted: notAdmitted.get(k) ?? 0 });
  }
  // The judge's own refusals keep its order (refusals first, groups not found last).
  for (const group of judgement.refusedGroups) {
    if (!reviewed.has(key(group.id)) && !unstable.has(key(group.id))) refusedGroups.push(group);
  }
  return { groups, refusedGroups };
}

/**
 * Where each requested group (lower-case id) takes its devices from, whatever
 * the switch: `members` (the judge accepts it), `admissions` (a person
 * reviews it: the judge refuses it only because a field the device reports
 * decides who is in it, and nothing in its reference graph is a hard
 * refusal), or `refused`. The review list, admission decisions and review
 * changes exist before and after the switch.
 */
export type GroupExecutionKind = 'members' | 'admissions' | 'refused';

/**
 * {@link groupExecutionKinds} with the judge's refusals, for a caller that
 * words them (a reviewed group is among them, as `refused_fields`).
 */
export async function judgeGroupExecution(
  groupIds: string[],
  options: { scan?: ExecutionTargetScan } = {},
): Promise<{ kinds: Map<string, GroupExecutionKind>; refusedGroups: RefusedExecutionGroup[] }> {
  const kinds = new Map<string, GroupExecutionKind>();
  if (groupIds.length === 0) return { kinds, refusedGroups: [] };
  const judgement = await judgeExecutionTargetGroups(groupIds, { members: { scope: 'group', ...(options.scan ? { scan: options.scan } : {}) } });
  for (const id of groupIds) kinds.set(key(id), 'refused');
  for (const id of judgement.allowedGroupIds) kinds.set(key(id), 'members');
  for (const id of judgement.reviewableGroupIds) kinds.set(key(id), 'admissions');
  return { kinds, refusedGroups: judgement.refusedGroups };
}

export async function groupExecutionKinds(groupIds: string[], options: { scan?: ExecutionTargetScan } = {}): Promise<Map<string, GroupExecutionKind>> {
  return (await judgeGroupExecution(groupIds, options)).kinds;
}

/** The requested groups (lower-case ids) a person reviews ({@link groupExecutionKinds} `admissions`). */
export async function reviewableGroupIds(groupIds: string[], options: { scan?: ExecutionTargetScan } = {}): Promise<Set<string>> {
  const kinds = await groupExecutionKinds(groupIds, options);
  return new Set([...kinds].filter(([, kind]) => kind === 'admissions').map(([id]) => id));
}

/**
 * Per group (lower-case id), its stored members and its admitted rows in
 * effect (managed, in the group's site and owner), as the caller's context
 * sees them. Counts only: what a group runs on also depends on its verdict.
 */
export async function groupRunCounts(groupIds: readonly string[]): Promise<{ members: Map<string, number>; admitted: Map<string, number> }> {
  return { members: await countStoredMembers(groupIds), admitted: await countAdmittedInEffect(groupIds) };
}

export interface ProtectiveGroupMembers {
  /** Each requested group's devices by lower-case group id, whatever its verdict. */
  members: Map<string, string[]>;
  /** The refusals an execution read would report, for the caller's audit; none unless `judge` was asked. */
  refusedGroups: RefusedExecutionGroup[];
}

/**
 * The devices each of `groupIds` covers for a protective feature (patch
 * scheduling) or a count of what an assignment reaches: every stored member,
 * whatever the group's verdict, as those callers read members before. While
 * reviewed groups run, a reviewed group also covers its admitted devices in
 * effect (an admitted device the rule no longer matches has no membership
 * row), and is no refusal. `judge` returns the refusals for an audit; while
 * reviewed groups run the groups are judged whatever `judge` says, to know
 * which of them are reviewed, and while they do not run with no `judge`
 * nothing is judged, as before.
 */
export async function readProtectiveGroupMembers(
  groupIds: string[],
  options: { judge: boolean; scan?: ExecutionTargetScan; onRead?: () => void },
): Promise<ProtectiveGroupMembers> {
  const requested = [...new Map(groupIds.map((id) => [key(id), id])).values()];
  if (requested.length === 0) return { members: new Map(), refusedGroups: [] };
  const reviewedRun = reviewedGroupsExecute();
  const judgement = options.judge || reviewedRun
    ? await judgeExecutionTargetGroups(requested, {
      members: { scope: 'group', ...(options.scan ? { scan: options.scan } : {}) },
      ...(options.onRead ? { onRead: options.onRead } : {}),
    })
    : null;
  const reviewed = reviewedRun && judgement ? judgement.reviewableGroupIds : [];
  const reviewedKeys = new Set(reviewed.map(key));
  const members = new Map(requested.map((id) => [key(id), [] as string[]]));
  options.onRead?.();
  for (const [groupKey, deviceIds] of groupBy(await readGroupMemberRows(requested))) members.get(groupKey)?.push(...deviceIds);
  if (reviewed.length > 0) {
    options.onRead?.();
    for (const [groupKey, deviceIds] of groupBy(await readAdmittedMemberRows(reviewed))) {
      const list = members.get(groupKey);
      if (list) list.push(...deviceIds.filter((id) => !list.includes(id)));
    }
  }
  const refusedGroups = options.judge && judgement
    ? judgement.refusedGroups.filter((group) => !reviewedKeys.has(key(group.id)))
    : [];
  return { members, refusedGroups };
}

/**
 * A predicate on `devices` for a caller that compiles membership into its own
 * device statement (the flows gate): the device is admitted, in effect, to the
 * reviewed group `groupId` of `orgId`. Only while reviewed groups run; before
 * that a reviewed group is a refusal and asking is a mistake.
 */
export function reviewedGroupMembersPredicate(groupId: string, orgId: string): SQL {
  if (!reviewedGroupsExecute()) throw new Error('reviewedGroupMembersPredicate: reviewed groups do not run');
  return admittedMembersPredicate(groupId, orgId);
}

/** The admitted members of reviewed groups, from the scan when it already read them. */
async function readAdmitted(
  groupIds: readonly string[],
  filter: { siteIds?: readonly string[] | null; deviceIds?: readonly string[] },
  scan: ExecutionTargetScan | undefined,
): Promise<Map<string, string[]>> {
  // Filtered reads are not shared: the scan keeps whole groups only.
  const cache = filter.siteIds || filter.deviceIds ? undefined : scan?.admitted;
  const out = new Map<string, string[]>();
  const unread: string[] = [];
  for (const id of groupIds) {
    const cached = cache?.get(key(id));
    if (cached) out.set(key(id), [...cached]);
    else unread.push(id);
  }
  if (unread.length === 0) return out;
  const read = groupBy(await readAdmittedMemberRows(unread, filter));
  for (const id of unread) {
    const deviceIds = read.get(key(id)) ?? [];
    out.set(key(id), deviceIds);
    cache?.set(key(id), deviceIds);
  }
  return out;
}

function groupBy(rows: ReadonlyArray<{ groupId: string; deviceId: string }>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const row of rows) {
    const list = out.get(key(row.groupId)) ?? [];
    list.push(row.deviceId);
    out.set(key(row.groupId), list);
  }
  return out;
}

export interface DeviceGroupsOptions {
  /** How the judge checks members: this device's rows only (`device`), or each whole group (`group`), as the caller judged before. */
  scope: DeviceGroupJudgeScope;
  scan?: ExecutionTargetScan;
  /** Only these of the device's groups are read and judged (e.g. the groups that hold a candidate assignment). */
  candidateGroupIds?: readonly string[];
  /** Runs the row reads, for a caller inside its own transaction. The judgement reads through the ambient context. */
  executor?: DbExecutor;
}

/**
 * The groups that apply to one device: its stored groups, the groups that
 * may grant it a capability, and the refused ones. Candidate groups come from
 * the device's memberships and, while reviewed groups run, its admitted rows
 * (an admitted device the rule no longer matches has no membership row).
 */
export async function executionGroupsForDevice(deviceId: string, options: DeviceGroupsOptions): Promise<DeviceExecutionGroups> {
  return (await executionGroupsForDevices([deviceId], options)).get(deviceId) ?? { storedGroupIds: [], executionGroupIds: [], refusedGroups: [], notAdmittedGroupIds: [] };
}

/**
 * {@link executionGroupsForDevice} for many devices: one read of their rows.
 * With `scope: 'group'` every group is judged once for all of them; with
 * `scope: 'device'` each device's groups are judged on its own rows, and
 * several devices share one read of all their groups (`DeviceRowsBatch`).
 */
export async function executionGroupsForDevices(
  deviceIds: readonly string[],
  options: DeviceGroupsOptions,
): Promise<Map<string, DeviceExecutionGroups>> {
  const ids = [...new Set(deviceIds)];
  const out = new Map<string, DeviceExecutionGroups>(ids.map((id) => [id, { storedGroupIds: [], executionGroupIds: [], refusedGroups: [], notAdmittedGroupIds: [] }]));
  if (ids.length === 0 || options.candidateGroupIds?.length === 0) return out;
  const reviewedRun = reviewedGroupsExecute();
  const readRows = async (forDevices: readonly string[], groupIds: readonly string[] | undefined): Promise<DeviceRows> => {
    const rowOptions = { groupIds, executor: options.executor };
    // While reviewed groups run, both kinds of row come from one statement.
    if (reviewedRun) return readStoredAndAdmittedDeviceGroupRows(forDevices, rowOptions);
    return { stored: await readStoredDeviceGroupRows(forDevices, rowOptions), admitted: [] };
  };
  const rows = await readRows(ids, options.candidateGroupIds);
  const { scan } = options;

  if (options.scope === 'group') {
    const judged = await judgeDeviceRows(rows, (groupIds) => judgeExecutionTargetGroups(groupIds, {
      members: { scope: 'group', ...(scan ? { scan } : {}) },
    }), (groupIds) => readRows(ids, groupIds), scan, reviewedRun);
    for (const id of ids) out.set(id, decideForDevice(id, judged, reviewedRun));
    return out;
  }
  const batch = ids.length > 1 ? createDeviceRowsBatch(ids) : undefined;
  const batchScan = scan ?? (batch ? createExecutionTargetScan() : undefined);
  const batchGroupIds = unique([...rows.stored, ...rows.admitted].map((row) => row.groupId));
  if (batch && batchGroupIds.length > 1) {
    // Fills the batch's reads for the groups of all the devices, one statement
    // per level of references, so the number of statements does not follow the
    // number of groups. The answer is not used: each device is judged below.
    // Asked for no device, so that no device's own rows end the walk early.
    await judgeExecutionTargetGroups(batchGroupIds, { members: { scope: 'device', deviceId: NO_DEVICE_ID, batch, scan: batchScan } });
  }
  for (const id of ids) {
    const isDevice = (row: DeviceGroupRow) => key(row.deviceId) === key(id);
    const own = { stored: rows.stored.filter(isDevice), admitted: rows.admitted.filter(isDevice) };
    if (own.stored.length === 0 && own.admitted.length === 0) continue;
    // Nothing of the device's own rows is kept in the scan. The first judgement
    // may use the batch's read; one repeated after a change reads its own.
    let shared = batch;
    const judged = await judgeDeviceRows(own, (groupIds) => {
      const from = shared ? { batch: shared, scan: batchScan } : scan ? { scan } : {};
      shared = undefined;
      return judgeExecutionTargetGroups(groupIds, { members: { scope: 'device', deviceId: id, ...from } });
    }, (groupIds) => readRows([id], groupIds), undefined, reviewedRun);
    out.set(id, decideForDevice(id, judged, reviewedRun));
  }
  return out;
}

interface DeviceRows { stored: DeviceGroupRow[]; admitted: DeviceGroupRow[] }
interface JudgedDeviceRows extends DeviceRows { judgement: ExecutionGroupJudgement; unstable: ReadonlySet<string> }

/**
 * Judge the groups of rows read beforehand. With `recheck` (reviewed groups
 * run), a group judged at another revision than its rows were read at is read
 * and judged once more; one that moves again is unstable.
 */
async function judgeDeviceRows(
  rows: DeviceRows,
  judge: (groupIds: string[]) => Promise<ExecutionGroupJudgement>,
  readAgain: (groupIds: string[]) => Promise<DeviceRows>,
  scan: ExecutionTargetScan | undefined,
  recheck: boolean,
): Promise<JudgedDeviceRows> {
  const groupIds = unique([...rows.stored, ...rows.admitted].map((row) => row.groupId));
  let judgement = await judge(groupIds);
  if (!recheck) return { ...rows, judgement, unstable: new Set() };
  const drifted = revisionDrift(judgement, revisionsOf([...rows.stored, ...rows.admitted]), groupIds);
  if (drifted.length === 0) return { ...rows, judgement, unstable: new Set() };

  if (scan) forgetScannedGroups(scan, drifted);
  const fresh = await readAgain(drifted);
  const touched = new Set(drifted.map(key));
  const keep = (row: DeviceGroupRow) => !touched.has(key(row.groupId));
  const merged = { stored: [...rows.stored.filter(keep), ...fresh.stored], admitted: [...rows.admitted.filter(keep), ...fresh.admitted] };
  judgement = await judge(unique([...merged.stored, ...merged.admitted].map((row) => row.groupId)));
  const unstable = new Set(revisionDrift(judgement, revisionsOf([...fresh.stored, ...fresh.admitted]), drifted).map(key));
  return { ...merged, judgement, unstable };
}

function decideForDevice(deviceId: string, { stored, admitted, judgement, unstable }: JudgedDeviceRows, reviewedRun: boolean): DeviceExecutionGroups {
  const isDevice = (row: DeviceGroupRow) => key(row.deviceId) === key(deviceId);
  const storedGroupIds = unique(stored.filter(isDevice).map((row) => row.groupId));
  const storedKeys = new Set(storedGroupIds.map(key));
  const admittedKeys = new Set(admitted.filter(isDevice).map((row) => key(row.groupId)));
  // While reviewed groups do not run, `admitted` is empty: a reviewable group stays refused.
  const runsAdmitted = new Set(judgement.reviewableGroupIds.map(key).filter((k) => admittedKeys.has(k)));
  const mine = (k: string) => storedKeys.has(k) || admittedKeys.has(k);
  const executionGroupIds = unique([
    ...judgement.allowedGroupIds.filter((id) => storedKeys.has(key(id))),
    ...judgement.reviewableGroupIds.filter((id) => runsAdmitted.has(key(id))),
  ]).filter((id) => !unstable.has(key(id)));
  // While reviewed groups run, a reviewed group the device is not admitted to
  // is not a refusal: the device waits in its review list, as the group-level
  // reader counts it (`notAdmitted`).
  const waiting = new Set(reviewedRun ? judgement.reviewableGroupIds.map(key).filter((k) => mine(k) && !runsAdmitted.has(k) && !unstable.has(k)) : []);
  const notAdmittedGroupIds = storedGroupIds.filter((id) => waiting.has(key(id)));
  const refusedGroups = [
    ...judgement.refusedGroups.filter((group) => mine(key(group.id)) && !runsAdmitted.has(key(group.id)) && !unstable.has(key(group.id)) && !waiting.has(key(group.id))),
    ...[...unstable].filter(mine).map((k) => changedWhileRead(storedGroupIds.find((id) => key(id) === k) ?? k)),
  ];
  return { storedGroupIds, executionGroupIds, refusedGroups, notAdmittedGroupIds };
}

function revisionsOf(rows: readonly DeviceGroupRow[]): Map<string, number | null> {
  const out = new Map<string, number | null>();
  for (const row of rows) out.set(key(row.groupId), row.revision);
  return out;
}

function unique(ids: readonly string[]): string[] {
  return [...new Map(ids.map((id) => [key(id), id])).values()];
}

/** The device's stored groups, without judging them: for restrictive features and hierarchy loads. */
export async function storedGroupIdsForDevice(deviceId: string, executor?: DbExecutor): Promise<string[]> {
  return unique((await readStoredGroupIds([deviceId], executor)).map((row) => row.groupId));
}

/**
 * Each requested group's stored members (keyed as requested), without judging
 * and without admissions, whatever the switch: for a feature that restricts or
 * protects, and for an authorization check on the devices a group holds.
 */
export async function storedDeviceIdsForGroups(groupIds: readonly string[]): Promise<Map<string, string[]>> {
  const requested = [...new Map(groupIds.map((id) => [key(id), id])).values()];
  const out = new Map<string, string[]>(requested.map((id) => [id, []]));
  if (requested.length === 0) return out;
  const byKey = new Map(requested.map((id) => [key(id), id]));
  for (const row of await readGroupMemberRows(requested)) {
    const id = byKey.get(key(row.groupId));
    if (id !== undefined) out.get(id)!.push(row.deviceId);
  }
  return out;
}

/** The device's stored groups, per device, without judging them. */
export async function storedGroupIdsForDevices(deviceIds: readonly string[], executor?: DbExecutor): Promise<Map<string, string[]>> {
  return byRequestedDevice(deviceIds, await readStoredGroupIds([...new Set(deviceIds)], executor));
}

/** Group ids per requested device id (as the caller spelled it), from rows keyed by device. */
function byRequestedDevice(deviceIds: readonly string[], rows: ReadonlyArray<{ deviceId: string; groupId: string }>): Map<string, string[]> {
  const out = new Map<string, string[]>(deviceIds.map((id) => [id, []]));
  const requested = new Map(deviceIds.map((id) => [key(id), id]));
  for (const row of rows) {
    const id = requested.get(key(row.deviceId));
    if (id === undefined) continue;
    const list = out.get(id)!;
    if (!list.some((groupId) => key(groupId) === key(row.groupId))) list.push(row.groupId);
  }
  return out;
}

/**
 * The groups a person admitted this device to, in effect, while reviewed
 * groups run (none while they do not, and nothing is read). A caller that
 * lists candidate assignments for the device adds them to its stored groups,
 * then lets {@link executionGroupsForDevice} decide which run.
 */
export async function admittedGroupIdsForDevice(deviceId: string, executor?: DbExecutor): Promise<string[]> {
  return (await admittedGroupIdsForDevices([deviceId], executor)).get(deviceId) ?? [];
}

/** {@link admittedGroupIdsForDevice} per device: one read, none while reviewed groups do not run. */
export async function admittedGroupIdsForDevices(deviceIds: readonly string[], executor?: DbExecutor): Promise<Map<string, string[]>> {
  if (!reviewedGroupsExecute() || deviceIds.length === 0) return new Map(deviceIds.map((id) => [id, []]));
  return byRequestedDevice(deviceIds, await readAdmittedDeviceGroupRows([...new Set(deviceIds)], { executor }));
}

/**
 * A scalar for a statement that selects from `devices`: the jsonb array of
 * groups a person admitted the device to, in effect, while reviewed groups
 * run; an empty array (and no read) while they do not. For a caller that
 * loads a device's groups in one statement (`deviceHierarchy.ts`).
 */
export function admittedGroupIdsAggregate(): SQL {
  return reviewedGroupsExecute() ? admittedGroupIdsOfDeviceAggregate() : sql`'[]'::jsonb`;
}

/**
 * The device's stored groups and the groups a person admitted it to (in
 * effect), in one statement while reviewed groups run; only the stored ones
 * (one statement) while they do not. Unjudged: the candidate groups of a
 * feature whose winner {@link executionGroupsForDevice} then decides.
 */
export async function storedAndAdmittedGroupIdsForDevice(
  deviceId: string,
  executor?: DbExecutor,
): Promise<{ stored: string[]; admitted: string[] }> {
  if (!reviewedGroupsExecute()) return { stored: await storedGroupIdsForDevice(deviceId, executor), admitted: [] };
  const rows = await readStoredAndAdmittedDeviceGroupRows([deviceId], { executor });
  return { stored: unique(rows.stored.map((row) => row.groupId)), admitted: unique(rows.admitted.map((row) => row.groupId)) };
}

/**
 * The groups among `groupIds` the device executes in (an ordinary group it is
 * a stored member of, a reviewed group a person admitted it to), judged on the
 * device's own rows. For a caller that admits work on one device by group, such
 * as an AI agent's device scope. A device's rows only ever name groups of its
 * own organization or its partner (membership and admission owner integrity),
 * so a group of another organization never matches.
 */
export async function executionGroupsAmong(deviceId: string, groupIds: readonly string[], executor?: DbExecutor): Promise<string[]> {
  if (groupIds.length === 0) return [];
  return (await executionGroupsForDevice(deviceId, { scope: 'device', candidateGroupIds: groupIds, ...(executor ? { executor } : {}) })).executionGroupIds;
}
