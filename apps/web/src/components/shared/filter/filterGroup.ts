// What the filter bar does to a filter group. Every change keeps what the
// group means: an OR group stays OR when a chip is edited or removed, and a
// condition added to one narrows it instead of joining it.
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { conditionIsComplete } from '../../../lib/filterConditionCompleteness';
import type { FilterSupport, FilterSupports, QuickFilter } from './types';

type Entry = FilterCondition | FilterConditionGroup;

/**
 * Whether a row has at most one value for the field with this key. Two choices on such a field are
 * one choice; on any other field (a device's groups) each choice is a condition of its own.
 */
export type HoldsOne = (field: string) => boolean;

export const isGroup = (entry: Entry): entry is FilterConditionGroup => 'conditions' in entry;

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const written = (a: FilterCondition, b: FilterCondition): boolean =>
  a.field === b.field && a.operator === b.operator && sameValue(a.value, b.value);
/** "Is any of" with one value is "is" with that value. */
const single = (c: FilterCondition): FilterCondition =>
  c.operator === 'in' && Array.isArray(c.value) && c.value.length === 1 ? ({ ...c, operator: 'equals', value: c.value[0] } as FilterCondition) : c;
/** Whether two conditions leave the same rows. */
const sameCondition = (a: FilterCondition, b: FilterCondition): boolean => written(single(a), single(b));

/** Whether any one of several entries is enough. One entry alone reads the same either way. */
export const isAnyOf = (group: FilterConditionGroup | null): boolean =>
  group !== null && group.operator === 'OR' && group.conditions.length > 1;

const orNull = (operator: 'AND' | 'OR', conditions: Entry[]): FilterConditionGroup | null =>
  conditions.length === 0 ? null : { operator, conditions };

/** The entries a further condition is ANDed with. An OR of several stays whole, as one entry. */
function andEntries(group: FilterConditionGroup | null): Entry[] {
  if (!group) return [];
  return isAnyOf(group) ? [group] : group.conditions;
}

const isChoiceOf = (entry: Entry, field: string): entry is FilterCondition =>
  !isGroup(entry) && entry.field === field && (entry.operator === 'equals' || entry.operator === 'in');

/** The values chosen for `field` with `equals` or `in` that every row must match; a choice without one is not counted. */
function chosenValues(group: FilterConditionGroup | null, field: string): unknown[] {
  return andEntries(group).flatMap((entry) => {
    if (!isChoiceOf(entry, field) || !conditionIsComplete(entry)) return [];
    if (entry.operator === 'equals') return [entry.value];
    return Array.isArray(entry.value) ? entry.value : [];
  });
}

/**
 * Replaces the choice on `field` with `values`, in the place of the first one
 * it replaces. One value keeps the operator it was chosen with: a field may take only a list.
 * With no values the choice goes, but one without a value stays: it holds the list, and only an
 * edit of it may let it go. `keepBlank` keeps it beside new values too: they are not chosen for it.
 */
function setChosenValues(
  group: FilterConditionGroup | null,
  field: string,
  values: unknown[],
  operatorForOne: 'equals' | 'in' = 'equals',
  keepBlank = values.length === 0,
): FilterConditionGroup | null {
  const merged =
    values.length === 0
      ? null
      : ({ field, ...(values.length === 1 && operatorForOne === 'equals' ? { operator: 'equals', value: values[0] } : { operator: 'in', value: values }) } as FilterCondition);
  let placed = false;
  const next = andEntries(group).flatMap((entry): Entry[] => {
    if (!isChoiceOf(entry, field)) return [entry];
    if (keepBlank && !conditionIsComplete(entry)) return [entry];
    if (!merged || placed) return [];
    placed = true;
    return [merged];
  });
  if (merged && !placed) next.push(merged);
  return orNull('AND', next);
}

const isChoice = (condition: FilterCondition): condition is FilterCondition & { operator: 'equals' | 'in' } => condition.operator === 'equals' || condition.operator === 'in';

/** Whether every row the filter leaves meets `condition`. */
export function holds(group: FilterConditionGroup | null, condition: FilterCondition, holdsOne: HoldsOne): boolean {
  if (!holdsOne(condition.field)) return andEntries(group).some((entry) => !isGroup(entry) && sameCondition(entry, condition));
  if (condition.operator === 'equals') return chosenValues(group, condition.field).some((v) => sameValue(v, condition.value));
  if (condition.operator === 'in' && Array.isArray(condition.value)) {
    const wanted = condition.value as unknown[];
    const chosen = chosenValues(group, condition.field);
    return chosen.length > 0 && chosen.length === wanted.length && chosen.every((v) => wanted.some((w) => sameValue(v, w)));
  }
  return andEntries(group).some((entry) => !isGroup(entry) && sameCondition(entry, condition));
}

/**
 * Sets `condition`, or takes it out. A choice (`equals`, `in`) on a field with one value replaces the
 * field's earlier one, except, with `keepBlank`, one that has no value yet. Every other condition
 * stays as it is and where it is.
 */
