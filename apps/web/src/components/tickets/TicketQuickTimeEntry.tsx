import { useEffect, useReducer, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { TIME_ENTRY_MAX_MINUTES } from '@breeze/shared';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useIsOrganizationScope } from '../../lib/partnerOnlyFeatures';
import { usePermissions } from '../../lib/permissions';
import { handleActionError } from '../../lib/runAction';
import { useTicketAction, useTicketMessageText } from './ticketActionContext';
import { broadcastBillingChanged, withApprovalHold } from '../../lib/timerActions';
import { watchOutcome } from '../../lib/watchOutcome';
import { readForCheck, type ServerRead } from '../../lib/outcomeCheck';
import { useOutcomeCheck } from '../../hooks/useOutcomeCheck';
import { requireApiAnswer } from '../../lib/unknownOutcome';
import { formatDate, formatTime } from '../../lib/dateTimeFormat';
import { formatMinutes } from '../../lib/timeFormat';
import { clockTimeOf, earliestLogDay, entrySpan, localDayOf, longestEntryOf, timesheetDayOf } from '../time/timeEntryDay';
import TicketChoice, { type ChosenTicket } from './TicketChoice';
import BillingOutcome, { type BillingOutcomeStamp } from '../time/BillingOutcome';
import OutcomeNotice from '../shared/OutcomeNotice';
import { showToast } from '../shared/Toast';
import WorkTypeSelect from '../shared/WorkTypeSelect';
import { useUnsavedForm } from '../settings/unsavedForms';

export type QuickTimeDefaults = (BillingOutcomeStamp & { workTypeId?: string | null }) | null;

/** Where the entry stands: enough for a host to show it. */
export interface LoggedTime { startedAt: string }

interface Props {
  /** The ticket to log on. Leave out with `chooseTicket`. */
  ticketId?: string;
  /** Let the person choose the ticket (the timesheet's Log time). */
  chooseTicket?: boolean;
  /** The ticket's billing defaults (rate, billable, work type) from
   *  GET /tickets/:id/billing-summary. `undefined` = load them here. */
  defaults?: QuickTimeDefaults;
  /** `ticket-billing-quick-add` in Time & billing; the composer uses its own. */
  testIdPrefix?: string;
  /** After the entry is saved (the host refreshes, closes). `stillOpen` is
   *  false when this form was closed or replaced before the answer came. */
  onLogged: (logged: LoggedTime, stillOpen: boolean) => void | Promise<void>;
  /** No answer came: the entry may exist. The form stays as it is. */
  onNotKnown?: (logged: LoggedTime) => void;
  /** The message after saving, for a host that says more than "Time logged". */
  savedMessage?: (logged: LoggedTime) => string | undefined;
}

/** The most entries of a ticket that one read answers with, newest start first. */
const READ_LIMIT = 200;

interface EntryRow { id?: string; userId: string; startedAt: string; endedAt: string | null; description: string | null; billingStatus?: string; createdAt?: string }
type Saved = { id?: string; startedAt?: string; approvalHold?: unknown };

/** How often an open form looks whether midnight has passed. */
const DAY_CHECK_MS = 30_000;

/** A calendar day, written without moving it into a time zone. */
const writeDay = (day: string, dateStyle: 'medium' | 'full' = 'medium') => formatDate(`${day}T00:00:00Z`, { timeZone: 'UTC', dateStyle });

function Problem({ id, children }: { id: string; children: string }) {
  return <p id={id} role="alert" className="text-xs text-destructive-ink" data-testid={id}>{children}</p>;
}

/**
 * Log time on a ticket: day, minutes, description, work type, rate, billable.
 * The one place the quick time entry is written (POST /time-entries), shared by
 * the Time & billing section, the composer's Log time and the timesheet.
 * `entrySpan` decides when an entry of an earlier day starts. A page that gives
 * `UnsavedFormsContext` is told whether something is typed.
 */
