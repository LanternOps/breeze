import { beforeEach, describe, expect, it, vi } from 'vitest';

// The config-policy automation winner chooses device groups through the shared
// member reader (#13824 A2b). Automations grant a capability, so a group
// assignment is a candidate only when its group is one of the device's
// execution groups. The behaviour on real Postgres is pinned in
// __tests__/integration/automationConfigPolicyGroupTargets.integration.test.ts
// and configPolicyEventScheduleParity.integration.test.ts.
vi.mock('../db', () => ({
  db: { select: vi.fn() },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  getCurrentDbAccessContext: vi.fn(() => ({ scope: 'system' as const })),
}));
vi.mock('./executionTargetGating', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./executionTargetGating')>()),
  auditRefusedExecutionGroups: vi.fn(),
}));
vi.mock('./executionGroupMembers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./executionGroupMembers')>()),
  executionGroupsForDevice: vi.fn(),
  admittedGroupIdsForDevice: vi.fn(async () => []),
}));

import { db } from '../db';
import { auditRefusedExecutionGroups, createExecutionTargetScan } from './executionTargetGating';
import { admittedGroupIdsForDevice, executionGroupsForDevice } from './executionGroupMembers';
import { resolveAutomationAssignmentForDevice, resolveAutomationsForDeviceWithPolicy } from './featureConfigResolver';

let whereArgs: unknown[];

function chain(rows: unknown[]) {
  const c: any = { then: (resolve: (v: unknown) => void) => resolve(rows) };
  for (const m of ['from', 'orderBy', 'limit', 'groupBy', 'innerJoin', 'leftJoin']) c[m] = () => c;
  c.where = (arg: unknown) => {
    whereArgs.push(arg);
    return c;
  };
  return c;
}

function queue(...rowSets: unknown[][]) {
  for (const rows of rowSets) vi.mocked(db.select).mockReturnValueOnce(chain(rows) as any);
}

/** The parameters of a drizzle condition, as text, for a contains check. */
function sqlText(condition: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(condition, (_key, value) => {
    if (value && typeof value === 'object') {
      if (seen.has(value)) return undefined;
      seen.add(value);
      if ('table' in value && 'name' in value && 'columnType' in value) return `col:${String((value as { name: unknown }).name)}`;
    }
    return value;
  }) ?? '';
}

const DEVICE = { id: 'dev-1', orgId: 'org-1', siteId: 'site-1', deviceRole: 'workstation', osType: 'windows' };

/** loadDeviceHierarchy's three reads (device, organization, stored groups), then the candidate query, then the winner's rows. */
function queueResolution(storedGroups: string[], candidates: unknown[], automations: unknown[] = []) {
  queue([DEVICE], [{ partnerId: 'ptr-1', type: 'customer' }], storedGroups.map((groupId) => ({ deviceId: 'dev-1', groupId })), candidates, automations);
}

const candidate = (level: string, targetId: string, policyId: string, priority = 0) => ({
  featureLinkId: `fl-${policyId}`,
  assignmentLevel: level,
  assignmentPriority: priority,
  assignmentCreatedAt: new Date(0),
  assignmentId: `asg-${policyId}`,
  assignmentTargetId: targetId,
  policyId,
  policyName: policyId,
  policyOrgId: 'org-1',
  policyPartnerId: null,
});

const refusal = (id: string) => ({ id, refusedFields: ['hostname'], reason: 'refused_fields' as const, causeGroupId: id });

beforeEach(() => {
  vi.mocked(db.select).mockReset();
  vi.mocked(executionGroupsForDevice).mockReset();
  vi.mocked(admittedGroupIdsForDevice).mockReset().mockResolvedValue([]);
  vi.mocked(auditRefusedExecutionGroups).mockReset();
  whereArgs = [];
});

