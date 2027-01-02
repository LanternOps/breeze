/**
 * The save path and the execution judge agree on which groups reference a
 * group (#13824 A3a, contract C7).
 *
 * The judge (`judgeGroupGraph`) walks down from a group through the groups its
 * rules name. A save (`orderDependentGroups` over `groupReferenceGraph`) walks
 * up from the saved group to the groups whose rules name it, and compares
 * those for a review change. Every group whose judgement reads the saved group
 * must be in the save's walk, or a save could move it into or out of review
 * unlisted and unconfirmed.
 */
import { describe, expect, it } from 'vitest';
import { judgeGroupGraph, type GatedGroup } from './deviceGroupTargetJudge';
import { groupReferenceGraph, orderDependentGroups, type OrgRuleGroup } from './groupFilterRefs';

const ORG = '11111111-1111-4111-8111-111111111111';
const G = (n: number) => `cccccccc-0000-4000-8000-${String(n).padStart(12, '0')}`;
const upper = (id: string) => id.toUpperCase();
const mixed = (id: string) => [...id].map((ch, i) => (i % 2 === 0 ? ch.toUpperCase() : ch)).join('');
const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const any = (...conditions: unknown[]) => ({ operator: 'OR', conditions });
const osLinux = { field: 'osType', operator: 'equals', value: 'linux' };
const osWindows = { field: 'osType', operator: 'equals', value: 'windows' };
const hostKiosk = { field: 'hostname', operator: 'contains', value: 'kiosk' };
const ref = (operator: 'equals' | 'notEquals' | 'in' | 'notIn', ...ids: string[]) =>
  ({ field: 'groupId', operator, value: operator === 'in' || operator === 'notIn' ? ids : ids[0] });

const group = (n: number, filterConditions: unknown, over: Partial<GatedGroup> = {}): GatedGroup => ({
  id: G(n), orgId: ORG, type: 'dynamic', siteId: null, filterFieldsUsed: [], filterConditions, hasRuleMembers: false, ...over,
});

/** Every reference form the judge follows: each operator, case variants, nesting, chains and a stored cycle. */
const READABLE: GatedGroup[] = [
  group(1, all(hostKiosk)),
  group(2, all(ref('equals', upper(G(1))))),
  group(3, all(ref('in', mixed(G(1))))),
  group(4, all(osLinux, ref('notEquals', upper(G(2))))),
  group(5, all(osLinux, ref('notIn', upper(G(3)), G(1)))),
  group(6, all(any(ref('equals', upper(G(4))), osWindows))),
  group(7, all(osLinux, all(any(ref('in', upper(G(6))), osWindows)))),
  group(8, all(ref('in', upper(G(9))))),
  group(9, all(ref('equals', G(8)))),
  group(10, all(osLinux)),
  group(11, all(ref('in', G(10), upper(G(1))))),
  // A static group's leftover rules decide nothing, for the judge and the save alike.
  group(12, all(ref('in', G(1))), { type: 'static' }),
];

/** Rules the judge cannot read: it refuses the group without following its references. */
const UNREADABLE: GatedGroup[] = [
  group(20, ref('in', G(1))),
  group(21, all({ field: 'notAField', operator: 'equals', value: 'x' }, ref('in', G(1)))),
  group(22, all({ ...ref('in', G(1)), conditions: [] })),
];

/** The groups judging `root` reads, `root` aside. */
async function judgeReach(root: string, groups: readonly GatedGroup[]): Promise<Set<string>> {
  const read = new Set<string>();
  await judgeGroupGraph([root], {
    load: async (ids) => {
      ids.forEach((id) => read.add(id));
      return groups.filter((g) => ids.includes(g.id));
    },
  });
  read.delete(root);
  return read;
}

/** The groups whose judgement reads `saved`. */
async function judgeDependents(saved: string, groups: readonly GatedGroup[]): Promise<string[]> {
  const out: string[] = [];
  for (const g of groups) if (g.id !== saved && (await judgeReach(g.id, groups)).has(saved)) out.push(g.id);
  return out.sort();
}

/** The groups a save of `saved` compares for a review change, from the rows `readOrgRuleGroups` reads. */
function saveDependents(saved: string, groups: readonly GatedGroup[]): string[] {
  const rules: OrgRuleGroup[] = groups
    .filter((g) => g.type === 'dynamic' && g.filterConditions !== null)
    .map((g) => ({ id: g.id, name: g.id, siteId: g.siteId, filterConditions: g.filterConditions }));
  return orderDependentGroups(saved, groupReferenceGraph(rules)).sort();
}

describe('the save and the judge find the same referencing groups', () => {
  it.each(READABLE.map((g) => [g.id]))('for a save of %s', async (saved) => {
    const judged = await judgeDependents(saved, READABLE);
    expect(saveDependents(saved, READABLE)).toEqual(judged);
  });

  it('the fixture exercises chains through every form', async () => {
    expect(await judgeDependents(G(1), READABLE)).toEqual([2, 3, 4, 5, 6, 7, 11].map(G));
  });

  it.each(UNREADABLE.map((g) => [g.id]))('a group with rules the judge cannot read (%s) is still in the save\'s walk', async (id) => {
    const groups = [...READABLE, ...UNREADABLE];
    // The judge refuses it outright, whatever the saved group's state, so no save changes whether it is reviewed;
    // the save still re-evaluates it.
    expect(await judgeDependents(G(1), groups)).not.toContain(id);
    expect(saveDependents(G(1), groups)).toContain(id);
    expect(saveDependents(G(1), groups)).toEqual(expect.arrayContaining(await judgeDependents(G(1), groups)));
  });
});
