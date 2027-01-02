import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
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
import { usePermissions } from '@/lib/permissions';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import AuditLogDetail, { AuditActorName, AuditResourceName, type AuditLogEntry } from './AuditLogDetail';
import AuditFilters from './AuditFilters';
import { AuditCorrectionMark, AuditCorrectsNote, useAuditCorrectionText } from './AuditCorrectionMark';
import { AuditOrganization } from './AuditOrganization';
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
import { parseCsv } from '@/lib/csvParse';
import { downloadBlob } from '@/lib/downloadBlob';
import { extractApiError } from '@/lib/apiError';
import { CHIP_TONE } from '../shared/chipTones';
import { showToast } from '../shared/Toast';
import { EmptyState } from '../shared/EmptyState';
import { PageHeader } from '../shared/PageHeader';
import { ListShownFooter } from '../billing/shared/ListShownFooter';
import { HistoryTable, type HistoryColumn } from '../shared/history/HistoryTable';
import { MissingValue } from '../shared/states/MissingValue';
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
import { ACTION_BADGE_CLASS } from './auditPresentation';
import { useLinkableUsers } from '../alerts/useLinkableUsers';
import { useOrgScope } from '@/hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';

/**
 * `/audit-logs` and `/audit-logs/search` send the same `user` and `resource`, each
 * with its id. The list has its `details` as JSON text, with `resourceType` and
 * `changes` beside them; the search has `details` as an object and neither of the
 * two. Normalize at the fetch boundary so the viewer has exactly one entry type.
 * An older server sends the `resource` of the list as its name alone.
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

const PAGE_SIZE = 25;
/** The lines of the log in an exported file, without its head and the note that says it was cut. */
function exportedLines(csv: string): number {
  const { rows } = parseCsv(csv);
  return rows.length - (rows.at(-1)?.[0]?.startsWith('INCOMPLETE:') ? 1 : 0);
}

/** The most reads of `PAGE_SIZE` lines an address can ask for at once. Load more goes on from there. */
const MAX_RESTORED_PAGES = 20;
/** The same for a text search: each of its reads searches and counts anew. */
const MAX_RESTORED_SEARCH_PAGES = 3;

