import type { TFunction } from 'i18next';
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
  // The scheduler reads numbers only: with a day's name or a `?` it never runs.
  const parsed = /[a-z?]/i.test(cron) ? null : parseSimpleCron(cron);
  switch (parsed?.cadence) {
    case 'daily': return t('scripts:automationRunHistory.trigger.daily', { time: parsed.time });
    case 'weekly': return t('discovery:discoveryPage.schedule.weekly', {
      day: t(/* i18n-dynamic */ `discovery:discoveryPage.days.${parsed.dayOfWeek.toLowerCase()}`), time: parsed.time,
    });
    case 'monthly': return t('discovery:discoveryPage.schedule.monthly', { day: parsed.dayOfMonth, time: parsed.time });
    default: return null;
  }
}
