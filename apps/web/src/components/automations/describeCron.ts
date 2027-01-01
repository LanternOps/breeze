import type { TFunction } from 'i18next';
import { parseFiveFieldCron } from '@breeze/shared';
import { i18n } from '@/lib/i18n';
import { parseSimpleCron } from '@/lib/simpleCron';

const EVERY_HOUR = /^(\S+) \* \* \* \*$/;

/** "06:15" for a plain `M H * * *` cron; null for any other. */
export function dailyCronTime(cron: string): string | null {
  const parsed = parseSimpleCron(cron);
  return parsed?.cadence === 'daily' ? parsed.time : null;
}

/** "15", "0,30", "10-20" and mixes of them: minutes that can be read as they stand. */
function isMinuteList(field: string): boolean {
  return field.split(',').every((item) => {
    if (!/^\d{1,2}(-\d{1,2})?$/.test(item)) return false;
    const [from, to = from] = item.split('-').map(Number) as [number, number?];
    return from <= to && to < 60;
  });
}

/** More times or days than these are no longer read as a sentence. */
const MAX_TIMES = 6;
const MAX_MONTH_DAYS = 7;

const twoDigits = (value: number): string => String(value).padStart(2, '0');
const inOrder = (values: ReadonlySet<number>): number[] => [...values].sort((a, b) => a - b);

/** Names of days and lists in the language of the sentence around them, not in the one chosen for numbers. */
const wordsLanguage = (): string => i18n.resolvedLanguage ?? i18n.language;
const listed = (items: string[]): string => new Intl.ListFormat(wordsLanguage(), { style: 'long', type: 'conjunction' }).format(items);
/** 0 is Sunday, as in a cron expression; 1 January 2023 was one. */
const weekdayName = (day: number): string =>
  new Intl.DateTimeFormat(wordsLanguage(), { weekday: 'long', timeZone: 'UTC' }).format(Date.UTC(2023, 0, 1 + day));

/** A few times a day, on every day, on some days of the week or on some days of the month. */
function describeTimesAndDays(cron: string, t: TFunction<'scripts'>): string | null {
  const fields = parseFiveFieldCron(cron);
  if (!fields || fields.months.size !== 12 || fields.hours.size * fields.minutes.size > MAX_TIMES) return null;
  // With both kinds of days, a day of either kind matches: too much for one sentence.
  if (fields.domRestricted && fields.dowRestricted) return null;
  const times = listed(inOrder(fields.hours).flatMap((hour) => inOrder(fields.minutes).map((minute) => `${twoDigits(hour)}:${twoDigits(minute)}`)));
  if (fields.daysOfMonth.size === 31 && fields.daysOfWeek.size === 7) return t('scripts:automationForm.cron.everyDayAt', { times });
  if (fields.dowRestricted) {
    // The week from Monday to Sunday.
    const days = inOrder(fields.daysOfWeek).sort((a, b) => (a || 7) - (b || 7)).map(weekdayName);
    return t('scripts:automationForm.cron.onWeekdays', { days: listed(days), times });
  }
  const days = inOrder(fields.daysOfMonth);
  if (days.length > MAX_MONTH_DAYS) return null;
  const schedule = days.length === 1
    ? t('scripts:automationForm.cron.onMonthDay', { day: days[0], times })
    : t('scripts:automationForm.cron.onMonthDays', { days: listed(days.map(String)), times });
  // Not every month has a day 29, 30 or 31.
  if (!days.some((day) => day > 28)) return schedule;
  return days.length === 1
    ? t('scripts:automationForm.cron.exceptShortMonths', { schedule })
    : t('scripts:automationForm.cron.skippingMissingDays', { schedule });
}

/**
 * A cron expression in words, or null when there are none for it: words that
 * leave a part of the schedule out would be wrong, so the caller then shows the
 * expression. Shared by the job form and the flow's trigger. `t` reads `scripts`.
 */
export function describeCron(expression: string, t: TFunction<'scripts'>): string | null {
  const cron = expression.trim().split(/\s+/).join(' ');
  switch (cron) {
    case '0 * * * *': return t('scripts:automationForm.cron.everyHourAtMinuteZero');
    case '*/5 * * * *': return t('scripts:automationForm.cron.everyFiveMinutes');
    case '*/15 * * * *': return t('scripts:automationForm.cron.everyFifteenMinutes');
    case '*/30 * * * *': return t('scripts:automationForm.cron.everyThirtyMinutes');
    case '0 0 * * *': return t('scripts:automationForm.cron.everyDayAtMidnight');
    case '0 9 * * *': return t('scripts:automationForm.cron.everyDayAtNine');
    case '0 9 * * 1-5': return t('scripts:automationForm.cron.weekdaysAtNine');
    case '0 0 * * 0': return t('scripts:automationForm.cron.everySundayAtMidnight');
    case '0 0 1 * *': return t('scripts:automationForm.cron.firstDayEveryMonth');
    default:
  }
  const minute = EVERY_HOUR.exec(cron)?.[1];
  if (minute === '*') return t('scripts:automationForm.cron.everyMinute');
  if (minute && /^\*\/\d{1,2}$/.test(minute)) {
    const step = Number(minute.slice(2));
    if (step === 1) return t('scripts:automationForm.cron.everyMinute');
    // A step past the end of the hour leaves its first minute.
    if (step >= 60) return t('scripts:automationForm.cron.everyHourAtMinuteZero');
    // `*/45` runs at :00 and :45, which is not every 45 minutes.
    return step > 1 && step < 60 && 60 % step === 0 ? t('scripts:automationForm.cron.everyNMinutes', { count: step }) : null;
  }
  if (minute && isMinuteList(minute)) return t('scripts:automationForm.cron.everyHourAtMinute', { minute });
  const parsed = parseSimpleCron(cron);
  switch (parsed?.cadence) {
    case 'daily': return t('scripts:automationRunHistory.trigger.daily', { time: parsed.time });
    case 'weekly': return t('discovery:discoveryPage.schedule.weekly', {
      day: t(/* i18n-dynamic */ `discovery:discoveryPage.days.${parsed.dayOfWeek.toLowerCase()}`), time: parsed.time,
    });
    case 'monthly': return t('discovery:discoveryPage.schedule.monthly', { day: parsed.dayOfMonth, time: parsed.time });
    default: return describeTimesAndDays(cron, t);
  }
}
