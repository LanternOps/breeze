// Addresses of the combined threat list:
//
//   /security/threats#findings.filters=<filter>&findings.q=&findings.sort=&findings.page=&findings.size=&open=<key>
//
// The prefix tells them from the old ones (`oldThreatLinks.ts`), which have
// `filters` and `q` without it. Nothing here may reach `stores/auth`
// (`linkImports.test.ts`).
import type { FilterConditionGroup, FindingKey, ListPageSize } from '@breeze/shared';
import { writeHashKeys } from '@/lib/hashParams';
import { EMPTY_LIST_HASH_STATE, writeListHash } from '../../shared/list/useListHashState';

export const THREATS_PATH = '/security/threats';
export const FINDINGS_PREFIX = 'findings';
/** The key of the finding whose drawer is open. It is not the list's own, so it has no prefix. */
export const OPEN_KEY = 'open';

/** The list with this filter; without one, its default view. `sort` is as the address has it: `detectedAt.desc`. */
export function findingsHref(filter?: FilterConditionGroup | null, opts: { sort?: string; page?: number; size?: ListPageSize } = {}): string {
  const list = writeListHash('', { ...EMPTY_LIST_HASH_STATE, filter: filter ?? null, page: opts.page ?? 1, pageSize: opts.size ?? null }, { hashPrefix: FINDINGS_PREFIX });
  return THREATS_PATH + writeHashKeys(list, { [`${FINDINGS_PREFIX}.sort`]: opts.sort ? [opts.sort] : null }, []);
}

/** The default view of the list, with the drawer of one finding open. */
export function openFindingHref(key: FindingKey): string {
  return THREATS_PATH + writeHashKeys('', { [OPEN_KEY]: [key] }, []);
}
