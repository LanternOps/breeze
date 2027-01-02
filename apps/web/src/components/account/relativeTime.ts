// Relative times of the account and administration pages, in the language of the page.
// Older than about a month, the date says more than "3 months ago".
import { formatDate, formatDateTime, formatRelativeTime } from '@/lib/dateTimeFormat';
import { i18n } from '@/lib/i18n';

const MONTH_MS = 30 * 24 * 3_600_000;

export function formatRelative(input: string | null | undefined): string {
  if (!input) return i18n.t('common:account.never');
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) return i18n.t('common:states.unknown');
  if (Math.abs(Date.now() - date.getTime()) < MONTH_MS) return formatRelativeTime(date);
  return formatDate(date, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function formatAbsolute(input: string | null | undefined): string {
  if (!input) return '—';
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) return '—';
  return formatDateTime(date, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