export default function TicketQuickTimeEntry({ ticketId: fixedTicketId, chooseTicket = false, defaults: defaultsProp, testIdPrefix = 'ticket-billing-quick-add', onLogged, onNotKnown, savedMessage }: Props) {
  const { t } = useTranslation('tickets');
  const runAction = useTicketAction();
  const messageText = useTicketMessageText();
  const { can } = usePermissions();
  const canManageBilling = can('time_entries', 'manage_billing');
  // billing-summary is partner-only on the API; no prefill fetch for an
  // organization-scope token (#13578).
  const orgScope = useIsOrganizationScope();
  const [loadedDefaults, setLoadedDefaults] = useState<QuickTimeDefaults>(null);
  const defaults = defaultsProp === undefined ? loadedDefaults : defaultsProp;
  const [chosen, setChosen] = useState<ChosenTicket | null>(null);
  // What stands in the search of `TicketChoice`; choosing a ticket, or taking it back, ends the search.
  const [ticketSearch, setTicketSearch] = useState('');
  const ticketId = fixedTicketId ?? chosen?.id;
  // null = today, whatever day that is when Save is pressed.
  const [pickedDay, setPickedDay] = useState<string | null>(null);
  // null = the start `entrySpan` proposes for an earlier day. A browser reports
  // a half-typed time as '': kept while typing, or it would lose the rest.
  const [chosenStart, setChosenStart] = useState<string | null>(null);
  const [minutes, setMinutes] = useState('');
  const [description, setDescription] = useState('');
  const [billableOverride, setBillableOverride] = useState<boolean | undefined>(undefined);
  // THREE states, not two. `undefined` = the tech never touched the picker, so
  // omit the field and let the server apply the ticket category's default.
  // `null` = they explicitly chose "No work type", which must be SENT — sending
  // nothing would re-apply the category default and make that option
  // unreachable on any category that has one.
  const [workTypeId, setWorkTypeId] = useState<string | null | undefined>(undefined);
  // #5321: the rate box shows the ticket's resolved default until the tech
  // types over it, so a prefill still lands when the defaults resolve after
  // the form is already open.
  const [rate, setRate] = useState('');
  const [rateDirty, setRateDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  // State is a render late: the ref is what makes two quick presses one entry.
  const sending = useRef(false);
  /** What this form has logged: an entry of the same times and text from just before is not the lost one. */
  const logged = useRef(new Set<string>());
  // After a lost answer: whether the entry is on the ticket.
  const lostAnswer = useOutcomeCheck();
  const userId = useAuthStore((s) => s.user?.id);
  const submitRef = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // What is missing is said after the first press of Save, not while typing.
  const [asked, setAsked] = useState(false);
  // A day being typed passes through years like 0002: judged once it is left.
  const [dayLeft, setDayLeft] = useState(false);
  // An open form moves on to the new day at midnight.
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    let shown = localDayOf(new Date());
    const timer = setInterval(() => {
      const now = localDayOf(new Date());
      if (now !== shown) { shown = now; redraw(); }
    }, DAY_CHECK_MS);
    return () => clearInterval(timer);
  }, []);
  const id = (part: string) => `${testIdPrefix}-${part}`;

  // Without a host-supplied summary (the composer), read the defaults once.
  useEffect(() => {
    if (defaultsProp !== undefined || orgScope || !ticketId) return;
    let cancelled = false;
    void fetchWithAuth(`/tickets/${ticketId}/billing-summary`)
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => { if (!cancelled) setLoadedDefaults((body?.data?.defaults as QuickTimeDefaults) ?? null); })
      .catch(() => { /* no prefill: the server applies its defaults */ });
    return () => { cancelled = true; };
  }, [defaultsProp, ticketId, orgScope]);

  // Rate, billable and work type belong to the ticket they were set for.
  const choose = (ticket: ChosenTicket | null) => {
    setChosen(ticket);
    setTicketSearch('');
    setLoadedDefaults(null);
    setBillableOverride(undefined);
    setWorkTypeId(undefined);
    setRate('');
    setRateDirty(false);
  };

  // Derived, not stored: an untouched box mirrors the ticket default the moment
  // the defaults land; once the tech types, their value wins.
  const billable = billableOverride ?? defaults?.isBillable ?? true;
  const workTypeChanged = workTypeId !== undefined && workTypeId !== (defaults?.workTypeId ?? null);
  const defaultRate = defaults?.hourlyRate ?? null;
  const rateCurrency = defaults?.currencyCode ?? null;
  const rateValue = rateDirty ? rate : (workTypeChanged ? '' : defaultRate ?? '');
  // `<input type="number" min={0}>` does not stop a typed negative here — the
  // submit is an onClick, not a form submit, so no constraint validation runs.
  // Name the problem rather than letting the button be a dead no-op.
  const typedRate = rateValue.trim();
  const parsedRate = typedRate === '' ? undefined : Math.round(Number(typedRate) * 100) / 100;
  const rateInvalid = parsedRate !== undefined && (!Number.isFinite(parsedRate) || parsedRate < 0);
  // Billable + no rate is precisely the row invoice assembly refuses to bill
  // (ALL_MISSING_RATE 409). Say it here, not three screens later. A bad rate is
  // a different complaint — never show both.
  const missingRate = !!ticketId && !workTypeChanged && billable && typedRate === '' && defaults?.coverage !== 'included';

  const mins = Math.round(Number(minutes));
  const minutesMissing = !Number.isFinite(mins) || mins <= 0;
  // Everything that depends on the clock, for the moment it is asked for: once
  // to draw the form, and again when Save is pressed.
  const planAt = (now: Date) => {
    const today = localDayOf(now);
    const earliest = earliestLogDay(now);
    const day = pickedDay ?? today;
    const dayProblem = day === '' ? t('ticketTimeBilling.dayMissing')
      // Years of other lengths than four do not sort as text.
      : !/^\d{4}-\d\d-\d\d$/.test(day) || day < earliest ? t('ticketTimeBilling.dayTooEarly', { from: writeDay(earliest) })
      : day > today ? t('ticketTimeBilling.dayInFuture')
      : null;
    const isEarlier = !dayProblem && day < today;
    const startTime = isEarlier ? chosenStart || null : null;
    // Said at once: it is wrong as typed, not merely missing.
    const lengthProblem = minutesMissing ? null
      : mins > TIME_ENTRY_MAX_MINUTES ? t('ticketTimeBilling.minutesTooMany')
      : isEarlier && !startTime && mins > longestEntryOf(day) ? t('ticketTimeBilling.minutesTooLong', { max: formatMinutes(longestEntryOf(day)) })
      : null;
    const span = dayProblem || minutesMissing || lengthProblem ? null : entrySpan(day, mins, now, startTime);
    const startProblem = span && span.end > now ? t('ticketTimeBilling.startInFuture') : null;
    return { today, earliest, day, dayProblem, isEarlier, startTime, lengthProblem, span, startProblem };
  };
  const { today, earliest, day, dayProblem, isEarlier, startTime, lengthProblem, span, startProblem } = planAt(new Date());
  // What the page filled in itself (the day, the ticket's defaults) is nobody's work.
  const typed = minutes !== '' || description !== '' || chosen !== null || ticketSearch !== '' || workTypeChanged
    || day !== today || chosenStart !== null
    || (billableOverride !== undefined && billableOverride !== (defaults?.isBillable ?? true))
    || (rateDirty && rate !== (workTypeChanged ? '' : defaultRate ?? ''));
  useUnsavedForm(typed);
  const showDayProblem = (asked || dayLeft) && dayProblem;
  const minutesProblem = lengthProblem ?? (asked && minutesMissing ? t('ticketTimeBilling.minutesMissing') : null);
  const startShown = isEarlier ? chosenStart ?? clockTimeOf(entrySpan(day, lengthProblem || minutesMissing ? 1 : mins).start) : '';
  // The timesheet goes by the UTC day of the start, invoices by that of the
  // end. Where one is not the chosen day (today, or a chosen start), say so.
  const settled = startProblem ? null : span;
  const listedDay = settled ? timesheetDayOf(settled.start.toISOString()) : day;
  const invoiceDay = settled ? timesheetDayOf(settled.end.toISOString()) : day;
  const endDay = settled ? localDayOf(settled.end) : day;

  const submit = async () => {
    if (sending.current) return;
    setAsked(true);
    const plan = planAt(new Date());
    redraw();
    // Midnight has made a picked today an earlier day: its time was not shown
    // yet. Show it now; the next press saves it.
    if (plan.isEarlier !== isEarlier) return;
    if (!ticketId || !plan.span || plan.startProblem) return;
    const { start, end } = plan.span;
    // Blank stays blank: omit hourlyRate so the server's org/category default
    // still applies. A typed rate is sent at the minor-unit precision the API
    // validator accepts (multipleOf 0.01). An invalid one is already named
    // inline by `rateInvalid`, so returning here is not silent.
    if (rateInvalid) return;
    const rateNumber = parsedRate;
    sending.current = true;
    setBusy(true);
    const text = messageText();
    const pressedAt = Date.now();
    lostAnswer.stop();
    const outcome = watchOutcome(text);
    const savedText = (entry: Saved | undefined) =>
      withApprovalHold(savedMessage?.({ startedAt: entry?.startedAt ?? start.toISOString() }) ?? t('ticketTimeBilling.toast.logged'), entry);
    const finish = async (entry: Saved | undefined) => {
      if (entry?.id) logged.current.add(entry.id);
      setWorkTypeId(undefined);
      setMinutes('');
      setDescription('');
      setRate('');
      setRateDirty(false);
      setBillableOverride(undefined);
      setChosen(null);
      setPickedDay(null);
      setChosenStart(null);
      setDayLeft(false);
      setAsked(false);
      await onLogged({ startedAt: entry?.startedAt ?? start.toISOString() }, mounted.current);
      // Notify the focus view's feed (and other billing listeners) so the new
      // time-entry line appears without a manual reload — mirrors the timer
      // start/stop and parts-mutation paths.
      broadcastBillingChanged();
    };
    /** The entry of this person with the times that were sent. Undefined: the list does not say. */
    const findEntry = ({ data: rows, since }: ServerRead<EntryRow[]>): EntryRow | null | undefined => {
      const at = (time: string | null) => (time ? Date.parse(time) : NaN);
      const found = rows.find((row) => !(row.id && logged.current.has(row.id)) && row.userId === userId && at(row.startedAt) === start.getTime()
        && at(row.endedAt) === end.getTime() && (row.description ?? '').trim() === description.trim()
        // Two entries of an earlier day can have the same times.
        && (!row.createdAt || since(row.createdAt, pressedAt)));
      if (found) return found;
      return rows.length >= READ_LIMIT && at(rows[rows.length - 1]!.startedAt) >= start.getTime() ? undefined : null;
    };
    try {
      const saved = await runAction({
        request: outcome.sent(() =>
          fetchWithAuth('/time-entries', {
            method: 'POST',
            body: JSON.stringify({
              ticketId,
              startedAt: start.toISOString(),
              endedAt: end.toISOString(),
              description: description || undefined,
              ...(canManageBilling && billableOverride !== undefined ? { isBillable: billable } : {}),
              // Untouched (undefined) omits the field so the server-side
              // category default applies; an explicit "No work type" sends null.
              ...(workTypeId !== undefined ? { workTypeId } : {}),
              ...(canManageBilling && rateDirty && rateNumber !== undefined ? { hourlyRate: rateNumber } : {}),
            }),
          })),
        errorFallback: t('ticketTimeBilling.toast.logFailed'),
        successMessage: (answer: { data?: Saved }) => savedText(answer.data),
        parseSuccess: (data) => requireApiAnswer(data) as { data?: Saved },
        suppressErrorToast: outcome.suppressErrorToast,
      });
      await finish(saved.data);
    } catch (err) {
      if (outcome.isNotKnown()) {
        onNotKnown?.({ startedAt: start.toISOString() });
        broadcastBillingChanged();
        const answer = await lostAnswer.check(async () => {
          const entries = await readForCheck<EntryRow[]>(`/tickets/${ticketId}/time-entries?limit=${READ_LIMIT}`);
          if (!Array.isArray(entries.data)) throw new Error('Answered without a list');
          return entries;
        }, (entries) => !!findEntry(entries));
        const entry = answer && typeof answer === 'object' ? findEntry(answer.value) : undefined;
        if (entry) {
          const found: Saved = { id: entry.id, startedAt: start.toISOString(), approvalHold: entry.billingStatus === 'awaiting_approval' };
          showToast({ type: 'success', message: text(savedText(found)) });
          await finish(found);
        } else if (entry === null) showToast({ type: 'error', message: text(t('ticketTimeBilling.toast.notSaved')) });
        // The entries do not say: the person looks. The notice says it already, unless the form is gone.
        else if (answer === 'gone') outcome.saidNotKnown();
        else lostAnswer.leaveOpen();
        return;
      }
      handleActionError(err, t('ticketTimeBilling.toast.logFailedSentence'));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="min-w-0 space-y-1.5" data-testid={testIdPrefix}>
    <fieldset disabled={busy} className="min-w-0 space-y-1.5">
      {chooseTicket && (
        // The search box is the only field in here.
        <div onChange={(e) => setTicketSearch((e.target as HTMLInputElement).value)}>
          <span id={id('ticket-label')} className="block text-xs text-muted-foreground">{t('ticketTimeBilling.chooseTicket')}</span>
          <TicketChoice
            value={chosen}
            onChange={choose}
            testId={id('ticket')}
            labelId={id('ticket-label')}
            describedBy={asked && !ticketId ? id('ticket-problem') : undefined}
          />
          {asked && !ticketId && <Problem id={id('ticket-problem')}>{t('ticketTimeBilling.ticketMissing')}</Problem>}
        </div>
      )}
      <label className="block text-xs text-muted-foreground">
        {t('ticketTimeBilling.day')}
        <input
          type="date"
          value={day}
          min={earliest}
          max={today}
          onChange={(e) => {
            setPickedDay(e.target.value);
            // Today has no start to choose: one set for another day must not wait hidden.
            if (e.target.value === today) setChosenStart(null);
          }}
          onFocus={() => setDayLeft(false)}
          onBlur={() => setDayLeft(true)}
          aria-invalid={showDayProblem ? true : undefined}
          aria-describedby={showDayProblem ? id('day-problem') : dayProblem ? undefined : id('day-words')}
          className="w-full rounded-md border bg-background px-2 py-1 text-xs text-foreground"
          data-testid={id('day')}
        />
      </label>
      {showDayProblem && <Problem id={id('day-problem')}>{showDayProblem}</Problem>}
      {!dayProblem && <p id={id('day-words')} className="text-xs text-foreground" data-testid={id('day-words')}>{writeDay(day, 'full')}</p>}
      <input
        type="number"
        min={1}
        step={1}
        value={minutes}
        onChange={(e) => setMinutes(e.target.value)}
        placeholder={t('ticketTimeBilling.minutes')}
        aria-label={t('ticketTimeBilling.minutes')}
        aria-invalid={minutesProblem ? true : undefined}
        aria-describedby={minutesProblem ? id('minutes-problem') : undefined}
        className="w-full rounded-md border bg-background px-2 py-1 text-xs"
        data-testid={id('minutes')}
      />
      {minutesProblem && <Problem id={id('minutes-problem')}>{minutesProblem}</Problem>}
      {isEarlier && (
        <label className="block text-xs text-muted-foreground">
          {t('ticketTimeBilling.start')}
          <input
            type="time"
            value={startShown}
            onChange={(e) => setChosenStart(e.target.value)}
            // Left empty: back to the proposed start. Skipped by a clock change: the time it becomes.
            onBlur={() => { if (chosenStart !== null) setChosenStart(chosenStart ? clockTimeOf(entrySpan(day, 1, undefined, chosenStart).start) : null); }}
            aria-invalid={startProblem ? true : undefined}
            aria-describedby={startProblem ? id('start-problem') : id('notes')}
            className="w-full rounded-md border bg-background px-2 py-1 text-xs text-foreground"
            data-testid={id('start')}
          />
        </label>
      )}
      {startProblem && <Problem id={id('start-problem')}>{startProblem}</Problem>}
      {/* Always there, so that a screen reader hears what appears in it. */}
      <div id={id('notes')} role="status" className="space-y-1.5">
        {isEarlier && settled && (
          <p className="text-xs text-foreground" data-testid={id('span')}>
            {t('ticketTimeBilling.savedSpan', { start: formatTime(settled.start, { timeStyle: 'short' }), end: formatTime(settled.end, { timeStyle: 'short' }) })}
          </p>
        )}
        {isEarlier && endDay !== day && (
          <p className="text-xs text-muted-foreground" data-testid={id('end-day')}>
            {t('ticketTimeBilling.endDay', { day: writeDay(endDay) })}
          </p>
        )}
        {listedDay !== day && (
          <p className="text-xs text-muted-foreground" data-testid={id('listed-day')}>
            {t('ticketTimeBilling.timesheetDay', { day: writeDay(listedDay) })}
          </p>
        )}
        {invoiceDay !== day && (
          <p className="text-xs text-muted-foreground" data-testid={id('invoice-day')}>
            {t('ticketTimeBilling.invoiceDay', { day: writeDay(invoiceDay) })}
          </p>
        )}
      </div>
      <input
        type="text"
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        placeholder={t('ticketTimeBilling.descriptionPlaceholder')}
        aria-label={t('common:labels.description')}
        className="w-full rounded-md border bg-background px-2 py-1 text-xs"
        data-testid={id('description')}
      />
      <p className="mt-1 text-xs text-muted-foreground" data-testid={testIdPrefix === 'ticket-billing-quick-add' ? 'time-entry-note-invoice-cue' : id('invoice-cue')}>
        {t('ticketTimeBilling.noteInvoiceCue')}
      </p>
      <label className="block text-xs text-muted-foreground">
        {t('workType.label')}
        <WorkTypeSelect value={workTypeId === undefined ? defaults?.workTypeId ?? null : workTypeId} onChange={setWorkTypeId} testId={id('work-type')} disabled={busy} />
      </label>
      <BillingOutcome stamp={defaults} overrides={canManageBilling ? { ...(billableOverride !== undefined ? { isBillable: billableOverride } : {}), ...(rateDirty && parsedRate !== undefined && !rateInvalid ? { hourlyRate: String(parsedRate) } : {}) } : undefined} pending={workTypeChanged} testId={id('outcome')} />
      <div className="flex items-center gap-1.5">
        <input
          type="number"
          min={0}
          step={0.01}
          readOnly={!canManageBilling}
          value={rateValue}
          onChange={(e) => { setRate(e.target.value); setRateDirty(true); }}
          placeholder={t('ticketTimeBilling.rate')}
          aria-label={rateCurrency
            ? t('ticketTimeBilling.rateWithCurrency', { currency: rateCurrency })
            : t('ticketTimeBilling.rate')}
          className="min-w-0 flex-1 rounded-md border bg-background px-2 py-1 text-xs"
          data-testid={id('rate')}
        />
        {/* Persistent, not a placeholder: the box is prefilled in the common
            case, and a placeholder would hide the currency exactly then. */}
        {rateCurrency && (
          <span className="shrink-0 text-xs text-muted-foreground" data-testid={id('rate-currency')}>
            {rateCurrency}
          </span>
        )}
      </div>
      <label className="flex items-center gap-1.5 text-xs">
        <input
          type="checkbox"
          checked={billable}
          disabled={!canManageBilling}
          onChange={(e) => setBillableOverride(e.target.checked)}
          data-testid={id('billable')}
        />
        {t('ticketTimeBilling.billable')}
      </label>
      {rateInvalid && (
        <p className="text-xs text-destructive-ink" data-testid={id('rate-invalid')}>
          {t('ticketTimeBilling.rateInvalid')}
        </p>
      )}
      {missingRate && (
        <p className="text-xs text-warning-ink" data-testid={id('no-rate')}>
          {t('ticketTimeBilling.noRateWarning')}
        </p>
      )}
    </fieldset>
      {lostAnswer.state && (
        <OutcomeNotice
          id={id('not-known')}
          state={lostAnswer.state}
          message={t('ticketTimeBilling.toast.notKnown')}
          onRetry={lostAnswer.retry}
          returnFocus={() => submitRef.current?.focus()}
          testId={id('not-known')}
          retryTestId={id('check-again')}
        />
      )}
      <button
        ref={submitRef}
        type="button"
        onClick={() => void submit()}
        // Not `disabled`, which would drop the focus of whoever pressed it.
        aria-disabled={busy || undefined}
        aria-describedby={lostAnswer.state ? id('not-known') : undefined}
        className="w-full rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        data-testid={id('submit')}
      >
        {busy && !lostAnswer.state ? t('common:states.saving') : t('common:actions.save')}
      </button>
    </div>
  );
}
