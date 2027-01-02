/**
 * #12418 W02, Decision 10 — may a device group named by `fleetFilter.groupId`
 * select script targets, and if so, which devices are in it?
 *
 * Not when a field a device reports about itself decides who is in it. Judged
 * by the judge every execution target shares (`deviceGroupTargetJudge.ts`):
 * for a dynamic group, its stored `filterFieldsUsed`, its
 * `filterConditions` and every group those rules name. One walk answers both
 * questions: the rows that are judged are the rows that are compiled, so the
 * predicate selects exactly what was judged.
 *
 * Who is in a group, at every nesting level (as
 * `groupMembership.resolveEffectiveGroupMembers` defines it):
 *  - dynamic: its rules, within its site, or a pinned device. No rules: the
 *    pinned devices only.
 *  - static: the devices added to it by hand. A static group that holds any
 *    other member is refused, not filtered: leaving members out would disagree
 *    with the member list people see and, where another group's rules exclude
 *    this group, would widen the selection.
 *
 * Refused as well: rules that cannot be read or compiled, an empty rule list
 * or operand (the engine reads some of those as "every device"), a named group
 * that is not found, a chain of references that returns to itself, and one
 * past the bound. Shared by save (verdict) and resolve (verdict + predicate).
 *
 * A reviewed group (#13824): a named group refused only because a
 * device-reported field decides its members, with nothing else refused
 * anywhere in its graph (`reviewable`). While reviewed groups run
 * (`reviewedGroupsExecute()`) it selects the devices a person admitted to it,
 * read through the shared member reader (`reviewedGroupMembersPredicate`);
 * until then it is refused like any such group. Ordinary groups keep the
 * compiled predicate above.
 *
 * The whole check has one time budget (`GroupCheckBudget`), however many
 * groups and reads it takes. A check that outruns it has no verdict.
 */
import { and, eq, gte, inArray, ne, sql, type SQL } from 'drizzle-orm';
import type { db } from '../../db';
import { deviceGroupMemberships, deviceGroups, devices, groupMembershipLog } from '../../db/schema';
import {
  judgeGroupGraph,
  MAX_JUDGED_GROUPS,
  type GatedGroup,
  type JudgedGroup,
  type RuleNode,
} from '../deviceGroupTargetJudge';
import { reviewedGroupMembersPredicate, reviewedGroupsExecute } from '../executionGroupMembers';
import { buildConditionSQL, FILTER_QUERY_TIMEOUT_MS, FilterQueryTimeoutError } from '../filterEngine';

export type { GatedGroup } from '../deviceGroupTargetJudge';

/** The named group and every group its rules reach, at most; also the most times they are compiled in. */
export const MAX_GATED_GROUPS = MAX_JUDGED_GROUPS;

/** Resolve: the groups one step's filter reaches, within the filter engine's own bound for a statement. */
export const GROUP_CHECK_STEP_BUDGET_MS = FILTER_QUERY_TIMEOUT_MS;
/**
 * Save: every group a whole document names, together. Room for a few reads
 * near the statement bound, and below the 2 s at which a held connection is
 * reported (`DB_CONTEXT_HELD_WARN_MS`).
 */
export const GROUP_CHECK_DOCUMENT_BUDGET_MS = 3 * FILTER_QUERY_TIMEOUT_MS;

/**
 * Less than this left is nothing left. A statement_timeout of 0 is none at all,
 * and the statement that restores the timeout runs under the last limit set:
 * cancelled, it is a timeout of the check (`withFilterStatementTimeout`).
 */
export const GROUP_CHECK_MIN_STATEMENT_MS = 25;

/**
 * The time one whole check may take, from its first use of the database.
 * `bound` goes before each statement; the statement may then run for what is
 * left, never longer than the engine's bound for any one statement. With
 * nothing left it throws before the statement is sent.
 */
export class GroupCheckBudget {
  private readonly deadline: number;

  constructor(totalMs: number, private readonly now: () => number = () => performance.now()) {
    this.deadline = now() + totalMs;
  }

