// The fields and one-click filters of the network asset lists, and what a list
// of them can apply. Operators and fixed values come from the shared rules, so
// that a filter the bar can build is one the API takes.
import type { TFunction } from 'i18next';
import {
  checkListFilterBounds,
  checkNetworkAssetFilter,
  NETWORK_ASSET_FILTER_RULES,
  type FilterCondition,
  type FilterConditionGroup,
  type FilterFieldDefinition,
  type FilterOperator,
  type NetworkAssetFilterField,
} from '@breeze/shared';
import { i18n } from '@/lib/i18n';
import { conditionIsComplete } from '@/lib/filterConditionCompleteness';
import { missingProfileName, type ProfileNamesState } from '../discovery/profileNames';
import { isGroup } from '../shared/filter/filterGroup';
import type { FilterSupports, QuickFilter } from '../shared/filter/types';
import { typeConfig, type DiscoveredAssetType } from './assetTypes';

export interface NetworkAssetFilterChoices {
  /** Null with one organization. */
  organizations: Array<{ id: string; name: string }> | null;
  sites: Array<{ id: string; name: string; orgName?: string }>;
  /** Null with All organizations: profile names repeat between customers. */
  profiles: Array<{ id: string; name: string; count?: number }> | null;
  networks: Array<{ cidr: string; orgName?: string }>;
}

type Choices = Pick<FilterFieldDefinition, 'enumValues' | 'enumLabels'>;
const choicesOf = <T>(items: readonly T[], value: (item: T) => string, label: (item: T) => string): Choices => ({
  enumValues: items.map(value),
  enumLabels: Object.fromEntries(items.map((item) => [value(item), label(item)])),
});

/** A list first: a new filter then waits for a choice instead of taking the first value. */
const operatorsOf = (key: NetworkAssetFilterField): FilterOperator[] => {
  const { operators } = NETWORK_ASSET_FILTER_RULES[key];
  return [...operators].sort((a, b) => Number(b === 'in') - Number(a === 'in'));
};

/** A field of the shared rules, with its operators. For the printers' fields too. */
export const ownField = (t: TFunction, key: NetworkAssetFilterField) => ({
  key,
  category: 'networkAsset',
  categoryLabel: t('networkAssets:filters.category'),
  operators: operatorsOf(key),
});

/** The fixed values the rules name for a field, each with its text. */
export const ruleChoices = (key: NetworkAssetFilterField, label: (value: string) => string): Choices =>
  choicesOf(NETWORK_ASSET_FILTER_RULES[key].values ?? [], (v) => v, label);

/** Organization (only with several) and site, which all three pages have. */
export function placeFields(
  t: TFunction,
  { organizations, sites }: Pick<NetworkAssetFilterChoices, 'organizations' | 'sites'>,
): FilterFieldDefinition[] {
  return [
    ...(organizations
      ? [{ ...ownField(t, 'organization'), label: t('networkAssets:columns.organization'), type: 'enum' as const, ...choicesOf(organizations, (o) => o.id, (o) => o.name) }]
      : []),
    {
      ...ownField(t, 'site'), label: t('networkAssets:columns.site'), type: 'enum',
      ...choicesOf(sites, (s) => s.id, (s) => (s.orgName ? t('networkAssets:cells.nameInOrg', { name: s.name, organization: s.orgName }) : s.name)),
    },
  ];
}

/** The scanned ranges, then the two that are not ranges. One that several customers have is one choice, which finds the assets of all of them. */
function networkChoices(t: TFunction, networks: NetworkAssetFilterChoices['networks']): Choices {
  const orgsOf = new Map<string, Set<string | undefined>>();
  for (const { cidr, orgName } of networks) orgsOf.set(cidr, (orgsOf.get(cidr) ?? new Set()).add(orgName));
  const ranges = choicesOf([...orgsOf], ([cidr]) => cidr, ([range, orgs]) => {
    const [organization] = orgs;
    return orgs.size === 1 && organization ? t('networkAssets:filters.networkOfOrg', { range, organization }) : range;
  });
  return {
    enumValues: [...ranges.enumValues!, 'none', 'outside'],
    enumLabels: { ...ranges.enumLabels, none: t('networkAssets:filters.noAddress'), outside: t('networkAssets:filters.outside') },
  };
}

