import type { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import type { RebootTiming } from './rebootQuestion';

type DeviceTranslation = ReturnType<typeof useTranslation<'devices'>>['t'];

/**
 * What the question of a shutdown or a restart into safe mode adds when the
 * command does not run at once; a reboot has whole questions of its own.
 */
export function commandWaitsSentence(t: DeviceTranslation, timing: RebootTiming): string | null {
  switch (timing) {
    case 'next-check-in': return t('devices:deviceActions.confirm.commandNextCheckIn');
    case 'waits': return t('devices:deviceActions.confirm.commandWaits');
    case 'waits-for-approval': return t('devices:deviceActions.confirm.commandWaitsForApproval');
    default: return null;
  }
}

/**
 * What is said once a command for one device that is not connected is queued:
 * what, for which device, and when it runs. `needsApproval` is for a
 * quarantined device, except for a lock: that one expires within minutes.
 */
export function commandQueuedMessage(
  t: DeviceTranslation,
  { action, hostname, needsApproval, deliverBy, timeZone }: {
    action: string; hostname: string; needsApproval: boolean; deliverBy?: string | null; timeZone?: string;
  },
): string {
  const date = deliverBy ? formatDateTime(deliverBy, { timeZone }) : null;
  if (needsApproval) {
    const queued = t('devices:deviceRecord.toasts.commandNeedsApproval', { action, hostname });
    return date ? `${queued} ${t('devices:deviceRecord.toasts.commandExpires', { date })}` : queued;
  }
  const queued = t('devices:deviceRecord.toasts.commandQueued', { action, hostname });
  const runs = date
    ? t('devices:devicesPage.toasts.runsWhenOnline', { date })
    : t('devices:devicesPage.toasts.runsWhenOnlineNoExpiry');
  return `${queued} ${runs}`;
}
