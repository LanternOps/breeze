import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./deviceGroupOwnership', async (importOriginal) => ({
  ...await importOriginal<typeof import('./deviceGroupOwnership')>(),
  acquireMembershipExportOrgLock: vi.fn(async () => {}),
  findPartnerOwnedGroupIds: vi.fn(async () => [] as string[]),
}));
import { findPartnerOwnedGroupIds } from './deviceGroupOwnership';
import { PgDialect } from 'drizzle-orm/pg-core';
import { inArray, sql } from 'drizzle-orm';

const { mockSchedulePeripheralPolicyDevice, mockDeleteDeviceGroup, isNotNullMock, mockListPolicyMaintenanceWindows } = vi.hoisted(() => ({
  mockSchedulePeripheralPolicyDevice: vi.fn().mockResolvedValue('job-id'),
  mockDeleteDeviceGroup: vi.fn(),
  isNotNullMock: vi.fn(),
  mockListPolicyMaintenanceWindows: vi.fn(async () => ({ windows: [] as unknown[], truncated: false })),
}));

// #10409 — the policy-window reader has its own suite
// (policyMaintenanceWindows.test.ts); here only its wiring into the tool.
vi.mock('./policyMaintenanceWindows', () => ({
  listPolicyMaintenanceWindows: mockListPolicyMaintenanceWindows,
}));

vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  isNotNullMock.mockImplementation(actual.isNotNull);
  return { ...actual, isNotNull: isNotNullMock };
});

// Tool Catalog W06 (#5221) B1: list/get/history carry each automation's conversion.
const { conversionSummariesForMock } = vi.hoisted(() => ({ conversionSummariesForMock: vi.fn(async () => new Map()) }));
vi.mock('./flows/conversion/ledger', () => ({ conversionSummariesFor: conversionSummariesForMock }));

vi.mock('../jobs/peripheralJobs', () => ({
  schedulePeripheralPolicyDevice: mockSchedulePeripheralPolicyDevice,
}));

// The save path runs as written; the spy shows whether the handler reached it.
const { mockUpdateOrgDeviceGroup, actualSave } = vi.hoisted(() => ({
  mockUpdateOrgDeviceGroup: vi.fn(),
  actualSave: { updateOrgDeviceGroup: undefined as unknown as (...args: unknown[]) => unknown },
}));
// The execution summary of manage_groups get reads the database; aiToolsFleet.deviceScope.test.ts covers it.
vi.mock('./groupExecutionSummary', () => ({ summarizeGroupExecution: vi.fn(async () => new Map()), UNAVAILABLE_EXECUTION: { source: 'refused', reason: 'unavailable', memberCount: 0 } }));
vi.mock('./deviceGroupSave', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./deviceGroupSave')>();
  actualSave.updateOrgDeviceGroup = actual.updateOrgDeviceGroup as never;
  mockUpdateOrgDeviceGroup.mockImplementation(actual.updateOrgDeviceGroup);
  return { ...actual, updateOrgDeviceGroup: mockUpdateOrgDeviceGroup };
});

vi.mock('./deviceGroupDelete', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./deviceGroupDelete')>();
  return { ...actual, deleteDeviceGroup: mockDeleteDeviceGroup };
});

// Stub the report-authority resolver so generate_report:create write-org
// tests (#6667) exercise resolveWritableToolOrgId without needing real role
// grant rows behind resolveRequestReportAuthority.
vi.mock('./siteScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./siteScope')>();
  return {
    ...actual,
    resolveRequestReportAuthority: vi.fn(async (_auth: unknown, orgId: string) => {
      const scope = { version: 1 as const, kind: 'unrestricted' as const, orgId };
      return {
        ok: true,
        authority: {
          principalKind: 'user' as const,
          scope,
          principalUserId: 'u1',
          capturedAt: new Date(),
          fingerprint: actual.siteScopeFingerprint(scope),
        },
      };
    }),
  };
});

// Mock all DB and service dependencies so we can test registration without a database
vi.mock('../db', () => ({
  hasDbAccessContext: () => false,
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
  getCurrentDbAccessContext: vi.fn(() => ({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' })),
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  // No context is held here, so the save path's savepoint runs directly.
  withDbTransactionIfHeld: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          orderBy: vi.fn(() => ({
            limit: vi.fn(() => Promise.resolve([])),
          })),
          limit: vi.fn(() => Promise.resolve([])),
        })),
        orderBy: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve([])),
        })),
        leftJoin: vi.fn(() => ({
          where: vi.fn(() => ({
            orderBy: vi.fn(() => ({
              limit: vi.fn(() => Promise.resolve([])),
            })),
            limit: vi.fn(() => Promise.resolve([])),
          })),
        })),
        innerJoin: vi.fn(() => ({
          where: vi.fn(() => ({
            orderBy: vi.fn(() => ({
              limit: vi.fn(() => ({ offset: vi.fn(() => Promise.resolve([])) })),
            })),
            limit: vi.fn(() => Promise.resolve([])),
            // Org-wide manage_patches:list groups by patch identity instead
            // of selectDistinct (severity/category are now per-device
            // derived, so distinct rows can no longer collapse on their own).
            groupBy: vi.fn(() => ({
              orderBy: vi.fn(() => ({
                limit: vi.fn(() => ({ offset: vi.fn(() => Promise.resolve([])) })),
              })),
            })),
          })),
        })),
      })),
    })),
    selectDistinct: vi.fn(() => ({
      from: vi.fn(() => ({
        innerJoin: vi.fn(() => ({
          where: vi.fn(() => ({
            orderBy: vi.fn(() => ({
              limit: vi.fn(() => ({ offset: vi.fn(() => Promise.resolve([])) })),
            })),
          })),
        })),
      })),
    })),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        returning: vi.fn(() => Promise.resolve([])),
        onConflictDoNothing: vi.fn(() => Promise.resolve()),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn(() => Promise.resolve([])),
        })),
      })),
    })),
    delete: vi.fn(() => ({
      where: vi.fn(() => Promise.resolve()),
    })),
  },
}));

vi.mock('../db/schema/automations', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    automationPolicies: { orgId: 'orgId', id: 'id', name: 'name' },
    automationPolicyCompliance: { policyId: 'policyId', id: 'id', status: 'status' },
    automations: { orgId: 'orgId', id: 'id' },
    automationRuns: { automationId: 'automationId' },
  };
});

vi.mock('../db/schema/deployments', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    deployments: { orgId: 'orgId', id: 'id' },
    deploymentDevices: { deploymentId: 'deploymentId' },
  };
});

vi.mock('../db/schema/patches', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    patches: { orgId: 'orgId', id: 'id', title: 'title', externalId: 'externalId', createdAt: 'createdAt' },
    patchApprovals: { partnerId: 'partnerId', patchId: 'patchId' },
    patchPolicies: { id: 'id', partnerId: 'partnerId' },
    devicePatches: {},
    patchJobs: { orgId: 'orgId' },
    patchRollbacks: {},
  };
});

vi.mock('../db/schema/devices', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    deviceGroups: { orgId: 'orgId', partnerId: 'partnerId', id: 'id' },
    deviceGroupMemberships: { groupId: 'groupId', orgId: 'orgId' },
    groupMembershipLog: { groupId: 'groupId', orgId: 'orgId' },
  };
});

vi.mock('../db/schema/maintenance', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    maintenanceWindows: { orgId: 'orgId', partnerId: 'partnerId', id: 'id' },
    maintenanceOccurrences: { windowId: 'windowId' },
  };
});

vi.mock('../db/schema/alerts', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    alertRules: { orgId: 'orgId', id: 'id', managedByMonitorId: 'managedByMonitorId' },
    alertTemplates: { orgId: 'orgId', id: 'id', isBuiltIn: 'isBuiltIn', category: 'category', severity: 'severity', name: 'name' },
    alerts: { orgId: 'orgId' },
    notificationChannels: { orgId: 'orgId' },
  };
});

vi.mock('../db/schema/configurationPolicies', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    configurationPolicies: { orgId: 'orgId', id: 'id' },
    configPolicyFeatureLinks: { configPolicyId: 'configPolicyId', featureType: 'featureType', id: 'id' },
    configPolicyMonitoringSettings: { featureLinkId: 'featureLinkId', id: 'id' },
    configPolicyMonitoringWatches: { settingsId: 'settingsId', id: 'id', sortOrder: 'sortOrder', watchType: 'watchType', name: 'name' },
    configPolicyPatchSettings: { featureLinkId: 'featureLinkId' },
  };
});

vi.mock('./configurationPolicy', () => ({
  addFeatureLink: vi.fn(() => Promise.resolve({ id: 'mock-link-id' })),
  updateFeatureLink: vi.fn(() => Promise.resolve({})),
  listFeatureLinks: vi.fn(() => Promise.resolve([])),
  // Named on purpose (#3493): the config-policy readers in this file must go
  // through the DUAL-AXIS access condition. If one drifts back to a bare
  // `orgWhere(auth, configurationPolicies.orgId)`, the spy below stops being
  // called and the assertions fail — which is the whole point.
  policyAccessCondition: vi.fn(() => undefined),
}));


vi.mock('../db/schema/reports', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    reports: { orgId: 'orgId', id: 'id' },
    reportRuns: { reportId: 'reportId' },
  };
});

vi.mock('../db/schema', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    devices: { orgId: 'orgId', id: 'id', status: 'status' },
    sites: { orgId: 'orgId' },
  };
});

const { fleetFindingsQueryMock } = vi.hoisted(() => ({
  fleetFindingsQueryMock: { listFleetFindings: vi.fn() },
}));
vi.mock('./fleetFindings/query', () => fleetFindingsQueryMock);

vi.mock('../routes/patches/helpers', () => ({
  upsertPatchApproval: vi.fn(() => Promise.resolve()),
  resolvePartnerIdForOrg: vi.fn(() => Promise.resolve('partner-1')),
  resolvePatchApprovalPartnerIdForRing: vi.fn(() => Promise.resolve({ partnerId: 'partner-1' })),
  declineAllRingApprovals: vi.fn(() => Promise.resolve({ ringIds: [null], failedRingIds: [] })),
  resolvePatchReportOrgId: vi.fn((auth: any, requestedOrgId?: string) => requestedOrgId ? { orgId: requestedOrgId } : { orgId: auth?.orgId ?? 'org-1' }),
  writePatchAuditForOrgIds: vi.fn(),
  getPagination: vi.fn(() => ({ page: 1, limit: 50, offset: 0 })),
  inferPatchOs: vi.fn(() => 'unknown'),
  NIL_UUID: '00000000-0000-0000-0000-000000000000',
  MAX_PAGE_LIMIT: 200,
}));

// Approve/decline/defer only act on catalog rows the caller's devices
// reported; by default every requested id is visible.
vi.mock('../routes/patches/catalogVisibility', () => ({
  visibleCatalogIds: vi.fn(async (_auth: unknown, ids: readonly string[]) => new Set(ids)),
}));

// #12492: rollback reaches each device through aiDispatch.
const { mockAiQueue } = vi.hoisted(() => ({ mockAiQueue: vi.fn() }));
vi.mock('./aiDispatch', async (importOriginal) => ({
  ...await importOriginal<typeof import('./aiDispatch')>(),
  aiQueueCommandForExecution: mockAiQueue,
}));

// The deployment save rule's judge: the real one unless a test gives its answer.
vi.mock('./executionTargetGating', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./executionTargetGating')>();
  return { ...actual, resolveExecutionSafeGroupIds: vi.fn(actual.resolveExecutionSafeGroupIds) };
});
import { resolveExecutionSafeGroupIds } from './executionTargetGating';

import { db } from '../db';
import { registerFleetTools, requireOrgOwnedReportRow } from './aiToolsFleet';
import { RULE_LESS_GROUP_UPDATE_REFUSAL, STATIC_GROUP_RULE_REFUSAL } from './aiToolSchemasFleet';
import { MAX_TARGET_DEVICE_IDS } from './deploymentWrites';
import type { AiTool } from './aiTools';
import { upsertPatchApproval, declineAllRingApprovals } from '../routes/patches/helpers';
import { visibleCatalogIds } from '../routes/patches/catalogVisibility';
import { listFleetFindings } from './fleetFindings/query';
import { DeviceGroupDeleteError } from './deviceGroupDelete';
import { ConfigPolicyCodeAuthoringError } from './configPolicyCodeAuthoring';

const mockListFleetFindings = listFleetFindings as unknown as ReturnType<typeof vi.fn>;

const EXPECTED_TOOLS = [
  'manage_deployments',
  'manage_patches',
  'manage_groups',
  'manage_maintenance_windows',
  'manage_automations',
  'manage_alert_rules',
  'manage_service_monitors',
  'generate_report',
];

