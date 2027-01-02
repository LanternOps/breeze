// What the combined threat list can be filtered by, and the request that a
// filter makes: `findingListQuerySchema` in `packages/shared`. The endpoint joins
// its parameters with AND and takes a list of values for some of them.
//
// Nothing here may reach `stores/auth` (`linkImports.test.ts`): a page that only
// moves on to the list builds its address with this file.
import {
  DEFAULT_FINDING_STATES, FINDING_SEVERITIES, FINDING_STATES,
  type FilterCondition, type FilterConditionGroup, type FilterFieldDefinition, type FindingState,
} from '@breeze/shared';
import { dateInputValue } from '@/lib/filterDateTime';
import { isAnyOf, isGroup } from '../../shared/filter/filterGroup';
import type { FilterSupports } from '../../shared/filter/types';
import type { ListQueryState } from '../../shared/list/types';
import {
  FINDING_SOURCES, FINDING_STATUS_WORDS, findingCategoryLabel, findingSeverityLabel, findingSourceLabel, findingStateLabel, findingStatusLabel,
  type FindingTranslate,
} from './findingLabels';

type Entry = FilterConditionGroup['conditions'][number];

/** The organization and the device that a page fixes its list to. */
export interface FixedFindingScope {
  orgId?: string;
  deviceId?: string;
}

/** Names every state: a filter without one asks for `DEFAULT_FINDING_STATES`. */
export const ALL_STATES: FindingState[] = [...FINDING_STATES];

/** The categories that Breeze's own scans give a threat. */
export const THREAT_CATEGORIES = ['trojan', 'ransomware', 'malware', 'spyware', 'pup'] as const;

/** What the list can be sorted by; any other key asks for the default order, worst first. */
export const FINDING_SORT_KEYS = ['severity', 'detectedAt'] as const;
export const DEFAULT_FINDING_SORT = { key: 'severity', dir: 'desc' } as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A well-formed id, so that the bar can ask whether one may be chosen before it is. */
const SOME_ID = '00000000-0000-4000-8000-000000000000';

const labelled = (values: readonly string[], label: (value: string) => string) => ({
  enumValues: [...values],
  enumLabels: Object.fromEntries(values.map((v) => [v, label(v)])),
});

/**
 * What a threat can be filtered by. The category is offered only while Breeze is
 * the one chosen source: `findingFilterSupports` refuses it otherwise. The
 * bar's host draws the editors of `orgId` and `deviceId`, whose values are ids.
 */
export function findingFilterFields(t: FindingTranslate): FilterFieldDefinition[] {
  const own = { category: 'threat', categoryLabel: t('threatFilters:fields.threat') };
  const [device, organization] = [t('threatFilters:fields.device'), t('threatFilters:fields.organization')];
  return [
    { ...own, key: 'state', label: t('threatFilters:fields.state'), type: 'enum', operators: ['equals', 'in'], ...labelled(FINDING_STATES, (v) => findingStateLabel(v as FindingState, t)) },
    { ...own, key: 'severity', label: t('threatFilters:fields.severity'), type: 'enum', operators: ['equals', 'in'], ...labelled(FINDING_SEVERITIES, (v) => findingSeverityLabel(v as (typeof FINDING_SEVERITIES)[number], t)) },
    { ...own, key: 'source', label: t('threatFilters:fields.source'), type: 'enum', operators: ['equals', 'in'], ...labelled(FINDING_SOURCES, findingSourceLabel) },
    { ...own, key: 'status', label: t('threatFilters:fields.status'), type: 'enum', operators: ['equals', 'in'], ...labelled(FINDING_STATUS_WORDS, (v) => findingStatusLabel(v, t)) },
    { ...own, key: 'category', label: t('threatFilters:fields.category'), type: 'enum', operators: ['equals'], ...labelled(THREAT_CATEGORIES, (v) => findingCategoryLabel(v, t)) },
    // Text fields, so that adding one waits for a choice.
    { ...own, key: 'orgId', label: organization, type: 'string', operators: ['equals'], ...labelled([SOME_ID], () => organization) },
    { ...own, key: 'deviceId', label: device, type: 'string', operators: ['equals'], ...labelled([SOME_ID], () => device) },
    // The operators that include the day they name, as the request does.
    { ...own, key: 'detectedAt', label: t('threatFilters:fields.found'), type: 'date', operators: ['between', 'greaterThanOrEquals', 'lessThanOrEquals'] },
    { ...own, key: 'hasIncident', label: t('threatFilters:fields.hasIncident'), type: 'boolean', operators: ['equals'] },
    { ...own, key: 'disconnected', label: t('threatFilters:fields.disconnected'), type: 'boolean', operators: ['equals'] },
  ];
}

