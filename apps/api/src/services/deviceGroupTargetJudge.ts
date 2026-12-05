/**
 * May a device group select execution targets? The judge shared by the
 * deployment-target resolver (scripts, software deployments, automation
 * targets), `resolveExecutionSafeGroupIds` (execution-gated config-policy
 * features, patch and automation scheduling, helper permissions, maintenance
 * windows, policy evaluation, update rings) and the flows `fleetFilter.groupId`
 * gate.
 *
 * A group may not when a field a device reports about itself decides who is in
 * it. Judged per requested group (the root), on:
 *  - its fields: the stored `filterFieldsUsed` together with the fields of its
 *    current rules, so an empty or stale stored list decides nothing;
 *  - every group its rules reference through `groupId` (any of `equals`,
 *    `notEquals`, `in`, `notIn`), to any depth, judged the same way: a group
 *    that includes or excludes another group's members is decided by that
 *    group's rules too;
 *  - for a static group or a dynamic group with no rules, whether its stored
 *    members are ones its definition explains (`hasRuleMembers`, set by the
 *    loader for the way its caller reads members). The judge does not
 *    re-derive the members of a dynamic group with rules: a caller that reads
 *    stored members gets the result of the group's last evaluation;
 *  - rules it can read: a dynamic group's rules must be ones the group routes
 *    would accept.
 *
 * A referenced group that is not found, or belongs to another owner, refuses
 * the root (`unavailable`). So do a chain of references that returns to a group
 * already on the path (`cycle`) and more than `MAX_JUDGED_GROUPS` groups,
 * the root included (`limit`). Every unsafe graph is a refusal, never a throw:
 * only a failed read throws.
 *
 * Reads: one batched `load` per level of the graph, each group read once per
 * judgement whatever names it. A judgement whose groups reference no other
 * group reads only the requested groups.
 */
import { filterConditionSchema } from '@breeze/shared/validators';
import { getExecutionRefusedFieldsUsed, getFieldDefinition, validateFilter, type FilterCondition } from './filterEngine';

export interface GatedGroup {
  id: string;
  /**
   * The owning org (null: a partner-owned group). A group may only reference
   * groups of its own org. A loader that reads one org's groups only may leave
   * it out; one that can return groups of several orgs must set it.
   */
  orgId?: string | null;
  type: 'static' | 'dynamic';
  siteId: string | null;
  filterFieldsUsed: string[] | null;
  filterConditions: unknown;
  /** The group holds a member its current definition does not explain, as its caller reads members. */
  hasRuleMembers: boolean;
}

/** The requested group and every group its rules reach, at most. */
export const MAX_JUDGED_GROUPS = 50;

export type GroupTargetRefusalReason =
  /** Its rules, or a referenced group's, key on a field the device reports about itself. */
  | 'refused_fields'
  /** It, or a group its rules reference, is not found or not held by the same owner. */
  | 'unavailable'
  /** A chain of references returns to a group already on the path. */
  | 'cycle'
  /** More than `MAX_JUDGED_GROUPS` groups, the requested one included. */
  | 'limit'
  /** It holds members its current definition does not explain. */
  | 'unexplained_members'
  /** Its rules cannot be read. */
  | 'unreadable_rules';

export type GroupTargetVerdict =
  | { allowed: true }
  | { allowed: false; reason: GroupTargetRefusalReason; fields: string[]; causeGroupId: string };

export type RuleNode =
  | { kind: 'group'; operator: 'AND' | 'OR'; nodes: RuleNode[] }
  | { kind: 'condition'; condition: FilterCondition }
  | { kind: 'reference'; negated: boolean; groupIds: string[] };

export interface JudgedGroup { group: GatedGroup; rules: RuleNode | null }

export interface GroupGraphReads {
  /** The groups among `ids` the caller may judge. An id not returned is not found. */
  load: (ids: string[]) => Promise<GatedGroup[]>;
  /** Called for each row read, before it is judged. May throw to end the judgement. */
  onRow?: () => void;
  /** Every requested group must belong to this org; one that does not is not found. */
  rootOrgId?: string;
}

export interface GroupGraphJudgement {
  /** One verdict per requested group, keyed by its lower-case id, in request order. */
  verdicts: Map<string, GroupTargetVerdict>;
  /** Every group read whose own row passed, with its rules. */
  judged: ReadonlyMap<string, JudgedGroup>;
}

/** Rules the judge cannot read or the engine could not compile. */
class UnreadableRules extends Error {}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALUELESS_OPERATORS: ReadonlySet<string> = new Set(['isNull', 'isNotNull', 'isEmpty', 'isNotEmpty']);

