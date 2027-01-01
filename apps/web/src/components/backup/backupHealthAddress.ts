import { useEffect, useState } from 'react';
import { BACKUP_HEALTH_SORTS, type BackupHealth, type BackupHealthOrder } from '@breeze/shared';

import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { URL_CHANGE_EVENT } from '@/lib/replaceUrl';
import { parseListHash } from '../shared/list/useListHashState';

/** The prefix of everything the health list keeps in the address; the list's own keys (sort, page, size) stand under it too. */
export const HEALTH_HASH_PREFIX = 'health';

export type HealthFilters = {
  health: BackupHealth | 'all';
  source: 'all' | 'breeze' | 'provider';
  search: string;
  withBackup: boolean;
};

export const NO_HEALTH_FILTERS: HealthFilters = { health: 'all', source: 'all', search: '', withBackup: true };
export const HEALTH_STATES = ['critical', 'warning', 'healthy', 'unknown'] as const satisfies readonly BackupHealth[];

const KEY = {
  health: `${HEALTH_HASH_PREFIX}.state`,
  source: `${HEALTH_HASH_PREFIX}.source`,
  search: `${HEALTH_HASH_PREFIX}.search`,
  all: `${HEALTH_HASH_PREFIX}.all`,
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
  };
}

export function writeHealthFilters(hash: string, filters: HealthFilters): string {
  return writeHashKeys(hash, {
    [KEY.health]: filters.health === 'all' ? null : [filters.health],
    [KEY.source]: filters.source === 'all' ? null : [filters.source],
    [KEY.search]: filters.search.trim() === '' ? null : [filters.search],
    [KEY.all]: filters.withBackup ? null : ['1'],
  }, []);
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
