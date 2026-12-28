// The Devices list state a device group cannot hold (#13184 W3b, spec §4.2).
// A group stores a rule; the VPN facet, sort, column choice and page size are
// list state outside the rule. Save as group names the ones that are active
// under "Not saved with the group". A search and a device class without agents
// are not named here: they block saving (DeviceFilterToolbar, #15696).
import type { ListFilters } from './deviceListFilters';
import { readSortFromHash } from './deviceListSort';
import {
  COLUMN_IDS,
  DEFAULT_VISIBLE_COLUMNS,
  isColumnLocked,
  readColumnVisibility,
} from './columnVisibility';
import { DEFAULT_PAGE_SIZE, readPageSizePreference } from './pageSizePreference';


export type NotSavedListState = 'vpn' | 'sort' | 'columns' | 'pageSize';

export interface ListStateInput {
  listFilters: ListFilters;
  /** The page's URL hash, where the list keeps its sort. */
  hash: string;
}

function columnsChanged(): boolean {
  const visible = readColumnVisibility();
  const defaults = new Set([...DEFAULT_VISIBLE_COLUMNS, ...COLUMN_IDS.filter(isColumnLocked)]);
  if (visible.size !== defaults.size) return true;
  for (const id of visible) if (!defaults.has(id)) return true;
  return false;
}

/** The active list state outside the rule, in display order. */
export function activeListStateNotSaved({ listFilters, hash }: ListStateInput): NotSavedListState[] {
  const active: NotSavedListState[] = [];
  if ((listFilters.vpn ?? 'all') !== 'all') active.push('vpn');
  if (readSortFromHash(hash) !== null) active.push('sort');
  if (columnsChanged()) active.push('columns');
  if (readPageSizePreference(DEFAULT_PAGE_SIZE) !== DEFAULT_PAGE_SIZE) active.push('pageSize');
  return active;
}

export function notSavedLabel(t: (key: string) => string, key: NotSavedListState): string {
  switch (key) {
    case 'vpn':
      return t('devices:deviceGroupMenu.notSaved.vpn');
    case 'sort':
      return t('devices:deviceGroupMenu.notSaved.sort');
    case 'columns':
      return t('devices:deviceGroupMenu.notSaved.columns');
    case 'pageSize':
      return t('devices:deviceGroupMenu.notSaved.pageSize');
  }
}
