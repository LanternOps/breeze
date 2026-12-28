import { beforeEach, describe, expect, it, vi } from 'vitest';

const insert = vi.hoisted(() => vi.fn());
const select = vi.hoisted(() => vi.fn());
vi.mock('../db', () => ({ db: { insert, select } }));
// The execution-target judge's verdicts are covered by its own suites; here the
// gate's answer is given and the save rule (groupTargetSaveRule.ts) is real.
vi.mock('./executionTargetGating', async (importOriginal) => ({
  ...await importOriginal<typeof import('./executionTargetGating')>(),
  resolveExecutionSafeGroupIds: vi.fn(),
}));
import { resolveExecutionSafeGroupIds } from './executionTargetGating';

import {
  BrokenTargetGroupsError,
  createDraftDeployment,
  FilterTooLargeError,
  filterTooLargeRefusal,
  ForeignTargetDeviceIdsError,
  MAX_TARGET_DEVICE_IDS,
  TooManyTargetDeviceIdsError,
} from './deploymentWrites';
import { SiteCeilingWriteDeniedError } from './siteCeilingAccess';

const VALUES = {
  orgId: '00000000-0000-4000-8000-000000000001',
  name: 'Rollout',
  type: 'agent_update',
  payload: {},
  targetType: 'all',
  targetConfig: { type: 'all' },
  rolloutConfig: {},
  createdBy: '00000000-0000-4000-8000-000000000002',
};

/** Who reads a refusal's cause (groupRefusalDisclosure.ts): the organization's own reader. */
const READER = {
  orgId: VALUES.orgId, partnerId: null, partnerOrgAccess: undefined,
  accessibleOrgIds: [VALUES.orgId], canAccessOrg: (id: string) => id === VALUES.orgId,
};

beforeEach(() => {
  insert.mockReset();
  select.mockReset();
  vi.mocked(resolveExecutionSafeGroupIds).mockReset()
    .mockImplementation(async (groupIds) => ({ allowedGroupIds: [...groupIds], refusedGroups: [] }));
});

