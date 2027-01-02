import { usePermissions } from '../../lib/permissions';
import type { BillingOutcomeStamp } from '../time/BillingOutcome';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { useIsOrganizationScope } from '../../lib/partnerOnlyFeatures';
import { handleActionError, ActionError } from '../../lib/runAction';
import { scrollWithinNearest } from '../../lib/scrollWithin';
import { useTicketMessageText } from './ticketActionContext';
import { approvalFriendly } from '../../lib/ticketApproval';
import { AwaitingApprovalChip, WriteOffHeldButton, isAwaitingApproval } from '../time/HeldEntryControls';
import { askToStopTimer, startTimerAction, onTimerChanged, onBillingChanged, deleteTimeEntryAction, noteRunningTimer, readRunningTimer, refreshRunningTimer, useRunningTimer, type StartCheck } from '../../lib/timerActions';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import OutcomeNotice from '../shared/OutcomeNotice';
import { showToast } from '../shared/Toast';
import { CHIP_TONE } from '../shared/chipTones';
import WorkTypeSelect from '../shared/WorkTypeSelect';
import { formatMinutes } from '../../lib/timeFormat';
import { formatDate } from '../../lib/dateTimeFormat';
import { claimSamePageHashClick } from '../../lib/samePageHashClick';
import { timesheetEntryHref } from '../../lib/timesheetEntryHref';
import { useAuthStore } from '../../stores/auth';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import { timesheetDayOf } from '../time/timeEntryDay';
import { sourceBadgeLabelKey } from '../time/timeEntrySource';
import { formatMoney } from '../billing/shared/format';
import { ApproximateMoneyLine } from '../billing/shared/ApproximateMoneyLine';
import TicketQuickTimeEntry from './TicketQuickTimeEntry';
import { useReadOnReturn } from '../../hooks/useReadOnReturn';
import { Trash2 } from 'lucide-react';
import { billedLaborMinutes } from '@breeze/shared';
import { laborBreakdown, shownHours } from '../time/laborBreakdown';

/** Mirrors the API's `CurrencyAmount` — money is reported per currency, never summed across. */
interface CurrencyAmount {
  currencyCode: string;
  amount: string;
}

interface BillingSummary {
  time: {
    totalMinutes: number;
    billableMinutes: number;
    /** #4628 §3.5 contract-covered time; absent on an API predating W03. */
    includedMinutes?: number;
    billableAmounts: CurrencyAmount[];
    /** #6466: count of billable entries with no hourly rate — those minutes are
     *  counted in `billableMinutes` (the minimum/rounding SQL doesn't filter on
     *  rate) but excluded from `billableAmounts`. Absent on an older API. */
    missingRateCount?: number;
  };
  parts: { partsCount: number; billableTotals: CurrencyAmount[] };
  defaults?: (BillingOutcomeStamp & { workTypeId?: string | null }) | null;
}

interface EntryRow {
  id: string;
  /** Whose time it is, and since when; without them the row has no way to the timesheet. */
  userId?: string | null;
  startedAt?: string | null;
  durationMinutes: number | null;
  /** #4628 §3.5 billed quantity after the card's minimum/rounding. Absent or
   *  null on a pre-feature row — then the duration is what bills. */
  billableMinutes?: number | null;
  description: string | null;
  isBillable: boolean;
  userName: string | null;
  endedAt: string | null;
  /** W06 (#3900) server-stamped provenance; absent on an older API. */
  source?: string | null;
  /** #8133: an invoiced entry is not offered for deletion (the API refuses it). */
  billingStatus?: 'not_billed' | 'billed' | 'no_charge' | 'contract' | 'awaiting_approval';
  /** Snapshot rate + its currency; null while unrated. Absent on an older API. */
  hourlyRate?: string | null;
  currencyCode?: string | null;
  /** The customer approval that held time waits for; absent on an older API. */
  approvalRequestId?: string | null;
}

/** The Approvals section beside this one in the ticket's details, unless the ticket has none. */
function approvalsBeside(own: HTMLElement | null): HTMLDetailsElement | null {
  const found = own?.closest('details')?.parentElement?.querySelector<HTMLDetailsElement>(':scope > [data-testid="ticket-details-approvals"]');
  return found && !found.hidden ? found : null;
}

