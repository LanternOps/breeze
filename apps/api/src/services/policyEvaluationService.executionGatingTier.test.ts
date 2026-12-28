import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../db', () => ({
  db: { select: vi.fn() },
}));

// Field-provenance tiering — both compliance-policy device_group
// target resolvers feed `triggerRemediationAutomation` (dispatches an
// automation run) or the config-policy compliance remediation trigger, so a
// device that self-selects into a group via an agent-reported filter field
// must not be able to steer itself into (or out of) automatic remediation.
// Both read a group's devices through the shared execution member reader,
// which judges the groups and reads their members in one call (#13824 C5).
// Remediation grants a capability (it runs something on the device), so both
// choose by the reader's execution groups.
type ReaderGroup = { groupId: string; source: 'members' | 'admissions'; deviceIds: string[]; notAdmitted: number };
type Refused = { id: string; refusedFields: string[] };
const mockReadExecutionGroupMembers = vi.fn(async (_groupIds: string[], _options?: unknown) => ({
  groups: [] as ReaderGroup[],
  refusedGroups: [] as Refused[],
}));
vi.mock('./executionGroupMembers', () => ({
  readExecutionGroupMembers: (...args: [string[], unknown?]) => mockReadExecutionGroupMembers(...args),
}));
const mockResolveExecutionSafeGroupIds = vi.fn();
const mockAuditRefusedExecutionGroups = vi.fn();
const scanForTest = { rows: new Map(), notFound: new Set(), pending: new Map(), admitted: new Map() };
vi.mock('./executionTargetGating', () => ({
  createExecutionTargetScan: () => scanForTest,
  resolveExecutionSafeGroupIds: (...args: unknown[]) => mockResolveExecutionSafeGroupIds(...args),
  auditRefusedExecutionGroups: (...args: unknown[]) => mockAuditRefusedExecutionGroups(...args),
}));

import { __resolveTargetDevices, __resolveDevicesForAssignmentTarget } from './policyEvaluationService';
import { db } from '../db';
import { deviceGroupMemberships } from '../db/schema';

const dialect = new PgDialect();
const fromArgs: unknown[] = [];
const whereArgs: unknown[] = [];

function selectChain(rows: unknown[]) {
  const chain: any = {
    then(resolve: (v: unknown) => void) {
      resolve(rows);
    },
  };
  for (const m of ['innerJoin', 'leftJoin', 'orderBy', 'limit']) {
    chain[m] = () => chain;
  }
  chain.from = (table: unknown) => {
    fromArgs.push(table);
    return chain;
  };
  chain.where = (arg: unknown) => {
    whereArgs.push(arg);
    return chain;
  };
  return chain;
}

const DEV_1 = '11111111-1111-4111-8111-111111111111';
const DEV_2 = '22222222-2222-4222-8222-222222222222';
const DEV_3 = '33333333-3333-4333-8333-333333333333';

const members = (groupId: string, deviceIds: string[]): ReaderGroup => ({ groupId, source: 'members', deviceIds, notAdmitted: 0 });

/** The rendered SQL and params of the last `.where()`. */
function lastWhere() {
  return dialect.sqlToQuery(whereArgs[whereArgs.length - 1] as never);
}

