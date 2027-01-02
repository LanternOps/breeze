import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, Save, Search } from 'lucide-react';

import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { orgScopeKey, useOrgScope } from '../../hooks/useOrgScope';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { toCsv } from '@/lib/csvExport';
import { nameWithOrg } from '@/lib/nameWithOrg';
import { usePermissions } from '@/lib/permissions';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';
import { keepHashAcrossOrgSwitch } from '../../lib/orgSwitch';
import { replaceUrl } from '../../lib/replaceUrl';
import { ActionError, runAction } from '../../lib/runAction';
import { EntityLink } from '../shared/EntityLink';
import { DeviceCell } from '../shared/list';
import { PageHeader } from '../shared/PageHeader';
import { showToast } from '../shared/Toast';
import { ErrorState } from '../shared/states/ErrorState';
import { MissingValue } from '../shared/states/MissingValue';
import { ListShownFooter } from '../billing/shared/ListShownFooter';
import { HistoryTable, type HistoryColumn } from '../shared/history/HistoryTable';
import { formatNumber } from '@/lib/i18n/format';
import { LogScopeFilters } from './LogScopeFilters';
import { SaveLogSearchDialog } from './SaveLogSearchDialog';
import {
  DEFAULT_LOG_FILTERS, LAST_HOURS, LOG_CATEGORIES, LOG_LEVELS, ROW_COUNTS,
  filterFields, filtersOfSaved, hoursBefore, logHashAcrossOrgSwitch, logSearchHash, parseLogSearchHash, resolveTimes, toDatetimeLocalInput,
  type LogCategory, type LogFilters, type LogLevel, type LogSearchView, type SavedLogFilters,
} from './logSearchFilters';

type EventLogRow = {
  log: {
    id: string;
    timestamp: string;
    level: LogLevel;
    category: LogCategory;
    source: string;
    eventId: string | null;
    message: string;
    deviceId: string;
    orgId?: string | null;
  };
  device: {
    id: string;
    hostname: string;
    displayName: string | null;
    siteId: string;
  } | null;
  site: {
    id: string;
    name: string;
  } | null;
};

type SearchResponse = {
  results: EventLogRow[];
  total: number | null;
  totalMode?: 'exact' | 'estimated' | 'none';
  limit: number;
  offset: number;
  hasMore?: boolean;
  nextCursor?: string | null;
  /** Saved searches only: the time this search covered. */
  timeRange?: IsoRange;
};

type IsoRange = { start?: string; end?: string };

type SavedQuery = { id: string; name: string; orgId?: string | null; filters?: SavedLogFilters };

const toggled = <T,>(list: T[], value: T): T[] =>
  list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];

