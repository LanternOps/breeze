import '@/lib/i18n';
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, CheckCircle2, Plus, RefreshCw, Send, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { PAX8_BILLING_TERMS } from '@breeze/shared';
import { ActionError, handleActionError, runAction } from '../../lib/runAction';
import { navigateTo } from '../../lib/navigation';
import {
  addPax8OrderLine,
  getPax8Order,
  getProductDependencies,
  getProvisionDetails,
  listPax8Subscriptions,
  preflightPax8Order,
  reconcilePax8Order,
  readData,
  readListPage,
  removePax8OrderLine,
  submitPax8Order,
  updatePax8OrderLine,
  type Pax8OrderBundle,
  type Pax8OrderLine,
  type Pax8ProductDependencies,
  type Pax8ProductOption,
  type Pax8ProvisionField,
  type Pax8Subscription,
  type ProvisioningValue,
} from '../../lib/api/pax8Orders';
import Pax8ProductPicker from './Pax8ProductPicker';
import { Pax8ProvisioningForm } from './Pax8ProvisioningForm';
import {
  PAX8_BILLING_TERM_I18N_KEYS,
  PAX8_ORDER_ACTION_I18N_KEYS,
  PAX8_ORDER_STATUS_I18N_KEYS,
  PAX8_SUBMIT_STATE_I18N_KEYS,
  displayQuantity,
  extractPax8PreflightErrors,
  type PreflightErrors,
} from './pax8OrderUi';
import { useStableT } from '@/lib/i18n/useStableT';
import { usePermissions } from '@/lib/permissions';
import { watchOutcome } from '@/lib/billingWrite';
import { formatMoney } from '../billing/shared/format';
import { useOrgStore } from '@/stores/orgStore';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EntityLink } from '../shared/EntityLink';

const onUnauthorized = () => void navigateTo('/login', { replace: true });
const authoringStatuses = new Set(['draft', 'awaiting_details']);
const submittableStatuses = new Set(['draft', 'awaiting_details', 'ready']);

function lineLabel(line: Pax8OrderLine, products: Pax8ProductOption[], fallback: string, target?: TargetSubscription): string {
  const product = products.find((candidate) => candidate.pax8ProductId === line.pax8ProductId);
  return target?.productName || product?.catalogName || line.pax8ProductId || line.targetSubscriptionId || fallback;
}

/** A change or a cancellation names only the subscription; its product and its cost stand in the list of those. */
type TargetSubscription = Pax8Subscription & { unitCost?: string | null; currencyCode?: string | null };
const SUBSCRIPTIONS_PER_READ = 100;

const targetIds = (lines: Pax8OrderLine[]): string[] =>
  lines.flatMap((line) => (line.action === 'new_subscription' ? [] : line.targetSubscriptionId ?? []));

/** The subscriptions that the order changes. What cannot be read is left out: its ID is then shown. */
async function readTargets({ order, lines }: Pax8OrderBundle): Promise<Map<string, TargetSubscription>> {
  const wanted = new Set(targetIds(lines));
  const found = new Map<string, TargetSubscription>();
  try {
    for (let page = 1; found.size < wanted.size; page += 1) {
      const read = await listPax8Subscriptions(order.orgId, { page, limit: SUBSCRIPTIONS_PER_READ })
        .then((response) => readListPage<TargetSubscription>(response, 'Pax8 subscriptions: the answer holds no list'));
      for (const row of read.rows) if (wanted.has(row.pax8SubscriptionId)) found.set(row.pax8SubscriptionId, row);
      if (read.rows.length === 0 || page * SUBSCRIPTIONS_PER_READ >= read.total) break;
    }
  } catch { /* As above. */ }
  return found;
}

