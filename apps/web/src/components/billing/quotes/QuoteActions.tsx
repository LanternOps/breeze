import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { AlertTriangle, Loader2, MoreHorizontal } from 'lucide-react';
import '../../../lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { runAction, handleActionError, mayHaveHappened, ActionError } from '../../../lib/runAction';
import { isUnknownOutcome, requireApiAnswer } from '../../../lib/unknownOutcome';
import ReadFailed from '../../shared/ReadFailed';
import { SECOND_LOOK_MS } from '../shared/secondLook';
import { gotNoAnswer, LostDraftNotice, useLostDraft } from '../shared/lostDraft';
import { isDraftOf, readNewestDrafts } from './draftOf';
import { sayAway, sayFateAway } from './sendFateAway';
import { useReadAgain } from '../shared/useReadAgain';
import { useMenuKeyboard } from '../shared/menuKeyboard';
import { parseAddressList, MAX_RECIPIENTS } from '../shared/addressList';
import { scheduleQuoteSend, cancelScheduledSend } from '../../../lib/api/quotes';
import { showToast } from '../../shared/Toast';
import { usePermissions } from '../../../lib/permissions';
import { useOrgStore } from '../../../stores/orgStore';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { getJwtClaims } from '../../../lib/authScope';
import { cloneQuote, reviseQuote, deleteQuote, sendQuote, resendQuote, getQuoteShareLink, type SendQuoteOptions, type QuoteSendEmailReason, type QuoteAcceptUrlOrigin } from '../../../lib/api/quotes';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { useDiscardGuard } from '../../settings/useDiscardGuard';
import { startUndoClock, type UndoClock } from '@/lib/undoClock';
import { Dialog } from '../../shared/Dialog';
import AcceptOnBehalfDialog from './AcceptOnBehalfDialog';
import DeclineOnBehalfDialog from './DeclineOnBehalfDialog';
import { OrgCombobox, orgComboboxOptions } from '../shared/OrgCombobox';
import { useShowMargin } from '../billingUi';
import { useReviseQuote, isRevisable } from './useReviseQuote';
import { computeQuoteProfit, isUnorderableProductLine, type QuoteProfit } from '@breeze/shared';
import { useQuotePdfDownload } from './useQuoteImage';
import { useAfterRemovals, type SendRemovals } from '../shared/pendingRemovals';
import { type Quote, type QuoteDetail as QuoteDetailData, formatMoney } from './quoteTypes';
import { useStableT } from '@/lib/i18n/useStableT';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });
/** How long a send can be undone. A clock that runs apart from the server's must not show more. */
const SEND_WINDOW_S = 30;
/** As long as any other message without a button. */
const UNDO_NOTICE_MS = 5_000;

type TFunction = ReturnType<typeof useTranslation>['t'];

interface QuoteDeviceSetDrift {
  lineId: string;
  description: string;
  storedQuantity: string;
  liveQuantity: number | null;
  reason?: 'org_retargeted';
  error?: 'GROUP_EVALUATION_FAILED' | 'GROUP_DELETED' | 'SITE_DELETED';
}

function showDeviceSetDriftWarning(
  t: TFunction,
  drift: QuoteDeviceSetDrift[] | undefined,
  action: 'send' | 'retarget',
): void {
  if (!drift?.length) return;
  if (action === 'retarget') {
    showToast({
      type: 'warning',
      message: t('quotes.editor.deviceSet.retargetToast', { count: drift.length }),
    });
    return;
  }
  const lines = drift.map((entry) => {
    const detail = entry.error ?? `${entry.storedQuantity} → ${entry.liveQuantity ?? '?'}`;
    return `${entry.description || entry.lineId}: ${detail}`;
  }).join('; ');
  showToast({
    type: 'warning',
    message: t('quotes.editor.deviceSet.driftToast', { count: drift.length, lines }),
  });
}

/** Whether the "Copy share link" control is actually offered for this quote.
 *
 *  Mirrors assertLinkableQuote (services/quoteLifecycle.ts), which both the
 *  resend and share-link services call: an OPEN, non-expired quote only.
 *  Settled outcomes (accepted/declined/converted) and expired quotes are
 *  excluded because resolving a link can MINT one — manufacturing a fresh
 *  30-day credential for a finished proposal. The action is quotes:send, not
 *  quotes:read: it hands the customer a live accept credential.
 *
 *  Exported shape rather than an inline expression because the send-failure
 *  banner has to agree with the toolbar about it: the banner names the control
 *  by label, and naming a control the reader cannot see is the very bug this
 *  copy is meant to fix (#3431). */
export function quoteShareLinkAvailable(
  quote: Pick<Quote, 'status' | 'expiryDate'>,
  canSendQuotes: boolean,
): boolean {
  const isOpen = quote.status === 'sent' || quote.status === 'viewed';
  const isExpired =
    quote.expiryDate != null && new Date(`${quote.expiryDate}T23:59:59Z`).getTime() < Date.now();
  return canSendQuotes && isOpen && !isExpired;
}

/** The honest "marked Sent but no email was delivered" copy for a persisted
 *  email-failure reason. Shared by the post-flip toast below and the
 *  persistent banner — unknown codes fall back to the generic send-failed
 *  copy so a new server-side reason never renders blank.
 *
 *  The hint naming the Copy share link control is appended only when the
 *  control is actually on screen — pointing at a button that isn't there is
 *  the very bug this copy exists to fix (#3431). The base strings therefore
 *  promise nothing about sharing by hand; the hint carries that instruction
 *  in full, so suppressing it leaves honest copy rather than a dead end.
 *
 *  `pdf_render_failed` is excluded from the hint even when the control IS
 *  offered. That reason covers contract-input load and uploaded-contract merge
 *  failures (quoteLifecycle.ts), and the public accept page re-runs the same
 *  path (`renderContractBlocksForClient` / `loadContractBlockRenderData` in
 *  routes/quotesPublic.ts) every time the link is opened. Recommending the
 *  link here would send the customer at a page that fails for the identical
 *  reason — its own copy ("check the attached contract files, then resend")
 *  is the remedy that actually works. */
function sendEmailWarningMessage(
  t: TFunction,
  reason: QuoteSendEmailReason | string,
  orgName: string,
  shareLinkAvailable = false,
): string {
  const warnByReason: Record<QuoteSendEmailReason, string> = {
    no_billing_contact: t('quotes.actions.sendEmailWarning.noBillingContact', { orgName }),
    no_email_service: t('quotes.actions.sendEmailWarning.noEmailService'),
    pdf_render_failed: t('quotes.actions.sendEmailWarning.pdfRenderFailed'),
    send_failed: t('quotes.actions.sendEmailWarning.sendFailed'),
    send_unconfirmed: t('quotes.actions.sendEmailWarning.sendUnconfirmed'),
    // Draft-only code; unreachable on a sent quote, mapped for exhaustiveness.
    schedule_failed: t('quotes.actions.sendEmailWarning.sendFailed'),
  };
  const message = warnByReason[reason as QuoteSendEmailReason] ?? warnByReason.send_failed;
  if (!shareLinkAvailable || reason === 'pdf_render_failed') return message;
  // Interpolating the control's own label keeps the name in the hint identical
  // to the name on the button in every locale — a hand-translated duplicate
  // would drift the moment either side is retranslated.
  return `${message} ${t('quotes.actions.sendEmailWarning.shareLinkHint', {
    action: t('quotes.actions.copyShareLink'),
  })}`;
}

/** Persistent send-outcome banners. The toast-only surfacing race-depends on
 *  the user watching the draft→sent flip live; these render from persisted
 *  state so the outcome survives a reload or a return visit:
 *  - DRAFT with a failure marker (and no live schedule): the scheduled send
 *    was rejected at fire time — the proposal was never sent.
 *  - SENT with a failure marker: the send committed but no email went out.
 *    Once the customer has viewed/accepted, the banner retires — they
 *    evidently received it.
 *  Rendered by QuoteDetail (detail tab) AND QuoteWorkspace (other tabs) —
 *  drafts open on the Editor tab, so a detail-only banner would be invisible
 *  on the default path for exactly the state it exists to surface. */
export function QuoteSendOutcomeBanners({ quote, orgName }: { quote: Quote; orgName: string }) {
  const { t } = useTranslation('billing');
  const { can } = usePermissions();
  const reason = quote.sendEmailReason;
  if (!reason) return null;
  // Draft guard: a live (future) schedule means the user already retried; the
  // server clears the marker on re-schedule, so this is belt-and-braces
  // against a stale detail payload.
  const scheduleLive =
    quote.sendScheduledAt != null && new Date(quote.sendScheduledAt).getTime() > Date.now();
  const banner =
    quote.status === 'draft' && !scheduleLive
      ? {
          testId: 'quote-schedule-send-failed-banner',
          tone: 'border-destructive/40 bg-destructive/10 text-destructive',
          message: t('quotes.detail.scheduledSendFailed'),
        }
      : quote.status === 'sent'
        ? {
            testId: 'quote-email-not-delivered-banner',
            tone: 'border-warning/40 bg-warning/10 text-warning-foreground dark:text-warning',
            message: sendEmailWarningMessage(
              t,
              reason,
              orgName,
              quoteShareLinkAvailable(quote, can('quotes', 'send')),
            ),
          }
        : null;
  if (!banner) return null;
  return (
    <div
      role="alert"
      data-testid={banner.testId}
      className={`flex items-start gap-2 rounded-md border p-3 text-sm ${banner.tone}`}
    >
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <span>{banner.message}</span>
    </div>
  );
}

/** What to tell the user about the link, given where it came from.
 *
 *  The two reissue outcomes are OPPOSITE and must not be collapsed:
 *  - `minted_no_identity` — the quote predates link tracking. Its original
 *    token was never stored, so it cannot be revoked and is STILL LIVE. The
 *    customer now holds two working links.
 *  - `minted_key_unavailable` / `minted_expired` — the original link no longer
 *    verifies at all (rotated signing key / lapsed token). It is dead, and
 *    telling the user it "still works" would send them chasing a link nobody
 *    can open.
 *
 *  Returns null when the link is the original one and there is nothing to warn
 *  about. */
// Takes already-translated strings rather than keys so every t() call site
// stays a literal the i18n key-usage scanner can see (src/lib/i18n/keyUsage.test.ts).
function linkOriginNotice(
  origin: QuoteAcceptUrlOrigin | undefined, messages: { live: string; dead: string },
): string | null {
  switch (origin) {
    case 'minted_no_identity': return messages.live;
    case 'minted_key_unavailable':
    case 'minted_expired': return messages.dead;
    // 'reproduced', or an origin this client doesn't know yet — say nothing
    // rather than guess which of the two opposite stories applies.
    default: return null;
  }
}

const QueuedSpinner = () => (
  <Loader2 className="absolute left-1/2 top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 animate-spin" aria-hidden="true" />
);

interface Props {
  detail: QuoteDetailData;
  /** Reads the quote again; `'done'` = after an action that succeeded. A promise
   *  is awaited, so the actions stay off until the page has its answer. */
  onChanged?: (outcome?: 'done') => unknown;
  /** The document was sent, accepted, declined or deleted: what is still typed on the page cannot be saved
   *  any more. Called before the page is read again or left. */
  onDocumentDone?: () => void;
  /**
   * 'rail' — the stacked, full-width treatment inside the Detail summary column.
   * 'header' — the compact, inline treatment in the workspace header so the
   * primary money-action (Send) is reachable from any tab, not buried in Detail.
   * The two never render at once: the workspace passes `actionsInHeader` to
   * QuoteDetail, which suppresses its rail copy when the header owns the actions.
   */
  variant: 'rail' | 'header';
  /** True while the editor still has an in-flight save or a dirty field. Send is
   *  held (with a "Saving changes…" hint) until the quote is quiescent, so the
   *  confirm dialog can't quote a stale total or race a blur-save server-side. */
  savePending?: boolean;
  /** Translated label of a field whose save failed and is still dirty. Waiting
   *  cannot clear it, so Send refuses and names the field rather than queueing
   *  behind a save that is never coming. */
  unsavedFieldLabel?: string | null;
  /** Brings that field into view. */
  onShowUnsaved?: () => void;
  /** Bumped by the workspace on every editor save FAILURE. A failure can still
   *  produce "quiescence" (restored rows / cleared in-flight keys), so a queued
   *  Send must cancel on this rather than open a composer for a stale total. */
  saveFailureNonce?: number;
  /** Sends the editor's removals that wait for Undo now. Called when Send is clicked while
   *  savePending, so that it opens as soon as they land, and before a PDF is fetched. */
  sendRemovals?: SendRemovals;
  /** The page could not be read again. Issuing and sending are held until a read
   *  succeeds: the customer may be another one, and it may have been sent already. */
  stale?: boolean;
  /** How far the server's clock is ahead of the one here (`shared/serverAhead`). 0 = not known. */
  serverAheadMs?: number;
}

