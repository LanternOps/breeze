import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const { judgeMock, rows } = vi.hoisted(() => ({
  judgeMock: vi.fn(),
  rows: {
    readStoredDeviceGroupRows: vi.fn(),
    readStoredGroupIds: vi.fn(),
    readAdmittedDeviceGroupRows: vi.fn(),
    readStoredAndAdmittedDeviceGroupRows: vi.fn(),
    readGroupMemberRows: vi.fn(),
    readAdmittedMemberRows: vi.fn(),
    countNotAdmitted: vi.fn(),
    readGroupRevisions: vi.fn(),
    admittedMembersPredicate: vi.fn(),
  },
}));
vi.mock('./executionTargetGating', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./executionTargetGating')>()),
  judgeExecutionTargetGroups: judgeMock,
}));
vi.mock('./executionGroupMemberRows', () => rows);

import {
  __setReviewedGroupsExecuteForTest,
  admittedGroupIdsForDevice,
  admittedGroupIdsForDevices,
  executionGroupsForDevice,
  executionGroupsForDevices,
  readExecutionGroupMembers,
  readProtectiveGroupMembers,
  reviewedGroupMembersPredicate,
  reviewedGroupsExecute,
  storedGroupIdsForDevice,
  storedDeviceIdsForGroups,
} from './executionGroupMembers';
import { createExecutionTargetScan, type ExecutionGroupJudgement, type RefusedExecutionGroup } from './executionTargetGating';

const G = (n: number) => `cccccccc-0000-4000-8000-${String(n).padStart(12, '0')}`;
const D = (n: number) => `dddddddd-0000-4000-8000-${String(n).padStart(12, '0')}`;

const hostnameRefusal = (id: string): RefusedExecutionGroup => ({ id, refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: id });
const cycleRefusal = (id: string): RefusedExecutionGroup => ({ id, refusedFields: [], reason: 'cycle', causeGroupId: id });

function judgement(over: Omit<Partial<ExecutionGroupJudgement>, 'revisions'> & { revisions?: Record<string, number> } = {}): ExecutionGroupJudgement {
  return {
    allowedGroupIds: over.allowedGroupIds ?? [],
    refusedGroups: over.refusedGroups ?? [],
    reviewableGroupIds: over.reviewableGroupIds ?? [],
    revisions: new Map(Object.entries(over.revisions ?? {})),
  };
}

/** G(1) ordinary at revision 3, G(2) reviewable (hostname) at revision 5, G(3) a hard refusal. */
const mixed = () => judgement({
  allowedGroupIds: [G(1)],
  refusedGroups: [hostnameRefusal(G(2)), cycleRefusal(G(3))],
  reviewableGroupIds: [G(2)],
  revisions: { [G(1)]: 3, [G(2)]: 5, [G(3)]: 1 },
});

beforeEach(() => {
  judgeMock.mockReset();
  for (const fn of Object.values(rows)) fn.mockReset();
  // The combined read answers from the two single reads' mocks.
  rows.readStoredAndAdmittedDeviceGroupRows.mockImplementation(async (ids: readonly string[], options: unknown) => ({
    stored: await rows.readStoredDeviceGroupRows(ids, options),
    admitted: await rows.readAdmittedDeviceGroupRows(ids, options),
  }));
  rows.readStoredDeviceGroupRows.mockResolvedValue([]);
  rows.readAdmittedDeviceGroupRows.mockResolvedValue([]);
  rows.readGroupMemberRows.mockResolvedValue([]);
  rows.readAdmittedMemberRows.mockResolvedValue([]);
  rows.countNotAdmitted.mockResolvedValue(new Map());
  rows.readGroupRevisions.mockResolvedValue(new Map([[G(1), 3], [G(2), 5], [G(3), 1]]));
});
// Each case states the switch it needs; without one it runs with the switch
// off, the answers from before reviewed groups ran.
beforeEach(() => __setReviewedGroupsExecuteForTest(false));
afterEach(() => __setReviewedGroupsExecuteForTest(null));

