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
 * every caller refuses the same input for the same reason.
 *
 * Membership after a save:
 * - an org-owned dynamic group with a rule is evaluated in the request;
 * - an org-owned dynamic group with no rule keeps only its pinned devices;
 * - an org-owned group converted from dynamic to static keeps only its pinned
 *   devices, since every other row was put there by the rule;
 * - a partner-owned group is evaluated after commit, per organization;
 * - when an org-owned group's rule, type or site changes, the org groups whose
 *   rules reference it are re-evaluated too, transitively and bounded
 *   (`MAX_DEPENDENT_GROUP_WALK`).
 *
 * An org-owned group's write and its membership commit together: inside a
 * held request transaction they run in one savepoint, so a failed evaluation
 * undoes the write as well and the error propagates.
 */
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { ERROR_CODES } from '@breeze/shared';
import { db, withDbTransactionIfHeld } from '../db';
import { deviceGroupMemberships, deviceGroups, sites } from '../db/schema';
import { extractFieldsFromFilter, validateFilter, type FilterConditionGroup } from './filterEngine';
import {
  findCycleForSave,
  findDependentGroups,
  findPartnerGroupRefs,
  MAX_DEPENDENT_GROUP_WALK,
  partnerGroupFilterRefusal,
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

export type DeviceGroupRow = typeof deviceGroups.$inferSelect;
export type OrgDeviceGroupRow = DeviceGroupRow & { orgId: string };

/** A refused save: the status and body the REST routes answer with. */
export interface GroupSaveRefusal {
  status: 400 | 403 | 404 | 500;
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

async function runCheck(check: Check | undefined): Promise<GroupSaveRefusal | null> {
  return check ? check() : null;
}

// ---------------------------------------------------------------------------
// Org-owned groups
// ---------------------------------------------------------------------------

export interface OrgGroupCreateInput {
  orgId: string;
  name: string;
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
  return withDbTransactionIfHeld(async (): Promise<GroupSaveResult> => {
    const [group] = await db.insert(deviceGroups).values({
      orgId: input.orgId,
      siteId: input.siteId,
      name: input.name,
      type: input.type,
      rules: input.rules,
      filterConditions: filter,
      filterFieldsUsed,
      parentId: input.parentId,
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
    }
    return { ok: true, group, deviceCount, addedDeviceIds };
  });
}

export interface OrgGroupPatch {
  name?: string;
  siteId?: string | null;
  type?: 'static' | 'dynamic';
  rules?: unknown;
  /** `null` clears the rule; omitted leaves it as it is. */
  filterConditions?: FilterConditionGroup | null;
  parentId?: string | null;
}

export interface OrgGroupUpdatePlan {
  updates: Record<string, unknown>;
  siteChanged: boolean;
  filterChanged: boolean;
  typeBecameDynamic: boolean;
  typeBecameStatic: boolean;
}

/**
 * Checks a patch against the group's definition and builds the row update.
 * Shared by the update below and the legacy route, which runs its own
 * request checks first.
 */
export async function planOrgGroupUpdate(
  group: OrgDeviceGroupRow,
  patch: OrgGroupPatch,
): Promise<{ ok: true; plan: OrgGroupUpdatePlan } | { ok: false; refusal: GroupSaveRefusal }> {
  const rule = readRule(patch.filterConditions);
  if (!rule.ok) return rule;
  const effectiveType = patch.type ?? group.type;
  const siteChanged = patch.siteId !== undefined && patch.siteId !== group.siteId;
  const filterChanged = patch.filterConditions !== undefined;
  const typeBecameDynamic = effectiveType === 'dynamic' && group.type !== 'dynamic';
  const typeBecameStatic = effectiveType === 'static' && group.type === 'dynamic';

  let filterFieldsUsed: string[] | undefined;
  if (filterChanged && rule.filter) {
    const validation = validateFilter(rule.filter);
    if (!validation.valid) return invalidRule(validation.errors);
    filterFieldsUsed = extractFieldsFromFilter(rule.filter);
  } else if (filterChanged) {
    filterFieldsUsed = [];
  } else if (typeBecameDynamic && group.filterConditions !== null && group.filterConditions !== undefined) {
    // The stored rule goes into effect: it gets the checks a new rule gets.
    const stored = parseGroupFilterShape(group.filterConditions);
    if (!stored.ok) return invalidRule(MALFORMED_RULE);
    const validation = validateFilter(stored.filter);
    if (!validation.valid) return invalidRule(validation.errors);
    filterFieldsUsed = extractFieldsFromFilter(stored.filter);
  }

  // A dynamic group may not reference itself or form a membership cycle with
  // other dynamic groups. Also checked when only the type becomes dynamic,
  // since the stored rule then goes into effect. Check-then-write is not
  // atomic: two concurrent edits can still close a cycle between them.
  const filterToCheck = filterChanged ? rule.filter : (typeBecameDynamic ? group.filterConditions : null);
  if (effectiveType === 'dynamic' && filterToCheck) {
    const cycle = await findCycleForSave(group.orgId, group.id, filterToCheck);
    if (cycle) {
      return invalidRule([cycle.length === 2
        ? 'A dynamic group cannot reference itself in its own filter'
        : 'Filter creates a membership cycle between dynamic groups']);
    }
  }

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (patch.name !== undefined) updates.name = patch.name;
  if (patch.siteId !== undefined) updates.siteId = patch.siteId;
  if (patch.type !== undefined) updates.type = patch.type;
  if (patch.rules !== undefined) updates.rules = patch.rules;
  if (patch.parentId !== undefined) updates.parentId = patch.parentId;
  if (filterChanged) updates.filterConditions = rule.filter ?? null;
  if (filterFieldsUsed !== undefined) updates.filterFieldsUsed = filterFieldsUsed;

  return { ok: true, plan: { updates, siteChanged, filterChanged, typeBecameDynamic, typeBecameStatic } };
}

/**
 * Writes a planned update, prunes members outside a new site (pinned ones
 * too: a pin never overrides the site boundary), then brings membership in
 * line with the saved definition. Returns null when the row was not updated.
 */
export async function applyOrgGroupUpdate(
  group: OrgDeviceGroupRow,
  plan: OrgGroupUpdatePlan,
): Promise<DeviceGroupRow | null> {
  // The write and the membership it implies commit together: inside a held
  // request transaction this runs in a savepoint, so a failure undoes the
  // write too and propagates (an update is idempotent, so it is retryable).
  const saved = await withDbTransactionIfHeld(async () => {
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
    if (updated.orgId !== null) await reconcileOrgGroupMembership({ ...updated, orgId: updated.orgId }, plan);
    return { updated, prunedDeviceIds };
  });
  if (!saved) return null;

  await Promise.all(saved.prunedDeviceIds.map((deviceId) =>
    schedulePeripheralPolicyDevice(deviceId, 'dynamic_membership_changed').catch((error) => {
      console.error(`[groups] failed to schedule peripheral reconciliation for ${deviceId}:`, error);
    })
  ));
  return saved.updated;
}

/**
 * Brings membership in line with the saved definition, then re-evaluates the
 * groups whose rules reference this group (their membership reads this
 * group's), nearest first and bounded.
 */
async function reconcileOrgGroupMembership(updated: OrgDeviceGroupRow, plan: OrgGroupUpdatePlan): Promise<void> {
  if (updated.type === 'dynamic') {
    if (updated.filterConditions) {
      if (plan.filterChanged || plan.siteChanged || plan.typeBecameDynamic) await evaluateGroupMembership(updated.id);
    } else if (plan.filterChanged || plan.typeBecameDynamic) {
      await removeRuleDerivedMemberships({ id: updated.id, orgId: updated.orgId });
    }
  } else if (plan.typeBecameStatic) {
    await removeRuleDerivedMemberships({ id: updated.id, orgId: updated.orgId });
  }

  if (!(plan.filterChanged || plan.siteChanged || plan.typeBecameDynamic || plan.typeBecameStatic)) return;
  const dependents = await findDependentGroups(updated.orgId, updated.id);
  if (dependents.truncated) {
    console.warn('[groups] referencing-group re-evaluation stopped at its bound', {
      evaluated: dependents.groupIds.length, referencing: dependents.reachable, bound: MAX_DEPENDENT_GROUP_WALK,
    });
  }
  for (const dependentId of dependents.groupIds) await evaluateGroupMembership(dependentId);
}

export interface OrgGroupUpdateChecks {
  /** Runs after the partner-group reference check, before the new site is validated. */
  request?: Check;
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

  const planned = await planOrgGroupUpdate(group, patch);
  if (!planned.ok) return planned;
  const updated = await applyOrgGroupUpdate(group, planned.plan);
  if (!updated) return refused(500, { error: 'Failed to update group' });
  return { ok: true, group: updated, deviceCount: await countMembers(group.id), addedDeviceIds: [] };
}

// ---------------------------------------------------------------------------
// Partner-owned groups: always dynamic, evaluated per organization after commit
// ---------------------------------------------------------------------------

function partnerRuleRefusal(filter: FilterConditionGroup): GroupSaveRefusal | null {
  const validation = validateFilter(filter);
  if (!validation.valid) return { status: 400, body: { error: 'Invalid filter conditions', details: validation.errors } };
  const refusal = partnerGroupFilterRefusal(filter);
  return refusal ? { status: 400, body: refusal } : null;
}

export async function createPartnerDeviceGroup(
  partnerId: string,
  input: { name: string; filterConditions: FilterConditionGroup },
): Promise<GroupSaveResult> {
  const rule = readRule(input.filterConditions);
  if (!rule.ok) return rule;
  const filter = rule.filter!;
  const refusal = partnerRuleRefusal(filter);
  if (refusal) return { ok: false, refusal };
  const [group] = await db.insert(deviceGroups).values({
    orgId: null, partnerId, siteId: null, parentId: null, name: input.name, type: 'dynamic',
    filterConditions: filter, filterFieldsUsed: extractFieldsFromFilter(filter),
  }).returning();
  if (!group) return refused(500, { error: 'Failed to create group' });
  requestPartnerGroupEvaluationAfterCommit(group.id, 'created');
  return { ok: true, group, deviceCount: 0, addedDeviceIds: [] };
}

export async function updatePartnerDeviceGroup(
  group: DeviceGroupRow,
  patch: { name?: string; filterConditions?: FilterConditionGroup },
  diagnostics: Record<string, unknown> = {},
): Promise<GroupSaveResult> {
  const rule = readRule(patch.filterConditions);
  if (!rule.ok) return rule;
  const updates: Omit<Partial<typeof deviceGroups.$inferInsert>, 'filterRevision'> & { filterRevision?: SQL } = { updatedAt: new Date() };
  if (patch.name !== undefined) updates.name = patch.name;
  if (rule.filter) {
    const refusal = partnerRuleRefusal(rule.filter);
    if (refusal) return { ok: false, refusal };
    updates.filterConditions = rule.filter;
    updates.filterFieldsUsed = extractFieldsFromFilter(rule.filter);
    updates.filterRevision = sql`${deviceGroups.filterRevision} + 1`;
  }
  const [updated] = await db.update(deviceGroups).set(updates).where(eq(deviceGroups.id, group.id)).returning();
  if (!updated) {
    console.error('[groups] partner group update returned no row', { groupId: group.id, ...diagnostics });
    return refused(404, { error: 'Group not found' });
  }
  if (rule.filter) requestPartnerGroupEvaluationAfterCommit(group.id, 'filter_updated');
  return { ok: true, group: updated, deviceCount: 0, addedDeviceIds: [] };
}
