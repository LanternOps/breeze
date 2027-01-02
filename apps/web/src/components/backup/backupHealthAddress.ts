import { useEffect, useState } from 'react';
import {
  BACKUP_HEALTH_SORTS, BACKUP_STATUS_BUCKET_MEMBERS, EXTERNAL_BACKUP_STATUSES, type BackupHealth, type BackupHealthOrder, type BackupRecency, type BackupStatusBucketId, type ExternalBackupStatus,
} from '@breeze/shared';

import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { URL_CHANGE_EVENT } from '@/lib/replaceUrl';
import { parseListHash } from '../shared/list/useListHashState';
import { partOfStatusBucket, RECENCY_BUCKETS, STATUS_BUCKETS, type BarPart } from './backupHealthBuckets';

/** The prefix of everything the health list keeps in the address; the list's own keys (sort, page, size) stand under it too. */
export const HEALTH_HASH_PREFIX = 'health';

export type HealthFilters = {
  health: BackupHealth | 'all';
  source: 'all' | 'breeze' | 'provider';
  search: string;
  withBackup: boolean;
  /** What a part of a bar counts; none of them: no such filter. */
  lastStatus: readonly ExternalBackupStatus[];
  recency: readonly BackupRecency[];
};

export const NO_HEALTH_FILTERS: HealthFilters = { health: 'all', source: 'all', search: '', withBackup: true, lastStatus: [], recency: [] };
/** The filters that list every backup of the parts "Unsuccessful" and "Completed with errors". */
export const UNSUCCESSFUL_FILTERS: HealthFilters = {
  ...NO_HEALTH_FILTERS, lastStatus: [...BACKUP_STATUS_BUCKET_MEMBERS.unsuccessful, ...BACKUP_STATUS_BUCKET_MEMBERS.completed_with_errors],
};
export const HEALTH_STATES = ['critical', 'warning', 'healthy', 'unknown'] as const satisfies readonly BackupHealth[];

const KEY = {
  health: `${HEALTH_HASH_PREFIX}.state`,
  source: `${HEALTH_HASH_PREFIX}.source`,
  search: `${HEALTH_HASH_PREFIX}.search`,
  all: `${HEALTH_HASH_PREFIX}.all`,
  lastStatus: `${HEALTH_HASH_PREFIX}.lastStatus`,
  recency: `${HEALTH_HASH_PREFIX}.recency`,
};

/** The filters the address names; a value that is none of ours is left out. */
export function healthFiltersOfHash(hash: string): HealthFilters {
  const { params } = parseHashGrammar(hash, []);
  const source = params[KEY.source]?.[0];
  return {
    health: HEALTH_STATES.find((state) => state === params[KEY.health]?.[0]) ?? 'all',
    source: source === 'breeze' || source === 'provider' ? source : 'all',
    search: params[KEY.search]?.join(',') ?? '',
    withBackup: params[KEY.all]?.[0] !== '1',
    lastStatus: (params[KEY.lastStatus] ?? []).flatMap((value) => EXTERNAL_BACKUP_STATUSES.find((known) => known === value) ?? []),
    recency: (params[KEY.recency] ?? []).flatMap((value) => RECENCY_BUCKETS.find((known) => known === value) ?? []),
  };
}

export function writeHealthFilters(hash: string, filters: HealthFilters): string {
  return writeHashKeys(hash, {
    [KEY.health]: filters.health === 'all' ? null : [filters.health],
    [KEY.source]: filters.source === 'all' ? null : [filters.source],
    [KEY.search]: filters.search.trim() === '' ? null : [filters.search],
    [KEY.all]: filters.withBackup ? null : ['1'],
    [KEY.lastStatus]: filters.lastStatus.length > 0 ? [...filters.lastStatus] : null,
    [KEY.recency]: filters.recency.length > 0 ? [...filters.recency] : null,
  }, []);
}

/** The address of the list with these filters, on its first page. */
export const healthListHash = (hash: string, filters: HealthFilters): string =>
  writeHashKeys(writeHealthFilters(hash, filters), { [`${HEALTH_HASH_PREFIX}.page`]: null }, []);

/**
 * The filters that list exactly the rows a part counts: the bars already count
 * within the chosen filters, so a part narrows them. Null when the list shows
 * nothing but these rows already, or can show none of them.
 */
export function narrowToPart(filters: HealthFilters, part: BarPart): HealthFilters | null {
  const within = <T,>(chosen: readonly T[], counted: readonly T[] | undefined) =>
    (!counted ? chosen : chosen.length === 0 ? counted : chosen.filter((value) => counted.includes(value)));
  const next = { ...filters, lastStatus: within(filters.lastStatus, part.lastStatus), recency: within(filters.recency, part.recency) };
  // A list without a value means every value: it would be wider than the part.
  if ((part.lastStatus && next.lastStatus.length === 0) || (part.recency && next.recency.length === 0)) return null;
  const same = next.lastStatus.length === filters.lastStatus.length && next.recency.length === filters.recency.length;
  return same ? null : next;
}

/**
 * The part of the status bar that the filters are or lie within, if there is one. `ages`: those that belong to the
 * part. The filters can name fewer of them, as "Never" within "No recent backup".
 */
export function statusPartOf({ lastStatus, recency }: HealthFilters): { id: BackupStatusBucketId; ages?: readonly BackupRecency[] } | null {
  const sameSet = <T,>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((value) => b.includes(value));
  for (const { id } of STATUS_BUCKETS) {
    const part = partOfStatusBucket(id);
    const within = !part.recency || (recency.length > 0 && recency.every((age) => part.recency?.includes(age)));
    if (within && sameSet(lastStatus, part.lastStatus ?? [])) return { id, ages: part.recency };
  }
  return null;
}

/** How many rows must be there for the page of the list that the address names. */
export function healthRowsNeeded(hash: string): number {
  const { page, pageSize } = parseListHash(hash, { hashPrefix: HEALTH_HASH_PREFIX });
  return page * (pageSize ?? 50);
}

/** The order until a person picks one: by name, as a list without an order is read by eye. */
const DEFAULT_ORDER: BackupHealthOrder = { sort: 'device', order: 'asc' };

/** The order that the address names; one that the list does not know is the default one. */
export function healthOrderOfHash(hash: string): BackupHealthOrder {
  const named = parseListHash(hash, { hashPrefix: HEALTH_HASH_PREFIX }).sort;
  const sort = BACKUP_HEALTH_SORTS.find((key) => key === named?.key);
  return named && sort ? { sort, order: named.dir } : DEFAULT_ORDER;
}

/**
 * The order and the page that the address names, as text that changes with them. The shared list writes
 * both without a `hashchange`, so this follows the notice of `replaceUrl` as well. Empty until the address was read.
 */
export function useHealthAddress(): { order: string; page: string } {
  const [address, setAddress] = useState({ order: '', page: '' });
  useEffect(() => {
    const read = () => {
      const { hash } = window.location;
      const { sort, order } = healthOrderOfHash(hash);
      const page = String(parseListHash(hash, { hashPrefix: HEALTH_HASH_PREFIX }).page);
      setAddress((now) => (now.order === `${sort}.${order}` && now.page === page ? now : { order: `${sort}.${order}`, page }));
    };
    read();
    window.addEventListener(URL_CHANGE_EVENT, read);
    window.addEventListener('hashchange', read);
    return () => {
      window.removeEventListener(URL_CHANGE_EVENT, read);
      window.removeEventListener('hashchange', read);
    };
  }, []);
  return address;
}