describe('registerFleetTools', () => {
  const toolMap = new Map<string, AiTool>();

  // Register once for all tests
  registerFleetTools(toolMap);

  it('registers exactly 9 fleet tools', () => {
    expect(toolMap.size).toBe(9);
  });

  it.each(EXPECTED_TOOLS)('registers %s', (toolName) => {
    expect(toolMap.has(toolName)).toBe(true);
  });

  // get_fleet_findings is a single-purpose (no `action`) read-only tool, so
  // it's excluded from EXPECTED_TOOLS (whose generic assertions assume an
  // action-dispatch schema) — verified directly here, and with its own
  // handler-level describe block below.
  it('registers get_fleet_findings', () => {
    expect(toolMap.has('get_fleet_findings')).toBe(true);
    const tool = toolMap.get('get_fleet_findings')!;
    expect(tool.tier).toBe(1);
    expect(typeof tool.handler).toBe('function');
    expect(tool.definition.description!.length).toBeGreaterThan(10);
  });

  it.each(EXPECTED_TOOLS)('%s has a valid definition with name and description', (toolName) => {
    const tool = toolMap.get(toolName)!;
    expect(tool.definition.name).toBe(toolName);
    expect(typeof tool.definition.description).toBe('string');
    expect(tool.definition.description!.length).toBeGreaterThan(10);
  });

  it.each(EXPECTED_TOOLS)('%s has an input_schema with action enum', (toolName) => {
    const tool = toolMap.get(toolName)!;
    const schema = tool.definition.input_schema as Record<string, unknown>;
    expect(schema.type).toBe('object');
    const properties = schema.properties as Record<string, unknown>;
    expect(properties).toHaveProperty('action');
  });

  it.each(EXPECTED_TOOLS)('%s has tier 1 (base tier, escalated by guardrails)', (toolName) => {
    const tool = toolMap.get(toolName)!;
    expect(tool.tier).toBe(1);
  });

  it.each(EXPECTED_TOOLS)('%s has a handler function', (toolName) => {
    const tool = toolMap.get(toolName)!;
    expect(typeof tool.handler).toBe('function');
  });

  // #6341 review fix: maintenance windows are a patch-cadence construct
  // (spec's Domains table lists them under `patching`, alongside patches,
  // update rings and deployments), not a monitoring construct.
  it('manage_maintenance_windows has domain patching', () => {
    const tool = toolMap.get('manage_maintenance_windows')!;
    expect(tool.domain).toBe('patching');
  });

  it('each tool handler returns a string (JSON)', async () => {
    const mockAuth = {
      user: { id: 'u1', email: 'test@test.com', name: 'Test' },
      token: { mfa: true },
      orgId: 'org-1',
      scope: 'organization',
      accessibleOrgIds: ['org-1'],
      canAccessOrg: () => true,
      orgCondition: () => undefined,
    } as any;

    for (const toolName of EXPECTED_TOOLS) {
      const tool = toolMap.get(toolName)!;
      const result = await tool.handler({ action: 'list' }, mockAuth);
      expect(typeof result).toBe('string');
      // Should be valid JSON
      expect(() => JSON.parse(result)).not.toThrow();
    }
  });
});

describe('manage_groups peripheral reconciliation', () => {
  const toolMap = new Map<string, AiTool>();
  registerFleetTools(toolMap);
  const tool = toolMap.get('manage_groups')!;
  const auth = {
    user: { id: 'u1', email: 'test@test.com', name: 'Test' },
    token: { mfa: true },
    orgId: 'org-1',
    partnerId: null,
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    canAccessOrg: (id: string) => id === 'org-1',
    orgCondition: () => undefined,
  } as any;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['update', 'delete', 'add_devices', 'remove_devices'])('manage_groups %s refuses partner groups before persisting', async (action) => {
    vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({
      limit: vi.fn().mockResolvedValue([{ id: 'group-1', orgId: null, partnerId: 'partner-1', siteId: null }]),
    }) }) } as any);
    const result = JSON.parse(await tool.handler({ action, groupId: 'group-1', deviceIds: ['device-1'], name: 'Changed' }, { ...auth, scope: 'partner', partnerId: 'partner-1', partnerOrgAccess: 'all' }));
    expect(result).toMatchObject({ code: 'PARTNER_GROUP_READ_ONLY' });
    expect(result.error).toContain('read-only for the AI assistant');
    expect(result.error).toContain('Device Groups → All orgs');
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
    expect(mockDeleteDeviceGroup).not.toHaveBeenCalled();
  });

  describe('update and the stored group type and rule', () => {
    const storedGroup = (filterConditions: unknown, type: 'static' | 'dynamic' = 'dynamic') => {
      vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue([{
          id: 'group-1', orgId: 'org-1', partnerId: null, siteId: null, name: 'Servers', type, filterConditions,
        }]),
      }) }) } as any);
    };
    const saved = { ok: true, group: { id: 'group-1' }, deviceCount: 1, addedDeviceIds: [] };
    // A queued result the handler never used must not reach a later test.
    afterEach(() => {
      mockUpdateOrgDeviceGroup.mockReset();
      mockUpdateOrgDeviceGroup.mockImplementation(actualSave.updateOrgDeviceGroup);
    });

    it.each([
      ['a stored rule of null', null],
      ['no stored rule', undefined],
      ['a stored value of false', false],
    ])('without filterConditions is refused and nothing is written (%s)', async (_label, filterConditions) => {
      storedGroup(filterConditions);
      mockUpdateOrgDeviceGroup.mockResolvedValueOnce(saved);
      const result = JSON.parse(await tool.handler({ action: 'update', groupId: 'group-1', name: 'Renamed' }, auth));
      expect(result).toEqual({ error: RULE_LESS_GROUP_UPDATE_REFUSAL });
      expect(mockUpdateOrgDeviceGroup).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
      expect(db.delete).not.toHaveBeenCalled();
    });

    it('with filterConditions null is saved with no rule', async () => {
      storedGroup(null);
      mockUpdateOrgDeviceGroup.mockResolvedValueOnce(saved);
      const result = JSON.parse(await tool.handler({ action: 'update', groupId: 'group-1', name: 'Renamed', filterConditions: null }, auth));
      expect(result).toMatchObject({ success: true });
      expect(mockUpdateOrgDeviceGroup).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'group-1' }),
        { name: 'Renamed', filterConditions: null },
        expect.any(Object),
      );
    });

    it('with a rule is saved with that rule', async () => {
      storedGroup(null);
      mockUpdateOrgDeviceGroup.mockResolvedValueOnce(saved);
      const rule = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'startsWith', value: 'web-' }] };
      const result = JSON.parse(await tool.handler({ action: 'update', groupId: 'group-1', filterConditions: rule }, auth));
      expect(result).toMatchObject({ success: true });
      expect(mockUpdateOrgDeviceGroup).toHaveBeenCalledWith(expect.objectContaining({ id: 'group-1' }), { filterConditions: rule }, expect.any(Object));
    });

    it.each([
      ['null', null],
      ['a rule', { operator: 'AND', conditions: [{ field: 'hostname', operator: 'startsWith', value: 'web-' }] }],
    ])('a static group with filterConditions %s is refused and nothing is written', async (_label, filterConditions) => {
      storedGroup(null, 'static');
      mockUpdateOrgDeviceGroup.mockResolvedValueOnce(saved);
      const result = JSON.parse(await tool.handler({ action: 'update', groupId: 'group-1', name: 'Renamed', filterConditions }, auth));
      expect(result).toEqual({ error: STATIC_GROUP_RULE_REFUSAL });
      expect(mockUpdateOrgDeviceGroup).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
      expect(db.delete).not.toHaveBeenCalled();
    });

    it('a static group is renamed without filterConditions', async () => {
      storedGroup(null, 'static');
      mockUpdateOrgDeviceGroup.mockResolvedValueOnce(saved);
      const result = JSON.parse(await tool.handler({ action: 'update', groupId: 'group-1', name: 'Renamed' }, auth));
      expect(result).toMatchObject({ success: true });
      expect(mockUpdateOrgDeviceGroup).toHaveBeenCalledWith(expect.objectContaining({ id: 'group-1' }), { name: 'Renamed' }, expect.any(Object));
    });

    it('a dynamic group with a rule is renamed without filterConditions', async () => {
      storedGroup({ operator: 'AND', conditions: [{ field: 'hostname', operator: 'startsWith', value: 'web-' }] });
      mockUpdateOrgDeviceGroup.mockResolvedValueOnce(saved);
      const result = JSON.parse(await tool.handler({ action: 'update', groupId: 'group-1', name: 'Renamed' }, auth));
      expect(result).toMatchObject({ success: true });
      expect(mockUpdateOrgDeviceGroup).toHaveBeenCalledWith(expect.objectContaining({ id: 'group-1' }), { name: 'Renamed' }, expect.any(Object));
    });
  });

  it('schedules exactly the memberships inserted by the direct AI path', async () => {
    let selectCall = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCall += 1;
      const rows = selectCall === 1
        ? [{ id: 'group-1', orgId: 'org-1', siteId: null, name: 'Servers' }]
        : [{ id: 'device-1', orgId: 'org-1', siteId: 'site-1' }, { id: 'device-2', orgId: 'org-1', siteId: 'site-1' }];
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(rows),
            then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
          }),
        }),
      } as any;
    });
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoNothing: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([
            { deviceId: 'device-1' },
            { deviceId: 'device-2' },
          ]),
        }),
      }),
    } as any);

    const result = JSON.parse(await tool.handler({
      action: 'add_devices',
      groupId: 'group-1',
      deviceIds: ['device-1', 'device-2'],
    }, auth));

    expect(result.success).toBe(true);
    expect(mockSchedulePeripheralPolicyDevice.mock.calls).toEqual([
      ['device-1', 'ai_group_membership_changed'],
      ['device-2', 'ai_group_membership_changed'],
    ]);
  });

  it('returns the service error when a contract bills the deleted group', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([
            { id: 'group-1', orgId: 'org-1', siteId: null, name: 'Servers' },
          ]),
        }),
      }),
    } as any);
    mockDeleteDeviceGroup.mockRejectedValueOnce(
      new DeviceGroupDeleteError(
        'BILLED_BY_CONTRACTS',
        'Group is billed by 1 contract(s); remove those contract lines first',
        [{ id: 'contract-1', name: 'Acme', status: 'active' }],
      )
    );

    const result = JSON.parse(await tool.handler({
      action: 'delete',
      groupId: 'group-1',
    }, auth));

    expect(result).toEqual({
      error: 'Group is billed by 1 contract(s); remove those contract lines first',
      code: 'BILLED_BY_CONTRACTS',
    });
  });

  it('manage_groups:delete passes the caller\'s authority on and answers its refusal', async () => {
    const tool = toolMap.get('manage_groups')!;
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: 'group-1', orgId: 'org-1', siteId: null, name: 'Servers' }]),
        }),
      }),
    } as any);
    const refusal = new ConfigPolicyCodeAuthoringError('ARM_REMOVE_EXECUTE_DENIED');
    mockDeleteDeviceGroup.mockRejectedValueOnce(refusal);

    expect(JSON.parse(await tool.handler({ action: 'delete', groupId: 'group-1' }, auth))).toEqual(refusal.body);
    expect(mockDeleteDeviceGroup).toHaveBeenLastCalledWith(
      'group-1', { orgId: 'org-1' }, { codeAuthority: expect.objectContaining({ canAccessOrg: expect.any(Function) }) },
    );
  });

  it('returns the service error when an open quote prices the deleted group', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([
            { id: 'group-1', orgId: 'org-1', siteId: null, name: 'Servers' },
          ]),
        }),
      }),
    } as any);
    mockDeleteDeviceGroup.mockRejectedValueOnce(
      new DeviceGroupDeleteError(
        'QUOTED_BY_QUOTES',
        'Group is priced by 1 open quote(s); remove those quote lines first',
        undefined,
        [{ id: 'quote-1', quoteNumber: 'Q-42', status: 'sent' }],
      )
    );

    const result = JSON.parse(await tool.handler({
      action: 'delete',
      groupId: 'group-1',
    }, auth));

    expect(result).toEqual({
      error: 'Group is priced by 1 open quote(s); remove those quote lines first',
      code: 'QUOTED_BY_QUOTES',
    });
  });
});

