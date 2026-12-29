import { InvoicePaymentPanel } from './autopay/InvoicePaymentPanel';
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
 * from the checkout-return page (InvoiceReturn) after settle.
 */

interface PublicInvoiceViewProps {
  token: string;
  /** Test seam — production always fetches client-side (see [token].astro:
   *  SSR fetches would share one rate-limit slot for every customer). */
  initial?: PublicInvoiceDetail | null;
  error?: string | null;
}




export function PublicInvoiceView({ token, initial = null, error }: PublicInvoiceViewProps) {
  const [detail, setDetail] = useState<PublicInvoiceDetail | null>(initial);
  const [loadError, setLoadError] = useState<string | null>(error ?? null);
  const [loading, setLoading] = useState(initial == null && !error);
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  // D17: this page learns the partner accent after the client fetch, so the colour is set on
  // the host wrapper through CSSOM (the layout's nonced <style> cannot know it).
  const paperRef = useRef<HTMLDivElement>(null);
  useDocumentAccent(paperRef, detail?.branding.primaryColor);
  const model = useMemo(
    () => (detail && detail.invoice.status !== 'void' ? invoiceModelFor(detail) : null),
    [detail],
  );

  // Client-side fetch (see [token].astro). A 401 gets ONE generic message —
  // never a login redirect for an anonymous customer.
  useEffect(() => {
    if (detail || loadError) return;
    let cancelled = false;
    void portalApi.getPublicInvoice(token, { redirectOnUnauthorized: false })
      .then((res) => {
        if (cancelled) return;
        if (res.data?.data) setDetail(res.data.data);
        else setLoadError(res.statusCode === 401 ? '' : (res.error || ''));
        setLoading(false);
      })
      .catch(() => { if (!cancelled) { setLoadError(''); setLoading(false); } });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  if (loading) {
    return (
      <div data-testid="public-invoice-loading" className="mx-auto max-w-lg p-8 text-center text-sm text-muted-foreground">
        Loading invoice…
      </div>
    );
  }
  if (loadError != null || !detail) {
    return (
      <div data-testid="public-invoice-error" className="mx-auto max-w-lg p-8 text-center">
        <p className="text-sm text-destructive">
          {loadError || 'This invoice link is invalid or has expired. Please contact the sender for a new one.'}
        </p>
      </div>
    );
  }

  const { invoice, lines, chargeNow, payable, branding } = detail;
  const collectionInProgress = detail.collectionInProgress ?? null; // #7824
  const releaseConfirmation = async () => {
    const response = await portalApi.releasePublicAutopayConfirmation(token);
    return { ...response, data: response.data?.data };
  };
  // After a released 3DS payment: re-read the invoice. False (not a throw) when that
  // fails, so the panel keeps the released state and says to refresh (PR #7983 review).
  const reloadAfterRelease = async (): Promise<boolean> => {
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
  const canPay = payable && !isRefunded && chargeNow != null && !justPaid && !paymentPending;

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

  const notices = (
    <>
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
      {justPaid && !isPaid && !isRefunded && (
        <Notice tone="success" title="Payment received. Thank you!" data-testid="public-invoice-paid-banner">
          <p>It may take a moment to show on the invoice.</p>
        </Notice>
      )}
      {paymentPending && !isPaid && !isRefunded && (
        <Notice tone="primary" title="Thanks! We're still confirming your payment." data-testid="public-invoice-pending-banner">
          <p>This can take a moment. Refresh shortly to see it applied.</p>
        </Notice>
      )}
      {payError && <Notice tone="destructive" title={payError} data-testid="public-invoice-pay-error" />}
      {downloadError && <Notice tone="destructive" title={downloadError} />}
    </>
  );

  return (
    <div className={cn('mx-auto grid w-full max-w-5xl gap-5 p-0 sm:p-4 xl:max-w-6xl', INVOICE_GRID)}>
      {/* The panel comes first on phones (the amount and the way to pay); at lg it sits
          beside the invoice, which stays the document (D-4). */}
      <div className={RAIL}>
        <InvoicePaymentPanel
          currency={currency} balance={invoice.balance ?? '0'} dueDate={invoice.dueDate ?? null} status={invoice.status}
          paidAt={invoice.paidAt ?? null} canPay={canPay} onlinePaymentUnavailable={!payable && !isPaid && !isRefunded}
          charge={chargeNow ?? { amount: invoice.balance ?? '0', isDeposit: false }}
          autopayStatus={detail.autopayStatus ?? null} autopayEnrolled={detail.autopayEnrolled === true}
          saveOffer={detail.autopay} bankTarget={{ invoiceId: invoice.id, publicToken: token }} bankOffer={detail.bankAutopay}
          collectionInProgress={collectionInProgress} partnerName={branding.partnerName}
          paying={paying} onPay={save => void pay(save)} payTestId="public-invoice-pay" processingTestId="public-invoice-collection-processing"
          release={releaseConfirmation} reload={reloadAfterRelease} notices={notices}
          releasedOnArrival={typeof window !== 'undefined' && window.location.hash === '#autopay-released'}
          download={(
            <button type="button" onClick={() => void downloadPdf()} disabled={downloading} data-testid="public-invoice-download"
              className={cn(canPay ? BTN_SECONDARY : BTN_PRIMARY, 'w-full')}>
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
