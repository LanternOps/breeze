import { z } from 'zod';
import { DEVICE_LIST_PAGE_SIZES, type DeviceListPageSize } from '../types/deviceList';
import type { FilterCondition, FilterConditionGroup, FilterOperator } from '../types/filters';
import {
  NETWORK_ASSET_APPROVALS,
  NETWORK_ASSET_MONITORING,
  NETWORK_ASSET_TYPES,
  SNMP_COLLECTION_STATES,
} from '../types/networkAssetList';
import type { PrinterState } from '../utils/printerDerivations';
import { checkListFilterBounds } from './deviceList';
import { filterConditionGroupSchema } from './filters';

// ============================================
// Filter
// ============================================

export type NetworkAssetFilterField =
  | 'organization' | 'site' | 'profile' | 'type' | 'approval' | 'monitoring' | 'collection' | 'network' | 'lastSeen'
  | 'linked' | 'manufacturer' | 'tags' | 'printerState' | 'runsOutWithinDays' | 'model';

export interface NetworkAssetFilterRule {
  operators: readonly FilterOperator[];
  /** What a value is. `choice` takes one of `values`. */
  value: 'id' | 'choice' | 'network' | 'time' | 'yesNo' | 'text' | 'days';
  values?: readonly string[];
  /** Who reads the field: the API's asset read, the printers list in the browser, or both. */
  where: 'api' | 'printers' | 'both';
}

const ONE_OF = ['equals', 'notEquals', 'in', 'notIn'] as const satisfies readonly FilterOperator[];
const TEXT = ['contains', 'notContains', 'isEmpty', 'isNotEmpty'] as const satisfies readonly FilterOperator[];

/** A record, so that a new `PrinterState` does not compile until it is listed here. */
const PRINTER_STATES: Record<PrinterState, true> = {
  critical: true, low: true, not_reporting: true, no_supply_data: true, ok: true, not_monitored: true,
};

/**
 * What a network asset list can be filtered by. The API and the web both read
 * it, so a filter the bar can build is one the API takes. A negative operator
 * keeps the rows without a value.
 *
 * `network` takes an IPv4 or IPv6 range or address, `none` (no address) or
 * `outside` (outside the scanned networks of the asset's organization).
 */
export const NETWORK_ASSET_FILTER_RULES: Readonly<Record<NetworkAssetFilterField, NetworkAssetFilterRule>> = {
  organization: { operators: ONE_OF, value: 'id', where: 'both' },
  site: { operators: ONE_OF, value: 'id', where: 'both' },
  profile: { operators: ONE_OF, value: 'id', where: 'api' },
  type: { operators: ONE_OF, value: 'choice', values: NETWORK_ASSET_TYPES, where: 'api' },
  approval: { operators: ONE_OF, value: 'choice', values: NETWORK_ASSET_APPROVALS, where: 'api' },
  monitoring: { operators: ONE_OF, value: 'choice', values: NETWORK_ASSET_MONITORING, where: 'api' },
  collection: { operators: ONE_OF, value: 'choice', values: SNMP_COLLECTION_STATES, where: 'api' },
  network: { operators: ['equals', 'in'], value: 'network', where: 'api' },
  lastSeen: { operators: ['withinLast', 'notWithinLast', 'before', 'after'], value: 'time', where: 'api' },
  linked: { operators: ['equals'], value: 'yesNo', where: 'api' },
  manufacturer: { operators: TEXT, value: 'text', where: 'api' },
  tags: { operators: TEXT, value: 'text', where: 'api' },
  printerState: { operators: ONE_OF, value: 'choice', values: Object.keys(PRINTER_STATES), where: 'printers' },
  runsOutWithinDays: { operators: ['lessThanOrEquals'], value: 'days', where: 'printers' },
  model: { operators: TEXT, value: 'text', where: 'printers' },
};

/** NUL and half of a character: the database takes neither in a text. */
const UNREADABLE_TEXT = /[\u0000\p{Surrogate}]/u;
const id = z.string().guid();
const network = z.union([z.literal(['none', 'outside']), z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()]);
/**
 * A day, or a day and a time in UTC, as the filter bar holds it. Another offset
 * is refused: `last_seen_at` has no zone, so the database would read past it
 * and answer for another time. The database knows no year 0.
 */
const INSTANT = /^(?!0000)(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?Z?)?$/;
const DAYS_PER: Readonly<Record<string, number>> = { minutes: 1 / 1440, hours: 1 / 24, days: 1, weeks: 7, months: 30 };
/** The longest "within the last": a hundred years. Far longer and the start lies before any date the database knows. */
const MAX_WINDOW_DAYS = 36_500;

function isInstant(value: unknown): boolean {
  if (value instanceof Date) return Number.isFinite(value.getTime());
  const day = typeof value === 'string' ? INSTANT.exec(value)?.[1] : undefined;
  if (!day || !Number.isFinite(Date.parse(value as string))) return false;
  // `Date` reads 30 February as a day in March.
  return new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);
}

