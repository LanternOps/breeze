import { useState, type ReactNode } from 'react';
import { CheckCircle, XCircle, Clock, RotateCcw } from 'lucide-react';
import { CHIP_TONE } from '../shared/chipTones';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useTranslation } from 'react-i18next';
import { useOrgStore } from '../../stores/orgStore';
import { EntityLink } from '../shared/EntityLink';
import { webhookEventLabel } from './webhookEventLabel';

export type WebhookDeliveryStatus = 'success' | 'failed' | 'pending' | 'waiting';

export type WebhookDelivery = {
  id: string;
  orgId?: string | null;
  timestamp: string;
  event: string;
  status: WebhookDeliveryStatus;
  responseCode?: number | null;
  attempt?: number;
  /** When the next try is due. Set only while the delivery waits for one. */
  nextAttemptAt?: string | null;
  /** The stored short reason of the last failed attempt, if any. */
  errorMessage?: string | null;
};

/**
 * Map one row of `GET /webhooks/:id/deliveries` onto the table's row shape.
 * The API speaks `pending | delivered | failed | retrying | scheduled`, `createdAt` and
 * `responseStatus`; an unmapped status would leave the row without an icon
 * and crash the whole page, so anything unknown renders as pending.
 * `nextAttemptAt` is the time of the next try only for `scheduled`; on a row
 * being sent it is the end of a lease, so it is not carried over.
 */
export function normalizeDelivery(raw: Record<string, unknown>): WebhookDelivery {
  const status = raw.status;
  const mapped: WebhookDeliveryStatus =
    status === 'delivered' || status === 'success'
      ? 'success'
      : status === 'failed'
        ? 'failed'
        : status === 'scheduled'
          ? 'waiting'
          : 'pending';
  const responseCode = raw.responseCode ?? raw.responseStatus;
  return {
    id: String(raw.id),
    orgId: typeof raw.orgId === 'string' ? raw.orgId : null,
    timestamp: String(raw.timestamp ?? raw.createdAt ?? ''),
    event: String(raw.event ?? raw.eventType ?? ''),
    status: mapped,
    responseCode: typeof responseCode === 'number' ? responseCode : null,
    attempt: typeof raw.attempt === 'number' ? raw.attempt : undefined,
    nextAttemptAt: mapped === 'waiting' && typeof raw.nextAttemptAt === 'string' ? raw.nextAttemptAt : null,
    errorMessage: typeof raw.errorMessage === 'string' && raw.errorMessage.trim() !== ''
      ? raw.errorMessage
      : null,
  };
}

type WebhookDeliveryHistoryProps = {
  /** One page of them. */
  deliveries: WebhookDelivery[];
  /** How many there are on all pages; without it, `deliveries` is all there is. */
  total?: number;
  /** The way to the other pages, drawn under the table. */
  pager?: ReactNode;
  /** Another page is being read: these rows are the former ones. */
  busy?: boolean;
  onRetry?: (delivery: WebhookDelivery) => void | Promise<void>;
  /** A retry was sent and its delivery is not read yet; turns every Retry off. */
  retryLocked?: boolean;
  timezone?: string;
  showOrganization?: boolean;
  /** Why no delivery can be retried now; turns every Retry off. */
  retryDisabledReason?: string;
  /** The webhook has counted deliveries, so an empty history is not "none yet". */
  hasCountedDeliveries?: boolean;
};

const statusStyles: Record<WebhookDeliveryStatus, string> = {
  success: CHIP_TONE.success,
  failed: CHIP_TONE.danger,
  pending: CHIP_TONE.warning,
  waiting: CHIP_TONE.warning
};

const statusIcons: Record<WebhookDeliveryStatus, typeof CheckCircle> = {
  success: CheckCircle,
  failed: XCircle,
  pending: Clock,
  waiting: Clock
};

/**
 * The Response cell: the status code, the failure reason, or both. An HTTP
 * failure's reason already starts with "HTTP <code>" ("HTTP 503: Upstream is
 * overloaded."), so the code is not repeated above it. A transport failure
 * has no code, only its reason ("the connection was refused").
 */
function ResponseCell({ delivery }: { delivery: WebhookDelivery }) {
  const code = delivery.responseCode ? `HTTP ${delivery.responseCode}` : null;
  const reason = delivery.errorMessage ?? null;
  if (!code && !reason) return <>—</>;
  const showCode = code !== null && !(reason !== null && reason.startsWith(code));
  return (
    <div className="space-y-0.5">
      {showCode && <div>{code}</div>}
      {reason && (
        <div className="max-w-xs break-words text-xs" data-testid="webhook-delivery-reason">
          {reason}
        </div>
      )}
    </div>
  );
}

/** The organization a delivery is about. The API sends its id; the name is the one in the caller's own list. */
function DeliveryOrganization({ orgId }: { orgId: string }) {
  const { t } = useTranslation('common');
  const name = useOrgStore(state => state.organizations.find(org => org.id === orgId)?.name);
  const listed = useOrgStore(state => state.organizationsLoaded);
  if (name) return <EntityLink kind="org" id={orgId} name={name} tone="muted" />;
  return listed
    ? <>{t('longTail.webhooks.WebhookDeliveryHistory.organizationNotListed')}</>
    : <>{t('longTail.webhooks.WebhookDeliveryHistory.organizationNameUnavailable')}</>;
}

