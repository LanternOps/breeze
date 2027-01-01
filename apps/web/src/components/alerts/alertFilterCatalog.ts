// The fields and one-click filters the Alerts filter bar offers.
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import { fieldBaseKey } from '../filters/fieldBaseKey';
import type { QuickFilter } from '../shared/filter/types';
import { severityOrder, statusOrder } from './alertConfig';
import { DEVICE_PREFIX, STALE_ONLY } from './alertFilterQuery';

type T = TFunction<'alerts'>;

const statusLabel = (t: T, status: string): string => t(/* i18n-dynamic */ `alerts:alertList.statusLabel.${status}`);
const severityLabel = (t: T, severity: string): string => t(/* i18n-dynamic */ `alerts:alertList.severityLabel.${severity}`);

const labelled = (values: readonly string[], label: (value: string) => string) => ({
  enumValues: [...values],
  enumLabels: Object.fromEntries(values.map((v) => [v, label(v)])),
});

/** A well-formed id, so that the bar can ask whether a device or an organization may be chosen before one is. */
const SOME_ID = '00000000-0000-4000-8000-000000000000';

/** What an alert itself can be filtered by. */
export function alertFilterFields(t: T): FilterFieldDefinition[] {
  const own = { category: 'alert', categoryLabel: t('alerts:alertFilters.category') };
  return [
    { ...own, key: 'status', label: t('alerts:alertList.status'), type: 'enum', operators: ['equals', 'in'], ...labelled(statusOrder, (v) => statusLabel(t, v)) },
    { ...own, key: 'severity', label: t('alerts:alertList.severity'), type: 'enum', operators: ['equals', 'in'], ...labelled(severityOrder, (v) => severityLabel(t, v)) },
    { ...own, key: 'orgId', label: t('common:labels.organization'), type: 'string', operators: ['equals'], ...labelled([SOME_ID], () => t('common:labels.organization')) },
    { ...own, key: 'triggeredAt', label: t('alerts:alertList.triggered'), type: 'datetime', operators: ['withinLast'] },
    // Hidden is the only choice the list has, so this is no yes/no field.
    { ...own, key: 'aiNoise', label: t('alerts:alertFilters.fields.aiNoise'), type: 'enum', operators: ['equals'], ...labelled(['false'], () => t('alerts:alertFilters.aiNoiseHidden')) },
    { ...own, key: 'stale', label: t('alerts:alertStale.filter'), type: 'enum', operators: ['equals'], ...labelled(['true', 'false'], (v) => (v === 'true' ? t('alerts:alertStale.yes') : t('alerts:alertStale.no'))) },
    { ...own, key: 'deviceId', label: t('alerts:alertList.device'), type: 'string', operators: ['equals'], ...labelled([SOME_ID], () => t('alerts:alertList.device')) },
  ];
}

/** Fields of the device an alert is about, under keys and names of their own beside the alert's. */
export const alertDeviceFields = (t: T, fields: readonly FilterFieldDefinition[]): FilterFieldDefinition[] =>
  fields.map((field) => ({
    ...field,
    key: `${DEVICE_PREFIX}${field.key}`,
    baseKey: fieldBaseKey(field),
    label: t('alerts:alertFilters.ofDevice', { name: field.label }),
    category: `${DEVICE_PREFIX}${field.category}`,
    categoryLabel: t('alerts:alertFilters.ofDevice', { name: field.categoryLabel ?? field.category }),
  }));

export const alertQuickFilters = (t: T): QuickFilter[] => [
  ...(['active', 'acknowledged'] as const).map((value): QuickFilter => ({
    id: value, label: statusLabel(t, value), condition: { field: 'status', operator: 'equals', value },
  })),
  ...(['critical', 'high'] as const).map((value): QuickFilter => ({
    id: value, label: severityLabel(t, value), condition: { field: 'severity', operator: 'equals', value },
  })),
  {
    id: 'ai-noise',
    label: t('alerts:alertVerdict.hideNoise'),
    activeLabel: t('alerts:alertVerdict.hideNoise'),
    condition: { field: 'aiNoise', operator: 'equals', value: false },
  },
  { id: 'stale', label: t('alerts:alertStale.filter'), activeLabel: t('alerts:alertStale.filterActive'), condition: STALE_ONLY },
];
