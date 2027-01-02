import { useCallback, useEffect, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError } from '../../lib/runAction';
import { useTicketAction, useTicketMessageText } from './ticketActionContext';
import { navigateTo } from '@/lib/navigation';
import { formatNumber } from '@/lib/i18n/format';
import { loginPathWithNext } from '../../lib/authScope';
import { showToast } from '../shared/Toast';
import { Dialog } from '../shared/Dialog';
import { formatMoney } from '../billing/shared/format';
import { LeftOutWorkList, MissingRateList } from '../billing/shared/MissingRateList';
import { WorkOnDraftQuestion } from '../billing/shared/WorkOnDraftQuestion';
import TicketInvoiceLinks from './TicketInvoiceLinks';
import { NO_DRAFTS_SEEN, WORK_ON_DRAFT, countLeftOut, leftOutOf, workOnDraftsOf, type LeftOutWork, type WorkOnDrafts } from '../../lib/api/invoices';
import type { BillingReadState } from './TicketTimeBilling';
import type { AssembleInvoiceResponse, BlockedCurrencyGroup, MissingRateEntry } from './ticketWorkbenchTypes';

/** 1.5 -> "1.5", 2 -> "2": hours have two decimals at most, never padded. */
const hoursText = (hours: number | string): string => formatNumber(Number(hours), { maximumFractionDigits: 2 });

const TITLE_ID = 'ticket-invoice-blocked-title';

/**
 * "Create invoice" for the Time & billing section. Assembles a draft invoice
 * from this ticket's billable work, then jumps to it. Work that is on a draft
 * already is asked about first, and the ticket names its invoices above the
 * button. When rows are left out (another currency, no rate, held for
 * the customer, still running) they are named in a dialog instead of
 * stacking above the conversation (#3776).
 *
 * The server assembles and prices the invoice; no price from the page is sent.
 * It waits for the ticket's totals and stays off when they could not be read
 * (#14905). A user who may not read time entries can still invoice: creating
 * needs only the right to write invoices.
 */