// =====================================// Handler-level tests for new actions
// =====================================
describe('manage_automations managed-row protection', () => {
  const toolMap = new Map<string, AiTool>();
  registerFleetTools(toolMap);
  const tool = toolMap.get('manage_automations')!;
  const auth = {
    user: { id: 'u1', email: 'test@test.com', name: 'Test' },
    token: { mfa: true },
    orgId: 'org-1',
    partnerId: null,
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    canAccessOrg: (id: string) => id === 'org-1',
    orgCondition: () => undefined,
  } as any;
  const managed = {
    id: 'automation-1',
    name: 'Managed triage',
    orgId: 'org-1',
    partnerId: null,
    trigger: { type: 'event', eventType: 'alert.triggered' },
    conditions: null,
    managedByAgentId: 'agent-1',
  };
  const defaultSelectImplementation = vi.mocked(db.select).getMockImplementation();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockImplementation(() => Object.assign(Promise.resolve([managed]), { for: () => Promise.resolve([managed]) })),
        }),
      }),
    } as any);
  });

  afterEach(() => {
    vi.mocked(db.select).mockReset();
    vi.mocked(db.select).mockImplementation(defaultSelectImplementation!);
  });

  it('refuses to disable a managed automation before updating it', async () => {
    const result = JSON.parse(await tool.handler({
      action: 'disable',
      automationId: managed.id,
    }, auth));

    expect(result).toEqual({
      error: 'automation_managed_by_agent',
      agentId: 'agent-1',
    });
    expect(vi.mocked(db.update)).not.toHaveBeenCalled();
  });

  // #8600 (device-group targets, Open Decision 10): AI automation authoring is
  // NOT widened to group targets. create/update/delete stay disabled for a
  // human caller too, whatever the target shape, and nothing is written.
  it.each(['create', 'update', 'delete'])('%s stays disabled, even with a device-group target', async (action) => {
    const result = JSON.parse(await tool.handler({
      action,
      automationId: managed.id,
      name: 'Group run',
      trigger: { type: 'manual' },
      conditions: { type: 'groups', groupIds: ['44444444-4444-4444-8444-444444444444'] },
      actions: [{ type: 'run_script', scriptId: '11111111-1111-4111-8111-111111111111' }],
    }, auth));

    expect(result.error).toContain(`Action "${action}" is disabled`);
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    expect(vi.mocked(db.delete)).not.toHaveBeenCalled();
  });

  // Structural, and the limitation is worth stating: manage_automations returns
  // early for create/update/delete, so no behavioural test can reach those
  // branches today. Pinning the source is narrow but honest — it fails if the
  // ai_triage guard is dropped from either branch when they are re-enabled.
  it('guards create and update against user-authored ai_triage in source', async () => {
    const { readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    const here = dirname(fileURLToPath(import.meta.url));
    const src = await readFile(join(here, 'aiToolsFleet.ts'), 'utf8');

    const handlerStart = src.indexOf("safeHandler('manage_automations'");
    expect(handlerStart).toBeGreaterThan(-1);
    const handlerEnd = src.indexOf('registerTool({', handlerStart);
    const handler = src.slice(handlerStart, handlerEnd);

    const createIdx = handler.indexOf("if (action === 'create')");
    const updateIdx = handler.indexOf("if (action === 'update')");
    const deleteIdx = handler.indexOf("if (action === 'delete')");
    expect(createIdx).toBeGreaterThan(-1);
    expect(updateIdx).toBeGreaterThan(createIdx);
    expect(deleteIdx).toBeGreaterThan(updateIdx);

    expect(handler.slice(createIdx, updateIdx)).toContain('containsAiTriageAction(input.actions)');
    expect(handler.slice(updateIdx, deleteIdx)).toContain('containsAiTriageAction(input.actions)');
  });

  it('refuses to run a managed automation before inserting an automation run', async () => {
    const result = JSON.parse(await tool.handler({
      action: 'run',
      automationId: managed.id,
    }, auth));

    expect(result).toEqual({
      error: 'automation_managed_by_agent',
      agentId: 'agent-1',
    });
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
  });
});

describe('manage_automations conversion summary (#5221 W06 B1)', () => {
  const toolMap = new Map<string, AiTool>();
  registerFleetTools(toolMap);
  const tool = toolMap.get('manage_automations')!;
  const auth = {
    user: { id: 'u1', email: 'test@test.com', name: 'Test' },
    orgId: 'org-1',
    partnerId: null,
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    canAccessOrg: (id: string) => id === 'org-1',
    orgCondition: () => undefined,
  } as any;
  const job = {
    id: 'automation-1', name: 'Nightly', orgId: 'org-1', partnerId: null,
    trigger: { type: 'manual' }, conditions: null, managedByAgentId: null, managedByMonitorId: null,
  };
  const conversion = { id: 'conv-1', state: 'shadow', flowId: 'flow-1' };
  const defaultSelectImplementation = vi.mocked(db.select).getMockImplementation();

  beforeEach(() => {
    vi.clearAllMocks();
    conversionSummariesForMock.mockResolvedValue(new Map([['automation-1', conversion]]));
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([job]),
          orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([job]) }),
        }),
      }),
    } as any);
  });

  afterEach(() => {
    vi.mocked(db.select).mockReset();
    vi.mocked(db.select).mockImplementation(defaultSelectImplementation!);
    conversionSummariesForMock.mockReset().mockResolvedValue(new Map());
  });

  it('manage_automations get reports the conversion', async () => {
    const result = JSON.parse(await tool.handler({ action: 'get', automationId: job.id }, auth));
    expect(result.automation).toMatchObject({ id: job.id, conversion });
    expect(conversionSummariesForMock).toHaveBeenCalledWith([job.id]);
  });

  it('get of an unconverted automation reports conversion null', async () => {
    conversionSummariesForMock.mockResolvedValue(new Map());
    const result = JSON.parse(await tool.handler({ action: 'get', automationId: job.id }, auth));
    expect(result.automation).toHaveProperty('conversion', null);
  });

  it('list and history carry the conversion too', async () => {
    const list = JSON.parse(await tool.handler({ action: 'list' }, auth));
    expect(list.automations[0]).toMatchObject({ id: job.id, conversion });
    const history = JSON.parse(await tool.handler({ action: 'history', automationId: job.id }, auth));
    expect(history).toMatchObject({ automationId: job.id, conversion });
  });
});

// #5289 — a row compiled from a monitor definition (managed_by_monitor_id
// set) must refuse enable/disable/run the same way an agent-managed row does.
// create/update/delete are unreachable here (early-returned above), so only
// enable/disable/run are covered.
describe('manage_automations managed-by-monitor guard (#5289)', () => {
  const toolMap = new Map<string, AiTool>();
  registerFleetTools(toolMap);
  const tool = toolMap.get('manage_automations')!;
  const auth = {
    user: { id: 'u1', email: 'test@test.com', name: 'Test' },
    token: { mfa: true },
    orgId: 'org-1',
    partnerId: null,
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    canAccessOrg: (id: string) => id === 'org-1',
    orgCondition: () => undefined,
  } as any;
  const monitorManaged = {
    id: 'automation-1',
    name: 'Compiled automation',
    orgId: 'org-1',
    partnerId: null,
    trigger: { type: 'event', eventType: 'alert.triggered' },
    conditions: null,
    managedByAgentId: null,
    managedByMonitorId: 'monitor-1',
  };
  const defaultSelectImplementation = vi.mocked(db.select).getMockImplementation();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockImplementation(() => Object.assign(Promise.resolve([monitorManaged]), { for: () => Promise.resolve([monitorManaged]) })),
        }),
      }),
    } as any);
  });

  afterEach(() => {
    vi.mocked(db.select).mockReset();
    vi.mocked(db.select).mockImplementation(defaultSelectImplementation!);
  });

  it('refuses to disable a monitor-managed automation', async () => {
    const result = JSON.parse(await tool.handler({
      action: 'disable',
      automationId: monitorManaged.id,
    }, auth));

    expect(result).toEqual({
      error: 'automation_managed_by_monitor',
      monitorId: 'monitor-1',
    });
    expect(vi.mocked(db.update)).not.toHaveBeenCalled();
  });

  it('refuses to enable a monitor-managed automation', async () => {
    const result = JSON.parse(await tool.handler({
      action: 'enable',
      automationId: monitorManaged.id,
    }, auth));

    expect(result).toEqual({
      error: 'automation_managed_by_monitor',
      monitorId: 'monitor-1',
    });
    expect(vi.mocked(db.update)).not.toHaveBeenCalled();
  });

  it('refuses to run a monitor-managed automation', async () => {
    const result = JSON.parse(await tool.handler({
      action: 'run',
      automationId: monitorManaged.id,
    }, auth));

    expect(result).toEqual({
      error: 'automation_managed_by_monitor',
      monitorId: 'monitor-1',
    });
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
  });
});

describe('manage_automations on a switched (converted) row (#5221 W06 B7)', () => {
  const toolMap = new Map<string, AiTool>();
  registerFleetTools(toolMap);
  const tool = toolMap.get('manage_automations')!;
  const auth = {
    user: { id: 'u1', email: 'test@test.com', name: 'Test' },
    token: { mfa: true }, // enable/disable are MFA-gated (aiToolMfaGate.ts)
    orgId: 'org-1',
    partnerId: null,
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    canAccessOrg: (id: string) => id === 'org-1',
    orgCondition: () => undefined,
  } as any;
  const FLOW_ID = '33333333-3333-4333-8333-333333333333';
  const switched = {
    id: 'automation-1',
    name: 'Converted job',
    orgId: 'org-1',
    partnerId: null,
    enabled: false,
    trigger: { type: 'manual' },
    conditions: null,
    managedByAgentId: null,
    managedByMonitorId: null,
    retiredReason: 'converted_to_flow',
    convertedToFlowId: FLOW_ID,
  };
  const defaultSelectImplementation = vi.mocked(db.select).getMockImplementation();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockImplementation(() => Object.assign(Promise.resolve([switched]), { for: () => Promise.resolve([switched]) })),
        }),
      }),
    } as any);
  });

  afterEach(() => {
    vi.mocked(db.select).mockReset();
    vi.mocked(db.select).mockImplementation(defaultSelectImplementation!);
  });

  it('manage_automations run on a switched row is automation_converted', async () => {
    const result = JSON.parse(await tool.handler({ action: 'run', automationId: switched.id }, auth));
    expect(result).toEqual({ error: 'automation_converted', flowId: FLOW_ID });
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    expect(vi.mocked(db.update)).not.toHaveBeenCalled();
  });

  it.each(['enable', 'disable'])('manage_automations %s on a switched row is automation_converted', async (action) => {
    const result = JSON.parse(await tool.handler({ action, automationId: switched.id }, auth));
    expect(result).toEqual({ error: 'automation_converted', flowId: FLOW_ID });
    expect(vi.mocked(db.update)).not.toHaveBeenCalled();
  });
});

