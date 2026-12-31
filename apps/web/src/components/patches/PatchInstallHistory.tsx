import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { History, RefreshCw } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import { fetchWithAuth } from '../../stores/auth';
import { Drawer } from '../shared/Drawer';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import { FilterBar } from '../shared/filter/FilterBar';
import type { QuickFilter } from '../shared/filter/types';
import { ObjectList, type ListColumn, type ListQueryState, type Page } from '../shared/list';
import ReadFailed from '../shared/ReadFailed';
import { EmptyState, MissingValue, loadErrorFromThrown, readBody } from '../shared/states';
import { HISTORY_UPDATES_HASH_PREFIX, PatchHistoryDetail } from './PatchHistoryDetail';
import { oneValuePerField, valueOfField } from './oneValueFilter';
import {
  HISTORY_FILTER_VALUES, durationText, isInProgress, operationChip, operationName, operationStatusLabels, operationStatusText, patchCount,
  patchOperationFilterFields, type PatchHistoryEntry,
} from './patchHistory';
import '../../lib/i18n';

type T = TFunction<'patches'>;

const POLL_INTERVAL_MS = 30000;
/** The most rows that the server gives in one answer. */
const SERVER_LIMIT = 100;
const HASH_PREFIX = 'history';
const OPEN_KEY = `${HASH_PREFIX}.open`;

interface HistoryQuery { limit: number; offset: number; filters: string }

function toServerQuery({ page, pageSize, filter }: ListQueryState): HistoryQuery {
  const filters = new URLSearchParams();
  for (const key of ['type', 'status'] as const) {
    const value = valueOfField(filter, key);
    if (value !== null) filters.set(key, value);
  }
  return { limit: pageSize, offset: (page - 1) * pageSize, filters: filters.toString() };
}

async function readPart(deviceId: string, { limit, offset, filters }: HistoryQuery, signal: AbortSignal): Promise<{ rows: PatchHistoryEntry[]; total: number }> {
  const query = `limit=${limit}&offset=${offset}${filters && `&${filters}`}`;
  const body = await readBody<any>(await fetchWithAuth(`/devices/${deviceId}/patches/history?${query}`, { signal }));
  const data = body?.data ?? body;
  const rows = data?.history ?? data;
  if (!Array.isArray(rows)) throw new Error('patch history: the answer has no list');
  return { rows, total: typeof data?.total === 'number' ? data.total : rows.length };
}

async function loadHistory(deviceId: string, query: HistoryQuery, signal: AbortSignal): Promise<Page<PatchHistoryEntry>> {
  const rows: PatchHistoryEntry[] = [];
  let { offset } = query;
  const end = query.offset + query.limit;
  let total = 0;
  do {
    const part = await readPart(deviceId, { ...query, offset, limit: Math.min(SERVER_LIMIT, end - offset) }, signal);
    // An operation that starts between the two parts moves the last row of the first into the second.
    rows.push(...part.rows.filter((row) => !rows.some((earlier) => earlier.id === row.id)));
    total = part.total;
    offset += SERVER_LIMIT;
  } while (offset < end && offset < total);
  return { rows, total };
}

