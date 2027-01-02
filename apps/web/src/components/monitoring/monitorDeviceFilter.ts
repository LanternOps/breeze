// The filter of a monitor's devices. The page holds every row, so the filter
// and the search are applied here, in the browser.
import type { TFunction } from 'i18next';
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition, FilterOperator } from '@breeze/shared';
import type { DeviceRow } from '../../lib/deviceList/types';
import { shownDeviceStatus } from '../../lib/maintenanceResource';
import { yesNoValue } from '../filters/filterValueLabels';
import { completeConditionsOnly } from '../shared/filter/completeConditionsOnly';
import { isGroup } from '../shared/filter/filterGroup';
import type { FilterSupports, QuickFilter } from '../shared/filter/types';
import type { MonitorActivityRow } from './MonitorActivityTab';

type T = TFunction<['monitoring', 'devices', 'common']>;
type Entry = FilterConditionGroup['conditions'][number];

/** A device the monitor covers: what the monitor knows of it, and its row in the list. */
export interface CoveredDevice {
  state: MonitorActivityRow;
  row: DeviceRow;
  /** The server gave its status, OS and site: it is a device in use. */
  known: boolean;
}

export const MONITOR_STATES = ['breach', 'ok', 'unknown'] as const;
// A list first: a new filter then waits for a choice.
const CHOICE: FilterOperator[] = ['in', 'notIn', 'equals', 'notEquals'];

const YES_NO: Record<string, (device: CoveredDevice) => boolean> = {
  escalated: ({ state }) => state.escalatedAt !== null,
  responsesPaused: ({ state }) => state.responsesPaused,
  enabled: ({ state }) => state.enabled,
};
const CHOICES: Record<string, (device: CoveredDevice) => string | null> = {
  state: ({ state }) => state.lastState,
  status: ({ row, known }) => (known ? shownDeviceStatus(row) : null),
  os: ({ row }) => row.os,
  // By id: two customers can each have a site of the same name.
  site: ({ row }) => row.siteId,
};
/** What only the device itself says; not offered while that is not known. */
const DEVICE_FACTS = ['status', 'os', 'site'];

const chosenBy = ({ value }: FilterCondition): unknown[] => (Array.isArray(value) ? value : [value]);

function isKnown(condition: FilterCondition, withFacts: boolean): boolean {
  const { field, operator, value } = condition;
  if (Object.hasOwn(YES_NO, field)) return operator === 'equals' && yesNoValue(value) !== null;
  if (!Object.hasOwn(CHOICES, field) || (!withFacts && DEVICE_FACTS.includes(field)) || !CHOICE.includes(operator)) return false;
  return Array.isArray(value) === (operator === 'in' || operator === 'notIn')
    && chosenBy(condition).every((v) => (field === 'state' ? (MONITOR_STATES as readonly unknown[]).includes(v) : typeof v === 'string'));
}

/** Whether the list can apply the whole filter; one rule for what the bar offers and what a link may hold. */
export function monitorDeviceFilterSupports(t: T, withFacts: boolean): FilterSupports {
  const complete = completeConditionsOnly(t('common:filterBar.noValue'));
  return (filter) => {
    const answer = complete(filter);
    const unsupported = answer.ok ? [] : [...answer.unsupported];
    const blank = new Set(unsupported.map(({ path }) => path.join('.')));
    const walk = (entry: Entry, path: number[]): void => {
      if (isGroup(entry)) entry.conditions.forEach((c, i) => walk(c, [...path, i]));
      else if (!blank.has(path.join('.')) && !isKnown(entry, withFacts)) unsupported.push({ path, reason: t('monitoring:activity.filters.notHere') });
    };
    walk(filter, []);
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };
}

function meets(device: CoveredDevice, entry: Entry): boolean {
  if (isGroup(entry)) {
    return entry.operator === 'OR' ? entry.conditions.some((c) => meets(device, c)) : entry.conditions.every((c) => meets(device, c));
  }
  const yesNo = YES_NO[entry.field];
  if (yesNo) return yesNoValue(entry.value) === yesNo(device);
  const chosen = chosenBy(entry).includes(CHOICES[entry.field]!(device));
  return entry.operator === 'notEquals' || entry.operator === 'notIn' ? !chosen : chosen;
}

