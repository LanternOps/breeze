import { Fragment, useState, useCallback, useEffect, useMemo, useRef } from 'react';
import {
  Search,
  RefreshCw,
  X,
  AlertCircle,
  Cpu,
  HardDrive,
  Activity,
  Loader2,
  BellPlus,
  ChevronRight
} from 'lucide-react';
import { cn, widthPercentClass } from '@/lib/utils';
import { SortableTh } from '../shared/SortableTh';
import { useListFocus } from '../shared/list/useListFocus';
import { useRetrying } from './useRetrying';
import { formatNumber, formatPercent } from '@/lib/i18n/format';
import { useDeviceQuestion } from './useDeviceQuestion';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';

export type Process = {
  pid: number;
  name: string;
  user: string;
  cpuPercent: number;
  memoryMb: number;
  commandLine: string;
  startTime?: string;
  threads?: number;
  parentPid?: number;
  priority?: number;
};

export type ProcessManagerProps = {
  deviceId: string;
  deviceName?: string;
  processes?: Process[];
  loading?: boolean;
  /**
   * Why the last fetch failed, or null/undefined when it succeeded. Set this
   * whenever `processes` is empty because of a failure rather than because the
   * device reported none — otherwise the two render identically as "No Data"
   * (#4935: an offline device's 503 looked like an idle box).
   */
  loadError?: string | null;
  /** How many processes the device has, when it listed only a part of them. */
  totalOnDevice?: number | null;
  onRefresh?: () => void;
  /** Checks with the device that it is still this process. Ends once the list was read again. */
  onKillProcess?: (pid: number, name: string) => Promise<void>;
  onGetProcess?: (pid: number) => Promise<Process>;
};

type SortField = 'pid' | 'name' | 'user' | 'cpuPercent' | 'memoryMb';
type SortOrder = 'asc' | 'desc';

/** A device gives the number of an ended process to another one, so the name is part of it. */
const keyOf = (proc: Process) => `${proc.pid}:${proc.name}`;

