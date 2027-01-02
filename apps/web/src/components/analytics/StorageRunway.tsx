import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react';
import { HardDrive } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  STORAGE_RUNWAY_WINDOWS,
  type StorageRunwayResponse,
  type StorageRunwayRow,
} from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { useOpensRecords } from '../../hooks/useOpensRecords';
import { useHashState } from '../../lib/useHashState';
import { createCancellableRequest, type CancellableRequest } from '../../lib/cancellableRequest';
import { throwIfNotOk } from '../../lib/httpError';
import { orgScopeStamp } from '../../lib/orgScopeStamp';
import { formatNumber } from '../../lib/i18n/format';
import { scrollWithinNearest } from '../../lib/scrollWithin';
import { formatStorage } from '../devices/storage/storageSize';
import { EntityLink } from '../shared/EntityLink';
import { EmptyState } from '../shared/EmptyState';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import ReadFailed from '../shared/ReadFailed';
import { DataCard, ResponsiveTable } from '../shared/ResponsiveTable';
import {
  daysBetween,
  formatDay,
  formatForecastDay,
  formatPaceMonthly,
  utcToday,
} from '../devices/storage/storageCardModel';
import { DEFAULT_ANALYTICS_VIEW, keepInAddress, parseAnalyticsHash, type AnalyticsView, type RunwayWindow } from './analyticsHash';

const WINDOWS = STORAGE_RUNWAY_WINDOWS;
const PAGE_SIZE = 25;
/** Inside this many days a projected date also says how many days are left (spec §8.2). */
const DAY_COUNT_HORIZON_DAYS = 90;
/** A forecast computed longer ago than this many days says which day its figures are from. */
const FRESH_FORECAST_DAYS = 1;

/** What was read last. Another page of the same window replaces it when it is there. */
type Shown = { response: StorageRunwayResponse; within: RunwayWindow; scope: number };

// --- Response validation -------------------------------------------------
// Every field of every row is checked, and one bad row fails the whole
// response: the list shows its error state rather than silently dropping a
// volume that may be the one about to fill.

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isNullableString = (value: unknown): boolean => value === null || typeof value === 'string';

/** A real UTC calendar day written `YYYY-MM-DD` (rejects `2026-02-30` and timestamps). */
function isDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

// One check per field of the shared row type: a field added to
// `StorageRunwayRow` does not compile until it has a check here.
const ROW_FIELD_CHECKS: Record<keyof StorageRunwayRow, (value: unknown) => boolean> = {
  volumeId: isNonEmptyString,
  deviceId: isNonEmptyString,
  deviceName: (value) => typeof value === 'string',
  orgId: isNonEmptyString,
  orgName: (value) => typeof value === 'string',
  siteId: isNullableString,
  siteName: isNullableString,
  mountPoint: (value) => typeof value === 'string',
  totalBytes: isFiniteNumber,
  freeBytes: isFiniteNumber,
  paceBytesPerDay: isFiniteNumber,
  projectedFullOn: isDay,
  earliestFullOn: (value) => value === null || isDay(value),
  usesEstimatedHistory: (value) => typeof value === 'boolean',
  computedFor: isDay,
};
const ROW_FIELDS = Object.keys(ROW_FIELD_CHECKS) as Array<keyof StorageRunwayRow>;

function isRunwayRow(item: unknown): item is StorageRunwayRow {
  if (!isObject(item)) return false;
  return ROW_FIELDS.every((field) => ROW_FIELD_CHECKS[field](item[field]));
}

/**
 * Checks a `GET /analytics/storage-runway` body and returns it unchanged. A bad
 * shape anywhere throws, which the list shows as its error state.
 */
export function parseStorageRunwayResponse(json: unknown): StorageRunwayResponse {
  if (!isObject(json)) throw new Error('Storage runway response is not an object');
  const { data, pagination, gatheringCount } = json;
  if (!Array.isArray(data)) throw new Error('Storage runway response has no data array');
  if (
    !isObject(pagination) ||
    !isCount(pagination.page) ||
    pagination.page < 1 ||
    !isCount(pagination.limit) ||
    pagination.limit < 1 ||
    !isCount(pagination.total)
  ) {
    throw new Error('Storage runway response has malformed pagination');
  }
  if (!isCount(gatheringCount)) throw new Error('Storage runway response has no gathering count');
  if (!data.every(isRunwayRow)) throw new Error('Storage runway response has a malformed row');
  return json as unknown as StorageRunwayResponse;
}

/** Whether `el` is inside what its page shows at this moment: all of it, or any `part`. */
function isInView(el: HTMLElement, part = false): boolean {
  const { top, bottom } = el.getBoundingClientRect();
  const main = el.closest('main')?.getBoundingClientRect();
  const [from, to] = [main?.top ?? 0, main?.bottom ?? window.innerHeight];
  return part ? bottom > from && top < to : top >= from && bottom <= to;
}

