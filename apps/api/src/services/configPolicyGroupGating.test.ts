import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { effectiveLinkRows, groupNameRows, causeGroupRows, judgeExecutionTargetGroupsMock } = vi.hoisted(() => ({
  effectiveLinkRows: { value: [] as Array<{ featureType: string }> },
  /** The requested- and cause-group read of the disclosure rule (groupRefusalDisclosure.ts): it selects `siteId`. */
  causeGroupRows: { value: [] as Array<{ id: string; orgId: string | null; partnerId: string | null; siteId: string | null }> },
  groupNameRows: { value: [] as Array<{ id: string; name: string }>, fail: false },
  judgeExecutionTargetGroupsMock: vi.fn(),
}));

vi.mock('../db', () => ({
  db: {
    selectDistinct: () => ({
      from: () => ({ where: async () => effectiveLinkRows.value }),
    }),
    select: (cols?: Record<string, unknown>) => ({
      from: () => ({
        where: async () => {
          if (cols && 'siteId' in cols) return causeGroupRows.value;
          if (groupNameRows.fail) throw new Error('name read failed');
          return groupNameRows.value;
        },
      }),
    }),
  },
  withDbTransaction: async (fn: () => Promise<unknown>) => fn(),
}));

vi.mock('./executionTargetGating', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./executionTargetGating')>()),
  judgeExecutionTargetGroups: judgeExecutionTargetGroupsMock,
}));

import {
  selfReportedGroupAssignmentWarnings,
  warningsForSelfReportedGroupAssignment,
} from './configPolicyGroupGating';

import { __setReviewedGroupsExecuteForTest } from './executionGroupMembers';

const ORG = 'org-1';
const orgCaller = {
  scope: 'organization' as const, orgId: ORG, partnerId: null, partnerOrgAccess: undefined,
  accessibleOrgIds: [ORG], canAccessOrg: (id: string) => id === ORG,
};
const siteCaller = { ...orgCaller, allowedSiteIds: ['site-1'] };
const everyCauseShown = { groupShown: () => true, causeShown: () => true };
const noCauseShown = { groupShown: () => true, causeShown: () => false };

const GROUP = { id: 'grp-1', refusedFields: ['hostname', 'tags'], reason: 'refused_fields' as const, causeGroupId: 'grp-1' };

const msg = (featureTypes: string[], groups = [GROUP], names = new Map<string, string>()) =>
  warningsForSelfReportedGroupAssignment(featureTypes, groups, names, everyCauseShown).map((w) => w.message);