describe('reviewedGroupsExecute', () => {
  beforeEach(() => __setReviewedGroupsExecuteForTest(null));

  it('is on by default and only a test can turn it off', () => {
    expect(reviewedGroupsExecute()).toBe(true);
    __setReviewedGroupsExecuteForTest(false);
    expect(reviewedGroupsExecute()).toBe(false);
  });

  it('refuses the override outside a test run', () => {
    vi.stubEnv('VITEST', '');
    vi.stubEnv('NODE_ENV', 'production');
    try {
      expect(() => __setReviewedGroupsExecuteForTest(false)).toThrow(/tests only/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(reviewedGroupsExecute()).toBe(true);
  });
});



describe('readExecutionGroupMembers', () => {
  it('members source returns the stored members of an accepted group, as read today', async () => {
    judgeMock.mockResolvedValue(mixed());
    rows.readGroupMemberRows.mockResolvedValue([{ groupId: G(1), deviceId: D(1) }, { groupId: G(1), deviceId: D(2) }]);

    const result = await readExecutionGroupMembers([G(1)]);

    expect(result.groups).toEqual([{ groupId: G(1), source: 'members', deviceIds: [D(1), D(2)], notAdmitted: 0 }]);
    expect(rows.readGroupMemberRows).toHaveBeenCalledWith([G(1)], { siteIds: undefined, deviceIds: undefined });
    expect(judgeMock).toHaveBeenCalledWith([G(1)], { members: { scope: 'group' } });
  });

  it('with the switch off a reviewable group is refused with today\'s reason and nothing of it is read', async () => {
    judgeMock.mockResolvedValue(mixed());

    const result = await readExecutionGroupMembers([G(1), G(2), G(3)]);

    expect(result.groups.map((g) => g.groupId)).toEqual([G(1)]);
    expect(result.refusedGroups).toEqual([hostnameRefusal(G(2)), cycleRefusal(G(3))]);
    expect(rows.readAdmittedMemberRows).not.toHaveBeenCalled();
    expect(rows.countNotAdmitted).not.toHaveBeenCalled();
  });

  it('with the switch on a reviewable group returns its admitted devices and counts its proposals; a hard refusal stays refused', async () => {
    __setReviewedGroupsExecuteForTest(true);
    judgeMock.mockResolvedValue(mixed());
    rows.readAdmittedMemberRows.mockResolvedValue([{ groupId: G(2), deviceId: D(7) }]);
    rows.countNotAdmitted.mockResolvedValue(new Map([[G(2), 4]]));

    const result = await readExecutionGroupMembers([G(1), G(2), G(3)], { siteIds: ['s1'] });

    expect(result.groups).toEqual([
      { groupId: G(1), source: 'members', deviceIds: [], notAdmitted: 0 },
      { groupId: G(2), source: 'admissions', deviceIds: [D(7)], notAdmitted: 4 },
    ]);
    expect(result.refusedGroups).toEqual([cycleRefusal(G(3))]);
    expect(rows.readAdmittedMemberRows).toHaveBeenCalledWith([G(2)], { siteIds: ['s1'], deviceIds: undefined });
  });

  it('keeps the admitted rows of a reviewed group in the scan', async () => {
    __setReviewedGroupsExecuteForTest(true);
    judgeMock.mockResolvedValue(mixed());
    rows.readAdmittedMemberRows.mockResolvedValue([{ groupId: G(2), deviceId: D(7) }]);
    const scan = createExecutionTargetScan();

    await readExecutionGroupMembers([G(2)], { scan });
    const again = await readExecutionGroupMembers([G(2)], { scan });

    expect(rows.readAdmittedMemberRows).toHaveBeenCalledTimes(1);
    expect(again.groups[0]?.deviceIds).toEqual([D(7)]);
  });

  it('a revision change between judge and read re-judges once', async () => {
    __setReviewedGroupsExecuteForTest(true);
    judgeMock
      .mockResolvedValueOnce(judgement({ allowedGroupIds: [G(1)], revisions: { [G(1)]: 3 } }))
      .mockResolvedValueOnce(judgement({ allowedGroupIds: [G(1)], revisions: { [G(1)]: 4 } }));
    rows.readGroupRevisions
      .mockResolvedValueOnce(new Map([[G(1), 4]]))
      .mockResolvedValueOnce(new Map([[G(1), 4]]));
    rows.readGroupMemberRows.mockResolvedValue([{ groupId: G(1), deviceId: D(1) }]);
    const scan = createExecutionTargetScan();
    scan.rows.set(G(1), { id: G(1), type: 'dynamic', siteId: null, filterFieldsUsed: [], filterConditions: null, hasRuleMembers: false });

    const result = await readExecutionGroupMembers([G(1)], { scan });

    expect(judgeMock).toHaveBeenCalledTimes(2);
    expect(scan.rows.has(G(1))).toBe(false);
    expect(result).toEqual({ groups: [{ groupId: G(1), source: 'members', deviceIds: [D(1)], notAdmitted: 0 }], refusedGroups: [] });
  });

  it('a group whose revision moves again after the re-judgement is refused as unavailable', async () => {
    __setReviewedGroupsExecuteForTest(true);
    judgeMock
      .mockResolvedValueOnce(judgement({ allowedGroupIds: [G(1)], revisions: { [G(1)]: 3 } }))
      .mockResolvedValueOnce(judgement({ allowedGroupIds: [G(1)], revisions: { [G(1)]: 4 } }));
    rows.readGroupRevisions
      .mockResolvedValueOnce(new Map([[G(1), 4]]))
      .mockResolvedValueOnce(new Map([[G(1), 5]]));

    const result = await readExecutionGroupMembers([G(1)]);

    expect(judgeMock).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      groups: [],
      refusedGroups: [{ id: G(1), refusedFields: ['changed_while_read'], reason: 'unavailable', causeGroupId: G(1) }],
    });
  });

  it('a device filter reads only those devices\' rows and is not kept in the scan', async () => {
    __setReviewedGroupsExecuteForTest(true);
    judgeMock.mockResolvedValue(mixed());
    const scan = createExecutionTargetScan();

    await readExecutionGroupMembers([G(1), G(2)], { scan, deviceIds: [D(1)] });

    expect(rows.readGroupMemberRows).toHaveBeenCalledWith([G(1)], { siteIds: undefined, deviceIds: [D(1)] });
    expect(rows.readAdmittedMemberRows).toHaveBeenCalledWith([G(2)], { siteIds: undefined, deviceIds: [D(1)] });
    expect(scan.admitted.size).toBe(0);
  });

  it('a group deleted between the judgement and the read is judged again', async () => {
    __setReviewedGroupsExecuteForTest(true);
    judgeMock
      .mockResolvedValueOnce(judgement({ allowedGroupIds: [G(1)], revisions: { [G(1)]: 3 } }))
      .mockResolvedValueOnce(judgement({ refusedGroups: [{ id: G(1), refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: G(1) }] }));
    rows.readGroupRevisions.mockResolvedValueOnce(new Map()).mockResolvedValueOnce(new Map());

    const result = await readExecutionGroupMembers([G(1)]);

    expect(judgeMock).toHaveBeenCalledTimes(2);
    expect(result.groups).toEqual([]);
    expect(result.refusedGroups.map((g) => g.reason)).toEqual(['unavailable']);
  });

  it('while reviewed groups do not run, a group is judged once and no revision is read, as before', async () => {
    judgeMock.mockResolvedValue(judgement({ allowedGroupIds: [G(1)], revisions: { [G(1)]: 3 } }));
    rows.readGroupMemberRows.mockResolvedValue([{ groupId: G(1), deviceId: D(1) }]);
    rows.readStoredDeviceGroupRows.mockResolvedValue([{ deviceId: D(1), groupId: G(1), revision: 9 }]);

    const read = await readExecutionGroupMembers([G(1)]);
    const device = await executionGroupsForDevice(D(1), { scope: 'device' });

    expect(judgeMock).toHaveBeenCalledTimes(2);
    expect(rows.readGroupRevisions).not.toHaveBeenCalled();
    expect(read.groups[0]?.deviceIds).toEqual([D(1)]);
    expect(device.executionGroupIds).toEqual([G(1)]);
  });

  it('passes the required organization to the judge', async () => {
    judgeMock.mockResolvedValue(judgement());
    await readExecutionGroupMembers([G(1)], { orgId: 'org-1' });
    expect(judgeMock).toHaveBeenCalledWith([G(1)], { members: { scope: 'group' }, orgId: 'org-1' });
  });
});

