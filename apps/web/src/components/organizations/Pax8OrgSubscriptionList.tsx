import '@/lib/i18n';
import { useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { fetchWithAuth } from '../../stores/auth';
import type { Pax8Subscription } from '../../lib/api/pax8Orders';
import { SearchBox } from '../shared/filter/SearchBox';
import { ObjectList, type ListColumn, type ListSource, type ObjectAction, type Page } from '../shared/list';
import { loadErrorFromStatus } from '../shared/states';
import { displayQuantity } from './pax8OrderUi';

const DEFAULT_COLUMNS = ['product', 'breeze', 'pax8', 'status', 'observed', 'target'];

function isKnownDrift(subscription: Pax8Subscription): boolean {
  return subscription.quantityKnown
    && subscription.breezeQuantity != null
    && Number(subscription.breezeQuantity) !== Number(subscription.quantity);
}

/** Only a subscription on a manual contract line can be changed or cancelled. */
const isUnavailable = (subscription: Pax8Subscription) =>
  !subscription.productId || !subscription.contractLineId || subscription.breezeQuantity == null;

interface Query { page: number; limit: number; search: string }

async function readPage(orgId: string, query: Query, signal: AbortSignal): Promise<Page<Pax8Subscription>> {
  const asked = new URLSearchParams({ orgId, page: String(query.page), limit: String(query.limit), sort: 'product', order: 'asc' });
  if (query.search) asked.set('search', query.search);
  const response = await fetchWithAuth(`/pax8/subscriptions?${asked}`, { signal });
  const payload = await response.json().catch(() => null) as { data?: Pax8Subscription[]; pagination?: { total?: number } } | null;
  if (!response.ok || !Array.isArray(payload?.data)) throw loadErrorFromStatus(response.ok ? 500 : response.status, payload);
  return { rows: payload.data, total: payload.pagination?.total ?? payload.data.length };
}

interface Props {
  orgId: string;
  /** The quantities that were typed and not staged yet, by subscription. */
  drafts: Readonly<Record<string, string>>;
  onDraft(subscriptionId: string, quantity: string): void;
  onChangeQuantity(subscription: Pax8Subscription, quantity: string): Promise<void>;
  onCancel(subscription: Pax8Subscription): Promise<void>;
  /** What is being sent: a subscription, or something else on the page. */
  busyId: string | null;
}

/** The Pax8 subscriptions of one organization, by page from the server, in the order of their products. */
export function Pax8OrgSubscriptionList({ orgId, drafts, onDraft, onChangeQuantity, onCancel, busyId }: Props) {
  const { t } = useTranslation('settings');
  // An action is told the id of its row only: the rows as they were read last.
  const read = useRef(new Map<string, Pax8Subscription>());
  const source = useMemo<ListSource<Pax8Subscription, Query>>(() => ({
    kind: 'server',
    // No filter: the server takes none.
    toServerQuery: ({ page, pageSize, search }) => ({ page, limit: pageSize, search: search.trim() }),
    load: async (query, signal) => {
      const page = await readPage(orgId, query, signal);
      if (!signal.aborted) read.current = new Map(page.rows.map((subscription) => [subscription.id, subscription]));
      return page;
    },
  }), [orgId]);

  const nameOf = (subscription: Pax8Subscription) =>
    subscription.productName || subscription.productId || t('pax8.subscriptions.unknownProduct');
  const quantityOf = (subscription: Pax8Subscription) => drafts[subscription.id] ?? subscription.breezeQuantity ?? '';

  const columns: ListColumn<Pax8Subscription>[] = [
    {
      id: 'product',
      label: t('pax8.subscriptions.product'),
      locked: true,
      card: 'title',
      fixedOrder: 'asc',
      cell: (subscription) => (
        // Wraps in a narrow column: one long name would push the quantity to type under the fixed actions.
        <div className="min-w-0 sm:max-w-24 2xl:max-w-48">
          <p className="break-words font-medium">{nameOf(subscription)}</p>
          <p className="break-all text-xs font-normal text-muted-foreground">{subscription.pax8SubscriptionId}</p>
        </div>
      ),
    },
    {
      id: 'breeze',
      label: t('pax8.subscriptions.breeze'),
      cell: (subscription) => (
        <strong data-testid={`pax8-breeze-quantity-${subscription.id}`} className="tabular-nums">
          {subscription.breezeQuantity == null ? t('pax8.subscriptions.notLinked') : displayQuantity(subscription.breezeQuantity)}
        </strong>
      ),
    },
    {
      id: 'pax8',
      label: t('pax8.subscriptions.pax8'),
      cell: (subscription) => (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span data-testid={`pax8-reported-quantity-${subscription.id}`} className="tabular-nums text-muted-foreground">
            {subscription.quantityKnown ? displayQuantity(subscription.quantity) : t('pax8.subscriptions.notReported')}
          </span>
          {isKnownDrift(subscription) && (
            <span data-testid={`pax8-drift-${subscription.id}`} className="rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-xs text-warning-ink">
              {t('pax8.subscriptions.drift')}
            </span>
          )}
        </div>
      ),
    },
    {
      id: 'status',
      label: t('pax8.subscriptions.status'),
      cell: (subscription) => subscription.status || t('pax8.subscriptions.unknownStatus'),
    },
    {
      id: 'observed',
      label: t('pax8.subscriptions.observed'),
      cell: (subscription) => (
        <span className="text-xs text-muted-foreground">
          {subscription.lastSeenAt ? formatDateTime(subscription.lastSeenAt) : t('pax8.subscriptions.neverObserved')}
        </span>
      ),
    },
    {
      id: 'target',
      label: t('pax8.subscriptions.target'),
      locked: true,
      cell: (subscription) => (
        <>
          <input
            aria-label={t('pax8.subscriptions.targetQuantity', { product: nameOf(subscription) })}
            type="number"
            min="0"
            step="0.01"
            value={quantityOf(subscription)}
            disabled={isUnavailable(subscription) || busyId === subscription.id}
            onChange={(event) => onDraft(subscription.id, event.target.value)}
            className="h-8 w-18 rounded-md border bg-background px-2 text-right tabular-nums disabled:opacity-50"
          />
          {isUnavailable(subscription) && (
            <p className="mt-1 max-w-56 text-xs text-muted-foreground">{t('pax8.subscriptions.actionUnavailable')}</p>
          )}
        </>
      ),
    },
  ];

  const action = (
    offer: Pick<ObjectAction<Pax8Subscription, Query>, 'id' | 'label' | 'primary' | 'confirm'>,
    act: (subscription: Pax8Subscription) => Promise<void>,
    blocked: (subscription: Pax8Subscription) => string | null,
  ): ObjectAction<Pax8Subscription, Query> => ({
    ...offer,
    surfaces: ['row'],
    appliesTo: (subscription) => {
      const reason = isUnavailable(subscription) ? t('pax8.subscriptions.actionUnavailable')
        : busyId === subscription.id ? t('common:states.saving') : blocked(subscription);
      return reason === null ? true : { reason };
    },
    run: async (targets) => {
      const subscription = targets.mode === 'ids' ? read.current.get(targets.ids[0] ?? '') : undefined;
      if (subscription) await act(subscription);
    },
  });
  const actions = [
    action(
      { id: 'change', label: t('pax8.subscriptions.stageChange'), primary: true },
      (subscription) => onChangeQuantity(subscription, quantityOf(subscription)),
      (subscription) => {
        const quantity = quantityOf(subscription);
        return quantity === '' || Number(quantity) < 0 || Number(quantity) === Number(subscription.breezeQuantity)
          ? t('pax8.subscriptions.typeQuantity') : null;
      },
    ),
    action({ id: 'cancel', label: t('pax8.subscriptions.cancel'), confirm: 'destructive' }, onCancel, () => null),
  ];

  return (
    <ObjectList<Pax8Subscription, Query>
      listId="pax8-org-subscriptions"
      hashPrefix="subscriptions"
      label={t('pax8.subscriptions.title')}
      object={t('pax8.subscriptions.object')}
      columns={columns}
      defaultColumns={DEFAULT_COLUMNS}
      source={source}
      sourceKey={orgId}
      getRowId={(subscription) => subscription.id}
      getRowLabel={nameOf}
      rowSelection={false}
      actions={actions}
      toolbar={(list) => (
        <SearchBox
          framed
          className="sm:w-80"
          value={list.search}
          onChange={list.setSearch}
          scope={t('pax8.subscriptions.search')}
          wait={false}
          maxLength={200}
          testId="pax8-subscriptions-search"
        />
      )}
      states={{
        empty: (
          <div className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground" data-testid="pax8-subscriptions-empty">
            {t('pax8.subscriptions.empty')}
          </div>
        ),
      }}
      testId="pax8-subscriptions"
    />
  );
}