const isWord = (known: readonly string[]) => (value: unknown): boolean => typeof value === 'string' && known.includes(value);
/** A word of the source. The comma parts a list, and the server cuts the spaces around a word. */
const isStoredWord = (value: unknown): boolean =>
  typeof value === 'string' && /^[^,\0]{1,30}$/.test(value) && value.trim() === value;

/** The parameters that take a list. */
const LISTS: ReadonlyMap<string, (value: unknown) => boolean> = new Map([
  ['state', isWord(FINDING_STATES)],
  ['severity', isWord(FINDING_SEVERITIES)],
  // The server refuses a source it does not know.
  ['source', isWord(FINDING_SOURCES)],
  ['status', isStoredWord],
]);
const isId = (value: unknown): boolean => typeof value === 'string' && UUID.test(value);
const isFlag = (value: unknown): boolean => typeof value === 'boolean';
/** The parameters that take one value. */
const SINGLES: ReadonlyMap<string, (value: unknown) => boolean> = new Map([
  ['category', (value: unknown) => typeof value === 'string' && value.trim() !== '' && value.length <= 128 && !value.includes('\0')],
  ['orgId', isId],
  ['deviceId', isId],
  ['hasIncident', isFlag],
  ['disconnected', isFlag],
]);

/** The values that a condition chooses, with "is" or "is any of". */
const chosen = ({ operator, value }: FilterCondition): unknown[] => (operator === 'in' && Array.isArray(value) ? value : [value]);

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

/** The server holds the years 1 to 9999, in UTC. */
const isHeldInstant = (moment: Date): boolean => moment.getUTCFullYear() >= 1 && moment.getUTCFullYear() <= 9999;

/** The moments that a condition on the date names; null when it names none that the list can be asked for. */
function momentsOf({ operator, value }: FilterCondition): { from?: Date; to?: Date } | null {
  const range = (operator === 'between' && typeof value === 'object' && value !== null ? value : {}) as { from?: unknown; to?: unknown };
  const first = operator === 'between' ? dateInputValue(range.from) : operator === 'greaterThanOrEquals' ? dateInputValue(value) : undefined;
  const last = operator === 'between' ? dateInputValue(range.to) : operator === 'lessThanOrEquals' ? dateInputValue(value) : undefined;
  // '' is a day that cannot be read, undefined one the operator does not have.
  if (first === '' || last === '' || (first === undefined && last === undefined)) return null;
  const moments = { ...(first ? { from: startOfDay(first) } : {}), ...(last ? { to: endOfDay(last) } : {}) };
  return Object.values(moments).every(isHeldInstant) ? moments : null;
}

/** Whether the endpoint has a parameter for the condition as it is. */
function isSendable(condition: FilterCondition): boolean {
  const { field, operator } = condition;
  if (field === 'detectedAt') return momentsOf(condition) !== null;
  const list = LISTS.get(field);
  if (list) {
    const values = chosen(condition);
    return (operator === 'equals' || operator === 'in') && values.length > 0 && values.every(list);
  }
  return operator === 'equals' && SINGLES.get(field)?.(condition.value) === true;
}

const conditionOn = (filter: FilterConditionGroup | null, field: string): FilterCondition | undefined =>
  filter?.conditions.find((entry): entry is FilterCondition => !isGroup(entry) && entry.field === field);

/** Whether every row the filter leaves is one of Breeze's own. */
function isOnlyBreeze(filter: FilterConditionGroup): boolean {
  const source = conditionOn(filter, 'source');
  return source !== undefined && isSendable(source) && chosen(source).every((value) => value === 'breeze');
}