describe('executionGroupsForDevice', () => {
  const stored = (groupId: string, revision: number | null, deviceId = D(1)) => ({ deviceId, groupId, revision });

  it('with the switch off the execution set is the accepted stored groups and the refusals are today\'s', async () => {
    rows.readStoredDeviceGroupRows.mockResolvedValue([stored(G(1), 3), stored(G(2), 5), stored(G(3), 1)]);
    judgeMock.mockResolvedValue(mixed());

    const result = await executionGroupsForDevice(D(1), { scope: 'device' });

    expect(result).toEqual({
      storedGroupIds: [G(1), G(2), G(3)],
      executionGroupIds: [G(1)],
      refusedGroups: [hostnameRefusal(G(2)), cycleRefusal(G(3))],
      notAdmittedGroupIds: [],
    });
    expect(rows.readAdmittedDeviceGroupRows).not.toHaveBeenCalled();
    expect(judgeMock).toHaveBeenCalledWith([G(1), G(2), G(3)], { members: { scope: 'device', deviceId: D(1) } });
  });

  it('judges whole groups, with the scan, when the caller judged them so', async () => {
    rows.readStoredDeviceGroupRows.mockResolvedValue([stored(G(1), 3)]);
    judgeMock.mockResolvedValue(judgement({ allowedGroupIds: [G(1)], revisions: { [G(1)]: 3 } }));
    const scan = createExecutionTargetScan();

    await executionGroupsForDevice(D(1), { scope: 'group', scan, candidateGroupIds: [G(1)] });

    expect(judgeMock).toHaveBeenCalledWith([G(1)], { members: { scope: 'group', scan } });
    expect(rows.readStoredDeviceGroupRows).toHaveBeenCalledWith([D(1)], { groupIds: [G(1)], executor: undefined });
  });

  it('reads and judges nothing for an empty candidate list', async () => {
    const result = await executionGroupsForDevice(D(1), { scope: 'group', candidateGroupIds: [] });
    expect(result).toEqual({ storedGroupIds: [], executionGroupIds: [], refusedGroups: [] , notAdmittedGroupIds: [] });
    expect(rows.readStoredDeviceGroupRows).not.toHaveBeenCalled();
    expect(judgeMock).not.toHaveBeenCalled();
  });

  it('executionGroupsForDevice finds an admitted device that has no membership row', async () => {
    __setReviewedGroupsExecuteForTest(true);
    rows.readStoredDeviceGroupRows.mockResolvedValue([stored(G(1), 3)]);
    rows.readAdmittedDeviceGroupRows.mockResolvedValue([stored(G(2), 5)]);
    judgeMock.mockResolvedValue(mixed());

    const result = await executionGroupsForDevice(D(1), { scope: 'device' });

    expect(judgeMock).toHaveBeenCalledWith([G(1), G(2)], { members: { scope: 'device', deviceId: D(1) } });
    expect(result).toEqual({ storedGroupIds: [G(1)], executionGroupIds: [G(1), G(2)], refusedGroups: [] , notAdmittedGroupIds: [] });
  });

  it('with the switch on a stored member of a reviewable group with no admitted row waits, not refused, and stays stored', async () => {
    __setReviewedGroupsExecuteForTest(true);
    rows.readStoredDeviceGroupRows.mockResolvedValue([stored(G(2), 5)]);
    judgeMock.mockResolvedValue(mixed());

    const result = await executionGroupsForDevice(D(1), { scope: 'device' });

    // The device waits in the group's review list: nothing to audit as a refusal.
    expect(result).toEqual({ storedGroupIds: [G(2)], executionGroupIds: [], refusedGroups: [], notAdmittedGroupIds: [G(2)] });
  });

  it('a revision change between the device read and the judgement re-reads and re-judges once', async () => {
    __setReviewedGroupsExecuteForTest(true);
    rows.readStoredDeviceGroupRows
      .mockResolvedValueOnce([stored(G(1), 3)])
      .mockResolvedValueOnce([stored(G(1), 4)]);
    judgeMock
      .mockResolvedValueOnce(judgement({ allowedGroupIds: [G(1)], revisions: { [G(1)]: 4 } }))
      .mockResolvedValueOnce(judgement({ allowedGroupIds: [G(1)], revisions: { [G(1)]: 4 } }));

    const result = await executionGroupsForDevice(D(1), { scope: 'device' });

    expect(judgeMock).toHaveBeenCalledTimes(2);
    expect(rows.readStoredDeviceGroupRows).toHaveBeenLastCalledWith([D(1)], { groupIds: [G(1)], executor: undefined });
    expect(result.executionGroupIds).toEqual([G(1)]);
  });

  it('a group whose revision moves again is refused as unavailable and does not run', async () => {
    __setReviewedGroupsExecuteForTest(true);
    rows.readStoredDeviceGroupRows
      .mockResolvedValueOnce([stored(G(1), 3)])
      .mockResolvedValueOnce([stored(G(1), 5)]);
    judgeMock
      .mockResolvedValueOnce(judgement({ allowedGroupIds: [G(1)], revisions: { [G(1)]: 4 } }))
      .mockResolvedValueOnce(judgement({ allowedGroupIds: [G(1)], revisions: { [G(1)]: 6 } }));

    const result = await executionGroupsForDevice(D(1), { scope: 'device' });

    expect(result).toEqual({
      storedGroupIds: [G(1)],
      executionGroupIds: [],
      refusedGroups: [{ id: G(1), refusedFields: ['changed_while_read'], reason: 'unavailable', causeGroupId: G(1) }],
      notAdmittedGroupIds: [],
    });
  });

  it('a group this context cannot see is stored and refused, never dropped', async () => {
    const unseen = { id: G(9), refusedFields: ['unresolvable'], reason: 'unavailable' as const, causeGroupId: G(9) };
    rows.readStoredDeviceGroupRows.mockResolvedValue([stored(G(9), null)]);
    judgeMock.mockResolvedValue(judgement({ refusedGroups: [unseen] }));

    expect(await executionGroupsForDevice(D(1), { scope: 'device' }))
      .toEqual({ storedGroupIds: [G(9)], executionGroupIds: [], refusedGroups: [unseen] , notAdmittedGroupIds: [] });
  });
});

