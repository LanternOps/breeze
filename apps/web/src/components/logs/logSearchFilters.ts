// What a log search looks for: as the form holds it, as the address holds it,
// and as a saved search holds it.
//
//   /logs#[q=…][&source=…][&level=error,critical][&category=system][&device=<id>,…|none]
//         [&site=<id>,…|none][&hours=168 | &from=<ISO>[&to=<ISO>]][&rows=50][&sort=level.asc]
//   /logs#saved=<id>
//
// What stands at its default is left out.
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';

export const LOG_LEVELS = ['info', 'warning', 'error', 'critical'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export const LOG_CATEGORIES = ['security', 'hardware', 'application', 'system'] as const;
export type LogCategory = (typeof LOG_CATEGORIES)[number];

/** The relative ranges on offer, in hours. A saved search can hold another one. */
export const LAST_HOURS: readonly number[] = [1, 24, 24 * 7, 24 * 30];
export const ROW_COUNTS: readonly number[] = [50, 100, 250];
const HOUR_MS = 60 * 60 * 1000;

/**
 * What the time fields ask for, as `datetime-local` values. `lastHours` and an
 * unset `end` both move with the clock: they are turned into times when a
 * search starts, never before.
 */
export type TimeChoice =
  | { lastHours: number }
  | { lastHours: null; start: string; end: string | null };

export const LOG_SORT_FIELDS = ['timestamp', 'level', 'device'] as const;
/** Another order than newest first. Only a saved search brings one. */
export interface LogOrder { by: (typeof LOG_SORT_FIELDS)[number]; direction: 'asc' | 'desc' }

export interface LogFilters {
  query: string;
  source: string;
  levels: LogLevel[];
  categories: LogCategory[];
  /** Undefined: every device. An empty list is a search in none: the saved ones are not available. */
  deviceIds?: string[];
  siteIds?: string[];
  times: TimeChoice;
  limit: number;
  /** Undefined: newest first. */
  order?: LogOrder;
}

export const DEFAULT_LOG_FILTERS: LogFilters = {
  query: '', source: '', levels: [], categories: [], times: { lastHours: 24 }, limit: 100,
};

export type SavedLogFilters = Partial<Record<
  'query' | 'search' | 'source' | 'level' | 'category' | 'deviceIds' | 'siteIds' | 'limit' | 'lastHours' | 'timeRange' | 'sortBy' | 'sortOrder', unknown
>>;

/** A search is either a saved one or what the form holds. */
export interface LogSearchView {
  savedQueryId: string;
  filters: LogFilters;
}

export function toDatetimeLocalInput(date: Date): string {
  const offsetMs = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offsetMs).toISOString().slice(0, 16);
}

/** The start of a range that moves with the clock and ends at `end`. */
export const hoursBefore = (end: Date, hours: number): Date => new Date(end.getTime() - hours * HOUR_MS);

/** The times a search started at `now` covers, or null when they make no range. */
export function resolveTimes(choice: TimeChoice, now: Date): { start: Date; end: Date } | null {
  if (choice.lastHours !== null) return { start: hoursBefore(now, choice.lastHours), end: now };
  const start = new Date(choice.start);
  const end = choice.end === null ? now : new Date(choice.end);
  return !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()) && start <= end ? { start, end } : null;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const known = <T extends string>(all: readonly T[], value: unknown): T[] =>
  (Array.isArray(value) ? all.filter((entry) => value.includes(entry)) : []);
const ids = (value: unknown): string[] | undefined =>
  (Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && UUID.test(id)) : undefined);
const wholeNumber = (value: unknown, max: number): number | undefined =>
  (Number.isInteger(value) && (value as number) >= 1 && (value as number) <= max ? value as number : undefined);

function timesOf(lastHours: unknown, start: unknown, end: unknown): TimeChoice {
  const hours = wholeNumber(lastHours, 8_760);
  if (hours) return { lastHours: hours };
  const from = new Date(text(start));
  if (Number.isNaN(from.getTime())) return DEFAULT_LOG_FILTERS.times;
  const to = new Date(text(end));
  return {
    lastHours: null,
    start: toDatetimeLocalInput(from),
    end: Number.isNaN(to.getTime()) ? null : toDatetimeLocalInput(to),
  };
}

