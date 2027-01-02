/**
 * The one write path for a disaster-recovery plan and its groups.
 *
 * A DR execution runs exactly the definition captured when it was created —
 * for an approved execution, the definition its approval digest covered
 * (drPlanDefinition.ts). Every change to a plan or its groups therefore runs
 * here, inside the caller's transaction, and:
 *
 *   1. locks the plan row (`SELECT … FOR UPDATE`). Execution creation
 *      (drExecutionService.createDrExecutionAndEnqueue) reads the definition
 *      under the same lock, so a change and an execution start never
 *      interleave: one waits for the other to commit;
 *   2. refuses while an execution of the plan is pending or running;
 *   3. moves the plan revision (`dr_plans.updated_at`) in the same
 *      transaction, so an approval pinned before the change no longer matches.
 *
 * It also keeps group dependencies inside the plan: `depends_on_group_id` is
 * a plain foreign key (not limited to the plan or org, and not subject to
 * row-level security), so a predecessor must be another group of the same
 * plan, and a group that others depend on is not deleted. A predecessor also
 * runs before the group: the order number and the dependency both hold a group
 * back, so a predecessor that runs later would leave the two waiting for each
 * other. A plan stored that way stays readable and otherwise editable.
 *
 * A new plan is written together with its groups in one transaction
 * (`createDrPlan`), so a refused group leaves neither.
 *
 * Callers: the HTTP routes (routes/dr.ts) and the AI/MCP `manage_dr_plan` tool
 * (aiToolsDR.ts). Authorization of the caller and of the devices it names
 * stays with each caller; this module owns only the consistency of the write,
 * which includes the form of the device list (drRecoveredDevices).
 */
import { and, eq, inArray } from 'drizzle-orm';
import { isPgForeignKeyViolationCode } from '../utils/pgErrors';
import { db, withDbTransaction } from '../db';
import { drExecutions, drPlanGroups, drPlans } from '../db/schema';
import { drRecoveredDevices } from './drGroupDevices';
import { drStepTypeOf, isDrStepTypeHidden } from './drStepFeature';

export const DR_PLAN_EXECUTION_IN_PROGRESS = 'dr_plan_execution_in_progress';
export const DEPENDS_ON_GROUP_DENIED = 'dependsOnGroupId must reference another group in the same DR plan';
export const DEPENDENCY_RUNS_LATER_MESSAGE =
  'A recovery group can only depend on a group that runs before it. Change the order of the groups, or the dependency.';
export const GROUP_HAS_DEPENDENTS_MESSAGE =
  'Another recovery group depends on this group. Change or remove that dependency first.';

/** Execution statuses during which a plan's definition is in use. */
export const DR_EXECUTION_ACTIVE_STATUSES = ['pending', 'running'] as const;

export type DrPlanRow = typeof drPlans.$inferSelect;
export type DrPlanGroupRow = typeof drPlanGroups.$inferSelect;

export type DrPlanChanges = Partial<
  Pick<DrPlanRow, 'name' | 'description' | 'status' | 'rpoTargetMinutes' | 'rtoTargetMinutes'>
>;

export type DrPlanGroupValues = {
  name: string;
  sequence?: number;
  dependsOnGroupId?: string | null;
  devices?: string[];
  restoreConfig?: Record<string, unknown>;
  estimatedDurationMinutes?: number | null;
};

export type DrPlanGroupChanges = Partial<DrPlanGroupValues>;

export type DrPlanWriteResult<T> =
  | { status: 'written'; row: T }
  | { status: 'plan_not_found' }
  | { status: 'group_not_found' }
  | { status: 'execution_in_progress' }
  /** The predecessor is not another group of the same plan. */
  | { status: 'invalid_dependency' }
  /** The write would leave a group depending on one that runs after it. */
  | { status: 'dependency_runs_later' }
  /** Another group depends on the group being deleted. */
  | { status: 'group_has_dependents' }
  /** The group would be left on a step type whose feature is hidden and not previewed (drStepFeature.ts). */
  | { status: 'step_type_unavailable' };

type Refusal = Exclude<DrPlanWriteResult<never>, { status: 'written' }>;

/** Thrown inside the transaction so a refusal rolls back anything already written. */
class DrPlanWriteRefused extends Error {
  constructor(readonly result: Refusal) {
    super(result.status);
    this.name = 'DrPlanWriteRefused';
  }
}

