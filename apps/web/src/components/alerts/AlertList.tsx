import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import {
  ChevronDown,
  CheckCircle,
  Calendar,
  GitBranch,
  Activity,
  Loader2
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatNumber } from '@/lib/i18n/format';
import { usePermissions } from '../../lib/permissions';
import {
  MAX_BULK_ALERTS,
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
import { LIST_PAGE_SIZES, type AlertAiVerdictSummaryDto, type ListPageSize } from '@breeze/shared';
import AlertVerdictBadge, { submitVerdictFeedback } from './AlertVerdictBadge';
import AlertSubjectChip, { isDeviceAlert, type AlertSubjectFields } from './AlertSubjectChip';
import { EntityLink } from '@/components/shared/EntityLink';
import { DeviceCell } from '@/components/shared/list';
import { ListPager } from '@/components/shared/list/ListPager';
import { useListFocus } from '@/components/shared/list/useListFocus';
import { ActionMenu, type ActionMenuItem } from '@/components/shared/ActionMenu';
import AlertSuppressedUntil from './AlertSuppressedUntil';
import AlertStaleNote, { type AlertStaleFields } from './AlertStaleNote';
import ResolveButton from './ResolveButton';
import { withOtherPages } from './useMatchingAlerts';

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
  stale?: AlertStaleFields['stale'];
  deviceOfflineSince?: AlertStaleFields['deviceOfflineSince'];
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
  /** Only GET /alerts/:id names the site. */
  siteId?: string | null;
  siteName?: string | null;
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
  /** Given when a ticket can be created here (native Service Management and the permission). */
  onCreateTicket?: (alert: Alert) => void;
  /** Tickets are kept in the PSA: which alerts it can be requested for, and the request. */
  psaTicket?: { offered: (alert: Alert) => boolean; onCreate: (alert: Alert) => void };
  onBulkAction?: (action: string, alerts: Alert[]) => void;
  /** Alerts a bulk action is done with; a new array takes them out of the selection. */
  bulkDone?: readonly string[];
  /** Chosen alerts that may be on other pages: the whole filter, or what an action failed on; null while the selection is of this page. */
  matching?: readonly Alert[] | null;
  /** They are being read. */
  selectingMatching?: boolean;
  /** Given where the rest of the filter can be selected. */
  onSelectMatching?: () => void;
  /** The selection was cleared or changed: `matching`, or its answer still to come, no longer counts. */
  onDropMatching?: () => void;
  actionsBlocked?: boolean;
  /** A bulk action is running; a second one would not be sent. */
  bulkSubmitting?: boolean;
  /** Alerts with a request in flight; their rows show a spinner, and their actions wait. */
  submittingIds?: ReadonlySet<string>;
  /** Matching alerts on every page (`pagination.total`); null while not known. */
  total: number | null;
  /** 1-based. */
  page: number;
  onPageChange: (page: number) => void;
  pageSize?: ListPageSize;
  onPageSizeChange?: (size: ListPageSize) => void;
  /** False while the rows are still those of another filter or page: no count, and no "no match". */
  rowsCurrent?: boolean;
  /** Given while something narrows the list. */
  onClearFilters?: () => void;
  alertCorrelationDisabled?: boolean;
  /** Fleet (All-organizations) view: show which org each alert belongs to. */
  showOrgColumn?: boolean;
};

const BULK_TRIGGER = 'flex items-center gap-1 rounded-md border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted';
const ROW_BUTTON = 'inline-flex items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50 aria-disabled:cursor-not-allowed';
/** What GET /alerts gives at most for one page is 100. */
const ALERT_PAGE_SIZES = LIST_PAGE_SIZES.filter((size) => size <= 100);
// The actions stay at the right edge while a wide table scrolls, as in the shared list.
const STICKY_END = 'sm:sticky sm:right-0 sm:z-[1] sm:bg-card sm:shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.15)]';
// Below `sm` a row is a card: the same cells, wrapped, so nothing has to be scrolled to.
const CARD_ROW = 'max-sm:flex max-sm:flex-wrap max-sm:items-center max-sm:gap-x-3 max-sm:gap-y-2 max-sm:p-4';
/** The name of the customer: two lines in the narrow column, all of it on a phone. */
const ORG_NAME_LINES = '[&>span]:whitespace-normal [&>span]:break-words sm:[&>span]:line-clamp-2';
const CARD_CELL = 'max-sm:max-w-full max-sm:p-0';

