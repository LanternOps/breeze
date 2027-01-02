import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../../lib/i18n';
import { QUOTE_ACCEPT_ON_BEHALF_METHODS, type QuoteAcceptOnBehalfMethod } from '@breeze/shared';
import { navigateTo } from '@/lib/navigation';
import { runAction, ActionError } from '../../../lib/runAction';
import { showToast } from '../../shared/Toast';
import { acceptQuoteOnBehalf, uploadQuoteAcceptanceEvidence, QUOTE_ACCEPTANCE_EVIDENCE_MAX_BYTES } from '../../../lib/api/quotes';
import { Dialog } from '../../shared/Dialog';
import { useDiscardGuard } from '../../settings/useDiscardGuard';
import { type Quote, type QuoteLine, formatMoney } from './quoteTypes';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

/** #9303: an org contract that already existed on the same cadence as a draft
 *  this accept just created (the accept-on-behalf response's
 *  `overlappingContracts`). */
interface OverlappingContract { id: string; name: string; status: string; intervalMonths: number }

interface AcceptOnBehalfResult {
  invoiceId: string;
  invoiceNumber: string | null;
  contractIds?: string[];
  overlappingContracts?: OverlappingContract[];
}

/** Parses the variable names out of a 422 CONTRACT_VARIABLES_UNRESOLVED message
 *  ("Contract variables unresolved: a, b") — the same message shape
 *  `assertQuoteSendGates` (`quoteLifecycle.ts`) has always thrown for both a
 *  real Send and this accept-on-behalf path (#6637).
 *
 *  Unlike `QuoteEditor`'s `unresolvedNamesFromMessage` (which filters a
 *  known-variable list gathered from the template being attached, because
 *  that call site has one to hand), this dialog has no such list — the
 *  message IS the only source of the names — so it parses the suffix
 *  directly instead of duplicating that filtering approach for no reason.
 *
 *  This depends on the RAW server message reaching the `friendly` hook below
 *  unmangled. `runAction` overwrites `message` with an `errors:<CODE>` i18n
 *  translation BEFORE calling `friendly()`, whenever such a key exists — so
 *  if `errors:CONTRACT_VARIABLES_UNRESOLVED` is ever added to a locale (e.g.
 *  for some other caller of that code), this parser would silently stop
 *  finding the marker and fall back to the generic copy, losing the
 *  variable-name list with no error anywhere. Don't add that key without
 *  updating this parser too. */
function unresolvedVariableNamesFromMessage(message: string): string[] {
  const marker = 'Contract variables unresolved: ';
  const idx = message.indexOf(marker);
  if (idx === -1) return [];
  return message.slice(idx + marker.length).split(',').map((s) => s.trim()).filter(Boolean);
}

interface Props {
  open: boolean;
  onClose: () => void;
  quote: Quote;
  lines: QuoteLine[];
  /** Addresses the quote was sent to, oldest first. Used ONLY to prefill the
   *  optional email field — never to invent a signer name. */
  recipients: string[];
  /** Whether the quote's PARTNER auto-emails the invoice on acceptance — read
   *  server-side for the quote's own partner as part of the quote detail
   *  response (#6636), never fetched here. `undefined` = unknown (older
   *  payload, or the field wasn't loaded), which renders no promise at all —
   *  the honest answer while we don't know. Matches the server's own
   *  `!== false` default: only `false` suppresses the line. */
  autoEmailInvoiceOnAccept?: boolean;
  /** #9256: from the quote detail payload; `false` = no email transport. Omitted = unknown (no fetch). */
  emailConfigured?: boolean;
  /** Asked at the confirmation: true = the quote may not be accepted right now, and the person was told why. */
  refused?: () => boolean;
  /** Called after a successful accept, so the workspace can reload and switch
   *  to the converted view. Never called on failure. */
  onAccepted: () => void;
  /** Called as soon as the acceptance is recorded, before the notice about other contracts. */
  onDocumentDone?: () => void;
}

/** Records a customer's acceptance that arrived outside the portal — verbally,
 *  by email, or on a purchase order.
 *
 *  This is not a "mark as accepted" flag: it runs the same conversion the
 *  customer's own click runs, so the invoice is numbered and issued the moment
 *  the tech confirms, recurring lines become draft contracts, and the partner's
 *  auto-email setting may put the invoice in the customer's inbox. There is no
 *  undo. The dialog therefore states each of those consequences BEFORE the
 *  click, and refuses to record the acceptance without a reference — a record
 *  with no evidence behind it is a claim, not a record.
 *
 *  Its own file: QuoteActions.tsx is already 1551 lines, and this surface has a
 *  fetch, a form and five conditional consequences of its own. */
