import { useRef } from 'react';
import type { FilterConditionGroup } from '@breeze/shared';

/** The same object for as long as the filter says the same, however often the URL is read again. */
export function useStableFilter(filter: FilterConditionGroup | null): FilterConditionGroup | null {
  const held = useRef(filter);
  if (held.current !== filter && JSON.stringify(held.current) !== JSON.stringify(filter)) held.current = filter;
  return held.current;
}