export function withCondition(
  group: FilterConditionGroup | null,
  condition: FilterCondition,
  holdsOne: HoldsOne,
  on = true,
  keepBlank = !on,
): FilterConditionGroup | null {
  if (isChoice(condition) && holdsOne(condition.field)) {
    const values = condition.operator === 'in' && Array.isArray(condition.value) ? condition.value : [condition.value];
    return setChosenValues(group, condition.field, on ? values : [], condition.operator, keepBlank);
  }
  if (on && holds(group, condition, holdsOne)) return group;
  const rest = andEntries(group).filter((entry) => isGroup(entry) || !sameCondition(entry, condition));
  return orNull('AND', on ? [...rest, condition] : rest);
}

/** Whether two conditions say the same, whatever the order of the values in a list of them. */
export function saysTheSame(a: FilterCondition, b: FilterCondition): boolean {
  if (a.field !== b.field || a.operator !== b.operator) return false;
  if (!Array.isArray(a.value) || !Array.isArray(b.value)) return sameValue(a.value, b.value);
  const sorted = (values: unknown[]) => values.map((v) => JSON.stringify(v)).sort();
  return sameValue(sorted(a.value), sorted(b.value));
}

/** The top-level entries that are the person's: all but the conditions the list starts with. In an "any of" every one is. */
export function ownConditions(group: FilterConditionGroup | null, implied: readonly FilterCondition[] = []): Entry[] {
  const entries = group?.conditions ?? [];
  return isAnyOf(group) ? entries : entries.filter((entry) => isGroup(entry) || !implied.some((c) => saysTheSame(c, entry)));
}

export function removeAt(group: FilterConditionGroup, index: number): FilterConditionGroup | null {
  return orNull(group.operator, group.conditions.filter((_, i) => i !== index));
}

/** The group with the condition at `path` replaced. */
export function replaceAt(group: FilterConditionGroup, path: readonly number[], condition: FilterCondition): FilterConditionGroup {
  const [index, ...rest] = path;
  return {
    ...group,
    conditions: group.conditions.map((entry, i) => {
      if (i !== index) return entry;
      return rest.length > 0 && isGroup(entry) ? replaceAt(entry, rest, condition) : condition;
    }),
  };
}

/**
 * Two choices on a field with one value match nothing under AND, so a choice that `next` adds to one
 * `before` had joins it in one `in`. Only for a field `mergeable` says holds one value and takes `in`;
 * an OR group and a nested one keep their meaning, and choices that are not new stay as they are. A
 * field with a choice that has no value yet is left alone: merging would drop that choice, and the
 * hold it puts on the list.
 */
export function mergeChoices(
  before: FilterConditionGroup | null,
  next: FilterConditionGroup | null,
  mergeable: (field: string) => boolean,
): FilterConditionGroup | null {
  if (!next || next.operator !== 'AND') return next;
  const known = andEntries(before);
  const choices = next.conditions.filter((entry): entry is FilterCondition => !isGroup(entry) && isChoice(entry));
  const fields = new Set(
    // As written: one value chosen again in the other form is a new choice, which joins the first.
    choices.filter((c) => !known.some((entry) => !isGroup(entry) && written(entry, c))).map((c) => c.field),
  );
  let merged: FilterConditionGroup | null = next;
  for (const field of fields) {
    const own = choices.filter((c) => c.field === field);
    if (own.length < 2 || !own.every((c) => conditionIsComplete(c)) || !mergeable(field)) continue;
    const values: unknown[] = [];
    for (const value of chosenValues(merged, field)) {
      if (!values.some((v) => sameValue(v, value))) values.push(value);
    }
    merged = setChosenValues(merged, field, values);
  }
  return merged;
}

const conditionsOf = (chip: QuickFilter): FilterCondition[] => [chip.condition, ...(chip.requires ?? [])];

/** A chip is on while its condition and everything it requires hold. */
export const quickFilterOn = (group: FilterConditionGroup | null, chip: QuickFilter, holdsOne: HoldsOne): boolean =>
  conditionsOf(chip).every((c) => holds(group, c, holdsOne));

const without = (group: FilterConditionGroup | null, conditions: readonly FilterCondition[], holdsOne: HoldsOne) =>
  conditions.reduce<FilterConditionGroup | null>((g, c) => withCondition(g, c, holdsOne, false), group);