export default function TicketInvoiceAction({ ticketId, billingRead }: {
  ticketId: string;
  /** How the newest finished read of this ticket's billing totals ended. */
  billingRead: BillingReadState;
}) {
  const { t } = useTranslation('tickets');
  const runAction = useTicketAction();
  const messageText = useTicketMessageText();
  const unavailable = billingRead === 'loading' || billingRead === 'failed';
  const unavailableReason = billingRead === 'loading'
    ? t('ticketWorkbench.invoice.totalsLoading')
    : billingRead === 'failed' ? t('ticketWorkbench.invoice.totalsNotLoaded') : undefined;
  const [creatingInvoice, setCreatingInvoice] = useState(false);
  // Multi-currency (#3776): 409 ALL_BLOCKED_BY_CURRENCY groups from the last
  // create-invoice attempt — each becomes an "assemble in <code>" shortcut.
  const [invoiceBlocked, setInvoiceBlocked] = useState<BlockedCurrencyGroup[]>([]);
  const [invoiceMissingRate, setInvoiceMissingRate] = useState<MissingRateEntry[]>([]);
  // Set on a partial success: the draft that WAS created while rows were left
  // out. We stay on the ticket so the left-out rows are visible; this links to it.
  const [partialInvoiceId, setPartialInvoiceId] = useState<string | null>(null);
  const [invoiceLeftOut, setInvoiceLeftOut] = useState<LeftOutWork | undefined>(undefined);
  const [dismissed, setDismissed] = useState(false);
  // The work is on a draft already, and nothing was made yet.
  const [onDraft, setOnDraft] = useState<{ drafts: WorkOnDrafts; currencyCode?: string } | null>(null);
  const [invoicesMade, setInvoicesMade] = useState(0);
  const shown = useRef(true);
  useEffect(() => { shown.current = true; return () => { shown.current = false; }; }, []);

  // `currencyCode` is the explicit old-currency path (#3776) and travels as a
  // query param. `draftsSeen` goes in a body, which an older API does not read.
  const createInvoice = useCallback(async (currencyCode?: string, draftsSeen: string = NO_DRAFTS_SEEN) => {
    if (creatingInvoice || (unavailable && draftsSeen === NO_DRAFTS_SEEN)) return;
    setCreatingInvoice(true);
    const text = messageText();
    // What an earlier answer left out is still left out when this one makes nothing.
    const before = { blocked: invoiceBlocked, missing: invoiceMissingRate, leftOut: invoiceLeftOut, draftId: partialInvoiceId, dismissed };
    setInvoiceBlocked([]);
    setInvoiceMissingRate([]);
    setInvoiceLeftOut(undefined);
    setPartialInvoiceId(null);
    setDismissed(false);
    const path = currencyCode
      ? `/tickets/${ticketId}/invoice?currencyCode=${encodeURIComponent(currencyCode)}`
      : `/tickets/${ticketId}/invoice`;
    try {
      const result = await runAction<AssembleInvoiceResponse>({
        request: () => fetchWithAuth(path, { method: 'POST', body: JSON.stringify({ draftsSeen }) }),
        errorFallback: t('ticketWorkbench.invoice.createFailed'),
        // Once the ticket has left the screen, the message below says it, with the way to the draft.
        successMessage: () => (shown.current ? t('ticketWorkbench.invoice.created') : ''),
        // Asked about below; once the ticket has left the screen a message has to say it.
        suppressErrorToast: (_status, code) => code === WORK_ON_DRAFT && shown.current,
        friendly: (code) => (code === WORK_ON_DRAFT ? t('billing:workOnDraft.notMade') : undefined),
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true })
      });
      setOnDraft(null);
      setInvoicesMade((n) => n + 1);
      const newId = result?.data?.invoice?.id;
      const leftOut = result?.data?.leftOut;
      const blocked = result?.data?.blockedByCurrency ?? [];
      const missing = result?.data?.missingRate ?? [];
      // Entries inside a block-hours window are held until the block period closes (#4547).
      const held = result?.data?.heldForHourBlock;
      if (held && held.count > 0) {
        showToast({ type: 'warning', message: text(t('ticketWorkbench.invoice.heldForHourBlock', { count: held.count, hours: hoursText(held.hours) })) });
      }
      const complete = blocked.length === 0 && missing.length === 0 && countLeftOut(leftOut) === 0;
      if (!shown.current) {
        showToast({
          type: complete ? 'success' : 'warning',
          message: text(complete ? t('ticketWorkbench.invoice.created') : t('ticketWorkbench.invoice.partialLeftOut')),
          ...(newId ? { action: { label: t('ticketWorkbench.invoice.openDraft'), onClick: () => void navigateTo(`/billing/invoices/${newId}`) } } : {}),
        });
        return;
      }
      if (complete) {
        if (newId) void navigateTo(`/billing/invoices/${newId}`);
        return;
      }
      // Partial success (review #3): the draft exists, but rows in another
      // currency and/or without a rate were left out. Navigating now would hide
      // that — stay here, show the same recovery controls as the all-blocked
      // path, and link to the draft instead.
      setInvoiceBlocked(blocked);
      setInvoiceMissingRate(missing);
      setInvoiceLeftOut(leftOut);
      setPartialInvoiceId(newId ?? null);
    } catch (err) {
      const drafts = workOnDraftsOf(err);
      const leftOut = leftOutOf(err);
      const answered = !drafts && err instanceof ActionError
        && (leftOut || ['ALL_BLOCKED_BY_CURRENCY', 'ALL_MISSING_RATE', 'NOTHING_TO_INVOICE'].includes(err.code ?? ''));
      setOnDraft(drafts && { drafts, currencyCode });
      if (drafts) setInvoicesMade((n) => n + 1); // the list on screen may not know them yet
      if (!answered) {
        setInvoiceBlocked(before.blocked);
        setInvoiceMissingRate(before.missing);
        setInvoiceLeftOut(before.leftOut);
        setPartialInvoiceId(before.draftId);
        setDismissed(before.dismissed);
      }
      if (drafts) return;
      if (!(err instanceof ActionError)) throw err;
      if (!answered) return;
      setInvoiceLeftOut(leftOut);
      // Already toasted by runAction; offer the per-currency shortcuts and
      // list the rate-less entries. ALL_BLOCKED_BY_CURRENCY details also carry
      // missingRate; ALL_MISSING_RATE carries only missingRate.
      if (err.code === 'ALL_BLOCKED_BY_CURRENCY' || err.code === 'ALL_MISSING_RATE') {
        const details = (err.body as { details?: { blockedByCurrency?: BlockedCurrencyGroup[]; missingRate?: MissingRateEntry[] } } | undefined)?.details;
        setInvoiceBlocked(details?.blockedByCurrency ?? []);
        setInvoiceMissingRate(details?.missingRate ?? []);
      }
      if (err.code === 'NOTHING_TO_INVOICE') {
        // runAction already toasted the server's message; add WHY when the work is merely held for a block.
        const held = (err.body as { details?: { heldForHourBlock?: { count: number; hours: number } } } | undefined)?.details?.heldForHourBlock;
        if (held && held.count > 0) {
          showToast({ type: 'warning', message: text(t('ticketWorkbench.invoice.heldForHourBlock', { count: held.count, hours: hoursText(held.hours) })) });
        }
      }
    } finally {
      setCreatingInvoice(false);
    }
  }, [ticketId, creatingInvoice, unavailable, invoiceBlocked, invoiceMissingRate, invoiceLeftOut, partialInvoiceId, dismissed, messageText, runAction, t]);

  const blockedOpen = !dismissed && !onDraft && (invoiceBlocked.length > 0 || invoiceMissingRate.length > 0 || countLeftOut(invoiceLeftOut) > 0);

  return (
    <>
      <TicketInvoiceLinks ticketId={ticketId} readAgain={invoicesMade} />
      <button
        type="button"
        onClick={() => void createInvoice()}
        // Not `disabled` while it sends, which would drop the focus that the question gives back.
        disabled={unavailable}
        aria-disabled={creatingInvoice || undefined}
        title={unavailableReason}
        className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        data-testid="ticket-workbench-create-invoice"
      >
        {creatingInvoice ? t('ticketWorkbench.invoice.creating') : t('ticketWorkbench.invoice.create')}
      </button>
      <Dialog open={blockedOpen} onClose={() => setDismissed(true)} title={t('ticketFocus.invoiceDialogTitle')} labelledBy={TITLE_ID} dismissOnBackdrop={false} maxWidth="md" className="max-h-[90vh] overflow-y-auto p-5">
        <div className="space-y-3 text-sm" data-testid="ticket-invoice-blocked" role="status">
          <h2 id={TITLE_ID} className="text-base font-semibold">{t('ticketFocus.invoiceDialogTitle')}</h2>
          {partialInvoiceId ? (
            <p>
              {t('ticketWorkbench.invoice.partialLeftOut')}{' '}
              <a href={`/billing/invoices/${partialInvoiceId}`} className="font-medium text-primary-ink underline" data-testid="ticket-invoice-open-draft">
                {t('ticketWorkbench.invoice.openDraft')}
              </a>
            </p>
          ) : invoiceBlocked.length > 0 ? (
            <p>{t('ticketWorkbench.invoice.allBlockedByCurrency')}</p>
          ) : invoiceMissingRate.length > 0 ? (
            <p>{t('ticketWorkbench.invoice.allMissingRate')}</p>
          ) : (
            <p>{t('billing:leftOutWork.nothingMade')}</p>
          )}
          {invoiceBlocked.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {invoiceBlocked.map((g) => (
                <button
                  key={g.currencyCode}
                  type="button"
                  disabled={creatingInvoice || unavailable}
                  title={unavailableReason}
                  onClick={() => void createInvoice(g.currencyCode)}
                  data-testid={`ticket-assemble-in-${g.currencyCode}`}
                  className="rounded-md border bg-background px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                >
                  {t('ticketWorkbench.invoice.assembleIn', { code: g.currencyCode, count: g.count, amount: formatMoney(g.amount, g.currencyCode) })}
                </button>
              ))}
            </div>
          )}
          {invoiceMissingRate.length > 0 && (
            <div className="space-y-2">
              {partialInvoiceId
                ? <p>{t('ticketWorkbench.invoice.missingRateDraftExists')}</p>
                : <p className="font-medium">{t('ticketWorkbench.invoice.missingRateHeading')}</p>}
              <MissingRateList entries={invoiceMissingRate} testIdPrefix="ticket-invoice" />
            </div>
          )}
          {invoiceLeftOut && <LeftOutWorkList work={invoiceLeftOut} testIdPrefix="ticket-invoice" onTicketId={ticketId} />}
          <div className="flex justify-end">
            <button type="button" onClick={() => setDismissed(true)} className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted" data-testid="ticket-invoice-blocked-close">
              {t('common:actions.close')}
            </button>
          </div>
        </div>
      </Dialog>
      <WorkOnDraftQuestion
        onDrafts={onDraft?.drafts ?? null}
        busy={creatingInvoice}
        onClose={() => setOnDraft(null)}
        onMakeAnother={() => { if (onDraft) void createInvoice(onDraft.currencyCode, onDraft.drafts.seen); }}
      />
    </>
  );
}
