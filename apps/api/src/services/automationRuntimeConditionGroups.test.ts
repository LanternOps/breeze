import { beforeEach, describe, expect, it, vi } from 'vitest';

const { resolveMock, auditMock } = vi.hoisted(() => ({ resolveMock: vi.fn(), auditMock: vi.fn() }));

vi.mock('../db', () => ({ db: {} }));
vi.mock('./auditEvents', () => ({ writeAuditEvent: vi.fn(), requestLikeFromSnapshot: () => ({}) }));
vi.mock('./executionTargetGating', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./executionTargetGating')>()),
  resolveExecutionSafeGroupIds: resolveMock,
  auditRefusedExecutionGroups: auditMock,
}));

import {
  CONDITION_GROUP_REFUSED_PROBLEM,
  checkLegacyConditionGroups,
  legacyConditionGroupIds,
} from './automationRuntimeConditionGroups';

const ORG = '11111111-1111-4111-8111-111111111111';
const G1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const G2 = 'aaaaaaaa-0000-4000-8000-000000000002';
const G3 = 'aaaaaaaa-0000-4000-8000-000000000003';

describe('legacyConditionGroupIds', () => {
  it('returns nothing for an empty array or a value that is not an array', () => {
    expect(legacyConditionGroupIds([])).toEqual([]);
    expect(legacyConditionGroupIds(undefined)).toEqual([]);
    expect(legacyConditionGroupIds(null)).toEqual([]);
    expect(legacyConditionGroupIds({ type: 'groups', groupIds: [G1] })).toEqual([]);
    expect(legacyConditionGroupIds({ type: 'group', value: G1 })).toEqual([]);
  });

  it('collects the value of every group condition, whatever its operator, and skips the other condition types', () => {
    expect(legacyConditionGroupIds([
      { type: 'site', operator: 'is', value: G3 },
      { type: 'group', operator: 'is', value: G1 },
      { type: 'os', operator: 'is', value: 'windows' },
      { type: 'group', operator: 'is_not', value: G2 },
      { type: 'tag', operator: 'contains', value: 'pci' },
      { type: 'group', operator: 'contains', value: G3 },
      { type: 'group', operator: 'not_contains', value: G1 },
      { type: 'group', value: G2 },
    ])).toEqual([G1, G2, G3]);
  });

  it('names each group once', () => {
    expect(legacyConditionGroupIds([
      { type: 'group', operator: 'is', value: G1 },
      { type: 'group', operator: 'is', value: G1 },
      { type: 'group', operator: 'is_not', value: G1 },
    ])).toEqual([G1]);
  });

  it('skips a condition the resolver ignores: a value that is not a non-empty string, or an entry that is not an object', () => {
    expect(legacyConditionGroupIds([
      { type: 'group', operator: 'is', value: 42 },
      { type: 'group', operator: 'is', value: null },
      { type: 'group', operator: 'is', value: [G1] },
      { type: 'group', operator: 'is', value: { id: G1 } },
      { type: 'group', operator: 'is', value: '' },
      { type: 'group', operator: 'is' },
      { type: 'Group', operator: 'is', value: G2 },
      null,
      G1,
      [{ type: 'group', value: G1 }],
      { type: 'group', operator: 'is_not', value: G3 },
    ])).toEqual([G3]);
  });

  it('keeps a string that is not a group id, so the check can refuse it', () => {
    expect(legacyConditionGroupIds([{ type: 'group', operator: 'is', value: 'Servers' }])).toEqual(['Servers']);
  });
});

describe('checkLegacyConditionGroups', () => {
  beforeEach(() => {
    resolveMock.mockReset();
    auditMock.mockReset();
  });

  it('judges the named groups of the owner organization as whole groups and passes when every one is allowed', async () => {
    resolveMock.mockResolvedValue({ allowedGroupIds: [G1, G2], refusedGroups: [] });

    expect(await checkLegacyConditionGroups(ORG, [G1, G2])).toEqual({ warnings: [], problems: [] });
    expect(resolveMock).toHaveBeenCalledExactlyOnceWith([G1, G2], { orgId: ORG, members: { scope: 'group' } });
    expect(auditMock).toHaveBeenCalledExactlyOnceWith(ORG, 'device_group.execution_target_refused_agent_reported_fields', []);
  });

  it('reads nothing when no group is named', async () => {
    expect(await checkLegacyConditionGroups(ORG, [])).toEqual({ warnings: [], problems: [] });
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it('a refused group is a problem, with the gate\'s warning and audit entry', async () => {
    const refused = { id: G2, refusedFields: ['hostname'], reason: 'refused_fields' as const, causeGroupId: G3 };
    resolveMock.mockResolvedValue({ allowedGroupIds: [G1], refusedGroups: [refused] });

    const result = await checkLegacyConditionGroups(ORG, [G1, G2]);

    expect(result.problems).toEqual([CONDITION_GROUP_REFUSED_PROBLEM]);
    expect(CONDITION_GROUP_REFUSED_PROBLEM).toMatch(/refused as an execution target; nothing was run/);
    expect(result.warnings).toEqual([expect.stringContaining(`Device group ${G2} was excluded from this execution target`)]);
    expect(result.warnings[0]).toContain(G3);
    expect(auditMock).toHaveBeenCalledExactlyOnceWith(ORG, 'device_group.execution_target_refused_agent_reported_fields', [refused]);
  });

  it('a group not found in the owner organization is a problem naming it, and is not audited as refused', async () => {
    const missing = { id: G2, refusedFields: ['unresolvable'], reason: 'unavailable' as const, causeGroupId: G2 };
    resolveMock.mockResolvedValue({ allowedGroupIds: [G1], refusedGroups: [missing] });

    const result = await checkLegacyConditionGroups(ORG, [G1, G2]);

    expect(result.problems).toEqual([
      `Target device group(s) ${G2} named in the target conditions no longer exist or are not in this automation's organization`,
    ]);
    expect(result.warnings).toEqual([]);
    expect(auditMock).toHaveBeenCalledExactlyOnceWith(ORG, 'device_group.execution_target_refused_agent_reported_fields', []);
  });
});
