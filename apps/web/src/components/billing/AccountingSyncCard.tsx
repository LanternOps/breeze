import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle2, Clock, Loader2 } from 'lucide-react';
import '../../lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import type { AccountingPushAnswer, AccountingPushQuestion } from '@breeze/shared';
import { ActionError, runAction, handleActionError } from '../../lib/runAction';
import { formatDateTime } from '@/lib/dateTimeFormat';
import type { AccountingSyncSummary, InvoiceStatus } from './invoiceTypes';
import AccountingPushQuestionDialog, { useAccountingQuestionText, type AccountingQuestionInvoice } from './AccountingPushQuestionDialog';
import { ACCOUNTING_PROVIDER_NAMES, accountingPath, type AccountingProviderId } from '../../lib/accountingProviders';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

interface Props {
  /** The provider the push goes to: the mapping row's own provider when one
   *  exists, else the partner's active invoice-push-capable connection. `null`
   *  when neither is known to this caller — that hides ONLY the push action;
   *  status rendering and the post-Issue watch behave exactly as without it. */
  provider: AccountingProviderId | null;
  invoiceId: string;
  /**
   * The API's `accountingSync` field. `null` means that no mapping row is
   * visible: never pushed (push mode "manual"), no connection, or the caller
   * cannot see the row. In the last two `provider` is null as well, and the
   * card renders nothing; with a provider the invoice was never pushed and can
   * be pushed from here. `undefined` is an older API that says nothing.
   */
  sync: AccountingSyncSummary | null | undefined;
  /**
   * The invoice's own lifecycle status (#4544). A void invoice is not
   * reflected in `sync` at all — the mapping row can still read 'synced' or
   * 'error' from before the void — so the card needs this independently to
   * hide the push affordance on a voided invoice.
   */
  invoiceStatus: InvoiceStatus;
  /**
   * When the invoice row was last written, used ONLY to decide whether a fresh
   * mount should arm the live sync watch (see `shouldWatchOnMount`).
   *
   * The detail payload carries no issue timestamp: `issueDate` is a DATE (day
   * precision) and `sentAt` is null for a plain Issue that sent no email, so
   * the caller passes the invoice row's `updatedAt`, which the issue write
   * bumps. It is a proxy, deliberately: any other write in the last 90s (an
   * inline due-date edit, say) also reads as "recent", which at worst costs a
   * pending-row invoice one poll window and never shows a wrong status.
   *
   * Optional because `updatedAt` is not declared on the web's InvoiceSummary
   * today — an older payload can omit it, and a missing timestamp means no
   * mount watch rather than a watch armed on a guess.
   */
  invoiceTouchedAt?: string | null;
  /** What Breeze shows next to an invoice it found in the accounting system. */
  invoice?: AccountingQuestionInvoice;
  /** `can('invoices','write')`. The push route also wants accounting:manage; `provider` is null without it. */
  canPush: boolean;
  /**
   * Refetch the invoice so the card re-renders off the persisted mapping row.
   * May return a promise (InvoiceWorkspace's `reload` does); the watch awaits
   * it so a slow refetch never has a second one stacked behind it.
   */
  onChanged: () => void | Promise<void>;
}

/** Pushing is a remedy only for a row that is not (successfully) in QuickBooks
 *  yet. `synced_with_tax_variance` IS synced — QuickBooks simply computed a
 *  different tax total — so re-pushing would just re-send identical content.
 *  Does NOT account for a voided invoice or a remote-deleted mapping (#4544)
 *  — those are independent blockers layered on top by the caller, so this
 *  stays a pure function of `syncStatus` alone. */
function isPushable(status: AccountingSyncSummary['syncStatus']): boolean {
  return status === 'pending' || status === 'error';
}

/** The QuickBooks push is asynchronous: `/invoices/:id/issue` (auto push mode)
 *  and `/accounting/:provider/invoices/:id/push` both return as soon as the
 *  job is enqueued, and the worker lands a beat later. Anything below is a
 *  settled outcome — the watch stops the moment the refetched mapping row
 *  reads one of them. */
function isSettled(status: AccountingSyncSummary['syncStatus']): boolean {
  return status === 'synced' || status === 'synced_with_tax_variance' || status === 'error';
}

/** The states in which the server pushes an invoice (`PUSHABLE_STATUSES` of the push service). */
const PUSHABLE_INVOICE: ReadonlySet<InvoiceStatus> = new Set<InvoiceStatus>(['sent', 'partially_paid', 'overdue', 'paid']);

/** The question that a refused push carries, if any. */
function questionOf(body: unknown): AccountingPushQuestion | null {
  const question = (body as { question?: AccountingPushQuestion } | null | undefined)?.question;
  return question && typeof question.id === 'string' && Array.isArray(question.found) ? question : null;
}

