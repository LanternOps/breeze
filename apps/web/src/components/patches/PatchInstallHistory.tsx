import { useEffect, useState } from 'react';
import {
  CheckCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Download,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  X,
  XCircle,
  AlertTriangle,
} from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useKnownTotal } from '../shared/list/useKnownTotal';
import { EmptyState, NoMatchState, ReadRegion, readBody, useRead } from '../shared/states';
import RestorePointInline from '../restorePoints/RestorePointInline';
import type { RestorePointBadgeOutcome } from '../restorePoints/RestorePointBadge';
import { PATCH_CHIP } from './patchChips';
import { PATCH_SKIP_REASONS } from './patchSkipReasons';

type PatchResult = {
  id?: string;
  installId?: string;
  name?: string;
  title?: string;
  kb?: string;
  status?: string;
  rebootRequired?: boolean;
  errorMessage?: string;
};

type HistoryResult = {
  installedCount?: number;
  failedCount?: number;
  scannedCount?: number;
  pendingCount?: number;
  rebootRequired?: boolean;
  // #4759 W08: the System Restore outcome the agent reported, stored verbatim on the command result.
  restorePoint?: RestorePointBadgeOutcome;
  results?: PatchResult[];
  errorMessage?: string;
  /** Why the server cancelled the operation before it was sent. */
  reason?: string;
};

type PatchHistoryEntry = {
  id: string;
  type: string;
  status: string;
  createdAt: string;
  completedAt?: string;
  result?: HistoryResult;
  createdBy?: string;
  createdByEmail?: string;
};

type PatchInstallHistoryProps = {
  deviceId: string;
};

const PAGE_SIZE = 15;
const POLL_INTERVAL_MS = 30000;

const typeConfig: Record<string, { labelKey: string; icon: typeof Download }> = {
  install_patches: { labelKey: 'patchInstallHistory.operationTypes.install', icon: Download },
  software_update: { labelKey: 'patchInstallHistory.operationTypes.install', icon: Download },
  install: { labelKey: 'patchInstallHistory.operationTypes.install', icon: Download },
  patch_scan: { labelKey: 'patchInstallHistory.operationTypes.scan', icon: Search },
  scan_patches: { labelKey: 'patchInstallHistory.operationTypes.scan', icon: Search },
  scan: { labelKey: 'patchInstallHistory.operationTypes.scan', icon: Search },
  rollback_patches: { labelKey: 'patchInstallHistory.operationTypes.rollback', icon: RotateCcw },
  rollback: { labelKey: 'patchInstallHistory.operationTypes.rollback', icon: RotateCcw },
  download_patches: { labelKey: 'patchInstallHistory.operationTypes.download', icon: Download },
};

const statusConfig: Record<string, { labelKey: string; color: string; icon: typeof CheckCircle }> = {
  completed: {
    labelKey: 'patchInstallHistory.status.completed',
    color: 'bg-success/15 text-success-ink border-success/30',
    icon: CheckCircle,
  },
  failed: {
    labelKey: 'patchInstallHistory.status.failed',
    color: PATCH_CHIP.bad,
    icon: XCircle,
  },
  pending: {
    labelKey: 'patchInstallHistory.status.pending',
    color: PATCH_CHIP.warn,
    icon: Clock,
  },
  running: {
    labelKey: 'patchInstallHistory.status.running',
    color: PATCH_CHIP.info,
    icon: Loader2,
  },
  timeout: {
    labelKey: 'patchInstallHistory.status.timeout',
    color: PATCH_CHIP.warn,
    icon: AlertTriangle,
  },
  cancelled: {
    labelKey: 'patchInstallHistory.status.cancelled',
    color: PATCH_CHIP.neutral,
    icon: X,
  },
};

function getTypeConfig(type: string) {
  const normalized = type.toLowerCase();
  return typeConfig[normalized] ?? { label: type, icon: Download };
}

