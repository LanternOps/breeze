import { REPORT_TYPES, type ReportType } from '@breeze/shared';
import type { Report, ReportSchedule } from '../ReportsList';
import type { SeriesDetail, SeriesOrgStatus, SeriesTargets } from './types';

/** Name | Covers | Type | Schedule | Format | Last generated | Actions (W01's table). */
export const SAVED_REPORTS_COLUMN_COUNT = 7;

export type ReportsListFilter = 'all' | 'multi' | 'single' | 'combined';
export const REPORTS_LIST_FILTERS: readonly ReportsListFilter[] = ['all', 'multi', 'single', 'combined'];

export type ReportsListEntry =
  | { kind: 'report'; report: Report }
  | { kind: 'series'; detail: SeriesDetail };

export type ReportsListSort = 'name' | 'type' | 'schedule' | 'lastGenerated';
const SORTS: readonly ReportsListSort[] = ['name', 'type', 'schedule', 'lastGenerated'];
/** In the order a schedule sorts by: how often it runs. */
export const REPORT_SCHEDULES: readonly ReportSchedule[] = ['one_time', 'daily', 'weekly', 'monthly'];

export interface ReportsListView {
  filter: ReportsListFilter;
  seriesId: string | null;
  /** Recent runs in place of the reports. */
  tab?: 'runs';
  q?: string;
  type?: ReportType;
  schedule?: ReportSchedule;
  /** Left out: the order of the server, the report changed last first. */
  sort?: ReportsListSort;
  dir?: 'desc';
}
export const DEFAULT_REPORTS_LIST_VIEW: ReportsListView = { filter: 'all', seriesId: null };

/** What an entry covers, for the filter chips. A child row is "multi". */
export function entryCoverKind(entry: ReportsListEntry): Exclude<ReportsListFilter, 'all'> {
  if (entry.kind === 'series') return 'multi';
  const { report } = entry;
  if (report.seriesId) return 'multi';
  if (!report.orgId && report.partnerId) return 'combined';
  return 'single';
}

/**
 * Grouped (All organizations, partner-wide user): one entry per series, then
 * the standalone rows (children never appear twice). Org view: the list API's
 * rows as-is — children are ordinary rows with a Multi-org badge (spec §3.7).
 */
export function buildListEntries(reports: Report[], series: SeriesDetail[], grouped: boolean): ReportsListEntry[] {
  const reportEntries: ReportsListEntry[] = reports
    .filter((report) => !(grouped && report.seriesId))
    .map((report) => ({ kind: 'report', report }));
  if (!grouped) return reportEntries;
  return [...series.map((detail): ReportsListEntry => ({ kind: 'series', detail })), ...reportEntries];
}

export function filterListEntries(entries: ReportsListEntry[], filter: ReportsListFilter): ReportsListEntry[] {
  return filter === 'all' ? entries : entries.filter((entry) => entryCoverKind(entry) === filter);
}

const entryOf = (entry: ReportsListEntry) =>
  entry.kind === 'series'
    ? { name: entry.detail.series.name, orgName: '', type: entry.detail.series.type, schedule: entry.detail.series.schedule, lastGenerated: summarizeSeriesDelivery(entry.detail.orgs).lastRunAt }
    : { name: entry.report.name, orgName: entry.report.orgName ?? '', type: entry.report.type, schedule: entry.report.schedule, lastGenerated: entry.report.lastGeneratedAt };

/** Search, type and schedule. The search looks at the name of the report and of its organization. */
export function searchListEntries(entries: ReportsListEntry[], view: ReportsListView): ReportsListEntry[] {
  const words = (view.q ?? '').trim().toLowerCase();
  if (!words && !view.type && !view.schedule) return entries;
  return entries.filter((entry) => {
    const { name, orgName, type, schedule } = entryOf(entry);
    return (!view.type || type === view.type)
      && (!view.schedule || schedule === view.schedule)
      && (!words || name.toLowerCase().includes(words) || orgName.toLowerCase().includes(words));
  });
}

/** `typeLabel` because the types sort by what the person reads. What never ran comes last in both directions. */
export function sortListEntries(entries: ReportsListEntry[], view: ReportsListView, typeLabel: (type: ReportType) => string): ReportsListEntry[] {
  const { sort } = view;
  if (!sort) return entries;
  const sign = view.dir === 'desc' ? -1 : 1;
  return entries
    .map((entry) => ({ entry, of: entryOf(entry) }))
    .sort(({ of: a }, { of: b }) => {
      if (sort === 'lastGenerated') {
        if (!a.lastGenerated || !b.lastGenerated) return Number(!a.lastGenerated) - Number(!b.lastGenerated);
        return sign * (Date.parse(a.lastGenerated) - Date.parse(b.lastGenerated));
      }
      if (sort === 'schedule') return sign * (REPORT_SCHEDULES.indexOf(a.schedule as ReportSchedule) - REPORT_SCHEDULES.indexOf(b.schedule as ReportSchedule));
      return sign * (sort === 'type' ? typeLabel(a.type as ReportType).localeCompare(typeLabel(b.type as ReportType)) : a.name.localeCompare(b.name));
    })
    .map(({ entry }) => entry);
}

/** A click on a column: that column (a date starts with the newest), then the other direction. */
export function nextSort(view: ReportsListView, sort: ReportsListSort): ReportsListView {
  const desc = view.sort === sort ? view.dir !== 'desc' : sort === 'lastGenerated';
  return { ...view, sort, dir: desc ? 'desc' : undefined };
}

