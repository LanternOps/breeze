import { useState, useEffect, useCallback, useRef } from 'react';
import {
  FileText,
  Calendar,
  Download,
  Play,
  Pencil,
  Trash2,
  Plus,
  Clock,
  CheckCircle,
  XCircle,
  Loader2,
  LayoutTemplate,
  Mail,
  Layers
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { runAction, ActionError } from '@/lib/runAction';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { PageHeader } from '../shared/PageHeader';
import { useJwtClaims } from '@/lib/authScope';
import { CoversCell } from './CoversCell';
import { ListCutNote } from './ListCutNote';
import { isCut, mergePage, NO_ROWS, type PagedRows } from './pagedRows';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { readBody } from '../shared/states/useRead';
import { DeliveryStatusChip, type ReportDeliveryStatus } from './DeliveryStatusChip';
import { useHashState } from '@/lib/useHashState';
import { fetchSeriesList } from './series/seriesApi';
import { ReportsFilterChips } from './series/ReportsFilterChips';
import { SeriesListRow } from './series/SeriesListRow';
import CombineBanner from './series/CombineBanner';
import {
  buildListEntries,
  DEFAULT_REPORTS_LIST_VIEW,
  filterListEntries,
  formatReportsListHash,
  parseReportRunHash,
  parseReportsListHash,
  type ReportRunLink,
  type ReportsListView,
} from './series/listModel';
import type { SeriesDetail } from './series/types';
import { exportReport, downloadBlob, getBrowserTimezone, type PostureSummary, type ReportDeviceGroups } from './reportExport';
import { serverBrandingFrom } from './serverBranding';
import { formatDateTime } from '@/lib/dateTimeFormat';
import {
  nextOccurrence,
  formatNextOccurrence,
  type ScheduleCadence,
  type ScheduleConfig,
  type ExecutiveSummary,
  type OrgNarrativeReportSummary,
  type FleetDesignReportSummary,
  type EndpointManagementSummary,
  type VulnerabilityManagementSummary,
  type IdentityAccessSummary,
  type TicketSlaPerformanceSummary,
  type TicketSlaSummary,
  type TechnicianTimeSummary,
  type AiUsageByClientSummary,
  type ArAgingSummary,
  type MrrRenewalsSummary,
  type QuoteWinRateSummary,
  type ClientProfitabilitySummary,
  REPORT_NOTE_HEADER,
  REPORT_NOTE_PDF_TOO_LARGE,
  type ReportType as SharedReportType
} from '@breeze/shared';
import { useTranslation } from 'react-i18next';
import { replaceUrl } from '../../lib/replaceUrl';

const UNREAD: LoadError = { kind: 'error', retryable: true };

// Derived from the canonical tuple in `@breeze/shared`
// (`packages/shared/src/reportTypes.ts`) rather than hand-listed. The
// per-type comments that used to live here were about LABELS
// (`getReportTypeLabel` does a dynamic i18n lookup), not about the values, so
// nothing is lost — W03 adds the three business-report labels to the locale
// files.
export type ReportType = SharedReportType;

/**
 * Report types the API owns end to end: the AI schedule creates the definition,
 * fires the run, and stores the snapshot, so every mutating route
 * (create/update/delete/generate/reauthorize) answers
 * `409 { error: 'system_managed_report' }`. Offering Generate/Edit/Delete on
 * such a row could only ever produce that 409, so the list shows a single read
 * action instead. Mirrors `isSystemManagedReportDefinition` in
 * `apps/api/src/routes/reports/helpers.ts` — keep the two in sync.
 */
const SYSTEM_MANAGED_REPORT_TYPES = new Set<ReportType>(['ai_org_narrative', 'ai_fleet_design']);

export function isSystemManagedReportType(type: ReportType): boolean {
  return SYSTEM_MANAGED_REPORT_TYPES.has(type);
}

export type ReportSchedule = 'one_time' | 'daily' | 'weekly' | 'monthly';

export type ReportFormat = 'csv' | 'pdf' | 'excel';

export type Report = {
  id: string;
  name: string;
  type: ReportType;
  schedule: ReportSchedule;
  format: ReportFormat;
  config: Record<string, unknown>;
  /** Owner. A partner-owned report (#3198: covers all of the partner's
   *  organizations) has `orgId: null` and `partnerId` set; an org-owned one has
   *  `orgId` set. Ownership is immutable after create. */
  orgId: string | null;
  partnerId: string | null;
    /** W02: set on a series child (an org-owned row a multi-org report manages). */
    seriesId?: string | null;
    seriesName?: string | null;
    archivedAt?: string | null;
    /** Multi-org series W01: the owning org's name (GET /reports joins it); null for a partner-owned report. */
  orgName?: string | null;
  /** Multi-org series W01: the latest SCHEDULED run's delivery outcome (manual runs excluded). */
  lastDeliveryStatus?: ReportDeliveryStatus | null;
  /** The zone the schedule runs in; null when this user cannot read it. */
  scheduleTimezone?: string | null;
  portalSelfService: boolean;
  lastGeneratedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ReportRun = {
  id: string;
  reportId: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  startedAt: string | null;
  completedAt: string | null;
  outputUrl: string | null;
  errorMessage: string | null;
  createdAt: string;
  reportName?: string;
  reportType?: ReportType;
  seriesId?: string | null;
  seriesName?: string | null;
  /** Multi-org series W01 (GET /reports/runs): the owning org; null for a partner-owned report's run. */
  orgId?: string | null;
  orgName?: string | null;
  deliveryStatus?: ReportDeliveryStatus | null;
  /** Customer recipients the run resolved (non-series: contacts + typed addresses). Not rendered in W01. */
  recipientCount?: number | null;
};

type ReportsListProps = {
  onEdit?: (report: Report) => void;
  onGenerate?: (report: Report) => void;
  onDelete?: (report: Report) => void;
  timezone?: string;
};

/** Extract the filename from a Content-Disposition header, if present. */
function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const match = /filename="?([^";]+)"?/.exec(header);
  return match?.[1] ?? null;
}