describe('warningsForSelfReportedGroupAssignment', () => {
  it('names the group by its name, and returns the parts a client can translate', () => {
    const [warning] = warningsForSelfReportedGroupAssignment(['remote_access', 'containment', 'automation', 'helper'], [GROUP], new Map([['grp-1', 'Kiosks']]), everyCauseShown);
    expect(warning).toEqual({
      code: 'self_reported_group',
      groupId: 'grp-1',
      groupName: 'Kiosks',
      refusedFields: ['hostname', 'tags'],
      restrictOnly: ['containment', 'remote_access'],
      helperCeiling: true,
      notApplied: ['automation'],
      message: expect.stringContaining('Kiosks'),
    });
    expect(warning!.message).not.toContain('grp-1');
  });

  it('falls back to the group id when its name is not readable', () => {
    expect(msg(['remote_access'])[0]).toMatch(/grp-1/);
  });

  it('says remote access can only restrict through such a group', () => {
    const [warning] = msg(['remote_access', 'security']);
    expect(warning).toMatch(/grp-1/);
    expect(warning).toMatch(/hostname, tags/);
    expect(warning).toMatch(/remote_access/);
    expect(warning).toMatch(/only restrict/i);
    // Protective features apply as usual and are not mentioned.
    expect(warning).not.toMatch(/security/);
  });

  it('says other execution-gated features do not apply through such a group', () => {
    const [warning] = msg(['automation', 'maintenance']);
    expect(warning).toMatch(/automation, maintenance/);
    expect(warning).toMatch(/will not apply/i);
  });

  it('names both outcomes in one warning when the policy carries both kinds', () => {
    const warnings = msg(['remote_access', 'pam']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/remote_access/);
    expect(warnings[0]).toMatch(/pam/);
  });

  it('says the helper permission level can only be lowered and nothing else of helper applies', () => {
    const [warning] = msg(['helper', 'automation']);
    expect(warning).toMatch(/helper applies only its permission level/);
    expect(warning).toMatch(/^.*automation will not apply/m);
    expect(warning).not.toMatch(/helper, automation will not apply|automation, helper will not apply/);
  });

  it('returns nothing for a policy with only protective features', () => {
    expect(msg(['security', 'patch', 'monitors'])).toEqual([]);
  });

  it('returns nothing when no group is refused', () => {
    expect(msg(['remote_access'], [])).toEqual([]);
  });

  describe('a group refused for a broken definition', () => {
    const CYCLE = { id: 'grp-2', refusedFields: [], reason: 'cycle' as const, causeGroupId: 'grp-3' };

    it('gets a broken_group notice with its reason and the features that do not apply; the other features still apply', () => {
      const [warning] = warningsForSelfReportedGroupAssignment(['software_policy', 'remote_access', 'patch'], [CYCLE], new Map([['grp-2', 'Front desk']]), everyCauseShown);
      expect(warning).toEqual({
        code: 'broken_group',
        groupId: 'grp-2',
        groupName: 'Front desk',
        reason: 'cycle',
        causeGroupId: 'grp-3',
        restrictOnly: ['remote_access'],
        helperCeiling: false,
        notApplied: ['software_policy'],
        message: expect.stringContaining('Front desk'),
      });
      expect(warning!.message).toContain('grp-3');
      expect(warning!.message).not.toMatch(/reports about itself/);
      expect(warning!.message).toMatch(/software_policy will not apply/);
      expect(warning!.message).toMatch(/other features still apply/i);
    });

    it('gets the notice when a group its rules reference is unavailable', () => {
      const [warning] = warningsForSelfReportedGroupAssignment(
        ['automation'],
        [{ id: 'grp-2', refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: 'grp-9' }],
        new Map(),
        everyCauseShown,
      );
      expect(warning).toMatchObject({ code: 'broken_group', reason: 'unavailable', causeGroupId: 'grp-9', notApplied: ['automation'] });
    });

    it('gets no notice when the requested group itself is not found', () => {
      expect(warningsForSelfReportedGroupAssignment(
        ['automation'],
        [{ id: 'grp-2', refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: 'grp-2' }],
        new Map(),
        everyCauseShown,
      )).toEqual([]);
    });
  });

  describe('a refusal decided by a referenced group the caller cannot read', () => {
    it('a broken reference is reported unavailable, without the cause group', () => {
      const [warning] = warningsForSelfReportedGroupAssignment(
        ['automation'],
        [{ id: 'grp-2', refusedFields: [], reason: 'cycle', causeGroupId: 'grp-3' }],
        new Map([['grp-2', 'Front desk']]),
        noCauseShown,
      );
      expect(warning).toMatchObject({ code: 'broken_group', groupId: 'grp-2', reason: 'unavailable', notApplied: ['automation'] });
      expect(warning).not.toHaveProperty('causeGroupId');
      expect(warning!.message).toContain('Front desk');
      expect(warning!.message).not.toContain('grp-3');
      expect(warning!.message).not.toMatch(/cycle|chain/i);
    });

    it("a referenced group's device-reported fields are not named", () => {
      const [warning] = warningsForSelfReportedGroupAssignment(
        ['automation'],
        [{ id: 'grp-2', refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: 'grp-3' }],
        new Map(),
        noCauseShown,
      );
      expect(warning).toMatchObject({ code: 'broken_group', groupId: 'grp-2', reason: 'unavailable' });
      expect(JSON.stringify(warning)).not.toContain('grp-3');
      expect(JSON.stringify(warning)).not.toContain('hostname');
    });
  });
});

