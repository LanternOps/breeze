// Links to the two threat lists. The Threats page (`/security/vulnerabilities`):
//
//   #filters=<filter>&q=<text>
//
// `filters` and `q` are the shared filter bar's keys; the Threats tab of
// `/security/scans` keeps the same two as `threats.filters` and `threats.q`
// (`scansHash.ts`). Links from before the bar still open the same rows:
//
//   #status=active&severity=critical&category=trojan&search=<text>
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { writeHashKeys } from '../../lib/hashParams';
import { isAnyOf, isGroup } from '../shared/filter/filterGroup';
import type { LegacyFilterKey } from '../shared/filter/legacyFilterKeys';
import { encodeListFilter, parseListHash, type ListHashOptions } from '../shared/list/useListHashState';

export const THREAT_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export const THREAT_STATUSES = ['active', 'quarantined', 'removed', 'restored'] as const;
export const THREAT_CATEGORIES = ['trojan', 'ransomware', 'malware', 'spyware', 'pup'] as const;

const is = (field: string, value: string): FilterCondition => ({ field, operator: 'equals', value });

/** An old key took one value. One nobody knows holds the list: without it, it would show every threat. */
const oneOf = (field: string, known: readonly string[]): LegacyFilterKey => (values) => {
  if (values.length === 0) return undefined;
  return values.length === 1 && known.includes(values[0]!) ? is(field, values[0]!) : null;
};

/** How the Threats page reads its address. */
export const THREATS_PAGE_LINK: ListHashOptions = {
  legacyKeys: {
    status: oneOf('status', THREAT_STATUSES),
    severity: oneOf('severity', THREAT_SEVERITIES),
    category: oneOf('category', THREAT_CATEGORIES),
    search: (values) => ({ search: values.join(',') }),
  },
};

const listKeys = (filters: string | undefined, search: string): string =>
  writeHashKeys('', { filters: filters ? [filters] : null, q: search ? [search] : null }, []);

export interface ThreatsLink {
  status?: (typeof THREAT_STATUSES)[number];
  severity?: (typeof THREAT_SEVERITIES)[number];
  category?: (typeof THREAT_CATEGORIES)[number];
  search?: string;
}

/** The hash of a link from another page (the dashboard) to the Threats page, in the short form it adopts; '' when it names nothing. */
export function encodeThreatsHash({ status, severity, category, search }: ThreatsLink): string {
  const one = (value: string | undefined) => (value ? [value] : null);
  return writeHashKeys('', { status: one(status), severity: one(severity), category: one(category), search: one(search) }, []);
}

/** The filter and the search of an address of the Threats page, old or new, and nothing else of it; '' for neither. */
export function threatsListLink(hash: string): string {
  const { filter, unreadableFilter, search } = parseListHash(hash, THREATS_PAGE_LINK);
  return listKeys(unreadableFilter ?? encodeListFilter(filter), search);
}

/** The filter without its device. One that is joined with OR stays as it is, and held. */
function withoutDevice(filter: FilterConditionGroup): FilterConditionGroup | null {
  if (isAnyOf(filter)) return filter;
  const conditions = filter.conditions.filter((entry) => isGroup(entry) || entry.field !== 'deviceId');
  return conditions.length > 0 ? { ...filter, conditions } : null;
}

/**
 * The key of a threat list that means the same in another organization: its filter
 * without the device. The search goes too, for it also looks at the names of devices.
 * A filter that cannot be read stays as it is, so the list goes on holding.
 */
export function threatsHashAcrossOrgSwitch(hash: string, link: ListHashOptions): Record<string, string[] | null> {
  const { filter, unreadableFilter } = parseListHash(hash, link);
  const kept = unreadableFilter ?? encodeListFilter(filter && withoutDevice(filter));
  return { [link.hashPrefix ? `${link.hashPrefix}.filters` : 'filters']: kept ? [kept] : null };
}
