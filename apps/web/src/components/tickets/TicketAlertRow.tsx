import '@/lib/i18n';
import { CheckCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { usePermissions } from '../../lib/permissions';
import ResolveButton from '../alerts/ResolveButton';
import { ActionMenu, type ActionMenuItem } from '../shared/ActionMenu';
import type { ActionableAlert, AlertActions } from '../alerts/useAlertActions';

export type TicketAlertActions = Pick<AlertActions<ActionableAlert>, 'acknowledge' | 'requestResolve' | 'requestSuppress' | 'unsuppress' | 'requestDismiss' | 'submittingIds'>;

interface Props {
  alert: { id: string; title: string | null; severity: string | null; status: string | null };
  /** What an alert without a title is called here. */
  fallbackTitle: string;
  /** `<testId>-<alert id>` is the row; its parts add their name before the id. */
  testId: string;
  /** Left out, the row only shows the alert. */
  actions?: TicketAlertActions;
}

// Severity is status: tint + ink, never colour alone (the word is printed).
const NEUTRAL = 'bg-muted text-foreground/70 border-border dark:text-muted-foreground';
const SEVERITY_CLASS: Record<string, string> = {
  critical: 'bg-destructive/15 text-destructive-ink border-destructive/30',
  high: 'bg-warning/15 text-warning-ink border-warning/30',
  medium: 'bg-warning/10 text-warning-ink border-warning/20',
  low: NEUTRAL,
  info: NEUTRAL,
};
const STATUSES = new Set(['active', 'acknowledged', 'resolved', 'suppressed', 'dismissed']);

/** An alert beside a ticket, linked to it or raised by its device: one row for both lists. */
export default function TicketAlertRow({ alert, fallbackTitle, testId, actions }: Props) {
  const { t } = useTranslation('alerts');
  const { can } = usePermissions();
  const severity = alert.severity?.toLowerCase() ?? '';
  const status = alert.status ?? '';
  const title = alert.title || fallbackTitle;
  const target: ActionableAlert = { id: alert.id, title, status };
  const busy = actions?.submittingIds.has(alert.id) ?? false;
  // As on the alerts page: who may, and in which state.
  const canAcknowledge = actions && can('alerts', 'acknowledge') && status === 'active';
  const canResolve = actions && can('alerts', 'write') && (status === 'active' || status === 'acknowledged');

  // The rarer ones are in the row's menu.
  const more: ActionMenuItem[] = [];
  if (actions && can('alerts', 'write') && STATUSES.has(status) && status !== 'dismissed') {
    if (status === 'suppressed') {
      more.push({
        id: 'unsuppress', label: t('alertActions.endSuppression'), hint: t('alertActions.endSuppressionHint'),
        onSelect: () => void actions.unsuppress(target),
      });
    } else if (status !== 'resolved') {
      more.push({
        id: 'suppress', label: t('alertList.suppress'), hint: t('alertList.silenceThisAlertStopsNotificationsWithoutResolving'),
        onSelect: () => actions.requestSuppress(target),
      });
    }
    more.push({ id: 'dismiss', label: t('alertList.dismissPermanently'), tone: 'destructive', onSelect: () => actions.requestDismiss(target) });
  }

  return (
    <li className="min-w-0 text-xs" data-testid={`${testId}-${alert.id}`}>
      <div className="flex min-w-0 items-center gap-1.5">
        {SEVERITY_CLASS[severity] && (
          <span
            className={cn('inline-flex shrink-0 items-center whitespace-nowrap rounded-md border px-1.5 py-0.5 font-medium', SEVERITY_CLASS[severity])}
            data-testid={`${testId}-severity-${alert.id}`}
          >
            {t(/* i18n-dynamic */ `alertDetails.severity.${severity}`)}
          </span>
        )}
        {can('alerts', 'read') ? (
          <a href={`/alerts#${alert.id}`} className="min-w-0 truncate hover:underline" title={title} data-testid={`${testId}-link-${alert.id}`}>
            {title}
          </a>
        ) : (
          // Cut off, a text could not be read in full without a pointer: it wraps.
          <span className="min-w-0 break-words">{title}</span>
        )}
      </div>
      {(STATUSES.has(status) || canAcknowledge || canResolve) && (
        <div className="mt-0.5 flex flex-wrap items-center gap-1">
          {STATUSES.has(status) && (
            <span className="mr-auto text-muted-foreground" data-testid={`${testId}-status-${alert.id}`}>
              {t(/* i18n-dynamic */ `alertDetails.status.${status}`)}
            </span>
          )}
          {canAcknowledge && (
            <button
              type="button"
              onClick={() => void actions.acknowledge(target)}
              disabled={busy}
              title={t('alertList.markAsSeenStopsEscalationButKeeps')}
              aria-label={t('alertList.acknowledgeAlert', { title })}
              data-testid={`${testId}-ack-${alert.id}`}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              <CheckCircle className="h-3.5 w-3.5" aria-hidden="true" />
              {t('alertList.ack')}
            </button>
          )}
          {canResolve && (
            <ResolveButton
              alertTitle={title}
              look="row"
              disabled={busy}
              onResolve={() => actions.requestResolve(target)}
              testId={`${testId}-resolve-${alert.id}`}
            />
          )}
          <ActionMenu
            label={t('tickets:ticketFocus.endpoint.alertMenu', { title })}
            items={more.map((item) => ({ ...item, disabled: busy, testId: `${testId}-${item.id}-${alert.id}` }))}
            testId={`${testId}-menu-${alert.id}`}
            triggerClassName="inline-flex items-center rounded-md px-1.5 py-1 text-muted-foreground hover:bg-muted hover:text-foreground"
          />
        </div>
      )}
    </li>
  );
}
