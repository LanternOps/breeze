import { useEffect, useId, useRef, useState } from 'react';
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
export default function CisRemediationRequest({ baselineId, check, devices, leftOut, refreshKey, onRequested, onClose }: CisRemediationRequestProps) {
  const { t } = useTranslation(['security', 'devices']);
  const noteId = useId();
  // What is still to be asked for: a second press never asks for a device that has, or may have, its request.
  const [open, setOpen] = useState(devices);
  const [refused, setRefused] = useState<{ device: DeviceRow; reason: string }[]>([]);
  // Asked for, but no answer says that the request was stored.
  const [unsure, setUnsure] = useState<DeviceRow[]>([]);
  const [untried, setUntried] = useState(0);
  const [reason, setReason] = useState('');
  const [sending, setSending] = useState(false);
  const dirty = reason.trim() !== '';
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy: sending, onClose });
  useUnsavedForm(dirty || sending);
  const { waiting, loading } = useWaitingDevices(baselineId, check.id, refreshKey);
  // One request for a device and a check is enough: a device whose request waits is left out.
  const sendable = waiting ? open.filter((device) => !waiting.has(device.id)) : open;
  const skipped = [
    ...leftOut,
    ...(waiting ? open.filter((device) => waiting.has(device.id)) : [])
      .map((device) => ({ device, reason: t('cisHardeningCisRemediationRequest.alreadyWaits') })),
  ];
  const checking = waiting === null && loading;
  // False once the dialog is gone, as after a switch of the organization: no further device is asked for.
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => { shown.current = false; };
  }, []);

  const send = async () => {
    const batch = sendable;
    setSending(true);
    const errorFallback = t('cisHardeningCisRemediationRequest.failed');
    const failures: { device: DeviceRow; reason: string }[] = [];
    const unanswered: DeviceRow[] = [];
    let tried = 0;
    try {
      for (const device of batch) {
        if (!shown.current) break;
        tried += 1;
        try {
          const answer = await runAction<{ actionIds?: unknown } | null>({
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
            suppressErrorToast: () => batch.length > 1,
          });
          // Only the id of the stored request says that there is one.
          if (!Array.isArray(answer?.actionIds) || answer.actionIds.length === 0) {
            unanswered.push(device);
            break;
          }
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
    if (requested === batch.length && unsure.length === 0) {
      showToast({ type: 'success', message: t('cisHardeningCisRemediationRequest.requested', { count: requested, checkId: check.id }) });
      if (shown.current) onClose();
      return;
    }
    if (batch.length > 1 || requested > 0) {
      showToast({
        type: requested > 0 ? 'warning' : 'error',
        message: t('cisHardeningCisRemediationRequest.partial', { requested, total: batch.length, checkId: check.id }),
      });
    }
    const notTried = batch.slice(tried);
    // Those left out stay in view, with the reason.
    const settled = new Set(batch.map((device) => device.id));
    setOpen([...failures.map(({ device }) => device), ...notTried, ...open.filter((device) => !settled.has(device.id))]);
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
        confirmDisabled={checking || sendable.length === 0}
        title={t('cisHardeningCisRemediationRequest.title', { checkId: check.id })}
        message={(
          <>
            {check.title && <span className="block font-medium text-foreground">{check.title}</span>}
            <span className="mt-1 block">{t('cisHardeningCisRemediationRequest.approval')}</span>
            {sendable.length > 0 && <span className="mt-1 block">{t('cisHardeningCisRemediationRequest.message', { count: sendable.length })}</span>}
          </>
        )}
        confirmLabel={t('cisHardeningCisRemediationRequest.confirm')}
        confirmTestId="cis-remediation-request-confirm"
        dialogTestId="cis-remediation-request"
      >
        <div
          tabIndex={0}
          role="group"
          aria-label={t('cisHardeningCisRemediationRequest.devices')}
          className="mb-3 max-h-[min(14rem,25vh)] space-y-3 overflow-y-auto wrap-anywhere text-sm"
          data-testid="cis-remediation-request-lists"
        >
          {(refused.length > 0 || unsure.length > 0) && (
            <div role="alert" className="space-y-2 text-destructive" data-testid="cis-remediation-request-refused">
              {unsure.length > 0 && (
                <p>{t('cisHardeningCisRemediationRequest.unsure', { devices: unsure.map(nameOf).join(', ') })}</p>
              )}
              {untried > 0 && <p>{t('cisHardeningCisRemediationRequest.notTried', { count: untried })}</p>}
              {refused.length > 0 && (
                <div>
                  <p>{t('cisHardeningCisRemediationRequest.refused')}</p>
                  <ul className="list-disc pl-5">
                    {refused.map(({ device, reason: why }) => <li key={device.id}>{nameOf(device)}: {why}</li>)}
                  </ul>
                </div>
              )}
            </div>
          )}
          {waiting === null && !loading && (
            <p className="text-warning-ink" data-testid="cis-remediation-request-waiting">
              {t('cisHardeningCisRemediationRequest.waitingUnknown')}
            </p>
          )}
          {skipped.length > 0 && (
            <div className="text-warning-ink" data-testid="cis-remediation-request-left-out">
              <p>{t('cisHardeningCisRemediationRequest.leftOut')}</p>
              <ul className="list-disc pl-5">
                {skipped.map(({ device, reason: why }) => <li key={device.id}>{nameOf(device)}: {why}</li>)}
              </ul>
            </div>
          )}
          {sendable.length > 0 && (
            <ul className="list-disc pl-5" data-testid="cis-remediation-request-devices">
              {sendable.map((device) => (
                <li key={device.id}>
                  {nameOf(device)}
                  {device.status !== 'online' && (
                    <span className="text-muted-foreground">
                      {' '}({t(/* i18n-dynamic */ `devices:deviceList.statuses.full.${device.status}`, { defaultValue: device.status })})
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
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
