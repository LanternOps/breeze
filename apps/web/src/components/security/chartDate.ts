import { formatDate } from '@/lib/dateTimeFormat';

/** A chart point's day in the user's date format. "2026-12-01" is that calendar day, whatever the time zone. */
export function chartDate(value: unknown): string {
  const text = String(value);
  if (!/^\d{4}-\d{2}-\d{2}/.test(text)) return text;
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  return formatDate(day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : text, { fallback: text });
}