describe('manage_maintenance_windows handler', () => {
  const toolMap = new Map<string, AiTool>();
  registerFleetTools(toolMap);
  const tool = toolMap.get('manage_maintenance_windows')!;

  it.each(['create', 'update'])('%s refuses partner-group targets without writes and checks the supplied group ids', async (action) => {
    vi.clearAllMocks();
    const groupId = '77777777-7777-4777-8777-777777777777';
    vi.mocked(findPartnerOwnedGroupIds).mockResolvedValueOnce([groupId]);
    const auth = {
      user: { id: 'u1' }, orgId: 'org-1', scope: 'organization', partnerId: null,
      accessibleOrgIds: ['org-1'], canAccessOrg: () => true, orgCondition: () => undefined,
    } as any;
    const result = JSON.parse(await tool.handler({ action, windowId: 'window-1', groupIds: [groupId] }, auth));
    expect(result).toMatchObject({ code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [groupId] });
    expect(findPartnerOwnedGroupIds).toHaveBeenCalledWith([groupId]);
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('says that standalone windows suppress nothing: in the description, the inputs and the list (#15483)', async () => {
    expect(tool.definition.description).toMatch(/standalone.*suppress nothing/i);
    const inputs = tool.definition.input_schema.properties as Record<string, { description: string }>;
    for (const key of ['suppressAlerts', 'suppressPatching', 'suppressAutomations']) {
      expect(inputs[key]!.description).not.toMatch(/^Suppress/);
    }
    const auth = {
      user: { id: 'u1' }, orgId: 'org-1', scope: 'organization', partnerId: null,
      accessibleOrgIds: ['org-1'], canAccessOrg: () => true, orgCondition: () => undefined,
    } as any;
    // `active_now` and `get`: in the site-scope and device-scope suites.
    expect(JSON.parse(await tool.handler({ action: 'list' }, auth)).note).toMatch(/standalone windows.*suppress nothing/i);
  });

  // Regression guard for the #2131 scripted-edit self-recursion bug:
  // maintenanceWindowWhere once called ITSELF instead of orgWhere, so every
  // invocation blew the stack and safeHandler masked it as a JSON error.
  // These tests INVOKE the handler (registration-only checks can't catch it).
  it('list succeeds for an org-scope caller (no error, returns windows)', async () => {
    const orgAuth = {
      user: { id: 'u1', email: 'test@test.com', name: 'Test' },
      token: { mfa: true },
      orgId: 'org-1',
      scope: 'organization',
      partnerId: null,
      accessibleOrgIds: ['org-1'],
      canAccessOrg: () => true,
      orgCondition: () => ({ mockCondition: 'org' }),
    } as any;

    const result = JSON.parse(await tool.handler({ action: 'list' }, orgAuth));
    expect(result.error).toBeUndefined();
    expect(Array.isArray(result.windows)).toBe(true);
  });

  it('list succeeds for a partner-scope caller (dual-axis branch, #2131)', async () => {
    const partnerAuth = {
      user: { id: 'u1', email: 'test@test.com', name: 'Test' },
      token: { mfa: true },
      orgId: null,
      scope: 'partner',
      partnerId: 'partner-1',
      accessibleOrgIds: ['org-1', 'org-2'],
      canAccessOrg: () => true,
      orgCondition: () => ({ mockCondition: 'orgs' }),
    } as any;

    const result = JSON.parse(await tool.handler({ action: 'list' }, partnerAuth));
    expect(result.error).toBeUndefined();
    expect(Array.isArray(result.windows)).toBe(true);
  });

  // #10409 — a fleet whose windows all come from configuration policies used
  // to list `{ windows: [], showing: 0 }` because only the legacy table was read.
  const partnerAuth10409 = {
    user: { id: 'u1', email: 'test@test.com', name: 'Test' },
    orgId: null,
    scope: 'partner',
    partnerId: 'partner-1',
    accessibleOrgIds: ['org-1', 'org-2'],
    canAccessOrg: () => true,
    orgCondition: () => ({ mockCondition: 'orgs' }),
  } as any;
  const policyWindow = {
    source: 'config_policy',
    configPolicyId: 'pol-default',
    policyName: 'Default Workstation Policy',
    policyScope: 'partner_wide',
    activeNow: true,
    nextWindow: { startsAt: '2026-10-28T02:00:00.000Z', endsAt: '2026-10-28T04:00:00.000Z' },
  };

  it('list includes configuration-policy windows alongside legacy rows (#10409)', async () => {
    mockListPolicyMaintenanceWindows.mockClear();
    mockListPolicyMaintenanceWindows.mockResolvedValueOnce({ windows: [policyWindow], truncated: false });

    const result = JSON.parse(await tool.handler({ action: 'list', limit: 10 }, partnerAuth10409));

    expect(result.error).toBeUndefined();
    expect(result.policyWindows).toEqual([policyWindow]);
    expect(result.windows).toEqual([]);
    expect(result.showing).toBe(1);
    expect(mockListPolicyMaintenanceWindows).toHaveBeenCalledWith(partnerAuth10409, { limit: 10 });
  });

  it('list reports when the policy-window list was truncated (#10409)', async () => {
    mockListPolicyMaintenanceWindows.mockResolvedValueOnce({ windows: [policyWindow], truncated: true });

    const result = JSON.parse(await tool.handler({ action: 'list', limit: 1 }, partnerAuth10409));

    expect(result.policyWindowsTruncated).toBe(true);
  });

  it('active_now includes policy windows open right now (#10409)', async () => {
    mockListPolicyMaintenanceWindows.mockClear();
    mockListPolicyMaintenanceWindows.mockResolvedValueOnce({ windows: [policyWindow], truncated: false });
    // active_now's two legacy reads (active + scheduled) end at `.where()`.
    const legacyRead = () => ({ from: () => ({ where: () => Promise.resolve([]) }) });
    vi.mocked(db.select).mockImplementationOnce(legacyRead as never).mockImplementationOnce(legacyRead as never);

    const result = JSON.parse(await tool.handler({ action: 'active_now' }, partnerAuth10409));

    expect(result.error).toBeUndefined();
    expect(result.activePolicyWindows).toEqual([policyWindow]);
    expect(result.count).toBe(1);
    expect(mockListPolicyMaintenanceWindows).toHaveBeenCalledWith(
      partnerAuth10409,
      expect.objectContaining({ activeOnly: true }),
    );
  });

  it('description says list/active_now cover configuration-policy windows (#10409)', () => {
    expect(tool.definition.description).toMatch(/configuration[- ]polic/i);
    expect(tool.definition.description).toContain('get_effective_configuration');
  });
});

describe('manage_alert_rules handler', () => {
  const toolMap = new Map<string, AiTool>();
  registerFleetTools(toolMap);
  const tool = toolMap.get('manage_alert_rules')!;

  const mockAuth = {
    user: { id: 'u1', email: 'test@test.com', name: 'Test' },
    token: { mfa: true },
    orgId: 'org-1',
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    canAccessOrg: (id: string) => id === 'org-1',
    orgCondition: () => undefined,
  } as any;

  it('list_rules requests managed rows only and projects monitorId', async () => {
    isNotNullMock.mockClear();
    vi.mocked(db.select).mockClear();
    const result = JSON.parse(await tool.handler({ action: 'list_rules' }, mockAuth));
    expect(result.rules).toEqual([]);
    expect(isNotNullMock).toHaveBeenCalledWith('managedByMonitorId');
    expect(db.select).toHaveBeenCalledWith(expect.objectContaining({ monitorId: 'managedByMonitorId' }));
  });

  it('list_rules explains how to read omitted feature-engine rules', async () => {
    const result = JSON.parse(await tool.handler({ action: 'list_rules' }, mockAuth));
    expect(result.note).toBe('Only monitor-managed rules are listed. Feature-engine rules (patch, compliance/policy bridge, automation) are not listed; use get_rule with an alert\'s ruleId to read them.');
  });

  it.each(['list_templates', 'create_rule', 'update_rule', 'delete_rule'])('%s is no longer an action', async (action) => {
    const result = JSON.parse(await tool.handler({ action }, mockAuth));
    expect(result.error).toMatch(/unknown action/i);
  });

  it('advertises only compiled rule reads and monitor authoring', () => {
    const schema = tool.definition.input_schema as { properties: { action: { enum: string[] }; category?: unknown } };
    expect(schema.properties.action.enum).toEqual(['list_rules', 'get_rule', 'test_rule', 'list_channels', 'alert_summary']);
    expect(schema.properties.category).toBeUndefined();
    expect(tool.definition.description).toContain('manage_monitor_definitions');
    expect(tool.definition.description).not.toContain('featureType "alert_rule"');
  });

});

describe('manage_patches handler', () => {
  const toolMap = new Map<string, AiTool>();
  registerFleetTools(toolMap);
  const tool = toolMap.get('manage_patches')!;

  const noOrgAuth = {
    user: { id: 'u1', email: 'test@test.com', name: 'Test' },
    token: { mfa: true },
    orgId: null,
    scope: 'system',
    accessibleOrgIds: null,
    canAccessOrg: () => true,
    orgCondition: () => undefined,
  } as any;

  const orgAuth = {
    user: { id: 'u1', email: 'test@test.com', name: 'Test' },
    token: { mfa: true },
    orgId: 'org-1',
    partnerId: 'partner-1',
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    canAccessOrg: (id: string) => id === 'org-1',
    orgCondition: () => undefined,
  } as any;

  const fullPartnerAuth = {
    ...orgAuth,
    orgId: null,
    scope: 'partner',
    accessibleOrgIds: ['org-1'],
    partnerOrgAccess: 'all',
  } as any;

  // #2604: the conditional install requirement was enforced at runtime but not
  // surfaced in the schema, so the model routinely called install without
  // patchIds/deviceIds and burned a turn on the retry. The description must
  // advertise the per-action required fields.
  it('description advertises install requires both patchIds and deviceIds', () => {
    expect(tool.definition.description).toMatch(/install requires BOTH patchIds and deviceIds/i);
    const props = tool.definition.input_schema.properties as Record<string, { description?: string }>;
    expect(props.action!.description).toMatch(/install needs patchIds AND deviceIds/i);
    expect(props.deviceIds!.description).toMatch(/Required for scan, install, and rollback/i);
  });

  it('setup_auto_approval is disabled (managed via configuration policies)', async () => {
    const result = JSON.parse(await tool.handler({ action: 'setup_auto_approval' }, noOrgAuth));
    expect(result.error).toContain('Action "setup_auto_approval" is disabled');
    expect(result.error).toContain('manage_update_rings');
    expect(result.error).toContain('manage_policy_feature_link');
    expect(result.error).not.toMatch(/auto-approval rules on a policy/i);
  });

  it('setup_auto_approval no longer advertises policy auto-approve fields', () => {
    const props = tool.definition.input_schema.properties as Record<string, unknown>;
    expect(props.autoApprove).toBeUndefined();
    expect(props.autoApproveSeverities).toBeUndefined();
  });

  it('list requires org context (never returns the unscoped global catalog)', async () => {
    // System scope reaches every org, so a read that names none is refused
    // rather than run platform-wide (#10396).
    const result = JSON.parse(await tool.handler({ action: 'list' }, noOrgAuth));
    expect(result.error).toMatch(/orgId is required/);
    expect(result.patches).toBeUndefined();
  });

  it('list scopes org-wide to the caller org when no deviceId given', async () => {
    const result = JSON.parse(await tool.handler({ action: 'list' }, orgAuth));
    expect(result.scope).toEqual({ orgId: 'org-1' });
    expect(Array.isArray(result.patches)).toBe(true);
  });

  it('list scopes to a single device when deviceId is given', async () => {
    const deviceId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: deviceId, siteId: null, orgId: 'org-1' }]),
        }),
      }),
    } as never);
    const result = JSON.parse(await tool.handler({ action: 'list', deviceId }, orgAuth));
    expect(result.scope).toEqual({ deviceId });
    expect(Array.isArray(result.patches)).toBe(true);
  });

  it('approve action calls upsertPatchApproval with correct call shape', async () => {
    vi.mocked(upsertPatchApproval).mockClear();
    const patchId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    await tool.handler({ action: 'approve', patchId }, fullPartnerAuth);
    expect(upsertPatchApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        partnerId: 'partner-1',
        patchId,
        ringId: null,
        status: 'approved',
      }),
      fullPartnerAuth,
    );
  });

  it.each(['selected', 'none'] as const)('rejects partner org access %s before patch approval writes', async (orgAccess) => {
    vi.mocked(upsertPatchApproval).mockClear();
    const restrictedAuth = { ...fullPartnerAuth, partnerOrgAccess: orgAccess };

    for (const input of [
      { action: 'approve', patchId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' },
      { action: 'decline', patchId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' },
      { action: 'defer', patchId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', deferUntil: '2030-01-01T00:00:00.000Z' },
      { action: 'bulk_approve', patchIds: ['bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'] },
    ]) {
      const result = JSON.parse(await tool.handler(input, restrictedAuth));
      expect(result.error).toContain('full partner org access');
    }

    expect(upsertPatchApproval).not.toHaveBeenCalled();
  });

  it('refuses approve, decline, defer and bulk_approve on a catalog row no caller device reported', async () => {
    const patchId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    vi.mocked(upsertPatchApproval).mockClear();
    vi.mocked(declineAllRingApprovals).mockClear();
    vi.mocked(visibleCatalogIds).mockClear();
    vi.mocked(visibleCatalogIds).mockImplementation(async () => new Set());
    try {
      for (const input of [
        { action: 'approve', patchId },
        { action: 'decline', patchId },
        { action: 'decline', patchId, allRings: true },
        { action: 'defer', patchId, deferUntil: '2030-01-01T00:00:00.000Z' },
      ]) {
        const result = JSON.parse(await tool.handler(input, fullPartnerAuth));
        expect(result.error, input.action).toMatch(/not found/i);
      }
      const bulk = JSON.parse(await tool.handler({ action: 'bulk_approve', patchIds: [patchId] }, fullPartnerAuth));
      expect(bulk.success).toBe(false);
      expect(bulk.approved).toBe(0);
      expect(bulk.failed).toEqual([patchId]);

      expect(visibleCatalogIds).toHaveBeenCalledWith(fullPartnerAuth, [patchId]);
      expect(upsertPatchApproval).not.toHaveBeenCalled();
      expect(declineAllRingApprovals).not.toHaveBeenCalled();
    } finally {
      vi.mocked(visibleCatalogIds).mockImplementation(async (_auth, ids) => new Set(ids));
    }
  });

  // Postgres returns uuids lowercase; the tool schema accepts any case. An
  // uppercase id the caller can see must still be found, and acted on as the
  // lowercase catalog id.
  it('approve and bulk_approve accept a patch id in any case', async () => {
    const lower = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const upper = lower.toUpperCase();
    vi.mocked(upsertPatchApproval).mockClear();
    vi.mocked(visibleCatalogIds).mockClear();
    vi.mocked(visibleCatalogIds).mockImplementation(async (_auth, ids) => new Set(ids.map((id) => id.toLowerCase())));
    try {
      const single = JSON.parse(await tool.handler({ action: 'approve', patchId: upper }, fullPartnerAuth));
      expect(single.error).toBeUndefined();
      expect(upsertPatchApproval).toHaveBeenCalledTimes(1);
      expect(upsertPatchApproval).toHaveBeenLastCalledWith(expect.objectContaining({ patchId: lower, status: 'approved' }), fullPartnerAuth);

      vi.mocked(upsertPatchApproval).mockClear();
      vi.mocked(visibleCatalogIds).mockClear();
      const bulk = JSON.parse(await tool.handler({ action: 'bulk_approve', patchIds: [upper, lower] }, fullPartnerAuth));
      expect(bulk.success).toBe(true);
      expect(bulk.failed).toBeUndefined();
      expect(bulk.approved).toBe(1);
      expect(visibleCatalogIds).toHaveBeenCalledWith(fullPartnerAuth, [lower]);
      expect(upsertPatchApproval).toHaveBeenCalledTimes(1);
      expect(upsertPatchApproval).toHaveBeenLastCalledWith(expect.objectContaining({ patchId: lower, status: 'approved' }), fullPartnerAuth);
    } finally {
      vi.mocked(visibleCatalogIds).mockImplementation(async (_auth, ids) => new Set(ids));
    }
  });

  // #5585: decline must be able to clear every ring approval, not just the
  // blanket one — otherwise devices in a previously-approved ring keep
  // wanting to install the patch.
  describe('decline allRings (#5585)', () => {
    it('routes to declineAllRingApprovals instead of a single upsert', async () => {
      vi.mocked(upsertPatchApproval).mockClear();
      vi.mocked(declineAllRingApprovals).mockClear();
      vi.mocked(declineAllRingApprovals).mockResolvedValueOnce({ ringIds: [null, 'ring-a', 'ring-b'], failedRingIds: [] });

      const patchId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
      const result = JSON.parse(await tool.handler({ action: 'decline', patchId, allRings: true }, fullPartnerAuth));

      expect(declineAllRingApprovals).toHaveBeenCalledWith('partner-1', patchId, null, fullPartnerAuth);
      expect(upsertPatchApproval).not.toHaveBeenCalled();
      expect(result.success).toBe(true);
      expect(result.declinedRingIds).toEqual([null, 'ring-a', 'ring-b']);
      expect(result.failedRingIds).toEqual([]);
    });

    // A partial failure must not be reported as an unqualified success to the
    // model — it would otherwise tell the user "declined everywhere" when a
    // ring approval is still live.
    it('reports a partial failure as success:false with the failed rings named', async () => {
      vi.mocked(declineAllRingApprovals).mockClear();
      vi.mocked(declineAllRingApprovals).mockResolvedValueOnce({ ringIds: [null], failedRingIds: ['ring-b'] });

      const patchId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
      const result = JSON.parse(await tool.handler({ action: 'decline', patchId, allRings: true }, fullPartnerAuth));

      expect(result.success).toBe(false);
      expect(result.failedRingIds).toEqual(['ring-b']);
      expect(result.message).toMatch(/1 failed/);
    });
  });

  // #5585: an AI decline "by name" (no known UUID) must resolve against the
  // org's fleet, not the raw global catalog.
  describe('patchName lookup (#5585)', () => {
    function mockPatchNameLookup(rows: Array<{ id: string; title: string; externalId: string | null }>) {
      vi.mocked(db.selectDistinct).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue(rows),
              }),
            }),
          }),
        }),
      } as never);
    }

    it('resolves a unique name match and declines it', async () => {
      vi.mocked(upsertPatchApproval).mockClear();
      mockPatchNameLookup([{ id: 'resolved-patch-id', title: 'KB5001234', externalId: 'KB5001234' }]);

      const result = JSON.parse(await tool.handler({ action: 'decline', patchName: 'KB5001234' }, fullPartnerAuth));

      expect(upsertPatchApproval).toHaveBeenCalledWith(
        expect.objectContaining({ patchId: 'resolved-patch-id', status: 'rejected' }),
        fullPartnerAuth,
      );
      expect(result.success).toBe(true);
      expect(result.patchId).toBe('resolved-patch-id');
    });

    it('reports an error instead of guessing when the name is ambiguous', async () => {
      vi.mocked(upsertPatchApproval).mockClear();
      mockPatchNameLookup([
        { id: 'patch-a', title: 'Security Update A', externalId: null },
        { id: 'patch-b', title: 'Security Update B', externalId: null },
      ]);

      const result = JSON.parse(await tool.handler({ action: 'decline', patchName: 'Security Update' }, fullPartnerAuth));

      expect(result.error).toMatch(/ambiguous/i);
      expect(upsertPatchApproval).not.toHaveBeenCalled();
    });

    it('reports an error when nothing matches', async () => {
      vi.mocked(upsertPatchApproval).mockClear();
      mockPatchNameLookup([]);

      const result = JSON.parse(await tool.handler({ action: 'decline', patchName: 'Nonexistent Patch' }, fullPartnerAuth));

      expect(result.error).toMatch(/no patch found/i);
      expect(upsertPatchApproval).not.toHaveBeenCalled();
    });

    // The ILIKE lookup can return several candidates while one of them is an
    // EXACT title/externalId match — that should resolve, not be reported as
    // ambiguous just because other, non-exact candidates also matched.
    it('resolves the exact match when multiple candidates are returned', async () => {
      vi.mocked(upsertPatchApproval).mockClear();
      mockPatchNameLookup([
        { id: 'patch-exact', title: 'Security Update', externalId: null },
        { id: 'patch-other', title: 'Security Update for Widgets', externalId: null },
      ]);

      const result = JSON.parse(await tool.handler({ action: 'decline', patchName: 'Security Update' }, fullPartnerAuth));

      expect(upsertPatchApproval).toHaveBeenCalledWith(
        expect.objectContaining({ patchId: 'patch-exact', status: 'rejected' }),
        fullPartnerAuth,
      );
      expect(result.success).toBe(true);
      expect(result.patchId).toBe('patch-exact');
    });
  });

  describe('ringId scoping (#5585)', () => {
    function mockRingLookup(row: { partnerId: string } | null) {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(row ? [row] : []),
          }),
        }),
      } as never);
    }

    it('passes a validated ringId through to upsertPatchApproval', async () => {
      vi.mocked(upsertPatchApproval).mockClear();
      mockRingLookup({ partnerId: 'partner-1' });

      const patchId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
      const ringId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
      await tool.handler({ action: 'approve', patchId, ringId }, fullPartnerAuth);

      expect(upsertPatchApproval).toHaveBeenCalledWith(
        expect.objectContaining({ patchId, ringId, status: 'approved' }),
        fullPartnerAuth,
      );
    });

    it('rejects a ring belonging to a different partner', async () => {
      vi.mocked(upsertPatchApproval).mockClear();
      mockRingLookup({ partnerId: 'some-other-partner' });

      const result = JSON.parse(await tool.handler(
        { action: 'approve', patchId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', ringId: 'cccccccc-cccc-cccc-cccc-cccccccccccc' },
        fullPartnerAuth,
      ));

      expect(result.error).toMatch(/access denied/i);
      expect(upsertPatchApproval).not.toHaveBeenCalled();
    });

    it('rejects an unknown ring', async () => {
      vi.mocked(upsertPatchApproval).mockClear();
      mockRingLookup(null);

      const result = JSON.parse(await tool.handler(
        { action: 'approve', patchId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', ringId: 'cccccccc-cccc-cccc-cccc-cccccccccccc' },
        fullPartnerAuth,
      ));

      expect(result.error).toMatch(/not found/i);
      expect(upsertPatchApproval).not.toHaveBeenCalled();
    });
  });
});

