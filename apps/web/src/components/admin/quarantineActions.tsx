/**
 * Approve and Deny of a quarantined device, shared by the Quarantined Devices
 * page's list and its table: `POST /agents/:id/approve` and
 * `POST /agents/:id/deny`, each through runAction so a failure is toasted.
 */
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth, handleSessionExpired } from '@/stores/auth';
import { runAction, handleActionError } from '@/lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';

/** What Approve and Deny need to know about a device. */
export type QuarantineTarget = { id: string; hostname: string };

export function ReasonBadge({ reason }: { reason: string | null | undefined }) {
  if (!reason) return <span className="text-muted-foreground">-</span>;
  return (
    <span className="inline-flex items-center rounded-full bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-700">
      {reason}
    </span>
  );
}

/**
 * Approve and Deny, for either list. Both go through runAction so a failure is
 * toasted (#3531). Deny asks first; on failure its dialog stays open for a
 * retry or cancel, and the list is not read again as if the action succeeded.
 */
export function useQuarantineActions(onChanged: () => void | Promise<void>) {
  const { t } = useTranslation('admin');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [denyTarget, setDenyTarget] = useState<QuarantineTarget | null>(null);
  // One request at a time: a second click while one is in flight does nothing.
  const inFlight = useRef(false);

  const approve = async (device: QuarantineTarget) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusyId(device.id);
    try {
      await runAction({
        request: () => fetchWithAuth(`/agents/${device.id}/approve`, { method: 'POST' }),
        successMessage: device.hostname
          ? t('admin.quarantinedDevices.success.approve', { hostname: device.hostname })
          : t('admin.quarantinedDevices.success.approveNoName'),
        errorFallback: t('admin.quarantinedDevices.errors.approve'),
        onUnauthorized: handleSessionExpired,
      });
    } catch (err) {
      handleActionError(err, t('admin.quarantinedDevices.errors.approve'));
      return;
    } finally {
      inFlight.current = false;
      setBusyId(null);
    }
    await onChanged();
  };

  const confirmDeny = async () => {
    const device = denyTarget;
    if (!device || inFlight.current) return;
    inFlight.current = true;
    setBusyId(device.id);
    try {
      await runAction({
        request: () => fetchWithAuth(`/agents/${device.id}/deny`, { method: 'POST' }),
        successMessage: device.hostname
          ? t('admin.quarantinedDevices.success.deny', { hostname: device.hostname })
          : t('admin.quarantinedDevices.success.denyNoName'),
        errorFallback: t('admin.quarantinedDevices.errors.deny'),
        onUnauthorized: handleSessionExpired,
      });
    } catch (err) {
      handleActionError(err, t('admin.quarantinedDevices.errors.deny'));
      return;
    } finally {
      inFlight.current = false;
      setBusyId(null);
    }
    setDenyTarget(null);
    await onChanged();
  };

  const denyDialog = (
    <ConfirmDialog
      open={denyTarget !== null}
      onClose={() => {
        if (!busyId) setDenyTarget(null);
      }}
      onConfirm={() => void confirmDeny()}
      title={t('admin.quarantinedDevices.denyDialog.title')}
      message={
        <>
          {t('admin.quarantinedDevices.denyDialog.descriptionPrefix')}{' '}
          <span className="font-medium text-foreground">{denyTarget?.hostname}</span>?{' '}
          {t('admin.quarantinedDevices.denyDialog.descriptionSuffix')}
        </>
      }
      confirmLabel={t('admin.quarantinedDevices.denyDialog.confirm')}
      cancelLabel={t('admin.quarantinedDevices.denyDialog.cancel')}
      variant="destructive"
      // Busy while any Approve or Deny runs: one request at a time.
      isLoading={busyId !== null}
      confirmTestId="quarantined-deny-confirm"
    />
  );

  return { approve, requestDeny: setDenyTarget, busyId, denyDialog };
}
