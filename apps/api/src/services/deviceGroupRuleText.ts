/**
 * A device group rule in words, for the people who approve an assistant's
 * group create or update. Shows grouping, readable field labels, operators and
 * values. Every value is JSON-quoted, so a value cannot end its own quotes and
 * read as more rule. The text is bounded; a longer rule is cut and says how
 * many conditions it has in all.
 */
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared/types/filters';
import { getFieldDefinition, validateFilterDefinition } from './filterFieldCatalog';
import { parseGroupFilterShape } from './deviceGroupFilterShape';

const MAX_RULE_TEXT = 480;
const MAX_VALUE_TEXT = 60;
const MAX_LIST_ITEMS = 8;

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

function quoted(text: string): string {
  return JSON.stringify(text.length > MAX_VALUE_TEXT ? `${text.slice(0, MAX_VALUE_TEXT)}…` : text);
}

function valueText(value: unknown): string {
  if (typeof value === 'string') return quoted(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return 'nothing';
  if (Array.isArray(value)) {
    const shown = value.slice(0, MAX_LIST_ITEMS).map(valueText);
    const more = value.length - shown.length;
    return `[${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}]`;
  }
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

function countConditions(node: FilterConditionGroup | FilterCondition): number {
  return 'conditions' in node
    ? node.conditions.reduce((sum, child) => sum + countConditions(child as FilterConditionGroup | FilterCondition), 0)
    : 1;
}

export interface GroupRuleText {
  /** The rule in words, bounded. */
  text: string;
  /** The save path refuses this rule; the first reason, bounded. */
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
  const full = nodeText(shape.filter, false);
  const count = countConditions(shape.filter);
  const text = full.length <= MAX_RULE_TEXT
    ? full
    : `${full.slice(0, MAX_RULE_TEXT)}… (${count} conditions in all; the rest are in the arguments)`;
  // The enum value check needs the schema; the save path still runs it.
  const validation = validateFilterDefinition(shape.filter);
  const reason = validation.valid ? null : (validation.errors[0] ?? 'invalid rule');
  return { text, refusal: reason ? (reason.length > 120 ? `${reason.slice(0, 120)}…` : reason) : null };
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
  return rule.refusal ? `${rule.text} (will be refused: ${rule.refusal})` : rule.text;
}

/**
 * Approval headline for the assistant's group create or update: what is
 * saved, with the rule in words. A rename-only update says the rule is
 * unchanged, so an approver never has to infer it.
 */
export function describeGroupSaveHeadline(action: 'create' | 'update', input: Record<string, unknown>): string {
  if (action === 'create') {
    const type = input.type === 'dynamic' ? 'dynamic' : 'static';
    const head = `Create ${type} device group ${groupNameText(input.name)}`;
    const filter = input.filterConditions;
    if (filter === undefined || filter === null) return type === 'dynamic' ? `${head} with no rule` : head;
    return type === 'dynamic'
      ? `${head} with rule: ${ruleClause(filter)}`
      : `${head}, storing a rule not in effect while static: ${ruleClause(filter)}`;
  }
  const parts = [`Update device group ${groupIdText(input.groupId)}`];
  if (present(input.name)) parts.push(`rename to ${groupNameText(input.name)}`);
  if (input.filterConditions === undefined) parts.push('rule unchanged');
  else if (input.filterConditions === null) parts.push('clear its rule (pinned devices stay)');
  else parts.push(`set rule: ${ruleClause(input.filterConditions)}`);
  return parts.join('; ');
}

/** Approval impact line for the assistant's group create or update. */
export function describeGroupSaveImpact(action: 'create' | 'update', input: Record<string, unknown>): string {
  const filter = input.filterConditions;
  if (action === 'create') {
    if (input.type !== 'dynamic') return 'Creates a static device group; devices are added to it by hand.';
    if (filter === undefined || filter === null) return 'Creates a dynamic device group with no rule, so it starts with no members.';
    return `Creates a dynamic device group whose members are the devices that match: ${ruleClause(filter)}.`;
  }
  if (filter === undefined) return 'Updates the group; its rule is unchanged, so its members stay the same.';
  if (filter === null) return 'Clears the group rule; only pinned devices stay members.';
  return `Replaces the group rule; a dynamic group's members become the devices that match: ${ruleClause(filter)}.`;
}
