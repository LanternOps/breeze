import { inArray, sql } from 'drizzle-orm';
import { db } from '../db';
import { deviceGroups } from '../db/schema';
import { getExecutionRefusedFieldsUsed, extractFieldsFromFilter } from './filterEngine';
import type { FilterConditionGroup, FilterCondition } from './filterEngine';
import { writeAuditEvent, requestLikeFromSnapshot } from './auditEvents';
import {
  isGroupId,
  judgeGroupGraph,
  MAX_JUDGED_GROUPS,
  type GatedGroup,
  type GroupTargetRefusalReason,
} from './deviceGroupTargetJudge';

/**
 * Field-provenance tiering (denylist option), shared across every execution path
 * that resolves a saved `device_groups` row (or an inline filter) into a set
 * of devices to run something against: scripts, software policies,
 * automations, update rings, patch scheduling, and config-policy
 * device-group assignment. A dynamic group's rules can match on
 * agent-reported device attributes, and a device's own agent reports the
 * values of the high-targeting-value subset of those (see
 * `filterEngine.ts`'s field-provenance table). When such a group is used as
 * an execution target, the device's own report would decide whether it is
 * in the group and receives whatever that group's assignment grants.
 *
 * The decision is made in `deviceGroupTargetJudge.ts`: a group is judged on
 * its stored and current rule fields, on the groups those rules reference, and,
 * for a static group or a dynamic group with no rules, on whether its stored
 * members are ones its definition explains. This module reads groups for it,
 * and words and audits its refusals.
 */

export const UNRESOLVABLE_EXECUTION_GROUP_FIELD = 'unresolvable';
/**
 * The `refusedFields` marker of a group whose rules changed while the shared
 * member reader read it (`executionGroupMembers.ts`): `unavailable` for that
 * call only. It is a refusal the caller reports, never a group not found.
 */
export const CHANGED_WHILE_READ_EXECUTION_GROUP_FIELD = 'changed_while_read';

export interface RefusedExecutionGroup {
  /** The requested group. */
  id: string;
  /** The refused agent-reported fields, or `['unresolvable']` when a group could not be read. */
  refusedFields: string[];
  reason: GroupTargetRefusalReason;
  /** The group that decided the refusal: the requested group itself, or one its rules reference. */
  causeGroupId: string;
}

export interface ExecutionSafeGroupsResult {
  allowedGroupIds: string[];
  refusedGroups: RefusedExecutionGroup[];
}

/** {@link resolveExecutionSafeGroupIds}' answer, with what the shared member reader needs besides. */
export interface ExecutionGroupJudgement extends ExecutionSafeGroupsResult {
  /**
   * The refused requested groups (as requested) a person could review: refused
   * only because a field the device reports decides who is in them
   * (`reviewable` in `deviceGroupTargetJudge.ts`).
   */
  reviewableGroupIds: string[];
  /** Each requested group's `filter_revision` as judged, by lower-case id; absent when not read. */
  revisions: ReadonlyMap<string, number>;
}

/** No group on its own: an id the judge was not asked about. */
export function isMissingRequestedGroup(group: RefusedExecutionGroup): boolean {
  return group.reason === 'unavailable' && group.causeGroupId.toLowerCase() === group.id.toLowerCase()
    && !group.refusedFields.includes(CHANGED_WHILE_READ_EXECUTION_GROUP_FIELD);
}

/**
 * Whose membership rows the member check reads.
 *  - `device`: only the given device's rows, in the requested groups and in
 *    the groups they reach through `equals` or `in`. Each lookup is an index
 *    probe. A group reached through `notEquals` or `notIn` is read whole: the
 *    device is in the referencing group for having no row there, so the other
 *    rows are what decide. For a caller that decides what applies to that one
 *    device.
 *    With `scan`, a group read whole because it is reached through an
 *    exclusion is read once for the whole scan; the device's own rows are
 *    read every time and never kept in the scan. For a caller that judges
 *    many devices in one request or pass.
 *    With `batch`, the device's own rows come from one read for all the
 *    devices of the batch ({@link DeviceRowsBatch}); the answer is the same.
 *  - `group`: every row of each judged group. For a caller that acts on all of
 *    a group's members, which it reads anyway. With `scan`, each group is read
 *    once for the whole scan, however many resolutions ask for it.
 */
