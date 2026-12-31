// The Analytics page's part of the address:
//
//   #<operations|capacity|sla>[&range=24h|7d|custom&from=…&to=…][&within=30|180|all][&page=2]
//
// `within` and `page` are the storage list's. What stands at its default is left out.
import { STORAGE_RUNWAY_WINDOWS } from '@breeze/shared';
import { parseHashGrammar } from '../../lib/hashParams';
import { replaceUrl } from '../../lib/replaceUrl';

export const ANALYTICS_TABS = ['operations', 'capacity', 'sla'] as const;
export type AnalyticsTab = (typeof ANALYTICS_TABS)[number];
export const ANALYTICS_RANGES = ['24h', '7d', '30d', 'custom'] as const;
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];
export type RunwayWindow = (typeof STORAGE_RUNWAY_WINDOWS)[number];

/** A custom range as `YYYY-MM-DD` local calendar days, end inclusive. */
export type CustomRange = { start: string; end: string };

export type AnalyticsView = {
  tab: AnalyticsTab;
  range: AnalyticsRange;
  /** Set whenever `range` is `custom`. */
  custom: CustomRange | null;
  within: RunwayWindow;
  page: number;
};

export const DEFAULT_ANALYTICS_VIEW: AnalyticsView = { tab: 'operations', range: '30d', custom: null, within: '90', page: 1 };

/** Mirrors the API's MAX_CUSTOM_RANGE_DAYS (apps/api/src/routes/analyticsQueryScope.ts). */
const MAX_CUSTOM_RANGE_DAYS = 366;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A custom range is applied only when both dates are set, in order
 * (`YYYY-MM-DD` compares correctly as a string) and within the API's cap
 * (end date inclusive). The API rejects anything else with a 400; before
 * #9649 it silently fell back to 30 days.
 */
export const isCompleteCustomRange = (start: string, end: string): boolean => {
  if (!DAY.test(start) || !DAY.test(end) || start > end) return false;
  const spanDays = (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000 + 1;
  return Number.isFinite(spanDays) && spanDays <= MAX_CUSTOM_RANGE_DAYS;
};

const oneOf = <T extends string>(known: readonly T[], value: string | undefined): T | undefined =>
  known.find((entry) => entry === value);

/** What an address asks for. A part that is not valid stands at its default. */
export function parseAnalyticsHash(hash: string): AnalyticsView {
  const { tab, params } = parseHashGrammar(hash, ANALYTICS_TABS);
  const start = params.from?.[0] ?? '';
  const end = params.to?.[0] ?? '';
  const range = oneOf(ANALYTICS_RANGES, params.range?.[0]);
  const custom = range === 'custom' && isCompleteCustomRange(start, end) ? { start, end } : null;
  const page = Number(params.page?.[0]);
  return {
    tab: oneOf(ANALYTICS_TABS, tab ?? undefined) ?? DEFAULT_ANALYTICS_VIEW.tab,
    range: range === undefined || (range === 'custom' && !custom) ? DEFAULT_ANALYTICS_VIEW.range : range,
    custom,
    within: oneOf(STORAGE_RUNWAY_WINDOWS, params.within?.[0]) ?? DEFAULT_ANALYTICS_VIEW.within,
    page: Number.isSafeInteger(page) && page > 0 ? page : DEFAULT_ANALYTICS_VIEW.page,
  };
}

export function encodeAnalyticsHash(view: AnalyticsView): string {
  const parts: string[] = [view.tab];
  if (view.range !== DEFAULT_ANALYTICS_VIEW.range) parts.push(`range=${view.range}`);
  if (view.range === 'custom' && view.custom) parts.push(`from=${view.custom.start}`, `to=${view.custom.end}`);
  if (view.within !== DEFAULT_ANALYTICS_VIEW.within) parts.push(`within=${view.within}`);
  if (view.page !== DEFAULT_ANALYTICS_VIEW.page) parts.push(`page=${view.page}`);
  return `#${parts.join('&')}`;
}

/** The current address with `change` made to it; the rest of the view stays. */
export const analyticsHashWith = (change: Partial<AnalyticsView>): string =>
  encodeAnalyticsHash({ ...parseAnalyticsHash(window.location.hash), ...change });

/** Writes a choice into the address in place: a filter is no step of Back. */
export const keepInAddress = (change: Partial<AnalyticsView>): void => replaceUrl(analyticsHashWith(change));
