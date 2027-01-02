import { useState, type ReactNode } from 'react';
import { CheckCircle, XCircle, Clock, RotateCcw } from 'lucide-react';
import { CHIP_TONE } from '../shared/chipTones';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useTranslation } from 'react-i18next';
import { useOrgStore } from '../../stores/orgStore';
import { OrgName } from '../scripts/ScriptScope';
import { ColumnChooser, useListPreferences, type ListColumn } from '../shared/list';
import { ListCards } from '../shared/list/ListCards';
import { ListTable, resolveColumns } from '../shared/list/ListTable';
import { EmptyState } from '../shared/states';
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

function StatusCell({ delivery, timezone }: { delivery: WebhookDelivery; timezone?: string }) {
  const { t } = useTranslation('common');
  const Icon = statusIcons[delivery.status];
  return (
    <>
      <span
        className={cn(
          'inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium',
          statusStyles[delivery.status]
        )}
      >
        <Icon className="h-3.5 w-3.5" aria-hidden />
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
    </>
  );
}

/** The organization a delivery is about. The API sends its id; the name is the one in the caller's own list. */
function DeliveryOrganization({ orgId }: { orgId: string }) {
  const { t } = useTranslation('common');
  const name = useOrgStore(state => state.organizations.find(org => org.id === orgId)?.name);
  const listed = useOrgStore(state => state.organizationsLoaded);
  if (name) return <OrgName orgId={orgId} name={name} />;
  return listed
    ? <>{t('longTail.webhooks.WebhookDeliveryHistory.organizationNotListed')}</>
    : <>{t('longTail.webhooks.WebhookDeliveryHistory.organizationNameUnavailable')}</>;
}

function formatTimestamp(value: string, timezone?: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatDateTime(date, { timeZone: timezone });
}

const COLUMNS = ['timestamp', 'event', 'organization', 'status', 'response'];
const NO_CONTEXT = { scope: 'org', orgId: null, permissions: new Set<string>() } as const;
// The server has one order, the newest first, and takes no other.
const noSort = () => {};

/**
 * One page of the deliveries of a webhook. The page that owns the webhook reads them, keeps the page number
 * and the rows while the next page is read; so the parts of the shared list are used here, not the list.
 */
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

  const label = t('longTail.webhooks.WebhookDeliveryHistory.title');
  const columns: ListColumn<WebhookDelivery>[] = [
    {
      id: 'timestamp', label: t('longTail.webhooks.WebhookDeliveryHistory.headers.timestamp'), card: 'subtitle',
      cell: (delivery) => <span className="text-muted-foreground">{formatTimestamp(delivery.timestamp, timezone)}</span>,
    },
    {
      id: 'event', label: t('longTail.webhooks.WebhookDeliveryHistory.headers.event'), card: 'title', locked: true,
      cell: (delivery) => <span className="break-words font-medium" title={delivery.event}>{webhookEventLabel(delivery.event, t)}</span>,
    },
    {
      id: 'organization', label: t('longTail.webhooks.ownership.organization'), available: () => showOrganization,
      cell: (delivery) => (delivery.orgId ? <DeliveryOrganization orgId={delivery.orgId} /> : t('longTail.webhooks.ownership.test')),
    },
    { id: 'status', label: t('common:labels.status'), cell: (delivery) => <StatusCell delivery={delivery} timezone={timezone} /> },
    {
      id: 'response', label: t('longTail.webhooks.WebhookDeliveryHistory.headers.response'),
      cell: (delivery) => <div className="text-muted-foreground"><ResponseCell delivery={delivery} /></div>,
    },
  ];
  const prefs = useListPreferences({ listId: 'webhook-deliveries', columnIds: COLUMNS, defaultColumns: COLUMNS, lockedColumns: ['event'] });
  const visible = new Set(prefs.visibleColumnIds);
  const { shown, chooserItems } = resolveColumns(columns, prefs.preferences.columns.map((column) => column.id), visible, NO_CONTEXT);

  const renderRetry = onRetry && ((delivery: WebhookDelivery) => {
    const isRetrying = retryingId === delivery.id;
    return (
      <span title={retryDisabledReason}>
        <button
          type="button"
          onClick={() => handleRetry(delivery)}
          disabled={delivery.status !== 'failed' || isRetrying || busy || retryLocked || Boolean(retryDisabledReason)}
          className="inline-flex h-8 items-center gap-1 whitespace-nowrap rounded-md border px-2 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden />
          {isRetrying ? t('longTail.webhooks.WebhookDeliveryHistory.retrying') : t('common:actions.retry')}
        </button>
      </span>
    );
  });

  const drawn = { columns: shown, rows: deliveries, getRowId: (delivery: WebhookDelivery) => delivery.id, sort: null, renderRowActions: renderRetry };
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold">{label}</h2>
          <p className="text-sm text-muted-foreground">
            {t('longTail.webhooks.WebhookDeliveryHistory.deliveryAttempts', { count: total })}
          </p>
        </div>
        {deliveries.length > 0 && (
          <ColumnChooser
            items={chooserItems}
            visibleIds={visible}
            onToggle={prefs.toggleColumn}
            onMove={(id, direction) => prefs.moveColumn(id, direction, new Set(shown.map((column) => column.id)))}
            onReset={prefs.resetColumns}
            testId="webhook-deliveries-columns"
          />
        )}
      </div>

      {deliveries.length === 0 ? (
        <EmptyState
          title={hasCountedDeliveries
            ? t('longTail.webhooks.WebhookDeliveryHistory.emptyAfterRetention')
            : t('longTail.webhooks.WebhookDeliveryHistory.empty')}
          testId="webhook-deliveries-empty"
        />
      ) : (
        <div className={cn(busy && 'opacity-60')} aria-busy={busy}>
          <ListTable
            {...drawn}
            label={label}
            onSort={noSort}
            // The rows that are drawn: the page number is not known here.
            total={deliveries.length}
            offset={0}
            cards={<ListCards {...drawn} onSortChange={noSort} testId="webhook-deliveries-cards" />}
            testId="webhook-deliveries-table"
          />
        </div>
      )}
      {pager}
    </section>
  );
}