export type ExecutionTargetMembers =
  | { scope: 'device'; deviceId: string; scan?: ExecutionTargetScan; batch?: DeviceRowsBatch }
  | { scope: 'group'; scan?: ExecutionTargetScan };

/**
 * The whole-group rows read during one scan of many devices or assignments, so
 * each group is read once. It holds only rows read with the `group` member
 * check, which do not depend on any one device.
 *
 * Scope: create one per request, job pass or scan, and let it go when that
 * ends. Never module-level, never shared between scans. Every read it serves
 * must have been made under the same access as the judgement it serves: one DB
 * access context, or system scope throughout (a request that opens a short
 * system context per device counts as one). A pass whose judgements run under
 * different organizations' contexts creates one scan per organization.
 *
 * Freshness: a group's rows are read once per scan, so a change to a group
 * during the scan is seen by the next scan, as members are.
 *
 * Concurrent judgements sharing a scan wait for a read in flight instead of
 * repeating it. A failed read is not kept: everyone waiting on it gets the
 * error, and a later call reads again.
 */
export interface ExecutionTargetScan {
  readonly rows: Map<string, GatedGroup>;
  readonly notFound: Set<string>;
  /** The read in flight for each key, until it settles. */
  readonly pending: Map<string, Promise<void>>;
  /**
   * The admitted devices of each reviewed group the member reader read during
   * the scan (`executionGroupMembers.ts`), by lower-case group id.
   */
  readonly admitted: Map<string, readonly string[]>;
}

export function createExecutionTargetScan(): ExecutionTargetScan {
  return { rows: new Map(), notFound: new Set(), pending: new Map(), admitted: new Map() };
}

/**
 * The groups read once for the `device` checks of several devices: each group
 * with the devices of the batch whose own membership row its definition does
 * not explain. One per batch read, never kept: a judgement repeated because a
 * group changed reads the device's rows itself, without it.
 */
export interface DeviceRowsBatch {
  readonly deviceIds: readonly string[];
  /** By lower-case group id; null for a group the context cannot see. */
  readonly groups: Map<string, { group: GatedGroup; unexplained: ReadonlySet<string> } | null>;
}

export function createDeviceRowsBatch(deviceIds: readonly string[]): DeviceRowsBatch {
  return { deviceIds, groups: new Map() };
}

/**
 * Whether a group holds a member its definition does not explain. Members are
 * the materialized `device_group_memberships`. A static group, and a dynamic
 * group with no rules, holds only members added by hand or pinned, so a member
 * is unexplained when its row was not added by hand (`added_by` is not
 * `manual`), or when it is not pinned now but a pin was logged at or after it
 * was added (pinning rewrites `added_by` to `manual`; unpinning keeps it).
 * The pin check relies on `group_membership_log` keeping a member's rows for as long as the member stays.
 *
 * A dynamic group with rules is not checked here: its stored members are the
 * result of its last evaluation, which the judge does not repeat. The write
 * side keeps them current: the request that changes a group's rules evaluates
 * its membership in the same transaction, and the groups that reference a
 * changed group are evaluated again.
 *
 * Outer columns are written qualified: in a single-table select drizzle renders
 * an interpolated column bare, and a bare "id" would bind to the log's own id
 * inside the subquery.
 */
