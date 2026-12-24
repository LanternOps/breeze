/** By the number a cron expression has for the day. */
export const CRON_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function wholeNumber(field: string, min: number, max: number): number | null {
  if (!/^\d{1,2}$/.test(field)) return null;
  const value = Number(field);
  return value >= min && value <= max ? value : null;
}

function dayName(field: string): string | null {
  const index = wholeNumber(field, 0, 7);
  if (index !== null) return CRON_DAYS[index % 7]!;
  return CRON_DAYS.find((day) => day.slice(0, 3).toUpperCase() === field.toUpperCase()) ?? null;
}

export type SimpleCron =
  | { cadence: 'daily'; time: string }
  | { cadence: 'weekly'; time: string; dayOfWeek: string }
  | { cadence: 'monthly'; time: string; dayOfMonth: string };

/** A cron expression that means exactly one time a day, a week or a month; null for any other. */
export function parseSimpleCron(cron: string | undefined): SimpleCron | null {
  const parts = (cron ?? '').trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const minute = wholeNumber(parts[0]!, 0, 59);
  const hour = wholeNumber(parts[1]!, 0, 23);
  if (minute === null || hour === null || parts[3] !== '*') return null;
  const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  const anyDayOfMonth = parts[2] === '*' || parts[2] === '?';
  const anyDayOfWeek = parts[4] === '*' || parts[4] === '?';

  if (anyDayOfMonth && anyDayOfWeek) return { cadence: 'daily', time };
  if (anyDayOfMonth) {
    const dayOfWeek = dayName(parts[4]!);
    return dayOfWeek ? { cadence: 'weekly', time, dayOfWeek } : null;
  }
  // Only the days that every month has.
  const dayOfMonth = anyDayOfWeek ? wholeNumber(parts[2]!, 1, 28) : null;
  return dayOfMonth === null ? null : { cadence: 'monthly', time, dayOfMonth: String(dayOfMonth) };
}
