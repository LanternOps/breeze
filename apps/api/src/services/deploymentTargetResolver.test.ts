vi.mock('./deviceGroupOwnership', async (importOriginal) => ({
  ...await importOriginal<typeof import('./deviceGroupOwnership')>(),
  findPartnerOwnedGroupIds: vi.fn().mockResolvedValue([]),
}));
import { findPartnerOwnedGroupIds } from './deviceGroupOwnership';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const ORG_ID_2 = '22222222-2222-2222-2222-222222222222';
const DEVICE_ID_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEVICE_ID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DEVICE_ID_3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const GROUP_ID_1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const GROUP_ID_2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

// Mutable terminal value for the Drizzle chain mock.
let mockSelectResult: any[] = [];

// Chain-friendly mock builder for Drizzle query builder patterns.
// Returns a Proxy that can handle any chain length (select/from/where/innerJoin/etc.)
// and resolves to `mockSelectResult` when awaited.
function chainMock() {
  const makeChain = (): any => {
    const target = {} as any;
    // Make it thenable so `await` resolves to mockSelectResult
    target.then = (onFulfilled: any, onRejected?: any) => {
      return Promise.resolve(mockSelectResult).then(onFulfilled, onRejected);
    };
    return new Proxy(target, {
      get(_target, prop) {
        if (prop === 'then') return target.then;
        // Any other property access returns a callable that continues the chain
        return (..._args: any[]) => makeChain();
      },
    });
  };
  return makeChain();
}

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => chainMock()),
  },

  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  devices: { id: 'id', orgId: 'org_id' },
  deviceGroups: { id: 'id', orgId: 'org_id', filterFieldsUsed: 'filter_fields_used' },
  deviceGroupMemberships: { deviceId: 'device_id', groupId: 'group_id' },
}));

const mockEvaluateFilter = vi.fn();
// Field-provenance tiering: agent-reported fields with real targeting value
// are refused; low-value agent facts and
// server-controlled fields are not. Mirrors the real filterEngine.ts subset
// this test suite exercises.
const REFUSED_TEST_FIELDS = new Set(['hostname', 'tags', 'deviceRole', 'custom.foo']);
vi.mock('./filterEngine', () => ({
  evaluateFilter: (...args: any[]) => mockEvaluateFilter(...args),
  getExecutionRefusedFieldsUsed: (fields: string[]) => fields.filter((f) => REFUSED_TEST_FIELDS.has(f)),
  extractFieldsFromFilter: (filter: any) => {
    const fields: string[] = [];
    const walk = (node: any) => {
      if (!node) return;
      if (Array.isArray(node.conditions)) node.conditions.forEach(walk);
      else if (node.field) fields.push(node.field);
    };
    walk(filter);
    return fields;
  },
}));

const mockWriteAuditEvent = vi.fn();
vi.mock('./auditEvents', () => ({
  writeAuditEvent: (...args: any[]) => mockWriteAuditEvent(...args),
  requestLikeFromSnapshot: () => ({ req: { header: () => undefined } }),
}));

import { resolveDeploymentTargets, resolveDeploymentTargetsWithWarnings } from './deploymentTargetResolver';
import { resetRefusedExecutionGroupAuditThrottle } from './executionTargetGating';
import { db } from '../db';

// A second chain-mock helper that returns a FIXED value regardless of the
// shared `mockSelectResult`, for tests that need the two sequential
// db.select() calls in the `groups` branch (filterFieldsUsed lookup, then
// membership rows) to return different, purpose-built rows.
function chainMockWith(value: unknown) {
  const makeChain = (): any => {
    const target = {} as any;
    target.then = (onFulfilled: any, onRejected?: any) => Promise.resolve(value).then(onFulfilled, onRejected);
    return new Proxy(target, {
      get(_target, prop) {
        if (prop === 'then') return target.then;
        return (..._args: any[]) => makeChain();
      },
    });
  };
  return makeChain();
}