function unexplainedMembers(members: ExecutionTargetMembers | DeviceRowsBatch) {
  if (!('scope' in members)) {
    // The same two checks, answered with the devices they are true for.
    return sql<unknown>`CASE
    WHEN device_groups.type = 'static' OR device_groups.filter_conditions IS NULL OR device_groups.filter_conditions = 'null'::jsonb THEN
      (SELECT coalesce(jsonb_agg(m.device_id), '[]'::jsonb) FROM device_group_memberships m
        WHERE m.group_id = device_groups.id
          AND m.device_id IN (${sql.join(members.deviceIds.map((id) => sql`${id}::uuid`), sql`, `)})
          AND (m.added_by <> 'manual' OR (m.is_pinned = false AND EXISTS (
            SELECT 1 FROM group_membership_log l
             WHERE l.group_id = m.group_id AND l.device_id = m.device_id AND l.created_at >= m.added_at AND l.reason = 'pinned'))))
    ELSE '[]'::jsonb
  END`;
  }
  const onDevice = members.scope === 'device' ? sql` AND m.device_id = ${members.deviceId}` : sql``;
  return sql<boolean>`CASE
    WHEN device_groups.type = 'static' OR device_groups.filter_conditions IS NULL OR device_groups.filter_conditions = 'null'::jsonb THEN (
      EXISTS (SELECT 1 FROM device_group_memberships m
              WHERE m.group_id = device_groups.id${onDevice} AND m.added_by <> 'manual')
      OR EXISTS (SELECT 1 FROM device_group_memberships m
                 JOIN group_membership_log l
                   ON l.group_id = m.group_id AND l.device_id = m.device_id AND l.created_at >= m.added_at
                 WHERE m.group_id = device_groups.id${onDevice} AND m.is_pinned = false AND l.reason = 'pinned'))
    ELSE false
  END`;
}

/** The groups among `ids` the ambient DB context can see, as the judge reads them, in ONE statement. */
async function loadExecutionTargetGroups(ids: string[], members: ExecutionTargetMembers, onRead?: () => void): Promise<GatedGroup[]> {
  const wanted = ids.filter(isGroupId);
  if (wanted.length === 0) return [];
  onRead?.();
  return db
    .select({ ...groupColumns(), hasRuleMembers: unexplainedMembers(members) })
    .from(deviceGroups)
    .where(inArray(deviceGroups.id, wanted)) as Promise<GatedGroup[]>;
}

const groupColumns = () => ({
  id: deviceGroups.id,
  orgId: deviceGroups.orgId,
  type: deviceGroups.type,
  siteId: deviceGroups.siteId,
  filterFieldsUsed: deviceGroups.filterFieldsUsed,
  filterConditions: deviceGroups.filterConditions,
  filterRevision: deviceGroups.filterRevision,
});

/** `load` for one device of a batch: a group no device of the batch asked for yet is read once, for all of them. */
function batchReader(batch: DeviceRowsBatch, deviceId: string, onRead?: () => void): (ids: string[]) => Promise<GatedGroup[]> {
  return async (ids) => {
    const keys = [...new Set(ids.map((id) => id.toLowerCase()))];
    const unread = keys.filter((id) => !batch.groups.has(id) && isGroupId(id));
    if (unread.length > 0) {
      onRead?.();
      const rows = await db
        .select({ ...groupColumns(), unexplained: unexplainedMembers(batch) })
        .from(deviceGroups)
        .where(inArray(deviceGroups.id, unread));
      for (const id of unread) batch.groups.set(id, null);
      for (const { unexplained, ...group } of rows) {
        // Fails the judgement rather than read a list it cannot use as "nobody".
        if (!Array.isArray(unexplained)) throw new Error('execution target judge: the unexplained members are not a list');
        batch.groups.set(group.id.toLowerCase(), {
          group: { ...group, hasRuleMembers: false } as GatedGroup,
          unexplained: new Set(unexplained.map((id) => String(id).toLowerCase())),
        });
      }
    }
    return keys.flatMap((id) => {
      const read = batch.groups.get(id);
      return read ? [{ ...read.group, hasRuleMembers: read.unexplained.has(deviceId.toLowerCase()) }] : [];
    });
  };
}

/**
 * A scan holding `groupIds` as the judge reads them, each with its stored
 * field list left out, so a judgement with it decides each group by its
 * current rules alone (the judge reads the stored list together with the
 * rules' fields). For a partner-wide group's save, which stores the union of
 * its old and new rules' fields until the queued evaluation narrows it: the
 * state the group heads to is its rule's alone (#13824 C7). Groups those rows
 * reference are read as stored.
 */
export async function createRuleAloneScan(groupIds: readonly string[]): Promise<ExecutionTargetScan> {
  const scan = createExecutionTargetScan();
  for (const row of await loadExecutionTargetGroups([...groupIds], { scope: 'group' })) {
    scan.rows.set(row.id.toLowerCase(), { ...row, filterFieldsUsed: [] });
  }
  return scan;
}

