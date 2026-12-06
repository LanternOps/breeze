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
 * Locks (READ COMMITTED, the request transaction's level): before the first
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
 * (`jobs/partnerGroupEvaluationJobs.ts`).
 */
import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { ERROR_CODES } from '@breeze/shared';
import { db, withDbTransactionIfHeld } from '../db';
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
  partnerGroupFilterRefusal,
  readOrgRuleGroups,
  type OrgRuleGroup,
} from './groupFilterRefs';
import {
  addManualGroupMemberships,
  evaluateGroupMembership,
  pruneGroupMembershipsOutsideSite,
  removeRuleDerivedMemberships,
  validateManualMembershipDevices,
} from './groupMembership';
import { parseGroupFilterShape } from './deviceGroupFilterShape';
import { requestPartnerGroupEvaluationAfterCommit } from '../jobs/partnerGroupEvaluationJobs';
import { schedulePeripheralPolicyDevice } from '../jobs/peripheralJobs';
import { canManagePartnerWidePolicies, PARTNER_WIDE_WRITE_DENIED_MESSAGE } from './partnerWideAccess';
import { pgErrorCode } from '../utils/pgErrors';
import type { AuthContext } from '../middleware/auth';

export type DeviceGroupRow = typeof deviceGroups.$inferSelect;
export type OrgDeviceGroupRow = DeviceGroupRow & { orgId: string };

/** A refused save: the status and body the REST routes answer with. */
export interface GroupSaveRefusal {
  status: 400 | 403 | 404 | 409 | 422 | 500;
  body: Record<string, unknown>;
}

export type GroupSaveResult =
  | { ok: true; group: DeviceGroupRow; deviceCount: number; addedDeviceIds: string[] }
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
  const filter = rule.filter ?? null;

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
    const validation = validateFilter(filter);
    if (!validation.valid) return invalidRule(validation.errors);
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
  const rule = readRule(patch.filterConditions);
  if (!rule.ok) return rule;
  const effectiveType = patch.type ?? group.type;
  const siteChanged = patch.siteId !== undefined && patch.siteId !== group.siteId;
  const filterChanged = patch.filterConditions !== undefined;
  const typeBecameDynamic = effectiveType === 'dynamic' && group.type !== 'dynamic';
  const typeBecameStatic = effectiveType === 'static' && group.type === 'dynamic';
  const savedFilter = filterChanged ? (rule.filter ?? null) : (group.filterConditions ?? null);
  const ruleLess = isRuleLessDynamicGroup(effectiveType, savedFilter);

  // The rule this save puts into effect: a new rule, or the stored rule when
  // the type becomes dynamic. It gets every check a new rule gets.
  let activated: FilterConditionGroup | null = null;
  let filterFieldsUsed: string[] | undefined;
  if (filterChanged && rule.filter) {
    const validation = validateFilter(rule.filter);
    if (!validation.valid) return invalidRule(validation.errors);
    filterFieldsUsed = extractFieldsFromFilter(rule.filter);
    if (effectiveType === 'dynamic') activated = rule.filter;
  } else if (filterChanged) {
    filterFieldsUsed = [];
  } else if (typeBecameDynamic && !isRuleLessDynamicGroup(effectiveType, group.filterConditions)) {
    const stored = parseGroupFilterShape(group.filterConditions);
    if (!stored.ok) return invalidRule(MALFORMED_RULE);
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
  if (filterChanged || siteChanged || typeBecameDynamic) updates.filterRevision = sql`${deviceGroups.filterRevision} + 1`;

  return { ok: true, plan: { updates, siteChanged, filterChanged, typeBecameDynamic, typeBecameStatic, ruleLess, referencing } };
}

/** A referencing group failed to evaluate; the save is refused and rolled back. */
class ReferencingGroupEvaluationError extends Error {
  constructor(readonly group: ReferencingGroup, cause: unknown) {
    super(`referencing group ${group.id} could not be evaluated`, { cause });
  }
}

