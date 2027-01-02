// The fields and one-click filters the filter bar of the Monitors list offers.
import type { TFunction } from 'i18next';
import { MONITOR_KINDS, type FilterFieldDefinition } from '@breeze/shared';
import type { QuickFilter } from '../shared/filter/types';
import { MONITOR_FIELD_RULES, MONITOR_SEVERITIES, PARTNER_OWNER, type MonitorFilterField } from './monitorFilterQuery';

type T = TFunction<'monitoring'>;

const labelled = (values: readonly string[], label: (value: string) => string) => ({
  enumValues: [...values],
  enumLabels: Object.fromEntries(values.map((v) => [v, label(v)])),
});

const severityLabel = (t: T) => (v: string) => t(/* i18n-dynamic */ `monitoring:severities.${v}`);

/** What a monitor can be filtered by. The bar adds the organizations to the owner (`MonitorFilterBar`). */
export function monitorFilterFields(t: T): FilterFieldDefinition[] {
  const own = (key: MonitorFilterField) => ({
    key, category: 'monitor', categoryLabel: t('monitoring:list.title'), operators: [...MONITOR_FIELD_RULES[key].operators],
  });
  return [
    { ...own('severity'), label: t('monitoring:list.columns.severity'), type: 'enum', ...labelled(MONITOR_SEVERITIES, severityLabel(t)) },
    { ...own('kind'), label: t('monitoring:list.columns.kind'), type: 'enum', ...labelled(MONITOR_KINDS, (v) => t(/* i18n-dynamic */ `monitoring:kinds.${v}`)) },
    { ...own('owner'), label: t('monitoring:list.columns.owner'), type: 'enum', ...labelled([PARTNER_OWNER], () => t('common:shared.scope.partnerWide')) },
    { ...own('enabled'), label: t('monitoring:list.columns.enabled'), type: 'boolean' },
  ];
}

export const monitorQuickFilters = (t: T): QuickFilter[] => [
  ...(['critical', 'high'] as const).map((v): QuickFilter => ({
    id: v, label: severityLabel(t)(v), condition: { field: 'severity', operator: 'equals', value: v },
  })),
  { id: 'disabled', label: t('monitoring:monitorFilters.disabled'), condition: { field: 'enabled', operator: 'equals', value: false } },
];