describe('createDraftDeployment', () => {
  it.each([
    [{ ...READER, scope: 'organization' as const, allowedSiteIds: ['site-1'] }],
    [{ ...READER, scope: 'organization' as const, allowedSiteIds: [] }],
    [{ ...READER, scope: 'organization' as const, allowedSiteIds: undefined, allowedDeviceIds: ['dev-1'] }],
  ])('refuses a restricted caller %j without inserting', async (auth) => {
    await expect(createDraftDeployment(auth, VALUES)).rejects.toBeInstanceOf(SiteCeilingWriteDeniedError);
    expect(insert).not.toHaveBeenCalled();
  });

  it('inserts a draft for an unrestricted caller', async () => {
    const values = vi.fn(() => ({ returning: () => Promise.resolve([{ id: 'dep-1' }]) }));
    insert.mockReturnValue({ values });
    await expect(createDraftDeployment({ ...READER, scope: 'organization' as const, allowedSiteIds: undefined }, VALUES)).resolves.toEqual({ deployment: { id: 'dep-1' }, warnings: [] });
    expect(values).toHaveBeenCalledWith({ ...VALUES, status: 'draft' });
  });

  describe('target device ownership (shared by POST /deployments, PUT and the AI tool)', () => {
    const OWN_DEVICE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const FOREIGN_DEVICE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const DEVICES_VALUES = {
      ...VALUES,
      targetType: 'devices',
      targetConfig: { type: 'devices', deviceIds: [OWN_DEVICE_ID, FOREIGN_DEVICE_ID] },
    };

    function ownDevices(rows: Array<{ id: string }>) {
      select.mockReturnValueOnce({
        from: vi.fn(() => ({ where: vi.fn(() => Promise.resolve(rows)) })),
      });
    }

    it('rejects ids the organization does not own before inserting', async () => {
      ownDevices([{ id: OWN_DEVICE_ID }]);
      const err: unknown = await createDraftDeployment(
        { ...READER, scope: 'organization' as const, allowedSiteIds: undefined },
        DEVICES_VALUES,
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForeignTargetDeviceIdsError);
      expect((err as { deviceIds: string[] }).deviceIds).toEqual([FOREIGN_DEVICE_ID]);
      expect(insert).not.toHaveBeenCalled();
    });

    it('inserts when every listed id is one of the organization\u2019s devices', async () => {
      ownDevices([{ id: OWN_DEVICE_ID }, { id: FOREIGN_DEVICE_ID }]);
      const values = vi.fn(() => ({ returning: () => Promise.resolve([{ id: 'dep-1' }]) }));
      insert.mockReturnValue({ values });
      await expect(
        createDraftDeployment({ ...READER, scope: 'organization' as const, allowedSiteIds: undefined }, DEVICES_VALUES),
      ).resolves.toEqual({ deployment: { id: 'dep-1' }, warnings: [] });
      expect(values).toHaveBeenCalledWith({ ...DEVICES_VALUES, status: 'draft' });
    });

    it('runs no ownership query for a config that carries no explicit ids', async () => {
      const values = vi.fn(() => ({ returning: () => Promise.resolve([{ id: 'dep-1' }]) }));
      insert.mockReturnValue({ values });
      await createDraftDeployment({ ...READER, scope: 'organization' as const, allowedSiteIds: undefined }, VALUES);
      expect(select).not.toHaveBeenCalled();
    });

    it('rejects ids that are not uuid-shaped as foreign without querying the database', async () => {
      const err: unknown = await createDraftDeployment(
        { ...READER, scope: 'organization' as const, allowedSiteIds: undefined },
        { ...DEVICES_VALUES, targetConfig: { type: 'devices', deviceIds: ['not-a-uuid'] } },
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForeignTargetDeviceIdsError);
      expect((err as { deviceIds: string[] }).deviceIds).toEqual(['not-a-uuid']);
      expect(select).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
    });

    it('queries only the uuid-shaped ids, so a malformed id is reported as foreign', async () => {
      ownDevices([{ id: OWN_DEVICE_ID }]);
      const err: unknown = await createDraftDeployment(
        { ...READER, scope: 'organization' as const, allowedSiteIds: undefined },
        { ...DEVICES_VALUES, targetConfig: { type: 'devices', deviceIds: [OWN_DEVICE_ID, 'not-a-uuid'] } },
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForeignTargetDeviceIdsError);
      expect((err as { deviceIds: string[] }).deviceIds).toEqual(['not-a-uuid']);
      expect(insert).not.toHaveBeenCalled();
    });

    it('rejects a list longer than MAX_TARGET_DEVICE_IDS before querying the database', async () => {
      const deviceIds = Array.from({ length: MAX_TARGET_DEVICE_IDS + 1 }, () => OWN_DEVICE_ID);
      const err: unknown = await createDraftDeployment(
        { ...READER, scope: 'organization' as const, allowedSiteIds: undefined },
        { ...DEVICES_VALUES, targetConfig: { type: 'devices', deviceIds } },
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TooManyTargetDeviceIdsError);
      expect((err as { limit: number }).limit).toBe(MAX_TARGET_DEVICE_IDS);
      expect(select).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
    });
  });

  describe('a filter target (shared by POST /deployments and the AI tool)', () => {
    const unrestricted = { ...READER, scope: 'organization' as const, allowedSiteIds: undefined };
    const leaf = { field: 'osType', operator: 'equals', value: 'windows' };

    it('refuses a filter of 501 conditions before any database access', async () => {
      const filter = { operator: 'AND', conditions: Array.from({ length: 501 }, () => leaf) };
      const err: unknown = await createDraftDeployment(unrestricted, { ...VALUES, targetType: 'filter', targetConfig: { type: 'filter', filter } })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(FilterTooLargeError);
      expect(filterTooLargeRefusal(err as FilterTooLargeError)).toMatchObject({ code: 'FILTER_TOO_LARGE' });
      expect(select).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
    });

    it('refuses a filter nested 10,000 groups deep without recursing', async () => {
      let filter: Record<string, unknown> = { operator: 'AND', conditions: [leaf] };
      for (let i = 0; i < 10_000; i++) filter = { operator: 'OR', conditions: [filter] };
      await expect(createDraftDeployment(unrestricted, { ...VALUES, targetType: 'filter', targetConfig: { type: 'filter', filter } }))
        .rejects.toBeInstanceOf(FilterTooLargeError);
      expect(insert).not.toHaveBeenCalled();
    });

    it('inserts a filter within the limits', async () => {
      insert.mockReturnValue({ values: vi.fn(() => ({ returning: () => Promise.resolve([{ id: 'dep-1' }]) })) });
      const filter = { operator: 'AND', conditions: Array.from({ length: 500 }, () => leaf) };
      await expect(createDraftDeployment(unrestricted, { ...VALUES, targetType: 'filter', targetConfig: { type: 'filter', filter } }))
        .resolves.toMatchObject({ deployment: { id: 'dep-1' } });
    });
  });

  describe('a groups target (the save rule, shared by POST /deployments, PUT and the AI tool)', () => {
    const G1 = 'a0000000-0000-4000-8000-000000000001';
    const G2 = 'a0000000-0000-4000-8000-000000000002';
    const GROUPS_VALUES = { ...VALUES, targetType: 'groups', targetConfig: { type: 'groups', groupIds: [G1, G2] } };
    const unrestricted = { ...READER, scope: 'organization' as const, allowedSiteIds: undefined };
    // The disclosure rule's read of the refused groups (groupRefusalDisclosure.ts).
    const groupRead = () => select.mockReturnValueOnce({
      from: () => ({ where: () => Promise.resolve([{ id: G2, orgId: VALUES.orgId, partnerId: null, siteId: null }]) }),
    });

    it('refuses a group with a broken definition before inserting, naming it and its reason', async () => {
      vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValueOnce({
        allowedGroupIds: [G1],
        refusedGroups: [{ id: G2, refusedFields: [], reason: 'limit', causeGroupId: G2 }],
      });
      groupRead();
      const err: unknown = await createDraftDeployment(unrestricted, GROUPS_VALUES).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BrokenTargetGroupsError);
      expect((err as BrokenTargetGroupsError).body).toMatchObject({
        code: 'GROUP_TARGET_BROKEN', groupIds: [G2], groups: [{ groupId: G2, reason: 'limit', causeGroupId: G2 }],
      });
      expect(resolveExecutionSafeGroupIds).toHaveBeenCalledWith([G1, G2], { members: { scope: 'group' }, orgId: VALUES.orgId });
      expect(insert).not.toHaveBeenCalled();
    });

    it('inserts with the warning when a group is refused only for device-reported fields', async () => {
      vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValueOnce({
        allowedGroupIds: [G1],
        refusedGroups: [{ id: G2, refusedFields: ['tags'], reason: 'refused_fields', causeGroupId: G2 }],
      });
      groupRead();
      insert.mockReturnValue({ values: vi.fn(() => ({ returning: () => Promise.resolve([{ id: 'dep-1' }]) })) });
      const result = await createDraftDeployment(unrestricted, GROUPS_VALUES);
      expect(result.deployment).toEqual({ id: 'dep-1' });
      expect(result.warnings).toEqual([expect.stringContaining('tags')]);
    });

    it('judges nothing for a target that names no group', async () => {
      insert.mockReturnValue({ values: vi.fn(() => ({ returning: () => Promise.resolve([{ id: 'dep-1' }]) })) });
      await createDraftDeployment(unrestricted, VALUES);
      expect(resolveExecutionSafeGroupIds).not.toHaveBeenCalled();
    });
  });
});
