// What the runs filter means to GET /ai/agents/runs, and how the address of the
// runs page holds it:
//
//   #filters=<filter>[&counted=<counter>&from=<day>&to=<day>]
//
// `filters` is the shared filter bar's key. The page had keys of its own before
// it (`agent=`, `status=`, `org=`); links with them still open, are written on
// other pages, and are rewritten to the one form. `counted` is a link from an
// impact figure: the runs that figure counted on those UTC days.
import {
  AI_AGENT_COUNTED_RUNS, AI_AGENT_COUNTED_RUNS_MAX_DAYS, AI_AGENT_RUN_STATUSES, AI_AGENT_RUN_VERDICT_FILTERS,
  AI_AGENT_TRIGGER_KINDS, type AiAgentCountedRuns, type FilterCondition, type FilterConditionGroup,
} from '@breeze/shared';
import { heldDateTimeInstant } from '@/lib/filterDateTime';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { isAnyOf, isGroup } from '../shared/filter/filterGroup';
import type { LegacyFilterKey, LegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import type { FilterSupports } from '../shared/filter/types';

type Entry = FilterConditionGroup['conditions'][number];

/** The ids of agents, organizations and devices. The endpoint refuses anything else. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isRunFilterId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

// ---- the filter's conditions ----

/** The value of the filter's condition on `field`, '' for none. */
export function runFilterValue(filter: FilterConditionGroup | null, field: string): string {
  // One of several that are enough is no condition of the whole list.
  const found = isAnyOf(filter) ? undefined : filter?.conditions.find((entry): entry is FilterCondition => !isGroup(entry) && entry.field === field);
  return typeof found?.value === 'string' ? found.value : '';
}

export function withoutRunFilter(filter: FilterConditionGroup | null, field: string): FilterConditionGroup | null {
  if (filter === null || isAnyOf(filter)) return filter;
  const conditions = filter.conditions.filter((entry) => isGroup(entry) || entry.field !== field);
  if (conditions.length === filter.conditions.length) return filter;
  return conditions.length > 0 ? { ...filter, conditions } : null;
}

// ---- time ----

const UNIT_MS: Record<string, number> = { minutes: 60_000, hours: 3_600_000, days: 86_400_000, weeks: 7 * 86_400_000 };

/** The start of "within the last …" counted back from `now`; null when there is none. */
function rangeStart(value: unknown, now: number): Date | null {
  const { amount, unit } = (value ?? {}) as { amount?: unknown; unit?: unknown };
  if (typeof amount !== 'number' || !(amount > 0) || typeof unit !== 'string') return null;
  let start: Date;
  if (Object.hasOwn(UNIT_MS, unit)) start = new Date(now - amount * UNIT_MS[unit]!);
  else if (unit === 'months' && Number.isInteger(amount)) {
    start = new Date(now);
    const day = start.getUTCDate();
    start.setUTCMonth(start.getUTCMonth() - amount);
    // A month back from the 31st is the last day of a shorter month, not a day of the one after it.
    if (start.getUTCDate() !== day) start.setUTCDate(0);
  } else return null;
  return start.getTime() >= 0 ? start : null;
}

/** The range editor holds the two days that were picked as UTC midnights: here they are days where the reader is, both included. */
function dayRange(value: unknown): { from: Date; to: Date } | null {
  const { from, to } = (value ?? {}) as { from?: unknown; to?: unknown };
  const [first, last] = [heldDateTimeInstant(from), heldDateTimeInstant(to)];
  if (!first || !last || first > last) return null;
  const midnight = (day: Date, plus: number) => new Date(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + plus);
  const range = { from: midnight(first, 0), to: midnight(last, 1) };
  // The endpoint reads years of four digits.
  return range.from.getUTCFullYear() >= 1 && range.to.getUTCFullYear() <= 9999 ? range : null;
}

// ---- what the endpoint can be asked for ----

const isOneOf = ({ operator, value }: FilterCondition, known: readonly string[], several: boolean): boolean =>
  operator === 'equals'
    ? known.includes(value as string)
    : several && operator === 'in' && Array.isArray(value) && value.length > 0 && (value as unknown[]).every((v) => known.includes(v as string));

function isSendable(condition: FilterCondition): boolean {
  const { field, operator, value } = condition;
  switch (field) {
    case 'agentId':
    case 'orgId':
    case 'deviceId':
      return operator === 'equals' && isRunFilterId(value);
    case 'status':
      return isOneOf(condition, AI_AGENT_RUN_STATUSES, false);
    case 'triggerKind':
      return isOneOf(condition, AI_AGENT_TRIGGER_KINDS, true);
    case 'verdict':
      return isOneOf(condition, AI_AGENT_RUN_VERDICT_FILTERS, true);
    case 'queuedAt':
      return operator === 'withinLast' ? rangeStart(value, Date.now()) !== null : operator === 'between' && dayRange(value) !== null;
    default:
      return false;
  }
}

/** One rule for what the bar offers and what the list accepts: conditions side by side, one per field. */
export function runFilterSupports(t: (key: string) => string): FilterSupports {
  return (filter) => {
    const unsupported: Array<{ path: number[]; reason: string }> = [];
    const seen = new Set<string>();
    const walk = (entry: Entry, path: number[], nested: boolean): void => {
      if (isGroup(entry)) {
        entry.conditions.forEach((c, i) => walk(c, [...path, i], true));
      } else if (nested) {
        unsupported.push({ path, reason: t('settings:aiAgentsRuns.filters.refused.notHere') });
      } else if (seen.has(entry.field)) {
        unsupported.push({ path, reason: t('settings:aiAgentsRuns.filters.refused.twice') });
      } else {
        seen.add(entry.field);
        if (isSendable(entry)) return;
        unsupported.push({
          path,
          reason: entry.field === 'queuedAt' ? t('settings:aiAgentsRuns.filters.refused.timeRange') : t('settings:aiAgentsRuns.filters.refused.notHere'),
        });
      }
    };
    filter.conditions.forEach((entry, i) => walk(entry, [i], isAnyOf(filter)));
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };
}

/**
 * Adds a filter that `runFilterSupports` takes to the request, its organization
 * aside. `now` is the time of the request, so "the last 24 hours" moves with each read.
 */
export function addRunFilterParams(params: URLSearchParams, filter: FilterConditionGroup | null, now: number): void {
  for (const entry of filter?.conditions ?? []) {
    if (isGroup(entry)) continue;
    const { field, operator, value } = entry;
    if (field === 'queuedAt') {
      const range = operator === 'between' ? dayRange(value) : { from: rangeStart(value, now), to: null };
      if (range?.from) params.set('queuedFrom', range.from.toISOString());
      if (range?.to) params.set('queuedTo', range.to.toISOString());
    } else if (field !== 'orgId') {
      params.set(field, Array.isArray(value) ? value.join(',') : String(value));
    }
  }
}

// ---- the address ----

const oneOf = (field: string, takes: (value: string) => boolean = () => true): LegacyFilterKey => ([value]) =>
  value !== undefined && takes(value) ? { field, operator: 'equals', value } : undefined;

export const RUNS_LEGACY_KEYS: LegacyFilterKeys = {
  // One that is no id, here or below, holds the list: it would be refused.
  agent: oneOf('agentId'),
  // A status nobody knows never narrowed the list.
  status: oneOf('status', (value) => (AI_AGENT_RUN_STATUSES as readonly string[]).includes(value)),
  org: oneOf('orgId'),
  device: oneOf('deviceId'),
};

/** The hash with the agent of a `?agentId=` link (old bookmarks) in it. An agent or a filter in the hash wins. */
export function foldAgentParam(agentId: string | null, hash: string): string {
  const { params } = parseHashGrammar(hash, []);
  return !agentId || params.agent || params.filters ? hash : writeHashKeys(hash, { agent: [agentId] }, []);
}

/** The runs an impact counter counted on the UTC days `from`..`to`, both included. */
export interface CountedRuns { counter: AiAgentCountedRuns; from: string; to: string }

const COUNTED_KEYS = ['counted', 'from', 'to'];

const dayNumber = (day: string | undefined): number | null => {
  const instant = /^\d{4}-\d{2}-\d{2}$/.test(day ?? '') ? heldDateTimeInstant(day) : null;
  return instant && instant.getTime() / 86_400_000;
};

/** null: the address names no counter. 'unreadable': it names one that cannot be asked for, so nothing may be shown for it. */
export function countedFromHash(hash: string): CountedRuns | 'unreadable' | null {
  const { params } = parseHashGrammar(hash, []);
  if (!COUNTED_KEYS.some((key) => params[key])) return null;
  const counter = AI_AGENT_COUNTED_RUNS.find((known) => known === params.counted?.join(','));
  const [from, to] = [params.from?.join(','), params.to?.join(',')];
  const [first, last] = [dayNumber(from), dayNumber(to)];
  if (!counter || first === null || last === null || first > last || last - first >= AI_AGENT_COUNTED_RUNS_MAX_DAYS) return 'unreadable';
  return { counter, from: from!, to: to! };
}

export const withoutCounted = (hash: string): string =>
  writeHashKeys(hash, Object.fromEntries(COUNTED_KEYS.map((key) => [key, null])), []);

/** The runs page with exactly the runs a figure counted; `orgId` when the figure is of that one organization. */
export function countedRunsHref({ counter, from, to }: CountedRuns, orgId?: string | null): string {
  return `/ai-agents/runs${writeHashKeys('', { counted: [counter], from: [from], to: [to], org: orgId ? [orgId] : null }, [])}`;
}
