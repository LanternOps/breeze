import { useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { ToggleLeft, ToggleRight } from 'lucide-react';
import { CHIP_TONE } from '../shared/chipTones';
import { cn } from '@/lib/utils';
import { FilterSelect } from '../shared/FilterSelect';
import { SearchBox } from '../shared/filter/SearchBox';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useTranslation } from 'react-i18next';
import { ObjectList, type ListColumn, type ObjectAction } from '../shared/list';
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

export const NONE_BUSY: ReadonlySet<string> = new Set();

/** Runs `act` with `id` in the busy set, however it ends. */
export async function whileBusy(id: string, setBusy: Dispatch<SetStateAction<ReadonlySet<string>>>, act: () => unknown) {
  setBusy(prev => new Set(prev).add(id));
  try {
    await act();
  } finally {
    setBusy(prev => new Set([...prev].filter(busy => busy !== id)));
  }
}

const DEFAULT_COLUMNS = ['name', 'url', 'events', 'status', 'delivered'];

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
  // Several rows can be busy at once: each answer ends only its own wait.
  const [testing, setTesting] = useState(NONE_BUSY);
  const [toggling, setToggling] = useState(NONE_BUSY);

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

  const statusLabel = (webhook: Webhook) => (getStatus(webhook) === 'active' ? t('common:states.active') : t('common:states.disabled'));

  const columns: ListColumn<Webhook>[] = [
    {
      id: 'name',
      label: t('common:labels.name'),
      locked: true,
      card: 'title',
      sortKey: 'name',
      exportValue: webhook => webhook.name,
      cell: webhook => (
        <div className="sm:min-w-28">
          {onSelect ? (
            <button
              type="button"
              onClick={() => onSelect(webhook)}
              className="rounded-sm text-left font-medium [overflow-wrap:anywhere] hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            >
              {webhook.name}
            </button>
          ) : (
            <span className="font-medium [overflow-wrap:anywhere]">{webhook.name}</span>
          )}
          {webhook.partnerId && (
            <span data-testid="webhook-partner-badge" className="mt-1 block w-fit rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
              {t('longTail.webhooks.ownership.allOrganizations')}
            </span>
          )}
        </div>
      ),
    },
    {
      id: 'url',
      label: t('longTail.webhooks.WebhookList.headers.url'),
      sortKey: 'url',
      exportValue: webhook => webhook.url,
      cell: webhook => (
        <span className="block break-all text-muted-foreground sm:line-clamp-2 sm:w-24 2xl:w-[260px]" title={webhook.url}>
          {webhook.url}
        </span>
      ),
    },
    {
      id: 'events',
      label: t('longTail.webhooks.WebhookList.headers.events'),
      cell: webhook => {
        if (webhook.events.length === 0) return <span className="text-muted-foreground">{t('common:labels.none')}</span>;
        const remainingEvents = webhook.events.length - 2;
        return (
          <div className="flex flex-wrap gap-1 text-muted-foreground">
            {webhook.events.slice(0, 2).map(event => (
              <span key={event} title={event} className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs font-medium">
                {webhookEventLabel(event, t)}
              </span>
            ))}
            {remainingEvents > 0 && (
              <span className="text-xs text-muted-foreground">
                {t('longTail.webhooks.WebhookList.moreEvents', { count: remainingEvents })}
              </span>
            )}
          </div>
        );
      },
    },
    {
      id: 'status',
      label: t('common:labels.status'),
      sortKey: 'status',
      exportValue: statusLabel,
      cell: webhook => {
        const status = getStatus(webhook);
        const isToggling = toggling.has(webhook.id);
        if (!onToggle) {
          return (
            <span className={cn('inline-flex items-center whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium', statusStyles[status])}>
              {statusLabel(webhook)}
            </span>
          );
        }
        return (
          <button
            type="button"
            data-print="keep"
            // Not `disabled`: the button would lose the keyboard focus while the answer is on its way.
            aria-disabled={isToggling || undefined}
            onClick={() => {
              if (!isToggling) void whileBusy(webhook.id, setToggling, () => onToggle(webhook, status !== 'active'));
            }}
            className={cn(
              'inline-flex items-center gap-2 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium transition',
              statusStyles[status],
              isToggling && 'cursor-not-allowed opacity-60'
            )}
          >
            {status === 'active' ? <ToggleRight className="h-4 w-4" /> : <ToggleLeft className="h-4 w-4" />}
            {statusLabel(webhook)}
          </button>
        );
      },
    },
    {
      id: 'delivered',
      label: t('longTail.webhooks.WebhookList.headers.lastTriggered'),
      sortKey: 'delivered',
      // A webhook that never delivered stands last in both directions.
      exportValue: webhook => (webhook.lastDeliveryAt ? Date.parse(webhook.lastDeliveryAt) : null),
      cell: webhook => (
        <div className="space-y-2">
          <p className="text-muted-foreground">{formatTimestamp(webhook.lastDeliveryAt, timezone, t)}</p>
          {(webhook.successCount != null || webhook.failureCount != null) && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center rounded-full bg-success/15 px-2 py-0.5 text-xs font-medium text-success-ink">
                {t('longTail.webhooks.WebhookList.successCount', { count: webhook.successCount ?? 0 })}
              </span>
              <span className="inline-flex items-center rounded-full bg-destructive/15 px-2 py-0.5 text-xs font-medium text-destructive-ink">
                {t('longTail.webhooks.WebhookList.failedCount', { count: webhook.failureCount ?? 0 })}
              </span>
            </div>
          )}
        </div>
      ),
    },
  ];

  // Write actions are offered only when their handler is supplied, so a read-only
  // caller gets the list without controls that would be refused.
  const actions: ObjectAction<Webhook, never>[] = [];
  if (onTest) {
    actions.push({
      id: 'test',
      label: t('longTail.webhooks.WebhookList.actions.test'),
      primary: true,
      surfaces: ['row'],
      appliesTo: webhook => {
        if (!isWebhookActive(webhook)) return { reason: t('longTail.webhooks.WebhooksPage.details.inactiveNote') };
        return testing.has(webhook.id) ? { reason: t('common:states.processing') } : true;
      },
      run: async (_targets, rows) => {
        const webhook = rows?.[0];
        if (webhook) await whileBusy(webhook.id, setTesting, () => onTest(webhook));
      },
    });
  }
  const offer = (action: Pick<ObjectAction<Webhook, never>, 'id' | 'label' | 'confirm'>, act?: (webhook: Webhook) => void) => {
    if (!act) return;
    actions.push({ ...action, surfaces: ['row'], appliesTo: () => true, run: async (_targets, rows) => { if (rows?.[0]) act(rows[0]); } });
  };
  offer({ id: 'edit', label: t('longTail.webhooks.WebhookList.actions.editWebhook') }, onEdit);
  offer({ id: 'delete', label: t('longTail.webhooks.WebhookList.actions.deleteWebhook'), confirm: 'destructive' }, onDelete);

  const toolbar = (
    <>
      <div className="flex h-10 w-full items-center rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring [&>div]:w-full [&>div]:max-w-none sm:w-64">
        {/* Every webhook is loaded: the list follows each key. */}
        <SearchBox
          value={query}
          onChange={setQuery}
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
        onChange={event => setStatusFilter(event.target.value as DisplayStatus | 'all')}
        className="w-full sm:w-36"
      >
        <option value="all">{t('longTail.webhooks.WebhookList.filters.allStatuses')}</option>
        <option value="active">{t('common:states.active')}</option>
        <option value="disabled">{t('common:states.disabled')}</option>
      </FilterSelect>
    </>
  );

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      {showTitle && (
        <h2 className="text-lg font-semibold">{t('longTail.webhooks.WebhookList.title')}</h2>
      )}
      <p className="text-sm text-muted-foreground">
        {t('longTail.webhooks.WebhookList.webhookCount', { filtered: filteredWebhooks.length, total: webhooks.length })}
      </p>
      <div className="mt-4">
        <ObjectList<Webhook, never>
          listId="webhooks"
          // The address holds the tab of the Integrations page and the owner filter.
          inAddress={false}
          label={t('longTail.webhooks.WebhookList.title')}
          object={t('longTail.webhooks.WebhookList.title')}
          columns={columns}
          defaultColumns={DEFAULT_COLUMNS}
          source={{ kind: 'static', whole: true, rows: filteredWebhooks }}
          // Another search or filter starts at the first page.
          narrowKey={JSON.stringify([query, statusFilter, ownerFilter])}
          getRowId={webhook => webhook.id}
          getRowLabel={webhook => webhook.name}
          isCurrentRow={webhook => webhook.id === selectedWebhookId}
          rowSelection={false}
          actions={actions}
          toolbar={toolbar}
          states={{
            empty: <p className="px-4 py-12 text-center text-sm text-muted-foreground">{t('longTail.webhooks.WebhookList.empty')}</p>,
          }}
          testId="webhooks"
        />
      </div>
    </div>
  );
}