describe('executionGroupsForDevices', () => {
  it('matches rows to the requested device whatever the id\'s letter case', async () => {
    const upper = D(1).toUpperCase();
    rows.readStoredDeviceGroupRows.mockResolvedValue([{ deviceId: D(1), groupId: G(1), revision: 3 }]);
    judgeMock.mockResolvedValue(judgement({ allowedGroupIds: [G(1)], revisions: { [G(1)]: 3 } }));

    const result = await executionGroupsForDevices([upper], { scope: 'device' });

    expect(result.get(upper)).toEqual({ storedGroupIds: [G(1)], executionGroupIds: [G(1)], refusedGroups: [] , notAdmittedGroupIds: [] });
  });

  it('reads every device\'s rows once and, by whole group, judges each group once for all of them', async () => {
    rows.readStoredDeviceGroupRows.mockResolvedValue([
      { deviceId: D(1), groupId: G(1), revision: 3 },
      { deviceId: D(2), groupId: G(1), revision: 3 },
      { deviceId: D(2), groupId: G(2), revision: 5 },
    ]);
    judgeMock.mockResolvedValue(mixed());

    const result = await executionGroupsForDevices([D(1), D(2), D(3)], { scope: 'group' });

    expect(rows.readStoredDeviceGroupRows).toHaveBeenCalledTimes(1);
    expect(judgeMock).toHaveBeenCalledTimes(1);
    expect(result.get(D(1))).toEqual({ storedGroupIds: [G(1)], executionGroupIds: [G(1)], refusedGroups: [] , notAdmittedGroupIds: [] });
    expect(result.get(D(2))).toEqual({ storedGroupIds: [G(1), G(2)], executionGroupIds: [G(1)], refusedGroups: [hostnameRefusal(G(2))] , notAdmittedGroupIds: [] });
    expect(result.get(D(3))).toEqual({ storedGroupIds: [], executionGroupIds: [], refusedGroups: [] , notAdmittedGroupIds: [] });
  });

  it('by whole group with reviewed groups on, an admitted device runs the reviewed group and a proposed one waits, not refused', async () => {
    __setReviewedGroupsExecuteForTest(true);
    rows.readStoredDeviceGroupRows.mockResolvedValue([
      { deviceId: D(1), groupId: G(2), revision: 5 },
      { deviceId: D(2), groupId: G(2), revision: 5 },
    ]);
    rows.readAdmittedDeviceGroupRows.mockResolvedValue([{ deviceId: D(1), groupId: G(2), revision: 5 }]);
    judgeMock.mockResolvedValue(mixed());

    const result = await executionGroupsForDevices([D(1), D(2)], { scope: 'group', scan: createExecutionTargetScan() });

    expect(judgeMock).toHaveBeenCalledTimes(1);
    expect(result.get(D(1))).toEqual({ storedGroupIds: [G(2)], executionGroupIds: [G(2)], refusedGroups: [], notAdmittedGroupIds: [] });
    expect(result.get(D(2))).toEqual({ storedGroupIds: [G(2)], executionGroupIds: [], refusedGroups: [], notAdmittedGroupIds: [G(2)] });
  });

  it('by device, judges each device on its own rows', async () => {
    rows.readStoredDeviceGroupRows.mockResolvedValue([
      { deviceId: D(1), groupId: G(1), revision: 3 },
      { deviceId: D(2), groupId: G(1), revision: 3 },
    ]);
    judgeMock.mockResolvedValue(judgement({ allowedGroupIds: [G(1)], revisions: { [G(1)]: 3 } }));

    await executionGroupsForDevices([D(1), D(2)], { scope: 'device' });

    // Each device is asked about by itself; the groups' rows are read once for both.
    const members = judgeMock.mock.calls.map((call) => (call[1] as { members: { batch: unknown } }).members);
    expect(members).toEqual([
      expect.objectContaining({ scope: 'device', deviceId: D(1) }),
      expect.objectContaining({ scope: 'device', deviceId: D(2) }),
    ]);
    expect(members[0]!.batch).toMatchObject({ deviceIds: [D(1), D(2)] });
    expect(members[1]!.batch).toBe(members[0]!.batch);
  });

  it('by device, the groups of all the devices are read together, and each device is still judged by itself', async () => {
    rows.readStoredDeviceGroupRows.mockResolvedValue([
      { deviceId: D(1), groupId: G(1), revision: 3 },
      { deviceId: D(2), groupId: G(3), revision: 1 },
    ]);
    // The first call's answer holds for no device: only what each device's own call says counts.
    judgeMock.mockResolvedValueOnce(judgement({ allowedGroupIds: [G(1), G(3)], revisions: { [G(1)]: 3, [G(3)]: 1 } }));
    judgeMock.mockResolvedValueOnce(judgement({ allowedGroupIds: [G(1)], revisions: { [G(1)]: 3 } }));
    judgeMock.mockResolvedValueOnce(judgement({ refusedGroups: [cycleRefusal(G(3))], revisions: { [G(3)]: 1 } }));

    const result = await executionGroupsForDevices([D(1), D(2)], { scope: 'device' });

    expect(judgeMock.mock.calls.map((call) => call[0])).toEqual([[G(1), G(3)], [G(1)], [G(3)]]);
    const batches = judgeMock.mock.calls.map((call) => (call[1] as { members: { batch: unknown } }).members.batch);
    expect(batches[0]).toBeDefined();
    expect(new Set(batches).size).toBe(1);
    expect(result.get(D(1))!.executionGroupIds).toEqual([G(1)]);
    expect(result.get(D(2))).toMatchObject({ executionGroupIds: [], refusedGroups: [cycleRefusal(G(3))] });
  });

  it('one device reads its own rows, with no batch', async () => {
    rows.readStoredDeviceGroupRows.mockResolvedValue([{ deviceId: D(1), groupId: G(1), revision: 3 }]);
    judgeMock.mockResolvedValue(judgement({ allowedGroupIds: [G(1)], revisions: { [G(1)]: 3 } }));
    await executionGroupsForDevices([D(1)], { scope: 'device' });
    expect(judgeMock.mock.calls.map((call) => call[1])).toEqual([{ members: { scope: 'device', deviceId: D(1) } }]);
  });
});

