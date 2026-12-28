import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChevronDown,
  Eye,
  Filter,
  Globe,
  List,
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
import { AuditCorrectionMark, useAuditCorrectionText } from './AuditCorrectionMark';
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
  type ActiveFilters,
  type AuditView
} from './auditFilterParams';
import { navigateTo } from '@/lib/navigation';
import { formatAuditDetails, useAuditActionFormatter } from '@/lib/auditFormat';
import { useAuditResourceTypeFormatter } from '@/lib/auditResourceType';
import { downloadBlob } from '@/lib/downloadBlob';
import { extractApiError } from '@/lib/apiError';
import { showToast } from '../shared/Toast';
import { EmptyState } from '../shared/EmptyState';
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

interface AuditLogViewerProps {
  timezone?: string;
  /**
   * The organization record's Activity tab (#5075 W02): when set, every
   * request pins THIS org via `orgIdOverride` rather than the OrgSwitcher's
   * ambient scope, so the tab always shows the record's own activity even
   * while the switcher points elsewhere. The hash of that page belongs to the
   * record, so the tab keeps its filters and page to itself.
   */
  orgId?: string;
}

export default function AuditLogViewer({ timezone, orgId }: AuditLogViewerProps) {
  const { t } = useTranslation('admin');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { can } = usePermissions();
  const formatAuditAction = useAuditActionFormatter();
  const formatResourceType = useAuditResourceTypeFormatter();
  const correctionText = useAuditCorrectionText();
  const [entries, setEntries] = useState<AuditLogEntry[]>([]);
  // Newest first is the order of the whole trail. The page holds one part of it,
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
  const [totalPages, setTotalPages] = useState(1);
  const [totalCount, setTotalCount] = useState(0);
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());
  const [selectedEntry, setSelectedEntry] = useState<AuditLogEntry | null>(null);
  // Counts what the detail view was asked to show, so a late answer cannot replace a newer choice.
  const latestSelection = useRef(0);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [showFilters, setShowFilters] = useState(false);
  // Null until the hash is read: nothing is asked for before that.
  const [pageHash, setPageHash] = useHashState<string | null>(null, (hash) => hash);
  const [tabHash, setTabHash] = useState('');
  const viewKey = orgId ? tabHash : pageHash;
  const { filters: hashFilters, page: currentPage } = useMemo(() => parseAuditHash(viewKey ?? ''), [viewKey]);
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

  const pageSize = 25;

  const showView = useCallback((next: AuditView, how: 'push' | 'replace' = 'push') => {
    // The same view asked for again is read again.
    setReload((n) => n + 1);
    if (orgId) {
      setTabHash(encodeAuditHash('', next));
      return;
    }
    const hash = encodeAuditHash(window.location.hash, next);
    if (how === 'replace') replaceUrl(`${window.location.pathname}${window.location.search}${hash}`);
    else window.location.hash = hash;
    setPageHash(window.location.hash.replace(/^#/, ''));
  }, [orgId, setPageHash]);
  const goToPage = (page: number) => showView({ filters: hashFilters, page });

  const fetchAuditLogs = useCallback(async ({ filters, page }: AuditView) => {
    const fetchId = ++latestFetch.current;
    const outdated = () => fetchId !== latestFetch.current;
    setIsLoading(true);
    setError(null);

    try {
      const params = new URLSearchParams();
      params.set('page', String(page));
      params.set('limit', String(pageSize));

      appendFilterParams(params, filters);

      // Fast-path: on page 1 with no filter but dates, skip the slow count(*).
      // Without dates too, the API uses its LATERAL fast-path. From page 2 onward we
      // pay the count once so pagination shows accurate totals.
      const useSkipCount = page === 1 && !hasFiltersBesidesDates(filters);
      if (useSkipCount) {
        params.set('skipCount', 'true');
      }

      const endpoint = params.has('q') ? '/audit-logs/search' : '/audit-logs';
      const response = await fetchWithAuth(`${endpoint}?${params.toString()}`, { orgIdOverride: orgId });

      if (response.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }

      if (!response.ok) {
        throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
      }

      const data = await response.json();
      if (outdated()) return;
      const rawEntries: unknown[] = data.entries || data.data || data.logs || [];
      setEntries(rawEntries.map(normalizeAuditEntry));
      if (data.pagination) {
        // When skipCount=true the API returns -1 sentinels; preserve them so
        // the UI can show "1 of ?" instead of a misleading "1 of 0".
        setTotalPages(data.pagination.totalPages ?? 1);
        setTotalCount(data.pagination.total ?? 0);
        // Page 1 is not counted, so a full one may turn out to be the last.
        const lastPage = data.pagination.totalPages ?? 1;
        if (rawEntries.length === 0 && lastPage >= 1 && page > lastPage) showView({ filters, page: lastPage }, 'replace');
      }
    } catch (err) {
      if (outdated()) return;
      // Never no error at all: the page would then call the trail empty.
      setError(loadErrorFromThrown(err) ?? { kind: 'error', retryable: true });
    } finally {
      if (!outdated()) setIsLoading(false);
    }
  }, [orgId, showView]);

  useEffect(() => {
    if (viewKey !== null) void fetchAuditLogs({ filters: hashFilters, page: currentPage });
  }, [fetchAuditLogs, viewKey, hashFilters, currentPage, reload]);

  const handleApplyFilters = (filters: ActiveFilters) => {
    setPickedUser(filters.userId && filters.userEmail ? { id: filters.userId, email: filters.userEmail } : null);
    showView({ filters, page: 1 });
    setShowFilters(false);
  };

  const handleClearFilters = () => {
    showView({ filters: null, page: 1 });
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

  // -1 = the list skipped the count, so whether the export is cut is not known yet.
  const exportNote = totalCount > AUDIT_EXPORT_MAX_ROWS
    ? t('audit.auditLogViewer.exportCut', {
        limit: formatNumber(AUDIT_EXPORT_MAX_ROWS),
        total: formatNumber(totalCount),
      })
    : totalCount === -1 && entries.length >= pageSize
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
      initialFilters={activeFilters}
      onApply={handleApplyFilters}
      onClear={handleClearFilters}
    />
  );

  if (isLoading) {
    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">{t('audit.auditLogViewer.title')}</h1>
            <p className="text-muted-foreground">
              {t('audit.auditLogViewer.description')}
            </p>
          </div>
        </div>
        <div className="overflow-hidden rounded-lg border bg-card">
          <div className="flex h-48 items-center justify-center">
            <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    const timedOut = error.kind === 'timeout';
    const offerSevenDays = timedOut && lastSevenDaysIsShorter(activeFilters);
    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">{t('audit.auditLogViewer.title')}</h1>
            <p className="text-muted-foreground">
              {t('audit.auditLogViewer.description')}
            </p>
          </div>
          <div className="flex items-center gap-2">{filterButtons}</div>
        </div>
        {filterPanel}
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
          onRetry={error.retryable ? () => void fetchAuditLogs({ filters: hashFilters, page: currentPage }) : undefined}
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
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('audit.auditLogViewer.title')}</h1>
          <p className="text-muted-foreground">
            {t('audit.auditLogViewer.description')}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {filterButtons}
          <button
            type="button"
            onClick={handleExportLogs}
            className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <List className="h-4 w-4" />
            {t('audit.auditLogViewer.exportLogs')}
          </button>
        </div>
      </div>

      {exportNote && (
        <p className="text-sm text-muted-foreground" data-testid="audit-export-note">{exportNote}</p>
      )}

      {filterPanel}

      <div className="overflow-x-auto rounded-lg border bg-card">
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
            {entries.length === 0 ? (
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
                        <AuditResultChip result={entry.result} />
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

      {(totalCount > 0 || (totalCount === -1 && (entries.length > 0 || currentPage > 1))) && (
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="text-sm text-muted-foreground">
            {totalCount === -1 ? (
              <>
                {t('audit.auditLogViewer.pagination.showingRange', {
                  from: (currentPage - 1) * pageSize + 1,
                  to: (currentPage - 1) * pageSize + entries.length,
                })}
              </>
            ) : (
              <>
                {t('audit.auditLogViewer.pagination.showingOf', {
                  from: (currentPage - 1) * pageSize + 1,
                  to: Math.min(currentPage * pageSize, totalCount),
                  total: totalCount,
                })}
              </>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => goToPage(Math.max(1, currentPage - 1))}
              disabled={currentPage === 1}
              className="h-9 rounded-md border px-3 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
            >
              {t('audit.auditLogViewer.pagination.previous')}
            </button>
            {totalPages > 0 &&
              Array.from({ length: Math.min(totalPages, 7) }, (_, index) => {
                let page: number;
                if (totalPages <= 7) {
                  page = index + 1;
                } else if (currentPage <= 4) {
                  page = index + 1;
                } else if (currentPage >= totalPages - 3) {
                  page = totalPages - 6 + index;
                } else {
                  page = currentPage - 3 + index;
                }
                return (
                  <button
                    key={page}
                    type="button"
                    onClick={() => goToPage(page)}
                    className={cn(
                      'h-9 w-9 rounded-md border text-sm font-medium',
                      currentPage === page
                        ? 'bg-primary text-primary-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    {page}
                  </button>
                );
              })}
            {totalCount === -1 && (
              <span className="px-2 text-sm font-medium text-muted-foreground">
                {t('audit.auditLogViewer.pagination.page', { page: currentPage })}
              </span>
            )}
            <button
              type="button"
              onClick={() => goToPage(currentPage + 1)}
              disabled={
                totalCount === -1
                  ? entries.length < pageSize
                  : currentPage >= totalPages
              }
              className="h-9 rounded-md border px-3 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
            >
              {t('audit.auditLogViewer.pagination.next')}
            </button>
          </div>
        </div>
      )}

      {selectedEntry && (
        <AuditLogDetail
          entry={selectedEntry}
          isOpen={Boolean(selectedEntry)}
          onClose={() => selectEntry(null)}
          onOpenEntry={(id) => void openLinkedEntry(id)}
        />
      )}
    </div>
  );
}
