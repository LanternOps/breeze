import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChevronDown,
  Eye,
  Filter,
  Globe,
  List,
  Loader2,
  Server,
  ShieldCheck,
  User,
  X
} from 'lucide-react';
import { AUDIT_EXPORT_MAX_ROWS } from '@breeze/shared';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import AuditLogDetail, { type AuditLogEntry } from './AuditLogDetail';
import AuditFilters from './AuditFilters';
import { AuditCorrectionMark, AuditCorrectsNote, useAuditCorrectionText } from './AuditCorrectionMark';
import { AuditResultChip } from './AuditResultChip';
import {
  appendFilterParams,
  countActiveFilters,
  encodeAuditHash,
  hasActiveFilters,
  hasDateFilter,
  hasFiltersBesidesDates,
  lastSevenDaysIsShorter,
  parseAuditHash,
  type ActiveFilters
} from './auditFilterParams';
import { navigateTo } from '@/lib/navigation';
import { formatAuditDetails, useAuditActionFormatter } from '@/lib/auditFormat';
import { useAuditResourceTypeFormatter } from '@/lib/auditResourceType';
import { downloadBlob } from '@/lib/downloadBlob';
import { extractApiError } from '@/lib/apiError';
import { showToast } from '../shared/Toast';
import { EmptyState } from '../shared/EmptyState';
import { PageHeader } from '../shared/PageHeader';
import { ListShownFooter } from '../billing/shared/ListShownFooter';
import { ErrorState } from '../shared/states/ErrorState';
import { NoMatchState } from '../shared/states/NoMatchState';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import { useStableT } from '@/lib/i18n/useStableT';
import { actionBadgeClass } from './auditPresentation';
import { auditResourceLink } from './auditResourceLink';
import { EntityLink } from '../shared/EntityLink';
import { UserLink } from '../remote/UserLink';
import { usePermissions } from '@/lib/permissions';

/**
 * `/audit-logs` returns flat entries (string `resource`, JSON-string `details`).
 * `/audit-logs/search` returns the full shape (object `resource`, object
 * `details`, no `resourceType`/`changes`). Normalize to the flat shape at the
 * fetch boundary so the viewer has exactly one entry type.
 */
function normalizeAuditEntry(raw: unknown): AuditLogEntry {
  const e = (raw ?? {}) as Record<string, any>;
  const res = e.resource;
  const resourceIsObject = res !== null && typeof res === 'object';
  const detailsObj = e.details !== null && typeof e.details === 'object' ? e.details : null;
  return {
    ...e,
    resource: resourceIsObject ? String(res.name || res.type || res.id || '') : (res ?? ''),
    resourceType: e.resourceType ?? (resourceIsObject ? String(res.type ?? '') : ''),
    resourceId: resourceIsObject && res.id ? String(res.id) : undefined,
    details: detailsObj ? JSON.stringify(detailsObj) : (e.details ?? '{}'),
    ipAddress: e.ipAddress ?? '',
    userAgent: e.userAgent ?? '',
    user: { name: '', email: '', role: '', department: '', ...(e.user ?? {}) },
    changes: e.changes ?? { before: {}, after: detailsObj ?? {} },
  } as AuditLogEntry;
}

const COLUMN_COUNT = 7;
const PAGE_SIZE = 25;
/** The most reads of `PAGE_SIZE` lines an address can ask for at once. Load more goes on from there. */
const MAX_RESTORED_PAGES = 20;
/** The same for a text search: each of its reads searches and counts anew. */
const MAX_RESTORED_SEARCH_PAGES = 3;

/** The lines read so far, newest first. */
type Trail = {
  orgId: string | undefined;
  entries: AuditLogEntry[];
  /** How many reads brought them. */
  pages: number;
  /** Null: not counted. */
  total: number | null;
  hasMore: boolean;
};

interface AuditLogViewerProps {
  timezone?: string;
  /**
   * The organization record's Activity tab (#5075 W02): when set, every
   * request pins THIS org via `orgIdOverride` rather than the OrgSwitcher's
   * ambient scope, so the tab always shows the record's own activity even
   * while the switcher points elsewhere. Its filters and its length stand in that
   * page's hash under names of their own (`activity.page`), and the tab is its
   * title.
   */
  orgId?: string;
}

