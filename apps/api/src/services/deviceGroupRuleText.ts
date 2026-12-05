/**
 * A device group rule in words, for the people who approve an assistant's
 * group create or update. Shows grouping, readable field labels, operators and
 * values, in full: nothing is cut. Every value is JSON-quoted, so a value
 * cannot end its own quotes and read as more rule, and control, format, line
 * separator and paragraph separator characters are shown as `\uXXXX`
 * escapes, so what is shown is what is stored. The assistant's input schema
 * bounds the rule (`aiToolSchemasFleet.ts`) and refuses one whose text is
 * longer than `MAX_GROUP_RULE_TEXT`.
 */
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared/types/filters';
import { softwareVersionValueSchema } from '@breeze/shared/validators';
import { getFieldDefinition, validateFilterDefinition } from './filterFieldCatalog';
import { parseGroupFilterShape } from './deviceGroupFilterShape';

/** Longest rule text an approver is shown; a longer rule is refused before filing. */
export const MAX_GROUP_RULE_TEXT = 4000;

/** Control (Cc), format (Cf), line (Zl) and paragraph (Zp) separators: invisible, or they break a line. */
const INVISIBLE_OR_BREAK = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

function escapeInvisible(text: string): string {
  return text.replace(INVISIBLE_OR_BREAK, (char) => {
    const code = char.codePointAt(0)!;
    const hex = code.toString(16).toUpperCase();
    return code > 0xffff ? `\\u{${hex}}` : `\\u${hex.padStart(4, '0')}`;
  });
}

const OPERATOR_WORDS: Readonly<Record<string, string>> = {
  equals: 'is',
  notEquals: 'is not',
  greaterThan: 'is greater than',
  greaterThanOrEquals: 'is at least',
  lessThan: 'is less than',
  lessThanOrEquals: 'is at most',
  below: 'is below version',
  atLeast: 'is at least version',
  contains: 'contains',
  notContains: 'does not contain',
  startsWith: 'starts with',
  endsWith: 'ends with',
  matches: 'matches pattern',
  in: 'is one of',
  notIn: 'is not one of',
  hasAny: 'has any of',
  hasAll: 'has all of',
  isEmpty: 'is empty',
  isNotEmpty: 'is not empty',
  isNull: 'is not set',
  isNotNull: 'is set',
  before: 'is before',
  after: 'is after',
  between: 'is between',
  withinLast: 'is within the last',
  notWithinLast: 'is not within the last',
};

const VALUELESS = new Set(['isEmpty', 'isNotEmpty', 'isNull', 'isNotNull']);

/** JSON-quoted, with the characters `escapeInvisible` names shown as escapes. */
function quoted(text: string): string {
  return escapeInvisible(JSON.stringify(text));
}

/**
 * The keys of an object value the filter engine reads by operator, on any
 * field the engine compares with `applyOperator` (`filterEngine.ts`). No other
 * operator reads an object value there.
 */
export const OPERATOR_OBJECT_VALUE_KEYS: Readonly<Record<string, readonly string[]>> = {
  between: ['from', 'to'],
  withinLast: ['amount', 'unit'],
  notWithinLast: ['amount', 'unit'],
};

/**
 * Fields the engine compares with their own code, reading an object value for
 * every operator the field takes: a software version is the shared software
 * version value, `{ name, version }`.
 */
export const FIELD_OBJECT_VALUE_KEYS: Readonly<Record<string, readonly string[]>> = {
  'software.version': ['name', 'version'],
};

/**
 * A software version the engine compares in full: numbers separated by dots,
 * with an optional leading `v` that it drops (`normalizeSoftwareVersion` and
 * `softwareVersionKeySql` compare only this leading part of a version).
 */
export const FULLY_COMPARED_SOFTWARE_VERSION = /^[vV]?(\d+(?:\.\d+)*)$/;

/** The version as the engine compares it, or null when it would compare only part of it. */
export function comparedSoftwareVersion(version: string): string | null {
  return FULLY_COMPARED_SOFTWARE_VERSION.exec(version)?.[1] ?? null;
}

/** The keys the engine reads from this condition's object value, or null when it reads none. */
export function objectValueKeys(field: string, operator: string): readonly string[] | null {
  const byField = FIELD_OBJECT_VALUE_KEYS[field];
  if (byField) return getFieldDefinition(field)?.operators.includes(operator as never) ? byField : null;
  return OPERATOR_OBJECT_VALUE_KEYS[operator] ?? null;
}

