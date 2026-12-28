import { CalendarRange } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isRealCalendarDate } from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';
import type { ReportDateRange } from './builderReportConfig';

const PRESETS = ['all_time', 'last_7_days', 'last_30_days', 'last_90_days', 'custom'] as const;
type Preset = (typeof PRESETS)[number];

const DAY_END = 'T23:59:59.999Z';

/** The moment a bound stands for, as the generators read it: without a time it
 *  is the start of that day in UTC. Null when it is not a date. */
function instantOf(bound: string): Date | null {
  const date = new Date(/T.*(Z|[+-]\d{2}:?\d{2})$/.test(bound) || !bound.includes('T') ? bound : `${bound}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}
/** The day of a bound in UTC. */
const dayOf = (bound: string | undefined) => (bound ? instantOf(bound)?.toISOString().slice(0, 10) ?? bound.slice(0, 10) : '');

/** The bounds of a period that does not cover whole UTC days (another writer
 *  stored it), or null when it does. */
function exactBounds(range: ReportDateRange | null): { start: Date | null; end: Date | null } | null {
  const start = range?.start ? instantOf(range.start) : null;
  const end = range?.end ? instantOf(range.end) : null;
  const whole =
    (!start || start.toISOString().endsWith('T00:00:00.000Z')) && (!end || end.toISOString().endsWith(DAY_END));
  return whole ? null : { start, end };
}

/** The choice a range stands for, as the generators resolve it
 *  (`resolveReportDateRange`): explicit dates win over a preset, and anything
 *  that names neither covers all time. */
export function dateRangePreset(range: ReportDateRange | null): Preset {
  if (!range) return 'all_time';
  if (range.start || range.end) return 'custom';
  return range.preset !== 'custom' && PRESETS.some((preset) => preset === range.preset) ? (range.preset as Preset) : 'all_time';
}

export type DateRangeIssue = 'missing' | 'invalid' | 'order';

/** Why dates a person is choosing cannot be stored yet. */
export function dateRangeIssue(range: ReportDateRange | null): DateRangeIssue | null {
  if (range?.preset !== 'custom') return null;
  const [start, end] = [dayOf(range.start), dayOf(range.end)];
  if (!start || !end) return 'missing';
  if (!isRealCalendarDate(start) || !isRealCalendarDate(end)) return 'invalid';
  return start > end ? 'order' : null;
}

/** The period of an alert or performance report (`config.dateRange`). */
export function ReportDateRangeField({
  value,
  editing,
  issue,
  defaultDays,
  onChange,
}: {
  value: ReportDateRange | null;
  /** The user chose "custom" here: its dates may still be empty. */
  editing: boolean;
  issue: DateRangeIssue | null;
  /** Days that a report without a period covers when it is not all time. */
  defaultDays?: number;
  onChange: (value: ReportDateRange | null) => void;
}) {
  const { t } = useTranslation('reports');
  const preset = editing && value?.preset === 'custom' ? 'custom' : dateRangePreset(value);
  const exact = exactBounds(value);
  const moment = (date: Date) => formatDateTime(date, { timeZone: 'UTC' });
  const zoneNote = !exact
    ? t('reports.reportBuilder.period.zone.wholeDays')
    : exact.start && exact.end
      ? t('reports.reportBuilder.period.zone.between', { start: moment(exact.start), end: moment(exact.end) })
      : exact.start
        ? t('reports.reportBuilder.period.zone.from', { start: moment(exact.start) })
        : t('reports.reportBuilder.period.zone.until', { end: moment(exact.end!) });
  // A bound is an instant for the generators: the last day counts up to its end.
  const setBound = (bound: 'start' | 'end', day: string) =>
    onChange({
      ...value,
      preset: 'custom',
      [bound]: day ? (bound === 'end' ? `${day}${DAY_END}` : day) : undefined,
    });

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs space-y-4">
      <div className="flex items-center gap-2">
        <CalendarRange className="h-4 w-4 text-muted-foreground" />
        <div>
          <h2 className="text-sm font-semibold">{t('reports.reportBuilder.period.title')}</h2>
          <p className="text-xs text-muted-foreground">{t('reports.reportBuilder.period.description')}</p>
        </div>
      </div>
      <select
        aria-label={t('reports.reportBuilder.period.title')}
        data-testid="report-date-range-preset"
        value={preset}
        onChange={(event) => {
          const next = event.target.value as Preset;
          onChange(next === 'all_time' ? null : { preset: next });
        }}
        className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
      >
        {PRESETS.map((option) => (
          <option key={option} value={option}>
            {t(/* i18n-dynamic */ `reports.reportBuilder.period.presets.${option}`)}
          </option>
        ))}
      </select>
      {preset === 'all_time' && defaultDays !== undefined && (
        <p data-testid="report-date-range-default-days" className="text-xs text-muted-foreground">
          {t('reports.reportBuilder.period.defaultDays', { days: defaultDays })}
        </p>
      )}
      {preset === 'custom' && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
          {(['start', 'end'] as const).map((bound) => (
            <label key={bound} className="block min-w-0 space-y-2">
              <span className="block text-xs font-medium text-muted-foreground">
                {bound === 'start' ? t('reports.reportPeriod.start') : t('reports.reportPeriod.end')}
              </span>
              <input
                type="date"
                data-testid={`report-date-range-${bound}`}
                value={dayOf(value?.[bound])}
                onChange={(event) => setBound(bound, event.target.value)}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </label>
          ))}
        </div>
      )}
      {preset === 'custom' && (
        <p data-testid="report-date-range-zone" className="text-xs text-muted-foreground">{zoneNote}</p>
      )}
      {issue && (
        <p data-testid="report-date-range-error" role="alert" className="text-xs text-destructive">
          {t(/* i18n-dynamic */ `reports.reportPeriod.errors.${issue}`)}
        </p>
      )}
    </div>
  );
}