function columnsOf(t: T, onOpen: (entry: PatchHistoryEntry) => void): ListColumn<PatchHistoryEntry>[] {
  const columns: ListColumn<PatchHistoryEntry>[] = [
    {
      id: 'operation', label: t('patchInstallHistory.table.operation'), locked: true, card: 'title',
      cell: (entry) => (
        <div className="min-w-0">
          <button type="button" onClick={() => onOpen(entry)} className={cn(ENTITY_LINK_CLASS, 'text-left font-medium')}>
            {operationName(t, entry.type)}
          </button>
          {entry.createdByEmail && <p className="break-words text-xs text-muted-foreground">{entry.createdByEmail}</p>}
        </div>
      ),
    },
    {
      id: 'status', label: t('patchInstallHistory.table.status'),
      cell: (entry) => (
        <span className={cn('inline-flex w-fit items-center whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium', operationChip(entry.status))}>
          {operationStatusText(t, entry.status)}
        </span>
      ),
    },
    { id: 'patches', label: t('patchInstallHistory.table.patches'), cell: (entry) => patchCount(entry) ?? <MissingValue reason="notReported" /> },
    { id: 'duration', label: t('patchInstallHistory.table.duration'), cell: (entry) => durationText(t, entry) ?? <MissingValue reason={isInProgress(entry) ? 'notApplicable' : 'notReported'} /> },
    { id: 'date', label: t('patchInstallHistory.table.date'), cell: (entry) => formatDateTime(entry.createdAt) },
  ];
  // The server sends one page, newest first, and takes no other order.
  const sortDisabledReason = t('patchInstallHistory.sortNotHere');
  return columns.map((column) => ({ ...column, sortDisabledReason }));
}

const DEFAULT_COLUMNS = ['operation', 'status', 'patches', 'duration', 'date'];
const getRowId = (entry: PatchHistoryEntry) => entry.id;
const openIn = (hash: string): string | null => parseHashGrammar(hash, []).params[OPEN_KEY]?.[0] ?? null;

/** The address with this operation open, or with none. Each operation starts with its own list of updates. */
function withOpen(hash: string, id: string | null): string {
  const own = Object.keys(parseHashGrammar(hash, []).params).filter((key) => key.startsWith(`${HISTORY_UPDATES_HASH_PREFIX}.`));
  return writeHashKeys(hash, { ...Object.fromEntries(own.map((key) => [key, null])), [OPEN_KEY]: id === null ? null : [id] }, []);
}

type PatchInstallHistoryProps = {
  deviceId: string;
};

