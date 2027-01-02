// Every address that a list of threats had before the combined one, turned into
// the address that shows the same rows there. Four pages had them:
//
//   /security/vulnerabilities  #filters=&q=, and before the filter bar #status=&severity=&category=&search=
//   /security/scans            #threats[&page=][&threat=<id>[&from=<hash of the page above>]][&threats.filters=][&threats.q=]
//   /security/edr              #sentinelone | #huntress | #other-edr
//   /incidents                 #kind=finding[&page=]
//
// Their pages are being removed, so nothing of them is imported here. Nothing
// here may reach `stores/auth` either (`linkImports.test.ts`).
import { findingKey, type FilterCondition, type FilterConditionGroup, type ListPageSize } from '@breeze/shared';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { isAnyOf, isGroup } from '../../shared/filter/filterGroup';
import type { LegacyFilterKey } from '../../shared/filter/legacyFilterKeys';
import { EMPTY_LIST_HASH_STATE, parseListHash, writeListHash, type ListHashOptions } from '../../shared/list/useListHashState';
import { ALL_STATES, THREAT_CATEGORIES, filterOf } from './findingFilters';
import { FINDING_SOURCES } from './findingLabels';
import { FINDINGS_PREFIX, OPEN_KEY, THREATS_PATH, findingsHref, openFindingHref } from './findingLinks';

const OTHER_SOURCES = FINDING_SOURCES.filter((source) => source !== 'breeze');
/** The providers of the EDR framework, the third tab of the EDR page. */
const FRAMEWORK_SOURCES = OTHER_SOURCES.filter((source) => source !== 'sentinelone' && source !== 'huntress');

const NEWEST_FIRST = { key: 'detectedAt', dir: 'desc' } as const;
/** How many rows a page had: the Threats tab, and Security Response. */
const TAB_SIZE: ListPageSize = 100;
const INCIDENTS_SIZE: ListPageSize = 25;

/** An old status in the combined list. Two of the four are Closed there, so those keep their stored word. */
const STATUS_AS: ReadonlyMap<unknown, FilterCondition> = new Map<unknown, FilterCondition>([
  ['active', { field: 'state', operator: 'equals', value: 'open' }],
  ['quarantined', { field: 'state', operator: 'equals', value: 'contained' }],
  ['removed', { field: 'status', operator: 'equals', value: 'removed' }],
  ['restored', { field: 'status', operator: 'equals', value: 'allowed' }],
]);

/** An older key took one value. One nobody knows holds the list: without it, it would show every threat. */
const oneOf = (field: string, known: readonly unknown[]): LegacyFilterKey => (values) => {
  if (values.length === 0) return undefined;
  return values.length === 1 && known.includes(values[0]) ? { field, operator: 'equals', value: values[0]! } : null;
};

/** How the old Threats page read its address. */
const PAGE_LINK: ListHashOptions = {
  legacyKeys: {
    status: oneOf('status', [...STATUS_AS.keys()]),
    severity: oneOf('severity', ['critical', 'high', 'medium', 'low']),
    category: oneOf('category', THREAT_CATEGORIES),
    search: (values) => ({ search: values.join(',') }),
  },
};
const PAGE_KEYS = ['filters', 'q', 'status', 'severity', 'category', 'search'];

const SCANS_TABS = ['scans', 'threats', 'sweeps'];
/** How the Threats tab of the scans page kept its list. */
const TAB_LINK: ListHashOptions = { hashPrefix: 'threats', knownTabs: SCANS_TABS };

const pageOf = (value: string | undefined): number => (/^[1-9]\d{0,5}$/.test(value ?? '') ? Number(value) : 1);

/**
 * The filter that leaves the same rows. A condition that the old list refused
 * stays in a form that the new one refuses too, and names what it was.
 */
