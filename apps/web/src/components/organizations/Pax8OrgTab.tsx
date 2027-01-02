import '@/lib/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Building2, PackagePlus, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '../../lib/navigation';
import { ActionError, handleActionError, runAction } from '../../lib/runAction';
import { useHashState } from '../../lib/useHashState';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { ListPager } from '../shared/list/ListPager';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion } from '../shared/states/StateRegion';
import { TableSkeleton } from '../billing/shared/TableSkeleton';
import {
  addPax8OrderLine,
  createPax8Order,
  getPax8Order,
  getProductDependencies,
  listPax8Companies,
  listPax8Orders,
  listPax8Products,
  mapPax8Company,
  PAX8_ORDERS_PER_PAGE,
  readData,
  readListPage,
  type Pax8Commitment,
  type Pax8Company,
  type Pax8Order,
  type Pax8OrderBundle,
  type Pax8OrderLine,
  type Pax8ProductDependencies,
  type Pax8ProductOption,
  type Pax8Subscription,
} from '../../lib/api/pax8Orders';
import Pax8OrderBuilder from './Pax8OrderBuilder';
import { Pax8OrgSubscriptionList } from './Pax8OrgSubscriptionList';
import { displayQuantity, PAX8_ORDER_STATUS_I18N_KEYS } from './pax8OrderUi';
import { useStableT } from '@/lib/i18n/useStableT';
import { readJsonBody } from '@/lib/readJsonBody';

const onUnauthorized = () => void navigateTo('/login', { replace: true });
// As many products as one request can name.
const NAMES_PER_READ = 100;
const mutableStatuses = new Set(['draft', 'awaiting_details']);

function selectedOrderFromHash(hash: string): string | undefined {
  const match = /^pax8\/([0-9a-f-]{36})(?:&|$)/i.exec(hash);
  return match?.[1];
}

