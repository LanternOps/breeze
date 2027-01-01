import { InvoicePaymentPanel } from './autopay/InvoicePaymentPanel';
import { StatePanel } from './autopay/StatePanel';
import { Notice } from './ui';
import { runAction } from '@/lib/runAction';
import { invoiceAutopayInput } from '@/lib/api';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import { withBase } from '@/lib/basePath';
import { portalApi, buildPortalApiUrl, type PublicInvoiceDetail } from '@/lib/api';
import { InvoiceDocumentView } from '@breeze/document-ui';
import { DocumentPaper, DocumentHeader } from '@breeze/document-ui';
import { portalHostComponents } from './documentHostComponents';
import { invoiceModelFor } from '@/lib/invoiceDocument';
import { useDocumentAccent } from '@/lib/useDocumentAccent';
import { INVOICE_GRID, RAIL } from './autopay/InvoicePaymentPanel';
import { longDate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { BTN_PRIMARY, BTN_SECONDARY } from './ui';

/**
 * The public (token-gated) invoice page — the customer's durable no-login
 * view-and-pay view, mirroring PublicQuoteView's composition and reusing the
 * authenticated InvoiceDetailView's table/totals rhythm. The MSP is the brand;
 * the platform stays anonymous (matching the email envelope).
 *
 * States (spec §4): payable (deposit-aware Pay CTA) · paid (calm confirmation)
 * · overdue (amber banner, still payable) · void (no amounts, contact line) ·
 * online-payment-unavailable (view + PDF only). ?paid=1 / ?pending=1 arrive
 * from the checkout-return page (InvoiceReturn) after settle; this page adds
 * &before=<amount paid on arrival> so a reload can tell the payment has shown up.
 */

interface PublicInvoiceViewProps {
  token: string;
  /** Test seam — production always fetches client-side (see [token].astro:
   *  SSR fetches would share one rate-limit slot for every customer). */
  initial?: PublicInvoiceDetail | null;
}

/** The card every "no invoice to show" state sits on (the sheet of AutopayShell). */
const PANEL = 'mx-auto w-full max-w-xl rounded-xl border border-border bg-card p-5 sm:p-8';
const CLOSED = new Set(['paid', 'refunded', 'void']);
const cents = (value: string | null | undefined) => Math.round(Number(value ?? 0) * 100);

/** dead: a link the API doesn't know or no longer honours (it answers both the same).
 *  gone: the invoice was taken away. retry: a failure that may pass, never called expired. */
type LoadFailure = 'dead' | 'gone' | 'retry';
function loadFailure(statusCode: number | undefined): LoadFailure {
  if (statusCode === 400 || statusCode === 401) return 'dead';
  return statusCode === 404 || statusCode === 410 ? 'gone' : 'retry';
}

/** The rest of a part-paid invoice needs nothing from the customer: an automatic payment is
 *  planned or under way. Every other state asks for a payment or a confirmation. */
function restPaidAutomatically({ autopayStatus: s, collectionInProgress }: PublicInvoiceDetail): boolean {
  if (collectionInProgress) return !collectionInProgress.actionRequired;
  if (s?.state === 'delayed') return s.reason === 'pending_verification';
  return s != null && ['scheduled', 'awaiting_notice', 'retry_scheduled', 'processing', 'unapplied'].includes(s.state);
}

export function PublicInvoiceView({ token, initial = null }: PublicInvoiceViewProps) {
  const [detail, setDetail] = useState<PublicInvoiceDetail | null>(initial);
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [loading, setLoading] = useState(initial == null);
  const [attempt, setAttempt] = useState(0);
  // Check again, after a return from the payment page that isn't confirmed yet.
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState<{ at: Date; failed: boolean } | null>(null);
  const [paidBefore, setPaidBefore] = useState<string | null>(() => {
    const before = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('before') : null;
    return before && /^\d+(\.\d+)?$/.test(before) ? before : null;
  });
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  // D17: this page learns the partner accent after the client fetch, so the colour is set on
  // the host wrapper through CSSOM (the layout's nonced <style> cannot know it).
  const paperRef = useRef<HTMLDivElement>(null);
  const noticesRef = useRef<HTMLDivElement>(null);
  useDocumentAccent(paperRef, detail?.branding.primaryColor);
  const model = useMemo(
    () => (detail && detail.invoice.status !== 'void' ? invoiceModelFor(detail) : null),
    [detail],
  );

  // Client-side fetch (see [token].astro). A 401 gets ONE generic message —
  // never a login redirect for an anonymous customer.
  useEffect(() => {
    if (detail) return;
    let cancelled = false;
    void portalApi.getPublicInvoice(token, { redirectOnUnauthorized: false })
      .then((res) => {
        if (cancelled) return;
        if (res.data?.data) setDetail(res.data.data);
        else setFailure(loadFailure(res.statusCode));
        setLoading(false);
      })
      .catch(() => { if (!cancelled) { setFailure('retry'); setLoading(false); } });
    return () => { cancelled = true; };
  }, [token, attempt]);

  // Remember what was paid when the client came back, in the address of this one return:
  // only an amount that grew since then shows that this payment arrived (a deposit leaves
  // the invoice open), and a reload must still know it.
  const paidNow = detail?.invoice.amountPaid;
  useEffect(() => {
    if (paidNow == null || paidBefore != null) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get('paid') !== '1' && url.searchParams.get('pending') !== '1') return;
    url.searchParams.set('before', paidNow);
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
    setPaidBefore(paidNow);
  }, [paidNow, paidBefore]);

  if (loading) {
    return (
      <div data-testid="public-invoice-loading" role="status" className="mx-auto max-w-lg p-8 text-center text-sm text-muted-foreground">
        Loading invoice…
      </div>
    );
  }
  if (!detail) {
    const tryAgain = () => { setFailure(null); setLoading(true); setAttempt((n) => n + 1); };
    return (
      <div className={PANEL}>
        {failure === 'retry' ? (
          <StatePanel title="We couldn't open this invoice" testId="public-invoice-error"
            primary={{ label: 'Try again', onClick: tryAgain, testId: 'public-invoice-retry' }}>
            <p>Something went wrong on our side or with the connection. Nothing about your invoice has changed.</p>
            <p>Try again in a moment. If it keeps happening, let the company that sent it know.</p>
          </StatePanel>
        ) : failure === 'gone' ? (
          <StatePanel title="This invoice is no longer available" testId="public-invoice-error">
            <p>Ask the company that sent it if you have questions about this invoice.</p>
          </StatePanel>
        ) : (
          <StatePanel title="This invoice link doesn't work" testId="public-invoice-error">
            <p>It may have expired, or part of the address may be missing. Check that you opened the whole link from your email.</p>
            <p>If it still doesn&apos;t work, ask the company that sent it for a new one.</p>
          </StatePanel>
        )}
      </div>
    );
  }

  const { invoice, lines, chargeNow, payable, branding } = detail;
  const collectionInProgress = detail.collectionInProgress ?? null; // #7824
  const releaseConfirmation = async () => {
    const response = await portalApi.releasePublicAutopayConfirmation(token);
    return { ...response, data: response.data?.data };
  };
  // Re-read the invoice, after a released 3DS payment or on Check again. False (not a
  // throw) when that fails, so the page keeps its state and says so (PR #7983 review).
  const reloadInvoice = async (): Promise<boolean> => {
    try {
      const res = await portalApi.getPublicInvoice(token, { redirectOnUnauthorized: false });
      if (!res.data?.data) return false;
      setDetail(res.data.data);
      return true;
    } catch { return false; }
  };
  const returnFlag = typeof window !== 'undefined'
    ? new URLSearchParams(window.location.search)
    : new URLSearchParams();
  const justPaid = returnFlag.get('paid') === '1';
  const paymentPending = returnFlag.get('pending') === '1';

  // ---- Void: the calm no-amounts state -------------------------------------
  if (invoice.status === 'void') {
    return (
      <div className="mx-auto w-full max-w-3xl space-y-5 p-2 sm:p-4">
        <DocumentPaper theme={branding.theme} testId="public-invoice-void">
          <DocumentHeader
            header={{
              eyebrow: 'Invoice',
              number: invoice.invoiceNumber ?? 'Invoice',
              subtitle: null,
              status: { label: 'No longer due', tone: 'neutral' },
              dates: [],
              billTo: null,
            }}
            branding={{
              logo: branding.logoUrl ? { kind: 'url', url: branding.logoUrl } : null,
              logoAlt: branding.partnerName ?? '',
              wordmark: branding.partnerName ?? null,
              theme: branding.theme,
              pageSize: branding.pageSize,
              seller: null,
            }}
            components={portalHostComponents}
          />
          <div className="space-y-2 text-sm text-muted-foreground">
            <p>This invoice is no longer due.</p>
            {invoice.replaced && <p>An updated invoice has been issued — please use the link in its email.</p>}
            {branding.contactEmail && (
              <p>
                Questions? Contact{' '}
                <a href={`mailto:${branding.contactEmail}`} className="text-primary hover:underline">{branding.contactEmail}</a>.
              </p>
            )}
          </div>
        </DocumentPaper>
      </div>
    );
  }

  const currency = invoice.currencyCode ?? 'USD';
  const isPaid = invoice.status === 'paid';
  const isRefunded = invoice.status === 'refunded';
  // Back from the payment page: Pay stays away until the invoice shows that payment.
  const returned = (justPaid || paymentPending) && !CLOSED.has(invoice.status);
  const arrived = returned && paidBefore != null && cents(invoice.amountPaid) > cents(paidBefore);
  const confirming = returned && !arrived;
  const canPay = payable && !isRefunded && chargeNow != null && !confirming;
  // A deposit is booked before this page opens with paid=1: what is left may be paid automatically.
  const partBooked = justPaid && confirming && cents(invoice.amountPaid) > 0;
  const restIsAutomatic = partBooked && restPaidAutomatically(detail);
  const checkAgain = async () => {
    if (checking) return;
    setChecking(true);
    const ok = await reloadInvoice();
    setChecked({ at: new Date(), failed: !ok });
    setChecking(false);
    // The payment arrived: the button is gone, so the focus moves to the notice in its place.
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) noticesRef.current?.focus({ preventScroll: true });
    });
  };

  const pay = async (saveForAutopay: boolean) => {
    if (paying) return; setPaying(true); setPayError(null);
    const result = await runAction({
      request: () => portalApi.payPublicInvoice(token, invoiceAutopayInput(saveForAutopay, detail.autopay)),
      onOutcome: (message, error) => { if (error) setPayError(message); },
      successMessage: 'Opening secure checkout…', errorFallback: 'Could not start payment. Please try again.',
      validate: value => typeof value.data?.url === 'string' && value.data.url.startsWith('https://checkout.stripe.com/'),
    });
    if (result && typeof result.data.url === 'string') window.location.href = result.data.url; else setPaying(false);
  };

  const downloadPdf = async () => {
    if (downloading) return;
    setDownloading(true);
    setDownloadError(null);
    try {
      const res = await fetch(buildPortalApiUrl(`/invoices/public/${encodeURIComponent(token)}/pdf`));
      if (!res.ok) { setDownloadError('Could not download the invoice PDF.'); return; }
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${invoice.invoiceNumber ?? 'invoice'}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
    } catch {
      setDownloadError('Could not download the invoice PDF.');
    } finally {
      setDownloading(false);
    }
  };

  // aria-disabled, not disabled: the button keeps the keyboard focus while it checks.
  const checkButton = (
    <button type="button" className={cn(BTN_SECONDARY, 'aria-disabled:opacity-50')} aria-disabled={checking}
      data-testid="public-invoice-check-again" onClick={() => void checkAgain()}>
      {checking ? 'Checking…' : 'Check again'}
    </button>
  );
  const checkedAt = checked?.at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const checkResult = checked && (
    <div className="space-y-1.5" data-testid="public-invoice-check-result">
      {checked.failed
        ? <p>{`We couldn't check just now (${checkedAt}). Please check again in a moment.`}</p>
        : <p>{`Last checked at ${checkedAt}: ${paymentPending ? 'not confirmed yet' : 'not on the invoice yet'}.`}</p>}
      <p>{`If it stays like this, contact ${branding.partnerName}.`}</p>
      {/* That address offers Pay, and a payment that was made can take a while to be booked. */}
      {paymentPending && <p>Only if you did not finish paying: open the invoice again from your email and pay it there.</p>}
    </div>
  );

  const notices = (
    <div ref={noticesRef} tabIndex={-1} className="space-y-5 outline-none empty:hidden" data-testid="public-invoice-notices">
      {isPaid && !detail.autopayStatus && (
        <Notice tone="success" title={`Paid${invoice.paidAt ? ` on ${longDate(invoice.paidAt)}` : ''}. Thank you.`} data-testid="public-invoice-paid-banner">
          <p>You can download a copy for your records.</p>
        </Notice>
      )}
      {isRefunded && (
        <Notice tone="neutral" title="This invoice was refunded." data-testid="public-invoice-refunded-banner">
          <p>Nothing is due. You can download a copy for your records.</p>
        </Notice>
      )}
      {(arrived || (justPaid && confirming)) && (
        <Notice tone="success" title="Payment received. Thank you!" data-testid="public-invoice-paid-banner"
          action={confirming && cents(invoice.amountPaid) === 0 ? checkButton : undefined}>
          <p>{arrived || restIsAutomatic ? 'It is on your invoice now.'
            : partBooked ? 'To pay the rest, open the invoice again from your email.'
            : 'It may take a moment to show on the invoice.'}</p>
          {confirming && checkResult}
        </Notice>
      )}
      {paymentPending && confirming && (
        <Notice tone="primary" title="Thanks! We're still confirming your payment." data-testid="public-invoice-pending-banner"
          action={checkButton}>
          <p>This can take up to 15 minutes. You can&apos;t pay again while we confirm it, so that you don&apos;t pay twice.</p>
          {checkResult}
        </Notice>
      )}
      {payError && <Notice tone="destructive" title={payError} data-testid="public-invoice-pay-error" />}
      {downloadError && <Notice tone="destructive" title={downloadError} />}
    </div>
  );

  return (
    <div className={cn('mx-auto grid w-full max-w-5xl gap-5 p-0 sm:p-4 xl:max-w-6xl', INVOICE_GRID)}>
      {/* The panel comes first on phones (the amount and the way to pay); at lg it sits
          beside the invoice, which stays the document (D-4). */}
      <div className={RAIL}>
        <InvoicePaymentPanel
          currency={currency} balance={invoice.balance ?? '0'} dueDate={invoice.dueDate ?? null} status={invoice.status}
          paidAt={invoice.paidAt ?? null} canPay={canPay} onlinePaymentUnavailable={!payable && !isPaid && !isRefunded && !confirming}
          charge={chargeNow ?? { amount: invoice.balance ?? '0', isDeposit: false }}
          // Not "please pay it below" on a return that offers no Pay.
          autopayStatus={confirming && !restIsAutomatic ? null : detail.autopayStatus ?? null} autopayEnrolled={detail.autopayEnrolled === true}
          saveOffer={detail.autopay} bankTarget={{ invoiceId: invoice.id, publicToken: token }} bankOffer={detail.bankAutopay}
          collectionInProgress={collectionInProgress} partnerName={branding.partnerName}
          paying={paying} onPay={save => void pay(save)} payTestId="public-invoice-pay" processingTestId="public-invoice-collection-processing"
          release={releaseConfirmation} reload={reloadInvoice} notices={notices}
          releasedOnArrival={typeof window !== 'undefined' && window.location.hash === '#autopay-released'}
          download={(
            <button type="button" onClick={() => void downloadPdf()} disabled={downloading} data-testid="public-invoice-download"
              className={cn(canPay || confirming ? BTN_SECONDARY : BTN_PRIMARY, 'w-full')}>
              <Download className="h-4 w-4" aria-hidden="true" />
              {downloading ? 'Preparing…' : 'Download PDF'}
            </button>
          )}
        />
      </div>

      <div className="min-w-0 space-y-5 lg:col-start-1 lg:row-start-1">
      <div ref={paperRef} data-testid="public-invoice-paper">
        {model && (
          <InvoiceDocumentView
            model={model}
            components={portalHostComponents}
            slots={{
              afterPaper: (
                <p className="pb-4 pt-5 text-center text-xs text-muted-foreground">
                  Have a customer portal account?{' '}
                  <a href={withBase('/login')} className="text-primary hover:underline">Sign in</a>{' '}
                  to see all your invoices.
                </p>
              ),
            }}
          />
        )}
      </div>
      </div>
    </div>
  );
}

export default PublicInvoiceView;
