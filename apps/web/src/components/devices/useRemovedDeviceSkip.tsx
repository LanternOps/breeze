import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import { isCommandQueueable } from './bulkActionGating';

type Skip<D> = { action: string; devices: D[]; total: number };

/**
 * An action on ticked devices leaves the removed ones out, and asks first: the
 * question names how many are skipped and how many remain. Without a removed
 * device it goes on at once; with nothing else it only says so. The Devices
 * page and the devices of an application share it.
 */
export function useRemovedDeviceSkip<D extends { status: string }>({ scopeKey, onProceed }: {
  /** What the devices belong to. Another value closes the question. */
  scopeKey: string;
  /** Gets the devices that are left, now or after the question. */
  onProceed: (action: string, devices: D[]) => void | Promise<void>;
}): { start: (action: string, devices: D[]) => Promise<void>; dialog: ReactNode } {
  const { t } = useTranslation('devices');
  const [asked, setAsked] = useState<(Skip<D> & { scopeKey: string }) | null>(null);
  useEffect(() => setAsked(null), [scopeKey]);
  // Nothing of an earlier scope is drawn, also not until the effect ran.
  const skip = asked?.scopeKey === scopeKey ? asked : null;

  const start = async (action: string, devices: D[]) => {
    const left = devices.filter((device) => isCommandQueueable(device.status));
    if (left.length === 0) {
      showToast({ type: 'error', message: t('devicesPage.toasts.bulkAllDecommissioned', { count: devices.length }) });
      return;
    }
    if (left.length < devices.length) {
      setAsked({ scopeKey, action, devices: left, total: devices.length });
      return;
    }
    await onProceed(action, devices);
  };

  const dialog = skip && (
    <ConfirmDialog
      open={true}
      onClose={() => setAsked(null)}
      // Double-click safety lives in ConfirmDialog and Dialog (#3705).
      onConfirm={() => {
        setAsked(null);
        void onProceed(skip.action, skip.devices);
      }}
      title={t('devicesPage.confirmDecommissionedSkip.title')}
      variant="warning"
      confirmLabel={t('common:actions.confirm')}
      confirmTestId="confirm-decommissioned-skip"
      message={t('devicesPage.confirmDecommissionedSkip.message', {
        skipped: skip.total - skip.devices.length,
        total: skip.total,
        count: skip.devices.length,
      })}
    />
  );
  return { start, dialog };
}