/** A scalar in words, or null for anything else. */
function scalarText(value: unknown): string | null {
  if (typeof value === 'string') return quoted(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

/** An object value in words, from exactly the keys the engine reads, as it reads them. */
function objectValueText(field: string, operator: string, record: Record<string, unknown>): string | null {
  const keys = objectValueKeys(field, operator);
  if (!keys) return null;
  const parts: Record<string, string> = {};
  for (const key of keys) {
    const part = Object.prototype.hasOwnProperty.call(record, key) ? scalarText(record[key]) : null;
    if (part === null) return null;
    parts[key] = part;
  }
  if (FIELD_OBJECT_VALUE_KEYS[field]) {
    // The engine reads the software version value through this schema, which trims both.
    const parsed = softwareVersionValueSchema.safeParse(record);
    const version = parsed.success ? comparedSoftwareVersion(parsed.data.version) : null;
    if (!parsed.success || version === null) return null;
    return `${quoted(parsed.data.name)} version ${quoted(version)}`;
  }
  return operator === 'between' ? `${parts.from} and ${parts.to}` : `${parts.amount} ${parts.unit}`;
}

/**
 * The value in words, or null when it cannot be shown as the engine reads it:
 * an object value where the engine reads none, an object value missing a key
 * the engine reads, or a nested object or list.
 */
function valueText(field: string, operator: string, value: unknown): string | null {
  if (value === null || value === undefined) return 'nothing';
  if (Array.isArray(value)) {
    const items = value.map(scalarText);
    return items.every((item): item is string => item !== null) ? `[${items.join(', ')}]` : null;
  }
  if (typeof value === 'object') return objectValueText(field, operator, value as Record<string, unknown>);
  return scalarText(value) ?? quoted(String(value));
}

function fieldLabel(field: string): string {
  if (field.startsWith('custom.')) return `custom field ${quoted(field.slice('custom.'.length))}`;
  return getFieldDefinition(field)?.label ?? `unknown field ${quoted(field)}`;
}

/** Shown where a value cannot be shown as the engine reads it; such a rule is not renderable. */
const UNSHOWN_VALUE = '(a value that cannot be shown)';

function conditionText(condition: FilterCondition, unshown: { count: number }): string {
  const words = OPERATOR_WORDS[condition.operator] ?? `(operator ${quoted(String(condition.operator))})`;
  const head = `${fieldLabel(condition.field)} ${words}`;
  if (VALUELESS.has(condition.operator)) return head;
  const value = valueText(String(condition.field), String(condition.operator), condition.value);
  if (value === null) unshown.count += 1;
  return `${head} ${value ?? UNSHOWN_VALUE}`;
}

function nodeText(node: FilterConditionGroup | FilterCondition, nested: boolean, unshown: { count: number }): string {
  if (!('conditions' in node)) return conditionText(node, unshown);
  const text = node.conditions.map((child) => nodeText(child as FilterConditionGroup | FilterCondition, true, unshown)).join(` ${node.operator} `);
  return nested && node.conditions.length > 1 ? `(${text})` : text;
}

export interface GroupRuleText {
  /** The rule in words, in full. */
  text: string;
  /** The save path refuses this rule: the first reason, in full. */
  refusal: string | null;
  /**
   * Every value is shown as the filter engine reads it. A rule that is not
   * renderable is refused before an approval is filed.
   */
  renderable: boolean;
}

/**
 * The rule in words. A value that is not a group of conditions is reported as
 * not well formed instead of being rendered. The definition checks run here
 * only to say that the save path will refuse the rule; they decide nothing.
 */
export function describeGroupRule(filter: unknown): GroupRuleText {
  const shape = parseGroupFilterShape(filter);
  if (!shape.ok) return { text: 'a rule that is not well formed', refusal: 'it is not a group of conditions', renderable: true };
  const unshown = { count: 0 };
  const text = nodeText(shape.filter, false, unshown);
  // The enum value check needs the schema; the save path still runs it.
  const validation = validateFilterDefinition(shape.filter);
  const reason = validation.valid ? null : (validation.errors[0] ?? 'invalid rule');
  return { text, refusal: reason === null ? null : escapeInvisible(reason), renderable: unshown.count === 0 };
}

function present(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function groupNameText(value: unknown): string {
  return present(value) ? quoted(value) : '(unnamed)';
}

function groupIdText(value: unknown): string {
  return present(value) ? `${value.slice(0, 8)}...` : '(unspecified)';
}

function ruleClause(filter: unknown): string {
  const rule = describeGroupRule(filter);
  return rule.refusal ? `${rule.text} (the save refuses this rule: ${rule.refusal})` : rule.text;
}

/**
 * Approval headline for the assistant's group create or update: the action
 * and the group, never the rule. Some surfaces show only the headline and cut
 * it (a push notification keeps 60 characters, the stored label 140), so the
 * notice of where the rule is comes before the group name: a cut removes the
 * end of the name, never the notice. The rule itself is in the impact text
 * (`describeGroupSaveImpact`).
 */
export function describeGroupSaveHeadline(action: 'create' | 'update', input: Record<string, unknown>): string {
  const filter = input.filterConditions;
  if (action === 'create') {
    const name = groupNameText(input.name);
    if (input.type !== 'dynamic') return `Create static device group: ${name}`;
    const notice = filter === undefined || filter === null ? '(no rule)' : '(see request for rule)';
    return `Create dynamic device group ${notice}: ${name}`;
  }
  const notice = filter === undefined ? '(rule unchanged)' : filter === null ? '(clears its rule)' : '(see request for new rule)';
  const head = `Update device group ${groupIdText(input.groupId)} ${notice}`;
  return present(input.name) ? `${head}: rename to ${groupNameText(input.name)}` : head;
}

/**
 * Approval impact text for the assistant's group create or update: the
 * group name and the whole rule, nothing cut.
 */
export function describeGroupSaveImpact(action: 'create' | 'update', input: Record<string, unknown>): string {
  const filter = input.filterConditions;
  if (action === 'create') {
    const name = groupNameText(input.name);
    if (input.type !== 'dynamic') return `Creates static device group ${name}; devices are added to it by hand.`;
    if (filter === undefined || filter === null) return `Creates dynamic device group ${name} with no rule, so it starts with no members.`;
    return `Creates dynamic device group ${name}. Its members are the devices that match this rule: ${ruleClause(filter)}.`;
  }
  const rename = present(input.name) ? `Renames the group to ${groupNameText(input.name)}. ` : '';
  if (filter === undefined) return `${rename}Updates the group; its rule is unchanged, so its members stay the same.`;
  if (filter === null) return `${rename}Clears the group rule; the devices the rule added leave the group, and pinned and hand-added devices stay.`;
  return `${rename}Replaces the group rule. Its members become the devices that match this rule, plus pinned devices: ${ruleClause(filter)}.`;
}