/**
 * Lock the plan row for the rest of the caller's transaction and refuse while
 * an execution is pending or running.
 */
async function lockPlanForWrite(planId: string, orgId: string): Promise<void> {
  const [plan] = await db
    .select({ id: drPlans.id })
    .from(drPlans)
    .where(and(eq(drPlans.id, planId), eq(drPlans.orgId, orgId)))
    .limit(1)
    .for('update');
  if (!plan) throw new DrPlanWriteRefused({ status: 'plan_not_found' });

  const [active] = await db
    .select({ id: drExecutions.id })
    .from(drExecutions)
    .where(and(
      eq(drExecutions.planId, planId),
      inArray(drExecutions.status, [...DR_EXECUTION_ACTIVE_STATUSES]),
    ))
    .limit(1);
  if (active) throw new DrPlanWriteRefused({ status: 'execution_in_progress' });
}

type GroupOrder = { id?: string; sequence?: number; dependsOnGroupId?: string | null };

/**
 * Refuse a write that leaves the written group with a predecessor that is not
 * another group of this plan and org, or that runs later; or that puts it behind
 * a group depending on it. Groups with one order number may depend on each other
 * unless they form a circle. An undefined field of `next` keeps its stored value. Runs under the plan lock, so no group can be
 * deleted, moved or reordered between this check and the write.
 */
async function assertDependencyOrder(
  next: GroupOrder,
  planId: string,
  orgId: string,
): Promise<void> {
  if (next.dependsOnGroupId && next.dependsOnGroupId === next.id) {
    throw new DrPlanWriteRefused({ status: 'invalid_dependency' });
  }
  // Neither a new predecessor nor a new place in the order.
  if (!next.dependsOnGroupId && (next.id === undefined || next.sequence === undefined)) return;

  const groups = await db
    .select({ id: drPlanGroups.id, sequence: drPlanGroups.sequence, dependsOnGroupId: drPlanGroups.dependsOnGroupId })
    .from(drPlanGroups)
    .where(and(eq(drPlanGroups.planId, planId), eq(drPlanGroups.orgId, orgId)));
  const byId = new Map(groups.map((group) => [group.id, group]));
  if (next.dependsOnGroupId && !byId.has(next.dependsOnGroupId)) {
    throw new DrPlanWriteRefused({ status: 'invalid_dependency' });
  }

  const self = next.id === undefined ? undefined : byId.get(next.id);
  const sequence = next.sequence ?? self?.sequence ?? 0;
  const predecessorId = next.dependsOnGroupId === undefined ? self?.dependsOnGroupId : next.dependsOnGroupId;
  const predecessor = predecessorId ? byId.get(predecessorId) : undefined;
  const runsLater = (predecessor !== undefined && predecessor.sequence > sequence)
    || (self !== undefined && groups.some((group) => group.dependsOnGroupId === self.id && group.sequence < sequence));

  let inCircle = false;
  const seen = new Set<string>();
  for (let at = predecessor; self && at && !seen.has(at.id); at = byId.get(at.dependsOnGroupId ?? '')) {
    if (at.id === self.id) inCircle = true;
    seen.add(at.id);
  }
  if (runsLater || inCircle) throw new DrPlanWriteRefused({ status: 'dependency_runs_later' });
}

/**
 * Refuse a change that moves a group TO a step type whose feature is hidden and
 * not previewed. A group that already stores that step type keeps it, so a plan
 * saved while the feature was previewed stays editable (name, devices, order and
 * other config); execution start still refuses to run it. Runs under the plan
 * lock, so the stored step type cannot change between this read and the write.
 */
async function assertStepTypeChangeAllowed(
  restoreConfig: Record<string, unknown> | undefined,
  planId: string,
  orgId: string,
  groupId: string,
): Promise<void> {
  if (restoreConfig === undefined || !isDrStepTypeHidden(restoreConfig)) return;
  const [stored] = await db
    .select({ restoreConfig: drPlanGroups.restoreConfig })
    .from(drPlanGroups)
    .where(and(
      eq(drPlanGroups.id, groupId),
      eq(drPlanGroups.planId, planId),
      eq(drPlanGroups.orgId, orgId),
    ))
    .limit(1);
  if (!stored) throw new DrPlanWriteRefused({ status: 'group_not_found' });
  if (drStepTypeOf(stored.restoreConfig) !== drStepTypeOf(restoreConfig)) {
    throw new DrPlanWriteRefused({ status: 'step_type_unavailable' });
  }
}

