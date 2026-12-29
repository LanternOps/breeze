// What the backup job list's filter means, and how the list is kept in the
// address of the backup page:
//
//   #[overview&]filters=<filter>[&q=<search>][&job=<id>][&sort=…&page=…&size=…]
//
// GET /backup/jobs gives every job of the organization, so the filter is
// applied in the browser and any AND / OR of its conditions can be. `job` names
// the open job; it is no part of the filter. The list had keys of its own
// before the shared filter bar (`class=<status>`, `config=<name>`): links with
// them still open and are rewritten to the one form.
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { isAnyOf, isGroup } from '../shared/filter/filterGroup';
import type { LegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import type { FilterSupports } from '../shared/filter/types';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import type { ListQueryState } from '../shared/list/types';
import { parseListHash } from '../shared/list/useListHashState';
import { JOB_STATUSES } from './backupJobFilterCatalog';

type Entry = FilterConditionGroup['conditions'][number];

const isStatus = (value: unknown): boolean => (JOB_STATUSES as readonly unknown[]).includes(value);

/** Whether the list can apply the condition as it is. */
function isApplicable({ field, operator, value }: FilterCondition): boolean {
  if (field === 'status' && operator === 'in') return Array.isArray(value) && value.length > 0 && (value as unknown[]).every(isStatus);
  if (operator !== 'equals') return false;
  if (field === 'status') return isStatus(value);
  return field === 'config' && typeof value === 'string' && value.trim() !== '';
}

/** One rule for what the bar offers and what the list accepts. `reason` is translated. */
export const backupJobFilterSupports = (reason: string): FilterSupports => (filter) => {
  const unsupported: Array<{ path: number[]; reason: string }> = [];
  const walk = (entry: Entry, path: number[]): void => {
    if (isGroup(entry)) entry.conditions.forEach((c, i) => walk(c, [...path, i]));
    else if (!isApplicable(entry)) unsupported.push({ path, reason });
  };
  walk(filter, []);
  return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
};

export interface FilteredJob {
  status: string;
  configName: string;
  deviceName: string;
  deviceHostname?: string | null;
}

function meets(job: FilteredJob, entry: Entry): boolean {
  if (isGroup(entry)) {
    return entry.operator === 'OR' ? entry.conditions.some((c) => meets(job, c)) : entry.conditions.every((c) => meets(job, c));
  }
  const own = entry.field === 'status' ? job.status : job.configName;
  // A link can hold `in` without a list: `supports` holds the list then, but the rows are still asked.
  return entry.operator === 'in' ? Array.isArray(entry.value) && (entry.value as unknown[]).includes(own) : own === entry.value;
}

/** Whether the job is in the list, for any filter a link can hold; one that `backupJobFilterSupports` refuses is not shown. */
export function matchesBackupJob(job: FilteredJob, { filter, search }: Pick<ListQueryState, 'filter' | 'search'>): boolean {
  const query = search.trim().toLowerCase();
  const found = query === '' || [job.deviceName, job.deviceHostname ?? '', job.configName].some((text) => text.toLowerCase().includes(query));
  return found && (filter === null || meets(job, filter));
}

const equals = (field: string, value: string): FilterCondition => ({ field, operator: 'equals', value });

/** The list's own keys before `filters`. A key without a value never narrowed the list. */
export const BACKUP_JOBS_LEGACY_KEYS: LegacyFilterKeys = {
  class: (values) => {
    if (values.length === 0) return undefined;
    return values.length === 1 && isStatus(values[0]) ? equals('status', values[0]!) : null;
  },
  // Every job whose configuration has this name; a comma written plainly belongs to the name.
  config: (values) => {
    if (values.length === 0) return undefined;
    const name = values.join(',');
    return name.trim() === '' ? null : equals('config', name);
  },
};

export const BACKUP_JOBS_HASH = { legacyKeys: BACKUP_JOBS_LEGACY_KEYS };

/** The job the address names, or null. */
export const jobOfHash = (hash: string): string | null => parseHashGrammar(hash, []).params['job']?.[0] ?? null;

/** What the full job list keeps in the address, the open job aside. */
const LIST_KEYS = ['q', 'class', 'config', 'filters', 'group', 'sort', 'page', 'size'];
export const JOB_LIST_KEYS = ['job', ...LIST_KEYS];

/**
 * A link to one job that is opened over the list on screen says nothing about
 * the list: its filter, search and order (in `before`) stay. A link that names
 * any of them is followed as it is.
 */
export function keepListOnJobLink(hash: string, before: string): string {
  const { params } = parseHashGrammar(hash, []);
  if (!params['job'] || LIST_KEYS.some((key) => params[key])) return hash;
  const shown = parseHashGrammar(before, []).params;
  return writeHashKeys(hash, Object.fromEntries(LIST_KEYS.filter((key) => shown[key]).map((key) => [key, shown[key]!])), []);
}

const namesConfig = (entry: Entry): boolean => (isGroup(entry) ? entry.conditions.some(namesConfig) : entry.field === 'config');

/**
 * What of the list's address means the same in another organization, or null: a
 * status does, a configuration, a search for a device and a job do not. A filter
 * that cannot be read is kept as it is, so the list goes on holding.
 */
export function jobListAcrossOrgSwitch(hash: string): string | null {
  const { filter, unreadableFilter } = parseListHash(hash, BACKUP_JOBS_HASH);
  // An "any of" that names a configuration cannot lose it: the rest alone would say something else.
  const entries: Entry[] = filter === null ? [] : isAnyOf(filter) ? [filter] : filter.conditions;
  const rest = entries.filter((entry) => !namesConfig(entry));
  const only = rest.length === 1 ? rest[0]! : null;
  // One group that is left is the filter itself: inside another one it could be edited in Advanced only.
  const kept = unreadableFilter ?? encodeListFilter(only && isGroup(only) ? only : { operator: 'AND', conditions: rest });
  return writeHashKeys('', { filters: kept ? [kept] : null }, []).replace(/^#/, '') || null;
}
