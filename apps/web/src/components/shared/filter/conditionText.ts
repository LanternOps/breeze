import type { FilterCondition, FilterFieldDefinition } from '@breeze/shared';
import { i18n } from '../../../lib/i18n';
import { formatHeldDateTime } from '../../../lib/filterDateTime';
import { formatNumber } from '../../../lib/i18n/format';
import { filterValueLabel } from '../../filters/filterValueLabels';
import { operatorLabel } from '../../filters/OperatorSelector';

const NO_VALUE = ['isNull', 'isNotNull', 'isEmpty', 'isNotEmpty'];

const UNIT_LABELS: Record<string, () => string> = {
  minutes: () => i18n.t('common:filters.value.units.minutes'),
  hours: () => i18n.t('common:filters.value.units.hours'),
  days: () => i18n.t('common:filters.value.units.days'),
  weeks: () => i18n.t('common:filters.value.units.weeks'),
  months: () => i18n.t('common:filters.value.units.months'),
};

const day = (d: unknown): string =>
  d instanceof Date ? (Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10)) : String(d ?? '').slice(0, 10);

function valueText(field: FilterFieldDefinition, value: unknown): string {
  if (Array.isArray(value)) {
    if (value.length > 2) return i18n.t('common:filterBar.values', { count: value.length, formatted: formatNumber(value.length) });
    return value.map((v) => filterValueLabel(field, v)).join(', ');
  }
  if (typeof value === 'object' && value !== null && !(value instanceof Date)) {
    const v = value as Record<string, unknown>;
    if ('amount' in v) return `${String(v.amount)} ${UNIT_LABELS[String(v.unit)]?.() ?? String(v.unit)}`;
    if ('from' in v || 'to' in v) return `${day(v.from)} – ${day(v.to)}`;
    if ('name' in v) return `${String(v.name)} ${String(v.version ?? '')}`.trim();
  }
  return field.type === 'datetime' ? formatHeldDateTime(value as never) : filterValueLabel(field, value);
}

/** "Status is Open": what a condition reads as. */
export function conditionText(field: FilterFieldDefinition, condition: FilterCondition): string {
  const start = `${field.label} ${operatorLabel(condition.operator, condition.field)}`;
  return NO_VALUE.includes(condition.operator) ? start : `${start} ${valueText(field, condition.value)}`;
}