  /** Whole milliseconds left, at least `GROUP_CHECK_MIN_STATEMENT_MS`. */
  remainingMs(): number {
    const left = Math.floor(this.deadline - this.now());
    if (!(left >= GROUP_CHECK_MIN_STATEMENT_MS)) throw new FilterQueryTimeoutError();
    return left;
  }

  async bound(executor: Pick<typeof db, 'execute'>): Promise<void> {
    const ms = Math.min(this.remainingMs(), FILTER_QUERY_TIMEOUT_MS);
    await executor.execute(sql`select set_config('statement_timeout', ${`${ms}ms`}, true)`);
  }
}

/** How a check reads groups: `load` sends each of its statements through `budget`. */
export interface GroupReads {
  load: (ids: string[]) => Promise<GatedGroup[]>;
  budget: GroupCheckBudget;
}

export type FleetFilterGroupVerdict =
  /** `reviewed`: a reviewed group, selecting its admitted devices; only a `fleetFilter` group may use it. */
  | { verdict: 'ok'; members: SQL; reviewed?: true }
  | { verdict: 'missing' | 'refused' };

/** Rules the engine cannot compile, or compiled in too many times. */
class UncompilableRules extends Error {}

/** The compiled members of `groupId` over the judged rows. Every part is parenthesised and correlates on `devices`. */
function compileMembers(orgId: string, groupId: string, judged: ReadonlyMap<string, JudgedGroup>, budget: GroupCheckBudget): SQL {
  let compiled = 0;

  const rowExists = (id: string, kind: SQL): SQL =>
    sql`EXISTS (SELECT 1 FROM ${deviceGroupMemberships} WHERE ${deviceGroupMemberships.deviceId} = ${devices.id} AND ${deviceGroupMemberships.groupId} = ${id} AND ${deviceGroupMemberships.orgId} = ${orgId} AND ${kind})`;

  const group = (id: string): SQL => {
    budget.remainingMs();
    const entry = judged.get(id);
    compiled += 1;
    // Paths that meet again and again compile one group in many times: bounded too.
    if (!entry || compiled > MAX_GATED_GROUPS) throw new UncompilableRules();
    if (entry.group.type === 'static') return rowExists(id, eq(deviceGroupMemberships.addedBy, 'manual'));
    const pinned = rowExists(id, eq(deviceGroupMemberships.isPinned, true));
    if (!entry.rules) return pinned;
    const rules = render(entry.rules);
    const within = entry.group.siteId ? sql`(${eq(devices.siteId, entry.group.siteId)} AND ${rules})` : rules;
    return sql`(${within} OR ${pinned})`;
  };

  const render = (node: RuleNode): SQL => {
    if (node.kind === 'group') return sql`(${sql.join(node.nodes.map(render), node.operator === 'AND' ? sql` AND ` : sql` OR `)})`;
    if (node.kind === 'condition') return sql`(${buildConditionSQL(node.condition, { machineSoftwareOnly: true })})`;
    const any = sql`(${sql.join(node.groupIds.map(group), sql` OR `)})`;
    // Not a member, whether the rules say no or (over a missing value) nothing.
    return node.negated ? sql`(${any} IS NOT TRUE)` : any;
  };

  return group(groupId);
}

/**
 * Judges the named groups of ONE org together (`judgeGroupGraph`, the judge
 * every execution target shares): each group read once whatever names it, the
 * walks advancing level by level, so `load` runs at most once per level
 * (`MAX_GATED_GROUPS`). `load` returns the groups the checked org holds among
 * `ids`; `missing`: the named group itself is not one of them.
 *
 * Throws `FilterQueryTimeoutError` when the budget is used up. There is then
 * no verdict for any of the groups: a caller refuses them all.
 */