export const isGroupId = (id: string): boolean => UUID_RE.test(id);

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Stored rules as nodes. A node is told apart as `buildGroupSQL` does, by its
 * operator, and must fit exactly that shape; a condition must be one the group
 * routes would accept.
 */
function readGroup(node: unknown): Extract<RuleNode, { kind: 'group' }> {
  if (!isRecord(node) || (node.operator !== 'AND' && node.operator !== 'OR') || !Array.isArray(node.conditions)
    || node.conditions.length === 0 || Object.hasOwn(node, 'field')) throw new UnreadableRules();
  return {
    kind: 'group',
    operator: node.operator,
    nodes: (node.conditions as unknown[]).map((child) =>
      (isRecord(child) && (child.operator === 'AND' || child.operator === 'OR') ? readGroup(child) : readCondition(child))),
  };
}

function readCondition(node: unknown): RuleNode {
  if (!isRecord(node) || typeof node.field !== 'string' || Object.hasOwn(node, 'conditions') || !getFieldDefinition(node.field)) throw new UnreadableRules();
  if (!filterConditionSchema.safeParse(node).success) throw new UnreadableRules();
  const condition = node as unknown as FilterCondition;
  if (Array.isArray(condition.value) ? condition.value.length === 0
    : (condition.value === undefined || condition.value === null) && !VALUELESS_OPERATORS.has(condition.operator)) throw new UnreadableRules();
  if (!validateFilter(condition).valid) throw new UnreadableRules();
  if (condition.field !== 'groupId') return { kind: 'condition', condition };
  // `in`/`notIn` need a list, as the engine does.
  const list = condition.operator === 'in' || condition.operator === 'notIn';
  if (list !== Array.isArray(condition.value)) throw new UnreadableRules();
  const ids: unknown[] = Array.isArray(condition.value) ? condition.value : [condition.value];
  if (!ids.every((id): id is string => typeof id === 'string' && isGroupId(id))) throw new UnreadableRules();
  return {
    kind: 'reference',
    negated: condition.operator === 'notEquals' || condition.operator === 'notIn',
    groupIds: [...new Set(ids.map((id) => id.toLowerCase()))],
  };
}

/**
 * A node that carries both a condition's `field` and a group's `conditions`.
 * Readers that tell the two apart differently (by `conditions`, or by the
 * operator) would read it differently, so it is unreadable wherever it is
 * judged, in stored rules and in an inline filter alike.
 */
export function hasAmbiguousRuleNode(node: unknown): boolean {
  if (!isRecord(node)) return false;
  if (Object.hasOwn(node, 'field') && Object.hasOwn(node, 'conditions')) return true;
  return Array.isArray(node.conditions) && node.conditions.some(hasAmbiguousRuleNode);
}

function fieldsOf(node: RuleNode): string[] {
  if (node.kind === 'group') return node.nodes.flatMap(fieldsOf);
  return [node.kind === 'condition' ? node.condition.field : 'groupId'];
}

function referencesOf(node: RuleNode): string[] {
  if (node.kind === 'group') return node.nodes.flatMap(referencesOf);
  return node.kind === 'reference' ? node.groupIds : [];
}

type RowJudgement =
  | { ok: true; group: GatedGroup; rules: RuleNode | null; refs: string[] }
  | { ok: false; group: GatedGroup; reason: GroupTargetRefusalReason; fields: string[] };

/** The group on its own row: its members, its rules and its fields. */
function judgeRow(group: GatedGroup): RowJudgement {
  if (group.hasRuleMembers) return { ok: false, group, reason: 'unexplained_members', fields: [] };
  let rules: RuleNode | null;
  try {
    // A static group's leftover rules decide nothing.
    rules = group.type === 'dynamic' && group.filterConditions !== null && group.filterConditions !== undefined
      ? readGroup(group.filterConditions)
      : null;
  } catch {
    // Whatever stops the rules being read leaves them unread: refused, never thrown.
    return { ok: false, group, reason: 'unreadable_rules', fields: [] };
  }
  const fields = getExecutionRefusedFieldsUsed([...new Set([...(group.filterFieldsUsed ?? []), ...(rules ? fieldsOf(rules) : [])])]);
  if (fields.length > 0) return { ok: false, group, reason: 'refused_fields', fields };
  return { ok: true, group, rules, refs: rules ? [...new Set(referencesOf(rules))] : [] };
}

