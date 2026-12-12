import { ERROR_CODES } from '@breeze/shared';
import { findPartnerOwnedGroupIds } from './deviceGroupOwnership';
import { and, eq, isNotNull, sql, type SQL } from 'drizzle-orm';
import { db, getCurrentDbAccessContext } from '../db';
import { deviceGroups } from '../db/schema';
import { PG_UUID_REGEX } from '../utils/uuid';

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

/** An org's dynamic group with a rule, as one save reads them. */
export interface OrgRuleGroup {
  id: string;
  name: string;
  siteId: string | null;
  filterConditions: unknown;
}

/**
 * The org's dynamic groups that have a rule, read once per save and shared by
 * the cycle check and the referencing-group walk.
 */
export async function readOrgRuleGroups(orgId: string): Promise<OrgRuleGroup[]> {
  return db
    .select({ id: deviceGroups.id, name: deviceGroups.name, siteId: deviceGroups.siteId, filterConditions: deviceGroups.filterConditions })
    .from(deviceGroups)
    .where(and(eq(deviceGroups.orgId, orgId), eq(deviceGroups.type, 'dynamic'), isNotNull(deviceGroups.filterConditions)));
}

/** Each group to the groups its rule references, for the groups that reference any. */
export function groupReferenceGraph(groups: readonly OrgRuleGroup[]): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  for (const group of groups) {
    const refs = collectGroupRefs(group.filterConditions);
    if (refs.size > 0) graph.set(group.id, refs);
  }
  return graph;
}

/**
 * An organization's rule groups with what the save checks derive from them,
 * built once: a batch caller classifying many rows of one organization builds
 * this once per organization instead of once per row (#13435).
 */
export interface OrgRuleIndex {
  rules: readonly OrgRuleGroup[];
  byId: ReadonlyMap<string, OrgRuleGroup>;
  /** `groupReferenceGraph(rules)`. */
  graph: ReadonlyMap<string, ReadonlySet<string>>;
  /** `referencingGroups(graph)`. */
  referencedBy: ReadonlyMap<string, readonly string[]>;
}

export function orgRuleIndex(rules: readonly OrgRuleGroup[]): OrgRuleIndex {
  const graph = groupReferenceGraph(rules);
  return { rules, byId: new Map(rules.map((rule) => [rule.id, rule])), graph, referencedBy: referencingGroups(graph) };
}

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

/** The cycle path if saving `filter` on `groupId` would create one, over the org's rules in `graph`. */
export function findCycleInGraph(
  groupId: string,
  filter: unknown,
  graph: ReadonlyMap<string, ReadonlySet<string>>,
): string[] | null {
  const refs = collectGroupRefs(filter);
  if (refs.size === 0) return null;
  if (refs.has(groupId)) return [groupId, groupId];
  return findGroupFilterCycle(groupId, refs, graph);
}

/** Most referencing groups one save re-evaluates; a save with more is refused. */
export const MAX_DEPENDENT_GROUP_WALK = 50;

/**
 * Every group whose rule references `groupId` through a group condition,
 * transitively, ordered so a group comes after the groups it references
 * within the set. `graph` maps each group to the groups its rule references.
 * Terminates on stored reference cycles; their members are appended in walk
 * order. `referencedBy`: `referencingGroups(graph)`, when the caller has it.
 */
export function orderDependentGroups(
  groupId: string,
  graph: ReadonlyMap<string, ReadonlySet<string>>,
  referencedBy: ReadonlyMap<string, readonly string[]> = referencingGroups(graph),
): string[] {
  const seen = new Set<string>([groupId]);
  const reachable: string[] = [];
  const queue = [groupId];
  for (let i = 0; i < queue.length; i++) {
    for (const next of referencedBy.get(queue[i]!) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      reachable.push(next);
      queue.push(next);
    }
  }
  const inSet = new Set(reachable);
  const ordered: string[] = [];
  const placed = new Set<string>();
  // Place a group once every group it references within the set is placed.
  let progress = true;
  while (progress) {
    progress = false;
    for (const id of reachable) {
      if (placed.has(id)) continue;
      const waiting = [...(graph.get(id) ?? [])].some((ref) => inSet.has(ref) && !placed.has(ref) && ref !== id);
      if (!waiting) { ordered.push(id); placed.add(id); progress = true; }
    }
  }
  for (const id of reachable) if (!placed.has(id)) ordered.push(id);
  return ordered;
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
  // A group name in a Device Group condition is no group; Postgres would
  // reject it in the uuid lookup and the save would answer 500 (#13448).
  const refs = [...collectGroupRefs(filter)].filter((ref) => PG_UUID_REGEX.test(ref));
  if (refs.length === 0) return [];
  // This is a write-time guard: absence of context must not turn a required
  // ownership check into an empty result and silently permit the reference.
  if (!getCurrentDbAccessContext()) {
    throw new Error('Group filter reference validation requires a database access context');
  }
  return findPartnerOwnedGroupIds(refs);
}

// ---------------------------------------------------------------------------
// Time-relative rules (#13184 C5)
// ---------------------------------------------------------------------------

/**
 * Fields whose value changes with the clock alone: a device can join or
 * leave a group with such a rule when nothing about it is written.
 */
export const TIME_RELATIVE_FIELDS = ['daysSinceLastSeen', 'daysSinceEnrolled', 'logShippingFailing'] as const;
const TIME_RELATIVE_OPERATORS = ['withinLast', 'notWithinLast'] as const;

/**
 * Whether any condition of the rule, at any depth, compares against the
 * current time: a `withinLast` / `notWithinLast` operator or a field in
 * `TIME_RELATIVE_FIELDS`. The sweep (jobs/timeRelativeGroupSweep.ts) finds
 * these groups with `TIME_RELATIVE_GROUP_SQL`, which answers the same.
 */
export function filterHasTimeRelativeRule(filter: unknown): boolean {
  if (!filter || typeof filter !== 'object') return false;
  const node = filter as FilterNode;
  if (typeof node.field === 'string' && (TIME_RELATIVE_FIELDS as readonly string[]).includes(node.field)) return true;
  if (typeof node.field === 'string' && typeof node.operator === 'string'
    && (TIME_RELATIVE_OPERATORS as readonly string[]).includes(node.operator)) return true;
  return Array.isArray(node.conditions) && node.conditions.some(filterHasTimeRelativeRule);
}

/**
 * `filterHasTimeRelativeRule` as a predicate on `device_groups.filter_conditions`,
 * for the sweep's discovery query. Parity with the function is proved by
 * groupFilterRefs.timeRelative.integration.test.ts.
 */
export const TIME_RELATIVE_GROUP_SQL: SQL = sql.raw(`jsonb_path_exists(device_groups.filter_conditions, '${[
  'lax $.** ? (',
  [
    ...TIME_RELATIVE_FIELDS.map((field) => `@.field == "${field}"`),
    ...TIME_RELATIVE_OPERATORS.map((operator) => `(@.operator == "${operator}" && exists(@.field))`),
  ].join(' || '),
  ')',
].join('')}')`);