// ---- hash: '' | runs | <filter> | series/<uuid> | <filter>/series/<uuid>, then &q=&type=&schedule=&sort=&dir= ----
const FILTER_TO_HASH: Record<ReportsListFilter, string> = { all: '', multi: 'multi-org', single: 'single-org', combined: 'combined' };
const HASH_TO_FILTER: Record<string, ReportsListFilter> = { 'multi-org': 'multi', 'single-org': 'single', combined: 'combined' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function formatReportsListHash(view: ReportsListView): string {
  const head = view.tab === 'runs'
    ? 'runs'
    : [FILTER_TO_HASH[view.filter], view.seriesId ? `series/${view.seriesId}` : ''].filter(Boolean).join('/');
  const params = (['q', 'type', 'schedule', 'sort', 'dir'] as const).flatMap((key) => (view[key] ? [`${key}=${encodeURIComponent(view[key])}`] : []));
  return [head, ...params].filter(Boolean).join('&');
}

const oneOf = <T extends string>(values: readonly T[], value: string | null): T | undefined => values.find((known) => known === value);

export function parseReportsListHash(hash: string): ReportsListView | undefined {
  if (!hash) return undefined;
  const parts = hash.split('&');
  const head = parts[0]!.includes('=') ? '' : parts.shift()!;
  const params = new URLSearchParams(parts.join('&'));
  const sort = oneOf(SORTS, params.get('sort'));
  const found: Partial<ReportsListView> = {
    q: params.get('q') || undefined,
    type: oneOf(REPORT_TYPES, params.get('type')),
    schedule: oneOf(REPORT_SCHEDULES, params.get('schedule')),
    sort,
    dir: sort && params.get('dir') === 'desc' ? 'desc' : undefined,
  };
  for (const key of Object.keys(found) as (keyof typeof found)[]) if (found[key] === undefined) delete found[key];
  if (head === 'runs') return { filter: 'all', seriesId: null, tab: 'runs', ...found };
  const segments = head.split('/').filter(Boolean);
  let filter: ReportsListFilter = 'all';
  if (HASH_TO_FILTER[segments[0]!]) filter = HASH_TO_FILTER[segments.shift()!]!;
  if (segments.length === 0) return { filter, seriesId: null, ...found };
  if (segments.length === 2 && segments[0] === 'series' && UUID.test(segments[1]!)) {
    return { filter, seriesId: segments[1]!, ...found };
  }
  return undefined;
}

// ---- one run of one report: 'run/<report uuid>/<run uuid>' ----
export interface ReportRunLink { reportId: string; runId: string }

/** Opens Recent runs at the runs of one report, with that run marked. */
export function reportRunHref(reportId: string, runId: string): string {
  return `/reports#run/${encodeURIComponent(reportId)}/${encodeURIComponent(runId)}`;
}

export function parseReportRunHash(hash: string): ReportRunLink | undefined {
  const [kind, reportId, runId, ...rest] = hash.split('/');
  if (kind !== 'run' || rest.length > 0 || !UUID.test(reportId ?? '') || !UUID.test(runId ?? '')) return undefined;
  return { reportId: reportId!, runId: runId! };
}

// ---- delivery summary (spec §3.7 "Oct 1 · 17/18 delivered · 1 no recipient ⚠") ----
const COVERED_STATES = new Set<SeriesOrgStatus['state']>(['active', 'blocked_no_authority', 'blocked_no_recipients']);

export interface SeriesDeliverySummary {
  lastRunAt: string | null;
  delivered: number;
  total: number;
  noRecipient: number;
  blocked: number;
}

/** "Delivered" counts `sent` only — a partial send is not reported as delivered. */
export function summarizeSeriesDelivery(orgs: SeriesOrgStatus[]): SeriesDeliverySummary {
  const covered = orgs.filter((o) => COVERED_STATES.has(o.state));
  let lastRunAt: string | null = null;
  for (const o of covered) {
    const at = o.lastRun?.completedAt ?? null;
    if (at && (!lastRunAt || at > lastRunAt)) lastRunAt = at;
  }
  return {
    lastRunAt,
    delivered: covered.filter((o) => o.lastRun?.deliveryStatus === 'sent').length,
    total: covered.length,
    noRecipient: covered.filter((o) => o.state === 'blocked_no_recipients' || o.lastRun?.deliveryStatus === 'no_recipients').length,
    blocked: covered.filter((o) => o.state === 'blocked_no_authority').length,
  };
}

export function seriesCoveredOrgCount(detail: SeriesDetail): number {
  return detail.orgs.filter((o) => COVERED_STATES.has(o.state)).length;
}

// ---- per-org target edits (drill-down Exclude / Include) ----
export function targetsAfterExclude(detail: SeriesDetail, orgId: string): SeriesTargets {
  const { targetMode } = detail.series;
  return targetMode === 'all'
    ? { targetMode, orgIds: detail.targets.includes(orgId) ? detail.targets : [...detail.targets, orgId] }
    : { targetMode, orgIds: detail.targets.filter((id) => id !== orgId) };
}

export function targetsAfterInclude(detail: SeriesDetail, orgId: string): SeriesTargets {
  const { targetMode } = detail.series;
  return targetMode === 'all'
    ? { targetMode, orgIds: detail.targets.filter((id) => id !== orgId) }
    : { targetMode, orgIds: detail.targets.includes(orgId) ? detail.targets : [...detail.targets, orgId] };
}

/** A Chosen-organizations series keeps at least one org (Review Focus 1). */
export function canExcludeOrg(detail: SeriesDetail, orgId: string): boolean {
  if (detail.series.targetMode === 'all') return true;
  // Only a chosen org that can actually receive a copy counts as "the one
  // that remains" — a suspended or detached one would leave the series empty.
  const stateOf = new Map(detail.orgs.map((o) => [o.orgId, o.state]));
  return detail.targets.some((id) => id !== orgId && stateOf.get(id) !== 'ineligible' && stateOf.get(id) !== 'detached');
}