function formatMemory(mb: number): string {
  if (mb < 1) return formatNumber(mb * 1024, { maximumFractionDigits: 0 }) + ' KB';
  if (mb < 1024) return formatNumber(mb, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + ' MB';
  return formatNumber(mb / 1024, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' GB';
}

function formatStartTime(dateString?: string): string {
  if (!dateString) return '-';
  return formatDateTime(dateString, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

export default function ProcessManager({
  deviceId,
  deviceName,
  processes: externalProcesses,
  loading: externalLoading,
  loadError,
  totalOnDevice = null,
  onRefresh,
  onKillProcess,
  onGetProcess
}: ProcessManagerProps) {
  const { t } = useTranslation('remote');
  const [internalProcesses, setInternalProcesses] = useState<Process[]>([]);
  const [internalLoading, setInternalLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [sortField, setSortField] = useState<SortField>('cpuPercent');
  const [sortOrder, setSortOrder] = useState<SortOrder>('desc');
  const [selected, setSelected] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [processDetails, setProcessDetails] = useState<Record<string, Process>>({});
  const [detailLoading, setDetailLoading] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const { ask, running: killing, dialog: question } = useDeviceQuestion(rootRef);
  useListFocus(rootRef, t('processManager.title'));

  // Use external data if provided, otherwise use internal state
  const processes = externalProcesses ?? internalProcesses;
  const loading = externalLoading ?? internalLoading;
  // No counts while there is nothing to count: not read yet, or not readable.
  const unknown = Boolean(loadError) || (loading && processes.length === 0);

  // Filter and sort processes
  const filteredProcesses = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();

    const filtered = processes.filter(proc => {
      if (normalizedQuery.length === 0) return true;
      return (
        proc.name.toLowerCase().includes(normalizedQuery) ||
        proc.pid.toString().includes(normalizedQuery) ||
        proc.user.toLowerCase().includes(normalizedQuery) ||
        proc.commandLine.toLowerCase().includes(normalizedQuery)
      );
    });

    return filtered.sort((a, b) => {
      let comparison = 0;
      switch (sortField) {
        case 'pid':
          comparison = a.pid - b.pid;
          break;
        case 'name':
          comparison = a.name.localeCompare(b.name);
          break;
        case 'user':
          comparison = a.user.localeCompare(b.user);
          break;
        case 'cpuPercent':
          comparison = a.cpuPercent - b.cpuPercent;
          break;
        case 'memoryMb':
          comparison = a.memoryMb - b.memoryMb;
          break;
      }
      return sortOrder === 'asc' ? comparison : -comparison;
    });
  }, [processes, query, sortField, sortOrder]);

  // Calculate resource summary
  const cut = totalOnDevice !== null && totalOnDevice > processes.length;
  const resourceSummary = useMemo(() => {
    const totalCpu = processes.reduce((sum, p) => sum + p.cpuPercent, 0);
    const totalMemory = processes.reduce((sum, p) => sum + p.memoryMb, 0);
    return {
      totalProcesses: processes.length,
      totalCpu: formatNumber(Math.min(totalCpu, 100), { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
      totalMemory: formatMemory(totalMemory)
    };
  }, [processes]);

  // Handle sort toggle
  const handleSort = useCallback((field: SortField) => {
    if (sortField === field) {
      setSortOrder(prev => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortOrder('desc');
    }
  }, [sortField]);

  // Handle refresh
  const handleRefresh = useCallback(async () => {
    if (onRefresh) {
      onRefresh();
    }
    // No-op when onRefresh is not provided; process data comes from external props
  }, [onRefresh]);

  const askKill = (proc: Process) => {
    setSelected(keyOf(proc));
    ask({
      title: t('processManager.question.title'),
      message: t('processManager.question.body', { name: proc.name, pid: proc.pid, device: deviceName ?? t('remoteToolsPage.thisDevice') }),
      confirmLabel: t('processManager.killProcess'),
      variant: 'destructive',
      row: keyOf(proc),
      run: async () => {
        if (!onKillProcess) throw new Error(t('processManager.errors.handlerNotConfigured'));
        await onKillProcess(proc.pid, proc.name);
        setSelected(null);
        setExpanded(null);
      },
    });
  };

  // Auto-refresh effect
  useEffect(() => {
    // Not while a process is ended: that reads the list itself, and the question waits for it.
    // Nor while the list is read: a new read makes the running one out of date, and the
    // answer of a device that needs longer than this would never be shown.
    if (!autoRefresh || killing || loading) return;

    const interval = setInterval(() => {
      handleRefresh();
    }, 5000);

    return () => clearInterval(interval);
  }, [autoRefresh, killing, loading, handleRefresh]);

  // Row click handler — fetches full process details on expand
  const handleRowClick = useCallback((proc: Process) => {
    const key = keyOf(proc);
    if (expanded === key) {
      setExpanded(null);
    } else {
      setExpanded(key);
      if (onGetProcess && !processDetails[key]) {
        setDetailLoading(key);
        onGetProcess(proc.pid)
          .then(detail => {
            // The device goes by the number alone, which another process may have by now.
            if (detail.name === proc.name) setProcessDetails(prev => ({ ...prev, [key]: detail }));
          })
          .catch((err) => {
            console.error(`Failed to fetch process details for PID ${proc.pid}:`, err);
          })
          // The row opened next may still wait for its own.
          .finally(() => setDetailLoading(prev => (prev === key ? null : prev)));
      }
    }
    setSelected(key);
  }, [expanded, onGetProcess, processDetails]);

  const refresh = () => { if (!loading) void handleRefresh(); };
  const { retrying, startRetry } = useRetrying(loading);

  const sortHead = { activeSort: sortField, direction: sortOrder, onSort: handleSort, namespace: 'common', className: 'px-4' };

  return (
    <div ref={rootRef} className="rounded-lg border bg-card shadow-xs">
      {/* Header */}
      <div className="border-b bg-muted/40 px-4 py-3">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <Activity className="h-5 w-5 text-muted-foreground" />
            <div>
              <h2 className="text-lg font-semibold">{t('processManager.title')}</h2>
              {deviceName && <p className="text-sm text-muted-foreground">{deviceName}</p>}
            </div>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            {/* Search */}
            <div className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                placeholder={t('processManager.searchPlaceholder')}
                value={query}
                onChange={e => setQuery(e.target.value)}
                className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-56"
              />
            </div>

            {/* Auto-refresh toggle */}
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={e => setAutoRefresh(e.target.checked)}
                className="h-4 w-4 rounded border-border"
              />
              <span className="whitespace-nowrap">{t('processManager.autoRefresh')}</span>
            </label>

            {/* Refresh button */}
            <button
              type="button"
              onClick={refresh}
              aria-disabled={loading || undefined}
              className="flex h-10 items-center gap-2 rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />
              {t('common:actions.refresh')}
            </button>
          </div>
        </div>
      </div>

      {/* Resource Summary — a failed fetch yields no counts, so the tiles must
          not print the zeroes they are initialised with: "Processes 0" next to
          an offline device is the exact misread #4935 is about. */}
      <div className="grid gap-4 border-b px-4 py-3 sm:grid-cols-3" data-testid="processes-tiles">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-muted">
            <Activity className="h-5 w-5 text-muted-foreground" />
          </div>
          <div>
            <p className="text-sm text-muted-foreground">{t('processManager.processes')}</p>
            <p className="text-lg font-semibold">
              {unknown ? '-' : cut
                ? t('processManager.listedOf', { listed: resourceSummary.totalProcesses, total: totalOnDevice })
                : resourceSummary.totalProcesses}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-muted">
            <Cpu className="h-5 w-5 text-muted-foreground" />
          </div>
          <div>
            <p className="text-sm text-muted-foreground">{cut ? t('processManager.listedCpu') : t('processManager.totalCpu')}</p>
            <p className="text-lg font-semibold">
              {unknown ? '-' : `${resourceSummary.totalCpu}%`}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-muted">
            <HardDrive className="h-5 w-5 text-muted-foreground" />
          </div>
          <div>
            <p className="text-sm text-muted-foreground">{cut ? t('processManager.listedMemory') : t('processManager.processMemory')}</p>
            <p className="text-lg font-semibold">
              {unknown ? '-' : resourceSummary.totalMemory}
            </p>
          </div>
        </div>
      </div>

      {/* Process Table */}
      <div className="overflow-hidden">
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y" aria-busy={loading || undefined}>
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="w-8 px-4 py-3" />
                <SortableTh label="PID" sortKey="pid" {...sortHead} />
                <SortableTh label={t('processManager.columns.processName')} sortKey="name" {...sortHead} />
                <SortableTh label={t('common:labels.user')} sortKey="user" {...sortHead} />
                <SortableTh label="CPU %" sortKey="cpuPercent" align="right" {...sortHead} />
                <SortableTh label={t('processManager.columns.memory')} sortKey="memoryMb" align="right" {...sortHead} />
                <th className="px-4 py-3 sm:max-xl:sticky sm:max-xl:right-0 sm:max-xl:bg-[color-mix(in_srgb,var(--color-muted)_40%,var(--color-card))]">{t('common:labels.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {loading && !loadError && processes.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center">
                    <Loader2 className="mx-auto h-6 w-6 animate-spin text-muted-foreground" />
                  </td>
                </tr>
              ) : loadError ? null : processes.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-sm text-muted-foreground">
                    {t('processManager.noData')}
                  </td>
                </tr>
              ) : filteredProcesses.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-sm text-muted-foreground">
                    {t('processManager.noMatches')}
                  </td>
                </tr>
              ) : (
                filteredProcesses.map(proc => (
                  // The key keeps the focus on the same process when a new list moves its row.
                  <Fragment key={keyOf(proc)}>
                    <tr
                      data-focus-row={keyOf(proc)}
                      onClick={() => handleRowClick(proc)}
                      className={cn(
                        'cursor-pointer transition hover:bg-muted/40',
                        selected === keyOf(proc) && 'bg-primary/5',
                        expanded === keyOf(proc) && 'bg-muted/20'
                      )}
                    >
                      <td className="px-4 py-3">
                        <ChevronRight
                          className={cn(
                            'h-4 w-4 text-muted-foreground transition-transform',
                            expanded === keyOf(proc) && 'rotate-90'
                          )}
                        />
                      </td>
                      <td className="px-4 py-3 text-sm font-mono">{proc.pid}</td>
                      <td className="px-4 py-3 text-sm font-medium">
                        <button
                          type="button"
                          data-row={keyOf(proc)}
                          data-focus-first=""
                          aria-expanded={expanded === keyOf(proc)}
                          onClick={e => {
                            e.stopPropagation();
                            handleRowClick(proc);
                          }}
                          className="rounded-sm text-left hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {proc.name}
                        </button>
                      </td>
                      <td className="px-4 py-3 text-sm text-muted-foreground">{proc.user}</td>
                      <td className="px-4 py-3 text-right">
                        <div className="flex items-center justify-end gap-2">
                          <div className="h-2 w-12 overflow-hidden rounded-full bg-muted">
                            <div
                              className={cn(
                                'h-full rounded-full transition-all',
                                proc.cpuPercent > 80
                                  ? 'bg-destructive'
                                  : proc.cpuPercent > 50
                                  ? 'bg-warning'
                                  : 'bg-success',
                                widthPercentClass(Math.min(proc.cpuPercent, 100))
                              )}
                            />
                          </div>
                          <span className="w-12 text-right text-sm">
                            {formatPercent(proc.cpuPercent / 100, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
                          </span>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right text-sm">
                        {formatMemory(proc.memoryMb)}
                      </td>
                      <td className="px-4 py-3 sm:max-xl:sticky sm:max-xl:right-0 sm:max-xl:bg-card">
                        <div className="flex items-center gap-1">
                        <a
                          href={`/alerts/monitors/new#kind=process&processName=${encodeURIComponent(proc.name)}`}
                          onClick={e => e.stopPropagation()}
                          data-testid="monitor-this-process"
                          title={t('processManager.monitorThis')}
                          aria-label={t('rowAction', { action: t('processManager.monitorThis'), name: `${proc.name} (PID ${proc.pid})` })}
                          className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted"
                        >
                          <BellPlus className="h-4 w-4" />
                        </a>
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation();
                            askKill(proc);
                          }}
                          className="flex h-8 w-8 items-center justify-center rounded-md text-destructive-ink hover:bg-destructive/10"
                          title={t('processManager.killProcess')}
                          aria-label={t('rowAction', { action: t('processManager.killProcess'), name: `${proc.name} (PID ${proc.pid})` })}
                        >
                          <X className="h-4 w-4" />
                        </button>
                        </div>
                      </td>
                    </tr>
                    {/* Expanded Details Row */}
                    {expanded === keyOf(proc) && (() => {
                      const detail = processDetails[keyOf(proc)];
                      const isLoading = detailLoading === keyOf(proc);
                      return (
                      <tr data-focus-row={keyOf(proc)} className="bg-muted/10">
                        <td colSpan={7} className="px-4 py-4">
                          {isLoading ? (
                            <div className="flex items-center gap-2 text-sm text-muted-foreground">
                              <Loader2 className="h-4 w-4 animate-spin" />
                              {t('processManager.loadingDetails')}
                            </div>
                          ) : (
                          <div className="grid grid-cols-2 gap-4 text-sm md:grid-cols-4">
                            <div>
                              <p className="text-muted-foreground">{t('processManager.details.commandLine')}</p>
                              <p className="mt-1 break-all font-mono text-xs">
                                {detail?.commandLine || proc.commandLine || '-'}
                              </p>
                            </div>
                            <div>
                              <p className="text-muted-foreground">{t('processManager.details.parentPid')}</p>
                              <p className="mt-1 font-mono">{detail?.parentPid ?? proc.parentPid ?? '-'}</p>
                            </div>
                            <div>
                              <p className="text-muted-foreground">{t('processManager.details.threads')}</p>
                              <p className="mt-1">{detail?.threads ?? proc.threads ?? '-'}</p>
                            </div>
                            <div>
                              <p className="text-muted-foreground">{t('processManager.details.priority')}</p>
                              <p className="mt-1">{detail?.priority ?? proc.priority ?? '-'}</p>
                            </div>
                            {(detail?.startTime || proc.startTime) && (
                              <div>
                                <p className="text-muted-foreground">{t('processManager.details.startTime')}</p>
                                <p className="mt-1">{formatStartTime(detail?.startTime || proc.startTime)}</p>
                              </div>
                            )}
                          </div>
                          )}
                        </td>
                      </tr>
                      );
                    })()}
                  </Fragment>
                ))
              )}
            </tbody>
          </table>
          {/* A failed read shows here and never as an empty list (#4935). Always here,
              so that it is read out once, when it comes. */}
          <div role="status">
            {loadError && (
              <div className="flex flex-col items-center gap-2 px-4 pt-8 text-center">
                <AlertCircle className="h-6 w-6 text-destructive" aria-hidden="true" />
                <p className={cn('text-sm', retrying ? 'text-muted-foreground' : 'text-destructive')}>{retrying ? t('common:states.loading') : loadError}</p>
              </div>
            )}
          </div>
          {loadError && (
            <div className="flex justify-center px-4 pb-8 pt-2">
              <button
                type="button"
                onClick={() => { startRetry(); refresh(); }}
                aria-disabled={loading || undefined}
                className="text-xs text-primary hover:underline aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                {t('common:actions.retry')}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Results count — suppressed on a failed fetch, where "Showing 0 of 0"
          would restate the zero the error pane above is contradicting. */}
      {!unknown && (
        <div className="border-t px-4 py-3">
          <p className="text-sm text-muted-foreground">
            {cut ? (
              <span data-testid="processes-coverage">
                {t('processManager.listCut', { shown: filteredProcesses.length, listed: processes.length, total: totalOnDevice })}
              </span>
            ) : t('processManager.showing', { shown: filteredProcesses.length, total: processes.length })}
          </p>
        </div>
      )}

      {question}
    </div>
  );
}
