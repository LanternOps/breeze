import { useCallback } from 'react';
import { useHashState } from '../../lib/useHashState';
import type { QuickFilter } from '../devices/DeviceFilterToolbar';
import { parseListHash, writeListHash } from '../shared/list/useListHashState';
import { useListSetChange } from '../shared/list/useListSetChange';
import { ONEDRIVE_TILE_QUICK_FILTERS, type OneDriveTileKey } from './onedriveDeviceList';

type FilterTile = Exclude<OneDriveTileKey, 'total'>;
const TILES = Object.keys(ONEDRIVE_TILE_QUICK_FILTERS) as FilterTile[];

/**
 * The tiles as filters of the list, through the list's own address. A tile
 * counts every listed device under its quick filter, so choosing one takes the
 * search and the other filters off: the list then has the tile's number of
 * rows. The sort and the page size stay.
 */
export function useOneDriveTileFilter(quickFilters: readonly QuickFilter[]) {
  const [hash, setHash] = useHashState('', (raw) => raw);
  // The list writes its own filters in place, which fires no `hashchange`.
  useListSetChange(() => setHash(window.location.hash.replace(/^#/, '')));

  const conditionOf = useCallback(
    (tile: FilterTile) => quickFilters.find((filter) => filter.id === ONEDRIVE_TILE_QUICK_FILTERS[tile])?.condition,
    [quickFilters],
  );

  const { filter, unreadableFilter, search, groupIds } = parseListHash(hash);
  const only = !unreadableFilter && search === '' && groupIds.length === 0 && filter?.conditions.length === 1
    ? JSON.stringify(filter.conditions[0])
    : null;
  const active = only === null ? null : TILES.find((tile) => JSON.stringify(conditionOf(tile)) === only) ?? null;

  const show = (tile: FilterTile | null) => {
    const { sort, pageSize } = parseListHash(window.location.hash);
    const condition = tile ? conditionOf(tile) : undefined;
    // A new history entry, so Back returns to the list as it was.
    window.location.hash = writeListHash(window.location.hash, {
      filter: condition ? { operator: 'AND', conditions: [condition] } : null,
      groupIds: [],
      search: '',
      sort,
      page: 1,
      pageSize,
      // Every tile counts the page's own class of devices.
      cls: null,
    });
  };

  return {
    active,
    clear: () => show(null),
    toggle: (tile: FilterTile) => show(active === tile ? null : tile),
  };
}
