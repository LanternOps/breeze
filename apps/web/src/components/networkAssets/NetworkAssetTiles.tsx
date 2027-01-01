// The numbers above a network asset list. Each is a filter of the list below it.
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import type { FilterConditionGroup } from '@breeze/shared';
import { formatNumber } from '@/lib/i18n/format';
import { StatCard } from '../billing/shared/StatCard';
import { sameFilter } from '../devices/deviceGroupMenuData';
import type { ListFilterHashState } from '../shared/filter/useListFilterHash';
import { MissingValue } from '../shared/states';

export interface AssetTile {
  id: string;
  label: string;
  /** Null when the number could not be read; the tile still filters. */
  count: number | null;
  /** The number is still being read: a missing one is not called a failure yet. */
  loading?: boolean;
  tone?: 'default' | 'destructive';
  /** What a press sets; null shows everything. */
  filter: FilterConditionGroup | null;
  /** Why the tile cannot be pressed now. */
  disabledReason?: string;
}

/** An empty filter is no filter. */
const set = (filter: FilterConditionGroup | null) => (filter && filter.conditions.length > 0 ? filter : null);

/**
 * A press replaces filter and search, so that the list holds as many rows as
 * the tile says; a press on the active one clears both. Active is the tile
 * whose filter is exactly the list's, with no search.
 */
export function NetworkAssetTiles({ tiles, filterState }: { tiles: readonly AssetTile[]; filterState: ListFilterHashState }) {
  const { t } = useTranslation(['networkAssets', 'common']);
  const { ready, unreadable, filter: shown, search } = filterState;

  const valueOf = ({ count, loading, disabledReason }: AssetTile) => {
    if (count !== null) return formatNumber(count);
    if (loading && !disabledReason) return <span className="text-sm font-normal text-muted-foreground">{t('common:states.loading')}</span>;
    return <MissingValue reason="unknown" hint={disabledReason ?? t('networkAssets:tiles.unknownCount')} />;
  };

  return (
    <div role="group" aria-label={t('networkAssets:tableLabel')} className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5" data-testid="network-assets-tiles">
      {tiles.map((tile) => {
        const { id, label, count, tone, filter, disabledReason } = tile;
        const active = ready && !unreadable && search === '' && sameFilter(set(shown), set(filter));
        return (
          <StatCard
            key={id}
            label={label}
            value={valueOf(tile)}
            tone={tone}
            // Beside a missing number the reason is said there.
            hint={count === null ? undefined : disabledReason}
            onClick={disabledReason ? undefined : () => (active ? filterState.clearFilters() : filterState.replace({ filter, search: '' }))}
            active={active}
            testId={`network-assets-tile-${id}`}
          />
        );
      })}
    </div>
  );
}

export default NetworkAssetTiles;