describe('unjudged reads', () => {
  it('storedGroupIdsForDevice returns the stored groups without judging', async () => {
    rows.readStoredGroupIds.mockResolvedValue([{ deviceId: D(1), groupId: G(1) }, { deviceId: D(1), groupId: G(2) }]);
    expect(await storedGroupIdsForDevice(D(1))).toEqual([G(1), G(2)]);
    expect(rows.readStoredGroupIds).toHaveBeenCalledWith([D(1)], undefined);
    expect(judgeMock).not.toHaveBeenCalled();
  });

  it('admittedGroupIdsForDevice reads nothing while reviewed groups do not run', async () => {
    expect(await admittedGroupIdsForDevice(D(1))).toEqual([]);
    expect(rows.readAdmittedDeviceGroupRows).not.toHaveBeenCalled();
    __setReviewedGroupsExecuteForTest(true);
    rows.readAdmittedDeviceGroupRows.mockResolvedValue([{ deviceId: D(1), groupId: G(2), revision: 5 }]);
    expect(await admittedGroupIdsForDevice(D(1))).toEqual([G(2)]);
  });

  it('admittedGroupIdsForDevices reads every device once', async () => {
    __setReviewedGroupsExecuteForTest(true);
    rows.readAdmittedDeviceGroupRows.mockResolvedValue([{ deviceId: D(2), groupId: G(2), revision: 5 }]);
    const result = await admittedGroupIdsForDevices([D(1), D(2)]);
    expect(rows.readAdmittedDeviceGroupRows).toHaveBeenCalledTimes(1);
    expect([...result]).toEqual([[D(1), []], [D(2), [G(2)]]]);
  });
});

