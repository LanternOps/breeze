import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn() },
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

import { db } from '../db';
import { drPlanGroups, drPlans } from '../db/schema';
import { addDrPlanGroup, createDrPlan, deleteDrPlanGroup, updateDrPlanGroup } from './drPlanWrites';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const PLAN_ID = '22222222-2222-2222-2222-222222222222';
const GROUP_ID = '33333333-3333-3333-3333-333333333333';
const OTHER_GROUP_ID = '44444444-4444-4444-4444-444444444444';

/** Thenable query chain resolving to `rows`; records the table it was read from. */
function chain(rows: unknown[]) {
  const c: any = Promise.resolve(rows);
  for (const m of ['where', 'limit', 'for', 'orderBy', 'values', 'set', 'returning']) c[m] = vi.fn(() => c);
  c.from = vi.fn(() => c);
  return c;
}

/** Reads in order: plan row lock, active execution check, then whatever the write reads. */
function queueReads(...reads: unknown[][]) {
  const chains: any[] = [];
  vi.mocked(db.select).mockImplementation((() => {
    const c = chain(reads[chains.length] ?? []);
    chains.push(c);
    return c;
  }) as any);
  return chains;
}

const LOCKED = [{ id: PLAN_ID }];
const NO_EXECUTION: unknown[] = [];

describe('drPlanWrites — group dependencies are checked under the plan lock', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.insert).mockImplementation((() => chain([{ id: GROUP_ID }])) as any);
    vi.mocked(db.update).mockImplementation((() => chain([{ id: GROUP_ID }])) as any);
    vi.mocked(db.delete).mockImplementation((() => chain([{ id: GROUP_ID }])) as any);
  });

  it('adds a group whose predecessor is another group of the same plan', async () => {
    const chains = queueReads(LOCKED, NO_EXECUTION, [{ id: OTHER_GROUP_ID }]);
    const result = await addDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, values: { name: 'g', dependsOnGroupId: OTHER_GROUP_ID } });
    expect(result.status).toBe('written');
    expect(chains[2].from).toHaveBeenCalledWith(drPlanGroups);
  });

  it('refuses to add a group whose predecessor is not a group of the same plan and org, writing nothing', async () => {
    queueReads(LOCKED, NO_EXECUTION, []);
    const result = await addDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, values: { name: 'g', dependsOnGroupId: OTHER_GROUP_ID } });
    expect(result).toEqual({ status: 'invalid_dependency' });
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('refuses an update that points a group at a group outside its plan, writing nothing', async () => {
    queueReads(LOCKED, NO_EXECUTION, []);
    const result = await updateDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, groupId: GROUP_ID, changes: { dependsOnGroupId: OTHER_GROUP_ID } });
    expect(result).toEqual({ status: 'invalid_dependency' });
    expect(db.update).not.toHaveBeenCalled();
  });

  it('refuses an update that makes a group depend on itself', async () => {
    queueReads(LOCKED, NO_EXECUTION);
    const result = await updateDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, groupId: GROUP_ID, changes: { dependsOnGroupId: GROUP_ID } });
    expect(result).toEqual({ status: 'invalid_dependency' });
    expect(db.update).not.toHaveBeenCalled();
  });

  it('clears a dependency without a lookup', async () => {
    const chains = queueReads(LOCKED, NO_EXECUTION);
    const result = await updateDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, groupId: GROUP_ID, changes: { dependsOnGroupId: null } });
    expect(result.status).toBe('written');
    expect(chains).toHaveLength(2);
  });

  it('checks the dependency only after taking the plan lock and the execution check', async () => {
    const chains = queueReads(LOCKED, NO_EXECUTION, [{ id: OTHER_GROUP_ID }]);
    await updateDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, groupId: GROUP_ID, changes: { dependsOnGroupId: OTHER_GROUP_ID } });
    expect(chains[0].from).toHaveBeenCalledWith(drPlans);
    expect(chains[0].for).toHaveBeenCalledWith('update');
    expect(chains[2].from).toHaveBeenCalledWith(drPlanGroups);
  });

  it('refuses to delete a group another group depends on', async () => {
    queueReads(LOCKED, NO_EXECUTION, [{ id: OTHER_GROUP_ID }]);
    const result = await deleteDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, groupId: GROUP_ID });
    expect(result).toEqual({ status: 'group_has_dependents' });
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('reports a dependent this scope cannot see (foreign-key refusal) as group_has_dependents', async () => {
    queueReads(LOCKED, NO_EXECUTION, []);
    vi.mocked(db.delete).mockImplementation((() => {
      const c = chain([]);
      c.returning = vi.fn(() => Promise.reject(Object.assign(new Error('violates foreign key constraint'), { code: '23503' })));
      return c;
    }) as any);
    const result = await deleteDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, groupId: GROUP_ID });
    expect(result).toEqual({ status: 'group_has_dependents' });
  });

  it('deletes a group nothing depends on', async () => {
    queueReads(LOCKED, NO_EXECUTION, []);
    const result = await deleteDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, groupId: GROUP_ID });
    expect(result.status).toBe('written');
    expect(db.delete).toHaveBeenCalled();
  });
});

