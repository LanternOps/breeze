/**
 * The one save path for a device group's definition: create and update of
 * org-owned and partner-owned groups. Callers are the REST group routes
 * (`routes/groups.ts`), the legacy `/devices/groups` routes and the
 * assistant's `manage_groups` tool.
 *
 * This module owns what makes a definition valid and what follows from it:
 * the rule's shape and `validateFilter`, the partner-group reference refusal,
 * the membership-cycle check, the stored field list, and the membership that
 * results. Callers own authorization: they pass in the checks that depend on
 * who is asking, and each check runs at a fixed point in the order below, so
 * every caller refuses the same input for the same reason. The partner-owned
 * saves also check the partner-wide write capability themselves.
 *
 * Membership after a save of an org-owned group:
 * - a dynamic group with a rule is evaluated in the request;
 * - a dynamic group with no rule, and a group converted to static, lose the
 *   rows a rule added; pinned and hand-added rows stay. Every save of a
 *   dynamic group with no rule does this, so saving it is the repair for rows
 *   a former rule left behind;
 * - a rule put into effect by a type change gets every check a new rule gets;
 * - when membership can change, the org groups whose rules reference the saved
 *   group are re-evaluated in the same request, transitively. More than
 *   `MAX_DEPENDENT_GROUP_WALK` of them, or one that cannot be evaluated,
 *   refuses the save with a 409.
 *
 * An org-owned group's write and every evaluation it causes commit together:
 * inside a held request transaction they run in one savepoint, so a refusal
 * or failure undoes the write as well. A filter that runs out of time answers
 * the filter preview's timeout response. The stored field list therefore
 * always covers the rule the stored members came from.
 *
 * Locks (READ COMMITTED, the request transaction's level), in this order:
 * when membership can change, the (group, org) membership key of the saved
 * group and of every referencing group, exclusively, in one statement
 * (`orgGroupMembershipKeys`, #13917). A per-device re-evaluation job holds
 * the key of each group it evaluates shared until it commits, so a save
 * waits for such a job and then reads the job's rows, and a job that starts
 * meanwhile with one of these groups among its candidates waits for the save
 * and then reads its rule and members. The save
 * holds nothing else while it waits. Then, before the first
 * write, the saved group's row and every referencing group's row are locked
 * FOR NO KEY UPDATE in id order, and stale field lists on the referencing
 * groups are brought up to date while those locks are held. Membership writers
 * then take the org's export lock, then membership rows. Two saves that share a
 * referencing group therefore queue on its row instead of each holding a lock
 * the other needs, and a membership writer that already holds the export lock
 * can still insert into a locked group (its foreign key check needs only a
 * key-share lock). A save that still loses a lock race answers 409
 * GROUP_SAVE_RETRY with nothing written.
 *
 * A partner-owned group is evaluated after commit, per organization; its
 * stored field list keeps the fields of every rule its members may still come
 * from until a complete evaluation of the current rule narrows it
 * (`jobs/partnerGroupEvaluationJobs.ts`). Its save decides a move into or out
 * of review against the state the narrowing will leave (the new rule's alone)
 * and records the revision it settled, so the narrowing never moves the group
 * on its own.
 */
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { ERROR_CODES } from '@breeze/shared';
import { db, getCurrentDbAccessContext, withDbTransactionIfHeld } from '../db';
import { deviceGroupMemberships, deviceGroups, sites } from '../db/schema';
import { extractFieldsFromFilter, FilterQueryTimeoutError, validateFilter, type FilterConditionGroup } from './filterEngine';
import { FILTER_PREVIEW_TIMEOUT_BODY, FILTER_PREVIEW_TIMEOUT_STATUS, reportFilterPreviewTimeout } from './filterPreviewTimeout';
import {
  collectGroupRefs,
  findCycleInGraph,
  findPartnerGroupRefs,
  groupReferenceGraph,
  MAX_DEPENDENT_GROUP_WALK,
  orderDependentGroups,
  orgRuleIndex,
  partnerGroupFilterRefusal,
  readOrgRuleGroups,
  type OrgRuleGroup,
  type OrgRuleIndex,
} from './groupFilterRefs';
import {
  addManualGroupMemberships,
  evaluateGroupMembership,
  pruneGroupMembershipsOutsideSite,
  removeRuleDerivedMemberships,
  validateManualMembershipDevices,
} from './groupMembership';
import { parseGroupFilterShape, storedRuleTooDeep } from './deviceGroupFilterShape';
import { checkRequestRule, type RequestRuleOptions } from './requestRule';
import { requestPartnerGroupEvaluationAfterCommit } from '../jobs/partnerGroupEvaluationJobs';
import { schedulePeripheralPolicyDevice } from '../jobs/peripheralJobs';
import { schedulePeripheralReconcileForGroupStanding } from './peripheralLinkReconcileTrigger';
import { canManagePartnerWidePolicies, PARTNER_WIDE_WRITE_DENIED_MESSAGE } from './partnerWideAccess';
import {
  acquireGroupOrgMembershipLocks, deviceGroupIdsTakenByAnyOwner, findPartnerOwnedGroupIdsOfPartner,
  tryAcquireGroupOrgMembershipLocksExclusive,
} from './deviceGroupOwnership';
import { pgErrorCode } from '../utils/pgErrors';
import { lockGroupRows } from './deviceGroupRowLocks';
import { storedFieldListChangesReview } from './deviceGroupTargetJudge';
import { auditEndedAdmissions, deleteGroupAdmissionsOutsideSite, type EndedAdmission } from './deviceGroupAdmissionEnd';
import type { AuthContext } from '../middleware/auth';
import {
  auditAppliedReviewChanges,
  clearGroupAdmissions,
  decideReviewChanges,
  readReviewSnapshot,
  REVIEW_CHANGE_OUTSIDE_ACCESS_BODY,
  REVIEW_EXIT_REQUIRES_PERSON_BODY,
  reviewChangeBody,
  reviewChangesBetween,
  reviewRevisionChangedBody,
  type AppliedReviewChange,
  type ReviewChangeOptions,
  type ReviewSnapshot,
} from './deviceGroupReviewChange';

export type DeviceGroupRow = typeof deviceGroups.$inferSelect;
export type OrgDeviceGroupRow = DeviceGroupRow & { orgId: string };

/** A refused save: the status and body the REST routes answer with. */
export interface GroupSaveRefusal {
  status: 400 | 403 | 404 | 409 | 422 | 500;
  body: Record<string, unknown>;
}

export type GroupSaveResult =
  | {
    ok: true; group: DeviceGroupRow; deviceCount: number; addedDeviceIds: string[];
    /** An org group update: the groups the confirmed save moved into or out of review. */
    reviewChanges?: Array<{ groupId: string; direction: 'enter' | 'exit' }>;
  }
  | { ok: false; refusal: GroupSaveRefusal };

type Check = () => GroupSaveRefusal | null | Promise<GroupSaveRefusal | null>;

function refused(status: GroupSaveRefusal['status'], body: Record<string, unknown>): { ok: false; refusal: GroupSaveRefusal } {
  return { ok: false, refusal: { status, body } };
}

const invalidRule = (details: string[]) => refused(400, { error: 'Invalid filter conditions', details });
const MALFORMED_RULE = ['Filter must be a group (AND or OR) of conditions'];

