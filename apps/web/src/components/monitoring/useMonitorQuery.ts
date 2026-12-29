import { useEffect, useState } from 'react';
import { parseListHash } from '../shared/list';
import { useListSetChange } from '../shared/list/useListSetChange';

type Query = Pick<ReturnType<typeof parseListHash>, 'filter' | 'unreadableFilter' | 'search'>;

const NONE: Query = { filter: null, search: '' };

/** The filter and the search in the list's address, for what the page draws beside the list. */
export function useMonitorQuery(): Query {
  // The address is not there on the server: it is read after the first render.
  const [query, setQuery] = useState<Query>(NONE);
  const read = () => setQuery(parseListHash(window.location.hash));
  useEffect(read, []);
  useListSetChange(read);
  return query;
}
