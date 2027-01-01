// The address that the EDR page had (`/security/edr`), which still opens the same
// findings in the threat list (`threats/oldThreatLinks.ts`).
import type { FilterCondition } from '@breeze/shared';
import { encodeListFilter } from '../../shared/list/listFilterCodec';

export type EdrTab = 'sentinelone' | 'huntress' | 'other-edr';

/** The hash that opens a tab with this filter and, with `open`, one finding by its id in Breeze. */
export function edrHash(tab: EdrTab, { conditions = [], search, open }: { conditions?: FilterCondition[]; search?: string; open?: string }): string {
  const filters = encodeListFilter({ operator: 'AND', conditions });
  return [
    tab,
    ...(filters ? [`filters=${encodeURIComponent(filters)}`] : []),
    ...(search ? [`q=${encodeURIComponent(search)}`] : []),
    ...(open ? [`open=${encodeURIComponent(open)}`] : []),
  ].join('&');
}
