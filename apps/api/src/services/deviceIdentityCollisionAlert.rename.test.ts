import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: { select: vi.fn() },
}));

vi.mock('./alertService', () => ({
  createAlert: vi.fn(async () => 'alert-created'),
  alertRuleOwnershipConditionForOrg: vi.fn(async () => 'ownership-condition'),
}));

vi.mock('./alertConditions', () => ({
  interpolateTemplate: vi.fn((tpl: string) => tpl),
}));

vi.mock('./unassignedPool/selectorPredicate', () => ({
  notParkedDeviceCondition: vi.fn(() => 'not-parked'),
}));

vi.mock('../db/schema', () => ({
  alertTemplates: {
    id: 'id',
    isBuiltIn: 'isBuiltIn',
    conditions: 'conditions',
    severity: 'severity',
    titleTemplate: 'titleTemplate',
    messageTemplate: 'messageTemplate',
  },
  alertRules: {
    id: 'id',
    name: 'name',
    templateId: 'templateId',
    isActive: 'isActive',
    targetType: 'targetType',
    targetId: 'targetId',
    overrideSettings: 'overrideSettings',
  },
  devices: {
    id: 'id',
    orgId: 'orgId',
    siteId: 'siteId',
    hostname: 'hostname',
    status: 'status',
    isEphemeral: 'isEphemeral',
    createdAt: 'createdAt',
  },
}));

import { db } from '../db';
import { createAlert } from './alertService';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
import { raiseRenamedHostnameCollisionAlert } from './deviceIdentityCollisionAlert';

/** One `select` chain; `orderBy` and `limit` both end it with `rows`. */
function mockSelectOnce(rows: Record<string, unknown>[]) {
  const limit = vi.fn().mockResolvedValue(rows);
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        limit,
        orderBy: vi.fn(() => ({ limit })),
      })),
    })),
  } as any);
}

const RENAMED = {
  id: 'device-renamed',
  orgId: 'org-1',
  siteId: 'site-1',
  hostname: 'host-2',
  isEphemeral: false,
};

describe('raiseRenamedHostnameCollisionAlert', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('raises the collision alert on the renamed device when an online device of its site holds the name', async () => {
    mockSelectOnce([RENAMED]);
    mockSelectOnce([
      { id: 'device-old-offline', status: 'offline' },
      { id: 'device-online', status: 'online' },
    ]);
    mockSelectOnce([{ id: 'tpl-collision', severity: 'high', titleTemplate: 't', messageTemplate: 'm' }]);
    mockSelectOnce([{ id: 'rule-1', name: 'Identity collision', overrideSettings: null }]);

    const result = await raiseRenamedHostnameCollisionAlert({ deviceId: 'device-renamed', hostname: 'host-2' });

    expect(result).toBe('alert-created');
    // A parked device in the holding org is checked at assignment instead.
    expect(notParkedDeviceCondition).toHaveBeenCalled();
    expect(createAlert).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: 'device-renamed',
      orgId: 'org-1',
      context: expect.objectContaining({
        hostname: 'host-2',
        newDeviceId: 'device-renamed',
        existingDeviceId: 'device-online',
        collidingDeviceIds: ['device-old-offline', 'device-online'],
      }),
    }));
  });

  it('words the alert for a rename, not for an enrollment', async () => {
    mockSelectOnce([RENAMED]);
    mockSelectOnce([{ id: 'device-online', status: 'online' }]);
    // The built-in template's own wording describes a new enrollment.
    mockSelectOnce([{
      id: 'tpl-collision',
      severity: 'high',
      titleTemplate: 'Possible device replacement: {{hostname}}',
      messageTemplate: 'A new agent enrolled as {{hostname}} while an existing device with that hostname was still online.',
    }]);
    mockSelectOnce([{ id: 'rule-1', name: 'Identity collision', overrideSettings: null }]);

    await raiseRenamedHostnameCollisionAlert({ deviceId: 'device-renamed', hostname: 'host-2' });

    const alert = vi.mocked(createAlert).mock.calls[0]![0] as { title: string; message: string; context: Record<string, unknown> };
    expect(alert.context.trigger).toBe('rename');
    expect(alert.title).toBe('Device renamed to a hostname in use: {{hostname}}');
    expect(alert.message).toContain('renamed itself to {{hostname}}');
    expect(alert.message).not.toContain('enrolled');
  });

  it('raises nothing when no device holding the name is online', async () => {
    mockSelectOnce([RENAMED]);
    mockSelectOnce([{ id: 'device-old-offline', status: 'offline' }]);

    const result = await raiseRenamedHostnameCollisionAlert({ deviceId: 'device-renamed', hostname: 'host-2' });

    expect(result).toBeNull();
    expect(createAlert).not.toHaveBeenCalled();
  });

  it('raises nothing when the stored hostname is no longer the reported one', async () => {
    // The rename was rolled back, or a later beat renamed the device again.
    mockSelectOnce([{ ...RENAMED, hostname: 'host-1' }]);

    const result = await raiseRenamedHostnameCollisionAlert({ deviceId: 'device-renamed', hostname: 'host-2' });

    expect(result).toBeNull();
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(createAlert).not.toHaveBeenCalled();
  });

  it('raises nothing for an ephemeral Quick Support device', async () => {
    mockSelectOnce([{ ...RENAMED, isEphemeral: true }]);

    const result = await raiseRenamedHostnameCollisionAlert({ deviceId: 'device-renamed', hostname: 'host-2' });

    expect(result).toBeNull();
    expect(db.select).toHaveBeenCalledTimes(1);
  });
});