describe('readProtectiveGroupMembers', () => {
  const stored = [
    { groupId: G(1), deviceId: D(1) },
    { groupId: G(2), deviceId: D(2) },
    { groupId: G(3), deviceId: D(3) },
  ];

  it('without a judgement and with the switch off reads every group\'s stored members and judges nothing', async () => {
    rows.readGroupMemberRows.mockResolvedValue(stored);
    const result = await readProtectiveGroupMembers([G(1), G(2), G(3)], { judge: false });
    expect(judgeMock).not.toHaveBeenCalled();
    expect(rows.readAdmittedMemberRows).not.toHaveBeenCalled();
    expect(rows.readGroupMemberRows).toHaveBeenCalledWith([G(1), G(2), G(3)]);
    expect([...result.members]).toEqual([[G(1), [D(1)]], [G(2), [D(2)]], [G(3), [D(3)]]]);
    expect(result.refusedGroups).toEqual([]);
  });

  it('with a judgement and the switch off returns today\'s refusals and still every refused group\'s stored members', async () => {
    judgeMock.mockResolvedValue(mixed());
    rows.readGroupMemberRows.mockResolvedValue(stored);
    const scan = createExecutionTargetScan();
    const result = await readProtectiveGroupMembers([G(1), G(2), G(3)], { judge: true, scan });
    expect(judgeMock).toHaveBeenCalledWith([G(1), G(2), G(3)], { members: { scope: 'group', scan } });
    expect(result.refusedGroups).toEqual([hostnameRefusal(G(2)), cycleRefusal(G(3))]);
    expect([...result.members]).toEqual([[G(1), [D(1)]], [G(2), [D(2)]], [G(3), [D(3)]]]);
    expect(rows.readAdmittedMemberRows).not.toHaveBeenCalled();
  });

  it('with the switch on a reviewed group adds its admitted devices to its stored members and is no refusal; a hard refusal stays one', async () => {
    __setReviewedGroupsExecuteForTest(true);
    judgeMock.mockResolvedValue(mixed());
    rows.readGroupMemberRows.mockResolvedValue(stored);
    rows.readAdmittedMemberRows.mockResolvedValue([{ groupId: G(2), deviceId: D(9) }, { groupId: G(2), deviceId: D(2) }]);
    const result = await readProtectiveGroupMembers([G(1), G(2), G(3)], { judge: true });
    expect(rows.readAdmittedMemberRows).toHaveBeenCalledWith([G(2)]);
    expect(result.members.get(G(2))).toEqual([D(2), D(9)]);
    expect(result.members.get(G(1))).toEqual([D(1)]);
    expect(result.refusedGroups).toEqual([cycleRefusal(G(3))]);
  });

  it('with the switch on judges even when the caller asked for no judgement, to know which groups are reviewed, and returns no refusal', async () => {
    __setReviewedGroupsExecuteForTest(true);
    judgeMock.mockResolvedValue(mixed());
    rows.readGroupMemberRows.mockResolvedValue(stored);
    rows.readAdmittedMemberRows.mockResolvedValue([{ groupId: G(2), deviceId: D(9) }]);
    const result = await readProtectiveGroupMembers([G(1), G(2), G(3)], { judge: false });
    expect(judgeMock).toHaveBeenCalledTimes(1);
    expect(result.members.get(G(2))).toEqual([D(2), D(9)]);
    expect(result.refusedGroups).toEqual([]);
  });

  it('reads nothing for no groups', async () => {
    const result = await readProtectiveGroupMembers([], { judge: true });
    expect(judgeMock).not.toHaveBeenCalled();
    expect(rows.readGroupMemberRows).not.toHaveBeenCalled();
    expect(result.members.size).toBe(0);
  });
});

