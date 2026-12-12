import { beforeEach, describe, expect, it, vi } from 'vitest';

// The judge's verdicts are covered by deviceGroupTargetJudge.test.ts and the
// verdict endpoint's test; here the gate's answer is given and the save rule's
// reading of it is asserted.
vi.mock('./executionTargetGating', async (importOriginal) => ({
  ...await importOriginal<typeof import('./executionTargetGating')>(),
  resolveExecutionSafeGroupIds: vi.fn(),
}));

import { resolveExecutionSafeGroupIds, type RefusedExecutionGroup } from './executionTargetGating';
import { checkGroupTargetsForSave } from './groupTargetSaveRule';

const ORG = '11111111-1111-4111-8111-111111111111';
const G1 = 'a0000000-0000-4000-8000-000000000001';
const G2 = 'a0000000-0000-4000-8000-000000000002';
const G3 = 'a0000000-0000-4000-8000-000000000003';

function judged(allowed: string[], refused: RefusedExecutionGroup[]) {
  vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValueOnce({ allowedGroupIds: allowed, refusedGroups: refused });
}

const fields = (id: string): RefusedExecutionGroup => ({ id, refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: id });

beforeEach(() => vi.mocked(resolveExecutionSafeGroupIds).mockReset());

describe('checkGroupTargetsForSave', () => {
  it('passes groups the judge allows, with no warning', async () => {
    judged([G1, G2], []);
    await expect(checkGroupTargetsForSave([G1, G2], { orgId: ORG })).resolves.toEqual({ ok: true, warnings: [] });
    expect(resolveExecutionSafeGroupIds).toHaveBeenCalledWith([G1, G2], { members: { scope: 'group' }, orgId: ORG });
  });

  it('reads nothing for an empty list', async () => {
    await expect(checkGroupTargetsForSave([], { orgId: ORG })).resolves.toEqual({ ok: true, warnings: [] });
    expect(resolveExecutionSafeGroupIds).not.toHaveBeenCalled();
  });

  it('saves a group refused only for device-reported fields, with the warning', async () => {
    judged([G1], [fields(G2)]);
    const result = await checkGroupTargetsForSave([G1, G2], { orgId: ORG });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain(G2);
    expect(result.warnings[0]).toContain('hostname');
  });

  it.each([
    ['cycle', { id: G1, refusedFields: [], reason: 'cycle', causeGroupId: G3 }],
    ['limit', { id: G1, refusedFields: [], reason: 'limit', causeGroupId: G1 }],
    ['unreadable_rules', { id: G1, refusedFields: [], reason: 'unreadable_rules', causeGroupId: G1 }],
    ['unexplained_members', { id: G1, refusedFields: [], reason: 'unexplained_members', causeGroupId: G1 }],
    ['unavailable (a referenced group)', { id: G1, refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: G3 }],
  ] as Array<[string, RefusedExecutionGroup]>)('refuses a group with a broken definition: %s', async (_label, refused) => {
    judged([], [refused]);
    const result = await checkGroupTargetsForSave([G1], { orgId: ORG });
    expect(result).toMatchObject({
      ok: false,
      body: {
        code: 'GROUP_TARGET_BROKEN',
        groupIds: [G1],
        groups: [{ groupId: G1, reason: refused.reason, causeGroupId: refused.causeGroupId }],
      },
    });
    if (result.ok) return;
    expect(result.body.error).toContain(G1);
  });

  it('leaves a requested group that is itself not found to the caller: no refusal, no warning', async () => {
    judged([G1], [{ id: G2, refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: G2 }]);
    await expect(checkGroupTargetsForSave([G1, G2], { orgId: ORG })).resolves.toEqual({ ok: true, warnings: [] });
  });

  it('refuses when any group is broken, naming only the broken ones', async () => {
    judged([G1], [fields(G2), { id: G3, refusedFields: [], reason: 'cycle', causeGroupId: G3 }]);
    const result = await checkGroupTargetsForSave([G1, G2, G3], { orgId: ORG });
    expect(result).toMatchObject({ ok: false, body: { code: 'GROUP_TARGET_BROKEN', groupIds: [G3] } });
  });

  it('judges partner groups without an organization', async () => {
    judged([G1], []);
    await checkGroupTargetsForSave([G1], {});
    expect(resolveExecutionSafeGroupIds).toHaveBeenCalledWith([G1], { members: { scope: 'group' } });
  });
});