// A group starts only after every group with a lower order number and after its
// predecessor, so a predecessor that runs later leaves both waiting.
describe('drPlanWrites — a group depends only on a group that runs before it', () => {
  const THIRD = '55555555-5555-5555-5555-555555555555';
  const stored = (id: string, sequence: number, dependsOnGroupId: string | null = null) => ({ id, sequence, dependsOnGroupId });
  const LATER = { status: 'dependency_runs_later' };
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.insert).mockImplementation((() => chain([{ id: GROUP_ID }])) as any);
    vi.mocked(db.update).mockImplementation((() => chain([{ id: GROUP_ID }])) as any);
  });
  const add = (values: Record<string, unknown>) =>
    addDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, values: { name: 'g', ...values } });
  const update = (changes: Record<string, unknown>, groupId = GROUP_ID) =>
    updateDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, groupId, changes });

  it.each([[0, LATER], [undefined, LATER], [1, { status: 'written' }], [2, { status: 'written' }]])(
    'adding a group with order %s after one with order 1', async (sequence, expected) => {
      queueReads(LOCKED, NO_EXECUTION, [stored(OTHER_GROUP_ID, 1)]);
      expect(await add({ sequence, dependsOnGroupId: OTHER_GROUP_ID })).toMatchObject(expected);
      expect(vi.mocked(db.insert).mock.calls).toHaveLength(expected === LATER ? 0 : 1);
    });

  it('creating a plan refuses it and takes back what was written', async () => {
    const create = (first: number, second: number) => createDrPlan({
      orgId: ORG_ID, createdBy: null, plan: { name: 'p' },
      groups: [{ name: 'a', sequence: first }, { name: 'b', sequence: second, dependsOnIndex: 0 }],
    });
    vi.mocked(db.insert).mockImplementation((() => chain([{ id: GROUP_ID, sequence: 1 }])) as any);
    expect(await create(1, 0)).toEqual(LATER);
    expect((await create(1, 1)).status).toBe('written');
  });

  it.each<[string, Record<string, unknown>, ReturnType<typeof stored>[]]>([
    ['its new predecessor runs later', { dependsOnGroupId: OTHER_GROUP_ID }, [stored(GROUP_ID, 0), stored(OTHER_GROUP_ID, 1)]],
    ['it moves before its predecessor', { sequence: 0 }, [stored(OTHER_GROUP_ID, 1), stored(GROUP_ID, 2, OTHER_GROUP_ID)]],
    ['it moves behind a group that depends on it', { sequence: 5 }, [stored(GROUP_ID, 0), stored(OTHER_GROUP_ID, 1, GROUP_ID)]],
    ['groups of one order number would wait in a circle', { dependsOnGroupId: OTHER_GROUP_ID },
      [stored(GROUP_ID, 0), stored(OTHER_GROUP_ID, 0, THIRD), stored(THIRD, 0, GROUP_ID)]],
  ])('refuses a change of a group when %s, writing nothing', async (_case, changes, groups) => {
    queueReads(LOCKED, NO_EXECUTION, groups);
    expect(await update(changes)).toEqual(LATER);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('accepts the change that puts such a plan right, and changes that do not touch the order', async () => {
    const wrong = [stored(GROUP_ID, 0, OTHER_GROUP_ID), stored(OTHER_GROUP_ID, 1)];
    for (const changes of [{ dependsOnGroupId: null }, { sequence: 2 }, { name: 'renamed' }]) {
      queueReads(LOCKED, NO_EXECUTION, wrong);
      expect((await update(changes)).status).toBe('written');
    }
    // Another group of that plan stays editable.
    queueReads(LOCKED, NO_EXECUTION, [...wrong, stored(THIRD, 2)]);
    expect((await update({ sequence: 3 }, THIRD)).status).toBe('written');
  });
});