/** More groups reference the saved group than one save re-evaluates. */
class ReferenceLimitError extends Error {
  constructor(readonly count: number) {
    super(`${count} referencing groups exceed the save limit`);
  }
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
    // was evaluated: the savepoint is rolled back and the save can be sent again.
    if (LOCK_RACE_SQLSTATES.has(pgErrorCode(error) ?? '')) {
      console.warn('[groups] a group save lost a lock race; nothing was saved', { code: pgErrorCode(error) });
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

/**
 * Locks the given group rows FOR NO KEY UPDATE in id order and returns them.
 * This serializes two saves of the same groups, and still lets a membership
 * writer that holds the org's export lock insert a membership row (its
 * foreign key check takes a key-share lock on the group row).
 *
 * Every whole-group evaluation outside a save (the org-group evaluation queue)
 * takes its group's row lock here first, in its own transaction: the
 * evaluation stamps the group row after its membership writes, so a row lock
 * taken there would come after the export lock a save waits for while holding
 * the row.
 */
export async function lockGroupRows(ids: string[]) {
  return db.select({ id: deviceGroups.id, filterConditions: deviceGroups.filterConditions, filterFieldsUsed: deviceGroups.filterFieldsUsed })
    .from(deviceGroups)
    .where(inArray(deviceGroups.id, ids))
    .orderBy(asc(deviceGroups.id))
    .for('no key update');
}

function sameFields(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left);
  const b = new Set(right);
  return a.size === b.size && [...a].every((field) => b.has(field));
}

export interface OrgGroupApplyOptions {
  /** Whether a referencing group that fails to evaluate may be named in the refusal. */
  groupVisible?: GroupVisible;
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
): Promise<{ ok: true; group: DeviceGroupRow } | { ok: false; refusal: GroupSaveRefusal }> {
  // The write and the membership it implies commit together: inside a held
  // request transaction this runs in a savepoint, so a refusal or failure
  // undoes the write too (an update is idempotent, so it is retryable).
  const saved = await answerSaveFailure(group.orgId, () => withDbTransactionIfHeld(async () => {
    // With no referencing group, the saved row's own UPDATE is the first lock.
    const locked = plan.referencing.length > 0 ? await lockGroupRows([group.id, ...plan.referencing.map((row) => row.id)]) : [];
    // Referencing groups' field lists, brought up to date under their row
    // locks and before any membership write, in the transaction that
    // re-evaluates them.
    for (const row of locked) {
      if (row.id === group.id || !row.filterConditions) continue;
      const fields = [...new Set(extractFieldsFromFilter(row.filterConditions as FilterConditionGroup))];
      if (fields.length > 0 && !sameFields(fields, row.filterFieldsUsed ?? [])) {
        await db.update(deviceGroups).set({ filterFieldsUsed: fields }).where(eq(deviceGroups.id, row.id));
      }
    }

    let prunedDeviceIds: string[] = [];
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx.update(deviceGroups).set(plan.updates).where(eq(deviceGroups.id, group.id)).returning();
      if (plan.siteChanged && row?.siteId && row.orgId !== null) {
        const pruned = await pruneGroupMembershipsOutsideSite(row.id, row.siteId, row.orgId, tx,
          { deferPeripheralReconciliation: true, group: row });
        prunedDeviceIds = pruned.deviceIds ?? [];
      }
      return row;
    });
    if (!updated) return null;
    if (updated.orgId === null) return { updated, prunedDeviceIds };
    const evaluated = await reconcileOrgGroupMembership({ ...updated, orgId: updated.orgId }, plan);
    // An evaluation stamped the row: answer with the stamp.
    return { updated: evaluated ? await readSavedGroup(updated) : updated, prunedDeviceIds };
  }), options.groupVisible);
  if (saved && 'ok' in saved) return saved;
  if (!saved) return refused(500, { error: 'Failed to update group' });

  await Promise.all(saved.prunedDeviceIds.map((deviceId) =>
    schedulePeripheralPolicyDevice(deviceId, 'dynamic_membership_changed').catch((error) => {
      console.error(`[groups] failed to schedule peripheral reconciliation for ${deviceId}:`, error);
    })
  ));
  return { ok: true, group: saved.updated };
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
  if (plan.referencing.length > MAX_DEPENDENT_GROUP_WALK) throw new ReferenceLimitError(plan.referencing.length);
  for (const referencing of plan.referencing) {
    try {
      await evaluateGroupMembership(referencing.id);
    } catch (error) {
      if (error instanceof FilterQueryTimeoutError) throw error;
      throw new ReferencingGroupEvaluationError(referencing, error);
    }
  }
  return evaluated;
}