describe('resolveDeploymentTargets', () => {
  it('warns and excludes requested partner-owned groups instead of silently resolving zero targets', async () => {
    vi.mocked(findPartnerOwnedGroupIds).mockResolvedValueOnce([GROUP_ID_1]);
    const result = await resolveDeploymentTargetsWithWarnings({ orgId: ORG_ID, targetConfig: { type: 'groups', groupIds: [GROUP_ID_1] } });
    expect(result.deviceIds).toEqual([]);
    expect(result.warnings).toEqual([expect.stringContaining('Partner-wide device groups can only be targeted by partner configuration policies')]);
    expect(db.select).not.toHaveBeenCalled();
    expect(findPartnerOwnedGroupIds).toHaveBeenCalledWith([GROUP_ID_1]);
  });

  beforeEach(() => {
    vi.mocked(findPartnerOwnedGroupIds).mockReset().mockResolvedValue([]);
    vi.clearAllMocks();
    mockSelectResult = [];
    mockEvaluateFilter.mockReset();
    mockWriteAuditEvent.mockReset();
    resetRefusedExecutionGroupAuditThrottle();
  });

  // ----------------------------------------------------------------
  // type: 'devices' — returns only devices matching org
  // ----------------------------------------------------------------
  describe('type: devices', () => {
    it('returns device IDs that belong to the org', async () => {
      mockSelectResult = [{ id: DEVICE_ID_1 }, { id: DEVICE_ID_2 }];

      const result = await resolveDeploymentTargets({
        orgId: ORG_ID,
        targetConfig: { type: 'devices', deviceIds: [DEVICE_ID_1, DEVICE_ID_2, DEVICE_ID_3] },
      });

      expect(result).toEqual([DEVICE_ID_1, DEVICE_ID_2]);
      expect(db.select).toHaveBeenCalled();
    });

    it('returns empty array for empty deviceIds', async () => {
      const result = await resolveDeploymentTargets({
        orgId: ORG_ID,
        targetConfig: { type: 'devices', deviceIds: [] },
      });

      expect(result).toEqual([]);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('returns empty array when deviceIds is undefined', async () => {
      const result = await resolveDeploymentTargets({
        orgId: ORG_ID,
        targetConfig: { type: 'devices' },
      });

      expect(result).toEqual([]);
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  // ----------------------------------------------------------------
  // type: 'groups' — resolves group members, deduplicates
  // ----------------------------------------------------------------
  describe('type: groups', () => {
    it('resolves group members and deduplicates', async () => {
      (db.select as any).mockImplementationOnce(() =>
        chainMockWith([{ id: GROUP_ID_1, orgId: ORG_ID }, { id: GROUP_ID_2, orgId: ORG_ID }]),
      );
      // Device appears twice (in both groups) — should be deduplicated
      mockSelectResult = [
        { deviceId: DEVICE_ID_1 },
        { deviceId: DEVICE_ID_2 },
        { deviceId: DEVICE_ID_1 },
      ];

      const result = await resolveDeploymentTargets({
        orgId: ORG_ID,
        targetConfig: { type: 'groups', groupIds: [GROUP_ID_1, GROUP_ID_2] },
      });

      expect(result).toEqual([DEVICE_ID_1, DEVICE_ID_2]);
    });

    it('returns empty array for empty groupIds', async () => {
      const result = await resolveDeploymentTargets({
        orgId: ORG_ID,
        targetConfig: { type: 'groups', groupIds: [] },
      });

      expect(result).toEqual([]);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('returns empty array when groupIds is undefined', async () => {
      const result = await resolveDeploymentTargets({
        orgId: ORG_ID,
        targetConfig: { type: 'groups' },
      });

      expect(result).toEqual([]);
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  describe('type: groups — agent-reported field gating', () => {
    it('excludes a group whose rules reference an agent-reported field, and audits the refusal', async () => {
      (db.select as any)
        .mockImplementationOnce(() =>
          chainMockWith([
            { id: GROUP_ID_1, orgId: ORG_ID, filterFieldsUsed: ['hostname'] },
            { id: GROUP_ID_2, orgId: ORG_ID, filterFieldsUsed: ['orgId'] },
          ]),
        )
        .mockImplementationOnce(() => chainMockWith([{ deviceId: DEVICE_ID_2 }]));

      const result = await resolveDeploymentTargets({
        orgId: ORG_ID,
        targetConfig: { type: 'groups', groupIds: [GROUP_ID_1, GROUP_ID_2] },
      });

      // Only GROUP_ID_2 (server-controlled-only rules) contributes members.
      expect(result).toEqual([DEVICE_ID_2]);
      expect(mockWriteAuditEvent).toHaveBeenCalledTimes(1);
      expect(mockWriteAuditEvent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'device_group.execution_target_refused_agent_reported_fields',
          resourceType: 'device_group',
          resourceId: GROUP_ID_1,
          details: { refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: GROUP_ID_1 },
        }),
      );
    });

    it('resolves normally (no refusal, no audit) when every requested group has no agent-reported rules', async () => {
      (db.select as any)
        .mockImplementationOnce(() =>
          chainMockWith([
            { id: GROUP_ID_1, orgId: ORG_ID, filterFieldsUsed: [] },
            { id: GROUP_ID_2, orgId: ORG_ID, filterFieldsUsed: ['siteId'] },
          ]),
        )
        .mockImplementationOnce(() => chainMockWith([{ deviceId: DEVICE_ID_1 }, { deviceId: DEVICE_ID_2 }]));

      const result = await resolveDeploymentTargets({
        orgId: ORG_ID,
        targetConfig: { type: 'groups', groupIds: [GROUP_ID_1, GROUP_ID_2] },
      });

      expect(result).toEqual([DEVICE_ID_1, DEVICE_ID_2]);
      expect(mockWriteAuditEvent).not.toHaveBeenCalled();
    });

    it('returns no devices (never queries membership) when every requested group is refused', async () => {
      (db.select as any).mockImplementationOnce(() =>
        chainMockWith([{ id: GROUP_ID_1, orgId: ORG_ID, filterFieldsUsed: ['tags'] }]),
      );

      const result = await resolveDeploymentTargets({
        orgId: ORG_ID,
        targetConfig: { type: 'groups', groupIds: [GROUP_ID_1] },
      });

      expect(result).toEqual([]);
      expect(mockWriteAuditEvent).toHaveBeenCalledTimes(1);
      // Only the group lookup ran — no membership query for zero allowed groups.
      expect(db.select).toHaveBeenCalledTimes(1);
    });

    it('drops a requested group not held by the org without a refusal, as before', async () => {
      (db.select as any).mockImplementationOnce(() =>
        chainMockWith([{ id: GROUP_ID_1, orgId: ORG_ID_2, filterFieldsUsed: [] }]),
      );

      const result = await resolveDeploymentTargetsWithWarnings({
        orgId: ORG_ID,
        targetConfig: { type: 'groups', groupIds: [GROUP_ID_1] },
      });

      expect(result).toEqual({ deviceIds: [], warnings: [], refusedGroups: [] });
      expect(mockWriteAuditEvent).not.toHaveBeenCalled();
    });

    it('returns each refused group with its reason and the group that decided it', async () => {
      (db.select as any).mockImplementationOnce(() =>
        chainMockWith([{ id: GROUP_ID_1, orgId: ORG_ID, filterFieldsUsed: ['deviceRole'] }]),
      );

      const result = await resolveDeploymentTargetsWithWarnings({
        orgId: ORG_ID,
        targetConfig: { type: 'groups', groupIds: [GROUP_ID_1] },
      });

      expect(result.refusedGroups).toEqual([
        { id: GROUP_ID_1, refusedFields: ['deviceRole'], reason: 'refused_fields', causeGroupId: GROUP_ID_1 },
      ]);
      expect(result.warnings).toEqual([expect.stringContaining('deviceRole')]);
    });
  });

  // ----------------------------------------------------------------
  // type: 'filter' — evaluates filter and returns matching devices
  // ----------------------------------------------------------------
  describe('type: filter', () => {
    it('evaluates filter and returns deduplicated device IDs', async () => {
      mockEvaluateFilter.mockResolvedValueOnce({
        deviceIds: [DEVICE_ID_1, DEVICE_ID_2, DEVICE_ID_1],
      });

      const filterCondition = {
        operator: 'AND' as const,
        conditions: [
          { field: 'osType', operator: 'equals' as const, value: 'windows' },
        ],
      };

      const result = await resolveDeploymentTargets({
        orgId: ORG_ID,
        targetConfig: { type: 'filter', filter: filterCondition },
      });

      expect(result).toEqual([DEVICE_ID_1, DEVICE_ID_2]);
      expect(mockEvaluateFilter).toHaveBeenCalledWith(filterCondition, { orgId: ORG_ID });
    });

    it('returns empty array when filter is undefined', async () => {
      const result = await resolveDeploymentTargets({
        orgId: ORG_ID,
        targetConfig: { type: 'filter' },
      });

      expect(result).toEqual([]);
      expect(mockEvaluateFilter).not.toHaveBeenCalled();
    });
  });

  describe('type: filter — agent-reported field gating (inline filter target)', () => {
    it('refuses an inline filter that references an execution-refused field, without evaluating it, and audits the refusal', async () => {
      const filterCondition = {
        operator: 'AND' as const,
        conditions: [
          { field: 'hostname', operator: 'contains' as const, value: 'SRV' },
        ],
      };

      const result = await resolveDeploymentTargets({
        orgId: ORG_ID,
        targetConfig: { type: 'filter', filter: filterCondition },
      });

      expect(result).toEqual([]);
      expect(mockEvaluateFilter).not.toHaveBeenCalled();
      expect(mockWriteAuditEvent).toHaveBeenCalledTimes(1);
      expect(mockWriteAuditEvent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'deployment_target.filter_refused_agent_reported_fields',
          resourceType: 'deployment_target',
          details: expect.objectContaining({ refusedFields: ['hostname'] }),
        }),
      );
    });

    it('refuses an inline filter whose referenced group is refused, without evaluating it, and audits the cause', async () => {
      (db.select as any).mockImplementationOnce(() =>
        chainMockWith([{ id: GROUP_ID_1, orgId: ORG_ID, filterFieldsUsed: ['custom.foo'] }]),
      );
      const filterCondition = {
        operator: 'AND' as const,
        conditions: [
          { field: 'osType', operator: 'equals' as const, value: 'windows' },
          { field: 'groupId', operator: 'notEquals' as const, value: GROUP_ID_1 },
        ],
      };

      const result = await resolveDeploymentTargetsWithWarnings({
        orgId: ORG_ID,
        targetConfig: { type: 'filter', filter: filterCondition },
      });

      expect(result.deviceIds).toEqual([]);
      expect(result.warnings).toEqual([expect.stringContaining(`device group ${GROUP_ID_1}, which it references, was refused`)]);
      expect(mockEvaluateFilter).not.toHaveBeenCalled();
      expect(mockWriteAuditEvent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'deployment_target.filter_refused_agent_reported_fields',
          details: { refusedFields: ['custom.foo'], reason: 'refused_fields', causeGroupId: GROUP_ID_1 },
        }),
      );
    });

    it('refuses an inline filter with a node that is both a condition and a group, without evaluating it', async () => {
      const filterCondition = {
        operator: 'AND' as const,
        conditions: [
          { field: 'osType', operator: 'OR', value: 'windows', conditions: [{ field: 'hostname', operator: 'contains', value: 'pos' }] },
        ],
      };

      const result = await resolveDeploymentTargetsWithWarnings({
        orgId: ORG_ID,
        targetConfig: { type: 'filter', filter: filterCondition as never },
      });

      expect(result.deviceIds).toEqual([]);
      expect(result.warnings).toEqual([expect.stringContaining('cannot be read')]);
      expect(mockEvaluateFilter).not.toHaveBeenCalled();
      expect(mockWriteAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'deployment_target.filter_refused_agent_reported_fields',
        details: { refusedFields: [], reason: 'unreadable_rules' },
      }));
    });

    it('refuses an inline filter that references a group the org does not hold', async () => {
      (db.select as any).mockImplementationOnce(() => chainMockWith([]));
      const result = await resolveDeploymentTargetsWithWarnings({
        orgId: ORG_ID,
        targetConfig: {
          type: 'filter',
          filter: { operator: 'AND' as const, conditions: [{ field: 'groupId', operator: 'in' as const, value: [GROUP_ID_2] }] },
        },
      });

      expect(result.deviceIds).toEqual([]);
      expect(mockEvaluateFilter).not.toHaveBeenCalled();
      expect(mockWriteAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        details: { refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: GROUP_ID_2 },
      }));
    });

    describe('refusal audit rows: once per distinct row in the window', () => {
      const AUDIT_ACTION = 'deployment_target.filter_refused_agent_reported_fields';
      const fieldFilter = (...fields: string[]) => ({
        operator: 'AND' as const,
        conditions: fields.map((field) => ({ field, operator: 'contains' as const, value: 'x' })),
      });
      const refuseFields = (orgId: string, ...fields: string[]) =>
        resolveDeploymentTargetsWithWarnings({ orgId, targetConfig: { type: 'filter', filter: fieldFilter(...fields) } });
      const unreadable = () => resolveDeploymentTargetsWithWarnings({
        orgId: ORG_ID,
        targetConfig: {
          type: 'filter',
          filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'OR', value: 'w', conditions: [] }] } as never,
        },
      });
      const auditRows = () => mockWriteAuditEvent.mock.calls
        .map((call) => call[1])
        .filter((row: { action: string }) => row.action === AUDIT_ACTION);

      it('records an identical refusal once', async () => {
        await refuseFields(ORG_ID, 'hostname');
        const second = await refuseFields(ORG_ID, 'hostname');
        expect(second.deviceIds).toEqual([]);
        expect(second.warnings).toEqual([expect.stringContaining('hostname')]);
        expect(auditRows()).toHaveLength(1);
      });

      it('treats the same refused fields in another order as the same row', async () => {
        await refuseFields(ORG_ID, 'hostname', 'tags');
        await refuseFields(ORG_ID, 'tags', 'hostname');
        expect(auditRows()).toHaveLength(1);
      });

      it('records a refusal that differs in refused fields, in reason or in organization as its own row', async () => {
        await refuseFields(ORG_ID, 'hostname');
        await refuseFields(ORG_ID, 'tags');
        await unreadable();
        await refuseFields(ORG_ID_2, 'hostname');
        expect(auditRows().map((row: { orgId: string; details: unknown }) => [row.orgId, row.details])).toEqual([
          [ORG_ID, { refusedFields: ['hostname'] }],
          [ORG_ID, { refusedFields: ['tags'] }],
          [ORG_ID, { refusedFields: [], reason: 'unreadable_rules' }],
          [ORG_ID_2, { refusedFields: ['hostname'] }],
        ]);
      });

      it('records a refusal through a different referenced group as its own row', async () => {
        const refuseThrough = (groupId: string) => {
          (db.select as any).mockImplementationOnce(() =>
            chainMockWith([{ id: groupId, orgId: ORG_ID, filterFieldsUsed: ['custom.foo'] }]),
          );
          return resolveDeploymentTargetsWithWarnings({
            orgId: ORG_ID,
            targetConfig: { type: 'filter', filter: { operator: 'AND' as const, conditions: [{ field: 'groupId', operator: 'equals' as const, value: groupId }] } },
          });
        };
        await refuseThrough(GROUP_ID_1);
        await refuseThrough(GROUP_ID_2);
        await refuseThrough(GROUP_ID_1);
        expect(auditRows().map((row: { details: { causeGroupId: string } }) => row.details.causeGroupId)).toEqual([GROUP_ID_1, GROUP_ID_2]);
      });

      it('records the refusal again after the window is reset', async () => {
        await refuseFields(ORG_ID, 'hostname');
        resetRefusedExecutionGroupAuditThrottle();
        await refuseFields(ORG_ID, 'hostname');
        expect(auditRows()).toHaveLength(2);
      });
    });

    it('evaluates an inline filter whose referenced groups are allowed', async () => {
      (db.select as any).mockImplementationOnce(() =>
        chainMockWith([{ id: GROUP_ID_1, orgId: ORG_ID, type: 'static', filterFieldsUsed: [] }]),
      );
      mockEvaluateFilter.mockResolvedValueOnce({ deviceIds: [DEVICE_ID_1] });

      const result = await resolveDeploymentTargets({
        orgId: ORG_ID,
        targetConfig: { type: 'filter', filter: { operator: 'AND' as const, conditions: [{ field: 'groupId', operator: 'equals' as const, value: GROUP_ID_1 }] } },
      });

      expect(result).toEqual([DEVICE_ID_1]);
      expect(mockWriteAuditEvent).not.toHaveBeenCalled();
    });

    it('keeps the documented canonical example ("Windows Servers with >90% disk") usable as an inline filter target', async () => {
      mockEvaluateFilter.mockResolvedValueOnce({ deviceIds: [DEVICE_ID_1] });

      const filterCondition = {
        operator: 'AND' as const,
        conditions: [
          { field: 'osType', operator: 'equals' as const, value: 'windows' },
          { field: 'metrics.diskPercent', operator: 'greaterThan' as const, value: 90 },
        ],
      };

      const result = await resolveDeploymentTargets({
        orgId: ORG_ID,
        targetConfig: { type: 'filter', filter: filterCondition },
      });

      expect(result).toEqual([DEVICE_ID_1]);
      expect(mockEvaluateFilter).toHaveBeenCalledWith(filterCondition, { orgId: ORG_ID });
      expect(mockWriteAuditEvent).not.toHaveBeenCalled();
    });
  });

  // ----------------------------------------------------------------
  // type: 'all' — returns all org devices
  // ----------------------------------------------------------------
  describe('type: all', () => {
    it('returns all devices for the org', async () => {
      mockSelectResult = [{ id: DEVICE_ID_1 }, { id: DEVICE_ID_2 }, { id: DEVICE_ID_3 }];

      const result = await resolveDeploymentTargets({
        orgId: ORG_ID,
        targetConfig: { type: 'all' },
      });

      expect(result).toEqual([DEVICE_ID_1, DEVICE_ID_2, DEVICE_ID_3]);
      expect(db.select).toHaveBeenCalled();
    });

    it('returns empty array when org has no devices', async () => {
      mockSelectResult = [];

      const result = await resolveDeploymentTargets({
        orgId: ORG_ID,
        targetConfig: { type: 'all' },
      });

      expect(result).toEqual([]);
    });
  });

  // ----------------------------------------------------------------
  // Multi-tenant isolation
  // ----------------------------------------------------------------
  describe('multi-tenant isolation', () => {
    it('type devices — only returns devices verified against the given orgId', async () => {
      // DB query filters by orgId, so even if device IDs from another org are
      // passed in, the query only returns rows matching the caller's org.
      mockSelectResult = [{ id: DEVICE_ID_1 }];

      const result = await resolveDeploymentTargets({
        orgId: ORG_ID,
        targetConfig: { type: 'devices', deviceIds: [DEVICE_ID_1, DEVICE_ID_2] },
      });

      // Only DEVICE_ID_1 belonged to ORG_ID; DEVICE_ID_2 was filtered out by Drizzle
      expect(result).toEqual([DEVICE_ID_1]);
    });

    it('type groups — group membership join scopes both group and device to orgId', async () => {
      // Even if a groupId from another org is passed, the query inner-joins
      // on orgId for both deviceGroups and devices tables.
      mockSelectResult = [];

      const result = await resolveDeploymentTargets({
        orgId: ORG_ID_2,
        targetConfig: { type: 'groups', groupIds: [GROUP_ID_1] },
      });

      expect(result).toEqual([]);
    });

    it('type filter — passes orgId to evaluateFilter for scoping', async () => {
      mockEvaluateFilter.mockResolvedValueOnce({ deviceIds: [] });

      await resolveDeploymentTargets({
        orgId: ORG_ID_2,
        targetConfig: {
          type: 'filter',
          filter: { operator: 'AND' as const, conditions: [] },
        },
      });

      expect(mockEvaluateFilter).toHaveBeenCalledWith(
        expect.anything(),
        { orgId: ORG_ID_2 },
      );
    });
  });
});
