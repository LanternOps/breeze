// What the Alerts filter means to GET /alerts: which filters it can be asked
// for, and the request parameters of one that it can.
//
// The filter is one AND: at most one condition per alert field, and the device
// conditions, whose fields carry a `device.` prefix. All device conditions
// together are the endpoint's `deviceFilter`, sent without the prefix. Side by
// side they are one AND, so they need no group of their own.
import { filterConditionGroupSchema, type FilterCondition, type FilterConditionGroup } from '@breeze/shared';
import { conditionIsComplete } from '@/lib/filterConditionCompleteness';
import { holds, isAnyOf, isGroup, withCondition } from '../shared/filter/filterGroup';
import type { FilterSupports } from '../shared/filter/types';
import { severityOrder, statusOrder } from './alertConfig';

type Entry = FilterConditionGroup['conditions'][number];
type Translate = (key: string) => string;

export const DEVICE_PREFIX = 'device.';
/** `deviceFilter` in apps/api/src/routes/alerts/schemas.ts. */
export const MAX_DEVICE_FILTER_LENGTH = 8000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isDeviceField = (field: unknown): boolean => typeof field === 'string' && field.startsWith(DEVICE_PREFIX);

/** Whether every condition of the entry, at any depth, is a device condition. */
const isDeviceEntry = (entry: Entry): boolean =>
  isGroup(entry) ? entry.conditions.every(isDeviceEntry) : isDeviceField(entry.field);

/** Whether a condition on a device is in the entry at any depth; `deviceId` names one too. */
export const namesDevice = (entry: Entry): boolean =>
  isGroup(entry) ? entry.conditions.some(namesDevice) : isDeviceField(entry.field) || entry.field === 'deviceId';
/** A condition on a custom field: its chip needs the field's name at once. */
export const namesCustomField = (entry: Entry): boolean =>
  isGroup(entry) ? entry.conditions.some(namesCustomField) : isDeviceField(entry.field) && entry.field.startsWith(`${DEVICE_PREFIX}custom.`);

function mapFields<T extends Entry>(entry: T, map: (field: string) => string): T {
  if (Array.isArray((entry as Partial<FilterConditionGroup> | null)?.conditions)) {
    const group = entry as FilterConditionGroup;
    return { ...group, conditions: group.conditions.map((c) => mapFields(c, map)) } as T;
  }
  const condition = entry as FilterCondition | null;
  // A stored rule can hold a part that is no condition: it stays as it is, and holds the list.
  return typeof condition?.field === 'string' ? { ...entry, field: map(condition.field) } : entry;
}

const strip = <T extends Entry>(entry: T): T => mapFields(entry, (field) => (isDeviceField(field) ? field.slice(DEVICE_PREFIX.length) : field));
const prefix = <T extends Entry>(entry: T): T => mapFields(entry, (field) => `${DEVICE_PREFIX}${field}`);

export const bareDeviceCondition = (condition: FilterCondition): FilterCondition => strip(condition);

/** The entries the endpoint is asked for together. An OR of several is one entry. */
const entriesOf = (filter: FilterConditionGroup | null): Entry[] =>
  filter === null ? [] : isAnyOf(filter) ? [filter] : filter.conditions;

/** The alert's own conditions, `deviceId` included. */
export const alertConditionsOf = (filter: FilterConditionGroup | null): FilterCondition[] =>
  entriesOf(filter).filter((entry): entry is FilterCondition => !isGroup(entry) && !isDeviceField(entry.field));

/** The device conditions as a device list knows them, without the prefix; null when there is none. */
export function devicePartOf(filter: FilterConditionGroup | null): FilterConditionGroup | null {
  const entries = entriesOf(filter).filter(isDeviceEntry);
  if (entries.length === 0) return null;
  const only = entries.length === 1 ? entries[0]! : null;
  return strip(only && isGroup(only) ? only : { operator: 'AND', conditions: entries });
}

/**
 * The filter with its device conditions replaced by `part`, which has no
 * prefix. `devicePartOf` gives the same `part` back: conditions joined with
 * AND go in side by side, each with a chip of its own; anything else goes in as a group.
 */
export function withDevicePart(filter: FilterConditionGroup | null, part: FilterConditionGroup | null): FilterConditionGroup | null {
  const others = entriesOf(filter).filter((entry) => !isDeviceEntry(entry));
  const device = part && prefix(part);
  const sideBySide = device?.operator === 'AND' && !(device.conditions.length === 1 && isDeviceGroup(device.conditions[0]));
  const conditions = [...others, ...(device ? (sideBySide ? device.conditions : [device]) : [])];
  return conditions.length > 0 ? { operator: 'AND', conditions } : null;
}

