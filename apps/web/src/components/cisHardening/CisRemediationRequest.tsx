import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import type { DeviceRow } from '@/lib/deviceList/types';
import { runAction, ActionError } from '@/lib/runAction';
import { fetchWithAuth } from '@/stores/auth';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import type { CisRequest } from './CisCheckDevices';

const NAMED_MAX = 10;

interface CisRemediationRequestProps extends CisRequest {
  baselineId: string;
  /** A request was stored for at least one device. */
  onRequested: () => void;
  onClose: () => void;
}

const nameOf = (device: DeviceRow) => deviceDisplayLabel(device.displayName, device.hostname);

/** No other device would get another answer. */
const stopsAll = (err: unknown) => !(err instanceof ActionError) || err.status === 0 || err.code === 'MFA_REQUIRED';

/**
 * Asks for the fix of one failed check on these devices. It only asks:
 * `POST /cis/remediate` stores a request per device, and another person approves
 * it on the Remediations tab before anything is sent to a device.
 */
export default function CisRemediationRequest({ baselineId, check, devices, waiting, onRequested, onClose }: CisRemediationRequestProps) {
  const { t } = useTranslation(['security', 'devices']);
  const noteId = useId();
  // What is still to be asked for: a second press never asks for a device that has its request.
  const [open, setOpen] = useState(devices);
  const [refused, setRefused] = useState<{ device: DeviceRow; reason: string }[]>([]);
  const [reason, setReason] = useState('');
  const [sending, setSending] = useState(false);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: reason.trim() !== '', busy: sending, onClose });

  const alreadyWaiting = waiting && open.filter((device) => waiting.has(device.id)).length;

  const send = async () => {
    setSending(true);
    const errorFallback = t('cisHardeningCisRemediationRequest.failed');
    const failures: { device: DeviceRow; reason: string }[] = [];
    const left: DeviceRow[] = [];
    let stopped = false;
    try {
      for (const device of open) {
        if (stopped) {
          left.push(device);
          continue;
        }
        try {
          await runAction({
            request: () => fetchWithAuth('/cis/remediate', {
              method: 'POST',
              // The baseline, not the result on screen: the server then checks the latest scan.
              body: JSON.stringify({
                deviceId: device.id,
                baselineId,
                checkIds: [check.id],
                action: 'apply',
                ...(reason.trim() ? { reason: reason.trim() } : {}),
              }),
            }),
            errorFallback,
            friendly: (code) => (code === 'MFA_REQUIRED' ? t('cisHardeningCisRemediationRequest.mfaRequired') : undefined),
            // One message for the whole request, below.
            suppressErrorToast: () => open.length > 1,
          });
        } catch (err) {
          // The session ended: the redirect to the sign-in takes over.
          if (err instanceof ActionError && err.status === 401) return;
          failures.push({ device, reason: err instanceof Error ? err.message : errorFallback });
          left.push(device);
          stopped = stopsAll(err);
        }
      }
    } finally {
      setSending(false);
    }

    const requested = open.length - left.length;
    if (requested > 0) onRequested();
    if (left.length === 0) {
      showToast({ type: 'success', message: t('cisHardeningCisRemediationRequest.requested', { count: requested, checkId: check.id }) });
      onClose();
      return;
    }
    if (open.length > 1) {
      showToast({
        type: requested > 0 ? 'warning' : 'error',
        message: t('cisHardeningCisRemediationRequest.partial', { requested, total: open.length, checkId: check.id }),
      });
    }
    setOpen(left);
    setRefused(failures);
  };

  return (
    <>
      <ConfirmDialog
        open
        onClose={requestClose}
        onConfirm={() => void send()}
        variant="warning"
        isLoading={sending}
        title={t('cisHardeningCisRemediationRequest.title', { checkId: check.id })}
        message={(
          <>
            {check.title && <span className="block font-medium text-foreground">{check.title}</span>}
            <span className="mt-1 block">{t('cisHardeningCisRemediationRequest.message', { count: open.length })}</span>
            <span className="mt-1 block">{t('cisHardeningCisRemediationRequest.approval')}</span>
          </>
        )}
        confirmLabel={t('cisHardeningCisRemediationRequest.confirm')}
        confirmTestId="cis-remediation-request-confirm"
        dialogTestId="cis-remediation-request"
      >
        <ul className="mb-3 list-disc pl-5 text-sm" data-testid="cis-remediation-request-devices">
          {open.slice(0, NAMED_MAX).map((device) => (
            <li key={device.id}>
              {nameOf(device)}
              {device.status !== 'online' && (
                <span className="text-muted-foreground">
                  {' '}({t(/* i18n-dynamic */ `devices:deviceList.statuses.full.${device.status}`, { defaultValue: device.status })})
                </span>
              )}
            </li>
          ))}
          {open.length > NAMED_MAX && <li>{t('cisHardeningCisRemediationRequest.more', { count: open.length - NAMED_MAX })}</li>}
        </ul>
        {alreadyWaiting !== 0 && (
          <p className="mb-3 text-sm text-warning-ink" data-testid="cis-remediation-request-waiting">
            {alreadyWaiting === null
              ? t('cisHardeningCisRemediationRequest.waitingUnknown')
              : t('cisHardeningCisRemediationRequest.waiting', { count: alreadyWaiting })}
          </p>
        )}
        {refused.length > 0 && (
          <ul role="alert" className="mb-3 list-disc pl-5 text-sm text-destructive" data-testid="cis-remediation-request-refused">
            {refused.slice(0, NAMED_MAX).map(({ device, reason: why }) => <li key={device.id}>{nameOf(device)}: {why}</li>)}
          </ul>
        )}
        <label className="block text-sm font-medium" htmlFor={noteId}>{t('cisHardeningCisRemediationRequest.reason')}</label>
        <textarea
          id={noteId}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          maxLength={1000}
          rows={3}
          disabled={sending}
          className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
        />
      </ConfirmDialog>
      {discardDialog}
    </>
  );
}
