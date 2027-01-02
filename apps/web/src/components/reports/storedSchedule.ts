import type { ReportBuilderFormValues } from './ReportBuilder';

/** A value of the stored JSON as text; nothing for one that is not there. */
const textOf = (value: unknown): string | undefined => {
  if (value === undefined || value === null || value === '') return undefined;
  return typeof value === 'object' ? JSON.stringify(value) : String(value).trim();
};

/**
 * The run time and day of a stored report (`config.schedule`) for the form. A
 * number stands for the same text, as the schedule reads it. A value that the
 * form does not know is passed on as it is, never replaced by a default.
 */
export function storedScheduleFields(
  config: Record<string, unknown>,
): Partial<Pick<ReportBuilderFormValues, 'scheduleTime' | 'scheduleDay' | 'scheduleDate'>> {
  const schedule = config.schedule;
  if (typeof schedule !== 'object' || schedule === null || Array.isArray(schedule)) return {};
  const { time, day, date } = schedule as Record<string, unknown>;
  const scheduleTime = textOf(time)?.replace(/^(\d):(\d\d)$/, '0$1:$2');
  const dayText = textOf(day);
  const scheduleDay = dayText && /^(mon|tues|wednes|thurs|fri|satur|sun)day$/i.test(dayText) ? dayText.toLowerCase() : dayText;
  const scheduleDate = textOf(date)?.replace(/^0+(?=\d)/, '');
  return {
    ...(scheduleTime ? { scheduleTime } : {}),
    ...(scheduleDay ? { scheduleDay } : {}),
    ...(scheduleDate ? { scheduleDate } : {}),
  };
}

/** What the time field of a browser can show. */
export const isRunTime = (time: string): boolean => /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
