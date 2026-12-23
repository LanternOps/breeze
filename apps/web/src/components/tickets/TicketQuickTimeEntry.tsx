import { useEffect, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { useIsOrganizationScope } from '../../lib/partnerOnlyFeatures';
import { usePermissions } from '../../lib/permissions';
import { runAction, handleActionError } from '../../lib/runAction';
import { broadcastBillingChanged } from '../../lib/timerActions';
import { watchOutcome } from '../../lib/billingWrite';
import { requireApiAnswer } from '../../lib/unknownOutcome';
import { formatDate } from '../../lib/dateTimeFormat';
import { entrySpan, localDayOf, timesheetDayOf } from '../time/timeEntryDay';
import TicketChoice, { type ChosenTicket } from './TicketChoice';
import BillingOutcome, { type BillingOutcomeStamp } from '../time/BillingOutcome';
import WorkTypeSelect from '../shared/WorkTypeSelect';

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
}

function Problem({ id, children }: { id: string; children: string }) {
  return <p id={id} role="alert" className="text-xs text-destructive-ink" data-testid={id}>{children}</p>;
}

/**
 * Log time on a ticket: day, minutes, description, work type, rate, billable.
 * The one place the quick time entry is written (POST /time-entries), shared by
 * the Time & billing section, the composer's Log time and the timesheet.
 * `entrySpan` decides when an entry of an earlier day starts.
 */
export default function TicketQuickTimeEntry({ ticketId: fixedTicketId, chooseTicket = false, defaults: defaultsProp, testIdPrefix = 'ticket-billing-quick-add', onLogged, onNotKnown }: Props) {
  const { t } = useTranslation('tickets');
  const { can } = usePermissions();
  const canManageBilling = can('time_entries', 'manage_billing');
  // billing-summary is partner-only on the API; no prefill fetch for an
  // organization-scope token (#13578).
  const orgScope = useIsOrganizationScope();
  const [loadedDefaults, setLoadedDefaults] = useState<QuickTimeDefaults>(null);
  const defaults = defaultsProp === undefined ? loadedDefaults : defaultsProp;
  const [chosen, setChosen] = useState<ChosenTicket | null>(null);
  const ticketId = fixedTicketId ?? chosen?.id;
  const today = localDayOf(new Date());
  const [day, setDay] = useState(today);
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
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // What is missing is said after the first press of Save, not while typing.
  const [asked, setAsked] = useState(false);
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
  const dayProblem = day === '' ? t('ticketTimeBilling.dayMissing') : day > today ? t('ticketTimeBilling.dayInFuture') : null;
  // The timesheet goes by the UTC day. Only an entry of today can differ (an
  // earlier day is placed where the two agree), and then it is said here.
  const listedDay = !minutesMissing && day === today ? timesheetDayOf(entrySpan(day, mins).start.toISOString()) : day;

  const submit = async () => {
    if (sending.current) return;
    setAsked(true);
    if (!ticketId || minutesMissing || dayProblem) return;
    // Blank stays blank: omit hourlyRate so the server's org/category default
    // still applies. A typed rate is sent at the minor-unit precision the API
    // validator accepts (multipleOf 0.01). An invalid one is already named
    // inline by `rateInvalid`, so returning here is not silent.
    if (rateInvalid) return;
    const rateNumber = parsedRate;
    sending.current = true;
    setBusy(true);
    const { start, end } = entrySpan(day, mins);
    const outcome = watchOutcome();
    try {
      const saved = await runAction({
        request: () =>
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
          }),
        errorFallback: t('ticketTimeBilling.toast.logFailed'),
        successMessage: t('ticketTimeBilling.toast.logged'),
        parseSuccess: (data) => requireApiAnswer(data) as { data?: { startedAt?: string } },
        suppressErrorToast: outcome.suppressErrorToast,
      });
      setWorkTypeId(undefined);
      setMinutes('');
      setDescription('');
      setRate('');
      setRateDirty(false);
      setBillableOverride(undefined);
      setChosen(null);
      setDay(localDayOf(new Date()));
      setAsked(false);
      await onLogged({ startedAt: saved.data?.startedAt ?? start.toISOString() }, mounted.current);
      // Notify the focus view's feed (and other billing listeners) so the new
      // time-entry line appears without a manual reload — mirrors the timer
      // start/stop and parts-mutation paths.
      broadcastBillingChanged();
    } catch (err) {
      if (outcome.saidNotKnown()) {
        onNotKnown?.({ startedAt: start.toISOString() });
        broadcastBillingChanged();
        return;
      }
      handleActionError(err, t('ticketTimeBilling.toast.logFailedSentence'));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  return (
    <fieldset disabled={busy} className="min-w-0 space-y-1.5" data-testid={testIdPrefix}>
      {chooseTicket && (
        <div>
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
          max={today}
          onChange={(e) => setDay(e.target.value)}
          aria-invalid={asked && dayProblem ? true : undefined}
          aria-describedby={asked && dayProblem ? id('day-problem') : undefined}
          className="w-full rounded-md border bg-background px-2 py-1 text-xs text-foreground"
          data-testid={id('day')}
        />
      </label>
      {asked && dayProblem && <Problem id={id('day-problem')}>{dayProblem}</Problem>}
      {listedDay !== day && (
        <p className="text-xs text-muted-foreground" data-testid={id('listed-day')}>
          {t('ticketTimeBilling.timesheetDay', { day: formatDate(`${listedDay}T00:00:00Z`, { timeZone: 'UTC', dateStyle: 'medium' }) })}
        </p>
      )}
      <input
        type="number"
        min={1}
        step={1}
        value={minutes}
        onChange={(e) => setMinutes(e.target.value)}
        placeholder={t('ticketTimeBilling.minutes')}
        aria-label={t('ticketTimeBilling.minutes')}
        aria-invalid={asked && minutesMissing ? true : undefined}
        aria-describedby={asked && minutesMissing ? id('minutes-problem') : undefined}
        className="w-full rounded-md border bg-background px-2 py-1 text-xs"
        data-testid={id('minutes')}
      />
      {asked && minutesMissing && <Problem id={id('minutes-problem')}>{t('ticketTimeBilling.minutesMissing')}</Problem>}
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
      <button
        type="button"
        onClick={() => void submit()}
        disabled={busy}
        className="w-full rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground disabled:opacity-50"
        data-testid={id('submit')}
      >
        {busy ? t('common:states.saving') : t('common:actions.save')}
      </button>
    </fieldset>
  );
}