describe('reviewedGroupMembersPredicate', () => {
  it('is the admitted-row predicate of the row module while reviewed groups run', () => {
    const predicate = { sql: 'admitted' };
    rows.admittedMembersPredicate.mockReturnValue(predicate);
    __setReviewedGroupsExecuteForTest(true);
    expect(reviewedGroupMembersPredicate(G(2), 'org-1')).toBe(predicate);
    expect(rows.admittedMembersPredicate).toHaveBeenCalledWith(G(2), 'org-1');
  });

  it('throws while reviewed groups do not run: a reviewed group is a refusal then', () => {
    expect(() => reviewedGroupMembersPredicate(G(2), 'org-1')).toThrow(/reviewed groups do not run/);
    expect(rows.admittedMembersPredicate).not.toHaveBeenCalled();
  });
});

describe('storedDeviceIdsForGroups', () => {
  it('returns each requested group\'s stored members without judging and never reads admissions, whatever the switch', async () => {
    __setReviewedGroupsExecuteForTest(true);
    rows.readGroupMemberRows.mockResolvedValue([{ groupId: G(2).toUpperCase(), deviceId: D(1) }, { groupId: G(2), deviceId: D(2) }]);
    const result = await storedDeviceIdsForGroups([G(1), G(2)]);
    expect([...result]).toEqual([[G(1), []], [G(2), [D(1), D(2)]]]);
    expect(rows.readGroupMemberRows).toHaveBeenCalledWith([G(1), G(2)]);
    expect(judgeMock).not.toHaveBeenCalled();
    expect(rows.readAdmittedMemberRows).not.toHaveBeenCalled();
  });

  it('reads nothing for no groups', async () => {
    expect((await storedDeviceIdsForGroups([])).size).toBe(0);
    expect(rows.readGroupMemberRows).not.toHaveBeenCalled();
  });
});
