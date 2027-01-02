import type { FilterCondition } from '@breeze/shared';
import { EMPTY_LIST_HASH_STATE, writeListHash } from '../shared/list/useListHashState';

/** The address of a page's device list under one condition: that of the tile whose number links there. Null: the whole list. */
export function securityListHref(path: string, condition: FilterCondition | null): string {
  // A hash of its own also for the whole list: on the page itself it takes the filter off.
  if (!condition) return `${path}#class=agent`;
  return `${path}${writeListHash('', { ...EMPTY_LIST_HASH_STATE, filter: { operator: 'AND', conditions: [condition] } })}`;
}
