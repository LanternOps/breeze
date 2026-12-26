import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { formatDateTime } from '../../lib/dateTimeFormat';
import { formatMinutes } from '../../lib/timeFormat';
import { planTimes, timesDraftOf, type EntryTimes, type TimesDraft, type TimesPlan } from './entryTimes';

/** The start and end of one entry while they are being corrected. */
export interface TimesEdit {
  entryId: string;
  /** The times the entry had when the form was opened. */
  from: EntryTimes;
  draft: TimesDraft;
  /** A problem is said once its side is left or Save is pressed, not while typing. */
  judged: { start: boolean; end: boolean };
  /** Times that were sent without an answer: sent again with the next Save. */
  resend: Array<keyof EntryTimes>;
  /** The server's refusal, until something is changed. `field` null: about the entry as a whole. */
  refusal: { field: 'start' | 'end' | null; message: string } | null;
}

export function openTimesEdit(entryId: string, from: EntryTimes): TimesEdit {
  return { entryId, from, draft: timesDraftOf(from), judged: { start: false, end: false }, resend: [], refusal: null };
}

export const planOf = (edit: TimesEdit): TimesPlan => planTimes(edit.from, edit.draft, new Date(), edit.resend);

const inputClass = 'rounded-md border bg-background px-2 py-1 text-sm';

function Problem({ id, children }: { id: string; children: string }) {
  return <p id={id} role="alert" className="text-xs text-destructive-ink" data-testid={id}>{children}</p>;
}

export default function EntryTimesFields({ edit, onEdit }: {
  edit: TimesEdit;
  onEdit: (change: (cur: TimesEdit) => TimesEdit) => void;
}) {
  const { t } = useTranslation('common');
  const id = (part: string) => `timesheet-edit-${part}-${edit.entryId}`;
  const { draft, refusal } = edit;
  const plan = planOf(edit);
  const type = (which: 'start' | 'end', change: Partial<TimesDraft>) => onEdit((cur) => ({
    ...cur,
    draft: { ...cur.draft, ...change },
    // What is wrong with the end depends on the start, not the other way round.
    judged: { start: which === 'start' ? false : cur.judged.start, end: false },
    refusal: null,
  }));

  const words = plan.problem && edit.judged[plan.problem.field]
    ? plan.problem.reason === 'missing' ? t('longTail.time.TimesheetPage.times.missing')
      : plan.problem.reason === 'endNotAfterStart' ? t('longTail.time.TimesheetPage.times.endNotAfterStart')
      : t(/* i18n-dynamic */ `errors:${plan.problem.reason}`)
    : null;
  const shown = words && plan.problem ? { field: plan.problem.field, message: words } : refusal;

  // The person's own clock is named where it differs from the timesheet's.
  const elsewhere = [plan.start, plan.end].some((d) => d && d.getTimezoneOffset() !== 0);
  const onOwnClock = (d: Date) => formatDateTime(d, { dateStyle: 'medium', timeStyle: 'short' });

  const side = (which: 'start' | 'end') => {
    const start = which === 'start';
    const wrong = shown?.field === which;
    const common = {
      onBlur: () => onEdit((cur) => ({ ...cur, judged: { ...cur.judged, [which]: true } })),
      'aria-invalid': wrong ? true : undefined,
      'aria-describedby': wrong ? id(`${which}-problem`) : id('zone'),
      className: inputClass,
    };
    return (
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="w-12 text-xs text-muted-foreground">{start ? t('longTail.time.TimesheetPage.times.start') : t('longTail.time.TimesheetPage.times.end')}</span>
          <input
            {...common}
            type="date"
            value={start ? draft.startDay : draft.endDay}
            onChange={(e) => type(which, start ? { startDay: e.target.value } : { endDay: e.target.value })}
            aria-label={start ? t('longTail.time.TimesheetPage.times.startDay') : t('longTail.time.TimesheetPage.times.endDay')}
            id={id(`${which}-day`)}
            data-testid={id(`${which}-day`)}
          />
          <input
            {...common}
            type="time"
            value={start ? draft.startClock : draft.endClock}
            onChange={(e) => type(which, start ? { startClock: e.target.value } : { endClock: e.target.value })}
            aria-label={start ? t('longTail.time.TimesheetPage.times.startTime') : t('longTail.time.TimesheetPage.times.endTime')}
            id={id(`${which}-time`)}
            data-testid={id(`${which}-time`)}
          />
        </div>
        {wrong && <Problem id={id(`${which}-problem`)}>{shown.message}</Problem>}
      </div>
    );
  };

  return (
    <div className="w-full space-y-2">
      <div className="flex flex-wrap items-start gap-x-6 gap-y-2">
        {side('start')}
        {side('end')}
      </div>
      {shown && shown.field === null && <Problem id={id('times-problem')}>{shown.message}</Problem>}
      <p role="status" className="text-sm tabular-nums" data-testid={id('duration')}>
        {t('longTail.time.TimesheetPage.times.duration', { duration: plan.minutes === null ? '—' : formatMinutes(plan.minutes) })}
      </p>
      <p id={id('zone')} className="text-xs text-muted-foreground" data-testid={id('zone')}>{t('longTail.time.TimesheetPage.times.zone')}</p>
      {elsewhere && plan.start && plan.end && (
        <p className="text-xs text-muted-foreground" data-testid={id('local')}>
          {t('longTail.time.TimesheetPage.times.local', { start: onOwnClock(plan.start), end: onOwnClock(plan.end) })}
        </p>
      )}
    </div>
  );
}
