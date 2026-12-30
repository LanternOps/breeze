/**
 * A device group rule in words, for the people who approve an assistant's
 * group create or update. Shows grouping, readable field labels, operators and
 * values, in full: nothing is cut. Each condition is read through the value
 * allowlist (`deviceGroupRuleValues.ts`), which gives the words for the values
 * the filter engine reads as written and marks every other value as not
 * shown. Every text value is JSON-quoted, so a value cannot end its own quotes
 * and read as more rule, and control, format, line separator and paragraph
 * separator characters are shown as `\uXXXX` escapes, so what is shown is
 * what is stored. The assistant's input schema bounds the rule
 * (`aiToolSchemasFleet.ts`) and refuses one that is not renderable or whose
 * text is longer than `MAX_GROUP_RULE_TEXT`.
 */
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared/types/filters';
import { deviceFactGroupRefusal } from './deviceFacts/groupUse';
import { getFieldDefinition, validateFilterDefinition } from './filterFieldCatalog';
import { parseGroupFilterShape } from './deviceGroupFilterShape';
import { escapeInvisible, quoted, readCondition } from './deviceGroupRuleValues';

/** Longest rule text an approver is shown; a longer rule is refused before filing. */
export const MAX_GROUP_RULE_TEXT = 4000;

/**
 * Longest description text an approver is shown, quoted and with escapes; a
 * longer one is refused before filing. A description holds at most 1000
 * characters, so only escapes (six characters each) reach this bound.
 */
export const MAX_GROUP_DESCRIPTION_TEXT = 2000;

/** The description as the approver sees it: JSON-quoted, invisible characters escaped. */
export function groupDescriptionText(description: string): string {
  return quoted(description);
}

/** Operator words for a condition whose value is not shown. */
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
  matches: 'matches the regular expression',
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

function fieldLabel(field: string): string {
  if (field.startsWith('custom.')) return `custom field ${quoted(field.slice('custom.'.length))}`;
  return getFieldDefinition(field)?.label ?? `unknown field ${quoted(field)}`;
}

/** Shown where a value cannot be shown as the engine reads it; such a rule is not renderable. */
const UNSHOWN_VALUE = '(a value that cannot be shown)';

interface Unshown { problems: string[] }

function conditionText(condition: FilterCondition, unshown: Unshown): string {
  const field = String(condition.field);
  const operator = String(condition.operator);
  const hasValue = Object.prototype.hasOwnProperty.call(condition, 'value');
  const reading = readCondition(field, operator, condition.value, hasValue);
  if (reading.ok) return reading.text;
  unshown.problems.push(reading.problem);
  const words = OPERATOR_WORDS[operator] ?? `(operator ${quoted(operator)})`;
  return `${fieldLabel(field)} ${words} ${UNSHOWN_VALUE}`;
}

function nodeText(node: FilterConditionGroup | FilterCondition, nested: boolean, unshown: Unshown): string {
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
  /** The first condition whose value is not shown, and what it takes; null when the rule is renderable. */
  problem: string | null;
}

/**
 * The rule in words. A value that is not a group of conditions is reported as
 * not well formed instead of being rendered. The definition checks, and
 * whether groups can use a device fact, are read here only to say that the
 * save path will refuse the rule; they decide nothing.
 */
export function describeGroupRule(filter: unknown): GroupRuleText {
  const shape = parseGroupFilterShape(filter);
  if (!shape.ok) return { text: 'a rule that is not well formed', refusal: 'it is not a group of conditions', renderable: true, problem: null };
  const unshown: Unshown = { problems: [] };
  const text = nodeText(shape.filter, false, unshown);
  // The enum value check needs the schema; the save path still runs it.
  const validation = validateFilterDefinition(shape.filter, deviceFactGroupRefusal);
  const reason = validation.valid ? null : (validation.errors[0] ?? 'invalid rule');
  return {
    text,
    refusal: reason === null ? null : escapeInvisible(reason),
    renderable: unshown.problems.length === 0,
    problem: unshown.problems[0] ?? null,
  };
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
  const notice = filter === undefined ? '(rule unchanged)' : filter === null ? '(saves with no rule)' : '(see request for new rule)';
  const head = `Update device group ${groupIdText(input.groupId)} ${notice}`;
  return present(input.name) ? `${head}: rename to ${groupNameText(input.name)}` : head;
}