/** What a network asset of Discovery and Monitoring can be filtered by. */
export function networkAssetFields(t: TFunction, choices: NetworkAssetFilterChoices): FilterFieldDefinition[] {
  const { profiles } = choices;
  return [
    ...placeFields(t, choices),
    {
      ...ownField(t, 'type'), label: t('networkAssets:columns.type'), type: 'enum',
      ...ruleChoices('type', (v) => t(/* i18n-dynamic */ typeConfig[v as DiscoveredAssetType].labelKey)),
    },
    { ...ownField(t, 'approval'), label: t('networkAssets:columns.approval'), type: 'enum', ...ruleChoices('approval', (v) => t(/* i18n-dynamic */ `networkAssets:approval.${v}`)) },
    { ...ownField(t, 'monitoring'), label: t('networkAssets:columns.monitoring'), type: 'enum', ...ruleChoices('monitoring', (v) => t(/* i18n-dynamic */ `networkAssets:monitoring.${v}`)) },
    { ...ownField(t, 'collection'), label: t('networkAssets:columns.collection'), type: 'enum', ...ruleChoices('collection', (v) => t(/* i18n-dynamic */ `networkAssets:collection.${v}`)) },
    { ...ownField(t, 'network'), label: t('networkAssets:filters.network'), type: 'enum', ...networkChoices(t, choices.networks) },
    { ...ownField(t, 'lastSeen'), label: t('networkAssets:columns.lastSeen'), type: 'datetime' },
    { ...ownField(t, 'linked'), label: t('networkAssets:filters.linked'), type: 'boolean' },
    ...(profiles
      ? [{
          ...ownField(t, 'profile'), label: t('networkAssets:columns.profile'), type: 'enum' as const,
          // "Name: number", in the form of the one text of the contract that says a name with its number.
          ...choicesOf(profiles, (p) => p.id, (p) => (p.count === undefined ? p.name : t('networkAssets:actions.confirmLine', { organization: p.name, count: p.count }))),
        }]
      : []),
    { ...ownField(t, 'manufacturer'), label: t('networkAssets:columns.manufacturer'), type: 'string' },
    { ...ownField(t, 'tags'), label: t('networkAssets:columns.tags'), type: 'string', severalValues: true },
  ];
}

/** What no tile above the lists offers. */
export const networkAssetQuickFilters = (t: TFunction): QuickFilter[] => [
  { id: 'outside', label: t('networkAssets:filters.outside'), condition: { field: 'network', operator: 'equals', value: 'outside' } },
  { id: 'noAddress', label: t('networkAssets:filters.noAddress'), condition: { field: 'network', operator: 'equals', value: 'none' } },
  { id: 'linked', label: t('networkAssets:filters.linked'), condition: { field: 'linked', operator: 'equals', value: true } },
];

const conditionsIn = (group: FilterConditionGroup): FilterCondition[] =>
  group.conditions.flatMap((entry) => (isGroup(entry) ? conditionsIn(entry) : [entry]));

/**
 * `fields` with what the filter names among the choices, as it is written there, so that it can be
 * taken out: also a site or a profile that is gone. `names`: whether the choices were read.
 */