/** #8133: localized copy for the API's refusals of a time-entry DELETE. */
const DELETE_REFUSALS: Record<string, string> = {
  NOT_OWN_ENTRY: 'notOwnEntry',
  APPROVED_IMMUTABLE: 'approvedImmutable',
  ENTRY_BILLED: 'entryBilled',
  ENTRY_DELETE_LOST: 'deleteLost',
  ENTRY_NOT_FOUND: 'notFound',
};

/** #4628 §3.5 — one line naming the worked time whenever a minimum or the
 *  card's rounding moved the billed quantity. Returns null when they agree. */
function billedVsWorked(
  t: (key: string, options?: Record<string, unknown>) => string,
  durationMinutes: number | null,
  billableMinutes: number | null | undefined
): string | null {
  const worked = shownHours(durationMinutes ?? 0);
  const billed = shownHours(billedLaborMinutes({ billableMinutes, durationMinutes }));
  if (worked === billed) return null;
  return t('ticketTimeBilling.billedVsWorked', { worked, billed });
}

/**
 * The day the timesheet lists the entry under, as the way to it there for a
 * person who may open that timesheet: their own, and an administrator any.
 */
function EntryDay({ entry }: { entry: EntryRow }) {
  const { t } = useTranslation('tickets');
  const { can } = usePermissions();
  const myId = useAuthStore((s) => s.user?.id);
  const isPlatformAdmin = useAuthStore((s) => s.user?.isPlatformAdmin === true);
  if (!entry.startedAt) return null;
  const day = timesheetDayOf(entry.startedAt);
  const words = formatDate(`${day}T00:00:00Z`, { timeZone: 'UTC', dateStyle: 'medium' });
  const isMine = Boolean(entry.userId) && entry.userId === myId;
  if (!entry.userId || !(isMine || isPlatformAdmin || can('*', '*'))) return <span>{words}</span>;
  return (
    <a
      href={timesheetEntryHref(entry.id, day, isMine ? null : entry.userId)}
      onClick={(event) => claimSamePageHashClick(event)}
      aria-label={t('ticketTimeBilling.openOnTimesheet', { day: words })}
      className={ENTITY_LINK_CLASS}
      data-testid={`ticket-billing-entry-link-${entry.id}`}
    >
      {words}
    </a>
  );
}

/** One chip per currency; an empty list renders a dash rather than a zero in
 *  some assumed currency (spec §2: never label an amount with a currency it
 *  was not stamped in). */
function CurrencyAmounts({ amounts, testIdPrefix, empty }: { amounts: CurrencyAmount[]; testIdPrefix: string; empty: string }) {
  if (amounts.length === 0) return <>{empty}</>;
  return (
    <span className="flex flex-wrap justify-end gap-x-2">
      {amounts.map((a) => (
        <span key={a.currencyCode} data-testid={`${testIdPrefix}-${a.currencyCode}`}>
          {formatMoney(a.amount, a.currencyCode)}
        </span>
      ))}
    </span>
  );
}

/** `CurrencyAmount` (API shape) → the `{ code, amount }` shape every reporting
 *  helper consumes. Mapped explicitly rather than widening either type. */
function toReportingGroups(amounts: CurrencyAmount[]): { code: string; amount: string }[] {
  return amounts.map((a) => ({ code: a.currencyCode, amount: a.amount }));
}

/** The rail opens with the newest few; each press of "Show more" adds a step. */
const FIRST_ENTRIES = 5;
const MORE_ENTRIES = 20;
/** The most entries the API gives in one answer. */
const ENTRIES_PER_READ = 200;

/** `refused` (403) is an answer: this user may not read time, which says nothing
 *  about invoicing. `failed` means that nobody knows what the totals are. */
export type BillingReadState = 'loading' | 'read' | 'refused' | 'failed';

