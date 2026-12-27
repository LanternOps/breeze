// What a threat list's filter means to the API: which filters it can be asked
// for, and the request of one that it can. `GET /security/threats` joins its
// parameters with AND and takes one value of each; a device is part of the path.
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { dateInputValue } from '../../lib/filterDateTime';
import { isAnyOf, isGroup } from '../shared/filter/filterGroup';
import type { FilterSupports } from '../shared/filter/types';
import { THREAT_CATEGORIES, THREAT_SEVERITIES, THREAT_STATUSES } from './threatsHash';

type Entry = FilterConditionGroup['conditions'][number];
type Translate = (key: string) => string;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The first and the last day a condition on the date names; null when it names no days the list can be asked for. */
function daysOf({ operator, value }: FilterCondition): { from?: string; to?: string } | null {
  if (operator === 'between') {
    const range = (typeof value === 'object' && value !== null ? value : {}) as { from?: unknown; to?: unknown };
    const [from, to] = [dateInputValue(range.from), dateInputValue(range.to)];
    return from && to ? { from, to } : null;
  }
  const day = dateInputValue(value);
  if (day && operator === 'greaterThanOrEquals') return { from: day };
  if (day && operator === 'lessThanOrEquals') return { to: day };
  return null;
}

const CHOICES: Readonly<Record<string, readonly unknown[]>> = {
  severity: THREAT_SEVERITIES,
  status: THREAT_STATUSES,
  category: THREAT_CATEGORIES,
};

/** Whether the endpoint has a parameter for the condition as it is. */
function isSendable(condition: FilterCondition): boolean {
  const { field, operator, value } = condition;
  if (field === 'detectedAt') return daysOf(condition) !== null;
  if (operator !== 'equals') return false;
  if (field === 'deviceId') return typeof value === 'string' && UUID.test(value);
  return Object.hasOwn(CHOICES, field) && CHOICES[field]!.includes(value);
}

/** Whether the list can be asked for the whole filter; one rule for what the bar offers and what the list accepts. */
export function threatFilterSupports(t: Translate): FilterSupports {
  return (filter) => {
    const unsupported: Array<{ path: number[]; reason: string }> = [];
    const refuse = (path: number[], reason: string): void => { unsupported.push({ path, reason }); };
    const seen = new Set<string>();
    const walk = (entry: Entry, path: number[], nested: boolean): void => {
      if (isGroup(entry)) {
        if (entry.conditions.length === 0) refuse(path, t('security:threatFilters.refused.nested'));
        entry.conditions.forEach((c, i) => walk(c, [...path, i], true));
        return;
      }
      if (nested) return refuse(path, t('security:threatFilters.refused.nested'));
      if (seen.has(entry.field)) return refuse(path, t('security:threatFilters.refused.twice'));
      seen.add(entry.field);
      if (!isSendable(entry)) return refuse(path, t('security:threatFilters.refused.notHere'));
      const { from, to } = (entry.field === 'detectedAt' && daysOf(entry)) || {};
      if (from && to && from > to) refuse(path, t('security:threatFilters.refused.days'));
    };
    filter.conditions.forEach((entry, i) => walk(entry, [i], isAnyOf(filter)));
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };
}

const conditionOn = (filter: FilterConditionGroup | null, field: string): FilterCondition | undefined =>
  filter?.conditions.find((entry): entry is FilterCondition => !isGroup(entry) && entry.field === field);

/** The device that a filter the list takes is of. */
export const chosenDevice = (filter: FilterConditionGroup | null): string | undefined =>
  conditionOn(filter, 'deviceId')?.value as string | undefined;

/** The first moment of a day in the person's own time zone; where the clocks skip midnight, that is 01:00. */
const startOfDay = (day: string): Date => new Date(`${day}T00:00:00`);

/** The last moment of a day: just before the next one begins, wherever a clock change puts that. */
function endOfDay(day: string): Date {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  const next = new Date(2000, 0, 1);
  // Not the constructor: it reads the year 26 as 1926.
  next.setFullYear(year, month - 1, date + 1);
  return new Date(next.getTime() - 1);
}

export interface ThreatListQuery {
  /** One that `threatFilterSupports` takes. */
  filter: FilterConditionGroup | null;
  search: string;
  /** The names of the chosen device. */
  deviceNames: readonly string[];
  limit: number;
}

/** The request for the list, without its page. */
export function threatListPath({ filter, search, deviceNames, limit }: ThreatListQuery): string {
  const params = new URLSearchParams({ limit: String(limit) });
  const device = chosenDevice(filter);
  const text = search.trim();
  // The search of the whole list also looks at the device's names. The list of
  // one device does not: text that is in its name matches every one of its threats.
  const namesDevice = device !== undefined && deviceNames.some((name) => name.toLowerCase().includes(text.toLowerCase()));
  if (text && !namesDevice) params.set('search', text);
  for (const field of ['severity', 'status', 'category']) {
    const value = conditionOn(filter, field)?.value;
    if (value !== undefined) params.set(field, String(value));
  }
  const detected = conditionOn(filter, 'detectedAt');
  const { from, to } = (detected && daysOf(detected)) || {};
  if (from) params.set('startDate', startOfDay(from).toISOString());
  if (to) params.set('endDate', endOfDay(to).toISOString());
  return `/security/threats${device ? `/${device}` : ''}?${params.toString()}`;
}
