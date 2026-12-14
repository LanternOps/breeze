/**
 * Pure helpers over a stored group filter, with no imports, so the per-device
 * group evaluator (deviceMembershipDiff.ts) can use them without loading the
 * database-backed checks in groupFilterRefs.ts.
 */

export type FilterNode = { conditions?: unknown[]; field?: string; operator?: string; value?: unknown };

/**
 * A group id as a rule names it, in the form every reader compares: lower
 * case. Postgres compares a uuid case-insensitively, so a rule that spells a
 * group's id in upper case selects that group's members.
 */
export const groupRefKey = (id: string): string => id.toLowerCase();

/**
 * Every group id a filter references through `groupId` (any operator, any
 * depth), as `groupRefKey` spells it. The one reading of a rule's references:
 * the execution judge (deviceGroupTargetJudge.ts) takes a reference node's ids
 * from it, and a save's reference graph (groupFilterRefs.ts) is built from it,
 * so the groups a save compares for a review change are the groups the judge
 * follows (groupReferenceParity.test.ts).
 *
 * A node with both a `groupId` field and a `conditions` list is read as a
 * group by some readers and as a condition by others, so both readings are
 * collected.
 */
export function collectGroupRefs(filter: unknown, out: Set<string> = new Set()): Set<string> {
  const node = filter as FilterNode | null;
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node.conditions)) {
    for (const c of node.conditions) collectGroupRefs(c, out);
  }
  if (node.field === 'groupId') {
    const vals = Array.isArray(node.value) ? node.value : [node.value];
    for (const v of vals) if (typeof v === 'string') out.add(groupRefKey(v));
  }
  return out;
}