function scheduleConfigOf(config: Record<string, unknown> | undefined): ScheduleConfig {
  const raw = config?.schedule;
  return raw && typeof raw === 'object' ? (raw as ScheduleConfig) : {};
}

// GET /reports caps `limit` at 100 (apps/api/src/utils/pagination.ts). The
// page cap bounds the partner-owned merge at 2,000 partner-owned reports;
// past it the page says the list is incomplete.
const PARTNER_WIDE_PAGE_LIMIT = 100;
const PARTNER_WIDE_PAGE_CAP = 20;

type PartnerWideFetch = { rows: Report[]; complete: boolean };

function recipientCountOf(config: Record<string, unknown> | undefined): number {
  const raw = config?.emailRecipients;
  return Array.isArray(raw) ? raw.filter((r) => typeof r === 'string' && r.trim() !== '').length : 0;
}

export default function ReportsList({ onEdit, onGenerate, onDelete, timezone }: ReportsListProps) {
  const { t } = useTranslation('reports');
  const effectiveTimezone = timezone || getBrowserTimezone();
  // The rows of `GET /reports`, page by page, and the partner-wide rows merged
  // into them (which carry no part of the server's total for the first).
  const [own, setOwn] = useState<PagedRows<Report>>(NO_ROWS);
  const [partnerWide, setPartnerWide] = useState<Report[]>([]);
  const [runs, setRuns] = useState<PagedRows<ReportRun>>(NO_ROWS);
  const [runsState, setRunsState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [runsError, setRunsError] = useState<LoadError>(UNREAD);
  const [loadingMore, setLoadingMore] = useState<'reports' | 'runs' | null>(null);
  const ownPages = useRef(1);
  const runPages = useRef(1);
  const [loading, setLoading] = useState(true);
  /** Why the reports could not be read; `error` is of an action on one of them. */
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [error, setError] = useState<string>();
  const [generatingIds, setGeneratingIds] = useState<Set<string>>(new Set());
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'reports' | 'runs'>('reports');
  const { currentOrgId } = useOrgStore();
  const jwtClaims = useJwtClaims();
  // Absent = a session persisted before the field existed; treated as capable
  // like every other partner-wide surface (the server gates regardless).
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  // `GET /reports` carries the ambient `?orgId=` of the focused org (kept on
  // purpose: dropping it would list every org's reports under one org), and
  // the API lists partner-owned reports only without it. A partner-owned
  // report covers the focused org too, so for a partner-scope user with an org
  // focused the partner-owned reports are fetched as well
  // (`?ownerScope=partner`, a server-side filter) and merged in. This is also
  // the only way a single-org partner (who never gets an All organizations
  // option) sees them. Only users who may administer partner-wide state can
  // see partner-owned rows at all (the server answers an empty list to anyone
  // else), so nobody else fetches. Fails closed while the token is unresolved.
  const mergePartnerWide =
    jwtClaims.status === 'resolved' &&
    jwtClaims.claims.scope === 'partner' &&
    canManagePartnerWide &&
    !!currentOrgId;
  // Multi-org series (W03). Same fail-closed gate as mergePartnerWide: only a
  // partner-scope user who may administer partner-wide state sees series. On
  // the All-organizations view the list groups children under their series; with
  // one org focused, children are ordinary rows with a Multi-org badge.
  const seriesGate =
    jwtClaims.status === 'resolved' && jwtClaims.claims.scope === 'partner' && canManagePartnerWide;
  // Series W04: Combine spans every org of the partner, so it is offered only
  // under All organizations, and only to users who may administer
  // partner-wide state (the server gates regardless).
  const showCombineBanner =
    jwtClaims.status === 'resolved' &&
    jwtClaims.claims.scope === 'partner' &&
    canManagePartnerWide &&
    !currentOrgId;
  // A session that passes the client gate but may not read series (403) falls
  // back to the ungrouped list, so no per-org copy disappears (W03 final review).
  const [seriesForbidden, setSeriesForbidden] = useState(false);
  const grouped = seriesGate && !currentOrgId && !seriesForbidden;
  const [seriesDetails, setSeriesDetails] = useState<SeriesDetail[]>([]);
  const [seriesLoadFailed, setSeriesLoadFailed] = useState(false);
  const [view, setView] = useHashState<ReportsListView>(DEFAULT_REPORTS_LIST_VIEW, parseReportsListHash);
  // A link to one run (from an agent run's record): Recent runs, narrowed to that report.
  const [openedRun, setOpenedRun] = useHashState<ReportRunLink | null>(null, parseReportRunHash);
  const openedReportId = openedRun?.reportId;
  useEffect(() => {
    if (openedReportId) setActiveTab('runs');
  }, [openedReportId]);
  const showAllRuns = useCallback(() => {
    setOpenedRun(null);
    replaceUrl(`${window.location.pathname}${window.location.search}`);
  }, [setOpenedRun]);
  const updateView = useCallback((next: ReportsListView) => {
    setOpenedRun(null);
    setView(next);
    const hash = formatReportsListHash(next);
    if (hash) window.location.hash = hash;
    else replaceUrl(`${window.location.pathname}${window.location.search}`);
  }, [setOpenedRun, setView]);
  const [partnerWideIncomplete, setPartnerWideIncomplete] = useState(false);

  const fetchPartnerWideReports = useCallback(async (): Promise<PartnerWideFetch> => {
    // Paginated (updatedAt desc), so page through it. Rows can shift between
    // pages while paging, so dedupe by id. A page without `pagination.total`
    // keeps paging while pages come back full.
    const byId = new Map<string, Report>();
    try {
      for (let page = 1; page <= PARTNER_WIDE_PAGE_CAP; page++) {
        const response = await fetchWithAuth(
          `/reports?ownerScope=partner&limit=${PARTNER_WIDE_PAGE_LIMIT}&page=${page}`,
          { skipOrgIdInjection: true },
        );
        if (!response.ok) {
          console.warn('Failed to fetch partner-wide reports:', response.status);
          return { rows: [...byId.values()], complete: false };
        }
        const data = await response.json();
        const pageRows: Report[] = Array.isArray(data?.data) ? data.data : [];
        // The server filters to partner-owned rows; re-check so an org-owned
        // row can never be merged into another org's view.
        for (const row of pageRows) {
          if (row.partnerId && !row.orgId && !byId.has(row.id)) byId.set(row.id, row);
        }
        const total = typeof data?.pagination?.total === 'number' ? data.pagination.total : undefined;
        if (pageRows.length < PARTNER_WIDE_PAGE_LIMIT) return { rows: [...byId.values()], complete: true };
        if (total !== undefined && page * PARTNER_WIDE_PAGE_LIMIT >= total) {
          return { rows: [...byId.values()], complete: true };
        }
      }
      console.warn('Partner-wide reports listing hit the page cap; later rows are not shown:', {
        pages: PARTNER_WIDE_PAGE_CAP,
        fetched: byId.size,
      });
      return { rows: [...byId.values()], complete: false };
    } catch (err) {
      // The org's own list still renders; partner-wide rows are an addition.
      console.warn('Failed to fetch partner-wide reports:', err);
      return { rows: [...byId.values()], complete: false };
    }
  }, []);

  // Each list fetch takes a sequence number; only the newest may write state,
  // so an older (e.g. pre-merge) response landing late cannot clobber it.
  const fetchSeq = useRef(0);
  // Grouped: children are represented by their series row, so they must
  // not consume the (50-row) first page.
  const readOwnPage = useCallback(async (page: number, before: Report[]): Promise<PagedRows<Report>> => {
    const query = [grouped && 'series=exclude', page > 1 && `page=${page}`].filter(Boolean).join('&');
    const response = await fetchWithAuth(query ? `/reports?${query}` : '/reports');
    return mergePage(before, await readBody<unknown>(response));
  }, [grouped]);

  // As many pages as were on screen, so a refresh never takes rows away.
  const readOwnPages = useCallback(async (pages: number) => {
    let list = await readOwnPage(1, []);
    for (let page = 2; page <= pages && isCut(list); page++) list = await readOwnPage(page, list.rows);
    return list;
  }, [readOwnPage]);

  const fetchReports = useCallback(async () => {
    const seq = ++fetchSeq.current;
    const isCurrent = () => seq === fetchSeq.current;
    try {
      setLoading(true);
      setLoadError(null);
      setError(undefined);
      const [ownRows, partnerWideResult, seriesResult] = await Promise.all([
        readOwnPages(ownPages.current),
        mergePartnerWide
          ? fetchPartnerWideReports()
          : Promise.resolve<PartnerWideFetch>({ rows: [], complete: true }),
        grouped
          ? fetchSeriesList().then(
              (rows) => ({ rows: rows ?? [], failed: false, forbidden: rows === null }),
              (err: unknown) => {
                // The rest of the list still renders; the banner says what is missing.
                console.warn('Failed to fetch multi-org reports:', err);
                return { rows: [] as SeriesDetail[], failed: true, forbidden: false };
              },
            )
          : Promise.resolve({ rows: [] as SeriesDetail[], failed: false, forbidden: false }),
      ]);
      if (!isCurrent()) return;
      setOwn(ownRows);
      setPartnerWide(partnerWideResult.rows);
      setPartnerWideIncomplete(!partnerWideResult.complete);
      setSeriesDetails(seriesResult.rows);
      setSeriesLoadFailed(seriesResult.failed);
      // Refetches ungrouped: `grouped` flips, so fetchReports (and its effect) re-run.
      if (seriesResult.forbidden) setSeriesForbidden(true);
    } catch (err) {
      if (!isCurrent()) return;
      setLoadError(loadErrorFromThrown(err) ?? UNREAD);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [mergePartnerWide, fetchPartnerWideReports, readOwnPages, grouped]);

  const loadMoreReports = async () => {
    // A refresh that starts meanwhile wins; this page is then dropped.
    const seq = fetchSeq.current;
    setLoadingMore('reports');
    try {
      const pages = ownPages.current + 1;
      let next = await readOwnPage(pages, own.rows);
      // Rows moved between pages: nothing new came, though there is more.
      if (isCut(next) && next.rows.length === own.rows.length) next = await readOwnPages(pages);
      if (seq !== fetchSeq.current) return;
      ownPages.current = pages;
      setOwn(next);
      setLoadError(null);
    } catch (err) {
      if (seq === fetchSeq.current) setLoadError(loadErrorFromThrown(err) ?? UNREAD);
    } finally {
      setLoadingMore(null);
    }
  };

  // Cross-org on purpose: GET /reports/runs honors ?orgId= since #6771, and
  // ambient injection would narrow this panel to the switcher's org (and
  // drop partner-owned runs). Kept as the all-accessible-orgs listing; the
  // panel says so while an organization is selected.
  const readRunPages = useCallback(async (pages: number): Promise<PagedRows<ReportRun>> => {
    let list: PagedRows<ReportRun> = NO_ROWS;
    for (let page = 1; page <= pages && (page === 1 || isCut(list)); page++) {
      const response = await fetchWithAuth(`/reports/runs?limit=20${openedReportId ? `&reportId=${openedReportId}` : ''}${page > 1 ? `&page=${page}` : ''}`, { skipOrgIdInjection: true });
      list = mergePage(list.rows, await readBody<unknown>(response));
    }
    return list;
  }, [openedReportId]);

  const runsSeq = useRef(0);
  const shownRunPages = useRef(1);
  // Always from the first page: new runs come in at the top.
  const fetchRecentRuns = useCallback(async (pages = runPages.current) => {
    const seq = ++runsSeq.current;
    // Set before the read, so that a refresh taking its place asks for as many pages.
    runPages.current = pages;
    try {
      const next = await readRunPages(pages);
      if (seq !== runsSeq.current) return;
      shownRunPages.current = pages;
      setRuns(next);
      setRunsState('ready');
    } catch (err) {
      console.error('Failed to fetch recent runs:', err);
      if (seq !== runsSeq.current) return;
      runPages.current = shownRunPages.current;
      setRunsError(loadErrorFromThrown(err) ?? UNREAD);
      setRunsState('failed');
    }
  }, [readRunPages]);

  const loadMoreRuns = async () => {
    setLoadingMore('runs');
    await fetchRecentRuns(runPages.current + 1);
    setLoadingMore(null);
  };

  useEffect(() => {
    // Another organization, or another set of rows: from the first page again.
    ownPages.current = 1;
    fetchReports();
  }, [fetchReports]);

  // Separate effect: the runs list does not depend on the partner-wide merge
  // flag, so resolving the token must not refetch it.
  useEffect(() => {
    // Another set of runs: from the first page again.
    fetchRecentRuns(1);
  }, [fetchRecentRuns]);

  const handleGenerate = async (report: Report) => {
    setGeneratingIds(prev => new Set([...prev, report.id]));
    try {
      await runAction({
        request: () => fetchWithAuth(`/reports/${report.id}/generate`, {
          method: 'POST'
        }),
        errorFallback: t('reports.reportsList.errors.generateReport'),
        successMessage: t('reports.reportsList.success.generated', { name: report.name })
      });

      onGenerate?.(report);
      // The run completes synchronously server-side (lastGeneratedAt is
      // already updated), so the row must be refetched now, not just the
      // recent-runs list — otherwise it keeps reading "Never" until reload.
      fetchReports();
      // Refresh runs after a short delay
      setTimeout(fetchRecentRuns, 1500);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      // A refused report is stored as a failed run with its reason.
      void fetchRecentRuns();
      if (!(err instanceof ActionError)) {
        setError(err instanceof Error ? err.message : t('reports.reportsList.errors.generateReport'));
      }
    } finally {
      setGeneratingIds(prev => {
        const next = new Set(prev);
        next.delete(report.id);
        return next;
      });
    }
  };

  const handleDelete = async (report: Report) => {
    if (!confirm(t('reports.reportsList.confirmDelete', { name: report.name }))) {
      return;
    }

    setDeletingId(report.id);
    try {
      await runAction({
        request: () => fetchWithAuth(`/reports/${report.id}`, { method: 'DELETE' }),
        errorFallback: t('reports.reportsList.errors.deleteReport'),
        successMessage: t('reports.reportsList.success.deleted', { name: report.name })
      });

      onDelete?.(report);
      fetchReports();
    } catch (err) {
      if (err instanceof ActionError) return; // runAction said it, or the sign-in page follows
      setError(err instanceof Error ? err.message : t('reports.reportsList.errors.deleteReport'));
    } finally {
      setDeletingId(null);
    }
  };

  const getStatusIcon = (status: ReportRun['status']) => {
    switch (status) {
      case 'completed':
        return <CheckCircle className="h-4 w-4 text-success" />;
      case 'failed':
        return <XCircle className="h-4 w-4 text-destructive" />;
      case 'running':
        return <Loader2 className="h-4 w-4 text-primary animate-spin" />;
      default:
        return <Clock className="h-4 w-4 text-muted-foreground" />;
    }
  };

  const [downloadingRunId, setDownloadingRunId] = useState<string | null>(null);
  // The last download was saved as CSV because the run is too large for a PDF.
  const [pdfTooLarge, setPdfTooLarge] = useState(false);
  const [openingReportId, setOpeningReportId] = useState<string | null>(null);

  const getReportTypeLabel = (type: ReportType) => t(/* i18n-dynamic */ `reports.reportsList.reportTypes.${type}`);
  const getScheduleLabel = (schedule: ReportSchedule) => t(/* i18n-dynamic */ `reports.reportsList.schedules.${schedule}`);
  const getFormatLabel = (format: ReportFormat) => t(/* i18n-dynamic */ `reports.reportsList.formats.${format}`);
  const getStatusLabel = (status: ReportRun['status']) => t(/* i18n-dynamic */ `reports.reportsList.status.${status}`);

  const handleDownload = async (run: ReportRun) => {
    setDownloadingRunId(run.id);
    setPdfTooLarge(false);
    try {
      const res = await fetchWithAuth(`/reports/runs/${run.id}/download`);
      if (!res.ok) {
        let message = t('reports.reportsList.errors.downloadFailed');
        try {
          message = (await res.json())?.error ?? message;
        } catch {
          /* non-JSON error body */
        }
        throw new Error(message);
      }

      const contentType = res.headers.get('content-type') ?? '';
      if (contentType.includes('application/json')) {
        // PDF path: server returned the stored snapshot; render client-side.
        const payload = await res.json();
        const data = payload.data as {
          rows?: unknown[];
          summary?: unknown;
          previous?: { generatedAt?: string | null; summary?: unknown };
          deviceGroups?: ReportDeviceGroups;
        } | undefined;
        const rows = data?.rows ?? [];
        const saved = await exportReport(rows, {
          format: 'pdf',
          reportType: payload.type ?? run.reportType ?? 'report',
          timezone: effectiveTimezone,
          // #12048: branding the API resolved for the run's org; used only when
          // the partner branding is unreadable here (org-scoped staff).
          serverBranding: serverBrandingFrom(payload.branding),
          deviceGroups: data?.deviceGroups,
          // The posture / executive-summary covers and the AI org narrative
          // body consume this snapshot; ignored by other report types.
          summary: data?.summary as
            | PostureSummary
            | ExecutiveSummary
            | OrgNarrativeReportSummary
            | FleetDesignReportSummary
            // #5784 W03 — the endpoint-management cover consumes this snapshot
            // too. The cast does not filter at runtime, but leaving the type
            // out would let a later refactor drop the summary here and silently
            // degrade the staff PDF to the generic row table.
            | EndpointManagementSummary
            // #5784 W04: without this member the staff/browser path passes the
            // designed vulnerability summary as an unrelated type and the
            // compiler stops guarding buildReportPdf's arm for it.
            | VulnerabilityManagementSummary
            // #5784 W06 — same reasoning, for the identity access review cover.
            | IdentityAccessSummary
            // #3198 W03 — the three business report types (ticket SLA
            // attainment, technician time & billability, AR aging).
            | TicketSlaSummary
            | TechnicianTimeSummary
            | ArAgingSummary
            // #7608 W10 — AI usage by client.
            | AiUsageByClientSummary
            // #9828 — MRR & renewals.
            | MrrRenewalsSummary
            // #9828 — quote win rate.
            | QuoteWinRateSummary
            // #9828 — Client profitability.
            | ClientProfitabilitySummary
            // #11018 — SLA performance.
            | TicketSlaPerformanceSummary
            | undefined,
          // Drives the scorecard trend chip ("79, up from 74 last month")
          // when the stored run snapshot captured a prior baseline.
          previous: data?.previous,
        });
        setPdfTooLarge(saved === 'csv');
        return;
      }

      // CSV/Excel: save the returned file blob directly.
      const blob = await res.blob();
      const filename =
        parseContentDispositionFilename(res.headers.get('content-disposition')) ??
        `${run.reportType ?? 'report'}-report.csv`;
      downloadBlob(blob, filename);
      setPdfTooLarge(res.headers.get(REPORT_NOTE_HEADER) === REPORT_NOTE_PDF_TOO_LARGE);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('reports.reportsList.errors.downloadFailed'));
    } finally {
      setDownloadingRunId(null);
    }
  };

  /**
   * The only list action a system-managed report offers: resolve its newest
   * completed run and hand it to the shared download path, which renders the
   * stored snapshot client-side. `GET /reports/runs` orders newest-first, so
   * `limit=1` is the latest. Read-only, so no `runAction` wrapper — failures
   * surface through the same inline error banner the download path uses.
   */
  const handleOpenLatest = async (report: Report) => {
    setOpeningReportId(report.id);
    setPdfTooLarge(false);
    try {
      const res = await fetchWithAuth(
        `/reports/runs?reportId=${encodeURIComponent(report.id)}&status=completed&limit=1`,
        // The reportId pins the report; an ambient ?orgId= (#6771) must not
        // narrow the lookup away from it.
        { skipOrgIdInjection: true },
      );
      if (!res.ok) {
        throw new Error(t('reports.reportsList.errors.downloadFailed'));
      }
      const payload = await res.json();
      const latest = (payload.data ?? [])[0] as ReportRun | undefined;
      if (!latest) {
        throw new Error(t('reports.reportsList.errors.noCompletedRun'));
      }
      // handleDownload swallows its own failures into `error`; nothing to catch.
      await handleDownload({ ...latest, reportType: latest.reportType ?? report.type });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('reports.reportsList.errors.downloadFailed'));
    } finally {
      setOpeningReportId(null);
    }
  };

  const deliveryHint = (status: ReportDeliveryStatus | null | undefined): string | undefined => {
    switch (status) {
      case 'no_recipients': return t('reports.reportsList.delivery.noRecipientsHint');
      case 'partial': return t('reports.reportsList.delivery.partialHint');
      case 'failed': return t('reports.reportsList.delivery.failedHint');
      default: return undefined;
    }
  };

  const formatDate = (dateStr: string | null) => {
    if (!dateStr) return t('reports.reportsList.never');
    return formatDateTime(dateStr, { timeZone: effectiveTimezone });
  };

  const ownIds = new Set(own.rows.map((report) => report.id));
  const addedPartnerWide = partnerWide.filter((report) => !ownIds.has(report.id));
  const reports = [...own.rows, ...addedPartnerWide];
  const entries = buildListEntries(reports, seriesDetails, grouped);
  const visibleEntries = filterListEntries(entries, view.filter);
  // A hash naming a series that isn't listed (deleted, other partner) expands nothing.
  const expandedSeriesId = seriesDetails.some((d) => d.series.id === view.seriesId) ? view.seriesId : null;

  const renderReportRow = (report: Report) => (
                    <tr key={report.id} data-testid={`report-row-${report.id}`} className="hover:bg-muted/30">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <FileText className="h-4 w-4 text-muted-foreground" />
                          <span className="font-medium">{report.name}</span>
                          {report.portalSelfService && (
                            <span
                              data-testid={`report-portal-badge-${report.id}`}
                              className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"
                            >
                              {t('reports.reportsList.visibleInPortal')}
                            </span>
                          )}
                            {report.seriesId && (
                              seriesGate ? (
                                <a
                                  href={`/reports/series/${report.seriesId}`}
                                  title={t('reports.series.list.multiOrgBadgeTitle', { name: report.seriesName ?? '' })}
                                  className="shrink-0"
                                >
                                  <span data-testid={`report-series-badge-${report.id}`} className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                                    <Layers className="h-3 w-3" />
                                    {t('reports.series.list.multiOrgBadge')}
                                  </span>
                                </a>
                              ) : (
                                <span data-testid={`report-series-badge-${report.id}`} className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs font-medium">
                                  <Layers className="h-3 w-3" />
                                  {t('reports.series.list.multiOrgBadge')}
                                </span>
                              )
                            )}
                          </div>
                      </td>
                      <td className="px-4 py-3">
                        {/* Multi-org series W01 (spec §3.7): replaces the lone
                            partner-owned ScopeBadge — every row says what it covers. */}
                        <CoversCell
                          testId={`report-covers-${report.id}`}
                          orgId={report.orgId}
                          orgName={report.orgName}
                        />
                      </td>
                      <td className="px-4 py-3 text-sm">
                        {getReportTypeLabel(report.type)}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={cn(
                            'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium',
                            report.schedule === 'one_time'
                              ? 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300'
                              : 'bg-primary/10 text-primary'
                          )}
                        >
                          <Calendar className="h-3 w-3" />
                          {getScheduleLabel(report.schedule)}
                        </span>
                        {report.schedule !== 'one_time' && (
                          /* In the zone the worker fires in, by its name. System-managed rows are fired by the AI schedule, not by
                             this definition's cadence, so no occurrence is computed. */
                          <p className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                            <span>
                              {isSystemManagedReportType(report.type)
                                ? t('reports.reportsList.aiNarrative.managedBySchedule')
                                : report.scheduleTimezone
                                  ? t('reports.reportsList.nextOccurrence', {
                                      next: formatNextOccurrence(
                                        nextOccurrence(
                                          new Date(),
                                          report.schedule as ScheduleCadence,
                                          scheduleConfigOf(report.config),
                                          report.scheduleTimezone
                                        ),
                                        { weekday: report.schedule === 'weekly' }
                                      ),
                                      zone: report.scheduleTimezone
                                    })
                                  : t('reports.reportsList.nextZoneUnknown')}
                            </span>
                            {recipientCountOf(report.config) > 0 && (
                              <span className="inline-flex items-center gap-1" title={t('reports.reportsList.emailRecipients')}>
                                <Mail className="h-3 w-3" />
                                {recipientCountOf(report.config)}
                              </span>
                            )}
                          </p>
                        )}
                        <DeliveryStatusChip
                          testId={`report-delivery-${report.id}`}
                          status={report.lastDeliveryStatus}
                          title={deliveryHint(report.lastDeliveryStatus)}
                          className="mt-1"
                        />
                      </td>
                      <td className="px-4 py-3 text-sm">
                        {getFormatLabel(report.format)}
                      </td>
                      <td className="px-4 py-3 text-sm text-muted-foreground">
                        {formatDate(report.lastGeneratedAt)}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center justify-end gap-1">
                          {isSystemManagedReportType(report.type) || report.portalSelfService ? (
                            /* Generate/Edit/Delete all return 409 for these —
                               system-managed always, portal self-service
                               (#4562) while the customer portal exposes
                               reports — so the row offers reading the newest
                               run only. Read-only, not invisible: the MSP can
                               still open what the customer sees. A row that
                               was never generated has nothing to open. */
                            !report.lastGeneratedAt ? (
                              <span
                                data-testid={`report-open-latest-empty-${report.id}`}
                                className="px-3 text-xs text-muted-foreground"
                              >
                                {t('reports.reportsList.notGeneratedYet')}
                              </span>
                            ) : (
                            <button
                              type="button"
                              data-testid={`report-open-latest-${report.id}`}
                              onClick={() => handleOpenLatest(report)}
                              disabled={openingReportId === report.id}
                              className="flex h-8 items-center gap-1 rounded-md border px-3 text-sm hover:bg-muted disabled:opacity-50"
                            >
                              {openingReportId === report.id ? (
                                <Loader2 className="h-4 w-4 animate-spin" />
                              ) : (
                                <Download className="h-4 w-4" />
                              )}
                              {t('reports.reportsList.aiNarrative.openLatest')}
                            </button>
                            )
                          ) : (
                            <>
                              <button
                                type="button"
                                data-testid={`report-generate-${report.id}`}
                                onClick={() => handleGenerate(report)}
                                disabled={generatingIds.has(report.id)}
                                className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted disabled:opacity-50"
                                title={t('reports.reportsList.actions.generateNow')}
                              >
                                {generatingIds.has(report.id) ? (
                                  <Loader2 className="h-4 w-4 animate-spin" />
                                ) : (
                                  <Play className="h-4 w-4" />
                                )}
                              </button>
                              <button
                                type="button"
                                data-testid={`report-edit-${report.id}`}
                                onClick={() => onEdit?.(report)}
                                className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
                                title={t('reports.reportsList.actions.edit')}
                              >
                                <Pencil className="h-4 w-4" />
                              </button>
                              {!report.seriesId && (
                              <button
                                type="button"
                                data-testid={`report-delete-${report.id}`}
                                onClick={() => handleDelete(report)}
                                disabled={deletingId === report.id}
                                className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted text-destructive disabled:opacity-50"
                                title={t('reports.reportsList.actions.delete')}
                              >
                                {deletingId === report.id ? (
                                  <Loader2 className="h-4 w-4 animate-spin" />
                                ) : (
                                  <Trash2 className="h-4 w-4" />
                                )}
                              </button>
                              )}
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
  );

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent mx-auto" />
          <p className="mt-4 text-sm text-muted-foreground">{t('reports.reportsList.loading')}</p>
        </div>
      </div>
    );
  }

  const loadFailure = loadError && (
    <LoadErrorState
      error={loadError}
      title={t('reports.reportsList.errors.fetchReports')}
      onRetry={() => void fetchReports()}
      testId="reports-error"
    />
  );
  if (loadFailure && (reports.length === 0 || loadError?.kind === 'forbidden')) return loadFailure;

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('reports.reportsList.title')}
        description={t('reports.reportsList.description')}
        actions={
          <>
            <a
              href="/reports/templates"
              className="inline-flex h-10 items-center justify-center gap-2 rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted"
            >
              <LayoutTemplate className="h-4 w-4" />
              {t('reports.reportsList.templates')}
            </a>
            <a
              href="/reports/adhoc"
              className="inline-flex h-10 items-center justify-center gap-2 rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted"
            >
              <FileText className="h-4 w-4" />
              {t('reports.reportsList.adhocReport')}
            </a>
            <a
              href="/reports/new"
              className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              <Plus className="h-4 w-4" />
              {t('reports.reportsList.newReport')}
            </a>
          </>
        }
      />

      {loadFailure}

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {pdfTooLarge && (
        <div
          role="status"
          data-testid="report-download-note"
          className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm"
        >
          {t('reports.reportsList.notes.pdfTooLarge')}
        </div>
      )}

      {/* Tabs */}
      <div className="border-b">
        <div className="flex gap-4">
          <button
            type="button"
            data-testid="reports-tab-saved"
            onClick={() => setActiveTab('reports')}
            className={cn(
              'pb-3 text-sm font-medium transition-colors',
              activeTab === 'reports'
                ? 'border-b-2 border-primary text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            {t('reports.reportsList.tabs.savedReports')}
          </button>
          <button
            type="button"
            data-testid="reports-tab-runs"
            onClick={() => setActiveTab('runs')}
            className={cn(
              'pb-3 text-sm font-medium transition-colors',
              activeTab === 'runs'
                ? 'border-b-2 border-primary text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            {t('reports.reportsList.tabs.recentRuns')}
          </button>
        </div>
      </div>

      {activeTab === 'reports' && (
        <>
          {partnerWideIncomplete && (
            <p
              data-testid="reports-partner-wide-incomplete"
              role="status"
              className="rounded-md border border-warning/40 bg-warning/10 px-4 py-2 text-sm"
            >
              {t('reports.reportsList.partnerWideIncomplete')}
            </p>
          )}
          {showCombineBanner && <CombineBanner timezone={effectiveTimezone} onCombined={fetchReports} />}
            {seriesLoadFailed && (
              <p data-testid="reports-series-load-failed" role="status" className="rounded-md border border-warning/40 bg-warning/10 px-4 py-2 text-sm">
                {t('reports.series.list.loadFailed')}
              </p>
            )}
            {entries.length > 0 && (
              <ReportsFilterChips value={view.filter} onChange={(filter) => updateView({ ...view, filter })} />
            )}
            {entries.length === 0 ? (
            <div className="rounded-lg border border-dashed p-12 text-center">
              <FileText className="h-12 w-12 text-muted-foreground mx-auto mb-4" />
              <h3 className="text-lg font-medium">{t('reports.reportsList.emptyReportsTitle')}</h3>
              <p className="text-sm text-muted-foreground mt-1">
                {t('reports.reportsList.emptyReportsDescription')}
              </p>
              <a
                href="/reports/new"
                className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 mt-4"
              >
                <Plus className="h-4 w-4" />
                {t('reports.reportsList.createReport')}
              </a>
            </div>
          ) : (
            <div className="rounded-lg border bg-card shadow-xs overflow-hidden">
              <table className="w-full">
                <thead className="bg-muted/40">
                  <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <th className="px-4 py-3">
                      {t('reports.reportsList.table.name')}
                    </th>
                    <th className="px-4 py-3">
                      {t('reports.reportsList.table.covers')}
                    </th>
                    <th className="px-4 py-3">
                      {t('reports.reportsList.table.type')}
                    </th>
                    <th className="px-4 py-3">
                      {t('reports.reportsList.table.schedule')}
                    </th>
                    <th className="px-4 py-3">
                      {t('reports.reportsList.table.format')}
                    </th>
                    <th className="px-4 py-3">
                      {t('reports.reportsList.table.lastGenerated')}
                    </th>
                    <th className="px-4 py-3 text-right">
                      {t('reports.reportsList.table.actions')}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {visibleEntries.map((entry) =>
                    entry.kind === 'series' ? (
                      <SeriesListRow
                        key={`series-${entry.detail.series.id}`}
                        detail={entry.detail}
                        expanded={expandedSeriesId === entry.detail.series.id}
                        onToggle={() =>
                          updateView({ ...view, seriesId: expandedSeriesId === entry.detail.series.id ? null : entry.detail.series.id })
                        }
                        onChanged={fetchReports}
                        timezone={effectiveTimezone}
                      />
                    ) : (
                      renderReportRow(entry.report)
                    ),
                  )}
                  </tbody>
              </table>
              {visibleEntries.length === 0 && (
                <p data-testid="reports-filter-no-matches" className="p-6 text-center text-sm text-muted-foreground">
                  {t('reports.series.list.noMatches')}
                </p>
              )}
              {isCut(own) && (
                <ListCutNote
                  testId="reports-list-cut"
                  shown={own.rows.length}
                  total={own.total!}
                  loading={loadingMore === 'reports'}
                  onLoadMore={() => void loadMoreReports()}
                  note={view.filter === 'all' ? undefined : t('reports.reportsList.filterOnShown')}
                />
              )}
            </div>
          )}
        </>
      )}

      {activeTab === 'runs' && (
        <>
          {currentOrgId && jwtClaims.status === 'resolved' && jwtClaims.claims.scope !== 'organization' && (
            <p className="text-sm text-muted-foreground" data-testid="reports-runs-all-orgs">
              {t('reports.reportsList.runsAllOrganizations')}
            </p>
          )}
          {openedRun && (
            <p className="text-sm text-muted-foreground" data-testid="reports-runs-one-report">
              {t('reports.reportsList.oneReport.note')}{' '}
              {runsState === 'ready' && !runs.rows.some((run) => run.id === openedRun.runId) && `${t('reports.reportsList.oneReport.notShown')} `}
              <button
                type="button"
                data-testid="reports-runs-show-all"
                onClick={showAllRuns}
                className="font-medium text-foreground underline"
              >
                {t('reports.reportsList.oneReport.showAll')}
              </button>
            </p>
          )}
          {runsState === 'failed' && (
            <LoadErrorState
              testId="reports-runs-error"
              error={runsError}
              title={t('reports.reportsList.errors.fetchRuns')}
              onRetry={() => {
                if (runs.rows.length === 0) setRunsState('loading');
                void fetchRecentRuns();
              }}
            />
          )}
          {runsState === 'loading' ? (
            <LoadingState layout="rows" columns={7} testId="reports-runs-loading" />
          ) : runs.rows.length === 0 ? runsState === 'ready' && (
            <div className="rounded-lg border border-dashed p-12 text-center">
              <Clock className="h-12 w-12 text-muted-foreground mx-auto mb-4" />
              <h3 className="text-lg font-medium">{t('reports.reportsList.emptyRunsTitle')}</h3>
              <p className="text-sm text-muted-foreground mt-1">
                {t('reports.reportsList.emptyRunsDescription')}
              </p>
            </div>
          ) : (
            <div className="rounded-lg border bg-card shadow-xs overflow-hidden">
              <table className="w-full">
                <thead className="bg-muted/40">
                  <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <th className="px-4 py-3">
                      {t('reports.reportsList.runsTable.report')}
                    </th>
                    <th className="px-4 py-3">
                      {t('reports.reportsList.runsTable.organization')}
                    </th>
                    <th className="px-4 py-3">{t('reports.series.list.runsSeriesColumn')}</th>
                    <th className="px-4 py-3">
                      {t('reports.reportsList.runsTable.status')}
                    </th>
                    <th className="px-4 py-3">
                      {t('reports.reportsList.runsTable.started')}
                    </th>
                    <th className="px-4 py-3">
                      {t('reports.reportsList.runsTable.completed')}
                    </th>
                    <th className="px-4 py-3 text-right">
                      {t('reports.reportsList.runsTable.actions')}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {runs.rows.map(run => (
                    <tr
                      key={run.id}
                      data-testid={`report-run-row-${run.id}`}
                      aria-current={run.id === openedRun?.runId || undefined}
                      className={cn('hover:bg-muted/30', run.id === openedRun?.runId && 'bg-primary/5')}
                    >
                      <td className="px-4 py-3">
                        <div>
                          <span className="font-medium">{run.reportName || t('reports.reportsList.unknownReport')}</span>
                          {run.reportType && (
                            <p className="text-xs text-muted-foreground">
                              {getReportTypeLabel(run.reportType)}
                            </p>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <CoversCell
                          testId={`report-run-covers-${run.id}`}
                          orgId={run.orgId}
                          orgName={run.orgName}
                        />
                      </td>
                      <td data-testid={`report-run-series-${run.id}`} className="px-4 py-3 text-sm text-muted-foreground">
                        {run.seriesName ?? ''}
                      </td>
                        <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          {getStatusIcon(run.status)}
                          <span
                            data-testid={`report-run-status-${run.id}`}
                            data-status={run.status}
                            className={cn(
                              'text-sm capitalize',
                              run.status === 'completed' && 'text-success',
                              run.status === 'failed' && 'text-destructive',
                              run.status === 'running' && 'text-primary'
                            )}
                          >
                            {getStatusLabel(run.status)}
                          </span>
                        </div>
                        {run.errorMessage && (
                          <p className="text-xs text-destructive mt-1">{run.errorMessage}</p>
                        )}
                        <DeliveryStatusChip
                          testId={`report-run-delivery-${run.id}`}
                          status={run.deliveryStatus}
                          className="mt-1"
                        />
                      </td>
                      <td className="px-4 py-3 text-sm text-muted-foreground">
                        {formatDate(run.startedAt)}
                      </td>
                      <td className="px-4 py-3 text-sm text-muted-foreground">
                        {formatDate(run.completedAt)}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center justify-end">
                          {run.status === 'completed' && (
                            <button
                              type="button"
                              data-testid={`report-run-download-${run.id}`}
                              onClick={() => handleDownload(run)}
                              disabled={downloadingRunId === run.id}
                              className="flex h-8 items-center gap-1 rounded-md border px-3 text-sm hover:bg-muted disabled:opacity-50"
                            >
                              {downloadingRunId === run.id ? (
                                <Loader2 className="h-4 w-4 animate-spin" />
                              ) : (
                                <Download className="h-4 w-4" />
                              )}
                              {t('reports.reportsList.download')}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {isCut(runs) && (
                <ListCutNote
                  testId="reports-runs-cut"
                  shown={runs.rows.length}
                  total={runs.total!}
                  loading={loadingMore === 'runs'}
                  onLoadMore={() => void loadMoreRuns()}
                />
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