/**
 * The quote's primary actions — Send proposal (the irreversible money-moment),
 * Download PDF, Delete draft — with their confirm dialogs. Single source so the
 * Detail rail and the workspace header can't drift in behavior or copy; the
 * data-testids are stable across both variants.
 */
export default function QuoteActions({ detail, onChanged, onDocumentDone, variant, savePending = false, unsavedFieldLabel = null, onShowUnsaved, saveFailureNonce = 0, sendRemovals, stale = false, serverAheadMs = 0 }: Props) {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { can } = usePermissions();
  const organizations = useOrgStore((s) => s.organizations);
  const { quote, lines, revisionOf } = detail;
  const recipients = useMemo(() => detail.recipients ?? [], [detail.recipients]);
  const currency = quote.currencyCode;

  const pdf = useQuotePdfDownload(quote);
  const { run: downloadPdf, busy } = useAfterRemovals(pdf.downloadPdf, sendRemovals);
  const [sending, setSending] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  // The same composer serves both the first send and a re-send. `resendMode`
  // is what tells the confirm handler which one it is: a first send SCHEDULES
  // (undo window, draft→sent flip), a re-send dispatches immediately and
  // changes no quote state. Reset on every open so a re-send can never leak
  // into the next send.
  const [resendMode, setResendMode] = useState(false);
  const [sendMessage, setSendMessage] = useState('');
  // Send composer fields. To/Cc are raw text inputs parsed on the fly
  // (parseAddressList splits on comma / semicolon / newline); Subject left blank
  // means "use the server default".
  const [sendTo, setSendTo] = useState('');
  /** The address the window filled in itself: not lost when it closes. */
  const [prefilledTo, setPrefilledTo] = useState('');
  const [sendCc, setSendCc] = useState('');
  const [ccOpen, setCcOpen] = useState(false);
  const [sendSubject, setSendSubject] = useState('');
  const [includePdf, setIncludePdf] = useState(true);
  // Partner-scope support data, loaded when the composer opens: the partner's
  // email signature (preview only — the server appends it). null = unknown.
  const [signature, setSignature] = useState<string | null>(null);
  // Same partner fetch: the name the default subject renders ("… from
  // <partner>") and whether a saved quote_send template overrides that
  // default subject. null / false = unknown → generic placeholder wording.
  const [partnerName, setPartnerName] = useState<string | null>(null);
  const [hasCustomSubject, setHasCustomSubject] = useState(false);
  // Stripe-connect status (drives the deposit-can't-be-paid warning) and the
  // warn-don't-block currency warning come PRECOMPUTED on the detail payload
  // (GET /quotes/:id). Never fetched from /partner/stripe-connect here: that
  // endpoint is BILLING_MANAGE-only while `quotes:send` is independently
  // grantable, so a sender without billing admin got a silent 403 and no
  // FX-spread warning (#3777 review F5). null = unknown → show neither note.
  const stripeStatus: 'connected' | 'disconnected' | null =
    detail.stripeConnected === true ? 'connected' : detail.stripeConnected === false ? 'disconnected' : null;
  const currencyWarning = stripeStatus === 'connected' ? detail.currencyWarning ?? null : null;
  const [delOpen, setDelOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [cloning, setCloning] = useState(false);
  const [cloneOpen, setCloneOpen] = useState(false);
  const lostClone = useLostDraft<Quote>(useAuthStore.getState().user?.id, cloneOpen);
  const [acceptOpen, setAcceptOpen] = useState(false);
  const [declineOpen, setDeclineOpen] = useState(false);
  const [cloneOrgId, setCloneOrgId] = useState(quote.orgId);
  const [cloneTitle, setCloneTitle] = useState('');
  /** What the window filled in itself: not lost when it closes. */
  const [openedCloneTitle, setOpenedCloneTitle] = useState('');
  // Header-variant overflow menu (Clone / Delete) so the header cluster stays a
  // stable two-buttons-plus-kebab instead of a wrapping four-button row.
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  // Focus-on-open + arrow-key cycling for the menu items (Tab closes).
  const { listRef: menuListRef, onKeyDown: onMenuListKeyDown } = useMenuKeyboard(menuOpen, () => setMenuOpen(false));
  const refresh = useCallback((outcome?: 'done') => onChanged?.(outcome), [onChanged]);
  // Nobody has to press Retry for the 30 seconds in which a send can be undone.
  useReadAgain(stale, refresh);
  // The open message was sent and no answer came. Send waits until the quote was read again.
  const [lostSend, setLostSend] = useState(false);
  const scheduledBefore = useRef<string | null>(null);
  // Why Send is held, if it is. 'saving' resolves on its own and a click queues
  // behind it; 'unsaved' never will, so a click refuses and names the field.
  // 'stale' comes first: nothing is sent before a successful read.
  const heldReason: 'stale' | 'saving' | 'unsaved' | null = stale ? 'stale' : savePending ? 'saving' : unsavedFieldLabel ? 'unsaved' : null;
  // A click on Send, Accept on behalf or Clone that lands while edits are settling
  // opens its window on quiescence. It captures the failure
  // nonce it was created at, so "did a save fail while I waited?" is a data
  // comparison rather than a dependency on effect ordering.
  const [queued, setQueued] = useState<{ action: 'send' | 'accept' | 'clone'; atFailureNonce: number } | null>(null);
  // The removals that wait for Undo go out now: the server still has those lines.
  const openOnceSaved = (action: 'send' | 'accept' | 'clone') => {
    void sendRemovals?.();
    setQueued({ action, atFailureNonce: saveFailureNonce });
  };

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    // Escape closes AND returns focus to the trigger — focus was moved into the
    // menu on open, so without the refocus it would drop to <body>.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setMenuOpen(false); menuTriggerRef.current?.focus(); }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  // A quote with no customer-visible LINE ITEMS can't be sent. Gating on
  // blocks was defeatable: one empty pricing table (or a lone heading block)
  // armed Send on a $0.00, item-less quote — the exact embarrassment the
  // empty-hint exists to prevent, on the highest-stakes action.
  const isEmpty = !lines.some((l) => l.customerVisible);
  // A sendable-but-$0 quote (e.g. every line priced at zero) is almost always
  // a mistake — the composer shows an explicit warning rather than blocking.
  const zeroTotal = !isEmpty && Number(quote.dueOnAcceptanceTotal ?? quote.oneTimeTotal) === 0 && Number(quote.total) === 0;
  const isDraft = quote.status === 'draft';
  // Deposit configured → the composer must warn when Stripe isn't connected,
  // since the customer would have no way to actually pay that deposit online.
  const hasDeposit = Boolean(quote.depositType && quote.depositType !== 'none');

  // Soft send-time warning (Task 3 UX pass): an incomplete profit estimate
  // shouldn't block Send — a tech may not know every cost yet — but it should
  // be visible at the one moment before the quote goes irreversible. Gated on
  // margin visibility, same as MarginPanel: an org-scoped/read-only-cost user
  // must never see this notice imply a permission they don't have.
  const canSeeMargin = can('quotes', 'read');
  const canConnectPayments = can('billing', 'manage');
  const canEditOrg = can('organizations', 'write');
  // ALSO gated on the "no margin on screen" preference: a tech who hit "Hide
  // cost & margin" for a screen-share must not have internal cost tracking
  // revealed by the send dialog — the moment a client is most likely watching.
  // The toggle's contract is EVERY internal-economics surface, this included.
  const [showMarginPref] = useShowMargin();
  const profit = useMemo<QuoteProfit>(
    () => computeQuoteProfit(lines.map((l) => ({
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      taxable: l.taxable,
      customerVisible: l.customerVisible,
      recurrence: l.recurrence,
      unitCost: l.unitCost,
    }))),
    [lines],
  );

  // #8232: product-like lines with no part number/SKU won't reach the parts
  // order once the quote is accepted. Warn before the first send (lines are
  // only editable on a draft) but never block — stock on hand is a legitimate
  // reason. Not margin data, so it isn't gated on margin visibility.
  const noPartNumberCount = useMemo(() => lines.filter(isUnorderableProductLine).length, [lines]);

  const orgName = useMemo(() => {
    const billTo = quote.billToName?.trim();
    if (billTo) return billTo;
    const resolved = organizations.find((o) => o.id === quote.orgId)?.name?.trim();
    return resolved || quote.orgId.slice(0, 8);
  }, [quote.billToName, quote.orgId, organizations]);

  // Company choices for the clone dialog: the partner's org list, with the
  // quote's own org prepended if it isn't loaded (e.g. All-orgs scope) so the
  // picker always has a valid default.
  const orgOptions = useMemo(
    () => orgComboboxOptions(organizations, quote.orgId, orgName),
    [organizations, quote.orgId, orgName],
  );

  // Open the composer with fresh fields, then prefill/support-fetch in the
  // background. All three fetches are best-effort: the composer stays usable
  // when any fail (the user types the recipient — Send blocks on a valid To).
  //
  // `prefillTo` is the known-good recipient list for a RE-send (who the quote
  // already went to). When it's empty — a first send, or a legacy send with no
  // recorded recipients — we fall back to looking up the org's billing contact.
  const composerSeq = useRef(0);
  const openComposer = useCallback((opts: { resend: boolean; prefillTo: string[] }) => {
    // A contact read for an earlier opening (or customer) must not land in this one.
    const seq = ++composerSeq.current;
    setResendMode(opts.resend);
    setSendTo(opts.prefillTo.join(', '));
    setPrefilledTo(opts.prefillTo.join(', '));
    setSendCc('');
    setCcOpen(false);
    setSendSubject('');
    setIncludePdf(true);
    setSignature(null);
    setToPrefillMissing(false);
    setLostSend(false);
    setSendOpen(true);
    if (opts.prefillTo.length === 0) {
      void (async () => {
        try {
          const res = await fetchWithAuth(`/orgs/organizations/${quote.orgId}`);
          if (!res.ok) return;
          const org = (await res.json()) as { billingContact?: { email?: string | null } | null };
          if (seq !== composerSeq.current) return;
          const email = org.billingContact?.email?.trim();
          // Functional update so a slow response never clobbers a typed address.
          if (email) { setSendTo((cur) => cur || email); setPrefilledTo(email); }
          // A CONFIRMED absence (the fetch succeeded and there is no contact)
          // earns an explanation under the To field — at 9pm an empty To with no
          // "why" forces the owner to recall an address from memory. A failed
          // fetch stays silent: unknown is not absent, and claiming "no billing
          // contact" on a lookup error would be false. (The user must type a
          // recipient either way — the composer never submits an empty To.)
          else setToPrefillMissing(true);
        } catch { /* leave To empty — the user types the recipient */ }
      })();
    }
    // The signature is partner-level support data. The endpoint isn't
    // scope-gated (it gates on a non-null partnerId, not a partner-vs-org
    // token), but an org-scoped session has no partner context worth
    // previewing here — so gate the round-trip on partner scope client-side
    // (see lib/authScope.ts) rather than fire a doomed/irrelevant GET.
    if (getJwtClaims().scope === 'partner') {
      void (async () => {
        try {
          const res = await fetchWithAuth('/orgs/partners/me');
          if (!res.ok) return;
          const partner = (await res.json()) as {
            name?: string | null;
            emailSignature?: string | null;
            settings?: { emailTemplates?: { quote_send?: { subject?: unknown } } } | null;
          };
          setSignature(partner.emailSignature?.trim() || null);
          setPartnerName(partner.name?.trim() || null);
          // Mirrors renderPartnerEmail: a non-blank saved subject wins over the default.
          const customSubject = partner.settings?.emailTemplates?.quote_send?.subject;
          setHasCustomSubject(typeof customSubject === 'string' && customSubject.trim() !== '');
        } catch { /* no preview — the server still appends the signature */ }
      })();
    }
  }, [quote.orgId]);

  // A revision prefills the addresses the ORIGINAL went to. The server already
  // falls back to the parent's recipients when To is empty, so this is display
  // honesty — showing the tech who is about to receive it — rather than
  // correctness. Falls through to the billing-contact lookup when the parent
  // has no recorded recipients.
  const openSend = useCallback(
    () => openComposer({ resend: false, prefillTo: revisionOf?.recipients ?? [] }),
    [openComposer, revisionOf],
  );
  const openResend = useCallback(() => {
    setMenuOpen(false);
    openComposer({ resend: true, prefillTo: recipients });
  }, [openComposer, recipients]);

  const sendGuard = useDiscardGuard({
    dirty: sendOpen && (sendTo !== prefilledTo || sendCc !== '' || sendSubject !== '' || sendMessage !== '' || !includePdf),
    busy: sending,
    // Stays over every tab of the quote.
    closesOnHash: false,
    onClose: () => {
      setSendOpen(false);
      setSendMessage('');
    },
  });

  // Refuse a click (or a queued click reaching quiescence) for a field that
  // already failed to save — waiting can never clear it, so name the field.
  // Hoisted so the immediate-click refusal and the queue's re-check share one
  // toast/message.
  const refuseForUnsaved = useCallback(() => {
    showToast({ type: 'warning', message: t('quotes.actions.sendBlockedUnsaved', { field: unsavedFieldLabel }) });
    onShowUnsaved?.();
  }, [unsavedFieldLabel, onShowUnsaved, t]);

  const refuseForStale = useCallback(() => {
    showToast({ type: 'warning', message: stableT('quotes.actions.staleHint') });
  }, [stableT]);

  // Asked once more when the acceptance is confirmed: the page may have changed
  // behind the window, and the invoice is issued on the spot.
  const acceptRefused = useCallback((): boolean => {
    if (!heldReason) return false;
    showToast({ type: 'warning', message: heldReason === 'stale' ? t('quotes.actions.staleHint')
      : heldReason === 'saving' ? t('quotes.actions.acceptOnBehalf.savingHint')
      : t('quotes.actions.acceptOnBehalf.unsavedHint', { field: unsavedFieldLabel }) });
    return true;
  }, [heldReason, unsavedFieldLabel, t]);

  // The options of the last scheduled send, kept so "Send now" can cancel the
  // delayed job and dispatch the SAME composed email immediately. null after a
  // reload — the composed fields live only in this session, so the button
  // simply isn't offered and the window plays out normally. Cleared once that
  // send is canceled or refused: a schedule that comes later is someone else's.
  const [lastSendOpts, setLastSendOpts] = useState<SendQuoteOptions | null>(null);
  const [sendingNow, setSendingNow] = useState(false);
  const [undoing, setUndoing] = useState(false);
  /** The message "you can still undo": it goes when that is no longer so. */
  const undoNotice = useRef<UndoClock | null>(null);
  /**
   * A cancellation that the answer does not settle: none came (`lost`), or the
   * server had no schedule to cancel, which is also so after a cancellation
   * whose answer was lost. The next read of the quote says what became of it.
   * `by: 'send'`: the cancellation went through, and the send after it had no answer.
   * `retry`: nobody pressed it, so one that is still counting is asked once more.
   * `read`: one read was tried, and Undo may be pressed again: a second cancellation harms nothing.
   * `settled`: the server had its time. Before that "still counting" is not believed after a
   * lost answer, nor a draft without a schedule: "Send now" makes one for a moment before it sends.
   */
  const [cancelDoubt, setCancelDoubt] = useState<{ by: 'undo' | 'now' | 'send'; lost: boolean; retry: boolean; read: boolean; settled: boolean } | null>(null);
  const cancelDoubtRef = useRef(cancelDoubt);
  cancelDoubtRef.current = cancelDoubt;
  /** False once the page was left: what is not said then is said by a message of its own. */
  const onPage = useRef(true);
  /** An Undo that has no answer yet: it says itself what came of it. */
  const undoAsked = useRef(false);
  const notDelivered = useRef((reason: string) => reason);
  notDelivered.current = (reason) => sendEmailWarningMessage(t, reason, orgName);
  useEffect(() => {
    onPage.current = true;
    return () => {
      onPage.current = false;
      const open = cancelDoubtRef.current;
      cancelDoubtRef.current = null;
      if (open && !undoAsked.current) void sayFateAway(quote.id, open.by, open.lost, notDelivered.current);
    };
  }, [quote.id]);
  const askTheQuote = useCallback(async (by: 'undo' | 'now' | 'send', lost: boolean, retry = false) => {
    if (!onPage.current) { await sayFateAway(quote.id, by, lost, notDelivered.current); return; }
    const asked = { by, lost, retry, read: false, settled: false };
    const read = { ...asked, read: true };
    setCancelDoubt(asked);
    await refresh();
    // A failed read leaves the page `stale`; the one that works later decides then.
    setCancelDoubt((cur) => (cur === asked ? read : cur));
    void new Promise((resolve) => { setTimeout(resolve, SECOND_LOOK_MS); }).then(async () => {
      if (cancelDoubtRef.current !== read) return;
      await refresh();
      setCancelDoubt((cur) => (cur === read ? { ...read, settled: true } : cur));
    });
  }, [quote.id, refresh]);
  const sendNow = useCallback(async () => {
    if (sendingNow || undoing || stale || cancelDoubt || !lastSendOpts) return;
    setSendingNow(true);
    try {
      // A removal that waits for Undo goes first. Refused, it said so, and nothing is sent early.
      if (sendRemovals && !(await sendRemovals())) return;
      // Cancel first — only a confirmed cancellation may re-dispatch, so the
      // customer can never receive the email twice. The cancel step carries
      // its OWN error copy: if the DELETE fails the schedule is still live
      // and the window-expiry send WILL fire — "could not send" here would
      // assert the exact opposite of what happens next.
      let canceled = false;
      // Pressed: from here on "you can still undo" is no longer what happens.
      undoNotice.current?.finish();
      try {
        const result = await runAction<{ data?: { canceled?: boolean } }>({
          request: () => cancelScheduledSend(quote.id),
          errorFallback: t('quotes.actions.sendNowCancelError'),
          suppressErrorToast: isUnknownOutcome,
          parseSuccess: requireApiAnswer,
          onUnauthorized: UNAUTHORIZED,
        });
        canceled = result?.data?.canceled === true;
      } catch (err) {
        // Without an answer the schedule may be gone, and then nothing would go out.
        if (gotNoAnswer(err)) await askTheQuote('now', true);
        else handleActionError(err, t('quotes.actions.sendNowCancelError'));
        return;
      }
      if (!canceled) {
        // The worker sent it first, or an earlier cancellation went through
        // without an answer, and then the customer gets nothing.
        await askTheQuote('now', false);
        return;
      }
      const result = await runAction<{ data?: { deviceSetDrift?: QuoteDeviceSetDrift[]; emailed?: boolean; emailReason?: string } }>({
        request: () => sendQuote(quote.id, lastSendOpts),
        errorFallback: t('quotes.actions.sendError'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: requireApiAnswer,
        onUnauthorized: UNAUTHORIZED,
      });
      showDeviceSetDriftWarning(t, result?.data?.deviceSetDrift, 'send');
      if (!onPage.current) {
        sayAway(quote.id, result?.data?.emailed === false
          ? { type: 'warning', message: notDelivered.current(result.data.emailReason ?? 'send_failed') }
          : { type: 'success', message: t('quotes.actions.sendSuccess', { orgName }) });
        return;
      }
      // The refresh lands the draft→sent flip; the post-flip effect below
      // surfaces the same honest delivered/not-delivered outcome as a
      // window-expiry send.
      onDocumentDone?.();
      await refresh('done');
    } catch (err) {
      // A failed immediate send after a successful cancel leaves an ordinary
      // draft — refresh restores the plain Send button for a retry.
      if (gotNoAnswer(err)) {
        await askTheQuote('send', true);
      } else {
        handleActionError(err, t('quotes.actions.sendError'));
        if (!mayHaveHappened(err)) setLastSendOpts(null);
        await refresh();
      }
    } finally {
      setSendingNow(false);
    }
  }, [sendingNow, undoing, stale, cancelDoubt, lastSendOpts, sendRemovals, quote.id, orgName, refresh, askTheQuote, onDocumentDone, t]);

  const toParsed = useMemo(() => parseAddressList(sendTo), [sendTo]);
  const ccParsed = useMemo(() => parseAddressList(sendCc), [sendCc]);
  const toError =
    toParsed.invalid.length > 0
      ? t('quotes.actions.sendConfirm.invalidEmail', { addresses: toParsed.invalid.join(', ') })
      : toParsed.emails.length > MAX_RECIPIENTS
        ? t('quotes.actions.sendConfirm.tooManyRecipients', { max: MAX_RECIPIENTS })
        : null;
  const ccError =
    ccParsed.invalid.length > 0
      ? t('quotes.actions.sendConfirm.invalidEmail', { addresses: ccParsed.invalid.join(', ') })
      : ccParsed.emails.length > MAX_RECIPIENTS
        ? t('quotes.actions.sendConfirm.tooManyRecipients', { max: MAX_RECIPIENTS })
        : null;
  const composerValid = toParsed.emails.length > 0 && !toError && !ccError;

  // Set when a Send click finds no valid recipients — renders the inline
  // reason under the To field (the same visible-reason pattern the header
  // button uses) instead of a silently dead disabled button.
  const [toMissing, setToMissing] = useState(false);
  // Set when the org lookup confirmed there is NO billing contact to prefill
  // from — drives the "why is To empty" explanation with a link to fix it.
  const [toPrefillMissing, setToPrefillMissing] = useState(false);
  const toInputRef = useRef<HTMLInputElement>(null);

  const send = useCallback(async () => {
    if (sending || sendingNow || stale || cancelDoubtRef.current?.by === 'send') return;
    // The prerequisite IS the click's job: no valid recipients → focus the To
    // field and say why, rather than sitting disabled with no explanation.
    if (!composerValid) {
      setToMissing(toParsed.emails.length === 0 && !toError);
      toInputRef.current?.focus();
      return;
    }
    setToMissing(false);
    setLostSend(false);
    setCancelDoubt(null);
    setSending(true);
    try {
      // The To list is always sent (the user saw and confirmed it); the other
      // fields are omitted when they'd just restate the server default.
      const opts: SendQuoteOptions = { to: toParsed.emails };
      if (ccParsed.emails.length > 0) opts.cc = ccParsed.emails;
      const subject = sendSubject.trim();
      if (subject) opts.subject = subject;
      const note = sendMessage.trim();
      if (note) opts.message = note;
      if (!includePdf) opts.includePdf = false;
      if (resendMode) {
        // A re-send is a second COPY of an already-issued document: it reuses
        // the customer's existing accept link and changes no LIFECYCLE state
        // (no status flip, no new number, no re-frozen snapshots), so there is
        // nothing to undo and no draft→sent flip to wait on. It dispatches
        // immediately rather than through the 30s window.
        const result = await runAction<{ data?: { emailed?: boolean; origin?: QuoteAcceptUrlOrigin } }>({
          request: () => resendQuote(quote.id, opts),
          errorFallback: t('quotes.actions.resendError'),
          suppressErrorToast: isUnknownOutcome,
          parseSuccess: requireApiAnswer,
          onUnauthorized: UNAUTHORIZED,
        });
        setSendOpen(false);
        setSendMessage('');
        // Honest outcome, in two independent dimensions:
        //  1. Did an email actually go out? The server swallows delivery
        //     failures, so the request succeeds even when nothing was sent —
        //     `emailed !== true` (not `=== false`) so an unexpected response
        //     shape can't be read as success.
        //  2. Did the customer's link change? The confirm dialog promised "the
        //     accept link stays the same"; when it didn't, that promise has to
        //     be corrected here rather than silently broken.
        const linkNotice = linkOriginNotice(result?.data?.origin, {
          live: t('quotes.actions.resendNewLinkOriginalLive'),
          dead: t('quotes.actions.resendNewLinkOriginalDead'),
        });
        if (result?.data?.emailed !== true) {
          showToast({ message: t('quotes.actions.resendNotDelivered'), type: 'warning' });
        } else {
          showToast(linkNotice
            ? { message: linkNotice, type: 'warning', duration: 12000 }
            : { message: t('quotes.actions.resendSuccess', { orgName }), type: 'success' });
        }
        // Re-send stays off until the page has its answer. No mail = nothing
        // that could be said to have gone through.
        await refresh(result?.data?.emailed === true ? 'done' : undefined);
        return;
      }
      // Undo-send window: the composer confirm SCHEDULES the dispatch ~30s out
      // rather than emailing immediately — the quote stays a draft with the
      // window stamped, and the header offers Undo until it fires. The real
      // send (and its emailed:false honesty path) runs in the worker.
      // Kept before the answer: when it is lost and the quote shows the send, "Send now" sends this one.
      setLastSendOpts(opts);
      scheduledBefore.current = quote.sendScheduledAt ?? null;
      await runAction<{ data?: { sendScheduledAt?: string } }>({
        request: () => scheduleQuoteSend(quote.id, opts),
        errorFallback: t('quotes.actions.sendError'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: requireApiAnswer,
        onUnauthorized: UNAUTHORIZED,
      });
      setSendOpen(false);
      setSendMessage('');
      undoNotice.current = startUndoClock(UNDO_NOTICE_MS);
      showToast({ message: t('quotes.actions.sendScheduled', { orgName }), type: 'success', clock: undoNotice.current });
      // Send stays off until the page has its answer.
      await refresh('done');
    } catch (err) {
      // Said in the open message, where it stays until the quote was read.
      if (gotNoAnswer(err)) setLostSend(true);
      else {
        handleActionError(err, resendMode ? t('quotes.actions.resendError') : t('quotes.actions.sendError'));
        if (!resendMode && !mayHaveHappened(err)) setLastSendOpts(null);
      }
      // Read first whether it was sent after all, before the same button is
      // offered again.
      if (gotNoAnswer(err) || mayHaveHappened(err)) await refresh();
      // The server may still be at it. A copy is on no read, so there is nothing to wait for.
      if (gotNoAnswer(err) && !resendMode) {
        await new Promise((resolve) => { setTimeout(resolve, SECOND_LOOK_MS); });
        if (!sentAlreadyRef.current) await refresh();
      }
    } finally {
      setSending(false);
    }
  }, [sending, sendingNow, stale, composerValid, resendMode, quote.id, toParsed, ccParsed, sendSubject, sendMessage, includePdf, orgName, refresh, t]);

  // Copy the customer-facing accept link without emailing anything — for
  // pasting into a chat/SMS/reply by hand.
  const [copyingLink, setCopyingLink] = useState(false);
  const copyShareLink = useCallback(async () => {
    if (copyingLink) return;
    setMenuOpen(false);
    setCopyingLink(true);
    try {
      const result = await runAction<{ data?: { acceptUrl?: string; origin?: QuoteAcceptUrlOrigin } }>({
        request: () => getQuoteShareLink(quote.id),
        errorFallback: t('quotes.actions.shareLinkError'),
        onUnauthorized: UNAUTHORIZED,
      });
      const url = result?.data?.acceptUrl;
      if (!url) {
        // A 200 with no link is a server-side surprise, not a copy the user
        // can paste — say so rather than silently writing "undefined".
        showToast({ message: t('quotes.actions.shareLinkError'), type: 'error' });
        return;
      }
      const linkNotice = linkOriginNotice(result?.data?.origin, {
        live: t('quotes.actions.shareLinkNewLinkOriginalLive'),
        dead: t('quotes.actions.shareLinkNewLinkOriginalDead'),
      });
      // Clipboard access can be denied (insecure origin, permissions policy).
      // Fall back to showing the link so the user can select it by hand — a
      // silent no-op here reads as a dead menu item. The reissue notice still
      // has to reach them: the link being NEW is the more consequential fact,
      // and it must not be swallowed just because the copy failed.
      try {
        await navigator.clipboard.writeText(url);
      } catch {
        showToast({
          message: linkNotice
            ? `${t('quotes.actions.shareLinkCopyFailed', { url })} ${linkNotice}`
            : t('quotes.actions.shareLinkCopyFailed', { url }),
          type: 'warning',
          duration: 15000,
        });
        return;
      }
      showToast(linkNotice
        ? { message: linkNotice, type: 'warning', duration: 12000 }
        : { message: t('quotes.actions.shareLinkCopied'), type: 'success' });
    } catch (err) {
      handleActionError(err, t('quotes.actions.shareLinkError'));
    } finally {
      setCopyingLink(false);
    }
  }, [copyingLink, quote.id, t]);

  const remove = useCallback(async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      await runAction({
        request: () => deleteQuote(quote.id),
        errorFallback: t('quotes.actions.deleteError'),
        successMessage: t('quotes.actions.deleteSuccess'),
        onUnauthorized: UNAUTHORIZED,
      });
      setDelOpen(false);
      setCancelDoubt(null); // nothing is left to say about its send
      onDocumentDone?.();
      void navigateTo('/billing/quotes');
    } catch (err) {
      handleActionError(err, t('quotes.actions.deleteError'));
    } finally {
      setDeleting(false);
    }
  }, [deleting, quote.id, onDocumentDone, t]);

  // Prime the dialog with the current company and a "Clone of …" title the user
  // can overwrite. maxLength mirrors the API's 200-char title cap.
  const openClone = useCallback(() => {
    setMenuOpen(false);
    setCloneOrgId(quote.orgId);
    const title = t('quotes.actions.cloneDialog.defaultTitle', {
      name: quote.title?.trim() || quote.quoteNumber || '',
    }).slice(0, 200);
    setCloneTitle(title);
    setOpenedCloneTitle(title);
    if (!lostClone.waiting) lostClone.clear();
    setCloneOpen(true);
  }, [quote.orgId, quote.title, quote.quoteNumber, lostClone, t]);

  // Resolve the queued click in strict priority: failed → cancel; still working
  // → wait; otherwise open. Cancelling on a CHANGED failure nonce (captured at
  // click time) is what makes quiescence safe to trust — a failed blur-save
  // clears its in-flight key and a failed delete-flush restores its rows, so
  // both look exactly like "done" from here. Mirrors InvoiceActions.
  useEffect(() => {
    if (!queued) return;
    if (saveFailureNonce !== queued.atFailureNonce) {
      setQueued(null);
      showToast({ message: queued.action === 'send' ? stableT('quotes.actions.sendCanceledSaveFailed') : stableT('quotes.actions.stoppedSaveFailed'), type: 'error' });
      return;
    }
    if (savePending) return;
    setQueued(null);
    // A copy is made of what is stored, whatever this page shows.
    if (queued.action === 'clone') {
      openClone();
      return;
    }
    // The removal that this very click sent may have taken the last item.
    if (isEmpty) {
      showToast({ type: 'warning', message: queued.action === 'send' ? stableT('quotes.actions.emptyHint') : stableT('quotes.actions.acceptOnBehalf.emptyDraftTitle') });
      return;
    }
    if (queued.action === 'accept') {
      if (!acceptRefused()) setAcceptOpen(true);
      return;
    }
    if (stale) {
      refuseForStale();
      return;
    }
    // The unsaved-field refusal is re-checked here too: the click gate tests
    // savePending FIRST, so a click during a deferred delete queues even while
    // an earlier failed save (its nonce bump already captured at click time)
    // keeps a field dirty. Quiescence cannot clear that field — opening the
    // composer would quote a stale total. Refuse and name the field, exactly
    // as an immediate click would have.
    if (unsavedFieldLabel) {
      refuseForUnsaved();
      return;
    }
    openSend();
  }, [queued, saveFailureNonce, savePending, stale, refuseForStale, unsavedFieldLabel, refuseForUnsaved, openSend, openClone, acceptRefused, isEmpty, stableT]);

  // Escape hatch for a hung save: the queued-open above normally fires within a
  // blur-save round-trip. If the editor is still not quiescent after 10s the
  // request has almost certainly stalled — cancel the queued Send and say so,
  // instead of leaving "Saving changes…" up indefinitely (which at 9pm reads
  // as "the app is broken"). A warning, not an error, and worded as "still
  // saving": failures are handled above, so this path never saw one, and
  // claiming otherwise would assert a failure nobody observed.
  useEffect(() => {
    if (!queued) return;
    const timer = setTimeout(() => {
      setQueued(null);
      showToast({ message: queued.action === 'send' ? stableT('quotes.actions.savingTimeout') : stableT('quotes.actions.stoppedStillSaving'), type: 'warning' });
    }, 10_000);
    return () => clearTimeout(timer);
  }, [queued, stableT]);

  const pressClone = () => {
    if (!savePending) { openClone(); return; }
    setMenuOpen(false);
    menuTriggerRef.current?.focus(); // the entry goes with its menu
    openOnceSaved('clone');
  };

  const cloneGuard = useDiscardGuard({
    dirty: cloneOpen && (cloneTitle !== openedCloneTitle || cloneOrgId !== quote.orgId),
    busy: cloning,
    closesOnHash: false,
    onClose: () => setCloneOpen(false),
  });
  const releaseClone = cloneGuard.release;

  // What the window shows now: a copy that is found late is only opened from the form that asked for it.
  const cloneForm = useRef('');
  cloneForm.current = cloneOpen ? `${cloneOrgId}|${cloneTitle}` : '';
  useEffect(() => () => { cloneForm.current = ''; }, []);

  const clone = useCallback(async () => {
    if (cloning || savePending || lostClone.waiting) return;
    setCloning(true);
    lostClone.clear();
    const pressedAt = Date.now();
    const asked = cloneForm.current;
    const title = cloneTitle.trim();
    const open = (id: string | undefined, drift: QuoteDeviceSetDrift[] | undefined) => {
      showDeviceSetDriftWarning(t, drift?.filter((entry) => entry.reason === 'org_retargeted'), 'retarget');
      setCloneOpen(false);
      releaseClone(); // saved: going to the copy asks nothing
      if (id) void navigateTo(`/billing/quotes/${id}`);
    };
    try {
      // Always send the title — an emptied field means "untitled clone" (the API
      // nulls a blank), not "inherit the source title".
      const result = await runAction<{ data?: { id: string; deviceSetDrift?: QuoteDeviceSetDrift[] } }>({
        request: () => cloneQuote(quote.id, { orgId: cloneOrgId, title }),
        errorFallback: t('quotes.actions.cloneError'),
        successMessage: t('quotes.actions.cloneSuccess'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: requireApiAnswer,
        onUnauthorized: UNAUTHORIZED,
      });
      open(result?.data?.id, result?.data?.deviceSetDrift);
    } catch (err) {
      if (gotNoAnswer(err)) {
        await lostClone.look({
          pressedAt,
          read: () => readNewestDrafts(cloneOrgId),
          matches: isDraftOf(cloneOrgId, title, quote),
          onMissing: () => undefined,
          onFound: (copy) => {
            const message = t('quotes.actions.cloneSuccess');
            // Closed, or another copy is being written in it: the person goes there when they choose.
            if (cloneForm.current !== asked) {
              showToast({ type: 'success', message, action: { label: t('workOnDraft.open'), onClick: () => void navigateTo(`/billing/quotes/${copy.id}`) } });
              return;
            }
            showToast({ type: 'success', message });
            // The lines that the server names in its answer: for another customer they lose their group or site.
            open(copy.id, cloneOrgId === quote.orgId ? [] : lines
              .filter((line) => line.contractLineType && (line.deviceGroupId || line.siteId))
              .map((line) => ({ lineId: line.id, description: line.name ?? line.description ?? '', storedQuantity: line.quantity, liveQuantity: null, reason: 'org_retargeted' })));
          },
        });
        return;
      }
      handleActionError(err, t('quotes.actions.cloneError'));
    } finally {
      setCloning(false);
    }
  }, [cloning, quote, lines, cloneOrgId, cloneTitle, savePending, lostClone, releaseClone, t]);

  // Revise: create a linked draft that will REPLACE this quote when sent.
  // Distinct from Clone, which starts an unrelated quote and leaves this one
  // live. Shared with the declined banner's Revise via useReviseQuote so both
  // entry points mean the same thing.
  const { revise, revising } = useReviseQuote(quote.id, { onStart: () => setMenuOpen(false) });

  const header = variant === 'header';
  // Rail buttons stretch full-width and stack; header buttons size to content and
  // sit in a row. The class fragments below are the only thing the variant changes.
  // ---- undo-send window state ---------------------------------------------
  // A future sendScheduledAt on a draft = a live undo window. The countdown is
  // client-side; at zero we poll the detail until the worker's status flip
  // (draft→sent) lands. A PAST sendScheduledAt on a still-draft quote means
  // the job was lost or rejected at fire time — treated as "not scheduled",
  // which quietly restores the normal Send button.
  const scheduledAtMs = quote.sendScheduledAt ? new Date(quote.sendScheduledAt).getTime() - serverAheadMs : null;
  const [nowMs, setNowMs] = useState(() => Date.now());
  const scheduleLive = isDraft && scheduledAtMs != null && scheduledAtMs > nowMs;
  useEffect(() => {
    if (!isDraft || scheduledAtMs == null) return;
    const tick = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [isDraft, scheduledAtMs]);
  // The server sends what is stored, so a removal that still waits for Undo goes
  // first. Asked with every tick: a line can be removed in the last seconds too.
  const sendsSoon = isDraft && scheduledAtMs != null && Math.abs(scheduledAtMs - nowMs) < 10_000;
  // At window end, re-pull every 2.5s until the flip lands. BullMQ promotes
  // delayed jobs on a ~5s scan, so the flip routinely lands 5-10s AFTER the
  // nominal fire time — a short fixed retry burst misses it (verified live).
  // The effect is keyed on the stable boolean (not nowMs/refresh) so the 1s
  // ticker and detail reloads can't cancel the interval mid-poll; the flip
  // turns windowElapsed false, which is what cleans it up. Bounded at 12
  // polls (~30s) in case the job was lost and no flip ever comes.
  const windowElapsed = isDraft && scheduledAtMs != null && scheduledAtMs <= nowMs;
  const refreshRef = useRef(refresh);
  useEffect(() => { refreshRef.current = refresh; }, [refresh]);
  const firedRef = useRef(false);
  useEffect(() => {
    if (!windowElapsed) { firedRef.current = false; return; }
    if (firedRef.current) return;
    firedRef.current = true;
    refreshRef.current();
    let polls = 0;
    const iv = setInterval(() => {
      if (++polls > 12) { clearInterval(iv); return; }
      refreshRef.current();
    }, 2500);
    return () => clearInterval(iv);
  }, [windowElapsed]);
  // Post-flip honesty: the worker persisted the email outcome; when the
  // countdown's reload lands the draft→sent flip, surface the same honest
  // success/warning the synchronous send used to toast directly.
  const prevStatusRef = useRef(quote.status);
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = quote.status;
    if (prev !== 'draft' || quote.status !== 'sent') return;
    const reason = quote.sendEmailReason;
    if (reason) {
      showToast({
        message: sendEmailWarningMessage(
          t,
          reason,
          orgName,
          quoteShareLinkAvailable(quote, can('quotes', 'send')),
        ),
        type: 'warning',
      });
    } else if (cancelDoubtRef.current?.by !== 'undo') { // Undo says "too late" itself
      showToast({ message: t('quotes.actions.sendSuccess', { orgName }), type: 'success' });
    }
    // Deps list the individual quote fields read here, not `quote` itself:
    // keying on the whole object would re-run on every unrelated field the
    // polling refresh brings in. (The prevStatusRef guard makes a re-run a
    // no-op anyway, but the narrow list keeps that intent explicit.)
  }, [quote.status, quote.sendEmailReason, quote.expiryDate, orgName, can, t]);

  // The customer switcher owns the PATCH, while this shared action surface is
  // the one place that owns lifecycle warnings. After its detail refresh lands,
  // an org-id change plus unresolved stamped descriptors is the persisted form
  // of the server's `reason: 'org_retargeted'` response.
  const prevOrgIdRef = useRef(quote.orgId);
  useEffect(() => {
    const previousOrgId = prevOrgIdRef.current;
    prevOrgIdRef.current = quote.orgId;
    if (previousOrgId === quote.orgId) return;
    // An open message was addressed to the former customer: address it again.
    if (sendOpen) openComposer({ resend: false, prefillTo: [] });
    const retargeted = lines
      .filter((line) => line.contractLineType && line.descriptorUnresolved)
      .map<QuoteDeviceSetDrift>((line) => ({
        lineId: line.id,
        description: line.name ?? line.description ?? '',
        storedQuantity: line.quantity,
        liveQuantity: null,
        reason: 'org_retargeted',
      }));
    showDeviceSetDriftWarning(t, retargeted, 'retarget');
  }, [quote.orgId, lines, t, sendOpen, openComposer]);

  // The read after a send without an answer found that it was sent: close the
  // open message, so that the next press is not a second one.
  // A new schedule counts also where a fast clock here takes it for over.
  const sentAlready = !isDraft || scheduleLive
    || (lostSend && quote.sendScheduledAt != null && quote.sendScheduledAt !== scheduledBefore.current);
  const sentAlreadyRef = useRef(sentAlready);
  useEffect(() => {
    const before = sentAlreadyRef.current;
    sentAlreadyRef.current = sentAlready;
    if (before || !sentAlready || !sendOpen || resendMode) return;
    setSendOpen(false);
    setSendMessage('');
    // Where the customer has it already, the message about the draft that became "sent" says so.
    if (quote.status !== 'sent') showToast({ type: 'warning', message: stableT('quotes.actions.sentMeanwhile') });
  }, [sentAlready, sendOpen, resendMode, quote.status, stableT]);

  /** False when it was refused or not asked: the send may still go out. `retry`: nobody pressed it. */
  const undoSend = useCallback(async (retry = false): Promise<boolean> => {
    if (undoing || sendingNow || (cancelDoubtRef.current && (!cancelDoubtRef.current.read || cancelDoubtRef.current.by === 'send'))) return false;
    setUndoing(true);
    undoAsked.current = true;
    try {
      const result = await runAction<{ data?: { canceled?: boolean } }>({
        request: () => cancelScheduledSend(quote.id),
        errorFallback: t('quotes.actions.undoError'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: requireApiAnswer,
        onUnauthorized: UNAUTHORIZED,
      });
      undoAsked.current = false;
      undoNotice.current?.finish();
      if (result?.data?.canceled && !onPage.current) {
        sayAway(quote.id, { type: 'success', message: t('quotes.actions.undoSuccess') });
      } else if (result?.data?.canceled) {
        setCancelDoubt(null);
        setLastSendOpts(null);
        showToast({ message: t('quotes.actions.undoSuccess'), type: 'success' });
        refresh('done');
      } else {
        await askTheQuote('undo', false);
      }
      return true;
    } catch (err) {
      undoAsked.current = false;
      if (gotNoAnswer(err)) {
        undoNotice.current?.finish();
        await askTheQuote('undo', true, retry);
        return true;
      }
      handleActionError(err, t('quotes.actions.undoError'));
      return false;
    } finally {
      setUndoing(false);
    }
  }, [undoing, sendingNow, quote.id, refresh, askTheQuote, t]);

  // The quote was read: only now is it said what became of the send.
  useEffect(() => {
    if (!cancelDoubt?.read || stale || undoing) return;
    const { by, lost, retry, settled } = cancelDoubt;
    if (by === 'send') {
      if (isDraft && !settled) return; // it may still be sending
      setCancelDoubt(null);
      cancelDoubtRef.current = null;
      if (isDraft) setLastSendOpts(null); // ours was canceled: a schedule is someone else's
      if (isDraft && scheduledAtMs == null) {
        showToast({ message: stableT('quotes.actions.sendNotSent'), type: 'warning' });
      // "Sent" is said by the message about the draft that became it.
      } else if (!isDraft && quote.status !== 'sent') showToast({ message: stableT('quotes.actions.sendNowAlready'), type: 'success' });
      return;
    }
    // Someone else's "Send now" may stand between its cancellation and its send.
    if (isDraft && scheduledAtMs == null && !settled && quote.sendEmailReason !== 'schedule_failed') return;
    // Its time is over and the worker has it: the reads that follow show the end.
    // "Send now" answered by the server is such a case, and the press gets its word at once.
    const withWorker = isDraft && scheduledAtMs != null && !scheduleLive;
    if (withWorker && (by === 'undo' || lost)) return;
    // The server may still be at the cancellation: another look before this is called a failure.
    if (scheduleLive && lost && !settled && !retry) return;
    setCancelDoubt(null);
    cancelDoubtRef.current = null;
    if (isDraft && scheduledAtMs == null) {
      setLastSendOpts(null);
      // A scheduled send that failed has its banner; anything else was canceled.
      if (quote.sendEmailReason !== 'schedule_failed') showToast({ message: stableT('quotes.actions.undoSuccess'), type: 'success' });
    } else if (isDraft && !withWorker) {
      if (retry) void undoSend();
      else showToast({ message: by === 'undo' ? stableT('quotes.actions.undoError') : stableT('quotes.actions.sendNowCancelError'), type: 'warning' });
    } else if (quote.status === 'sent' && (by === 'now' || quote.sendEmailReason)) {
      // Said by the message about the draft that became "sent".
    } else {
      showToast(by === 'undo'
        ? { message: stableT('quotes.actions.undoTooLate'), type: 'warning' }
        : { message: stableT('quotes.actions.sendNowAlready'), type: 'success' });
    }
  }, [cancelDoubt, stale, undoing, isDraft, scheduledAtMs, scheduleLive, quote.status, quote.sendEmailReason, undoSend, stableT]);

  // Until it is decided the quote is read again and again: the seconds of Undo run, and a
  // connection that comes back says nothing by itself.
  const undecided = cancelDoubt?.read === true;
  useEffect(() => {
    if (!undecided) return;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout>;
    const next = () => { timer = setTimeout(() => { tries += 1; void refreshRef.current(); next(); }, tries < 24 ? 2_500 : 30_000); };
    next();
    return () => clearTimeout(timer);
  }, [undecided]);

  // A refused one is on the document again, and the customer would get it:
  // the send is taken back, once. One more try where it was not taken back: after
  // a lost answer the quote says so first.
  const heldBack = useRef(false);
  const undoSendRef = useRef(undoSend);
  undoSendRef.current = undoSend;
  const scheduleLiveRef = useRef(scheduleLive);
  scheduleLiveRef.current = scheduleLive;
  useEffect(() => {
    if (!sendsSoon) { heldBack.current = false; return; }
    if (!savePending) return;
    void sendRemovals?.().then((gone) => {
      if (gone || heldBack.current) return;
      heldBack.current = true;
      void undoSend(true).then((answered) => { if (!answered) setTimeout(() => { if (scheduleLiveRef.current) void undoSendRef.current(); }, 2_000); });
    });
  }, [sendsSoon, savePending, sendRemovals, nowMs, undoSend]);

  // justify-end matters: the full-basis reason hints stretch this container
  // to full width, and without it the buttons drift LEFT whenever a hint shows.
  // `contents`: the record header lays these out in one wrapping row with what stands beside them.
  const layout = header ? 'contents' : 'space-y-2';
  const btnBase = header
    ? 'inline-flex items-center justify-center rounded-md px-3 py-2 text-sm font-medium'
    : 'inline-flex w-full items-center justify-center rounded-md px-4 py-2 text-sm font-medium';

  const canSend = can('quotes', 'send') && isDraft;
  /** "Send now" is at work or lost its answer: the same quote is not offered for sending until that is known. */
  const nowOnWay = sendingNow || cancelDoubt?.by === 'send';
  // Accepting on a customer's behalf is offered for exactly the statuses the
  // server will accept (services/quoteAcceptService.ts): a draft is claimed to
  // sent inline, an expired or declined quote needs Revise instead. Hidden —
  // not disabled — without the permission, matching the other quote actions.
  const canAcceptOnBehalf = can('quotes', 'accept')
    && (quote.status === 'draft' || quote.status === 'sent' || quote.status === 'viewed');
  // Recording the customer's decline (#6634) is the same authority, on the
  // statuses the decline-on-behalf route accepts: a draft was never seen by the
  // customer, so it is deleted rather than declined.
  const canDeclineOnBehalf = can('quotes', 'accept')
    && (quote.status === 'sent' || quote.status === 'viewed');
  const canClone = can('quotes', 'write');
  // Exactly the statuses the server will supersede (SUPERSEDABLE in
  // services/quoteLifecycle.ts). A draft has nothing to replace; accepted and
  // converted are settled; superseded is already retired.
  const canRevise = can('quotes', 'write') && isRevisable(quote.status);
  const canDelete = can('quotes', 'write') && isDraft;
  // Resend and share-link share one gate (see quoteShareLinkAvailable above,
  // which mirrors assertLinkableQuote in services/quoteLifecycle.ts).
  const canShareLink = quoteShareLinkAvailable(quote, can('quotes', 'send'));
  const canResend = canShareLink;

  // Nothing to show (e.g. a viewer on an issued quote) — render no empty container.
  if (!canSend && !can('quotes', 'read') && !canClone && !canDelete && !canResend && !canAcceptOnBehalf && !canDeclineOnBehalf) return null;

  const unsavedHint = (field: string | null) => canSend
    ? t('quotes.actions.unsavedHint', { field })
    : t('quotes.actions.acceptOnBehalf.unsavedHint', { field });
  const keepsHintRoom = header && isDraft && !isEmpty && (canSend || canAcceptOnBehalf);
  const heldHint = cancelDoubt?.lost ? (
    <p
      id={`quote-send-held-hint-${variant}`}
      role="alert"
      data-testid="quote-cancel-not-known"
      className={header ? 'basis-full text-xs text-muted-foreground [grid-area:1/1]' : 'text-center text-xs text-muted-foreground'}
    >
      {cancelDoubt.by === 'send' ? t('quotes.actions.sendNotKnown') : t('quotes.actions.cancelNotKnown')}
    </p>
  ) : (stale ? canResend || (!isEmpty && (canSend || canAcceptOnBehalf)) : (heldReason === 'saving' ? canSend : (canSend || canAcceptOnBehalf) && heldReason) && !isEmpty) && (
    // Same placement rules as the empty-quote hint below: the user must be
    // able to SEE why the money-button is held, not just hover for it.
    // Two reasons, two messages — "Saving changes…" over a field that
    // already gave up is advice the user can follow indefinitely.
    <p
      id={`quote-send-held-hint-${variant}`}
      data-testid={heldReason === 'stale' ? 'quote-actions-stale-hint' : heldReason === 'saving' ? 'quote-send-saving-hint' : 'quote-send-unsaved-hint'}
      className={header ? 'basis-full text-xs text-muted-foreground [grid-area:1/1]' : 'text-center text-xs text-muted-foreground'}
    >
      {heldReason === 'stale' ? t('quotes.actions.staleHint')
        : heldReason === 'saving' ? t('quotes.actions.savingHint')
        : unsavedHint(unsavedFieldLabel)}
    </p>
  );

  return (
    <>
      <div className={layout} data-testid={`quote-actions-${variant}`}>
        {/* Send a draft proposal: emails the customer's billing contact with
            the PDF + a public accept link, and flips draft→sent. (The quote
            number already exists — it's minted at creation, by contract.)
            Gated on quotes:send; only a draft can be sent. An empty quote can't. */}
        {canSend && scheduleLive && (
          <>
            {/* The ticking chip is aria-hidden: with role="status" it announced
                every second of the 30s window to screen readers. The one-shot
                announcement lives in the always-mounted live region below. */}
            <span
              className="inline-flex items-center gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm font-medium text-warning-foreground dark:text-warning"
              data-testid="quote-send-countdown"
              aria-hidden="true"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              {t('quotes.actions.sendingIn', { seconds: Math.min(SEND_WINDOW_S, Math.max(0, Math.ceil(((scheduledAtMs ?? 0) - nowMs) / 1000))) })}
            </span>
            {/* Power path: cancel the delayed job and dispatch the composed
                email immediately — batching ten quotes shouldn't cost five
                minutes of countdowns. Offered only in the session that
                composed the send (lastSendOpts survives no reload). */}
            {lastSendOpts && (
              <button
                type="button"
                onClick={() => void sendNow()}
                aria-disabled={stale || sendingNow || undoing || cancelDoubt !== null || undefined}
                aria-describedby={stale || cancelDoubt?.lost ? `quote-send-held-hint-${variant}` : undefined}
                title={stale && !cancelDoubt?.lost ? t('quotes.actions.staleHint') : undefined}
                data-testid="quote-send-now"
                className={`${btnBase} border font-medium hover:bg-muted disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50`}
              >
                {sendingNow ? t('quotes.actions.sending') : t('quotes.actions.sendNow')}
              </button>
            )}
            <button
              type="button"
              onClick={() => void undoSend()}
              // Not `disabled` while it waits: the keyboard stays on it, and it says why it waits.
              aria-disabled={undoing || sendingNow || (cancelDoubt !== null && (!cancelDoubt.read || cancelDoubt.by === 'send')) || undefined}
              aria-describedby={cancelDoubt?.lost ? `quote-send-held-hint-${variant}` : undefined}
              data-testid="quote-send-undo"
              className={`${btnBase} border font-medium hover:bg-muted disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50`}
            >
              {t('quotes.actions.undoSend')}
            </button>
          </>
        )}
        {/* One-shot SR announcement of the undo window (text appears when the
            schedule goes live, announced once) — mounted unconditionally so
            the live region exists before its content changes. */}
        <span role="status" className="sr-only" data-testid="quote-send-countdown-sr">
          {canSend && scheduleLive ? t('quotes.actions.sendScheduled', { orgName }) : ''}
        </span>
        {canSend && !scheduleLive && (
          <button
            type="button"
            onClick={() => {
              if (stale || nowOnWay) return;
              // During savePending the click's job is the prerequisite: the
              // click itself blurs the dirty field (starting its save); queue
              // the composer to open the moment the editor goes quiescent —
              // one click to the money moment, never a dead one. Deferred
              // deletions (undo grace window) flush now for the same reason.
              if (savePending) { openOnceSaved('send'); return; }
              // A field that already failed to save will never go quiet on its
              // own — say which one instead of parking the click forever.
              if (unsavedFieldLabel) { refuseForUnsaved(); return; }
              openSend();
            }}
            disabled={sending || isEmpty}
            // Not `disabled` on an old page: the keyboard reaches it and hears why it waits.
            aria-disabled={stale || nowOnWay || undefined}
            // Tie the disabled button to the visible hint below (rendered in both
            // variants) so AT announces the reason when the button takes focus.
            aria-describedby={
              isEmpty ? `quote-send-empty-hint-${variant}`
                : heldReason || nowOnWay ? `quote-send-held-hint-${variant}`
                : undefined
            }
            title={
              isEmpty ? t('quotes.actions.emptyHint')
                : sendingNow ? t('quotes.actions.sending')
                : nowOnWay ? t('quotes.actions.sendNotKnown')
                : heldReason === 'stale' ? t('quotes.actions.staleHint')
                : heldReason === 'saving' ? t('quotes.actions.savingTitle')
                : heldReason === 'unsaved' ? t('quotes.actions.unsavedTitle', { field: unsavedFieldLabel })
                : undefined
            }
            data-testid="quote-send"
            className={`${btnBase} relative bg-primary text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50`}
          >
            {/* Overlay spinner: the label fades under a dead-centered spinner.
                The label always defines the button's size and sits truly
                centered — the earlier reserved-slot approach kept the width
                stable but left the text permanently off-center.
                A spinner promises forthcoming completion, so it renders only
                while something WILL complete: an in-flight send or a queued
                click awaiting quiescence. Spinning on bare `savePending` meant a
                field left dirty by a failed save spun forever. */}
            {(sending || sendingNow || queued?.action === 'send') && <QueuedSpinner />}
            <span className={sending || sendingNow || queued?.action === 'send' ? 'opacity-30' : ''}>
              {t('quotes.actions.sendProposal')}
            </span>
          </button>
        )}
        {/* Record an agreement that arrived outside the portal. Secondary
            styling beside Send: it is the path taken when the customer said yes
            by phone or on a PO, not the everyday one — and it issues an invoice
            on the spot, so it must never be the button reached for by reflex. */}
        {canAcceptOnBehalf && (
          <button
            type="button"
            onClick={() => (savePending ? openOnceSaved('accept') : setAcceptOpen(true))}
            // An item-less quote has nothing to accept (#9963): the server
            // refuses it (422 QUOTE_EMPTY) rather than issue a $0 invoice, so
            // say why here instead of opening a dialog that can only fail.
            // Held on an old page and by a field that could not be saved: it issues an invoice
            // for the customer and the lines of the server, not for the ones shown. Behind
            // a save, or a removal that waits for Undo, the click waits, as Send does.
            disabled={isEmpty || heldReason === 'stale' || heldReason === 'unsaved'}
            aria-busy={queued?.action === 'accept' || undefined}
            aria-describedby={!isEmpty && heldReason && heldReason !== 'saving' ? `quote-send-held-hint-${variant}` : undefined}
            title={!isEmpty ? (heldReason === 'stale' ? t('quotes.actions.staleHint')
              : heldReason === 'unsaved' ? t('quotes.actions.acceptOnBehalf.unsavedHint', { field: unsavedFieldLabel })
              : undefined)
              : isDraft ? t('quotes.actions.acceptOnBehalf.emptyDraftTitle')
              : t('quotes.actions.acceptOnBehalf.emptySentTitle')}
            data-testid="quote-accept-on-behalf"
            className={`${btnBase} relative border hover:bg-muted disabled:opacity-50`}
          >
            {queued?.action === 'accept' && <QueuedSpinner />}
            <span className={queued?.action === 'accept' ? 'opacity-30' : ''}>{t('quotes.actions.acceptOnBehalf.button')}</span>
          </button>
        )}
        {/* Declining on behalf is a consequential, customer-facing decision —
            give it the same destructive treatment as other destructive
            actions in billing (e.g. quote-delete-open below) so it never
            reads as a twin of Accept on behalf beside it. */}
        {canDeclineOnBehalf && (
          <button
            type="button"
            onClick={() => setDeclineOpen(true)}
            data-testid="quote-decline-on-behalf"
            className={`${btnBase} border border-destructive/40 text-destructive hover:bg-destructive/10`}
          >
            {t('quotes.actions.declineOnBehalf.button')}
          </button>
        )}
        {/* Re-send is the primary action on an already-sent quote — the slot the
            Send button occupies on a draft — so in the header it's a button, not
            a buried menu item. It opens the same composer, prefilled with the
            addresses the quote already went to. */}
        {canResend && (
          <button
            type="button"
            onClick={() => { if (!stale) openResend(); }}
            disabled={sending}
            aria-disabled={stale || undefined}
            aria-describedby={stale ? `quote-send-held-hint-${variant}` : undefined}
            title={stale ? t('quotes.actions.staleHint') : undefined}
            data-testid="quote-resend"
            className={`${btnBase} border hover:bg-muted disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50`}
          >
            {t('quotes.actions.resend')}
          </button>
        )}
        {/* In the rail the secondary actions stack as full-width buttons; in the
            header they fold into the kebab menu below so the cluster stays a
            stable Send + Download + ⋯ row that doesn't wrap awkwardly. */}
        {!header && canShareLink && (
          <button
            type="button"
            onClick={() => void copyShareLink()}
            disabled={copyingLink}
            data-testid="quote-copy-share-link"
            className={`${btnBase} border hover:bg-muted disabled:opacity-50`}
          >
            {copyingLink ? t('quotes.actions.copyingShareLink') : t('quotes.actions.copyShareLink')}
          </button>
        )}
        {!header && canRevise && (
          <button
            type="button"
            onClick={() => void revise()}
            disabled={revising || savePending}
            title={savePending ? t('quotes.actions.cloneSavingTitle') : undefined}
            data-testid="quote-revise"
            className={`${btnBase} border hover:bg-muted disabled:opacity-50`}
          >
            {revising ? t('quotes.actions.revising') : t('quotes.actions.reviseQuote')}
          </button>
        )}
        {!header && canClone && (
          <button
            type="button"
            onClick={pressClone}
            disabled={cloning}
            aria-busy={queued?.action === 'clone' || undefined}
            data-testid="quote-clone"
            className={`${btnBase} border hover:bg-muted disabled:opacity-50`}
          >
            {cloning ? t('quotes.actions.cloning') : t('quotes.actions.cloneQuote')}
          </button>
        )}
        {/* PDF download is a read affordance (quotes has no dedicated export
            permission), so it's gated on quotes:read. */}
        {can('quotes', 'read') && (
          <button
            type="button"
            onClick={() => void downloadPdf()}
            disabled={busy}
            data-testid="quote-download-pdf"
            className={`${btnBase} border hover:bg-muted disabled:opacity-50`}
          >
            {t('quotes.actions.downloadPdf')}
          </button>
        )}
        {!header && canDelete && (
          <button
            type="button"
            onClick={() => setDelOpen(true)}
            data-testid="quote-delete-open"
            className={`${btnBase} border border-destructive/40 text-destructive hover:bg-destructive/10`}
          >
            {t('quotes.actions.deleteDraft')}
          </button>
        )}
        {header && (canClone || canDelete || canShareLink) && (
          <div className="relative" ref={menuRef}>
            <button
              ref={menuTriggerRef}
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label={t('quotes.actions.moreActions')}
              title={t('quotes.actions.moreActions')}
              data-testid="quote-actions-menu"
              className="inline-flex items-center justify-center rounded-md border px-2.5 py-2 text-sm font-medium hover:bg-muted"
            >
              {queued?.action === 'clone'
                ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                : <MoreHorizontal className="h-4 w-4" aria-hidden="true" />}
            </button>
            {menuOpen && (
              <div
                role="menu"
                ref={menuListRef}
                onKeyDown={onMenuListKeyDown}
                data-testid="quote-actions-menu-list"
                className="absolute right-0 top-full z-20 mt-1 w-44 rounded-md border bg-card py-1 shadow-lg"
              >
                {canShareLink && (
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    onClick={() => void copyShareLink()}
                    disabled={copyingLink}
                    data-testid="quote-copy-share-link"
                    className="block w-full px-3 py-2 text-left text-sm hover:bg-muted focus:bg-muted focus:outline-hidden disabled:opacity-50"
                  >
                    {copyingLink ? t('quotes.actions.copyingShareLink') : t('quotes.actions.copyShareLink')}
                  </button>
                )}
                {canRevise && (
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    onClick={() => void revise()}
                    disabled={revising || savePending}
                    title={savePending ? t('quotes.actions.cloneSavingTitle') : undefined}
                    data-testid="quote-revise"
                    className="block w-full px-3 py-2 text-left text-sm hover:bg-muted focus:bg-muted focus:outline-hidden disabled:opacity-50"
                  >
                    {revising ? t('quotes.actions.revising') : t('quotes.actions.reviseQuote')}
                  </button>
                )}
                {canClone && (
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    onClick={pressClone}
                    disabled={cloning}
                    data-testid="quote-clone"
                    className="block w-full px-3 py-2 text-left text-sm hover:bg-muted focus:bg-muted focus:outline-hidden disabled:opacity-50"
                  >
                    {cloning ? t('quotes.actions.cloning') : t('quotes.actions.cloneQuote')}
                  </button>
                )}
                {canDelete && (
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    onClick={() => { setMenuOpen(false); setDelOpen(true); }}
                    data-testid="quote-delete-open"
                    className="block w-full px-3 py-2 text-left text-sm text-destructive hover:bg-destructive/10 focus:bg-destructive/10 focus:outline-hidden"
                  >
                    {t('quotes.actions.deleteDraft')}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        {canSend && isEmpty && (
          // Visible in BOTH variants — a sighted keyboard user (or anyone not
          // hovering for the title tooltip) needs to see WHY the highest-stakes
          // button is disabled. Rendered LAST so in the header row it takes a
          // full-width basis and wraps onto its own line BELOW the whole action
          // cluster (never inline between buttons, which would drag the cluster
          // into the page centre).
          <p
            id={`quote-send-empty-hint-${variant}`}
            data-testid="quote-send-empty-hint"
            className={header ? 'basis-full text-xs text-muted-foreground' : 'text-center text-xs text-muted-foreground'}
          >
            {t('quotes.actions.emptyHint')}
          </p>
        )}
        {keepsHintRoom ? (
          // The line comes and goes with every save, and the document under this
          // head must not jump with it: a usual sentence holds the place, unseen. A very
          // long line name or the stale message can still need a line more.
          // `w-0 min-w-full -mr-2`: a row of its own that does not make the buttons' box
          // wider, neither by its words nor by the gap (`gap-2`) before it.
          <div className="-mr-2 grid w-0 min-w-full text-xs text-muted-foreground" data-testid="quote-send-hint-room">
            <span className="invisible [grid-area:1/1]" aria-hidden="true">{unsavedHint(t('quotes.editor.terms.title'))}</span>
            {heldHint}
          </div>
        ) : heldHint}
      </div>

      {/* Send composer — a lightweight email-client dialog. To is prefilled from
          the org billing contact (best-effort; Send blocks until a valid To),
          Subject left blank means the server default, and the partner's email
          signature / Stripe-connect status are support data loaded only under a
          partner-scoped session (not because the endpoints reject org tokens). */}
      <Dialog
        open={sendOpen}
        onClose={sendGuard.requestClose}
        title={resendMode ? t('quotes.actions.resendConfirm.title') : t('quotes.actions.sendConfirm.title')}
        labelledBy="quote-send-dialog-title"
        maxWidth="xl"
        className="p-6"
      >
        <h3 id="quote-send-dialog-title" className="text-base font-semibold text-foreground">
          {resendMode ? t('quotes.actions.resendConfirm.title') : t('quotes.actions.sendConfirm.title')}
        </h3>
        {/* Send summary + irreversibility copy carried over from the old confirm
            step. A re-send gets its own line: nothing about the quote changes,
            and the customer gets the SAME link — the irreversibility warning
            would be simply untrue there. */}
        <p className="mt-1 text-sm text-muted-foreground">
          {resendMode
            ? t('quotes.actions.resendConfirm.message', { orgName })
            : t('quotes.actions.sendConfirm.message', {
                orgName,
                amount: formatMoney(quote.dueOnAcceptanceTotal ?? quote.oneTimeTotal, currency),
              })}
        </p>
        {/* A revision send is not an ordinary send: it retires the parent and
            revokes the link the customer is currently holding. Nothing else in
            this dialog says so, and it is not undoable. */}
        {!resendMode && revisionOf && (
          <p className="mt-2 flex items-start gap-1 rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-xs text-warning-foreground dark:text-warning" data-testid="quote-send-revision-warning">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
            <span>{t('quotes.actions.sendConfirm.revisionWarning', { number: revisionOf.quoteNumber ?? '' })}</span>
          </p>
        )}
        {zeroTotal && (
          <p className="mt-2 rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-xs text-warning-foreground dark:text-warning" data-testid="quote-send-zero-warning">
            {t('quotes.actions.sendConfirm.zeroTotalWarning', { zero: formatMoney(0, quote.currencyCode) })}
          </p>
        )}
        {/* Non-blocking: an incomplete profit estimate never disables Send (a
            tech may genuinely not know every cost yet) — it's a heads-up, not a
            gate. Reuses MarginPanel's own copy (billingUi.margin.missingCost) so
            the wording can't drift between the rail and this dialog. */}
        {canSeeMargin && showMarginPref && profit.linesMissingCost > 0 && (
          <p className="mt-2 flex items-start gap-1 rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-xs text-warning-foreground dark:text-warning" data-testid="quote-send-missing-cost-notice">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
            <span>{t('billingUi.margin.missingCost', { count: profit.linesMissingCost })}</span>
          </p>
        )}

        {!resendMode && noPartNumberCount > 0 && (
          <p className="mt-2 flex items-start gap-1 rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-xs text-warning-foreground dark:text-warning" data-testid="quote-send-no-part-number-warning">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
            <span>{t('quotes.actions.sendConfirm.noPartNumberWarning', { count: noPartNumberCount })}</span>
          </p>
        )}

        {/* Envelope fields: label-left rows in one bordered box, like a mail client. */}
        <div className="mt-4 divide-y rounded-md border">
          <div className="flex items-center gap-2 px-3">
            <label htmlFor="quote-send-to" className="w-16 shrink-0 text-sm text-muted-foreground">
              {t('quotes.actions.sendConfirm.toLabel')}
            </label>
            <input
              ref={toInputRef}
              id="quote-send-to"
              type="text"
              value={sendTo}
              onChange={(e) => { setSendTo(e.target.value); setToMissing(false); }}
              disabled={sending}
              placeholder={t('quotes.actions.sendConfirm.toPlaceholder')}
              aria-invalid={toError != null}
              data-testid="quote-send-to"
              className="min-w-0 flex-1 rounded-sm border-0 bg-transparent py-2 text-sm focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
            />
            {!ccOpen && (
              <button
                type="button"
                onClick={() => setCcOpen(true)}
                data-testid="quote-send-cc-toggle"
                className="shrink-0 text-sm text-muted-foreground hover:text-foreground hover:underline"
              >
                {t('quotes.actions.sendConfirm.ccToggle')}
              </button>
            )}
          </div>
          {ccOpen && (
            <div className="flex items-center gap-2 px-3">
              <label htmlFor="quote-send-cc" className="w-16 shrink-0 text-sm text-muted-foreground">
                {t('quotes.actions.sendConfirm.ccLabel')}
              </label>
              <input
                id="quote-send-cc"
                type="text"
                value={sendCc}
                onChange={(e) => setSendCc(e.target.value)}
                disabled={sending}
                aria-invalid={ccError != null}
                data-testid="quote-send-cc"
                className="min-w-0 flex-1 rounded-sm border-0 bg-transparent py-2 text-sm focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
              />
            </div>
          )}
          <div className="flex items-center gap-2 px-3">
            <label htmlFor="quote-send-subject" className="w-16 shrink-0 text-sm text-muted-foreground">
              {t('quotes.actions.sendConfirm.subjectLabel')}
            </label>
            <input
              id="quote-send-subject"
              type="text"
              value={sendSubject}
              maxLength={200}
              onChange={(e) => setSendSubject(e.target.value)}
              disabled={sending}
              // The placeholder mirrors the server default so leaving the field
              // blank is a visible, deliberate choice — not a missing subject.
              // Same branches as the API's defaultSubject('quote_send'): a saved
              // template subject wins; else "<title> — proposal from <partner>",
              // or "Proposal <number> from <partner>" for an untitled quote.
              placeholder={(() => {
                if (hasCustomSubject) return t('quotes.actions.sendConfirm.subjectPlaceholderTemplate');
                const partner = partnerName ?? t('quotes.actions.sendConfirm.subjectPartnerFallback');
                const title = quote.title?.trim();
                if (title) return t('quotes.actions.sendConfirm.subjectPlaceholderTitled', { title, partner });
                return quote.quoteNumber
                  ? t('quotes.actions.sendConfirm.subjectPlaceholder', { number: quote.quoteNumber, partner })
                  : t('quotes.actions.sendConfirm.subjectPlaceholderNoNumber', { partner });
              })()}
              data-testid="quote-send-subject"
              className="min-w-0 flex-1 rounded-sm border-0 bg-transparent py-2 text-sm focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
            />
          </div>
        </div>
        {toPrefillMissing && toParsed.emails.length === 0 && !toError && (
          // The org lookup confirmed no billing contact exists — say WHY the To
          // field is empty and link the fix, instead of demanding an address
          // from memory.
          <p className="mt-1 text-xs text-muted-foreground" data-testid="quote-send-to-no-contact">
            <Trans
              i18nKey="quotes.actions.sendConfirm.noBillingContactHint"
              t={t}
              // #billing, not the bare org route: the billing-contact field
              // lives under that tab and OrgSettingsPage defaults to General, so
              // an undeep link drops the user on a page with no visible field —
              // exactly the fix this hint promises to point at.
              components={{ orgLink: canEditOrg ? <a href={`/settings/organizations/${quote.orgId}#billing`} className="underline hover:text-foreground" /> : <span /> }}
            />
          </p>
        )}
        {toError && (
          <p id="quote-send-to-error" className="mt-1 text-xs text-destructive" data-testid="quote-send-to-error">{toError}</p>
        )}
        {toMissing && !toError && (
          <p id="quote-send-to-missing" className="mt-1 text-xs text-destructive" data-testid="quote-send-to-missing">
            {t('quotes.actions.sendConfirm.recipientRequired')}
          </p>
        )}
        {ccError && (
          <p className="mt-1 text-xs text-destructive" data-testid="quote-send-cc-error">{ccError}</p>
        )}

        <label className="mt-4 block">
          <span className="mb-1 block text-sm font-medium text-foreground">
            {t('quotes.actions.sendConfirm.messageLabel')}
          </span>
          <textarea
            value={sendMessage}
            onChange={(e) => setSendMessage(e.target.value)}
            rows={3}
            maxLength={2000}
            disabled={sending}
            placeholder={t('quotes.actions.sendConfirm.messagePlaceholder')}
            data-testid="quote-send-message"
            className="w-full resize-y rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
          />
        </label>
        {signature && (
          <div className="mt-2 rounded-md bg-muted/50 px-3 py-2" data-testid="quote-send-signature-preview">
            <p className="text-xs font-medium text-muted-foreground">
              {t('quotes.actions.sendConfirm.signaturePreviewLabel')}
            </p>
            <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] text-xs text-muted-foreground">{signature}</p>
          </div>
        )}

        <label className="mt-3 flex items-center gap-2 text-sm text-foreground">
          <input
            type="checkbox"
            checked={includePdf}
            onChange={(e) => setIncludePdf(e.target.checked)}
            disabled={sending}
            data-testid="quote-send-include-pdf"
          />
          {t('quotes.actions.sendConfirm.includePdfLabel')}
        </label>

        {/* Payment visibility: a deposit the customer can't pay online is a loud
            warning; no-deposit-no-Stripe is only a muted heads-up. A null status
            (still loading / org scope / fetch failed) shows neither. */}
        {hasDeposit && stripeStatus === 'disconnected' && (
          <div
            className="mt-3 flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-warning-foreground dark:text-warning"
            data-testid="quote-send-payment-warning"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            {/* "Connect Stripe" is a real link, not directions to retype — the
                fix is one click away from the moment the gap is discovered.
                Who may not connect it reads the same words without the link.
                A tab of its own: what is typed here is stored nowhere. */}
            <span>
              <Trans
                i18nKey="quotes.actions.sendConfirm.paymentWarningDeposit"
                t={t}
                components={{ integrationsLink: canConnectPayments ? <a href="/integrations#stripe" target="_blank" rel="noopener noreferrer" className="underline hover:opacity-80" /> : <span /> }}
              />
            </span>
          </div>
        )}
        {!hasDeposit && stripeStatus === 'disconnected' && (
          <p className="mt-2 text-xs text-muted-foreground" data-testid="quote-send-payment-note">
            <Trans
              i18nKey="quotes.actions.sendConfirm.paymentNoteNoStripe"
              t={t}
              components={{ integrationsLink: canConnectPayments ? <a href="/integrations#stripe" target="_blank" rel="noopener noreferrer" className="underline hover:text-foreground" /> : <span /> }}
            />
          </p>
        )}
        {stripeStatus === 'connected' && (
          <p className="mt-2 text-xs text-muted-foreground" data-testid="quote-send-payment-enabled">
            {t('quotes.actions.sendConfirm.paymentEnabled')}
          </p>
        )}
        {/* Warn-don't-block (#3777): the quote's currency differs from the
            account's cached settlement currency. Amber info only — Send stays
            armed; the warning is precomputed by the API from its own cache. */}
        {/* Unknown is NOT "matches" (#3777 review F6): a connection that predates
            the currency cache, or an account Stripe reports no default for, gets
            an explicit "refresh required" note rather than silence. */}
        {currencyWarning?.code === 'STRIPE_ACCOUNT_CURRENCY_UNKNOWN' && (
          <p
            className="mt-2 text-xs text-muted-foreground"
            role="status"
            data-testid="quote-stripe-currency-unknown"
          >
            {t('quotes.actions.currencyUnknown', { documentCurrency: currencyWarning.documentCurrency })}
          </p>
        )}
        {currencyWarning?.code === 'CURRENCY_DIFFERS_FROM_STRIPE_ACCOUNT' && (
          <div
            className="mt-2 flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-300"
            role="status"
            data-testid="quote-stripe-currency-warning"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              {t('quotes.actions.currencyMismatch', {
                documentCurrency: currencyWarning.documentCurrency,
                accountCurrency: currencyWarning.accountCurrency,
              })}
            </span>
          </div>
        )}

        {(lostSend || (stale && !sending)) && (
          <div className="mt-4" id="quote-send-stale-reason">
            {stale || sending ? (
              <ReadFailed variant="warning" testId="quote-send-stale" message={lostSend ? t('quotes.actions.sendNotKnown') : t('quotes.actions.staleHint')} onRetry={() => refresh()} retrying={sending} />
            ) : (
              <p role="alert" data-testid="quote-send-lost" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-foreground dark:text-warning">
                {resendMode ? t('quotes.actions.resendNotKnown') : t('quotes.actions.sendNotSent')}
              </p>
            )}
          </div>
        )}

        <div className="mt-6 flex justify-end gap-3">
          <button
            type="button"
            onClick={sendGuard.requestClose}
            disabled={sending}
            className="rounded-md border px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            onClick={() => void send()}
            // Not `disabled`: the keyboard stays on it, and it says why it waits.
            aria-disabled={sending || stale || undefined}
            aria-describedby={stale || lostSend ? 'quote-send-stale-reason' : toMissing ? 'quote-send-to-missing' : toError ? 'quote-send-to-error' : undefined}
            data-testid="quote-send-confirm"
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            {sending
              ? t('quotes.actions.sending')
              : resendMode
                ? t('quotes.actions.resend')
                : noPartNumberCount > 0 ? t('quotes.actions.sendConfirm.sendAnyway') : t('quotes.actions.sendProposal')}
          </button>
        </div>
      </Dialog>
      {/* Mounted only when the action is offered, so a viewer without
          quotes:accept never renders it. */}
      {canAcceptOnBehalf && (
        <AcceptOnBehalfDialog
          open={acceptOpen}
          onClose={() => setAcceptOpen(false)}
          quote={quote}
          lines={lines}
          recipients={recipients}
          autoEmailInvoiceOnAccept={detail.autoEmailInvoiceOnAccept}
          emailConfigured={detail.emailConfigured}
          refused={acceptRefused}
          onDocumentDone={onDocumentDone}
          onAccepted={() => { setAcceptOpen(false); refresh('done'); }}
        />
      )}
      {canDeclineOnBehalf && (
        <DeclineOnBehalfDialog
          open={declineOpen}
          onClose={() => setDeclineOpen(false)}
          quote={quote}
          onDeclined={() => { setDeclineOpen(false); onDocumentDone?.(); refresh('done'); }}
        />
      )}
      <ConfirmDialog
        open={delOpen}
        onClose={() => setDelOpen(false)}
        onConfirm={() => void remove()}
        isLoading={deleting}
        title={t('quotes.actions.deleteConfirm.title')}
        message={t('quotes.actions.deleteConfirm.message')}
        confirmLabel={t('quotes.actions.deleteDraft')}
        confirmTestId="quote-delete-confirm"
      />
      {/* Clone dialog: pick the company the new draft is for (defaults to the
          source quote's company) and a title (defaults to "Clone of …"). */}
      <Dialog
        open={cloneOpen}
        onClose={cloneGuard.requestClose}
        title={t('quotes.actions.cloneDialog.title')}
        labelledBy="quote-clone-dialog-title"
        maxWidth="md"
        className="p-6"
      >
        <h3 id="quote-clone-dialog-title" className="text-base font-semibold text-foreground">
          {t('quotes.actions.cloneDialog.title')}
        </h3>
        <p className="mt-1 text-sm text-muted-foreground">{t('quotes.actions.cloneDialog.message')}</p>
        <div className="mt-4 space-y-3">
          {/* A <div>, NOT a <label>: OrgCombobox renders its popover inline, so a
              label wrapper would make the trigger its implicit control and a
              click anywhere on the popover's own chrome (padding, cap note, the
              no-results text) would forward to the trigger and close the picker
              mid-search. The combobox carries its own aria-label. */}
          <div className="block">
            <span className="mb-1 block text-sm font-medium text-foreground">
              {t('quotes.actions.cloneDialog.companyLabel')}
            </span>
            {/* Typeahead, not a native select: an MSP with 150 orgs needs to
                search for the clone target, not scroll a browser list. */}
            <OrgCombobox
              options={orgOptions}
              value={cloneOrgId}
              onSelect={setCloneOrgId}
              disabled={cloning}
              label={t('quotes.actions.cloneDialog.companyLabel')}
              testId="quote-clone-org"
            />
          </div>
          {cloneOrgId !== quote.orgId && (
            <p className="text-xs text-muted-foreground" data-testid="quote-clone-retarget-hint">
              {t('quotes.actions.cloneDialog.retargetHint')}
            </p>
          )}
          <label className="block">
            <span className="mb-1 block text-sm font-medium text-foreground">
              {t('quotes.actions.cloneDialog.titleLabel')}
            </span>
            <input
              type="text"
              value={cloneTitle}
              maxLength={200}
              onChange={(e) => setCloneTitle(e.target.value)}
              disabled={cloning}
              placeholder={t('quotes.editor.title.placeholder')}
              data-testid="quote-clone-title"
              className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
            />
          </label>
          <LostDraftNotice lost={lostClone} id="quote-clone-lost" />
        </div>
        <div className="mt-6 flex justify-end gap-3">
          <button
            type="button"
            onClick={cloneGuard.requestClose}
            disabled={cloning}
            className="rounded-md border px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            onClick={() => void clone()}
            disabled={savePending}
            // Not `disabled`: the keyboard stays on it, and it says why it waits.
            aria-disabled={cloning || lostClone.waiting || undefined}
            aria-describedby={lostClone.waiting ? 'quote-clone-lost' : undefined}
            data-testid="quote-clone-confirm"
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            {cloning ? t('quotes.actions.cloning') : t('quotes.actions.cloneDialog.confirm')}
          </button>
        </div>
      </Dialog>
      {cloneGuard.discardDialog}
      {sendGuard.discardDialog}
    </>
  );
}
