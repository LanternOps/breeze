import { useTranslation } from 'react-i18next';
import { Bell, Clock, ExternalLink, Mail, MessageSquare } from 'lucide-react';
import { cn } from '@/lib/utils';
import '../../lib/i18n';
import { formatRelativeTime } from './alertConfig';

export type NotificationHistory = {
  id: string;
  channelType: 'email' | 'slack' | 'teams' | 'pagerduty' | 'webhook' | 'sms';
  // null once the channel is deleted: delivery history outlives its channel.
  channelName: string | null;
  sentAt: string;
  status: 'sent' | 'failed' | 'pending';
  recipient?: string;
  /** Delivery failure reason from the dispatcher, shown on failed rows. */
  errorMessage?: string | null;
};

const channelIcons: Record<string, typeof Mail> = {
  email: Mail,
  slack: MessageSquare,
  teams: MessageSquare,
  pagerduty: Bell,
  webhook: ExternalLink,
  sms: MessageSquare
};

const NOTIFICATION_STATUSES = ['sent', 'failed', 'pending'] as const;

// Maps the `notifications` rows of GET /alerts/:id onto what is shown.
// sentAt is null until a delivery lands, so fall back to createdAt; the
// channel columns are null once the channel is deleted.
export function normalizeNotifications(raw: unknown): NotificationHistory[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((n: Record<string, unknown>) => ({
    id: String(n.id),
    channelType: (n.channelType ?? 'webhook') as NotificationHistory['channelType'],
    channelName: (n.channelName as string | null) ?? null,
    sentAt: String(n.sentAt ?? n.createdAt ?? ''),
    status: (NOTIFICATION_STATUSES as readonly string[]).includes(n.status as string)
      ? (n.status as NotificationHistory['status'])
      : 'pending',
    errorMessage: (n.errorMessage as string | null) ?? null,
  }));
}

/** Who was told about the alert, in its drawer and on its page. Nothing when nobody was. */
export default function AlertNotificationHistory({ notifications, className, headingClassName = 'text-sm font-semibold mb-3' }: {
  notifications: NotificationHistory[];
  className?: string;
  headingClassName?: string;
}) {
  const { t } = useTranslation('alerts');
  if (notifications.length === 0) return null;
  return (
    <div className={className} data-testid="alert-notification-history">
      <h3 className={headingClassName}>{t('alertDetails.notificationsSent')}</h3>
      <div className="space-y-2">
        {notifications.map(notification => {
          const ChannelIcon = channelIcons[notification.channelType] || Bell;
          return (
            <div
              key={notification.id}
              className="flex items-center justify-between gap-3 rounded-md bg-muted/20 px-3 py-2"
            >
              <div className="flex min-w-0 items-center gap-3">
                <ChannelIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <p className="text-sm font-medium">{notification.channelName ?? '—'}</p>
                  {notification.recipient && (
                    <p className="text-xs text-muted-foreground">{notification.recipient}</p>
                  )}
                  {notification.status === 'failed' && notification.errorMessage && (
                    <p className="text-xs text-destructive">{notification.errorMessage}</p>
                  )}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span
                  className={cn(
                    'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium',
                    notification.status === 'sent'
                      ? 'bg-success/15 text-success border-success/30'
                      : notification.status === 'failed'
                        ? 'bg-destructive/15 text-destructive border-destructive/30'
                        : 'bg-warning/15 text-warning border-warning/30'
                  )}
                >
                  {t(/* i18n-dynamic */ `alertDetails.notificationStatus.${notification.status}`)}
                </span>
                <span className="text-xs text-muted-foreground flex items-center gap-1">
                  <Clock className="h-3 w-3" />
                  {formatRelativeTime(notification.sentAt)}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
