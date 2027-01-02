import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { ExternalLink } from 'lucide-react';
import type { AlertAiVerdictSummaryDto } from '@breeze/shared';
import { usePermissions } from '@/lib/permissions';
import { cn } from '@/lib/utils';
import type { StatusPillRole } from '../billing/shared/statusPillRoles';
import { DelegateToOperatorButton } from '../aiOperator/DelegateToOperatorButton';
import { extractServiceNameFromAlert } from '../aiOperator/alertServiceName';
import type { RecordAction, RecordHeaderSpec } from '../shared/record';
import { severityConfig, type AlertStatus } from './alertConfig';
import type { AlertRecord } from './AlertDetailPage';
import { alertLifecycleLine } from './alertLifecycleLine';
import { isDeviceAlert } from './AlertSubjectChip';
import AlertStaleNote from './AlertStaleNote';
import AlertSuppressedUntil from './AlertSuppressedUntil';
import AlertVerdictBadge, { submitVerdictFeedback } from './AlertVerdictBadge';
import type { AlertActions } from './useAlertActions';
import { offersPsaTicket } from './usePsaTicket';

const STATUS_ROLE: Record<AlertStatus, StatusPillRole> = {
  active: 'danger',
  acknowledged: 'warning',
  resolved: 'success',
  suppressed: 'neutral',
  dismissed: 'neutral',
};

export interface AlertHeaderOptions {
  actions: AlertActions<AlertRecord>;
  /** The partner's ticket system: Breeze's own, the PSA, or none. */
  ticketMode: string;
  onCreateTicket(): void;
  psaTicketPending: boolean;
  onCreatePsaTicket(): Promise<void>;
}

/** What the alert's header says and offers. */
export function alertHeader(t: TFunction<'alerts'>, alert: AlertRecord, options: AlertHeaderOptions): RecordHeaderSpec<AlertRecord> {
  return {
    title: alert.title || t('alerts:alertDetailPage.alertFallback'),
    status: { label: t(/* i18n-dynamic */ `alerts:alertDetailPage.status.${alert.status}`), role: STATUS_ROLE[alert.status] },
    scope: {
      // Without a name there is nothing to say whose it is.
      orgId: alert.orgName ? alert.orgId : null,
      orgName: alert.orgName ?? undefined,
      siteId: alert.siteId ?? undefined,
      siteName: alert.siteName ?? undefined,
    },
    facts: alertFacts(t, alert),
    actions: alertRecordActions(t, alert, options),
    aside: isDeviceAlert(alert) && (alert.status === 'active' || alert.status === 'acknowledged') && (
      // W08 of #5205 (#5246). Draws nothing unless the AI Operator flags are on.
      // Targets the ALERT's org and device, and cites the alert as its source so
      // the verification criterion gets a recurrence signal (without one, the best
      // achievable outcome is `investigation_complete`, never `verified_resolved`).
      <span className="empty:hidden" data-testid="alert-device-action">
        <DelegateToOperatorButton
          orgId={alert.orgId}
          deviceId={alert.deviceId}
          deviceLabel={alert.deviceName}
          source={{ kind: 'alert', id: alert.id }}
          defaultServiceName={extractServiceNameFromAlert(alert) ?? undefined}
        />
      </span>
    ),
    testIds: { scope: 'alert-place' },
  };
}

/** The AI verdict, with its votes for a person who may give one (POST /ai/agents/verdicts/:id/feedback). */
function HeaderVerdict({ verdict }: { verdict: AlertAiVerdictSummaryDto }) {
  const { can } = usePermissions();
  return <AlertVerdictBadge verdict={verdict} onFeedback={can('ai_agents', 'read') ? (value) => submitVerdictFeedback(verdict.id, value) : undefined} />;
}

