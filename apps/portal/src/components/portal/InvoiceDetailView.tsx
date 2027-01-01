import { InvoicePaymentPanel } from './autopay/InvoicePaymentPanel';
import { runAction } from '@/lib/runAction';
import { invoiceAutopayInput } from '@/lib/api';
import { withBase } from '@/lib/basePath';
import { replaceLocation } from '@/lib/replaceLocation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, AlertCircle, Download } from 'lucide-react';
import { type BrandingConfig, type CustomerDocumentBranding, type InvoiceDetail, type InvoiceStatus, buildPortalApiUrl, portalApi } from '@/lib/api';
import { computeChargeNow } from '@/lib/invoiceDeposit';
import { InvoiceDocumentView } from '@breeze/document-ui';
import { portalHostComponents } from './documentHostComponents';
import { invoiceModelFor } from '@/lib/invoiceDocument';
import { useDocumentAccent } from '@/lib/useDocumentAccent';
import { INVOICE_GRID, RAIL } from './autopay/InvoicePaymentPanel';
import { BTN_PRIMARY, BTN_SECONDARY, Notice } from './ui';
import { cn } from '@/lib/utils';

// Invoice statuses that can be paid online (mirrors the API's PAYABLE set).
const PAYABLE_STATUSES: ReadonlySet<InvoiceStatus> = new Set(['sent', 'partially_paid', 'overdue']);

interface InvoiceDetailViewProps {
  detail?: InvoiceDetail | null;
  /** Test seam mirroring PublicInvoiceView's `initial`; takes precedence over `detail`. */
  initial?: InvoiceDetail | null;
  error?: string | null;
  /** HTTP status of the failed load: 404 reads as \"not found\"; anything else is an outage. */
  statusCode?: number;
  /** The address says the customer comes from the payment page (?paid=1). The page knows
   *  before this component may read the address, so Pay isn't in the first render either. */
  returned?: boolean;
}

/** The three fields the document shell actually needs, normalised from either
 *  branding source below. */
interface DocBranding {
  partnerName: string | null;
  logoUrl: string | null;
  primaryColor: string | null;
}

/** Per-line tax amount for the Tax column: taxable lines get lineTotal × rate
 *  rounded to cents; non-taxable lines / a non-positive rate return null (shown
 *  as '—'). The header Tax stays invoice.taxTotal (authoritative). */