export default function AcceptOnBehalfDialog({ open, onClose, quote, lines, recipients, autoEmailInvoiceOnAccept, emailConfigured, refused, onAccepted, onDocumentDone }: Props) {
  const { t } = useTranslation('billing');
  const [method, setMethod] = useState<QuoteAcceptOnBehalfMethod>('verbal');
  const [reference, setReference] = useState('');
  // Starts empty: the quote knows the company it is addressed to and a mailbox
  // prefix ("ap", "accounts"), and neither is the person who agreed. This field
  // is evidence, so somebody types the name; the company stands below as a hint.
  const [signerName, setSignerName] = useState('');
  const [signerEmail, setSignerEmail] = useState('');
  // The address the dialog filled in itself when it opened.
  const [openedEmail, setOpenedEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  // #6633 — optional file attached alongside the acceptance (e.g. the signed
  // PO or document). Uploaded in a second step AFTER the accept succeeds, so
  // an upload failure never blocks or undoes the acceptance itself.
  const [evidenceFile, setEvidenceFile] = useState<File | null>(null);
  const [evidenceError, setEvidenceError] = useState<string | null>(null);
  // #9303: set after a successful accept when the org already had a contract
  // on the same cadence. The dialog then shows a notice linking both instead of
  // closing, and onAccepted (the workspace reload) waits for "Done".
  const [overlapNotice, setOverlapNotice] = useState<{ newContractIds: string[]; existing: OverlappingContract[] } | null>(null);
  // Whether accepting will email the invoice to the customer, from the quote
  // detail response's own partner-flag field (#6636) — never fetched here.
  // Strict `=== true`: `undefined` (older payload/fixture, field not loaded)
  // renders no promise at all — the honest answer while we don't know — same
  // as `false` (auto-email genuinely off). Only an explicit `true` renders it.
  const autoEmail = autoEmailInvoiceOnAccept === true;
  const hasRecipients = recipients.length > 0;

  // Reset to the quote's own values each time the dialog opens, so a cancelled
  // attempt doesn't leave last time's reference sitting in the field. Only then:
  // a read of the quote behind the open dialog must not take what was typed.
  const initialEmail = useRef('');
  initialEmail.current = recipients[0] ?? '';
  useEffect(() => {
    if (!open) return;
    setMethod('verbal');
    setReference('');
    setSignerName('');
    setSignerEmail(initialEmail.current);
    setOpenedEmail(initialEmail.current);
    setSubmitting(false);
    setEvidenceFile(null);
    setEvidenceError(null);
    setOverlapNotice(null);
  }, [open]);

  const { requestClose, discardDialog, release } = useDiscardGuard({
    // Behind the notice the acceptance is recorded: nothing is left to lose.
    dirty: open && !overlapNotice && (method !== 'verbal' || reference !== '' || signerName !== ''
      || signerEmail !== openedEmail || evidenceFile !== null),
    busy: submitting,
    closesOnHash: false,
    onClose,
  });

  const company = quote.billToName?.trim() ?? '';
  const currency = quote.currencyCode ?? 'USD';
  const invoiceAmount = formatMoney(quote.dueOnAcceptanceTotal ?? quote.oneTimeTotal, currency);
  const hasRecurring = lines.some((l) => l.recurrence !== 'one_time');
  // No one-time lines: the accept leaves the invoice as an unnumbered draft.
  const recurringOnly = lines.length > 0 && !lines.some((l) => l.recurrence === 'one_time');
  const ready = reference.trim().length > 0 && signerName.trim().length > 0 && !evidenceError;

  const onEvidenceChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    if (file && file.size > QUOTE_ACCEPTANCE_EVIDENCE_MAX_BYTES) {
      setEvidenceFile(null);
      setEvidenceError(t('quotes.actions.acceptOnBehalf.evidenceTooLarge'));
      return;
    }
    setEvidenceFile(file);
    setEvidenceError(null);
  }, [t]);

  const submit = useCallback(async () => {
    if (submitting || !ready || refused?.()) return;
    setSubmitting(true);
    try {
      const accepted = await runAction({
        request: () => acceptQuoteOnBehalf(quote.id, {
          method,
          reference: reference.trim(),
          signerName: signerName.trim(),
          signerEmail: signerEmail.trim() || null,
        }),
        errorFallback: t('quotes.actions.acceptOnBehalf.error'),
        // Accepting a draft on behalf runs the same send-time gates as a real
        // Send (`assertQuoteSendGates`), so the exact same two codes can come
        // back here: 422 CONTRACT_VARIABLES_UNRESOLVED and 409 DEPOSIT_INVALID
        // (#6637). Without this, the dialog showed the server's raw English
        // message verbatim — untranslated and, for the deposit case, phrased
        // for a developer ("Cannot accept: …"). Both point the tech back at
        // the quote editor, which is already visible on this same page once
        // the dialog closes.
        friendly: (code, message) => {
          if (code === 'CONTRACT_VARIABLES_UNRESOLVED') {
            const names = unresolvedVariableNamesFromMessage(message);
            return names.length > 0
              ? t('quotes.actions.acceptOnBehalf.errorContractVariablesUnresolved', { names: names.join(', ') })
              : t('quotes.actions.acceptOnBehalf.errorContractVariablesUnresolvedGeneric');
          }
          if (code === 'DEPOSIT_INVALID') return t('quotes.actions.acceptOnBehalf.errorDepositInvalid');
          // #9963: an item-less quote (the button is disabled for one, so this
          // is the race where its last item went away in another tab).
          if (code === 'QUOTE_EMPTY') return t('quotes.actions.acceptOnBehalf.errorQuoteEmpty');
          return undefined;
        },
        // `invoiceNumber` is the number the ACCEPT allocated. Never
        // `quote.quoteNumber`: that is the quote's own number, and naming it in
        // "Invoice … issued" tells the tech a document exists that does not.
        parseSuccess: (data) => (data as { data: AcceptOnBehalfResult }).data,
        // A recurring-only quote leaves the invoice in draft with no number
        // allocated, so there is no number to name — say what actually happened
        // rather than printing a blank where a number belongs.
        successMessage: (data) => {
          if (!data.invoiceNumber) return t('quotes.actions.acceptOnBehalf.successDraftInvoice');
          // Auto-email is on but the server has no email transport: say that,
          // not "no recipient" (a recipient on file would not help).
          if (autoEmail && emailConfigured === false) {
            return t('quotes.actions.acceptOnBehalf.successNoEmailService', { number: data.invoiceNumber });
          }
          // Auto-email is on but nobody is on record to receive it: be honest
          // that the customer may not have the invoice.
          if (autoEmail && !hasRecipients) {
            return t('quotes.actions.acceptOnBehalf.successNoRecipient', { number: data.invoiceNumber });
          }
          return t('quotes.actions.acceptOnBehalf.success', { number: data.invoiceNumber });
        },
        onUnauthorized: UNAUTHORIZED,
      });
      onDocumentDone?.();
      // The accept succeeded — an evidence upload failure past this point must
      // never undo it or block the caller's reload. Best-effort, own toast.
      if (evidenceFile) {
        try {
          await runAction({
            request: () => uploadQuoteAcceptanceEvidence(quote.id, evidenceFile),
            errorFallback: t('quotes.actions.acceptOnBehalf.evidenceError'),
            successMessage: t('quotes.actions.acceptOnBehalf.evidenceAttached'),
            onUnauthorized: UNAUTHORIZED,
          });
        } catch (err) {
          if (!(err instanceof ActionError)) {
            showToast({ type: 'error', message: t('quotes.actions.acceptOnBehalf.evidenceError') });
          }
        }
      }
      release();
      const existing = accepted?.overlappingContracts ?? [];
      if (existing.length > 0) {
        setOverlapNotice({ newContractIds: accepted?.contractIds ?? [], existing });
        return;
      }
      onAccepted();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('quotes.actions.acceptOnBehalf.error') });
    } finally {
      setSubmitting(false);
    }
  }, [submitting, ready, quote.id, method, reference, signerName, signerEmail, evidenceFile, refused, onAccepted, onDocumentDone, release, autoEmail, hasRecipients, t]);

  if (overlapNotice) {
    // The accept already happened: every way out of this view must run
    // onAccepted so the workspace reloads into the converted quote.
    return (
      <Dialog
        open={open}
        onClose={onAccepted}
        title={t('quotes.actions.acceptOnBehalf.overlap.title')}
        labelledBy="quote-accept-overlap-title"
        maxWidth="md"
        className="p-6"
      >
        <div data-testid="quote-accept-overlap-notice" role="alert">
          <h3 id="quote-accept-overlap-title" className="text-base font-semibold text-foreground">
            {t('quotes.actions.acceptOnBehalf.overlap.title')}
          </h3>
          <p className="mt-2 text-sm text-muted-foreground">{t('quotes.actions.acceptOnBehalf.overlap.body')}</p>
          <ul className="mt-4 space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-700 dark:bg-amber-950/40">
            {overlapNotice.newContractIds.map((id) => (
              <li key={id}>
                <a href={`/contracts/${id}`} data-testid={`quote-accept-overlap-new-${id}`} className="font-medium text-primary hover:underline">
                  {t('quotes.actions.acceptOnBehalf.overlap.newContract')}
                </a>
              </li>
            ))}
            {overlapNotice.existing.map((c) => (
              <li key={c.id}>
                <span className="text-muted-foreground">{t('quotes.actions.acceptOnBehalf.overlap.existingContract')}: </span>
                <a href={`/contracts/${c.id}`} data-testid={`quote-accept-overlap-existing-${c.id}`} className="font-medium text-primary hover:underline">
                  {c.name}
                </a>
                <span className="text-muted-foreground"> ({t(/* i18n-dynamic */ `contracts.shared.status.${c.status}`)})</span>
              </li>
            ))}
          </ul>
        </div>
        <div className="mt-6 flex justify-end">
          <button
            type="button"
            onClick={onAccepted}
            data-testid="quote-accept-overlap-done"
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            {t('quotes.actions.acceptOnBehalf.overlap.done')}
          </button>
        </div>
      </Dialog>
    );
  }

  return (
    <>
    <Dialog
      open={open}
      onClose={requestClose}
      title={t('quotes.actions.acceptOnBehalf.title')}
      labelledBy="quote-accept-on-behalf-title"
      maxWidth="md"
      className="p-6"
    >
      <h3 id="quote-accept-on-behalf-title" className="text-base font-semibold text-foreground">
        {t('quotes.actions.acceptOnBehalf.title')}
      </h3>

      <div className="mt-4 space-y-3">
        <label className="block">
          <span className="mb-1 block text-sm font-medium text-foreground">
            {t('quotes.actions.acceptOnBehalf.methodLabel')}
          </span>
          <select
            value={method}
            onChange={(e) => setMethod(e.target.value as QuoteAcceptOnBehalfMethod)}
            disabled={submitting}
            data-testid="accept-on-behalf-method"
            className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
          >
            {/* Straight off the shared tuple the API validates against, so the
                picker cannot drift into a 400 the tech can't diagnose. */}
            {QUOTE_ACCEPT_ON_BEHALF_METHODS.map((m) => (
              // i18n-dynamic: the key is built from the shared enum member.
              <option key={m} value={m}>{t(/* i18n-dynamic */ `quotes.actions.acceptOnBehalf.method.${m}`)}</option>
            ))}
          </select>
        </label>

        <label className="block">
          <span className="mb-1 block text-sm font-medium text-foreground">
            {t('quotes.actions.acceptOnBehalf.referenceLabel')}
          </span>
          <input
            type="text"
            value={reference}
            maxLength={500}
            onChange={(e) => setReference(e.target.value)}
            disabled={submitting}
            data-testid="accept-on-behalf-reference"
            aria-describedby="accept-on-behalf-reference-help"
            className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
          />
          <span id="accept-on-behalf-reference-help" className="mt-1 block text-xs text-muted-foreground">
            {t('quotes.actions.acceptOnBehalf.referenceHelp')}
          </span>
        </label>

        <label className="block">
          <span className="mb-1 block text-sm font-medium text-foreground">
            {t('quotes.actions.acceptOnBehalf.signerNameLabel')}
          </span>
          <input
            type="text"
            value={signerName}
            maxLength={255}
            onChange={(e) => setSignerName(e.target.value)}
            disabled={submitting}
            data-testid="accept-on-behalf-signer-name"
            aria-describedby={company ? 'accept-on-behalf-signer-name-help' : undefined}
            className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
          />
          {company && (
            <span id="accept-on-behalf-signer-name-help" className="mt-1 block text-xs text-muted-foreground">
              {t('quotes.actions.acceptOnBehalf.signerNameHelp', { company })}
            </span>
          )}
        </label>

        <label className="block">
          <span className="mb-1 block text-sm font-medium text-foreground">
            {t('quotes.actions.acceptOnBehalf.signerEmailLabel')}
          </span>
          <input
            type="email"
            value={signerEmail}
            maxLength={255}
            onChange={(e) => setSignerEmail(e.target.value)}
            disabled={submitting}
            data-testid="accept-on-behalf-signer-email"
            className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
          />
        </label>

        <label className="block">
          <span className="mb-1 block text-sm font-medium text-foreground">
            {t('quotes.actions.acceptOnBehalf.evidenceLabel')}
          </span>
          <input
            type="file"
            accept="application/pdf,image/png,image/jpeg,.pdf,.png,.jpg,.jpeg"
            onChange={onEvidenceChange}
            disabled={submitting}
            data-testid="accept-on-behalf-evidence"
            aria-describedby="accept-on-behalf-evidence-help"
            className="block w-full text-sm text-foreground file:mr-3 file:rounded-md file:border file:bg-background file:px-3 file:py-1.5 file:text-sm file:font-medium disabled:opacity-60"
          />
          <span id="accept-on-behalf-evidence-help" className="mt-1 block text-xs text-muted-foreground">
            {t('quotes.actions.acceptOnBehalf.evidenceHelp')}
          </span>
          {evidenceError && (
            <span className="mt-1 block text-xs text-destructive" data-testid="accept-on-behalf-evidence-error">
              {evidenceError}
            </span>
          )}
        </label>
      </div>

      {/* What is about to happen, in the order it happens. Always visible —
          this is the dialog's reason to exist, not a detail behind a toggle. */}
      <ul className="mt-4 space-y-1 rounded-md border bg-muted/40 p-3 text-xs text-muted-foreground" data-testid="accept-on-behalf-consequences">
        <li data-testid="accept-on-behalf-consequence-invoice">
          {recurringOnly
            ? t('quotes.actions.acceptOnBehalf.consequenceInvoiceDraft')
            : t('quotes.actions.acceptOnBehalf.consequenceInvoice', { amount: invoiceAmount })}
        </li>
        {hasRecurring && (
          <li data-testid="accept-on-behalf-consequence-contracts">
            {t('quotes.actions.acceptOnBehalf.consequenceContracts')}
          </li>
        )}
        {autoEmail && emailConfigured === false && (
          <li data-testid="accept-on-behalf-consequence-email">
            {t('quotes.actions.acceptOnBehalf.consequenceEmailNotConfigured')}
          </li>
        )}
        {autoEmail && emailConfigured !== false && hasRecipients && (
          <li data-testid="accept-on-behalf-consequence-email">
            {t('quotes.actions.acceptOnBehalf.consequenceEmail', { recipients: recipients.join(', ') })}
          </li>
        )}
        {/* The API exposes no signal for the server's org-billing-contact
            fallback, so with no recorded recipients don't promise an email. */}
        {autoEmail && emailConfigured !== false && !hasRecipients && (
          <li data-testid="accept-on-behalf-consequence-email-none">
            {t('quotes.actions.acceptOnBehalf.consequenceEmailNoRecipient')}
          </li>
        )}
        {/* A draft was never sent, so the customer has never seen the document
            this invoice is for. That is the one consequence voiding the invoice
            does not undo. */}
        {quote.status === 'draft' && (
          <li className="font-medium text-warning-foreground dark:text-warning" data-testid="accept-on-behalf-draft-warning">
            {t('quotes.actions.acceptOnBehalf.consequenceDraft')}
          </li>
        )}
      </ul>

      <div className="mt-6 flex justify-end gap-3">
        <button
          type="button"
          onClick={requestClose}
          disabled={submitting}
          className="rounded-md border px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
        >
          {t('common:actions.cancel')}
        </button>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={submitting || !ready}
          data-testid="accept-on-behalf-submit"
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
        >
          {t('quotes.actions.acceptOnBehalf.submit')}
        </button>
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}
