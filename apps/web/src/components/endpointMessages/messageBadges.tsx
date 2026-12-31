import { useTranslation } from 'react-i18next';
import { isRetractComplete, type EndpointMessageDeliveryStatus, type EndpointMessageListItem } from '@/lib/endpointMessages';

const SEVERITY_CLASS: Record<EndpointMessageListItem['severity'], string> = {
  info: 'bg-blue-500/10 text-blue-700 dark:text-blue-300',
  warning: 'bg-amber-500/10 text-amber-700 dark:text-amber-300',
  critical: 'bg-red-500/10 text-red-700 dark:text-red-300',
};

const STATUS_ORDER: EndpointMessageDeliveryStatus[] = [
  'queued', 'delivered', 'displayed', 'acknowledged', 'dismissed', 'expired', 'retracted', 'failed', 'superseded',
];

export function SeverityBadge({ severity }: { severity: EndpointMessageListItem['severity'] }) {
  const { t } = useTranslation('devices');
  return (
    <span className={`rounded px-1.5 py-0.5 text-xs font-medium ${SEVERITY_CLASS[severity]}`}>
      {t(/* i18n-dynamic */ `endpointMessages.severity.${severity}`)}
    </span>
  );
}

/** Compact "Displayed 2 · Failed 1" line; zero counts are left out. */
export function StatusSummary({ message }: { message: Pick<EndpointMessageListItem, 'statusCounts' | 'retractOpen'> }) {
  const { t } = useTranslation('devices');
  const { statusCounts, retractOpen } = message;
  const parts = STATUS_ORDER.flatMap((s) => {
    // A retract that no device confirmed is not a retracted message.
    const open = s === 'retracted' ? retractOpen : 0;
    const count = (statusCounts[s] ?? 0) - open;
    return [
      ...(count > 0 ? [`${t(/* i18n-dynamic */ `endpointMessages.history.statuses.${s}`)} ${count}`] : []),
      ...(open > 0 ? [`${t('endpointMessages.history.retractStates.open')} ${open}`] : []),
    ];
  });
  if (parts.length === 0) return null;
  return <p className="text-xs text-muted-foreground">{parts.join(' · ')}</p>;
}

/** "Retracted" once every device has let go of the message; until then only that it was asked. */
export function RetractBadge({ message }: { message: Pick<EndpointMessageListItem, 'retractedAt' | 'statusCounts' | 'retractOpen'> }) {
  const { t } = useTranslation('devices');
  if (message.retractedAt === null) return null;
  return (
    <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-medium" data-testid="endpoint-message-retract-badge">
      {isRetractComplete(message) ? t('endpointMessages.history.badgeRetracted') : t('endpointMessages.history.badgeRetractRequested')}
    </span>
  );
}