const isDeviceGroup = (entry: unknown): boolean => Array.isArray((entry as Partial<FilterConditionGroup> | null)?.conditions);

// ---- severity strip ----

const HOLDS_ONE = () => true;
/** The statuses of the strip's numbers. */
const OPEN: FilterCondition = { field: 'status', operator: 'in', value: ['active', 'acknowledged'] };
/** The strip counts the open alerts of a severity: these are the conditions that show exactly them. */
const countedBy = (severity: string): FilterCondition[] => [
  { field: 'severity', operator: 'equals', value: severity },
  OPEN,
];

/** Whether the filter's severity and status are those of the strip's number for `severity`. */
export const showsCounted = (filter: FilterConditionGroup | null, severity: string): boolean =>
  // As a list, so that one severity among several is not taken for it.
  countedBy(severity).every((c) => holds(filter, { ...c, operator: 'in', value: Array.isArray(c.value) ? c.value : [c.value] } as FilterCondition, HOLDS_ONE));

/** The filter after a press on the strip: the severity and the status its number counts, or neither when they were set. */
export const toggleCounted = (filter: FilterConditionGroup | null, severity: string): FilterConditionGroup | null => {
  const on = !showsCounted(filter, severity);
  return countedBy(severity).reduce((next, condition) => withCondition(next, condition, HOLDS_ONE, on), filter);
};

/** `aiNoise` is held as `false`; a picker of fixed values writes the text. */
export function normalizeAlertFilter(filter: FilterConditionGroup | null): FilterConditionGroup | null {
  const isText = (entry: Entry) => entry !== null && !isDeviceGroup(entry) && (entry as FilterCondition).field === 'aiNoise' && (entry as FilterCondition).value === 'false';
  if (!filter?.conditions.some(isText)) return filter;
  return { ...filter, conditions: filter.conditions.map((entry) => (isText(entry) ? { ...entry, value: false } : entry)) as Entry[] };
}

// ---- alerts on offline devices ----

/** The alerts that get no new readings because their device is offline. */
export const STALE_ONLY: FilterCondition = { field: 'stale', operator: 'equals', value: 'true' };
const STALE_VALUES = ['true', 'false'];

/** Whether every row the filter leaves is a stale alert. */
export const showsStaleOnly = (filter: FilterConditionGroup | null): boolean => holds(filter, STALE_ONLY, HOLDS_ONE);

const hasStatus = (filter: FilterConditionGroup | null): boolean => alertConditionsOf(filter).some((c) => c.field === 'status');

/** Whether the filter's status leaves in all of the strip's number of stale alerts. Only an open alert is stale, so no status does too. */
export const showsStaleCounted = (filter: FilterConditionGroup | null): boolean =>
  showsStaleOnly(filter) && (!hasStatus(filter) || holds(filter, OPEN, HOLDS_ONE));

/** The filter after a press on that number: a status that hides some of them gives way to the open ones. */
export const toggleStaleCounted = (filter: FilterConditionGroup | null): FilterConditionGroup | null => {
  if (showsStaleCounted(filter)) return withCondition(filter, STALE_ONLY, HOLDS_ONE, false);
  const stale = withCondition(filter, STALE_ONLY, HOLDS_ONE);
  return hasStatus(filter) ? withCondition(stale, OPEN, HOLDS_ONE) : stale;
};

// ---- time range ----

const UNIT_MS: Record<string, number> = { minutes: 60_000, hours: 3_600_000, days: 86_400_000, weeks: 7 * 86_400_000 };

/** The start of "within the last …" counted back from `now`; null when there is none. */
function rangeStart(value: unknown, now: number): Date | null {
  const { amount, unit } = (typeof value === 'object' && value !== null ? value : {}) as { amount?: unknown; unit?: unknown };
  const n = typeof amount === 'number' ? amount : Number.NaN;
  if (!(n > 0) || typeof unit !== 'string') return null;
  let start: Date;
  if (Object.hasOwn(UNIT_MS, unit)) start = new Date(now - n * UNIT_MS[unit]!);
  else if (unit === 'months' && Number.isInteger(n)) {
    start = new Date(now);
    const day = start.getUTCDate();
    start.setUTCMonth(start.getUTCMonth() - n);
    // A month back from the 31st is the last day of a shorter month, not a day of the one after it.
    if (start.getUTCDate() !== day) start.setUTCDate(0);
  } else return null;
  return start.getTime() >= 0 ? start : null;
}

// ---- what the endpoint can be asked for ----