// --- Component -----------------------------------------------------------

/**
 * Fleet list of volumes projected to fill, soonest first, from the nightly
 * stored forecasts (disk space over time, #13090). The window and the page
 * stand in the hash beside the Analytics page's own part (`analyticsHash.ts`).
 */
export default function StorageRunway({ refreshToken }: { refreshToken: number }): JSX.Element {
  const { t } = useTranslation(['reports', 'common']);
  const opens = useOpensRecords();
  // Null until the address was read, so its window and page are the first asked for.
  const [view, setView] = useHashState<Pick<AnalyticsView, 'within' | 'page'> | null>(null, parseAnalyticsHash);
  const { within: windowDays, page } = view ?? DEFAULT_ANALYTICS_VIEW;
  const viewRead = view !== null;
  const show = useCallback((change: Partial<Pick<AnalyticsView, 'within' | 'page'>>) => {
    keepInAddress(change);
    setView(parseAnalyticsHash(window.location.hash));
  }, [setView]);
  const [shown, setShown] = useState<Shown | null>(null);
  const [failure, setFailure] = useState<{ error: LoadError; within: RunwayWindow; count: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const requestRef = useRef<CancellableRequest | null>(null);
  // The pager button that was pressed, and the same once its page is there: fewer rows can leave it above the window.
  const pressedRef = useRef<HTMLElement | null>(null);
  const bringBackRef = useRef<HTMLElement | null>(null);

  const load = useCallback(async () => {
    if (!viewRead) return;
    // A newer load supersedes the one in flight; its late response is dropped.
    requestRef.current?.cancel();
    const request = createCancellableRequest();
    requestRef.current = request;
    const scope = orgScopeStamp();
    // Rows of the organization that was in view before do not stand in for the new ones.
    setShown((prev) => (prev && prev.scope !== scope ? null : prev));
    setLoading(true);
    try {
      const response = await fetchWithAuth(
        `/analytics/storage-runway?withinDays=${windowDays}&page=${page}&limit=${PAGE_SIZE}`,
        { signal: request.signal },
      );
      throwIfNotOk(response);
      const parsed = parseStorageRunwayResponse(await response.json());
      if (request.cancelled) return;
      // Rows can leave the list between page loads (a nightly run, a device
      // moved): an emptied later page goes back to the first instead of
      // showing a blank table.
      if (parsed.data.length === 0 && page > 1) {
        show({ page: 1 });
        return;
      }
      // Whoever scrolled away from it meanwhile stays there.
      bringBackRef.current = pressedRef.current && isInView(pressedRef.current, true) ? pressedRef.current : null;
      pressedRef.current = null;
      setShown({ response: parsed, within: windowDays, scope });
      setFailure(null);
      setLoading(false);
    } catch (err) {
      if (request.cancelled) return;
      pressedRef.current = null;
      console.error('[StorageRunway] failed to load the storage runway', err);
      const error: LoadError = loadErrorFromThrown(err) ?? { kind: 'error', retryable: true };
      const gone = error.kind === 'forbidden' || error.kind === 'notFound';
      setShown((prev) => (gone || prev?.scope !== orgScopeStamp() ? null : prev));
      setFailure((prev) => ({ error, within: windowDays, count: (prev?.count ?? 0) + 1 }));
      setLoading(false);
    } finally {
      request.settle();
    }
    // refreshToken is a dependency only so the page's refresh reruns the load.
  }, [viewRead, windowDays, page, show, refreshToken]);

  useEffect(() => {
    void load();
    return () => requestRef.current?.cancel();
  }, [load]);

  useLayoutEffect(() => {
    const button = bringBackRef.current;
    bringBackRef.current = null;
    if (!button?.isConnected || isInView(button)) return;
    // Not for who went on to another control. A click in Safari focuses what holds the button, not the button.
    const active = document.activeElement;
    if (!active || active.contains(button)) scrollWithinNearest(button);
  }, [shown]);

  const chooseWindow = (option: RunwayWindow) => show({ within: option, page: 1 });

  // Rows of another window would pass for the chosen one's.
  const kept = shown?.within === windowDays ? shown.response : null;
  const error = failure && failure.within === windowDays ? failure.error : null;

  const turnTo = (target: number, button: HTMLElement) => {
    if (loading) return;
    pressedRef.current = button;
    // The address names it already: it was asked for and failed.
    if (target === page) void load();
    else show({ page: target });
  };

  const today = utcToday();

  const windowLabel = (option: RunwayWindow) =>
    option === 'all'
      ? t('analytics.storageRunway.windowAll')
      : t('analytics.storageRunway.windowDays', { count: Number(option) });

  // In use over capacity. The slash is the same in every locale, so it is not a catalog string.
  const usedText = (row: StorageRunwayRow) =>
    `${formatStorage(Math.max(0, row.totalBytes - row.freeBytes))} / ${formatStorage(row.totalBytes)}`;

  const paceText = (row: StorageRunwayRow) =>
    t('analytics.storageRunway.pacePerMonth', { pace: formatPaceMonthly(row.paceBytesPerDay, true) });

  const projectedText = (row: StorageRunwayRow) => {
    const date = formatForecastDay(row.projectedFullOn, today);
    const daysLeft = daysBetween(today, row.projectedFullOn);
    if (daysLeft <= 0) return t('analytics.storageRunway.dueNow', { date });
    if (daysLeft <= DAY_COUNT_HORIZON_DAYS) return t('analytics.storageRunway.inDays', { date, count: daysLeft });
    return date;
  };

  const isOld = (row: StorageRunwayRow) => daysBetween(row.computedFor, today) > FRESH_FORECAST_DAYS;

  const renderEstimated = (row: StorageRunwayRow, testId?: string) =>
    row.usesEstimatedHistory ? (
      <span
        data-testid={testId}
        title={t('analytics.storageRunway.estimatedTitle')}
        className="inline-flex items-center whitespace-nowrap rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-foreground/70 dark:text-muted-foreground"
      >
        {t('analytics.storageRunway.estimated')}
      </span>
    ) : null;

  const renderAsOf = (row: StorageRunwayRow, testId?: string) =>
    isOld(row) ? (
      <span data-testid={testId} className="block whitespace-nowrap text-xs text-muted-foreground">
        {t('analytics.storageRunway.asOf', { date: formatDay(row.computedFor) })}
      </span>
    ) : null;

  const renderDevice = (row: StorageRunwayRow) => (
    // A long name is cut, so that the day the disk is full stays in view.
    <span className="block md:max-w-40 2xl:max-w-72">
      <EntityLink kind="device" id={row.deviceId} name={row.deviceName} hash="performance/storage" />
    </span>
  );

  const renderOrganization = (row: StorageRunwayRow) => (
    <div className="min-w-0">
      <EntityLink kind="org" id={opens.org ? row.orgId : ''} name={row.orgName} tone="muted" />
      {row.siteName ? (
        <div className="truncate text-xs">
          <EntityLink kind="site" id={opens.site ? row.siteId ?? '' : ''} name={row.siteName} tone="muted" />
        </div>
      ) : null}
    </div>
  );

  const gatheringLine = (count: number) => t('analytics.storageRunway.gathering', { count });

  const renderList = (response: StorageRunwayResponse) => {
    const { data, pagination, gatheringCount } = response;
    if (data.length === 0 && pagination.page === 1) {
      return (
        <EmptyState
          testId="storage-runway-empty"
          size="sm"
          icon={<HardDrive className="h-5 w-5" />}
          title={t('analytics.storageRunway.empty')}
          description={gatheringCount > 0 ? gatheringLine(gatheringCount) : undefined}
        />
      );
    }

    const from = data.length === 0 ? 0 : (pagination.page - 1) * pagination.limit + 1;
    const to = (pagination.page - 1) * pagination.limit + data.length;
    const hasPrevious = pagination.page > 1;
    const hasNext = pagination.page * pagination.limit < pagination.total;

    const table = (
      <table className="min-w-full divide-y text-sm">
        <thead className="bg-muted/40">
          <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <th scope="col" className="px-4 py-3">{t('analytics.storageRunway.columns.device')}</th>
            <th scope="col" className="px-4 py-3">{t('analytics.storageRunway.columns.organization')}</th>
            <th scope="col" className="px-4 py-3">{t('analytics.storageRunway.columns.volume')}</th>
            <th scope="col" className="px-4 py-3 text-right">{t('analytics.storageRunway.columns.used')}</th>
            <th scope="col" className="px-4 py-3 text-right">{t('analytics.storageRunway.columns.pace')}</th>
            <th scope="col" className="px-4 py-3">{t('analytics.storageRunway.columns.projected')}</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {data.map((row) => (
            <tr
              key={row.volumeId}
              data-testid="storage-runway-row"
              data-volume-id={row.volumeId}
              className="align-top hover:bg-muted/40"
            >
              <td className="px-4 py-3 font-medium">{renderDevice(row)}</td>
              <td className="max-w-40 px-4 py-3 2xl:max-w-[14rem]">{renderOrganization(row)}</td>
              <td className="px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="whitespace-nowrap font-mono">{row.mountPoint}</span>
                  {renderEstimated(row, 'storage-runway-estimated')}
                </div>
              </td>
              <td className="px-4 py-3 text-right">
                <span data-testid="storage-runway-used" className="block whitespace-nowrap tabular-nums">
                  {usedText(row)}
                </span>
                {renderAsOf(row, 'storage-runway-as-of')}
              </td>
              <td className="px-4 py-3 text-right">
                <span data-testid="storage-runway-pace" className="whitespace-nowrap tabular-nums">
                  {paceText(row)}
                </span>
              </td>
              <td className="px-4 py-3">
                <span data-testid="storage-runway-projected" className="whitespace-nowrap tabular-nums">
                  {projectedText(row)}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );

    // The stacked cards repeat the row without its test ids, so a Playwright
    // lookup by test id finds the table row only.
    const cards = data.map((row) => (
      <DataCard key={row.volumeId} className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <span className="min-w-0 font-medium">{renderDevice(row)}</span>
          <span className="whitespace-nowrap font-mono text-muted-foreground">{row.mountPoint}</span>
        </div>
        {renderOrganization(row)}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
          <span className="whitespace-nowrap">{usedText(row)}</span>
          <span className="whitespace-nowrap">{paceText(row)}</span>
          {renderEstimated(row)}
        </div>
        {renderAsOf(row)}
        <div className="whitespace-nowrap tabular-nums">{projectedText(row)}</div>
      </DataCard>
    ));

    return (
      <div className="space-y-3">
        <ResponsiveTable table={table} cards={cards} variant="flat" />
        <div className="flex flex-col gap-2 text-sm text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
          <span>{gatheringCount > 0 ? gatheringLine(gatheringCount) : null}</span>
          {hasPrevious || hasNext ? (
            <div className="flex items-center gap-3">
              <span role="status" data-testid="storage-runway-paging" className="whitespace-nowrap tabular-nums">
                {t('analytics.storageRunway.range', {
                  from: formatNumber(from),
                  to: formatNumber(to),
                  total: formatNumber(pagination.total),
                })}
              </span>
              <button
                type="button"
                data-testid="storage-runway-prev"
                // Not `disabled`, which would drop the focus while the page is read and on the last one.
                aria-disabled={!hasPrevious || loading}
                onClick={(event) => { if (hasPrevious) turnTo(pagination.page - 1, event.currentTarget); }}
                className="h-9 rounded-md border px-3 text-sm font-medium text-foreground hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                {t('analytics.storageRunway.previous')}
              </button>
              <button
                type="button"
                data-testid="storage-runway-next"
                aria-disabled={!hasNext || loading}
                onClick={(event) => { if (hasNext) turnTo(pagination.page + 1, event.currentTarget); }}
                className="h-9 rounded-md border px-3 text-sm font-medium text-foreground hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                {t('analytics.storageRunway.next')}
              </button>
            </div>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <section data-testid="analytics-storage-runway" className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <h2 className="text-lg font-semibold">{t('analytics.storageRunway.title')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{t('analytics.storageRunway.description')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2" role="group" aria-labelledby="storage-runway-window-label">
          <span id="storage-runway-window-label" className="text-sm text-muted-foreground">
            {t('analytics.storageRunway.windowLabel')}
          </span>
          {WINDOWS.map((option) => (
            <button
              key={option}
              type="button"
              data-testid={`storage-runway-window-${option}`}
              aria-pressed={windowDays === option}
              onClick={() => chooseWindow(option)}
              className={`whitespace-nowrap rounded-md border px-3 py-1.5 text-sm font-medium transition ${
                windowDays === option
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-muted text-muted-foreground hover:border-muted-foreground hover:text-foreground'
              }`}
            >
              {windowLabel(option)}
            </button>
          ))}
        </div>
      </div>

      <StateRegion label={t('analytics.storageRunway.title')} className="mt-4">
        {kept ? (
          <div className="space-y-3">
            {error && (
              <ReadFailed
                // A new one for each failure, so that a second one is read out too.
                key={failure?.count}
                variant="warning"
                message={t('analytics.storageRunway.loadError')}
                onRetry={() => void load()}
                retrying={loading}
                testId="storage-runway-stale"
                retryTestId="storage-runway-stale-retry"
              />
            )}
            <div aria-busy={loading} className={`transition-opacity ${loading ? 'opacity-60' : ''}`}>
              {renderList(kept)}
            </div>
          </div>
        ) : error && !loading ? (
          <LoadErrorState
            error={error}
            title={t('analytics.storageRunway.loadError')}
            onRetry={() => void load()}
            testId="storage-runway-error"
          />
        ) : (
          <div data-testid="storage-runway-loading" data-state-loading="" className="flex items-center justify-center py-12">
            <div className="text-center">
              <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
              <p className="mt-3 text-sm text-muted-foreground">{t('common:states.loading')}</p>
            </div>
          </div>
        )}
      </StateRegion>
    </section>
  );
}
