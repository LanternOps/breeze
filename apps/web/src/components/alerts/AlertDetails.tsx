import AlertResolutionInfo from './AlertResolutionInfo';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { CheckCircle, ExternalLink, Loader2, Ticket } from 'lucide-react';
import { cn } from '@/lib/utils';
import { usePermissions } from '../../lib/permissions';
import {
  severityConfig,
  statusConfig,
  formatDateTime,
  isOpenTicketStatus,
} from './alertConfig';
import type { Alert } from './AlertList';
import AlertVerdictBadge, { submitVerdictFeedback } from './AlertVerdictBadge';
import RemediationSuggestionsPanel from '../remediation/RemediationSuggestionsPanel';
import AlertDeviceInfo from './AlertDeviceInfo';
import { UserLink } from '../remote/UserLink';
import { useLinkableUsers } from './useLinkableUsers';
import { isDeviceAlert } from './AlertSubjectChip';
import { entityHref } from '../shared/EntityLink';
import { ErrorState } from '../shared/states/ErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { Drawer } from '../shared/Drawer';
import AlertNotificationHistory, { type NotificationHistory } from './AlertNotificationHistory';
import AlertPlace from './AlertPlace';
import AlertSuppressedUntil from './AlertSuppressedUntil';
import AlertStaleNote from './AlertStaleNote';
import ResolveButton from './ResolveButton';
import CreateTicketFromAlertDialog from './CreateTicketFromAlertDialog';
import { offersPsaTicket, usePsaTicket } from './usePsaTicket';
import { anomalyDeepLinkHash, formatAnomalyConfidence, formatAnomalyType, formatAnomalyValue } from './alertMlContext';

/** A ticket linked to the alert (GET /alerts/:id/tickets). */
export type LinkedAlertTicket = {
  id: string;
  internalNumber: string | null;
  subject: string;
  status: string;
};

type AlertDetailsProps = {
  alert: Alert;
  notificationHistory?: NotificationHistory[];
  /** How the read of `notificationHistory` stands; an empty history is drawn only once it was read. */
  notificationHistoryState?: 'loading' | 'ready' | 'failed';
  onRetryNotificationHistory?: () => void;
  /** With all organizations selected the drawer names the organization beside the site. */
  showOrg?: boolean;
  /** Org Service Management mode; 'native' offers a ticket in Breeze, 'external' one in the PSA. */
  serviceManagementMode?: string | null;
  linkedTickets?: LinkedAlertTicket[];
  /** True when the linked-tickets lookup failed — the duplicate check is unknown. */
  linkedTicketsFailed?: boolean;
  onTicketCreated?: () => void;
  isOpen: boolean;
  onClose: () => void;
  onAcknowledge?: (alert: Alert) => void;
  onResolve?: (alert: Alert) => void;
  onSuppress?: (alert: Alert) => void;
  onUnsuppress?: (alert: Alert) => void;
  onDismiss?: (alert: Alert) => void;
  submitting?: boolean;
};

