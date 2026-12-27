/**
 * resolveAutomationTargetDeviceIds — dual-ownership fan-out (#2133).
 *
 * A partner-wide automation (orgId NULL, partnerId set) resolves targets
 * across EVERY org under the owning partner; an org-owned automation keeps
 * the single-org shape. The real SQL is proven against Postgres in
 * automationsPartnerRls.integration.test.ts — these mocked tests pin the
 * per-branch wiring (owner-org resolution, per-org deployment loop, merge).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { resolveDeploymentTargetsMock, resolveWithWarningsMock } = vi.hoisted(() => ({
  resolveDeploymentTargetsMock: vi.fn(),
  resolveWithWarningsMock: vi.fn(),
}));

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    selectDistinct: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock('../db/schema', () => ({
  automationRuns: { id: 'id', automationId: 'automationId', status: 'status' },
  configPolicyAutomations: { featureLinkId: 'featureLinkId' },
  configPolicyFeatureLinks: { id: 'id', configPolicyId: 'configPolicyId' },
  configurationPolicies: { id: 'id', orgId: 'orgId' },
  devices: { id: 'id', orgId: 'orgId', hostname: 'hostname', osType: 'osType', status: 'status', displayName: 'displayName' },
  scripts: { id: 'id', deletedAt: 'deletedAt' },
  notificationChannels: { id: 'id', orgId: 'orgId', partnerId: 'partnerId' },
  automations: { id: 'id', orgId: 'orgId', partnerId: 'partnerId', runCount: 'runCount', lastRunAt: 'lastRunAt', updatedAt: 'updatedAt' },
  alerts: { id: 'id' },
  alertRules: { id: 'id', orgId: 'orgId', name: 'name', targetType: 'targetType', targetId: 'targetId' },
  alertTemplates: { id: 'id', orgId: 'orgId', name: 'name' },
  deviceGroupMemberships: { deviceId: 'deviceId', groupId: 'groupId' },
  organizations: { id: 'id', partnerId: 'partnerId' },
}));

vi.mock('./eventBus', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./deploymentEngine', () => ({
  resolveDeploymentTargets: resolveDeploymentTargetsMock,
}));

vi.mock('./deploymentTargetResolver', () => ({
  resolveDeploymentTargetsWithWarnings: resolveWithWarningsMock,
}));

vi.mock('./scriptDispatch', () => ({
  dispatchScriptToDevice: vi.fn().mockResolvedValue({ ok: false, code: 'insert_failed', error: 'mocked' }),
}));

vi.mock('./notificationSenders', () => ({
  getEmailRecipients: vi.fn().mockReturnValue([]),
  sendEmailNotification: vi.fn().mockResolvedValue({ success: false }),
  sendWebhookNotification: vi.fn().mockResolvedValue({ success: false }),
}));

import { db } from '../db';
import { resolveAutomationTargetDeviceIds, resolveAutomationTargetsDetailed } from './automationRuntime';

type AutomationRowLike = Parameters<typeof resolveAutomationTargetDeviceIds>[0];

function baseAutomation(overrides: Partial<AutomationRowLike>): AutomationRowLike {
  return {
    id: 'auto-1',
    orgId: null,
    partnerId: null,
    name: 'Test automation',
    description: null,
    enabled: true,
    trigger: { type: 'event', eventType: 'device.offline' },
    conditions: null,
    actions: [{ type: 'create_alert', alertSeverity: 'medium', alertMessage: 'x' }],
    onFailure: 'stop',
    notificationTargets: null,
    lastRunAt: null,
    runCount: 0,
    createdBy: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as AutomationRowLike;
}

/** db.select().from().where() resolving to `rows`. */
function mockSelectOnce(rows: unknown[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(rows),
    }),
  } as never);
}