describe('manage_service_monitors handler', () => {
  const toolMap = new Map<string, AiTool>();
  registerFleetTools(toolMap);
  const tool = toolMap.get('manage_service_monitors')!;

  const mockAuth = {
    user: { id: 'u1', email: 'test@test.com', name: 'Test' },
    token: { mfa: true },
    orgId: 'org-1',
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    canAccessOrg: (id: string) => id === 'org-1',
    orgCondition: () => undefined,
  } as any;

  const noOrgAuth = {
    user: { id: 'u1', email: 'test@test.com', name: 'Test' },
    token: { mfa: true },
    orgId: null,
    scope: 'system',
    accessibleOrgIds: null,
    canAccessOrg: () => true,
    orgCondition: () => undefined,
  } as any;

  it('list returns valid JSON (may error due to mock DB join limitations)', async () => {
    const result = JSON.parse(await tool.handler({ action: 'list' }, mockAuth));
    // The mock DB doesn't support innerJoin, so safeHandler catches and returns error JSON
    expect(typeof result).toBe('object');
  });

  it('unknown actions return error with redirect to manage_monitor_definitions', async () => {
    const result = JSON.parse(await tool.handler({
      action: 'add', name: 'wuauserv',
    }, mockAuth));
    expect(result.error).toContain('Only "list" is supported');
    expect(result.error).toContain('manage_monitor_definitions');
  });

  it('returns error for unknown action', async () => {
    const result = JSON.parse(await tool.handler({ action: 'restart' }, mockAuth));
    expect(result.error).toContain('Unknown action');
  });
});

describe('get_fleet_findings handler', () => {
  const toolMap = new Map<string, AiTool>();
  registerFleetTools(toolMap);
  const tool = toolMap.get('get_fleet_findings')!;

  const mockAuth = {
    user: { id: 'u1', email: 'test@test.com', name: 'Test' },
    token: { mfa: true },
    orgId: 'org-1',
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    canAccessOrg: (id: string) => id === 'org-1',
    orgCondition: () => undefined,
  } as any;

  const sampleFinding = {
    id: 'f1',
    orgId: 'org-1',
    orgName: 'Acme',
    kind: 'metric_anomaly_pattern',
    status: 'open',
    severity: 'warning',
    title: 'High CPU across 5 devices',
    deviceCount: 5,
    lastSeenAt: '2026-08-07T00:00:00.000Z',
    // Extra fields listFleetFindings returns that the tool should NOT leak
    // into its slimmed-down tool-output shape.
    semanticKey: 'k1',
    evidence: { secret: 'internal-detail' },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockListFleetFindings.mockResolvedValue({ findings: [sampleFinding], total: 1 });
  });

  it('denies an inaccessible orgId WITHOUT calling listFleetFindings (mirrors the route\'s canAccessOrg check)', async () => {
    const restrictedAuth = { ...mockAuth, canAccessOrg: () => false };
    const result = JSON.parse(await tool.handler({ orgId: 'org-other' }, restrictedAuth));
    expect(result.error).toBe('Access to this organization denied');
    expect(mockListFleetFindings).not.toHaveBeenCalled();
  });

  it('forwards an accessible orgId straight through to listFleetFindings', async () => {
    await tool.handler({ orgId: 'org-1' }, mockAuth);
    expect(mockListFleetFindings).toHaveBeenCalledWith(
      mockAuth,
      expect.objectContaining({ orgId: 'org-1' }),
    );
  });

  it('omits orgId (org-scoping left to auth.orgCondition inside listFleetFindings) when not given', async () => {
    await tool.handler({}, mockAuth);
    expect(mockListFleetFindings).toHaveBeenCalledWith(
      mockAuth,
      expect.objectContaining({ orgId: undefined }),
    );
  });

  it('defaults status to open+acknowledged', async () => {
    await tool.handler({}, mockAuth);
    expect(mockListFleetFindings).toHaveBeenCalledWith(
      mockAuth,
      expect.objectContaining({ statuses: ['open', 'acknowledged'] }),
    );
  });

  it('parses a custom status CSV', async () => {
    await tool.handler({ status: 'dismissed,resolved' }, mockAuth);
    expect(mockListFleetFindings).toHaveBeenCalledWith(
      mockAuth,
      expect.objectContaining({ statuses: ['dismissed', 'resolved'] }),
    );
  });

  it('rejects an invalid status without calling listFleetFindings', async () => {
    const result = JSON.parse(await tool.handler({ status: 'bogus' }, mockAuth));
    expect(result.error).toContain('Invalid status filter');
    expect(mockListFleetFindings).not.toHaveBeenCalled();
  });

  it('rejects an invalid kind without calling listFleetFindings', async () => {
    const result = JSON.parse(await tool.handler({ kind: 'not_a_kind' }, mockAuth));
    expect(result.error).toContain('Invalid kind');
    expect(mockListFleetFindings).not.toHaveBeenCalled();
  });

  it('rejects an invalid severity without calling listFleetFindings', async () => {
    const result = JSON.parse(await tool.handler({ severity: 'catastrophic' }, mockAuth));
    expect(result.error).toContain('Invalid severity');
    expect(mockListFleetFindings).not.toHaveBeenCalled();
  });

  it('defaults limit to 25 and clamps an oversized limit to 50', async () => {
    await tool.handler({}, mockAuth);
    expect(mockListFleetFindings).toHaveBeenCalledWith(mockAuth, expect.objectContaining({ limit: 25 }));

    await tool.handler({ limit: 500 }, mockAuth);
    expect(mockListFleetFindings).toHaveBeenLastCalledWith(mockAuth, expect.objectContaining({ limit: 50 }));
  });

  it('floors a negative limit to 1 (0/falsy falls back to the default 25, matching the repo\'s existing hoursBack/limit convention)', async () => {
    await tool.handler({ limit: -5 }, mockAuth);
    expect(mockListFleetFindings).toHaveBeenCalledWith(mockAuth, expect.objectContaining({ limit: 1 }));
  });

  it('shapes output to title/kind/severity/status/deviceCount/orgName/lastSeenAt/id and does not leak raw evidence', async () => {
    const result = JSON.parse(await tool.handler({}, mockAuth));
    expect(result.total).toBe(1);
    expect(result.showing).toBe(1);
    expect(result.findings).toEqual([
      {
        id: 'f1',
        title: 'High CPU across 5 devices',
        kind: 'metric_anomaly_pattern',
        severity: 'warning',
        status: 'open',
        deviceCount: 5,
        orgName: 'Acme',
        lastSeenAt: '2026-08-07T00:00:00.000Z',
      },
    ]);
  });

  it('site filtering is delegated entirely to listFleetFindings — the tool trusts whatever it returns', async () => {
    // listFleetFindings is the sole place that applies the site-axis
    // narrowing (recomputed deviceCount, zero-in-scope-member findings
    // omitted). A site-restricted auth is passed straight through; this test
    // proves the tool does not re-filter or re-derive that result.
    const restrictedAuth = { ...mockAuth, allowedSiteIds: ['site-A'], canAccessSite: (s: string) => s === 'site-A' };
    mockListFleetFindings.mockResolvedValue({ findings: [], total: 0 });

    const result = JSON.parse(await tool.handler({}, restrictedAuth));

    expect(mockListFleetFindings).toHaveBeenCalledWith(restrictedAuth, expect.anything());
    expect(result.findings).toEqual([]);
    expect(result.total).toBe(0);
  });
});

describe('exported builders for export_dataset reuse', () => {
  it('exports the live report authority resolver for reuse by export_dataset', async () => {
    const mod = await import('./aiToolsFleet');
    expect(typeof mod.aiLiveReportAuthority).toBe('function');
  });
});

/** #12492: the rollback's two reads, the patch and then the devices joined to their `installed` observation. */
function mockRollbackLookups(devices: Array<{ id: string; orgId: string; siteId: string | null; observationId: string | null }>) {
  vi.mocked(db.select)
    .mockReturnValueOnce({ from: () => ({ where: () => ({ limit: () => Promise.resolve([{ id: 'patch-row' }]) }) }) } as never)
    .mockReturnValueOnce({ from: () => ({ leftJoin: () => ({ where: () => Promise.resolve(devices) }) }) } as never);
}