function getStatusConfig(status: string) {
  const normalized = status.toLowerCase();
  return statusConfig[normalized] ?? statusConfig.pending;
}

function formatDuration(createdAt: string | undefined, completedAt: string | undefined, t: TFunction<'patches'>): string {
  if (!createdAt || !completedAt) return t('patchInstallHistory.emptyValue');
  const start = new Date(createdAt).getTime();
  const end = new Date(completedAt).getTime();
  if (Number.isNaN(start) || Number.isNaN(end)) return t('patchInstallHistory.emptyValue');
  const totalSeconds = Math.max(0, Math.round((end - start) / 1000));
  if (totalSeconds < 1) return t('patchInstallHistory.duration.lessThanSecond');
  if (totalSeconds < 60) return t('patchInstallHistory.duration.seconds', { count: totalSeconds });
  const minutes = Math.floor(totalSeconds / 60);
  const remaining = totalSeconds % 60;
  return t('patchInstallHistory.duration.minutesSeconds', { minutes, seconds: remaining });
}

function formatRelativeTime(dateString: string | undefined, t: TFunction<'patches'>): string {
  if (!dateString) return t('patchInstallHistory.emptyValue');
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return dateString;

  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffSec = Math.floor(diffMs / 1000);
  const diffMin = Math.floor(diffSec / 60);
  const diffHour = Math.floor(diffMin / 60);
  const diffDay = Math.floor(diffHour / 24);

  if (diffSec < 60) return t('patchInstallHistory.relative.justNow');
  if (diffMin < 60) return t('patchInstallHistory.relative.minutesAgo', { count: diffMin });
  if (diffHour < 24) return t('patchInstallHistory.relative.hoursAgo', { count: diffHour });
  if (diffDay < 7) return t('patchInstallHistory.relative.daysAgo', { count: diffDay });

  return formatDateTime(date, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatAbsoluteDate(dateString: string | undefined, t: TFunction<'patches'>): string {
  if (!dateString) return t('patchInstallHistory.emptyValue');
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return dateString;
  return formatDateTime(date, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getPatchCount(entry: PatchHistoryEntry, t: TFunction<'patches'>): string {
  const result = entry.result;
  if (!result) return t('patchInstallHistory.emptyValue');

  const installed = result.installedCount ?? 0;
  const failed = result.failedCount ?? 0;
  const total = installed + failed;

  if (result.results && result.results.length > 0) {
    return String(result.results.length);
  }

  if (total > 0) return String(total);
  if (result.scannedCount != null) return String(result.scannedCount);
  if (result.pendingCount != null) return String(result.pendingCount);

  return t('patchInstallHistory.emptyValue');
}

function getPatchResultName(patch: PatchResult, t: TFunction<'patches'>): string {
  if (patch.name || patch.title) return patch.name || patch.title || '';
  if (patch.kb) return patch.kb.toUpperCase().startsWith('KB') ? patch.kb : `KB${patch.kb}`;
  if (patch.installId) return patch.installId;
  return t('patchInstallHistory.unknownPatch');
}

function getPatchResultKb(patch: PatchResult): string | null {
  const kb = (patch.kb || '').trim();
  if (!kb) {
    const name = patch.name || patch.title || '';
    const match = name.match(/kb\d{4,8}/i);
    return match ? match[0].toUpperCase() : null;
  }
  return kb.toUpperCase().startsWith('KB') ? kb.toUpperCase() : `KB${kb}`;
}

async function loadHistory(url: string): Promise<{ entries: PatchHistoryEntry[]; total: number }> {
  const body = await readBody<any>(await fetchWithAuth(url));
  const data = body?.data ?? body;
  const entries = data?.history ?? data;
  if (!Array.isArray(entries)) throw new Error('patch history: the answer has no list');
  return { entries, total: typeof data?.total === 'number' ? data.total : entries.length };
}

export default function PatchInstallHistory({ deviceId }: PatchInstallHistoryProps) {
  const { t } = useTranslation('patches');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [currentPage, setCurrentPage] = useState(1);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const filters = new URLSearchParams();
  if (typeFilter !== 'all') filters.set('type', typeFilter);
  if (statusFilter !== 'all') filters.set('status', statusFilter);
  const filtered = filters.size > 0;
  const params = new URLSearchParams([
    ['limit', String(PAGE_SIZE)],
    ['offset', String((currentPage - 1) * PAGE_SIZE)],
    ...filters,
  ]);
  const read = useRead(`/devices/${deviceId}/patches/history?${params}`, loadHistory, {
    keepOnFailure: (data) => data.entries.length > 0,
  });
  const { reload } = read;
  const refreshing = read.loading && read.data !== null;

  // Auto-refresh polling when in-progress operations exist
  const hasInProgress = read.data?.entries.some((h) => h.status === 'pending' || h.status === 'running') ?? false;
  useEffect(() => {
    if (!hasInProgress) return;
    const interval = setInterval(reload, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [hasInProgress, reload]);

  // The pager stays while a page is read and after that failed.
  const total = useKnownTotal(`${deviceId}?${filters}`, read.data?.total ?? null);
  const totalPages = Math.max(1, Math.ceil((total ?? 0) / PAGE_SIZE));
  const pastEnd = read.data !== null && currentPage > totalPages;
  useEffect(() => {
    if (pastEnd) setCurrentPage(totalPages);
  }, [pastEnd, totalPages]);

  const clearFilters = () => {
    setTypeFilter('all');
    setStatusFilter('all');
    setCurrentPage(1);
  };

  const drawEntries = (history: PatchHistoryEntry[]) => (
      <div className="overflow-x-auto rounded-md border">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3">{t('patchInstallHistory.table.operation')}</th>
              <th className="px-4 py-3">{t('patchInstallHistory.table.status')}</th>
              <th className="px-4 py-3">{t('patchInstallHistory.table.patches')}</th>
              <th className="px-4 py-3">{t('patchInstallHistory.table.duration')}</th>
              <th className="px-4 py-3">{t('patchInstallHistory.table.date')}</th>
              <th className="px-4 py-3 w-10" />
            </tr>
          </thead>
          <tbody className="divide-y">
            {history.map(entry => {
                const typeConf = getTypeConfig(entry.type);
                const TypeIcon = typeConf.icon;
                const statusConf = getStatusConfig(entry.status);
                const StatusIcon = statusConf.icon;
                const isExpanded = expandedId === entry.id;

                return (
                  <HistoryRow
                    key={entry.id}
                    entry={entry}
                    typeConf={typeConf}
                    TypeIcon={TypeIcon}
                    statusConf={statusConf}
                    StatusIcon={StatusIcon}
                    isExpanded={isExpanded}
                    onToggle={() => setExpandedId(isExpanded ? null : entry.id)}
                    t={t}
                  />
                );
              })}
          </tbody>
        </table>
      </div>
  );

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <History className="h-4 w-4 text-muted-foreground" />
          <div>
            <h3 className="text-lg font-semibold">{t('patchInstallHistory.title')}</h3>
            <p className="text-sm text-muted-foreground">
              {total === null
                ? t('patchInstallHistory.emptyValue')
                : t(/* i18n-dynamic */ total === 1 ? 'patchInstallHistory.operationCountOne' : 'patchInstallHistory.operationCountMany', { count: total })}
            </p>
          </div>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center flex-wrap">
          <select
            value={typeFilter}
            onChange={e => {
              setTypeFilter(e.target.value);
              setCurrentPage(1);
            }}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-36"
          >
            <option value="all">{t('patchInstallHistory.filters.allTypes')}</option>
            <option value="install">{t('patchInstallHistory.operationTypes.install')}</option>
            <option value="scan">{t('patchInstallHistory.operationTypes.scan')}</option>
            <option value="rollback">{t('patchInstallHistory.operationTypes.rollback')}</option>
          </select>
          <select
            value={statusFilter}
            onChange={e => {
              setStatusFilter(e.target.value);
              setCurrentPage(1);
            }}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-36"
          >
            <option value="all">{t('patchInstallHistory.filters.allStatus')}</option>
            <option value="completed">{t('patchInstallHistory.status.completed')}</option>
            <option value="failed">{t('patchInstallHistory.status.failed')}</option>
            <option value="pending">{t('patchInstallHistory.status.pending')}</option>
            <option value="timeout">{t('patchInstallHistory.status.timeout')}</option>
          </select>
          <button
            type="button"
            disabled={read.loading}
            onClick={reload}
            data-testid="patch-history-refresh"
            className="flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            {refreshing ? t('patchInstallHistory.actions.refreshing') : t('patchInstallHistory.actions.refresh')}
          </button>
        </div>
      </div>

      <div className="mt-6">
        <ReadRegion
          read={pastEnd ? { ...read, data: null } : read}
          label={t('patchInstallHistory.title')}
          errorTitle={t('patchInstallHistory.errors.fetchHistory')}
          layout="rows"
          testId="patch-history"
        >
          {({ entries }) => entries.length > 0
            ? drawEntries(entries)
            : filtered
              ? <NoMatchState object={t('common:stateParts.objects.installs')} onClearFilters={clearFilters} variant="plain" testId="patch-history-no-match" />
              : <EmptyState title={t('patchInstallHistory.empty')} variant="plain" testId="patch-history-empty" />}
        </ReadRegion>
      </div>

      {totalPages > 1 && (
        <div className="mt-4 flex items-center justify-between text-sm text-muted-foreground">
          <span>
            {t('patchInstallHistory.pagination.showing', {
              start: (currentPage - 1) * PAGE_SIZE + 1,
              end: Math.min(currentPage * PAGE_SIZE, total ?? 0),
              total: total ?? 0,
            })}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
              disabled={currentPage === 1}
              aria-label={t('common:actions.previousPage')}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border disabled:opacity-50"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span>
              {t('patchInstallHistory.pagination.pageStatus', { current: currentPage, total: totalPages })}
            </span>
            <button
              type="button"
              onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
              disabled={currentPage === totalPages}
              aria-label={t('common:actions.nextPage')}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border disabled:opacity-50"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function HistoryRow({
  entry,
  typeConf,
  TypeIcon,
  statusConf,
  StatusIcon,
  isExpanded,
  onToggle,
  t,
}: {
  entry: PatchHistoryEntry;
  typeConf: { labelKey?: string; label?: string; icon: typeof Download };
  TypeIcon: typeof Download;
  statusConf: { labelKey: string; color: string; icon: typeof CheckCircle };
  StatusIcon: typeof CheckCircle;
  isExpanded: boolean;
  onToggle: () => void;
  t: TFunction<'patches'>;
}) {
  const patchCount = getPatchCount(entry, t);
  const duration = formatDuration(entry.createdAt, entry.completedAt, t);
  const relDate = formatRelativeTime(entry.createdAt, t);
  const absDate = formatAbsoluteDate(entry.createdAt, t);
  const isRunning = entry.status === 'running' || entry.status === 'pending';

  return (
    <>
      <tr
        className="text-sm cursor-pointer hover:bg-muted/40 transition"
        onClick={onToggle}
      >
        <td className="px-4 py-3">
          <div className="flex items-center gap-2">
            <TypeIcon className="h-4 w-4 text-muted-foreground" />
            <span className="font-medium">{typeConf.labelKey ? t(/* i18n-dynamic */ typeConf.labelKey) : typeConf.label}</span>
          </div>
          {entry.createdByEmail && (
            <p className="text-xs text-muted-foreground mt-0.5">{entry.createdByEmail}</p>
          )}
        </td>
        <td className="px-4 py-3">
          <span
            className={cn(
              'inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium',
              statusConf.color
            )}
          >
            <StatusIcon
              className={cn('h-3.5 w-3.5', isRunning && 'animate-spin')}
            />
            {t(/* i18n-dynamic */ statusConf.labelKey)}
          </span>
        </td>
        <td className="px-4 py-3 text-muted-foreground">{patchCount}</td>
        <td className="px-4 py-3 text-xs text-muted-foreground">
          {isRunning ? (
            <span className="flex items-center gap-1">
              <Loader2 className="h-3 w-3 animate-spin" />
              {t('patchInstallHistory.status.running')}
            </span>
          ) : (
            duration
          )}
        </td>
        <td className="px-4 py-3 text-xs text-muted-foreground" title={absDate}>
          {relDate}
        </td>
        <td className="px-4 py-3">
          {isExpanded ? (
            <ChevronUp className="h-4 w-4 text-muted-foreground" />
          ) : (
            <ChevronDown className="h-4 w-4 text-muted-foreground" />
          )}
        </td>
      </tr>

      {isExpanded && (
        <tr>
          <td colSpan={6} className="px-0 py-0">
            <HistoryDetail entry={entry} t={t} />
          </td>
        </tr>
      )}
    </>
  );
}

function HistoryDetail({ entry, t }: { entry: PatchHistoryEntry; t: TFunction<'patches'> }) {
  const result = entry.result;
  const type = entry.type.toLowerCase();
  const isScan = type.includes('scan');
  const cancelReason = entry.status === 'cancelled' && result?.reason && PATCH_SKIP_REASONS.has(result.reason)
    ? t(/* i18n-dynamic */ `patchJobDetail.skipReasons.${result.reason}`)
    : null;

  return (
    <div className="border-t bg-muted/10 px-6 py-4 space-y-4">
      {/* Summary stats */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {result?.installedCount != null && (
          <div className="rounded-md border bg-card p-3">
            <p className="text-xs font-medium text-muted-foreground">{t('patchInstallHistory.detail.installed')}</p>
            <p className="text-lg font-semibold text-success-ink">{result.installedCount}</p>
          </div>
        )}
        {result?.failedCount != null && (
          <div className="rounded-md border bg-card p-3">
            <p className="text-xs font-medium text-muted-foreground">{t('patchInstallHistory.detail.failed')}</p>
            <p className="text-lg font-semibold text-destructive-ink">{result.failedCount}</p>
          </div>
        )}
        {isScan && result?.pendingCount != null && (
          <div className="rounded-md border bg-card p-3">
            <p className="text-xs font-medium text-muted-foreground">{t('patchInstallHistory.detail.pending')}</p>
            <p className="text-lg font-semibold text-warning-ink">{result.pendingCount}</p>
          </div>
        )}
        {isScan && result?.scannedCount != null && (
          <div className="rounded-md border bg-card p-3">
            <p className="text-xs font-medium text-muted-foreground">{t('patchInstallHistory.detail.scanned')}</p>
            <p className="text-lg font-semibold">{result.scannedCount}</p>
          </div>
        )}
        {result?.rebootRequired && (
          <div className="rounded-md border border-yellow-400/50 bg-yellow-500/10 p-3">
            <p className="text-xs font-medium text-warning-ink">{t('patchInstallHistory.detail.rebootRequired')}</p>
            <p className="text-sm font-medium text-yellow-800">{t('patchInstallHistory.detail.yes')}</p>
          </div>
        )}
        <RestorePointInline outcome={result?.restorePoint} />
        <div className="rounded-md border bg-card p-3">
          <p className="text-xs font-medium text-muted-foreground">{t('patchInstallHistory.detail.started')}</p>
          <p className="text-sm font-medium">{formatAbsoluteDate(entry.createdAt, t)}</p>
        </div>
        {entry.completedAt && (
          <div className="rounded-md border bg-card p-3">
            <p className="text-xs font-medium text-muted-foreground">{t('patchInstallHistory.detail.completed')}</p>
            <p className="text-sm font-medium">{formatAbsoluteDate(entry.completedAt, t)}</p>
          </div>
        )}
      </div>

      {/* Error message */}
      {(entry.status === 'failed' || entry.status === 'timeout') && result?.errorMessage && (
        <div className="rounded-md border border-red-500/40 bg-red-500/5 p-4">
          <p className="text-xs font-semibold text-destructive-ink mb-1">{t('patchInstallHistory.detail.error')}</p>
          <p className="text-sm text-red-800 whitespace-pre-wrap">{result.errorMessage}</p>
        </div>
      )}

      {/* Individual patch results */}
      {result?.results && result.results.length > 0 && (
        <div>
          <h4 className="text-sm font-semibold mb-2">{t('patchInstallHistory.detail.patchResults')}</h4>
          <div className="overflow-hidden rounded-md border">
            <div className="max-h-64 overflow-y-auto">
              <table className="min-w-full divide-y">
                <thead className="bg-muted/40 sticky top-0">
                  <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <th className="px-4 py-2">{t('patchInstallHistory.detail.table.patch')}</th>
                    <th className="px-4 py-2">{t('patchInstallHistory.detail.table.kb')}</th>
                    <th className="px-4 py-2">{t('patchInstallHistory.detail.table.status')}</th>
                    <th className="px-4 py-2">{t('patchInstallHistory.detail.table.error')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {result.results.map((patch, index) => {
                    const patchStatus = (patch.status || 'unknown').toLowerCase();
                    const isInstalled = patchStatus === 'installed' || patchStatus === 'success' || patchStatus === 'completed';
                    const isFailed = patchStatus === 'failed' || patchStatus === 'error';
                    const kb = getPatchResultKb(patch);

                    return (
                      <tr key={patch.id ?? patch.installId ?? index} className="text-sm">
                        <td className="px-4 py-2 font-medium">{getPatchResultName(patch, t)}</td>
                        <td className="px-4 py-2 text-xs text-muted-foreground">
                          {kb ? (
                            <span className="inline-flex items-center rounded-full border px-2 py-0.5 chart-legend-xs font-semibold tracking-wide text-muted-foreground">
                              {kb}
                            </span>
                          ) : (
                            t('patchInstallHistory.emptyValue')
                          )}
                        </td>
                        <td className="px-4 py-2">
                          {isInstalled ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-success/15 border border-success/30 px-2 py-0.5 text-xs font-medium text-success-ink">
                              <CheckCircle className="h-3 w-3" />
                              {t('patchInstallHistory.detail.installed')}
                            </span>
                          ) : isFailed ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-destructive/15 border border-destructive/30 px-2 py-0.5 text-xs font-medium text-destructive-ink">
                              <XCircle className="h-3 w-3" />
                              {t('patchInstallHistory.detail.failed')}
                            </span>
                          ) : (
                            <span className="inline-flex items-center rounded-full bg-muted/40 border px-2 py-0.5 text-xs font-medium text-muted-foreground">
                              {patch.status || t('patchInstallHistory.status.unknown')}
                            </span>
                          )}
                          {patch.rebootRequired && (
                            <span className="ml-1.5 inline-flex items-center rounded-full bg-yellow-100 px-2 py-0.5 chart-legend-xs font-medium text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-200">
                              {t('patchInstallHistory.detail.reboot')}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-2 text-xs text-muted-foreground max-w-xs">
                          {patch.errorMessage ? (
                            <span className="text-destructive-ink truncate block" title={patch.errorMessage}>
                              {patch.errorMessage}
                            </span>
                          ) : (
                            t('patchInstallHistory.emptyValue')
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* No detailed results */}
      {(!result?.results || result.results.length === 0) && !result?.errorMessage && (
        <p className={cn('text-sm text-muted-foreground', !cancelReason && 'italic')}>
          {cancelReason ?? t('patchInstallHistory.detail.empty')}
        </p>
      )}
    </div>
  );
}