/** Poll cadence and ceiling for the post-issue / post-push watch. The ceiling
 *  matters more than the cadence: the watch is a courtesy, and on timeout the
 *  card must fall back to the honest "Not pushed yet" + manual button rather
 *  than spin forever. */
const POLL_INTERVAL_MS = 3000;
const POLL_TIMEOUT_MS = 60000;
/** How recently the invoice must have been written for a FRESH MOUNT to arm
 *  the watch. Wider than the poll window so a mount a few seconds after the
 *  issue write still catches the tail of the push; anything older is a settled
 *  fact (manual push mode, or a push that never happened), not a push in
 *  flight, and must render the actionable view immediately. */
const MOUNT_WATCH_MAX_AGE_MS = 90000;

/** Whether a fresh mount should arm the watch. The prod flow needs this and
 *  the draft -> issued transition does NOT cover it: InvoiceWorkspace opens a
 *  draft on the Editor tab and only renders InvoiceDetail on the Detail tab,
 *  so a header Issue click flips the status, unmounts the editor and mounts
 *  this card FRESH — already issued, with no transition to observe. It also
 *  re-arms correctly after a tab switch (which likewise unmounts the card),
 *  so no watch state has to move up into InvoiceWorkspace. */
function shouldWatchOnMount(
  invoiceStatus: InvoiceStatus,
  sync: AccountingSyncSummary | null | undefined,
  touchedAt: string | null | undefined,
): boolean {
  if (invoiceStatus === 'draft' || invoiceStatus === 'void') return false;
  if (sync && sync.syncStatus !== 'pending') return false;
  if (!touchedAt) return false;
  const touched = Date.parse(touchedAt);
  if (Number.isNaN(touched)) return false;
  const age = Date.now() - touched;
  // A clock-skewed future timestamp reads as age < 0; treat it as recent
  // rather than as ancient — the failure mode is a spinner that times out,
  // not a stale button that invites a double push.
  return age < MOUNT_WATCH_MAX_AGE_MS;
}