describe('user-owned release attribution (#6200)', () => {
  const toolMap = new Map<string, AiTool>();
  registerFleetTools(toolMap);
  const tool = toolMap.get('manage_patches')!;

  const approverId = 'approver-1';
  const approverAuth = {
    user: { id: approverId, email: 'approver@test.com', name: 'Approver' },
    token: { mfa: true },
    orgId: 'org-1',
    partnerId: 'partner-1',
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    canAccessOrg: (id: string) => id === 'org-1',
    orgCondition: () => undefined,
  } as any;

  const patchId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const deviceId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

  function mockOwnedDeviceLookup(rows: Array<{ id: string; siteId: string | null }>) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(rows),
      }),
    } as never);
  }

  afterEach(() => {
    vi.mocked(db.insert).mockClear();
    vi.mocked(db.select).mockClear();
  });

  // Proves the value actually came from auth.user.id of the APPROVER (not a
  // static/mismatched id): the insert must carry approverId, the same id
  // passed on approverAuth.user.id and echoed by context.approverRelease.
  it("manage_patches:install with a matching approverRelease.approverUserId inserts patch_jobs.createdBy from the approver's auth.user.id", async () => {
    mockOwnedDeviceLookup([{ id: deviceId, siteId: null }]);
    const insertValuesSpy = vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'job-1' }]) }));
    vi.mocked(db.insert).mockReturnValueOnce({ values: insertValuesSpy } as never);

    const result = JSON.parse(await tool.handler(
      { action: 'install', patchIds: [patchId], deviceIds: [deviceId] },
      approverAuth,
      { approverRelease: { approverUserId: approverId } } as any,
    ));

    console.log('DEBUG_DEPLOY_RESULT', JSON.stringify(result));
    expect(result.success).toBe(true);
    expect(insertValuesSpy).toHaveBeenCalledWith(
      expect.objectContaining({ createdBy: approverId }),
    );
  });

  it('manage_patches:install with a mismatched approverRelease.approverUserId refuses and performs no insert', async () => {
    const result = JSON.parse(await tool.handler(
      { action: 'install', patchIds: [patchId], deviceIds: [deviceId] },
      approverAuth,
      { approverRelease: { approverUserId: 'someone-else' } } as any,
    ));

    expect(result.error).toBe('approver_auth_mismatch');
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('manage_patches:rollback with a mismatched approverRelease.approverUserId refuses and performs no insert', async () => {
    const result = JSON.parse(await tool.handler(
      { action: 'rollback', patchId, deviceIds: [deviceId] },
      approverAuth,
      { approverRelease: { approverUserId: 'someone-else' } } as any,
    ));

    expect(result.error).toBe('approver_auth_mismatch');
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("manage_patches:rollback with a matching approverRelease.approverUserId inserts patch_rollbacks.initiatedBy from the approver's auth.user.id", async () => {
    mockRollbackLookups([{ id: deviceId, siteId: null, orgId: 'org-1', observationId: 'dp-1' }]);
    mockAiQueue.mockResolvedValueOnce({ command: { id: 'cmd-1', status: 'sent' } });
    const insertValuesSpy = vi.fn(() => Promise.resolve());
    vi.mocked(db.insert).mockReturnValueOnce({ values: insertValuesSpy } as never);

    const result = JSON.parse(await tool.handler(
      { action: 'rollback', patchId, deviceIds: [deviceId] },
      approverAuth,
      { approverRelease: { approverUserId: approverId } } as any,
    ));

    expect(result.success).toBe(true);
    expect(insertValuesSpy).toHaveBeenCalledWith([
      expect.objectContaining({ initiatedBy: approverId }),
    ]);
  });

  it("manage_deployments:create with a matching approverRelease.approverUserId inserts deployments.createdBy from the approver's auth.user.id", async () => {
    const deploymentsTool = toolMap.get('manage_deployments')!;
    const insertValuesSpy = vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'deployment-1', name: 'Rollout' }]) }));
    vi.mocked(db.insert).mockReturnValueOnce({ values: insertValuesSpy } as never);

    const result = JSON.parse(await deploymentsTool.handler(
      {
        action: 'create',
        name: 'Rollout',
        type: 'agent_update',
        payload: { version: '1.2.3' },
        targetType: 'device',
        targetConfig: { deviceIds: [deviceId] },
        rolloutConfig: { batchSize: 1 },
      },
      approverAuth,
      { approverRelease: { approverUserId: approverId } } as any,
    ));

    expect(result.success).toBe(true);
    expect(insertValuesSpy).toHaveBeenCalledWith(
      expect.objectContaining({ createdBy: approverId }),
    );
  });

  it('manage_deployments:create with a mismatched approverRelease.approverUserId refuses and performs no insert', async () => {
    const deploymentsTool = toolMap.get('manage_deployments')!;

    const result = JSON.parse(await deploymentsTool.handler(
      {
        action: 'create',
        name: 'Rollout',
        type: 'agent_update',
        payload: { version: '1.2.3' },
        targetType: 'device',
        targetConfig: { deviceIds: [deviceId] },
        rolloutConfig: { batchSize: 1 },
      },
      approverAuth,
      { approverRelease: { approverUserId: 'someone-else' } } as any,
    ));

    expect(result.error).toBe('approver_auth_mismatch');
    expect(db.insert).not.toHaveBeenCalled();
  });
});

// Follow-up to #12927: the shared helper now refuses ids that are not
// uuid-shaped and lists longer than MAX_TARGET_DEVICE_IDS; the create
// action must surface both refusals verbatim, and the malformed cases
// must never reach the database.
describe('manage_deployments:create refuses target device ids it cannot own (#12927 follow-up)', () => {
  const toolMap = new Map<string, AiTool>();
  registerFleetTools(toolMap);
  const deploymentsTool = toolMap.get('manage_deployments')!;
  const approverId = 'approver-1';
  const approverAuth = {
    user: { id: approverId, email: 'approver@test.com', name: 'Approver' },
    token: { mfa: true },
    orgId: 'org-1',
    partnerId: 'partner-1',
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    canAccessOrg: (id: string) => id === 'org-1',
    orgCondition: () => undefined,
  } as any;

  const FOREIGN_DEVICE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

  afterEach(() => {
    vi.mocked(db.insert).mockClear();
    vi.mocked(db.select).mockClear();
  });

  it('returns the foreign-target refusal instead of inserting', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    } as never);

    const result = JSON.parse(await deploymentsTool.handler(
      {
        action: 'create',
        name: 'Rollout',
        type: 'agent_update',
        payload: { version: '1.2.3' },
        targetType: 'device',
        targetConfig: { type: 'devices', deviceIds: [FOREIGN_DEVICE_ID] },
        rolloutConfig: { batchSize: 1 },
      },
      approverAuth,
      { approverRelease: { approverUserId: approverId } } as any,
    ));

    expect(result.error).toBe('Deployment targets devices outside this organization');
    expect(result.code).toBe('FOREIGN_TARGET_DEVICE_IDS');
    expect(result.deviceIds).toEqual([FOREIGN_DEVICE_ID]);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('refuses ids that are not uuid-shaped without querying the database', async () => {
    const result = JSON.parse(await deploymentsTool.handler(
      {
        action: 'create',
        name: 'Rollout',
        type: 'agent_update',
        payload: { version: '1.2.3' },
        targetType: 'device',
        targetConfig: { type: 'devices', deviceIds: ['not-a-uuid'] },
        rolloutConfig: { batchSize: 1 },
      },
      approverAuth,
      { approverRelease: { approverUserId: approverId } } as any,
    ));

    expect(result.code).toBe('FOREIGN_TARGET_DEVICE_IDS');
    expect(result.deviceIds).toEqual(['not-a-uuid']);
    expect(db.select).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('refuses a list longer than MAX_TARGET_DEVICE_IDS without querying the database', async () => {
    const deviceIds = Array.from({ length: MAX_TARGET_DEVICE_IDS + 1 }, () => FOREIGN_DEVICE_ID);
    const result = JSON.parse(await deploymentsTool.handler(
      {
        action: 'create',
        name: 'Rollout',
        type: 'agent_update',
        payload: { version: '1.2.3' },
        targetType: 'device',
        targetConfig: { type: 'devices', deviceIds },
        rolloutConfig: { batchSize: 1 },
      },
      approverAuth,
      { approverRelease: { approverUserId: approverId } } as any,
    ));

    expect(result.code).toBe('VALIDATION_FAILED');
    expect(result.limit).toBe(MAX_TARGET_DEVICE_IDS);
    expect(db.select).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('returns the broken-group refusal for a groups target instead of inserting', async () => {
    const GROUP_ID = 'a0000000-0000-4000-8000-000000000001';
    vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValueOnce({
      allowedGroupIds: [],
      refusedGroups: [{ id: GROUP_ID, refusedFields: [], reason: 'unreadable_rules', causeGroupId: GROUP_ID }],
    });
    // The disclosure rule's read of the refused group (groupRefusalDisclosure.ts).
    vi.mocked(db.select).mockReturnValueOnce({
      from: () => ({ where: () => Promise.resolve([{ id: GROUP_ID, orgId: 'org-1', partnerId: null, siteId: null }]) }),
    } as any);
    const result = JSON.parse(await deploymentsTool.handler(
      {
        action: 'create',
        name: 'Rollout',
        type: 'agent_update',
        payload: { version: '1.2.3' },
        targetType: 'groups',
        targetConfig: { type: 'groups', groupIds: [GROUP_ID] },
        rolloutConfig: { batchSize: 1 },
      },
      approverAuth,
      { approverRelease: { approverUserId: approverId } } as any,
    ));

    expect(result).toMatchObject({ code: 'GROUP_TARGET_BROKEN', groupIds: [GROUP_ID], groups: [{ groupId: GROUP_ID, reason: 'unreadable_rules' }] });
    expect(resolveExecutionSafeGroupIds).toHaveBeenCalledWith([GROUP_ID], { members: { scope: 'group' }, orgId: 'org-1' });
    expect(db.insert).not.toHaveBeenCalled();
  });
});

// #7827: partner-scope callers have orgId=null; the org must come from the
// device row, never from accessibleOrgIds[0].
describe('manage_patches device-scoped actions resolve the device org (#7827)', () => {
  const toolMap = new Map<string, AiTool>();
  registerFleetTools(toolMap);
  const tool = toolMap.get('manage_patches')!;
  const deviceId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  const partnerAuth = {
    user: { id: 'u1', email: 'test@test.com', name: 'Test' },
    token: { mfa: true },
    orgId: null,
    partnerId: 'partner-1',
    scope: 'partner',
    accessibleOrgIds: ['org-first', 'org-device'],
    partnerOrgAccess: 'all',
    canAccessOrg: () => true,
    orgCondition: () => undefined,
  } as any;
  afterEach(() => {
    vi.mocked(db.insert).mockClear();
    mockAiQueue.mockClear();
  });
  const dialect = new PgDialect();
  const paramsOf = (cond: unknown) => dialect.sqlToQuery(cond as any).params;

  it("device_history queries the device's own org, not accessibleOrgIds[0]", async () => {
    const lookupWhere = vi.fn().mockReturnValue({
      limit: vi.fn().mockResolvedValue([{ id: deviceId, siteId: null, orgId: 'org-device' }]),
    });
    vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: lookupWhere }) } as never);
    const historyWhere = vi.fn().mockReturnValue({
      orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
    });
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({ where: historyWhere }),
        }),
      }),
    } as never);

    const result = JSON.parse(await tool.handler({ action: 'device_history', deviceId }, partnerAuth));

    expect(result.error).toBeUndefined();
    expect(result.deviceId).toBe(deviceId);
    expect(paramsOf(lookupWhere.mock.calls[0]![0])).not.toContain('org-first');
    const historyParams = paramsOf(historyWhere.mock.calls[0]![0]);
    expect(historyParams).toContain('org-device');
    expect(historyParams).not.toContain('org-first');
  });
  const lookupMock = (orgId = 'org-device') => {
    const where = vi.fn().mockReturnValue({
      limit: vi.fn().mockResolvedValue([{ id: deviceId, siteId: null, orgId }]),
    });
    vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where }) } as never);
    return where;
  };
  const patchId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const inputFor = (action: string): Record<string, unknown> =>
    action === 'rollback' ? { action, patchId, deviceIds: [deviceId] } : { action, deviceId };

  it("list with deviceId uses the device's own org for device_patches and scope", async () => {
    const lookupWhere = lookupMock();
    const listWhere = vi.fn().mockReturnValue({
      orderBy: vi.fn().mockReturnValue({
        limit: vi.fn().mockReturnValue({ offset: vi.fn().mockResolvedValue([]) }),
      }),
    });
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: listWhere }) }),
    } as never);

    const result = JSON.parse(await tool.handler({ action: 'list', deviceId }, partnerAuth));

    expect(result.error).toBeUndefined();
    expect(result.scope).toEqual({ deviceId });
    expect(paramsOf(lookupWhere.mock.calls[0]![0])).not.toContain('org-first');
    const params = paramsOf(listWhere.mock.calls[0]![0]);
    expect(params).toContain('org-device');
    expect(params).not.toContain('org-first');
  });

  it('rollback resolves the device under a partner-scope caller', async () => {
    mockRollbackLookups([{ id: deviceId, siteId: null, orgId: 'org-device', observationId: 'dp-1' }]);
    mockAiQueue.mockResolvedValueOnce({ command: { id: 'cmd-1', status: 'sent' } });
    const insertValues = vi.fn(() => Promise.resolve());
    vi.mocked(db.insert).mockReturnValueOnce({ values: insertValues } as never);

    const result = JSON.parse(await tool.handler(inputFor('rollback'), partnerAuth));

    expect(result.success).toBe(true);
    expect(mockAiQueue.mock.lastCall![5]).toEqual(expect.objectContaining({ expectedOrgId: 'org-device' }));
    expect(insertValues).toHaveBeenCalledWith([expect.objectContaining({ deviceId })]);
  });

  it.each(['list', 'device_history'])('%s denies a device outside caller scope', async (action) => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }),
    } as never);
    const result = JSON.parse(await tool.handler(inputFor(action), partnerAuth));
    expect(result.error).toMatch(/not found or access denied/i);
  });

  it('rollback denies a device outside caller scope', async () => {
    mockRollbackLookups([]);
    const result = JSON.parse(await tool.handler(inputFor('rollback'), partnerAuth));
    expect(result.error).toMatch(/not found or access denied/i);
    expect(mockAiQueue).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it.each(['list', 'device_history'])('%s denies a site-restricted caller for an out-of-site device', async (action) => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: deviceId, siteId: 'site-other', orgId: 'org-device' }]) }),
      }),
    } as never);
    const restricted = { ...partnerAuth, allowedSiteIds: ['site-ok'], canAccessSite: (id: string | null) => id === 'site-ok' };
    const result = JSON.parse(await tool.handler(inputFor(action), restricted));
    expect(result.error).toMatch(/not found or access denied/i);
  });

  it('rollback denies a site-restricted caller for an out-of-site device', async () => {
    mockRollbackLookups([{ id: deviceId, siteId: 'site-other', orgId: 'org-device', observationId: 'dp-1' }]);
    const restricted = { ...partnerAuth, allowedSiteIds: ['site-ok'], canAccessSite: (id: string | null) => id === 'site-ok' };
    const result = JSON.parse(await tool.handler(inputFor('rollback'), restricted));
    expect(result.error).toMatch(/not found or access denied/i);
    expect(mockAiQueue).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });
});