const isChoice = (condition: FilterCondition, known: readonly string[]): boolean => {
  if (condition.operator === 'equals') return known.includes(condition.value as string);
  return condition.operator === 'in' && Array.isArray(condition.value) && condition.value.length > 0 &&
    (condition.value as unknown[]).every((v) => known.includes(v as string));
};

/** Whether the endpoint has a parameter for an alert condition as it is. With one organization selected only its own id is one. */
function isSendable(condition: FilterCondition, onlyOrgId: string | null): boolean {
  switch (condition.field) {
    case 'status':
      return isChoice(condition, statusOrder);
    case 'severity':
      return isChoice(condition, severityOrder);
    case 'deviceId':
      return condition.operator === 'equals' && UUID.test(String(condition.value));
    case 'orgId':
      return condition.operator === 'equals' && UUID.test(String(condition.value)) && (onlyOrgId === null || condition.value === onlyOrgId);
    case 'aiNoise':
      return condition.operator === 'equals' && (condition.value === false || condition.value === 'false');
    case 'stale':
      return condition.operator === 'equals' && STALE_VALUES.includes(condition.value as string);
    case 'triggeredAt':
      return condition.operator === 'withinLast' && rangeStart(condition.value, Date.now()) !== null;
    default:
      return false;
  }
}

/** Whether GET /alerts can be asked for the whole filter; one rule for what the bar offers and what the list accepts. */
export function alertFilterSupports(t: Translate, { canReadDevices, onlyOrgId = null }: { canReadDevices: boolean; onlyOrgId?: string | null }): FilterSupports {
  return (filter) => {
    const unsupported: Array<{ path: number[]; reason: string }> = [];
    const refuse = (path: number[], reason: string) => unsupported.push({ path, reason });
    const seen = new Set<string>();

    const walk = (entry: Entry, path: number[], nested: boolean): void => {
      if (isGroup(entry)) {
        entry.conditions.forEach((c, i) => walk(c, [...path, i], true));
      } else if (isDeviceField(entry.field)) {
        const bare = strip(entry);
        if (!canReadDevices) refuse(path, t('alerts:alertFilters.refused.devicesRead'));
        else if (!filterConditionGroupSchema.safeParse({ operator: 'AND', conditions: [{ ...bare, value: 'x' }] }).success) refuse(path, t('alerts:alertFilters.refused.notHere'));
        else if (!conditionIsComplete(bare)) refuse(path, t('common:filterBar.noValue'));
      } else if (nested) {
        // The endpoint joins its parameters with AND only.
        refuse(path, t('alerts:alertFilters.refused.nested'));
      } else if (entry.field === 'deviceId' && !canReadDevices) {
        refuse(path, t('alerts:alertFilters.refused.devicesRead'));
      } else if (seen.has(entry.field)) {
        refuse(path, t('alerts:alertFilters.refused.twice'));
      } else {
        seen.add(entry.field);
        if (!isSendable(entry, onlyOrgId)) refuse(path, entry.field === 'triggeredAt' ? t('alerts:alertFilters.refused.timeRange') : t('alerts:alertFilters.refused.notHere'));
      }
    };
    filter.conditions.forEach((entry, i) => walk(entry, [i], isAnyOf(filter)));

    if (unsupported.length === 0) {
      const part = devicePartOf(filter);
      if (part && JSON.stringify(part).length > MAX_DEVICE_FILTER_LENGTH) {
        filter.conditions.forEach((entry, i) => {
          if (isDeviceEntry(entry)) refuse([i], t('alerts:alertFilters.refused.tooLong'));
        });
      }
    }
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };
}

export type AlertFilterParams = Partial<Record<'status' | 'severity' | 'orgId' | 'deviceId' | 'startDate' | 'deviceFilter' | 'hideAiNoise' | 'stale', string>>;

/**
 * The filter as parameters of GET /alerts, for one `alertFilterSupports`
 * takes. No `status` is the server's own default: every status but dismissed.
 * `now` is the time of the request, so a time range moves with each read.
 */
export function alertFilterParams(filter: FilterConditionGroup | null, now: number): AlertFilterParams {
  const params: AlertFilterParams = {};
  for (const { field, value } of alertConditionsOf(filter)) {
    if (field === 'status' || field === 'severity') params[field] = Array.isArray(value) ? value.join(',') : String(value);
    else if (field === 'orgId' || field === 'deviceId') params[field] = String(value);
    else if (field === 'triggeredAt') params.startDate = rangeStart(value, now)?.toISOString();
    else if (field === 'aiNoise') params.hideAiNoise = 'true';
    else if (field === 'stale') params.stale = String(value);
  }
  const part = devicePartOf(filter);
  if (part) params.deviceFilter = JSON.stringify(part);
  return params;
}
