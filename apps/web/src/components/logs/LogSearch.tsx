import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, Save, Search } from 'lucide-react';

import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { toCsv } from '@/lib/csvExport';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';
import { DeviceCell } from '../shared/list';
import { ErrorState } from '../shared/states/ErrorState';
import { formatNumber } from '@/lib/i18n/format';

type EventLogRow = {
  log: {
    id: string;
    timestamp: string;
    level: 'info' | 'warning' | 'error' | 'critical';
    category: 'security' | 'hardware' | 'application' | 'system';
    source: string;
    eventId: string | null;
    message: string;
    deviceId: string;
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

type SavedQuery = { id: string; name: string };

/** The relative ranges on offer, in hours. */
const LAST_HOURS = [1, 24, 24 * 7, 24 * 30] as const;
type LastHours = (typeof LAST_HOURS)[number];
const HOUR_MS = 60 * 60 * 1000;

/**
 * What the time fields ask for. `lastHours` and an unset `end` both move with
 * the clock: they are turned into times when a search starts, never before.
 */
type TimeChoice =
  | { lastHours: LastHours }
  | { lastHours: null; start: string; end: string | null };

/** The times a search started at `now` covers, or null when they make no range. */
function resolveTimes(choice: TimeChoice, now: Date): { start: Date; end: Date } | null {
  if (choice.lastHours !== null) return { start: new Date(now.getTime() - choice.lastHours * HOUR_MS), end: now };
  const start = new Date(choice.start);
  const end = choice.end === null ? now : new Date(choice.end);
  return !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()) && start <= end ? { start, end } : null;
}

const LEVELS: EventLogRow['log']['level'][] = ['info', 'warning', 'error', 'critical'];

function toDatetimeLocalInput(date: Date): string {
  const offsetMs = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offsetMs).toISOString().slice(0, 16);
}

