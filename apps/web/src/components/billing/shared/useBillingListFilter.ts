import type { LegacyFilterKeys } from '../../shared/filter/legacyFilterKeys';
import type { FilterSupports } from '../../shared/filter/types';
import { useListFilterHash } from '../../shared/filter/useListFilterHash';
import { SEARCH_MAX_LENGTH } from './usePagedBillingList';

/** The filter and search of a billing list, from its address. A search longer than the endpoints take is cut, in the box too. */
export function useBillingListFilter(options: { hashPrefix?: string; legacyKeys: LegacyFilterKeys; supports: FilterSupports }) {
  const state = useListFilterHash(options);
  return { ...state, search: state.search.slice(0, SEARCH_MAX_LENGTH) };
}
