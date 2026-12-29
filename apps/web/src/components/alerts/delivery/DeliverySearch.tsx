// The search over one part of the delivery page, kept in the address.
import { useTranslation } from 'react-i18next';
import { SearchBox } from '../../shared/filter/SearchBox';
import { useDeliveryHashKey } from './useDeliveryHash';

/** The rows whose texts hold what was typed. `textsOf`: what a row reads as; the search looks in each on its own. */
export function useDeliverySearch<T>(key: 'ruleq' | 'policyq', rows: readonly T[], textsOf: (row: T) => ReadonlyArray<string | null | undefined>) {
  const [search, setSearch] = useDeliveryHashKey(key);
  const needle = search.trim().toLowerCase();
  const shown = needle === '' ? [...rows] : rows.filter((row) => textsOf(row).some((text) => text?.toLowerCase().includes(needle)));
  return { search, setSearch, shown, total: rows.length, searching: needle !== '' };
}

export function DeliverySearch({ state, scope, testId }: { state: ReturnType<typeof useDeliverySearch>; scope: string; testId: string }) {
  const { t } = useTranslation('alerts');
  // Nothing to find, and nothing typed that would have to be cleared.
  if (state.total === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border bg-card px-3 py-1.5">
      <SearchBox value={state.search} onChange={state.setSearch} scope={scope} wait={false} testId={testId} />
      {/* Mounted before it has words, so that they are announced. */}
      <p role="status" data-testid={`${testId}-count`} className="text-xs text-muted-foreground empty:hidden">
        {state.searching && t('deliveryPage.search.shown', { shown: state.shown.length, total: state.total })}
      </p>
    </div>
  );
}