export function withHeldChoices(
  t: TFunction,
  fields: readonly FilterFieldDefinition[],
  filter: FilterConditionGroup | null,
  names: ProfileNamesState = 'known',
): FilterFieldDefinition[] {
  const conditions = filter ? conditionsIn(filter) : [];
  const nameless = (key: string): string => {
    if (names === 'loading') return t('common:states.loading');
    if (names === 'failed') return key === 'profile' ? missingProfileName(names, t) : t('settings:aiUsagePage.personUnknown');
    if (key === 'organization') return t('monitoring:monitorFilters.ownerNotKnown');
    if (key === 'site') return t('common:filters.value.unknownSite');
    return t('networkAssets:filters.unknownProfile');
  };
  return fields.map((field) => {
    if (NETWORK_ASSET_FILTER_RULES[field.key as NetworkAssetFilterField]?.value !== 'id') return field;
    const held = [...new Set(
      conditions.flatMap((c) => (c.field === field.key ? [c.value as unknown].flat() : [])).filter((v): v is string => typeof v === 'string' && v !== ''),
    )];
    if (held.length === 0) return field;
    const labels = new Map(Object.entries(field.enumLabels ?? {}).map(([id, label]) => [id.toLowerCase(), label]));
    const heldIds = new Set(held.map((id) => id.toLowerCase()));
    return {
      ...field,
      enumValues: [...held, ...(field.enumValues ?? []).filter((id) => !heldIds.has(id.toLowerCase()))],
      enumLabels: { ...field.enumLabels, ...Object.fromEntries(held.map((id) => [id, labels.get(id.toLowerCase()) ?? nameless(field.key)])) },
    };
  });
}

/** The fields of the filter bar: what the page can choose from, and what the filter names besides. */
export function networkAssetFilterFields(
  t: TFunction,
  choices: NetworkAssetFilterChoices,
  filter: FilterConditionGroup | null,
  names?: ProfileNamesState,
): FilterFieldDefinition[] {
  const all = { ...choices, organizations: choices.organizations ?? [], profiles: choices.profiles ?? [] };
  return withHeldChoices(t, networkAssetFields(t, all), filter, names);
}

/** Why the rules refuse one condition, translated; null when they take it. */
function refusalOf(condition: FilterCondition, side: 'api' | 'printers'): string | null {
  if (!conditionIsComplete(condition)) return i18n.t('common:filterBar.noValue');
  const refused = (c: FilterCondition) => checkNetworkAssetFilter({ operator: 'AND', conditions: [c] }, side) !== null;
  if (!refused(condition)) return null;
  if (condition.field === 'network' && !refused({ ...condition, value: Array.isArray(condition.value) ? ['none'] : 'none' })) {
    const value = [condition.value as unknown].flat().find((v) => refused({ field: 'network', operator: 'equals', value: v } as FilterCondition));
    return i18n.t('discovery:discoveryProfileForm.validation.invalidCidr', { value: String(value) });
  }
  return i18n.t('networkAssets:filters.notHere');
}

/** The longest `filter` parameter `networkAssetListQuerySchema` reads. */
const MAX_FILTER_LENGTH = 8000;

/**
 * Whether a list can apply a whole filter, by the shared rules and the size the API reads. It names
 * every condition it refuses, for the bar to mark; `checkNetworkAssetFilter` names the first.
 */
export const networkAssetFilterSupports = (side: 'api' | 'printers'): FilterSupports => (filter) => {
  const unsupported: Array<{ path: number[]; reason: string }> = [];
  const bounds = checkListFilterBounds(filter);
  if (bounds) unsupported.push({ path: bounds.path.filter((step) => typeof step === 'number'), reason: i18n.t('errors:FILTER_TOO_LARGE') });
  else if (JSON.stringify(filter).length > MAX_FILTER_LENGTH) unsupported.push({ path: [], reason: i18n.t('errors:FILTER_TOO_LARGE') });
  const walk = (group: FilterConditionGroup, path: number[]): void => {
    // An empty filter is no filter; an empty group inside one is refused.
    if (group.conditions.length === 0 && path.length > 0) unsupported.push({ path, reason: i18n.t('common:filterBar.unreadable.chip') });
    group.conditions.forEach((entry, i) => {
      if (isGroup(entry)) return walk(entry, [...path, i]);
      const reason = refusalOf(entry, side);
      if (reason) unsupported.push({ path: [...path, i], reason });
    });
  };
  // Not into one nested past the limit, however deep it goes.
  if (bounds?.kind !== 'depth') walk(filter, []);
  return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
};