/** The filter after a click on `chip`, one of `chips`. */
export function toggleQuickFilter(
  group: FilterConditionGroup | null,
  chip: QuickFilter,
  chips: readonly QuickFilter[],
  holdsOne: HoldsOne,
): FilterConditionGroup | null {
  if (quickFilterOn(group, chip, holdsOne)) {
    // One of several chosen values: the click leaves that one, as choosing it would.
    const only = chip.condition.operator === 'equals' && holdsOne(chip.condition.field) && !chip.requires?.length && chosenValues(group, chip.condition.field).length > 1;
    if (only) return dropOrphans(group, withCondition(group, chip.condition, holdsOne), chips, holdsOne);
    return dropOrphans(group, without(group, conditionsOf(chip), holdsOne), chips, holdsOne);
  }
  // Chips on one field that holds one value are one choice, whatever their operators; `excludes` names the others that give way.
  const rivals = chips.filter(
    (other) =>
      other.id !== chip.id &&
      quickFilterOn(group, other, holdsOne) &&
      (chip.excludes?.includes(other.id) ||
        other.excludes?.includes(chip.id) ||
        (holdsOne(chip.condition.field) && !chip.requires?.length && !other.requires?.length && other.condition.field === chip.condition.field)),
  );
  const cleared = rivals.reduce((g, other) => without(g, conditionsOf(other), holdsOne), group);
  // The click chooses a value for the chip's own field. One it only requires keeps a condition that waits for a value.
  const next = conditionsOf(chip).reduce((g, c) => withCondition(g, c, holdsOne, true, c.field !== chip.condition.field), cleared);
  return dropOrphans(group, next, chips, holdsOne);
}

/**
 * A chip that is on owns what it requires: when `next` turns it off by
 * replacing one of its conditions, the rest would be left narrowing the list,
 * so they go too, unless a chip still on holds the same one.
 */
export function dropOrphans(
  before: FilterConditionGroup | null,
  next: FilterConditionGroup | null,
  chips: readonly QuickFilter[],
  holdsOne: HoldsOne,
): FilterConditionGroup | null {
  const dropped = chips.filter((chip) => chip.requires?.length && quickFilterOn(before, chip, holdsOne) && !quickFilterOn(next, chip, holdsOne));
  if (dropped.length === 0) return next;
  const kept = chips.filter((chip) => !dropped.includes(chip) && quickFilterOn(next, chip, holdsOne)).flatMap(conditionsOf);
  const orphans = dropped
    .flatMap((chip) => [...(chip.requires ?? [])])
    .filter((c) => holds(next, c, holdsOne) && !kept.some((k) => sameCondition(k, c)));
  return without(next, orphans, holdsOne);
}

/** What `supports` refuses in the filter as it is now; empty when it can be sent. */
export function refusals(supports: FilterSupports | undefined, group: FilterConditionGroup | null) {
  if (!supports || !group) return [];
  const answer: FilterSupport = supports(group);
  return answer.ok ? [] : answer.unsupported;
}

/**
 * Whether a change may be offered: the whole group it would make is one the
 * page can send. In a filter that is refused already (a pasted link), it may
 * be offered while it adds no refusal.
 */
export function mayOffer(
  supports: FilterSupports | undefined,
  now: FilterConditionGroup | null,
  next: FilterConditionGroup | null,
): boolean {
  if (!supports || !next) return true;
  const after = supports(next);
  if (after.ok) return true;
  const before = refusals(supports, now).length;
  return before > 0 && after.unsupported.length <= before;
}

/** The condition at a refusal's path; undefined where the refusal is of a group. */
function conditionAt(group: FilterConditionGroup, path: readonly number[]): FilterCondition | undefined {
  const entry = path.reduce<FilterCondition | FilterConditionGroup | undefined>((at, i) => (at && isGroup(at) ? at.conditions[i] : undefined), group);
  return entry && !isGroup(entry) ? entry : undefined;
}

/**
 * Why the rows as they stand may not be applied. A refused condition that came with the filter does not
 * hold back an edit beside it; one made here does, also when the filter was refused before.
 */
export function rowRefusals(supports: FilterSupports | undefined, now: FilterConditionGroup | null, next: FilterConditionGroup | null): string[] {
  if (!next) return [];
  const refused = (group: FilterConditionGroup) => refusals(supports, group)
    .flatMap(({ path, reason }) => { const c = conditionAt(group, path); return c ? [{ key: JSON.stringify(c), reason }] : []; });
  const before = new Set(now ? refused(now).map((r) => r.key) : []);
  const made = refused(next).filter((r) => !before.has(r.key)).map((r) => r.reason);
  return made.length > 0 ? [...new Set(made)] : editRefusals(supports, now, next);
}

/**
 * Why an edit may not be applied: the reasons `supports` gives against `next`, the filter it would
 * make; none when it may. `index` is the edited entry's place: one refused there is refused also
 * when it was before the edit.
 */
export function editRefusals(
  supports: FilterSupports | undefined,
  now: FilterConditionGroup | null,
  next: FilterConditionGroup | null,
  index?: number,
): string[] {
  const all = refusals(supports, next);
  const own = index === undefined ? [] : all.filter((r) => r.path[0] === index);
  const counted = own.length > 0 ? own : mayOffer(supports, now, next) ? [] : all;
  return [...new Set(counted.map((r) => r.reason))];
}