export default function Pax8OrgTab({ orgId }: { orgId: string }) {
  const { t } = useTranslation('settings');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [integrationId, setIntegrationId] = useState<string | null>(null);
  const [companies, setCompanies] = useState<Pax8Company[]>([]);
  // Counts the reads of the whole tab, so that a late answer is dropped.
  const tabRead = useRef(0);
  // The quantities typed in the list, which goes away while the tab reads again.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [orders, setOrders] = useState<Pax8Order[]>([]);
  // What the orders on screen are the answer to.
  const [ordersShown, setOrdersShown] = useState({ page: 1, total: 0 });
  const [ordersLoading, setOrdersLoading] = useState(false);
  // The page that could not be read, while the one before it stays.
  const [ordersFailedPage, setOrdersFailedPage] = useState<number | null>(null);
  // Counts the reads of orders, so that a late answer is dropped, and holds the page that is shown.
  const ordersRead = useRef({ seq: 0, orgId, page: 1 });
  const [productTotal, setProductTotal] = useState(0);
  const [selectedOrderId, setSelectedOrderId] = useHashState<string | null>(null, selectedOrderFromHash);
  const [bundle, setBundle] = useState<Pax8OrderBundle | null>(null);
  const [bundleLoading, setBundleLoading] = useState(false);
  const bundleRead = useRef(0);
  const [lineProducts, setLineProducts] = useState<Pax8ProductOption[]>([]);
  const [namesFailed, setNamesFailed] = useState(false);
  const [mappingChoice, setMappingChoice] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [cancelCandidate, setCancelCandidate] = useState<{ subscription: Pax8Subscription; commitment: Pax8Commitment } | null>(null);

  // An action that ends after a change of organization says and opens nothing on the next one.
  const openOrg = useRef(orgId);
  openOrg.current = orgId;
  const isOpen = () => openOrg.current === orgId;
  // A question about the list is not asked over an order that was opened meanwhile.
  const openOrder = useRef(selectedOrderId);
  openOrder.current = selectedOrderId;

  const load = useCallback(async () => {
    const read = ++tabRead.current;
    const isCurrent = () => tabRead.current === read;
    // The orders stay on their page, except for another organization.
    const ordersPage = ordersRead.current.orgId === orgId ? ordersRead.current.page : 1;
    ordersRead.current = { seq: ordersRead.current.seq + 1, orgId, page: ordersPage };
    setOrdersLoading(false);
    setLoading(true);
    setLoadError(null);
    try {
      const [companiesResponse, ordersResponse, productsResponse] = await Promise.all([
        listPax8Companies(), listPax8Orders(orgId, ordersPage), listPax8Products({ limit: 1 }),
      ]);
      if (!companiesResponse.ok) {
        const refusal = await companiesResponse.json().catch(() => null) as { error?: string } | null;
        throw new Error(refusal?.error || stableT('pax8.errors.load'));
      }
      const companyPayload = await readJsonBody<{ data?: Pax8Company[]; integrationId?: string | null }>(companiesResponse);
      const [nextOrders, nextProducts] = await Promise.all([
        readListPage<Pax8Order>(ordersResponse, stableT('pax8.errors.load')),
        readListPage<Pax8ProductOption>(productsResponse, stableT('pax8.errors.load')),
      ]);
      if (!isCurrent()) return;
      setCompanies(Array.isArray(companyPayload.data) ? companyPayload.data : []);
      setIntegrationId(companyPayload.integrationId ?? null);
      setOrders(nextOrders.rows);
      setOrdersShown({ page: ordersPage, total: nextOrders.total });
      setOrdersFailedPage(null);
      setProductTotal(nextProducts.total);
    } catch (error) {
      if (isCurrent()) setLoadError(error instanceof Error ? error.message : stableT('pax8.errors.load'));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [orgId, stableT]);

  const loadOrders = async (page: number) => {
    const seq = ++ordersRead.current.seq;
    const isCurrent = () => ordersRead.current.seq === seq;
    setOrdersLoading(true);
    try {
      const next = await listPax8Orders(orgId, page).then((response) => readListPage<Pax8Order>(response, t('pax8.orders.pageFailed')));
      if (!isCurrent()) return;
      ordersRead.current.page = page;
      setOrders(next.rows);
      setOrdersShown({ page, total: next.total });
      setOrdersFailedPage(null);
    } catch {
      if (isCurrent()) setOrdersFailedPage(page);
    } finally { if (isCurrent()) setOrdersLoading(false); }
  };

  /** The names of the products on an order: they can be anywhere in the list of products. */
  const loadLineProducts = useCallback(async (lines: Pax8OrderLine[]) => {
    const read = bundleRead.current;
    const ids = [...new Set(lines.flatMap((line) => line.pax8ProductId ?? []))];
    const found: Pax8ProductOption[] = [];
    let failed = false;
    try {
      for (let start = 0; start < ids.length; start += NAMES_PER_READ) {
        const page = await listPax8Products({ productIds: ids.slice(start, start + NAMES_PER_READ), limit: NAMES_PER_READ })
          .then((response) => readListPage<Pax8ProductOption>(response, 'Pax8 products: the answer holds no list'));
        found.push(...page.rows);
      }
    } catch { failed = true; }
    if (bundleRead.current !== read) return;
    setLineProducts(found);
    setNamesFailed(failed);
  }, []);

  const loadBundle = useCallback(async () => {
    const read = ++bundleRead.current;
    const isCurrent = () => bundleRead.current === read;
    if (!selectedOrderId) { setBundle(null); setBundleLoading(false); return; }
    setBundleLoading(true);
    try {
      const loaded = await getPax8Order(selectedOrderId)
        .then((response) => readData<Pax8OrderBundle>(response, stableT('pax8.errors.loadOrder')));
      if (loaded.order.orgId !== orgId) throw new Error(stableT('pax8.errors.foreignOrder'));
      if (!isCurrent()) return;
      // Before the order is drawn, so that its lines do not show ids first.
      await loadLineProducts(loaded.lines);
      if (isCurrent()) setBundle(loaded);
    } catch (error) {
      if (!isCurrent()) return;
      setActionError(error instanceof Error ? error.message : stableT('pax8.errors.loadOrder'));
      setBundle(null);
    } finally { if (isCurrent()) setBundleLoading(false); }
  }, [orgId, selectedOrderId, stableT, loadLineProducts]);

  // Nothing of the organization before stays: no question, no message, no typed quantity.
  useEffect(() => {
    setDrafts({});
    setCancelCandidate(null);
    setActionError(null);
    setMappingChoice('');
    setBusy(null);
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { void loadBundle(); }, [loadBundle]);

  const mappedCompany = companies.find((company) => company.mappedOrgId === orgId && !company.ignored) ?? null;
  const mappingOptions = companies.filter((company) => !company.ignored && (!company.mappedOrgId || company.mappedOrgId === orgId));
  const mappingReady = mappedCompany?.orderReady === true;

  const selectOrder = (id: string | null) => {
    setSelectedOrderId(id);
    // The list of subscriptions keeps its page and search behind the order.
    const listState = window.location.hash.split('&').slice(1);
    const hash = [id ? `#pax8/${id}` : '#pax8', ...listState].join('&');
    if (window.location.hash !== hash) window.location.hash = hash;
  };

  const mapCompany = async () => {
    if (!integrationId || !mappingChoice) return;
    setBusy('mapping');
    try {
      await runAction({ request: () => mapPax8Company({ integrationId, pax8CompanyId: mappingChoice, orgId }), successMessage: t('pax8.toasts.companyMapped'), errorFallback: t('pax8.errors.mapCompany'), onUnauthorized });
      if (!isOpen()) return;
      setMappingChoice('');
      await load();
    } catch (error) { handleActionError(error, t('pax8.errors.mapCompany')); }
    finally { setBusy(null); }
  };

  const ensureDraft = async (): Promise<Pax8Order | null> => {
    const existing = orders.find((order) => order.source === 'direct' && mutableStatuses.has(order.status));
    if (existing) return existing;
    try {
      return await runAction<Pax8Order>({ request: () => createPax8Order(orgId), parseSuccess: (value) => (value as { data: Pax8Order }).data, successMessage: t('pax8.toasts.draftReady'), errorFallback: t('pax8.errors.createDraft'), onUnauthorized });
    } catch (error) { handleActionError(error, t('pax8.errors.createDraft')); return null; }
  };

  const singleCommitment = async (subscription: Pax8Subscription): Promise<Pax8Commitment | null> => {
    if (!subscription.productId) return null;
    const dependencies = await getProductDependencies(subscription.productId).then((response) => readData<Pax8ProductDependencies>(response, t('pax8.errors.loadProduct')));
    if (!isOpen()) return null;
    if (subscription.activeCommitmentAmbiguous) {
      setActionError(t('pax8.subscriptions.commitmentUnavailable'));
      return null;
    }
    if (subscription.activeCommitmentId) {
      const matches = dependencies.commitments.filter(
        (commitment) => commitment.id === subscription.activeCommitmentId,
      );
      if (matches.length === 1) return matches[0]!;
      setActionError(t('pax8.subscriptions.commitmentUnavailable'));
      return null;
    }
    if (dependencies.commitments.length === 1) return dependencies.commitments[0]!;
    setActionError(t('pax8.subscriptions.commitmentUnavailable'));
    return null;
  };

  const stageQuantity = async (subscription: Pax8Subscription, target: string) => {
    setBusy(subscription.id); setActionError(null);
    try {
      const commitment = await singleCommitment(subscription);
      if (!commitment || !isOpen()) return;
      const current = Number(subscription.breezeQuantity);
      const requested = Number(target);
      const allowed = requested > current ? commitment.allowForQuantityIncrease : commitment.allowForQuantityDecrease;
      if (!allowed) { setActionError(requested > current ? t('pax8.subscriptions.increaseBlocked') : t('pax8.subscriptions.decreaseBlocked')); return; }
      const order = await ensureDraft(); if (!order) return;
      await runAction<Pax8OrderLine>({ request: () => addPax8OrderLine(order.id, { action: 'change_quantity', targetSubscriptionId: subscription.pax8SubscriptionId, quantity: target }), parseSuccess: (value) => (value as { data: Pax8OrderLine }).data, successMessage: t('pax8.toasts.changeStaged'), errorFallback: t('pax8.errors.stageChange'), onUnauthorized });
      if (!isOpen()) return;
      // Staged: the field shows the quantity of Breeze again.
      setDrafts(({ [subscription.id]: _staged, ...rest }) => rest);
      await load(); selectOrder(order.id);
    } catch (error) { if (!(error instanceof ActionError) && isOpen()) setActionError(error instanceof Error ? error.message : t('pax8.errors.stageChange')); handleActionError(error, t('pax8.errors.stageChange')); }
    finally { setBusy(null); }
  };

  const prepareCancel = async (subscription: Pax8Subscription) => {
    setBusy(subscription.id); setActionError(null);
    try {
      const commitment = await singleCommitment(subscription);
      if (!commitment || !isOpen() || openOrder.current) return;
      if (!commitment.allowForEarlyCancellation) { setActionError(t('pax8.subscriptions.cancelBlocked')); return; }
      setCancelCandidate({ subscription, commitment });
    } catch (error) { if (isOpen()) setActionError(error instanceof Error ? error.message : t('pax8.errors.stageCancel')); }
    finally { setBusy(null); }
  };

  const confirmCancel = async () => {
    if (!cancelCandidate) return;
    setBusy(cancelCandidate.subscription.id);
    try {
      const order = await ensureDraft(); if (!order) return;
      await runAction<Pax8OrderLine>({ request: () => addPax8OrderLine(order.id, { action: 'cancel', targetSubscriptionId: cancelCandidate.subscription.pax8SubscriptionId }), parseSuccess: (value) => (value as { data: Pax8OrderLine }).data, successMessage: t('pax8.toasts.cancelStaged'), errorFallback: t('pax8.errors.stageCancel'), onUnauthorized });
      if (!isOpen()) return;
      setCancelCandidate(null); await load(); selectOrder(order.id);
    } catch (error) { handleActionError(error, t('pax8.errors.stageCancel')); }
    finally { setBusy(null); }
  };

  if (loading) return <div className="rounded-lg border bg-card"><TableSkeleton cols={5} rows={5} /></div>;
  if (loadError) return <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-5"><p className="text-sm text-destructive">{loadError}</p><button type="button" onClick={() => void load()} className="mt-3 rounded-md border bg-background px-3 py-2 text-sm hover:bg-muted">{t('pax8.actions.retry')}</button></div>;
  if (selectedOrderId) {
    if (bundleLoading) return <div className="rounded-lg border bg-card"><TableSkeleton cols={5} rows={4} /></div>;
    if (bundle) return <StateRegion label={t('pax8.order.title')} className="space-y-4">
      {namesFailed && <ReadFailed variant="warning" message={t('pax8.products.namesFailed')} onRetry={() => loadLineProducts(bundle.lines)} testId="pax8-product-names-error" />}
      <Pax8OrderBuilder bundle={bundle} products={lineProducts} onReload={async () => { await Promise.all([load(), loadBundle()]); }} onBack={() => selectOrder(null)} />
    </StateRegion>;
  }

  return <div className="space-y-6" data-testid="pax8-org-tab">
    <header className="flex flex-wrap items-start justify-between gap-3"><div><h2 className="text-xl font-semibold">{t('pax8.title')}</h2><p className="text-sm text-muted-foreground">{t('pax8.description')}</p></div><button type="button" data-testid="pax8-new-order" disabled={!mappingReady || productTotal === 0 || busy !== null} title={!mappingReady ? t('pax8.mapping.activeRequired') : productTotal === 0 ? t('pax8.products.emptyReason') : undefined} onClick={() => void (async () => { setBusy('draft'); const order = await ensureDraft(); setBusy(null); if (order) { await load(); selectOrder(order.id); } })()} className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"><PackagePlus className="h-4 w-4"/>{t('pax8.actions.newOrder')}</button></header>

    <section className="rounded-lg border bg-card p-5" data-testid="pax8-company-mapping"><div className="flex items-start gap-3"><Building2 className="mt-0.5 h-5 w-5 text-muted-foreground"/><div className="min-w-0 flex-1"><h3 className="font-medium">{t('pax8.mapping.title')}</h3>{mappedCompany ? <><p className="mt-1 text-sm">{mappedCompany.pax8CompanyName}</p><p className={`text-xs ${mappingReady ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-800 dark:text-amber-200'}`}>{mappedCompany.status || t('pax8.mapping.unknownStatus')}</p>{!mappingReady && <p className="mt-2 text-sm text-muted-foreground">{t('pax8.mapping.activeRequired')}</p>}</> : <div data-testid="pax8-mapping-empty"><p className="mt-1 text-sm text-muted-foreground">{integrationId ? t('pax8.mapping.empty') : t('pax8.mapping.noIntegration')}</p>{integrationId && <div className="mt-3 flex flex-col gap-2 sm:flex-row"><select aria-label={t('pax8.mapping.company')} value={mappingChoice} onChange={(event) => setMappingChoice(event.target.value)} className="h-10 flex-1 rounded-md border bg-background px-3 text-sm"><option value="">{t('pax8.mapping.choose')}</option>{mappingOptions.map((company) => <option key={company.pax8CompanyId} value={company.pax8CompanyId}>{company.pax8CompanyName}{company.status ? ` · ${company.status}` : ''}</option>)}</select><button type="button" disabled={!mappingChoice || busy !== null} onClick={() => void mapCompany()} className="rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50">{t('pax8.mapping.map')}</button></div>}</div>}</div></div></section>

    {actionError && <div role="alert" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-900 dark:text-amber-100"><AlertTriangle className="mr-2 inline h-4 w-4"/>{actionError}</div>}
    <ConfirmDialog
      open={cancelCandidate !== null}
      onClose={() => setCancelCandidate(null)}
      onConfirm={() => void confirmCancel()}
      isLoading={busy !== null}
      title={cancelCandidate ? t('pax8.subscriptions.confirmCancel', { product: cancelCandidate.subscription.productName || cancelCandidate.subscription.pax8SubscriptionId }) : ''}
      message={cancelCandidate && <>
        <p>{t('pax8.subscriptions.confirmDetail', { subscription: cancelCandidate.subscription.pax8SubscriptionId, quantity: displayQuantity(cancelCandidate.subscription.breezeQuantity ?? '') })}</p>
        {cancelCandidate.commitment.cancellationFeeApplied && <p className="mt-2 font-medium text-foreground">{t('pax8.subscriptions.feeWarning')}</p>}
      </>}
      confirmLabel={t('pax8.subscriptions.confirm')}
      cancelLabel={t('pax8.subscriptions.keep')}
    />

    <section className="space-y-3"><div><h3 className="font-medium">{t('pax8.subscriptions.title')}</h3><p className="text-sm text-muted-foreground">{t('pax8.subscriptions.description')}</p></div><Pax8OrgSubscriptionList orgId={orgId} drafts={drafts} onDraft={(id, quantity) => setDrafts((typed) => ({ ...typed, [id]: quantity }))} onChangeQuantity={stageQuantity} onCancel={prepareCancel} busyId={busy}/></section>

    <StateRegion label={t('pax8.orders.title')} className="space-y-3"><div><h3 className="font-medium">{t('pax8.orders.title')}</h3><p className="text-sm text-muted-foreground">{t('pax8.orders.description')}</p></div>{ordersFailedPage !== null && <ReadFailed message={t('pax8.orders.pageFailed')} onRetry={() => loadOrders(ordersFailedPage)} testId="pax8-orders-page-error" />}{orders.length === 0 && ordersShown.total === 0 ? <div className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">{t('pax8.orders.empty')}</div> : <div className="divide-y rounded-lg border bg-card">{orders.map((order) => <button type="button" key={order.id} data-testid={`pax8-order-${order.id}`} onClick={() => selectOrder(order.id)} className="flex w-full items-center justify-between gap-4 px-4 py-3 text-left hover:bg-muted/50"><span><span className="block text-sm font-medium">{order.source === 'quote' ? t('pax8.orders.quoteOrder') : t('pax8.orders.directOrder')}</span><span className="block text-xs text-muted-foreground">{formatDateTime(order.updatedAt)}</span></span><span className="rounded-full border bg-muted px-2 py-0.5 text-xs">{t(/* i18n-dynamic */ PAX8_ORDER_STATUS_I18N_KEYS[order.status])}</span></button>)}</div>}{(ordersShown.total > PAX8_ORDERS_PER_PAGE || ordersShown.page > 1) && <ListPager page={ordersShown.page} pageSize={PAX8_ORDERS_PER_PAGE} pageSizes={[PAX8_ORDERS_PER_PAGE]} total={ordersShown.total} pageRowCount={orders.length} onPageChange={(page) => void loadOrders(page)} onPageSizeChange={() => undefined} busy={ordersLoading} testId="pax8-orders-pager" />}</StateRegion>
  </div>;
}
