import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterBar } from '../../shared/filter/FilterBar';
import type { ListToolbarApi } from '../../shared/list/ObjectList';
import { softwareTitleFilterFields, softwareTitleQuickFilters } from './titleFilterCatalog';
import { asOneChoice, supportsSoftwareTitleFilter } from './titleFilterQuery';

/** Test ids the search and the status chips had before the shared bar. */
function testIds(part: string): string | undefined {
  if (part === 'search') return 'software-titles-search';
  if (part === 'quick') return 'software-titles-status-filter';
  // The strip's scroll buttons are `quick-left` and `quick-right`.
  if (part.startsWith('quick-') && part !== 'quick-left' && part !== 'quick-right') return `software-titles-status-filter-${part.slice('quick-'.length)}`;
  return undefined;
}

export interface TitleFilterBarProps {
  api: ListToolbarApi;
  /** Whether the rows on screen are those of the filter and the search. */
  onRowsCurrent(current: boolean): void;
}

/** The shared filter bar over the software titles: search, the four policy statuses and the Policy Status field. */
export function TitleFilterBar({ api, onRowsCurrent }: TitleFilterBarProps) {
  const { t } = useTranslation('policies');
  const fields = useMemo(() => softwareTitleFilterFields(t), [t]);
  const quickFilters = useMemo(() => softwareTitleQuickFilters(t), [t]);
  const filter = useMemo(() => asOneChoice(api.filter), [api.filter]);
  const { rowsCurrent } = api;
  useEffect(() => onRowsCurrent(rowsCurrent), [onRowsCurrent, rowsCurrent]);

  return (
    <FilterBar
      state={{ ...api, filter }}
      fields={fields}
      quickFilters={quickFilters}
      supports={supportsSoftwareTitleFilter}
      // The list waits after the last key itself.
      search={{ scope: t('inventoryFilters.search'), wait: false }}
      // The endpoint takes one choice of statuses.
      advanced={false}
      testId="software-titles-filter-bar"
      testIds={testIds}
    />
  );
}