describe('policyEvaluationService — device_group compliance/remediation targets gated by field provenance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fromArgs.length = 0;
    whereArgs.length = 0;
    mockReadExecutionGroupMembers.mockImplementation(async (groupIds: string[]) => ({
      groups: groupIds.map((id) => members(id, [])),
      refusedGroups: [],
    }));
  });

  describe('resolveTargetDevices — auto-remediation policy groupIds target', () => {
    it('remediation targets: reads the groups through the shared execution member reader (capability: execution groups)', async () => {
      mockReadExecutionGroupMembers.mockResolvedValueOnce({ groups: [members('grp-1', [DEV_1])], refusedGroups: [] });
      vi.mocked(db.select).mockReturnValue(selectChain([{ id: DEV_1 }]) as any);
      const policy: any = { orgId: 'org-1', partnerId: null, targets: { groupIds: ['grp-1'] } };

      const resolved = await __resolveTargetDevices(policy);

      expect(resolved).toEqual([{ id: DEV_1 }]);
      expect(mockReadExecutionGroupMembers).toHaveBeenCalledTimes(1);
      expect(mockReadExecutionGroupMembers).toHaveBeenCalledWith(['grp-1']);
      expect(mockResolveExecutionSafeGroupIds).not.toHaveBeenCalled();
      expect(fromArgs).not.toContain(deviceGroupMemberships);
    });

    it('selects the groups\' devices by id in one array parameter, inside the policy owner scope, each device once', async () => {
      mockReadExecutionGroupMembers.mockResolvedValueOnce({
        groups: [members('grp-1', [DEV_1, DEV_2]), members('grp-2', [DEV_2, DEV_3])],
        refusedGroups: [],
      });
      vi.mocked(db.select).mockReturnValue(selectChain([]) as any);
      const policy: any = { orgId: 'org-1', partnerId: null, targets: { groupIds: ['grp-1', 'grp-2'] } };

      await __resolveTargetDevices(policy);

      expect(mockReadExecutionGroupMembers).toHaveBeenCalledWith(['grp-1', 'grp-2']);
      const { sql: text, params } = lastWhere();
      expect(text).toContain('"devices"."org_id" = $');
      expect(text).toMatch(/"devices"\."id" = ANY\(\$\d+::uuid\[\]\)/);
      expect(params).toContainEqual([DEV_1, DEV_2, DEV_3]);
    });

    it('a membership check (deviceIds) keeps both the owner scope and the device list', async () => {
      mockReadExecutionGroupMembers.mockResolvedValueOnce({ groups: [members('grp-1', [DEV_1, DEV_2])], refusedGroups: [] });
      vi.mocked(db.select).mockReturnValue(selectChain([]) as any);
      const policy: any = { orgId: 'org-1', partnerId: null, targets: { groupIds: ['grp-1'] } };

      await __resolveTargetDevices(policy, { deviceIds: [DEV_2], auditRefusedGroups: false });

      // The reader reads only the checked devices' rows; the group is still judged whole.
      expect(mockReadExecutionGroupMembers).toHaveBeenLastCalledWith(['grp-1'], { deviceIds: [DEV_2] });
      const { sql: text, params } = lastWhere();
      expect(text).toMatch(/"devices"\."id" in \(\$\d+\)/);
      expect(text).toMatch(/"devices"\."id" = ANY\(\$\d+::uuid\[\]\)/);
      expect(params).toContain(DEV_2);
      expect(params).toContainEqual([DEV_1, DEV_2]);
    });

    it('a group the reader runs on admitted devices (reviewed group) targets exactly those devices', async () => {
      mockReadExecutionGroupMembers.mockResolvedValueOnce({
        groups: [{ groupId: 'grp-reviewed', source: 'admissions', deviceIds: [DEV_3], notAdmitted: 4 }],
        refusedGroups: [],
      });
      vi.mocked(db.select).mockReturnValue(selectChain([{ id: DEV_3 }]) as any);
      const policy: any = { orgId: 'org-1', partnerId: null, targets: { groupIds: ['grp-reviewed'] } };

      const resolved = await __resolveTargetDevices(policy);

      expect(resolved).toEqual([{ id: DEV_3 }]);
      expect(lastWhere().params).toContainEqual([DEV_3]);
      expect(mockAuditRefusedExecutionGroups).not.toHaveBeenCalled();
    });

    it('runs no device query when the groups that run have no devices', async () => {
      mockReadExecutionGroupMembers.mockResolvedValueOnce({ groups: [members('grp-1', [])], refusedGroups: [] });
      vi.mocked(db.select).mockReturnValue(selectChain([{ id: 'dev-should-not-appear' }]) as any);
      const policy: any = { orgId: 'org-1', partnerId: null, targets: { groupIds: ['grp-1'] } };

      expect(await __resolveTargetDevices(policy)).toEqual([]);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('refuses a group whose rules reference an execution-refused field — no devices, no device query', async () => {
      mockReadExecutionGroupMembers.mockResolvedValueOnce({
        groups: [],
        refusedGroups: [{ id: 'grp-1', refusedFields: ['hostname'] }],
      });
      vi.mocked(db.select).mockReturnValue(selectChain([{ id: 'dev-should-not-appear' }]) as any);
      const policy: any = {
        orgId: 'org-1',
        partnerId: null,
        targets: { groupIds: ['grp-1'] },
      };

      const devicesResolved = await __resolveTargetDevices(policy);

      expect(devicesResolved).toEqual([]);
      expect(db.select).not.toHaveBeenCalled();
      expect(mockAuditRefusedExecutionGroups).toHaveBeenCalledWith(
        'org-1',
        'policy_evaluation.execution_target_refused_agent_reported_fields',
        [{ id: 'grp-1', refusedFields: ['hostname'] }],
        { partnerId: null },
      );
    });

    it('a membership check does not audit the refusal', async () => {
      mockReadExecutionGroupMembers.mockResolvedValueOnce({
        groups: [],
        refusedGroups: [{ id: 'grp-1', refusedFields: ['hostname'] }],
      });
      const policy: any = { orgId: 'org-1', partnerId: null, targets: { groupIds: ['grp-1'] } };

      expect(await __resolveTargetDevices(policy, { deviceIds: [DEV_1], auditRefusedGroups: false })).toEqual([]);
      expect(mockAuditRefusedExecutionGroups).not.toHaveBeenCalled();
    });

    it('attributes the refusal audit of a partner-wide policy to its partner (#13521)', async () => {
      mockReadExecutionGroupMembers.mockResolvedValueOnce({
        groups: [],
        refusedGroups: [{ id: 'grp-1', refusedFields: ['hostname'] }],
      });
      vi.mocked(db.select).mockReturnValue(selectChain([{ id: 'org-1' }]) as any);
      const policy: any = { orgId: null, partnerId: 'partner-p', targets: { groupIds: ['grp-1'] } };

      await __resolveTargetDevices(policy);

      expect(mockAuditRefusedExecutionGroups).toHaveBeenCalledWith(
        null,
        'policy_evaluation.execution_target_refused_agent_reported_fields',
        [{ id: 'grp-1', refusedFields: ['hostname'] }],
        { partnerId: 'partner-p' },
      );
    });
  });

  describe('resolveDevicesForAssignmentTarget — config-policy compliance scan device_group target', () => {
    it('config-policy compliance targets: reads the group through the shared execution member reader with the scan (capability: execution groups)', async () => {
      mockReadExecutionGroupMembers.mockResolvedValueOnce({ groups: [members('grp-1', [DEV_1, DEV_2])], refusedGroups: [] });

      const ids = await __resolveDevicesForAssignmentTarget('device_group', 'grp-1', { orgId: 'org-1', partnerId: null });

      expect(ids).toEqual([DEV_1, DEV_2]);
      expect(mockReadExecutionGroupMembers).toHaveBeenCalledTimes(1);
      expect(mockReadExecutionGroupMembers).toHaveBeenCalledWith(['grp-1'], { scan: scanForTest });
      expect(mockResolveExecutionSafeGroupIds).not.toHaveBeenCalled();
      expect(db.select).not.toHaveBeenCalled();
    });

    it('passes the caller\'s scan to the reader', async () => {
      const scan = { rows: new Map(), notFound: new Set(), pending: new Map(), admitted: new Map() };

      await __resolveDevicesForAssignmentTarget('device_group', 'grp-1', { orgId: 'org-1', partnerId: null }, scan as never);

      expect(mockReadExecutionGroupMembers).toHaveBeenCalledWith(['grp-1'], { scan });
    });

    it('a group the reader runs on admitted devices (reviewed group) resolves to those devices', async () => {
      mockReadExecutionGroupMembers.mockResolvedValueOnce({
        groups: [{ groupId: 'grp-1', source: 'admissions', deviceIds: [DEV_3], notAdmitted: 2 }],
        refusedGroups: [],
      });

      expect(await __resolveDevicesForAssignmentTarget('device_group', 'grp-1', { orgId: 'org-1', partnerId: null })).toEqual([DEV_3]);
      expect(mockAuditRefusedExecutionGroups).not.toHaveBeenCalled();
    });

    it('refuses a device_group target whose rules reference an execution-refused field, without querying membership', async () => {
      mockReadExecutionGroupMembers.mockResolvedValueOnce({
        groups: [],
        refusedGroups: [{ id: 'grp-1', refusedFields: ['hostname'] }],
      });

      const ids = await __resolveDevicesForAssignmentTarget('device_group', 'grp-1', { orgId: 'org-1', partnerId: null });

      expect(ids).toEqual([]);
      expect(mockAuditRefusedExecutionGroups).toHaveBeenCalledWith(
        'org-1',
        'policy_evaluation.execution_target_refused_agent_reported_fields',
        [{ id: 'grp-1', refusedFields: ['hostname'] }],
        { partnerId: null },
      );
      expect(db.select).not.toHaveBeenCalled();
    });

    it('attributes the refusal audit of a partner-wide policy to its partner (#13521)', async () => {
      mockReadExecutionGroupMembers.mockResolvedValueOnce({
        groups: [],
        refusedGroups: [{ id: 'grp-1', refusedFields: ['hostname'] }],
      });

      await __resolveDevicesForAssignmentTarget('device_group', 'grp-1', { orgId: null, partnerId: 'partner-p' });

      expect(mockAuditRefusedExecutionGroups).toHaveBeenCalledWith(
        null,
        'policy_evaluation.execution_target_refused_agent_reported_fields',
        [{ id: 'grp-1', refusedFields: ['hostname'] }],
        { partnerId: 'partner-p' },
      );
    });
  });
});