export default function AuditLogViewer({ timezone, orgId }: AuditLogViewerProps) {
  const { t } = useTranslation(['admin', 'common']);
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { can } = usePermissions();
  const formatAuditAction = useAuditActionFormatter();
  const formatResourceType = useAuditResourceTypeFormatter();
  const correctionText = useAuditCorrectionText();
  // Newest first is the order of the whole trail. The page holds the start of it,
  // so an order by another column would sort that part only and is not offered.
  const columnLabels = [
    t('audit.auditLogViewer.columns.timestamp'),
    t('audit.auditLogViewer.columns.user'),
    t('audit.auditLogViewer.columns.action'),
    t('audit.auditLogViewer.columns.result'),
    t('audit.auditLogViewer.columns.resource'),
    t('audit.auditLogViewer.columns.details'),
    t('audit.auditLogViewer.columns.ipAddress')
  ];
  const [trail, setTrail] = useState<Trail | null>(null);
  // Lines of another organization are never shown, not even while they are replaced.
  const shown = trail?.orgId === orgId ? trail : null;
  const entries = shown?.entries ?? [];
  const totalCount = shown?.total ?? null;
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());
  const [selectedEntry, setSelectedEntry] = useState<AuditLogEntry | null>(null);
  // Counts what the detail view was asked to show, so a late answer cannot replace a newer choice.
  const latestSelection = useRef(0);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  /** Further lines could not be read; the ones shown stay. */
  const [moreError, setMoreError] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  // Null until the hash is read: nothing is asked for before that.
  const [pageHash, setPageHash] = useHashState<string | null>(null, (hash) => hash);
  const keyPrefix = orgId ? 'activity.' : '';
  /** The filters alone: a longer list is not another view. Null until the hash is read. */
  const filterKey = pageHash === null ? null : encodeAuditHash('', { ...parseAuditHash(pageHash, keyPrefix), page: 1 });
  const { page: pagesAsked } = useMemo(() => parseAuditHash(pageHash ?? '', keyPrefix), [pageHash, keyPrefix]);
  const { filters: hashFilters } = useMemo(() => parseAuditHash(filterKey ?? ''), [filterKey]);
  // The hash has the user's id only; the email is kept here to name the user while the list of users is not there.
  const [pickedUser, setPickedUser] = useState<{ id: string; email: string } | null>(null);
  const activeFilters = useMemo<ActiveFilters | null>(
    () => (hashFilters?.userId && hashFilters.userId === pickedUser?.id
      ? { ...hashFilters, userEmail: pickedUser.email }
      : hashFilters),
    [hashFilters, pickedUser],
  );
  const [reload, setReload] = useState(0);
  const latestFetch = useRef(0);
  const ownPath = useRef(typeof window === 'undefined' ? '' : window.location.pathname);
  // An answer that arrives after the person left has nothing to say, and must not write into the address they are at now.
  useEffect(() => () => { latestFetch.current++; }, []);
  /** Back shows the address of the page it goes to while this one is still on screen. */
  const isOutdated = useCallback((fetchId: number) => fetchId !== latestFetch.current || window.location.pathname !== ownPath.current, []);
  /** How many reads the address stands for, as far as this list knows. */
  const pagesKept = useRef(1);

  const showFiltered = useCallback((filters: ActiveFilters | null) => {
    // The same view asked for again is read again.
    setReload((n) => n + 1);
    window.location.hash = encodeAuditHash(window.location.hash, { filters, page: 1 }, keyPrefix);
    setPageHash(window.location.hash.replace(/^#/, ''));
  }, [keyPrefix, setPageHash]);

  /** A reload shows as many lines as now. Reading more is no step of Back. */
  const keepPages = useCallback((filters: ActiveFilters | null, pages: number) => {
    pagesKept.current = pages;
    const hash = encodeAuditHash(window.location.hash, { filters, page: pages }, keyPrefix);
    if (hash === window.location.hash) return;
    replaceUrl(`${window.location.pathname}${window.location.search}${hash}`);
    setPageHash(window.location.hash.replace(/^#/, ''));
  }, [keyPrefix, setPageHash]);

  /** `before` with the next lines below it; null when the session is over. */
  const readNext = useCallback(async (before: Trail, filters: ActiveFilters | null): Promise<Trail | null> => {
    const page = before.pages + 1;
    const params = new URLSearchParams();
    params.set('page', String(page));
    params.set('limit', String(PAGE_SIZE));
    appendFilterParams(params, filters);

    // The pages are counted from the top, so every further one starts at the same
    // first line: what came in since does not move the lines. The database keeps
    // more digits of a time than the answer has, hence the millisecond.
    const top = Date.parse(before.entries[0]?.timestamp ?? '') + 1;
    const chosenEnd = params.get('to');
    if (!Number.isNaN(top) && !(chosenEnd && Date.parse(chosenEnd) < top)) {
      params.set('to', new Date(top).toISOString());
    }

    // The count(*) is slow: not for a first page with no filter but dates (without
    // dates too, the API uses its LATERAL fast-path), and never twice.
    if (before.total !== null || (page === 1 && !hasFiltersBesidesDates(filters))) {
      params.set('skipCount', 'true');
    }

    const endpoint = params.has('q') ? '/audit-logs/search' : '/audit-logs';
    const response = await fetchWithAuth(`${endpoint}?${params.toString()}`, { orgIdOverride: orgId });

    if (response.status === 401) {
      void navigateTo('/login', { replace: true });
      return null;
    }
    if (!response.ok) {
      throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
    }

    const data = await response.json();
    const rows = ((data.entries || data.data || data.logs || []) as unknown[]).map(normalizeAuditEntry);
    // A line written late with an earlier time still moves the ones after it.
    const known = new Set(before.entries.map((entry) => entry.id));
    const entries = [...before.entries, ...rows.filter((entry) => !known.has(entry.id))];
    // -1 = the API skipped the count.
    const counted = typeof data.pagination?.total === 'number' && data.pagination.total >= 0
      ? data.pagination.total as number
      : before.total;
    return {
      orgId,
      entries,
      pages: rows.length === 0 && page > 1 ? before.pages : page,
      total: counted === null ? null : Math.max(counted, entries.length),
      // Not from the count: that can be of another moment than this read.
      hasMore: rows.length >= PAGE_SIZE,
    };
  }, [orgId]);

  const loadTrail = useCallback(async (filters: ActiveFilters | null, pages: number) => {
    const fetchId = ++latestFetch.current;
    const outdated = () => isOutdated(fetchId);
    pagesKept.current = pages;
    setIsLoading(true);
    setLoadingMore(false);
    setMoreError(false);
    setError(null);

    const wanted = Math.min(pages, filters?.search ? MAX_RESTORED_SEARCH_PAGES : MAX_RESTORED_PAGES);
    let next: Trail = { orgId, entries: [], pages: 0, total: null, hasMore: true };
    try {
      while (next.pages < wanted && next.hasMore) {
        const read = await readNext(next, filters);
        if (outdated() || !read) return;
        next = read;
        setTrail(next);
        setIsLoading(false);
        setLoadingMore(next.pages < wanted && next.hasMore);
      }
    } catch (err) {
      if (outdated()) return;
      // Never no error at all: the page would then call the trail empty.
      if (next.pages === 0) {
        setError(loadErrorFromThrown(err) ?? { kind: 'error', retryable: true });
        setTrail(null);
      } else setMoreError(true);
    }
    setIsLoading(false);
    setLoadingMore(false);
    if (next.pages > 0) keepPages(filters, next.pages);
  }, [orgId, readNext, keepPages, isOutdated]);

  const loadMore = async () => {
    if (!shown) return;
    const fetchId = ++latestFetch.current;
    setLoadingMore(true);
    setMoreError(false);
    try {
      const next = await readNext(shown, hashFilters);
      if (isOutdated(fetchId) || !next) return;
      setTrail(next);
      keepPages(hashFilters, next.pages);
    } catch (err) {
      if (isOutdated(fetchId)) return;
      console.error('[AuditLogViewer] further lines could not be read', err);
      setMoreError(true);
    }
    setLoadingMore(false);
  };

  const pagesInHash = useRef(pagesAsked);
  pagesInHash.current = pagesAsked;
  useEffect(() => {
    if (filterKey !== null) void loadTrail(hashFilters, pagesInHash.current);
  }, [loadTrail, filterKey, hashFilters, reload]);
  // The address was given another length from outside.
  useEffect(() => {
    if (filterKey !== null && pagesAsked !== pagesKept.current) setReload((n) => n + 1);
  }, [filterKey, pagesAsked]);

  const handleApplyFilters = (filters: ActiveFilters) => {
    setPickedUser(filters.userId && filters.userEmail ? { id: filters.userId, email: filters.userEmail } : null);
    showFiltered(filters);
    setShowFilters(false);
  };

  const handleClearFilters = () => {
    showFiltered(null);
  };

  const handleLastSevenDays = () => {
    const rest = activeFilters ?? { actions: [], resources: [], search: '' };
    handleApplyFilters({ ...rest, datePreset: '7d', startDate: undefined, endDate: undefined });
  };

  const selectEntry = (entry: AuditLogEntry | null) => {
    latestSelection.current += 1;
    setSelectedEntry(entry);
  };

  /** Shows the entry that the open one corrects, or that corrects it. It can be on another page. */
  const openLinkedEntry = async (id: string) => {
    const onPage = entries.find(entry => entry.id === id);
    if (onPage) return selectEntry(onPage);

    const selection = ++latestSelection.current;
    const outdated = () => selection !== latestSelection.current;
    try {
      const response = await fetchWithAuth(`/audit-logs/logs/${encodeURIComponent(id)}`, { orgIdOverride: orgId });
      if (response.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const linked = normalizeAuditEntry(await response.json());
      if (!outdated()) selectEntry(linked);
    } catch {
      if (!outdated()) showToast({ type: 'error', message: stableT('audit.correction.loadFailed') });
    }
  };

  const toggleExpanded = (id: string) => {
    setExpandedRows(prev => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const handleExportLogs = async () => {
    // The export accepts the same filters as the list (date range, user,
    // action, resource, search) so the file matches what is on screen.
    try {
      // Built inside the try: an unparseable custom date throws in
      // computeDateRange and must surface as the export-error toast.
      const params = new URLSearchParams();
      appendFilterParams(params, activeFilters);
      const query = params.toString();

      const response = await fetchWithAuth(`/audit-logs/export${query ? `?${query}` : ''}`, {
        orgIdOverride: orgId
      });

      if (response.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }

      if (!response.ok) {
        const data = await response.json().catch(() => null);
        showToast({
          type: 'error',
          message: extractApiError(data, stableT('audit.auditLogViewer.errors.export'))
        });
        return;
      }

      downloadBlob(await response.blob(), `audit-logs-${new Date().toISOString().split('T')[0]}.csv`);
    } catch {
      showToast({ type: 'error', message: stableT('audit.auditLogViewer.errors.export') });
    }
  };

  // Without a count it is not known yet whether the export is cut.
  const exportNote = isLoading ? null : totalCount !== null && totalCount > AUDIT_EXPORT_MAX_ROWS
    ? t('audit.auditLogViewer.exportCut', {
        limit: formatNumber(AUDIT_EXPORT_MAX_ROWS),
        total: formatNumber(totalCount),
      })
    : totalCount === null && shown?.hasMore
      ? t('audit.auditLogViewer.exportLimit', { limit: formatNumber(AUDIT_EXPORT_MAX_ROWS) })
      : null;

  // Also beside an error: other filters are the way out of a search that takes too long.
  const filterButtons = (
    <>
      <button
        type="button"
        onClick={() => setShowFilters(prev => !prev)}
        className={cn(
          'inline-flex h-10 items-center gap-2 rounded-md border px-4 text-sm font-medium',
          showFilters || hasActiveFilters(activeFilters)
            ? 'border-primary bg-primary/10 text-primary'
            : 'bg-background text-muted-foreground hover:text-foreground'
        )}
      >
        <Filter className="h-4 w-4" />
        {t('audit.auditLogViewer.filters')}
        {hasActiveFilters(activeFilters) && (
          <span data-testid="audit-filter-count" className="ml-1 inline-flex h-5 w-5 items-center justify-center rounded-full bg-primary text-xs text-primary-foreground">
            {countActiveFilters(activeFilters)}
          </span>
        )}
      </button>
      {hasActiveFilters(activeFilters) && (
        <button
          type="button"
          onClick={handleClearFilters}
          data-testid="audit-clear-filters"
          className="inline-flex h-10 items-center gap-1.5 rounded-md border border-rose-200 bg-rose-50 px-3 text-sm font-medium text-rose-600 hover:bg-rose-100"
        >
          <X className="h-3.5 w-3.5" />
          {t('audit.auditLogViewer.clear')}
        </button>
      )}
    </>
  );
  const filterPanel = showFilters && (
    <AuditFilters
      // Other filters, from Clear or from Back, are other contents.
      key={filterKey}
      initialFilters={activeFilters}
      onApply={handleApplyFilters}
      onClear={handleClearFilters}
    />
  );

  const timedOut = error?.kind === 'timeout';
  const offerSevenDays = timedOut && lastSevenDaysIsShorter(activeFilters);

  const actions = (
    <>
      {filterButtons}
      {!error && (
        <button
          type="button"
          onClick={handleExportLogs}
          className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          <List className="h-4 w-4" />
          {t('audit.auditLogViewer.exportLogs')}
        </button>
      )}
    </>
  );

  return (
    <div className="space-y-6">
      {orgId ? (
        <div className="flex flex-wrap items-center justify-end gap-2">{actions}</div>
      ) : (
        <PageHeader
          title={t('audit.auditLogViewer.title')}
          description={t('audit.auditLogViewer.description')}
          actions={actions}
        />
      )}

      {exportNote && (
        <p className="text-sm text-muted-foreground" data-testid="audit-export-note">{exportNote}</p>
      )}

      {filterPanel}

      {error ? (
        <>
          <ErrorState
            kind={timedOut ? 'timeout' : 'error'}
            title={timedOut ? undefined : t('audit.auditLogViewer.errors.fetch')}
            // The timeout's own sentences say what the server's message says.
            message={timedOut ? undefined : error.message}
            hint={!timedOut
              ? undefined
              : activeFilters && hasDateFilter(activeFilters)
                ? t('audit.auditLogViewer.timeout.shortenDates')
                : t('audit.auditLogViewer.timeout.addDates')}
            onRetry={error.retryable ? () => setReload((n) => n + 1) : undefined}
            testId="audit-error"
          />
          {offerSevenDays && (
            <button
              type="button"
              onClick={handleLastSevenDays}
              data-testid="audit-error-last-7-days"
              className="inline-flex h-10 items-center rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted"
            >
              {t('audit.auditLogViewer.timeout.lastSevenDays')}
            </button>
          )}
        </>
      ) : (
      <div
        data-testid="audit-list"
        aria-busy={isLoading}
        className="overflow-hidden rounded-lg border bg-card"
      >
      <div className={cn('overflow-x-auto transition-opacity', isLoading && shown && 'opacity-60')}>
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr>
              {columnLabels.map((label, index) => (
                <th
                  key={label}
                  aria-sort={index === 0 ? 'descending' : undefined}
                  className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground"
                >
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y">
            {!shown || (isLoading && entries.length === 0) ? (
              <tr>
                <td colSpan={COLUMN_COUNT} className="px-4 py-16 text-center text-sm text-muted-foreground" role="status" data-testid="audit-loading">
                  <Loader2 className="mx-auto mb-2 h-6 w-6 animate-spin" aria-hidden="true" />
                  {t('common:states.loading')}
                </td>
              </tr>
            ) : entries.length === 0 ? (
              <tr>
                <td colSpan={COLUMN_COUNT}>
                  {hasActiveFilters(activeFilters) ? (
                    <NoMatchState
                      object={t('audit.auditLogViewer.object')}
                      onClearFilters={handleClearFilters}
                      variant="plain"
                      testId="audit-no-match"
                    />
                  ) : (
                    <EmptyState title={t('audit.auditLogViewer.empty')} variant="plain" testId="audit-empty" />
                  )}
                </td>
              </tr>
            ) : (
              entries.map(entry => {
                const isExpanded = expandedRows.has(entry.id);
                const badgeClass = actionBadgeClass(entry.action);
                const resourceLink = auditResourceLink(entry, can);
                return (
                  <Fragment key={entry.id}>
                    <tr className="hover:bg-muted/30">
                      <td className="px-4 py-4 text-sm">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            data-testid="audit-row-toggle"
                            onClick={() => toggleExpanded(entry.id)}
                            className="inline-flex h-6 w-6 items-center justify-center rounded-md border text-muted-foreground hover:text-foreground"
                          >
                            <ChevronDown
                              className={cn(
                                'h-4 w-4 transition-transform',
                                isExpanded ? 'rotate-180' : 'rotate-0'
                              )}
                            />
                          </button>
                          <div>
                            <p className="font-medium text-foreground">
                              {formatDateTime(entry.timestamp, { timeZone: timezone })}
                            </p>
                            <p className="text-xs text-muted-foreground">{formatResourceType(entry.resourceType)}</p>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-4 text-sm">
                        <div className="flex items-center gap-2">
                          <span className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-muted">
                            <User className="h-4 w-4 text-muted-foreground" />
                          </span>
                          <div>
                            <p className="font-medium text-foreground">
                              {/* Only a person has a row in Settings, Users; an agent or a key has an id as well. */}
                              <UserLink id={entry.user.role === 'user' ? entry.user.id : null} name={entry.user.name} />
                            </p>
                            <p className="text-xs text-muted-foreground">{entry.user.email}</p>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-4 text-sm">
                        <span
                          data-testid="audit-action-badge"
                          className={cn(
                            'inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium',
                            badgeClass
                          )}
                        >
                          <ShieldCheck className="h-3.5 w-3.5" />
                          {formatAuditAction(entry.action)}
                        </span>
                        {entry.correction && (
                          <AuditCorrectionMark
                            outcome={entry.correction.outcome}
                            sentence={correctionText.sentence(entry.correction)}
                            className="mt-1"
                          />
                        )}
                      </td>
                      <td className="px-4 py-4 text-sm">
                        {/* A correcting entry is stored as a failure, but no action of a person failed. */}
                        {entry.corrects ? (
                          <AuditCorrectsNote corrects={entry.corrects} className="max-w-32" />
                        ) : (
                          <AuditResultChip result={entry.result} />
                        )}
                      </td>
                      <td className="px-4 py-4 text-sm">
                        <div className="flex items-center gap-2">
                          <Server className="h-4 w-4 text-muted-foreground" />
                          {resourceLink ? (
                            <EntityLink {...resourceLink} name={entry.resource} className="font-medium" />
                          ) : (
                            <span className="font-medium text-foreground">{entry.resource}</span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-4 text-sm">
                        <div className="flex flex-col gap-2">
                          <p className="max-w-[260px] truncate text-muted-foreground">
                            {formatAuditDetails(entry.details) || '-'}
                          </p>
                          <button
                            type="button"
                            onClick={() => selectEntry(entry)}
                            className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
                          >
                            <Eye className="h-3.5 w-3.5" />
                            {t('audit.auditLogViewer.viewDetails')}
                          </button>
                        </div>
                      </td>
                      <td className="px-4 py-4 text-sm text-muted-foreground">
                        {entry.ipAddress && entry.ipAddress.trim() ? (
                          <span className="flex items-center gap-2">
                            <span className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-muted">
                              <Globe className="h-3.5 w-3.5 text-muted-foreground" />
                            </span>
                            {entry.ipAddress}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">-</span>
                        )}
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr className="bg-muted/20">
                        <td colSpan={COLUMN_COUNT} className="px-4 pb-4 pt-2 text-sm text-muted-foreground">
                          <div className="grid gap-4 lg:grid-cols-3">
                            <div className="rounded-md border bg-background p-3">
                              <p className="text-xs font-semibold uppercase text-muted-foreground">
                                {t('audit.auditLogViewer.expanded.fullDetails')}
                              </p>
                              <p className="mt-2 text-sm text-foreground">
                                {formatAuditDetails(entry.details) || '-'}
                              </p>
                            </div>
                            <div className="rounded-md border bg-background p-3">
                              <p className="text-xs font-semibold uppercase text-muted-foreground">
                                {t('audit.auditLogViewer.expanded.session')}
                              </p>
                              <p className="mt-2 text-sm text-foreground">{entry.sessionId}</p>
                              <p className="mt-1 text-xs text-muted-foreground">{entry.userAgent}</p>
                            </div>
                            <div className="rounded-md border bg-background p-3">
                              <p className="text-xs font-semibold uppercase text-muted-foreground">
                                {t('audit.auditLogViewer.expanded.changes')}
                              </p>
                              {/* #9672: only an update with a recorded before-state has a field count to report. */}
                              {Object.keys(entry.changes?.before || {}).length > 0 && (
                                <p className="mt-2 text-sm text-foreground">
                                  {t('audit.auditLogViewer.expanded.fieldsUpdated', {
                                    count: Object.keys(entry.changes?.after || {}).length,
                                  })}
                                </p>
                              )}
                              <button
                                type="button"
                                onClick={() => selectEntry(entry)}
                                className="mt-2 text-xs font-semibold text-primary hover:underline"
                              >
                                {t('audit.auditLogViewer.expanded.reviewFullSnapshot')}
                              </button>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      {entries.length > 0 && shown && (
        <ListShownFooter
          testIdPrefix="audit"
          list={{
            rows: entries,
            total: totalCount,
            hasMore: shown.hasMore,
            loading: isLoading,
            loadingMore,
            moreError,
            loadMore: () => void loadMore(),
          }}
        />
      )}
      </div>
      )}

      {selectedEntry && (
        <AuditLogDetail
          entry={selectedEntry}
          isOpen={Boolean(selectedEntry)}
          timezone={timezone}
          onClose={() => selectEntry(null)}
          onOpenEntry={(id) => void openLinkedEntry(id)}
        />
      )}
    </div>
  );
}
