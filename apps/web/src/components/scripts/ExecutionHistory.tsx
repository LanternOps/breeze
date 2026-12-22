import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Search, ChevronLeft, ChevronRight, ChevronUp, ChevronDown, Eye, Clock, Square, Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatDateTime as formatUserDateTime, formatTime as formatUserTime } from '@/lib/dateTimeFormat';
import { executionRowStatusConfig as statusConfig, resolveExecutionStatusLabel } from './executionStatus';
import { isCancelledBeforeDelivery, type ExecutionStatus, type CancelState } from '@breeze/shared';
import type { RunContextValue } from '@/components/common/RunContext';
import { hasPermission } from '@/lib/permissions';
import { FilterSelect } from '../shared/FilterSelect';
import { DeviceCell } from '../shared/list';
import type { Permission } from '@/stores/auth';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import type { RestorePointBadgeOutcome } from '../restorePoints/RestorePointBadge';
export type { ExecutionStatus } from '@breeze/shared';
type ScriptsT = TFunction<'scripts'>;

// #4767 — the only statuses a Stop request is meaningful against. `cancelling`
// itself is not offered a NEW stop (that's the Force-stop path below), it gets
// the disabled "Stopping…" affordance instead.
const CANCELLABLE_STATUSES = new Set<ExecutionStatus>(['pending', 'queued', 'running']);

// Mirrors the API's own default (apps/api/src/services/scriptCancellation.ts) —
// shown here only as what the primary Stop action requests; Force stop always
// sends 0 regardless of this constant.
const DEFAULT_GRACE_SECONDS = 5;

// #2698: per-run summary of the script custom-field write-back. Mirrors
// `ScriptCustomFieldWriteSummary` in apps/api/src/db/schema/scripts.ts — kept
// as a local type rather than a cross-package import since apps/web does not
// depend on apps/api. `rejected.reason` is one of the
// CustomFieldWriteRejection values documented in
// apps/api/src/services/customFields/scriptWriteBack.ts.
export type ScriptCustomFieldWriteResult = {
  applied: string[];
  rejected: Array<{ key: string; reason: string }>;
};

export type ScriptExecution = {
  id: string;
  scriptId: string;
  scriptName: string;
  deviceId: string;
  deviceHostname: string;
  /** #14316: the device's display name, when set; the Device cell prefers it over the hostname. */
  deviceDisplayName?: string | null;
  status: ExecutionStatus;
  // NULL from the API for any execution the agent hasn't picked up yet
  // (`pending`) — `started_at` is only ever written once a run actually
  // starts.
  startedAt: string | null;
  completedAt?: string;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  // #4342 W2 — set once the retention job removed stdout/stderr (ISO).
  outputPurgedAt?: string | null;
  duration?: number; // in seconds
  // NULL/absent for every run that emitted no `::breeze:custom-fields::`
  // marker. Only present once the execution-detail endpoint has been fetched
  // (the list endpoint omits it, same as stdout/stderr).
  customFieldResult?: ScriptCustomFieldWriteResult | null;
  // #4759 W08 — the newest System Restore ledger row for this execution, from
  // GET /scripts/executions/:id only (the list endpoint omits it). NULL/absent
  // when Breeze never asked. status 'requested' means the device has not reported.
  restorePoint?: RestorePointBadgeOutcome | null;
  // #4885 — the runtime values this execution was submitted with. Both
  // GET /scripts/:id/executions and GET /scripts/executions/:id already
  // return `script_executions.parameters` on the wire; this was simply never
  // declared on the type any consumer read through. Powers "Run again".
  parameters?: Record<string, string | number | boolean> | null;
  // #4888 — the run context this execution actually used. NULL/absent means
  // the row predates the column and is genuinely unknown; RunContextChip
  // renders that as "Not recorded" rather than guessing "System". Surfaced
  // in ExecutionDetails; the list row here is already at 7 columns and has
  // no room for a compact indicator without crowding the table.
  runAs?: RunContextValue | null;
  targetSessionId?: number | null;
  // #4767 — set once a stop was requested; drives resolveExecutionStatusLabel's
  // "too late" / "stop failed" copy once the execution reaches a terminal
  // status. Absent/null means no cancel was ever requested.
  cancelState?: CancelState | null;
  // #13159 — status held when the stop was requested; pending/queued + cancelled = never delivered.
  cancelPrevStatus?: ExecutionStatus | null;
  // #9563 — the device's own status (devices.status), from both execution read
  // endpoints. Lets a `queued` run say "device offline" only when the device
  // really is offline, rather than whenever no agent session took the command.
  deviceStatus?: string | null;
};