function isWindow(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const { amount, unit } = value as { amount?: unknown; unit?: unknown };
  return typeof amount === 'number' && amount > 0
    && typeof unit === 'string' && Object.hasOwn(DAYS_PER, unit)
    && amount * DAYS_PER[unit]! <= MAX_WINDOW_DAYS;
}

/** Why the rule does not take one value, or null. */
function valueProblem(rule: NetworkAssetFilterRule, operator: FilterOperator, value: unknown): string | null {
  switch (rule.value) {
    case 'id':
      return id.safeParse(value).success ? null : 'takes an id';
    case 'choice':
      return typeof value === 'string' && rule.values?.includes(value) ? null : `takes one of: ${rule.values?.join(', ')}`;
    case 'network':
      return network.safeParse(value).success ? null : 'takes an IP range or address, "none" or "outside"';
    case 'time':
      if (operator === 'before' || operator === 'after') return isInstant(value) ? null : 'takes a date, or a date and time in UTC';
      return isWindow(value) ? null : 'takes an amount above 0 and a unit (minutes, hours, days, weeks or months), up to 100 years';
    case 'yesNo':
      return typeof value === 'boolean' ? null : 'takes true or false';
    case 'text':
      return typeof value === 'string' && value.trim() !== '' && !UNREADABLE_TEXT.test(value) ? null : 'takes a text';
    case 'days':
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? null : 'takes a number of days';
  }
}

function conditionProblem({ field, operator, value }: FilterCondition, side: 'api' | 'printers'): string | null {
  const rule = Object.hasOwn(NETWORK_ASSET_FILTER_RULES, field)
    ? NETWORK_ASSET_FILTER_RULES[field as NetworkAssetFilterField]
    : undefined;
  if (!rule || (rule.where !== 'both' && rule.where !== side)) return `This list cannot be filtered by "${field}"`;
  if (!rule.operators.includes(operator)) return `"${field}" does not take "${operator}"`;
  if (operator === 'isEmpty' || operator === 'isNotEmpty') return null;
  const isList = operator === 'in' || operator === 'notIn';
  if (isList && (!Array.isArray(value) || value.length === 0)) return `"${field}" ${operator} takes a list of at least one value`;
  for (const single of isList ? (value as unknown[]) : [value]) {
    const problem = valueProblem(rule, operator, single);
    if (problem) return `"${field}" ${operator} ${problem}`;
  }
  return null;
}

/**
 * The first thing the rules refuse, with its field, or null. `side` is who asks.
 * It reads fields, operators and values; how large a filter may be is
 * `checkListFilterBounds`.
 */
export function checkNetworkAssetFilter(
  group: FilterConditionGroup,
  side: 'api' | 'printers',
): { field: string; reason: string } | null {
  for (const entry of group.conditions) {
    if ('conditions' in entry) {
      const inner = checkNetworkAssetFilter(entry, side);
      if (inner) return inner;
      continue;
    }
    const reason = conditionProblem(entry, side);
    if (reason) return { field: entry.field, reason };
  }
  return null;
}

// ============================================
// Requests
// ============================================

/** As the device list: no list is paged further. */
const MAX_PAGE = 10_000;

const filterParameter = z
  .string()
  .max(8000)
  .transform((raw, ctx): unknown => {
    try {
      return JSON.parse(raw);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'filter must be JSON' });
      return z.NEVER;
    }
  })
  .superRefine((raw, ctx) => {
    const issue = checkListFilterBounds(raw);
    if (issue) ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
  })
  .pipe(filterConditionGroupSchema)
  // The fields are not checked here: the read does it with `checkNetworkAssetFilter`.
  .transform((group) => group as FilterConditionGroup);

const flag = z.enum(['true', 'false']).transform((value) => value === 'true');

/**
 * `GET /network/assets`. The sort key and the filter's fields, operators and
 * values are left to the read, whose refusal names them.
 */
export const networkAssetListQuerySchema = z.object({
  orgId: id.optional(),
  siteId: id.optional(),
  /** Only the assets that are active or paused. */
  monitored: flag.default(false),
  search: z
    .string()
    .trim()
    .max(200)
    .refine((text) => !UNREADABLE_TEXT.test(text), 'Invalid characters')
    .transform((text) => text || undefined)
    .optional(),
  filter: filterParameter.optional(),
  sortBy: z.string().min(1).max(64).default('lastSeen'),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
  page: z.coerce.number().int().min(1).max(MAX_PAGE).default(1),
  limit: z.coerce
    .number()
    .refine((n): n is DeviceListPageSize => (DEVICE_LIST_PAGE_SIZES as readonly number[]).includes(n), {
      message: `limit must be one of ${DEVICE_LIST_PAGE_SIZES.join(', ')}`,
    })
    .default(50),
  includeTotal: flag.default(true),
});
/** The request as the read gets it. */
export type NetworkAssetListQuery = z.output<typeof networkAssetListQuerySchema>;

/** `GET /network/assets/summary`. `profileId` narrows `networks` only, never a count. */
export const networkAssetSummaryQuerySchema = z.object({
  orgId: id.optional(),
  siteId: id.optional(),
  profileId: id.optional(),
});
export type NetworkAssetSummaryQuery = z.output<typeof networkAssetSummaryQuerySchema>;
