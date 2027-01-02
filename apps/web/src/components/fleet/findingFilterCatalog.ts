// The fields and one-click filters the findings list's filter bar offers.
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import type { QuickFilter } from '../shared/filter/types';
import {
  FINDING_KINDS, FINDING_SEVERITIES, FINDING_STATUSES, KIND_LABEL_KEYS, SEVERITY_LABEL_KEYS, STATUS_LABEL_KEYS,
} from './findingLabels';

type T = TFunction<'common'>;

const labelled = (values: readonly string[], label: (value: string) => string) => ({
  enumValues: [...values],
  enumLabels: Object.fromEntries(values.map((v) => [v, label(v)])),
});

/** A well-formed id, so that the bar can ask whether an organization may be chosen before one is. */
const SOME_ID = '00000000-0000-4000-8000-000000000000';

/** What a finding can be filtered by. The bar gives the organizations their names (`FindingFilterBar`). */
export function fleetFindingFilterFields(t: T): FilterFieldDefinition[] {
  const own = { category: 'finding', categoryLabel: t('common:longTail.fleet.FindingsFeed.title') };
  const organization = t('common:fleetFindingFilters.organization');
  return [
    {
      ...own, key: 'kind', label: t('common:fleetFindingFilters.kind'), type: 'enum', operators: ['equals'],
      ...labelled(FINDING_KINDS, (v) => t(/* i18n-dynamic */ `common:${KIND_LABEL_KEYS[v as keyof typeof KIND_LABEL_KEYS]}`)),
    },
    {
      ...own, key: 'severity', label: t('common:fleetFindingFilters.severity'), type: 'enum', operators: ['equals'],
      ...labelled(FINDING_SEVERITIES, (v) => t(/* i18n-dynamic */ `common:${SEVERITY_LABEL_KEYS[v as keyof typeof SEVERITY_LABEL_KEYS]}`)),
    },
    {
      ...own, key: 'status', label: t('common:labels.status'), type: 'enum', operators: ['equals', 'in'],
      ...labelled(FINDING_STATUSES, (v) => t(/* i18n-dynamic */ `common:${STATUS_LABEL_KEYS[v as keyof typeof STATUS_LABEL_KEYS]}`)),
    },
    // A text field, so that adding it waits for a choice instead of taking the first name.
    { ...own, key: 'organization', label: organization, type: 'string', operators: ['equals'], ...labelled([SOME_ID], () => organization) },
  ];
}

/** What the list leaves out until it is asked for. */
export const fleetFindingQuickFilters = (t: T): QuickFilter[] => [
  { id: 'dismissed', label: t('common:longTail.fleet.FindingsFeed.status.dismissed'), condition: { field: 'status', operator: 'equals', value: 'dismissed' } },
  { id: 'resolved', label: t('common:longTail.fleet.FindingsFeed.status.resolved'), condition: { field: 'status', operator: 'equals', value: 'resolved' } },
];