function translated(filter: FilterConditionGroup | null): FilterConditionGroup {
  const { conditions: breeze } = filterOf({ source: ['breeze'] });
  const { conditions: allStates } = filterOf({ state: ALL_STATES });
  // "Any of" several was refused; as a group inside the filter it still is.
  const entries = filter === null ? [] : isAnyOf(filter) ? [filter] : filter.conditions;
  const isStatus = (entry: (typeof entries)[number]) => !isGroup(entry) && entry.field === 'status';
  // Two were refused as well. Turned into a state and a stored word they would be taken.
  const readable = entries.filter(isStatus).length === 1;
  const own = entries.map((entry) => {
    if (isGroup(entry) || entry.field !== 'status') return entry;
    const meant = readable && entry.operator === 'equals' ? STATUS_AS.get(entry.value) : undefined;
    // Under a name the new list does not have: its `status` takes any word, and `state` would take "closed".
    return meant ?? { ...entry, field: 'oldStatus' };
  });
  return { operator: 'AND', conditions: [...breeze, ...own, ...(entries.some(isStatus) ? [] : allStates)] };
}

/** The list of Breeze's own threats that an old address describes; null for one that names no filter, search or later page. */
function oldList(hash: string, link: ListHashOptions, place: { page: number; size: ListPageSize | null }): string | null {
  const { filter, unreadableFilter, search } = parseListHash(hash, link);
  if (filter === null && unreadableFilter === undefined && search === '' && place.page === 1) return null;
  return writeListHash('', {
    ...EMPTY_LIST_HASH_STATE,
    ...(unreadableFilter === undefined ? { filter: translated(filter) } : { unreadableFilter }),
    search,
    // Written out, also where it is the default: a person can have an order and a size of their own.
    sort: NEWEST_FIRST,
    page: place.page,
    pageSize: place.size,
  }, { hashPrefix: FINDINGS_PREFIX });
}

const oldPageList = (hash: string): string | null => oldList(hash, PAGE_LINK, { page: 1, size: null });

function fromScans(hash: string): string | null {
  const { tab, params } = parseHashGrammar(hash, SCANS_TABS);
  if (tab !== 'threats') return null;
  const threat = params['threat']?.[0];
  const from = threat && params['from']?.[0];
  const list = from ? oldPageList(from) : oldList(hash, TAB_LINK, { page: pageOf(params['page']?.[0]), size: TAB_SIZE });
  if (!threat) return THREATS_PATH + (list ?? '');
  const key = findingKey('breeze', threat);
  return list === null ? openFindingHref(key) : THREATS_PATH + writeHashKeys(list, { [OPEN_KEY]: [key] }, []);
}

function fromEdr(hash: string): string {
  const newest = { sort: `${NEWEST_FIRST.key}.${NEWEST_FIRST.dir}` };
  const tab = hash.replace(/^#/, '');
  if (tab === 'sentinelone' || tab === 'huntress') return findingsHref(filterOf({ source: [tab], state: ALL_STATES }), newest);
  // It opened on what is open or in progress, as a filter without a state does.
  if (tab === 'other-edr') return findingsHref(filterOf({ source: FRAMEWORK_SOURCES }), newest);
  return findingsHref(filterOf({ source: OTHER_SOURCES }));
}

function fromIncidents(hash: string): string | null {
  const { params } = parseHashGrammar(hash, []);
  if (params['kind']?.[0] !== 'finding') return null;
  return findingsHref(filterOf({ source: OTHER_SOURCES, state: ALL_STATES, hasIncident: false, disconnected: true }), {
    sort: 'severity.desc', page: pageOf(params['page']?.[0]), size: INCIDENTS_SIZE,
  });
}

/**
 * The address in the combined threat list that shows what an old one showed;
 * null when the address is no old one for threats, or one of the new list.
 * `/security/threats` is read as the old Threats page, whose hash the browser
 * keeps over the redirect, but only when the hash has a key of that page.
 */
export function threatsHrefFromOld(path: string, hash: string): string | null {
  const { params } = parseHashGrammar(hash, []);
  if (Object.keys(params).some((key) => key === OPEN_KEY || key.startsWith(`${FINDINGS_PREFIX}.`))) return null;
  switch (path.replace(/\/+$/, '')) {
    case THREATS_PATH:
      return PAGE_KEYS.some((key) => key in params) ? THREATS_PATH + (oldPageList(hash) ?? '') : null;
    case '/security/vulnerabilities':
      return THREATS_PATH + (oldPageList(hash) ?? '');
    case '/security/scans':
      return fromScans(hash);
    case '/security/edr':
      return fromEdr(hash);
    case '/incidents':
      return fromIncidents(hash);
    default:
      return null;
  }
}