export default function TicketTimeBilling({ ticketId, readOnly = false, embedded = false, onTotalMinutesChange, onBillingReadChange }: {
  ticketId: string;
  /** Inside a titled Details section: no own rule or heading. */
  embedded?: boolean;
  /** Reports the logged total for the section summary; `null` while the totals
   *  of this ticket have not been read. */
  onTotalMinutesChange?: (minutes: number | null) => void;
  /** Reports how the newest finished read of this ticket's totals ended;
   *  Create invoice depends on it. */
  onBillingReadChange?: (ticketId: string, state: BillingReadState) => void;
  /** #10073: the ticket is a merged tombstone. Every time write on it answers
   *  409 TICKET_MERGED, so totals and entries stay visible and nothing that
   *  writes is offered. The host shows the reason. */
  readOnly?: boolean;
}) {
  const { t } = useTranslation('tickets');
  const messageText = useTicketMessageText();
  const { can } = usePermissions();
  const canManageBilling = can('time_entries', 'manage_billing');
  // Billing summary and time entries are partner-only on the API; skip them for
  // an organization-scope token (#13578) and render nothing.
  const orgScope = useIsOrganizationScope();
  // #8133: Delete is offered to anyone who can write time entries; the server
  // decides per entry (own + unapproved, or a manage-all admin) and its
  // refusal message is shown.
  const canWriteTime = can('time_entries', 'write');
  const [pendingDelete, setPendingDelete] = useState<EntryRow | null>(null);
  // #8133: the entry whose DELETE is in flight. Tracked by id so a request
  // that settles after the view changed only clears its own state, never a
  // confirm the user has since opened for another entry.
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const deletingShown = deletingId !== null && deletingId === pendingDelete?.id;
  // #8133: the workbench swaps ticketId without remounting; an open confirm
  // must not survive that, or confirming would delete an entry from the
  // ticket the user just left.
  useEffect(() => { setPendingDelete(null); }, [ticketId]);
  const [summary, setSummary] = useState<BillingSummary | null>(null);
  const onTotalRef = useRef(onTotalMinutesChange);
  onTotalRef.current = onTotalMinutesChange;
  const totalMinutes = summary?.time.totalMinutes ?? null;
  useEffect(() => { onTotalRef.current?.(totalMinutes); }, [totalMinutes]);
  const [entries, setEntries] = useState<EntryRow[]>([]);
  /** How many entries the ticket has; `entries` holds the newest `wanted` of them. */
  const [entryTotal, setEntryTotal] = useState(0);
  const [wanted, setWanted] = useState(FIRST_ENTRIES);
  // Both time routes need time_entries:read; a ticket reader without it gets
  // 403 and sees a note here rather than an unexplained empty block.
  const [timeAccessDenied, setTimeAccessDenied] = useState(false);
  // #14905: totals or entries could not be read for a reason other than a
  // refusal. What an earlier read returned stays, marked as possibly outdated.
  const [loadFailed, setLoadFailed] = useState(false);
  const [billingRead, setBillingRead] = useState<BillingReadState>('loading');
  const onBillingReadRef = useRef(onBillingReadChange);
  onBillingReadRef.current = onBillingReadChange;
  useEffect(() => { onBillingReadRef.current?.(ticketId, billingRead); }, [ticketId, billingRead]);
  // The workbench swaps ticketId without remounting. Dropped during render so no
  // frame shows the earlier ticket's money.
  const [shownTicketId, setShownTicketId] = useState(ticketId);
  if (shownTicketId !== ticketId) {
    setShownTicketId(ticketId);
    setSummary(null);
    setEntries([]);
    setEntryTotal(0);
    setWanted(FIRST_ENTRIES);
    setTimeAccessDenied(false);
    setLoadFailed(false);
    setBillingRead('loading');
  }
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [timerWorkTypeId, setTimerWorkTypeId] = useState<string | null | undefined>(undefined);
  const [startingTimer, setStartingTimer] = useState(false);
  // Hard-mode approval gate (#8196): the start was refused with APPROVAL_REQUIRED.
  const [approvalBlocked, setApprovalBlocked] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const [approvalsShown, setApprovalsShown] = useState(false);
  useEffect(() => { if (approvalBlocked) setApprovalsShown(approvalsBeside(rootRef.current) !== null); }, [approvalBlocked]);
  const openApprovals = () => {
    const section = approvalsBeside(rootRef.current);
    if (!section) return;
    section.open = true;
    const heading = section.querySelector('summary');
    if (!heading) return;
    heading.focus({ preventScroll: true });
    scrollWithinNearest(heading, { block: 'start' });
  };

  // Assigned during render so it is already current when the ticketId prop
  // changes — a state update would land a tick too late for an in-flight fetch.
  const latestTicketId = useRef(ticketId);
  latestTicketId.current = ticketId;

  const loadSeq = useRef(0);
  /** When both lists of this ticket were last read; 0 while they were not. */
  const readAt = useRef(0);
  /** `quiet`: nobody asked for the read, so only a full answer changes anything and a later read goes before it. */
  const refresh = useCallback(async (quiet = false) => {
    const requested = ticketId;
    // A mutation started on an earlier ticket asks for that ticket's totals.
    if (orgScope || requested !== latestTicketId.current) return;
    const seq = quiet ? loadSeq.current : ++loadSeq.current;
    // If this read fails, the next return to the window reads at once.
    if (!quiet) readAt.current = 0;
    const load = (url: string) =>
      fetchWithAuth(url)
        .then(async (r) => ({ forbidden: r.status === 403, body: r.ok ? await r.json() : null }))
        .catch(() => ({ forbidden: false, body: null }));
    // One answer holds at most ENTRIES_PER_READ, so a long list takes several.
    const loadEntries = async () => {
      const rows: EntryRow[] = [];
      let total = 0;
      do {
        const limit = Math.min(ENTRIES_PER_READ, wanted - rows.length);
        const res = await load(`/tickets/${ticketId}/time-entries?limit=${limit}${rows.length > 0 ? `&offset=${rows.length}` : ''}`);
        const page = res.body?.data as EntryRow[] | undefined;
        if (!Array.isArray(page)) return { forbidden: res.forbidden, rows: null, total: 0 };
        rows.push(...page);
        total = Math.max(Number(res.body.total) || 0, rows.length);
        if (page.length < limit) break;
      } while (rows.length < Math.min(wanted, total));
      return { forbidden: false, rows, total };
    };
    const [sumRes, listRes] = await Promise.all([
      load(`/tickets/${ticketId}/billing-summary`),
      loadEntries(),
    ]);
    // The workbench swaps this component's ticketId prop without remounting, so
    // a response for the PREVIOUSLY selected ticket can land after the switch.
    // Applying it would prefill the rate box with another org's number under
    // another org's currency (#5321 review) — drop it instead.
    if (seq !== loadSeq.current || requested !== latestTicketId.current) return;
    const denied = sumRes.forbidden || listRes.forbidden;
    // A refusal is an answer: it is not asked for at every return.
    if (denied) readAt.current = Date.now();
    if (quiet && (!sumRes.body?.data || listRes.rows === null)) return;
    setTimeAccessDenied(denied);
    if (denied) {
      setSummary(null);
      setEntries([]);
      setLoadFailed(false);
      setBillingRead('refused');
      return;
    }
    const summaryRead = Boolean(sumRes.body?.data);
    const entriesRead = listRes.rows !== null;
    if (summaryRead) setSummary(sumRes.body.data as BillingSummary);
    if (listRes.rows !== null) { setEntries(listRes.rows); setEntryTotal(listRes.total); }
    if (summaryRead && entriesRead) readAt.current = Date.now();
    setLoadFailed(!summaryRead || !entriesRead);
    setBillingRead(summaryRead ? 'read' : 'failed');
  }, [ticketId, orgScope, wanted]);

  useEffect(() => {
    void refresh();
    const unsubTimer = onTimerChanged(() => void refresh());
    const unsubBilling = onBillingChanged(() => void refresh());
    return () => { unsubTimer(); unsubBilling(); };
  }, [refresh]);

  useReadOnReturn(() => refresh(true), readAt);

  // The same timer as in the header. It can be stopped or started in another
  // tab or on the phone: the rows of this ticket are then read again.
  const myTimer = useRunningTimer();
  const runsHere = myTimer?.ticketId === ticketId;
  const timerSeen = useRef(myTimer);
  // Read by the header a while ago, it may be another one by now. While it is
  // not known, the first read is on its way.
  useEffect(() => { if (timerSeen.current !== undefined) refreshRunningTimer(); }, [ticketId]);
  useEffect(() => {
    const before = timerSeen.current;
    timerSeen.current = myTimer;
    if (before === undefined || myTimer === undefined || before?.id === myTimer?.id) return;
    if (before?.ticketId === latestTicketId.current || myTimer?.ticketId === latestTicketId.current) void refresh();
  }, [myTimer, refresh]);

  useEffect(() => {
    setApprovalBlocked(false);
    setQuickAddOpen(false);
    setTimerWorkTypeId(undefined);
  }, [ticketId]);

  // State is a render late: the ref is what makes two quick presses one start.
  const starting = useRef(false);
  // A start without an answer: the reason why the button waits stands at it. `text` names the ticket once another one is here.
  const [startCheck, setStartCheck] = useState<(StartCheck & { text: (message: string) => string }) | null>(null);
  const startCheckId = useId();
  const startButton = useRef<HTMLButtonElement>(null);
  const shownCheck = useRef<StartCheck | 'gone' | null>(null);
  useEffect(() => {
    shownCheck.current = null;
    return () => {
      const check = shownCheck.current;
      shownCheck.current = 'gone';
      if (check && check !== 'gone') check.sayInMessage();
    };
  }, []);
  const startTimer = async (opts: { nonBillable?: boolean } = {}) => {
    // Guard against double-fire: a start request takes a beat server-side, and
    // overlapping starts race the one-running-timer unique index. Disabling the
    // button in flight keeps the happy path single-shot.
    if (starting.current || readOnly) return;
    starting.current = true;
    setStartingTimer(true);
    setApprovalBlocked(false);
    const toastText = messageText();
    // A start ends the timer that runs. Started on this ticket since the last
    // read, it would only be split in two entries. Not known: start as asked.
    const running = await readRunningTimer().catch(() => null);
    if (running?.ticketId === ticketId) {
      noteRunningTimer(running);
      void refresh();
      showToast({ type: 'warning', message: toastText(t('timerActions.entryRunning')) });
      starting.current = false;
      setStartingTimer(false);
      return;
    }
    await startTimerAction(
      {
        ticketId,
        ...(timerWorkTypeId !== undefined ? { workTypeId: timerWorkTypeId } : {}),
        ...(opts.nonBillable ? { isBillable: false } : {}),
      },
      approvalFriendly(t),
      toastText,
      (check) => {
        if (shownCheck.current === 'gone') return false;
        shownCheck.current = check;
        setStartCheck({ ...check, text: toastText });
        return true;
      },
    )
      .catch((err) => {
        if (err instanceof ActionError && err.code === 'APPROVAL_REQUIRED') setApprovalBlocked(true);
        handleActionError(err, t('ticketTimeBilling.toast.startTimerFailed'));
      })
      .finally(() => {
        if (shownCheck.current !== 'gone') shownCheck.current = null;
        setStartCheck(null);
        starting.current = false;
        setStartingTimer(false);
      });
  };

  // #8133: delete one entry after the confirm dialog. deleteTimeEntryAction
  // broadcasts the timer and billing events, which refresh this panel, the
  // workbench feed and the header timer.
  const confirmDelete = async () => {
    const entry = pendingDelete;
    if (!entry || readOnly) return;
    setDeletingId(entry.id);
    try {
      await deleteTimeEntryAction(entry, {
        errorFallback: t('ticketTimeBilling.toast.deleteFailed'),
        successMessage: t('ticketTimeBilling.toast.deleted'),
      }, (code) => {
        const key = DELETE_REFUSALS[code];
        return key ? t(/* i18n-dynamic */ `ticketTimeBilling.deleteRefusal.${key}`) : undefined;
      }, messageText());
    } catch (err) {
      handleActionError(err, t('ticketTimeBilling.toast.deleteFailed'));
      // A refusal may mean it was approved or invoiced since the list loaded.
      void refresh();
    } finally {
      setDeletingId((cur) => (cur === entry.id ? null : cur));
      setPendingDelete((cur) => (cur?.id === entry.id ? null : cur));
    }
  };

  if (orgScope) return null;

  return (
    <div ref={rootRef} className={embedded ? undefined : 'mt-3 border-t pt-3'} data-testid="ticket-time-billing">
      {!embedded && <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('ticketTimeBilling.title')}</p>}

      {timeAccessDenied && (
        <p className="mt-2 text-xs text-muted-foreground" data-testid="ticket-billing-no-access">
          {t('ticketTimeBilling.noTimeAccess')}
        </p>
      )}

      {loadFailed && (
        <div className="mt-2 flex items-center gap-2 text-xs" role="alert" data-testid="ticket-billing-error">
          <span className="text-destructive">
            {summary || entries.length > 0 ? t('ticketTimeBilling.refreshFailed') : t('ticketTimeBilling.loadFailed')}
          </span>
          <button
            type="button"
            onClick={() => void refresh()}
            className="rounded-md border px-2 py-0.5 hover:bg-muted"
            data-testid="ticket-billing-retry"
          >
            {t('common:actions.retry')}
          </button>
        </div>
      )}

      {summary && (
        <dl className="mt-2 space-y-1">
          <div className="flex justify-between text-xs">
            <dt className="text-muted-foreground">{t('ticketTimeBilling.totalTime')}</dt>
            <dd data-testid="ticket-billing-time-total">{formatMinutes(summary.time.totalMinutes)}</dd>
          </div>
          <div className="flex justify-between text-xs">
            <dt className="text-muted-foreground">{t('ticketTimeBilling.billable')}</dt>
            <dd data-testid="ticket-billing-time-billable">{formatMinutes(summary.time.billableMinutes)}</dd>
          </div>
          {(summary.time.includedMinutes ?? 0) > 0 && (
            <div className="flex justify-end text-xs text-muted-foreground" data-testid="ticket-billing-included">
              {t('ticketTimeBilling.includedMinutes', { hours: shownHours(summary.time.includedMinutes ?? 0) })}
            </div>
          )}
          <div className="flex justify-between text-xs">
            <dt className="text-muted-foreground">{t('ticketTimeBilling.timeAmount')}</dt>
            <dd data-testid="ticket-billing-amount">
              <CurrencyAmounts amounts={summary.time.billableAmounts ?? []} testIdPrefix="ticket-billing-amount" empty={t('ticketTimeBilling.noAmount')} />
            </dd>
          </div>
          {/* #6466/BQ-4: billableMinutes above already includes rate-less
              entries (the minimum/rounding SQL doesn't filter on rate), so
              the amount row above this note can be blank for a nonzero
              billable-hours figure. Rendered BELOW the amount row it refers
              to ("not counted in the amount above") — must stay below it. */}
          {(summary.time.missingRateCount ?? 0) > 0 && (
            <div className="flex justify-end text-right text-xs text-muted-foreground" data-testid="ticket-billing-missing-rate">
              {t('ticketTimeBilling.missingRateCount', { count: summary.time.missingRateCount })}
            </div>
          )}
          {/* #9561: the amount above is a sum of per-entry figures, each billed
              at its minutes rounded to 2-decimal hours × rate (by design). */}
          {(summary.time.billableAmounts?.length ?? 0) > 0 && (
            <div className="flex justify-end text-right text-xs text-muted-foreground" data-testid="ticket-billing-labor-rule">
              {t('ticketTimeBilling.laborRule')}
            </div>
          )}
          <div className="flex justify-end text-right">
            <ApproximateMoneyLine byCurrency={toReportingGroups(summary.time.billableAmounts ?? [])} testId="ticket-labor-approx" />
          </div>
          <div className="flex justify-between text-xs">
            <dt className="text-muted-foreground">{t('ticketTimeBilling.partsCount', { count: summary.parts.partsCount })}</dt>
            <dd data-testid="ticket-billing-parts-total">
              <CurrencyAmounts amounts={summary.parts.billableTotals ?? []} testIdPrefix="ticket-billing-parts-total" empty={t('ticketTimeBilling.noAmount')} />
            </dd>
          </div>
          <div className="flex justify-end text-right">
            <ApproximateMoneyLine byCurrency={toReportingGroups(summary.parts.billableTotals ?? [])} testId="ticket-parts-approx" />
          </div>
        </dl>
      )}

      {canWriteTime && <>
      {/* It is chosen for a start, never when stopping. */}
      {!runsHere && (
        <label className="mt-2 block text-xs text-muted-foreground">
          {t('workType.label')}
          <WorkTypeSelect value={timerWorkTypeId === undefined ? summary?.defaults?.workTypeId ?? null : timerWorkTypeId} onChange={setTimerWorkTypeId} testId="timer-work-type" disabled={startingTimer || readOnly} />
        </label>
      )}
      <div className="mt-2 flex gap-2">
        {/* One button, so that the focus stays on it when Start becomes Stop. */}
        <button
          ref={startButton}
          type="button"
          onClick={(event) => { if (startingTimer) return; if (runsHere) askToStopTimer(event.currentTarget); else void startTimer(); }}
          // Enter held down in the window of the header would go on here, as Start.
          onKeyDown={(event) => { if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault(); }}
          disabled={readOnly}
          // Not `disabled` while it starts: the focus would go from it.
          aria-disabled={startingTimer || undefined}
          aria-describedby={startCheck ? startCheckId : undefined}
          aria-haspopup={runsHere ? 'dialog' : undefined}
          className="rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          data-testid={runsHere ? 'ticket-billing-stop-timer' : 'ticket-billing-start-timer'}
        >
          {runsHere ? t('ticketTimeBilling.stopTimer') : startingTimer && !startCheck ? t('ticketTimeBilling.starting') : t('ticketTimeBilling.startTimer')}
        </button>
        <button
          type="button"
          onClick={() => setQuickAddOpen((o) => !o)}
          disabled={readOnly}
          className="rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
          data-testid="ticket-billing-quick-add-toggle"
        >
          {t('ticketTimeBilling.logTime')}
        </button>
      </div>
      {startCheck && (
        <OutcomeNotice
          id={startCheckId}
          state={startCheck.state}
          message={startCheck.text(t('timerActions.startNotKnown'))}
          onRetry={startCheck.retry}
          returnFocus={() => startButton.current?.focus()}
          testId="ticket-billing-start-not-known"
          retryTestId="ticket-billing-start-check-again"
        />
      )}
      </>}

      {approvalBlocked && !readOnly && (
        <div className="mt-2 rounded-md border border-warning/40 bg-warning/10 p-2 text-xs text-foreground" role="alert" data-testid="ticket-billing-approval-required">
          <p>{t('ticketApproval.errors.approvalRequired')}</p>
          <div className="mt-1.5 flex flex-wrap gap-1.5 empty:hidden">
          {approvalsShown && (
            <button
              type="button"
              onClick={openApprovals}
              className="rounded-md border border-warning/50 px-2 py-1 text-xs hover:bg-warning/20"
              data-testid="ticket-billing-open-approvals"
            >
              {t('ticketApproval.timer.openApprovals')}
            </button>
          )}
          {/* Only billing managers may start non-billable (the server enforces it),
              so a tech without the grant gets guidance, not a button that would 403. */}
          {canManageBilling && (
            <button
              type="button"
              onClick={() => void startTimer({ nonBillable: true })}
              disabled={startingTimer}
              className="rounded-md border border-warning/50 px-2 py-1 text-xs hover:bg-warning/20 disabled:opacity-50"
              data-testid="ticket-billing-start-non-billable"
            >
              {t('ticketApproval.timer.startNonBillable')}
            </button>
          )}
          </div>
        </div>
      )}

      {quickAddOpen && !readOnly && (
        <div className="mt-2 rounded-md border bg-muted/30 p-2">
          <TicketQuickTimeEntry
            key={ticketId}
            ticketId={ticketId}
            defaults={summary?.defaults ?? null}
            onLogged={async (_logged, stillOpen) => { if (stillOpen) setQuickAddOpen(false); await refresh(); }}
          />
        </div>
      )}

      {entries.length > 0 && (
        <ul className="mt-2 space-y-1" data-testid="ticket-billing-entries">
          {entries.map((entry) => (
            // In the narrow rail the figures and buttons go below the words, not over them.
            <li key={entry.id} className="flex flex-wrap items-start justify-end gap-1 text-xs">
              <span className="min-w-0 grow basis-40 text-muted-foreground">
                <span className="block truncate">
                  {entry.userName ?? t('ticketTimeBilling.techFallback')}
                  {entry.description ? ` — ${entry.description}` : ''}
                </span>
                {/* On a line of its own: a long note must not cut off what the entry's state is. */}
                <span className="mt-0.5 flex flex-wrap items-center gap-1 empty:hidden">
                  <EntryDay entry={entry} />
                  {entry.billingStatus === 'billed' && (
                    <span
                      data-testid={`ticket-billing-entry-invoiced-${entry.id}`}
                      className={`rounded-full border px-1.5 py-0.5 text-xs font-medium ${CHIP_TONE.neutral}`}
                    >
                      {t('ticketTimeBilling.invoiced')}
                    </span>
                  )}
                  {isAwaitingApproval(entry) && <AwaitingApprovalChip entry={{ ...entry, ticketId }} />}
                  {sourceBadgeLabelKey(entry.source) && (
                    <span
                      data-testid={`time-entry-source-${entry.id}`}
                      className="rounded-full bg-muted px-1.5 py-0.5 text-xs text-foreground"
                    >
                      {t(/* i18n-dynamic */ `common:${sourceBadgeLabelKey(entry.source)!}`)}
                    </span>
                  )}
                </span>
              </span>
              {/* One group, or the button alone would take a further line of a phone. */}
              <span className="flex min-w-0 max-w-full items-start justify-end gap-1">
                <span className="min-w-0 text-right">
                  {entry.endedAt == null ? t('ticketTimeBilling.running') : formatMinutes(entry.durationMinutes)}
                  {entry.endedAt != null && billedVsWorked(t, entry.durationMinutes, entry.billableMinutes) && (
                    <span className="block text-xs text-muted-foreground" data-testid={`time-entry-billed-vs-worked-${entry.id}`}>
                      {billedVsWorked(t, entry.durationMinutes, entry.billableMinutes)}
                    </span>
                  )}
                  {laborBreakdown(t, entry) && (
                    <span className="block text-xs tabular-nums text-muted-foreground" data-testid={`ticket-billing-entry-labor-${entry.id}`}>
                      {laborBreakdown(t, entry)}
                    </span>
                  )}
                </span>
                {isAwaitingApproval(entry) && !readOnly && <WriteOffHeldButton entry={{ ...entry, ticketId }} className="shrink-0 !px-1.5 !py-0.5" />}
                {canWriteTime && !readOnly && entry.billingStatus !== 'billed' && (
                  <button
                    type="button"
                    onClick={() => setPendingDelete(entry)}
                    data-testid={`ticket-billing-delete-${entry.id}`}
                    aria-label={entry.description
                      ? t('ticketTimeBilling.deleteEntryWithDescription', {
                          duration: entry.endedAt == null ? t('ticketTimeBilling.running') : formatMinutes(entry.durationMinutes),
                          tech: entry.userName ?? t('ticketTimeBilling.techFallback'),
                          description: entry.description,
                        })
                      : t('ticketTimeBilling.deleteEntry', {
                          duration: entry.endedAt == null ? t('ticketTimeBilling.running') : formatMinutes(entry.durationMinutes),
                          tech: entry.userName ?? t('ticketTimeBilling.techFallback'),
                        })}
                    title={t('common:actions.delete')}
                    className="shrink-0 rounded px-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Trash2 className="h-3 w-3" aria-hidden="true" />
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}

      {entries.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span data-testid="ticket-billing-entry-count">
            {entryTotal > entries.length
              ? t('ticketTimeBilling.entriesShown', { shown: entries.length, total: entryTotal })
              : t('ticketTimeBilling.entryCount', { count: entryTotal })}
          </span>
          {entryTotal > entries.length && (
            <button
              type="button"
              // After a failed read more are wanted than shown: read them again.
              onClick={() => { if (wanted > entries.length) void refresh(); else setWanted(entries.length + MORE_ENTRIES); }}
              className="rounded-md border px-2 py-0.5 text-foreground hover:bg-muted"
              data-testid="ticket-billing-more-entries"
            >
              {t('ticketTimeBilling.showMoreEntries')}
            </button>
          )}
        </div>
      )}

      {/* #10073: a confirm left open when the ticket turns read-only (merged
          meanwhile) stops rendering; the delete would only 409. */}
      <ConfirmDialog
        open={pendingDelete !== null && !readOnly}
        onClose={() => { if (!deletingShown) setPendingDelete(null); }}
        onConfirm={() => void confirmDelete()}
        title={t('ticketTimeBilling.deleteConfirmTitle')}
        message={pendingDelete
          ? t('ticketTimeBilling.deleteConfirmMessage', {
              duration: pendingDelete.endedAt == null
                ? t('ticketTimeBilling.running')
                : formatMinutes(pendingDelete.durationMinutes),
              tech: pendingDelete.userName ?? t('ticketTimeBilling.techFallback'),
            })
          : ''}
        confirmLabel={t('common:actions.delete')}
        variant="destructive"
        isLoading={deletingShown}
        confirmTestId="ticket-billing-delete-confirm"
        dialogTestId="ticket-billing-delete-dialog"
      />
    </div>
  );
}