export default function AccountingSyncCard({ provider, invoiceId, sync, invoiceStatus, invoiceTouchedAt, invoice, canPush, onChanged }: Props) {
  const { t } = useTranslation('billing');
  const [pushing, setPushing] = useState(false);
  const [answering, setAnswering] = useState<AccountingPushAnswer | null>(null);
  const [deciding, setDeciding] = useState(false);
  // The question of a 409, until the invoice is read again and brings its own.
  const [refused, setRefused] = useState<AccountingPushQuestion | null>(null);
  useEffect(() => { setRefused(null); }, [sync]);
  const question = refused ?? (invoiceStatus === 'void' ? null : sync?.question ?? null);
  // Answered elsewhere, or the invoice was voided: nothing is left to decide here.
  useEffect(() => { if (!question) setDeciding(false); }, [question]);
  // The mapping row names its own provider; the prop can be null or, in
  // principle, another one, and stands in only where there is no row yet.
  const shownProvider = sync?.provider ?? provider;
  const providerName = shownProvider ? ACCOUNTING_PROVIDER_NAMES[shownProvider] : '';
  const questionText = useAccountingQuestionText(question, providerName);
  // The push is in flight somewhere server-side; poll the invoice until the
  // mapping row settles. Armed on a fresh mount of a just-issued invoice and
  // on the draft -> issued transition. NOT armed by the manual push button:
  // that route awaits the QuickBooks call and returns the settled status, so
  // the refetch behind it already reads the outcome.
  const [watching, setWatching] = useState(() => shouldWatchOnMount(invoiceStatus, sync, invoiceTouchedAt));
  const deadlineRef = useRef(Date.now() + POLL_TIMEOUT_MS);
  // True from the moment a poll's refetch is dispatched until it resolves, so
  // a slow response cannot have a second refetch stacked behind it and land
  // out of order.
  const refetchInFlightRef = useRef(false);
  // Keep the latest `onChanged` reachable from the interval without making the
  // interval's identity depend on it — the parent re-creates the callback on
  // every render, which would otherwise tear down and restart the timer (and
  // reset the cadence) on each poll's own refetch.
  const onChangedRef = useRef(onChanged);
  useEffect(() => { onChangedRef.current = onChanged; });

  const startWatch = useCallback(() => {
    deadlineRef.current = Date.now() + POLL_TIMEOUT_MS;
    setWatching(true);
  }, []);

  // Second trigger: the invoice's own lifecycle, for the case where the card
  // is already mounted when Issue lands (the Detail tab's own rail copy of
  // InvoiceActions). Keyed off the status prop rather than an Issue callback
  // so it covers both copies of the actions without new plumbing.
  const prevStatusRef = useRef(invoiceStatus);
  useEffect(() => {
    const previous = prevStatusRef.current;
    prevStatusRef.current = invoiceStatus;
    if (previous === 'draft' && invoiceStatus !== 'draft' && invoiceStatus !== 'void') startWatch();
  }, [invoiceStatus, startWatch]);

  // Stop on a settled row, and on a void: a spinning "Syncing…" over the
  // "nothing to push" hint is a contradiction, and the void already tells the
  // operator everything the watch was going to.
  const done = invoiceStatus === 'void' || (!!sync && isSettled(sync.syncStatus));
  useEffect(() => {
    if (done) setWatching(false);
  }, [done]);

  useEffect(() => {
    if (!watching) return;
    const timer = setInterval(() => {
      // Clear the interval imperatively as well as flipping state: the state
      // update only tears the timer down on the NEXT commit, and a stop
      // decided from inside the callback must not get one more tick in.
      if (Date.now() >= deadlineRef.current) { clearInterval(timer); setWatching(false); return; }
      if (refetchInFlightRef.current) return;
      refetchInFlightRef.current = true;
      void Promise.resolve(onChangedRef.current()).finally(() => { refetchInFlightRef.current = false; });
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [watching]);

  // No row yet, and somewhere to push to: a push made by hand is the only one
  // that will come, unless the one after Issue is still under way.
  const neverPushed = sync === null && canPush && provider !== null && PUSHABLE_INVOICE.has(invoiceStatus);
  useEffect(() => {
    if (!watching || !neverPushed || provider === null) return undefined;
    let live = true;
    void (async () => {
      const res = await fetchWithAuth(accountingPath(provider));
      const body = res.ok ? ((await res.json()) as { pushMode?: unknown }) : null;
      // Nothing was sent after Issue, so there is nothing to wait for. When
      // that is not known, the watch goes on: no second push beside the first.
      if (live && body?.pushMode === 'manual') setWatching(false);
    })().catch(() => undefined);
    return () => { live = false; };
  }, [watching, neverPushed, provider]);

  // A watch with no mapping row to show yet renders nothing — a partner with
  // no QuickBooks connection must not see a QuickBooks card appear just
  // because they issued an invoice.
  if (!sync && (!neverPushed || watching)) return null;

  const syncStatus = sync?.syncStatus ?? 'pending';
  // Explicit default (not just relying on `!undefined` reading truthy the
  // same as `!false`) — `remoteDeleted` is optional (absent on an older API
  // response, see invoiceTypes.ts); this keeps the type honest about that
  // instead of a TS `boolean` that can actually be `undefined` at runtime.
  const remoteDeleted = sync?.remoteDeleted ?? false;
  // Void is checked independently of `sync` (see the Props doc above) —
  // the mapping row's own status doesn't change when the invoice is voided.
  const voided = invoiceStatus === 'void';
  const statusPushable = isPushable(syncStatus);
  // While the watch is live the push is already in flight server-side: the
  // affordance has to go, or the operator double-submits the very push they
  // are waiting on.
  const pushable = canPush && provider !== null && statusPushable && !voided && !remoteDeleted && !watching;
  // An open question comes first: a push without its answer would only ask it again.
  const decidable = pushable && question !== null;
  const statusLabel = watching
    ? t('invoiceDetail.accountingSync.syncing')
    : t(/* i18n-dynamic */ `invoiceDetail.accountingSync.status.${syncStatus}`);
  const pillTone = watching
    ? 'border-sky-200 bg-sky-50 text-sky-700'
    : syncStatus === 'synced'
      ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
      : syncStatus === 'error'
        ? 'border-red-200 bg-red-50 text-red-700'
        : syncStatus === 'synced_with_tax_variance'
          ? 'border-amber-200 bg-amber-50 text-amber-800'
          : 'border-slate-200 bg-slate-50 text-slate-600';
  const PillIcon = watching
    ? Loader2
    : syncStatus === 'synced'
      ? CheckCircle2
      : syncStatus === 'pending'
        ? Clock
        : AlertTriangle;

  async function push(answer?: AccountingPushAnswer) {
    if (!provider) return;
    if (answer) setAnswering(answer); else setPushing(true);
    try {
      await runAction({
        request: () => fetchWithAuth(accountingPath(provider, `/invoices/${invoiceId}/push`), {
          method: 'POST',
          ...(answer ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answer }) } : {}),
        }),
        errorFallback: t('invoiceDetail.accountingSync.pushFailed', { provider: providerName }),
        successMessage: answer?.choice === 'link'
          ? t('invoiceDetail.accountingSync.question.linked', { provider: providerName })
          : t('invoiceDetail.accountingSync.pushed', { provider: providerName }),
        friendly: (code) => (code === 'question_stale' ? t('invoiceDetail.accountingSync.question.stale', { provider: providerName }) : undefined),
        // The question itself is the message: the dialog opens with it. A refused
        // answer says so as well.
        suppressErrorToast: (_status, _code, body) => questionOf(body) !== null && (body as { error?: unknown }).error !== 'question_stale',
        onUnauthorized: UNAUTHORIZED,
      });
      setDeciding(false);
      // No watch here: unlike the auto-push path, this route AWAITS the
      // QuickBooks call and returns the settled syncStatus, so the refetch
      // already reads the outcome. Arming the watch would strand a retry from
      // an `error` row on a 60s spinner — the row's status would never change
      // again to end it. Busy until then, so that a second click does not push
      // what was just pushed.
      await onChanged();
    } catch (err) {
      handleActionError(err, t('invoiceDetail.accountingSync.pushFailed', { provider: providerName }));
      if (err instanceof ActionError && err.status === 409) {
        // The row says more than this card shows: a question, or the end of one.
        const asked = questionOf(err.body);
        setRefused(asked);
        setDeciding(asked !== null);
        onChanged();
      } else if (answer || !sync) {
        // The answer may have left, and then the question is over. A first push
        // can have left a row, which says why it failed.
        onChanged();
      }
    } finally {
      setPushing(false);
      setAnswering(null);
    }
  }

  return (
    <div className="rounded-lg border bg-card p-4" data-testid="invoice-detail-accounting-sync">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {t('invoiceDetail.accountingSync.title', { provider: providerName })}
      </h3>
      <div className="space-y-2 text-sm">
        <span
          data-testid="invoice-accounting-sync-status"
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs ${pillTone}`}
        >
          <PillIcon className={`h-3.5 w-3.5 ${watching ? 'animate-spin' : ''}`} /> {statusLabel}
        </span>

        {syncStatus === 'synced_with_tax_variance' && (
          <p className="text-xs text-amber-800" data-testid="invoice-accounting-sync-variance">
            {t('invoiceDetail.accountingSync.taxVarianceHint', { provider: providerName })}
          </p>
        )}

        {question && (
          <p className="text-xs text-warning-ink" data-testid="invoice-accounting-sync-question">
            {questionText} {t('invoiceDetail.accountingSync.question.nothingSent')}
          </p>
        )}

        {syncStatus === 'error' && sync?.lastError && !question && (
          <p className="text-xs text-red-700" data-testid="invoice-accounting-sync-error">
            {sync.lastError}
          </p>
        )}

        {/* Explanatory labels for why the push affordance is hidden even
            though the mapping row's own status would otherwise allow it
            (#4544). Void takes precedence in copy when both apply — a
            remote-deleted invoice that also got voided in Breeze doesn't
            need two explanations for one missing button. */}
        {statusPushable && voided && (
          <p className="text-xs text-muted-foreground" data-testid="invoice-accounting-sync-voided-hint">
            {t('invoiceDetail.accountingSync.voidedHint', { provider: providerName })}
          </p>
        )}
        {statusPushable && remoteDeleted && !voided && (
          <p className="text-xs text-muted-foreground" data-testid="invoice-accounting-sync-remote-deleted-hint">
            {t('invoiceDetail.accountingSync.remoteDeletedHint', { provider: providerName })}
          </p>
        )}

        {sync?.remoteDocNumber && (
          <p className="text-muted-foreground" data-testid="invoice-accounting-sync-docnumber">
            {t('invoiceDetail.accountingSync.docNumber', { docNumber: sync.remoteDocNumber, provider: providerName })}
          </p>
        )}

        {sync?.lastSyncedAt && (
          <p className="text-xs text-muted-foreground" data-testid="invoice-accounting-sync-lastsynced">
            {t('invoiceDetail.accountingSync.lastSynced', { when: formatDateTime(sync.lastSyncedAt) })}
          </p>
        )}

        {decidable && (
          <button
            type="button"
            data-testid="invoice-accounting-sync-decide"
            onClick={() => setDeciding(true)}
            className="inline-flex w-full items-center justify-center rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
          >
            {t('invoiceDetail.accountingSync.question.decide')}
          </button>
        )}

        {pushable && !decidable && (
          <button
            type="button"
            data-testid="invoice-accounting-sync-push"
            onClick={() => void push()}
            disabled={pushing}
            className="inline-flex w-full items-center justify-center gap-2 rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50"
          >
            {pushing && <Loader2 className="h-4 w-4 animate-spin" />}
            {t('invoiceDetail.accountingSync.push', { provider: providerName })}
          </button>
        )}
      </div>

      <AccountingPushQuestionDialog
        question={deciding ? question : null}
        provider={providerName}
        invoice={invoice ?? { number: question?.number ?? null, total: null, currency: null, date: null }}
        busy={answering ?? (pushing ? 'look' : null)}
        onLookAgain={() => void push()}
        onAnswer={(answer) => void push(answer)}
        onClose={() => setDeciding(false)}
      />
    </div>
  );
}