/** One page of alerts, already filtered by GET /alerts (#12324). */
export default function AlertList({
  alerts,
  onSelect,
  onAcknowledge,
  onResolve,
  onSuppress,
  onUnsuppress,
  onDismiss,
  onCreateTicket,
  psaTicket,
  onBulkAction,
  bulkDone,
  matching = null,
  selectingMatching = false,
  onSelectMatching,
  onDropMatching,
  actionsBlocked = false,
  bulkSubmitting = false,
  submittingIds,
  total,
  page,
  onPageChange,
  pageSize = 25,
  onPageSizeChange,
  rowsCurrent = true,
  onClearFilters,
  alertCorrelationDisabled = false,
  showOrgColumn = false,
}: AlertListProps) {
  const { t } = useTranslation('alerts');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const { can } = usePermissions();
  // An action changes its row or takes it out of the list, and the pressed button with it.
  const listRef = useRef<HTMLDivElement>(null);
  useListFocus(listRef, t('alertsPage.alerts'));
  // UX gate only — mirrors requirePermission on the /alerts/:id/* routes.
  const canAck = can('alerts', 'acknowledge');
  const canWrite = can('alerts', 'write');
  // What POST /ai/agents/verdicts/:id/feedback asks for.
  const canVote = can('ai_agents', 'read');

  useEffect(() => {
    const present = new Set(withOtherPages(alerts, matching).map(a => a.id));
    setSelectedIds(previous => new Set([...previous].filter(id => !actionsBlocked && present.has(id))));
  }, [actionsBlocked, alerts, matching]);

  useEffect(() => {
    if (matching) setSelectedIds(new Set(matching.map(a => a.id)));
  }, [matching]);

  const clearSelection = () => {
    onDropMatching?.();
    setSelectedIds(new Set());
  };

  useEffect(() => {
    if (!bulkDone?.length) return;
    setSelectedIds(previous => new Set([...previous].filter(id => !bulkDone.includes(id))));
  }, [bulkDone]);

  /** What was ticked joins the chosen alerts of other pages; with more than one action takes, only the page stays. */
  const select = (ids: string[]) => {
    const next = new Set(ids);
    if (next.size <= MAX_BULK_ALERTS) return setSelectedIds(next);
    onDropMatching?.();
    setSelectedIds(new Set(alerts.map((a) => a.id).filter((id) => next.has(id))));
  };

  const handleSelectAll = (checked: boolean) => {
    if (actionsBlocked) return;
    if (checked) {
      select([...selectedIds, ...alerts.map(a => a.id)]);
    } else {
      clearSelection();
    }
  };

  const handleSelectOne = (id: string, checked: boolean) => {
    if (actionsBlocked) return;
    // An answer that comes now is of the selection before.
    if (selectingMatching) onDropMatching?.();
    select(checked ? [...selectedIds, id] : [...selectedIds].filter((other) => other !== id));
  };

  const handleBulkAction = (action: string) => {
    if (actionsBlocked || selectingMatching) return;
    const selected = withOtherPages(alerts, matching).filter(a => selectedIds.has(a.id));
    if (selected.length) onBulkAction?.(action, selected);
    // The selection stays: the action may ask first, and Cancel or a refusal
    // must not cost it. `bulkDone` ends it.
  };

  const bulkItems: ActionMenuItem[] = [
    ...(canAck ? [{ id: 'acknowledge', label: t('alertList.acknowledge') }] : []),
    ...(canWrite ? [
      { id: 'resolve', label: t('alertList.resolve') },
      { id: 'suppress', label: t('alertList.suppress') },
      { id: 'dismiss', label: t('alertList.dismissPermanently'), tone: 'destructive' as const, separatorBefore: true },
    ] : []),
  ].map((item) => ({ ...item, onSelect: () => handleBulkAction(item.id) }));

  /** What the row's menu holds; its first action stands beside the menu as a button. */
  const menuItems = (alert: Alert): ActionMenuItem[] => {
    const ticket: ActionMenuItem[] = onCreateTicket
      ? [{ id: 'create-ticket', label: t('alertDetails.createTicket'), hint: t('alertDetails.createALinkedTicketPreFilledFrom'), onSelect: () => onCreateTicket(alert) }]
      : psaTicket?.offered(alert)
        ? [{ id: 'create-psa-ticket', label: t('alertDetailPage.createPsaTicket'), onSelect: () => psaTicket.onCreate(alert) }]
        : [];
    if (!canWrite || alert.status === 'dismissed') return ticket;
    const open = alert.status === 'active' || alert.status === 'acknowledged';
    const suppressed = alert.status === 'suppressed';
    return [
      ...(suppressed
        ? [{ id: 'unsuppress', label: t('alertActions.endSuppression'), hint: t('alertActions.endSuppressionHint'), onSelect: () => onUnsuppress?.(alert) }]
        : []),
      ...((open && canAck && alert.status === 'active') || suppressed
        ? [{ id: 'resolve', label: t('alertList.resolve'), hint: t('alertList.closeThisAlertMarksTheIssueAs'), onSelect: () => onResolve?.(alert) }]
        : []),
      ...(open || suppressed
        ? [{ id: 'suppress', label: suppressed ? t('alertActions.changeSuppression') : t('alertList.suppress'), hint: suppressed ? t('alertActions.changeSuppressionHint') : t('alertList.silenceThisAlertStopsNotificationsWithoutResolving'), onSelect: () => onSuppress?.(alert) }]
        : []),
      ...ticket,
      {
        id: 'dismiss', label: t('alertList.dismiss'), hint: t('alertList.dismissHint'),
        tone: 'destructive' as const, separatorBefore: open || suppressed || ticket.length > 0, onSelect: () => onDismiss?.(alert),
      },
    ];
  };

  // A column of dashes would only push the others out of the window.
  const showVerdicts = alerts.some((a) => a.aiVerdict);
  const allSelected =
    alerts.length > 0 && alerts.every(a => selectedIds.has(a.id));
  const someSelected = alerts.some(a => selectedIds.has(a.id));
  // One bulk action takes no more than this, so no more is offered.
  const matchingOffered = Math.min(total ?? 0, MAX_BULK_ALERTS);
  const offersMatching = !!onSelectMatching && allSelected && !actionsBlocked && !bulkSubmitting && matchingOffered > selectedIds.size;

  return (
    <div ref={listRef} className="rounded-lg border bg-card shadow-xs">
      {/* Always here, so a list that comes up empty is read out. */}
      <div role="status" aria-live="polite" className="sr-only" data-testid="alert-list-live">
        {rowsCurrent && alerts.length === 0 ? t('common:stateParts.noMatch.titleFor', { object: t('common:stateParts.objects.alerts') }) : ''}
      </div>
      {rowsCurrent && (
        <div className="flex justify-end border-b px-4 py-2">
          <span
            data-testid="alert-list-count"
            data-filtered={alerts.length}
            data-total={total ?? undefined}
            className="text-xs text-muted-foreground whitespace-nowrap"
          >
            {formatNumber(alerts.length)} {t('alertList.of')} {formatNumber(total ?? alerts.length)}
          </span>
        </div>
      )}

      {/* Bulk action bar */}
      {selectedIds.size > 0 && (canAck || canWrite) && (
        <div className="flex items-center flex-wrap gap-3 border-b bg-muted/30 px-4 py-2">
          <span className="text-sm font-medium">{selectedIds.size} {t('alertList.selected')}</span>
          {/* The selection is about to change while the others are read: no question about the present one. */}
          {actionsBlocked || bulkSubmitting || selectingMatching ? (
            <button type="button" disabled className={cn(BULK_TRIGGER, 'opacity-50')}>
              {bulkSubmitting ? t('common:states.processing') : t('alertList.bulkActions')}
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          ) : (
            <ActionMenu
              label={t('alertList.bulkActions')}
              items={bulkItems}
              triggerClassName={BULK_TRIGGER}
              trigger={<>{t('alertList.bulkActions')}<ChevronDown className="h-3.5 w-3.5" aria-hidden="true" /></>}
            />
          )}
          <button
            type="button"
            onClick={clearSelection}
            className="text-sm text-muted-foreground hover:text-foreground"
          >
            {t('alertList.clearSelection')}
          </button>
          {offersMatching && (
            <button
              type="button"
              data-testid="alert-select-matching"
              disabled={selectingMatching}
              onClick={onSelectMatching}
              className="text-sm font-medium text-primary hover:underline disabled:opacity-50"
            >
              {total! > MAX_BULK_ALERTS
                ? t('alertList.selectNewestMatching', { max: formatNumber(MAX_BULK_ALERTS), total: formatNumber(total!) })
                : t('common:list.selection.selectAllMatching', { count: total!, formatted: formatNumber(total!) })}
            </button>
          )}
        </div>
      )}

      {/* Table */}
      <div className="overflow-x-auto">
        <table className="min-w-full divide-y max-sm:block">
          {/* On a phone the head is only the box for the whole page. */}
          <thead className="bg-muted/40 max-sm:block max-sm:[&_th:not(:first-child)]:hidden">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-3 py-3 w-10 max-sm:flex max-sm:w-auto max-sm:items-center max-sm:gap-3">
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
                <span aria-hidden="true" className="normal-case sm:hidden">{t('alertList.selectAllAlerts')}</span>
              </th>
              <th className="px-3 py-3">{t('subject.label')}</th>
              {showOrgColumn && <th className="px-3 py-3">{t('common:labels.organization')}</th>}
              <th className="px-3 py-3">{t('alertList.title')}</th>
              <th className="px-3 py-3">{t('alertList.severity')}</th>
              {/* Before the status, so that its two votes are not under the fixed actions of a small window. */}
              {showVerdicts && <th className="px-3 py-3">{t('alertList.aiVerdict')}</th>}
              <th className="px-3 py-3">{t('alertList.status')}</th>
              <th className="px-3 py-3">{t('alertList.triggered')}</th>
              <th className={cn('px-3 py-3 text-right', STICKY_END, 'sm:bg-muted')}>{t('alertList.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y max-sm:block">
            {alerts.length === 0 ? (
              <tr>
                <td colSpan={7 + (showOrgColumn ? 1 : 0) + (showVerdicts ? 1 : 0)} className="px-4 py-8 text-center text-sm text-muted-foreground">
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
                    data-focus-row={alert.id}
                    onClick={() => onSelect?.(alert)}
                    className={cn(
                      'cursor-pointer transition hover:bg-muted/40',
                      CARD_ROW,
                      isSubmitting && 'opacity-60 pointer-events-none'
                    )}
                  >
                    <td className={cn('px-3 py-3', CARD_CELL)}>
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
                    <td className={cn('max-w-[160px] px-3 py-3', CARD_CELL, 'max-sm:order-4')}>
                      {isDeviceAlert(alert) ? (
                        <DeviceCell device={{ id: alert.deviceId, name: alert.deviceName, hostname: alert.deviceHostname }} showOrg={false} />
                      ) : <AlertSubjectChip {...alert} />}
                    </td>
                    {showOrgColumn && (
                      <td className={cn('max-w-[140px] px-3 py-3 sm:min-w-[140px]', CARD_CELL, 'max-sm:order-5', !alert.orgName && 'max-sm:hidden')}>
                        <span className="block text-sm text-muted-foreground" title={alert.orgName ?? undefined}>
                          {alert.orgName ? <EntityLink kind="org" id={alert.orgId ?? ''} name={alert.orgName} tone="muted" className={ORG_NAME_LINES} /> : '—'}
                        </span>
                      </td>
                    )}
                    <td data-name-cell="" className={cn('max-w-[280px] px-3 py-3', showVerdicts && (showOrgColumn ? 'max-w-[200px] 2xl:max-w-[280px]' : 'max-w-[240px] 2xl:max-w-[280px]'), CARD_CELL, 'max-sm:order-1 max-sm:w-[calc(100%-1.75rem)]')}>
                      <div className="min-w-0">
                        <p className="flex min-w-0 text-sm font-medium" title={alert.title}>
                          <EntityLink kind="alert" id={alert.id} name={alert.title} />
                        </p>
                        <p className="text-xs text-muted-foreground truncate max-w-xs">
                          {alert.message}
                        </p>
                        <AlertStaleNote status={alert.status} stale={alert.stale} deviceOfflineSince={alert.deviceOfflineSince} className="mt-1" />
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
                            href={`/alerts/correlations#group=${encodeURIComponent(alert.correlationGroupId ?? '')}`}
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
                    <td className={cn('px-3 py-3', CARD_CELL, 'max-sm:order-2')}>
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
                    {showVerdicts && <td className={cn('px-3 py-3', CARD_CELL, 'max-sm:order-7', !alert.aiVerdict && 'max-sm:hidden')} onClick={e => e.stopPropagation()}>
                      {alert.aiVerdict ? (
                        <AlertVerdictBadge
                          compact
                          verdict={alert.aiVerdict}
                          onFeedback={canVote ? value => submitVerdictFeedback(alert.aiVerdict!.id, value) : undefined}
                        />
                      ) : (
                        <span title={t('alertVerdict.none')}>—</span>
                      )}
                    </td>}
                    <td className={cn('px-3 py-3', CARD_CELL, 'max-sm:order-3')}>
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
                    <td className={cn('whitespace-nowrap px-3 py-3 text-sm text-muted-foreground', CARD_CELL, 'max-sm:order-6')}>
                      <div className="flex items-center gap-1">
                        <Calendar className="h-3 w-3" />
                        {formatRelativeTime(alert.triggeredAt)}
                      </div>
                    </td>
                    {/* A press on a button that is disabled just now does not open the row either. */}
                    <td className={cn('px-3 py-3', STICKY_END, CARD_CELL, 'max-sm:order-8 max-sm:w-full max-sm:[&_button]:min-h-11 max-sm:[&_button]:min-w-11')} onClick={e => e.stopPropagation()}>
                      <div className="flex items-center justify-end gap-1.5">
                        {isSubmitting && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" />}
                        {canAck && alert.status === 'active' ? (
                          <button
                            type="button"
                            disabled={actionsBlocked}
                            // Not `disabled` while it saves, which would drop the focus.
                            aria-disabled={isSubmitting || undefined}
                            onClick={isSubmitting ? undefined : () => onAcknowledge?.(alert)}
                            title={t('alertList.markAsSeenStopsEscalationButKeeps')}
                            aria-label={t('alertList.acknowledgeAlert', { title: alert.title })}
                            className={ROW_BUTTON}
                          >
                            <CheckCircle className="h-3.5 w-3.5" aria-hidden="true" />
                            {t('alertList.ack')}
                          </button>
                        ) : canWrite && (alert.status === 'active' || alert.status === 'acknowledged') ? (
                          <ResolveButton
                            alertTitle={alert.title}
                            look="row"
                            disabled={actionsBlocked || isSubmitting}
                            onResolve={() => onResolve?.(alert)}
                          />
                        ) : null}
                        <ActionMenu
                          // An open menu closes when the alert changes: the entry with the focus may not be in it any more.
                          key={alert.status}
                          label={t('common:list.row.menuLabel', { name: alert.title })}
                          items={menuItems(alert).map((item) => ({ ...item, disabled: actionsBlocked || isSubmitting }))}
                          testId={`alert-menu-${alert.id}`}
                          triggerClassName="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground"
                        />
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {((total ?? 0) > LIST_PAGE_SIZES[0] || page > 1) && (
        <ListPager
          page={page}
          pageSize={pageSize}
          pageSizes={ALERT_PAGE_SIZES}
          total={total}
          pageRowCount={alerts.length}
          onPageChange={onPageChange}
          onPageSizeChange={(size) => onPageSizeChange?.(size)}
          busy={!rowsCurrent}
          testId="alert-list-pager"
        />
      )}
    </div>
  );
}
