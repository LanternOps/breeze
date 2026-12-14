import { beforeEach, describe, it, expect, vi } from 'vitest';
import { collectGroupRefs, filterHasTimeRelativeRule, findCycleInGraph, findGroupFilterCycle, partnerGroupFilterRefusal, findPartnerGroupRefs, orderDependentGroups, MAX_DEPENDENT_GROUP_WALK, TIME_RELATIVE_FIELDS } from './groupFilterRefs';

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
  it('reads every id in lower case, so spellings of one group are one reference', () => {
    expect([...collectGroupRefs(cond('in', [A.toUpperCase(), A, B.toUpperCase()]))].sort()).toEqual([A, B].sort());
  });
  it('collects a node that carries both a groupId field and a conditions list both ways', () => {
    const f = { operator: 'AND', conditions: [{ field: 'groupId', operator: 'in', value: [A], conditions: [{ field: 'groupId', operator: 'equals', value: B }] }] };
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
  it('never sends a value that is not a uuid to the uuid lookup (#13448)', async () => {
    findPartnerOwnedGroupIds.mockResolvedValueOnce([A]);
    expect(await findPartnerGroupRefs(cond('in', ['QA sweep 1207 dyn A', A]))).toEqual([A]);
    expect(findPartnerOwnedGroupIds).toHaveBeenLastCalledWith([A]);
    findPartnerOwnedGroupIds.mockClear();
    expect(await findPartnerGroupRefs(cond('equals', 'QA sweep 1207 dyn A'))).toEqual([]);
    expect(findPartnerOwnedGroupIds).not.toHaveBeenCalled();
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
    const ids = orderDependentGroups('C', graph({ P: ['C'], G: ['P'], D: ['P', 'C'], X: ['Y'] }));
    expect(new Set(ids)).toEqual(new Set(['P', 'G', 'D']));
    expect(ids.indexOf('P')).toBeLessThan(ids.indexOf('G'));
    expect(ids.indexOf('P')).toBeLessThan(ids.indexOf('D'));
  });

  it('returns nothing for a group no other group references', () => {
    expect(orderDependentGroups('C', graph({ P: ['X'] }))).toEqual([]);
  });

  it('terminates on a stored cycle and lists each group once', () => {
    const ids = orderDependentGroups('C', graph({ A: ['C', 'B'], B: ['A'], C: ['A'] }));
    expect([...ids].sort()).toEqual(['A', 'B']);
  });

  it('returns every referencing group, past the save limit, so a save can count them', () => {
    const edges: Record<string, string[]> = {};
    for (let i = 0; i < 60; i++) edges[`g${i}`] = [i === 0 ? 'C' : `g${i - 1}`];
    const ids = orderDependentGroups('C', graph(edges));
    expect(ids).toHaveLength(60);
    expect(ids.length).toBeGreaterThan(MAX_DEPENDENT_GROUP_WALK);
    expect(ids.slice(0, 3)).toEqual(['g0', 'g1', 'g2']);
  });
});

describe('findCycleInGraph', () => {
  const graph = (edges: Record<string, string[]>) => new Map(Object.entries(edges).map(([id, refs]) => [id, new Set(refs)]));
  const refsTo = (...ids: string[]) => ({ operator: 'AND', conditions: [{ field: 'groupId', operator: 'in', value: ids }] });

  // Graph ids are stored group ids (lower case); a rule's references are read in that form.
  it('finds a self reference, a cycle through other groups, and no cycle', () => {
    expect(findCycleInGraph('s', refsTo('s'), graph({}))).toEqual(['s', 's']);
    expect(findCycleInGraph('s', refsTo('a'), graph({ a: ['b'], b: ['s'] }))).toEqual(['s', 'a', 'b', 's']);
    expect(findCycleInGraph('s', refsTo('a'), graph({ a: ['b'] }))).toBeNull();
    expect(findCycleInGraph('s', { operator: 'AND', conditions: [] }, graph({ a: ['s'] }))).toBeNull();
  });

  it('reads a reference spelled in upper case as the group it names', () => {
    expect(findCycleInGraph(A, refsTo(A.toUpperCase()), graph({}))).toEqual([A, A]);
    expect(findCycleInGraph(A, refsTo(B.toUpperCase()), graph({ [B]: [A] }))).toEqual([A, B, A]);
  });
});

describe('filterHasTimeRelativeRule (#13184 C5)', () => {
  const group = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
  const within = { amount: 7, unit: 'days' };

  it('is true for a withinLast or notWithinLast condition', () => {
    expect(filterHasTimeRelativeRule(group({ field: 'lastSeenAt', operator: 'withinLast', value: within }))).toBe(true);
    expect(filterHasTimeRelativeRule(group({ field: 'enrolledAt', operator: 'notWithinLast', value: within }))).toBe(true);
  });

  it('is true for each time-relative field, whatever the operator', () => {
    expect(TIME_RELATIVE_FIELDS).toEqual(['daysSinceLastSeen', 'daysSinceEnrolled', 'logShippingFailing']);
    for (const field of TIME_RELATIVE_FIELDS) {
      expect(filterHasTimeRelativeRule(group({ field, operator: 'equals', value: 1 }))).toBe(true);
    }
  });

  it('finds a time-relative condition in a nested group', () => {
    expect(filterHasTimeRelativeRule(group(
      { field: 'osType', operator: 'equals', value: 'windows' },
      { operator: 'OR', conditions: [
        { field: 'hostname', operator: 'startsWith', value: 'web-' },
        { operator: 'AND', conditions: [{ field: 'daysSinceEnrolled', operator: 'greaterThan', value: 30 }] },
      ] },
    ))).toBe(true);
  });

  it('is false for a rule with no time-relative condition, and for no rule', () => {
    expect(filterHasTimeRelativeRule(group(
      { field: 'lastSeenAt', operator: 'before', value: '2026-01-01' },
      { field: 'status', operator: 'equals', value: 'offline' },
      { field: 'custom.daysSinceLastSeen', operator: 'equals', value: 3 },
    ))).toBe(false);
    expect(filterHasTimeRelativeRule(null)).toBe(false);
    expect(filterHasTimeRelativeRule({ operator: 'AND' })).toBe(false);
  });
});
