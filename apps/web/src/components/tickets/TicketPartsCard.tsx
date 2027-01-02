import { useCallback, useEffect, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { readOrganizationsAgain } from '../../lib/readOrganizationsAgain';
import { useIsOrganizationScope } from '../../lib/partnerOnlyFeatures';
import { usePermissions } from '../../lib/permissions';
import { ActionError, handleActionError } from '../../lib/runAction';
import { useTicketAction, useTicketMessageText } from './ticketActionContext';
import { broadcastBillingChanged } from '../../lib/timerActions';
import { watchOutcome } from '../../lib/watchOutcome';
import { readForCheck, type ServerRead } from '../../lib/outcomeCheck';
import { useFieldsLock } from '../../hooks/useFieldsLock';
import { useOutcomeCheck } from '../../hooks/useOutcomeCheck';
import { requireApiAnswer } from '../../lib/unknownOutcome';
import CatalogItemPicker from '../catalog/CatalogItemPicker';
import { CHIP_TONE } from '../shared/chipTones';
import { useReadOnReturn } from '../../hooks/useReadOnReturn';
import ReadFailed from '../shared/ReadFailed';
import OutcomeNotice from '../shared/OutcomeNotice';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { getCatalogItem, listCatalog, priceFor, type CatalogItem } from '../../lib/api/catalog';
import { formatMoney, quantityText } from '../billing/shared/format';
import { useDialogReturnFocus } from '@/hooks/useDialogReturnFocus';

interface PartRow {
  id: string;
  description: string;
  quantity: string;
  unitPrice: string;
  costBasis: string | null;
  isBillable: boolean;
  catalogItemId: string | null;
  /** `billed` locks quantity/unitPrice/costBasis/isBillable/catalogItemId server-side
   *  (409 PART_BILLED if any is PRESENT in a PATCH) — only description, vendor,
   *  part number and notes may change. */
  billingStatus?: 'not_billed' | 'billed' | 'no_charge' | 'contract' | 'awaiting_approval';
  /** Stamped at creation from the ticket's org; the server never lets the client set it. */
  currencyCode: string;
  createdAt?: string;
}

interface Props {
  /** Inside a titled Details section: no own rule or heading. */
  embedded?: boolean;
  /** Reports how many parts the ticket carries, for the section summary;
   *  `null` while the list of this ticket has not been read. */
  onCountChange?: (count: number | null) => void;
  ticketId: string;
  /** The organization of the ticket. Without it no price comes from the catalog. */
  orgId?: string | null;
  /** The ticket org's currency (ISO 4217). as the page knows it. It can be
   *  older than a change, so it only decides whether the currency of an edited part
   *  is worth showing; no price is taken by it. */
  currencyCode?: string;
  /** #10073: the ticket is a merged tombstone. Every part write on it answers
   *  409 TICKET_MERGED, so the list stays visible and nothing that writes is
   *  offered. The host shows the reason. */
  readOnly?: boolean;
  /** False without tickets:write: the list alone, with nothing to add or change. */
  canWrite?: boolean;
}

/** Price-book row in the currency of the part, or blank — never another currency's row. */
function priceIn(item: CatalogItem, currency: string | undefined): string {
  const price = priceFor(item, currency);
  return price != null ? String(Number(price)) : '';
}
function costIn(item: CatalogItem, currency: string | undefined): string {
  const usable = item.costBasis != null && !!currency && item.costCurrency?.toUpperCase() === currency.toUpperCase();
  return usable ? String(Number(item.costBasis)) : '';
}

export default function TicketPartsCard({ ticketId, orgId, currencyCode, readOnly: merged = false, canWrite = true, embedded = false, onCountChange }: Props) {
  const readOnly = merged || !canWrite;
  const { t } = useTranslation('tickets');
  const runAction = useTicketAction();
  const messageText = useTicketMessageText();
  // Parts and the catalog are partner-only on the API; skip both for an
  // organization-scope token (#13578) and render nothing.
  const orgScope = useIsOrganizationScope();
  // The catalog has a permission of its own: without it a part is typed by hand.
  const mayReadCatalog = usePermissions().can('catalog', 'read');
  const [parts, setParts] = useState<PartRow[]>([]);
  // True only after a read of THIS ticket's list succeeded: until then an empty
  // `parts` means "not read", never "no parts" (#14905).
  const [partsLoaded, setPartsLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  // The workbench swaps ticketId without remounting. Dropped during render so no
  // frame shows the earlier ticket's parts.
  const [shownTicketId, setShownTicketId] = useState(ticketId);
  if (shownTicketId !== ticketId) {
    setShownTicketId(ticketId);
    setParts([]);
    setPartsLoaded(false);
    setLoadFailed(false);
  }
  /** When this ticket's list was last read; 0 while it was not. */
  const readAt = useRef(0);
  const latestTicketId = useRef(ticketId);
  if (latestTicketId.current !== ticketId) readAt.current = 0;
  latestTicketId.current = ticketId;
  const loadSeq = useRef(0);
  const onCountRef = useRef(onCountChange);
  onCountRef.current = onCountChange;
  useEffect(() => {
    onCountRef.current?.(partsLoaded ? parts.length : null);
  }, [partsLoaded, parts.length]);
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  // The part being edited is already invoiced: the pricing fields are locked
  // (disabled in the form, omitted from the PATCH body) — #3776 review #5.
  const [editingBilled, setEditingBilled] = useState(false);
  /** The currency of the part being edited: the API never changes it, also when the organization has another by now. */
  const [editingCurrency, setEditingCurrency] = useState('');
  const [description, setDescription] = useState('');
  const [quantity, setQuantity] = useState('');
  const [unitPrice, setUnitPrice] = useState('');
  const [costBasis, setCostBasis] = useState('');
  const [billable, setBillable] = useState(true);
  const [busy, setBusy] = useState(false);
  // State is a render late: the ref is what makes two quick presses one part.
  const sending = useRef(false);
  // After a lost answer: whether the part is on the ticket.
  const lostAnswer = useOutcomeCheck();
  const { stop: stopCheck } = lostAnswer;
  const submitRef = useRef<HTMLButtonElement>(null);
  const formRef = useRef<HTMLDivElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  // What is missing is said after the first press of Save, not while typing.
  const [asked, setAsked] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<PartRow | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  // Optional catalog link (#1368): pick an item to prefill description/price/cost
  // and record ticket_parts.catalog_item_id.
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [catalogItemId, setCatalogItemId] = useState<string | null>(null);
  // The picker searches the whole catalog, so a pick need not be in `catalog`.
  const [pickedItem, setPickedItem] = useState<CatalogItem | null>(null);
  /** Goes up with each opening for a new part, which reads the currency again. */
  const [opening, setOpening] = useState(0);
  /** An item picked before the currency was read, with the fields that nobody has typed in since. */
  const waiting = useRef<{ item: CatalogItem; price: boolean; cost: boolean } | null>(null);

  const showParts = useCallback((rows: PartRow[]) => {
    readAt.current = Date.now();
    setParts(rows);
    setPartsLoaded(true);
    setLoadFailed(false);
  }, []);

  /** `quiet`: nobody asked for the read, so a failure changes nothing and a later read goes before it. */
  const refresh = useCallback(async (quiet = false) => {
    // A mutation started on an earlier ticket asks for that ticket's list.
    if (orgScope || ticketId !== latestTicketId.current) return;
    const seq = quiet ? loadSeq.current : ++loadSeq.current;
    // If this read fails, the next return to the window reads at once.
    if (!quiet) readAt.current = 0;
    const res = await fetchWithAuth(`/tickets/${ticketId}/parts`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    if (seq !== loadSeq.current || ticketId !== latestTicketId.current) return;
    if (!Array.isArray(res?.data)) { if (!quiet) setLoadFailed(true); return; }
    showParts(res.data as PartRow[]);
  }, [ticketId, orgScope, showParts]);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useReadOnReturn(() => refresh(true), readAt);

  // A form left open when the ticket turns read-only (merged while editing)
  // stops rendering; nothing on it could save.
  const showForm = formOpen && !readOnly;
  const locked = Boolean(editingId) && editingBilled;

  // The items the picker offers before a search, read when the form first offers
  // the choice. The link is optional, so a failed read is said in the form and
  // leaves parts free-text.
  const [catalogRead, setCatalogRead] = useState<'not yet' | 'reading' | 'read' | 'failed'>('not yet');
  const loadCatalog = useCallback(async () => {
    const body = await listCatalog({ isActive: true, isBundle: false, limit: 200 })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    if (!Array.isArray(body?.data)) { setCatalogRead('failed'); return; }
    setCatalog(body.data as CatalogItem[]);
    setCatalogRead('read');
  }, []);
  const mayChoose = showForm && !orgScope && mayReadCatalog && !catalogItemId && !locked;
  useEffect(() => {
    if (!mayChoose || catalogRead !== 'not yet') return;
    setCatalogRead('reading');
    void loadCatalog();
  }, [mayChoose, catalogRead, loadCatalog]);

  // What the page knows of the currency can be from before a change, so a new part
  // takes its price only by an answer that has the organization of this ticket.
  const [readCurrency, setReadCurrency] = useState<string | 'reading' | 'failed'>('reading');
  const needsCurrency = showForm && !editingId && !orgScope && mayReadCatalog;
  useEffect(() => {
    if (!needsCurrency) return;
    let current = true;
    setReadCurrency('reading');
    void readOrganizationsAgain().then((rows) => {
      if (!current) return;
      const code = orgId ? rows?.find((o) => o.id === orgId)?.currencyCode : undefined;
      setReadCurrency(code ?? 'failed');
      const picked = waiting.current;
      waiting.current = null;
      if (!picked || !code) return;
      if (picked.price) setUnitPrice(priceIn(picked.item, code));
      if (picked.cost) setCostBasis(costIn(picked.item, code));
    });
    return () => { current = false; };
  }, [needsCurrency, opening, orgId]);
  const priceCurrency = editingId ? editingCurrency : readCurrency === 'reading' || readCurrency === 'failed' ? undefined : readCurrency;

  const linkedItem = catalogItemId
    ? (pickedItem?.id === catalogItemId ? pickedItem : catalog.find((c) => c.id === catalogItemId) ?? null)
    : null;
  // A stored link beyond what was read: read its name. The link is shown, and
  // can be removed, also while the name is unknown.
  const unnamedLink = showForm && !locked && mayReadCatalog && catalogItemId && !linkedItem ? catalogItemId : null;
  useEffect(() => {
    if (!unnamedLink) return;
    let current = true;
    void getCatalogItem(unnamedLink)
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => { if (current && body?.data?.item?.id === unnamedLink) setPickedItem({ ...body.data.item, prices: body.data.prices ?? [] } as CatalogItem); })
      .catch(() => { /* the link keeps its neutral label */ });
    return () => { current = false; };
  }, [unnamedLink]);

  const pickCatalogItem = (it: CatalogItem) => {
    setCatalogItemId(it.id);
    setPickedItem(it);
    setDescription(it.name);
    setUnitPrice(priceIn(it, priceCurrency));
    setCostBasis(costIn(it, priceCurrency));
    waiting.current = needsCurrency && readCurrency === 'reading' ? { item: it, price: true, cost: true } : null;
  };

  // Reset form and list state when ticketId changes (mirror TicketTimeBilling), and when the
  // ticket moves: what the form holds is priced in the currency of the former organization.
  useEffect(() => {
    setFormOpen(false);
    setEditingId(null);
    setEditingBilled(false);
    setDescription('');
    setQuantity('');
    setUnitPrice('');
    setCostBasis('');
    setBillable(true);
    setPendingDelete(null);
    setCatalogItemId(null);
    waiting.current = null;
    setAsked(false);
    return () => stopCheck('gone');
  }, [ticketId, orgId, stopCheck]);

  const { fields: fieldsRef, hold: holdFocus } = useFieldsLock(busy, submitRef);

  const resetForm = () => {
    // The form goes, and the focus in it would go to the top of the page.
    if (formRef.current?.contains(document.activeElement)) addRef.current?.focus();
    stopCheck();
    setFormOpen(false);
    setEditingId(null);
    setDescription('');
    setQuantity('');
    setUnitPrice('');
    setCostBasis('');
    setBillable(true);
    setCatalogItemId(null);
    waiting.current = null;
    setAsked(false);
  };

  // While a part is being saved the form is that one's.
  const openAdd = () => { if (sending.current) return; resetForm(); setOpening((n) => n + 1); setFormOpen(true); };

  const openEdit = (part: PartRow) => {
    if (sending.current) return;
    stopCheck();
    setEditingId(part.id);
    setEditingBilled(part.billingStatus === 'billed');
    setEditingCurrency(part.currencyCode);
    setDescription(part.description);
    setQuantity(String(Number(part.quantity)));
    setUnitPrice(String(Number(part.unitPrice)));
    setCostBasis(part.costBasis != null ? String(Number(part.costBasis)) : '');
    setBillable(part.isBillable);
    setCatalogItemId(part.catalogItemId ?? null);
    waiting.current = null;
    setAsked(false);
    setFormOpen(true);
  };

  const otherCurrency = editingId !== null && editingCurrency !== currencyCode;
  const unpriced = linkedItem !== null && !locked && priceCurrency && unitPrice.trim() === '' && priceFor(linkedItem, priceCurrency) === null;
  /** A picked item still gives its price or cost. Each field sets its own state as it clears its flag. */
  const filling = needsCurrency && readCurrency === 'reading' && Boolean(waiting.current?.price || waiting.current?.cost);
  const priceNote = needsCurrency && readCurrency === 'failed' ? t('ticketPartsCard.currencyUnread')
    : filling ? t('common:states.loading')
      : unpriced ? t('common:longTail.catalog.CatalogItemPicker.noPriceInCurrency', { currency: priceCurrency }) : null;

  const qty = Number(quantity);
  const price = Number(unitPrice);
  const cost = Number(costBasis);
  const problems = {
    description: description.trim() ? null : t('ticketPartsCard.missing.description'),
    quantity: locked || (Number.isFinite(qty) && qty > 0) ? null : t('ticketPartsCard.missing.quantity'),
    // Empty is missing, not zero: Number('') would add the part for nothing.
    unitPrice: locked || (unitPrice.trim() !== '' && Number.isFinite(price) && price >= 0) ? null : t('ticketPartsCard.missing.unitPrice'),
    cost: locked || (Number.isFinite(cost) && cost >= 0) ? null : t('ticketPartsCard.missing.cost'),
  };

  const submitForm = async () => {
    if (sending.current || filling) return;
    setAsked(true);
    if (Object.values(problems).some(Boolean)) return;

    // A billed part: the API 409s when ANY locked field is present, so the
    // body carries only what may still change.
    const body: Record<string, unknown> = locked
      ? { description: description.trim() }
      : {
          description: description.trim(),
          quantity: qty,
          unitPrice: price,
          isBillable: billable,
          catalogItemId,
        };
    const cb = costBasis.trim();
    if (!locked) {
      body.costBasis = cb !== '' ? Number(cb) : null;
    }

    sending.current = true;
    holdFocus();
    setBusy(true);
    const text = messageText();
    const outcome = watchOutcome(text);
    const pressedAt = Date.now();
    stopCheck();
    const before = new Set(parts.map((p) => p.id));
    /** What was sent, as the ticket has it now. */
    const isSaved = (row: PartRow) => {
      const cents = (amount: unknown) => Math.round(Number(amount) * 100);
      if (row.description.trim() !== body.description) return false;
      return locked || ((row.catalogItemId ?? null) === catalogItemId && cents(row.quantity) === cents(qty) && cents(row.unitPrice) === cents(price) && row.isBillable === billable
        && (row.costBasis === null ? body.costBasis === null : body.costBasis !== null && cents(row.costBasis) === cents(body.costBasis)));
    };
    const isThere = ({ data, since }: ServerRead<PartRow[]>) => data.some((row) => isSaved(row) && (editingId ? row.id === editingId
      : !before.has(row.id) && (!row.createdAt || since(row.createdAt, pressedAt))));
    // The card is reused for the next ticket: its form is not this one's to clear.
    const sameTicket = () => latestTicketId.current === ticketId;
    try {
      if (editingId) {
        await runAction({
          request: outcome.sent(() =>
            fetchWithAuth(`/tickets/parts/${editingId}`, {
              method: 'PATCH',
              body: JSON.stringify(body),
            })),
          errorFallback: t('ticketPartsCard.toast.updateFailed'),
          successMessage: t('ticketPartsCard.toast.updated'),
          parseSuccess: requireApiAnswer,
          suppressErrorToast: outcome.suppressErrorToast,
        });
      } else {
        await runAction({
          request: outcome.sent(() =>
            fetchWithAuth(`/tickets/${ticketId}/parts`, {
              method: 'POST',
              body: JSON.stringify(body),
            })),
          errorFallback: t('ticketPartsCard.toast.addFailed'),
          successMessage: t('ticketPartsCard.toast.added'),
          parseSuccess: requireApiAnswer,
          suppressErrorToast: outcome.suppressErrorToast,
        });
      }
      if (sameTicket()) resetForm();
      await refresh();
      broadcastBillingChanged();
    } catch (err) {
      if (outcome.isNotKnown()) {
        broadcastBillingChanged();
        const answer = await lostAnswer.check(async () => {
          const read = await readForCheck<PartRow[]>(`/tickets/${ticketId}/parts`);
          if (!Array.isArray(read.data)) throw new Error('Answered without a list');
          return read;
        }, isThere);
        if (answer === 'stopped') return;
        if (answer === 'gone') { outcome.saidNotKnown(); return; }
        if (!answer) { lostAnswer.leaveOpen(); return; }
        const { data } = answer.value;
        loadSeq.current += 1; // a read from before says less
        showParts(data);
        if (!isThere(answer.value)) { showToast({ type: 'error', message: text(t('ticketTimeBilling.toast.notSaved')) }); return; }
        showToast({ type: 'success', message: text(editingId ? t('ticketPartsCard.toast.updated') : t('ticketPartsCard.toast.added')) });
        resetForm();
        broadcastBillingChanged();
        return;
      }
      handleActionError(err, editingId ? t('ticketPartsCard.toast.updateFailedSentence') : t('ticketPartsCard.toast.addFailedSentence'));
      // BQ-7: a 404 on an edit means the part was deleted out from under it
      // (e.g. by another session) — leaving the form open just edits a ghost
      // row. Exit edit mode and refetch so it disappears from the list.
      if (editingId && err instanceof ActionError && err.status === 404) {
        if (sameTicket()) resetForm();
        await refresh();
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const confirmDelete = async () => {
    const part = pendingDelete;
    if (!part || readOnly) return;
    setDeletingId(part.id);
    let answered = true;
    const outcome = watchOutcome(messageText());
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/tickets/parts/${part.id}`, { method: 'DELETE' }),
        errorFallback: t('ticketPartsCard.toast.deleteFailed'),
        successMessage: t('ticketPartsCard.toast.deleted'),
        parseSuccess: requireApiAnswer,
        suppressErrorToast: outcome.suppressErrorToast,
      });
      // The question and the part go at once; the list is read behind them.
      setParts((shown) => shown.filter((p) => p.id !== part.id));
      broadcastBillingChanged();
    } catch (err) {
      if (outcome.saidNotKnown()) broadcastBillingChanged();
      else {
        handleActionError(err, t('ticketPartsCard.toast.deleteFailedSentence'));
        // Refused: the question stays, unless there is no such part any more.
        answered = err instanceof ActionError && err.status === 404;
      }
    }
    // By id: a question about a part of the next ticket stays open.
    setDeletingId((cur) => (cur === part.id ? null : cur));
    if (answered) setPendingDelete((cur) => (cur?.id === part.id ? null : cur));
    // Read again also after a refusal: the part may be invoiced or gone.
    await refresh();
  };

  const notePressed = useDialogReturnFocus(pendingDelete !== null, pendingDelete !== null);

  if (orgScope) return null;

  return (
    <div className={embedded ? undefined : 'mt-3 border-t pt-3'} data-testid="ticket-parts-card" onClickCapture={notePressed}>
      {!embedded && <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('ticketPartsCard.title')}</p>}

      {!partsLoaded && !loadFailed && (
        <p className="mt-1 text-xs text-muted-foreground" data-testid="ticket-parts-loading">{t('common:states.loading')}</p>
      )}

      {loadFailed && (
        <div className="mt-1 flex items-center gap-2 text-xs" role="alert" data-testid="ticket-parts-error">
          <span className="text-destructive">{partsLoaded ? t('ticketPartsCard.refreshFailed') : t('ticketPartsCard.loadFailed')}</span>
          <button
            type="button"
            onClick={() => void refresh()}
            className="rounded-md border px-2 py-0.5 hover:bg-muted"
            data-testid="ticket-parts-retry"
          >
            {t('common:actions.retry')}
          </button>
        </div>
      )}

      {partsLoaded && parts.length === 0 && !loadFailed && !showForm && (
        <p className="mt-1 text-xs text-muted-foreground" data-testid="ticket-parts-empty">{t('ticketPartsCard.empty')}</p>
      )}

      {parts.length > 0 && (
        <ul className="mt-2 space-y-1" data-testid="ticket-parts-list">
          {parts.map((part) => {
            const qty = Number(part.quantity);
            const price = Number(part.unitPrice);
            const lineTotal = qty * price;
            const margin =
              part.costBasis != null
                ? lineTotal - qty * Number(part.costBasis)
                : null;
            return (
              <li
                key={part.id}
                className="text-xs"
                data-testid={`ticket-part-${part.id}`}
              >
                <div className="flex items-start justify-between gap-1">
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {part.description}
                  </span>
                  <span className="shrink-0 font-medium">{formatMoney(lineTotal, part.currencyCode)}</span>
                </div>
                <div className="flex items-center justify-between gap-1 text-muted-foreground">
                  <span>
                    {quantityText(qty)} × {formatMoney(price, part.currencyCode)}
                    {!part.isBillable && t('ticketPartsCard.nonBillableSuffix')}
                  </span>
                  {margin != null && (
                    <span
                      className="shrink-0"
                      title={t('ticketPartsCard.marginTitle')}
                    >
                      {formatMoney(margin, part.currencyCode)}
                    </span>
                  )}
                </div>
                {part.billingStatus === 'billed' && (
                  <span
                    className={`mt-0.5 inline-block rounded-full border px-1.5 py-0.5 text-xs font-medium ${CHIP_TONE.neutral}`}
                    data-testid={`ticket-part-invoiced-${part.id}`}
                  >
                    {t('ticketTimeBilling.invoiced')}
                  </span>
                )}
                {readOnly ? null : (
                  <div className="mt-0.5 flex gap-1">
                    <button
                      type="button"
                      onClick={() => openEdit(part)}
                      aria-disabled={busy || undefined}
                      className="rounded px-1 py-0.5 text-xs hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                      data-testid={`ticket-part-edit-${part.id}`}
                    >
                      {t('common:actions.edit')}
                    </button>
                    {/* The API refuses to delete a part that is on an invoice. */}
                    {part.billingStatus !== 'billed' && (
                      <button
                        type="button"
                        onClick={() => setPendingDelete(part)}
                        className="rounded px-1 py-0.5 text-xs text-destructive-ink hover:bg-muted"
                        data-testid={`ticket-part-delete-${part.id}`}
                      >
                        {t('common:actions.delete')}
                      </button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {canWrite && <div className="mt-2">
        <button
          type="button"
          ref={addRef}
          onClick={openAdd}
          disabled={readOnly}
          aria-disabled={busy || undefined}
          className="rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          data-testid="ticket-parts-add-toggle"
        >
          {t('ticketPartsCard.addPart')}
        </button>
      </div>}

      {showForm && (
        <div ref={formRef} className="mt-2 space-y-1.5 rounded-md border bg-muted/30 p-2" data-testid="ticket-parts-form">
          <fieldset ref={fieldsRef} disabled={busy} className="min-w-0 space-y-1.5">
          {/* Mounted before it has words, so that they are announced. As high as the field that follows. */}
          <p
            role="status"
            className={catalogRead === 'reading' && mayChoose ? 'flex h-9 items-center text-xs text-muted-foreground' : 'sr-only'}
            data-testid="ticket-parts-catalog-reading"
          >
            {catalogRead === 'reading' && mayChoose ? t('common:states.loading') : null}
          </p>
          {/* Optional: pull a part from the catalog to prefill + link it (#1368). */}
          {!locked && (
            catalogItemId ? (
              <div className="flex items-center justify-between gap-2 rounded-md border bg-background px-2 py-1 text-xs" data-testid="ticket-parts-form-linked">
                <span className="min-w-0 truncate">
                  <span className="text-muted-foreground">{t('ticketPartsCard.fromCatalogPrefix')} </span>
                  <span className="font-medium">{linkedItem?.name ?? t('ticketPartsCard.linkedUnnamed')}</span>
                </span>
                <button
                  type="button"
                  onClick={() => { waiting.current = null; setCatalogItemId(null); }}
                  className="shrink-0 rounded px-1 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                  data-testid="ticket-parts-form-unlink"
                >
                  {t('ticketPartsCard.unlink')}
                </button>
              </div>
            ) : !mayReadCatalog ? null : catalogRead === 'failed' ? (
              <ReadFailed testId="ticket-parts-catalog-error" message={t('ticketPartsCard.catalogUnread')} onRetry={() => loadCatalog()} />
            ) : catalog.length > 0 && (
              <CatalogItemPicker
                items={catalog}
                currencyCode={priceCurrency ?? ''}
                onSelect={pickCatalogItem}
                includeBundles={false}
                placeholder={t('ticketPartsCard.catalogPlaceholder')}
                testId="ticket-parts-catalog-picker"
              />
            )
          )}
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={t('common:labels.description')}
            aria-label={t('common:labels.description')}
            className="w-full rounded-md border bg-background px-2 py-1 text-xs"
            aria-invalid={asked && problems.description ? true : undefined}
            aria-describedby={asked && problems.description ? 'ticket-parts-form-description-problem' : undefined}
            data-testid="ticket-parts-form-description"
          />
          {asked && problems.description && <p id="ticket-parts-form-description-problem" role="alert" className="text-xs text-destructive-ink" data-testid="ticket-parts-form-description-problem">{problems.description}</p>}
          <input
            type="number"
            min={0.01}
            step={0.01}
            value={quantity}
            onChange={(e) => setQuantity(e.target.value)}
            placeholder={t('ticketPartsCard.quantity')}
            aria-label={t('ticketPartsCard.quantity')}
            className="w-full rounded-md border bg-background px-2 py-1 text-xs"
            disabled={editingId != null && editingBilled}
            aria-invalid={asked && problems.quantity ? true : undefined}
            aria-describedby={asked && problems.quantity ? 'ticket-parts-form-quantity-problem' : undefined}
            data-testid="ticket-parts-form-quantity"
          />
          {asked && problems.quantity && <p id="ticket-parts-form-quantity-problem" role="alert" className="text-xs text-destructive-ink" data-testid="ticket-parts-form-quantity-problem">{problems.quantity}</p>}
          <div className="flex items-center gap-2">
          <input
            type="number"
            min={0}
            step={0.01}
            value={unitPrice}
            onChange={(e) => { if (waiting.current) waiting.current.price = false; setUnitPrice(e.target.value); }}
            placeholder={t('ticketPartsCard.unitPrice')}
            aria-label={t('ticketPartsCard.unitPrice')}
            className="w-full min-w-0 rounded-md border bg-background px-2 py-1 text-xs"
            disabled={editingId != null && editingBilled}
            aria-invalid={asked && problems.unitPrice ? true : undefined}
            aria-describedby={[
              otherCurrency && 'ticket-parts-form-currency',
              priceNote && 'ticket-parts-form-price-note',
              asked && problems.unitPrice && 'ticket-parts-form-unit-price-problem',
            ].filter(Boolean).join(' ') || undefined}
            data-testid="ticket-parts-form-unit-price"
          />
          {otherCurrency && <span id="ticket-parts-form-currency" className="shrink-0 text-xs text-muted-foreground" data-testid="ticket-parts-form-currency">{editingCurrency}</span>}
          </div>
          {/* Mounted before it has words, so that they are announced. */}
          <p id="ticket-parts-form-price-note" role="status" className="text-xs text-muted-foreground empty:sr-only" data-testid="ticket-parts-form-price-note">{priceNote}</p>
          {asked && problems.unitPrice && <p id="ticket-parts-form-unit-price-problem" role="alert" className="text-xs text-destructive-ink" data-testid="ticket-parts-form-unit-price-problem">{problems.unitPrice}</p>}
          <input
            type="number"
            min={0}
            step={0.01}
            value={costBasis}
            onChange={(e) => { if (waiting.current) waiting.current.cost = false; setCostBasis(e.target.value); }}
            placeholder={t('ticketPartsCard.costPlaceholder')}
            aria-label={t('ticketPartsCard.cost')}
            className="w-full rounded-md border bg-background px-2 py-1 text-xs"
            disabled={editingId != null && editingBilled}
            aria-invalid={asked && problems.cost ? true : undefined}
            aria-describedby={asked && problems.cost ? 'ticket-parts-form-cost-basis-problem' : undefined}
            data-testid="ticket-parts-form-cost-basis"
          />
          {asked && problems.cost && <p id="ticket-parts-form-cost-basis-problem" role="alert" className="text-xs text-destructive-ink" data-testid="ticket-parts-form-cost-basis-problem">{problems.cost}</p>}
          <label className="flex items-center gap-1.5 text-xs">
            <input
              type="checkbox"
              checked={billable}
              onChange={(e) => setBillable(e.target.checked)}
              disabled={editingId != null && editingBilled}
            data-testid="ticket-parts-form-billable"
            />
            {t('ticketPartsCard.billable')}
          </label>
          </fieldset>
          {lostAnswer.state && (
            <OutcomeNotice
              id="ticket-parts-not-known"
              state={lostAnswer.state}
              message={t('ticketTimeBilling.toast.notKnown')}
              onRetry={lostAnswer.retry}
              returnFocus={() => submitRef.current?.focus()}
              testId="ticket-parts-not-known"
              retryTestId="ticket-parts-check-again"
            />
          )}
          <div className="flex gap-2">
            <button
              ref={submitRef}
              type="button"
              onClick={() => void submitForm()}
              // Not `disabled`, which would drop the focus of whoever pressed it.
              aria-disabled={busy || filling || undefined}
              aria-describedby={lostAnswer.state ? 'ticket-parts-not-known' : undefined}
              className="flex-1 rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              data-testid="ticket-parts-form-submit"
            >
              {busy && !lostAnswer.state ? t('common:states.saving') : editingId ? t('ticketPartsCard.update') : t('ticketPartsCard.addPart')}
            </button>
            <button
              type="button"
              onClick={resetForm}
              className="rounded-md border px-2 py-1 text-xs hover:bg-muted"
              data-testid="ticket-parts-form-cancel"
            >
              {t('common:actions.cancel')}
            </button>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={pendingDelete !== null && !readOnly}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => void confirmDelete()}
        title={t('ticketPartsCard.deleteConfirmTitle')}
        message={pendingDelete
          ? t('ticketPartsCard.deleteConfirmMessage', {
              description: pendingDelete.description,
              quantity: quantityText(pendingDelete.quantity),
              price: formatMoney(Number(pendingDelete.unitPrice), pendingDelete.currencyCode),
            })
          : ''}
        confirmLabel={t('common:actions.delete')}
        isLoading={pendingDelete !== null && deletingId === pendingDelete.id}
        dialogTestId="ticket-part-delete-dialog"
        confirmTestId="ticket-part-delete-confirm"
      />
    </div>
  );
}
