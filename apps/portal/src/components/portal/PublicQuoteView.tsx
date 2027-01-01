import { computeChargeNow } from '@/lib/invoiceDeposit';
import { replaceLocation } from '@/lib/replaceLocation';
import { useMemo, useState } from 'react';
import { Download } from 'lucide-react';
import { QuoteDocumentView, quoteAgreementLinks, type DocumentHostComponents } from '@breeze/document-ui';
import { portalApi, publicApiPath, buildPortalApiUrl, type PublicQuoteAccepted, type PublicQuoteDetail, type PublicQuotePayment } from '@/lib/api';
import { cn } from '@/lib/utils';
import { money } from '@/lib/format';
import { quoteModelFor } from '@/lib/quoteDocument';
import { portalQuoteHostComponents, quoteAssetSource } from './documentHostComponents';
import { SignaturePanel } from './SignaturePanel';
import { PublicQuotePaymentStep } from './PublicQuotePaymentStep';
import { StatePanel } from './autopay/StatePanel';
import { BTN_SECONDARY, Notice } from './ui';

interface PublicQuoteViewProps {
  token: string;
  initial: PublicQuoteDetail | null;
  error?: string | null;
  /** HTTP status of the failed load. Absent when the page does not pass it (or nothing
   *  answered): `loadFailure` then goes by the API's own refusal texts. */
  statusCode?: number;
  /** Set when the API answered 410 QUOTE_SUPERSEDED: this proposal was replaced
   *  by a newer revision and its link was revoked. Carries only the partner's
   *  name — the server withholds everything else, including the successor's id. */
  superseded?: { partnerName?: string | null } | null;
  /** #3740: the quote is accepted and this link may still pay its invoice
   *  (GET /quotes/public/:token/payment). Alone (initial null) when accepting
   *  spent the link: the page then shows only the payment step, never the
   *  proposal again. */
  accepted?: PublicQuoteAccepted | null;
  /** Test seam: parity tests inject deterministic stand-ins for the asset components. */
  components?: DocumentHostComponents;
}

/** What the Download PDF failure notice says: retry advice for the per-proposal
 *  rate cap, "gone" for a link the API no longer honours (bad/expired/spent token,
 *  replaced or withdrawn proposal, archived company), else a generic failure. */
function downloadFailureMessage(status: number): string {
  if (status === 429) return 'Too many downloads. Please try again in a minute.';
  if (status === 401 || status === 404 || status === 410) return 'This proposal link is no longer available.';
  return 'Could not download the proposal PDF.';
}

/** The card every "no proposal to show" state sits on (the sheet of AutopayShell). */
const PANEL = 'mx-auto w-full max-w-xl rounded-xl border border-border bg-card p-5 sm:p-8';

// What GET /quotes/public/:token says when a link is refused for good.
const DEAD_TEXTS = ['This link is invalid or has expired', 'This proposal link is invalid or has expired.'];
const GONE_TEXTS = ['This link is no longer available', 'Quote not found'];

/** Why there is no proposal: a link the API does not know or no longer honours (it
 *  answers both the same), a proposal that was taken away, or a failure that may pass.
 *  Only the last can be tried again, and it is never called expired. */
function loadFailure(error?: string | null, statusCode?: number): 'dead' | 'gone' | 'retry' {
  if (statusCode === 400 || statusCode === 401) return 'dead';
  if (statusCode === 404 || statusCode === 410) return 'gone';
  if (statusCode !== undefined) return 'retry';
  if (!error || DEAD_TEXTS.includes(error)) return 'dead';
  return GONE_TEXTS.includes(error) ? 'gone' : 'retry';
}