/** The names of the commitment terms that the order takes, by product and ID. What cannot be read is left out, as above. */
async function readCommitments({ lines }: Pax8OrderBundle): Promise<Map<string, string>> {
  const productIds = new Set(lines.flatMap((line) => (line.commitmentTermId && line.pax8ProductId ? [line.pax8ProductId] : [])));
  const found = new Map<string, string>();
  await Promise.all([...productIds].map(async (productId) => {
    try {
      const { commitments } = await getProductDependencies(productId)
        .then((response) => readData<Pax8ProductDependencies>(response, 'Pax8 product dependencies'));
      for (const { id, term } of commitments) if (term) found.set(`${productId} ${id}`, term);
    } catch { /* As above. */ }
  }));
  return found;
}

/** The number before the change: the one at Pax8, or the one in Breeze when Pax8 sent none. */
const quantityBefore = (target: TargetSubscription | undefined): string | null =>
  (target?.quantityKnown ? target.quantity : target?.breezeQuantity) ?? null;

/** What an order would do at Pax8, to compare the one on the page with the one on the server. */
const whatItOrders = ({ order, lines }: Pax8OrderBundle): string => JSON.stringify([
  order.status,
  order.pax8CompanyId,
  lines.map((line) => [
    line.id, line.action, line.submitState, line.pax8ProductId, line.targetSubscriptionId,
    line.billingTerm, line.commitmentTermId, line.quantity, line.provisioningDetails,
    line.cancelDate ?? null,
  ]),
]);

/** The check writes the mapped company into the order, which is no change by somebody else. */
const withoutCompany = ({ order, lines }: Pax8OrderBundle): Pax8OrderBundle => ({ order: { ...order, pax8CompanyId: null }, lines });

/**
 * The codes of a refused submit that prove that nothing was sent to Pax8, with
 * their sentences. Each comes from the step that reserves the order, which is
 * taken back when it fails. Any other conflict stays "not known".
 */
const NOTHING_SENT_I18N_KEYS = new Map<string | undefined, string | null>([
  // This one has its translation already.
  ['PAX8_NOT_CONNECTED', null],
  ['RESTAGE_REQUIRED', 'pax8.errors.submitRefused.restage'],
  ['CONTRACT_LINE_CHANGED', 'pax8.errors.submitRefused.contractLineChanged'],
  ['CONTRACT_LINE_MISSING', 'pax8.errors.submitRefused.contractLineMissing'],
  ['BASELINE_NOT_CAPTURED', 'pax8.errors.submitRefused.baseline'],
]);

function statusClasses(status: string): string {
  if (status === 'succeeded' || status === 'completed') return 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';
  if (status === 'failed' || status === 'partially_failed') return 'border-destructive/40 bg-destructive/10 text-destructive';
  if (status === 'needs_reconcile' || status === 'in_flight' || status === 'submitting') return 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200';
  return 'border-border bg-muted text-muted-foreground';
}

