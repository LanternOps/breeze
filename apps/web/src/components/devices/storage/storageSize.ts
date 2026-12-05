/**
 * The shared storage size formatter bound to the web's active formatting
 * locale (the same one `formatNumber` uses), so the Storage card, the runway
 * list and the report preview print digits like the rest of the console.
 */
import { formatPacePerMonth, formatStorageBytes } from '@breeze/shared';
import { resolvedFormattingLocale } from '@/lib/i18n/format';

export function formatStorage(bytes: number): string {
  return formatStorageBytes(bytes, resolvedFormattingLocale());
}

export function formatStoragePace(paceBytesPerDay: number): string {
  return formatPacePerMonth(paceBytesPerDay, resolvedFormattingLocale());
}
