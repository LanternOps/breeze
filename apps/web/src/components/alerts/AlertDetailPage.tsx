import AlertResolutionInfo from './AlertResolutionInfo';
import { useState, useEffect, useCallback, useRef, type ReactNode } from 'react';
import { usePermissions } from '../../lib/permissions';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { AlertTriangle, CheckCircle, XCircle, Clock, ExternalLink, User, Bell, Ticket } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { cn } from '@/lib/utils';
import { useAiStore } from '@/stores/aiStore';
import { navigateTo } from '@/lib/navigation';
import { ActionError, handleActionError, runAction } from '../../lib/runAction';
import Breadcrumbs from '../layout/Breadcrumbs';
import ReadFailed from '../shared/ReadFailed';
import { RecordState } from '../shared/record/RecordState';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import {
  severityConfig,
  statusConfig,
  formatDateTime,
  type AlertSeverity,
  type AlertStatus,
  isOpenTicketStatus,
} from './alertConfig';
import AlertActionDialogs from './AlertActionDialogs';
import AlertNotificationHistory, { normalizeNotifications, type NotificationHistory } from './AlertNotificationHistory';
import AlertPlace from './AlertPlace';
import AlertRelated from './AlertRelated';
import { alertsListAddress } from '@/lib/alertsListAddress';
import AlertSuppressedUntil from './AlertSuppressedUntil';
import AlertStaleNote, { type AlertStaleFields } from './AlertStaleNote';
import ResolveButton from './ResolveButton';
import { useAlertActions } from './useAlertActions';
import CreateTicketFromAlertDialog from './CreateTicketFromAlertDialog';
import { useOrgStore } from '@/stores/orgStore';
import type { TicketStatus, TicketPriority } from '../tickets/ticketConfig';
import RemediationSuggestionsPanel from '../remediation/RemediationSuggestionsPanel';
import AlertDeviceInfo from './AlertDeviceInfo';
import { UserLink } from '../remote/UserLink';
import { useLinkableUsers } from './useLinkableUsers';
import { isDeviceAlert, type AlertSubjectFields } from './AlertSubjectChip';
import { EntityLink } from '../shared/EntityLink';
import { DelegateToOperatorButton } from '../aiOperator/DelegateToOperatorButton';
import { extractServiceNameFromAlert } from '../aiOperator/alertServiceName';
import { secureExternalTicketUrl } from '../../lib/secureExternalTicketUrl';
import {
  anomalyDeepLinkHash,
  formatAnomalyConfidence,
  formatAnomalyType,
  formatAnomalyValue,
  normalizeMetricAnomalyContext,
  type MetricAnomalyAlertContext,
} from './alertMlContext';
import { fillDevicePlaceholders, type AlertAiVerdictSummaryDto } from '@breeze/shared';
import AlertVerdictBadge, { submitVerdictFeedback } from './AlertVerdictBadge';
import { alertLifecycleLine } from './alertLifecycleLine';
import { useStableT } from '@/lib/i18n/useStableT';
import { usePageItemName } from '../layout/usePageItemName';

type Alert = AlertSubjectFields & AlertStaleFields & {
  id: string;
  title: string;
  message: string;
  severity: AlertSeverity;
  status: AlertStatus;
  deviceId: string | null;
  deviceName: string;
  /**
   * The alert's OWN org. W08 (#5246): the delegate action targets this org,
   * never the globally selected one — spec §5.1, "changing global
   * organization context while drafting cannot retarget the task". The API
   * has always returned it (the detail route spreads the whole alert row);
   * it simply was not declared here before.
   */
  orgId: string;
  orgName?: string | null;
  siteId?: string | null;
  siteName?: string | null;
  ruleId?: string;
  ruleName?: string;
  // #5287 — the authored monitor behind a compiled rule, when this alert was
  // raised by a rule compiled from a monitor definition.
  monitorId?: string | null;
  triggeredAt: string;
  acknowledgedAt?: string;
  acknowledgedBy?: string;
  // Server-resolved display name for the actor ids (#3966); null when the id no
  // longer resolves to a user.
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
  // Phase 2 wave P2-1 (alert verdicts), Task 15. Null when the alert has no
  // verdict yet (or the org has AI agents disabled).
  aiVerdict?: AlertAiVerdictSummaryDto | null;
  notifications: NotificationHistory[];
};

