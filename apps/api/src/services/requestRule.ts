/**
 * The one check for a rule a request carries in its body (#14387).
 *
 * A route checks the rule AS SENT, in full, and then stores or evaluates the
 * form this returns, never another: the shared request schema no longer
 * coerces any value, so what a route parsed is what was sent, and the only
 * change made here is by the column's kind, after the check:
 *
 * - A number column (whole or not) keeps numbers. A number sent as text is
 *   stored as the number it reads as, when a JSON number holds that number:
 *   any finite number for a number column, a whole number from
 *   -(2^53 - 1) to 2^53 - 1 for a whole-number column. Text no JSON number
 *   holds (NaN, Infinity, a whole number past that range) is refused, naming
 *   the field.
 * - A date column keeps dates: a date text is stored as sent; a Date (only an
 *   internal caller passes one) as its ISO text. An impossible date such as
 *   30 February is refused by the check, before anything reads it as a date.
 * - Every other value is stored as sent.
 *
 * A rule sent back unchanged against the one stored (`stored`, compared as
 * stored by `isUnchangedStoredRule`) is read as it was accepted and returned
 * as sent, so a rename does not rewrite or newly refuse an older rule.
 *
 * A device fact (#15690) is refused in a rule while groups cannot use it, and
 * accepted in a list's condition; `validateFilter` decides both.
 */
import {
  COLUMN_VALUE_PATTERNS,
  columnValueKind,
  validateFilter,
  type FilterCondition,
  type FilterConditionGroup,
} from './filterEngine';
import { ERROR_CODES, checkFilterBounds } from '@breeze/shared';
import { isFilterConditionGroup, isUnchangedStoredRule, parseGroupFilterShape } from './deviceGroupFilterShape';
import { hasAmbiguousRuleNode } from './deviceGroupTargetJudge';

export type RequestConditionCheck =
  | { ok: true; condition: FilterCondition }
  | { ok: false; errors: string[] };

export type RequestRuleCheck =
  | { ok: true; filter: FilterConditionGroup; unchanged: boolean }
  /** `code`: `FILTER_TOO_LARGE` when an inline target is over the filter limits. */
  | { ok: false; errors: string[]; code?: string };

export interface RequestRuleOptions {
  /** The rule stored where this one is going, when the request replaces one. */
  stored?: unknown;
}

const LARGEST_EXACT_WHOLE = BigInt(Number.MAX_SAFE_INTEGER);

type Stored = { ok: true; value: unknown } | { ok: false; error: string };

function wholeNumberFromText(text: string): bigint {
  const trimmed = text.trim().replace(/_/g, '');
  const negative = trimmed.startsWith('-');
  const digits = trimmed.replace(/^[+-]/, '');
  return BigInt(digits) * (negative ? -1n : 1n);
}

function shown(value: unknown): string {
  return JSON.stringify(value);
}

/** One column value in the kind its column reads; the check has already read it. */
function storedValue(field: string, operator: string, kind: ReturnType<typeof columnValueKind>, value: unknown): Stored {
  if (value instanceof Date) return { ok: true, value: value.toISOString() };
  if (typeof value !== 'string') return { ok: true, value };
  if (kind === 'wholeNumber' && COLUMN_VALUE_PATTERNS.WHOLE_NUMBER_TEXT!.test(value)) {
    const n = wholeNumberFromText(value);
    if (n > LARGEST_EXACT_WHOLE || n < -LARGEST_EXACT_WHOLE) {
      return {
        ok: false,
        error: `${field} ${operator} takes a whole number from ${-LARGEST_EXACT_WHOLE} to ${LARGEST_EXACT_WHOLE} in a saved or previewed rule; ${shown(value)} is not one`,
      };
    }
    return { ok: true, value: Number(n) };
  }
  if (kind === 'number' && COLUMN_VALUE_PATTERNS.NUMBER_TEXT!.test(value)) {
    const n = Number(value.trim());
    if (!Number.isFinite(n)) {
      return { ok: false, error: `${field} ${operator} takes a finite number; ${shown(value)} is not one` };
    }
    return { ok: true, value: n };
  }
  return { ok: true, value };
}

function storedCondition(condition: FilterCondition, errors: string[]): FilterCondition {
  const kind = columnValueKind(condition.field);
  const { field, operator, value } = condition;
  const one = (v: unknown): unknown => {
    const stored = storedValue(field, operator, kind, v);
    if (stored.ok) return stored.value;
    errors.push(stored.error);
    return v;
  };
  switch (operator) {
    case 'equals': case 'notEquals':
    case 'greaterThan': case 'greaterThanOrEquals': case 'lessThan': case 'lessThanOrEquals':
    case 'before': case 'after':
      return Array.isArray(value) || value === null || value === undefined || (typeof value === 'object' && !(value instanceof Date))
        ? condition
        : { ...condition, value: one(value) as FilterCondition['value'] };
    case 'in': case 'notIn':
      return Array.isArray(value) ? { ...condition, value: (value as unknown[]).map(one) as FilterCondition['value'] } : condition;
    case 'between':
      if (value && typeof value === 'object' && !Array.isArray(value) && 'from' in value && 'to' in value) {
        return { ...condition, value: { from: one(value.from), to: one(value.to) } as FilterCondition['value'] };
      }
      return condition;
    default:
      return condition;
  }
}

function storedGroup(group: FilterConditionGroup, errors: string[]): FilterConditionGroup {
  return {
    operator: group.operator,
    conditions: group.conditions.map((node) => ('conditions' in node
      ? storedGroup(node, errors)
      : storedCondition(node, errors))),
  };
}

