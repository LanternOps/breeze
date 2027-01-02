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
import { deviceLabelWithHostname } from '@/lib/deviceDisplayLabel';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { isAnyOf, isGroup } from '../shared/filter/filterGroup';
import type { LegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import type { FilterSupports } from '../shared/filter/types';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import type { ListQueryState } from '../shared/list/types';
import { parseListHash } from '../shared/list/useListHashState';
import { JOB_STATUSES } from './backupJobFilterCatalog';
import { asksForKnownValues, meetsValueFilter, valueFilterSupports } from './valueFilter';

type Entry = FilterConditionGroup['conditions'][number];

const isStatus = (value: unknown): boolean => (JOB_STATUSES as readonly unknown[]).includes(value);

/** Whether the list can apply the condition as it is. */
function isApplicable(condition: FilterCondition): boolean {
  if (condition.field === 'status') return asksForKnownValues(condition, isStatus);
  return (condition.field === 'config' || condition.field === 'device') && condition.operator === 'equals'
    && typeof condition.value === 'string' && condition.value.trim() !== '';
}

/** One rule for what the bar offers and what the list accepts. `reason` is translated. */
export const backupJobFilterSupports = (reason: string): FilterSupports => valueFilterSupports(isApplicable, reason);

export interface FilteredJob {
  deviceId?: string | null;
  status: string;
  configName: string;
  deviceName: string;
  deviceHostname?: string | null;
}

const valueOf = (job: FilteredJob, field: string): unknown =>
  (field === 'status' ? job.status : field === 'device' ? job.deviceId : job.configName);

/** Whether the job is in the list, for any filter a link can hold; one that `backupJobFilterSupports` refuses is not shown. */
export function matchesBackupJob(job: FilteredJob, { filter, search }: Pick<ListQueryState, 'filter' | 'search'>): boolean {
  const query = search.trim().toLowerCase();
  const found = query === '' || [job.deviceName, job.deviceHostname ?? '', job.configName].some((text) => text.toLowerCase().includes(query));
  return found && (filter === null || meetsValueFilter(filter, (field) => valueOf(job, field)));
}

/** `name` is null when no job carries one. */
export interface JobDevice { id: string; name: string | null }

/** The devices that the jobs ran on, each once, by name. */
export function devicesOfJobs(jobs: readonly Pick<FilteredJob, 'deviceId' | 'deviceName' | 'deviceHostname'>[]): JobDevice[] {
  const byId = new Map<string, JobDevice>();
  for (const { deviceId, deviceName, deviceHostname } of jobs) {
    if (!deviceId || byId.get(deviceId)?.name) continue;
    // The list shows the start of the id where the answer has no name.
    const named = deviceName !== deviceId.slice(0, 8);
    byId.set(deviceId, { id: deviceId, name: named ? deviceLabelWithHostname(deviceName, deviceHostname) || null : null });
  }
  return [...byId.values()].sort((a, b) => (a.name === null ? 1 : b.name === null ? -1 : a.name.localeCompare(b.name)));
}

const equals = (field: string, value: string): FilterCondition => ({ field, operator: 'equals', value });

/** The address on the backup page, without the leading `#`, of the job list with the jobs of one device. */
export function jobsOfDeviceHash(deviceId: string): string {
  const filter = encodeListFilter({ operator: 'AND', conditions: [equals('device', deviceId)] });
  return writeHashKeys('#overview', { filters: filter ? [filter] : null }, ['overview']).slice(1);
}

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

/** Whether the entry names something that only one organization has. */
const namesOwnRecord = (entry: Entry): boolean =>
  (isGroup(entry) ? entry.conditions.some(namesOwnRecord) : entry.field === 'config' || entry.field === 'device');

/**
 * What of the list's address means the same in another organization, or null: a
 * status does, a device, a configuration, a search and a job do not. A filter
 * that cannot be read is kept as it is, so the list goes on holding.
 */
export function jobListAcrossOrgSwitch(hash: string): string | null {
  const { filter, unreadableFilter } = parseListHash(hash, BACKUP_JOBS_HASH);
  // An "any of" that names one of these cannot lose it: the rest alone would say something else.
  const entries: Entry[] = filter === null ? [] : isAnyOf(filter) ? [filter] : filter.conditions;
  const rest = entries.filter((entry) => !namesOwnRecord(entry));
  const only = rest.length === 1 ? rest[0]! : null;
  // One group that is left is the filter itself: inside another one it could be edited in Advanced only.
  const kept = unreadableFilter ?? encodeListFilter(only && isGroup(only) ? only : { operator: 'AND', conditions: rest });
  return writeHashKeys('', { filters: kept ? [kept] : null }, []).replace(/^#/, '') || null;
}