export interface OrgGroupUpdateChecks {
  /** Runs after the partner-group reference check, before the new site is validated. */
  request?: Check;
  /** Whether a referencing group that fails to evaluate may be named in the refusal. */
  groupVisible?: GroupVisible;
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
  const applied = await applyOrgGroupUpdate(group, planned.plan, { groupVisible: checks.groupVisible });
  if (!applied.ok) return applied;
  return { ok: true, group: applied.group, deviceCount: await countMembers(group.id), addedDeviceIds: [] };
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
  const previous = current?.filterConditions ? parseGroupFilterShape(current.filterConditions) : null;
  return [...new Set([
    ...(current?.filterFieldsUsed ?? []),
    ...(previous?.ok ? extractFieldsFromFilter(previous.filter) : []),
    ...extractFieldsFromFilter(next),
  ])].filter(Boolean);
}

function partnerRuleRefusal(filter: FilterConditionGroup): GroupSaveRefusal | null {
  const validation = validateFilter(filter);
  if (!validation.valid) return { status: 400, body: { error: 'Invalid filter conditions', details: validation.errors } };
  const refusal = partnerGroupFilterRefusal(filter);
  return refusal ? { status: 400, body: refusal } : null;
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
  const filter = rule.filter!;
  const refusal = partnerRuleRefusal(filter);
  if (refusal) return { ok: false, refusal };
  const [group] = await db.insert(deviceGroups).values({
    orgId: null, partnerId, siteId: null, parentId: null, name: input.name, type: 'dynamic',
    description: input.description ?? null, createdBy: input.createdBy,
    filterConditions: filter, filterFieldsUsed: extractFieldsFromFilter(filter),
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
): Promise<GroupSaveResult> {
  const denied = partnerWriteRefusal(auth);
  if (denied) return { ok: false, refusal: denied };
  const rule = readRule(patch.filterConditions);
  if (!rule.ok) return rule;
  const updates: Omit<Partial<typeof deviceGroups.$inferInsert>, 'filterRevision'> & { filterRevision?: SQL } = { updatedAt: new Date() };
  if (patch.name !== undefined) updates.name = patch.name;
  if (patch.description !== undefined) updates.description = patch.description;
  if (rule.filter) {
    const refusal = partnerRuleRefusal(rule.filter);
    if (refusal) return { ok: false, refusal };
    updates.filterConditions = rule.filter;
    updates.filterRevision = sql`${deviceGroups.filterRevision} + 1`;
    // Members keep coming from the old rule until the queued evaluation
    // reaches their organization, so the stored list keeps the old rule's
    // fields as well; a finalize of a complete evaluation narrows it.
    const [current] = await db.select({ filterConditions: deviceGroups.filterConditions, filterFieldsUsed: deviceGroups.filterFieldsUsed })
      .from(deviceGroups).where(eq(deviceGroups.id, group.id)).for('no key update');
    updates.filterFieldsUsed = partnerRuleChangeFieldList(current, rule.filter);
  }
  const [updated] = await db.update(deviceGroups).set(updates).where(eq(deviceGroups.id, group.id)).returning();
  if (!updated) {
    console.error('[groups] partner group update returned no row', { groupId: group.id, ...diagnostics });
    return refused(404, { error: 'Group not found' });
  }
  if (rule.filter) requestPartnerGroupEvaluationAfterCommit(group.id, 'filter_updated');
  return { ok: true, group: updated, deviceCount: 0, addedDeviceIds: [] };
}
