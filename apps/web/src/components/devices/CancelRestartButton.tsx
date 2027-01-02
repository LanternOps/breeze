import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { canonicalizeTimezone } from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { usePermissions } from '@/lib/permissions';
import { handleActionError, runAction } from '@/lib/runAction';
import { fetchWithAuth } from '@/stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import type { Device } from './deviceTypes';
import { isOtherZone, useDeviceTimezone } from './deviceTimezone';

/**
 * "Cancel restart" beside the badge of a booked restart (#12848). Only while the
 * restart is still ahead and the device is online: the agent has to do it. The
 * badge goes with the device's next report.
 */
export default function CancelRestartButton({ device, name }: { device: Pick<Device, 'id' | 'status' | 'rebootScheduledAt'>; name: string }) {
  const { t } = useTranslation('devices');
  const timezone = useDeviceTimezone();
  const { can } = usePermissions();
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const at = device.rebootScheduledAt;
  if (!at || !(new Date(at).getTime() > Date.now()) || device.status !== 'online' || !can('devices', 'execute')) return null;

  const time = formatDateTime(at, { timeZone: timezone });

  const cancel = async () => {
    setSending(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/devices/${device.id}/cancel-restart`, { method: 'POST' }),
        errorFallback: t('deviceDetails.cancelRestart.error'),
        successMessage: t('deviceDetails.cancelRestart.sent', { device: name }),
        friendly: (code) => (code === 'DEVICE_OFFLINE' ? t('deviceDetails.cancelRestart.offline') : undefined),
      });
      setOpen(false);
    } catch (err) {
      handleActionError(err, t('deviceDetails.cancelRestart.error'));
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      <button
        type="button"
        data-testid="device-cancel-restart"
        onClick={() => setOpen(true)}
        className="text-xs font-medium text-foreground underline decoration-muted-foreground/50 underline-offset-4 hover:decoration-foreground max-md:min-h-[32px]"
      >
        {t('deviceDetails.cancelRestart.action')}
      </button>
      <ConfirmDialog
        open={open}
        onClose={() => setOpen(false)}
        onConfirm={() => void cancel()}
        isLoading={sending}
        variant="warning"
        title={t('deviceDetails.cancelRestart.title')}
        message={t('deviceDetails.cancelRestart.message', { device: name, time: isOtherZone(timezone) ? `${time} (${canonicalizeTimezone(timezone)})` : time })}
        cancelLabel={t('deviceDetails.cancelRestart.keep')}
        confirmLabel={t('deviceDetails.cancelRestart.action')}
        confirmTestId="device-cancel-restart-confirm"
      />
    </>
  );
}
