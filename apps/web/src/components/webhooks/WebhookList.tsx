import { useMemo, useState, type MouseEvent } from 'react';
import { Pencil, Trash2, Play, ToggleLeft, ToggleRight } from 'lucide-react';
import { CHIP_TONE } from '../shared/chipTones';
import { cn } from '@/lib/utils';
import { FilterSelect } from '../shared/FilterSelect';
import { SearchBox } from '../shared/filter/SearchBox';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useTranslation } from 'react-i18next';
import { ListPager } from '../shared/list/ListPager';
import { SortableTh } from '../shared/SortableTh';
import { useSortedPages } from '../settings/useSortedPages';
import { webhookEventLabel } from './webhookEventLabel';

// The API's status vocabulary (routes/webhooks.ts). PATCH takes the same
// values, so the toggle and the edit form's switch write `status`, never an
// `enabled` flag the API would strip (#6767).
export type WebhookOwnerFilter = 'all' | 'organization' | 'partner';

export type WebhookStatus = 'active' | 'paused' | 'failed';

type DisplayStatus = 'active' | 'disabled';

/** Only an `active` webhook delivers; `paused` and `failed` both read as off. */
export const isWebhookActive = (webhook: Pick<Webhook, 'status' | 'enabled'>): boolean => {
  if (webhook.status) return webhook.status === 'active';
  return webhook.enabled !== false;
};

export type WebhookAuthType = 'hmac' | 'bearer';

export type WebhookHeader = {
  key: string;
  // GET /webhooks returns every header value as a redaction marker object.
  value: unknown;
};

export type Webhook = {
  id: string;
  orgId?: string | null;
  partnerId?: string | null;
  ownerScope?: 'organization' | 'partner';
  name: string;
  url: string;
  events: string[];
  payloadVersion?: 1 | 2;
  status?: WebhookStatus;
  enabled?: boolean;
  lastDeliveryAt?: string | null;
  successCount?: number;
  failureCount?: number;
  // Set by GET /webhooks in place of the secret itself, which is never returned.
  hasSecret?: boolean;
  // Derived by the API (#9652): 'bearer' when an `Authorization: Bearer …`
  // header is stored, else 'hmac' when a signing secret is, else 'none'.
  authType?: WebhookAuthType | 'none';
  headers?: WebhookHeader[];
};

/** The actions stay in view while the table scrolls beneath them; on a phone they would leave no room to read the rest. */
const STICKY_END = 'bg-card sm:sticky sm:right-0 sm:shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.15)]';

type WebhookListProps = {
  webhooks: Webhook[];
  onEdit?: (webhook: Webhook) => void;
  onDelete?: (webhook: Webhook) => void;
  onTest?: (webhook: Webhook) => void | Promise<void>;
  onToggle?: (webhook: Webhook, enabled: boolean) => void | Promise<void>;
  onSelect?: (webhook: Webhook) => void;
  selectedWebhookId?: string | null;
  timezone?: string;
  /** False when the host already titles the panel (embedded in Integrations). */
  showTitle?: boolean;
  ownerScope?: WebhookOwnerFilter;
  onOwnerScopeChange?: (value: WebhookOwnerFilter) => void;
};

const statusStyles: Record<DisplayStatus, string> = {
  active: CHIP_TONE.success,
  disabled: CHIP_TONE.neutral
};

const getStatus = (webhook: Webhook): DisplayStatus => (isWebhookActive(webhook) ? 'active' : 'disabled');

const formatTimestamp = (value: string | null | undefined, timezone: string | undefined, t: (key: string) => string) => {
  if (!value) return t('longTail.webhooks.WebhookList.notAvailable');
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatDateTime(date, { timeZone: timezone });
};