export default function PatchInstallHistory({ deviceId }: PatchInstallHistoryProps) {
  const { t } = useTranslation('patches');
  // The rows on screen, for the open operation and to know what is still going on.
  const [shown, setShown] = useState<{ deviceId: string; rows: PatchHistoryEntry[] } | null>(null);
  const [stale, setStale] = useState(false);
  const [failed, setFailed] = useState(false);
  const [reading, setReading] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  // A refresh that is refused is read again as another set of rows, which takes the old ones away.
  const [refusals, setRefusals] = useState(0);
  const refreshing = useRef(false);

  const load = useCallback(async (query: HistoryQuery, signal: AbortSignal) => {
    const isRefresh = refreshing.current;
    refreshing.current = false;
    setReading(true);
    try {
      const page = await loadHistory(deviceId, query, signal);
      if (!signal.aborted) {
        setShown({ deviceId, rows: page.rows });
        setStale(false);
        setFailed(false);
      }
      return page;
    } catch (err) {
      if (!signal.aborted) {
        const refused = isRefresh && loadErrorFromThrown(err)?.kind === 'forbidden';
        if (refused) setRefusals((n) => n + 1);
        // A failed refresh leaves the rows on screen; any other failure takes their place.
        if (!isRefresh || refused) setShown(null);
        setFailed(!isRefresh);
        setStale(isRefresh && !refused);
      }
      throw err;
    } finally {
      if (!signal.aborted) setReading(false);
    }
  }, [deviceId]);

  const reload = useCallback(() => {
    refreshing.current = true;
    setRefreshToken((n) => n + 1);
  }, []);
  // The list has read the token by now (its effects run first). A refresh it did not send must not mark the next read.
  useEffect(() => {
    refreshing.current = false;
  }, [refreshToken]);

  const rows = shown?.deviceId === deviceId ? shown.rows : null;
  const hasInProgress = rows?.some(isInProgress) ?? false;
  useEffect(() => {
    if (!hasInProgress) return;
    const interval = setInterval(reload, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [hasInProgress, reload]);

  const [openId, setOpenId] = useHashState<string | null>(null, openIn);
  // A newer operation can push the open one to the next page while it is read.
  const [lastOpen, setLastOpen] = useState<PatchHistoryEntry | null>(null);
  const open = rows?.find((entry) => entry.id === openId) ?? (lastOpen?.id === openId ? lastOpen : null);
  useEffect(() => {
    if (open) setLastOpen(open);
  }, [open]);

  // The step before this one is the list: closing goes back to it instead of leaving a second one.
  const openedHere = useRef(false);
  useEffect(() => {
    if (openId === null) openedHere.current = false;
  }, [openId]);
  const onOpen = useCallback((entry: PatchHistoryEntry) => {
    setLastOpen(entry);
    setOpenId(entry.id);
    openedHere.current = true;
    // Its own step in the history, so that Back closes it.
    window.location.hash = withOpen(window.location.hash, entry.id);
  }, [setOpenId]);
  const onClose = useCallback(() => {
    setOpenId(null);
    if (openedHere.current) {
      openedHere.current = false;
      window.history.back();
      return;
    }
    replaceUrl(`${window.location.pathname}${window.location.search}${withOpen(window.location.hash, null)}`);
  }, [setOpenId]);

  const columns = useMemo(() => columnsOf(t, onOpen), [t, onOpen]);
  const fields = useMemo(() => patchOperationFilterFields(t), [t]);
  const supports = useMemo(() => oneValuePerField(HISTORY_FILTER_VALUES, t('patchInstallHistory.filterNotHere')), [t]);
  const quickFilters = useMemo<QuickFilter[]>(() => [
    { id: 'failed', label: operationStatusLabels(t).failed!, condition: { field: 'status', operator: 'equals', value: 'failed' } },
  ], [t]);

  return (
    <div className="space-y-4 rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 text-lg font-semibold">
          <History className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          {t('patchInstallHistory.title')}
        </h3>
        {/* A list that could not be read has its own Retry, which keeps the page. */}
        {!failed && (
          <button
            type="button"
            disabled={reading}
            onClick={reload}
            data-testid="patch-history-refresh"
            className="flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', reading && 'animate-spin')} aria-hidden="true" />
            {reading ? t('patchInstallHistory.actions.refreshing') : t('patchInstallHistory.actions.refresh')}
          </button>
        )}
      </div>
      {stale && (
        <ReadFailed
          variant="warning"
          message={t('common:stateParts.error.refreshFailed')}
          onRetry={reload}
          retrying={reading}
          testId="patch-history-stale"
          retryTestId="patch-history-stale-retry"
        />
      )}
      <ObjectList<PatchHistoryEntry, HistoryQuery>
        listId="patch-history"
        hashPrefix={HASH_PREFIX}
        label={t('patchInstallHistory.title')}
        object={t('patchInstallHistory.object')}
        columns={columns}
        defaultColumns={DEFAULT_COLUMNS}
        source={{ kind: 'server', toServerQuery, load, supports }}
        sourceKey={`${deviceId}:${refusals}`}
        refreshToken={refreshToken}
        getRowId={getRowId}
        getRowLabel={(entry) => `${operationName(t, entry.type)}, ${formatDateTime(entry.createdAt)}`}
        rowSelection={false}
        states={{ empty: <EmptyState title={t('patchInstallHistory.empty')} variant="plain" testId="patch-history-empty" /> }}
        toolbar={(api) => (
          <FilterBar state={api} fields={fields} quickFilters={quickFilters} supports={supports} advanced={false} testId="patch-history-filter" />
        )}
        testId="patch-history"
      />
      {openId !== null && rows !== null && (
        <Drawer open onClose={onClose} title={open ? operationName(t, open.type) : t('patchInstallHistory.detail.object')} width="max-w-2xl" dataTestId="patch-history-drawer">
          <div className="flex-1 overflow-y-auto px-5 py-4">
            {open
              ? <PatchHistoryDetail key={open.id} entry={open} />
              : <p className="text-sm text-muted-foreground" data-testid="patch-history-not-found">{t('patchInstallHistory.detail.notHere')}</p>}
          </div>
        </Drawer>
      )}
    </div>
  );
}