describe('drPlanWrites — the devices of a group', () => {
  const DEVICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const submitted = [DEVICE.toUpperCase(), OTHER, DEVICE];

  beforeEach(() => {
    vi.clearAllMocks();
    queueReads(LOCKED, NO_EXECUTION);
  });

  it('are added once each, in lower case', async () => {
    const insert = chain([{ id: GROUP_ID }]);
    vi.mocked(db.insert).mockReturnValue(insert);
    vi.mocked(db.update).mockImplementation((() => chain([{ id: PLAN_ID }])) as any);
    await addDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, values: { name: 'g', devices: submitted } });
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({ devices: [DEVICE, OTHER] }));
  });

  it('are replaced once each, in lower case, and stay as they are when the change names none', async () => {
    const update = chain([{ id: GROUP_ID }]);
    vi.mocked(db.update).mockReturnValue(update);
    await updateDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, groupId: GROUP_ID, changes: { devices: submitted } });
    expect(update.set).toHaveBeenNthCalledWith(1, { devices: [DEVICE, OTHER] });

    update.set.mockClear();
    queueReads(LOCKED, NO_EXECUTION);
    await updateDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, groupId: GROUP_ID, changes: { name: 'g2' } });
    expect(update.set).toHaveBeenNthCalledWith(1, { name: 'g2' });
  });
});