/**
 * `load` for the judge: the scan's rows first, then the reads in flight, then
 * one statement for the rest. The keys a call reads are marked in flight
 * before its first `await`, so a concurrent call waits for them.
 */
function groupReader(members: ExecutionTargetMembers, onRead?: () => void): (ids: string[]) => Promise<GatedGroup[]> {
  if (members.scope === 'device' && members.batch) return batchReader(members.batch, members.deviceId, onRead);
  const scan = members.scope === 'group' ? members.scan : undefined;
  if (!scan) return (ids) => loadExecutionTargetGroups(ids, members, onRead);
  return async (ids) => {
    const keys = [...new Set(ids.map((id) => id.toLowerCase()))];
    const waits = new Set<Promise<void>>();
    const unread: string[] = [];
    for (const key of keys) {
      if (scan.rows.has(key) || scan.notFound.has(key)) continue;
      const inFlight = scan.pending.get(key);
      if (inFlight) waits.add(inFlight);
      else unread.push(key);
    }
    if (unread.length > 0) {
      const read = (async () => {
        const rows = await loadExecutionTargetGroups(unread, members, onRead);
        for (const row of rows) scan.rows.set(row.id.toLowerCase(), row);
        for (const key of unread) if (!scan.rows.has(key)) scan.notFound.add(key);
      })();
      for (const key of unread) scan.pending.set(key, read);
      waits.add(read.finally(() => {
        for (const key of unread) if (scan.pending.get(key) === read) scan.pending.delete(key);
      }));
    }
    await Promise.all(waits);
    return keys.flatMap((key) => scan.rows.get(key) ?? []);
  };
}

/**
 * Judge `groupIds` as execution targets (`deviceGroupTargetJudge.ts`). No org
 * predicate is applied to the requested groups unless `orgId` is given — the
 * caller is expected to have already scoped `groupIds` to whatever
 * org/partner boundary applies to its own execution path; every group they
 * reference must be held by the same org. The partner-wide SELECT branch must
 * never widen an execution target: an id the caller cannot see is refused,
 * never silently dropped from the refused set. The config-policy resolver keys
 * its execution-gated drop on `refusedGroups`.
 *
 * Reads: one statement for the requested groups, plus one per level of
 * references when any group references another; with a scan, none for a group
 * the scan has already read.
 */
export async function resolveExecutionSafeGroupIds(
  groupIds: string[],
  options: { members: ExecutionTargetMembers; orgId?: string },
): Promise<ExecutionSafeGroupsResult> {
  const { allowedGroupIds, refusedGroups } = await judgeExecutionTargetGroups(groupIds, options);
  return { allowedGroupIds, refusedGroups };
}

/**
 * {@link resolveExecutionSafeGroupIds}, also naming the reviewable refusals and
 * the revision each requested group was judged at. For the shared member
 * reader (`executionGroupMembers.ts`), which compares that revision with the
 * one it reads members at.
 */
