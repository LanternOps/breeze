// The events of the peripherals: what one is, what GET /peripherals/activity
// can be asked for, and what the list's filter means to it. Each parameter is
// taken once; a period has a first and a last day, both included.
import type { TFunction } from 'i18next';
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { dateInputValue } from '@/lib/filterDateTime';
import { valueOfField } from '../patches/oneValueFilter';
import { isAnyOf, isGroup } from '../shared/filter/filterGroup';
import type { LegacyFilterKey, LegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import type { FilterSupports } from '../shared/filter/types';
import type { BlockedPeripheral } from './AllowPeripheral';

export interface PeripheralEvent {
  id: string;
  orgId?: string;
  eventType: string;
  peripheralType: string;
  vendor?: string;
  product?: string;
  serialNumber?: string;
  deviceId: string;
  deviceName?: string | null;
  policyId?: string;
  policyName?: string | null;
  occurredAt: string;
  details?: Record<string, unknown>;
}

const EVENT_TYPES: readonly string[] = ['connected', 'disconnected', 'blocked', 'mounted_read_only', 'policy_override'];
/** What the agent reports as the type of a peripheral. */
const PERIPHERAL_TYPES: readonly string[] = ['usb', 'bluetooth'];
/** The longest names that the server takes. */
const MOST_TYPE = 40;
export const MOST_VENDOR = 255;
/** The longest period the server reads at once. */
export const MOST_DAYS = 90;

/** An event or a type that this page does not know yet keeps its own word. */
export const eventTypeLabel = (t: TFunction<'peripherals'>, type: string): string =>
  t(/* i18n-dynamic */ `peripherals:peripheralActivityLog.events.${type}`, { defaultValue: type.replaceAll('_', ' ') });
export const peripheralTypeLabel = (t: TFunction<'peripherals'>, type: string): string =>
  t(/* i18n-dynamic */ `peripherals:peripheralActivityLog.types.${type}`, { defaultValue: type });

/** What to call a peripheral; empty when nothing tells it apart, and then no exception can match it. */
export const nameOf = ({ product, vendor, serialNumber }: PeripheralEvent): string => product || vendor || serialNumber || '';

/** A blocked peripheral that can be told apart, of a policy that this person can read. */
export const mayBeAllowed = (event: PeripheralEvent): event is PeripheralEvent & BlockedPeripheral =>
  event.eventType === 'blocked' && Boolean(event.policyId && event.policyName && nameOf(event));

export function peripheralEventFilterFields(t: TFunction<'peripherals'>, filter: FilterConditionGroup | null): FilterFieldDefinition[] {
  const own = { category: 'peripheralEvent', categoryLabel: t('peripherals:peripheralPage.tabs.activity') };
  const labelled = (values: readonly string[], label: (t: TFunction<'peripherals'>, value: string) => string) => ({
    enumValues: [...values], enumLabels: Object.fromEntries(values.map((value) => [value, label(t, value)])),
  });
  // A type of the address that this page does not know can be seen and taken away as well.
  const types = [...new Set([...PERIPHERAL_TYPES, valueOfField(filter, 'peripheralType') ?? ''].filter(Boolean))];
  return [
    { ...own, key: 'eventType', label: t('peripherals:peripheralActivityLog.eventFilterLabel'), type: 'enum', operators: ['equals'], ...labelled(EVENT_TYPES, eventTypeLabel) },
    { ...own, key: 'peripheralType', label: t('peripherals:peripheralActivityLog.peripheralType'), type: 'enum', operators: ['equals'], ...labelled(types, peripheralTypeLabel) },
    { ...own, key: 'occurredAt', label: t('peripherals:peripheralActivityLog.columns.occurredAt'), type: 'date', operators: ['between', 'greaterThanOrEquals', 'lessThanOrEquals'] },
  ];
}

export interface EventFilterParams { eventType?: string; peripheralType?: string; from?: string; to?: string }

/** The parameters one condition stands for; null when the endpoint has none for it. */
function paramsOf({ field, operator, value }: FilterCondition): EventFilterParams | null {
  if (field === 'eventType') return operator === 'equals' && typeof value === 'string' && EVENT_TYPES.includes(value) ? { eventType: value } : null;
  if (field === 'peripheralType') return operator === 'equals' && typeof value === 'string' && value !== '' && value.length <= MOST_TYPE ? { peripheralType: value } : null;
  if (field !== 'occurredAt') return null;
  if (operator === 'between') {
    const range = (typeof value === 'object' && value !== null ? value : {}) as { from?: unknown; to?: unknown };
    const [from, to] = [dateInputValue(range.from), dateInputValue(range.to)];
    return from && to ? { from, to } : null;
  }
  const day = dateInputValue(value);
  if (day && operator === 'greaterThanOrEquals') return { from: day };
  if (day && operator === 'lessThanOrEquals') return { to: day };
  return null;
}

/** One rule for what the bar offers and what the list accepts. `reason` is translated. */
export const eventFilterSupports = (reason: string): FilterSupports => (filter) => {
  const unsupported: Array<{ path: number[]; reason: string }> = [];
  if (isAnyOf(filter)) unsupported.push({ path: [], reason });
  const taken = new Set<string>();
  filter.conditions.forEach((condition, index) => {
    const params = isGroup(condition) ? null : paramsOf(condition);
    const names = Object.keys(params ?? {});
    if (params === null || names.some((name) => taken.has(name))) unsupported.push({ path: [index], reason });
    names.forEach((name) => taken.add(name));
  });
  return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
};

/** The parameters of a filter that `eventFilterSupports` takes. */
export const eventFilterParams = (filter: FilterConditionGroup | null): EventFilterParams =>
  Object.assign({}, ...(filter?.conditions ?? []).map((c) => (isGroup(c) ? {} : paramsOf(c) ?? {})));

/** The period of two chosen days, both included, in the reader's own time; without a day, the last 24 hours. */
export function periodOf({ from, to }: Pick<EventFilterParams, 'from' | 'to'>): { start?: string; end?: string; problem?: 'order' | 'tooLong' } {
  // An end without a start would lie before "the last 24 hours": it means that one day.
  const first = from ?? to;
  const start = first ? new Date(`${first}T00:00:00`) : null;
  const end = to ? new Date(`${to}T23:59:59.999`) : null;
  const until = end ?? new Date();
  if (start && start > until) return { problem: 'order' };
  if (start && until.getTime() - start.getTime() > MOST_DAYS * 86_400_000) return { problem: 'tooLong' };
  return { ...(start ? { start: start.toISOString() } : {}), ...(end ? { end: end.toISOString() } : {}) };
}

const old = (condition: (value: string) => FilterCondition): LegacyFilterKey => ([value]) => {
  if (value === undefined) return undefined;
  const meant = condition(value);
  return paramsOf(meant) ? meant : undefined;
};
const day = (operator: 'greaterThanOrEquals' | 'lessThanOrEquals') => old((value) => (
  { field: 'occurredAt', operator, value: dateInputValue(value) === value ? value : '' }));

/** The keys of links from before `filters`. What the server would refuse narrows nothing, as it did. */
export const EVENT_LEGACY_KEYS: LegacyFilterKeys = {
  event: old((value) => ({ field: 'eventType', operator: 'equals', value })),
  type: old((value) => ({ field: 'peripheralType', operator: 'equals', value })),
  vendor: (values) => {
    // A comma is part of the name.
    const search = values.join(',');
    return search !== '' && search.length <= MOST_VENDOR ? { search } : undefined;
  },
  from: day('greaterThanOrEquals'),
  to: day('lessThanOrEquals'),
};
