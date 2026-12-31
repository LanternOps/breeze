/**
 * When an org group save takes the (group, org) membership keys (#13917):
 * only when the save may change members, and then before any group row lock.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const events = vi.hoisted(() => [] as string[]);
const keys = vi.hoisted(() => vi.fn());

vi.mock('../db', () => ({
  db: { transaction: async () => { events.push('groupUpdate'); throw new Error('stop'); } },
  withDbTransactionIfHeld: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('../jobs/partnerGroupEvaluationJobs', () => ({ requestPartnerGroupEvaluationAfterCommit: vi.fn() }));
vi.mock('../jobs/peripheralJobs', () => ({ schedulePeripheralPolicyDevice: vi.fn() }));
vi.mock('./deviceGroupOwnership', async (importOriginal) => ({
  ...await importOriginal<typeof import('./deviceGroupOwnership')>(),
  acquireGroupOrgMembershipLocks: keys,
}));
vi.mock('./deviceGroupRowLocks', () => ({
  lockGroupRows: async () => { events.push('groupRows'); throw new Error('stop'); },
}));

import { applyOrgGroupUpdate, type OrgDeviceGroupRow, type OrgGroupUpdatePlan } from './deviceGroupSave';

const ORG = '11111111-1111-4111-8111-111111111111';
const GROUP = {
  id: '22222222-2222-4222-8222-222222222222', orgId: ORG, partnerId: null,
  siteId: null, name: 'Group', type: 'dynamic', filterConditions: null, filterFieldsUsed: [],
} as unknown as OrgDeviceGroupRow;
const REFERENCING = { id: '33333333-3333-4333-8333-333333333333', name: 'Referencing', siteId: null };
const NO_CHANGE = { siteChanged: false, filterChanged: false, typeBecameDynamic: false, typeBecameStatic: false, ruleLess: false };

beforeEach(() => {
  events.length = 0;
  keys.mockReset().mockImplementation(async () => { events.push('keys'); });
});

describe('org group save membership keys', () => {
  it('a save that cannot change members (a rename) takes no key', async () => {
    const plan: OrgGroupUpdatePlan = { updates: { name: 'Renamed' }, ...NO_CHANGE, referencing: [] };
    await expect(applyOrgGroupUpdate(GROUP, plan)).rejects.toThrow('stop');
    expect(keys).not.toHaveBeenCalled();
    expect(events).toEqual(['groupUpdate']);
  });

  it.each([
    ['a rule change', { filterChanged: true }],
    ['a site change', { siteChanged: true }],
    ['a change to static', { typeBecameStatic: true }],
    ['a save of a group with no rule', { ruleLess: true }],
  ] as const)('%s takes the saved and referencing groups\' keys exclusively, before any group row lock', async (_label, change) => {
    const plan: OrgGroupUpdatePlan = { updates: {}, ...NO_CHANGE, ...change, referencing: [REFERENCING] };
    await expect(applyOrgGroupUpdate(GROUP, plan)).rejects.toThrow('stop');
    expect(keys).toHaveBeenCalledTimes(1);
    expect(keys).toHaveBeenCalledWith([{ groupId: GROUP.id, orgId: ORG }, { groupId: REFERENCING.id, orgId: ORG }], 'exclusive');
    expect(events).toEqual(['keys', 'groupRows']);
  });
});