export async function judgeExecutionTargetGroups(
  groupIds: string[],
  options: {
    members: ExecutionTargetMembers;
    orgId?: string;
    /** Called once for every group read the judgement runs (a read the scan already holds is not one). */
    onRead?: () => void;
  },
): Promise<ExecutionGroupJudgement> {
  const requested = new Map<string, string>();
  for (const id of groupIds) if (!requested.has(id.toLowerCase())) requested.set(id.toLowerCase(), id);
  if (requested.size === 0) return { allowedGroupIds: [], refusedGroups: [], reviewableGroupIds: [], revisions: new Map() };

  const revisions = new Map<string, number>();
  const load = groupReader(options.members, options.onRead);
  const { verdicts } = await judgeGroupGraph(requested.keys(), {
    load: async (ids) => {
      const rows = await load(ids);
      for (const row of rows) {
        const key = row.id.toLowerCase();
        if (requested.has(key) && typeof row.filterRevision === 'number') revisions.set(key, row.filterRevision);
      }
      return rows;
    },
    // Behind an exclusion the whole group is read, the same for every device: the scan keeps it.
    loadExcluded: options.members.scope === 'device' ? groupReader({ scope: 'group', scan: options.members.scan }, options.onRead) : undefined,
    rootOrgId: options.orgId,
  });
  const allowedGroupIds: string[] = [];
  const refusedGroups: RefusedExecutionGroup[] = [];
  const notFound: RefusedExecutionGroup[] = [];
  const reviewableGroupIds: string[] = [];
  for (const [key, id] of requested) {
    const verdict = verdicts.get(key) ?? { allowed: false, reason: 'unavailable', fields: [], causeGroupId: id, reviewable: false };
    if (verdict.allowed) {
      allowedGroupIds.push(id);
      continue;
    }
    if (verdict.reviewable) reviewableGroupIds.push(id);
    const causeGroupId = verdict.causeGroupId === key ? id : verdict.causeGroupId;
    const refusedFields = verdict.reason === 'unavailable' ? [UNRESOLVABLE_EXECUTION_GROUP_FIELD] : verdict.fields;
    const refused = { id, refusedFields, reason: verdict.reason, causeGroupId };
    (isMissingRequestedGroup(refused) ? notFound : refusedGroups).push(refused);
  }
  return { allowedGroupIds, refusedGroups: [...refusedGroups, ...notFound], reviewableGroupIds, revisions };
}

/**
 * Forget what `scan` read for `groupIds`, so the next judgement with it reads
 * them again. For the member reader, when a group's rules changed after the
 * scan read it.
 */
export function forgetScannedGroups(scan: ExecutionTargetScan, groupIds: readonly string[]): void {
  for (const id of groupIds) {
    const key = id.toLowerCase();
    scan.rows.delete(key);
    scan.notFound.delete(key);
    scan.admitted.delete(key);
  }
}

/**
 * A refused target stays refused until someone edits it, and the per-device
 * resolvers (helper permissions, maintenance, effective config, event-triggered
 * automations) re-derive the refusal on every call. Record each distinct skip
 * once per window, in-process, like the containment path
 * (`networkIsolation/reconcile.ts`): the first occurrence is written
 * immediately, repeats within the window are dropped. Every refusal audit row
 * (refused groups here, refused inline filters in `deploymentTargetResolver.ts`)
 * goes through `claimRefusalAuditWindow`, keyed by everything that makes two of
 * its rows different.
 */
const REFUSAL_AUDIT_WINDOW_MS = 6 * 3_600_000;
const recordedRefusals = new Map<string, number>();

/** Test hook: forget what has been recorded. */
export function resetRefusedExecutionGroupAuditThrottle(): void {
  recordedRefusals.clear();
}

/**
 * True the first time `keyParts` is seen inside the window (the caller writes
 * its audit row), false for a repeat (the caller drops it). Two calls share a
 * key exactly when their `keyParts` serialize to the same JSON, so a caller
 * puts every part that distinguishes its rows in a stable order.
 */
export function claimRefusalAuditWindow(keyParts: readonly unknown[]): boolean {
  const now = Date.now();
  for (const [recorded, at] of recordedRefusals) {
    if (now - at >= REFUSAL_AUDIT_WINDOW_MS) recordedRefusals.delete(recorded);
  }
  const key = JSON.stringify(keyParts);
  if (recordedRefusals.has(key)) return false;
  recordedRefusals.set(key, now);
  return true;
}

/**
 * Audit-log every refused group not already recorded within the window,
 * against the requested group. Two skips are the same when they would write
 * the same row: the same org, action, requested group, refused-field set,
 * reason and cause group.
 * Fire-and-forget, matching the existing best-effort audit pattern used
 * elsewhere for this kind of system-initiated event.
 *
 * `options.partnerId` attributes a row with no organization to that partner
 * (`audit_logs.partner_id`), whoever writes it: a worker has no request auth
 * to derive the partner from. It is ignored for an organization's row and is
 * not part of the once-per-window key.
 */
