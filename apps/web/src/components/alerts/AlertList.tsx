import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import {
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  CheckCircle,
  XCircle,
  Bell,
  BellOff,
  Calendar,
  GitBranch,
  Activity,
  Loader2
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { usePermissions } from '../../lib/permissions';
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

type AlertListProps = {
  alerts: Alert[];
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
  /** Matching alerts on every page (`pagination.total`). */
  total: number;
  /** 1-based. */
  page: number;
  onPageChange: (page: number) => void;
  pageSize?: number;
  /** False while the rows are still those of another filter or page: no count, and no "no match". */
  rowsCurrent?: boolean;
  /** Given while something narrows the list. */
  onClearFilters?: () => void;
  alertCorrelationDisabled?: boolean;
  /** Fleet (All-organizations) view: show which org each alert belongs to. */
  showOrgColumn?: boolean;
};

/** One page of alerts, already filtered by GET /alerts (#12324). */
export default function AlertList({
  alerts,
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
  total,
  page,
  onPageChange,
  pageSize = 25,
  rowsCurrent = true,
  onClearFilters,
  alertCorrelationDisabled = false,
  showOrgColumn = false,
}: AlertListProps) {
  const { t } = useTranslation('alerts');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const { can } = usePermissions();
  // UX gate only — mirrors requirePermission on the /alerts/:id/* routes.
  const canAck = can('alerts', 'acknowledge');
  const canWrite = can('alerts', 'write');
  const [bulkMenuOpen, setBulkMenuOpen] = useState(false);

  useEffect(() => {
    setSelectedIds(previous => new Set([...previous].filter(id => !actionsBlocked && alerts.some(a => a.id === id))));
    if (actionsBlocked) setBulkMenuOpen(false);
  }, [actionsBlocked, alerts]);

  useEffect(() => {
    if (!bulkDone?.length) return;
    setSelectedIds(previous => new Set([...previous].filter(id => !bulkDone.includes(id))));
  }, [bulkDone]);

  const totalPages = Math.ceil(total / pageSize);
  const firstRow = (page - 1) * pageSize + 1;

  const handleSelectAll = (checked: boolean) => {
    if (actionsBlocked) return;
    if (checked) {
      setSelectedIds(new Set(alerts.map(a => a.id)));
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
    const selected = alerts.filter(a => selectedIds.has(a.id));
    if (selected.length) onBulkAction?.(action, selected);
    // The selection stays: the action may ask first, and Cancel or a refusal
    // must not cost it. `bulkDone` ends it.
    setBulkMenuOpen(false);
  };

  const allSelected =
    alerts.length > 0 && alerts.every(a => selectedIds.has(a.id));
  const someSelected = alerts.some(a => selectedIds.has(a.id));

  return (
    <div className="rounded-lg border bg-card shadow-xs">
      {/* Always here, so a list that comes up empty is read out. */}
      <div role="status" aria-live="polite" className="sr-only" data-testid="alert-list-live">
        {rowsCurrent && alerts.length === 0 ? t('common:stateParts.noMatch.title') : ''}
      </div>
      {rowsCurrent && (
        <div className="flex justify-end border-b px-4 py-2">
          <span
            data-testid="alert-list-count"
            data-filtered={alerts.length}
            data-total={total}
            className="text-xs text-muted-foreground whitespace-nowrap"
          >
            {alerts.length} {t('alertList.of')} {total}
          </span>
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
            {alerts.length === 0 ? (
              <tr>
                <td colSpan={showOrgColumn ? 9 : 8} className="px-4 py-8 text-center text-sm text-muted-foreground">
                  {rowsCurrent ? t('alertList.noAlertsMatchYourFilters') : t('alertsPage.loadingAlerts')}
                  {rowsCurrent && onClearFilters && (
                    <button
                      type="button"
                      onClick={onClearFilters}
                      className="ml-1 text-primary hover:underline"
                    >
                      {t('alertList.clearFilters')}
                    </button>
                  )}
                </td>
              </tr>
            ) : (
              alerts.map(alert => {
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
                    {/* A press on a button that is disabled just now does not open the row either. */}
                    <td className="px-4 py-3" onClick={e => e.stopPropagation()}>
                      <div className="flex items-center justify-end gap-1.5">
                        {isSubmitting ? (
                          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                        ) : (
                          <>
                            {canAck && alert.status === 'active' && (
                              <button
                                type="button"
                                disabled={actionsBlocked}
                                onClick={e => {
                                  e.stopPropagation();
                                  onAcknowledge?.(alert);
                                }}
                                title={t('alertList.markAsSeenStopsEscalationButKeeps')}
                                aria-label={t('alertList.acknowledgeAlert', { title: alert.title })}
                                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                              >
                                <CheckCircle className="h-3.5 w-3.5" />
                                {t('alertList.ack')}
                              </button>
                            )}
                            {canWrite && (alert.status === 'active' || alert.status === 'acknowledged') && (
                              <ResolveButton
                                alertTitle={alert.title}
                                look="row"
                                disabled={actionsBlocked}
                                onResolve={() => onResolve?.(alert)}
                              />
                            )}
                            {canWrite && alert.status !== 'suppressed' && alert.status !== 'resolved' && alert.status !== 'dismissed' && (
                              <button
                                type="button"
                                disabled={actionsBlocked}
                                onClick={e => {
                                  e.stopPropagation();
                                  onSuppress?.(alert);
                                }}
                                title={t('alertList.silenceThisAlertStopsNotificationsWithoutResolving')}
                                aria-label={t('alertList.suppressAlert', { title: alert.title })}
                                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                              >
                                <BellOff className="h-3.5 w-3.5" />
                                {t('alertList.suppress')}
                              </button>
                            )}
                            {canWrite && alert.status === 'suppressed' && (
                              <button
                                type="button"
                                disabled={actionsBlocked}
                                onClick={e => {
                                  e.stopPropagation();
                                  onUnsuppress?.(alert);
                                }}
                                title={t('alertActions.endSuppressionHint')}
                                aria-label={t('alertActions.endSuppressionFor', { title: alert.title })}
                                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                              >
                                <Bell className="h-3.5 w-3.5" />
                                {t('alertActions.endSuppression')}
                              </button>
                            )}
                            {canWrite && alert.status !== 'dismissed' && (
                              <button
                                type="button"
                                disabled={actionsBlocked}
                                onClick={e => {
                                  e.stopPropagation();
                                  onDismiss?.(alert);
                                }}
                                title={t('alertList.dismissPermanentlyHidesThisAlertForGood')}
                                aria-label={t('alertList.dismissAlert', { title: alert.title })}
                                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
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
            {rowsCurrent && <>{firstRow}–{Math.min(firstRow + pageSize - 1, total)} {t('alertList.of')} {total}</>}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onPageChange(Math.max(1, page - 1))}
              disabled={!rowsCurrent || page === 1}
              aria-label={t('common:actions.previousPage')}
              className="flex h-8 w-8 items-center justify-center rounded-md border hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-sm tabular-nums">
              {rowsCurrent && <>{page} / {totalPages}</>}
            </span>
            <button
              type="button"
              onClick={() => onPageChange(Math.min(totalPages, page + 1))}
              disabled={!rowsCurrent || page >= totalPages}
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
