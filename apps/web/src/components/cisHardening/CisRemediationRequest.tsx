import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import type { DeviceRow } from '@/lib/deviceList/types';
import { runAction, ActionError, mayHaveHappened } from '@/lib/runAction';
import { fetchWithAuth } from '@/stores/auth';
import { useUnsavedForm } from '../settings/unsavedForms';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import type { CisRequest } from './CisCheckDevices';
import { useWaitingDevices } from './useCisList';

const NAMED_MAX = 10;

interface CisRemediationRequestProps extends CisRequest {
  refreshKey: number;
  /** A request was stored for at least one device, or may have been. */
  onRequested: () => void;
  onClose: () => void;
}

const nameOf = (device: DeviceRow) => deviceDisplayLabel(device.displayName, device.hostname);

/**
 * Asks for the fix of one failed check on these devices. It only asks:
 * `POST /cis/remediate` stores a request per device, and another person approves
 * it on the Remediations tab before anything is sent to a device.
 */
export default function CisRemediationRequest({ baselineId, check, devices, refreshKey, onRequested, onClose }: CisRemediationRequestProps) {
  const { t } = useTranslation(['security', 'devices']);
  const noteId = useId();
  // What is still to be asked for: a second press never asks for a device that has, or may have, its request.
  const [open, setOpen] = useState(devices);
  const [refused, setRefused] = useState<{ device: DeviceRow; reason: string }[]>([]);
  // Asked for, but no answer says whether the request was stored.
  const [unsure, setUnsure] = useState<DeviceRow[]>([]);
  const [untried, setUntried] = useState(0);
  const [reason, setReason] = useState('');
  const [sending, setSending] = useState(false);
  const dirty = reason.trim() !== '';
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy: sending, onClose });
  useUnsavedForm(dirty || sending);
  const { waiting, loading } = useWaitingDevices(baselineId, check.id, refreshKey);
  const alreadyWaiting = waiting && open.filter((device) => waiting.has(device.id)).length;

  const send = async () => {
    setSending(true);
    const errorFallback = t('cisHardeningCisRemediationRequest.failed');
    const failures: { device: DeviceRow; reason: string }[] = [];
    const unanswered: DeviceRow[] = [];
    let tried = 0;
    try {
      for (const device of open) {
        tried += 1;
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
                ...(dirty ? { reason: reason.trim() } : {}),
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
          if (mayHaveHappened(err)) {
            unanswered.push(device);
            break;
          }
          failures.push({ device, reason: err instanceof Error ? err.message : errorFallback });
          // Every other device would get the same answer.
          if (err instanceof ActionError && err.code === 'MFA_REQUIRED') break;
        }
      }
    } finally {
      setSending(false);
    }

    const requested = tried - failures.length - unanswered.length;
    if (requested > 0 || unanswered.length > 0) onRequested();
    if (requested === open.length && unsure.length === 0) {
      showToast({ type: 'success', message: t('cisHardeningCisRemediationRequest.requested', { count: requested, checkId: check.id }) });
      onClose();
      return;
    }
    if (open.length > 1 || requested > 0) {
      showToast({
        type: requested > 0 ? 'warning' : 'error',
        message: t('cisHardeningCisRemediationRequest.partial', { requested, total: open.length, checkId: check.id }),
      });
    }
    const notTried = open.slice(tried);
    setOpen([...failures.map(({ device }) => device), ...notTried]);
    setRefused(failures);
    setUnsure([...unsure, ...unanswered]);
    setUntried(notTried.length);
  };

  return (
    <>
      <ConfirmDialog
        open
        onClose={requestClose}
        onConfirm={() => void send()}
        variant="warning"
        isLoading={sending}
        confirmDisabled={open.length === 0}
        title={t('cisHardeningCisRemediationRequest.title', { checkId: check.id })}
        message={(
          <>
            {check.title && <span className="block font-medium text-foreground">{check.title}</span>}
            <span className="mt-1 block">{t('cisHardeningCisRemediationRequest.approval')}</span>
            {open.length > 0 && <span className="mt-1 block">{t('cisHardeningCisRemediationRequest.message', { count: open.length })}</span>}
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
        {(alreadyWaiting === null ? !loading : alreadyWaiting > 0) && (
          <p className="mb-3 text-sm text-warning-ink" data-testid="cis-remediation-request-waiting">
            {alreadyWaiting === null
              ? t('cisHardeningCisRemediationRequest.waitingUnknown')
              : t('cisHardeningCisRemediationRequest.waiting', { count: alreadyWaiting })}
          </p>
        )}
        {(refused.length > 0 || unsure.length > 0) && (
          <div role="alert" className="mb-3 space-y-2 text-sm text-destructive" data-testid="cis-remediation-request-refused">
            {refused.length > 0 && (
              <ul className="list-disc pl-5">
                {refused.slice(0, NAMED_MAX).map(({ device, reason: why }) => <li key={device.id}>{nameOf(device)}: {why}</li>)}
                {refused.length > NAMED_MAX && <li>{t('cisHardeningCisRemediationRequest.more', { count: refused.length - NAMED_MAX })}</li>}
              </ul>
            )}
            {unsure.length > 0 && (
              <p>{t('cisHardeningCisRemediationRequest.unsure', { devices: unsure.map(nameOf).join(', ') })}</p>
            )}
            {untried > 0 && <p>{t('cisHardeningCisRemediationRequest.notTried', { count: untried })}</p>}
          </div>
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
