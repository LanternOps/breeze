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

function valueText(value: unknown): string {
  if (typeof value === 'string') return quoted(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return 'nothing';
  if (Array.isArray(value)) return `[${value.map(valueText).join(', ')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if ('name' in record && 'version' in record) return `${valueText(record.name)} version ${valueText(record.version)}`;
    if ('from' in record && 'to' in record) return `${valueText(record.from)} and ${valueText(record.to)}`;
    if ('amount' in record && 'unit' in record) return `${valueText(record.amount)} ${valueText(record.unit)}`;
    return quoted(JSON.stringify(value));
  }
  return quoted(String(value));
}

function fieldLabel(field: string): string {
  if (field.startsWith('custom.')) return `custom field ${quoted(field.slice('custom.'.length))}`;
  return getFieldDefinition(field)?.label ?? `unknown field ${quoted(field)}`;
}

function conditionText(condition: FilterCondition): string {
  const words = OPERATOR_WORDS[condition.operator] ?? `(operator ${quoted(String(condition.operator))})`;
  const head = `${fieldLabel(condition.field)} ${words}`;
  return VALUELESS.has(condition.operator) ? head : `${head} ${valueText(condition.value)}`;
}

function nodeText(node: FilterConditionGroup | FilterCondition, nested: boolean): string {
  if (!('conditions' in node)) return conditionText(node);
  const text = node.conditions.map((child) => nodeText(child as FilterConditionGroup | FilterCondition, true)).join(` ${node.operator} `);
  return nested && node.conditions.length > 1 ? `(${text})` : text;
}

export interface GroupRuleText {
  /** The rule in words, in full. */
  text: string;
  /** The save path refuses this rule: the first reason, in full. */
  refusal: string | null;
}

/**
 * The rule in words. A value that is not a group of conditions is reported as
 * not well formed instead of being rendered. The definition checks run here
 * only to say that the save path will refuse the rule; they decide nothing.
 */
export function describeGroupRule(filter: unknown): GroupRuleText {
  const shape = parseGroupFilterShape(filter);
  if (!shape.ok) return { text: 'a rule that is not well formed', refusal: 'it is not a group of conditions' };
  const text = nodeText(shape.filter, false);
  // The enum value check needs the schema; the save path still runs it.
  const validation = validateFilterDefinition(shape.filter);
  const reason = validation.valid ? null : (validation.errors[0] ?? 'invalid rule');
  return { text, refusal: reason === null ? null : escapeInvisible(reason) };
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
 * and the group, never the rule. The headline is cut to fit a notification,
 * so the rule is in the impact text (`describeGroupSaveImpact`), which every
 * approval surface shows in full; the headline says so.
 */
export function describeGroupSaveHeadline(action: 'create' | 'update', input: Record<string, unknown>): string {
  const filter = input.filterConditions;
  if (action === 'create') {
    const type = input.type === 'dynamic' ? 'dynamic' : 'static';
    const head = `Create ${type} device group ${groupNameText(input.name)}`;
    if (type === 'static') return head;
    return filter === undefined || filter === null ? `${head} with no rule` : `${head} with the rule shown below`;
  }
  const parts = [`Update device group ${groupIdText(input.groupId)}`];
  if (present(input.name)) parts.push(`rename to ${groupNameText(input.name)}`);
  if (filter === undefined) parts.push('rule unchanged');
  else if (filter === null) parts.push('clear its rule');
  else parts.push('replace its rule with the rule shown below');
  return parts.join('; ');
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