/** The lines read so far, newest first. */
type Trail = {
  /** The organization they were asked for; undefined: all of them. */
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

export default function AuditLogViewer({ timezone, orgId: ownOrgId }: AuditLogViewerProps) {
  const { t } = useTranslation(['admin', 'common']);
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { permissions, can } = usePermissions();
  const exportReasonId = useId();
  /** Why Export Logs is off. Not said while the permissions are still being read. */
  const exportReason = permissions !== undefined && !can('audit', 'export')
    ? t('audit.auditLogViewer.exportNoPermission')
    : null;
  // With one organization in view the header, or the record around this tab, says whose the entries are.
  const showOrganization = useOrgScope().scope === 'all' && !ownOrgId;
  // Everything asked for and shown here belongs to this organization. In a fresh session the header
  // chooses one only after the first request has gone out.
  const chosenOrgId = useOrgStore((s) => s.currentOrgId);
  const orgId = ownOrgId ?? chosenOrgId ?? undefined;
  const formatAuditAction = useAuditActionFormatter();
  const formatResourceType = useAuditResourceTypeFormatter();
  const correctionText = useAuditCorrectionText();
  const [trail, setTrail] = useState<Trail | null>(null);
  // Lines of another organization are never shown, not even while they are replaced.
  const shown = trail?.orgId === orgId ? trail : null;
  const entries = shown?.entries ?? [];
  const totalCount = shown?.total ?? null;
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<{ orgId: string | undefined; entry: AuditLogEntry } | null>(null);
  const selectedEntry = selected && selected.orgId === orgId ? selected.entry : null;
  // The trail also names people who are not on Settings, Users: of another organization, or removed since.
  const linkableUsers = useLinkableUsers(
    (selectedEntry ? [...entries, selectedEntry] : entries).map(({ user }) => (user.role === 'user' ? user.id : null)),
  );
  // Counts what the detail view was asked to show, so a late answer cannot replace a newer choice.
  const latestSelection = useRef(0);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  /** Further lines could not be read; the ones shown stay. */
  const [moreError, setMoreError] = useState(false);
  /** What a screen reader hears of the export: that it is made, then its number of lines. The toast says why one failed. */
  const [exported, setExported] = useState<'running' | number | null>(null);
  const exportRunning = useRef(false);
  const [showFilters, setShowFilters] = useState(false);
  // Null until the hash is read: nothing is asked for before that.
  const [pageHash, setPageHash] = useHashState<string | null>(null, (hash) => hash);
  const keyPrefix = ownOrgId ? 'activity.' : '';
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
    setSelected(entry && { orgId, entry });
  };
  // Another organization: the details that were open do not come back, nor does an entry that is still being read.
  useEffect(() => () => {
    latestSelection.current += 1;
    setSelected(null);
  }, [orgId]);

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

  const actor = ({ user }: AuditLogEntry) => user.name || user.email ? (
    <div>
      {user.name && (
        <p className="font-medium text-foreground">
          <AuditActorName user={user} linkableUsers={linkableUsers} />
        </p>
      )}
      {user.email && <p className="text-xs text-muted-foreground">{user.email}</p>}
    </div>
  ) : <MissingValue reason="notReported" />;

  const detailButton = (entry: AuditLogEntry, className: string) => (
    <button
      type="button"
      onClick={() => selectEntry(entry)}
      className={cn('inline-flex items-center gap-1 font-semibold text-primary hover:underline', className)}
    >
      <Eye className="h-3.5 w-3.5" />
      {t('audit.auditLogViewer.viewDetails')}
    </button>
  );

  const cardActions = (entry: AuditLogEntry) => (
    <>
      <button
        type="button"
        onClick={() => toggleExpanded(entry.id)}
        aria-expanded={expandedRows.has(entry.id)}
        data-testid="audit-card-toggle"
        className="inline-flex items-center gap-1 px-2 text-sm font-medium text-muted-foreground hover:text-foreground"
      >
        <ChevronDown className={cn('h-4 w-4 transition-transform', expandedRows.has(entry.id) && 'rotate-180')} />
        {t('audit.auditLogViewer.expanded.fullDetails')}
      </button>
      {detailButton(entry, 'px-2 text-sm')}
    </>
  );

  const expandedLines = (entry: AuditLogEntry) => expandedRows.has(entry.id) ? (
    <div className="grid gap-4 py-2 wrap-anywhere lg:grid-cols-3">
      <div className="rounded-md border bg-background p-3">
        <p className="text-xs font-semibold uppercase text-muted-foreground">
          {t('audit.auditLogViewer.expanded.fullDetails')}
        </p>
        <p className="mt-2 text-sm text-foreground">
          {formatAuditDetails(entry.details) || <MissingValue reason="notReported" />}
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
  ) : null;

  const handleExportLogs = async () => {
    // The export accepts the same filters as the list (date range, user,
    // action, resource, search) so the file matches what is on screen.
    if (exportRunning.current) return;
    exportRunning.current = true;
    setExported('running');
    let lines: number | null = null;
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

      const file = await response.blob();
      const count = exportedLines(await file.text());
      downloadBlob(file, `audit-logs-${new Date().toISOString().split('T')[0]}.csv`);
      lines = count;
    } catch {
      showToast({ type: 'error', message: stableT('audit.auditLogViewer.errors.export') });
    } finally {
      exportRunning.current = false;
      setExported(lines);
    }
  };

  // Without a count it is not known yet whether the export is cut. Who may not export is told that instead.
  const exportNote = isLoading || exportReason ? null : totalCount !== null && totalCount > AUDIT_EXPORT_MAX_ROWS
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
          className={cn('inline-flex h-10 items-center gap-1.5 rounded-md border px-3 text-sm font-medium hover:bg-destructive/20', CHIP_TONE.danger)}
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

  const missing = <MissingValue reason="notReported" />;
  const columns: HistoryColumn<AuditLogEntry>[] = [
    {
      id: 'timestamp',
      label: t('audit.auditLogViewer.columns.timestamp'),
      // Newest first is the order of the whole trail. The page holds the start of it,
      // so an order by another column would sort that part only and is not offered.
      sortDisabledReason: t('audit.auditLogViewer.newestFirst'),
      fixedOrder: 'desc',
      card: 'subtitle',
      cell: (entry) => (
        <div className="flex items-center gap-2 py-2">
          <button
            type="button"
            data-testid="audit-row-toggle"
            onClick={() => toggleExpanded(entry.id)}
            aria-label={t('audit.auditLogViewer.expanded.fullDetails')}
            aria-expanded={expandedRows.has(entry.id)}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border text-muted-foreground hover:text-foreground"
          >
            <ChevronDown className={cn('h-4 w-4 transition-transform', expandedRows.has(entry.id) ? 'rotate-180' : 'rotate-0')} />
          </button>
          <div>
            <p className="font-medium text-foreground" data-print="one-line">{formatDateTime(entry.timestamp, { timeZone: timezone })}</p>
            <p className="text-xs text-muted-foreground">{formatResourceType(entry.resourceType)}</p>
            {/* In the first column: further right it is outside the frame on a laptop. */}
            {detailButton(entry, 'whitespace-nowrap text-xs')}
          </div>
        </div>
      ),
      cardCell: (entry) => [formatDateTime(entry.timestamp, { timeZone: timezone }), formatResourceType(entry.resourceType)].filter(Boolean).join(' · '),
    },
    ...(showOrganization ? [{
      id: 'organization',
      label: t('common:labels.organization'),
      cell: (entry: AuditLogEntry) => <div className="max-w-32 2xl:max-w-48"><AuditOrganization orgId={entry.orgId} scope={entry.scope} /></div>,
      cardCell: (entry: AuditLogEntry) => <AuditOrganization orgId={entry.orgId} scope={entry.scope} />,
    }] : []),
    {
      id: 'user',
      label: t('audit.auditLogViewer.columns.user'),
      cell: (entry) => (
        <div className="flex items-center gap-2">
          <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted">
            <User className="h-4 w-4 text-muted-foreground" />
          </span>
          {actor(entry)}
        </div>
      ),
      cardCell: actor,
    },
    {
      id: 'action',
      label: t('audit.auditLogViewer.columns.action'),
      card: 'title',
      cell: (entry) => (
        <>
          <span
            data-testid="audit-action-badge"
            className={cn(
              'inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium',
              ACTION_BADGE_CLASS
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
        </>
      ),
    },
    {
      id: 'result',
      label: t('audit.auditLogViewer.columns.result'),
      // The stored `failure` of a correcting entry is about the entry it corrects.
      cell: (entry) => entry.corrects
        ? <AuditCorrectsNote corrects={entry.corrects} className="sm:max-w-32" />
        : <AuditResultChip result={entry.result} />,
    },
    {
      id: 'resource',
      label: t('audit.auditLogViewer.columns.resource'),
      cell: (entry) => entry.resource ? (
        <div className="flex items-center gap-2">
          <Server className="h-4 w-4 shrink-0 text-muted-foreground" />
          <AuditResourceName entry={entry} />
        </div>
      ) : missing,
      cardCell: (entry) => entry.resource ? <AuditResourceName entry={entry} /> : missing,
    },
    {
      id: 'details',
      label: t('audit.auditLogViewer.columns.details'),
      cell: (entry) => <p className="max-w-[260px] truncate text-muted-foreground">{formatAuditDetails(entry.details) || missing}</p>,
      // Cut after a few lines: both buttons of the card show all of it.
      cardCell: (entry) => <p className="line-clamp-3 text-muted-foreground">{formatAuditDetails(entry.details) || missing}</p>,
    },
    {
      id: 'ipAddress',
      label: t('audit.auditLogViewer.columns.ipAddress'),
      cell: (entry) => entry.ipAddress?.trim() ? (
        <span className="flex items-center gap-2 text-muted-foreground">
          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-muted">
            <Globe className="h-3.5 w-3.5 text-muted-foreground" />
          </span>
          {entry.ipAddress}
        </span>
      ) : missing,
      cardCell: (entry) => entry.ipAddress?.trim() ? <span className="text-muted-foreground">{entry.ipAddress}</span> : missing,
    },
  ];

  const timedOut = error?.kind === 'timeout';
  const offerSevenDays = timedOut && lastSevenDaysIsShorter(activeFilters);

  const actions = (
    <>
      {filterButtons}
      {!error && (
        <div className="flex flex-col gap-1">
          <button
            type="button"
            onClick={exportReason ? undefined : handleExportLogs}
            // Not `disabled`: the reason must be found with the keyboard too.
            aria-disabled={exportReason || exported === 'running' ? true : undefined}
            aria-busy={exported === 'running' || undefined}
            aria-describedby={exportReason ? exportReasonId : undefined}
            title={exportReason ?? undefined}
            className="inline-flex h-10 items-center gap-2 self-start rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:opacity-50"
          >
            <List className="h-4 w-4" />
            {t('audit.auditLogViewer.exportLogs')}
          </button>
          {exportReason && <p id={exportReasonId} className="max-w-60 text-xs text-muted-foreground">{exportReason}</p>}
        </div>
      )}
    </>
  );

  return (
    <div className="space-y-6">
      {ownOrgId ? (
        <div className="flex flex-wrap items-center justify-end gap-2">{actions}</div>
      ) : (
        <PageHeader
          title={t('audit.auditLogViewer.title')}
          description={t('audit.auditLogViewer.description')}
          actions={actions}
        />
      )}

      <p role="status" className="sr-only" data-testid="audit-export-status">
        {exported === 'running'
          ? t('audit.auditLogViewer.exportRunning')
          : exported !== null && t('audit.auditLogViewer.exportDone', { count: exported, formatted: formatNumber(exported) })}
      </p>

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
      <HistoryTable
        label={t('audit.auditLogViewer.title')}
        columns={columns}
        rows={entries}
        getRowId={(entry) => entry.id}
        total={totalCount}
        renderCardActions={cardActions}
        renderDetail={expandedLines}
        empty={!shown || isLoading ? (
          <div className="px-4 py-16 text-center text-sm text-muted-foreground" role="status" data-testid="audit-loading">
            <Loader2 className="mx-auto mb-2 h-6 w-6 animate-spin" aria-hidden="true" />
            {t('common:states.loading')}
          </div>
        ) : hasActiveFilters(activeFilters) ? (
          <NoMatchState
            object={t('audit.auditLogViewer.object')}
            onClearFilters={handleClearFilters}
            variant="plain"
            testId="audit-no-match"
          />
        ) : (
          <EmptyState title={t('audit.auditLogViewer.empty')} variant="plain" testId="audit-empty" />
        )}
        className={cn('transition-opacity max-sm:p-3', isLoading && shown && 'opacity-60')}
        testId="audit"
      />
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
          linkableUsers={linkableUsers}
          isOpen={Boolean(selectedEntry)}
          timezone={timezone}
          onClose={() => selectEntry(null)}
          onOpenEntry={(id) => void openLinkedEntry(id)}
        />
      )}
    </div>
  );
}
