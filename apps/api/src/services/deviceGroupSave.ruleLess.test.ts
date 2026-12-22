import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  updatedRow: null as Record<string, unknown> | null,
  removeRuleDerived: vi.fn(async (..._a: unknown[]) => [] as string[]),
  evaluate: vi.fn(async (..._a: unknown[]) => undefined),
}));

vi.mock('../db', () => {
  const tx = {
    update: () => ({ set: () => ({ where: () => ({ returning: async () => [h.updatedRow] }) }) }),
  };
  return {
    db: { transaction: async (fn: (t: typeof tx) => unknown) => fn(tx), execute: vi.fn(async () => []) },
    withDbTransactionIfHeld: async (fn: () => unknown) => fn(),
  };
});
vi.mock('./groupFilterRefs', async (importOriginal) => ({
  ...await importOriginal<typeof import('./groupFilterRefs')>(),
  readOrgRuleGroups: vi.fn(async () => []),
}));
vi.mock('./groupMembership', () => ({
  addManualGroupMemberships: vi.fn(),
  evaluateGroupMembership: h.evaluate,
  pruneGroupMembershipsOutsideSite: vi.fn(),
  removeRuleDerivedMemberships: h.removeRuleDerived,
  validateManualMembershipDevices: vi.fn(),
}));
vi.mock('../jobs/partnerGroupEvaluationJobs', () => ({ requestPartnerGroupEvaluationAfterCommit: vi.fn() }));
vi.mock('../jobs/peripheralJobs', () => ({ schedulePeripheralPolicyDevice: vi.fn() }));
// A rule-less save may change who is in the group, so it locks the row and
// compares review state; both read the database, which this unit test does not have.
vi.mock('./deviceGroupRowLocks', () => ({ lockGroupRows: vi.fn(async () => []) }));
vi.mock('./deviceGroupReviewChange', async (importOriginal) => ({
  ...await importOriginal<typeof import('./deviceGroupReviewChange')>(),
  readReviewSnapshot: vi.fn(async () => ({ kinds: new Map(), revisions: new Map(), members: new Map(), admitted: new Map() })),
  auditAppliedReviewChanges: vi.fn(),
}));

import { applyOrgGroupUpdate, isRuleLessDynamicGroup, planOrgGroupUpdate, type OrgDeviceGroupRow } from './deviceGroupSave';

const RULE = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'startsWith', value: 'web-' }] };

const group = (filterConditions: unknown, type: 'static' | 'dynamic' = 'dynamic') => ({
  id: '22222222-2222-4222-8222-222222222222', orgId: '11111111-1111-4111-8111-111111111111', partnerId: null,
  siteId: null, name: 'Group', type, filterConditions, filterFieldsUsed: [],
}) as unknown as OrgDeviceGroupRow;

beforeEach(() => {
  h.updatedRow = null;
  h.removeRuleDerived.mockClear();
  h.evaluate.mockClear();
});

describe('a dynamic group with no rule', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['false', false],
    ['0', 0],
    ['an empty string', ''],
  ])('a stored value of %s is no rule', (_label, value) => {
    expect(isRuleLessDynamicGroup('dynamic', value)).toBe(true);
  });

  it('a stored rule is a rule, and a static group is never a dynamic group with no rule', () => {
    expect(isRuleLessDynamicGroup('dynamic', RULE)).toBe(false);
    expect(isRuleLessDynamicGroup('static', null)).toBe(false);
    expect(isRuleLessDynamicGroup('static', false)).toBe(false);
  });

  it('the save plan reads a falsy stored value as no rule', async () => {
    const planned = await planOrgGroupUpdate(group(false), { name: 'Renamed' });
    expect(planned.ok && planned.plan.ruleLess).toBe(true);
  });

  it('a static group made dynamic with a falsy stored value is saved with no rule', async () => {
    const planned = await planOrgGroupUpdate(group(false, 'static'), { type: 'dynamic' });
    expect(planned.ok).toBe(true);
    expect(planned.ok && planned.plan.ruleLess).toBe(true);
  });

  it('the membership step removes the rows a rule added for a falsy stored value, and evaluates nothing', async () => {
    const stored = group(false);
    h.updatedRow = { ...stored, name: 'Renamed' };
    const planned = await planOrgGroupUpdate(stored, { name: 'Renamed' });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect((await applyOrgGroupUpdate(stored, planned.plan)).ok).toBe(true);
    expect(h.removeRuleDerived).toHaveBeenCalledWith({ id: stored.id, orgId: stored.orgId });
    expect(h.evaluate).not.toHaveBeenCalled();
  });
});

describe('a stored rule sent back unchanged (#14387)', () => {
  const STORED = { operator: 'AND', conditions: [
    { field: 'osType', operator: 'equals', value: 'windows' },
    { field: 'siteId', operator: 'equals', value: '' },
  ] };

  // The save evaluates the rule here, which would fail on the value: the
  // refusal names the field instead.
  it('refuses a save that sends the stored rule back, naming the field', async () => {
    const planned = await planOrgGroupUpdate(group(STORED), {
      name: 'Renamed', filterConditions: structuredClone(STORED) as never,
    });
    expect(planned.ok).toBe(false);
    expect(!planned.ok && planned.refusal.status).toBe(400);
    expect(!planned.ok && JSON.stringify(planned.refusal.body)).toContain('siteId');
  });

  it('saves a rename that does not send the rule', async () => {
    expect((await planOrgGroupUpdate(group(STORED), { name: 'Renamed' })).ok).toBe(true);
  });

  it('checks a changed rule in full', async () => {
    const changed = { ...STORED, conditions: [...STORED.conditions, { field: 'hostname', operator: 'contains', value: 'a' }] };
    const planned = await planOrgGroupUpdate(group(STORED), { filterConditions: changed as never });
    expect(planned.ok).toBe(false);
    expect(!planned.ok && JSON.stringify(planned.refusal.body)).toContain('siteId');
  });
});

describe('a static group made dynamic puts its stored rule into effect (#14387)', () => {
  it('checks the stored rule in full: a value its column cannot read is refused, naming the field', async () => {
    const stored = { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: '' }] };
    const planned = await planOrgGroupUpdate(group(stored, 'static'), { type: 'dynamic' });
    expect(planned.ok).toBe(false);
    expect(!planned.ok && planned.refusal.status).toBe(400);
    expect(!planned.ok && JSON.stringify(planned.refusal.body)).toContain('siteId');
  });
});