export function PublicQuoteView({ token, initial, error, statusCode, superseded, accepted, components }: PublicQuoteViewProps) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState(initial?.quote.status ?? '');
  const [msg, setMsg] = useState<string | null>(null);
  const [msgError, setMsgError] = useState(false);
  // What is payable now, when this page offers the payment step (#3740).
  const [payment, setPayment] = useState<PublicQuotePayment | null>(accepted?.payment ?? null);
  const [reloading, setReloading] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  // The model follows the status this page moved the proposal into (accepted, declined),
  // so the header pill changes without a refetch.
  const model = useMemo(() => (initial ? quoteModelFor(initial, status) : null), [initial, status]);
  const hostComponents = useMemo(
    () => components ?? (initial
      ? portalQuoteHostComponents(quoteAssetSource(initial, (imageId) => publicApiPath(`/quotes/public/${encodeURIComponent(token)}/images/${imageId}`)))
      : null),
    [components, initial, token],
  );

  // A replaced proposal is NOT a broken link, and telling the customer their
  // link is "invalid or expired" would send them back to the MSP for a fix that
  // is already in their inbox. Checked before the generic fallback for that
  // reason. Deliberately renders no totals, no accept/decline, and no link to
  // the successor — they reach it through the newer email, and the id is not
  // ours to hand out here.
  if (superseded) {
    return (
      <div className={PANEL}>
        <StatePanel title="This proposal was replaced" testId="public-quote-superseded">
          <p>
            This proposal has been replaced by an updated version — please use the link in the latest email
            {superseded.partnerName ? `, or contact ${superseded.partnerName}` : ''}.
          </p>
        </StatePanel>
      </div>
    );
  }

  // #3740: a revisit of a link that accepting spent. Only the payment step
  // (or a plain "accepted") — the proposal itself is no longer served to it.
  if (!initial && accepted) {
    return (
      <div className="mx-auto w-full max-w-lg space-y-4 p-4">
        <div data-testid="public-quote-accepted" role="status" className="rounded-md bg-success/10 p-4 text-sm text-success-on-tint">
          <p>
            {payment
              ? 'This proposal has been accepted.'
              : `This proposal has been accepted. No online payment is available from this page right now${accepted.partnerName ? ` — contact ${accepted.partnerName} with any questions` : ''}.`}
          </p>
        </div>
        {payment && <PublicQuotePaymentStep token={token} payment={payment} />}
      </div>
    );
  }

  if (error || !initial || !model || !hostComponents) {
    const failure = loadFailure(error, statusCode);
    // The server reads the proposal, so trying again is loading this page again. No hash:
    // replacing an address by itself plus a hash only scrolls.
    const tryAgain = () => {
      if (reloading) return;
      setReloading(true);
      replaceLocation(window.location.pathname + window.location.search);
    };
    return (
      <div className={PANEL}>
        {failure === 'retry' ? (
          <StatePanel title="We couldn't open this proposal" testId="public-quote-error"
            primary={{ label: reloading ? 'Trying again…' : 'Try again', onClick: tryAgain, disabled: reloading, testId: 'public-quote-retry' }}>
            <p>Something went wrong on our side or with the connection. Nothing about your proposal has changed.</p>
            <p>Try again in a moment. If it keeps happening, let the company that sent it know.</p>
          </StatePanel>
        ) : failure === 'gone' ? (
          <StatePanel title="This proposal is no longer available" testId="public-quote-error">
            <p>Ask the company that sent it if you still need it. They can send you a new one.</p>
          </StatePanel>
        ) : (
          <StatePanel title="This proposal link doesn't work" testId="public-quote-error">
            <p>It may have expired, or part of the address may be missing. Check that you opened the whole link from your email.</p>
            <p>If it still doesn&apos;t work, ask the company that sent it for a new one.</p>
          </StatePanel>
        )}
      </div>
    );
  }

  const { quote, branding } = initial;
  const currency = quote.currencyCode;
  const open = status === 'sent' || status === 'viewed';
  const depositDue = quote.depositDueTotal ?? null;
  const dueOnAcceptance = quote.dueOnAcceptanceTotal ?? quote.oneTimeTotal ?? quote.total;

  // #8231 Sign & pay. The invoice this accept creates starts with nothing
  // paid, so the shared deposit-first rule reduces to "deposit if one is set,
  // else the due-on-acceptance total" — the same derivation QuoteDetailView
  // labels its post-accept Pay button with. Only promised when the server says
  // payment follows (partner takes online payment) AND something is due.
  const payCharge = computeChargeNow({
    depositDue: depositDue != null ? String(depositDue) : null,
    amountPaid: '0.00',
    balance: String(dueOnAcceptance),
  }, currency);
  const signAndPay = initial.payOnAccept === true && Number(payCharge.amount) > 0;
  const acceptLabel = signAndPay
    ? (payCharge.isDeposit
      ? `Sign & pay deposit ${money(payCharge.amount, currency)}`
      : `Sign & pay ${money(payCharge.amount, currency)}`)
    : undefined;
  const afterSignNote = signAndPay ? "You'll then go to secure payment." : undefined;

  const accept = async (signerName: string) => {
    if (busy || !signerName.trim()) return;
    setBusy(true);
    setMsg(null);
    setMsgError(false);
    const res = await portalApi.acceptPublicQuote(token, signerName.trim());
    setBusy(false);
    if (res.error) {
      setMsg(res.error);
      setMsgError(true);
      return;
    }
    setStatus('converted');
    // #8231: when the server minted a checkout, go straight to it. Its success
    // and cancel urls both return to the invoice's durable page, so nothing is
    // held here (spec §8) — replace, not assign: back must not return to the
    // spent accept form.
    const checkoutUrl = res.data?.data?.checkoutUrl ?? null;
    if (checkoutUrl) {
      setMsg('Signed and accepted. Taking you to secure payment.');
      replaceLocation(checkoutUrl);
      return;
    }
    // Otherwise the accept response carries the invoice's DURABLE public url
    // (the quote accept token is now spent). Land the customer straight on it
    // — it shows the invoice with its Pay button and keeps working after the
    // tab closes. The invoice is also auto-emailed server-side, so losing this
    // navigation is harmless. payDeferred = the link couldn't be minted now.
    const invoiceUrl = res.data?.data?.invoiceUrl ?? null;
    if (invoiceUrl) {
      // The button promised payment but none could be started (Stripe down,
      // state changed since the page loaded): say so instead of going quiet.
      setMsg(signAndPay
        ? "Signed and accepted. We couldn't open payment just now — you can pay from your invoice."
        : 'Signed and accepted. Taking you to your invoice.');
      replaceLocation(invoiceUrl);
      return;
    }
    // No invoice page to land on. payDeferred = an invoice was issued but its
    // link could not be minted just now: when something is payable, payment is
    // the next step right here (#3740) — this link may still pay it. No email
    // is promised: the auto-send is a partner setting and best-effort.
    if (res.data?.data?.payDeferred) {
      const due = res.data.data.payment ?? null;
      setPayment(due);
      setMsg(due
        ? 'Signed and accepted.'
        : `Signed and accepted. Your invoice isn't ready to open yet — come back to this link later, or contact ${branding.partnerName}.`);
      return;
    }
    setMsg('Signed and accepted. Thank you.');
  };

  // The reason comes from SignaturePanel's inline confirm block, which is the only
  // path that reaches here. It used to come from window.prompt(), whose null on
  // Cancel/Escape was coerced to undefined and fell straight through to the API —
  // so backing out of the prompt declined the proposal anyway.
  const decline = async (reason?: string) => {
    if (busy) return;
    setBusy(true);
    setMsg(null);
    setMsgError(false);
    const res = await portalApi.declinePublicQuote(token, reason);
    setBusy(false);
    if (res.error) {
      setMsg(res.error);
      setMsgError(true);
      return;
    }
    setStatus('declined');
    setMsg(`Thanks — ${branding.partnerName} has been notified.`);
  };

  // #9860: same fetch-then-save as the public invoice page's Download PDF, so a
  // failed response surfaces as a message instead of saving an error body as a .pdf.
  const downloadPdf = async () => {
    if (downloading) return;
    setDownloading(true);
    setDownloadError(null);
    try {
      const res = await fetch(buildPortalApiUrl(`/quotes/public/${encodeURIComponent(token)}/pdf`));
      if (!res.ok) { setDownloadError(downloadFailureMessage(res.status)); return; }
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${quote.quoteNumber ?? 'proposal'}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
    } catch {
      setDownloadError('Could not download the proposal PDF.');
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-3xl space-y-5 p-2 sm:p-4">
      <div className="flex flex-wrap items-center justify-end gap-3">
        <button type="button" onClick={() => void downloadPdf()} disabled={downloading} data-testid="public-quote-download" className={BTN_SECONDARY}>
          <Download className="h-4 w-4" aria-hidden="true" />
          {downloading ? 'Preparing…' : 'Download PDF'}
        </button>
      </div>
      {/* An old link opened again: the document alone only carries a status word. */}
      {(status === 'expired' || (status === 'declined' && !msg)) && (
        <Notice tone="neutral" data-testid="public-quote-closed"
          title={status === 'expired' ? 'This proposal has expired.' : 'This proposal was declined.'}>
          <p>
            {status === 'expired'
              ? `Still interested? Ask ${branding.partnerName} to send you an updated one.`
              : `Changed your mind? Please ask ${branding.partnerName} to send you a new one.`}
          </p>
        </Notice>
      )}
      {downloadError && (
        <div role="alert" data-testid="public-quote-download-error" className="rounded-md bg-destructive/10 p-3 text-sm text-destructive-on-tint">
          {downloadError}
        </div>
      )}
      <QuoteDocumentView
        model={model}
        components={hostComponents}
        slots={{
          signature: open ? (
            <div className="space-y-10">
              <SignaturePanel
                onAccept={(signerName) => void accept(signerName)}
                onDecline={(reason) => void decline(reason)}
                busy={busy}
                testIdPrefix="public-quote"
                agreements={quoteAgreementLinks(model)}
                acceptLabel={acceptLabel}
                afterSignNote={afterSignNote}
              />
              {/* Accept/decline feedback stays adjacent to the button, not below the agreement. */}
              {msg && (
                <div
                  role={msgError ? 'alert' : 'status'}
                  className={cn(
                    'rounded-md p-3 text-sm',
                    msgError ? 'bg-destructive/10 text-destructive-on-tint' : 'bg-muted'
                  )}
                >
                  {msg}
                </div>
              )}
            </div>
          ) : undefined,
        }}
      />

      {status === 'converted' && (
        <div data-testid="public-quote-accepted" role="status" className="space-y-3 rounded-md bg-success/10 p-4 text-sm text-success-on-tint">
          <p>{msg ?? 'This proposal has already been accepted.'}</p>
        </div>
      )}
      {status === 'converted' && payment && <PublicQuotePaymentStep token={token} payment={payment} />}
      {status === 'declined' && msg && (
        <div role="status" className="rounded-md bg-muted p-3 text-sm">{msg}</div>
      )}
    </div>
  );
}

export default PublicQuoteView;
