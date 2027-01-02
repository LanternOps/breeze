// apps/web/src/components/backup/BackupHealthOverview.tsx
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { AlertTriangle, Loader2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  BACKUP_HEALTH_CURSOR_MISMATCH, type BackupHealthOrder, type BackupHealthRow, type BackupHealthSummary, type BackupRecency, type BackupStatusBucketId,
} from '@breeze/shared';

import { formatNumber } from '@/lib/i18n/format';
import { replaceUrl, seedRouterHistoryState } from '@/lib/replaceUrl';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import { setHashParams } from '@/lib/useHashParam';
import { useHashState } from '@/lib/useHashState';
import { cn, widthPercentClass } from '@/lib/utils';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import HashLink from '../shared/HashLink';
import AccessDenied from '../shared/AccessDenied';
import { ErrorState } from '../shared/states/ErrorState';
import { loadErrorFromStatus, loadErrorFromThrown } from '../shared/states/loadError';
import BackupHealthDeviceTable from './BackupHealthDeviceTable';
import { HEALTH_HASH_PREFIX, HEALTH_STATES, healthFiltersOfHash, healthListHash, healthOrderOfHash, healthRowsNeeded, narrowToPart, statusPartOf, NO_HEALTH_FILTERS, useHealthAddress, writeHealthFilters, type HealthFilters } from './backupHealthAddress';
import { partOfStatusBucket, recencyBuckets, statusBuckets, type BarPart } from './backupHealthBuckets';
import '../../lib/i18n';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** The most rows that the server gives at once. */
const PAGE_ROWS = 200;
/** The most pages read at once to reach the page that the address names. */
const MAX_READS = 10;
const NO_ROWS: BackupHealthRow[] = [];

/** Rows can move between two reads, so a page may bring one that is there already: it keeps its place and takes the newer values. */
function mergeRows(shown: BackupHealthRow[], read: BackupHealthRow[]): BackupHealthRow[] {
  return [...new Map([...shown, ...read].map((row) => [row.key, row])).values()];
}

/** What the page reads of an answer; an older server leaves some of it out. */
type HealthAnswer = {
  rows?: BackupHealthRow[]; summary?: BackupHealthSummary; nextCursor?: string | null; stale?: boolean; unmappedDevices?: number;
  orderedBy?: BackupHealthOrder; barFilters?: boolean;
};

const sameOrder = (a: BackupHealthOrder, b: BackupHealthOrder) => a.sort === b.sort && a.order === b.order;

/** Holds the place of the counts while a list is read, so that the filters below them do not jump. */
function SummaryPlaceholder() {
  const card = 'h-72 rounded-lg border bg-card shadow-xs';
  return (
    <div aria-hidden="true" className="space-y-6">
      <div className="h-9" />
      <div className="h-4" />
      <div className="grid gap-6 lg:grid-cols-2">
        <div className={card} />
        <div className={card} />
      </div>
    </div>
  );
}

function BarGroup({
  title,
  testIdPrefix,
  buckets,
  label,
  atLeast,
  filtersOf,
  onOpen,
}: {
  title: string;
  testIdPrefix: string;
  buckets: Array<{ id: string; count: number; percent: number; className: string }>;
  label: (id: string) => string;
  /** The counts are of a part of the rows only. */
  atLeast: boolean;
  /** The filters that list what a part counts; null for a part that opens nothing. */
  filtersOf: (id: string) => HealthFilters | null;
  onOpen: (event: MouseEvent, filters: HealthFilters) => void;
}) {
  const { t } = useTranslation('backup');
  return (
    <div className="rounded-lg border bg-card p-5 shadow-xs">
      <h3 className="text-base font-semibold text-foreground">{title}</h3>
      <div className="mt-4 space-y-3">
        {buckets.map((bucket) => {
          const filters = bucket.count > 0 || atLeast ? filtersOf(bucket.id) : null;
          const count = atLeast ? t('backupHealth.atLeast', { value: formatNumber(bucket.count) }) : null;
          const line = 'flex items-center justify-between gap-3 text-sm';
          const text = (
            <>
              <span className={cn('text-foreground', filters && 'underline decoration-border underline-offset-4 group-hover:decoration-current')}>
                {label(bucket.id)}
              </span>
              <span className="text-xs text-muted-foreground">
                {count ?? (
                  <>
                    <span>{bucket.count}</span>
                    <span> · </span>
                    <span>{bucket.percent}</span>
                    <span>%</span>
                  </>
                )}
              </span>
            </>
          );
          return (
          <div key={bucket.id} data-testid={`${testIdPrefix}-${bucket.id}`} className="space-y-1">
            {filters ? (
              <HashLink
                hash={healthListHash('#overview', filters)}
                aria-label={t('backupHealth.openPart', { field: title, part: label(bucket.id), value: count ?? formatNumber(bucket.count) })}
                onClick={(event) => onOpen(event, filters)}
                className={cn('group', line)}
              >
                {text}
              </HashLink>
            ) : <div className={line}>{text}</div>}
            {/* Same bar shape as the storage-provider bars (BackupOverviewContent.tsx:344). */}
            <div className="h-2 w-full rounded-full bg-muted">
              <div className={cn('h-2 rounded-full', bucket.className, widthPercentClass(bucket.percent))} />
            </div>
          </div>
          );
        })}
      </div>
    </div>
  );
}

