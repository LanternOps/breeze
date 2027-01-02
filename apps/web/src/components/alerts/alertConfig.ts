import { AlertTriangle } from 'lucide-react';
import { formatDate as formatUserDate, formatDateTime as formatUserDateTime } from '@/lib/dateTimeFormat';
import { i18n } from '@/lib/i18n';
import { CHIP_TONE, SEVERITY_CHIP } from '../shared/chipTones';

export type AlertSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type AlertStatus = 'active' | 'acknowledged' | 'resolved' | 'suppressed' | 'dismissed';

/** The parts of a chip's classes, for a mark that draws only some of them. */
function severity(chip: string, dotColor: string) {
  const [border, bg, ...color] = chip.split(' ') as [string, string, ...string[]];
  return { border, bg, color: color.join(' '), dotColor, icon: AlertTriangle };
}

export const severityConfig: Record<
  AlertSeverity,
  { label: string; color: string; bg: string; border: string; dotColor: string; icon: typeof AlertTriangle }
> = {
  critical: { label: 'Critical', ...severity(SEVERITY_CHIP.critical, 'bg-red-500') },
  high: { label: 'High', ...severity(SEVERITY_CHIP.high, 'bg-orange-500') },
  medium: { label: 'Medium', ...severity(SEVERITY_CHIP.medium, 'bg-yellow-500') },
  low: { label: 'Low', ...severity(SEVERITY_CHIP.low, 'bg-sky-500') },
  info: { label: 'Info', ...severity(SEVERITY_CHIP.info, 'bg-gray-500') },
};

export const statusConfig: Record<AlertStatus, { label: string; color: string }> = {
  active: {
    label: 'Active',
    color: CHIP_TONE.danger,
  },
  acknowledged: {
    label: 'Acknowledged',
    color: CHIP_TONE.warning,
  },
  resolved: {
    label: 'Resolved',
    color: CHIP_TONE.success,
  },
  suppressed: {
    label: 'Suppressed',
    color: CHIP_TONE.neutral,
  },
  dismissed: {
    label: 'Dismissed',
    color: CHIP_TONE.neutral,
  },
};

export const severityOrder: AlertSeverity[] = ['critical', 'high', 'medium', 'low', 'info'];
export const statusOrder: AlertStatus[] = ['active', 'acknowledged', 'resolved', 'suppressed', 'dismissed'];

export function formatRelativeTime(dateString: string): string {
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return dateString;

  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / (1000 * 60));
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffMins < 1) return i18n.t('alerts:relativeTime.justNow');
  if (diffMins < 60) return i18n.t('alerts:relativeTime.minutesAgo', { count: diffMins });
  if (diffHours < 24) return i18n.t('alerts:relativeTime.hoursAgo', { count: diffHours });
  if (diffDays < 7) return i18n.t('alerts:relativeTime.daysAgo', { count: diffDays });
  return formatUserDate(date);
}

export function formatDateTime(dateString: string): string {
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return dateString;
  return formatUserDateTime(date);
}

/** An action on this many alerts or more asks first; on fewer, one press is enough. */
export const CONFIRM_BULK_FROM = 3;

/** A ticket somebody still works on: a second one for the same alert would duplicate it. */
export function isOpenTicketStatus(status: string): boolean {
  return status !== 'resolved' && status !== 'closed';
}

/** `POST /alerts/bulk` takes this many alerts in one request, and `GET /alerts` gives as many in one answer. */
export const MAX_BULK_ALERTS = 100;