/** The Postgres error code of a driver error, however it was wrapped. */
function pgErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === 'string') return direct;
  const cause = (error as { cause?: { code?: unknown } }).cause;
  return typeof cause?.code === 'string' ? cause.code : null;
}

/** Move the plan revision. A zero-row update (row hidden from this scope) refuses the write. */
async function touchPlanRevision(planId: string, orgId: string, revisedAt: Date): Promise<void> {
  const touched = await db
    .update(drPlans)
    .set({ updatedAt: revisedAt })
    .where(and(eq(drPlans.id, planId), eq(drPlans.orgId, orgId)))
    .returning({ id: drPlans.id });
  if (touched.length === 0) throw new DrPlanWriteRefused({ status: 'plan_not_found' });
}

/**
 * Run `write` under the plan lock, with the revision moved in the same
 * transaction. `write` returns null when its target row is gone; that rolls
 * back the revision move and reports `missing`.
 *
 * `withDbTransaction` runs all of it in a savepoint of the caller's
 * transaction, so a foreign-key failure stops there and the caller's
 * transaction stays usable. `onForeignKeyViolation` maps that failure to a
 * refusal; the catch must stay outside the savepoint (#11203).
 */
async function writeUnderPlanLock<T>(
  planId: string,
  orgId: string,
  missing: Refusal,
  write: (revisedAt: Date) => Promise<T | null | undefined>,
  options: { movesRevision?: boolean; onForeignKeyViolation?: Refusal } = {},
): Promise<DrPlanWriteResult<T>> {
  try {
    const row = await withDbTransaction(async () => {
      await lockPlanForWrite(planId, orgId);
      const revisedAt = new Date();
      const written = await write(revisedAt);
      if (written === null || written === undefined) throw new DrPlanWriteRefused(missing);
      if (!options.movesRevision) await touchPlanRevision(planId, orgId, revisedAt);
      return written;
    });
    return { status: 'written', row };
  } catch (error) {
    if (error instanceof DrPlanWriteRefused) return error.result;
    if (options.onForeignKeyViolation && isPgForeignKeyViolationCode(pgErrorCode(error))) return options.onForeignKeyViolation;
    throw error;
  }
}

export async function updateDrPlan(input: {
  planId: string;
  orgId: string;
  changes: DrPlanChanges;
}): Promise<DrPlanWriteResult<DrPlanRow>> {
  return writeUnderPlanLock(input.planId, input.orgId, { status: 'plan_not_found' }, async (revisedAt) => {
    const [row] = await db
      .update(drPlans)
      .set({ ...input.changes, updatedAt: revisedAt })
      .where(and(eq(drPlans.id, input.planId), eq(drPlans.orgId, input.orgId)))
      .returning();
    return row;
  }, { movesRevision: true });
}

async function insertDrPlanGroup(
  planId: string,
  orgId: string,
  values: DrPlanGroupValues,
): Promise<DrPlanGroupRow | undefined> {
  const [row] = await db
    .insert(drPlanGroups)
    .values({
      planId,
      orgId,
      name: values.name,
      sequence: values.sequence ?? 0,
      dependsOnGroupId: values.dependsOnGroupId ?? null,
      devices: drRecoveredDevices(values.devices ?? []),
      restoreConfig: values.restoreConfig ?? {},
      estimatedDurationMinutes: values.estimatedDurationMinutes ?? null,
    })
    .returning();
  return row;
}

/** A group of a plan that does not exist yet: its predecessor is a position in the same list. */
export type NewDrPlanGroupValues = Omit<DrPlanGroupValues, 'dependsOnGroupId'> & {
  dependsOnIndex?: number | null;
};

/**
 * Create a plan and its groups in one transaction: a group that is refused or
 * fails leaves no plan behind. No plan lock is taken, because no other
 * transaction can see the plan before this one commits.
 */
