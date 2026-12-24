import type { TFunction } from 'i18next';

const DAILY = /^(\d{1,2}) (\d{1,2}) \* \* \*$/;
const EVERY_HOUR = /^(\S+) \* \* \* \*$/;

/** "06:15" for a plain `M H * * *` cron; null for any other. */
export function dailyCronTime(cron: string): string | null {
  const match = DAILY.exec(cron.trim());
  if (!match) return null;
  const minute = Number(match[1]);
  const hour = Number(match[2]);
  return minute < 60 && hour < 24 ? `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` : null;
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
    // `*/45` runs at :00 and :45, which is not every 45 minutes.
    return step > 1 && step < 60 && 60 % step === 0 ? t('scripts:automationForm.cron.everyNMinutes', { count: step }) : null;
  }
  if (minute && /^\d{1,2}$/.test(minute) && Number(minute) < 60) return t('scripts:automationForm.cron.everyHourAtMinute', { minute });
  const time = dailyCronTime(cron);
  return time ? t('scripts:automationRunHistory.trigger.daily', { time }) : null;
}