/**
 * An update that sends filterConditions (null or a rule) re-evaluates the
 * groups whose rules reference the saved group (`deviceGroupSave.ts`).
 */
const REFERENCING_GROUPS = 'Device groups whose rules refer to this group are evaluated again, so their members can change.';

/**
 * Approval impact text for the assistant's group create or update: the
 * group name, the whole rule and the description, nothing cut. The input
 * schema refuses a description whose shown text is longer than
 * `MAX_GROUP_DESCRIPTION_TEXT`. The text is built from the request alone, so
 * each sentence holds for every stored group the tool saves: an update
 * without a rule is refused for a dynamic group that has no rule, and any
 * filterConditions for a static group (`manage_groups` in `aiToolsFleet.ts`);
 * `filterConditions: null` reads the same whether or not the group had a
 * rule. The rule is the last thing in the membership sentence; the
 * description, when sent, follows it.
 */
export function describeGroupSaveImpact(action: 'create' | 'update', input: Record<string, unknown>): string {
  return `${describeGroupSaveMembership(action, input)}${reviewClause(action, input)}${descriptionClause(action, input.description)}`;
}

/** What a person approves when the assistant confirms that a save moves groups into review (#13824 A5). */
export const ENTER_REVIEW_TEXT = 'Jobs on this group will run on 0 devices until a person admits members';

/**
 * The groups an update's `confirmReviewChange` moves into review: the saved
 * group as "the group", then each group whose rule refers to it by quoted
 * id. The save refuses any review change it would make that the request does
 * not confirm at the group's current revision, so no group moves into review
 * unnamed. The input schema refuses a confirmation of leaving review.
 */
function reviewClause(action: 'create' | 'update', input: Record<string, unknown>): string {
  if (action !== 'update' || !Array.isArray(input.confirmReviewChange)) return '';
  const entering = (input.confirmReviewChange as Array<{ groupId?: unknown; direction?: unknown }>)
    .filter((change) => change.direction === 'enter' && present(change.groupId))
    .map((change) => change.groupId as string);
  const savedId = present(input.groupId) ? input.groupId.toLowerCase() : null;
  const saved = entering.some((id) => id.toLowerCase() === savedId);
  const others = [...new Set(entering.filter((id) => id.toLowerCase() !== savedId))];
  const parts: string[] = [];
  if (saved) parts.push(` This update moves the group into review. ${ENTER_REVIEW_TEXT}.`);
  if (others.length > 0) {
    const one = others.length === 1;
    parts.push(` It also moves ${others.length} device ${one ? 'group whose rule refers' : 'groups whose rules refer'} to this group into review `
      + `(${others.map((id) => quoted(id)).join(', ')}): jobs on ${one ? 'it' : 'them'} will run on 0 devices until a person admits members.`);
  }
  return parts.join('');
}

function descriptionClause(action: 'create' | 'update', description: unknown): string {
  if (typeof description === 'string') {
    const text = groupDescriptionText(description);
    return action === 'create' ? ` Its description is ${text}.` : ` Sets the description to ${text}.`;
  }
  return action === 'update' && description === null ? ' Clears the description.' : '';
}

function describeGroupSaveMembership(action: 'create' | 'update', input: Record<string, unknown>): string {
  const filter = input.filterConditions;
  if (action === 'create') {
    const name = groupNameText(input.name);
    if (input.type !== 'dynamic') return `Creates static device group ${name}; devices are added to it by hand.`;
    if (filter === undefined || filter === null) return `Creates dynamic device group ${name} with no rule, so it starts with no members.`;
    return `Creates dynamic device group ${name}. Its members are the devices that match this rule: ${ruleClause(filter)}.`;
  }
  const rename = present(input.name) ? `Renames the group to ${groupNameText(input.name)}. ` : '';
  if (filter === undefined) return `${rename}Updates the group; its rule is unchanged, so its members stay the same.`;
  if (filter === null) return `${rename}Saves the group with no rule; the devices a rule added leave the group, and pinned and hand-added devices stay. ${REFERENCING_GROUPS}`;
  return `${rename}Replaces the group rule. ${REFERENCING_GROUPS} Its members become the devices that match this rule, plus pinned devices: ${ruleClause(filter)}.`;
}
