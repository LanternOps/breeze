import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Search, Eye, Clock, RotateCcw, Square, Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatDateTime as formatUserDateTime, formatTime as formatUserTime } from '@/lib/dateTimeFormat';
import { executionRowStatusConfig as statusConfig, resolveExecutionStatusLabel } from './executionStatus';
import { isCancelledBeforeDelivery, type ExecutionStatus, type CancelState, type ListPageSize } from '@breeze/shared';
import type { RunContextValue } from '@/components/common/RunContext';
import { formatNumber } from '@/lib/i18n/format';
import { hasPermission } from '@/lib/permissions';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { useHashState } from '@/lib/useHashState';
import { replaceUrl } from '@/lib/replaceUrl';
import { SortableTh } from '../shared/SortableTh';
import { FilterSelect } from '../shared/FilterSelect';
import { BulkBar, DeviceCell, gateBulkAction, ListPager, useListSelection, type ObjectAction } from '../shared/list';
import { StateRegion } from '../shared/states';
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
  /** When the run was asked for: the only time a run that waits for its device has. */
  createdAt?: string;
  completedAt?: string;
  /** Null when the run ended without one (it never ran, or nothing came back). */
  exitCode?: number | null;
  /** Why the run did not end well, in the words of the server or the agent. */
  errorMessage?: string | null;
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
  /** The organization of the device. Only the record of one run has it. */
  deviceOrgId?: string | null;
};

export const EXECUTION_STATUS_FILTERS = [
  'all', 'pending', 'queued', 'running', 'cancelling', 'completed', 'failed', 'timeout', 'cancelled',
] as const satisfies ReadonlyArray<ExecutionStatus | 'all'>;
export type ExecutionStatusFilter = (typeof EXECUTION_STATUS_FILTERS)[number];

/** `ListPager` offers no size that the route would cut. */
const PAGE_SIZES: readonly ListPageSize[] = [10, 25, 50, 100];

type ExecutionHistoryProps = {
  /** The runs of one page. Search, period and sorting look only at these. */
  executions: ScriptExecution[];
  page: number;
  pageSize: ListPageSize;
  /** The count of the server for `status`; null until it has answered. */
  total: number | null;
  status: ExecutionStatusFilter;
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: ListPageSize) => void;
  onStatusChange: (status: ExecutionStatusFilter) => void;
  /** Loading or failed: drawn where the rows would be. */
  insteadOfRows?: ReactNode;
  onViewDetails?: (execution: ScriptExecution) => void;
  // #4767 — wired by ScriptExecutionsPage via runAction. Omitted entirely (no
  // Stop affordance rendered) where the host page has no cancel endpoint to
  // call, mirroring the onRunAgain optionality pattern in ExecutionDetails.
  onCancel?: (execution: ScriptExecution, graceSeconds: number) => Promise<void> | void;
  /**
   * Stops several runs and says what became of them. `statusNow`: the status of
   * a run in the newest list, since runs go on while the question is open and
   * while the requests go out.
   */
  onCancelMany?: (executions: ScriptExecution[], graceSeconds: number, statusNow: (id: string) => ExecutionStatus | undefined) => Promise<void>;
  /** Opens the run dialog for the device of the row; left out where the viewer may not run scripts. */
  onRunAgain?: (execution: ScriptExecution) => void;
  // UX-only gate (the API re-checks scripts:execute server-side) — Stop is
  // HIDDEN, never merely disabled, without it.
  permissions?: Permission[];
  showScriptName?: boolean;
  timezone?: string;
};

/** Same rule as the device list: displayName || hostname (#14316). */
export function executionDeviceName(e: Pick<ScriptExecution, 'deviceHostname' | 'deviceDisplayName'>): string {
  return e.deviceDisplayName || e.deviceHostname || '';
}

/** The reason to show beside the status. A run that completed has none, whatever was left in its record. */
export function executionReason(e: Pick<ScriptExecution, 'status' | 'errorMessage'>): string | null {
  return e.status === 'completed' ? null : e.errorMessage?.trim() || null;
}

const PERIODS = { hour: 1, day: 24, week: 24 * 7, month: 24 * 30 } as const;
const SORT_KEYS = ['scriptName', 'device', 'status', 'startedAt', 'duration', 'exitCode'] as const;
type SortKey = (typeof SORT_KEYS)[number];

