import type { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';

type DeviceTranslation = ReturnType<typeof useTranslation<'devices'>>['t'];

/** What is said once a command for one device that is not connected is queued: what, for which device, and when it runs. */
export function commandQueuedMessage(
  t: DeviceTranslation,
  { action, hostname, status, deliverBy }: { action: string; hostname: string; status: string; deliverBy?: string | null },
): string {
  if (status === 'quarantined') return t('devices:deviceRecord.toasts.commandNeedsApproval', { action, hostname });
  const queued = t('devices:deviceRecord.toasts.commandQueued', { action, hostname });
  const runs = deliverBy
    ? t('devices:devicesPage.toasts.runsWhenOnline', { date: formatDateTime(deliverBy) })
    : t('devices:devicesPage.toasts.runsWhenOnlineNoExpiry');
  return `${queued} ${runs}`;
}