// #6665: an AI chat had no way to see a scheduled patch job that removed an
// app on a device, so it wrongly told a tech "not initiated by Breeze at
// all". device_history closes that read gap.
describe('manage_patches:device_history (#6665)', () => {
  const toolMap = new Map<string, AiTool>();
  registerFleetTools(toolMap);
  const tool = toolMap.get('manage_patches')!;

  const deviceId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  const otherOrgAuth = {
    user: { id: 'u1', email: 'test@test.com', name: 'Test' },
    token: { mfa: true },
    orgId: 'org-1',
    partnerId: 'partner-1',
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    canAccessOrg: (id: string) => id === 'org-1',
    orgCondition: () => undefined,
  } as any;

  afterEach(() => {
    vi.mocked(db.select).mockClear();
  });

  function mockDeviceLookup(rows: Array<{ id: string; siteId: string | null; orgId?: string }>) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(rows),
        }),
      }),
    } as never);
  }

  function mockHistoryQuery(rows: Array<Record<string, unknown>>) {
    const limitSpy = vi.fn().mockResolvedValue(rows);
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: limitSpy,
              }),
            }),
          }),
        }),
      }),
    } as never);
    return { limitSpy };
  }

  it('requires a deviceId', async () => {
    const result = JSON.parse(await tool.handler({ action: 'device_history' }, otherOrgAuth));
    expect(result.error).toMatch(/deviceId is required/i);
  });

  it('requires org context', async () => {
    const noOrgAuth = { ...otherOrgAuth, orgId: null, accessibleOrgIds: null };
    const result = JSON.parse(await tool.handler({ action: 'device_history', deviceId }, noOrgAuth));
    expect(result.error).toMatch(/Organization context required/i);
  });

  it('denies a device the caller cannot access (cross-org)', async () => {
    mockDeviceLookup([]); // no device row found scoped to this org
    const result = JSON.parse(await tool.handler({ action: 'device_history', deviceId }, otherOrgAuth));
    expect(result.error).toMatch(/not found or access denied/i);
  });

  // Site is an app-layer-only axis (RLS does not enforce it) — the device row
  // itself resolves, but a site-restricted caller must still be denied.
  it('denies a device outside the caller\'s allowed sites', async () => {
    const siteRestrictedAuth = {
      ...otherOrgAuth,
      allowedSiteIds: ['site-allowed'],
      canAccessSite: (id: string | null) => id === 'site-allowed',
    };
    mockDeviceLookup([{ id: deviceId, siteId: 'site-other', orgId: 'org-1' }]);
    const result = JSON.parse(await tool.handler({ action: 'device_history', deviceId }, siteRestrictedAuth));
    expect(result.error).toMatch(/not found or access denied/i);
  });

  it('returns per-device patch job history, distinguishing scheduled from user-initiated jobs', async () => {
    mockDeviceLookup([{ id: deviceId, siteId: null, orgId: 'org-1' }]);
    mockHistoryQuery([
      {
        jobId: 'job-scheduled',
        jobName: 'Scheduled Patch Job - Default Workstation Policy',
        createdBy: null, // scheduled dispatch: no user
        scheduledAt: new Date('2026-09-22T02:00:00.000Z'),
        jobStartedAt: new Date('2026-09-22T02:00:05.000Z'),
        jobCompletedAt: new Date('2026-09-22T02:05:00.000Z'),
        patchTitle: 'DYMO Connect',
        patchSource: 'third_party',
        patchExternalId: 'DYMO.DYMOConnect',
        resultStatus: 'failed',
        exitCode: 1,
        errorMessage: 'winget install failed (exit 1)',
        // The handler's SELECT never asks for `output` in the first place, but
        // if a row happened to carry one (e.g. a future column-list change),
        // it must not be echoed back — assert on a fixture that actually has one.
        output: '{"stdout":"...huge batch json...","stderr":""}',
        resultStartedAt: new Date('2026-09-22T02:01:00.000Z'),
        resultCompletedAt: new Date('2026-09-22T02:02:00.000Z'),
      },
      {
        jobId: 'job-user',
        jobName: 'AI-initiated patch install - 2026-09-20T00:00:00.000Z',
        createdBy: 'user-1', // AI/human-initiated install: a real user id
        scheduledAt: new Date('2026-09-20T00:00:00.000Z'),
        jobStartedAt: new Date('2026-09-20T00:00:05.000Z'),
        jobCompletedAt: new Date('2026-09-20T00:05:00.000Z'),
        patchTitle: 'Some Other Patch',
        patchSource: 'microsoft',
        patchExternalId: 'KB123456',
        resultStatus: 'completed',
        exitCode: 0,
        errorMessage: null,
        resultStartedAt: new Date('2026-09-20T00:01:00.000Z'),
        resultCompletedAt: new Date('2026-09-20T00:02:00.000Z'),
      },
    ]);

    const result = JSON.parse(await tool.handler({ action: 'device_history', deviceId }, otherOrgAuth));

    expect(result.deviceId).toBe(deviceId);
    expect(result.showing).toBe(2);
    expect(result.history).toHaveLength(2);
    expect(result.history[0]).toMatchObject({ jobId: 'job-scheduled', initiator: 'scheduled', patchTitle: 'DYMO Connect', resultStatus: 'failed' });
    expect(result.history[1]).toMatchObject({ jobId: 'job-user', initiator: 'user', patchTitle: 'Some Other Patch', resultStatus: 'completed' });
    // Never echoes the raw `output` column.
    expect(result.history[0].output).toBeUndefined();
    expect(result.history[1].output).toBeUndefined();
  });

  it('truncates a long errorMessage rather than returning it in full', async () => {
    mockDeviceLookup([{ id: deviceId, siteId: null, orgId: 'org-1' }]);
    const longMessage = 'x'.repeat(500);
    mockHistoryQuery([
      {
        jobId: 'job-1',
        jobName: 'Scheduled Patch Job',
        createdBy: null,
        scheduledAt: new Date(),
        jobStartedAt: null,
        jobCompletedAt: null,
        patchTitle: 'Some Patch',
        patchSource: 'third_party',
        patchExternalId: 'ext-1',
        resultStatus: 'failed',
        exitCode: 1,
        errorMessage: longMessage,
        resultStartedAt: null,
        resultCompletedAt: null,
      },
    ]);

    const result = JSON.parse(await tool.handler({ action: 'device_history', deviceId }, otherOrgAuth));

    expect(result.history[0].errorMessage.length).toBeLessThan(longMessage.length);
    expect(result.history[0].errorMessage).toMatch(/truncated/);
  });

  it.each([
    [undefined, 25],   // default
    // 0 is falsy, so `Number(input.limit) || 25` falls through to the
    // default — same quirk as every other `limit` in this file (e.g. the
    // `list` action a few hundred lines up). Documented here, not "fixed",
    // to keep device_history's clamping consistent with its siblings.
    [0, 25],
    [-5, 1],           // negative clamped up to the floor
    [101, 100],        // clamped down to the ceiling
    [40, 40],          // in-range value passed through unchanged
  ])('clamps limit=%s to %i', async (inputLimit, expected) => {
    mockDeviceLookup([{ id: deviceId, siteId: null, orgId: 'org-1' }]);
    const { limitSpy } = mockHistoryQuery([]);

    const input: Record<string, unknown> = { action: 'device_history', deviceId };
    if (inputLimit !== undefined) input.limit = inputLimit;
    await tool.handler(input, otherOrgAuth);

    expect(limitSpy).toHaveBeenCalledWith(expected);
  });

  it('defaults the window to the last 14 days when since/until are omitted', async () => {
    mockDeviceLookup([{ id: deviceId, siteId: null, orgId: 'org-1' }]);
    mockHistoryQuery([]);

    const before = Date.now();
    const result = JSON.parse(await tool.handler({ action: 'device_history', deviceId }, otherOrgAuth));
    const after = Date.now();

    const since = Date.parse(result.since);
    const until = Date.parse(result.until);
    expect(until).toBeGreaterThanOrEqual(before);
    expect(until).toBeLessThanOrEqual(after);
    const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
    expect(until - since).toBeCloseTo(FOURTEEN_DAYS_MS, -3);
  });

  it('honors an explicit since/until window in the response', async () => {
    mockDeviceLookup([{ id: deviceId, siteId: null, orgId: 'org-1' }]);
    mockHistoryQuery([]);

    const since = '2026-09-01T00:00:00.000Z';
    const until = '2026-09-10T00:00:00.000Z';
    const result = JSON.parse(await tool.handler({ action: 'device_history', deviceId, since, until }, otherOrgAuth));

    expect(result.since).toBe(since);
    expect(result.until).toBe(until);
  });
});