type ExecutionHistoryProps = {
  executions: ScriptExecution[];
  onViewDetails?: (execution: ScriptExecution) => void;
  // #4767 — wired by ScriptExecutionsPage via runAction. Omitted entirely (no
  // Stop affordance rendered) where the host page has no cancel endpoint to
  // call, mirroring the onRunAgain optionality pattern in ExecutionDetails.
  onCancel?: (execution: ScriptExecution, graceSeconds: number) => Promise<void> | void;
  // UX-only gate (the API re-checks scripts:execute server-side) — Stop is
  // HIDDEN, never merely disabled, without it.
  permissions?: Permission[];
  pageSize?: number;
  showScriptName?: boolean;
  timezone?: string;
};

/** Same rule as the device list: displayName || hostname (#14316). */
function executionDeviceName(e: Pick<ScriptExecution, 'deviceHostname' | 'deviceDisplayName'>): string {
  return e.deviceDisplayName || e.deviceHostname || '';
}

export function formatDuration(seconds?: number): string {
  if (seconds === undefined || seconds === null) return '—';
  if (seconds < 1) return '<1s';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  return `${hours}h ${mins}m`;
}

/**
 * The list/detail endpoints never return `script_executions.duration` — only
 * `startedAt`/`completedAt` are on the wire (apps/api/src/routes/scripts.ts).
 * Prefer an explicit `duration` if a future payload ever supplies one, else
 * derive it from the two timestamps, else give up honestly.
 */
export function computeDurationSeconds(execution: {
  duration?: number;
  startedAt?: string | null;
  completedAt?: string;
}): number | undefined {
  if (execution.duration !== undefined && execution.duration !== null) return execution.duration;
  if (!execution.startedAt || !execution.completedAt) return undefined;
  const start = new Date(execution.startedAt).getTime();
  const end = new Date(execution.completedAt).getTime();
  if (Number.isNaN(start) || Number.isNaN(end)) return undefined;
  return Math.max(0, (end - start) / 1000);
}

function formatDateTime(dateString: string, t: ScriptsT, timezone?: string): string {
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return dateString;

  const tz = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const now = new Date();
  const isToday = date.toDateString() === now.toDateString();

  if (isToday) {
    return formatUserTime(date, { hour: '2-digit', minute: '2-digit', timeZone: tz });
  }

  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const isYesterday = date.toDateString() === yesterday.toDateString();

  if (isYesterday) {
    return t('executionHistory.relativeTime.yesterday', {
      time: formatUserTime(date, { hour: '2-digit', minute: '2-digit', timeZone: tz })
    });
  }

  return formatUserDateTime(date, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: tz
  });
}

