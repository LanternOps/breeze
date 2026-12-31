import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { History, RefreshCw } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import { Drawer } from '../shared/Drawer';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import { FilterBar } from '../shared/filter/FilterBar';
import type { QuickFilter } from '../shared/filter/types';
import { ObjectList, type ListColumn, type Page } from '../shared/list';
import ReadFailed from '../shared/ReadFailed';
import { EmptyState, LoadingState, MissingValue, loadErrorFromThrown } from '../shared/states';
import { HISTORY_UPDATES_HASH_PREFIX, PatchHistoryDetail } from './PatchHistoryDetail';
import { oneValuePerField } from './oneValueFilter';
import {
  HISTORY_FILTER_VALUES, durationText, historyFilterStatusLabels, isInProgress, operationChip, operationName, operationStatusText, patchCount,
  patchOperationFilterFields, type PatchHistoryEntry,
} from './patchHistory';
import { readHistoryPage, toServerQuery, type HistoryQuery } from './patchHistoryRead';
import { useOpenOperation } from './useOpenOperation';
import { useQuietPoll } from './useQuietPoll';
import '../../lib/i18n';

type T = TFunction<'patches'>;

const POLL_INTERVAL_MS = 30000;
const HASH_PREFIX = 'history';
const OPEN_KEY = `${HASH_PREFIX}.open`;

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
        <span className={cn('inline-flex w-fit items-center whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium', operationChip(entry))}>
          {operationStatusText(t, entry)}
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
  const [shown, setShown] = useState<{ deviceId: string; rows: PatchHistoryEntry[]; changed: boolean } | null>(null);
  const [stale, setStale] = useState(false);
  const [failed, setFailed] = useState(false);
  const [reading, setReading] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  // A refresh that is refused is read again as another set of rows, which takes the old ones away.
  const [refusals, setRefusals] = useState(0);
  const refreshing = useRef(false);

  const load = useCallback(async (query: HistoryQuery, signal: AbortSignal): Promise<Page<PatchHistoryEntry>> => {
    const isRefresh = refreshing.current;
    refreshing.current = false;
    setReading(true);
    try {
      const page = await readHistoryPage(deviceId, query, signal);
      if (!signal.aborted) {
        setShown({ deviceId, rows: page.rows, changed: page.changed });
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
  const [openId, setOpenId] = useHashState<string | null>(null, openIn);
  const open = useOpenOperation(deviceId, openId, rows);
  const { keep, readAgain } = open;
  const inProgress = (rows?.some(isInProgress) ?? false) || (rows !== null && open.entry !== null && isInProgress(open.entry));
  useQuietPoll({ active: inProgress, busy: reading || open.reading, everyMs: POLL_INTERVAL_MS, read: reload });

  // The step before this one is the list: closing goes back to it instead of leaving a second one.
  const openedHere = useRef(false);
  useEffect(() => {
    if (openId === null) openedHere.current = false;
  }, [openId]);
  const onOpen = useCallback((entry: PatchHistoryEntry) => {
    keep(entry);
    setOpenId(entry.id);
    openedHere.current = true;
    // Its own step in the history, so that Back closes it.
    window.location.hash = withOpen(window.location.hash, entry.id);
  }, [setOpenId, keep]);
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
    { id: 'failed', label: historyFilterStatusLabels(t).failed, condition: { field: 'status', operator: 'equals', value: 'failed' } },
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
      {!stale && rows !== null && shown?.changed && (
        <p role="status" data-testid="patch-history-changed" className="text-sm text-warning-ink">{t('patchInstallHistory.changedWhileRead')}</p>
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
        <Drawer open onClose={onClose} title={open.entry ? operationName(t, open.entry.type) : t('patchInstallHistory.detail.object')} width="max-w-2xl" dataTestId="patch-history-drawer">
          <div className="flex-1 overflow-y-auto px-5 py-4">
            {!open.current && !open.reading && (
              <div className="mb-4">
                <ReadFailed
                  variant="warning"
                  message={open.entry ? t('patchInstallHistory.detail.lastKnown') : t('patchInstallHistory.detail.notHere')}
                  onRetry={readAgain}
                  testId={open.entry ? 'patch-history-last-known' : 'patch-history-not-found'}
                  retryTestId="patch-history-open-retry"
                />
              </div>
            )}
            {open.entry
              ? <PatchHistoryDetail key={open.entry.id} entry={open.entry} />
              : open.reading && <LoadingState layout="rows" label={t('patchInstallHistory.detail.object')} testId="patch-history-open-loading" />}
          </div>
        </Drawer>
      )}
    </div>
  );
}