describe('resolveAutomationAssignmentForDevice through the shared member reader', () => {
  it('automation: a group candidate needs an execution group (capability-granting); the next candidate wins and the refusal is audited', async () => {
    queueResolution(['g-host'], [candidate('device_group', 'g-host', 'p-group'), candidate('organization', 'org-1', 'p-org')], [{ id: 'a-org' }]);
    vi.mocked(executionGroupsForDevice).mockResolvedValueOnce({ storedGroupIds: ['g-host'], executionGroupIds: [], refusedGroups: [refusal('g-host')], notAdmittedGroupIds: [] });

    const resolved = await resolveAutomationAssignmentForDevice('dev-1');

    expect(executionGroupsForDevice).toHaveBeenCalledWith('dev-1', { scope: 'group', candidateGroupIds: ['g-host'], executor: db });
    expect(resolved).toEqual({ configPolicyId: 'p-org', deviceOrgId: 'org-1', automations: [{ id: 'a-org' }] });
    expect(auditRefusedExecutionGroups).toHaveBeenCalledWith(
      'org-1',
      'automation_schedule.execution_target_refused_agent_reported_fields',
      [refusal('g-host')],
      { partnerId: null },
    );
  });

  it('a group candidate that is an execution group wins', async () => {
    queueResolution(['g-ok'], [candidate('device_group', 'g-ok', 'p-group'), candidate('organization', 'org-1', 'p-org')]);
    vi.mocked(executionGroupsForDevice).mockResolvedValueOnce({ storedGroupIds: ['g-ok'], executionGroupIds: ['g-ok'], refusedGroups: [], notAdmittedGroupIds: [] });

    expect((await resolveAutomationAssignmentForDevice('dev-1'))?.configPolicyId).toBe('p-group');
    expect(auditRefusedExecutionGroups).not.toHaveBeenCalled();
  });

  it('a group candidate the reader no longer finds for the device (left the group meanwhile) does not win', async () => {
    queueResolution(['g-left'], [candidate('device_group', 'g-left', 'p-group'), candidate('organization', 'org-1', 'p-org')]);
    vi.mocked(executionGroupsForDevice).mockResolvedValueOnce({ storedGroupIds: [], executionGroupIds: [], refusedGroups: [], notAdmittedGroupIds: [] });

    expect((await resolveAutomationAssignmentForDevice('dev-1'))?.configPolicyId).toBe('p-org');
  });

  it('asks the reader nothing when no candidate is a group assignment', async () => {
    queueResolution(['g-any'], [candidate('organization', 'org-1', 'p-org')]);

    expect((await resolveAutomationAssignmentForDevice('dev-1'))?.configPolicyId).toBe('p-org');
    expect(executionGroupsForDevice).not.toHaveBeenCalled();
  });

  it('a group the device was admitted to is a candidate though it has no stored row (reviewed groups on)', async () => {
    vi.mocked(admittedGroupIdsForDevice).mockResolvedValueOnce(['g-admitted']);
    queueResolution([], [candidate('device_group', 'g-admitted', 'p-admitted'), candidate('organization', 'org-1', 'p-org')]);
    vi.mocked(executionGroupsForDevice).mockResolvedValueOnce({ storedGroupIds: [], executionGroupIds: ['g-admitted'], refusedGroups: [], notAdmittedGroupIds: [] });

    expect((await resolveAutomationAssignmentForDevice('dev-1'))?.configPolicyId).toBe('p-admitted');
    expect(admittedGroupIdsForDevice).toHaveBeenCalledWith('dev-1', db);
    // The candidate query (the fourth read) names the admitted group.
    expect(sqlText(whereArgs[3])).toContain('g-admitted');
  });

  it('passes the pass\'s scan to the reader', async () => {
    const scan = createExecutionTargetScan();
    queueResolution(['g-ok'], [candidate('device_group', 'g-ok', 'p-group')]);
    vi.mocked(executionGroupsForDevice).mockResolvedValueOnce({ storedGroupIds: ['g-ok'], executionGroupIds: ['g-ok'], refusedGroups: [], notAdmittedGroupIds: [] });

    await resolveAutomationsForDeviceWithPolicy('dev-1', db, { scan });

    expect(executionGroupsForDevice).toHaveBeenCalledWith('dev-1', { scope: 'group', candidateGroupIds: ['g-ok'], executor: db, scan });
  });
});