function formatTimestamp(value: string, timezone?: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatDateTime(date, { timeZone: timezone });
}

export default function WebhookDeliveryHistory({
  deliveries,
  total = deliveries.length,
  pager,
  busy = false,
  onRetry,
  retryLocked = false,
  timezone,
  showOrganization = false,
  retryDisabledReason,
  hasCountedDeliveries = false
}: WebhookDeliveryHistoryProps) {
  const { t } = useTranslation('common');
  const [retryingId, setRetryingId] = useState<string | null>(null);

  const handleRetry = async (delivery: WebhookDelivery) => {
    if (!onRetry) return;
    setRetryingId(delivery.id);
    try {
      await onRetry(delivery);
    } finally {
      setRetryingId(null);
    }
  };

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div>
        <h2 className="text-lg font-semibold">{t('longTail.webhooks.WebhookDeliveryHistory.title')}</h2>
        <p className="text-sm text-muted-foreground">
          {t('longTail.webhooks.WebhookDeliveryHistory.deliveryAttempts', { count: total })}
        </p>
      </div>

      <div className="mt-6 rounded-md border">
      <div className={cn('overflow-x-auto', busy && 'opacity-60')} aria-busy={busy}>
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3">{t('longTail.webhooks.WebhookDeliveryHistory.headers.timestamp')}</th>
              <th className="px-4 py-3">{t('longTail.webhooks.WebhookDeliveryHistory.headers.event')}</th>
              {showOrganization && <th className="px-4 py-3">{t('longTail.webhooks.ownership.organization')}</th>}
              <th className="px-4 py-3">{t('common:labels.status')}</th>
              <th className="px-4 py-3">{t('longTail.webhooks.WebhookDeliveryHistory.headers.response')}</th>
              {onRetry && <th className="px-4 py-3 text-right">{t('longTail.webhooks.WebhookDeliveryHistory.headers.action')}</th>}
            </tr>
          </thead>
          <tbody className="divide-y">
            {deliveries.length === 0 ? (
              <tr>
                <td colSpan={4 + Number(Boolean(onRetry)) + Number(showOrganization)} className="px-4 py-12 text-center" data-testid="webhook-deliveries-empty">
                  <p className="text-sm text-muted-foreground">
                    {hasCountedDeliveries
                      ? t('longTail.webhooks.WebhookDeliveryHistory.emptyAfterRetention')
                      : t('longTail.webhooks.WebhookDeliveryHistory.empty')}
                  </p>
                </td>
              </tr>
            ) : (
              deliveries.map(delivery => {
                const Icon = statusIcons[delivery.status];
                const isRetrying = retryingId === delivery.id;

                return (
                  <tr key={delivery.id} className="transition hover:bg-muted/40">
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      {formatTimestamp(delivery.timestamp, timezone)}
                    </td>
                    <td className="px-4 py-3 text-sm font-medium" title={delivery.event}>{webhookEventLabel(delivery.event, t)}</td>
                    {showOrganization && (
                      <td className="px-4 py-3 text-sm text-muted-foreground">
                        {delivery.orgId ? <DeliveryOrganization orgId={delivery.orgId} /> : t('longTail.webhooks.ownership.test')}
                      </td>
                    )}
                    <td className="px-4 py-3 text-sm">
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium',
                          statusStyles[delivery.status]
                        )}
                      >
                        <Icon className="h-3.5 w-3.5" />
                        {t(/* i18n-dynamic */ `longTail.webhooks.WebhookDeliveryHistory.status.${delivery.status}`)}
                      </span>
                      {(delivery.status === 'pending' || delivery.status === 'waiting') && (
                        <div className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                          {Boolean(delivery.attempt) && (
                            <p>{t('longTail.webhooks.WebhookDeliveryHistory.attempts', { count: delivery.attempt })}</p>
                          )}
                          {delivery.nextAttemptAt && (
                            <p>
                              {t('longTail.webhooks.WebhookDeliveryHistory.nextTry', {
                                time: formatTimestamp(delivery.nextAttemptAt, timezone)
                              })}
                            </p>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      <ResponseCell delivery={delivery} />
                    </td>
                    {onRetry && (
                    <td className="px-4 py-3 text-right">
                      <span title={retryDisabledReason}>
                      <button
                        type="button"
                        onClick={() => handleRetry(delivery)}
                        disabled={delivery.status !== 'failed' || isRetrying || busy || retryLocked || Boolean(retryDisabledReason)}
                        className="inline-flex h-8 items-center gap-1 rounded-md border px-2 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        {isRetrying ? t('longTail.webhooks.WebhookDeliveryHistory.retrying') : t('common:actions.retry')}
                      </button>
                      </span>
                    </td>
                    )}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      {pager}
      </div>
    </div>
  );
}
