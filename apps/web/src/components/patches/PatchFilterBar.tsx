// The shared filter bar with the patches list's own fields. The source chips
// and the source condition are one: a chip sets it.
import '@/lib/i18n';
import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { featureLabel, type FeatureKey } from '@breeze/shared';
import { usePreviewFeatures } from '../../lib/featureMaturity';
import { FilterBar } from '../shared/filter/FilterBar';
import { fieldLookup } from '../shared/filter/fieldLookup';
import type { FilterBarState, FilterSupports, PresetChip } from '../shared/filter/types';
import type { Patch } from './PatchList';
import { QUICK_SOURCES, patchListFilterFields, patchQuickFilters } from './patchListFilterCatalog';
import { countSources } from './patchListFilterQuery';

/** The ids the source chips had before they were part of the bar. */
const testIds = (part: string): string | undefined =>
  part === 'quick' ? 'patches-source-chips' : part.startsWith('quick-') && part !== 'quick-left' && part !== 'quick-right' ? `patches-filter-${part.slice('quick-'.length)}` : undefined;

export interface PatchFilterBarProps {
  state: FilterBarState;
  /** The list's own rule for what it can apply. */
  supports: FilterSupports;
  /** The patches the search finds, before the filter; null while they are not those of the list asked for. */
  found: readonly Patch[] | null;
  presetChip?: PresetChip;
}

export default function PatchFilterBar({ state, supports, found, presetChip }: PatchFilterBarProps) {
  const { t } = useTranslation('patches');
  const previewed = usePreviewFeatures();
  const fields = useMemo(() => patchListFilterFields(t), [t]);
  const { filter } = state;
  const counts = useMemo(() => found && countSources(found, filter, QUICK_SOURCES, fieldLookup(fields).holdsOne), [found, filter, fields]);
  const inBeta = useCallback((feature: FeatureKey) => featureLabel(feature, previewed) !== null, [previewed]);
  const quickFilters = useMemo(() => patchQuickFilters(t, counts, inBeta), [t, counts, inBeta]);
  return (
    <FilterBar
      state={state}
      fields={fields}
      quickFilters={quickFilters}
      supports={supports}
      search={{ scope: t('patchFilters.search') }}
      presetChip={presetChip}
      testId="patches-filter-bar"
      testIds={testIds}
    />
  );
}
