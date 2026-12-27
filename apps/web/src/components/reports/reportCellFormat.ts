import { formatDate, formatDateTime } from '@/lib/dateTimeFormat';
import { isDateOnly } from '@/lib/dateOnly';
import { DISPLAY_ACRONYMS } from '@/lib/displayAcronyms';

/** A report row key as a column header: `lastSeenAt` → "Last Seen At". */
export function formatReportColumnHeader(column: string): string {
  return column
    .replace(/([A-Z])/g, ' $1')
    .replace(/_/g, ' ')
    .trim()
    .split(/\s+/)
    .map(word => DISPLAY_ACRONYMS[word.toLowerCase()] ?? word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/** A report cell as text, for every on-screen view of report rows. */
export function formatReportCell(value: unknown, { yes, no, timeZone }: { yes: string; no: string; timeZone?: string }): string {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'boolean') return value ? yes : no;
  if (value instanceof Date) return formatDateTime(value, { timeZone });
  // A bare calendar date has no instant: format it in UTC so it cannot shift a day (#13284).
  if (typeof value === 'string' && isDateOnly(value)) return formatDate(value, { timeZone: 'UTC' });
  if (typeof value === 'string' && value.match(/^\d{4}-\d{2}-\d{2}/)) {
    return formatDateTime(value, { timeZone });
  }
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}