export default function BackupHealthOverview({ orgId, readAgain, filtersRef: givenFiltersRef }: {
  orgId: string | null;
  /** Another number reads the list again. */
  readAgain?: number;
  /** The row of the filters, for a page that leads there; it takes the focus. */
  filtersRef?: RefObject<HTMLDivElement | null>;
}) {
  const { t } = useTranslation('backup');
  const [rows, setRows] = useState<BackupHealthRow[]>([]);
  const [summary, setSummary] = useState<BackupHealthSummary | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  // Whether the server can list what a part of a bar counts.
  const [barFilters, setBarFilters] = useState(false);
  const [stale, setStale] = useState(false);
  const [unmappedDevices, setUnmappedDevices] = useState(0);
  const [filters, setFilters] = useHashState<HealthFilters>(NO_HEALTH_FILTERS, healthFiltersOfHash);
  // The address is taken up after the first render: the first read waits for its filters.
  const [ready, setReady] = useState(false);
  useIsomorphicLayoutEffect(() => setReady(true), []);
  const [loading, setLoading] = useState(true);
  // The page whose read failed (null: the first), for Retry to ask for again.
  // `refused`: the server said 403, which another try would only hear again.
  const [failed, setFailed] = useState<{ cursor: string | null; refused?: boolean } | null>(null);
  // Which list is asked for: the person, the organization and its filters. A blank typed after the search asks for the same one.
  const { health, source, withBackup } = filters;
  const lastStatus = filters.lastStatus.join(',');
  const recency = filters.recency.join(',');
  const search = filters.search.trim();
  const view = JSON.stringify([orgId, health, source, search, withBackup, lastStatus, recency]);
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const list = JSON.stringify([userId, view]);
  // The list the answer on screen is of. Another one's is never shown.
  const [answerOf, setAnswerOf] = useState<string | null>(null);

  // The order is the server's when its answer names one. An older server says nothing about it, nor
  // does one whose list is too long to be ordered: the list then sorts in the browser, once all rows are loaded. Null before the first answer.
  const [serverOrder, setServerOrder] = useState<boolean | null>(null);
  const sorts = useRef<boolean | null>(null);
  const { order } = useHealthAddress();
  // Goes up when the server took no cursor of ours: the list starts at its first page again.
  const [restarts, setRestarts] = useState(0);

  // Which list in which order the rows on screen are of, and how many pages of it were asked
  // for; only the newest read is shown.
  const shown = useRef<{ of: string; pages: number }>({ of: '', pages: 0 });
  const latest = useRef(0);
  // A list of which nothing matched so far, while the server goes through the rest of it.
  const [looking, setLooking] = useState(false);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => { here.current = false; };
  }, []);
  const load = useCallback(
    /** False when a newer read took its place. */
    async (cursor: string | null, { quiet = false }: { quiet?: boolean } = {}): Promise<boolean> => {
      const mine = ++latest.current;
      const by = healthOrderOfHash(window.location.hash);
      // Where the browser sorts, the rows are the same ones in every order.
      const wanted = () => (sorts.current === false ? list : `${list}:${by.sort}.${by.order}`);
      const same = shown.current.of === wanted();
      if (cursor) shown.current.pages += 1;
      // Read again behind the rows: as many pages as there are on screen.
      // A list opened on a later page needs the pages before it as well.
      let pages = cursor ? 1 : same ? shown.current.pages
        : Math.min(MAX_READS, Math.ceil(healthRowsNeeded(window.location.hash) / PAGE_ROWS));
      if (!quiet) setLoading(true);
      setLooking(false);
      const params = new URLSearchParams();
      if (orgId) params.set('orgId', orgId);
      if (health !== 'all') params.set('health', health);
      if (source !== 'all') params.set('source', source);
      if (lastStatus) params.set('lastStatus', lastStatus);
      if (recency) params.set('recency', recency);
      if (search) params.set('search', search);
      params.set('withBackup', String(withBackup));
      params.set('limit', String(PAGE_ROWS));
      params.set('sort', by.sort);
      params.set('order', by.order);
      if (cursor) params.set('cursor', cursor);
      let read: BackupHealthRow[] = [];
      let data: HealthAnswer = {};
      let restarted = false;
      let reads = 0;
      let anyStale = false;
      /** Puts what was read on the screen. False when the rows are not in the order that is asked for now. */
      const show = (): boolean => {
        // The person chose another order meanwhile. Nothing else asks for it when the server did not sort before.
        const now = healthOrderOfHash(window.location.hash);
        if (data.orderedBy && !sameOrder(data.orderedBy, now) && !sameOrder(by, now)) return false;
        sorts.current = Boolean(data.orderedBy);
        setServerOrder(sorts.current);
        const added = cursor !== null && !restarted;
        // One page of "Load more" was counted when it was asked for.
        shown.current = { of: wanted(), pages: !same || restarted ? reads : cursor ? shown.current.pages + reads - 1 : shown.current.pages };
        if (restarted) {
          // The page that a link named is one of the list that was given up.
          setHashParams({ [`${HEALTH_HASH_PREFIX}.page`]: '' });
          setRestarts((n) => n + 1);
        }
        setFailed(null);
        setAnswerOf(list);
        setRows((current) => mergeRows(added ? current : [], read));
        setSummary(data.summary ?? null);
        setBarFilters(Boolean(data.barFilters));
        setNextCursor(data.nextCursor ?? null);
        // One page of old data is enough for the notice.
        setStale((before) => anyStale || (added && before));
        setUnmappedDevices(Number(data.unmappedDevices ?? 0));
        return true;
      };
      try {
        for (;;) {
          const response = await fetchWithAuth(`/backup/health/devices?${params.toString()}`);
          if (response.status === 400 && params.has('cursor')) {
            const refused = await response.json().catch(() => null);
            if (mine !== latest.current || !here.current) return false;
            if (refused?.code !== BACKUP_HEALTH_CURSOR_MISMATCH) throw new Error(`${response.status}`);
            // The cursor is of another order (the server was updated meanwhile): the first page again.
            params.delete('cursor');
            read = [];
            anyStale = false;
            pages = 1;
            reads = 0;
            restarted = true;
            continue;
          }
          if (response.status === 403) throw loadErrorFromStatus(403);
          if (!response.ok) throw new Error(`${response.status}`);
          const payload = await response.json();
          if (mine !== latest.current || !here.current) return false;
          data = payload?.data ?? {};
          // An older server leaves these filters out of account: its rows are not the ones the address names.
          if ((lastStatus || recency) && !data.barFilters) throw new Error('The server does not know the filters of the bars');
          read.push(...(data.rows ?? []));
          anyStale ||= Boolean(data.stale);
          reads += 1;
          if (!data.nextCursor) break;
          // In a long list a match can lie behind what the server reads for one answer: no row yet is not "no device matches".
          if (read.length === 0) setLooking(true);
          else if (reads >= pages) break;
          if (data.nextCursor === params.get('cursor')) throw new Error('The server gave the same cursor twice');
          params.set('cursor', data.nextCursor);
        }
        if (!show()) return load(null, { quiet });
      } catch (err) {
        console.error('[BackupHealthOverview] load:', err);
        if (mine !== latest.current || !here.current) return false;
        const refused = loadErrorFromThrown(err)?.kind === 'forbidden';
        // Nobody asked for a quiet read: the rows stay as they were, when they are of this list.
        if (quiet && same && !refused) return true;
        // What was found before the failure stays, and Retry goes on behind it.
        if (reads > 0 && !refused) {
          if (!show()) return load(null, { quiet });
          setFailed({ cursor: data.nextCursor ?? null });
          return true;
        }
        if (cursor) shown.current.pages -= 1;
        // What is on screen is of another organization or of other filters, or no longer for this person.
        if (!same || refused) {
          shown.current = { of: '', pages: 0 };
          setRows([]);
          setSummary(null);
          setNextCursor(null);
          setStale(false);
          setUnmappedDevices(0);
        }
        // An empty table under a failed fetch reads as "nothing needs
        // attention". Say what actually happened instead.
        setAnswerOf(list);
        setFailed(refused ? { cursor: null, refused } : { cursor });
      } finally {
        if (mine === latest.current) {
          setLoading(false);
          setLooking(false);
        }
      }
      return true;
    },
    [orgId, health, source, search, withBackup, lastStatus, recency, list],
  );

  // What was asked for last. The saved order comes into the address while the list is set up, before this
  // runs: it is read here and not from the render, so that the list is read once.
  const askedFor = useRef<{ load: typeof load; readAgain: number | undefined; order: string; userId: string | null } | null>(null);
  useEffect(() => {
    if (!ready) return;
    const by = healthOrderOfHash(window.location.hash);
    const now = { load, readAgain, order: `${by.sort}.${by.order}`, userId };
    const was = askedFor.current;
    // Signed out on this page: the rows are gone, and the next person's are read when they are here.
    if (was && was.userId !== null && userId === null) return;
    askedFor.current = now;
    if (was && was.load === load && was.readAgain === readAgain && (was.order === now.order || sorts.current === false)) return;
    void load(null);
  }, [ready, load, readAgain, order, userId]);

  const current = answerOf === list;

  // After a backup started the list is read once more, behind the rows, when no other read is under way.
  // One that "Load more" or a filter overtook is made up for after that read.
  const [started, setStarted] = useState(0);
  const onStarted = useCallback(() => setStarted((n) => n + 1), []);
  const readFor = useRef(0);
  useEffect(() => {
    if (started === readFor.current || loading) return;
    void load(null, { quiet: true }).then((done) => { if (done) readFor.current = started; });
  }, [started, loading, load]);
  const shownRows = current ? rows : NO_ROWS;
  const shownSummary = current ? summary : null;
  const shownFailed = current ? failed : null;
  const retry = () => void load(shownFailed?.cursor ?? null);

  const providerLabels = [...new Set(shownRows.flatMap((row) => row.providerKey ? [row.providerKey] : []))]
    .map((provider) => t(/* i18n-dynamic */ `integrations:backupProviders.${provider}`, { defaultValue: provider }));

  const patchFilters = (patch: Partial<HealthFilters>) => {
    const next = { ...filters, ...patch };
    setFilters(next);
    replaceUrl(window.location.pathname + window.location.search + writeHealthFilters(window.location.hash, next));
  };

  const filtersOfPart = (part: BarPart) => (barFilters ? narrowToPart(filters, part) : null);
  const ownFiltersRef = useRef<HTMLDivElement>(null);
  const filtersRef = givenFiltersRef ?? ownFiltersRef;
  const firstFilterRef = useRef<HTMLSelectElement>(null);
  const openPart = (event: MouseEvent, next: HealthFilters) => {
    // Another tab gets the address of the link.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    // Beside what else the address holds, and as a step that Back takes back.
    window.location.hash = healthListHash(window.location.hash, next);
    seedRouterHistoryState();
    // The link goes while the list is read.
    filtersRef.current?.focus({ preventScroll: true });
    if (filtersRef.current) scrollWithinNearest(filtersRef.current, { block: 'start' });
  };
  // A part is one chip with its own words: "No recent backup" is a completed run and an age.
  // Opened within another age it keeps these words ("Completed" would be said of devices that were never backed up), beside a chip for that age.
  const openedPart = statusPartOf(filters);
  const wholePart = openedPart?.ages !== undefined && openedPart.ages.length === filters.recency.length;
  const chips = [
    {
      key: 'lastStatus' as const, field: t('backupHealth.statusTitle'),
      values: openedPart
        ? [t(/* i18n-dynamic */ `backupHealth.status.${openedPart.id}`)]
        : filters.lastStatus.map((value) => t(/* i18n-dynamic */ `backupHealth.status.${value}`)),
      without: wholePart ? { lastStatus: [], recency: [] } : { lastStatus: [] },
    },
    {
      key: 'recency' as const, field: t('backupHealth.recencyTitle'),
      values: wholePart ? [] : filters.recency.map((value) => t(/* i18n-dynamic */ `backupHealth.recency.${value}`)),
      without: { recency: [...(openedPart?.ages ?? [])] },
    },
  ].filter(({ values }) => values.length > 0)
    .map(({ key, field, values, without }) => ({ key, without, text: t('backupHealth.filterChip', { field, values: values.join(', ') }) }));
  const removeChip = (without: Partial<HealthFilters>) => {
    patchFilters(without);
    firstFilterRef.current?.focus();
  };

  const heading = (
    <div>
      <h2 className="text-lg font-semibold text-foreground">{t('backupHealth.title')}</h2>
      <p className="text-sm text-muted-foreground">{t('backupHealth.subtitle')}</p>
    </div>
  );
  if (shownFailed?.refused) {
    return (
      <div className="space-y-6">
        {heading}
        <AccessDenied testId="backup-health-denied" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {heading}

      {current && stale && (
        <div data-testid="backup-health-stale" className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/15 p-3 text-sm text-warning-ink">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{t('backupHealth.staleBanner')}</span>
        </div>
      )}

      {current && unmappedDevices > 0 && (
        <div data-testid="backup-health-unmapped" className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
          {t('backupHealth.unmappedNotice', { value: unmappedDevices })}
        </div>
      )}

      {/* Without a row the list says it in the place of the rows. */}
      {shownFailed && shownRows.length > 0 && (
        <ErrorState title={t('backupHealth.error')} onRetry={retry} busy={loading} testId="backup-health-error" />
      )}

      {!current && <SummaryPlaceholder />}
      {shownSummary && (
        <>
          <div className="flex flex-wrap gap-4 text-sm text-muted-foreground">
            <span data-testid="backup-health-coverage">
              {t('backupHealth.coverage', { covered: shownSummary.endpoints.covered, total: shownSummary.endpoints.total })}
            </span>
            <span data-testid="backup-health-provider-only">
              {t('backupHealth.providerOnly', { value: shownSummary.providerOnly })}
            </span>
            <span data-testid="backup-health-m365">
              {t('backupHealth.saasAccounts', { value: shownSummary.m365Accounts })}
              <span data-testid="backup-health-saas-subtitle" className="block text-xs">
                {t('backupHealth.saasAccountsSubtitle')}
              </span>
            </span>
          </div>
          <p data-testid="backup-health-definition" className="text-xs text-muted-foreground">
            {t('backupHealth.definition')}
          </p>
          {shownSummary.incomplete && (
            <p data-testid="backup-health-at-least" className="text-sm text-muted-foreground">
              {t('backupHealth.countsAreLowerLimits')}
            </p>
          )}

          <div className="grid gap-6 lg:grid-cols-2">
            <BarGroup
              title={t('backupHealth.statusTitle')}
              testIdPrefix="backup-health-status"
              buckets={statusBuckets(shownSummary.byStatus, shownSummary.byStatusBucket)}
              label={(id) => t(/* i18n-dynamic */ `backupHealth.status.${id}`)}
              atLeast={Boolean(shownSummary.incomplete)}
              filtersOf={(id) => filtersOfPart(partOfStatusBucket(id as BackupStatusBucketId))}
              onOpen={openPart}
            />
            <BarGroup
              title={t('backupHealth.recencyTitle')}
              testIdPrefix="backup-health-recency"
              buckets={recencyBuckets(shownSummary.byRecency)}
              label={(id) => t(/* i18n-dynamic */ `backupHealth.recency.${id}`)}
              atLeast={Boolean(shownSummary.incomplete)}
              filtersOf={(id) => filtersOfPart({ recency: [id as BackupRecency] })}
              onOpen={openPart}
            />
          </div>
        </>
      )}

      <div
        ref={filtersRef}
        role="group"
        aria-label={t('backupHealth.filtersLabel')}
        tabIndex={-1}
        data-testid="backup-health-filters"
        className="flex flex-wrap items-center gap-3"
      >
        <select
          ref={firstFilterRef}
          data-testid="backup-health-filter-health"
          aria-label={t('backupHealth.title')}
          value={filters.health}
          onChange={(e) => patchFilters({ health: e.target.value as HealthFilters['health'] })}
          className="h-9 rounded-md border bg-background px-2 text-sm"
        >
          <option value="all">{t('backupHealth.healthAll')}</option>
          {HEALTH_STATES.map((value) => (
            <option key={value} value={value}>
              {t(/* i18n-dynamic */ `backupHealth.health.${value}`)}
            </option>
          ))}
        </select>
        <select
          data-testid="backup-health-filter-source"
          aria-label={t('backupHealth.table.source')}
          value={filters.source}
          onChange={(e) => patchFilters({ source: e.target.value as HealthFilters['source'] })}
          className="h-9 rounded-md border bg-background px-2 text-sm"
        >
          <option value="all">{t('backupHealth.sourceAll')}</option>
          <option value="breeze">{t('backupHealth.sourceBreeze')}</option>
          <option value="provider">{providerLabels.join(', ') || t('backupHealth.sourceProvider')}</option>
        </select>
        <input
          data-testid="backup-health-filter-search"
          value={filters.search}
          placeholder={t('backupHealth.searchPlaceholder')}
          aria-label={t('backupHealth.searchPlaceholder')}
          onChange={(e) => patchFilters({ search: e.target.value })}
          className="h-9 min-w-[220px] rounded-md border bg-background px-2 text-sm"
        />
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <input
            data-testid="backup-health-filter-without-backup"
            type="checkbox"
            checked={!filters.withBackup}
            onChange={(e) => patchFilters({ withBackup: !e.target.checked })}
          />
          <span>{t('backupHealth.includeWithoutBackup')}</span>
        </label>
        {loading && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
      </div>

      {chips.length > 0 && (
        <div data-testid="backup-health-chips" className="flex flex-wrap items-center gap-2">
          {chips.map(({ key, text, without }) => (
            <span
              key={key}
              data-testid={`backup-health-chip-${key}`}
              className="inline-flex min-w-0 items-center gap-1 rounded-full border bg-muted py-1 pl-2.5 pr-1 text-xs font-medium max-sm:min-h-10"
            >
              <span className="min-w-0 break-words">{text}</span>
              <button
                type="button"
                onClick={() => removeChip(without)}
                aria-label={t('common:filterBar.remove', { filter: text })}
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full hover:bg-muted hover:text-destructive max-sm:h-10 max-sm:w-10"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      )}

      <p role="status" className={looking ? 'text-sm text-muted-foreground' : 'sr-only'}>
        {looking && <span data-testid="backup-health-looking">{t('backupHealth.stillLooking')}</span>}
      </p>

      {/* Without a row there is nothing that more could be added to: the list says what is under way or failed. */}
      {current && nextCursor && shownRows.length > 0 && (
        <div data-testid="backup-health-cut" className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
          <p>
            {serverOrder
              ? t('backupHealth.loadedSoFar', { shown: formatNumber(shownRows.length) })
              : t('backupHealth.notAllLoaded', { shown: formatNumber(shownRows.length) })}
          </p>
          <button
            type="button"
            data-testid="backup-health-load-more"
            disabled={loading}
            onClick={() => void load(nextCursor)}
            className="rounded-md border bg-card px-3 py-1.5 font-medium text-foreground hover:bg-muted disabled:opacity-50"
          >
            {t('backupHealth.loadMore')}
          </button>
        </div>
      )}

      <BackupHealthDeviceTable
        // Taking up the filters of the address narrows nothing: the page it names stays.
        key={ready ? 'list' : 'first'}
        rows={shownRows}
        complete={!(current && nextCursor)}
        loading={loading || !current}
        failed={shownFailed !== null && shownRows.length === 0}
        onRetry={retry}
        serverOrder={serverOrder === true}
        narrowKey={restarts > 0 ? `${view}:${restarts}` : view}
        onStarted={onStarted}
      />
    </div>
  );
}
