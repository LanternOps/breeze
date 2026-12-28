import { AlertTriangle } from 'lucide-react';
import { formatDate as formatUserDate, formatDateTime as formatUserDateTime } from '@/lib/dateTimeFormat';
import { i18n } from '@/lib/i18n';

export type AlertSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type AlertStatus = 'active' | 'acknowledged' | 'resolved' | 'suppressed' | 'dismissed';

export const severityConfig: Record<
  AlertSeverity,
  { label: string; color: string; bg: string; border: string; dotColor: string; icon: typeof AlertTriangle }
> = {
  critical: {
    label: 'Critical',
    color: 'text-red-700 dark:text-red-400',
    bg: 'bg-red-500/10',
    border: 'border-red-500/30',
    dotColor: 'bg-red-500',
    icon: AlertTriangle,
  },
  high: {
    label: 'High',
    color: 'text-orange-700 dark:text-orange-400',
    bg: 'bg-orange-500/10',
    border: 'border-orange-500/30',
    dotColor: 'bg-orange-500',
    icon: AlertTriangle,
  },
  medium: {
    label: 'Medium',
    color: 'text-yellow-700 dark:text-yellow-400',
    bg: 'bg-yellow-500/10',
    border: 'border-yellow-500/30',
    dotColor: 'bg-yellow-500',
    icon: AlertTriangle,
  },
  low: {
    label: 'Low',
    color: 'text-blue-700 dark:text-blue-400',
    bg: 'bg-blue-500/10',
    border: 'border-blue-500/30',
    dotColor: 'bg-blue-500',
    icon: AlertTriangle,
  },
  info: {
    label: 'Info',
    color: 'text-gray-700 dark:text-gray-400',
    bg: 'bg-gray-500/10',
    border: 'border-gray-500/30',
    dotColor: 'bg-gray-500',
    icon: AlertTriangle,
  },
};

export const statusConfig: Record<AlertStatus, { label: string; color: string }> = {
  active: {
    label: 'Active',
    color: 'bg-destructive/15 text-destructive border-destructive/30 dark:bg-destructive/20 dark:border-destructive/30',
  },
  acknowledged: {
    label: 'Acknowledged',
    color: 'bg-warning/15 text-warning border-warning/30 dark:bg-warning/20 dark:border-warning/30',
  },
  resolved: {
    label: 'Resolved',
    color: 'bg-success/15 text-success border-success/30 dark:bg-success/20 dark:border-success/30',
  },
  suppressed: {
    label: 'Suppressed',
    color: 'bg-muted text-muted-foreground border-border',
  },
  dismissed: {
    label: 'Dismissed',
    color: 'bg-muted text-muted-foreground border-border',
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