describe('selfReportedGroupAssignmentWarnings', () => {
  beforeEach(() => {
    judgeExecutionTargetGroupsMock.mockReset();
    effectiveLinkRows.value = [{ featureType: 'remote_access' }];
    causeGroupRows.value = [{ id: 'grp-1', orgId: ORG, partnerId: null, siteId: 'site-1' }];
  });

  it('checks only device-group targets', async () => {
    const warnings = await selfReportedGroupAssignmentWarnings('policy-1', [
      { level: 'organization', targetId: 'org-1' },
      { level: 'device', targetId: 'dev-1' },
    ], orgCaller);
    expect(warnings).toEqual([]);
    expect(judgeExecutionTargetGroupsMock).not.toHaveBeenCalled();
  });

  it('warns for a device group keyed on a field the device reports', async () => {
    judgeExecutionTargetGroupsMock.mockResolvedValue({ allowedGroupIds: [], reviewableGroupIds: [], refusedGroups: [GROUP] });
    const warnings = await selfReportedGroupAssignmentWarnings('policy-1', [{ level: 'device_group', targetId: 'grp-1' }], orgCaller);
    expect(judgeExecutionTargetGroupsMock).toHaveBeenCalledWith(['grp-1'], { members: { scope: 'group' } });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toMatch(/only restrict/i);
  });

  describe('a group whose devices a person admits', () => {
    const CYCLE = { id: 'grp-2', refusedFields: [], reason: 'cycle' as const, causeGroupId: 'grp-2' };
    const assignTo = (...ids: string[]) =>
      selfReportedGroupAssignmentWarnings('policy-1', ids.map((targetId) => ({ level: 'device_group', targetId })), orgCaller);
    beforeEach(() => {
      effectiveLinkRows.value = [{ featureType: 'automation' }];
      causeGroupRows.value = ['grp-1', 'grp-2'].map((id) => ({ id, orgId: ORG, partnerId: null, siteId: null }));
    });
    afterEach(() => __setReviewedGroupsExecuteForTest(null));

    it('gets no warning: its admitted devices run what the policy runs', async () => {
      judgeExecutionTargetGroupsMock.mockResolvedValue({ allowedGroupIds: [], reviewableGroupIds: ['grp-1'], refusedGroups: [GROUP] });
      expect(await assignTo('grp-1')).toEqual([]);
    });

    it('is compared without regard to letter case', async () => {
      judgeExecutionTargetGroupsMock.mockResolvedValue({ allowedGroupIds: [], reviewableGroupIds: ['GRP-1'], refusedGroups: [GROUP] });
      expect(await assignTo('grp-1')).toEqual([]);
    });

    it('keeps the warning of another group of the same assignment', async () => {
      judgeExecutionTargetGroupsMock.mockResolvedValue({ allowedGroupIds: [], reviewableGroupIds: ['grp-1'], refusedGroups: [GROUP, CYCLE] });
      expect(await assignTo('grp-1', 'grp-2')).toEqual([expect.objectContaining({ code: 'broken_group', groupId: 'grp-2', reason: 'cycle' })]);
    });

    it('keeps its own warning when something else is wrong with it', async () => {
      judgeExecutionTargetGroupsMock.mockResolvedValue({ allowedGroupIds: [], reviewableGroupIds: ['grp-2'], refusedGroups: [CYCLE] });
      expect(await assignTo('grp-2')).toEqual([expect.objectContaining({ code: 'broken_group', groupId: 'grp-2', reason: 'cycle' })]);
    });

    it('gets the warning while reviewed groups do not run', async () => {
      __setReviewedGroupsExecuteForTest(false);
      judgeExecutionTargetGroupsMock.mockResolvedValue({ allowedGroupIds: [], reviewableGroupIds: ['grp-1'], refusedGroups: [GROUP] });
      expect(await assignTo('grp-1')).toEqual([expect.objectContaining({ code: 'self_reported_group', groupId: 'grp-1' })]);
    });
  });

  it('a policy assignment to a broken group carries the warning (its other features apply)', async () => {
    effectiveLinkRows.value = [{ featureType: 'automation' }, { featureType: 'patch' }];
    judgeExecutionTargetGroupsMock.mockResolvedValue({
      allowedGroupIds: [], reviewableGroupIds: [],
      refusedGroups: [{ id: 'grp-1', refusedFields: [], reason: 'unreadable_rules', causeGroupId: 'grp-1' }],
    });
    const warnings = await selfReportedGroupAssignmentWarnings('policy-1', [{ level: 'device_group', targetId: 'grp-1' }], orgCaller);
    expect(warnings).toEqual([expect.objectContaining({ code: 'broken_group', reason: 'unreadable_rules', notApplied: ['automation'] })]);
  });

  it('reads the group names for the message', async () => {
    judgeExecutionTargetGroupsMock.mockResolvedValue({ allowedGroupIds: [], reviewableGroupIds: [], refusedGroups: [GROUP] });
    groupNameRows.value = [{ id: 'grp-1', name: 'Kiosks' }];
    const [warning] = await selfReportedGroupAssignmentWarnings('policy-1', [{ level: 'device_group', targetId: 'grp-1' }], orgCaller);
    expect(warning).toMatchObject({ groupName: 'Kiosks' });
    groupNameRows.value = [];
  });

  it('a failed group-name read still gives the notice, naming the group by its id', async () => {
    const err = vi.spyOn(console, 'warn').mockImplementation(() => {});
    judgeExecutionTargetGroupsMock.mockResolvedValue({ allowedGroupIds: [], reviewableGroupIds: [], refusedGroups: [GROUP] });
    groupNameRows.fail = true;
    try {
      const warnings = await selfReportedGroupAssignmentWarnings('policy-1', [{ level: 'device_group', targetId: 'grp-1' }], orgCaller);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({ groupId: 'grp-1', groupName: null, restrictOnly: ['remote_access'] });
      expect(warnings[0]!.message).toMatch(/grp-1/);
    } finally {
      groupNameRows.fail = false;
      err.mockRestore();
    }
  });

  it('a failed lookup gives no warnings instead of failing the assignment', async () => {
    const err = vi.spyOn(console, 'warn').mockImplementation(() => {});
    judgeExecutionTargetGroupsMock.mockRejectedValue(new Error('lookup failed'));
    await expect(selfReportedGroupAssignmentWarnings('policy-1', [{ level: 'device_group', targetId: 'grp-1' }], orgCaller)).resolves.toEqual([]);
    err.mockRestore();
  });

  describe('a referenced group on a site the caller cannot read', () => {
    const viaSite2 = { id: 'grp-1', refusedFields: [], reason: 'cycle' as const, causeGroupId: 'grp-3' };
    beforeEach(() => {
      causeGroupRows.value = [
        { id: 'grp-1', orgId: ORG, partnerId: null, siteId: 'site-1' },
        { id: 'grp-3', orgId: ORG, partnerId: null, siteId: 'site-2' },
      ];
      effectiveLinkRows.value = [{ featureType: 'automation' }];
      judgeExecutionTargetGroupsMock.mockResolvedValue({ allowedGroupIds: [], reviewableGroupIds: [], refusedGroups: [viaSite2] });
    });

    it('a site-restricted caller gets the notice without the reason or the cause group', async () => {
      const warnings = await selfReportedGroupAssignmentWarnings('policy-1', [{ level: 'device_group', targetId: 'grp-1' }], siteCaller);
      expect(warnings).toEqual([expect.objectContaining({ code: 'broken_group', groupId: 'grp-1', reason: 'unavailable' })]);
      expect(JSON.stringify(warnings)).not.toContain('grp-3');
    });

    it('an unrestricted caller gets the reason and the cause group', async () => {
      const warnings = await selfReportedGroupAssignmentWarnings('policy-1', [{ level: 'device_group', targetId: 'grp-1' }], orgCaller);
      expect(warnings).toEqual([expect.objectContaining({ code: 'broken_group', reason: 'cycle', causeGroupId: 'grp-3' })]);
    });
  });

  // The assignment routes refuse a target the caller may not read before they
  // ask; the notice does not rely on it.
  describe('a requested group on a site the caller cannot read', () => {
    beforeEach(() => {
      causeGroupRows.value = [{ id: 'grp-3', orgId: ORG, partnerId: null, siteId: 'site-2' }];
      effectiveLinkRows.value = [{ featureType: 'automation' }];
    });

    it.each([
      ['broken', { id: 'grp-3', refusedFields: [], reason: 'cycle' as const, causeGroupId: 'grp-3' }],
      ['refused for its fields', { id: 'grp-3', refusedFields: ['hostname'], reason: 'refused_fields' as const, causeGroupId: 'grp-3' }],
    ])('a site-restricted caller gets no notice for it (%s), as for a group that is not found', async (_label, refused) => {
      judgeExecutionTargetGroupsMock.mockResolvedValue({ allowedGroupIds: [], reviewableGroupIds: [], refusedGroups: [refused] });
      const warnings = await selfReportedGroupAssignmentWarnings('policy-1', [{ level: 'device_group', targetId: 'grp-3' }], siteCaller);
      expect(warnings).toEqual([]);
    });

    it('control: an unrestricted caller gets the notice with the reason', async () => {
      judgeExecutionTargetGroupsMock.mockResolvedValue({
        allowedGroupIds: [], reviewableGroupIds: [], refusedGroups: [{ id: 'grp-3', refusedFields: [], reason: 'cycle', causeGroupId: 'grp-3' }],
      });
      const warnings = await selfReportedGroupAssignmentWarnings('policy-1', [{ level: 'device_group', targetId: 'grp-3' }], orgCaller);
      expect(warnings).toEqual([expect.objectContaining({ code: 'broken_group', groupId: 'grp-3', reason: 'cycle' })]);
    });
  });

  it('skips the group lookup when the policy has no execution-gated feature', async () => {
    effectiveLinkRows.value = [{ featureType: 'security' }];
    const warnings = await selfReportedGroupAssignmentWarnings('policy-1', [{ level: 'device_group', targetId: 'grp-1' }], orgCaller);
    expect(warnings).toEqual([]);
    expect(judgeExecutionTargetGroupsMock).not.toHaveBeenCalled();
  });
});
