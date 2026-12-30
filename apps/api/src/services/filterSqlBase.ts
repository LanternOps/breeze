/**
 * What the filter engine, the device facts and the device list projections
 * build conditions from. It imports none of them, so the engine can read the
 * facts and a fact can use these.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared/types/filters';

/**
 * A filter value the engine refuses to compile (#8773 sweep): today, a value
 * outside a pg enum column's set. Thrown instead of letting Postgres raise an
 * opaque 22P02 ("invalid input value for enum os_type") 500. validateFilter
 * reports the same condition up front, so the preview and group write routes
 * answer 400; this throw covers callers that evaluate without validating
 * (group membership turns it into GroupEvaluationError('engine_error')).
 */
export class FilterValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FilterValueError';
  }
}

/** `btrim` of the whitespace JS `String.prototype.trim()` removes, tabs and Unicode spaces included. */
export function jsTrimSql(expr: SQL<unknown>): SQL<unknown> {
  const trimChars = sql.raw("'\u0009\u000A\u000B\u000C\u000D\u0020\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF'");
  return sql`btrim(${expr}, ${trimChars})`;
}

const COUNT_OPERATORS: Record<string, string> = {
  equals: '=',
  notEquals: '<>',
  greaterThan: '>',
  greaterThanOrEquals: '>=',
  lessThan: '<',
  lessThanOrEquals: '<=',
};
const INT_MAX = 2 ** 31 - 1;

/** A condition on a count: the SQL operator and the number, or a refusal naming the field. */
export function countValue(field: string, operator: string, value: unknown): { symbol: string; n: number } {
  const symbol = COUNT_OPERATORS[operator];
  if (!symbol) throw new FilterValueError(`${field} does not take the ${operator} operator`);
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > INT_MAX) {
    throw new FilterValueError(`${field} ${operator} takes a whole number of 0 or more`);
  }
  return { symbol, n: value };
}

// ---------------------------------------------------------------------------
// Rules whose conditions share a read
// ---------------------------------------------------------------------------

export type RuleNode = FilterCondition | FilterConditionGroup;

/** A compiled condition and the joins it reads (none: it stands on `devices` alone). */
export interface CompiledRulePart {
  condition: SQL;
  reads: ReadonlySet<SQL>;
}

/** `condition` holds where the statement joins `reads`; `own` are the conditions beside it that need none. */
export type CompiledRule = CompiledRulePart & { own: SQL[] };

/** Compiles one condition; `path` leads to it from the rule. */
export type RuleLeafCompiler = (node: FilterCondition, path: Array<string | number>) => CompiledRulePart;

/** A nested group is told from a condition by its operator. */
export function isRuleGroup(node: RuleNode): node is FilterConditionGroup {
  return 'operator' in node && (node.operator === 'AND' || node.operator === 'OR');
}

export const allOf = (conditions: SQL[]): SQL => (conditions.length === 0 ? sql`TRUE` : sql.join(conditions, sql` AND `));

/**
 * A rule with its conditions apart: those ANDed at its top that stand on
 * `devices` alone, where an index can serve them, and the rest as one
 * condition with the joins it reads. An OR that holds a condition with a read
 * goes in whole. A rule without a read is all `condition`.
 */
export function compileRule(group: FilterConditionGroup, leaf: RuleLeafCompiler, path: Array<string | number> = []): CompiledRule {
  const conjuncts = compileConjuncts(group, leaf, path);
  const own = conjuncts.filter((part) => part.reads.size === 0).map((part) => part.condition);
  const sharing = conjuncts.filter((part) => part.reads.size > 0);
  if (sharing.length === 0) return { condition: allOf(own), reads: new Set(), own: [] };
  return { condition: allOf(sharing.map((part) => part.condition)), reads: new Set(sharing.flatMap((part) => [...part.reads])), own };
}

/**
 * A compiled rule as one condition on `devices`: each read is joined once
 * around every condition that tests it, so a device's values are read once
 * however many conditions there are.
 */
export function joinRuleReads({ condition, reads, own }: CompiledRule): SQL {
  if (reads.size === 0) return condition;
  return allOf([...own, sql`(SELECT ${condition} FROM (SELECT 1) filter_row ${sql.join([...reads], sql` `)})`]);
}

/** The conditions the group is an AND of: an AND inside an AND adds its own, an OR is one. */
function compileConjuncts(group: FilterConditionGroup, leaf: RuleLeafCompiler, path: Array<string | number>): CompiledRulePart[] {
  if (group.operator !== 'AND' || group.conditions.length === 0) return [compileRuleGroup(group, leaf, path)];
  return group.conditions.flatMap((child, index) => {
    const node = child as RuleNode;
    const childPath = [...path, 'conditions', index];
    return isRuleGroup(node) ? compileConjuncts(node, leaf, childPath) : [leaf(node, childPath)];
  });
}

/** An AND is its conditions joined, an OR is in parentheses, an empty group is TRUE. */
function compileRuleGroup(group: FilterConditionGroup, leaf: RuleLeafCompiler, path: Array<string | number>): CompiledRulePart {
  const parts = group.conditions.map((child, index) => {
    const node = child as RuleNode;
    const childPath = [...path, 'conditions', index];
    return isRuleGroup(node) ? compileRuleGroup(node, leaf, childPath) : leaf(node, childPath);
  });
  const conditions = parts.map((part) => part.condition);
  return {
    condition: group.operator === 'AND' || conditions.length === 0 ? allOf(conditions) : sql`(${sql.join(conditions, sql` OR `)})`,
    reads: new Set(parts.flatMap((part) => [...part.reads])),
  };
}