/** The search looks in the names and the site of the device. Only for a filter that the list supports. */
export function matchesCoveredDevice(device: CoveredDevice, filter: FilterConditionGroup | null, search: string): boolean {
  const needle = search.trim().toLowerCase();
  const { hostname, displayName, siteName } = device.row;
  if (needle !== '' && ![hostname, displayName, siteName].some((text) => text?.toLowerCase().includes(needle))) return false;
  return filter === null || meets(device, filter);
}

/** The values a filter names for a field, so that they can be taken out also when no device has them. */
const heldIn = (entry: Entry | null, field: string): string[] => {
  if (entry === null) return [];
  if (isGroup(entry)) return entry.conditions.flatMap((c) => heldIn(c, field));
  return entry.field === field ? chosenBy(entry).filter((v): v is string => typeof v === 'string' && v !== '') : [];
};

const OS_LABELS: Record<string, string> = { windows: 'Windows', macos: 'macOS', linux: 'Linux' };

/** What a device of a monitor can be filtered by. The list brings the values that its devices have (`deviceFilterField`). */
export function monitorDeviceFilterFields(t: T): FilterFieldDefinition[] {
  const own = { category: 'monitorDevice', categoryLabel: t('monitoring:devices.title') };
  const yesNo = { ...own, type: 'boolean' as const, operators: ['equals'] as FilterOperator[] };
  const choice = { ...own, type: 'enum' as const, operators: CHOICE, enumValues: [], enumLabels: {} };
  return [
    {
      ...choice, key: 'state', label: t('monitoring:activity.columns.state'), enumValues: [...MONITOR_STATES],
      enumLabels: Object.fromEntries(MONITOR_STATES.map((v) => [v, t(/* i18n-dynamic */ `monitoring:activity.state.${v}`)])),
    },
    { ...yesNo, key: 'escalated', label: t('monitoring:activity.columns.escalated') },
    { ...yesNo, key: 'responsesPaused', label: t('monitoring:activity.filters.responsesPaused') },
    { ...yesNo, key: 'enabled', label: t('monitoring:devices.columns.enabled') },
    { ...choice, key: 'status', label: t('devices:deviceList.tableColumns.status') },
    { ...choice, key: 'os', label: t('devices:deviceList.tableColumns.os') },
    { ...choice, key: 'site', label: t('devices:deviceList.tableColumns.site') },
  ];
}

/** Each site by its name, with its organization where the name alone does not say which site it is. */
function siteLabels(t: T, devices: readonly CoveredDevice[]): Map<string, string> {
  const sites = new Map(devices.flatMap(({ row }) => (row.siteId ? [[row.siteId, row] as const] : [])));
  const rows = [...sites.values()];
  const severalOrgs = new Set(rows.map((row) => row.orgId)).size > 1;
  return new Map(rows.map((row) => {
    const site = row.siteName ?? row.siteId!;
    const sameName = rows.filter((other) => other.siteName === row.siteName).length > 1;
    const organization = row.orgName || (sameName ? t('monitoring:devices.orgUnknown') : '');
    return [row.siteId!, organization && (severalOrgs || sameName) ? `${site} (${organization})` : site];
  }));
}

/** The field with the values that the devices have and those the filter names; none while what it is about is not known. */
export function deviceFilterField(
  t: T, field: FilterFieldDefinition, devices: readonly CoveredDevice[], filter: FilterConditionGroup | null, withFacts: boolean,
): FilterFieldDefinition[] {
  if (!DEVICE_FACTS.includes(field.key)) return [field];
  if (!withFacts) return [];
  const sites = field.key === 'site' ? siteLabels(t, devices) : null;
  const labelOf = (v: string): string => {
    if (field.key === 'os') return OS_LABELS[v] ?? v;
    if (field.key === 'site') return sites!.get(v) ?? v;
    return field.key === 'status' ? t(/* i18n-dynamic */ `devices:deviceList.statuses.full.${v}`, { defaultValue: v }) : v;
  };
  const values = [...new Set([...devices.flatMap((d) => CHOICES[field.key]!(d) ?? []), ...heldIn(filter, field.key)])]
    .sort((a, b) => labelOf(a).localeCompare(labelOf(b)));
  return [{ ...field, enumValues: values, enumLabels: Object.fromEntries(values.map((v) => [v, labelOf(v)])) }];
}

export const monitorDeviceQuickFilters = (t: T): QuickFilter[] => [
  { id: 'breach', label: t('monitoring:activity.state.breach'), condition: { field: 'state', operator: 'equals', value: 'breach' } },
  { id: 'escalated', label: t('monitoring:activity.columns.escalated'), condition: { field: 'escalated', operator: 'equals', value: true } },
];
