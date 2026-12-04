import { beforeEach, describe, expect, it, vi } from 'vitest';

const insert = vi.hoisted(() => vi.fn());
const select = vi.hoisted(() => vi.fn());
vi.mock('../db', () => ({ db: { insert, select } }));

import {
  createDraftDeployment,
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

beforeEach(() => {
  insert.mockReset();
  select.mockReset();
});

describe('createDraftDeployment', () => {
  it.each([
    [{ scope: 'organization' as const, allowedSiteIds: ['site-1'] }],
    [{ scope: 'organization' as const, allowedSiteIds: [] }],
    [{ scope: 'organization' as const, allowedSiteIds: undefined, allowedDeviceIds: ['dev-1'] }],
  ])('refuses a restricted caller %j without inserting', async (auth) => {
    await expect(createDraftDeployment(auth, VALUES)).rejects.toBeInstanceOf(SiteCeilingWriteDeniedError);
    expect(insert).not.toHaveBeenCalled();
  });

  it('inserts a draft for an unrestricted caller', async () => {
    const values = vi.fn(() => ({ returning: () => Promise.resolve([{ id: 'dep-1' }]) }));
    insert.mockReturnValue({ values });
    await expect(createDraftDeployment({ scope: 'organization', allowedSiteIds: undefined }, VALUES)).resolves.toEqual({ id: 'dep-1' });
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
        { scope: 'organization', allowedSiteIds: undefined },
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
        createDraftDeployment({ scope: 'organization', allowedSiteIds: undefined }, DEVICES_VALUES),
      ).resolves.toEqual({ id: 'dep-1' });
      expect(values).toHaveBeenCalledWith({ ...DEVICES_VALUES, status: 'draft' });
    });

    it('runs no ownership query for a config that carries no explicit ids', async () => {
      const values = vi.fn(() => ({ returning: () => Promise.resolve([{ id: 'dep-1' }]) }));
      insert.mockReturnValue({ values });
      await createDraftDeployment({ scope: 'organization', allowedSiteIds: undefined }, VALUES);
      expect(select).not.toHaveBeenCalled();
    });

    it('rejects ids that are not uuid-shaped as foreign without querying the database', async () => {
      const err: unknown = await createDraftDeployment(
        { scope: 'organization', allowedSiteIds: undefined },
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
        { scope: 'organization', allowedSiteIds: undefined },
        { ...DEVICES_VALUES, targetConfig: { type: 'devices', deviceIds: [OWN_DEVICE_ID, 'not-a-uuid'] } },
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForeignTargetDeviceIdsError);
      expect((err as { deviceIds: string[] }).deviceIds).toEqual(['not-a-uuid']);
      expect(insert).not.toHaveBeenCalled();
    });

    it('rejects a list longer than MAX_TARGET_DEVICE_IDS before querying the database', async () => {
      const deviceIds = Array.from({ length: MAX_TARGET_DEVICE_IDS + 1 }, () => OWN_DEVICE_ID);
      const err: unknown = await createDraftDeployment(
        { scope: 'organization', allowedSiteIds: undefined },
        { ...DEVICES_VALUES, targetConfig: { type: 'devices', deviceIds } },
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TooManyTargetDeviceIdsError);
      expect((err as { limit: number }).limit).toBe(MAX_TARGET_DEVICE_IDS);
      expect(select).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
    });
  });
});
