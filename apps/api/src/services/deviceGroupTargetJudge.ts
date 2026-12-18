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
 *  - its fields: for a dynamic group, the stored `filterFieldsUsed` together
 *    with the fields of its current rules, so an empty or stale stored list
 *    decides nothing; a static group has no fields;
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
 * Device-reported fields do not end the walk. A group whose fields include one
 * is recorded and its references are still read, so a hard refusal anywhere in
 * the graph (`unavailable`, `cycle`, `limit`, `unexplained_members`,
 * `unreadable_rules`) wins at any depth. Only a graph walked to the end with no
 * hard refusal is `refused_fields` with `reviewable: true`: a group a person
 * could review. Every hard refusal is `reviewable: false`.
 *
 * Reads: one batched `load` per level of the graph, each group read once per
 * judgement whatever names it. A judgement whose groups reference no other
 * group reads only the requested groups.
 */
import { filterConditionSchema } from '@breeze/shared/validators';
import { getExecutionRefusedFieldsUsed, getFieldDefinition, validateFilter, type FilterCondition } from './filterEngine';
import { collectGroupRefs } from './groupFilterRefCollect';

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
  /** `device_groups.filter_revision`, when the loader reads it. The judge does not use it. */
  filterRevision?: number;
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
  | {
    allowed: false;
    reason: GroupTargetRefusalReason;
    fields: string[];
    causeGroupId: string;
    /**
     * True only for `refused_fields` when the whole reference graph was walked
     * and nothing in it is a hard refusal: the group is refused only because a
     * device-reported field decides its members.
     */
    reviewable: boolean;
  };

export type RuleNode =
  | { kind: 'group'; operator: 'AND' | 'OR'; nodes: RuleNode[] }
  | { kind: 'condition'; condition: FilterCondition }
  | { kind: 'reference'; negated: boolean; groupIds: string[] };

export interface JudgedGroup { group: GatedGroup; rules: RuleNode | null }

