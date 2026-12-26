// What the scripts list's filter means. Every row is in the browser, so the
// conditions are evaluated here: which filters the list takes, which rows one
// leaves, and what the page's old link keys (`sq`, `category`, `lang`, `os`,
// `origin`) mean in it.
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { conditionIsComplete } from '@/lib/filterConditionCompleteness';
import { heldDateTimeInstant } from '@/lib/filterDateTime';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { isAnyOf, isGroup } from '../shared/filter/filterGroup';
import type { LegacyFilterKey, LegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import type { FilterSupports } from '../shared/filter/types';
import type { ListQueryState } from '../shared/list/types';
import { EMPTY_LIST_HASH_STATE, parseListHash, writeListHash } from '../shared/list/useListHashState';
import type { Script } from './ScriptList';

type Entry = FilterConditionGroup['conditions'][number];

export const LANGUAGES = ['powershell', 'bash', 'python', 'cmd'] as const;
export const OS_TYPES = ['windows', 'macos', 'linux'] as const;
/** `system` is not one of them: the built-in scripts are not in this list but in the library. */
export const ORIGINS = ['human', 'ai_proposal', 'imported'] as const;
/** The organization filter's value for a script that belongs to every organization of the partner. */
export const PARTNER_WIDE = 'partner-wide';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const oneOf = (known: readonly string[]) => (value: unknown): boolean => known.includes(value as string);

/** Whom a script belongs to, as the organization filter names it; null for one that belongs to nobody (a system script). */
export const ownerOf = (script: Script): string | null => script.orgId ?? (script.partnerId ? PARTNER_WIDE : null);

/** The fields chosen from a list of values: what a row holds for each, and which values the filter may name. */
const CHOICES: Readonly<Record<string, { of(script: Script): readonly unknown[]; known(value: unknown): boolean }>> = {
  // Free text, so any text is a category; one that no script has leaves no row.
  category: { of: (s) => [s.category], known: (v) => typeof v === 'string' },
  language: { of: (s) => [s.language], known: oneOf(LANGUAGES) },
  osTypes: { of: (s) => s.osTypes, known: oneOf(OS_TYPES) },
  // A script without an origin counts as written by a person.
  origin: { of: (s) => [s.origin ?? 'human'], known: oneOf(ORIGINS) },
  orgId: { of: (s) => [ownerOf(s)], known: (v) => v === PARTNER_WIDE || (typeof v === 'string' && UUID.test(v)) },
};
const choiceOf = (field: string) => (Object.hasOwn(CHOICES, field) ? CHOICES[field] : undefined);

const UNIT_MS: Readonly<Record<string, number>> = { minutes: 60_000, hours: 3_600_000, days: 86_400_000, weeks: 7 * 86_400_000 };

/** The start of "within the last …" in ms; null when the value names none. A month back keeps to the month's last day. */
function startOf(value: unknown): number | null {
  const { amount, unit } = (value ?? {}) as { amount?: unknown; unit?: unknown };
  if (typeof amount !== 'number' || !(amount > 0) || typeof unit !== 'string') return null;
  const start = new Date();
  if (unit === 'months') {
    const day = start.getUTCDate();
    start.setUTCMonth(start.getUTCMonth() - amount);
    if (start.getUTCDate() !== day) start.setUTCDate(0);
  } else if (Object.hasOwn(UNIT_MS, unit)) start.setTime(start.getTime() - amount * UNIT_MS[unit]!);
  else return null;
  return Number.isNaN(start.getTime()) ? null : start.getTime();
}

/** A part of a month is no number of days, and the server would count one: whole months only. */
const isPartOfMonth = (value: unknown): boolean => {
  const { amount, unit } = (value ?? {}) as { amount?: unknown; unit?: unknown };
  return unit === 'months' && typeof amount === 'number' && Number.isFinite(amount) && !Number.isInteger(amount);
};

const isLastRun = ({ field, operator }: FilterCondition): boolean =>
  field === 'lastRunAt' && (operator === 'withinLast' || operator === 'notWithinLast');

function takes(condition: FilterCondition): boolean {
  const { field, operator, value } = condition;
  if (isLastRun(condition)) return !isPartOfMonth(value) && startOf(value) !== null;
  const choice = choiceOf(field);
  if (!choice) return false;
  if (operator === 'equals') return choice.known(value);
  return operator === 'in' && Array.isArray(value) && (value as unknown[]).every(choice.known);
}

/** Whether the list can apply the whole filter; one rule for what the bar offers and what the list accepts. */
export function scriptFilterSupports(t: (key: string) => string): FilterSupports {
  return (filter) => {
    const unsupported: Array<{ path: number[]; reason: string }> = [];
    const walk = (entry: Entry, path: number[]): void => {
      if (isGroup(entry)) entry.conditions.forEach((c, i) => walk(c, [...path, i]));
      else if (!conditionIsComplete(entry)) unsupported.push({ path, reason: t('common:filterBar.noValue') });
      else if (isLastRun(entry) && isPartOfMonth(entry.value)) unsupported.push({ path, reason: t('scripts:scriptFilters.wholeMonths') });
      else if (!takes(entry)) unsupported.push({ path, reason: t('scripts:scriptFilters.notHere') });
    };
    walk(filter, []);
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };
}

function matches(script: Script, entry: Entry): boolean {
  if (isGroup(entry)) {
    return entry.operator === 'OR' ? entry.conditions.some((c) => matches(script, c)) : entry.conditions.every((c) => matches(script, c));
  }
  if (isLastRun(entry)) {
    const start = startOf(entry.value);
    const ran = script.lastRunAt ? heldDateTimeInstant(script.lastRunAt)?.getTime() : null;
    // A time that cannot be read is neither within nor outside; a script that never ran did not run lately.
    if (start === null || ran === undefined) return false;
    return (ran !== null && ran >= start) === (entry.operator === 'withinLast');
  }
  const wanted = [entry.value].flat() as unknown[];
  return choiceOf(entry.field)?.of(script).some((value) => wanted.includes(value)) ?? false;
}

/** Whether a script is in the list for this filter and search. The search looks in the name and the description. */
export function matchesScriptList(script: Script, { filter, search }: ListQueryState): boolean {
  const q = search.trim().toLowerCase();
  if (q !== '' && !script.name.toLowerCase().includes(q) && !script.description?.toLowerCase().includes(q)) return false;
  return filter === null || matches(script, filter);
}

// ---- links ----

/** `all` was "no filter", and a key without a value is none either. */
const choiceKey = (field: string): LegacyFilterKey => (values) => {
  const value = values.join(',');
  if (value === '' || value === 'all') return undefined;
  return choiceOf(field)!.known(value) ? { field, operator: 'equals', value } : null;
};

export const SCRIPT_LEGACY_KEYS: LegacyFilterKeys = {
  sq: (values) => ({ search: values.join(',') }),
  category: choiceKey('category'),
  lang: choiceKey('language'),
  os: choiceKey('osTypes'),
  // `system` opened the library: the page takes it, and it never was a filter.
  origin: (values) => (values.join(',') === 'system' ? undefined : choiceKey('origin')(values)),
};

/** The hash without an `origin=system`, which opens the library of built-in scripts and filters nothing; null when it has none. */
export const withoutLibraryLink = (hash: string): string | null =>
  parseHashGrammar(hash, []).params.origin?.join(',') === 'system' ? writeHashKeys(hash, { origin: null }, []) : null;

/** Whether an organization of its own is named in the entry, at any depth; partner-wide means the same in each. */
const namesOrganization = (entry: Entry): boolean =>
  isGroup(entry) ? entry.conditions.some(namesOrganization) : entry.field === 'orgId' && ([entry.value].flat() as unknown[]).some((v) => v !== PARTNER_WIDE);

/**
 * What of the hash means the same in another organization (no leading `#`), or
 * null: the search, the sort and the conditions that name no organization. A
 * filter that cannot be read is kept, so that the list goes on holding.
 */
export function scriptsHashAcrossOrgSwitch(hash: string): string | null {
  const { filter, unreadableFilter, search, sort } = parseListHash(hash, { legacyKeys: SCRIPT_LEGACY_KEYS });
  // An OR of several is one entry: without a part of it, it would say something else.
  const entries = filter === null ? [] : isAnyOf(filter) ? [filter] : filter.conditions;
  const kept = entries.filter((entry) => !namesOrganization(entry));
  const own = kept.length === entries.length ? filter : kept.length > 0 ? { ...filter!, conditions: kept } : null;
  return writeListHash('', { ...EMPTY_LIST_HASH_STATE, filter: own, unreadableFilter, search, sort }).replace(/^#/, '') || null;
}