export default function AlertDetails({
  alert,
  notificationHistory = [],
  notificationHistoryState = 'ready',
  onRetryNotificationHistory,
  showOrg = false,
  serviceManagementMode,
  linkedTickets = [],
  linkedTicketsFailed = false,
  onTicketCreated,
  isOpen,
  onClose,
  onAcknowledge,
  onResolve,
  onSuppress,
  onUnsuppress,
  onDismiss,
  submitting = false
}: AlertDetailsProps) {
  const { t } = useTranslation('alerts');
  const { can } = usePermissions();
  // UX gate only — mirrors requirePermission on the /alerts/:id/* routes.
  const canAck = can('alerts', 'acknowledge');
  const canWrite = can('alerts', 'write');
  // What POST /ai/agents/verdicts/:id/feedback asks for.
  const canVote = can('ai_agents', 'read');
  // Same gate as the full alert page (#5075 W04): 'off' is refused by the API
  // (409) and 'external' must not strand a Breeze-side ticket outside the
  // partner's system of record.
  const canCreateTicket = serviceManagementMode === 'native' && can('tickets', 'write');
  const psaTicket = usePsaTicket(serviceManagementMode);
  const openLinkedTicket = linkedTickets.find((tk) => isOpenTicketStatus(tk.status));
  const [ticketDialogOpen, setTicketDialogOpen] = useState(false);
  const linkable = useLinkableUsers(isOpen ? [alert.acknowledgedBy, alert.resolvedBy] : []);

  const SeverityIcon = severityConfig[alert.severity].icon;

  return (
    <>
      <Drawer
        open={isOpen}
        onClose={onClose}
        width="max-w-2xl"
        dataTestId="alert-drawer"
        // The questions of its actions open over it.
        yieldEscapeToModalsAbove
        title={(
          <span className="flex min-w-0 items-center gap-3">
            <span
              className={cn(
                'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border',
                severityConfig[alert.severity].bg,
                severityConfig[alert.severity].border,
              )}
            >
              <SeverityIcon className={cn('h-4 w-4', severityConfig[alert.severity].color)} aria-hidden="true" />
            </span>
            <span className="min-w-0 [overflow-wrap:anywhere]">{alert.title}</span>
          </span>
        )}
      >
        {/* Scrollable content */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          <div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={cn(
                  'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium',
                  severityConfig[alert.severity].bg,
                  severityConfig[alert.severity].border,
                  severityConfig[alert.severity].color
                )}
              >
                {t(/* i18n-dynamic */ `alertDetails.severity.${alert.severity}`)}
              </span>
              <span
                className={cn(
                  'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium',
                  statusConfig[alert.status].color
                )}
              >
                {t(/* i18n-dynamic */ `alertDetails.status.${alert.status}`)}
              </span>
              {alert.aiVerdict && (
                <AlertVerdictBadge
                  verdict={alert.aiVerdict}
                  onFeedback={canVote ? value => submitVerdictFeedback(alert.aiVerdict!.id, value) : undefined}
                />
              )}
            </div>
            <AlertPlace orgId={alert.orgId} orgName={showOrg ? alert.orgName : null} siteId={alert.siteId} siteName={alert.siteName} />
            <a
              href={entityHref('alert', alert.id)}
              className="mt-1.5 inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
            >
              {t('alertDetails.openAlertPage')}
              <ExternalLink className="h-3 w-3" aria-hidden="true" />
            </a>
            <AlertSuppressedUntil status={alert.status} suppressedUntil={alert.suppressedUntil} className="mt-1.5" />
            <AlertStaleNote explain status={alert.status} stale={alert.stale} deviceOfflineSince={alert.deviceOfflineSince} className="mt-1.5" />
            {alert.aiVerdict && (
              <p className="mt-1.5 text-sm text-muted-foreground">{alert.aiVerdict.rationale}</p>
            )}
            {alert.aiVerdict?.suggestedIntentId && (
              <a
                href="/approvals"
                className="mt-1 inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
              >
                {t('alertVerdict.suggestionPending')}
                <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>
          {/* Alert Message */}
          <div className="rounded-md border bg-muted/20 p-4">
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere] text-sm">{alert.message}</p>
          </div>

          <RemediationSuggestionsPanel
        sourceType="alert"
        sourceId={alert.id}
        orgId={alert.orgId ?? undefined}
        device={isDeviceAlert(alert) && alert.deviceId ? { id: alert.deviceId, name: alert.deviceName } : null}
        sourceTitle={alert.title}
      />

          {isDeviceAlert(alert) && alert.anomalyContext && (
            <div className="rounded-md border border-sky-500/30 bg-sky-500/10 p-4">
              <h3 className="text-sm font-semibold mb-3">{t('alertDetails.mlAnomalyEvidence')}</h3>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <p className="text-xs text-muted-foreground">{t('alertDetails.metric')}</p>
                  <p className="text-sm font-medium">{alert.anomalyContext.metricName ?? t('alertDetails.unknownMetric')}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">{t('alertDetails.type')}</p>
                  <p className="text-sm font-medium capitalize">{formatAnomalyType(alert.anomalyContext.anomalyType)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">{t('alertDetails.observed')}</p>
                  <p className="text-sm font-medium tabular-nums">{formatAnomalyValue(alert.anomalyContext.observedValue, alert.anomalyContext.metricName)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">{t('alertDetails.baseline')}</p>
                  <p className="text-sm font-medium tabular-nums">{formatAnomalyValue(alert.anomalyContext.baselineValue, alert.anomalyContext.metricName)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">{t('alertDetails.confidence')}</p>
                  <p className="text-sm font-medium tabular-nums">{formatAnomalyConfidence(alert.anomalyContext.confidence)}</p>
                </div>
                {alert.anomalyContext.modelVersion && (
                  <div>
                    <p className="text-xs text-muted-foreground">{t('alertDetails.model')}</p>
                    <p className="text-sm font-medium">{alert.anomalyContext.modelVersion}</p>
                  </div>
                )}
              </div>
              <a
                href={`/devices/${alert.deviceId}#${anomalyDeepLinkHash(alert.anomalyContext)}`}
                className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-sky-700 hover:underline"
              >
                {t('alertDetails.openDeviceAnomalies')}
                <ExternalLink className="h-3 w-3" />
              </a>
            </div>
          )}

          {/* Device Info */}
          <div className="rounded-md border p-4">
            <h3 className="text-sm font-semibold mb-3">{isDeviceAlert(alert) ? t('alertDetails.deviceInformation') : t('subject.label')}</h3>
            <div className="grid gap-3 sm:grid-cols-2">
              <AlertDeviceInfo
                {...alert}
                deviceId={alert.deviceId}
                deviceName={alert.deviceName}
                ruleName={alert.ruleName}
                monitorId={alert.monitorId}
              />
              <div>
                <p className="text-xs text-muted-foreground">{t('alertDetails.triggered')}</p>
                <p className="text-sm">{formatDateTime(alert.triggeredAt)}</p>
              </div>
              {alert.acknowledgedAt && (
                <div>
                  <p className="text-xs text-muted-foreground">{t('alertDetails.acknowledged')}</p>
                  <p className="text-sm">
                    {formatDateTime(alert.acknowledgedAt)}
                    {alert.acknowledgedBy && (
                      <span className="text-muted-foreground" title={alert.acknowledgedBy}>
                        {' '}{t('alertDetails.by')}{' '}
                        {alert.acknowledgedByName ? <UserLink id={linkable.has(alert.acknowledgedBy) ? alert.acknowledgedBy : null} name={alert.acknowledgedByName} /> : t('alertDetails.unknownUser')}
                      </span>
                    )}
                  </p>
                </div>
              )}
              {alert.resolvedAt && (
                <div>
                  <p className="text-xs text-muted-foreground">{t('alertDetails.resolved')}</p>
                  <p className="text-sm">
                    {formatDateTime(alert.resolvedAt)}
                    {alert.resolvedBy && (
                      <span className="text-muted-foreground" title={alert.resolvedBy}>
                        {' '}{t('alertDetails.by')}{' '}
                        {alert.resolvedByName ? <UserLink id={linkable.has(alert.resolvedBy) ? alert.resolvedBy : null} name={alert.resolvedByName} /> : t('alertDetails.unknownUser')}
                      </span>
                    )}
                  </p>
                  <AlertResolutionInfo
                    resolvedBy={alert.resolvedBy}
                    resolutionReason={alert.resolutionReason}
                    resolutionNote={alert.resolutionNote}
                  />
                </div>
              )}
            </div>
          </div>

          {/* Context Data */}
          {alert.contextData && Object.keys(alert.contextData).length > 0 && (
            <div className="rounded-md border p-4">
              <h3 className="text-sm font-semibold mb-3">{t('alertDetails.contextData')}</h3>
              <pre className="overflow-x-auto rounded-md bg-muted/40 p-3 text-xs">
                {JSON.stringify(alert.contextData, null, 2)}
              </pre>
            </div>
          )}

          {/* Notification History */}
          {notificationHistoryState === 'loading' && (
            <LoadingState layout="rows" columns={2} rows={2} label={t('alertDetails.loadingHistory')} testId="alert-history-loading" />
          )}
          {notificationHistoryState === 'failed' && (
            <ErrorState
              size="sm"
              title={t('alertDetails.historyFailed')}
              onRetry={onRetryNotificationHistory}
              testId="alert-history-failed"
            />
          )}
          <AlertNotificationHistory notifications={notificationHistory} className="rounded-md border p-4" />
        </div>

        {/* Footer Actions — pinned to bottom */}
        <div data-testid="alert-details-footer" className="flex flex-wrap items-center justify-end gap-2 border-t px-6 py-4">
          <button
            type="button"
            onClick={onClose}
            className="h-9 whitespace-nowrap rounded-md border px-4 text-sm font-medium hover:bg-muted"
          >
            {t('alertDetails.close')}
          </button>
          {canCreateTicket && openLinkedTicket && (
            <a
              href={entityHref('ticket', openLinkedTicket.id)}
              title={openLinkedTicket.subject}
              className="h-9 whitespace-nowrap rounded-md border px-4 text-sm font-medium leading-9 hover:bg-muted"
              data-testid="alert-view-ticket"
            >
              <Ticket className="mr-1.5 inline-block h-4 w-4" />
              {t('alertDetails.viewTicket', { ticket: openLinkedTicket.internalNumber ?? openLinkedTicket.subject })}
            </a>
          )}
          {canCreateTicket && !openLinkedTicket && (
          <button
            type="button"
            onClick={() => setTicketDialogOpen(true)}
            title={t('alertDetails.createALinkedTicketPreFilledFrom')}
            className="h-9 whitespace-nowrap rounded-md border px-4 text-sm font-medium hover:bg-muted"
            data-testid="alert-create-ticket-button"
          >
            <Ticket className="mr-1.5 inline-block h-4 w-4" />
            {t('alertDetails.createTicket')}
          </button>
          )}
          {psaTicket.mayCreate && offersPsaTicket(serviceManagementMode, alert.status) && (
            <button
              type="button"
              onClick={() => void psaTicket.create(alert.id)}
              disabled={psaTicket.pendingIds.has(alert.id)}
              className="h-9 whitespace-nowrap rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:opacity-50"
              data-testid="alert-create-psa-ticket-button"
            >
              <Ticket className="mr-1.5 inline-block h-4 w-4" />
              {t('alertDetailPage.createPsaTicket')}
            </button>
          )}
          {canWrite && alert.status !== 'resolved' && alert.status !== 'dismissed' && (
            <button
              type="button"
              onClick={() => onSuppress?.(alert)}
              disabled={submitting}
              title={alert.status === 'suppressed' ? t('alertActions.changeSuppressionHint') : t('alertDetails.silenceThisAlertStopsNotificationsWithoutResolving')}
              className="h-9 whitespace-nowrap rounded-md border px-4 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              {alert.status === 'suppressed' ? t('alertActions.changeSuppression') : t('alertDetails.suppress')}
            </button>
          )}
          {canWrite && alert.status === 'suppressed' && (
            <button
              type="button"
              onClick={() => onUnsuppress?.(alert)}
              disabled={submitting}
              title={t('alertActions.endSuppressionHint')}
              className="h-9 whitespace-nowrap rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:opacity-50"
            >
              {t('alertActions.endSuppression')}
            </button>
          )}
          {canWrite && alert.status !== 'dismissed' && (
            <button
              type="button"
              onClick={() => onDismiss?.(alert)}
              disabled={submitting}
              title={t('alertDetails.dismissHint')}
              className="h-9 whitespace-nowrap rounded-md border px-4 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              {t('alertDetails.dismiss')}
            </button>
          )}
          {canAck && alert.status === 'active' && (
            <button
              type="button"
              onClick={() => onAcknowledge?.(alert)}
              disabled={submitting}
              title={t('alertDetails.markAsSeenStopsEscalationButKeeps')}
              className={cn(
                'h-9 whitespace-nowrap rounded-md border px-4 text-sm font-medium disabled:opacity-50',
                'border-warning/40 bg-warning/10 text-warning hover:bg-warning/20'
              )}
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <>
                  <CheckCircle className="mr-1.5 inline-block h-4 w-4" />
                  {t('alertDetails.acknowledge')}
                </>
              )}
            </button>
          )}
          {canWrite && alert.status !== 'resolved' && alert.status !== 'dismissed' && (
            <ResolveButton
              alertTitle={alert.title}
              look="bar"
              disabled={submitting}
              onResolve={() => onResolve?.(alert)}
            />
          )}
        </div>
      </Drawer>
      {isOpen && ticketDialogOpen && (
        <CreateTicketFromAlertDialog
          alertId={alert.id}
          alertTitle={alert.title}
          alertSeverity={alert.severity}
          hasOpenTicket={openLinkedTicket !== undefined}
          openTicketNumber={openLinkedTicket?.internalNumber ?? null}
          duplicateCheckFailed={linkedTicketsFailed}
          onClose={() => setTicketDialogOpen(false)}
          onCreated={() => {
            setTicketDialogOpen(false);
            onTicketCreated?.();
          }}
        />
      )}
    </>
  );
}
