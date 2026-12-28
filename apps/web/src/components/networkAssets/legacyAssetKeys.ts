// What the filter keys of the old Discovery and Monitoring addresses mean now.
// Each key is read alone; `translateLegacyFilterKeys` joins them with AND.
import { checkNetworkAssetFilter, SNMP_ATTENTION_STATES, type FilterCondition } from '@breeze/shared';
import type { LegacyFilterKey, LegacyFilterKeys } from '../shared/filter/legacyFilterKeys';

/** `meaning` gives null for a value the old page did not have: the list then holds. `all` and no value narrow nothing. */
export const legacyKey = (meaning: (value: string) => FilterCondition | null | undefined): LegacyFilterKey => (values) => {
  // The old pages wrote one value for a key; a comma was part of it.
  const value = values.join(',');
  return value === '' || value === 'all' ? undefined : meaning(value);
};

/** The condition, or null when the field does not take the value. */
const taken = (field: string, value: string): FilterCondition | null => {
  const condition: FilterCondition = { field, operator: 'equals', value };
  return checkNetworkAssetFilter({ operator: 'AND', conditions: [condition] }, 'api') ? null : condition;
};

const type = legacyKey((value) => taken('type', value));

/** The two words of the old subnet key; any other value was a range. */
const SUBNET_WORDS: ReadonlyMap<string, string> = new Map([['other', 'outside'], ['none', 'none']]);

const MONITORING_STATES: ReadonlyMap<string, FilterCondition> = new Map<string, FilterCondition>([
  ['active', { field: 'monitoring', operator: 'equals', value: 'active' }],
  ['paused', { field: 'monitoring', operator: 'equals', value: 'paused' }],
  ['unconfigured', { field: 'monitoring', operator: 'equals', value: 'none' }],
  ['configured', { field: 'monitoring', operator: 'in', value: ['active', 'paused'] }],
  ['attention', { field: 'collection', operator: 'in', value: [...SNMP_ATTENTION_STATES] }],
]);

export const DISCOVERY_LEGACY_KEYS: LegacyFilterKeys = {
  'assets.status': legacyKey((value) => taken('approval', value)),
  'assets.type': type,
  // One that is gone stays, finds nothing and can be removed. One that is no id is refused by the API;
  // no page ever wrote one, so it is left out and does not hold the list.
  'assets.profile': legacyKey((value) => taken('profile', value) ?? undefined),
  'assets.subnet': legacyKey((value) => {
    const word = SUBNET_WORDS.get(value);
    return word === undefined && value === 'outside' ? null : taken('network', word ?? value);
  }),
};

export const MONITORING_LEGACY_KEYS: LegacyFilterKeys = {
  state: legacyKey((value) => MONITORING_STATES.get(value) ?? null),
  type,
};

/** Old sort name to the sort key of the shared columns. */
export const DISCOVERY_LEGACY_SORTS: Readonly<Record<string, string>> = {
  host: 'name', type: 'type', approval: 'approval', lastSeen: 'lastSeen',
};
export const MONITORING_LEGACY_SORTS: Readonly<Record<string, string>> = {
  asset: 'name', ip: 'ip', type: 'type', overall: 'monitoring', collection: 'collection',
};