type ExternalTicket = {
  source: 'partner_api' | 'psa';
  partnerServicePrincipalId: string | null;
  externalId: string;
  externalUrl: string | null;
  externalNumber: string | null;
  state?: string | null;
};

type LinkedTicket = {
  id: string;
  internalNumber: string | null;
  subject: string;
  status: TicketStatus;
  priority: TicketPriority;
  linkType: string;
  linkedAt: string;
};

const SECONDARY_BUTTON =
  'h-9 whitespace-nowrap rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50';

type AlertDetailPageProps = {
  alertId: string;
};

const statusIcons: Record<AlertStatus, typeof Bell> = {
  active: Bell,
  acknowledged: CheckCircle,
  resolved: CheckCircle,
  suppressed: Bell,
  dismissed: Bell,
};

export default function AlertDetailPage({ alertId }: AlertDetailPageProps) {
  const { t } = useTranslation('alerts');
  const { can } = usePermissions();
  // UX gate only — mirrors requirePermission on the /alerts/:id/* routes.
  const canWrite = can('alerts', 'write');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [alert, setAlert] = useState<Alert | null>(null);
  const linkable = useLinkableUsers([alert?.acknowledgedBy, alert?.resolvedBy]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError>();
  // A refresh of a record already on screen failed: the record stays (#14905).
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [linkedTickets, setLinkedTickets] = useState<LinkedTicket[]>([]);
  const [linkedError, setLinkedError] = useState<'refused' | 'failed' | null>(null);
  const [externalTickets, setExternalTickets] = useState<ExternalTicket[]>([]);
  const [externalTicketsError, setExternalTicketsError] = useState<'refused' | 'failed' | null>(null);
  const [psaTicketPending, setPsaTicketPending] = useState(false);
  const [ticketDialogOpen, setTicketDialogOpen] = useState(false);
  const serviceManagementMode = useOrgStore((state) => state.serviceManagementMode);
  const currentOrgId = useOrgStore((state) => state.currentOrgId);

  // `refresh` re-reads an alert that is already shown. It never replaces the
  // record with a spinner; a fault is said above the record.
  // Only the newest read may draw: one for a previous alert, or an older one
  // of this alert, must not replace what a later read already showed.
  const newestRead = useRef(0);
  const fetchAlert = useCallback(async ({ refresh = false }: { refresh?: boolean } = {}) => {
    const read = ++newestRead.current;
    try {
      if (!refresh) setLoading(true);
      setError(undefined);

      const response = await fetchWithAuth(`/alerts/${alertId}`);
      if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));

      const data = await response.json();
      if (read !== newestRead.current) return;
      const deviceName = isDeviceAlert({ ownerKind: data.ownerKind, deviceId: data.deviceId })
        ? data.device?.hostname || data.deviceName || stableT('alertDetailPage.unknownDevice')
        : data.subjectName || data.ownerLabel || stableT(data.ownerKind === 'topology_site' ? 'subject.topologySite' : 'subject.backupWorkload');
      // Map API response to component structure
      setAlert({
        ...data,
        title: typeof data.title === 'string' ? fillDevicePlaceholders(data.title, deviceName) : data.title,
        message: typeof data.message === 'string' ? fillDevicePlaceholders(data.message, deviceName) : data.message,
        deviceName,
        ruleName: data.rule?.name || data.ruleName,
        ruleId: data.rule?.id || data.ruleId,
        notifications: normalizeNotifications(data.notifications),
        contextData: data.contextData ?? data.context,
        anomalyContext: data.anomalyContext ?? normalizeMetricAnomalyContext(data.contextData ?? data.context),
      });
      setRefreshFailed(false);
    } catch (err) {
      if (read !== newestRead.current) return;
      const loadError = loadErrorFromThrown(err);
      // A record that is gone or may no longer be read does not stay on screen.
      if (refresh && loadError?.kind !== 'forbidden' && loadError?.kind !== 'notFound') {
        setRefreshFailed(true);
        return;
      }
      if (loadError) setError(loadError);
    } finally {
      // Whichever read is newest ends the wait, also a refresh that overtook the first load.
      if (read === newestRead.current) setLoading(false);
    }
  }, [alertId, stableT]);

  const newestTicketRead = useRef(0);
  const fetchLinkedTickets = useCallback(async () => {
    const read = ++newestTicketRead.current;
    try {
      const res = await fetchWithAuth(`/alerts/${alertId}/tickets`);
      if (!res.ok) {
        if (read === newestTicketRead.current) setLinkedError(res.status === 403 ? 'refused' : 'failed');
        return;
      }
      const tickets = (await res.json()).data ?? [];
      if (read !== newestTicketRead.current) return;
      setLinkedTickets(tickets);
      setLinkedError(null);
    } catch {
      if (read !== newestTicketRead.current) return;
      setLinkedError('failed');
    }
  }, [alertId]);

  useEffect(() => {
    fetchAlert();
    void fetchLinkedTickets();
  }, [fetchAlert, fetchLinkedTickets]);

  // What is on screen stays until the answer, so that Retry keeps focus.
  const newestExternalRead = useRef(0);
  const fetchExternalTickets = useCallback(async () => {
    const read = ++newestExternalRead.current;
    try {
      const response = await fetchWithAuth(`/alerts/${alertId}/external-tickets`);
      if (!response.ok) {
        if (read === newestExternalRead.current) setExternalTicketsError(response.status === 403 ? 'refused' : 'failed');
        return;
      }
      const body = await response.json();
      if (read !== newestExternalRead.current) return;
      setExternalTickets(body.data ?? []);
      setExternalTicketsError(null);
    } catch {
      if (read === newestExternalRead.current) setExternalTicketsError('failed');
    }
  }, [alertId]);

  useEffect(() => {
    // Another alert: nothing of the one before stays.
    setExternalTickets([]);
    setExternalTicketsError(null);
    void fetchExternalTickets();
    return () => { newestExternalRead.current++; };
  }, [fetchExternalTickets]);

  const handleCreatePsaTicket = async () => {
    if (psaTicketPending || serviceManagementMode !== 'external' || !can('tickets', 'write')) return;
    setPsaTicketPending(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/alerts/${alertId}/psa-ticket`, { method: 'POST' }),
        errorFallback: t('alertDetailPage.failedToCreatePsaTicket'),
        successMessage: t('alertDetailPage.psaTicketRequested'),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      void fetchExternalTickets();
    } catch (err) {
      // A 409 can follow a committed admission (binding changed mid-request):
      // reload the chip so whatever mapping exists becomes visible.
      if (err instanceof ActionError && err.status === 409) void fetchExternalTickets();
      handleActionError(err, t('alertDetailPage.failedToCreatePsaTicket'));
    } finally {
      setPsaTicketPending(false);
    }
  };

  // Inject AI context when alert data is available
  const setPageContext = useAiStore((s) => s.setPageContext);
  useEffect(() => {
    if (alert) {
      setPageContext({
        type: 'alert',
        id: alert.id,
        title: alert.title,
        severity: alert.severity,
        deviceHostname: alert.deviceName
      });
    }
    return () => setPageContext(null);
  }, [alert, setPageContext]);

  const refresh = useCallback(() => fetchAlert({ refresh: true }), [fetchAlert]);
  const actions = useAlertActions<Alert>({
    refresh,
    // By id: an answer that arrives after another alert was opened changes nothing here.
    patchAlert: (id, patch) => setAlert(prev => (prev?.id === id ? ({ ...prev, ...patch } as Alert) : prev)),
  });

  usePageItemName(alert?.title);

  // Drawn only after the read, so never on the server, which has no such address.
  const listHref = loading ? '/alerts' : alertsListAddress(currentOrgId ?? null);
  const inRegion = (content: ReactNode) => <StateRegion label={t('alertDetailPage.alertFallback')}>{content}</StateRegion>;

  if (loading || error || !alert) {
    // A refresh that overtook the first load and failed leaves no record to keep.
    const failure = error ?? (refreshFailed ? ({ kind: 'error', retryable: true } satisfies LoadError) : undefined);
    return inRegion(
      <RecordState
        id={alertId}
        object={t('alertDetailPage.object')}
        home={{ href: listHref, label: t('alertDetailPage.backToAlerts') }}
        copy={{ errorTitle: t('alertDetailPage.failedToFetchAlert') }}
        status={loading || !failure ? 'loading' : failure}
        // A refusal stays one until the person gets access: no Retry.
        onRetry={failure?.kind === 'forbidden' ? undefined : () => void fetchAlert()}
        testId="alert-detail"
      />,
    );
  }

  const openTicket = linkedTickets.find((ticket) => isOpenTicketStatus(ticket.status));
  const actionInProgress = actions.submittingIds.has(alert.id);
  const StatusIcon = statusIcons[alert.status];
  const lifecycleLine = alertLifecycleLine(t, alert.contextData);

  return inRegion(
    <div className="space-y-6" data-testid="alert-detail-page">
      <Breadcrumbs items={[
        { label: t('alertDetailPage.alertsBreadcrumb'), href: listHref },
        { label: alert.title || t('alertDetailPage.alertFallback') }
      ]} />

      {refreshFailed && (
        <ReadFailed
          variant="warning"
          message={t('alertDetailPage.refreshFailed')}
          onRetry={refresh}
          testId="alert-refresh-failed"
          retryTestId="alert-refresh-retry"
        />
      )}

      {/* Header Card */}
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-4">
            <div
              className={cn(
                'flex h-12 w-12 items-center justify-center rounded-lg',
                severityConfig[alert.severity].bg, severityConfig[alert.severity].border
              )}
            >
              <AlertTriangle className={cn('h-6 w-6', severityConfig[alert.severity].color)} />
            </div>
            <div>
              <h1 className="text-xl font-semibold tracking-tight">{alert.title}</h1>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span
                  className={cn(
                    'inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium',
                    severityConfig[alert.severity].bg, severityConfig[alert.severity].border,
                    severityConfig[alert.severity].color
                  )}
                >
                  {t(/* i18n-dynamic */ `alertDetailPage.severity.${alert.severity}`)}
                </span>
                <span
                  className={cn(
                    'inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium',
                    statusConfig[alert.status].color
                  )}
                >
                  <StatusIcon className="h-3 w-3" />
                  {t(/* i18n-dynamic */ `alertDetailPage.status.${alert.status}`)}
                </span>
                {alert.aiVerdict && (
                  <AlertVerdictBadge
                    verdict={alert.aiVerdict}
                    onFeedback={value => submitVerdictFeedback(alert.aiVerdict!.id, value)}
                  />
                )}
              </div>
              <AlertPlace orgId={alert.orgId} orgName={alert.orgName} siteId={alert.siteId} siteName={alert.siteName} />
              <AlertSuppressedUntil status={alert.status} suppressedUntil={alert.suppressedUntil} className="mt-2 text-sm" />
              <AlertStaleNote explain status={alert.status} stale={alert.stale} deviceOfflineSince={alert.deviceOfflineSince} className="mt-2 text-sm" />
              {lifecycleLine && (
                <p data-testid="alert-lifecycle-line" className="mt-2 text-sm text-muted-foreground">{lifecycleLine}</p>
              )}
              {alert.aiVerdict && (
                <p className="mt-2 max-w-2xl text-sm text-muted-foreground">{alert.aiVerdict.rationale}</p>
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
          </div>

          {/* Actions */}
          <div className="flex flex-wrap items-center gap-2 sm:max-w-[60%] sm:justify-end">
            {/* Service Management selects the partner's ticket system. */}
            {serviceManagementMode === 'native' && can('tickets', 'write') && (
              <button
                type="button"
                onClick={() => setTicketDialogOpen(true)}
                className={SECONDARY_BUTTON}
                data-testid="alert-create-ticket"
              >
                <Ticket className="mr-2 inline-block h-4 w-4" />
                {t('alertDetailPage.createTicket')}
              </button>
            )}
            {serviceManagementMode === 'external' && can('tickets', 'write') && (
              <button
                type="button"
                data-testid="alert-create-psa-ticket"
                onClick={() => void handleCreatePsaTicket()}
                disabled={psaTicketPending}
                className={SECONDARY_BUTTON}
              >
                <Ticket className="mr-2 inline-block h-4 w-4" />
                {t('alertDetailPage.createPsaTicket')}
              </button>
            )}
            {can('alerts', 'acknowledge') && alert.status === 'active' && (
              <button
                type="button"
                onClick={() => void actions.acknowledge(alert)}
                disabled={actionInProgress}
                className="h-9 whitespace-nowrap rounded-md border border-warning/40 bg-warning/10 px-4 text-sm font-medium text-warning-ink hover:bg-warning/20 disabled:opacity-50"
              >
                <CheckCircle className="mr-2 inline-block h-4 w-4" />
                {t('alertDetailPage.acknowledge')}
              </button>
            )}
            {/* W08 of #5205 (#5246). Hidden entirely unless the AI Operator
                flags are on. Targets the ALERT's org and device, and cites
                the alert as its source so the verification criterion gets a
                recurrence signal (without one, the best achievable outcome is
                `investigation_complete`, never `verified_resolved`). */}
            {isDeviceAlert(alert) && (alert.status === 'active' || alert.status === 'acknowledged') && (
              <span className="empty:hidden" data-testid="alert-device-action"><DelegateToOperatorButton
                orgId={alert.orgId}
                deviceId={alert.deviceId}
                deviceLabel={alert.deviceName}
                source={{ kind: 'alert', id: alert.id }}
                defaultServiceName={extractServiceNameFromAlert(alert) ?? undefined}
              /></span>
            )}
            {canWrite && alert.status !== 'suppressed' && alert.status !== 'resolved' && alert.status !== 'dismissed' && (
              <button
                type="button"
                onClick={() => actions.requestSuppress(alert)}
                disabled={actionInProgress}
                title={t('alertDetails.silenceThisAlertStopsNotificationsWithoutResolving')}
                className={SECONDARY_BUTTON}
              >
                {t('alertDetails.suppress')}
              </button>
            )}
            {canWrite && alert.status === 'suppressed' && (
              <button
                type="button"
                onClick={() => void actions.unsuppress(alert)}
                disabled={actionInProgress}
                title={t('alertActions.endSuppressionHint')}
                className={SECONDARY_BUTTON}
              >
                {t('alertActions.endSuppression')}
              </button>
            )}
            {canWrite && alert.status !== 'dismissed' && (
              <button
                type="button"
                onClick={() => actions.requestDismiss(alert)}
                disabled={actionInProgress}
                title={t('alertDetails.dismissHint')}
                className={SECONDARY_BUTTON}
              >
                {t('alertDetails.dismiss')}
              </button>
            )}
            {canWrite && (alert.status === 'active' || alert.status === 'acknowledged') && (
              <ResolveButton
                alertTitle={alert.title}
                look="bar"
                disabled={actionInProgress}
                onResolve={() => actions.requestResolve(alert)}
              />
            )}
          </div>
        </div>
      </div>

      {/* Alert Message */}
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <h3 className="text-sm font-semibold text-muted-foreground mb-2">{t('alertDetailPage.message')}</h3>
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere] text-sm">{alert.message}</p>
      </div>

      <RemediationSuggestionsPanel sourceType="alert" sourceId={alert.id} orgId={alert.orgId} />

      {isDeviceAlert(alert) && alert.anomalyContext && (
        <div className="rounded-lg border border-sky-500/30 bg-sky-500/10 p-6 shadow-xs">
          <h3 className="text-sm font-semibold text-muted-foreground mb-4">{t('alertDetailPage.mlAnomalyEvidence')}</h3>
          <div className="grid gap-4 sm:grid-cols-3">
            <div>
              <p className="text-xs text-muted-foreground">{t('alertDetailPage.metric')}</p>
              <p className="text-sm font-medium">{alert.anomalyContext.metricName ?? t('alertDetailPage.unknownMetric')}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">{t('alertDetailPage.type')}</p>
              <p className="text-sm font-medium capitalize">{formatAnomalyType(alert.anomalyContext.anomalyType)}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">{t('alertDetailPage.confidence')}</p>
              <p className="text-sm font-medium tabular-nums">{formatAnomalyConfidence(alert.anomalyContext.confidence)}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">{t('alertDetailPage.observed')}</p>
              <p className="text-sm font-medium tabular-nums">{formatAnomalyValue(alert.anomalyContext.observedValue)}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">{t('alertDetailPage.baseline')}</p>
              <p className="text-sm font-medium tabular-nums">{formatAnomalyValue(alert.anomalyContext.baselineValue)}</p>
            </div>
            {alert.anomalyContext.modelVersion && (
              <div>
                <p className="text-xs text-muted-foreground">{t('alertDetailPage.model')}</p>
                <p className="text-sm font-medium">{alert.anomalyContext.modelVersion}</p>
              </div>
            )}
          </div>
          <a
            href={`/devices/${alert.deviceId}#${anomalyDeepLinkHash(alert.anomalyContext)}`}
            className="mt-4 inline-flex items-center gap-1 text-sm font-medium text-sky-700 hover:underline"
          >
            {t('alertDetailPage.openDeviceAnomalies')}
            <ExternalLink className="h-3 w-3" />
          </a>
        </div>
      )}

      {(externalTickets.length > 0 || externalTicketsError !== null) && (
        <section data-testid="alert-external-tickets" aria-labelledby="alert-external-tickets-heading" className="space-y-2">
          <h3 id="alert-external-tickets-heading" className="text-sm font-semibold">{t('alertDetailPage.externalTickets')}</h3>
          {externalTicketsError ? (
            externalTicketsError === 'refused' ? (
              <p role="alert" data-testid="alert-external-tickets-refused" className="text-sm text-muted-foreground">{t('common:shared.accessDenied.message')}</p>
            ) : (
              <ReadFailed
                message={t('alertDetailPage.externalTicketsFailedToLoad')}
                onRetry={fetchExternalTickets}
                testId="alert-external-tickets-error"
                retryTestId="alert-external-tickets-retry"
              />
            )
          ) : (
            <ul className="flex flex-wrap gap-2">
              {externalTickets.map((ticket, index) => {
                const href = secureExternalTicketUrl(ticket.externalUrl);
                const label = ticket.externalNumber || ticket.externalId;
                return (
                  <li key={`${ticket.source}:${ticket.partnerServicePrincipalId}:${ticket.externalId}:${index}`} className="max-w-full">
                    {href ? (
                      <a data-testid="alert-external-ticket-link" href={href} target="_blank" rel="noopener noreferrer"
                        className="inline-flex max-w-full items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm text-primary hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                        <span className="break-all">{label}</span><ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      </a>
                    ) : (
                      <span data-testid="alert-external-ticket-label" className="inline-block max-w-full break-all rounded-md border px-3 py-1.5 text-sm">{label}</span>
                    )}
                    {ticket.source === 'psa' && ticket.state && (
                      <span data-testid="alert-external-ticket-state" className="ml-2 text-xs text-muted-foreground">
                        {t(/* i18n-dynamic */ `common:longTail.psa.PsaAlertTicketingActivity.states.${ticket.state}`, { defaultValue: ticket.state })}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      {/* Linked Tickets */}
      {(linkedTickets.length > 0 || linkedError !== null) && (
        <div className="rounded-lg border bg-card p-6 shadow-xs" data-testid="alert-linked-tickets">
          <h3 className="text-sm font-semibold text-muted-foreground mb-3">{t('alertDetailPage.linkedTickets')}</h3>
          {linkedError === 'refused' ? (
            <p role="alert" data-testid="alert-linked-tickets-refused" className="text-sm text-muted-foreground">{t('common:shared.accessDenied.message')}</p>
          ) : linkedError ? (
            <ReadFailed
              message={t('alertDetailPage.linkedTicketsFailedToLoad')}
              onRetry={fetchLinkedTickets}
              testId="alert-linked-tickets-error"
              retryTestId="alert-linked-tickets-retry"
            />
          ) : (
            <ul className="space-y-2">
              {linkedTickets.map((ticket) => (
                <li key={ticket.id} className="flex items-center justify-between gap-3 text-sm">
                  <EntityLink
                    kind="ticket"
                    id={ticket.id}
                    name={ticket.internalNumber ? `${ticket.internalNumber} — ${ticket.subject}` : ticket.subject}
                    className="font-medium"
                  />
                  <span className="shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs text-muted-foreground">
                    {t(/* i18n-dynamic */ `tickets:ticketWorkbench.status.${ticket.status}`, { defaultValue: ticket.status.replace('_', ' ') })}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Details Grid */}
      <div className="grid gap-6 md:grid-cols-2">
        {/* Device Info */}
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <h3 className="text-sm font-semibold text-muted-foreground mb-4">{isDeviceAlert(alert) ? t('alertDetailPage.deviceInformation') : t('subject.label')}</h3>
          <div className="space-y-3">
            <AlertDeviceInfo
              {...alert}
              deviceId={alert.deviceId}
              deviceName={alert.deviceName}
              ruleName={alert.ruleName}
              monitorId={alert.monitorId}
            />
          </div>
        </div>

        {/* Timeline */}
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <h3 className="text-sm font-semibold text-muted-foreground mb-4">{t('alertDetailPage.timeline')}</h3>
          <div className="space-y-3">
            <div className="flex items-start gap-3">
              <Clock className="h-4 w-4 text-muted-foreground mt-0.5" />
              <div>
                <p className="text-xs text-muted-foreground">{t('alertDetailPage.triggered')}</p>
                <p className="text-sm">{formatDateTime(alert.triggeredAt)}</p>
              </div>
            </div>
            {alert.acknowledgedAt && (
              <div className="flex items-start gap-3">
                <CheckCircle className="h-4 w-4 text-yellow-600 mt-0.5" />
                <div>
                  <p className="text-xs text-muted-foreground">{t('alertDetailPage.acknowledged')}</p>
                  <p className="text-sm">
                    {formatDateTime(alert.acknowledgedAt)}
                    {alert.acknowledgedBy && (
                      <span
                        className="text-muted-foreground flex items-center gap-1 mt-0.5"
                        title={alert.acknowledgedBy}
                      >
                        <User className="h-3 w-3" />
                        {alert.acknowledgedByName ? <UserLink id={linkable.has(alert.acknowledgedBy) ? alert.acknowledgedBy : null} name={alert.acknowledgedByName} /> : t('alertDetailPage.unknownUser')}
                      </span>
                    )}
                  </p>
                </div>
              </div>
            )}
            {alert.resolvedAt && (
              <div className="flex items-start gap-3">
                <XCircle className="h-4 w-4 text-green-600 mt-0.5" />
                <div>
                  <p className="text-xs text-muted-foreground">{t('alertDetailPage.resolved')}</p>
                  <p className="text-sm">
                    {formatDateTime(alert.resolvedAt)}
                    {alert.resolvedBy && (
                      <span
                        className="text-muted-foreground flex items-center gap-1 mt-0.5"
                        title={alert.resolvedBy}
                      >
                        <User className="h-3 w-3" />
                        {alert.resolvedByName ? <UserLink id={linkable.has(alert.resolvedBy) ? alert.resolvedBy : null} name={alert.resolvedByName} /> : t('alertDetailPage.unknownUser')}
                      </span>
                    )}
                  </p>
                  <AlertResolutionInfo
                    resolvedBy={alert.resolvedBy}
                    resolutionReason={alert.resolutionReason}
                    resolutionNote={alert.resolutionNote}
                  />
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <AlertNotificationHistory
        notifications={alert.notifications}
        className="rounded-lg border bg-card p-6 shadow-xs"
        headingClassName="mb-3 text-sm font-semibold text-muted-foreground"
      />

      <AlertRelated key={alert.id} alertId={alert.id} orgId={alert.orgId} />

      {/* Context Data */}
      {alert.contextData && Object.keys(alert.contextData).length > 0 && (
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <h3 className="text-sm font-semibold text-muted-foreground mb-4">{t('alertDetailPage.contextData')}</h3>
          <pre className="overflow-x-auto rounded-md bg-muted/40 p-4 text-xs">
            {JSON.stringify(alert.contextData, null, 2)}
          </pre>
        </div>
      )}

      <AlertActionDialogs actions={actions} />
      {ticketDialogOpen && (
        <CreateTicketFromAlertDialog
          alertId={alert.id}
          alertTitle={alert.title}
          alertSeverity={alert.severity}
          hasOpenTicket={openTicket !== undefined}
          openTicketNumber={openTicket?.internalNumber ?? null}
          duplicateCheckFailed={linkedError !== null}
          onClose={() => setTicketDialogOpen(false)}
          onCreated={() => {
            setTicketDialogOpen(false);
            void fetchLinkedTickets();
          }}
        />
      )}
    </div>,
  );
}