/** Operators that read no value: only these may hold `value: null`, as the shared schema reads it. */
const VALUELESS_OPERATORS: ReadonlySet<string> = new Set(['isNull', 'isNotNull', 'isEmpty', 'isNotEmpty']);

function nullValueErrors(group: FilterConditionGroup, errors: string[]): string[] {
  for (const node of group.conditions) {
    if ('conditions' in node) nullValueErrors(node, errors);
    else if (node.value === null && !VALUELESS_OPERATORS.has(node.operator)) errors.push(`${node.field} ${node.operator} takes a value`);
  }
  return errors;
}

/**
 * Checks a rule from a request body as sent, in full, and returns the form to
 * store or evaluate (see the file comment). With `stored`, a rule sent back
 * unchanged is read as it was accepted and returned as sent.
 */
export function checkRequestRule(sent: FilterConditionGroup, options: RequestRuleOptions = {}): RequestRuleCheck {
  if ('stored' in options && isUnchangedStoredRule(sent, options.stored)) {
    const read = validateFilter(sent, { storedRule: true });
    return read.valid ? { ok: true, filter: sent, unchanged: true } : { ok: false, errors: read.errors };
  }
  const nulls = nullValueErrors(sent, []);
  if (nulls.length > 0) return { ok: false, errors: nulls };
  const checked = validateFilter(sent);
  if (!checked.valid) return { ok: false, errors: checked.errors };
  const errors: string[] = [];
  const filter = storedGroup(sent, errors);
  if (errors.length > 0) return { ok: false, errors };
  // The form returned is checked as well, so what is stored or evaluated is
  // always a rule that passed the full check.
  const again = validateFilter(filter);
  return again.valid ? { ok: true, filter, unchanged: false } : { ok: false, errors: again.errors };
}

/**
 * `checkRequestRule` for one condition, for the device list, which checks
 * each condition on its own (its projections check their own fields).
 */
export function checkRequestCondition(sent: FilterCondition): RequestConditionCheck {
  if (sent.value === null && !VALUELESS_OPERATORS.has(sent.operator)) {
    return { ok: false, errors: [`${sent.field} ${sent.operator} takes a value`] };
  }
  const checked = validateFilter(sent, { listCondition: true });
  if (!checked.valid) return { ok: false, errors: checked.errors };
  const errors: string[] = [];
  const condition = storedCondition(sent, errors);
  if (errors.length > 0) return { ok: false, errors };
  const again = validateFilter(condition, { listCondition: true });
  return again.valid ? { ok: true, condition } : { ok: false, errors: again.errors };
}

/**
 * `checkRequestRule` for a rule sent as an inline target (a deployment, a
 * software deployment, an automation), whose request body is not shaped: the
 * filter limits first, without recursion (`FILTER_TOO_LARGE`), then the group
 * shape (every node an object, every condition a field and an operator, as
 * text), then no node that is both a condition and a group, which the target
 * resolver could never read; only then the full check. Any failure is a
 * refusal, never a throw. With `stored`, a target sent back unchanged is read
 * as it was accepted and stored as sent.
 */
export function checkRequestTargetFilter(sent: unknown, options: RequestRuleOptions = {}): RequestRuleCheck {
  const bounds = checkFilterBounds(sent);
  if (bounds) return { ok: false, errors: [bounds.message], code: ERROR_CODES.FILTER_TOO_LARGE };
  if (!isFilterConditionGroup(sent) || !parseGroupFilterShape(sent).ok) {
    return { ok: false, errors: ['A filter target takes a group of conditions, each with a field and an operator'] };
  }
  if (hasAmbiguousRuleNode(sent)) {
    return { ok: false, errors: ['A filter target has a rule that is both a condition and a group of conditions'] };
  }
  return checkRequestRule(sent, options);
}

/** A filter target whose rule the full check refuses (#14387). */
export class InvalidTargetFilterError extends Error {
  readonly details: string[];
  readonly code: string | undefined;
  constructor(details: string[], code?: string) {
    super(details[0] ?? 'Invalid filter conditions');
    this.name = 'InvalidTargetFilterError';
    this.details = details;
    this.code = code;
  }
  get body(): { error: string; details: string[]; code?: string } {
    return { error: 'Invalid filter conditions', details: this.details, ...(this.code ? { code: this.code } : {}) };
  }
}

/**
 * A target config with its filter checked as sent and in the form to store
 * (`checkRequestTargetFilter`), when it targets by filter: a deployment's
 * target config or an automation's conditions. A config of another type is
 * stored as sent: its filter, if any, is never read. With `stored` (the
 * config stored where this one is going), a filter target sent back
 * unchanged against a stored filter target is stored as sent. Throws
 * `InvalidTargetFilterError`.
 */
export function checkedTargetConfig<T>(targetConfig: T, options: { stored?: unknown } = {}): T {
  const config = targetConfig as { type?: unknown; filter?: unknown } | null | undefined;
  if (!config || typeof config !== 'object' || config.type !== 'filter' || config.filter === undefined || config.filter === null) {
    return targetConfig;
  }
  const stored = options.stored as { type?: unknown; filter?: unknown } | null | undefined;
  const allowance: RequestRuleOptions = stored && typeof stored === 'object' && stored.type === 'filter' && stored.filter
    ? { stored: stored.filter }
    : {};
  const checked = checkRequestTargetFilter(config.filter, allowance);
  if (!checked.ok) throw new InvalidTargetFilterError(checked.errors, checked.code);
  // Unchanged: the config as sent, the very object.
  return checked.unchanged ? targetConfig : { ...config, filter: checked.filter } as T;
}
