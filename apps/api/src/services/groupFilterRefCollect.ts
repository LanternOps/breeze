/**
 * Pure helpers over a stored group filter, with no imports, so the per-device
 * group evaluator (deviceMembershipDiff.ts) can use them without loading the
 * database-backed checks in groupFilterRefs.ts.
 */

export type FilterNode = { conditions?: unknown[]; field?: string; operator?: string; value?: unknown };

/** Every group id a filter references through `groupId` (any operator). */
export function collectGroupRefs(filter: unknown, out: Set<string> = new Set()): Set<string> {
  const node = filter as FilterNode | null;
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node.conditions)) {
    for (const c of node.conditions) collectGroupRefs(c, out);
  } else if (node.field === 'groupId') {
    const vals = Array.isArray(node.value) ? node.value : [node.value];
    for (const v of vals) if (typeof v === 'string') out.add(v);
  }
  return out;
}
