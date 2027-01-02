import { useCallback, useMemo, useState } from 'react';
import type { ListFilterHashState } from '../shared/filter/useListFilterHash';

/**
 * A list's filter state whose search never reaches the address: for a list in
 * which the text typed or pasted can itself be a secret. The filter, the order
 * and the page stay in the address.
 */
export function useUnlinkedSearch(state: ListFilterHashState): ListFilterHashState {
  const [search, setText] = useState('');
  const { setSearch: writeSearch, clearFilters: clearAddress, replace: replaceAddress } = state;
  const setSearch = useCallback((text: string) => {
    setText(text);
    // Takes the page, a place in other rows, out of the address; the text is not written.
    writeSearch('');
  }, [writeSearch]);
  const clearFilters = useCallback(() => { setText(''); clearAddress(); }, [clearAddress]);
  const replace = useCallback<ListFilterHashState['replace']>((next) => {
    setText(next.search);
    replaceAddress({ filter: next.filter, search: '' });
  }, [replaceAddress]);
  return useMemo(() => ({ ...state, search, setSearch, clearFilters, replace }), [state, search, setSearch, clearFilters, replace]);
}
