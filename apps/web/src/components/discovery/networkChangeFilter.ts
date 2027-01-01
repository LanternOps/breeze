// The filter of the network changes: what the bar shows, what the server is
// asked, and the keys the addresses of this list used before.
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { heldDateTimeInstant } from '@/lib/filterDateTime';
import { legacyKey } from '../networkAssets/legacyAssetKeys';
import { valueOfField } from '../patches/oneValueFilter';
import { isAnyOf, isGroup } from '../shared/filter/filterGroup';
import type { LegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import type { FilterBarState } from '../shared/filter/types';
import { decodeListFilter, encodeListFilter } from '../shared/list/listFilterCodec';
import { anyOne, oldKeyOf, oneOf } from './discoveryListFilter';
import { readDiscoveryFilters, type DiscoveryFilters } from './discoveryHash';
import { NETWORK_EVENT_TYPES } from './networkTypes';

export const CHANGES_PREFIX = 'changes';
export const CHANGE_STATES = ['unacknowledged', 'acknowledged', 'all'] as const;

/** The start time as the server is asked for it; null outside the years that the field takes (0002 is a year still being typed). */
export function sinceInstant(value: unknown): string | null {
  const date = heldDateTimeInstant(value);
  const year = date?.getFullYear();
  return date && year !== undefined && year >= 1970 && year <= 9999 ? date.toISOString() : null;
}

/** What the server can be asked: each field once, all of them together. */
export const CHANGE_RULES = {
  state: oneOf(CHANGE_STATES),
  type: oneOf(NETWORK_EVENT_TYPES),
  profile: anyOne,
  baseline: anyOne,
  since: { operator: 'greaterThanOrEquals', takes: (value: string) => sinceInstant(value) !== null },
} as const;

const stateIs = (value: (typeof CHANGE_STATES)[number]): FilterCondition => ({ field: 'state', operator: 'equals', value });
/** What still needs someone is shown first. */
export const UNACKNOWLEDGED = stateIs('unacknowledged');
export const ACKNOWLEDGED = stateIs('acknowledged');
const ANY_STATE = stateIs('all');

/** A baseline opens this list on its own changes (`#changes&changes.baseline=<id>`); older addresses hold the others. */
export const CHANGE_LEGACY_KEYS: LegacyFilterKeys = {
  'changes.profile': oldKeyOf('profile', CHANGE_RULES.profile),
  'changes.type': oldKeyOf('type', CHANGE_RULES.type),
  'changes.baseline': oldKeyOf('baseline', CHANGE_RULES.baseline),
  // `all` is a choice here, not the absence of one: without a choice the acknowledged ones are left out.
  'changes.ack': ([value]) => (value === 'all' ? ANY_STATE : value === 'true' ? ACKNOWLEDGED : undefined),
  'changes.since': legacyKey((value) => {
    const since = sinceInstant(value);
    return since === null ? undefined : { field: 'since', operator: 'greaterThanOrEquals', value: since };
  }),
};

type Entry = FilterConditionGroup['conditions'][number];
const entriesOf = (filter: FilterConditionGroup | null): Entry[] => filter?.conditions ?? [];
const all = (conditions: Entry[]): FilterConditionGroup | null => (conditions.length > 0 ? { operator: 'AND', conditions } : null);
const isOn = (field: string) => (entry: Entry): boolean => !isGroup(entry) && entry.field === field;
const isFirstState = (entry: Entry): boolean => !isGroup(entry) && entry.field === 'state' && entry.value === UNACKNOWLEDGED.value;
const withoutField = (filter: FilterConditionGroup | null, field: string) => all(entriesOf(filter).filter((entry) => !isOn(field)(entry)));

export const withAnyState = (filter: FilterConditionGroup | null): FilterConditionGroup | null =>
  all([...entriesOf(withoutField(filter, 'state')), ANY_STATE]);

/**
 * The list as the bar shows it. Without a word about the state the list shows
 * what is not acknowledged, so the bar says so; that is never written into the
 * filter. Taken out of the bar, it leaves the acknowledged ones in too.
 */
export function changesBarState(api: FilterBarState & { held: boolean }): FilterBarState & { impliesState: boolean } {
  const impliesState = !api.held && !entriesOf(api.filter).some(isOn('state'));
  const shown = impliesState ? all([...entriesOf(api.filter), UNACKNOWLEDGED]) : api.filter;
  return {
    ...api,
    impliesState,
    filter: shown,
    setFilter: (next, opts) => {
      if (opts?.stored || isAnyOf(next)) return api.setFilter(next, opts);
      if (entriesOf(shown).some(isFirstState) && !entriesOf(next).some(isOn('state'))) return api.setFilter(withAnyState(next), opts);
      return api.setFilter(all(entriesOf(next).filter((entry) => !isFirstState(entry))), opts);
    },
  };
}

export interface AskedChanges {
  state: string;
  type: string | null;
  profile: string | null;
  baseline: string | null;
  since: string | null;
}

export const askedChanges = (filter: FilterConditionGroup | null): AskedChanges => ({
  state: valueOfField(filter, 'state') ?? 'unacknowledged',
  type: valueOfField(filter, 'type'),
  profile: valueOfField(filter, 'profile'),
  baseline: valueOfField(filter, 'baseline'),
  since: sinceInstant(valueOfField(filter, 'since')),
});

/** The query of `/network/changes`, without its page. */
export function changesQuery(orgId: string | null, siteId: string | null, asked: AskedChanges): string {
  const params = new URLSearchParams();
  if (orgId) params.set('orgId', orgId);
  if (siteId) params.set('siteId', siteId);
  if (asked.profile) params.set('profileId', asked.profile);
  if (asked.baseline) params.set('baselineId', asked.baseline);
  if (asked.type) params.set('eventType', asked.type);
  if (asked.state !== 'all') params.set('acknowledged', String(asked.state === 'acknowledged'));
  if (asked.since) params.set('since', asked.since);
  return params.toString();
}

/** The filters of the address for another site: a baseline is one site's, and the page number was of other rows. */
export function changesFiltersForOtherSite(hash: string): DiscoveryFilters {
  const now = readDiscoveryFilters(hash, 'changes');
  const filter = now.filters ? decodeListFilter(now.filters) : null;
  return {
    ...now,
    baseline: undefined,
    page: undefined,
    // One that cannot be read stays, for the list to say so.
    filters: filter ? encodeListFilter(withoutField(filter, 'baseline')) || undefined : now.filters,
  };
}
