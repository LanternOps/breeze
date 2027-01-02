import { Fragment, useEffect, useState, useMemo, useCallback, useRef } from 'react';
import {
  Search,
  RefreshCw,
  Play,
  Square,
  ChevronRight,
  AlertCircle,
  Loader2,
  Monitor,
  BellPlus,
  ChevronLeft
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { SortableTh } from '../shared/SortableTh';
import { useListFocus } from '../shared/list/useListFocus';
import { useRetrying } from './useRetrying';
import { keepFocus, useBusyRows, useDeviceQuestion } from './useDeviceQuestion';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';

export type ServiceStatus = 'Running' | 'Stopped' | 'Paused' | 'Starting' | 'Stopping' | 'Failed' | 'Unknown';
export type StartupType = 'Automatic' | 'Manual' | 'Disabled' | 'Automatic (Delayed)' | 'Masked' | 'Unknown';

export type WindowsService = {
  name: string;
  displayName: string;
  status: ServiceStatus;
  startupType: StartupType;
  account: string;
  description?: string;
  path?: string;
  dependencies?: string[];
};

export type ServicesManagerProps = {
  deviceId: string;
  deviceName?: string;
  deviceOs?: 'windows' | 'macos' | 'linux';
  services?: WindowsService[];
  loading?: boolean;
  /**
   * Reason the last service-list fetch failed, or null/undefined for none.
   * Rendered INSTEAD of the empty state so an offline device's 503 can never
   * fall through and read as "No Services Available" (mirrors ProcessManager
   * post-#4935).
   */
  loadError?: string | null;
  /** The device has more services than it listed. */
  cut?: boolean;
  onRefresh?: () => void;
  /** These end once the list was read again. */
  onStartService?: (name: string, displayName: string) => Promise<void>;
  onStopService?: (name: string, displayName: string) => Promise<void>;
  onRestartService?: (name: string, displayName: string) => Promise<void>;
  onChangeStartupType?: (name: string, startupType: string) => Promise<void>;
};

type SortField = 'name' | 'displayName' | 'status' | 'startupType' | 'account';
type SortDirection = 'asc' | 'desc';

const statusColors: Record<ServiceStatus, string> = {
  Running: 'bg-success/15 text-success border-success/30',
  Stopped: 'bg-destructive/15 text-destructive border-destructive/30',
  Paused: 'bg-warning/15 text-warning border-warning/30',
  Starting: 'bg-blue-500/20 text-blue-700 border-blue-500/40',
  Stopping: 'bg-blue-500/20 text-blue-700 border-blue-500/40',
  Failed: 'bg-destructive/15 text-destructive border-destructive/30',
  Unknown: 'bg-muted text-muted-foreground border-border'
};

const statusLabelKeys: Record<ServiceStatus, string> = {
  Running: 'servicesManager.status.running',
  Stopped: 'servicesManager.status.stopped',
  Paused: 'servicesManager.status.paused',
  Starting: 'servicesManager.status.starting',
  Stopping: 'servicesManager.status.stopping',
  Failed: 'servicesManager.status.failed',
  Unknown: 'servicesManager.status.unknown'
};

const startupTypeColors: Record<StartupType, string> = {
  Automatic: 'bg-success/15 text-success border-success/30',
  'Automatic (Delayed)': 'bg-success/15 text-success border-success/30',
  Manual: 'bg-muted text-muted-foreground border-border',
  Disabled: 'bg-destructive/15 text-destructive border-destructive/30',
  Masked: 'bg-destructive/15 text-destructive border-destructive/30',
  Unknown: 'bg-muted text-muted-foreground border-border'
};

const startupTypeLabelKeys: Record<StartupType, string> = {
  Automatic: 'servicesManager.startupTypes.automatic',
  'Automatic (Delayed)': 'servicesManager.startupTypes.automaticDelayed',
  Manual: 'servicesManager.startupTypes.manual',
  Disabled: 'servicesManager.startupTypes.disabled',
  Masked: 'servicesManager.startupTypes.masked',
  Unknown: 'servicesManager.startupTypes.unknown'
};

const startupTypeOptions: StartupType[] = ['Automatic', 'Automatic (Delayed)', 'Manual', 'Disabled'];

// The Breeze agent's own service name per platform
export const AGENT_SERVICE_NAMES = new Set([
  'breezeagent',       // Windows (case-insensitive match)
  'breeze-agent',      // Linux systemd
  'com.breeze.agent',  // macOS launchd
]);

export function isAgentService(name: string): boolean {
  return AGENT_SERVICE_NAMES.has(name.toLowerCase());
}

// The agent refuses Stop on its watchdog service on every platform (#13357,
// #13428): the watchdog restarts the agent when it stops responding. Restart is
// still allowed. Mirrors stopProtectedService in
// agent/internal/remote/tools/services.go; each OS matches only its own name.
const STOP_PROTECTED_WATCHDOG_NAMES: Record<'windows' | 'macos' | 'linux', readonly string[]> = {
  windows: ['breezewatchdog'],
  linux: ['breeze-watchdog', 'breeze-watchdog.service'],
  macos: ['com.breeze.watchdog'],
};

function isStopProtectedWatchdog(name: string, os: 'windows' | 'macos' | 'linux'): boolean {
  return STOP_PROTECTED_WATCHDOG_NAMES[os]?.includes(name.toLowerCase()) ?? false;
}

export default function ServicesManager({
  deviceId,
  deviceName,
  deviceOs = 'windows',
  services = [],
  loading = false,
  loadError,
  cut = false,
  onRefresh,
  onStartService,
  onStopService,
  onRestartService,
  onChangeStartupType
}: ServicesManagerProps) {
  const { t } = useTranslation('remote');
  const device = deviceName ?? t('remoteToolsPage.thisDevice');
  // On systemd, "Disabled" only means "not started at boot", so a manual start
  // still works; Windows refuses to start a disabled service and launchd
  // refuses to load a disabled daemon. systemd refuses to start or restart a
  // masked unit at all (#13357).
  const startBlocked = (service: WindowsService) =>
    service.startupType === 'Masked' ||
    (deviceOs !== 'linux' && service.startupType === 'Disabled');
  const startTitle = (service: WindowsService, label: string) =>
    service.startupType === 'Masked' ? t('servicesManager.cannotStartMasked') : label;
  // No counts while there is nothing to count: not read yet, or not readable.
  const unknown = Boolean(loadError) || (loading && services.length === 0);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'Running' | 'Stopped' | 'Failed'>('all');
  const [sortField, setSortField] = useState<SortField>('displayName');
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
  const [expandedService, setExpandedService] = useState<string | null>(null);
  const [busy, markBusy] = useBusyRows();
  const rootRef = useRef<HTMLDivElement>(null);
  const { ask, dialog: question } = useDeviceQuestion(rootRef);
  useListFocus(rootRef, t('servicesManager.title'));
  // The button that was pressed can be off once the action has ended.
  const wasBusy = useRef(busy);
  useEffect(() => {
    for (const row of wasBusy.current) if (!busy.has(row)) keepFocus(rootRef.current, row);
    wasBusy.current = busy;
  }, [busy]);
  const [chosenPage, setCurrentPage] = useState(1);
  const pageSize = 10;

  // Filter and sort services
  const filteredServices = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();

    let result = services.filter(service => {
      const matchesQuery =
        normalizedQuery.length === 0 ||
        service.name.toLowerCase().includes(normalizedQuery) ||
        service.displayName.toLowerCase().includes(normalizedQuery);

      const matchesStatus =
        statusFilter === 'all' || service.status === statusFilter;

      return matchesQuery && matchesStatus;
    });

    // Sort
    result = [...result].sort((a, b) => {
      let comparison = 0;
      const aValue = a[sortField];
      const bValue = b[sortField];

      if (typeof aValue === 'string' && typeof bValue === 'string') {
        comparison = aValue.localeCompare(bValue);
      }

      return sortDirection === 'asc' ? comparison : -comparison;
    });

    return result;
  }, [services, query, statusFilter, sortField, sortDirection]);

  // Pagination
  const totalPages = Math.ceil(filteredServices.length / pageSize);
  // A new list can have fewer pages than the one that is open.
  const currentPage = Math.min(chosenPage, Math.max(totalPages, 1));
  const startIndex = (currentPage - 1) * pageSize;
  const paginatedServices = filteredServices.slice(startIndex, startIndex + pageSize);

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDirection(prev => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
  };

  // Starting does no harm, so it does not ask. The page tells what came of it.
  const handleStart = async (service: WindowsService) => {
    if (busy.has(service.name)) return;
    markBusy(service.name, true);
    try {
      await onStartService?.(service.name, service.displayName);
    } catch (error) {
      console.error('Failed to start service:', error);
    } finally {
      markBusy(service.name, false);
    }
  };

  const askStop = (service: WindowsService) => ask({
    title: t('servicesManager.question.stopTitle'),
    message: t('servicesManager.question.stopBody', { service: service.displayName, device }),
    confirmLabel: t('servicesManager.stopService'),
    variant: 'destructive',
    row: service.name,
    run: async () => { await onStopService?.(service.name, service.displayName); },
  });

  const askRestart = (service: WindowsService) => ask({
    title: t('servicesManager.question.restartTitle'),
    message: isAgentService(service.name)
      ? t('servicesManager.agentRestartConfirm', { device })
      : t('servicesManager.question.restartBody', { service: service.displayName, device }),
    confirmLabel: t('servicesManager.restartService'),
    variant: 'warning',
    row: service.name,
    run: async () => { await onRestartService?.(service.name, service.displayName); },
  });

  const handleStartupTypeChange = useCallback(
    async (serviceName: string, newStartupType: string) => {
      if (!onChangeStartupType || busy.has(serviceName)) return;

      markBusy(serviceName, true);
      try {
        await onChangeStartupType(serviceName, newStartupType);
      } catch (error) {
        console.error('Failed to change startup type:', error);
      } finally {
        markBusy(serviceName, false);
      }
    },
    [onChangeStartupType, busy, markBusy]
  );

  const toggleExpanded = (serviceName: string) => {
    setExpandedService(prev => (prev === serviceName ? null : serviceName));
  };

  /**
   * A button of a row. While an action runs on the service its buttons stay, so
   * that the pressed one keeps the focus; only after it is one really off.
   */
  const rowButton = (service: WindowsService, action: string, title: string, off: boolean) => {
    const running = busy.has(service.name);
    return {
      'aria-label': t('rowAction', { action, name: service.displayName }),
      title: running ? undefined : title,
      disabled: off && !running,
      'aria-disabled': running || undefined,
      className: 'flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted disabled:cursor-not-allowed disabled:opacity-30 aria-disabled:cursor-not-allowed aria-disabled:opacity-30',
    };
  };

  const refresh = () => { if (!loading) onRefresh?.(); };
  const { retrying, startRetry } = useRetrying(loading);

  const sortHead = { activeSort: sortField, direction: sortDirection, onSort: handleSort, namespace: 'common', className: 'px-4' };

  return (
    <div ref={rootRef} className="rounded-lg border bg-card p-6 shadow-xs">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          <Monitor className="h-5 w-5 text-muted-foreground" />
          <div>
            <h2 className="text-lg font-semibold">{t('servicesManager.title')}</h2>
            {/* A failed fetch must not report counts that were never
                actually fetched (same fix as ProcessManager's tiles, #4935):
                the table says what is the matter. */}
            {!unknown && (
              <p className="text-sm text-muted-foreground">
                {cut
                  ? t('servicesManager.summaryCut', { shown: filteredServices.length, device })
                  : t('servicesManager.summary', { shown: filteredServices.length, total: services.length, device })}
              </p>
            )}
            {cut && !unknown && (
              <p className="text-sm text-muted-foreground" data-testid="services-coverage">
                {t('servicesManager.listCut', { listed: services.length })}
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          {/* Search */}
          <div className="relative">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="search"
              placeholder={t('servicesManager.searchPlaceholder')}
              value={query}
              onChange={e => {
                setQuery(e.target.value);
                setCurrentPage(1);
              }}
              className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-56"
            />
          </div>

          {/* Status Filter */}
          <select
            value={statusFilter}
            onChange={e => {
              setStatusFilter(e.target.value as typeof statusFilter);
              setCurrentPage(1);
            }}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-32"
          >
            <option value="all">{t('servicesManager.allStatus')}</option>
            <option value="Running">{t('servicesManager.status.running')}</option>
            <option value="Stopped">{t('servicesManager.status.stopped')}</option>
            <option value="Failed">{t('servicesManager.status.failed')}</option>
          </select>

          {/* Refresh Button */}
          <button
            type="button"
            onClick={refresh}
            aria-disabled={loading || undefined}
            // Its text is not drawn on a phone.
            aria-label={t('common:actions.refresh')}
            className="flex h-10 items-center justify-center gap-2 rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />
            <span className="hidden sm:inline">{t('common:actions.refresh')}</span>
          </button>
        </div>
      </div>

      {question}

      {/* Table */}
      <div className="mt-6 overflow-x-auto rounded-md border">
        <table className="min-w-full divide-y" aria-busy={loading || undefined}>
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="w-8 px-4 py-3"></th>
              <SortableTh label={t('common:labels.name')} sortKey="name" {...sortHead} />
              <SortableTh label={t('servicesManager.displayName')} sortKey="displayName" {...sortHead} />
              <SortableTh label={t('common:labels.status')} sortKey="status" {...sortHead} />
              <SortableTh label={t('servicesManager.startup')} sortKey="startupType" {...sortHead} />
              <SortableTh label={t('servicesManager.account')} sortKey="account" {...sortHead} />
              <th className="px-4 py-3 sm:max-xl:sticky sm:max-xl:right-0 sm:max-xl:bg-[color-mix(in_srgb,var(--color-muted)_40%,var(--color-card))]">{t('common:labels.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {loading && !loadError && services.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-12 text-center">
                  <Loader2 className="mx-auto h-6 w-6 animate-spin text-muted-foreground" />
                  <p className="mt-2 text-sm text-muted-foreground">{t('servicesManager.loading')}</p>
                </td>
              </tr>
            ) : loadError ? null : paginatedServices.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-12 text-center">
                  <Monitor className="mx-auto h-8 w-8 text-muted-foreground/50" />
                  <p className="mt-2 text-sm font-medium text-muted-foreground">
                    {services.length === 0
                      ? t('servicesManager.noServicesAvailable')
                      : t('servicesManager.noServicesFound')}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground/70">
                    {services.length === 0
                      ? t('servicesManager.refreshHint')
                      : t('servicesManager.adjustHint')}
                  </p>
                </td>
              </tr>
            ) : (
              paginatedServices.map(service => (
                <Fragment key={service.name}>
                  <tr
                    data-focus-row={service.name}
                    onClick={() => toggleExpanded(service.name)}
                    className="cursor-pointer transition hover:bg-muted/40"
                  >
                    <td className="px-4 py-3">
                      <ChevronRight
                        className={cn(
                          'h-4 w-4 text-muted-foreground transition-transform',
                          expandedService === service.name && 'rotate-90'
                        )}
                      />
                    </td>
                    <td className="px-4 py-3 text-sm font-mono">{service.name}</td>
                    <td className="px-4 py-3 text-sm font-medium">
                      <button
                        type="button"
                        data-row={service.name}
                        data-focus-first=""
                        aria-expanded={expandedService === service.name}
                        onClick={e => {
                          e.stopPropagation();
                          toggleExpanded(service.name);
                        }}
                        className="rounded-sm text-left hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {service.displayName}
                      </button>
                    </td>
                    <td className="px-4 py-3 text-sm">
                      <span
                        className={cn(
                          'inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium',
                          statusColors[service.status]
                        )}
                      >
                        {t(/* i18n-dynamic */ statusLabelKeys[service.status])}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-sm">
                      <span
                        className={cn(
                          'inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium',
                          startupTypeColors[service.startupType]
                        )}
                      >
                        {t(/* i18n-dynamic */ startupTypeLabelKeys[service.startupType])}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">{service.account}</td>
                    <td className="px-4 py-3 sm:max-xl:sticky sm:max-xl:right-0 sm:max-xl:bg-card" onClick={e => e.stopPropagation()}>
                      <div className="flex items-center gap-1">
                        <a
                          href={`/alerts/monitors/new#kind=service&serviceName=${encodeURIComponent(service.name)}`}
                          data-testid="monitor-this-service"
                          title={t('servicesManager.monitorThis')}
                          aria-label={t('rowAction', { action: t('servicesManager.monitorThis'), name: service.displayName })}
                          className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
                        >
                          <BellPlus className="h-4 w-4 text-muted-foreground" />
                        </a>

                        {/* Start Button */}
                        <button
                          type="button"
                          onClick={() => void handleStart(service)}
                          {...rowButton(
                            service,
                            t('servicesManager.startService'),
                            startTitle(service, t('servicesManager.startService')),
                            service.status === 'Running' || startBlocked(service),
                          )}
                        >
                          {busy.has(service.name)
                            ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                            : <Play className="h-4 w-4 text-green-600" />}
                        </button>

                        {/* Stop Button */}
                        <button
                          type="button"
                          onClick={() => { if (!busy.has(service.name)) askStop(service); }}
                          {...rowButton(
                            service,
                            t('servicesManager.stopService'),
                            isAgentService(service.name)
                              ? t('servicesManager.agentStopBlocked')
                              : isStopProtectedWatchdog(service.name, deviceOs)
                                ? t('servicesManager.cannotStopWatchdog')
                                : t('servicesManager.stopService'),
                            service.status === 'Stopped' ||
                              isAgentService(service.name) ||
                              isStopProtectedWatchdog(service.name, deviceOs),
                          )}
                        >
                          <Square className="h-4 w-4 text-red-600" />
                        </button>

                        {/* Restart Button */}
                        <button
                          type="button"
                          onClick={() => { if (!busy.has(service.name)) askRestart(service); }}
                          {...rowButton(
                            service,
                            t('servicesManager.restartService'),
                            startTitle(service, t('servicesManager.restartService')),
                            service.status === 'Stopped' || startBlocked(service),
                          )}
                        >
                          <RefreshCw className="h-4 w-4 text-blue-600" />
                        </button>
                      </div>
                    </td>
                  </tr>

                  {/* Expanded Details Panel */}
                  {expandedService === service.name && (
                    <tr data-focus-row={service.name} className="bg-muted/20">
                      <td colSpan={7} className="px-4 py-4">
                        <div className="grid gap-4 sm:grid-cols-2">
                          {/* Description */}
                          <div>
                            <h4 className="text-xs font-semibold uppercase text-muted-foreground">
                              {t('common:labels.description')}
                            </h4>
                            <p className="mt-1 text-sm">
                              {service.description || t('servicesManager.noDescription')}
                            </p>
                          </div>

                          {/* Executable Path */}
                          <div>
                            <h4 className="text-xs font-semibold uppercase text-muted-foreground">
                              {t('servicesManager.executablePath')}
                            </h4>
                            <p className="mt-1 break-all font-mono text-xs">
                              {service.path || 'N/A'}
                            </p>
                          </div>

                          {/* Dependencies: nothing is said unless the device sent them */}
                          {service.dependencies && service.dependencies.length > 0 && (
                            <div>
                              <h4 className="text-xs font-semibold uppercase text-muted-foreground">
                                {t('servicesManager.dependencies')}
                              </h4>
                              <div className="mt-1 flex flex-wrap gap-1">
                                {service.dependencies.map(dep => (
                                  <span
                                    key={dep}
                                    className="rounded bg-muted px-2 py-0.5 text-xs"
                                  >
                                    {dep}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}

                          {/* Change Startup Type: a select only when a handler is wired */}
                          {onChangeStartupType ? (
                            <div className="sm:col-span-2">
                              <h4 className="text-xs font-semibold uppercase text-muted-foreground">
                                {t('servicesManager.changeStartupType')}
                              </h4>
                              <div className="mt-2 flex items-center gap-2">
                                <select
                                  value={service.startupType}
                                  onChange={e => handleStartupTypeChange(service.name, e.target.value)}
                                  aria-label={t('rowAction', { action: t('servicesManager.changeStartupType'), name: service.displayName })}
                                  aria-disabled={busy.has(service.name) || undefined}
                                  className="h-9 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                                >
                                  {(startupTypeOptions.includes(service.startupType)
                                    ? startupTypeOptions
                                    : [service.startupType, ...startupTypeOptions]
                                  ).map(option => (
                                    <option key={option} value={option}>
                                      {t(/* i18n-dynamic */ startupTypeLabelKeys[option])}
                                    </option>
                                  ))}
                                </select>
                                {busy.has(service.name) && (
                                  <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                                )}
                              </div>
                            </div>
                          ) : (
                            <div className="sm:col-span-2">
                              <h4 className="text-xs font-semibold uppercase text-muted-foreground">
                                {t('servicesManager.startup')}
                              </h4>
                              <p className="mt-2 text-sm" data-testid="service-startup-type">
                                {t(/* i18n-dynamic */ startupTypeLabelKeys[service.startupType])}
                              </p>
                            </div>
                          )}
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))
            )}
          </tbody>
        </table>
        {/* A failed read shows here and never as an empty list (#4935). Always here,
            so that it is read out once, when it comes. */}
        <div role="status">
          {loadError && (
            <div className="flex flex-col items-center gap-2 px-4 pt-12 text-center">
              <AlertCircle className="h-8 w-8 text-destructive" aria-hidden="true" />
              <p className={cn('text-sm', retrying ? 'text-muted-foreground' : 'text-destructive')}>{retrying ? t('common:states.loading') : loadError}</p>
            </div>
          )}
        </div>
        {loadError && (
          <div className="flex justify-center px-4 pb-12 pt-2">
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

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="mt-4 flex items-center justify-between">
          <p className="text-sm text-muted-foreground">
            {t('servicesManager.showing', { start: startIndex + 1, end: Math.min(startIndex + pageSize, filteredServices.length), total: filteredServices.length })}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setCurrentPage(Math.max(1, currentPage - 1))}
              aria-disabled={currentPage === 1 || undefined}
              aria-label={t('common:actions.previousPage')}
              className="flex h-9 w-9 items-center justify-center rounded-md border hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-sm">
              {t('servicesManager.page', { current: currentPage, total: totalPages })}
            </span>
            <button
              type="button"
              onClick={() => setCurrentPage(Math.min(totalPages, currentPage + 1))}
              aria-disabled={currentPage === totalPages || undefined}
              aria-label={t('common:actions.nextPage')}
              className="flex h-9 w-9 items-center justify-center rounded-md border hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
