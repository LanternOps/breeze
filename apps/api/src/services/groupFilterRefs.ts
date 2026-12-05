import { ERROR_CODES } from '@breeze/shared';
import { findPartnerOwnedGroupIds } from './deviceGroupOwnership';
import { and, eq, isNotNull } from 'drizzle-orm';
import { db, getCurrentDbAccessContext } from '../db';
import { deviceGroups } from '../db/schema';

// #9179: dynamic groups can now exclude other groups (groupId notEquals /
// notIn). A dynamic group that references itself, or two dynamic groups that
// reference each other, would have membership that depends on its own previous
// evaluation and can oscillate, so such filters are refused on save.

type FilterNode = { conditions?: unknown[]; field?: string; operator?: string; value?: unknown };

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

/**
 * Depth-first search for a path from `selfId` back to itself. `directRefs` are
 * the groups the edited filter references; `graph` maps each other dynamic
 * group to the groups its stored filter references. Returns the cycle path
 * (starting and ending at selfId) or null.
 */
export function findGroupFilterCycle(
  selfId: string,
  directRefs: ReadonlySet<string>,
  graph: ReadonlyMap<string, ReadonlySet<string>>,
): string[] | null {
  const visited = new Set<string>();
  const walk = (id: string, path: string[]): string[] | null => {
    if (id === selfId) return [...path, id];
    if (visited.has(id)) return null;
    visited.add(id);
    for (const next of graph.get(id) ?? []) {
      const hit = walk(next, [...path, id]);
      if (hit) return hit;
    }
    return null;
  };
  for (const ref of directRefs) {
    const hit = walk(ref, [selfId]);
    if (hit) return hit;
  }
  return null;
}

/** Returns the cycle path if saving `filter` on `groupId` would create one. */
export async function findCycleForSave(
  orgId: string,
  groupId: string,
  filter: unknown,
): Promise<string[] | null> {
  const refs = collectGroupRefs(filter);
  if (refs.size === 0) return null;
  if (refs.has(groupId)) return [groupId, groupId];
  const rows = await db
    .select({ id: deviceGroups.id, filterConditions: deviceGroups.filterConditions })
    .from(deviceGroups)
    .where(and(eq(deviceGroups.orgId, orgId), eq(deviceGroups.type, 'dynamic'), isNotNull(deviceGroups.filterConditions)));
  const graph = new Map<string, Set<string>>();
  for (const r of rows) graph.set(r.id, collectGroupRefs(r.filterConditions));
  return findGroupFilterCycle(groupId, refs, graph);
}


/**
 * Most referencing groups one save re-evaluates: the same bound as the flows
 * judge's walk over group references (`MAX_GATED_GROUPS`).
 */
export const MAX_DEPENDENT_GROUP_WALK = 50;

export interface DependentGroupWalk {
  /** Groups to re-evaluate, each after the groups it references among them. */
  groupIds: string[];
  /** Every group that references the saved group, directly or transitively. */
  reachable: number;
  /** True when `reachable` exceeds the bound and only the nearest were kept. */
  truncated: boolean;
}

/**
 * The groups whose rules reference `groupId` through a group condition,
 * transitively: nearest first up to `limit`, then ordered so a group comes
 * after the groups it references within the set. `graph` maps each group to
 * the groups its rule references. Terminates on stored reference cycles.
 */
export function orderDependentGroups(
  groupId: string,
  graph: ReadonlyMap<string, ReadonlySet<string>>,
  limit: number = MAX_DEPENDENT_GROUP_WALK,
): DependentGroupWalk {
  const referencedBy = new Map<string, string[]>();
  for (const [id, refs] of graph) {
    for (const ref of refs) {
      const list = referencedBy.get(ref);
      if (list) list.push(id);
      else referencedBy.set(ref, [id]);
    }
  }
  const seen = new Set<string>([groupId]);
  const nearest: string[] = [];
  const queue = [groupId];
  for (let i = 0; i < queue.length; i++) {
    for (const next of referencedBy.get(queue[i]!) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      nearest.push(next);
      queue.push(next);
    }
  }
  const kept = nearest.slice(0, limit);
  const keptSet = new Set(kept);
  const ordered: string[] = [];
  const placed = new Set<string>();
  // Place a group once every group it references within the set is placed.
  // A cycle never frees its members, so they are appended in walk order.
  let progress = true;
  while (progress) {
    progress = false;
    for (const id of kept) {
      if (placed.has(id)) continue;
      const waiting = [...(graph.get(id) ?? [])].some((ref) => keptSet.has(ref) && !placed.has(ref) && ref !== id);
      if (!waiting) { ordered.push(id); placed.add(id); progress = true; }
    }
  }
  for (const id of kept) if (!placed.has(id)) ordered.push(id);
  return { groupIds: ordered, reachable: nearest.length, truncated: nearest.length > kept.length };
}

/** The org's dynamic groups that reference `groupId`, as `orderDependentGroups` orders them. */
export async function findDependentGroups(orgId: string, groupId: string): Promise<DependentGroupWalk> {
  const rows = await db
    .select({ id: deviceGroups.id, filterConditions: deviceGroups.filterConditions })
    .from(deviceGroups)
    .where(and(eq(deviceGroups.orgId, orgId), eq(deviceGroups.type, 'dynamic'), isNotNull(deviceGroups.filterConditions)));
  const graph = new Map<string, Set<string>>();
  for (const r of rows) {
    const refs = collectGroupRefs(r.filterConditions);
    if (refs.size > 0) graph.set(r.id, refs);
  }
  return orderDependentGroups(groupId, graph);
}

/** Partner filters cannot carry cross-group dependencies or hard-coded org ids. */
export function partnerGroupFilterRefusal(filter: unknown): {
  error: string; code: 'PARTNER_GROUP_FILTER_UNSUPPORTED'; fields: string[];
} | null {
  const fields = new Set<string>();
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if ('field' in node && (node.field === 'groupId' || node.field === 'orgId')) fields.add(node.field);
    if ('conditions' in node && Array.isArray(node.conditions)) node.conditions.forEach(visit);
  };
  visit(filter);
  return fields.size === 0 ? null : {
    error: 'Partner-wide device group filters cannot reference groups or organizations',
    code: ERROR_CODES.PARTNER_GROUP_FILTER_UNSUPPORTED,
    fields: [...fields],
  };
}

/** The owner helper pins this lookup to the caller's own partner(s), avoiding an existence oracle. */
export async function findPartnerGroupRefs(filter: unknown): Promise<string[]> {
  const refs = [...collectGroupRefs(filter)];
  if (refs.length === 0) return [];
  // This is a write-time guard: absence of context must not turn a required
  // ownership check into an empty result and silently permit the reference.
  if (!getCurrentDbAccessContext()) {
    throw new Error('Group filter reference validation requires a database access context');
  }
  return findPartnerOwnedGroupIds(refs);
}
