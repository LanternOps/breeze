/**
 * Approve and Deny of a quarantined device, shared by the Quarantined Devices
 * page and the device's own record: `POST /agents/:id/approve` and
 * `POST /agents/:id/deny`, each through runAction so a failure is toasted.
 */
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth, handleSessionExpired } from '@/stores/auth';
import { ActionError, runAction, handleActionError } from '@/lib/runAction';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';

/** What Approve and Deny need to know about a device. */
export type QuarantineTarget = { id: string; hostname: string };

/**
 * What came of a decision. `gone`: the device was no longer quarantined, or is
 * not found any more, so the server refused; what is on screen is out of date.
 */
export type QuarantineOutcome = 'approved' | 'denied' | 'gone';

/** The refusals of both routes (`routes/agents/mtls.ts`) for a device that is no longer quarantined; they carry no `code`. */
const NO_LONGER_QUARANTINED = new Set(['Device is not quarantined', 'Device quarantine state changed']);

const refusedAsGone = (err: unknown): boolean =>
  err instanceof ActionError &&
  (err.status === 404 || NO_LONGER_QUARANTINED.has((err.body as { error?: string } | null | undefined)?.error ?? ''));

/** The stored reason in words; one without words as it is stored. */
export function useQuarantineReason(): (reason: string) => string {
  const { t } = useTranslation('admin');
  return (reason) => (reason === 'mtls_cert_expired' ? t('admin.quarantinedDevices.reasons.mtlsCertExpired') : reason);
}

export function ReasonBadge({ reason }: { reason: string | null | undefined }) {
  const inWords = useQuarantineReason();
  if (!reason) return <span className="text-muted-foreground">-</span>;
  return (
    <span className="inline-flex items-center rounded-full bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-700">
      {inWords(reason)}
    </span>
  );
}

/**
 * Approve and Deny. Both go through runAction so a failure is
 * toasted (#3531). Deny asks first; on failure its dialog stays open for a
 * retry or cancel, and the list is not read again as if the action succeeded.
 * A device that is no longer quarantined is no such failure: another try can
 * only fail again, so that is said, the question closes and the caller reads again.
 */
export function useQuarantineActions(onChanged: (outcome: QuarantineOutcome) => void | Promise<void>) {
  const { t } = useTranslation('admin');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [denyTarget, setDenyTarget] = useState<QuarantineTarget | null>(null);
  // One request at a time: a second click while one is in flight does nothing.
  const inFlight = useRef(false);
  const friendly = (token: string) =>
    NO_LONGER_QUARANTINED.has(token) ? t('admin.quarantinedDevices.errors.noLongerQuarantined') : undefined;

  const approve = async (device: QuarantineTarget) => {
    if (inFlight.current) return;
    let outcome: QuarantineOutcome = 'approved';
    inFlight.current = true;
    setBusyId(device.id);
    try {
      await runAction({
        request: () => fetchWithAuth(`/agents/${device.id}/approve`, { method: 'POST' }),
        successMessage: device.hostname
          ? t('admin.quarantinedDevices.success.approve', { hostname: device.hostname })
          : t('admin.quarantinedDevices.success.approveNoName'),
        errorFallback: t('admin.quarantinedDevices.errors.approve'),
        friendly,
        onUnauthorized: handleSessionExpired,
      });
    } catch (err) {
      handleActionError(err, t('admin.quarantinedDevices.errors.approve'));
      if (!refusedAsGone(err)) return;
      outcome = 'gone';
    } finally {
      inFlight.current = false;
      setBusyId(null);
    }
    await onChanged(outcome);
  };

  const confirmDeny = async () => {
    const device = denyTarget;
    if (!device || inFlight.current) return;
    let outcome: QuarantineOutcome = 'denied';
    inFlight.current = true;
    setBusyId(device.id);
    try {
      await runAction({
        request: () => fetchWithAuth(`/agents/${device.id}/deny`, { method: 'POST' }),
        successMessage: device.hostname
          ? t('admin.quarantinedDevices.success.deny', { hostname: device.hostname })
          : t('admin.quarantinedDevices.success.denyNoName'),
        errorFallback: t('admin.quarantinedDevices.errors.deny'),
        friendly,
        onUnauthorized: handleSessionExpired,
      });
    } catch (err) {
      handleActionError(err, t('admin.quarantinedDevices.errors.deny'));
      if (!refusedAsGone(err)) return;
      outcome = 'gone';
    } finally {
      inFlight.current = false;
      setBusyId(null);
    }
    setDenyTarget(null);
    await onChanged(outcome);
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

  /** The device left quarantine while its question was open: closes it, and says why. */
  const withdrawDeny = () => {
    setDenyTarget(null);
    showToast({ type: 'warning', message: t('admin.quarantinedDevices.errors.noLongerQuarantined') });
  };

  return { approve, requestDeny: setDenyTarget, withdrawDeny, asking: denyTarget !== null, denyDialog, busy: busyId !== null };
}
