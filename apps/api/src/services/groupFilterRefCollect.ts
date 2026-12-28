/**
 * Pure helpers over a stored group filter and the reference graph, with no
 * imports, so the per-device group evaluator (deviceMembershipDiff.ts,
 * deviceMembershipReferences.ts) can use them without loading the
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

/** Most referencing groups one save re-evaluates; a save with more is refused. */
export const MAX_DEPENDENT_GROUP_WALK = 50;

/** Each group to the groups whose rule references it directly: `graph` reversed. */
export function referencingGroups(graph: ReadonlyMap<string, ReadonlySet<string>>): Map<string, string[]> {
  const referencedBy = new Map<string, string[]>();
  for (const [id, refs] of graph) {
    for (const ref of refs) {
      const list = referencedBy.get(ref);
      if (list) list.push(id);
      else referencedBy.set(ref, [id]);
    }
  }
  return referencedBy;
}