export default function WebhookList({
  webhooks,
  onEdit,
  onDelete,
  onTest,
  onToggle,
  onSelect,
  selectedWebhookId,
  timezone,
  showTitle = true,
  ownerScope,
  onOwnerScopeChange
}: WebhookListProps) {
  const { t } = useTranslation('common');
  const [query, setQuery] = useState('');
  const [localOwnerScope, setLocalOwnerScope] = useState<WebhookOwnerFilter>('all');
  const ownerFilter = ownerScope ?? localOwnerScope;
  const [statusFilter, setStatusFilter] = useState<DisplayStatus | 'all'>('all');
  const [testingId, setTestingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const filteredWebhooks = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();

    return webhooks.filter(webhook => {
      const matchesQuery =
        normalizedQuery.length === 0
          ? true
          : webhook.name.toLowerCase().includes(normalizedQuery) ||
            webhook.url.toLowerCase().includes(normalizedQuery);
      const matchesStatus = statusFilter === 'all' ? true : getStatus(webhook) === statusFilter;

      const matchesOwner = ownerFilter === 'all' || (ownerFilter === 'partner' ? Boolean(webhook.partnerId) : !webhook.partnerId);
      return matchesQuery && matchesStatus && matchesOwner;
    });
  }, [webhooks, query, statusFilter, ownerFilter]);

  const list = useSortedPages({
    rows: filteredWebhooks,
    testId: 'webhooks',
    // The address holds the tab of the Integrations page and the owner filter.
    inAddress: false,
    valueOf: {
      name: (webhook) => webhook.name,
      url: (webhook) => webhook.url,
      status: (webhook) => (getStatus(webhook) === 'active' ? t('common:states.active') : t('common:states.disabled')),
      delivered: (webhook) => (webhook.lastDeliveryAt ? Date.parse(webhook.lastDeliveryAt) : null),
    },
  });

  // Write actions render only when their handler is supplied, so a read-only
  // caller gets the list without controls that would be refused.
  const hasRowActions = Boolean(onTest || onEdit || onDelete);

  const handleTest = async (webhook: Webhook) => {
    if (!onTest) return;
    setTestingId(webhook.id);
    try {
      await onTest(webhook);
    } finally {
      setTestingId(null);
    }
  };

  const handleToggle = async (webhook: Webhook, event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!onToggle) return;
    const nextEnabled = getStatus(webhook) !== 'active';
    setTogglingId(webhook.id);
    try {
      await onToggle(webhook, nextEnabled);
    } finally {
      setTogglingId(null);
    }
  };

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          {showTitle && (
            <h2 className="text-lg font-semibold">{t('longTail.webhooks.WebhookList.title')}</h2>
          )}
          <p className="text-sm text-muted-foreground">
            {t('longTail.webhooks.WebhookList.webhookCount', { filtered: filteredWebhooks.length, total: webhooks.length })}
          </p>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
          <div className="flex h-10 w-full items-center rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring [&>div]:w-full [&>div]:max-w-none sm:w-64">
            {/* Every webhook is loaded: the list follows each key. */}
            <SearchBox
              value={query}
              onChange={(value) => { setQuery(value); list.resetPage(); }}
              scope={t('longTail.webhooks.WebhookList.searchPlaceholder')}
              wait={false}
              testId="webhooks-search"
            />
          </div>
          <FilterSelect
            label={t('longTail.webhooks.ownership.label')}
            value={ownerFilter}
            onChange={event => {
              const value = event.target.value as WebhookOwnerFilter;
              setLocalOwnerScope(value);
              onOwnerScopeChange?.(value);
              list.resetPage();
            }}
            className="w-full sm:w-44"
          >
            <option value="all">{t('longTail.webhooks.ownership.all')}</option>
            <option value="organization">{t('longTail.webhooks.ownership.organization')}</option>
            <option value="partner">{t('longTail.webhooks.ownership.allOrganizations')}</option>
          </FilterSelect>
          <FilterSelect
            label={t('longTail.webhooks.WebhookList.filters.statusFilterLabel')}
            value={statusFilter}
            onChange={event => {
              setStatusFilter(event.target.value as DisplayStatus | 'all');
              list.resetPage();
            }}
            className="w-full sm:w-36"
          >
            <option value="all">{t('longTail.webhooks.WebhookList.filters.allStatuses')}</option>
            <option value="active">{t('common:states.active')}</option>
            <option value="disabled">{t('common:states.disabled')}</option>
          </FilterSelect>
        </div>
      </div>

      <div className="mt-6 overflow-x-auto rounded-md border">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <SortableTh {...list.column('name', t('common:labels.name'))} className="px-4 py-3 font-semibold" />
              <SortableTh {...list.column('url', t('longTail.webhooks.WebhookList.headers.url'))} className="px-4 py-3 font-semibold" />
              <th className="px-4 py-3">{t('longTail.webhooks.WebhookList.headers.events')}</th>
              <SortableTh {...list.column('status', t('common:labels.status'))} className="px-4 py-3 font-semibold" />
              <SortableTh {...list.column('delivered', t('longTail.webhooks.WebhookList.headers.lastTriggered'))} className="px-4 py-3 font-semibold" />
              {hasRowActions && <th className={cn('px-4 py-3 text-right', STICKY_END, 'bg-muted')}>{t('common:labels.actions')}</th>}
            </tr>
          </thead>
          <tbody className="divide-y">
            {filteredWebhooks.length === 0 ? (
              <tr>
                <td colSpan={hasRowActions ? 6 : 5} className="px-4 py-12 text-center">
                  <p className="text-sm text-muted-foreground">{t('longTail.webhooks.WebhookList.empty')}</p>
                </td>
              </tr>
            ) : (
              list.pageRows.map(webhook => {
                const isTesting = testingId === webhook.id;
                const isToggling = togglingId === webhook.id;
                const eventsToShow = webhook.events.slice(0, 2);
                const remainingEvents = webhook.events.length - eventsToShow.length;
                const status = getStatus(webhook);
                const lastTriggered = webhook.lastDeliveryAt;

                return (
                  <tr
                    key={webhook.id}
                    onClick={() => onSelect?.(webhook)}
                    className={cn(
                      'transition hover:bg-muted/40',
                      selectedWebhookId === webhook.id && 'bg-muted/30'
                    )}
                  >
                    <td className="px-4 py-3 text-sm font-medium">
                      {onSelect ? (
                        <button
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation(); // the row opens it too
                            onSelect(webhook);
                          }}
                          className="rounded-sm text-left font-medium hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {webhook.name}
                        </button>
                      ) : (
                        webhook.name
                      )}
                      {webhook.partnerId && (
                        <span data-testid="webhook-partner-badge" className="mt-1 block w-fit rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                          {t('longTail.webhooks.ownership.allOrganizations')}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      <span className="truncate block max-w-[140px] 2xl:max-w-[260px]" title={webhook.url}>
                        {webhook.url}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      {webhook.events.length === 0 ? (
                        <span>{t('common:labels.none')}</span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {eventsToShow.map(event => (
                            <span
                              key={event}
                              title={event}
                              className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs font-medium"
                            >
                              {webhookEventLabel(event, t)}
                            </span>
                          ))}
                          {remainingEvents > 0 && (
                            <span className="text-xs text-muted-foreground">
                              {t('longTail.webhooks.WebhookList.moreEvents', { count: remainingEvents })}
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-sm">
                      {onToggle ? (
                        <button
                          type="button"
                          data-print="keep"
                          onClick={event => handleToggle(webhook, event)}
                          disabled={isToggling}
                          className={cn(
                            'inline-flex items-center gap-2 rounded-full border px-2.5 py-1 text-xs font-medium transition',
                            statusStyles[status],
                            isToggling && 'cursor-not-allowed opacity-60'
                          )}
                        >
                          {status === 'active' ? (
                            <ToggleRight className="h-4 w-4" />
                          ) : (
                            <ToggleLeft className="h-4 w-4" />
                          )}
                          {status === 'active' ? t('common:states.active') : t('common:states.disabled')}
                        </button>
                      ) : (
                        <span
                          className={cn(
                            'inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium',
                            statusStyles[status]
                          )}
                        >
                          {status === 'active' ? t('common:states.active') : t('common:states.disabled')}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-sm">
                      <div className="space-y-2">
                        <p className="text-sm text-muted-foreground">{formatTimestamp(lastTriggered, timezone, t)}</p>
                        {(webhook.successCount != null || webhook.failureCount != null) && (
                          <div className="flex items-center gap-2">
                            <span className="inline-flex items-center rounded-full bg-success/15 px-2 py-0.5 text-xs font-medium text-success-ink">
                              {t('longTail.webhooks.WebhookList.successCount', { count: webhook.successCount ?? 0 })}
                            </span>
                            <span className="inline-flex items-center rounded-full bg-destructive/15 px-2 py-0.5 text-xs font-medium text-destructive-ink">
                              {t('longTail.webhooks.WebhookList.failedCount', { count: webhook.failureCount ?? 0 })}
                            </span>
                          </div>
                        )}
                      </div>
                    </td>
                    {hasRowActions && (
                    <td className={cn('px-4 py-3 text-right', STICKY_END)}>
                      <div className="flex justify-end gap-2">
                        {onTest && (
                        <span title={status === 'active' ? undefined : t('longTail.webhooks.WebhooksPage.details.inactiveNote')}>
                        <button
                          type="button"
                          onClick={event => {
                            event.stopPropagation();
                            handleTest(webhook);
                          }}
                          disabled={isTesting || status !== 'active'}
                          className="inline-flex h-8 items-center gap-1 rounded-md border px-2 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {isTesting ? (
                            <span className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" />
                          ) : (
                            <Play className="h-3 w-3" />
                          )}
                          {t('longTail.webhooks.WebhookList.actions.test')}
                        </button>
                        </span>
                        )}
                        {onEdit && (
                        <button
                          type="button"
                          onClick={event => {
                            event.stopPropagation();
                            onEdit(webhook);
                          }}
                          className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
                          title={t('longTail.webhooks.WebhookList.actions.editWebhook')}
                        >
                          <Pencil className="h-4 w-4" />
                        </button>
                        )}
                        {onDelete && (
                        <button
                          type="button"
                          onClick={event => {
                            event.stopPropagation();
                            onDelete(webhook);
                          }}
                          className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted text-destructive"
                          title={t('longTail.webhooks.WebhookList.actions.deleteWebhook')}
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                        )}
                      </div>
                    </td>
                    )}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      {list.pager && <ListPager {...list.pager} />}
    </div>
  );
}
