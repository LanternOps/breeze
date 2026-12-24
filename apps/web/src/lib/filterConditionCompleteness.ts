/**
 * Whether a FilterBuilder condition is complete for its operator: one
 * definition shared by the device list (which leaves incomplete conditions out
 * of its query, #14308) and the editors that save a rule (which refuse one,
 * #14356).
 */
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { NO_VALUE_OPERATORS } from '@/components/devices/filterMigration';
import { heldDateTimeInstant } from '@/lib/filterDateTime';
import { fieldBaseKey } from '@/components/filters/fieldBaseKey';

const isBlank = (v: unknown): boolean =>
  v === null || v === undefined || (typeof v === 'string' && v.trim() === '') ||
  (typeof v === 'number' && Number.isNaN(v));

/** The yes/no fields the server reads by polarity (`POLARITY_FIELDS`, services/deviceListQuery/filter.ts). */
export const POLARITY_FIELDS: ReadonlySet<string> = new Set([
  'patches.pending', 'alerts.critical', 'system.rebootRequired', 'networkIsolation.active', 'logShippingFailing', 'hasBrokenInstall',
]);

/**
 * Whether a list says anything, as `buildConditionSQL` and `applyOperator`
 * (services/filterEngine.ts) read it. A list of blanks never does. Beside
 * other items a blank one narrows the match, is dropped (`groupId`) or is
 * refused, except where:
 * - the condition is "any of these": the blank adds the rows whose value is empty;
 * - the server negates what the blank narrowed: `notContains` reads the list as
 *   one text ("web,"), and a missing-software condition negates a text match or
 *   "all of them", so both match more than the other items say;
 * - a yes/no field reads a list of several as yes, the opposite of its "no".
 * Those wait.
 */
function listIsComplete(c: FilterCondition, items: readonly unknown[]): boolean {
  if (items.every(isBlank)) return false;
  if (!items.some(isBlank)) return true;
  if (c.field === 'groupId') return true;
  if (POLARITY_FIELDS.has(c.field)) return !items.some((v) => v === false || v === 'no' || v === 'false');
  // The missing-software condition is the negation: what narrows elsewhere widens here.
  if (c.field === 'software.notInstalled') return !['contains', 'equals', 'hasAll'].includes(c.operator);
  return !['in', 'hasAny', 'notContains'].includes(c.operator);
}

// Readable as the value input reads it (2026-02-30 is not March 2nd).
const isReadableDate = (v: unknown): boolean => heldDateTimeInstant(v) !== null;

const isNumber = (v: unknown): boolean =>
  (typeof v === 'number' && Number.isFinite(v)) ||
  (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));

/**
 * The yes/no texts the server reads on a yes/no field, besides true and false:
 * `buildConditionSQL` (services/filterEngine.ts) reads 'no' and 'false' as the
 * negative, and the quick chips store 'yes' (QuickAddChips.tsx).
 */
const YES_NO_TEXTS: readonly string[] = ['yes', 'no', 'true', 'false'];

const isDateField = (field: FilterFieldDefinition | undefined): boolean =>
  field?.type === 'date' || field?.type === 'datetime';

/**
 * Whether a condition says anything yet. A value-less operator always does; a
 * blank text, a list with nothing but blanks (`listIsComplete`), a software condition without a name or a range
 * with a blank end does not. Numbers and booleans, 0 and false included, are
 * values.
 *
 * With the condition's field definition, the value must also suit the field
 * and operator: a number field needs a number, a yes/no field true, false or
 * one of the yes/no texts, a date or date-time field a readable date, a range
 * both ends and a duration an amount and a unit. Without one (the device list's query), only the shape of
 * the value is read, so the list keeps sending a value of another type than the field's.
 */
export function conditionIsComplete(c: FilterCondition, field?: FilterFieldDefinition): boolean {
  if (NO_VALUE_OPERATORS.includes(c.operator)) return true;
  const v = c.value as unknown;
  if (Array.isArray(v)) return listIsComplete(c, v);
  if (field) {
    if (c.operator === 'between') {
      const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
      const end = isDateField(field) ? isReadableDate : isNumber;
      return end(o.from) && end(o.to);
    }
    if (c.operator === 'withinLast' || c.operator === 'notWithinLast') {
      const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
      return isNumber(o.amount) && typeof o.unit === 'string' && o.unit.trim() !== '';
    }
    if (fieldBaseKey(field) !== 'software.version') {
      if (field.type === 'number') return isNumber(v);
      if (field.type === 'boolean') return v === true || v === false || YES_NO_TEXTS.includes(v as string);
      if (isDateField(field)) return isReadableDate(v);
    }
  }
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    const o = v as Record<string, unknown>;
    if ('name' in o) return !isBlank(o.name);
    return ['from', 'to', 'amount', 'unit'].every((k) => !(k in o) || !isBlank(o[k]));
  }
  return !isBlank(v);
}

/**
 * The group without its unfinished conditions (a half-built row of the
 * Advanced builder); null when nothing is left, so the list keeps asking the
 * question it last asked instead of an empty or invalid one (#14308).
 */
export function withoutIncompleteConditions(group: FilterConditionGroup): FilterConditionGroup | null {
  const conditions: FilterConditionGroup['conditions'] = [];
  for (const c of group.conditions) {
    if ('conditions' in c) {
      const inner = withoutIncompleteConditions(c);
      if (inner) conditions.push(inner);
    } else if (conditionIsComplete(c)) conditions.push(c);
  }
  return conditions.length > 0 ? { ...group, conditions } : null;
}

/** What stops a rule from being saved: an incomplete condition, or a nested group with nothing in it. */
export type IncompleteRuleEntry =
  | { kind: 'condition'; condition: FilterCondition; field: FilterFieldDefinition | undefined }
  | { kind: 'emptyGroup' };

/**
 * The first entry of a rule, in the order the builder shows it and at any
 * nesting level, that keeps it from being saved; null when every condition is
 * complete. The top-level group being empty is the caller's own question.
 *
 * `countsAsComplete` lets a caller whose rule is filled in later (a flow
 * document, whose templates the run renders, #14360) pass a condition the
 * rule here cannot read yet; it never refuses one.
 */
export function firstIncompleteRuleEntry(
  group: FilterConditionGroup,
  fields: readonly FilterFieldDefinition[],
  options: { countsAsComplete?: (condition: FilterCondition) => boolean } = {},
): IncompleteRuleEntry | null {
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const walk = (g: FilterConditionGroup): IncompleteRuleEntry | null => {
    for (const c of g.conditions) {
      if ('conditions' in c) {
        if (c.conditions.length === 0) return { kind: 'emptyGroup' };
        const inner = walk(c);
        if (inner) return inner;
      } else {
        const field = byKey.get(c.field);
        if (options.countsAsComplete?.(c)) continue;
        if (!conditionIsComplete(c, field)) return { kind: 'condition', condition: c, field };
      }
    }
    return null;
  };
  return walk(group);
}