/**
 * Whether the list can be asked for the whole filter; one rule for what the bar
 * offers and what the list accepts. With `fixed`, a condition that names another
 * organization or device than the page's is refused too.
 */
export function findingFilterSupports(t: FindingTranslate, fixed: FixedFindingScope = {}): FilterSupports {
  return (filter) => {
    const unsupported: Array<{ path: number[]; reason: string }> = [];
    const refuse = (path: number[], reason: string): void => { unsupported.push({ path, reason }); };
    const seen = new Set<string>();
    const walk = (entry: Entry, path: number[], nested: boolean): void => {
      if (isGroup(entry)) {
        if (entry.conditions.length === 0) refuse(path, t('threatFilters:refused.nested'));
        entry.conditions.forEach((c, i) => walk(c, [...path, i], true));
        return;
      }
      if (nested) return refuse(path, t('threatFilters:refused.nested'));
      if (seen.has(entry.field)) return refuse(path, t('threatFilters:refused.twice'));
      seen.add(entry.field);
      if (!isSendable(entry)) return refuse(path, t('threatFilters:refused.notHere'));
      if (entry.field === 'category' && !isOnlyBreeze(filter)) return refuse(path, t('threatFilters:refused.category'));
      const pinned = entry.field === 'orgId' ? fixed.orgId : entry.field === 'deviceId' ? fixed.deviceId : undefined;
      if (pinned && String(entry.value).toLowerCase() !== pinned.toLowerCase()) return refuse(path, t('threatFilters:refused.pinned'));
      const { from, to } = (entry.field === 'detectedAt' && momentsOf(entry)) || {};
      if (from && to && from > to) refuse(path, t('threatFilters:refused.days'));
    };
    filter.conditions.forEach((entry, i) => walk(entry, [i], isAnyOf(filter)));
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };
}

/**
 * The request for one page of the list. The filter is one that
 * `findingFilterSupports` takes. What the page is fixed to wins over a condition.
 */
export function findingRequest(state: ListQueryState, fixed: FixedFindingScope): URLSearchParams {
  const params = new URLSearchParams();
  for (const field of LISTS.keys()) {
    const condition = conditionOn(state.filter, field);
    if (condition) params.set(field, chosen(condition).join(','));
  }
  if (!params.has('state') && !params.has('status')) params.set('state', DEFAULT_FINDING_STATES.join(','));
  for (const field of SINGLES.keys()) {
    const condition = conditionOn(state.filter, field);
    if (condition) params.set(field, String(condition.value));
  }
  const found = conditionOn(state.filter, 'detectedAt');
  const { from, to } = (found && momentsOf(found)) || {};
  if (from) params.set('from', from.toISOString());
  if (to) params.set('to', to.toISOString());
  if (fixed.orgId) params.set('orgId', fixed.orgId);
  if (fixed.deviceId) params.set('deviceId', fixed.deviceId);

  const search = state.search.trim();
  if (search) params.set('search', search);
  const sort = state.sort && (FINDING_SORT_KEYS as readonly string[]).includes(state.sort.key) ? state.sort : DEFAULT_FINDING_SORT;
  params.set('sort', sort.key);
  params.set('dir', sort.dir);
  params.set('page', String(state.page));
  params.set('limit', String(state.pageSize));
  return params;
}

/** The filter of a link to the list. An empty list of values is no condition; a category needs `source: ['breeze']`. */
export function filterOf(parts: {
  source?: string[];
  state?: FindingState[];
  status?: string[];
  severity?: string[];
  category?: string;
  deviceId?: string;
  hasIncident?: boolean;
  disconnected?: boolean;
}): FilterConditionGroup {
  const { source, state, status, severity, ...singles } = parts;
  const conditions: FilterCondition[] = [];
  for (const [field, values] of Object.entries({ source, state, status, severity })) {
    if (!values || values.length === 0) continue;
    conditions.push(values.length === 1 ? { field, operator: 'equals', value: values[0]! } : { field, operator: 'in', value: [...values] });
  }
  const { category, deviceId, hasIncident, disconnected } = singles;
  for (const [field, value] of Object.entries({ category, deviceId, hasIncident, disconnected })) {
    if (value !== undefined) conditions.push({ field, operator: 'equals', value });
  }
  return { operator: 'AND', conditions };
}