/** How the page of runs is looked at. It lives in the hash, beside the page: `#q=alpha&period=week&sort=-startedAt`. */
type RunsLook = { query: string; period: keyof typeof PERIODS | 'all'; sort: SortKey | null; direction: 'asc' | 'desc' };
const PLAIN_LOOK: RunsLook = { query: '', period: 'all', sort: null, direction: 'asc' };

function parseRunsLook(hash: string): RunsLook {
  const { params } = parseHashGrammar(hash, []);
  const period = params.period?.[0] ?? '';
  const sort = params.sort?.[0] ?? '';
  const key = SORT_KEYS.find((candidate) => candidate === sort.replace(/^-/, '')) ?? null;
  return {
    query: params.q?.[0] ?? '',
    period: Object.hasOwn(PERIODS, period) ? (period as keyof typeof PERIODS) : 'all',
    sort: key,
    direction: key && sort.startsWith('-') ? 'desc' : 'asc',
  };
}

export function formatDuration(seconds?: number): string {
  if (seconds === undefined || seconds === null) return '—';
  const part = (value: number, unit: 'hour' | 'minute' | 'second') => formatNumber(value, { style: 'unit', unit, unitDisplay: 'narrow' });
  if (seconds < 1) return `<${part(1, 'second')}`;
  const whole = Math.round(seconds);
  if (whole < 60) return part(whole, 'second');
  if (whole < 3600) return `${part(Math.floor(whole / 60), 'minute')} ${part(whole % 60, 'second')}`;
  return `${part(Math.floor(whole / 3600), 'hour')} ${part(Math.floor((whole % 3600) / 60), 'minute')}`;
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

const runId = (run: ScriptExecution) => run.id;
// A wide table scrolls inside its card; the actions of a row stay in reach, as in the shared list.
const STICKY_END = 'sticky right-0 z-[1] shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.15)]';
const CHECKBOX = 'h-4 w-4 rounded border-border disabled:cursor-not-allowed disabled:opacity-50';

export default function ExecutionHistory({
  executions,
  onViewDetails,
  onCancel,
  onCancelMany,
  onRunAgain,
  permissions,
  page,
  pageSize,
  total,
  status: statusFilter,
  onPageChange,
  onPageSizeChange,
  onStatusChange,
  insteadOfRows,
  showScriptName = true,
  timezone
}: ExecutionHistoryProps) {
  const { t } = useTranslation('scripts');
  const [look, setLook] = useHashState<RunsLook>(PLAIN_LOOK, parseRunsLook);
  const { query, period, sort: sortColumn, direction: sortDirection } = look;
  const changeLook = (change: Partial<RunsLook>) => {
    const next = { ...look, ...change };
    setLook(next);
    const hash = writeHashKeys(window.location.hash, {
      q: next.query.trim() === '' ? null : [next.query],
      period: next.period === 'all' ? null : [next.period],
      sort: next.sort === null ? null : [`${next.direction === 'desc' ? '-' : ''}${next.sort}`],
    }, []);
    replaceUrl(`${window.location.pathname}${window.location.search}${hash}`);
  };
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

  const toggleSort = (sort: SortKey) =>
    changeLook({ sort, direction: sortColumn === sort && sortDirection === 'asc' ? 'desc' : 'asc' });

  const filteredExecutions = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    const now = Date.now();

    return executions.filter(execution => {
      const matchesQuery = normalizedQuery.length === 0
        ? true
        : (execution.scriptName ?? '').toLowerCase().includes(normalizedQuery) ||
          (execution.deviceHostname ?? '').toLowerCase().includes(normalizedQuery) ||
          (execution.deviceDisplayName ?? '').toLowerCase().includes(normalizedQuery);

      const matchesStatus = statusFilter === 'all' ? true : execution.status === statusFilter;

      // A run that waits for its device has not started: it counts by the time it was asked for.
      const at = new Date(execution.startedAt ?? execution.createdAt ?? '').getTime();
      const matchesDate = period === 'all' || now - at <= PERIODS[period] * 60 * 60 * 1000;

      return matchesQuery && matchesStatus && matchesDate;
    });
  }, [executions, query, statusFilter, period]);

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
          cmp = (a.startedAt ?? a.createdAt ?? '').localeCompare(b.startedAt ?? b.createdAt ?? '');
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

  const mayStopMany = canCancel && onCancelMany !== undefined;
  const isStoppable = useCallback(
    (run: ScriptExecution) => CANCELLABLE_STATUSES.has(run.status)
      || { reason: run.status === 'cancelling' ? t('executionHistory.status.cancelling') : t('executionHistory.stopMany.hasEnded') },
    [t],
  );
  // Only what is on screen and can still be stopped is ticked: a run that ends, or that a filter hides, is unticked.
  const stoppable = useMemo(() => sortedExecutions.filter((run) => CANCELLABLE_STATUSES.has(run.status)), [sortedExecutions]);
  const stoppableIds = useMemo(() => new Set(stoppable.map((run) => run.id)), [stoppable]);
  const selection = useListSelection<ScriptExecution>({
    getRowId: runId,
    isSelectable: isStoppable,
    resetKey: `${page}|${pageSize}|${statusFilter}`,
    presentIds: stoppableIds,
  });
  const ticked = mayStopMany ? stoppable.filter((run) => selection.isSelected(run.id)) : [];
  // The question keeps the runs it was asked about, whatever the list reads meanwhile.
  const [askedMany, setAskedMany] = useState<ScriptExecution[] | null>(null);
  const [stoppingMany, setStoppingMany] = useState(false);
  const stopManyAction: ObjectAction<ScriptExecution, unknown> = {
    id: 'stop',
    label: t('executionHistory.stopMany.action'),
    appliesTo: isStoppable,
    surfaces: ['bulk'],
    matching: false,
    confirm: 'destructive',
    run: async () => setAskedMany(ticked),
  };
  const newest = useRef(executions);
  newest.current = executions;
  // A ref: the second click of a double click comes before the buttons are off.
  const stopSent = useRef(false);
  const stopAsked = async (graceSeconds: number) => {
    if (!askedMany || !onCancelMany || stopSent.current) return;
    stopSent.current = true;
    setStoppingMany(true);
    try {
      await onCancelMany(askedMany, graceSeconds, (id) => newest.current.find((run) => run.id === id)?.status);
    } finally {
      stopSent.current = false;
      setStoppingMany(false);
      setAskedMany(null);
      answered.current = true;
    }
  };
  // The button that opened the question goes with the ticks: the keyboard goes on at the list.
  const tableRef = useRef<HTMLDivElement>(null);
  const answered = useRef(false);
  useEffect(() => {
    if (askedMany || !answered.current) return;
    answered.current = false;
    if (!document.activeElement || document.activeElement === document.body) tableRef.current?.focus();
  }, [askedMany]);
  const pageBox = useRef<HTMLInputElement>(null);
  const pageState = selection.pageState(stoppable);
  useEffect(() => { if (pageBox.current) pageBox.current.indeterminate = pageState === 'some'; });
  const columnCount = (showScriptName ? 7 : 6) + (mayStopMany ? 1 : 0);

  const sorting = { activeSort: sortColumn, direction: sortDirection, onSort: toggleSort, namespace: 'common' };

  // The server filters by every status but `cancelling`.
  const pageOnly = !insteadOfRows && (query.trim() !== '' || period !== 'all' || sortColumn !== null || statusFilter === 'cancelling')
    && total !== null && total > executions.length;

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
              onChange={event => changeLook({ query: event.target.value })}
              className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-48"
            />
          </div>
          <FilterSelect
            label={t('executionHistory.filters.statusLabel')}
            value={statusFilter}
            onChange={event => onStatusChange(event.target.value as ExecutionStatusFilter)}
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
            value={period}
            onChange={event => changeLook({ period: event.target.value as RunsLook['period'] })}
            className="w-full sm:w-36"
          >
            <option value="all">{t('executionHistory.filters.allTime')}</option>
            <option value="hour">{t('executionHistory.filters.lastHour')}</option>
            <option value="day">{t('executionHistory.filters.lastDay')}</option>
            <option value="week">{t('executionHistory.filters.lastWeek')}</option>
            <option value="month">{t('executionHistory.filters.lastMonth')}</option>
          </FilterSelect>
        </div>
      </div>
      {pageOnly && (
        <p role="status" data-testid="script-runs-page-only" className="mt-3 text-sm text-muted-foreground">
          {t('executionHistory.pageOnly.note', { shown: filteredExecutions.length, count: executions.length })}
        </p>
      )}

      {ticked.length > 0 && (
        <>
          {/* Not a wrapper around the bar: it sticks only as far as its parent goes. */}
          <div className="h-4 max-sm:hidden" />
          <BulkBar
            selectedLabel={t('common:list.selection.announceSelected', { count: ticked.length, formatted: formatNumber(ticked.length) })}
            actions={[stopManyAction]}
            gateFor={(action) => gateBulkAction(action, { mode: 'ids', rows: new Map(ticked.map((run) => [run.id, { row: run, facts: null }])) })}
            onRun={(action) => action.run({ mode: 'ids', ids: ticked.map(runId), facts: [] })}
            onClear={selection.clear}
            unavailable={stoppingMany ? t('common:states.processing') : null}
            testId="script-runs-bulk"
          />
        </>
      )}
      {mayStopMany && <span role="status" className="sr-only">{selection.announcement}</span>}

      <StateRegion label={t('scriptExecutionsPage.title')}>
      {insteadOfRows ? <div className="mt-4">{insteadOfRows}</div> : (

      <div ref={tableRef} tabIndex={-1} data-testid="script-runs-table" className="mt-4 overflow-x-auto rounded-md border focus:outline-hidden">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold text-muted-foreground">
              {mayStopMany && (
                <th scope="col" className="w-10 px-3 py-2.5">
                  <input
                    ref={pageBox}
                    type="checkbox"
                    checked={pageState === 'all'}
                    disabled={stoppable.length === 0}
                    title={stoppable.length === 0 ? t('executionHistory.stopMany.noneOpen') : undefined}
                    onChange={() => selection.togglePage(stoppable)}
                    aria-label={t('common:list.selection.selectPage')}
                    data-testid="script-runs-select-page"
                    className={CHECKBOX}
                  />
                </th>
              )}
              {showScriptName && <SortableTh sortKey="scriptName" label={t('executionHistory.headers.script')} {...sorting} />}
              <SortableTh sortKey="device" label={t('common:labels.device')} {...sorting} />
              <SortableTh sortKey="status" label={t('common:labels.status')} {...sorting} />
              <SortableTh sortKey="startedAt" label={t('executionHistory.headers.started')} {...sorting} />
              <SortableTh sortKey="duration" label={t('executionHistory.headers.duration')} {...sorting} />
              <SortableTh sortKey="exitCode" label={t('executionHistory.headers.exitCode')} {...sorting} />
              <th className={cn('bg-muted px-4 py-2.5 text-right', STICKY_END)}>{t('common:labels.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {sortedExecutions.length === 0 ? (
              <tr>
                <td data-testid="script-runs-empty" colSpan={columnCount} className="px-4 py-6 text-center text-sm text-muted-foreground">
                  {pageOnly ? t('executionHistory.pageOnly.empty') : t('executionHistory.empty')}
                </td>
              </tr>
            ) : (
              sortedExecutions.map(execution => {
                const StatusIcon = statusConfig[execution.status].icon;
                const reason = executionReason(execution);
                const neverRan = isCancelledBeforeDelivery(execution.status, execution.cancelPrevStatus);
                const notStoppable = selection.selectableReason(execution);
                return (
                  <tr
                    key={execution.id}
                    className="transition hover:bg-muted/40 cursor-pointer"
                    onClick={() => onViewDetails?.(execution)}
                  >
                    {mayStopMany && (
                      <td className="w-10 px-3 py-3" onClick={(event) => event.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={selection.isSelected(execution.id)}
                          disabled={notStoppable !== null}
                          title={notStoppable ?? undefined}
                          // The click handler owns the toggle, so that Shift ticks a range.
                          onChange={() => {}}
                          onClick={(event) => selection.toggleRow(execution, { shiftKey: event.shiftKey, pageRows: sortedExecutions })}
                          aria-label={t('common:list.selection.selectRow', { name: executionDeviceName(execution) })}
                          data-testid={`script-runs-select-${execution.id}`}
                          className={CHECKBOX}
                        />
                      </td>
                    )}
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
                      {reason && (
                        <p className="mt-1 line-clamp-2 max-w-xs text-xs text-muted-foreground" title={reason}>{reason}</p>
                      )}
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      {execution.startedAt && !neverRan
                        ? formatDateTime(execution.startedAt, t, timezone)
                        : execution.createdAt
                          ? t('executionHistory.requested', { time: formatDateTime(execution.createdAt, t, timezone) })
                          : '—'}
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      {neverRan ? (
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
                      {execution.exitCode != null && !neverRan ? (
                        <span className={cn(
                          'inline-flex items-center rounded px-2 py-0.5 text-xs font-mono',
                          execution.exitCode === 0
                            ? 'bg-success/15 text-success-ink'
                            : 'bg-destructive/15 text-destructive-ink'
                        )}>
                          {execution.exitCode}
                        </span>
                      ) : (
                        <span className="text-sm text-muted-foreground">-</span>
                      )}
                    </td>
                    <td className={cn('bg-card px-4 py-3', STICKY_END)}>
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
                        {onRunAgain && (
                          <button
                            type="button"
                            data-testid={`run-again-${execution.id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onRunAgain(execution);
                            }}
                            className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                            aria-label={t('executionHistory.actions.runAgainOn', { device: executionDeviceName(execution) })}
                            title={t('executionDetails.actions.runAgain')}
                          >
                            <RotateCcw className="h-4 w-4" />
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

      )}
      </StateRegion>

      <div className="mt-4">
        <ListPager
          page={page}
          pageSize={pageSize}
          pageSizes={PAGE_SIZES}
          total={total}
          pageRowCount={executions.length}
          onPageChange={onPageChange}
          onPageSizeChange={onPageSizeChange}
          testId="script-runs"
        />
      </div>

      {confirming && (
        <ConfirmDialog
          open={true}
          onClose={() => setConfirming(null)}
          onConfirm={() => void handleConfirmCancel(confirming, DEFAULT_GRACE_SECONDS)}
          title={t('executionHistory.actions.confirmStopTitle')}
          message={t('executionHistory.actions.confirmStopOnDevice', {
            script: confirming.scriptName ?? t('scriptExecutionsPage.breadcrumb.script'),
            device: executionDeviceName(confirming),
          })}
          variant="warning"
          confirmLabel={t('executionHistory.actions.stop')}
          confirmTestId="confirm-stop"
          startOnCancel
          isLoading={submittingId === confirming.id}
        >
          <p className="mb-3 text-sm text-muted-foreground">{t('executionHistory.actions.stopRules')}</p>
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
      {askedMany && (
        <ConfirmDialog
          open={true}
          onClose={() => { if (!stoppingMany) setAskedMany(null); }}
          onConfirm={() => void stopAsked(DEFAULT_GRACE_SECONDS)}
          title={t('executionHistory.stopMany.title', { count: askedMany.length })}
          message={t('executionHistory.stopMany.message', { script: askedMany[0]?.scriptName ?? t('scriptExecutionsPage.breadcrumb.script') })}
          variant="warning"
          confirmLabel={t('executionHistory.stopMany.action')}
          confirmTestId="confirm-stop-runs"
          startOnCancel
          isLoading={stoppingMany}
        >
          <p className="mb-3 text-sm text-muted-foreground">{t('executionHistory.actions.stopRules')}</p>
          <p className="text-sm">
            {t('executionHistory.stopMany.states', {
              running: formatNumber(askedMany.filter((run) => run.status === 'running').length),
              waiting: formatNumber(askedMany.filter((run) => run.status !== 'running').length),
              offline: formatNumber(askedMany.filter((run) => run.deviceStatus === 'offline').length),
            })}
          </p>
          <p className="mb-3 mt-1 max-h-32 overflow-y-auto text-sm text-muted-foreground [overflow-wrap:anywhere]">
            {askedMany.map(executionDeviceName).filter(Boolean).join(', ')}
          </p>
          <button
            type="button"
            data-testid="confirm-force-stop-runs"
            disabled={stoppingMany}
            onClick={() => void stopAsked(0)}
            className="text-sm font-medium text-destructive hover:underline disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('executionHistory.actions.forceStop')}
          </button>
        </ConfirmDialog>
      )}
    </div>
  );
}