export default function ExecutionHistory({
  executions,
  onViewDetails,
  onCancel,
  permissions,
  pageSize = 10,
  showScriptName = true,
  timezone
}: ExecutionHistoryProps) {
  const { t } = useTranslation('scripts');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [dateFilter, setDateFilter] = useState<string>('all');
  const [currentPage, setCurrentPage] = useState(1);
  const [sortColumn, setSortColumn] = useState<string | null>(null);
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc');
  // #4767 — the execution currently in the Stop confirm dialog, and (a
  // superset while the request is in flight) the one whose Stop/Force-stop
  // button must show the ConfirmDialog's isLoading state. Tracked by row
  // rather than a single boolean since any row in view could be the target.
  const [confirming, setConfirming] = useState<ScriptExecution | null>(null);
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const canCancel = hasPermission(permissions, 'scripts', 'execute');

  const handleConfirmCancel = async (execution: ScriptExecution, graceSeconds: number) => {
    if (!onCancel) return;
    setSubmittingId(execution.id);
    try {
      await onCancel(execution, graceSeconds);
    } catch (err) {
      // onCancel's real (and only) implementation, ScriptExecutionsPage's
      // handleCancel, already reports every failure via runAction/
      // handleActionError — this is only a backstop against a FUTURE onCancel
      // that throws instead, so that becomes a loud dev warning rather than
      // ever landing as a silent unhandled promise rejection.
      if (import.meta.env.DEV) {
        console.warn('[ExecutionHistory] onCancel rejected without reporting its own failure', err);
      }
    } finally {
      setSubmittingId(null);
      setConfirming(null);
    }
  };

  const toggleSort = (column: string) => {
    if (sortColumn === column) {
      setSortDirection(d => d === 'asc' ? 'desc' : 'asc');
    } else {
      setSortColumn(column);
      setSortDirection('asc');
    }
    setCurrentPage(1);
  };

  const filteredExecutions = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    const now = new Date();

    return executions.filter(execution => {
      const matchesQuery = normalizedQuery.length === 0
        ? true
        : (execution.scriptName ?? '').toLowerCase().includes(normalizedQuery) ||
          (execution.deviceHostname ?? '').toLowerCase().includes(normalizedQuery) ||
          (execution.deviceDisplayName ?? '').toLowerCase().includes(normalizedQuery);

      const matchesStatus = statusFilter === 'all' ? true : execution.status === statusFilter;

      let matchesDate = true;
      if (dateFilter !== 'all') {
        // A pending execution has no startedAt yet ("" parses to an Invalid
        // Date, so every comparison below is false) -- it can't match any
        // specific-date filter, but still shows under "All time".
        const executionDate = new Date(execution.startedAt ?? '');
        const diffMs = now.getTime() - executionDate.getTime();
        const diffHours = diffMs / (1000 * 60 * 60);
        const diffDays = diffMs / (1000 * 60 * 60 * 24);

        switch (dateFilter) {
          case 'hour':
            matchesDate = diffHours <= 1;
            break;
          case 'day':
            matchesDate = diffDays <= 1;
            break;
          case 'week':
            matchesDate = diffDays <= 7;
            break;
          case 'month':
            matchesDate = diffDays <= 30;
            break;
        }
      }

      return matchesQuery && matchesStatus && matchesDate;
    });
  }, [executions, query, statusFilter, dateFilter]);

  const sortedExecutions = useMemo(() => {
    if (!sortColumn) return filteredExecutions;
    return [...filteredExecutions].sort((a, b) => {
      let cmp = 0;
      switch (sortColumn) {
        case 'scriptName':
          cmp = (a.scriptName ?? '').localeCompare(b.scriptName ?? '');
          break;
        case 'device':
          cmp = executionDeviceName(a).localeCompare(executionDeviceName(b));
          break;
        case 'status':
          cmp = a.status.localeCompare(b.status);
          break;
        case 'startedAt':
          cmp = (a.startedAt ?? '').localeCompare(b.startedAt ?? '');
          break;
        case 'duration':
          cmp = (computeDurationSeconds(a) ?? 0) - (computeDurationSeconds(b) ?? 0);
          break;
        case 'exitCode':
          cmp = (a.exitCode ?? -1) - (b.exitCode ?? -1);
          break;
      }
      return sortDirection === 'asc' ? cmp : -cmp;
    });
  }, [filteredExecutions, sortColumn, sortDirection]);

  const totalPages = Math.ceil(sortedExecutions.length / pageSize);
  const startIndex = (currentPage - 1) * pageSize;
  const paginatedExecutions = sortedExecutions.slice(startIndex, startIndex + pageSize);

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="flex flex-1 flex-col gap-2 sm:flex-row sm:items-center flex-wrap">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="search"
              placeholder={t('executionHistory.searchPlaceholder')}
              value={query}
              onChange={event => {
                setQuery(event.target.value);
                setCurrentPage(1);
              }}
              className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-48"
            />
          </div>
          <FilterSelect
            label={t('executionHistory.filters.statusLabel')}
            value={statusFilter}
            onChange={event => {
              setStatusFilter(event.target.value);
              setCurrentPage(1);
            }}
            className="w-full sm:w-36"
          >
            <option value="all">{t('executionHistory.filters.allStatus')}</option>
            <option value="pending">{t('executionHistory.status.pending')}</option>
            <option value="queued">{t('executionHistory.status.queued')}</option>
            <option value="running">{t('executionHistory.status.running')}</option>
            <option value="cancelling">{t('executionHistory.status.cancelling')}</option>
            <option value="completed">{t('executionHistory.status.completed')}</option>
            <option value="failed">{t('executionHistory.status.failed')}</option>
            <option value="timeout">{t('executionHistory.status.timeout')}</option>
            <option value="cancelled">{t('executionHistory.status.cancelled')}</option>
          </FilterSelect>
          <FilterSelect
            label={t('executionHistory.filters.dateLabel')}
            value={dateFilter}
            onChange={event => {
              setDateFilter(event.target.value);
              setCurrentPage(1);
            }}
            className="w-full sm:w-36"
          >
            <option value="all">{t('executionHistory.filters.allTime')}</option>
            <option value="hour">{t('executionHistory.filters.lastHour')}</option>
            <option value="day">{t('executionHistory.filters.lastDay')}</option>
            <option value="week">{t('executionHistory.filters.lastWeek')}</option>
            <option value="month">{t('executionHistory.filters.lastMonth')}</option>
          </FilterSelect>
        </div>
        <span className="text-xs text-muted-foreground tabular-nums whitespace-nowrap">
          {t('executionHistory.summary', { shown: filteredExecutions.length, total: executions.length })}
        </span>
      </div>

      <div className="mt-4 overflow-x-auto rounded-md border">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {showScriptName && (
                <th className="px-4 py-2.5 cursor-pointer select-none transition-colors hover:text-foreground" onClick={() => toggleSort('scriptName')}>
                  <span className="inline-flex items-center gap-1">
                    {t('executionHistory.headers.script')}
                    {sortColumn === 'scriptName' && (sortDirection === 'asc' ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />)}
                  </span>
                </th>
              )}
              <th className="px-4 py-2.5 cursor-pointer select-none transition-colors hover:text-foreground" onClick={() => toggleSort('device')}>
                <span className="inline-flex items-center gap-1">
                  {t('common:labels.device')}
                  {sortColumn === 'device' && (sortDirection === 'asc' ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />)}
                </span>
              </th>
              <th className="px-4 py-2.5 cursor-pointer select-none transition-colors hover:text-foreground" onClick={() => toggleSort('status')}>
                <span className="inline-flex items-center gap-1">
                  {t('common:labels.status')}
                  {sortColumn === 'status' && (sortDirection === 'asc' ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />)}
                </span>
              </th>
              <th className="px-4 py-2.5 cursor-pointer select-none transition-colors hover:text-foreground" onClick={() => toggleSort('startedAt')}>
                <span className="inline-flex items-center gap-1">
                  {t('executionHistory.headers.started')}
                  {sortColumn === 'startedAt' && (sortDirection === 'asc' ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />)}
                </span>
              </th>
              <th className="px-4 py-2.5 cursor-pointer select-none transition-colors hover:text-foreground" onClick={() => toggleSort('duration')}>
                <span className="inline-flex items-center gap-1">
                  {t('executionHistory.headers.duration')}
                  {sortColumn === 'duration' && (sortDirection === 'asc' ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />)}
                </span>
              </th>
              <th className="px-4 py-2.5 cursor-pointer select-none transition-colors hover:text-foreground" onClick={() => toggleSort('exitCode')}>
                <span className="inline-flex items-center gap-1">
                  {t('executionHistory.headers.exitCode')}
                  {sortColumn === 'exitCode' && (sortDirection === 'asc' ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />)}
                </span>
              </th>
              <th className="px-4 py-2.5 text-right">{t('common:labels.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {paginatedExecutions.length === 0 ? (
              <tr>
                <td colSpan={showScriptName ? 7 : 6} className="px-4 py-6 text-center text-sm text-muted-foreground">
                  {t('executionHistory.empty')}
                </td>
              </tr>
            ) : (
              paginatedExecutions.map(execution => {
                const StatusIcon = statusConfig[execution.status].icon;
                return (
                  <tr
                    key={execution.id}
                    className="transition hover:bg-muted/40 cursor-pointer"
                    onClick={() => onViewDetails?.(execution)}
                  >
                    {showScriptName && (
                      <td className="px-4 py-3 text-sm font-medium">{execution.scriptName}</td>
                    )}
                    <td className="px-4 py-3 text-sm">
                      <DeviceCell
                        device={{ id: execution.deviceId, name: executionDeviceName(execution), hostname: execution.deviceHostname, status: execution.deviceStatus }}
                        showOrg={false}
                      />
                    </td>
                    <td className="px-4 py-3">
                      <span
                        data-testid={`execution-status-${execution.id}`}
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium',
                          statusConfig[execution.status].color
                        )}>
                        <StatusIcon className={cn(
                          'h-3 w-3',
                          (execution.status === 'running' || execution.status === 'cancelling') && 'animate-spin'
                        )} />
                        {t(/* i18n-dynamic */ `executionHistory.${resolveExecutionStatusLabel(execution.status, execution.cancelState, execution.deviceStatus)}`)}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      {execution.startedAt && !isCancelledBeforeDelivery(execution.status, execution.cancelPrevStatus) ? formatDateTime(execution.startedAt, t, timezone) : '—'}
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      {isCancelledBeforeDelivery(execution.status, execution.cancelPrevStatus) ? (
                        t('executionDetails.fields.durationNotRun')
                      ) : execution.status === 'running' ? (
                        <span className="flex items-center gap-1">
                          <Clock className="h-3 w-3 animate-pulse" />
                          {t('executionHistory.status.running')}
                        </span>
                      ) : (
                        formatDuration(computeDurationSeconds(execution))
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {execution.exitCode !== undefined && !isCancelledBeforeDelivery(execution.status, execution.cancelPrevStatus) ? (
                        <span className={cn(
                          'inline-flex items-center rounded px-2 py-0.5 text-xs font-mono',
                          execution.exitCode === 0
                            ? 'bg-success/15 text-success'
                            : 'bg-destructive/15 text-destructive'
                        )}>
                          {execution.exitCode}
                        </span>
                      ) : (
                        <span className="text-sm text-muted-foreground">-</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-1">
                        {onCancel && canCancel && (CANCELLABLE_STATUSES.has(execution.status) || execution.status === 'cancelling') && (
                          <button
                            type="button"
                            data-testid={`cancel-execution-${execution.id}`}
                            disabled={execution.status === 'cancelling'}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (execution.status !== 'cancelling') setConfirming(execution);
                            }}
                            className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-destructive disabled:cursor-not-allowed disabled:opacity-50"
                            title={execution.status === 'cancelling'
                              ? t('executionHistory.status.cancelling')
                              : t('executionHistory.actions.stop')}
                          >
                            {execution.status === 'cancelling'
                              ? <Loader2 className="h-4 w-4 animate-spin" />
                              : <Square className="h-4 w-4" />}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onViewDetails?.(execution);
                          }}
                          className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
                          title={t('executionHistory.actions.viewDetails')}
                        >
                          <Eye className="h-4 w-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {totalPages > 1 && (
        <div className="mt-4 flex items-center justify-between">
          <p className="text-sm text-muted-foreground">
            {t('executionHistory.pagination.showing', {
              start: startIndex + 1,
              end: Math.min(startIndex + pageSize, filteredExecutions.length),
              total: filteredExecutions.length
            })}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
              disabled={currentPage === 1}
              className="flex h-9 w-9 items-center justify-center rounded-md border hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-sm">
              {t('executionHistory.pagination.page', { page: currentPage, total: totalPages })}
            </span>
            <button
              type="button"
              onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
              disabled={currentPage === totalPages}
              className="flex h-9 w-9 items-center justify-center rounded-md border hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {confirming && (
        <ConfirmDialog
          open={true}
          onClose={() => setConfirming(null)}
          onConfirm={() => void handleConfirmCancel(confirming, DEFAULT_GRACE_SECONDS)}
          title={t('executionHistory.actions.confirmStopTitle')}
          message={t('executionHistory.actions.confirmStopMessage', {
            script: confirming.scriptName ?? confirming.deviceHostname,
          })}
          variant="warning"
          confirmLabel={t('executionHistory.actions.stop')}
          confirmTestId="confirm-stop"
          isLoading={submittingId === confirming.id}
        >
          <button
            type="button"
            data-testid="confirm-force-stop"
            disabled={submittingId === confirming.id}
            onClick={() => void handleConfirmCancel(confirming, 0)}
            className="text-sm font-medium text-destructive hover:underline disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('executionHistory.actions.forceStop')}
          </button>
        </ConfirmDialog>
      )}
    </div>
  );
}