/** The rule as it will be stored, or a refusal when it is not a group of conditions. */
function readRule(value: FilterConditionGroup | null | undefined):
  { ok: true; filter: FilterConditionGroup | null | undefined } | { ok: false; refusal: GroupSaveRefusal } {
  if (value === null || value === undefined) return { ok: true, filter: value };
  const shape = parseGroupFilterShape(value);
  return shape.ok ? { ok: true, filter: shape.filter } : invalidRule(MALFORMED_RULE);
}

async function partnerReferenceRefusal(filter: FilterConditionGroup | null | undefined): Promise<GroupSaveRefusal | null> {
  if (!filter || (await findPartnerGroupRefs(filter)).length === 0) return null;
  return {
    status: 400,
    body: { error: 'Organization group filters cannot reference partner-wide groups', code: ERROR_CODES.PARTNER_GROUP_FILTER_UNSUPPORTED },
  };
}

async function siteRefusal(siteId: string | null | undefined, orgId: string): Promise<GroupSaveRefusal | null> {
  if (!siteId) return null;
  const [site] = await db.select({ id: sites.id }).from(sites)
    .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId))).limit(1);
  return site ? null : { status: 400, body: { error: 'Site not found or belongs to different organization' } };
}

async function countMembers(groupId: string): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)` }).from(deviceGroupMemberships)
    .where(eq(deviceGroupMemberships.groupId, groupId));
  return Number(row?.count ?? 0);
}

/** The saved row as committed so far in this transaction (an evaluation stamps it). */
async function readSavedGroup(group: DeviceGroupRow): Promise<DeviceGroupRow> {
  const [current] = await db.select().from(deviceGroups).where(eq(deviceGroups.id, group.id)).limit(1);
  return current ?? group;
}

async function runCheck(check: Check | undefined): Promise<GroupSaveRefusal | null> {
  return check ? check() : null;
}

// ---------------------------------------------------------------------------
// Org-owned groups
// ---------------------------------------------------------------------------

export interface OrgGroupCreateInput {
  orgId: string;
  name: string;
  description?: string | null;
  /** The authenticated user who creates the group; null when the caller has none. */
  createdBy: string | null;
  type: 'static' | 'dynamic';
  siteId?: string;
  rules?: unknown;
  filterConditions?: FilterConditionGroup | null;
  parentId?: string;
  /** Initial members of a static group. */
  deviceIds?: string[];
}

export interface OrgGroupCreateChecks {
  /** Runs after the partner-group reference check, before the site is validated. */
  site?: Check;
  /** Runs after the site is validated, before the rule is. Required when `parentId` is set. */
  parent?: (parentId: string) => Promise<GroupSaveRefusal | null>;
}

export async function createOrgDeviceGroup(input: OrgGroupCreateInput, checks: OrgGroupCreateChecks = {}): Promise<GroupSaveResult> {
  const rule = readRule(input.filterConditions);
  if (!rule.ok) return rule;
  let filter = rule.filter ?? null;

  const refusal = await partnerReferenceRefusal(filter)
    ?? await runCheck(checks.site)
    ?? await siteRefusal(input.siteId, input.orgId);
  if (refusal) return { ok: false, refusal };
  if (input.parentId) {
    if (!checks.parent) throw new Error('createOrgDeviceGroup: a parent group needs the caller\'s parent check');
    const parentRefusal = await checks.parent(input.parentId);
    if (parentRefusal) return { ok: false, refusal: parentRefusal };
  }

  // A static group's rule is stored but not in effect, so it is checked when
  // a type change puts it into effect (planOrgGroupUpdate).
  let filterFieldsUsed: string[] = [];
  if (input.type === 'dynamic' && filter) {
    // Checked as sent; the form returned is stored and evaluated (#14387).
    const checked = checkRequestRule(filter);
    if (!checked.ok) return invalidRule(checked.errors);
    filter = checked.filter;
    filterFieldsUsed = extractFieldsFromFilter(filter);
  }

  // Initial static membership is validated BEFORE the group row is written: a
  // refused response still commits the request transaction, so validating
  // after the insert would strand an empty group.
  const requestedDeviceIds = input.deviceIds ?? [];
  if (requestedDeviceIds.length > 0) {
    if (input.type === 'dynamic') {
      return refused(400, { error: 'Cannot assign devices to a dynamic group; its membership is computed from filterConditions' });
    }
    const devices = await validateManualMembershipDevices({ deviceIds: requestedDeviceIds, orgId: input.orgId, siteId: input.siteId ?? null });
    if (!devices.ok) {
      return refused(devices.status, devices.invalidDevices
        ? { error: devices.error, invalidDevices: devices.invalidDevices }
        : { error: devices.error });
    }
  }

  // The row, its initial members and its evaluated membership commit
  // together: inside a held request transaction this runs in a savepoint, so a
  // failure undoes the whole create and propagates. The caller's answer
  // carries a count it can trust.
  return answerSaveFailure(input.orgId, () => withDbTransactionIfHeld(async (): Promise<GroupSaveResult> => {
    const [group] = await db.insert(deviceGroups).values({
      orgId: input.orgId,
      siteId: input.siteId,
      name: input.name,
      description: input.description ?? null,
      type: input.type,
      rules: input.rules,
      filterConditions: filter,
      filterFieldsUsed,
      parentId: input.parentId,
      createdBy: input.createdBy,
    }).returning();
    if (!group || group.orgId === null) return refused(500, { error: 'Failed to create group' });

    let deviceCount = 0;
    let addedDeviceIds: string[] = [];
    if (group.type === 'static' && requestedDeviceIds.length > 0) {
      addedDeviceIds = (await addManualGroupMemberships({ groupId: group.id, group, orgId: group.orgId, deviceIds: requestedDeviceIds })).added;
      deviceCount = addedDeviceIds.length;
    }
    if (group.type === 'dynamic' && group.filterConditions) {
      await evaluateGroupMembership(group.id);
      deviceCount = await countMembers(group.id);
      // The evaluation stamped the row: answer with the stamp.
      return { ok: true, group: await readSavedGroup(group), deviceCount, addedDeviceIds };
    }
    return { ok: true, group, deviceCount, addedDeviceIds };
  }));
}

export interface OrgGroupPatch {
  name?: string;
  /** `null` clears the description; omitted leaves it as it is. */
  description?: string | null;
  siteId?: string | null;
  type?: 'static' | 'dynamic';
  rules?: unknown;
  /** `null` clears the rule; omitted leaves it as it is. */
  filterConditions?: FilterConditionGroup | null;
  parentId?: string | null;
}

/**
 * The group is dynamic and has no rule: its stored rule is empty (null, or any
 * other falsy value). Every save of such a group removes the rows a former
 * rule added (see the module header). The save plan, the membership step and
 * the assistant's update all decide "no rule" here.
 */
export function isRuleLessDynamicGroup(type: string, filterConditions: unknown): boolean {
  return type === 'dynamic' && !filterConditions;
}

/** A group whose rule references the saved group, as the save re-evaluates it. */
type ReferencingGroup = Pick<OrgRuleGroup, 'id' | 'name' | 'siteId'>;

export interface OrgGroupUpdatePlan {
  updates: Record<string, unknown>;
  siteChanged: boolean;
  filterChanged: boolean;
  typeBecameDynamic: boolean;
  typeBecameStatic: boolean;
  /** The saved group is dynamic with no rule: rows a former rule added are removed. */
  ruleLess: boolean;
  /** Groups whose rules reference the saved group, in evaluation order. */
  referencing: ReferencingGroup[];
}

export interface OrgGroupPlanOptions {
  /** The patch's own rule was already checked for partner-wide group references. */
  patchRuleReferencesChecked?: boolean;
}

/** Whether a referencing group may be named to the caller. */
export type GroupVisible = (group: { siteId: string | null }) => boolean;

/** The refusal gives the limit, not the number of referencing groups. */
const REFERENCE_LIMIT_REFUSAL = {
  error: `More groups reference this group in their rules than one save re-evaluates (limit ${MAX_DEPENDENT_GROUP_WALK}). `
    + 'Remove this group from the rules of some of those groups, then save again.',
  code: ERROR_CODES.GROUP_REFERENCE_LIMIT,
  limit: MAX_DEPENDENT_GROUP_WALK,
} as const;

const referenceLimitRefusal = () => refused(409, { ...REFERENCE_LIMIT_REFUSAL });

/**
 * Checks a patch against the group's definition and builds the row update.
 * Shared by the update below and the legacy route, which runs its own
 * request checks first.
 */
export async function planOrgGroupUpdate(
  group: OrgDeviceGroupRow,
  patch: OrgGroupPatch,
  options: OrgGroupPlanOptions = {},
): Promise<{ ok: true; plan: OrgGroupUpdatePlan } | { ok: false; refusal: GroupSaveRefusal }> {
  let rule = readRule(patch.filterConditions);
  if (!rule.ok) return rule;
  const effectiveType = patch.type ?? group.type;
  const siteChanged = patch.siteId !== undefined && patch.siteId !== group.siteId;
  const filterChanged = patch.filterConditions !== undefined;
  const typeBecameDynamic = effectiveType === 'dynamic' && group.type !== 'dynamic';
  const typeBecameStatic = effectiveType === 'static' && group.type === 'dynamic';
  // A rule sent is checked as sent; the form returned is the one stored,
  // evaluated and checked for references below (#14387). Checked in full even
  // when it is the stored rule sent back: this save evaluates it here, and a
  // value its column cannot read would fail that evaluation, so the 400
  // naming the field is the clearer answer.
  if (filterChanged && rule.filter) {
    const checked = checkRequestRule(rule.filter);
    if (!checked.ok) return invalidRule(checked.errors);
    rule = { ok: true, filter: checked.filter };
  }
  const savedFilter = filterChanged ? (rule.filter ?? null) : (group.filterConditions ?? null);
  const ruleLess = isRuleLessDynamicGroup(effectiveType, savedFilter);

  // The rule this save puts into effect: a new rule, or the stored rule when
  // the type becomes dynamic. It gets every check a new rule gets.
  let activated: FilterConditionGroup | null = null;
  let filterFieldsUsed: string[] | undefined;
  if (filterChanged && rule.filter) {
    filterFieldsUsed = extractFieldsFromFilter(rule.filter);
    if (effectiveType === 'dynamic') activated = rule.filter;
  } else if (filterChanged) {
    filterFieldsUsed = [];
  } else if (typeBecameDynamic && !isRuleLessDynamicGroup(effectiveType, group.filterConditions)) {
    const stored = parseGroupFilterShape(group.filterConditions);
    if (!stored.ok) return invalidRule(MALFORMED_RULE);
    // The stored rule goes into effect here and is evaluated by this save: it
    // gets the full check a new rule gets (#14387).
    const validation = validateFilter(stored.filter);
    if (!validation.valid) return invalidRule(validation.errors);
    filterFieldsUsed = extractFieldsFromFilter(stored.filter);
    activated = stored.filter;
  }
  // Partner-wide group references: refused in any rule this save stores or
  // puts into effect, unless the caller already checked the patch's rule.
  const referenceCheck = activated ?? (filterChanged ? rule.filter ?? null : null);
  const alreadyChecked = referenceCheck !== null && referenceCheck === rule.filter && options.patchRuleReferencesChecked;
  const partnerRefusal = alreadyChecked ? null : await partnerReferenceRefusal(referenceCheck);
  if (partnerRefusal) return { ok: false, refusal: partnerRefusal };

  // A dynamic group may not reference itself or form a membership cycle with
  // other dynamic groups. The saved group's row lock (applyOrgGroupUpdate)
  // does not cover the other groups' rules, so two concurrent edits can still
  // close a cycle between them.
  const activatedRefs = activated ? collectGroupRefs(activated) : new Set<string>();
  if (activatedRefs.has(group.id)) return invalidRule(['A dynamic group cannot reference itself in its own filter']);

  // One read of the org's rules serves the cycle check and the referencing groups.
  const membershipMayChange = filterChanged || siteChanged || typeBecameDynamic || typeBecameStatic || ruleLess;
  const orgRules = activatedRefs.size > 0 || membershipMayChange ? await readOrgRuleGroups(group.orgId) : [];
  const graph = groupReferenceGraph(orgRules);

  if (activated && activatedRefs.size > 0) {
    const cycle = findCycleInGraph(group.id, activated, graph);
    if (cycle) {
      return invalidRule([cycle.length === 2
        ? 'A dynamic group cannot reference itself in its own filter'
        : 'Filter creates a membership cycle between dynamic groups']);
    }
  }

  let referencing: ReferencingGroup[] = [];
  if (membershipMayChange) {
    const byId = new Map(orgRules.map((row) => [row.id, row]));
    referencing = orderDependentGroups(group.id, graph).map((id) => {
      const row = byId.get(id)!;
      return { id: row.id, name: row.name, siteId: row.siteId };
    });
    // A save that is certain to change membership is refused up front; a
    // rule-less save that finds no rows to remove re-evaluates nothing.
    const certain = filterChanged || siteChanged || typeBecameDynamic || typeBecameStatic;
    if (certain && referencing.length > MAX_DEPENDENT_GROUP_WALK) return referenceLimitRefusal();
  }

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (patch.name !== undefined) updates.name = patch.name;
  if (patch.description !== undefined) updates.description = patch.description;
  if (patch.siteId !== undefined) updates.siteId = patch.siteId;
  if (patch.type !== undefined) updates.type = patch.type;
  if (patch.rules !== undefined) updates.rules = patch.rules;
  if (patch.parentId !== undefined) updates.parentId = patch.parentId;
  if (filterChanged) updates.filterConditions = rule.filter ?? null;
  if (filterFieldsUsed !== undefined) updates.filterFieldsUsed = filterFieldsUsed;
  // A new definition of who is in the group is a new rule revision. The save
  // evaluates it in the same transaction, and the evaluation stamps the
  // revision it read (evaluateGroupMembership), so a save that commits leaves
  // the group current and a refused one leaves both counters as they were.
  // A change to static is a new revision too: a review change it causes is
  // confirmed against it (#13824 C7).
  if (filterChanged || siteChanged || typeBecameDynamic || typeBecameStatic) updates.filterRevision = sql`${deviceGroups.filterRevision} + 1`;

  return { ok: true, plan: { updates, siteChanged, filterChanged, typeBecameDynamic, typeBecameStatic, ruleLess, referencing } };
}

/** A referencing group failed to evaluate; the save is refused and rolled back. */
class ReferencingGroupEvaluationError extends Error {
  constructor(readonly group: ReferencingGroup, cause: unknown) {
    super(`referencing group ${group.id} could not be evaluated`, { cause });
  }
}

/**
 * The groups that reference the saved group, read again under the save's row
 * locks, are not the plan's: a group's rule started or stopped referencing it
 * after the plan read the organization's rules. Nothing is saved, and the
 * same save may be sent again; it then plans with the current groups.
 */
class ReferencingGroupsChangedError extends Error {
  constructor() {
    super('the groups that reference the saved group changed during the save');
  }
}

/** More groups reference the saved group than one save re-evaluates. */
class ReferenceLimitError extends Error {
  constructor(readonly count: number) {
    super(`${count} referencing groups exceed the save limit`);
  }
}

/**
 * The save moves a group into or out of review and the caller's
 * confirmations do not cover it: the savepoint is rolled back, then the
 * refusal is answered (#13824 C7).
 */
class ReviewChangeRefusedError extends Error {
  constructor(readonly refusal: GroupSaveRefusal) {
    super('the save changes whether a group is reviewed and was not confirmed');
  }
}

/**
 * The save carried an expected `updatedAt` and the stored group no longer
 * has it (changed or deleted since): nothing is saved.
 */
class GroupChangedError extends Error {
  constructor() {
    super('the group changed since the expected updatedAt');
  }
}

/** A conversion found a group's membership key held: a job or save of the organization is running. */
class GroupMembershipKeysBusyError extends Error {
  constructor() {
    super('a membership key of the converted group or a group referencing it is held');
  }
}

/**
 * The (group, org) membership keys an org group save holds exclusively: the
 * saved group's and those of the groups that reference it, whose members it
 * also re-evaluates (#13917). Taken before the save's group row locks and
 * before any export lock (see the module header).
 */
function orgGroupMembershipKeys(orgId: string, savedId: string, referencing: readonly ReferencingGroup[]) {
  return [savedId, ...referencing.map((row) => row.id)].map((groupId) => ({ groupId, orgId }));
}

const groupChangedRefusal = () => refused(409, {
  error: 'This group was changed after you loaded it, so nothing was saved. Reload it and make your change again.',
  code: ERROR_CODES.GROUP_CHANGED,
});

/**
 * The UPDATE predicate for a save's expected `updatedAt` (`PATCH /groups/:id`,
 * #13450): the stored time at the millisecond precision the API answers with.
 * A row the database stamped (`defaultNow()`) holds microseconds; the API's
 * ISO string truncates them, and so does this comparison. The expected value
 * is any ISO instant; it is rewritten in UTC (`toISOString`) first, because
 * the `::timestamp` cast drops an offset and the column holds UTC wall time.
 * Being the UPDATE's own predicate, the compare and the write are one
 * statement: a concurrent save that commits first makes this one match no row.
 */
export function updatedAtMatches(expectedUpdatedAt: string): SQL {
  const utc = new Date(expectedUpdatedAt).toISOString();
  return sql`date_trunc('milliseconds', ${deviceGroups.updatedAt}) = ${utc}::timestamp`;
}

/** 40P01 deadlock_detected, 40001 serialization_failure. */
const LOCK_RACE_SQLSTATES: ReadonlySet<string> = new Set(['40P01', '40001']);

/**
 * Runs a save's transaction and turns the failures that have an answer into
 * refusals. The catch is outside the savepoint, so the write is undone first.
 */
async function answerSaveFailure<T>(
  orgId: string,
  save: () => Promise<T>,
  groupVisible?: GroupVisible,
): Promise<T | { ok: false; refusal: GroupSaveRefusal }> {
  try {
    return await save();
  } catch (error) {
    // A deadlock or serialization failure, here or while a referencing group
    // was evaluated, a group that started or stopped referencing the saved
    // group during the save, or (saved-filter conversion only) a membership
    // key held by a running job or save: the savepoint is rolled back and the
    // save can be sent again.
    const lockRace = LOCK_RACE_SQLSTATES.has(pgErrorCode(error) ?? '') || error instanceof GroupMembershipKeysBusyError;
    if (lockRace || error instanceof ReferencingGroupsChangedError) {
      console.warn(lockRace
        ? '[groups] a group save lost a lock race; nothing was saved'
        : '[groups] the groups referencing a saved group changed during the save; nothing was saved', { code: pgErrorCode(error) });
      return refused(409, {
        error: 'Another change to these groups\' members ran at the same time, so nothing was saved. Save again.',
        code: ERROR_CODES.GROUP_SAVE_RETRY,
      });
    }
    if (error instanceof FilterQueryTimeoutError) {
      reportFilterPreviewTimeout(orgId);
      return refused(FILTER_PREVIEW_TIMEOUT_STATUS, { ...FILTER_PREVIEW_TIMEOUT_BODY });
    }
    if (error instanceof ReferenceLimitError) return referenceLimitRefusal();
    if (error instanceof GroupChangedError) return groupChangedRefusal();
    if (error instanceof ReviewChangeRefusedError) return { ok: false, refusal: error.refusal };
    if (error instanceof ReferencingGroupEvaluationError) {
      console.error('[groups] a referencing group could not be evaluated; the save was refused', {
        groupId: error.group.id, error: error.cause,
      });
      const named = groupVisible?.(error.group) ? `The group ${JSON.stringify(error.group.name)}` : 'A group';
      return refused(409, {
        error: `${named} has a rule that references this group and could not be evaluated, so nothing was saved. `
          + 'Fix or delete that group, then save again.',
        code: ERROR_CODES.GROUP_REFERENCE_EVALUATION_FAILED,
      });
    }
    throw error;
  }
}

function sameFields(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left);
  const b = new Set(right);
  return a.size === b.size && [...a].every((field) => b.has(field));
}

export interface OrgGroupApplyOptions {
  /**
   * Whether the caller may read and write a referencing group through the
   * groups API (its site ceiling). A referencing group that fails to evaluate
   * is named in the refusal only when it passes, and the save settles a review
   * change on a referencing group only when it passes (#13824 C7). Omitted:
   * no group is named and every referencing group may be settled, as for a
   * caller with every site of the organization.
   */
  groupVisible?: GroupVisible;
  /**
   * The group's `updatedAt` as the caller last read it (an ISO instant). When
   * given, the save writes only if the stored group still has it, and answers
   * 409 GROUP_CHANGED with nothing written otherwise. Omitted, the save is
   * unconditional.
   */
  expectedUpdatedAt?: string;
  /**
   * The caller's confirmations of review changes and who it is. Omitted: no
   * confirmation and not interactive, so any save that moves a group into or
   * out of review is refused.
   */
  review?: ReviewChangeOptions;
}

/** The saved definition can change who is in the group, so whether it is reviewed may change. */
function membershipMayChange(plan: OrgGroupUpdatePlan): boolean {
  return plan.filterChanged || plan.siteChanged || plan.typeBecameDynamic || plan.typeBecameStatic || plan.ruleLess;
}

/**
 * Compares whether the saved group and its referencing groups are reviewed
 * before and after the write. A change needs a confirmation bound to the
 * group's revision before the save; leaving review needs a person. A
 * confirmed change starts the group's admissions afresh: entering review
 * starts with none, and leaving it ends them. Throws to refuse, so the
 * savepoint undoes the write.
 *
 * A change on a group the caller may not change (`mayChange`: a referencing
 * group outside its sites) refuses the whole save before anything is listed
 * or confirmed, so the answer names no such group and none of its admissions
 * end.
 */
async function settleReviewChanges(
  groupIds: readonly string[],
  owner: { orgId: string | null; partnerId: string | null },
  before: ReviewSnapshot,
  review: ReviewChangeOptions | undefined,
  mayChange: (groupId: string) => boolean,
  /** Judge the state after the write by each group's rules alone (a partner-wide group: see updatePartnerDeviceGroup). */
  options: { afterByRuleAlone?: boolean } = {},
): Promise<AppliedReviewChange[]> {
  const after = await readReviewSnapshot(groupIds, { byRuleAlone: options.afterByRuleAlone });
  const changes = reviewChangesBetween(groupIds, before.kinds, after.kinds);
  if (changes.some((change) => !mayChange(change.groupId))) {
    throw new ReviewChangeRefusedError({ status: 403, body: { ...REVIEW_CHANGE_OUTSIDE_ACCESS_BODY } });
  }
  const decision = decideReviewChanges(changes, review?.confirm ?? [], before.revisions, review?.interactive ?? false);
  if (decision.kind === 'confirmation_required') {
    throw new ReviewChangeRefusedError({ status: 409, body: await reviewChangeBody(changes, before, after, review?.consumerReader) });
  }
  if (decision.kind === 'revision_changed') {
    throw new ReviewChangeRefusedError({ status: 409, body: reviewRevisionChangedBody(decision.groupId, decision.currentRevision) });
  }
  if (decision.kind === 'exit_requires_person') {
    throw new ReviewChangeRefusedError({ status: 403, body: { ...REVIEW_EXIT_REQUIRES_PERSON_BODY } });
  }
  const applied: AppliedReviewChange[] = [];
  for (const change of changes) {
    // A partner-wide group that leaves review ends its admissions here too:
    // it still reads as reviewed until its evaluation narrows the stored
    // field list, and with no admitted device it runs on nobody until then.
    applied.push({
      ...change,
      ...owner,
      revision: after.revisions.get(change.groupId.toLowerCase()) ?? 0,
      cleared: await clearGroupAdmissions(change.groupId),
    });
  }
  return applied;
}

/**
 * Writes a planned update, prunes members outside a new site (pinned ones
 * too: a pin never overrides the site boundary), then brings membership in
 * line with the saved definition, including the groups that reference it.
 */
export async function applyOrgGroupUpdate(
  group: OrgDeviceGroupRow,
  plan: OrgGroupUpdatePlan,
  options: OrgGroupApplyOptions = {},
): Promise<{ ok: true; group: DeviceGroupRow; reviewChanges: AppliedReviewChange[] } | { ok: false; refusal: GroupSaveRefusal }> {
  // The write and the membership it implies commit together: inside a held
  // request transaction this runs in a savepoint, so a refusal or failure
  // undoes the write too (an update is idempotent, so it is retryable).
  const graph = [group.id, ...plan.referencing.map((row) => row.id)];
  const watchReview = membershipMayChange(plan);
  // The saved group passed the caller's checks before this call; a referencing
  // group is the caller's to settle only within its site ceiling, judged by
  // the site its row has under the save's lock (the plan read it before the
  // lock, so a move committed in between would otherwise go unseen).
  const referencingIds = new Set(plan.referencing.map((row) => row.id.toLowerCase()));
  let lockedSites: ReadonlyMap<string, string | null> = new Map();
  const mayChange = (groupId: string): boolean => {
    const id = groupId.toLowerCase();
    if (id === group.id.toLowerCase()) return true;
    if (!referencingIds.has(id) || !lockedSites.has(id)) return false;
    return options.groupVisible ? options.groupVisible({ siteId: lockedSites.get(id) ?? null }) : true;
  };
  const saved = await answerSaveFailure(group.orgId, () => withDbTransactionIfHeld(async () => {
    // First, holding nothing: a save that may change members waits here for
    // the re-evaluation jobs evaluating these groups, and keeps later jobs out
    // until it commits (#13917).
    if (membershipMayChange(plan)) await acquireGroupOrgMembershipLocks(orgGroupMembershipKeys(group.orgId, group.id, plan.referencing), 'exclusive');
    // With no referencing group and nothing to compare, the saved row's own
    // UPDATE is the first row lock. A save that may change whether a group is
    // reviewed reads it under the lock first.
    if (plan.referencing.length > 0 || watchReview) lockedSites = await lockSavedAndReferencingGroups(group.id, plan.referencing);
    const reviewBefore = watchReview ? await readReviewSnapshot(graph) : null;

    let prunedDeviceIds: string[] = [];
    let endedAdmissions: EndedAdmission[] = [];
    const updated = await db.transaction(async (tx) => {
      const expected = options.expectedUpdatedAt;
      const [row] = await tx.update(deviceGroups).set(plan.updates)
        .where(expected === undefined ? eq(deviceGroups.id, group.id) : and(eq(deviceGroups.id, group.id), updatedAtMatches(expected)))
        .returning();
      // Thrown, so the savepoint also undoes the referencing groups' field lists.
      if (!row && expected !== undefined) throw new GroupChangedError();
      if (plan.siteChanged && row?.siteId && row.orgId !== null) {
        const pruned = await pruneGroupMembershipsOutsideSite(row.id, row.siteId, row.orgId, tx,
          { deferPeripheralReconciliation: true, group: row });
        prunedDeviceIds = pruned.deviceIds ?? [];
        // Admissions of devices outside the group's new site end with it (#13824).
        endedAdmissions = await deleteGroupAdmissionsOutsideSite(tx, row.id, row.siteId);
      }
      return row;
    });
    if (!updated) return null;
    if (updated.orgId === null) return { updated, prunedDeviceIds, endedAdmissions, reviewChanges: [] };
    const evaluated = await reconcileOrgGroupMembership({ ...updated, orgId: updated.orgId }, plan);
    if (watchReview) await assertReferencingUnchanged(group.id, updated.orgId, plan.referencing);
    const reviewChanges = reviewBefore
      ? await settleReviewChanges(graph, { orgId: updated.orgId, partnerId: null }, reviewBefore, options.review, mayChange)
      : [];
    // An evaluation stamped the row: answer with the stamp.
    return { updated: evaluated ? await readSavedGroup(updated) : updated, prunedDeviceIds, endedAdmissions, reviewChanges };
  }), options.groupVisible);
  if (saved && 'ok' in saved) return saved;
  if (!saved) return refused(500, { error: 'Failed to update group' });
  // Registered once the save is final, so a refused save audits nothing.
  auditEndedAdmissions(saved.endedAdmissions, 'group_site_change');
  auditAppliedReviewChanges(saved.reviewChanges, options.review?.actor);
  for (const change of saved.reviewChanges) schedulePeripheralReconcileForGroupStanding(change.groupId, 'group_review_changed');

  await Promise.all(saved.prunedDeviceIds.map((deviceId) =>
    schedulePeripheralPolicyDevice(deviceId, 'dynamic_membership_changed').catch((error) => {
      console.error(`[groups] failed to schedule peripheral reconciliation for ${deviceId}:`, error);
    })
  ));
  return { ok: true, group: saved.updated, reviewChanges: saved.reviewChanges };
}

/**
 * Brings membership in line with the saved definition, then re-evaluates the
 * groups whose rules reference this group (their membership reads this
 * group's), each after the groups it references.
 */
async function reconcileOrgGroupMembership(updated: OrgDeviceGroupRow, plan: OrgGroupUpdatePlan): Promise<boolean> {
  let removedRuleRows = 0;
  let evaluated = false;
  const ruleLess = isRuleLessDynamicGroup(updated.type, updated.filterConditions);
  if (updated.type === 'dynamic' && !ruleLess) {
    if (plan.filterChanged || plan.siteChanged || plan.typeBecameDynamic) {
      await evaluateGroupMembership(updated.id);
      evaluated = true;
    }
  } else if (ruleLess || plan.typeBecameStatic) {
    removedRuleRows = (await removeRuleDerivedMemberships({ id: updated.id, orgId: updated.orgId })).length;
  }

  const changed = plan.filterChanged || plan.siteChanged || plan.typeBecameDynamic || plan.typeBecameStatic || removedRuleRows > 0;
  if (!changed) return evaluated;
  await reevaluateReferencingGroups(plan.referencing);
  return evaluated;
}

/**
 * Locks the saved group's row and its referencing groups' rows in id order,
 * then brings the referencing groups' field lists up to date under those
 * locks, before any membership write, in the transaction that re-evaluates
 * them. The saved group's row may not exist yet (a conversion's fixed id).
 */
async function lockSavedAndReferencingGroups(savedId: string, referencing: readonly ReferencingGroup[]): Promise<Map<string, string | null>> {
  const locked = await lockGroupRows([savedId, ...referencing.map((row) => row.id)]);
  for (const row of locked) {
    if (row.id === savedId || !row.filterConditions) continue;
    const fields = [...new Set(extractFieldsFromFilter(row.filterConditions as FilterConditionGroup))];
    // Never the write that moves a group out of review: a stale list that
    // still names a device-reported field its rule no longer uses stays, and
    // only a save of that group (with its confirmation) narrows it (#13824 C7).
    if (fields.length > 0 && !sameFields(fields, row.filterFieldsUsed ?? [])
      && !storedFieldListChangesReview(row.filterConditions, row.filterFieldsUsed, fields)) {
      await db.update(deviceGroups).set({ filterFieldsUsed: fields }).where(eq(deviceGroups.id, row.id));
    }
  }
  // Each locked group's site, as it stands until the save commits.
  return new Map(locked.map((row) => [row.id.toLowerCase(), row.siteId]));
}

/**
 * Reads the groups that reference the saved group again, under the save's row
 * locks, and throws ReferencingGroupsChangedError when they are not the
 * plan's. The plan read the organization's rules before the locks, so a group
 * whose rule started referencing the saved group in between was neither
 * locked, re-evaluated nor compared for a review change by this save.
 *
 * Read after the membership writes, not straight after the locks: when both
 * saves change members, the second waits on the organization's export lock
 * until the first commits, so this read also sees a save that committed while
 * this one waited. A save of another group that commits after this read is
 * not seen; it holds no lock this save takes. The read takes no lock, so the
 * lock order is unchanged.
 */
async function assertReferencingUnchanged(savedId: string, orgId: string, planned: readonly ReferencingGroup[]): Promise<void> {
  const current = orderDependentGroups(savedId, groupReferenceGraph(await readOrgRuleGroups(orgId)));
  const plannedIds = new Set(planned.map((row) => row.id.toLowerCase()));
  if (current.length !== plannedIds.size || current.some((id) => !plannedIds.has(id.toLowerCase()))) {
    throw new ReferencingGroupsChangedError();
  }
}

/** Re-evaluates the groups whose rules reference a saved group, in evaluation order. */
async function reevaluateReferencingGroups(referencing: readonly ReferencingGroup[]): Promise<void> {
  if (referencing.length > MAX_DEPENDENT_GROUP_WALK) throw new ReferenceLimitError(referencing.length);
  for (const group of referencing) {
    try {
      await evaluateGroupMembership(group.id);
    } catch (error) {
      if (error instanceof FilterQueryTimeoutError) throw error;
      throw new ReferencingGroupEvaluationError(group, error);
    }
  }
}

export interface OrgGroupUpdateChecks {
  /** Runs after the partner-group reference check, before the new site is validated. */
  request?: Check;
  /** Whether a referencing group that fails to evaluate may be named in the refusal. */
  groupVisible?: GroupVisible;
  /** See `OrgGroupApplyOptions.expectedUpdatedAt`. */
  expectedUpdatedAt?: string;
  /** See `OrgGroupApplyOptions.review`. */
  review?: ReviewChangeOptions;
}

export async function updateOrgDeviceGroup(
  group: OrgDeviceGroupRow,
  patch: OrgGroupPatch,
  checks: OrgGroupUpdateChecks = {},
): Promise<GroupSaveResult> {
  const rule = readRule(patch.filterConditions);
  if (!rule.ok) return rule;
  const refusal = await partnerReferenceRefusal(rule.filter)
    ?? await runCheck(checks.request)
    ?? await siteRefusal(patch.siteId, group.orgId);
  if (refusal) return { ok: false, refusal };

  const planned = await planOrgGroupUpdate(group, patch, { patchRuleReferencesChecked: true });
  if (!planned.ok) return planned;
  const applied = await applyOrgGroupUpdate(group, planned.plan, {
    groupVisible: checks.groupVisible,
    expectedUpdatedAt: checks.expectedUpdatedAt,
    review: checks.review,
  });
  if (!applied.ok) return applied;
  return {
    ok: true, group: applied.group, deviceCount: await countMembers(group.id), addedDeviceIds: [],
    reviewChanges: applied.reviewChanges.map(({ groupId, direction }) => ({ groupId, direction })),
  };
}

// ---------------------------------------------------------------------------
// A saved filter converted into an org-owned dynamic group (#13184 C7)
// ---------------------------------------------------------------------------

/** Why a saved filter cannot become a group as it stands. */
export type ConvertedGroupRefusalReason = 'invalid_filter' | 'partner_group_reference' | 'cycle' | 'id_conflict' | 'reference_limit';

export interface ConvertedOrgGroupInput {
  /** The saved filter's id, kept as the group's id. */
  id: string;
  orgId: string;
  /** The organization's own partner: the only partner whose groups the rule's references are checked against. */
  partnerId: string | null;
  name: string;
  description: string | null;
  /** The saved filter's creator, copied as data. */
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
  filterConditions: unknown;
}

export interface ConvertedOrgGroupPlan {
  filter: FilterConditionGroup;
  filterFieldsUsed: string[];
  /** Groups whose rules reference the id, in evaluation order. */
  referencing: ReferencingGroup[];
}

export type ConvertedOrgGroupCheck =
  | { ok: true; plan: ConvertedOrgGroupPlan }
  | { ok: false; reason: ConvertedGroupRefusalReason; details: string[] };

/** Reads a batch caller already made for `checkConvertedOrgGroup`. */
export interface ConvertedOrgGroupCheckReads {
  /** The organization's rule groups and their reference graph (`orgRuleIndex`). */
  orgIndex?: OrgRuleIndex;
  idTaken?: boolean;
}

const refusedConversion = (reason: ConvertedGroupRefusalReason, details: string[]): ConvertedOrgGroupCheck => ({ ok: false, reason, details });

/**
 * The checks a save of a dynamic org group with this id and rule runs, with
 * no write: the rule's shape and `validateFilter`, the partner-wide group
 * reference refusal, the self-reference and cycle checks over the org's rules,
 * and the referencing-group limit. Also refuses an id any device group
 * already holds, whatever its owner (`deviceGroupIdTaken`, existence only), so
 * the report, the unconverted list and the conversion agree on `id_conflict`.
 * Every other read is filtered by the organization (and partner references by
 * its partner) in the query itself, so it answers the same in system scope as
 * in a request scope that can see the organization.
 *
 * A batch caller may pass what it already read for many rows: `orgIndex`,
 * the organization's rule groups with their reference graph (one read and one
 * build per organization, `orgRuleIndex`), and `idTaken`,
 * this id's answer from one `deviceGroupIdsTakenByAnyOwner` call. Each is read here
 * otherwise.
 */
export async function checkConvertedOrgGroup(
  input: Pick<ConvertedOrgGroupInput, 'id' | 'orgId' | 'partnerId' | 'filterConditions'>,
  options: ConvertedOrgGroupCheckReads = {},
): Promise<ConvertedOrgGroupCheck> {
  const idTaken = options.idTaken ?? (await deviceGroupIdsTakenByAnyOwner([input.id])).has(input.id);
  if (idTaken) return refusedConversion('id_conflict', ['A device group with this id already exists']);

  const shape = parseGroupFilterShape(input.filterConditions);
  if (!shape.ok) return refusedConversion('invalid_filter', MALFORMED_RULE);
  const filter = shape.filter;
  // A stored saved filter's rule: read as it was accepted (#14387).
  const validation = validateFilter(filter, { storedRule: true });
  if (!validation.valid) return refusedConversion('invalid_filter', validation.errors);

  const refs = collectGroupRefs(filter);
  if (refs.size > 0 && input.partnerId) {
    const partnerRefs = await findPartnerOwnedGroupIdsOfPartner([...refs], input.partnerId);
    if (partnerRefs.length > 0) {
      return refusedConversion('partner_group_reference', ['Organization group filters cannot reference partner-wide groups']);
    }
  }
  if (refs.has(input.id)) return refusedConversion('cycle', ['A dynamic group cannot reference itself in its own filter']);

  // A group whose rule already names this id references the new group: the
  // same cycle check and referencing walk a save of this group id runs.
  const { graph, byId, referencedBy } = options.orgIndex ?? orgRuleIndex(await readOrgRuleGroups(input.orgId));
  const cycle = findCycleInGraph(input.id, filter, graph);
  if (cycle) return refusedConversion('cycle', ['Filter creates a membership cycle between dynamic groups']);
  const referencing = orderDependentGroups(input.id, graph, referencedBy).map((id) => {
    const row = byId.get(id)!;
    return { id: row.id, name: row.name, siteId: row.siteId };
  });
  if (referencing.length > MAX_DEPENDENT_GROUP_WALK) {
    return refusedConversion('reference_limit', [REFERENCE_LIMIT_REFUSAL.error]);
  }
  return { ok: true, plan: { filter, filterFieldsUsed: extractFieldsFromFilter(filter), referencing } };
}

export type ConvertedOrgGroupResult =
  | { ok: true; group: DeviceGroupRow; deviceCount: number }
  | { ok: false; reason: ConvertedGroupRefusalReason; details: string[] }
  | { ok: false; refusal: GroupSaveRefusal };

/**
 * Creates the dynamic org group a saved filter converts into, with the saved
 * filter's id, creator, description and timestamps. For the conversion job
 * only (`jobs/savedFilterConversion.ts`): no route reaches it, and it runs only
 * in system scope. It takes no caller checks, because there is no caller.
 *
 * Otherwise it is a create of a dynamic org group: `checkConvertedOrgGroup`,
 * then, in one savepoint of the caller's transaction, the save path's sorted
 * row locks on the id and every referencing group, the insert, the evaluation
 * (which stamps the evaluated revision) and the re-evaluation of the
 * referencing groups. A refusal or a failed evaluation undoes all of it and
 * answers a refusal; nothing is written.
 */
export async function createConvertedOrgDeviceGroup(input: ConvertedOrgGroupInput): Promise<ConvertedOrgGroupResult> {
  if (getCurrentDbAccessContext()?.scope !== 'system') {
    throw new Error('createConvertedOrgDeviceGroup runs only in the saved filter conversion job (system scope)');
  }
  const checked = await checkConvertedOrgGroup(input);
  if (!checked.ok) return checked;
  const { filter, filterFieldsUsed, referencing } = checked.plan;

  return answerSaveFailure(input.orgId, () => withDbTransactionIfHeld(async (): Promise<ConvertedOrgGroupResult> => {
    // The conversion job already holds its organization's row FOR SHARE, which
    // an org merge waits for while it holds the export lock a re-evaluation
    // job may be waiting on. So it never waits for a membership key: a held
    // one makes the row busy, retried later (#13917).
    if (!await tryAcquireGroupOrgMembershipLocksExclusive(orgGroupMembershipKeys(input.orgId, input.id, referencing))) {
      throw new GroupMembershipKeysBusyError();
    }
    await lockSavedAndReferencingGroups(input.id, referencing);
    const [group] = await db.insert(deviceGroups).values({
      id: input.id,
      orgId: input.orgId,
      siteId: null,
      name: input.name,
      description: input.description,
      type: 'dynamic',
      filterConditions: filter,
      filterFieldsUsed,
      createdBy: input.createdBy,
      createdAt: input.createdAt,
      updatedAt: input.updatedAt,
    }).returning();
    if (!group) return refused(500, { error: 'Failed to create group' });
    await evaluateGroupMembership(group.id);
    await reevaluateReferencingGroups(referencing);
    return { ok: true, group: await readSavedGroup(group), deviceCount: await countMembers(group.id) };
  }));
}

// ---------------------------------------------------------------------------
// Partner-owned groups: always dynamic, evaluated per organization after commit
// ---------------------------------------------------------------------------

/**
 * The stored field list for a partner-owned group whose rule changes: the
 * stored list, the old rule's fields and the new rule's fields. An old rule
 * that cannot be read leaves the stored list as it is, plus the new fields.
 */
export function partnerRuleChangeFieldList(
  current: { filterConditions: unknown; filterFieldsUsed: string[] | null } | undefined,
  next: FilterConditionGroup,
): string[] {
  // A stored rule too deep to read adds no fields of its own (the schema's
  // walk would overflow the stack on it); its stored field list still counts.
  const previous = current?.filterConditions && !storedRuleTooDeep(current.filterConditions)
    ? parseGroupFilterShape(current.filterConditions)
    : null;
  return [...new Set([
    ...(current?.filterFieldsUsed ?? []),
    ...(previous?.ok ? extractFieldsFromFilter(previous.filter) : []),
    ...extractFieldsFromFilter(next),
  ])].filter(Boolean);
}

/**
 * A partner group rule from a request, checked as sent (`checkRequestRule`),
 * with the form to store, or the refusal. With `stored`, the stored rule sent
 * back unchanged is read as it was accepted (#14387).
 */
function checkPartnerRule(filter: FilterConditionGroup, options: RequestRuleOptions = {}):
  { ok: true; filter: FilterConditionGroup } | { ok: false; refusal: GroupSaveRefusal } {
  const checked = checkRequestRule(filter, options);
  if (!checked.ok) return { ok: false, refusal: { status: 400, body: { error: 'Invalid filter conditions', details: checked.errors } } };
  const refusal = partnerGroupFilterRefusal(checked.filter);
  return refusal ? { ok: false, refusal: { status: 400, body: refusal } } : { ok: true, filter: checked.filter };
}

/** The caller may write partner-wide state. */
function partnerWriteRefusal(auth: PartnerWriter): GroupSaveRefusal | null {
  return canManagePartnerWidePolicies(auth) ? null : { status: 403, body: { error: PARTNER_WIDE_WRITE_DENIED_MESSAGE } };
}

type PartnerWriter = Pick<AuthContext, 'scope' | 'partnerOrgAccess' | 'partnerId'>;

/** Creates a partner-owned group for the caller's partner. */
export async function createPartnerDeviceGroup(
  auth: PartnerWriter,
  input: { name: string; filterConditions: FilterConditionGroup; description?: string | null; createdBy: string | null },
): Promise<GroupSaveResult> {
  // A partner-owned group belongs to the caller's own partner.
  const denied = partnerWriteRefusal(auth) ?? (auth.partnerId ? null : { status: 403 as const, body: { error: PARTNER_WIDE_WRITE_DENIED_MESSAGE } });
  if (denied) return { ok: false, refusal: denied };
  const partnerId = auth.partnerId!;
  const rule = readRule(input.filterConditions);
  if (!rule.ok) return rule;
  const checked = checkPartnerRule(rule.filter!);
  if (!checked.ok) return checked;
  const filter = checked.filter;
  const [group] = await db.insert(deviceGroups).values({
    orgId: null, partnerId, siteId: null, parentId: null, name: input.name, type: 'dynamic',
    description: input.description ?? null, createdBy: input.createdBy,
    filterConditions: filter, filterFieldsUsed: extractFieldsFromFilter(filter),
    // A new group starts at revision 1 in the state its rule gives it.
    reviewSettledRevision: 1,
  }).returning();
  if (!group) return refused(500, { error: 'Failed to create group' });
  requestPartnerGroupEvaluationAfterCommit(group.id, 'created');
  return { ok: true, group, deviceCount: 0, addedDeviceIds: [] };
}

export async function updatePartnerDeviceGroup(
  auth: PartnerWriter,
  group: DeviceGroupRow,
  patch: { name?: string; description?: string | null; filterConditions?: FilterConditionGroup },
  diagnostics: Record<string, unknown> = {},
  /** See `OrgGroupApplyOptions.expectedUpdatedAt`. */
  expectedUpdatedAt?: string,
  /** See `OrgGroupApplyOptions.review`. */
  review?: ReviewChangeOptions,
): Promise<GroupSaveResult> {
  const denied = partnerWriteRefusal(auth);
  if (denied) return { ok: false, refusal: denied };
  let rule = readRule(patch.filterConditions);
  if (!rule.ok) return rule;
  const updates: Omit<Partial<typeof deviceGroups.$inferInsert>, 'filterRevision' | 'reviewSettledRevision'>
    & { filterRevision?: SQL; reviewSettledRevision?: SQL } = { updatedAt: new Date() };
  if (patch.name !== undefined) updates.name = patch.name;
  if (patch.description !== undefined) updates.description = patch.description;
  let headingSettled = false;
  if (rule.filter) {
    // The edit dialog sends the rule back on every save. A partner group's rule
    // is evaluated later, in the queue, so the stored rule sent back unchanged
    // is read as it was accepted (#14387).
    const checked = checkPartnerRule(rule.filter, { stored: group.filterConditions });
    if (!checked.ok) return checked;
    rule = { ok: true, filter: checked.filter };
    updates.filterConditions = rule.filter;
    updates.filterRevision = sql`${deviceGroups.filterRevision} + 1`;
    // Members keep coming from the old rule until the queued evaluation
    // reaches their organization, so the stored list keeps the old rule's
    // fields as well; a finalize of a complete evaluation narrows it.
    const [current] = await db.select({
      filterConditions: deviceGroups.filterConditions,
      filterFieldsUsed: deviceGroups.filterFieldsUsed,
      filterRevision: deviceGroups.filterRevision,
      reviewSettledRevision: deviceGroups.reviewSettledRevision,
    }).from(deviceGroups).where(eq(deviceGroups.id, group.id)).for('no key update');
    updates.filterFieldsUsed = partnerRuleChangeFieldList(current, checked.filter);
    // This save settles the new revision's review state below; the finalize
    // narrows the stored list only for a revision a save settled.
    updates.reviewSettledRevision = sql`${deviceGroups.filterRevision} + 1`;
    // The save that stored the current rule settled its review state, so the
    // group heads to its current rule's state whatever the union still says.
    headingSettled = current !== undefined && current.reviewSettledRevision === current.filterRevision;
  }
  // A rule change compares whether the group is reviewed before and after the
  // write (#13824 C7), in a savepoint, so a refusal undoes the write. The
  // stored union reads as the old rule's state until the evaluation narrows
  // it, so both sides are the states the group heads to: after, the new
  // rule's alone; before, the current rule's alone when a save settled it,
  // and otherwise what the group reads as now. An exit therefore takes the
  // confirmation, the person and the audit here, and ends the admissions; the
  // group then runs on nobody until the finalize narrows the list. The
  // snapshot is read only on a rule change, after the row lock taken above.
  let saved: { updated: DeviceGroupRow | undefined; reviewChanges: AppliedReviewChange[] };
  try {
    saved = await withDbTransactionIfHeld(async () => {
      const reviewBefore = rule.filter ? await readReviewSnapshot([group.id], { byRuleAlone: headingSettled }) : null;
      const [row] = await db.update(deviceGroups).set(updates)
        .where(expectedUpdatedAt === undefined ? eq(deviceGroups.id, group.id) : and(eq(deviceGroups.id, group.id), updatedAtMatches(expectedUpdatedAt)))
        .returning();
      if (!row || !reviewBefore) return { updated: row, reviewChanges: [] };
      // The graph is the saved group alone (a partner-wide rule references no
      // group), and the caller passed partnerWriteRefusal for it.
      return {
        updated: row,
        reviewChanges: await settleReviewChanges([group.id], { orgId: null, partnerId: row.partnerId }, reviewBefore, review, () => true,
          { afterByRuleAlone: true }),
      };
    });
  } catch (error) {
    if (error instanceof ReviewChangeRefusedError) return { ok: false, refusal: error.refusal };
    if (LOCK_RACE_SQLSTATES.has(pgErrorCode(error) ?? '')) {
      console.warn('[groups] a partner group save lost a lock race; nothing was saved', { code: pgErrorCode(error) });
      return refused(409, {
        error: 'Another change to these groups\' members ran at the same time, so nothing was saved. Save again.',
        code: ERROR_CODES.GROUP_SAVE_RETRY,
      });
    }
    throw error;
  }
  const updated = saved.updated;
  // Nothing was written before this UPDATE, so a refusal leaves the group as it was.
  if (!updated && expectedUpdatedAt !== undefined) return groupChangedRefusal();
  if (!updated) {
    console.error('[groups] partner group update returned no row', { groupId: group.id, ...diagnostics });
    return refused(404, { error: 'Group not found' });
  }
  auditAppliedReviewChanges(saved.reviewChanges, review?.actor);
  for (const change of saved.reviewChanges) schedulePeripheralReconcileForGroupStanding(change.groupId, 'group_review_changed');
  if (rule.filter) requestPartnerGroupEvaluationAfterCommit(group.id, 'filter_updated');
  return { ok: true, group: updated, deviceCount: 0, addedDeviceIds: [] };
}
