// Alerts page hash:
//
//   #filters=<filter>[&q=<search>][&site=<id>][&page=<n>][&size=<n>]
//   and   #<alert id>[&…] to open an alert
//
// `filters` and `q` are the shared filter bar's keys. The page had keys of its
// own before it (`status=`, `severity=`, `hideAiNoise`, spec 2026-10-18 §3.2.1);
// links with them still open and are rewritten to the one form. `site` is no
// filter condition: it has its own chip and resolver (`useSiteFromHash`).
import type { FilterCondition, FilterConditionGroup, ListPageSize } from '@breeze/shared';
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';
import { isGroup, withCondition } from '../shared/filter/filterGroup';
import { translateLegacyFilterKeys, type LegacyFilterKey, type LegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { parseListHash } from '../shared/list/useListHashState';
import { severityOrder, statusOrder, type AlertSeverity, type AlertStatus } from './alertConfig';
import { alertConditionsOf, withDevicePart } from './alertFilterQuery';

const NO_TABS: readonly string[] = [];

/** One value is `equals` and several are `in`, as the bar writes them. */
function choice(field: string, values: readonly string[]): FilterCondition {
  const chosen = [...new Set(values)];
  return chosen.length === 1 ? { field, operator: 'equals', value: chosen[0]! } : { field, operator: 'in', value: chosen };
}

const choiceKey = (field: string, known: readonly string[]): LegacyFilterKey => (values) =>
  values.length > 0 && values.every((v) => known.includes(v)) ? choice(field, values) : null;

export const ALERTS_LEGACY_KEYS: LegacyFilterKeys = {
  status: choiceKey('status', statusOrder),
  severity: choiceKey('severity', severityOrder),
  // `#hideAiNoise` alone is the oldest form.
  hideAiNoise: ([value = '1', ...more]) => {
    if (more.length > 0 || !['0', '1'].includes(value)) return null;
    return value === '1' ? { field: 'aiNoise', operator: 'equals', value: false } : undefined;
  },
};

const LIST_HASH = { legacyKeys: ALERTS_LEGACY_KEYS };

export interface AlertsHashState {
  filter: FilterConditionGroup | null;
  search: string;
  /** The filter cannot be read: the list holds. */
  unreadable: boolean;
  /**
   * The site key exactly as the hash spells it, or null when the hash names
   * none. Not shape-checked here: a malformed key must reach the site resolver
   * (`useSiteFromHash`) and show "not found", never fall back to the unfiltered list.
   */
  site: string | null;
}

function readSite(hash: string): string | null {
  const { params } = parseHashGrammar(hash, NO_TABS);
  // The shared parser drops a key with no value; an empty `site=` is still a site key.
  if (params.site) return params.site.join(',');
  return hash.replace(/^#/, '').split('&').includes('site=') ? '' : null;
}

/** `hash` may carry the leading `#` or not. */
export function parseAlertsHash(hash: string): AlertsHashState {
  const { filter, search, unreadableFilter } = parseListHash(hash, LIST_HASH);
  return { filter, search, unreadable: unreadableFilter !== undefined, site: readSite(hash) };
}

/** Which part of the list is on screen: the shared list's keys `page` and `size`. */
export interface AlertsPlace { page: number; pageSize: ListPageSize }
export const FIRST_PLACE: AlertsPlace = { page: 1, pageSize: 25 };

export function parseAlertsPlace(hash: string): AlertsPlace {
  const { page, pageSize } = parseListHash(hash, LIST_HASH);
  // GET /alerts gives at most 100 rows.
  return { page, pageSize: pageSize !== null && pageSize <= 100 ? pageSize : FIRST_PLACE.pageSize };
}

/** The hash with this page and size; the first page and the usual size are not named. */
export const withPlace = (hash: string, { page, pageSize }: AlertsPlace): string => writeHashKeys(hash, {
  page: page === FIRST_PLACE.page ? null : [String(page)],
  size: pageSize === FIRST_PLACE.pageSize ? null : [String(pageSize)],
}, NO_TABS);

export interface AlertsLink {
  status?: readonly AlertStatus[];
  severity?: readonly AlertSeverity[];
  site?: string;
}

/** The hash of a link to the Alerts page (`#filters=…&site=…`), '' when it names nothing. */
export function encodeAlertsHash({ status = [], severity = [], site }: AlertsLink): string {
  const conditions = [
    ...(status.length > 0 ? [choice('status', status)] : []),
    ...(severity.length > 0 ? [choice('severity', severity)] : []),
  ];
  const filters = encodeListFilter({ operator: 'AND', conditions });
  return writeHashKeys('', { filters: filters ? [filters] : null, site: site ? [site] : null }, NO_TABS);
}

export const withoutSite = (hash: string): string => writeHashKeys(hash, { site: null }, NO_TABS);

/**
 * The hash with the severity of a `/alerts?severity=<v>` link (the palette's
 * recents, old bookmarks) in it. A severity in the hash wins; a value nobody
 * knows holds the list, as the same value in the hash does.
 */
export function foldSeverityParam(param: string, hash: string): string {
  const values = param.toLowerCase().split(',').filter((v) => v !== '');
  const { filter, unreadable } = parseAlertsHash(hash);
  if (values.length === 0 || unreadable) return hash;
  if (alertConditionsOf(filter).some((c) => c.field === 'severity')) return hash;
  const severity = ALERTS_LEGACY_KEYS.severity!(values) as FilterCondition | null;
  const current = translateLegacyFilterKeys(hash, LIST_HASH);
  if (severity === null) {
    // Without the readable part, which would win over the old key.
    return translateLegacyFilterKeys(writeHashKeys(current, { filters: null, severity: values }, NO_TABS), LIST_HASH);
  }
  return writeHashKeys(current, { filters: [encodeListFilter(withCondition(filter, severity, () => true))] }, NO_TABS);
}

// `#<alert id>` opens that alert (the ticket workbench's linked alerts, #9625),
// with or without a filter beside it.
const ALERT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const segments = (hash: string): string[] => hash.replace(/^#/, '').split('&');

export const alertIdFromHash = (hash: string): string | null => segments(hash).find((s) => ALERT_ID.test(s)) ?? null;

export function withoutAlertId(hash: string): string {
  const rest = segments(hash).filter((s) => !ALERT_ID.test(s)).join('&');
  return rest ? `#${rest}` : '';
}

/** The hash with this alert as the opened one, in place of another. */
export function withAlertId(hash: string, alertId: string): string {
  const rest = withoutAlertId(hash).replace(/^#/, '');
  return rest ? `#${alertId}&${rest}` : `#${alertId}`;
}

/**
 * What of the hash means the same in another organization (no leading `#`), or
 * null: the site, whose organization is then named beside it, and the alert's
 * own conditions but its organization. Devices and device groups belong to the
 * organization being left. A filter that cannot be read, or whose device conditions cannot be
 * told apart, is kept as it is, so the list goes on holding.
 */
export function hashAcrossOrgSwitch(hash: string): string | null {
  const { filter, unreadableFilter } = parseListHash(hash, LIST_HASH);
  const own = withDevicePart(filter, null);
  const conditions = own?.conditions.filter((c) => isGroup(c) || !['deviceId', 'orgId'].includes(c.field)) ?? [];
  const kept = unreadableFilter ?? encodeListFilter({ operator: 'AND', conditions });
  const site = readSite(hash);
  return writeHashKeys('', { filters: kept ? [kept] : null, site: site ? [site] : null }, NO_TABS).replace(/^#/, '') || null;
}