export function auditRefusedExecutionGroups(
  orgId: string | null,
  action: string,
  refusedGroups: RefusedExecutionGroup[],
  /**
   * `{ partnerId }` records a partner-wide refusal (orgId null) against its
   * partner; a function adds per-group details, e.g. which policy and feature
   * were held back.
   */
  optionsOrDetails: { partnerId?: string | null } | ((group: RefusedExecutionGroup) => Record<string, unknown>) = {},
): void {
  const options: { partnerId?: string | null } = typeof optionsOrDetails === 'function' ? {} : optionsOrDetails;
  const detailsFor = typeof optionsOrDetails === 'function' ? optionsOrDetails : undefined;
  for (const group of refusedGroups) {
    const recordNow = claimRefusalAuditWindow([
      orgId, action, group.id, [...group.refusedFields].sort(), group.reason, group.causeGroupId,
    ]);
    if (!recordNow) continue;
    writeAuditEvent(requestLikeFromSnapshot({}), {
      orgId,
      ...(orgId === null && options.partnerId ? { partnerId: options.partnerId } : {}),
      action,
      resourceType: 'device_group',
      resourceId: group.id,
      result: 'success',
      actorType: 'system',
      details: {
        ...(detailsFor?.(group) ?? {}),
        refusedFields: group.refusedFields,
        reason: group.reason,
        causeGroupId: group.causeGroupId,
      },
    });
  }
}

const UNEXPLAINED_MEMBERS_FIX = 'save a dynamic group with no rules again, or remove the devices from a static group and add them again';

/** Why a group, or an inline filter, was refused, and what to do: the clause after "because". */
function refusalCause(group: RefusedExecutionGroup): string {
  const self = group.causeGroupId.toLowerCase() === group.id.toLowerCase();
  const where = self ? 'its rules' : `the rules of device group ${group.causeGroupId}, which its rules reference,`;
  switch (group.reason) {
    case 'refused_fields':
      return `${where} match on agent-reported field(s) (${group.refusedFields.join(', ')}) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only`;
    case 'unavailable':
      if (self && group.refusedFields.includes(CHANGED_WHILE_READ_EXECUTION_GROUP_FIELD)) {
        return 'its rules changed while its members were being read; it runs again at the next attempt';
      }
      return self
        ? 'it could not be resolved (it no longer exists or is not visible here)'
        : `device group ${group.causeGroupId}, which its rules reference, could not be resolved (it no longer exists or is not in the same organization); remove the reference, or point it at a group of the same organization`;
    case 'cycle':
      return `its rules reference device group ${group.causeGroupId} in a chain that leads back to that group; remove one of the references`;
    case 'limit':
      return `its rules reference more device groups, directly or through other groups, than an execution target may (${MAX_JUDGED_GROUPS}); reduce how deeply groups reference each other`;
    case 'unexplained_members':
      return `${self ? 'it holds' : `device group ${group.causeGroupId}, which its rules reference, holds`} members its definition does not explain; ${UNEXPLAINED_MEMBERS_FIX}`;
    case 'unreadable_rules':
      return `${self ? 'its rules' : `the rules of device group ${group.causeGroupId}, which its rules reference,`} cannot be read; open the group and save its rules again`;
  }
}

/**
 * A human-readable warning for each refused group, meant to be surfaced in
 * an interactive API response (not just the audit log) — a silent audit
 * entry alone leaves an operator with no cue that their automation/policy/
 * patch run quietly stopped reaching part of its intended target.
 */
export function warningsForRefusedExecutionGroups(refusedGroups: RefusedExecutionGroup[]): string[] {
  return refusedGroups.map((group) =>
    `Device group ${group.id} was excluded from this execution target because ${refusalCause(group)}.`);
}

/** The warning for an inline filter target refused through a group its rules reference. */
export function warningForRefusedInlineFilter(refused: RefusedExecutionGroup): string {
  return `This inline filter target was refused because device group ${refused.id}, which it references, was refused: ${refusalCause(refused)}.`;
}

/** True when the inline filter references at least one execution-refused field. */
export function inlineFilterHasExecutionRefusedFields(filter: FilterConditionGroup | FilterCondition): string[] {
  return getExecutionRefusedFieldsUsed(extractFieldsFromFilter(filter));
}