export async function createDrPlan(input: {
  orgId: string;
  createdBy: string | null;
  plan: { name: string } & Partial<Pick<DrPlanRow, 'description' | 'rpoTargetMinutes' | 'rtoTargetMinutes'>>;
  groups: readonly NewDrPlanGroupValues[];
}): Promise<DrPlanWriteResult<{ plan: DrPlanRow; groups: DrPlanGroupRow[] }>> {
  try {
    const row = await withDbTransaction(async () => {
      const now = new Date();
      const [plan] = await db
        .insert(drPlans)
        .values({
          orgId: input.orgId,
          name: input.plan.name,
          description: input.plan.description ?? null,
          status: 'draft',
          rpoTargetMinutes: input.plan.rpoTargetMinutes ?? null,
          rtoTargetMinutes: input.plan.rtoTargetMinutes ?? null,
          createdBy: input.createdBy,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!plan) throw new Error('Failed to create plan');

      const groups: DrPlanGroupRow[] = [];
      for (const [index, { dependsOnIndex, ...values }] of input.groups.entries()) {
        if (isDrStepTypeHidden(values.restoreConfig)) throw new DrPlanWriteRefused({ status: 'step_type_unavailable' });
        // Only a group already written above can be a predecessor.
        const predecessor = typeof dependsOnIndex === 'number' ? groups[dependsOnIndex] : null;
        if (predecessor === undefined) throw new DrPlanWriteRefused({ status: 'invalid_dependency' });
        const sequence = values.sequence ?? index;
        if (predecessor && predecessor.sequence > sequence) throw new DrPlanWriteRefused({ status: 'dependency_runs_later' });
        const group = await insertDrPlanGroup(plan.id, input.orgId, {
          ...values,
          sequence,
          dependsOnGroupId: predecessor?.id ?? null,
        });
        if (!group) throw new Error('Failed to create recovery group');
        groups.push(group);
      }
      return { plan, groups };
    });
    return { status: 'written', row };
  } catch (error) {
    if (error instanceof DrPlanWriteRefused) return error.result;
    throw error;
  }
}

export async function addDrPlanGroup(input: {
  planId: string;
  orgId: string;
  values: DrPlanGroupValues;
}): Promise<DrPlanWriteResult<DrPlanGroupRow>> {
  return writeUnderPlanLock(input.planId, input.orgId, { status: 'plan_not_found' }, async () => {
    if (isDrStepTypeHidden(input.values.restoreConfig)) throw new DrPlanWriteRefused({ status: 'step_type_unavailable' });
    const { sequence, dependsOnGroupId } = input.values;
    await assertDependencyOrder({ sequence, dependsOnGroupId }, input.planId, input.orgId);
    return insertDrPlanGroup(input.planId, input.orgId, input.values);
  });
}

export async function updateDrPlanGroup(input: {
  planId: string;
  orgId: string;
  groupId: string;
  changes: DrPlanGroupChanges;
}): Promise<DrPlanWriteResult<DrPlanGroupRow>> {
  return writeUnderPlanLock(input.planId, input.orgId, { status: 'group_not_found' }, async () => {
    const { sequence, dependsOnGroupId } = input.changes;
    await assertDependencyOrder({ id: input.groupId, sequence, dependsOnGroupId }, input.planId, input.orgId);
    await assertStepTypeChangeAllowed(input.changes.restoreConfig, input.planId, input.orgId, input.groupId);
    const { devices } = input.changes;
    const [row] = await db
      .update(drPlanGroups)
      .set({ ...input.changes, ...(devices ? { devices: drRecoveredDevices(devices) } : {}) })
      .where(and(
        eq(drPlanGroups.id, input.groupId),
        eq(drPlanGroups.planId, input.planId),
        eq(drPlanGroups.orgId, input.orgId),
      ))
      .returning();
    return row;
  });
}

export async function deleteDrPlanGroup(input: {
  planId: string;
  orgId: string;
  groupId: string;
}): Promise<DrPlanWriteResult<{ id: string }>> {
  return writeUnderPlanLock(input.planId, input.orgId, { status: 'group_not_found' }, async () => {
    const [dependent] = await db
      .select({ id: drPlanGroups.id })
      .from(drPlanGroups)
      .where(eq(drPlanGroups.dependsOnGroupId, input.groupId))
      .limit(1);
    if (dependent) throw new DrPlanWriteRefused({ status: 'group_has_dependents' });
    const [row] = await db
      .delete(drPlanGroups)
      .where(and(
        eq(drPlanGroups.id, input.groupId),
        eq(drPlanGroups.planId, input.planId),
        eq(drPlanGroups.orgId, input.orgId),
      ))
      .returning({ id: drPlanGroups.id });
    return row;
  }, {
    // A dependent this scope cannot see (another org's row, stored before the
    // dependency check existed) is still enforced by the foreign key.
    onForeignKeyViolation: { status: 'group_has_dependents' },
  });
}