export async function judgeFleetFilterGroups(
  orgId: string,
  namedGroupIds: Iterable<string>,
  { load, budget }: GroupReads,
): Promise<Map<string, FleetFilterGroupVerdict>> {
  const { verdicts: graph, judged } = await judgeGroupGraph(namedGroupIds, { load, onRow: () => budget.remainingMs() });
  const verdicts = new Map<string, FleetFilterGroupVerdict>();
  const reviewedRun = reviewedGroupsExecute();
  for (const [groupId, verdict] of graph) {
    if (verdict.allowed) verdicts.set(groupId, compileVerdict(orgId, groupId, judged, budget));
    // A reviewed group runs on its admitted devices, as the shared reader reads them.
    else if (verdict.reviewable && reviewedRun) verdicts.set(groupId, { verdict: 'ok', members: reviewedGroupMembersPredicate(groupId, orgId), reviewed: true });
    else verdicts.set(groupId, { verdict: verdict.reason === 'unavailable' && verdict.causeGroupId === groupId ? 'missing' : 'refused' });
  }
  return verdicts;
}

function compileVerdict(orgId: string, groupId: string, judged: ReadonlyMap<string, JudgedGroup>, budget: GroupCheckBudget): FleetFilterGroupVerdict {
  try {
    return { verdict: 'ok', members: compileMembers(orgId, groupId, judged, budget) };
  } catch (error) {
    if (error instanceof FilterQueryTimeoutError) throw error;
    // Compiling reads no database: whatever the engine throws here is a rule it cannot render.
    return { verdict: 'refused' };
  }
}

/** `judgeFleetFilterGroups` for one group. */
export async function judgeFleetFilterGroup(orgId: string, groupId: string, reads: GroupReads): Promise<FleetFilterGroupVerdict> {
  return (await judgeFleetFilterGroups(orgId, [groupId], reads)).get(groupId.toLowerCase()) ?? { verdict: 'refused' };
}

/**
 * The groups `orgId` holds among `ids`, as the gate judges them. Runs in the
 * caller's context, on a transaction of `withFilterStatementTimeout` (which
 * turns a cancelled statement, its own restore of the timeout included, into
 * `FilterQueryTimeoutError`).
 */
export async function loadGatedGroups(
  executor: Pick<typeof db, 'select' | 'selectDistinct' | 'execute'>,
  orgId: string,
  ids: string[],
  budget: GroupCheckBudget,
): Promise<GatedGroup[]> {
  await budget.bound(executor);
  const rows = await executor
    .select({
      id: deviceGroups.id,
      type: deviceGroups.type,
      siteId: deviceGroups.siteId,
      filterFieldsUsed: deviceGroups.filterFieldsUsed,
      filterConditions: deviceGroups.filterConditions,
    })
    .from(deviceGroups)
    .where(and(inArray(deviceGroups.id, ids), eq(deviceGroups.orgId, orgId)));
  const staticIds = rows.filter((r) => r.type === 'static').map((r) => r.id);
  if (staticIds.length === 0) return rows.map((r) => ({ ...r, hasRuleMembers: false }));
  const inStaticGroup = and(inArray(deviceGroupMemberships.groupId, staticIds), eq(deviceGroupMemberships.orgId, orgId));
  await budget.bound(executor);
  const ruleAdded = await executor
    .selectDistinct({ groupId: deviceGroupMemberships.groupId })
    .from(deviceGroupMemberships)
    .where(and(inStaticGroup, ne(deviceGroupMemberships.addedBy, 'manual')));
  // The log tells an add by hand from a member kept for another reason. A join,
  // so the log (no index on its group) is read once.
  await budget.bound(executor);
  const notByHand = await executor
    .selectDistinct({ groupId: deviceGroupMemberships.groupId })
    .from(deviceGroupMemberships)
    .innerJoin(groupMembershipLog, and(
      eq(groupMembershipLog.groupId, deviceGroupMemberships.groupId),
      eq(groupMembershipLog.deviceId, deviceGroupMemberships.deviceId),
      gte(groupMembershipLog.createdAt, deviceGroupMemberships.addedAt),
    ))
    .where(and(
      inStaticGroup,
      eq(deviceGroupMemberships.isPinned, false),
      inArray(groupMembershipLog.groupId, staticIds),
      eq(groupMembershipLog.orgId, orgId),
      eq(groupMembershipLog.reason, 'pinned'),
    ));
  const withRuleMembers = new Set([...ruleAdded, ...notByHand].map((r) => r.groupId));
  return rows.map((r) => ({ ...r, hasRuleMembers: withRuleMembers.has(r.id) }));
}