export default function LogSearch() {
  const { t } = useTranslation('common');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [query, setQuery] = useState('');
  const [source, setSource] = useState('');
  const [selectedLevels, setSelectedLevels] = useState<Array<EventLogRow['log']['level']>>([]);
  const [limit, setLimit] = useState(100);
  const [pageSize, setPageSize] = useState(100);
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [savedQueries, setSavedQueries] = useState<SavedQuery[]>([]);
  const [savedQueryId, setSavedQueryId] = useState('');
  const [savedQueriesError, setSavedQueriesError] = useState(false);
  const [savedQueriesVersion, setSavedQueriesVersion] = useState(0);
  const searchRequest = useRef<AbortController | null>(null);
  // Typed text waits for Search or Enter, so that a search is sent once. `asked`
  // is the text of the search on screen, which its other pages use.
  const typed = useRef({ query, source });
  typed.current = { query: query.trim(), source: source.trim() };
  const asked = useRef(typed.current);
  const currentOrgId = useOrgStore((s) => s.currentOrgId);

  const [times, setTimes] = useState<TimeChoice>({ lastHours: 24 });
  // The times of the last search. The fields show them while the range moves with the clock.
  const [searched, setSearched] = useState(() => resolveTimes({ lastHours: 24 }, new Date())!);
  // Every page of one search covers the same time, also when newer logs arrive in between.
  const pageRange = useRef<IsoRange | undefined>(undefined);
  const startTime = times.lastHours === null ? times.start : toDatetimeLocalInput(searched.start);
  const endTime = times.lastHours === null && times.end !== null ? times.end : toDatetimeLocalInput(searched.end);

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<EventLogRow[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [totalIsEstimate, setTotalIsEstimate] = useState(false);
  // Whether an answer came for the rows on screen. Without one there is no count and no "no logs".
  const [answered, setAnswered] = useState(false);
  const [searchError, setSearchError] = useState<{ message: string; offset: number } | null>(null);

  const currentPage = Math.floor(offset / pageSize) + 1;
  const totalPages = total === null ? null : Math.max(1, Math.ceil(total / pageSize));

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

  const fetchLogs = useCallback(async (nextOffset = 0) => {
    searchRequest.current?.abort();
    setSearchError(null);
    const resolved = resolveTimes(times, new Date());
    if (nextOffset === 0) {
      asked.current = typed.current;
      setResults([]);
      setTotal(null);
      setAnswered(false);
      setOffset(0);
      setHasMore(false);
      pageRange.current = undefined;
      if (!savedQueryId && resolved) {
        setSearched(resolved);
        pageRange.current = { start: resolved.start.toISOString(), end: resolved.end.toISOString() };
      }
    }
    if (!savedQueryId && !resolved) {
      setLoading(false);
      setError(stableT('longTail.logs.LogSearch.errors.invalidTimeRange'));
      return;
    }

    const controller = new AbortController();
    searchRequest.current = controller;
    setLoading(true);
    setError(null);

    try {
      // Without one the search covers every organization of the user.
      const orgId = currentOrgId ?? undefined;
      // The saved query can contain scope and filter fields this form does not expose.
      const payload = savedQueryId ? { savedQueryId, orgId, offset: nextOffset, timeRange: pageRange.current } : {
        orgId,
        query: asked.current.query || undefined,
        source: asked.current.source || undefined,
        level: selectedLevels.length > 0 ? selectedLevels : undefined,
        timeRange: pageRange.current,
        limit,
        offset: nextOffset,
        countMode: 'estimated' as const,
        sortBy: 'timestamp' as const,
        sortOrder: 'desc' as const,
      };

      const response = await fetchWithAuth('/logs/search', {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
      });

      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(typeof body.error === 'string' ? body.error : stableT('longTail.logs.LogSearch.errors.searchFailed'));
      }

      const data: SearchResponse = await response.json();
      if (controller.signal.aborted) return;
      const responseLimit = data.limit > 0 ? data.limit : limit;
      setResults(Array.isArray(data.results) ? data.results : []);
      const rowsRead = nextOffset + (Array.isArray(data.results) ? data.results.length : 0);
      const isEstimate = data.totalMode === 'estimated';
      // With more lines to come, an estimate no higher than the lines read so far says nothing.
      setTotal(isEstimate && data.hasMore && (data.total ?? 0) <= rowsRead ? null : data.total ?? null);
      setTotalIsEstimate(isEstimate);
      setAnswered(true);
      if (savedQueryId) pageRange.current = data.timeRange;
      setPageSize(responseLimit);
      setOffset(nextOffset);
      setHasMore(data.hasMore ?? (data.total !== null && nextOffset + responseLimit < data.total));
    } catch (err) {
      if (!controller.signal.aborted) {
        setSearchError({
          message: err instanceof Error ? err.message : stableT('longTail.logs.LogSearch.errors.searchFailed'),
          offset: nextOffset,
        });
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [currentOrgId, savedQueryId, selectedLevels, times, limit, stableT]);

  useEffect(() => {
    void fetchLogs(0);
    return () => searchRequest.current?.abort();
  }, [fetchLogs]);

  const searchOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) void fetchLogs(0);
  };

  const toggleLevel = (level: EventLogRow['log']['level']) => {
    setSelectedLevels((prev) => prev.includes(level)
      ? prev.filter((value) => value !== level)
      : [...prev, level]);
  };

  // Editing the start keeps an end that moves with the clock; only setting the end fixes it.
  const changeStart = (start: string) =>
    setTimes((prev) => ({ lastHours: null, start, end: prev.lastHours === null ? prev.end : null }));
  const changeEnd = (end: string) =>
    setTimes({ lastHours: null, start: startTime, end: end || null });
  const changeRange = (value: string) => {
    const lastHours = LAST_HOURS.find((hours) => String(hours) === value);
    setTimes(lastHours ? { lastHours } : { lastHours: null, start: startTime, end: null });
  };
  const lastHoursLabels: Record<LastHours, string> = {
    1: t('longTail.logs.LogSearch.ranges.lastHour'),
    24: t('longTail.logs.LogSearch.ranges.last24Hours'),
    168: t('longTail.logs.LogSearch.ranges.last7Days'),
    720: t('longTail.logs.LogSearch.ranges.last30Days'),
  };
  const endIsNow = times.lastHours !== null || times.end === null;

  const saveQuery = async () => {
    const name = window.prompt(t('longTail.logs.LogSearch.savePrompt'));
    if (!name || !name.trim()) {
      return;
    }

    setSaving(true);
    setError(null);

    try {
      const response = await fetchWithAuth('/logs/queries', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          isShared: false,
          ...(currentOrgId ? { orgId: currentOrgId } : {}),
          filters: {
            query: query.trim() || undefined,
            source: source.trim() || undefined,
            level: selectedLevels.length > 0 ? selectedLevels : undefined,
            ...(times.lastHours !== null
              ? { lastHours: times.lastHours }
              : {
                  timeRange: {
                    start: new Date(times.start).toISOString(),
                    ...(times.end !== null ? { end: new Date(times.end).toISOString() } : {}),
                  },
                }),
            limit,
            countMode: 'estimated',
            sortBy: 'timestamp',
            sortOrder: 'desc',
          },
        }),
      });

      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(typeof body.error === 'string' ? body.error : t('longTail.logs.LogSearch.errors.saveFailed'));
      }
      setSavedQueriesVersion((version) => version + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('longTail.logs.LogSearch.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const exportCsv = () => {
    if (results.length === 0) {
      setError(t('longTail.logs.LogSearch.errors.noRowsExport'));
      return;
    }

    const header = [
      'Timestamp',
      'Level',
      'Category',
      'Source',
      'Event ID',
      'Message',
      'Device',
      'Site',
    ];

    const rows = results.map((row) => [
      row.log.timestamp,
      row.log.level,
      row.log.category,
      row.log.source,
      row.log.eventId ?? '',
      row.log.message,
      row.device?.displayName || row.device?.hostname || row.log.deviceId,
      row.site?.name ?? '',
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
  const pageText = totalPages === null
    ? t('longTail.logs.LogSearch.currentPage', { page: currentPage })
    : totalIsEstimate
      ? t('longTail.logs.LogSearch.pageCountEstimate', { page: currentPage, totalPages: formatNumber(totalPages) })
      : t('longTail.logs.LogSearch.pageCount', { page: currentPage, totalPages: formatNumber(totalPages) });

  return (
    <section className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{t('longTail.logs.LogSearch.title')}</h1>
        <p className="text-sm text-muted-foreground">{t('longTail.logs.LogSearch.description')}</p>
      </div>
      <div className="rounded-lg border bg-card p-4 shadow-xs">
        <div className="mb-3">
          <label htmlFor="log-search-saved" className="mb-1 block text-xs font-medium text-muted-foreground">
            {t('longTail.logs.LogSearch.savedQueries')}
          </label>
          <select
            id="log-search-saved"
            value={savedQueryId}
            onChange={(event) => setSavedQueryId(event.target.value)}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm sm:w-auto"
          >
            <option value="">{t('longTail.logs.LogSearch.customSearch')}</option>
            {savedQueries.map((saved) => <option key={saved.id} value={saved.id}>{saved.name}</option>)}
          </select>
          {savedQueriesError && (
            <p className="mt-1 text-xs text-destructive" role="status">{t('longTail.logs.LogSearch.errors.savedQueriesFailed')}</p>
          )}
        </div>
        {savedQueryId && (
          <p className="text-sm text-muted-foreground">{t('longTail.logs.LogSearch.usingSavedFilters')}</p>
        )}
        <div className={savedQueryId ? 'hidden' : 'grid gap-3 lg:grid-cols-7'}>
          <div className="lg:col-span-2">
            <label htmlFor="log-search-query" className="mb-1 block text-xs font-medium text-muted-foreground">{t('common:actions.search')}</label>
            <input
              id="log-search-query"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={searchOnEnter}
              placeholder={t('longTail.logs.LogSearch.searchPlaceholder')}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>

          <div>
            <label htmlFor="log-search-source" className="mb-1 block text-xs font-medium text-muted-foreground">{t('longTail.logs.LogSearch.source')}</label>
            <input
              id="log-search-source"
              value={source}
              onChange={(event) => setSource(event.target.value)}
              onKeyDown={searchOnEnter}
              placeholder={t('longTail.logs.LogSearch.sourcePlaceholder')}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>

          <div>
            <label htmlFor="log-search-range" className="mb-1 block text-xs font-medium text-muted-foreground">{t('longTail.logs.LogSearch.timeRange')}</label>
            <select
              id="log-search-range"
              data-testid="log-search-range"
              value={times.lastHours ?? 'custom'}
              onChange={(event) => changeRange(event.target.value)}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            >
              {LAST_HOURS.map((hours) => <option key={hours} value={hours}>{lastHoursLabels[hours]}</option>)}
              <option value="custom">{t('longTail.logs.LogSearch.ranges.custom')}</option>
            </select>
          </div>

          <div>
            <label htmlFor="log-search-start" className="mb-1 block text-xs font-medium text-muted-foreground">{t('longTail.logs.LogSearch.start')}</label>
            <input
              id="log-search-start"
              type="datetime-local"
              value={startTime}
              onChange={(event) => changeStart(event.target.value)}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>

          <div>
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
              onChange={(event) => setLimit(Number(event.target.value))}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            >
              <option value={50}>50</option>
              <option value={100}>100</option>
              <option value={250}>250</option>
            </select>
          </div>
        </div>

        <div className={savedQueryId ? 'hidden' : 'mt-3 flex flex-wrap gap-2'}>
          {LEVELS.map((level) => (
            <label key={level} className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm">
              <input
                type="checkbox"
                checked={selectedLevels.includes(level)}
                onChange={() => toggleLevel(level)}
              />
              {t(/* i18n-dynamic */ `longTail.logs.LogSearch.levels.${level}`)}
            </label>
          ))}
        </div>

        <div className="mt-4 flex flex-wrap gap-2">
          <button
            onClick={() => fetchLogs(0)}
            disabled={loading || (!savedQueryId && !canSearch)}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            <Search className="h-4 w-4" />
            {t('longTail.logs.LogSearch.searchFleetLogs')}
          </button>

          <button
            onClick={saveQuery}
            disabled={Boolean(savedQueryId) || saving || loading || !canSearch}
            className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm disabled:opacity-50"
          >
            <Save className="h-4 w-4" />
            {t('longTail.logs.LogSearch.saveQuery')}
          </button>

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

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-3 py-2">{t('longTail.logs.LogSearch.table.timestamp')}</th>
                <th className="px-3 py-2">{t('longTail.logs.LogSearch.table.level')}</th>
                <th className="px-3 py-2">{t('longTail.logs.LogSearch.table.category')}</th>
                <th className="px-3 py-2">{t('longTail.logs.LogSearch.source')}</th>
                <th className="px-3 py-2">{t('longTail.logs.LogSearch.table.message')}</th>
                <th className="px-3 py-2">{t('common:labels.device')}</th>
              </tr>
            </thead>
            <tbody>
              {results.map((row) => (
                <tr key={row.log.id} className="border-t align-top">
                  <td className="whitespace-nowrap px-3 py-2 text-xs text-muted-foreground">
                    {formatDateTime(row.log.timestamp)}
                  </td>
                  <td className="px-3 py-2">
                    <span className="rounded px-2 py-0.5 text-xs font-medium capitalize bg-muted">
                      {row.log.level}
                    </span>
                  </td>
                  <td className="px-3 py-2 capitalize">{row.log.category}</td>
                  <td className="px-3 py-2">{row.log.source}</td>
                  <td className="max-w-[640px] px-3 py-2 text-xs leading-relaxed">{row.log.message}</td>
                  <td className="px-3 py-2 text-xs">
                    <DeviceCell
                      device={{ id: row.log.deviceId, name: row.device?.displayName || row.device?.hostname || row.log.deviceId, hostname: row.device?.hostname }}
                      showOrg={false}
                      className="[&_a]:text-xs"
                    />
                    <div className="text-muted-foreground">{row.site?.name ?? t('longTail.logs.LogSearch.unknownSite')}</div>
                  </td>
                </tr>
              ))}

              {results.length === 0 && !loading && answered && !searchError && (
                <tr>
                  <td colSpan={6} className="px-3 py-10 text-center text-sm text-muted-foreground">
                    {t('longTail.logs.LogSearch.empty')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {searchError && (
          <ErrorState
            message={searchError.message}
            onRetry={() => void fetchLogs(searchError.offset)}
            busy={loading}
            testId="log-search-error"
          />
        )}

        <div className="flex items-center justify-between border-t px-4 py-3 text-sm">
          <span className="text-muted-foreground" data-testid="log-search-page">{answered ? pageText : null}</span>
          <div className="flex gap-2">
            <button
              onClick={() => fetchLogs(Math.max(0, offset - pageSize))}
              disabled={loading || offset === 0}
              className="rounded-md border px-3 py-1.5 disabled:opacity-50"
            >
              {t('longTail.logs.LogSearch.previous')}
            </button>
            <button
              onClick={() => fetchLogs(offset + pageSize)}
              disabled={loading || !hasMore}
              className="rounded-md border px-3 py-1.5 disabled:opacity-50"
            >
              {t('common:actions.next')}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
