import { beforeEach, describe, it, expect, vi } from 'vitest';
import { collectGroupRefs, findGroupFilterCycle, partnerGroupFilterRefusal, findPartnerGroupRefs, orderDependentGroups, MAX_DEPENDENT_GROUP_WALK } from './groupFilterRefs';

const { findPartnerOwnedGroupIds, getCurrentDbAccessContext } = vi.hoisted(() => ({
  findPartnerOwnedGroupIds: vi.fn(),
  getCurrentDbAccessContext: vi.fn(),
}));
vi.mock('../db', () => ({ db: {}, getCurrentDbAccessContext }));
vi.mock('./deviceGroupOwnership', () => ({ findPartnerOwnedGroupIds }));

const A = '4d68e998-1048-48d6-a267-e1aacf2f556e';
const B = '0b2f6c1e-5d7a-4c3b-9e8f-1a2b3c4d5e6f';
const C = '7a1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d';

beforeEach(() => {
  findPartnerOwnedGroupIds.mockReset().mockResolvedValue([]);
  getCurrentDbAccessContext.mockReset().mockReturnValue({ scope: 'organization', orgId: A });
});

const cond = (operator: string, value: unknown) =>
  ({ operator: 'AND', conditions: [{ field: 'groupId', operator, value }] }) as any;

describe('collectGroupRefs', () => {
  it('collects ids from equals/notEquals/in/notIn, nested, deduped', () => {
    const f = {
      operator: 'AND',
      conditions: [
        { field: 'groupId', operator: 'notEquals', value: A },
        { operator: 'OR', conditions: [{ field: 'groupId', operator: 'notIn', value: [B, A] }, { field: 'osType', operator: 'equals', value: 'windows' }] },
      ],
    } as any;
    expect([...collectGroupRefs(f)].sort()).toEqual([A, B].sort());
  });
  it('returns empty for filters without groupId', () => {
    expect(collectGroupRefs({ operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] } as any).size).toBe(0);
  });
});

describe('findGroupFilterCycle', () => {
  it('flags a group referencing itself', () => {
    expect(findGroupFilterCycle(A, new Set([A]), new Map())).toEqual([A, A]);
  });
  it('flags a two-group cycle', () => {
    const others = new Map([[B, new Set([A])]]);
    expect(findGroupFilterCycle(A, new Set([B]), others)).toEqual([A, B, A]);
  });
  it('flags a longer cycle', () => {
    const others = new Map([[B, new Set([C])], [C, new Set([A])]]);
    expect(findGroupFilterCycle(A, new Set([B]), others)).toEqual([A, B, C, A]);
  });
  it('allows a DAG and static/unknown referenced groups', () => {
    const others = new Map([[B, new Set([C])]]);
    expect(findGroupFilterCycle(A, new Set([B, C]), others)).toBeNull();
  });
});


describe('partner group filter references', () => {
  it.each([null, undefined])('fails closed for group references without a database context (%s)', async (context) => {
    getCurrentDbAccessContext.mockReturnValue(context);
    await expect(findPartnerGroupRefs(cond('equals', A))).rejects.toThrow(
      'Group filter reference validation requires a database access context',
    );
    expect(findPartnerOwnedGroupIds).not.toHaveBeenCalled();
  });
  it('returns an empty list without a database context for a filter without group references', async () => {
    getCurrentDbAccessContext.mockReturnValue(undefined);
    await expect(findPartnerGroupRefs({ conditions: [{ field: 'siteId', value: A }] })).resolves.toEqual([]);
    expect(getCurrentDbAccessContext).not.toHaveBeenCalled();
    expect(findPartnerOwnedGroupIds).not.toHaveBeenCalled();
  });

  it('refuses groupId and orgId at any nesting depth, but accepts siteId', () => {
    const refusal = partnerGroupFilterRefusal({ conditions: [
      { field: 'orgId', value: A }, { conditions: [{ field: 'groupId', value: B }] },
    ] });
    expect(refusal).toMatchObject({ code: 'PARTNER_GROUP_FILTER_UNSUPPORTED', fields: ['orgId', 'groupId'] });
    expect(partnerGroupFilterRefusal({ conditions: [{ field: 'siteId', value: A }] })).toBeNull();
  });
  it('finds own-partner references in an org filter', async () => {
    findPartnerOwnedGroupIds.mockResolvedValueOnce([A]);
    expect(await findPartnerGroupRefs(cond('in', [A, B, A]))).toEqual([A]);
    expect(findPartnerOwnedGroupIds).toHaveBeenLastCalledWith([A, B]);
  });
  it('treats another partner group like an unknown id', async () => {
    findPartnerOwnedGroupIds.mockResolvedValue([]);
    expect(await findPartnerGroupRefs(cond('equals', B))).toEqual([]);
    expect(await findPartnerGroupRefs(cond('equals', C))).toEqual([]);
  });
});

describe('orderDependentGroups', () => {
  const graph = (edges: Record<string, string[]>) => new Map(Object.entries(edges).map(([id, refs]) => [id, new Set(refs)]));

  it('finds the groups that reference a group, transitively, each after the groups it references', () => {
    // P references C; G references P; D references both C and P.
    const walk = orderDependentGroups('C', graph({ P: ['C'], G: ['P'], D: ['P', 'C'], X: ['Y'] }));
    expect(new Set(walk.groupIds)).toEqual(new Set(['P', 'G', 'D']));
    expect(walk.groupIds.indexOf('P')).toBeLessThan(walk.groupIds.indexOf('G'));
    expect(walk.groupIds.indexOf('P')).toBeLessThan(walk.groupIds.indexOf('D'));
    expect(walk).toMatchObject({ reachable: 3, truncated: false });
  });

  it('returns nothing for a group no other group references', () => {
    expect(orderDependentGroups('C', graph({ P: ['X'] }))).toEqual({ groupIds: [], reachable: 0, truncated: false });
  });

  it('terminates on a stored cycle and lists each group once', () => {
    const walk = orderDependentGroups('C', graph({ A: ['C', 'B'], B: ['A'], C: ['A'] }));
    expect([...walk.groupIds].sort()).toEqual(['A', 'B']);
  });

  it('stops at the bound and reports how many groups were reachable', () => {
    const edges: Record<string, string[]> = {};
    for (let i = 0; i < 60; i++) edges[`g${i}`] = [i === 0 ? 'C' : `g${i - 1}`];
    const walk = orderDependentGroups('C', graph(edges));
    expect(walk.groupIds).toHaveLength(MAX_DEPENDENT_GROUP_WALK);
    expect(walk.groupIds.slice(0, 3)).toEqual(['g0', 'g1', 'g2']);
    expect(walk).toMatchObject({ reachable: 60, truncated: true });
  });
});