export default function Pax8OrderBuilder({
  bundle,
  products,
  onReload,
  onBack,
}: {
  bundle: Pax8OrderBundle;
  /** The products of the order's own lines, for their names. */
  products: Pax8ProductOption[];
  onReload: () => Promise<void>;
  onBack: () => void;
}) {
  const { t } = useTranslation('settings');
  const { can } = usePermissions();
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { order, lines } = bundle;
  const mutable = authoringStatuses.has(order.status);
  const directMutable = mutable && order.source === 'direct';
  const hasInFlight = lines.some((line) => line.submitState === 'in_flight');
  const hasNeedsReconcile = lines.some((line) => line.submitState === 'needs_reconcile');
  const allPending = lines.length > 0 && lines.every((line) => line.submitState === 'pending');
  const canReconcile = (order.status === 'submitting' && (hasInFlight || allPending))
    || (order.status === 'partially_failed' && hasNeedsReconcile);
  const canSubmit = submittableStatuses.has(order.status)
    && lines.every((line) => line.submitState === 'pending');
  // The product itself: a later search does not hold it any more.
  const [selectedProduct, setSelectedProduct] = useState<Pax8ProductOption | null>(null);
  const selectedProductId = selectedProduct?.pax8ProductId ?? '';
  const [quantity, setQuantity] = useState('1');
  const [billingTerm, setBillingTerm] = useState<(typeof PAX8_BILLING_TERMS)[number]>('Monthly');
  const [commitmentTermId, setCommitmentTermId] = useState('');
  const [details, setDetails] = useState<ProvisioningValue[]>([]);
  const [fields, setFields] = useState<Pax8ProvisionField[]>([]);
  const [dependencies, setDependencies] = useState<Pax8ProductDependencies>({ commitments: [] });
  const [metadataLoading, setMetadataLoading] = useState(false);
  const [metadataError, setMetadataError] = useState(false);
  const [metadataVersion, setMetadataVersion] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [preflightErrors, setPreflightErrors] = useState<PreflightErrors>({ byLine: new Map(), order: [] });
  // The question before the order is placed. It is about the order as it was read
  // after the check. When the page read its own again meanwhile, it closes.
  const [asked, setAsked] = useState<{
    page: Pax8OrderBundle; bundle: Pax8OrderBundle; sentToPax8: boolean;
    targets: Map<string, TargetSubscription>; commitments: Map<string, string>;
  } | null>(null);
  const question = asked?.page === bundle ? asked : null;
  const askedLines = question?.bundle.lines ?? [];
  // The names in the table of a draft. The question reads its own again.
  const [lineTargets, setLineTargets] = useState<ReadonlyMap<string, TargetSubscription>>(new Map());
  const latestBundle = useRef(bundle);
  latestBundle.current = bundle;
  const wantedNames = submittableStatuses.has(order.status) ? [...new Set(targetIds(lines))].sort().join('\n') : '';
  useEffect(() => {
    if (!wantedNames) return;
    let active = true;
    void readTargets(latestBundle.current).then((found) => { if (active) setLineTargets(found); });
    return () => { active = false; };
  }, [order.id, order.orgId, wantedNames]);
  // A ref, because a second click can come before `busy` is drawn.
  const placing = useRef(false);
  const customer = useOrgStore((state) => state.organizations.find((org) => org.id === order.orgId)?.name);
  const [editingLineId, setEditingLineId] = useState<string | null>(null);
  const [editDetails, setEditDetails] = useState<ProvisioningValue[]>([]);
  const [editCommitmentId, setEditCommitmentId] = useState('');
  const [editFields, setEditFields] = useState<Pax8ProvisionField[]>([]);
  const [editDependencies, setEditDependencies] = useState<Pax8ProductDependencies>({ commitments: [] });

  useEffect(() => {
    if (!selectedProductId) {
      setFields([]);
      setDependencies({ commitments: [] });
      setDetails([]);
      setCommitmentTermId('');
      return;
    }
    let active = true;
    setMetadataLoading(true);
    setMetadataError(false);
    Promise.all([
      getProvisionDetails(selectedProductId).then((response) => readData<Pax8ProvisionField[]>(response, stableT('pax8.errors.loadProduct'))),
      getProductDependencies(selectedProductId).then((response) => readData<Pax8ProductDependencies>(response, stableT('pax8.errors.loadProduct'))),
    ]).then(([nextFields, nextDependencies]) => {
      if (!active) return;
      setFields(nextFields);
      setDependencies(nextDependencies);
      setCommitmentTermId(nextDependencies.commitments.length === 1 ? nextDependencies.commitments[0]!.id : '');
    }).catch(() => {
      if (!active) return;
      setFields([]);
      setDependencies({ commitments: [] });
      setMetadataError(true);
    }).finally(() => { if (active) setMetadataLoading(false); });
    return () => { active = false; };
  }, [selectedProductId, metadataVersion, stableT]);

  const mutation = async <T,>(key: string, options: Parameters<typeof runAction<T>>[0], after = true): Promise<T | null> => {
    setBusy(key);
    try {
      const result = await runAction<T>(options);
      if (after) await onReload();
      return result;
    } catch (error) {
      handleActionError(error, options.errorFallback);
      return null;
    } finally {
      setBusy(null);
    }
  };

  const addProduct = async () => {
    if (!selectedProduct || !(Number(quantity) > 0)) return;
    const result = await mutation<Pax8OrderLine>('add', {
      request: () => addPax8OrderLine(order.id, {
        action: 'new_subscription',
        pax8ProductId: selectedProduct.pax8ProductId,
        catalogItemId: selectedProduct.catalogItemId,
        billingTerm,
        quantity,
        ...(commitmentTermId ? { commitmentTermId } : {}),
        provisioningDetails: details,
      }),
      parseSuccess: (value) => (value as { data: Pax8OrderLine }).data,
      successMessage: t('pax8.toasts.lineAdded'),
      errorFallback: t('pax8.errors.addLine'),
      onUnauthorized,
    });
    if (result) {
      setSelectedProduct(null);
      setQuantity('1');
      setDetails([]);
      setPreflightErrors({ byLine: new Map(), order: [] });
    }
  };

  const beginEdit = async (line: Pax8OrderLine) => {
    if (!line.pax8ProductId) return;
    setBusy(`edit-load-${line.id}`);
    try {
      const [nextFields, nextDependencies] = await Promise.all([
        getProvisionDetails(line.pax8ProductId).then((response) => readData<Pax8ProvisionField[]>(response, t('pax8.errors.loadProduct'))),
        getProductDependencies(line.pax8ProductId).then((response) => readData<Pax8ProductDependencies>(response, t('pax8.errors.loadProduct'))),
      ]);
      setEditFields(nextFields);
      setEditDependencies(nextDependencies);
      setEditDetails(Array.isArray(line.provisioningDetails) ? line.provisioningDetails : []);
      setEditCommitmentId(line.commitmentTermId ?? '');
      setEditingLineId(line.id);
    } catch {
      setPreflightErrors({ byLine: new Map(), order: [t('pax8.errors.loadProduct')] });
    } finally {
      setBusy(null);
    }
  };

  const saveLine = async () => {
    if (!editingLineId) return;
    const result = await mutation<Pax8OrderLine>('edit-save', {
      request: () => updatePax8OrderLine(order.id, editingLineId, {
        commitmentTermId: editCommitmentId || null,
        provisioningDetails: editDetails,
      }),
      parseSuccess: (value) => (value as { data: Pax8OrderLine }).data,
      successMessage: t('pax8.toasts.lineUpdated'),
      errorFallback: t('pax8.errors.updateLine'),
      onUnauthorized,
    });
    if (result) setEditingLineId(null);
  };

  const removeLine = async (lineId: string) => {
    const result = await mutation<{ removed: boolean }>(`remove-${lineId}`, {
      request: () => removePax8OrderLine(order.id, lineId),
      successMessage: t('pax8.toasts.lineRemoved'),
      errorFallback: t('pax8.errors.removeLine'),
      onUnauthorized,
    });
    if (result) setPreflightErrors({ byLine: new Map(), order: [] });
  };

  // The server can send a term that this page has no word for: it is shown as it came.
  const billingTermLabel = (term: string): string => {
    const known = PAX8_BILLING_TERMS.find((candidate) => candidate === term);
    return known ? t(/* i18n-dynamic */ PAX8_BILLING_TERM_I18N_KEYS[known]) : term;
  };

  /**
   * The server orders what it holds, and the draft of an organization is shared:
   * somebody else can have added to it since `known` was read. The order as it is
   * now when it still does the same; else null, and the page reads it again.
   */
  const readAgainIfSame = async (known: Pax8OrderBundle, compared = (read: Pax8OrderBundle) => read): Promise<Pax8OrderBundle | null> => {
    const now = await getPax8Order(order.id).then((response) => readData<Pax8OrderBundle>(response, t('pax8.errors.loadOrder')));
    if (whatItOrders(compared(now)) === whatItOrders(compared(known))) return now;
    // Somebody else can have placed it in the meantime: then nobody may say that nothing was ordered.
    const stillOpen = submittableStatuses.has(now.order.status) && now.lines.every((line) => line.submitState === 'pending');
    showToast({ type: 'warning', message: stillOpen ? t('pax8.errors.orderChanged') : t('pax8.errors.submitNotKnown') });
    setAsked(null);
    await onReload();
    return null;
  };

  /** Has Pax8 check the order, which places nothing, and then asks. */
  const checkAndAsk = async () => {
    if (placing.current) return;
    placing.current = true;
    setBusy('submit');
    setPreflightErrors({ byLine: new Map(), order: [] });
    try {
      const check = await runAction<{ sentToPax8?: boolean }>({
        request: () => preflightPax8Order(order.id),
        errorFallback: t('pax8.errors.preflight'),
        onUnauthorized,
      });
      const now = await readAgainIfSame(bundle, withoutCompany);
      if (!now) return;
      const [targets, commitments] = await Promise.all([readTargets(now), readCommitments(now)]);
      setAsked({ page: bundle, bundle: now, sentToPax8: check.sentToPax8 === true, targets, commitments });
    } catch (error) {
      if (error instanceof ActionError && error.status === 422) {
        setPreflightErrors(extractPax8PreflightErrors(error.body));
      }
      // Anything else than a refused check is the order that could not be read again.
      handleActionError(error, error instanceof ActionError ? t('pax8.errors.preflight') : t('pax8.errors.notOrdered'));
    } finally {
      placing.current = false;
      setBusy(null);
    }
  };

  const placeOrder = async () => {
    if (placing.current || !question) return;
    placing.current = true;
    setBusy('submit');
    const settle = () => {
      placing.current = false;
      setBusy(null);
    };
    try {
      if (!await readAgainIfSame(question.bundle)) return settle();
    } catch {
      // The question stays: a second try places the order.
      showToast({ type: 'error', message: t('pax8.errors.notOrdered') });
      return settle();
    }
    const outcome = watchOutcome();
    let readAgain = true;
    try {
      await runAction<{ status: string }>({
        request: () => submitPax8Order(order.id),
        suppressErrorToast: (status, code, body) => outcome.suppressErrorToast(status, code, body) || status === 409,
        successMessage: (response) => response.status === 'completed'
          ? t('pax8.toasts.submitted')
          : t('pax8.toasts.submitNeedsAttention'),
        errorFallback: t('pax8.errors.submit'),
        onUnauthorized,
      });
    } catch (error) {
      const status = error instanceof ActionError ? error.status : null;
      if (error instanceof ActionError && status === 422) {
        setPreflightErrors(extractPax8PreflightErrors(error.body));
      }
      // Nothing was sent. Reading the order again would take the reasons off the page.
      readAgain = status !== 401 && status !== 422;
      if (error instanceof ActionError && status === 409) {
        const sentence = NOTHING_SENT_I18N_KEYS.get(error.code);
        if (sentence !== undefined) {
          showToast({ type: 'error', message: `${sentence ? t(/* i18n-dynamic */ sentence) : error.message} ${t('pax8.errors.nothingOrdered')}` });
        } else {
          // Somebody else is ordering it, or Pax8 took it and that could not be written down.
          const reason = error.code === 'SUBMIT_RUNNING' ? t('pax8.errors.submitRefused.running') : error.message;
          showToast({ type: 'warning', message: `${reason} ${t('pax8.errors.submitNotKnown')}` });
        }
      } else if (!outcome.saidNotKnown(t('pax8.errors.submitNotKnown'))) {
        // Without an answer the order can be placed, which must not read as failed; this one was refused.
        handleActionError(error, t('pax8.errors.submit'));
      }
    }
    setAsked(null);
    try {
      // After a refusal too: the order can have moved on in the meantime.
      if (readAgain) await onReload();
    } finally {
      settle();
    }
  };

  const reconcile = async () => {
    await mutation('reconcile', {
      request: () => reconcilePax8Order(order.id),
      successMessage: t('pax8.toasts.reconciled'),
      errorFallback: t('pax8.errors.reconcile'),
      onUnauthorized,
    });
  };

  return (
    <section className="space-y-5" data-testid="pax8-order-builder">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <button type="button" onClick={onBack} className="mb-2 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
            <ArrowLeft className="h-4 w-4" /> {t('pax8.order.back')}
          </button>
          <h3 className="text-lg font-semibold">{t('pax8.order.title')}</h3>
          <p className="text-sm text-muted-foreground">
            {order.source === 'quote' ? t('pax8.order.quoteSource') : t('pax8.order.directSource')}
            {order.source === 'quote' && order.sourceQuoteId && order.sourceQuoteNumber && (
              <> <EntityLink kind="quote" id={can('quotes', 'read') ? order.sourceQuoteId : ''} name={order.sourceQuoteNumber} /></>
            )}
          </p>
        </div>
        <span className={`rounded-full border px-2.5 py-1 text-xs font-medium ${statusClasses(order.status)}`}>
          {t(/* i18n-dynamic */ PAX8_ORDER_STATUS_I18N_KEYS[order.status])}
        </span>
      </div>

      {order.error && (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-900 dark:text-amber-100">
          <AlertTriangle className="mr-2 inline h-4 w-4" />{order.error}
        </div>
      )}

      {directMutable && (
        <div className="rounded-lg border bg-card p-4">
          <h4 className="font-medium">{t('pax8.order.addProduct')}</h4>
          <div className="mt-3 grid gap-3 md:grid-cols-4">
            <div className="space-y-1 text-sm md:col-span-2">
              <span className="font-medium">{t('pax8.order.product')}</span>
              <Pax8ProductPicker value={selectedProduct} onChange={setSelectedProduct} />
            </div>
            <label className="space-y-1 text-sm">
              <span className="font-medium">{t('pax8.order.billingTerm')}</span>
              <select value={billingTerm} onChange={(event) => setBillingTerm(event.target.value as typeof billingTerm)} className="h-10 w-full rounded-md border bg-background px-3">
                {PAX8_BILLING_TERMS.map((term) => <option key={term} value={term}>{t(/* i18n-dynamic */ PAX8_BILLING_TERM_I18N_KEYS[term])}</option>)}
              </select>
            </label>
            <label className="space-y-1 text-sm">
              <span className="font-medium">{t('pax8.order.quantity')}</span>
              <input data-testid="pax8-product-quantity" type="number" min="0.01" step="0.01" value={quantity} onChange={(event) => setQuantity(event.target.value)} className="h-10 w-full rounded-md border bg-background px-3" />
            </label>
          </div>
          {selectedProduct && (
            <div className="mt-4 space-y-4 border-t pt-4">
              {metadataLoading ? <p className="text-sm text-muted-foreground">{t('pax8.states.loadingProduct')}</p> : metadataError ? (
                <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
                  <p>{t('pax8.errors.loadProduct')}</p>
                  <button type="button" onClick={() => setMetadataVersion((version) => version + 1)} className="mt-2 rounded-md border bg-background px-3 py-1.5 text-foreground hover:bg-muted">{t('pax8.actions.retry')}</button>
                </div>
              ) : (
                <>
                  {dependencies.commitments.length > 0 && (
                    <label className="block max-w-sm space-y-1 text-sm">
                      <span className="font-medium">{t('pax8.order.commitment')}</span>
                      <select value={commitmentTermId} onChange={(event) => setCommitmentTermId(event.target.value)} className="h-10 w-full rounded-md border bg-background px-3">
                        <option value="">{t('pax8.order.noCommitmentSelected')}</option>
                        {dependencies.commitments.map((commitment) => <option key={commitment.id} value={commitment.id}>{commitment.term || commitment.id}</option>)}
                      </select>
                    </label>
                  )}
                  <Pax8ProvisioningForm fields={fields} value={details} onChange={setDetails} />
                </>
              )}
              <button type="button" data-testid="pax8-add-product" onClick={() => void addProduct()} disabled={busy !== null || metadataLoading || metadataError || !(Number(quantity) > 0) || (dependencies.commitments.length > 0 && !commitmentTermId)} className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50">
                <Plus className="h-4 w-4" /> {t('pax8.order.addToOrder')}
              </button>
            </div>
          )}
        </div>
      )}

      <div className="overflow-x-auto rounded-lg border bg-card">
        <table className="min-w-[680px] w-full text-sm">
          <thead className="border-b bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr><th className="px-3 py-2">{t('pax8.order.item')}</th><th className="px-3 py-2">{t('pax8.order.action')}</th><th className="px-3 py-2">{t('pax8.order.quantity')}</th><th className="px-3 py-2">{t('pax8.order.state')}</th><th className="px-3 py-2 text-right">{t('pax8.order.actions')}</th></tr>
          </thead>
          <tbody className="divide-y">
            {lines.length === 0 ? <tr><td colSpan={5} className="px-4 py-8 text-center text-muted-foreground">{t('pax8.order.empty')}</td></tr> : lines.map((line) => {
              const messages = preflightErrors.byLine.get(line.sortOrder + 1) ?? [];
              return (
                <tr key={line.id} data-testid={`pax8-order-line-${line.id}`}>
                  <td className="px-3 py-3 font-medium">{lineLabel(line, products, t('pax8.order.unknownItem'), lineTargets.get(line.targetSubscriptionId ?? ''))}{messages.map((message) => <p key={message} className="mt-1 text-xs font-normal text-destructive" data-testid={`pax8-line-error-${line.id}`}>{message}</p>)}{line.error && <p className="mt-1 text-xs font-normal text-destructive">{line.error}</p>}</td>
                  <td className="px-3 py-3">{t(/* i18n-dynamic */ PAX8_ORDER_ACTION_I18N_KEYS[line.action])}</td>
                  <td className="px-3 py-3 tabular-nums">{displayQuantity(line.quantity)}</td>
                  <td className="px-3 py-3"><span className={`rounded-full border px-2 py-0.5 text-xs ${statusClasses(line.submitState)}`}>{t(/* i18n-dynamic */ PAX8_SUBMIT_STATE_I18N_KEYS[line.submitState])}</span></td>
                  <td className="px-3 py-3"><div className="flex justify-end gap-1">
                    {mutable && line.action === 'new_subscription' && <button type="button" onClick={() => void beginEdit(line)} disabled={busy !== null} className="rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50">{t('pax8.order.editDetails')}</button>}
                    {directMutable && <button type="button" aria-label={t('pax8.order.remove')} onClick={() => void removeLine(line.id)} disabled={busy !== null} className="rounded-md p-2 text-muted-foreground hover:bg-muted hover:text-destructive disabled:opacity-50"><Trash2 className="h-4 w-4" /></button>}
                  </div></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {editingLineId && (
        <div className="rounded-lg border bg-card p-4" data-testid="pax8-staged-line-editor">
          <h4 className="font-medium">{t('pax8.order.editProvisioning')}</h4>
          {editDependencies.commitments.length > 0 && <label className="my-3 block max-w-sm space-y-1 text-sm"><span className="font-medium">{t('pax8.order.commitment')}</span><select value={editCommitmentId} onChange={(event) => setEditCommitmentId(event.target.value)} className="h-10 w-full rounded-md border bg-background px-3"><option value="">{t('pax8.order.noCommitmentSelected')}</option>{editDependencies.commitments.map((commitment) => <option key={commitment.id} value={commitment.id}>{commitment.term || commitment.id}</option>)}</select></label>}
          <Pax8ProvisioningForm fields={editFields} value={editDetails} onChange={setEditDetails} disabled={busy === 'edit-save'} />
          <div className="mt-4 flex gap-2"><button type="button" onClick={() => void saveLine()} disabled={busy !== null || (editDependencies.commitments.length > 0 && !editCommitmentId)} className="rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50">{t('pax8.order.saveDetails')}</button><button type="button" onClick={() => setEditingLineId(null)} className="rounded-md border px-3 py-2 text-sm hover:bg-muted">{t('pax8.order.cancelEdit')}</button></div>
        </div>
      )}

      {preflightErrors.order.length > 0 && <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive" data-testid="pax8-order-errors">{preflightErrors.order.map((message) => <p key={message}>{message}</p>)}</div>}

      <div className="flex flex-wrap justify-end gap-2 border-t pt-4">
        {canReconcile ? <button type="button" data-testid="pax8-reconcile" onClick={() => void reconcile()} disabled={busy !== null} className="inline-flex items-center gap-2 rounded-md bg-amber-800 px-4 py-2 text-sm font-medium text-white hover:bg-amber-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:opacity-50"><RefreshCw className="h-4 w-4" />{t('pax8.order.reconcile')}</button> : canSubmit && <button type="button" data-testid="pax8-submit" onClick={() => void checkAndAsk()} disabled={(busy !== null && busy !== 'submit') || lines.length === 0} aria-disabled={busy === 'submit' || undefined} className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50 aria-disabled:opacity-50">{busy === 'submit' ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}{t('pax8.order.reviewSubmit')}</button>}
        {order.status === 'completed' && <span className="inline-flex items-center gap-2 text-sm text-emerald-700 dark:text-emerald-300"><CheckCircle2 className="h-4 w-4" />{t('pax8.order.completed')}</span>}
      </div>

      <ConfirmDialog
        open={question !== null}
        onClose={() => setAsked(null)}
        onConfirm={() => void placeOrder()}
        title={t('pax8.submitQuestion.title')}
        message={customer
          ? t('pax8.submitQuestion.message', { customer })
          : t('pax8.submitQuestion.messageNoName')}
        confirmLabel={t('pax8.submitQuestion.confirm')}
        variant="warning"
        isLoading={busy === 'submit'}
        confirmTestId="pax8-submit-confirm"
        dialogTestId="pax8-submit-dialog"
        scrollBody
        startOnCancel
      >
        <ul className="mt-3 divide-y rounded-md border text-sm" data-testid="pax8-submit-lines">
          {askedLines.map((line) => {
            const target = line.targetSubscriptionId ? question?.targets.get(line.targetSubscriptionId) : undefined;
            const before = line.action === 'change_quantity' ? quantityBefore(target) : null;
            return (
              <li key={line.id} className="flex flex-wrap items-baseline justify-between gap-x-3 px-3 py-2">
                <span className="min-w-0 break-words font-medium">{lineLabel(line, products, t('pax8.order.unknownItem'), target)}</span>{' '}
                <span className="text-xs text-muted-foreground">
                  {t(/* i18n-dynamic */ PAX8_ORDER_ACTION_I18N_KEYS[line.action])}
                  {line.action === 'new_subscription' && line.billingTerm && ` · ${billingTermLabel(line.billingTerm)}`}
                  {line.action === 'new_subscription' && line.commitmentTermId
                    && ` · ${t('pax8.order.commitment')}: ${question?.commitments.get(`${line.pax8ProductId} ${line.commitmentTermId}`) ?? line.commitmentTermId}`}
                  {line.action !== 'cancel' && ` · ${before === null
                    ? t('pax8.submitQuestion.quantity', { quantity: displayQuantity(line.quantity) })
                    : t('pax8.submitQuestion.quantityChange', { quantity: displayQuantity(line.quantity), before: displayQuantity(before) })}`}
                  {line.action !== 'cancel' && target?.unitCost && target.currencyCode
                    && ` · ${t('integrations:pax8Integration.unitCost')}: ${formatMoney(target.unitCost, target.currencyCode)}`}
                </span>
              </li>
            );
          })}
        </ul>
        {askedLines.some((line) => line.targetSubscriptionId && !question?.targets.get(line.targetSubscriptionId)?.productName) && (
          <p className="mt-2 text-sm text-muted-foreground">{t('pax8.submitQuestion.namesMissing')}</p>
        )}
        <p className="mt-3 text-sm" data-testid="pax8-submit-check">
          {question?.sentToPax8 && t('pax8.submitQuestion.checked')}{' '}
          {askedLines.some((line) => line.action !== 'new_subscription') && t('pax8.submitQuestion.notChecked')}
        </p>
        <p className="mt-2 text-sm text-muted-foreground">{t('pax8.submitQuestion.noPrice')}</p>
      </ConfirmDialog>
    </section>
  );
}
