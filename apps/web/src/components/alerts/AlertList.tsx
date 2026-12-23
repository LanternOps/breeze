import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import {
  Search,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  CheckCircle,
  XCircle,
  Bell,
  BellOff,
  MoreHorizontal,
  Calendar,
  GitBranch,
  Activity,
  SlidersHorizontal,
  X,
  Loader2
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { usePermissions } from '../../lib/permissions';
import { FilterSelect } from '../shared/FilterSelect';
import {
  severityConfig,
  statusConfig,
  formatRelativeTime,
  type AlertSeverity,
  type AlertStatus,
} from './alertConfig';
import {
  formatAnomalyConfidence,
  formatAnomalyType,
  type MetricAnomalyAlertContext,
} from './alertMlContext';
import type { AlertAiVerdictSummaryDto } from '@breeze/shared';
import AlertVerdictBadge, { submitVerdictFeedback } from './AlertVerdictBadge';
import AlertSubjectChip, { isDeviceAlert, type AlertSubjectFields } from './AlertSubjectChip';
import { EntityLink } from '@/components/shared/EntityLink';
import { DeviceCell } from '@/components/shared/list';
import AlertSuppressedUntil from './AlertSuppressedUntil';
import ResolveButton from './ResolveButton';

export type { AlertSeverity, AlertStatus };

export type Alert = AlertSubjectFields & {
  id: string;
  title: string;
  message: string;
  severity: AlertSeverity;
  status: AlertStatus;
  deviceId: string | null;
  deviceName: string;
  deviceHostname?: string | null;
  ruleId?: string;
  ruleName?: string;
  // Non-null when this alert was raised by a rule compiled from a monitor
  // definition (#5287) — AlertDetails links back to the monitor from here.
  monitorId?: string | null;
  triggeredAt: string;
  acknowledgedAt?: string;
  acknowledgedBy?: string;
  // Display name for acknowledgedBy/resolvedBy, resolved server-side (#3966).
  // `null` means the id no longer resolves to a user (deleted account) — render
  // a generic label, never the raw UUID.
  acknowledgedByName?: string | null;
  resolvedAt?: string;
  resolvedBy?: string;
  resolvedByName?: string | null;
  // Why/how it resolved (#13577): stored note + machine reason, e.g. 'source_retired'.
  resolutionNote?: string | null;
  resolutionReason?: string | null;
  // Set while suppressed: the end of the suppression, null = no end.
  suppressedUntil?: string | null;
  context?: Record<string, unknown>;
  contextData?: Record<string, unknown>;
  anomalyContext?: MetricAnomalyAlertContext | null;
  correlationGroupId?: string | null;
  correlationRole?: string | null;
  correlationGroupStatus?: string | null;
  correlationMemberCount?: number;
  correlationChildCount?: number;
  noiseReductionPercent?: number | null;
  orgId?: string | null;
  orgName?: string | null;
  // Phase 2 wave P2-1 (alert verdicts), Task 15. Null when the alert has no
  // verdict yet (or the org has AI agents disabled); undefined for callers
  // that never populate it (rule/template preview lists) — both render the
  // same em-dash cell.
  aiVerdict?: AlertAiVerdictSummaryDto | null;
};

/**
 * Filter + page state of a server-filtered list (#12324). `status` and
 * `deviceId` use 'all' for no filter, `dateRange` is 'all' | '1h' | '24h' |
 * '7d' | '30d', `page` is 1-based.
 */
export type AlertListQuery = {
  search: string;
  status: string;
  severity: AlertSeverity[];
  deviceId: string;
  dateRange: string;
  page: number;
};

export const DEFAULT_ALERT_LIST_QUERY: AlertListQuery = {
  search: '',
  status: 'all',
  severity: [],
  deviceId: 'all',
  dateRange: 'all',
  page: 1,
};

export type AlertListServerMode = {
  query: AlertListQuery;
  /** Takes an updater so several changes in one handler compose. */
  onQueryChange: (update: (prev: AlertListQuery) => AlertListQuery) => void;
  /** Matching alerts across every page (`pagination.total`). */
  total: number;
};

type AlertListProps = {
  alerts: Alert[];
  devices?: { id: string; name: string }[];
  onSelect?: (alert: Alert) => void;
  onAcknowledge?: (alert: Alert) => void;
  onResolve?: (alert: Alert) => void;
  onSuppress?: (alert: Alert) => void;
  onUnsuppress?: (alert: Alert) => void;
  onDismiss?: (alert: Alert) => void;
  onBulkAction?: (action: string, alerts: Alert[]) => void;
  /** Alerts a bulk action is done with; a new array takes them out of the selection. */
  bulkDone?: readonly string[];
  actionsBlocked?: boolean;
  /** A bulk action is running; a second one would not be sent. */
  bulkSubmitting?: boolean;
  /** Alerts with a request in flight; their rows show a spinner in place of the actions. */
  submittingIds?: ReadonlySet<string>;
  pageSize?: number;
  alertCorrelationDisabled?: boolean;
  /** Fleet (All-organizations) view: show which org each alert belongs to. */
  showOrgColumn?: boolean;
  /**
   * Phase 2 wave P2-1 (alert verdicts), Task 15. Controlled — the actual
   * `GET /alerts?hideAiNoise=true` refetch is owned by the caller (AlertsPage
   * fetches ALL alerts once and every other filter here is client-side, but
   * "AI noise" classification is a server-side judgment call this component
   * has no basis to reproduce). Both optional so every other AlertList caller
   * (rule/template preview, correlated groups) is unaffected.
   */
  hideAiNoise?: boolean;
  onHideAiNoiseChange?: (value: boolean) => void;
  /** Seed for the status filter (from the `#status=` hash). Single value. */
  initialStatus?: AlertStatus;
  /** Seed for the multi-value severity filter (from the `#severity=a,b` hash). */
  initialSeverity?: AlertSeverity[];
  /**
   * Server-filtered mode (#12324, the Alerts page). The caller owns the
   * filters and page in `server.query`, fetches with them, and passes in one
   * already-filtered page as `alerts`; this component then neither filters
   * nor slices. Without it (correlated groups, previews) every filter stays
   * client-side over `alerts`. `initialStatus`/`initialSeverity` are ignored
   * here — the caller seeds `server.query`.
   */
  server?: AlertListServerMode;
};

export default function AlertList({
  alerts,
  devices = [],
  onSelect,
  onAcknowledge,
  onResolve,
  onSuppress,
  onUnsuppress,
  onDismiss,
  onBulkAction,
  bulkDone,
  actionsBlocked = false,
  bulkSubmitting = false,
  submittingIds,
  pageSize = 25,
  alertCorrelationDisabled = false,
  showOrgColumn = false,
  hideAiNoise = false,
  onHideAiNoiseChange,
  initialStatus,
  initialSeverity,
  server
}: AlertListProps) {
  const { t } = useTranslation('alerts');
  const [localQuery, setLocalQuery] = useState('');
  const [localStatusFilter, setLocalStatusFilter] = useState<string>(initialStatus ?? 'all');
  const [localSeverityFilter, setLocalSeverityFilter] = useState<AlertSeverity[]>(initialSeverity ?? []);
  // Re-seed when the hash changes after mount (client-side navigation).
  const initialSeverityKey = (initialSeverity ?? []).join(',');
  const firstSeed = useRef(true);
  useEffect(() => {
    if (firstSeed.current) {
      firstSeed.current = false;
      return;
    }
    if (server) return;
    setStatusFilter(initialStatus ?? 'all');
    setSeverityFilter(initialSeverityKey ? (initialSeverityKey.split(',') as AlertSeverity[]) : []);
    setCurrentPage(1);
  }, [initialStatus, initialSeverityKey]);
  const [localDeviceFilter, setLocalDeviceFilter] = useState<string>('all');
  const [localDateRangeFilter, setLocalDateRangeFilter] = useState<string>('all');
  const [localCurrentPage, setLocalCurrentPage] = useState(1);

  // In server mode every filter reads from and writes to `server.query`.
  // Writes go through the caller's updater so a filter change followed by
  // `setCurrentPage(1)` in the same handler composes instead of the second
  // write clobbering the first.
  const query = server ? server.query.search : localQuery;
  const statusFilter = server ? server.query.status : localStatusFilter;
  const severityFilter = server ? server.query.severity : localSeverityFilter;
  const deviceFilter = server ? server.query.deviceId : localDeviceFilter;
  const dateRangeFilter = server ? server.query.dateRange : localDateRangeFilter;
  const currentPage = server ? server.query.page : localCurrentPage;
  const patchServerQuery = (patch: (prev: AlertListQuery) => Partial<AlertListQuery>) =>
    server?.onQueryChange(prev => ({ ...prev, ...patch(prev) }));
  const setQuery = (value: string) => server ? patchServerQuery(() => ({ search: value })) : setLocalQuery(value);
  const setStatusFilter = (value: string) => server ? patchServerQuery(() => ({ status: value })) : setLocalStatusFilter(value);
  const setSeverityFilter = (value: AlertSeverity[] | ((prev: AlertSeverity[]) => AlertSeverity[])) => server
    ? patchServerQuery(prev => ({ severity: typeof value === 'function' ? value(prev.severity) : value }))
    : setLocalSeverityFilter(value);
  const setDeviceFilter = (value: string) => server ? patchServerQuery(() => ({ deviceId: value })) : setLocalDeviceFilter(value);
  const setDateRangeFilter = (value: string) => server ? patchServerQuery(() => ({ dateRange: value })) : setLocalDateRangeFilter(value);
  const setCurrentPage = (value: number | ((prev: number) => number)) => server
    ? patchServerQuery(prev => ({ page: typeof value === 'function' ? value(prev.page) : value }))
    : setLocalCurrentPage(value);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const { can } = usePermissions();
  // UX gate only — mirrors requirePermission on the /alerts/:id/* routes.
  const canAck = can('alerts', 'acknowledge');
  const canWrite = can('alerts', 'write');
  const [bulkMenuOpen, setBulkMenuOpen] = useState(false);
  const [filtersExpanded, setFiltersExpanded] = useState(false);

  const hasActiveFilters = statusFilter !== 'all' || severityFilter.length > 0 || deviceFilter !== 'all' || dateRangeFilter !== 'all' || hideAiNoise;
  const activeFilterCount =
    [statusFilter, deviceFilter, dateRangeFilter].filter(f => f !== 'all').length +
    (severityFilter.length > 0 ? 1 : 0) +
    (hideAiNoise ? 1 : 0);

  const filteredAlerts = useMemo(() => {
    // Server mode: `alerts` is already the filtered page.
    if (server) return alerts;
    const normalizedQuery = query.trim().toLowerCase();

    return alerts.filter(alert => {
      const matchesQuery =
        normalizedQuery.length === 0
          ? true
          : alert.title.toLowerCase().includes(normalizedQuery) ||
            alert.message.toLowerCase().includes(normalizedQuery) ||
            (alert.subjectName || alert.ownerLabel || alert.deviceName || '').toLowerCase().includes(normalizedQuery);
      // "All Status" still hides dismissed alerts — they're permanently closed
      // and only show when the Dismissed filter is selected explicitly.
      const matchesStatus = statusFilter === 'all' ? alert.status !== 'dismissed' : alert.status === statusFilter;
      const matchesSeverity = severityFilter.length === 0 ? true : severityFilter.includes(alert.severity);
      const matchesDevice = deviceFilter === 'all' ? true : isDeviceAlert(alert) && alert.deviceId === deviceFilter;

      let matchesDateRange = true;
      if (dateRangeFilter !== 'all') {
        const alertDate = new Date(alert.triggeredAt);
        const now = new Date();
        const diffMs = now.getTime() - alertDate.getTime();
        const diffHours = diffMs / (1000 * 60 * 60);

        switch (dateRangeFilter) {
          case '1h':
            matchesDateRange = diffHours <= 1;
            break;
          case '24h':
            matchesDateRange = diffHours <= 24;
            break;
          case '7d':
            matchesDateRange = diffHours <= 24 * 7;
            break;
          case '30d':
            matchesDateRange = diffHours <= 24 * 30;
            break;
        }
      }

      return matchesQuery && matchesStatus && matchesSeverity && matchesDevice && matchesDateRange;
    });
  }, [alerts, server, query, statusFilter, severityFilter, deviceFilter, dateRangeFilter]);

  useEffect(() => {
    setSelectedIds(previous => new Set([...previous].filter(id => !actionsBlocked && filteredAlerts.some(a => a.id === id))));
    if (actionsBlocked) setBulkMenuOpen(false);
  }, [actionsBlocked, filteredAlerts]);

  useEffect(() => {
    if (!bulkDone?.length) return;
    setSelectedIds(previous => new Set([...previous].filter(id => !bulkDone.includes(id))));
  }, [bulkDone]);

  const matchingCount = server ? server.total : filteredAlerts.length;
  const totalPages = Math.ceil(matchingCount / pageSize);
  const startIndex = (currentPage - 1) * pageSize;
  const paginatedAlerts = server ? filteredAlerts : filteredAlerts.slice(startIndex, startIndex + pageSize);

  const handleSelectAll = (checked: boolean) => {
    if (actionsBlocked) return;
    if (checked) {
      setSelectedIds(new Set(paginatedAlerts.map(a => a.id)));
    } else {
      setSelectedIds(new Set());
    }
  };

  const handleSelectOne = (id: string, checked: boolean) => {
    if (actionsBlocked) return;
    const newSet = new Set(selectedIds);
    if (checked) {
      newSet.add(id);
    } else {
      newSet.delete(id);
    }
    setSelectedIds(newSet);
  };

  const handleBulkAction = (action: string) => {
    if (actionsBlocked) return;
    const selected = filteredAlerts.filter(a => selectedIds.has(a.id));
    if (selected.length) onBulkAction?.(action, selected);
    // The selection stays: the action may ask first, and Cancel or a refusal
    // must not cost it. `bulkDone` ends it.
    setBulkMenuOpen(false);
  };

  const clearFilters = () => {
    setQuery('');
    setStatusFilter('all');
    setSeverityFilter([]);
    setDeviceFilter('all');
    setDateRangeFilter('all');
    onHideAiNoiseChange?.(false);
    setCurrentPage(1);
  };

  const allSelected =
    paginatedAlerts.length > 0 && paginatedAlerts.every(a => selectedIds.has(a.id));
  const someSelected = paginatedAlerts.some(a => selectedIds.has(a.id));

  const availableDevices = useMemo(() => {
    if (server) {
      // The loaded page holds only the matching alerts, so deriving the list
      // from it alone would shrink it to the selected device. Start from the
      // caller's device list and add any device seen on the page.
      const deviceMap = new Map(devices.map(d => [d.id, d.name]));
      alerts.forEach(a => {
        if (isDeviceAlert(a) && !deviceMap.has(a.deviceId)) deviceMap.set(a.deviceId, a.deviceName);
      });
      return Array.from(deviceMap.entries()).map(([id, name]) => ({ id, name }));
    }
    if (!alerts.some(isDeviceAlert)) return [];
    if (devices.length > 0) return devices;
    const deviceMap = new Map<string, string>();
    alerts.forEach(a => {
      if (isDeviceAlert(a) && !deviceMap.has(a.deviceId)) {
        deviceMap.set(a.deviceId, a.deviceName);
      }
    });
    return Array.from(deviceMap.entries()).map(([id, name]) => ({ id, name }));
  }, [alerts, devices, server]);

  return (
    <div className="rounded-lg border bg-card shadow-xs">
      {/* Search + filter toggle bar */}
      <div className="flex items-center gap-2 p-4 border-b">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            placeholder={t('alertList.searchAlerts')}
            value={query}
            onChange={event => {
              setQuery(event.target.value);
              setCurrentPage(1);
            }}
            className="h-9 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>
        <button
          type="button"
          onClick={() => setFiltersExpanded(!filtersExpanded)}
          aria-expanded={filtersExpanded}
          className={cn(
            'flex h-9 items-center gap-1.5 rounded-md border px-3 text-sm font-medium transition',
            filtersExpanded || hasActiveFilters
              ? 'border-primary/40 bg-primary/5 text-primary'
              : 'text-muted-foreground hover:text-foreground hover:bg-muted'
          )}
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
          {t('alertList.filters')}
          {activeFilterCount > 0 && (
            <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary text-[10px] font-bold text-primary-foreground">
              {activeFilterCount}
            </span>
          )}
        </button>
        <span
          data-testid="alert-list-count"
          data-filtered={server ? alerts.length : filteredAlerts.length}
          data-total={server ? server.total : alerts.length}
          className="text-xs text-muted-foreground whitespace-nowrap"
        >
          {server
            ? <>{alerts.length} {t('alertList.of')} {server.total}</>
            : <>{filteredAlerts.length} {t('alertList.of')} {alerts.length}</>}
        </span>
      </div>

      {severityFilter.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-b px-4 py-2" data-testid="alert-severity-chips">
          {severityFilter.map(sev => (
            <span
              key={sev}
              data-testid={`alert-severity-chip-${sev}`}
              className="inline-flex items-center gap-1 rounded-full border bg-muted/40 px-2 py-0.5 text-xs font-medium"
            >
              {t(/* i18n-dynamic */ `alertList.${sev}`)}
              <button
                type="button"
                data-testid={`alert-severity-chip-${sev}-remove`}
                aria-label={`${t('alertList.clearAll')}: ${t(/* i18n-dynamic */ `alertList.${sev}`)}`}
                onClick={() => {
                  setSeverityFilter(prev => prev.filter(x => x !== sev));
                  setCurrentPage(1);
                }}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}

      {/* Collapsible filter panel */}
      {filtersExpanded && (
        <div className="flex flex-wrap items-center gap-2 border-b bg-muted/20 px-4 py-3">
          <FilterSelect
            label={t('alertList.filterStatusLabel')}
            value={statusFilter.includes(',') ? 'multiple' : statusFilter}
            onChange={event => {
              setStatusFilter(event.target.value);
              setCurrentPage(1);
            }}
            className="h-8 px-2 text-sm"
          >
            {statusFilter.includes(',') && (
              <option value="multiple" disabled>
                {statusFilter.split(',').map(status => t(/* i18n-dynamic */ `alertList.${status}`)).join(', ')}
              </option>
            )}
            <option value="all">{t('alertList.allStatus')}</option>
            <option value="active">{t('alertList.active')}</option>
            <option value="acknowledged">{t('alertList.acknowledged')}</option>
            <option value="resolved">{t('alertList.resolved')}</option>
            <option value="suppressed">{t('alertList.suppressed')}</option>
            <option value="dismissed">{t('alertList.dismissed')}</option>
          </FilterSelect>
          <FilterSelect
            label={t('alertList.filterSeverityLabel')}
            value={severityFilter.length === 0 ? 'all' : severityFilter.length === 1 ? severityFilter[0] : 'multiple'}
            onChange={event => {
              const v = event.target.value;
              setSeverityFilter(v === 'all' ? [] : [v as AlertSeverity]);
              setCurrentPage(1);
            }}
            className="h-8 px-2 text-sm"
          >
            {severityFilter.length > 1 && (
              <option value="multiple" disabled>
                {severityFilter.map(sev => t(/* i18n-dynamic */ `alertList.${sev}`)).join(', ')}
              </option>
            )}
            <option value="all">{t('alertList.allSeverity')}</option>
            <option value="critical">{t('alertList.critical')}</option>
            <option value="high">{t('alertList.high')}</option>
            <option value="medium">{t('alertList.medium')}</option>
            <option value="low">{t('alertList.low')}</option>
            <option value="info">{t('alertList.info')}</option>
          </FilterSelect>
          {availableDevices.length > 0 && (
            <FilterSelect
              label={t('alertList.filterDeviceLabel')}
              value={deviceFilter}
              onChange={event => {
                setDeviceFilter(event.target.value);
                setCurrentPage(1);
              }}
              className="h-8 px-2 text-sm"
            >
              <option value="all">{t('alertList.allDevices')}</option>
              {availableDevices.map(device => (
                <option key={device.id} value={device.id}>
                  {device.name}
                </option>
              ))}
            </FilterSelect>
          )}
          <FilterSelect
            label={t('alertList.filterDateRangeLabel')}
            value={dateRangeFilter}
            onChange={event => {
              setDateRangeFilter(event.target.value);
              setCurrentPage(1);
            }}
            className="h-8 px-2 text-sm"
          >
            <option value="all">{t('alertList.allTime')}</option>
            <option value="1h">{t('alertList.lastHour')}</option>
            <option value="24h">{t('alertList.last24h')}</option>
            <option value="7d">{t('alertList.last7Days')}</option>
            <option value="30d">{t('alertList.last30Days')}</option>
          </FilterSelect>
          {onHideAiNoiseChange && (
            <label className="flex h-8 items-center gap-1.5 rounded-md border bg-background px-2 text-sm">
              <input
                type="checkbox"
                data-testid="alert-hide-ai-noise-toggle"
                checked={hideAiNoise}
                onChange={event => onHideAiNoiseChange(event.target.checked)}
                className="h-3.5 w-3.5 rounded border-border"
              />
              {t('alertVerdict.hideNoise')}
            </label>
          )}
          {hasActiveFilters && (
            <button
              type="button"
              onClick={clearFilters}
              className="flex h-8 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              <X className="h-3 w-3" />
              {t('alertList.clearAll')}
            </button>
          )}
        </div>
      )}

      {/* Bulk action bar */}
      {selectedIds.size > 0 && (canAck || canWrite) && (
        <div className="flex items-center gap-3 border-b bg-muted/30 px-4 py-2">
          <span className="text-sm font-medium">{selectedIds.size} {t('alertList.selected')}</span>
          <div className="relative">
            <button
              type="button"
              disabled={actionsBlocked || bulkSubmitting}
              onClick={() => setBulkMenuOpen(!bulkMenuOpen)}
              aria-expanded={bulkMenuOpen}
              aria-haspopup="menu"
              className="flex items-center gap-1 rounded-md border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50"
            >
              {bulkSubmitting ? t('common:states.processing') : t('alertList.bulkActions')}
              <ChevronDown className="h-3.5 w-3.5" />
            </button>
            {bulkMenuOpen && !actionsBlocked && (
              <div role="menu" className="absolute left-0 top-full z-10 mt-1 w-48 rounded-md border bg-card shadow-lg">
                {canAck && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => handleBulkAction('acknowledge')}
                  className="flex w-full items-center gap-2 px-4 py-2 text-left text-sm hover:bg-muted"
                >
                  <CheckCircle className="h-4 w-4" />
                  {t('alertList.acknowledge')}
                </button>
                )}
                {canWrite && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => handleBulkAction('resolve')}
                  className="flex w-full items-center gap-2 px-4 py-2 text-left text-sm hover:bg-muted"
                >
                  <CheckCircle className="h-4 w-4 text-success" />
                  {t('alertList.resolve')}
                </button>
                )}
                {canWrite && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => handleBulkAction('suppress')}
                  className="flex w-full items-center gap-2 px-4 py-2 text-left text-sm hover:bg-muted"
                >
                  <BellOff className="h-4 w-4" />
                  {t('alertList.suppress')}
                </button>
                )}
                {canWrite && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => handleBulkAction('dismiss')}
                  className="flex w-full items-center gap-2 px-4 py-2 text-left text-sm hover:bg-muted"
                >
                  <XCircle className="h-4 w-4" />
                  {t('alertList.dismissPermanently')}
                </button>
                )}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => setSelectedIds(new Set())}
            className="text-sm text-muted-foreground hover:text-foreground"
          >
            {t('alertList.clearSelection')}
          </button>
        </div>
      )}

      {/* Table */}
      <div className="overflow-x-auto">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3 w-10">
                <input
                  type="checkbox"
                        disabled={actionsBlocked}
                  checked={allSelected}
                  aria-label={t('alertList.selectAllAlerts')}
                  ref={el => {
                    if (el) el.indeterminate = someSelected && !allSelected;
                  }}
                  onChange={e => handleSelectAll(e.target.checked)}
                  className="h-4 w-4 rounded border-border"
                />
              </th>
              <th className="px-4 py-3">{t('subject.label')}</th>
              {showOrgColumn && <th className="px-4 py-3">{t('common:labels.organization')}</th>}
              <th className="px-4 py-3">{t('alertList.title')}</th>
              <th className="px-4 py-3">{t('alertList.severity')}</th>
              <th className="px-4 py-3">{t('alertList.status')}</th>
              <th className="px-4 py-3">{t('alertList.aiVerdict')}</th>
              <th className="px-4 py-3">{t('alertList.triggered')}</th>
              <th className="px-4 py-3 text-right">{t('alertList.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {paginatedAlerts.length === 0 ? (
              <tr>
                <td colSpan={showOrgColumn ? 9 : 8} className="px-4 py-8 text-center text-sm text-muted-foreground">
                  {t('alertList.noAlertsMatchYourFilters')}
                  {hasActiveFilters && (
                    <button
                      type="button"
                      onClick={clearFilters}
                      className="ml-1 text-primary hover:underline"
                    >
                      {t('alertList.clearFilters')}
                    </button>
                  )}
                </td>
              </tr>
            ) : (
              paginatedAlerts.map(alert => {
                const isSubmitting = !!submittingIds?.has(alert.id);
                const correlationChildCount =
                  alert.correlationChildCount ?? Math.max((alert.correlationMemberCount ?? 0) - 1, 0);
                const hasCorrelationSummary = Boolean(alert.correlationGroupId && correlationChildCount > 0);
                return (
                  <tr
                    key={alert.id}
                    data-testid={`alert-row-${alert.id}`}
                    onClick={() => onSelect?.(alert)}
                    className={cn(
                      'cursor-pointer transition hover:bg-muted/40',
                      isSubmitting && 'opacity-60 pointer-events-none'
                    )}
                  >
                    <td className="px-4 py-3">
                      <input
                        type="checkbox"
                        disabled={actionsBlocked}
                        checked={selectedIds.has(alert.id)}
                        aria-label={t('alertList.selectAlert', { title: alert.title })}
                        onClick={e => e.stopPropagation()}
                        onChange={e => handleSelectOne(alert.id, e.target.checked)}
                        className="h-4 w-4 rounded border-border"
                      />
                    </td>
                    <td className="max-w-[160px] px-4 py-3">
                      {isDeviceAlert(alert) ? (
                        <DeviceCell device={{ id: alert.deviceId, name: alert.deviceName, hostname: alert.deviceHostname }} showOrg={false} />
                      ) : <AlertSubjectChip {...alert} />}
                    </td>
                    {showOrgColumn && (
                      <td className="max-w-[140px] px-4 py-3">
                        <span className="block truncate text-sm text-muted-foreground" title={alert.orgName ?? undefined}>
                          {alert.orgName ? <EntityLink kind="org" id={alert.orgId ?? ''} name={alert.orgName} tone="muted" /> : '—'}
                        </span>
                      </td>
                    )}
                    <td className="max-w-[280px] px-4 py-3">
                      <div className="min-w-0">
                        <p className="flex min-w-0 text-sm font-medium" title={alert.title}>
                          <EntityLink kind="alert" id={alert.id} name={alert.title} />
                        </p>
                        <p className="text-xs text-muted-foreground truncate max-w-xs">
                          {alert.message}
                        </p>
                        {hasCorrelationSummary && alertCorrelationDisabled && (
                          <span
                            className="mt-1 inline-flex max-w-full cursor-not-allowed items-center gap-1 rounded-md border border-muted-foreground/30 bg-muted/40 px-1.5 py-0.5 chart-legend-xs font-medium text-muted-foreground"
                            title={t('alertList.alertCorrelationIsDisabledForThisOrganization')}
                            aria-disabled="true"
                          >
                            <GitBranch className="h-3 w-3 shrink-0" />
                            <span className="truncate">
                              {t('alertList.groupedIncidentUnavailableAlertCorrelationDisabled')}
                            </span>
                          </span>
                        )}
                        {hasCorrelationSummary && !alertCorrelationDisabled && (
                          <a
                            href="/alerts/correlations"
                            onClick={e => e.stopPropagation()}
                            className="mt-1 inline-flex max-w-full items-center gap-1 rounded-md border border-primary/30 bg-primary/5 px-1.5 py-0.5 chart-legend-xs font-medium text-primary hover:bg-primary/10"
                            title={t('alertList.openIncidentGroup', { groupId: alert.correlationGroupId })}
                          >
                            <GitBranch className="h-3 w-3 shrink-0" />
                            <span className="truncate">
                              {t('alertList.groupedIncident')} {correlationChildCount} {t('alertList.related')}
                              {alert.noiseReductionPercent != null
                                ? t('alertList.noiseCut', { percent: alert.noiseReductionPercent })
                                : ''}
                            </span>
                          </a>
                        )}
                        {alert.anomalyContext && (
                          <span
                            className="mt-1 inline-flex max-w-full items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 chart-legend-xs font-medium text-sky-700"
                            title={t('alertList.promotedMetricAnomaly')}
                          >
                            <Activity className="h-3 w-3 shrink-0" />
                            <span className="truncate">
                              {t('alertList.mlAnomalySummary', {
                                metric: alert.anomalyContext.metricName ?? t('alertList.metricFallback'),
                                type: formatAnomalyType(alert.anomalyContext.anomalyType),
                                confidence: formatAnomalyConfidence(alert.anomalyContext.confidence),
                              })}
                            </span>
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={cn(
                          'inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium',
                          severityConfig[alert.severity].bg,
                          severityConfig[alert.severity].border,
                          severityConfig[alert.severity].color
                        )}
                      >
                        {t(/* i18n-dynamic */ `alertList.severityLabel.${alert.severity}`)}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={cn(
                          'inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium',
                          statusConfig[alert.status].color
                        )}
                      >
                        {t(/* i18n-dynamic */ `alertList.statusLabel.${alert.status}`)}
                      </span>
                      <AlertSuppressedUntil status={alert.status} suppressedUntil={alert.suppressedUntil} className="mt-1 max-w-[160px]" />
                    </td>
                    <td className="px-4 py-3" onClick={e => e.stopPropagation()}>
                      {alert.aiVerdict ? (
                        <AlertVerdictBadge
                          compact
                          verdict={alert.aiVerdict}
                          onFeedback={value => submitVerdictFeedback(alert.aiVerdict!.id, value)}
                        />
                      ) : (
                        <span title={t('alertVerdict.none')}>—</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      <div className="flex items-center gap-1">
                        <Calendar className="h-3 w-3" />
                        {formatRelativeTime(alert.triggeredAt)}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-1.5">
                        {isSubmitting ? (
                          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                        ) : (
                          <>
                            {canAck && alert.status === 'active' && (
                              <button
                                type="button"
                                onClick={e => {
                                  e.stopPropagation();
                                  onAcknowledge?.(alert);
                                }}
                                title={t('alertList.markAsSeenStopsEscalationButKeeps')}
                                aria-label={t('alertList.acknowledgeAlert', { title: alert.title })}
                                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                              >
                                <CheckCircle className="h-3.5 w-3.5" />
                                {t('alertList.ack')}
                              </button>
                            )}
                            {canWrite && (alert.status === 'active' || alert.status === 'acknowledged') && (
                              <ResolveButton
                                alertTitle={alert.title}
                                look="row"
                                onResolve={() => onResolve?.(alert)}
                              />
                            )}
                            {canWrite && alert.status !== 'suppressed' && alert.status !== 'resolved' && alert.status !== 'dismissed' && (
                              <button
                                type="button"
                                onClick={e => {
                                  e.stopPropagation();
                                  onSuppress?.(alert);
                                }}
                                title={t('alertList.silenceThisAlertStopsNotificationsWithoutResolving')}
                                aria-label={t('alertList.suppressAlert', { title: alert.title })}
                                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                              >
                                <BellOff className="h-3.5 w-3.5" />
                                {t('alertList.suppress')}
                              </button>
                            )}
                            {canWrite && alert.status === 'suppressed' && (
                              <button
                                type="button"
                                onClick={e => {
                                  e.stopPropagation();
                                  onUnsuppress?.(alert);
                                }}
                                title={t('alertActions.endSuppressionHint')}
                                aria-label={t('alertActions.endSuppressionFor', { title: alert.title })}
                                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                              >
                                <Bell className="h-3.5 w-3.5" />
                                {t('alertActions.endSuppression')}
                              </button>
                            )}
                            {canWrite && alert.status !== 'dismissed' && (
                              <button
                                type="button"
                                onClick={e => {
                                  e.stopPropagation();
                                  onDismiss?.(alert);
                                }}
                                title={t('alertList.dismissPermanentlyHidesThisAlertForGood')}
                                aria-label={t('alertList.dismissAlert', { title: alert.title })}
                                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                              >
                                <XCircle className="h-3.5 w-3.5" />
                                {t('alertList.dismiss')}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between border-t px-4 py-3">
          <p className="text-sm text-muted-foreground">
            {startIndex + 1}–{Math.min(startIndex + pageSize, matchingCount)} {t('alertList.of')}{' '}
            {matchingCount}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
              disabled={currentPage === 1}
              aria-label={t('common:actions.previousPage')}
              className="flex h-8 w-8 items-center justify-center rounded-md border hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-sm tabular-nums">
              {currentPage} / {totalPages}
            </span>
            <button
              type="button"
              onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
              disabled={currentPage >= totalPages}
              aria-label={t('common:actions.nextPage')}
              className="flex h-8 w-8 items-center justify-center rounded-md border hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