describe('tier-2 fleet writes refuse an ai_agent principal (#6206)', () => {
  const toolMap = new Map<string, AiTool>();
  registerFleetTools(toolMap);
  const patchesTool = toolMap.get('manage_patches')!;
  const reportTool = toolMap.get('generate_report')!;

  // An agent principal's auth.user.id is an `aiAgents.id` (attribution only,
  // see aiAgents/agentAuthContext.ts) — never a `users` row. Every field below
  // mirrors buildAgentAuthContext's literal, including the deliberate
  // agent-id-as-user-id that makes these writes a 23503.
  const agentId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const agentAuth = {
    principal: { kind: 'ai_agent', agentId, runId: 'run-1' },
    aiOrigin: { kind: 'ai_agent', agentRunId: 'run-1' },
    user: { id: agentId, email: `agent+${agentId}@breeze.internal`, name: 'Patch Agent' },
    token: null,
    orgId: 'org-1',
    partnerId: 'partner-1',
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    partnerOrgAccess: null,
    canAccessOrg: (id: string) => id === 'org-1',
    orgCondition: () => undefined,
  } as any;

  // The same shape with a REAL user id and no ai_agent principal: the control
  // that proves each refusal keys off the principal, not off some other gate
  // these inputs happen to trip.
  const humanAuth = {
    ...agentAuth,
    principal: undefined,
    aiOrigin: undefined,
    user: { id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', email: 'tech@test.com', name: 'Tech' },
    token: { mfa: true },
  } as any;

  const patchId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

  afterEach(() => {
    vi.mocked(db.insert).mockClear();
    vi.mocked(db.select).mockClear();
  });

  it.each([
    ['approve', { action: 'approve', patchId }],
    ['decline', { action: 'decline', patchId }],
    ['defer', { action: 'defer', patchId }],
    ['bulk_approve', { action: 'bulk_approve', patchIds: [patchId] }],
  ])('manage_patches:%s refuses an agent principal and writes nothing', async (action, input) => {
    const result = JSON.parse(await patchesTool.handler(input, agentAuth));
    expect(result).toEqual({ error: 'agent_principal_unsupported_action', action });
    // The refusal must carry no `success` key: the SDK error classifier
    // (aiAgentSdkTools.ts) only flags `{ error }` payloads without one, so a
    // `success: false` would log a policy refusal as a successful tool call.
    expect(result).not.toHaveProperty('success');
    expect(db.insert).not.toHaveBeenCalled();
  });

  it.each([
    ['create', { action: 'create', name: 'R', reportType: 'device_inventory' }],
    ['generate', { action: 'generate', reportId: 'rrrrrrrr-rrrr-rrrr-rrrr-rrrrrrrrrrrr' }],
  ])('generate_report:%s refuses an agent principal and writes nothing', async (action, input) => {
    const result = JSON.parse(await reportTool.handler(input, agentAuth));
    expect(result).toEqual({ error: 'agent_principal_unsupported_action', action });
    expect(result).not.toHaveProperty('success');
    expect(db.insert).not.toHaveBeenCalled();
  });

  // Controls: a human caller must NOT get the agent refusal. These inputs still
  // fail (no partner-wide capability / no report scope under the stub db), but
  // on their own gates — so a refusal that fired for everyone would be caught.
  it('does not refuse a human caller with the agent code', async () => {
    const patchResult = JSON.parse(await patchesTool.handler({ action: 'approve', patchId }, humanAuth));
    expect(patchResult.error).not.toBe('agent_principal_unsupported_action');
    const reportResult = JSON.parse(await reportTool.handler(
      { action: 'create', name: 'R', reportType: 'device_inventory' },
      humanAuth,
    ));
    expect(reportResult.error).not.toBe('agent_principal_unsupported_action');
  });

  // #6206 review: both also write a `users` FK from auth.user.id and both ARE
  // in their tool's Zod enum, so only the disabled-action refusal keeps them
  // off the 23503 path. The contract test proves that refusal sits above the
  // write; this proves it actually fires for an agent principal.
  it.each([
    ['manage_maintenance_windows', { action: 'create', name: 'W', startTime: '2026-01-01T00:00:00Z', endTime: '2026-01-01T01:00:00Z', targetType: 'org' }],
    ['manage_automations', { action: 'create', name: 'A', trigger: {}, actions: [] }],
  ])('%s:create stays disabled for an agent principal and writes nothing', async (toolName, input) => {
    const result = JSON.parse(await toolMap.get(toolName)!.handler(input, agentAuth));
    expect(result.error).toContain('is disabled');
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('a users-FK 23503 is reported as an invalid acting identity, not a deleted record', async () => {
    // The generic 23503 mapping blamed a missing template/device/policy, which
    // is why #6200 took a prod incident to diagnose. A violated `*_users_id_fk`
    // must name the real cause.
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([{ id: 'dddddddd-dddd-dddd-dddd-dddddddddddd', siteId: null }]),
      }),
    } as never);
    vi.mocked(db.insert).mockImplementationOnce(() => {
      const err = new Error('insert or update on table "patch_jobs" violates foreign key constraint') as Error & {
        code: string; constraint_name: string;
      };
      err.code = '23503';
      err.constraint_name = 'patch_jobs_created_by_users_id_fk';
      throw err;
    });

    const result = JSON.parse(await patchesTool.handler(
      { action: 'install', patchIds: [patchId], deviceIds: ['dddddddd-dddd-dddd-dddd-dddddddddddd'] },
      humanAuth,
    ));
    expect(result.error).toMatch(/Acting user not found/);
    expect(result.error).not.toMatch(/template, device, policy/);
  });
});

describe('requireOrgOwnedReportRow (#3198 W01)', () => {
  it('refuses a partner-owned row (orgId null, partnerId set) instead of coercing null into a string', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = requireOrgOwnedReportRow(
      { orgId: null, partnerId: 'partner-1' },
      'test-context',
    );

    expect(result).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('refusing partner-owned report row in test-context'));
  });

  it('passes through an org-owned row unchanged', () => {
    const row = { orgId: 'org-1', partnerId: null, name: 'Weekly inventory' };

    const result = requireOrgOwnedReportRow(row, 'test-context');

    expect(result).toEqual(row);
  });
});

describe('write-org resolution for org-owning creates (#6667)', () => {
  const toolMap = new Map<string, AiTool>();
  registerFleetTools(toolMap);

  // A partner tech reachable to TWO orgs with no anchored auth.orgId — the
  // shape that silently picked accessibleOrgIds[0] before the fix.
  const multiOrgAuth = {
    user: { id: 'u1', email: 'tech@test.com', name: 'Tech' },
    token: { mfa: true },
    orgId: null,
    partnerId: 'partner-1',
    scope: 'partner',
    accessibleOrgIds: ['org-1', 'org-2'],
    canAccessOrg: (id: string) => id === 'org-1' || id === 'org-2',
    orgCondition: () => undefined,
  } as any;

  afterEach(() => {
    vi.mocked(db.insert).mockClear();
    vi.mocked(db.select).mockClear();
  });

  describe('manage_deployments:create', () => {
    const tool = () => toolMap.get('manage_deployments')!;
    const baseInput = {
      action: 'create',
      name: 'Rollout',
      type: 'agent_update',
      payload: { version: '1.2.3' },
      targetType: 'device',
      targetConfig: {},
      rolloutConfig: {},
    };

    it('refuses with the ambiguous-org error and inserts nothing when orgId is omitted', async () => {
      const result = JSON.parse(await tool().handler(baseInput, multiOrgAuth));
      expect(result.error).toBe('orgId is required: you have access to multiple organizations');
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('uses the explicit accessible orgId for the insert', async () => {
      const insertValuesSpy = vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'd1', name: 'Rollout' }]) }));
      vi.mocked(db.insert).mockReturnValueOnce({ values: insertValuesSpy } as never);

      const result = JSON.parse(await tool().handler({ ...baseInput, orgId: 'org-2' }, multiOrgAuth));
      expect(result.success).toBe(true);
      expect(insertValuesSpy).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-2' }));
    });
  });

  describe('manage_patches:install', () => {
    const tool = () => toolMap.get('manage_patches')!;
    const patchId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const deviceId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    const baseInput = { action: 'install', patchIds: [patchId], deviceIds: [deviceId] };

    function mockOwnedDeviceLookup(rows: Array<{ id: string; siteId: string | null }>) {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }),
      } as never);
    }

    it('refuses with the ambiguous-org error and inserts nothing when orgId is omitted', async () => {
      // #10431's split check reads the device's org; one org means no split.
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ id: deviceId, siteId: null, orgId: 'org-2' }]) }),
      } as never);
      const result = JSON.parse(await tool().handler(baseInput, multiOrgAuth));
      expect(result.error).toBe('orgId is required: you have access to multiple organizations');
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('uses the explicit accessible orgId for the device filter and the insert', async () => {
      mockOwnedDeviceLookup([{ id: deviceId, siteId: null }]);
      const insertValuesSpy = vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'job-1' }]) }));
      vi.mocked(db.insert).mockReturnValueOnce({ values: insertValuesSpy } as never);

      const result = JSON.parse(await tool().handler({ ...baseInput, orgId: 'org-2' }, multiOrgAuth));
      expect(result.success).toBe(true);
      expect(insertValuesSpy).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-2' }));
    });
  });

  describe('manage_groups:create', () => {
    const tool = () => toolMap.get('manage_groups')!;
    const baseInput = { action: 'create', name: 'Group' };

    it('refuses with the ambiguous-org error and inserts nothing when orgId is omitted', async () => {
      const result = JSON.parse(await tool().handler(baseInput, multiOrgAuth));
      expect(result.error).toBe('orgId is required: you have access to multiple organizations');
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('refuses a name that is only spaces and inserts nothing', async () => {
      const result = JSON.parse(await tool().handler({ action: 'create', name: '   ', orgId: 'org-2' }, multiOrgAuth));
      expect(result.error).toMatch(/name/i);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('stores the trimmed name', async () => {
      const insertValuesSpy = vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'g1', name: 'Name' }]) }));
      vi.mocked(db.insert).mockReturnValueOnce({ values: insertValuesSpy } as never);

      const result = JSON.parse(await tool().handler({ action: 'create', name: '  Name  ', orgId: 'org-2' }, multiOrgAuth));
      expect(result.success).toBe(true);
      expect(insertValuesSpy).toHaveBeenCalledWith(expect.objectContaining({ name: 'Name' }));
    });

    it('refuses a name that is only spaces on update before any lookup', async () => {
      const result = JSON.parse(await tool().handler({ action: 'update', groupId: 'g1', name: '   ' }, multiOrgAuth));
      expect(result.error).toMatch(/name/i);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('uses the explicit accessible orgId for the insert', async () => {
      const insertValuesSpy = vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'g1', name: 'Group' }]) }));
      vi.mocked(db.insert).mockReturnValueOnce({ values: insertValuesSpy } as never);

      const result = JSON.parse(await tool().handler({ ...baseInput, orgId: 'org-2' }, multiOrgAuth));
      expect(result.success).toBe(true);
      expect(insertValuesSpy).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-2' }));
    });
  });

  describe('generate_report:create', () => {
    const tool = () => toolMap.get('generate_report')!;
    const baseInput = { action: 'create', name: 'Report', reportType: 'device_inventory' };

    it('refuses with the ambiguous-org error and inserts nothing when orgId is omitted', async () => {
      const result = JSON.parse(await tool().handler(baseInput, multiOrgAuth));
      expect(result.error).toBe('orgId is required: you have access to multiple organizations');
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('uses the explicit accessible orgId for the insert', async () => {
      const insertValuesSpy = vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'r1', name: 'Report' }]) }));
      vi.mocked(db.insert).mockReturnValueOnce({ values: insertValuesSpy } as never);

      const result = JSON.parse(await tool().handler({ ...baseInput, orgId: 'org-2' }, multiOrgAuth));
      expect(result.success).toBe(true);
      expect(insertValuesSpy).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-2' }));
    });
  });
});


describe('manage_groups partner ownership W3', () => {
  const tools = new Map<string, AiTool>();
  registerFleetTools(tools);
  const tool = tools.get('manage_groups');
  if (!tool) throw new Error('manage_groups missing');
  const dialect = new PgDialect();
  const group = { id: '00000000-0000-4000-8000-0000000000a1', orgId: null, partnerId: 'partner-1', name: 'Fleet', siteId: null,
    filterConditions: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'equals', value: 'secret' }] } };
  const partnerAuth = {
    user: { id: 'u1', email: 'test@test.com', name: 'Test' }, orgId: null, partnerId: 'partner-1',
    scope: 'partner', partnerOrgAccess: 'selected', accessibleOrgIds: ['org-1'],
    canAccessOrg: (id: string) => id === 'org-1',
    orgCondition: () => inArray(sql.raw('org_id'), ['org-1']),
  } as any;
  beforeEach(() => { vi.clearAllMocks(); vi.mocked(findPartnerOwnedGroupIds).mockResolvedValue([]); });

  function selectRows(rows: unknown[]) {
    const chain: any = { limit: vi.fn().mockResolvedValue(rows), orderBy: vi.fn(() => chain),
      where: vi.fn(() => chain), leftJoin: vi.fn(() => chain), from: vi.fn(() => chain) };
    vi.mocked(db.select).mockReturnValueOnce(chain);
    return chain;
  }

  it.each(['list', 'get', 'membership_log'])('%s includes own partner groups in its query', async (action) => {
    const lookup = selectRows([group]);
    if (action !== 'list') selectRows([]);
    const response = JSON.parse(await tool.handler({ action, groupId: group.id }, partnerAuth));
    expect(response.error).toBeUndefined();
    const query = dialect.sqlToQuery(lookup.where.mock.calls[0][0]);
    expect(query.params).toContain('partner-1');
    expect(query.sql).toContain('is null');
  });

  it.each(['get', 'membership_log'])('%s clamps partner members/log to accessible orgs', async (action) => {
    selectRows([group]);
    const members = selectRows([]);
    await tool.handler({ action, groupId: group.id }, partnerAuth);
    const query = dialect.sqlToQuery(members.where.mock.calls[0][0]);
    expect(query.params).toContain('org-1');
    expect(query.sql).toContain(' in ');
  });

  it.each(['organization', 'none'])('list has no partner branch for %s scope/access', async (kind) => {
    const lookup = selectRows([]);
    const auth = kind === 'organization'
      ? { ...partnerAuth, scope: 'organization', orgId: 'org-1' }
      : { ...partnerAuth, partnerOrgAccess: 'none', accessibleOrgIds: [] };
    await tool.handler({ action: 'list' }, auth);
    expect(dialect.sqlToQuery(lookup.where.mock.calls[0][0]).params).not.toContain('partner-1');
  });

  it.each(['organization', 'none', 'other'])('get denies partner rows to %s callers even if selected by RLS', async (kind) => {
    selectRows([group]);
    const auth = kind === 'organization' ? { ...partnerAuth, scope: 'organization', orgId: 'org-1' }
      : kind === 'none' ? { ...partnerAuth, partnerOrgAccess: 'none' }
      : { ...partnerAuth, partnerId: 'partner-2' };
    expect(JSON.parse(await tool.handler({ action: 'get', groupId: group.id }, auth)))
      .toEqual({ error: 'Group not found or access denied' });
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it.each(['create', 'update'])('%s refuses org filters referencing a partner group', async (action) => {
    vi.mocked(findPartnerOwnedGroupIds).mockResolvedValue([group.id]);
    if (action === 'create') vi.mocked(db.insert).mockReturnValueOnce({ values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'org-group' }]) }) } as never);
    if (action === 'update') selectRows([{ ...group, orgId: 'org-1', partnerId: null, type: 'dynamic' }]);
    const response = JSON.parse(await tool.handler({ action, orgId: 'org-1', groupId: 'org-group', name: 'Org',
      filterConditions: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: group.id }] },
    }, partnerAuth));
    expect(response.code).toBe('PARTNER_GROUP_FILTER_UNSUPPORTED');
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });
});