function alertFacts(t: TFunction<'alerts'>, alert: AlertRecord): ReactNode[] {
  const { bg, border, color } = severityConfig[alert.severity];
  const lifecycleLine = alertLifecycleLine(t, alert.contextData);
  const verdict = alert.aiVerdict;
  return [
    <span className={cn('inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium', bg, border, color)}>
      {t(/* i18n-dynamic */ `alerts:alertDetailPage.severity.${alert.severity}`)}
    </span>,
    ...(verdict ? [<HeaderVerdict verdict={verdict} />] : []),
    <AlertSuppressedUntil status={alert.status} suppressedUntil={alert.suppressedUntil} className="text-sm" />,
    <AlertStaleNote explain status={alert.status} stale={alert.stale} deviceOfflineSince={alert.deviceOfflineSince} className="basis-full text-sm" />,
    ...(lifecycleLine ? [<p data-testid="alert-lifecycle-line" className="basis-full text-sm text-muted-foreground">{lifecycleLine}</p>] : []),
    ...(verdict ? [<p className="max-w-2xl basis-full [overflow-wrap:anywhere] text-sm text-muted-foreground">{verdict.rationale}</p>] : []),
    ...(verdict?.suggestedIntentId
      ? [
          <a href="/approvals" className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline">
            {t('alerts:alertVerdict.suggestionPending')}
            <ExternalLink className="h-3 w-3" aria-hidden="true" />
          </a>,
        ]
      : []),
  ];
}

/** The step the alert is waiting for stands in front; each permission is the one its route asks for. */
function alertRecordActions(
  t: TFunction<'alerts'>,
  alert: AlertRecord,
  { actions, ticketMode, onCreateTicket, psaTicketPending, onCreatePsaTicket }: AlertHeaderOptions,
): RecordAction<AlertRecord>[] {
  const always = { surfaces: ['record' as const], appliesTo: () => true as const };
  const step = { ...always, permission: 'alerts:write', busy: actions.submittingIds.has(alert.id) };
  const open = alert.status === 'active' || alert.status === 'acknowledged';
  const suppressed = alert.status === 'suppressed';
  return [
    {
      ...step,
      id: 'acknowledge',
      label: t('alerts:alertDetailPage.acknowledge'),
      permission: 'alerts:acknowledge',
      primary: true,
      visibleFor: () => alert.status === 'active',
      run: async () => void (await actions.acknowledge(alert)),
    },
    {
      ...step,
      id: 'resolve',
      label: t('alerts:alertList.resolve'),
      hint: t('alerts:alertList.closeThisAlertMarksTheIssueAs'),
      // A suppressed alert has the end of its suppression in front.
      primary: !suppressed,
      visibleFor: () => open || suppressed,
      confirm: 'warning',
      confirmation: 'own',
      run: async () => actions.requestResolve(alert),
    },
    {
      ...step,
      id: 'unsuppress',
      label: t('alerts:alertActions.endSuppression'),
      hint: t('alerts:alertActions.endSuppressionHint'),
      primary: true,
      visibleFor: () => suppressed,
      run: async () => void (await actions.unsuppress(alert)),
    },
    {
      ...step,
      id: 'suppress',
      label: suppressed ? t('alerts:alertActions.changeSuppression') : t('alerts:alertDetails.suppress'),
      hint: suppressed ? t('alerts:alertActions.changeSuppressionHint') : t('alerts:alertDetails.silenceThisAlertStopsNotificationsWithoutResolving'),
      visibleFor: () => open || suppressed,
      confirm: 'warning',
      confirmation: 'own',
      run: async () => actions.requestSuppress(alert),
    },
    // Service Management selects the partner's ticket system.
    {
      ...always,
      id: 'create-ticket',
      label: t('alerts:alertDetailPage.createTicket'),
      permission: 'tickets:write',
      visibleFor: () => ticketMode === 'native',
      run: async () => onCreateTicket(),
      testId: 'alert-create-ticket',
    },
    {
      ...always,
      id: 'create-psa-ticket',
      label: t('alerts:alertDetailPage.createPsaTicket'),
      permission: 'tickets:write',
      visibleFor: () => offersPsaTicket(ticketMode, alert.status),
      busy: psaTicketPending,
      run: onCreatePsaTicket,
      testId: 'alert-create-psa-ticket',
    },
    {
      ...step,
      id: 'dismiss',
      label: t('alerts:alertDetails.dismiss'),
      hint: t('alerts:alertDetails.dismissHint'),
      visibleFor: () => alert.status !== 'dismissed',
      confirm: 'destructive',
      confirmation: 'own',
      run: async () => actions.requestDismiss(alert),
    },
  ];
}