export default function LogSearch() {
  const { t } = useTranslation('common');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { can } = usePermissions();
  // What the form holds. With a saved search chosen the form shows that one's filters.
  const [form, setForm] = useState<LogSearchView>({ savedQueryId: '', filters: DEFAULT_LOG_FILTERS });
  // The search on screen. Typed text waits for Search or Enter, so that a search
  // is sent once. Null until the address has been read.
  const [asked, setAsked] = useState<LogSearchView | null>(null);
  const [savedQueries, setSavedQueries] = useState<SavedQuery[] | null>(null);
  const [savedQueriesError, setSavedQueriesError] = useState(false);
  const [savedQueriesVersion, setSavedQueriesVersion] = useState(0);
  const searchRequest = useRef<AbortController | null>(null);
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const organizations = useOrgStore((s) => s.organizations);
  const scope = useOrgScope();
  const orgName = (orgId: string) => organizations?.find((org) => org.id === orgId)?.name;
  const allOrgsInView = scope.scope === 'all';

  const { savedQueryId } = form;
  const saved = savedQueries?.find((entry) => entry.id === savedQueryId);
  const filters = saved ? filtersOfSaved(saved.filters) : form.filters;
  const { times, limit } = filters;
  // Nothing can be changed from filters that are not known.
  const filtersUnknown = savedQueryId !== '' && !saved;

  // Up to when the last search looked. The fields show it while the range moves with the clock.
  const [searchedTo, setSearchedTo] = useState(() => new Date());
  // What the last search asked for. Every read of one search covers the same
  // time, also when newer logs arrive in between.
  const payload = useRef<Record<string, unknown> & { timeRange?: IsoRange }>({});
  const startTime = times.lastHours === null ? times.start : toDatetimeLocalInput(hoursBefore(searchedTo, times.lastHours));
  const endTime = times.lastHours === null && times.end !== null ? times.end : toDatetimeLocalInput(searchedTo);

  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState(false);
  const [naming, setNaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<EventLogRow[]>([]);
  const [nextOffset, setNextOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [total, setTotal] = useState<number | null>(null);
  const [totalIsEstimate, setTotalIsEstimate] = useState(false);
  // Whether an answer came for the rows on screen. Without one there is no count and no "no logs".
  const [answered, setAnswered] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const canSearch = resolveTimes(times, new Date()) !== null;

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetchWithAuth('/logs/queries', {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
        });
        if (!response.ok) throw new Error();
        const { data }: { data?: SavedQuery[] } = await response.json();
        if (controller.signal.aborted) return;
        setSavedQueries(Array.isArray(data) ? data : []);
        setSavedQueriesError(false);
      } catch {
        if (!controller.signal.aborted) setSavedQueriesError(true);
      }
    })();
    return () => controller.abort();
  }, [savedQueriesVersion]);

  useEffect(() => {
    const read = () => {
      const view = parseLogSearchHash(window.location.hash);
      setForm(view);
      setAsked(view);
    };
    read();
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, []);

  useEffect(() => keepHashAcrossOrgSwitch(() => logHashAcrossOrgSwitch(window.location.hash)), []);

  const ask = useCallback((view: LogSearchView) => {
    setForm(view);
    setAsked(view);
    // Times that make no range have no address.
    if (view.savedQueryId || resolveTimes(view.filters.times, new Date())) {
      const { pathname, search } = window.location;
      replaceUrl(`${pathname}${search}${logSearchHash(window.location.hash, view)}`);
    }
  }, []);

  const setSearchFailed = useCallback((more: boolean, reason: string | null) => {
    if (more) setMoreError(true);
    else setSearchError(reason ?? stableT('longTail.logs.LogSearch.errors.searchFailed'));
  }, [stableT]);

  const readLogs = useCallback(async (offset: number) => {
    searchRequest.current?.abort();
    const controller = new AbortController();
    searchRequest.current = controller;
    const more = offset > 0;
    setMoreError(false);
    setLoading(!more);
    setLoadingMore(more);
    try {
      const response = await fetchWithAuth('/logs/search', {
        method: 'POST',
        body: JSON.stringify({ ...payload.current, offset }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
      });

      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        if (controller.signal.aborted) return;
        setSearchFailed(more, typeof body.error === 'string' ? body.error : null);
        return;
      }

      const data: SearchResponse = await response.json();
      if (controller.signal.aborted) return;
      const rows = Array.isArray(data.results) ? data.results : [];
      const pageSize = data.limit > 0 ? data.limit : DEFAULT_LOG_FILTERS.limit;
      // A log that arrives late moves the lines after it: one read twice is shown once.
      setResults((prev) => {
        if (!more) return rows;
        const have = new Set(prev.map((row) => row.log.id));
        return [...prev, ...rows.filter((row) => !have.has(row.log.id))];
      });
      const isEstimate = data.totalMode === 'estimated';
      // With more lines to come, an estimate no higher than the lines read so far says nothing.
      setTotal(isEstimate && data.hasMore && (data.total ?? 0) <= offset + rows.length ? null : data.total ?? null);
      setTotalIsEstimate(isEstimate);
      setAnswered(true);
      // A saved search answers with the time it covered.
      if (data.timeRange && !payload.current.timeRange) {
        payload.current = { ...payload.current, timeRange: data.timeRange };
        const to = new Date(data.timeRange.end ?? '');
        if (!Number.isNaN(to.getTime())) setSearchedTo(to);
      }
      setNextOffset(offset + pageSize);
      setHasMore(data.hasMore ?? (data.total !== null && offset + pageSize < data.total));
    } catch (err) {
      if (controller.signal.aborted) return;
      // The browser's own words ("Failed to fetch") are for the console.
      console.error('[LogSearch] the search failed', err);
      setSearchFailed(more, null);
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [setSearchFailed]);

  useEffect(() => {
    if (!asked) return undefined;
    searchRequest.current?.abort();
    setSearchError(null);
    setMoreError(false);
    setLoadingMore(false);
    setError(null);
    setResults([]);
    setTotal(null);
    setAnswered(false);
    setHasMore(false);
    // Without one the search covers every organization of the user.
    const orgId = currentOrgId ?? undefined;
    if (asked.savedQueryId) {
      payload.current = { savedQueryId: asked.savedQueryId, orgId };
    } else {
      const range = resolveTimes(asked.filters.times, new Date());
      if (!range) {
        setLoading(false);
        setError(stableT('longTail.logs.LogSearch.errors.invalidTimeRange'));
        return undefined;
      }
      setSearchedTo(range.end);
      payload.current = {
        orgId,
        ...filterFields(asked.filters),
        timeRange: { start: range.start.toISOString(), end: range.end.toISOString() },
      };
    }
    void readLogs(0);
    return () => searchRequest.current?.abort();
  }, [asked, currentOrgId, readLogs, stableT]);

  // Devices and sites belong to an organization: a choice made in one says nothing in the next.
  const scopeKey = scope.ready ? orgScopeKey(scope) : null;
  const scopeBefore = useRef(scopeKey);
  useEffect(() => {
    const before = scopeBefore.current;
    if (scopeKey === null) return;
    scopeBefore.current = scopeKey;
    if (before === null || before === scopeKey) return;
    if (!form.savedQueryId && (form.filters.deviceIds || form.filters.siteIds)) {
      ask({ savedQueryId: '', filters: { ...form.filters, deviceIds: undefined, siteIds: undefined } });
    }
  }, [scopeKey, form, ask]);

  /** A change of a saved search makes it a custom one that starts from the same filters. */
  const changed = (change: Partial<LogFilters>): LogSearchView => ({ savedQueryId: '', filters: { ...filters, ...change } });
  const type = (change: Partial<LogFilters>) => setForm(changed(change));
  const choose = (change: Partial<LogFilters>) => ask(changed(change));
  const searchAgain = () => ask({ savedQueryId, filters: { ...form.filters } });

  const searchOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) searchAgain();
  };

  // Editing the start keeps an end that moves with the clock; only setting the end fixes it.
  // A year being typed passes through 0002, 0020 and 0202: that is no search yet.
  const setTime = (value: string, change: Partial<LogFilters>) =>
    (value && new Date(value).getFullYear() < 1970 ? type : choose)(change);
  const changeStart = (start: string) =>
    setTime(start, { times: { lastHours: null, start, end: times.lastHours === null ? times.end : null } });
  const changeEnd = (end: string) =>
    setTime(end, { times: { lastHours: null, start: startTime, end: end || null } });
  const changeRange = (value: string) =>
    choose({ times: value === 'custom' ? { lastHours: null, start: startTime, end: null } : { lastHours: Number(value) } });
  const lastHoursLabels: Record<number, string> = {
    1: t('longTail.logs.LogSearch.ranges.lastHour'),
    24: t('longTail.logs.LogSearch.ranges.last24Hours'),
    168: t('longTail.logs.LogSearch.ranges.last7Days'),
    720: t('longTail.logs.LogSearch.ranges.last30Days'),
  };
  const hoursText = (hours: number) =>
    lastHoursLabels[hours] ?? t('longTail.logs.LogSearch.ranges.lastHours', { count: hours, formattedCount: formatNumber(hours) });
  const withChosen = (offered: readonly number[], chosen: number | null) =>
    chosen === null || offered.includes(chosen) ? offered : [...offered, chosen].sort((a, b) => a - b);
  const endIsNow = times.lastHours !== null || times.end === null;

  // The API files a saved search under one organization, and does not choose one itself.
  const needsOneOrg = scope.scope === 'all' && (organizations ?? []).length > 1;
  const cannotSave = Boolean(savedQueryId) || loading || !canSearch;

  const saveQuery = async (name: string): Promise<boolean> => {
    try {
      await runAction({
        request: () => fetchWithAuth('/logs/queries', {
          method: 'POST',
          body: JSON.stringify({
            name,
            isShared: false,
            ...(currentOrgId ? { orgId: currentOrgId } : {}),
            filters: {
              ...filterFields(filters),
              ...(times.lastHours !== null
                ? { lastHours: times.lastHours }
                : {
                    timeRange: {
                      start: new Date(times.start).toISOString(),
                      ...(times.end !== null ? { end: new Date(times.end).toISOString() } : {}),
                    },
                  }),
            },
          }),
        }),
        errorFallback: t('longTail.logs.LogSearch.errors.saveFailed'),
        successMessage: t('longTail.logs.LogSearch.saveDialog.saved', { name, interpolation: { escapeValue: false } }),
      });
    } catch (err) {
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('longTail.logs.LogSearch.errors.saveFailed') });
      }
      return false;
    }
    setSavedQueriesVersion((version) => version + 1);
    return true;
  };

  // The API answers a search for security logs only to who may run actions on devices.
  const offeredCategories = LOG_CATEGORIES.filter((category) =>
    category !== 'security' || can('devices', 'execute') || filters.categories.includes(category));

  // The table and the file say them in the same words; one that is not known reads as itself.
  const levelText = (level: string) => t(/* i18n-dynamic */ `longTail.logs.LogSearch.levels.${level}`, { defaultValue: level });
  const categoryText = (category: string) => t(/* i18n-dynamic */ `longTail.logs.LogSearch.categories.${category}`, { defaultValue: category });

  const allColumns: HistoryColumn<EventLogRow>[] = [
    {
      id: 'timestamp', label: t('longTail.logs.LogSearch.table.timestamp'), card: 'subtitle',
      cell: ({ log }) => <span className="whitespace-nowrap text-xs text-muted-foreground">{formatDateTime(log.timestamp)}</span>,
    },
    {
      id: 'level', label: t('longTail.logs.LogSearch.table.level'),
      cell: ({ log }) => <span className="rounded bg-muted px-2 py-0.5 text-xs font-medium">{levelText(log.level)}</span>,
    },
    { id: 'category', label: t('longTail.logs.LogSearch.table.category'), cell: ({ log }) => categoryText(log.category) },
    { id: 'source', label: t('longTail.logs.LogSearch.source'), cell: ({ log }) => log.source || <MissingValue reason="notReported" /> },
    {
      id: 'message', label: t('longTail.logs.LogSearch.table.message'), card: 'title',
      cell: ({ log }) => <div className="max-w-[320px] text-xs 2xl:max-w-[640px] leading-relaxed wrap-break-word">{log.message || <MissingValue reason="notReported" />}</div>,
      cardCell: ({ log }) => log.message || <MissingValue reason="notReported" />,
    },
    {
      id: 'device', label: t('common:labels.device'),
      cell: ({ log, device, site }) => (
        <div className="text-xs">
          <DeviceCell
            device={{
              id: log.deviceId,
              name: device?.displayName || device?.hostname || log.deviceId,
              hostname: device?.hostname,
              orgId: log.orgId,
              orgName: log.orgId ? orgName(log.orgId) : undefined,
            }}
            className="max-sm:justify-end [&_a]:text-xs"
          />
          <div className="text-muted-foreground">
            {site
              ? <EntityLink kind="site" id={can('sites', 'read') ? site.id : ''} name={site.name} tone="muted" />
              : t('longTail.logs.LogSearch.unknownSite')}
          </div>
        </div>
      ),
    },
  ];
  // Newest first, or as the saved search has it: each order is by one of these columns.
  const order = filters.order ?? { by: 'timestamp', direction: 'desc' as const };
  // The order of a saved search that is not known here is not guessed.
  const columns = allColumns.map((column) => (column.id === order.by && !filtersUnknown ? { ...column, fixedOrder: order.direction } : column));

  const exportCsv = () => {
    if (results.length === 0) {
      setError(t('longTail.logs.LogSearch.errors.noRowsExport'));
      return;
    }

    const header = [
      t('longTail.logs.LogSearch.table.timestamp'),
      t('longTail.logs.LogSearch.table.level'),
      t('longTail.logs.LogSearch.table.category'),
      t('longTail.logs.LogSearch.source'),
      t('longTail.logs.LogSearch.table.eventId'),
      t('longTail.logs.LogSearch.table.message'),
      t('common:labels.device'),
      t('common:labels.site'),
      ...(allOrgsInView ? [t('common:labels.organization')] : []),
    ];

    const rows = results.map((row) => [
      row.log.timestamp,
      levelText(row.log.level),
      categoryText(row.log.category),
      row.log.source,
      row.log.eventId ?? '',
      row.log.message,
      row.device?.displayName || row.device?.hostname || row.log.deviceId,
      row.site?.name ?? '',
      ...(allOrgsInView ? [row.log.orgId ? orgName(row.log.orgId) ?? '' : ''] : []),
    ]);

    // Neutralize spreadsheet-formula injection from agent-supplied fields
    // (message/source/category/hostname) before quoting (F7).
    const csv = toCsv(header, rows);

    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `fleet-logs-${new Date().toISOString().slice(0, 19)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const shown = formatNumber(results.length);
  const countText = loading
    ? t('longTail.logs.LogSearch.loading')
    : !answered
      ? null
      : total === null
        ? t('longTail.logs.LogSearch.resultsCountWithoutTotal', { shown })
        : totalIsEstimate
          ? t('longTail.logs.LogSearch.resultsCountEstimate', { shown, total: formatNumber(total) })
          : t('longTail.logs.LogSearch.resultsCount', { shown, total: formatNumber(total) });

  return (
    <section className="space-y-4">
      <PageHeader title={t('longTail.logs.LogSearch.title')} description={t('longTail.logs.LogSearch.description')} />
      <div className="rounded-lg border bg-card p-4 shadow-xs">
        <div className="mb-3">
          <label htmlFor="log-search-saved" className="mb-1 block text-xs font-medium text-muted-foreground">
            {t('longTail.logs.LogSearch.savedQueries')}
          </label>
          <select
            id="log-search-saved"
            value={savedQueryId}
            onChange={(event) => ask({ savedQueryId: event.target.value, filters })}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm sm:w-auto"
          >
            <option value="">{t('longTail.logs.LogSearch.customSearch')}</option>
            {filtersUnknown && <option value={savedQueryId}>{t('longTail.logs.LogSearch.savedQuery')}</option>}
            {nameWithOrg(savedQueries ?? [], allOrgsInView ? orgName : undefined).map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
          </select>
          {savedQueriesError && (
            <p className="mt-1 text-xs text-destructive" role="status">{t('longTail.logs.LogSearch.errors.savedQueriesFailed')}</p>
          )}
        </div>
        {filtersUnknown && (savedQueries || savedQueriesError) && (
          <p className="mb-3 text-sm text-muted-foreground">{t('longTail.logs.LogSearch.usingSavedFilters')}</p>
        )}
        <fieldset disabled={filtersUnknown} className="min-w-0">
        <div className="grid gap-3 lg:grid-cols-5">
          <div className="lg:col-span-2">
            <label htmlFor="log-search-query" className="mb-1 block text-xs font-medium text-muted-foreground">{t('common:actions.search')}</label>
            <input
              id="log-search-query"
              value={filters.query}
              maxLength={500}
              onChange={(event) => type({ query: event.target.value })}
              onKeyDown={searchOnEnter}
              placeholder={t('longTail.logs.LogSearch.searchPlaceholder')}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>

          <div>
            <label htmlFor="log-search-source" className="mb-1 block text-xs font-medium text-muted-foreground">{t('longTail.logs.LogSearch.source')}</label>
            <input
              id="log-search-source"
              value={filters.source}
              maxLength={255}
              onChange={(event) => type({ source: event.target.value })}
              onKeyDown={searchOnEnter}
              placeholder={t('longTail.logs.LogSearch.sourcePlaceholder')}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>

          <div className="lg:col-span-2">
            <label htmlFor="log-search-range" className="mb-1 block text-xs font-medium text-muted-foreground">{t('longTail.logs.LogSearch.timeRange')}</label>
            <select
              id="log-search-range"
              data-testid="log-search-range"
              value={times.lastHours ?? 'custom'}
              onChange={(event) => changeRange(event.target.value)}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            >
              {withChosen(LAST_HOURS, times.lastHours).map((hours) => <option key={hours} value={hours}>{hoursText(hours)}</option>)}
              <option value="custom">{t('longTail.logs.LogSearch.ranges.custom')}</option>
            </select>
          </div>

          <div className="lg:col-span-2">
            <label htmlFor="log-search-start" className="mb-1 block text-xs font-medium text-muted-foreground">{t('longTail.logs.LogSearch.start')}</label>
            <input
              id="log-search-start"
              type="datetime-local"
              value={startTime}
              onChange={(event) => changeStart(event.target.value)}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>

          <div className="lg:col-span-2">
            <label htmlFor="log-search-end" className="mb-1 block text-xs font-medium text-muted-foreground">{t('longTail.logs.LogSearch.end')}</label>
            <input
              id="log-search-end"
              type="datetime-local"
              value={endTime}
              onChange={(event) => changeEnd(event.target.value)}
              aria-describedby={endIsNow ? 'log-search-end-now' : undefined}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
            {endIsNow && (
              <p id="log-search-end-now" className="mt-1 text-xs text-muted-foreground">{t('longTail.logs.LogSearch.endIsNow')}</p>
            )}
          </div>

          <div>
            <label htmlFor="log-search-rows" className="mb-1 block text-xs font-medium text-muted-foreground">{t('longTail.logs.LogSearch.rows')}</label>
            <select
              id="log-search-rows"
              value={limit}
              onChange={(event) => choose({ limit: Number(event.target.value) })}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            >
              {withChosen(ROW_COUNTS, limit).map((rows) => <option key={rows} value={rows}>{rows}</option>)}
            </select>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap gap-x-6 gap-y-3">
          <div role="group" aria-label={t('longTail.logs.LogSearch.table.level')} className="flex flex-wrap gap-2">
            {LOG_LEVELS.map((level) => (
              <label key={level} className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm">
                <input
                  type="checkbox"
                  checked={filters.levels.includes(level)}
                  onChange={() => choose({ levels: toggled(filters.levels, level) })}
                />
                {t(/* i18n-dynamic */ `longTail.logs.LogSearch.levels.${level}`)}
              </label>
            ))}
          </div>
          <div role="group" aria-label={t('longTail.logs.LogSearch.table.category')} className="flex flex-wrap gap-2">
            {offeredCategories.map((category) => (
              <label key={category} className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm">
                <input
                  type="checkbox"
                  checked={filters.categories.includes(category)}
                  onChange={() => choose({ categories: toggled(filters.categories, category) })}
                />
                {t(/* i18n-dynamic */ `longTail.logs.LogSearch.categories.${category}`)}
              </label>
            ))}
          </div>
        </div>
        {!filtersUnknown && !can('devices', 'execute') && (filters.categories.length === 0 || filters.categories.includes('security')) && (
          <p className="mt-2 text-xs text-muted-foreground" data-testid="log-search-no-security">{t('longTail.logs.LogSearch.securityNotIncluded')}</p>
        )}
        <LogScopeFilters
          deviceIds={filters.deviceIds}
          siteIds={filters.siteIds}
          onDevices={(deviceIds) => choose({ deviceIds })}
          onSites={(siteIds) => choose({ siteIds })}
        />
        {filters.order && (
          <p className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm" data-testid="log-search-order">
            <span>
              {t('longTail.logs.LogSearch.order', {
                value: t(/* i18n-dynamic */ `longTail.logs.LogSearch.orders.${filters.order.by}.${filters.order.direction}`),
              })}
            </span>
            <button type="button" onClick={() => choose({ order: undefined })} className="font-medium text-primary hover:underline">
              {t('longTail.logs.LogSearch.newestFirst')}
            </button>
          </p>
        )}
        </fieldset>

        <div className="mt-4 flex flex-wrap gap-2">
          <button
            onClick={searchAgain}
            disabled={loading || (!savedQueryId && !canSearch)}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            <Search className="h-4 w-4" />
            {t('longTail.logs.LogSearch.searchFleetLogs')}
          </button>

          {can('devices', 'write') && (
            <button
              type="button"
              onClick={() => { if (!needsOneOrg) setNaming(true); }}
              disabled={!needsOneOrg && cannotSave}
              // aria-disabled, not disabled: the reason can be reached and read.
              aria-disabled={needsOneOrg || undefined}
              aria-describedby={needsOneOrg ? 'log-search-save-reason' : undefined}
              className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm disabled:opacity-50 aria-disabled:opacity-50"
            >
              <Save className="h-4 w-4" />
              {t('longTail.logs.LogSearch.saveQuery')}
            </button>
          )}

          <button
            onClick={exportCsv}
            disabled={results.length === 0}
            className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm disabled:opacity-50"
          >
            <Download className="h-4 w-4" />
            {results.length === 0
              ? t('longTail.logs.LogSearch.exportCsv')
              : t('longTail.logs.LogSearch.exportShown', { count: results.length, formattedCount: formatNumber(results.length) })}
          </button>
        </div>
        {needsOneOrg && can('devices', 'write') && (
          <p id="log-search-save-reason" className="mt-2 text-xs text-muted-foreground">{t('longTail.logs.LogSearch.saveNeedsOrganization')}</p>
        )}

        {error && (
          <p className="mt-3 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </p>
        )}
      </div>

      <div className="rounded-lg border bg-card shadow-xs">
        <div className="flex items-center justify-between border-b px-4 py-3">
          <h2 className="text-sm font-semibold">{t('longTail.logs.LogSearch.resultsTitle')}</h2>
          <span className="text-xs text-muted-foreground" data-testid="log-search-count">
            {countText}
          </span>
        </div>

        <HistoryTable
          label={t('longTail.logs.LogSearch.resultsTitle')}
          columns={columns}
          rows={results}
          getRowId={(row) => row.log.id}
          total={totalIsEstimate ? null : total}
          empty={!loading && answered && !searchError && (
            <p className="px-3 py-10 text-center text-sm text-muted-foreground">{t('longTail.logs.LogSearch.empty')}</p>
          )}
          className="max-sm:p-3 [&_td]:align-top"
          testId="log-search"
        />
        {searchError && (
          <ErrorState
            message={searchError}
            onRetry={searchAgain}
            busy={loading}
            testId="log-search-error"
          />
        )}

        {hasMore && (
          <ListShownFooter
            list={{
              rows: results.map((row) => ({ id: row.log.id })),
              total: totalIsEstimate ? null : total,
              hasMore, loading, loadingMore, moreError,
              loadMore: () => void readLogs(nextOffset),
            }}
            testIdPrefix="log-search"
          />
        )}
      </div>
      {naming && <SaveLogSearchDialog onClose={() => setNaming(false)} onSave={saveQuery} />}
    </section>
  );
}