function orderOf(by: unknown, direction: unknown): LogOrder | undefined {
  const field = LOG_SORT_FIELDS.find((name) => name === by) ?? 'timestamp';
  const ascending = direction === 'asc';
  return field === 'timestamp' && !ascending ? undefined : { by: field, direction: ascending ? 'asc' : 'desc' };
}

/** The form's values for a saved search. */
export function filtersOfSaved(saved: SavedLogFilters | undefined): LogFilters {
  const range = (saved?.timeRange ?? {}) as { start?: unknown; end?: unknown };
  return {
    query: text(saved?.query) || text(saved?.search),
    source: text(saved?.source),
    levels: known(LOG_LEVELS, saved?.level),
    categories: known(LOG_CATEGORIES, saved?.category),
    deviceIds: ids(saved?.deviceIds),
    siteIds: ids(saved?.siteIds),
    times: timesOf(saved?.lastHours, range.start, range.end),
    limit: wholeNumber(saved?.limit, 1_000) ?? DEFAULT_LOG_FILTERS.limit,
    order: orderOf(saved?.sortBy, saved?.sortOrder),
  };
}

export function parseLogSearchHash(hash: string): LogSearchView {
  const { params } = parseHashGrammar(hash, []);
  const one = (key: string) => params[key]?.[0];
  if (UUID.test(one('saved') ?? '')) return { savedQueryId: one('saved')!, filters: DEFAULT_LOG_FILTERS };
  const idsAt = (key: string) => {
    if (one(key) === 'none') return [];
    const found = ids(params[key]);
    return found?.length ? found : undefined;
  };
  return {
    savedQueryId: '',
    filters: {
      query: (one('q') ?? '').slice(0, 500),
      source: (one('source') ?? '').slice(0, 255),
      levels: known(LOG_LEVELS, params.level),
      categories: known(LOG_CATEGORIES, params.category),
      deviceIds: idsAt('device'),
      siteIds: idsAt('site'),
      times: timesOf(Number(one('hours')), one('from'), one('to')),
      limit: wholeNumber(Number(one('rows')), 1_000) ?? DEFAULT_LOG_FILTERS.limit,
      order: orderOf(...((one('sort') ?? '').split('.') as [string, string?])),
    },
  };
}

/** The address of a search, with every part of `hash` that is not about it kept. */
export function logSearchHash(hash: string, { savedQueryId, filters }: LogSearchView): string {
  const own = savedQueryId ? DEFAULT_LOG_FILTERS : filters;
  const { times } = own;
  const words = (value: string) => (value ? [value] : null);
  const idList = (value: string[] | undefined) => (value ? (value.length ? value : ['none']) : null);
  const time = (value: string) => [new Date(value).toISOString()];
  return writeHashKeys(hash, {
    saved: words(savedQueryId),
    q: words(own.query),
    source: words(own.source),
    level: own.levels,
    category: own.categories,
    device: idList(own.deviceIds),
    site: idList(own.siteIds),
    hours: times.lastHours !== null && times.lastHours !== 24 ? [String(times.lastHours)] : null,
    from: times.lastHours === null ? time(times.start) : null,
    to: times.lastHours === null && times.end !== null ? time(times.end) : null,
    rows: own.limit === DEFAULT_LOG_FILTERS.limit ? null : [String(own.limit)],
    sort: own.order ? [`${own.order.by}.${own.order.direction}`] : null,
  }, []);
}

/** What stays of the address in another organization: devices and sites belong to one. */
export const logHashAcrossOrgSwitch = (hash: string): string => writeHashKeys(hash, { device: null, site: null }, []);

/** The filters as the API takes them, without the time. */
export function filterFields(filters: LogFilters) {
  return {
    query: filters.query.trim() || undefined,
    source: filters.source.trim() || undefined,
    level: filters.levels.length > 0 ? filters.levels : undefined,
    category: filters.categories.length > 0 ? filters.categories : undefined,
    deviceIds: filters.deviceIds,
    siteIds: filters.siteIds,
    limit: filters.limit,
    countMode: 'estimated' as const,
    sortBy: filters.order?.by ?? 'timestamp',
    sortOrder: filters.order?.direction ?? 'desc',
  };
}