export function InvoiceDetailView({ detail: detailProp = null, initial, error, statusCode, returned = false }: InvoiceDetailViewProps) {
  const detail = initial ?? detailProp;
  // Partner branding for the document shell. Invoices used to render unbranded
  // while proposals rendered branded, because only the quote payloads carried
  // `branding`; GET /portal/invoices/:id now returns the same shape, so the
  // common path needs no client fetch at all.
  //
  // The fetch below is the fallback for an API that predates that field. It
  // reads GET /portal/branding, which is authenticated and org-scoped; it 404s
  // only when the org has never saved portal settings, in which case defaults
  // apply — fine as a fallback, not as the source.
  const payloadBranding = detail?.branding;
  const [fetchedBranding, setFetchedBranding] = useState<BrandingConfig | null>(null);
  const branding: DocBranding | null = payloadBranding
    ? {
        partnerName: payloadBranding.partnerName ?? null,
        logoUrl: payloadBranding.logoUrl,
        primaryColor: payloadBranding.primaryColor,
      }
    : fetchedBranding
      ? {
          partnerName: fetchedBranding.name ?? null,
          logoUrl: fetchedBranding.logoUrl ?? null,
          primaryColor: fetchedBranding.primaryColor ?? null,
        }
      : null;
  // Document branding: the payload's (current API), else the portal branding fetch (an API that
  // predates the field), else defaults. Theme and page size are the invoice's frozen presentation (D14).
  const fallbackBranding: CustomerDocumentBranding | null = fetchedBranding
    ? {
        partnerName: fetchedBranding.name ?? null,
        logoUrl: fetchedBranding.logoUrl ?? null,
        primaryColor: fetchedBranding.primaryColor ?? null,
        theme: 'classic',
        pageSize: 'letter',
      }
    : null;
  const model = useMemo(() => (detail ? invoiceModelFor(detail, fallbackBranding) : null),
    [detail, fetchedBranding]);
  const paperRef = useRef<HTMLDivElement>(null);
  useDocumentAccent(paperRef, branding?.primaryColor);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);
  const [payTerminal, setPayTerminal] = useState(false);
  // Verify-on-return settle state. 'idle' until we detect the post-Checkout return.
  const [settleState, setSettleState] = useState<'idle' | 'settling' | 'pending' | 'failed'>(returned ? 'settling' : 'idle');
  const [checking, setChecking] = useState(false);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);
  /** Which question to the server is the current one; leaving the page retires it. */
  const settleRun = useRef(0);

  useEffect(() => {
    if (payloadBranding) return;
    let cancelled = false;
    void portalApi.getBranding().then((res) => {
      if (!cancelled) setFetchedBranding(res.data ?? null);
    });
    return () => { cancelled = true; };
  }, [payloadBranding]);

  // Instant settle on return from Stripe Checkout. success_url lands the customer back
  // here as ?paid=1&session_id=cs_… — POST that session to the settle route so the
  // status flips to Paid immediately (the API-key model has no inbound webhook; the
  // reconcile sweep is the eventual backstop). Idempotent, so a stray re-run is safe.
  useEffect(() => {
    if (!detail) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('paid') !== '1') return;
    if (!params.get('session_id')) {
      // Came back from Checkout without a session id: we can't confirm, but
      // the customer just paid and must not see a silent "Sent".
      console.error('[portal] checkout return without session_id', { invoiceId: detail.invoice.id });
      setSettleState('pending');
      return;
    }
    setSettleState('settling');
    void confirmPayment(detail, false);
    return () => { settleRun.current += 1; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail]);
  useEffect(() => () => { settleRun.current += 1; }, []);

  /** Ask the server whether the payment arrived; if so, open the invoice without the return
   *  flags. The invoice itself is read too: on Check again (`recheck`), because the background
   *  sweep may have booked the payment and a return without a session id has nothing else;
   *  and after "settled", which the server also says of a charge it could not book. Opening
   *  such an invoice would offer Pay for money already taken. */
  async function confirmPayment(current: InvoiceDetail, recheck: boolean) {
    const run = ++settleRun.current;
    const { id, amountPaid } = current.invoice;
    const sessionId = new URLSearchParams(window.location.search).get('session_id');
    setChecking(recheck);
    let settled = false;
    let failed = false;
    if (sessionId) {
      const result = await runAction<{ settled: boolean; invoiceId?: string }>({
        request: () => portalApi.settleInvoice(id, sessionId),
        onOutcome: (_message, isError) => { failed = isError; },
        successMessage: 'Payment checked.', errorFallback: 'Could not confirm payment.',
      });
      settled = result?.settled === true;
    }
    if (recheck || settled) {
      const latest = (await portalApi.getInvoice(id).catch(() => null))?.data?.invoice;
      const open = !!latest && PAYABLE_STATUSES.has(latest.status);
      const nothingBooked = open && Number(latest.amountPaid) === 0;
      const booked = !!latest && (!open || Number(latest.amountPaid) > Number(amountPaid));
      settled = booked || (settled && !nothingBooked);
      failed = failed || !latest;
    }
    if (run !== settleRun.current) return;
    if (settled) { replaceLocation(withBase(`/invoices/${id}`)); return; }
    setSettleState(failed ? 'failed' : 'pending');
    setChecking(false);
    if (recheck) setCheckedAt(new Date());
  }

  if (error || !detail) {
    return (
      <div className="border-y border-border/70 py-14 text-center">
        <AlertCircle className="mx-auto h-10 w-10 text-destructive-on-tint" strokeWidth={1.5} />
        <h3 className="mt-4 font-display text-lg font-semibold text-foreground">
          {statusCode === 404 || !error ? 'Invoice not found' : "We couldn't load this invoice"}
        </h3>
        <p className="mt-1 text-sm text-muted-foreground">
          {statusCode === 404 || !error
            ? "We couldn't find that invoice — it may have been reissued. Your invoice list is up to date."
            : 'Something went wrong on our side. Try again in a moment; nothing about your account has changed.'}
        </p>
        <a href={withBase("/invoices")} className="mt-4 inline-flex items-center gap-2 text-sm font-medium text-primary-on-tint underline-offset-4 hover:underline">
          <ArrowLeft className="h-4 w-4" />
          Back to invoices
        </a>
      </div>
    );
  }

  const { invoice } = detail;
  const currency = invoice.currencyCode;
  // Back from the payment page and not confirmed: the payment may well have gone through, so
  // Pay is not offered. The address without the return flags offers it again.
  const confirming = settleState !== 'idle' && PAYABLE_STATUSES.has(invoice.status);
  const canPay = !confirming && PAYABLE_STATUSES.has(invoice.status) && Number(invoice.balance) > 0
    && detail.onlinePaymentAvailable !== false; // #7509
  // Deposit-aware charge amount — matches what the server's pay route charges (Task 8),
  // so the button label and the deposit strip never diverge from the actual charge.
  const chargeNow = computeChargeNow({
    depositDue: invoice.depositDue ?? null,
    amountPaid: invoice.amountPaid,
    balance: invoice.balance,
  }, invoice.currencyCode);
  // #7824: the server reservation. Once the customer releases a payment waiting on
  // their bank, the panel clears it locally and the Pay button is the way to pay.
  const collectionInProgress = detail.collectionInProgress ?? null;

  const payInvoice = async (saveForAutopay: boolean) => {
    if (paying) return; setPaying(true); setPayError(null);
    const result = await runAction({
      request: async () => {
        const response = await portalApi.payInvoice(invoice.id, {}, invoiceAutopayInput(saveForAutopay, detail.autopay));
        setPayTerminal(response.statusCode === 409); return response;
      },
      onOutcome: (message, error) => { if (error) setPayError(message); },
      successMessage: 'Opening secure checkout…', errorFallback: 'Could not start payment. Please try again.',
      validate: value => typeof value.url === 'string' && value.url.startsWith('https://checkout.stripe.com/'),
    });
    if (result && typeof result.url === 'string') window.location.href = result.url; else setPaying(false);
  };

  const downloadPdf = async () => {
    if (downloading) return;
    setDownloading(true);
    setDownloadError(null);
    try {
      const res = await fetch(buildPortalApiUrl(`/portal/invoices/${invoice.id}/pdf`), {
        method: 'GET',
        credentials: 'include',
      });
      if (!res.ok) {
        console.error('[portal] invoice pdf download failed', { invoiceId: invoice.id, status: res.status });
        setDownloadError(res.status === 401 ? 'Your session has expired. Sign in again to download.' : 'Could not download the invoice PDF. Try again in a moment.');
        return;
      }
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${invoice.invoiceNumber ?? `invoice-${invoice.id}`}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
    } catch (err) {
      console.error('[portal] invoice pdf download threw', { invoiceId: invoice.id, err });
      setDownloadError('Could not download the invoice PDF. Try again in a moment.');
    } finally {
      setDownloading(false);
    }
  };

  // aria-disabled, not disabled: the button keeps the keyboard focus while it checks.
  const checkButton = (
    <button type="button" className={cn(BTN_SECONDARY, 'aria-disabled:opacity-50')} aria-disabled={checking}
      data-testid="invoice-check-again" onClick={() => { if (!checking) void confirmPayment(detail, true); }}>
      {checking ? 'Checking…' : 'Check again'}
    </button>
  );
  const checkResult = checkedAt && (
    <div className="space-y-1.5" data-testid="invoice-check-result">
      <p>{`Last checked at ${checkedAt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}${settleState === 'failed' ? '.' : ': not confirmed yet.'}`}</p>
      <p>If you didn&apos;t finish paying, open this invoice again from your invoice list and pay it there.</p>
      <p>{`If you did and it stays like this, contact ${branding?.partnerName ?? 'your IT team'}.`}</p>
    </div>
  );

  const notices = (
    <>
      {/* One notice for every answer, so the button (and the keyboard focus on it) stays. */}
      {confirming && (
        <Notice tone={settleState === 'failed' ? 'destructive' : 'primary'}
          title={settleState === 'settling' ? 'Confirming your payment…'
            : settleState === 'failed' ? "We couldn't confirm your payment just now." : "Thanks! We're still confirming your payment."}
          data-testid={settleState === 'settling' ? 'invoice-settle-confirming' : `invoice-settle-${settleState}`}
          action={settleState === 'settling' ? undefined : checkButton}>
          {settleState !== 'settling' && (
            <>
              <p>
                {settleState === 'failed'
                  ? `If your card was charged, it will be applied shortly, and ${branding?.partnerName ?? 'your IT team'} can confirm it for you. You can't pay again until we know, so that you don't pay twice.`
                  : "This usually takes a minute or two. You can't pay again while we confirm it, so that you don't pay twice."}
              </p>
              {checkResult}
            </>
          )}
        </Notice>
      )}
      {invoice.status === 'paid' && !detail.autopayStatus && <Notice tone="success" title="Paid. Thank you." />}
      {invoice.status === 'refunded' && <Notice tone="neutral" title="Refunded. This invoice was refunded in full." data-testid="invoice-refunded-notice" />}
      {payError && (
        <Notice tone="destructive" title={payError} data-testid="invoice-pay-error">
          {/* A terminal 409 leaves a dead button; the customer still has a bill.
              Name the next step so the page does not end on a refusal. */}
          {payTerminal && (
            <p data-testid="invoice-pay-next-step">
              {branding?.partnerName
                ? `Ask ${branding.partnerName} how to pay this invoice. They can take payment another way.`
                : 'Ask your IT team how to pay this invoice. They can take payment another way.'}
            </p>
          )}
        </Notice>
      )}
      {downloadError && <Notice tone="destructive" title={downloadError} />}
    </>
  );

  return (
    <div className="space-y-5">
      <a href={withBase("/invoices")} className="inline-flex items-center gap-2 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground">
        <ArrowLeft className="h-4 w-4" />
        Back to invoices
      </a>
      <div className={cn('grid gap-5', INVOICE_GRID)}>
      {/* The panel comes first on phones; at lg it sits beside the invoice (D-4). */}
      <div className={RAIL}>
        <InvoicePaymentPanel portal
          currency={currency} balance={invoice.balance} dueDate={invoice.dueDate} status={invoice.status}
          canPay={canPay} onlinePaymentUnavailable={!confirming && detail.onlinePaymentAvailable === false && PAYABLE_STATUSES.has(invoice.status)}
          // Not "please pay it below" while the payment that was just made is being confirmed.
          charge={chargeNow} autopayStatus={confirming ? null : detail.autopayStatus ?? null} autopayEnrolled={detail.autopayEnrolled === true}
          saveOffer={detail.autopay} bankTarget={{ invoiceId: invoice.id }} bankOffer={detail.bankAutopay}
          collectionInProgress={collectionInProgress} partnerName={branding?.partnerName}
          paying={paying} onPay={save => void payInvoice(save)} payTestId="invoice-pay-button" processingTestId="invoice-collection-processing"
          release={() => portalApi.releaseAutopayConfirmation(invoice.id)} notices={notices}
          download={(
            <button type="button" onClick={() => void downloadPdf()} disabled={downloading} className={cn(canPay || confirming ? BTN_SECONDARY : BTN_PRIMARY, 'w-full')}>
              <Download className="h-4 w-4" aria-hidden="true" />
              {downloading ? 'Preparing…' : 'Download PDF'}
            </button>
          )}
        />
      </div>
      <div className="min-w-0 lg:col-start-1 lg:row-start-1">
      <div ref={paperRef} data-testid="invoice-document">
        {model && <InvoiceDocumentView model={model} components={portalHostComponents} />}
      </div>
      </div>
      </div>
    </div>
  );
}

export default InvoiceDetailView;