/** Every string bound into a drizzle condition (its parameter values). */
function boundValues(condition: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<unknown>();
  const walk = (node: unknown) => {
    if (node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    const value = (node as { value?: unknown }).value;
    if (node.constructor?.name === 'Param' && typeof value === 'string') out.push(value);
    if (node.constructor?.name === 'Param' && Array.isArray(value)) out.push(...value.filter((v): v is string => typeof v === 'string'));
    for (const child of Object.values(node as Record<string, unknown>)) {
      if (typeof child === 'string' && Array.isArray(node)) out.push(child);
      walk(child);
    }
  };
  walk(condition);
  return out;
}

beforeEach(() => {
  vi.mocked(db.select).mockReset();
  resolveWithWarningsMock.mockReset();
  resolveDeploymentTargetsMock.mockReset();
});

describe('resolveAutomationTargetDeviceIds — dual-ownership fan-out (#2133)', () => {
  it('org-owned automation resolves devices in its own org only (no org fan-out query)', async () => {
    // Only ONE select: the org-device fallback (owner orgs = [orgId], no lookup).
    mockSelectOnce([{ id: 'device-1' }, { id: 'device-2' }]);

    const result = await resolveAutomationTargetDeviceIds(
      baseAutomation({ orgId: 'org-1', partnerId: null }),
    );

    expect(result).toEqual(['device-1', 'device-2']);
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);
  });

  it('partner-wide automation fans out to devices across ALL member orgs', async () => {
    // 1st select: member orgs of the owning partner; 2nd: their devices.
    mockSelectOnce([{ id: 'org-1' }, { id: 'org-2' }]);
    mockSelectOnce([{ id: 'device-1' }, { id: 'device-2' }, { id: 'device-3' }]);

    const result = await resolveAutomationTargetDeviceIds(
      baseAutomation({ orgId: null, partnerId: 'partner-1' }),
    );

    expect(result).toEqual(['device-1', 'device-2', 'device-3']);
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(2);
  });

  it('partner-wide automation with a deployment target config loops resolveDeploymentTargets per member org and merges', async () => {
    mockSelectOnce([{ id: 'org-1' }, { id: 'org-2' }]);
    resolveDeploymentTargetsMock
      .mockResolvedValueOnce(['device-1', 'device-shared'])
      .mockResolvedValueOnce(['device-2', 'device-shared']);

    const targetConfig = { type: 'all' };
    const result = await resolveAutomationTargetDeviceIds(
      baseAutomation({ orgId: null, partnerId: 'partner-1', conditions: targetConfig }),
    );

    expect(resolveDeploymentTargetsMock).toHaveBeenCalledTimes(2);
    expect(resolveDeploymentTargetsMock).toHaveBeenCalledWith({ orgId: 'org-1', targetConfig });
    expect(resolveDeploymentTargetsMock).toHaveBeenCalledWith({ orgId: 'org-2', targetConfig });
    expect(result.sort()).toEqual(['device-1', 'device-2', 'device-shared']);
  });

  describe('partner-wide filter target', () => {
    const targetConfig = { type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] } };
    const resolve = () => {
      mockSelectOnce([{ id: 'org-1' }, { id: 'org-2' }]);
      return resolveAutomationTargetsDetailed(baseAutomation({ orgId: null, partnerId: 'partner-1', conditions: targetConfig }));
    };
    const devices = (...deviceIds: string[]) => ({ deviceIds, warnings: [], refusedGroups: [] });
    const refused = (reason: string) => ({ deviceIds: [], warnings: [reason], refusedGroups: [], filterRefused: true });

    it('is resolved in every member org and merged', async () => {
      resolveWithWarningsMock.mockResolvedValueOnce(devices('device-1', 'device-shared')).mockResolvedValueOnce(devices('device-2', 'device-shared'));
      const result = await resolve();
      expect(resolveWithWarningsMock.mock.calls).toEqual([[{ orgId: 'org-1', targetConfig }], [{ orgId: 'org-2', targetConfig }]]);
      expect(result).toEqual({ deviceIds: ['device-1', 'device-shared', 'device-2'], warnings: [], problems: [] });
    });

    it('refused in every org is one problem, not one per org', async () => {
      resolveWithWarningsMock.mockResolvedValue(refused('no field of this filter can be used'));
      expect(await resolve()).toEqual({ deviceIds: [], warnings: [], problems: ['no field of this filter can be used'] });
    });

    it('refused in some orgs is a warning, and the others run', async () => {
      resolveWithWarningsMock.mockResolvedValueOnce(refused('group g1 is not in this organization')).mockResolvedValueOnce(devices('device-2'));
      expect(await resolve()).toEqual({ deviceIds: ['device-2'], warnings: ['group g1 is not in this organization'], problems: [] });
    });

    it('with no member org, a filter on a refused field is still a problem and any other is not', async () => {
      const inNoOrg = (field: string) => {
        mockSelectOnce([]);
        const filter = { operator: 'AND', conditions: [{ field, operator: 'equals', value: 'x' }] };
        return resolveAutomationTargetsDetailed(baseAutomation({ orgId: null, partnerId: 'partner-1', conditions: { type: 'filter', filter } }));
      };
      expect(await inNoOrg('hostname')).toEqual({ deviceIds: [], warnings: [], problems: [expect.stringContaining('(hostname)')] });
      expect(await inNoOrg('osType')).toEqual({ deviceIds: [], warnings: [], problems: [] });
      expect(resolveWithWarningsMock).not.toHaveBeenCalled();
    });

    it('that matches no device is neither', async () => {
      resolveWithWarningsMock.mockResolvedValue(devices());
      expect(await resolve()).toEqual({ deviceIds: [], warnings: [], problems: [] });
    });
  });

  it('partner-wide automation whose partner has no member orgs resolves zero devices', async () => {
    mockSelectOnce([]);

    const result = await resolveAutomationTargetDeviceIds(
      baseAutomation({ orgId: null, partnerId: 'partner-1' }),
    );

    expect(result).toEqual([]);
    // No device query when the owner resolves to no orgs.
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);
    expect(resolveDeploymentTargetsMock).not.toHaveBeenCalled();
  });

  it('restricted to one device, a partner-wide automation reads only that device\'s organization', async () => {
    const orgQuery = vi.fn().mockResolvedValue([{ id: 'org-2' }]);
    const deviceQuery = vi.fn().mockResolvedValue([{ id: 'device-2' }]);
    vi.mocked(db.select)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: orgQuery }) } as never)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: deviceQuery }) } as never);

    const result = await resolveAutomationTargetsDetailed(
      baseAutomation({ orgId: null, partnerId: 'partner-1' }),
      { onlyDevice: { deviceId: 'device-2', orgId: 'org-2' } },
    );

    expect(result.deviceIds).toEqual(['device-2']);
    // The organization and the device are predicates of the queries, not filters of their results.
    expect(boundValues(orgQuery.mock.calls[0]![0])).toEqual(expect.arrayContaining(['partner-1', 'org-2']));
    expect(boundValues(deviceQuery.mock.calls[0]![0])).toEqual(expect.arrayContaining(['org-2', 'device-2']));
  });

  it('unrestricted, the organization query names no single organization', async () => {
    const orgQuery = vi.fn().mockResolvedValue([{ id: 'org-1' }, { id: 'org-2' }]);
    vi.mocked(db.select)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: orgQuery }) } as never);
    mockSelectOnce([]);

    await resolveAutomationTargetsDetailed(baseAutomation({ orgId: null, partnerId: 'partner-1' }));

    expect(boundValues(orgQuery.mock.calls[0]![0])).not.toContain('org-2');
  });

  it('bad legacy data (neither axis set) resolves zero devices instead of throwing', async () => {
    const result = await resolveAutomationTargetDeviceIds(
      baseAutomation({ orgId: null, partnerId: null }),
    );

    expect(result).toEqual([]);
    expect(vi.mocked(db.select)).not.toHaveBeenCalled();
  });
});
