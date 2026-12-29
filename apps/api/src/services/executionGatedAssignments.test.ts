import { beforeEach, describe, expect, it, vi } from 'vitest';

const judge = vi.hoisted(() => vi.fn());
vi.mock('../db', () => ({ db: {}, withDbTransactionIfHeld: (fn: () => Promise<unknown>) => fn() }));
vi.mock('./executionGroupMembers', () => ({
  executionGroupsForDevice: judge,
  storedAndAdmittedGroupIdsForDevice: vi.fn(),
  admittedGroupIdsAggregate: vi.fn(),
}));

import type { DevicePolicySet, PolicyCandidate, PolicySetFeatureType } from './devicePolicySet';
import { executionCandidatesWithLink, keepExecutionGroupAssignments } from './executionGatedAssignments';

const RULE = { ownership: 'orgOrPartner', partnerTarget: 'partner', roleOs: 'none' } as const;

function candidate(groupId: string, ...features: PolicySetFeatureType[]): PolicyCandidate {
  return {
    assignmentId: `a-${groupId}`, level: 'device_group', targetId: groupId, priority: 0, roleFilter: null, osFilter: null,
    assignmentCreatedAt: new Date(0), policyId: `p-${groupId}`, policyName: groupId, policyOrgId: 'org-1', policyPartnerId: null, parentPolicyId: null,
    links: Object.fromEntries(features.map((featureType) => [featureType, { id: `l-${groupId}`, featureType }])),
  } as PolicyCandidate;
}

/** g-run runs on the device; g-wait does not. */
const policySet = (): DevicePolicySet => ({
  deviceId: 'dev-1',
  hierarchy: {
    deviceId: 'dev-1', orgId: 'org-1', siteId: 'site-1', deviceRole: 'workstation', osType: 'windows',
    org: { partnerId: 'partner-1', type: 'customer' }, site: null, groupIds: ['g-run', 'g-wait', 'g-monitors'], admittedGroupIds: [],
  },
  candidates: [candidate('g-run', 'maintenance', 'monitors'), candidate('g-wait', 'maintenance'), candidate('g-monitors', 'monitors')],
  featureTypes: ['maintenance', 'monitors'],
});

const judged = () => judge.mock.calls.map(([, options]) => options.candidateGroupIds as string[]);
const groupRow = (targetId: string) => ({ level: 'device_group', targetId });
const kept = (rows: Array<{ targetId: string }>) => rows.map((r) => r.targetId);

beforeEach(() => {
  judge.mockReset();
  judge.mockImplementation(async (_deviceId: string, { candidateGroupIds }: { candidateGroupIds: string[] }) => ({
    executionGroupIds: candidateGroupIds.filter((id) => id !== 'g-wait'),
  }));
});

describe('a loaded set\'s groups are judged once each (#14571)', () => {
  it('a later resolver judges only the groups no earlier one asked about', async () => {
    const set = policySet();
    const windows = await executionCandidatesWithLink(set, 'maintenance', RULE);
    expect(windows.map(({ candidate: c }) => c.targetId)).toEqual(['g-run']);
    expect(judged()).toEqual([['g-run', 'g-wait']]);

    const rows = [groupRow('g-run'), groupRow('g-wait'), groupRow('g-monitors'), { level: 'site', targetId: 'site-1' }];
    expect(kept(await keepExecutionGroupAssignments('dev-1', rows, undefined, set))).toEqual(['g-run', 'g-monitors', 'site-1']);
    expect(judged()).toEqual([['g-run', 'g-wait'], ['g-monitors']]);

    await keepExecutionGroupAssignments('dev-1', rows, undefined, set);
    await executionCandidatesWithLink(set, 'maintenance', RULE);
    expect(judge).toHaveBeenCalledTimes(2);
  });

  it('two resolvers asking at the same time share one judgement', async () => {
    const set = policySet();
    const [windows, rows] = await Promise.all([
      executionCandidatesWithLink(set, 'maintenance', RULE),
      keepExecutionGroupAssignments('dev-1', [groupRow('g-run'), groupRow('g-wait')], undefined, set),
    ]);
    expect(windows.map(({ candidate: c }) => c.targetId)).toEqual(['g-run']);
    expect(kept(rows)).toEqual(['g-run']);
    expect(judge).toHaveBeenCalledTimes(1);
  });

  it('nothing carries over to another set of the same device, or to a call without one', async () => {
    const rows = [groupRow('g-run')];
    await keepExecutionGroupAssignments('dev-1', rows, undefined, policySet());
    judge.mockResolvedValue({ executionGroupIds: [] });
    expect(await keepExecutionGroupAssignments('dev-1', rows, undefined, policySet())).toEqual([]);
    expect(await keepExecutionGroupAssignments('dev-1', rows)).toEqual([]);
    expect(judge).toHaveBeenCalledTimes(3);
  });

  it('a failed judgement fails its resolver and is asked again by the next one', async () => {
    const set = policySet();
    judge.mockRejectedValueOnce(new Error('statement timeout'));
    await expect(executionCandidatesWithLink(set, 'maintenance', RULE)).rejects.toThrow('statement timeout');
    expect(kept(await keepExecutionGroupAssignments('dev-1', [groupRow('g-run'), groupRow('g-wait')], undefined, set))).toEqual(['g-run']);
    expect(judged()).toEqual([['g-run', 'g-wait'], ['g-run', 'g-wait']]);
  });

  it('no group assignment: nothing is judged', async () => {
    const rows = [{ level: 'organization', targetId: 'org-1' }];
    expect(await keepExecutionGroupAssignments('dev-1', rows, undefined, policySet())).toEqual(rows);
    expect(judge).not.toHaveBeenCalled();
  });
});