// Two DR step types belong to features the feature maturity registry hides by default
// (vm_restore_from_backup → backup_vm_restore_new, vm_instant_boot → backup_instant_boot).
// A write that would leave a group on one of them while it is not previewed is refused with
// the same code execution start uses; a group that already stores one stays editable.
describe('drPlanWrites — step types of features hidden by default', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    vi.mocked(db.insert).mockImplementation((() => chain([{ id: GROUP_ID }])) as any);
    vi.mocked(db.update).mockImplementation((() => chain([{ id: GROUP_ID }])) as any);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(['vm_instant_boot', 'VM_INSTANT_BOOT', 'vm_restore_from_backup'])(
    'refuses to add a group with step type %s while its feature is not previewed, writing nothing',
    async (commandType) => {
      queueReads(LOCKED, NO_EXECUTION);
      const result = await addDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, values: { name: 'g', restoreConfig: { commandType } } });
      expect(result).toEqual({ status: 'step_type_unavailable' });
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    },
  );

  it('adds the group when its feature is previewed', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'backup_instant_boot');
    queueReads(LOCKED, NO_EXECUTION);
    const result = await addDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, values: { name: 'g', restoreConfig: { commandType: 'vm_instant_boot' } } });
    expect(result.status).toBe('written');
    expect(db.insert).toHaveBeenCalled();
  });

  it('adds a group with a visible step type', async () => {
    queueReads(LOCKED, NO_EXECUTION);
    const result = await addDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, values: { name: 'g', restoreConfig: { commandType: 'hyperv_restore' } } });
    expect(result.status).toBe('written');
  });

  it('refuses an update that moves a group to a hidden step type, writing nothing', async () => {
    const chains = queueReads(LOCKED, NO_EXECUTION, [{ restoreConfig: { commandType: 'hyperv_restore' } }]);
    const result = await updateDrPlanGroup({
      planId: PLAN_ID, orgId: ORG_ID, groupId: GROUP_ID,
      changes: { restoreConfig: { commandType: 'vm_restore_from_backup' } },
    });
    expect(result).toEqual({ status: 'step_type_unavailable' });
    expect(chains[2].from).toHaveBeenCalledWith(drPlanGroups);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('allows an update that keeps the hidden step type the group already stores (any spelling)', async () => {
    queueReads(LOCKED, NO_EXECUTION, [{ restoreConfig: { commandType: 'VM_INSTANT_BOOT', payload: { a: 1 } } }]);
    const result = await updateDrPlanGroup({
      planId: PLAN_ID, orgId: ORG_ID, groupId: GROUP_ID,
      changes: { restoreConfig: { commandType: 'vm_instant_boot', payload: { a: 2 } } },
    });
    expect(result.status).toBe('written');
  });

  it('refuses an update that moves a group with no stored step type to a hidden one', async () => {
    queueReads(LOCKED, NO_EXECUTION, [{ restoreConfig: {} }]);
    const result = await updateDrPlanGroup({
      planId: PLAN_ID, orgId: ORG_ID, groupId: GROUP_ID,
      changes: { restoreConfig: { commandType: 'vm_instant_boot' } },
    });
    expect(result).toEqual({ status: 'step_type_unavailable' });
    expect(db.update).not.toHaveBeenCalled();
  });

  it('reports group_not_found when the stored group is not in this plan and org', async () => {
    queueReads(LOCKED, NO_EXECUTION, []);
    const result = await updateDrPlanGroup({
      planId: PLAN_ID, orgId: ORG_ID, groupId: GROUP_ID,
      changes: { restoreConfig: { commandType: 'vm_instant_boot' } },
    });
    expect(result).toEqual({ status: 'group_not_found' });
    expect(db.update).not.toHaveBeenCalled();
  });

  it('refuses an update that swaps one hidden step type for another', async () => {
    queueReads(LOCKED, NO_EXECUTION, [{ restoreConfig: { commandType: 'vm_instant_boot' } }]);
    const result = await updateDrPlanGroup({
      planId: PLAN_ID, orgId: ORG_ID, groupId: GROUP_ID,
      changes: { restoreConfig: { commandType: 'vm_restore_from_backup' } },
    });
    expect(result).toEqual({ status: 'step_type_unavailable' });
  });

  it('allows an update that does not touch restoreConfig without reading the stored step type', async () => {
    const chains = queueReads(LOCKED, NO_EXECUTION);
    const result = await updateDrPlanGroup({ planId: PLAN_ID, orgId: ORG_ID, groupId: GROUP_ID, changes: { name: 'renamed' } });
    expect(result.status).toBe('written');
    expect(chains).toHaveLength(2);
  });

  it('allows an update that moves a group to a visible step type', async () => {
    const chains = queueReads(LOCKED, NO_EXECUTION);
    const result = await updateDrPlanGroup({
      planId: PLAN_ID, orgId: ORG_ID, groupId: GROUP_ID,
      changes: { restoreConfig: { commandType: 'mssql_restore' } },
    });
    expect(result.status).toBe('written');
    expect(chains).toHaveLength(2);
  });

  it('allows an update to a hidden step type when its feature is previewed', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'backup_vm_restore_new');
    queueReads(LOCKED, NO_EXECUTION, [{ restoreConfig: { commandType: 'hyperv_restore' } }]);
    const result = await updateDrPlanGroup({
      planId: PLAN_ID, orgId: ORG_ID, groupId: GROUP_ID,
      changes: { restoreConfig: { commandType: 'vm_restore_from_backup' } },
    });
    expect(result.status).toBe('written');
  });
});