export interface GroupGraphReads {
  /** The groups among `ids` the caller may judge. An id not returned is not found. */
  load: (ids: string[]) => Promise<GatedGroup[]>;
  /**
   * Reads the groups reached through an exclusion: a path from the requested
   * group that passes a `notEquals` or `notIn` reference. A device is in the
   * referencing group because it is NOT in such a group, so a caller that
   * judges one device's own rows must judge every row of these. A group reached
   * both ways counts as excluded. Without it, `load` reads every group.
   */
  loadExcluded?: (ids: string[]) => Promise<GatedGroup[]>;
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
  // A stored rule: a value its column cannot read is left to evaluation (#14387).
  if (!validateFilter(condition, { storedRule: true }).valid) throw new UnreadableRules();
  if (condition.field !== 'groupId') return { kind: 'condition', condition };
  // `in`/`notIn` need a list, as the engine does.
  const list = condition.operator === 'in' || condition.operator === 'notIn';
  if (list !== Array.isArray(condition.value)) throw new UnreadableRules();
  const ids: unknown[] = Array.isArray(condition.value) ? condition.value : [condition.value];
  if (!ids.every((id): id is string => typeof id === 'string' && isGroupId(id))) throw new UnreadableRules();
  return {
    kind: 'reference',
    negated: condition.operator === 'notEquals' || condition.operator === 'notIn',
    // The reading a save's reference graph uses too (groupReferenceParity.test.ts).
    groupIds: [...collectGroupRefs(condition)],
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

/** A group the rules reference, and whether through `notEquals` or `notIn`. */
interface Reference { id: string; negated: boolean }

function referencesOf(node: RuleNode): Reference[] {
  if (node.kind === 'group') return node.nodes.flatMap(referencesOf);
  return node.kind === 'reference' ? node.groupIds.map((id) => ({ id, negated: node.negated })) : [];
}

/** One entry per referenced group; negated when any of its references is. */
function distinctReferences(rules: RuleNode): Reference[] {
  const byId = new Map<string, boolean>();
  for (const ref of referencesOf(rules)) byId.set(ref.id, (byId.get(ref.id) ?? false) || ref.negated);
  return [...byId].map(([id, negated]) => ({ id, negated }));
}

/** Refusals that no review can lift. */
type HardRefusalReason = Exclude<GroupTargetRefusalReason, 'refused_fields'>;

type RowJudgement =
  /** `reviewFields`: the device-reported fields its rules use; the walk records them and goes on. */
  | { ok: true; group: GatedGroup; rules: RuleNode | null; refs: Reference[]; reviewFields: string[] }
  | { ok: false; group: GatedGroup; reason: HardRefusalReason; fields: string[] };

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
  // A static group's leftover field list decides nothing either.
  const stored = group.type === 'static' ? [] : group.filterFieldsUsed ?? [];
  const reviewFields = getExecutionRefusedFieldsUsed([...new Set([...stored, ...(rules ? fieldsOf(rules) : [])])]);
  return { ok: true, group, rules, refs: rules ? distinctReferences(rules) : [], reviewFields };
}

/**
 * Whether replacing a dynamic group's stored field list `from` with `to`
 * changes whether the judge reads the group as decided by a field the device
 * reports: the one part of a verdict the stored list decides (#13824 C7). Each
 * row is read as {@link judgeRow} reads it (the stored list together with its
 * rules' fields), so a change no row shows cannot show at any depth of a
 * reference graph either. Rules that cannot be read refuse the group whatever
 * the list says: no change.
 *
 * A write that rewrites a stored list outside a group save (an evaluation's
 * finalize, a save's update of a referencing group's stale list) asks this
 * first, and leaves the list as it is when the answer is yes: only a save,
 * through its confirmation, moves a group into or out of review.
 */
export function storedFieldListChangesReview(
  filterConditions: unknown,
  from: readonly string[] | null | undefined,
  to: readonly string[] | null | undefined,
): boolean {
  let ruleFields: string[] = [];
  if (filterConditions !== null && filterConditions !== undefined) {
    try {
      ruleFields = fieldsOf(readGroup(filterConditions));
    } catch {
      return false;
    }
  }
  const decided = (stored: readonly string[] | null | undefined) =>
    getExecutionRefusedFieldsUsed([...new Set([...(stored ?? []), ...ruleFields])]).length > 0;
  return decided(from) !== decided(to);
}

type Refusal = Extract<GroupTargetVerdict, { allowed: false }>;
/** A hard refusal: nothing a person reviews makes the group safe. */
const refuse = (reason: HardRefusalReason, causeGroupId: string, fields: string[] = []): Refusal =>
  ({ allowed: false, reason, fields, causeGroupId, reviewable: false });

/** A group to read on a walk, and whether a path to it passes an exclusion. */
interface Visit { id: string; excluded: boolean }

/** The first group on a walk whose rules use a device-reported field. */
interface ReviewCause { groupId: string; fields: string[] }

type GroupWalk =
  | { root: string; seen: Map<string, boolean>; frontier: Visit[]; review: ReviewCause | null }
  | { root: string; verdict: Refusal };

/** Where a visit's row is kept: an excluded read apart from a plain one, when the two differ. */
type RowKey = (visit: Visit) => string;

/** Same owner as the root, when the rows say who owns them. */
function sameOwner(root: GatedGroup, group: GatedGroup): boolean {
  if (!('orgId' in root) && !('orgId' in group)) return true;
  return group.orgId !== null && group.orgId !== undefined && group.orgId === root.orgId;
}

/** One level of one walk over the rows read so far. */
function stepWalk(
  walk: Extract<GroupWalk, { frontier: Visit[] }>,
  rows: ReadonlyMap<string, RowJudgement>,
  keyOf: RowKey,
): GroupWalk {
  const missing = walk.frontier.find((visit) => !rows.has(keyOf(visit)));
  if (missing) return { root: walk.root, verdict: refuse('unavailable', missing.id) };
  const root = rows.get(walk.root)!.group;
  const next = new Map<string, boolean>();
  let pastBound: string | null = null;
  let { review } = walk;
  for (const visit of walk.frontier) {
    const { id } = visit;
    const entry = rows.get(keyOf(visit))!;
    if (id !== walk.root && !sameOwner(root, entry.group)) return { root: walk.root, verdict: refuse('unavailable', id) };
    if (!entry.ok) return { root: walk.root, verdict: refuse(entry.reason, id, entry.fields) };
    // Recorded, not returned: a hard refusal further down still wins.
    if (review === null && entry.reviewFields.length > 0) review = { groupId: id, fields: entry.reviewFields };
    for (const ref of entry.refs) {
      const excluded = visit.excluded || ref.negated;
      const before = walk.seen.get(ref.id);
      // Visited again only to be read as excluded, once.
      if (before === true || (before === false && !excluded)) continue;
      walk.seen.set(ref.id, excluded);
      next.set(ref.id, (next.get(ref.id) ?? false) || excluded);
      if (pastBound === null && walk.seen.size > MAX_JUDGED_GROUPS) pastBound = id;
    }
  }
  if (pastBound !== null) return { root: walk.root, verdict: refuse('limit', pastBound) };
  return { ...walk, review, frontier: [...next].map(([id, excluded]) => ({ id, excluded })) };
}

/** The group that closes the first chain of references from `root` back onto itself, or null. */
function findCycle(root: string, rows: ReadonlyMap<string, RowJudgement>, keyOf: RowKey): string | null {
  const onPath = new Set<string>();
  const done = new Set<string>();
  const visit = (id: string): string | null => {
    if (onPath.has(id)) return id;
    if (done.has(id)) return null;
    onPath.add(id);
    // Both reads of a group carry the same rules.
    const entry = rows.get(keyOf({ id, excluded: false })) ?? rows.get(keyOf({ id, excluded: true }));
    for (const { id: ref } of entry?.ok ? entry.refs : []) {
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
  const { load, loadExcluded, onRow, rootOrgId } = reads;
  const keyOf: RowKey = (visit) => (visit.excluded && loadExcluded ? `excluded:${visit.id}` : visit.id);
  const roots = [...new Set([...rootIds].map((id) => id.toLowerCase()))];
  const rows = new Map<string, RowJudgement>();
  const notFound = new Set<string>();
  let walks: GroupWalk[] = roots.map((id) => ({ root: id, seen: new Map([[id, false]]), frontier: [{ id, excluded: false }], review: null }));
  const read = async (ids: string[], loader: (ids: string[]) => Promise<GatedGroup[]>, excluded: boolean) => {
    if (ids.length === 0) return;
    for (const row of await loader(ids)) {
      onRow?.();
      // Requested groups outside the required org are not found; a referenced
      // group must share its root's org, so it is never in another one either.
      if (rootOrgId !== undefined && row.orgId !== rootOrgId) continue;
      rows.set(keyOf({ id: row.id.toLowerCase(), excluded }), judgeRow(row));
    }
    for (const id of ids) if (!rows.has(keyOf({ id, excluded }))) notFound.add(keyOf({ id, excluded }));
  };
  for (;;) {
    const unread = new Map<string, Visit>();
    for (const walk of walks) {
      if (!('frontier' in walk)) continue;
      for (const visit of walk.frontier) {
        const key = keyOf(visit);
        if (!rows.has(key) && !notFound.has(key)) unread.set(key, visit);
      }
    }
    const visits = [...unread.values()];
    await read(visits.filter((v) => !v.excluded || !loadExcluded).map((v) => v.id), load, false);
    if (loadExcluded) await read(visits.filter((v) => v.excluded).map((v) => v.id), loadExcluded, true);
    if (!walks.some((w) => 'frontier' in w && w.frontier.length > 0)) break;
    walks = walks.map((w) => ('frontier' in w ? stepWalk(w, rows, keyOf) : w));
  }

  const verdicts = new Map<string, GroupTargetVerdict>();
  for (const walk of walks) {
    if ('verdict' in walk) {
      verdicts.set(walk.root, walk.verdict);
      continue;
    }
    const closing = findCycle(walk.root, rows, keyOf);
    if (closing) verdicts.set(walk.root, refuse('cycle', closing));
    else if (walk.review) {
      verdicts.set(walk.root, {
        allowed: false, reason: 'refused_fields', fields: walk.review.fields, causeGroupId: walk.review.groupId, reviewable: true,
      });
    } else verdicts.set(walk.root, { allowed: true });
  }
  // A group with device-reported fields is not one whose own row passed.
  const judged = new Map<string, JudgedGroup>();
  for (const entry of rows.values()) {
    if (entry.ok && entry.reviewFields.length === 0) judged.set(entry.group.id.toLowerCase(), { group: entry.group, rules: entry.rules });
  }
  return { verdicts, judged };
}