type Refusal = Extract<GroupTargetVerdict, { allowed: false }>;
const refuse = (reason: GroupTargetRefusalReason, causeGroupId: string, fields: string[] = []): Refusal =>
  ({ allowed: false, reason, fields, causeGroupId });

type GroupWalk =
  | { root: string; seen: Set<string>; frontier: string[] }
  | { root: string; verdict: Refusal };

/** Same owner as the root, when the rows say who owns them. */
function sameOwner(root: GatedGroup, group: GatedGroup): boolean {
  if (!('orgId' in root) && !('orgId' in group)) return true;
  return group.orgId !== null && group.orgId !== undefined && group.orgId === root.orgId;
}

/** One level of one walk over the rows read so far. */
function stepWalk(walk: Extract<GroupWalk, { frontier: string[] }>, rows: ReadonlyMap<string, RowJudgement>): GroupWalk {
  const missing = walk.frontier.find((id) => !rows.has(id));
  if (missing) return { root: walk.root, verdict: refuse('unavailable', missing) };
  const root = rows.get(walk.root)!.group;
  const next: string[] = [];
  let pastBound: string | null = null;
  for (const id of walk.frontier) {
    const entry = rows.get(id)!;
    if (id !== walk.root && !sameOwner(root, entry.group)) return { root: walk.root, verdict: refuse('unavailable', id) };
    if (!entry.ok) return { root: walk.root, verdict: refuse(entry.reason, id, entry.fields) };
    for (const ref of entry.refs) {
      if (walk.seen.has(ref)) continue;
      walk.seen.add(ref);
      next.push(ref);
      if (pastBound === null && walk.seen.size > MAX_JUDGED_GROUPS) pastBound = id;
    }
  }
  if (pastBound !== null) return { root: walk.root, verdict: refuse('limit', pastBound) };
  return { ...walk, frontier: next };
}

/** The group that closes the first chain of references from `root` back onto itself, or null. */
function findCycle(root: string, rows: ReadonlyMap<string, RowJudgement>): string | null {
  const onPath = new Set<string>();
  const done = new Set<string>();
  const visit = (id: string): string | null => {
    if (onPath.has(id)) return id;
    if (done.has(id)) return null;
    onPath.add(id);
    const entry = rows.get(id);
    for (const ref of entry?.ok ? entry.refs : []) {
      const hit = visit(ref);
      if (hit) return hit;
    }
    onPath.delete(id);
    done.add(id);
    return null;
  };
  return visit(root);
}

/**
 * Judges the requested groups together: the walks advance level by level, so
 * `load` runs at most once per level, and each group is read at most once
 * whatever names it.
 */
export async function judgeGroupGraph(rootIds: Iterable<string>, reads: GroupGraphReads): Promise<GroupGraphJudgement> {
  const { load, onRow, rootOrgId } = reads;
  const roots = [...new Set([...rootIds].map((id) => id.toLowerCase()))];
  const rows = new Map<string, RowJudgement>();
  const notFound = new Set<string>();
  let walks: GroupWalk[] = roots.map((id) => ({ root: id, seen: new Set([id]), frontier: [id] }));
  for (;;) {
    const unread = [...new Set(walks.flatMap((w) => ('frontier' in w ? w.frontier : [])))]
      .filter((id) => !rows.has(id) && !notFound.has(id));
    if (unread.length > 0) {
      for (const row of await load(unread)) {
        onRow?.();
        const id = row.id.toLowerCase();
        // Requested groups outside the required org are not found; a referenced
        // group must share its root's org, so it is never in another one either.
        if (rootOrgId !== undefined && row.orgId !== rootOrgId) continue;
        rows.set(id, judgeRow(row));
      }
      for (const id of unread) if (!rows.has(id)) notFound.add(id);
    }
    if (!walks.some((w) => 'frontier' in w && w.frontier.length > 0)) break;
    walks = walks.map((w) => ('frontier' in w ? stepWalk(w, rows) : w));
  }

  const verdicts = new Map<string, GroupTargetVerdict>();
  for (const walk of walks) {
    if ('verdict' in walk) {
      verdicts.set(walk.root, walk.verdict);
      continue;
    }
    const closing = findCycle(walk.root, rows);
    verdicts.set(walk.root, closing ? refuse('cycle', closing) : { allowed: true });
  }
  const judged = new Map<string, JudgedGroup>();
  for (const [id, entry] of rows) if (entry.ok) judged.set(id, { group: entry.group, rules: entry.rules });
  return { verdicts, judged };
}
