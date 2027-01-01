// What the filter bars of Network Discovery offer, and the words of each choice.
import type { FilterFieldDefinition } from '@breeze/shared';
import type { TFunction } from 'i18next';
import type { DiscoveryJobStatus } from './DiscoveryJobList';
import type { DiscoveryProfileStatus } from './DiscoveryProfileList';
import { withHeldValue } from './discoveryListFilter';
import { CHANGE_STATES } from './networkChangeFilter';
import { NETWORK_EVENT_TYPES } from './networkTypes';
import { missingProfileName, type ProfileNamesState } from './profileNames';

export const PROFILE_STATUSES: readonly DiscoveryProfileStatus[] = ['active', 'paused', 'draft', 'error'];
export const profileStatusLabels = (t: TFunction): Record<DiscoveryProfileStatus, string> => ({
  active: t('discovery:discoveryProfileList.status.active'),
  paused: t('discovery:discoveryProfileList.status.paused'),
  draft: t('discovery:discoveryProfileList.status.draft'),
  error: t('discovery:discoveryProfileList.status.error'),
});

export const JOB_STATUSES: readonly DiscoveryJobStatus[] = ['running', 'scheduled', 'completed', 'failed', 'cancelled', 'pending'];
export const jobStatusLabels = (t: TFunction): Record<DiscoveryJobStatus, string> => ({
  pending: t('discovery:discoveryJobList.status.pending'),
  scheduled: t('discovery:discoveryJobList.status.scheduled'),
  running: t('discovery:discoveryJobList.status.running'),
  completed: t('discovery:discoveryJobList.status.completed'),
  failed: t('discovery:discoveryJobList.status.failed'),
  cancelled: t('discovery:discoveryJobList.status.cancelled'),
});

export const changeStateLabels = (t: TFunction): Record<(typeof CHANGE_STATES)[number], string> => ({
  unacknowledged: t('discovery:networkChangesPanel.status.unacknowledged'),
  acknowledged: t('discovery:networkChangesPanel.status.acknowledged'),
  all: t('common:labels.all'),
});
export const changeTypeLabels = (t: TFunction): Record<string, string> =>
  Object.fromEntries(NETWORK_EVENT_TYPES.map((type) => [type, t(/* i18n-dynamic */ `discovery:networkEvents.type.${type}`)]));

/** Profiles by id with their names. One that is asked for and not (or no longer) among them keeps a word of its own. */
const profileLabels = (t: TFunction, names: Readonly<Record<string, string>>, asked: string | null, state: ProfileNamesState): Record<string, string> => ({
  ...(asked === null ? {} : { [asked]: missingProfileName(state, t) }),
  ...names,
});

interface ProfileChoices {
  profileNames: Readonly<Record<string, string>>;
  profileNamesState: ProfileNamesState;
  askedProfile: string | null;
}

export function discoveryProfileFilterFields(t: TFunction, { profileNames, profileNamesState, askedProfile }: ProfileChoices): FilterFieldDefinition[] {
  const own = { category: 'discoveryProfile', categoryLabel: t('discovery:discoveryProfileList.title'), type: 'enum', operators: ['equals'] } satisfies Partial<FilterFieldDefinition>;
  return [
    { ...own, key: 'status', label: t('common:labels.status'), enumValues: [...PROFILE_STATUSES], enumLabels: profileStatusLabels(t) },
    {
      ...own, key: 'profile', label: t('discovery:discoveryProfileList.columns.profile'),
      enumValues: withHeldValue(Object.keys(profileNames), askedProfile),
      enumLabels: profileLabels(t, profileNames, askedProfile, profileNamesState),
    },
  ];
}

export function discoveryJobFilterFields(
  t: TFunction, { profileNames, profileNamesState, askedProfile, subnets }: ProfileChoices & { subnets: readonly string[] },
): FilterFieldDefinition[] {
  const own = { category: 'discoveryJob', categoryLabel: t('discovery:discoveryJobList.title'), type: 'enum', operators: ['equals'] } satisfies Partial<FilterFieldDefinition>;
  const names = profileLabels(t, profileNames, askedProfile, profileNamesState);
  return [
    { ...own, key: 'status', label: t('common:labels.status'), enumValues: [...JOB_STATUSES], enumLabels: jobStatusLabels(t) },
    {
      ...own, key: 'subnet', label: t('discovery:discoveryJobList.filters.subnet'),
      enumValues: [...subnets], enumLabels: Object.fromEntries(subnets.map((subnet) => [subnet, subnet])),
    },
    { ...own, key: 'profile', label: t('discovery:discoveryJobList.columns.profile'), enumValues: Object.keys(names), enumLabels: names },
  ];
}

export function networkChangeFilterFields(
  t: TFunction,
  { profileNames, profileNamesState, askedProfile, baseline }: ProfileChoices & { baseline: { id: string; subnet: string | null } | null },
): FilterFieldDefinition[] {
  const own = { category: 'networkChange', categoryLabel: t('discovery:networkChangesPanel.title'), type: 'enum', operators: ['equals'] } satisfies Partial<FilterFieldDefinition>;
  const names = profileLabels(t, profileNames, askedProfile, profileNamesState);
  return [
    { ...own, key: 'state', label: t('common:labels.status'), enumValues: [...CHANGE_STATES], enumLabels: changeStateLabels(t) },
    { ...own, key: 'type', label: t('discovery:networkChangesPanel.fields.eventType'), enumValues: [...NETWORK_EVENT_TYPES], enumLabels: changeTypeLabels(t) },
    { ...own, key: 'profile', label: t('discovery:networkChangesPanel.fields.profile'), enumValues: Object.keys(names), enumLabels: names },
    { ...own, key: 'since', label: t('discovery:networkChangesPanel.fields.since'), type: 'datetime', operators: ['greaterThanOrEquals'] },
    {
      // Opened from a baseline, never chosen here. Its changes name its subnet; the address holds only the id.
      ...own, key: 'baseline', label: t('discovery:networkChangesPanel.fields.baseline'),
      enumValues: baseline ? [baseline.id] : [],
      enumLabels: baseline ? { [baseline.id]: baseline.subnet ?? t('common:states.unknown') } : {},
    },
  ];
}
