import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { AlertTriangle, PackageCheck } from 'lucide-react';
import {
  OEM_UPDATE_MIN_AGENT_VERSION,
  oemLaneNeedsRestartControlForEveryCategory,
  type OemCategory,
  type OemLane,
} from '@breeze/shared';
import { ActionError, runAction } from '@/lib/runAction';
import { fetchWithAuth } from '../../stores/auth';
import { Dialog } from '../shared/Dialog';
import { showToast } from '../shared/Toast';
import { OEM_VENDOR_NAMES } from './vendorUpdatesApi';
import { i18n } from '../../lib/i18n';

type RebootChoice = 'when_finished' | 'leave_to_me';

/** `observe` is set when the API sent the read-only observation instead (vendor canary, #11065). */
type RunResponse = { commandId: string; observe?: boolean; categories: OemCategory[]; skippedCategories: OemCategory[] };

export interface RunVendorUpdatesDialogProps {
  open: boolean;
  device: { id: string; hostname: string };
  lane: OemLane;
  onClose: () => void;
  onCompleted: (result: RunResponse) => void;
}

/** Every refusal the seam can answer (OemDispatchRefusal), in the tech's words. */
function refusalMessage(code: string, t: TFunction<'devices'>, minAgentVersion: string): string | undefined {
  switch (code) {
    case 'flag_off':
      return t('runVendorUpdatesDialog.refusal.flagOff');
    case 'lane_closed':
      return t('runVendorUpdatesDialog.refusal.laneClosed');
    case 'kill_switch':
      return t('runVendorUpdatesDialog.refusal.killSwitch');
    case 'agent_too_old':
      return t('runVendorUpdatesDialog.refusal.agentTooOld', { version: minAgentVersion });
    case 'not_applicable':
      return t('runVendorUpdatesDialog.refusal.notApplicable');
    case 'not_supported':
      return t('runVendorUpdatesDialog.refusal.notSupported');
    case 'ephemeral':
      return t('runVendorUpdatesDialog.refusal.ephemeral');
    case 'parked':
      return t('runVendorUpdatesDialog.refusal.parked');
    case 'offline':
      return t('runVendorUpdatesDialog.refusal.offline');
    case 'run_in_flight':
      return t('runVendorUpdatesDialog.refusal.runInFlight');
    case 'no_open_categories':
      return t('runVendorUpdatesDialog.refusal.noOpenCategories');
    case 'decommissioned':
      return t('runVendorUpdatesDialog.refusal.decommissioned');
    case 'cancelled_at_claim':
      return t('runVendorUpdatesDialog.refusal.cancelledAtClaim');
    // The route sends the shared wire code; the same words as every other
    // refusal of a command for a tenant that is not active.
    case 'tenant_inactive':
    case 'TENANT_INACTIVE':
      return i18n.t('errors:TENANT_INACTIVE');
    default:
      return undefined;
  }
}

/**
 * "Run vendor updates" (#11065 W04). There is no default reboot choice: the tech
 * picks one, and "leave reboot to me" says what it costs before they confirm.
 *
 * A 409 stays inline, because the tech may want to change the choice and try
 * again (no_open_categories can be answered by choosing reboot when finished).
 * Everything else is toasted by runAction.
 */
export default function RunVendorUpdatesDialog({ open, device, lane, onClose, onCompleted }: RunVendorUpdatesDialogProps) {
  const { t } = useTranslation('devices');
  // Dell (#14673): the vendor tool restarts the device by itself when nobody is signed in,
  // so every category needs a restart Breeze controls and Leave reboot to me runs nothing.
  const restartsItself = oemLaneNeedsRestartControlForEveryCategory(lane);
  const vendor = OEM_VENDOR_NAMES[lane];
  const [reboot, setReboot] = useState<RebootChoice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setReboot(null);
    setError(null);
    setSubmitting(false);
  }, [open, device.id]);

  const submit = useCallback(async () => {
    if (!reboot || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await runAction<RunResponse>({
        request: () =>
          fetchWithAuth(`/devices/${device.id}/oem-updates/run`, {
            method: 'POST',
            body: JSON.stringify({ reboot }),
          }),
        errorFallback: t('runVendorUpdatesDialog.genericError'),
        friendly: (code, _message, body) => {
          const minAgentVersion = (body as { minAgentVersion?: unknown } | undefined)?.minAgentVersion;
          return refusalMessage(code, t, typeof minAgentVersion === 'string' ? minAgentVersion : OEM_UPDATE_MIN_AGENT_VERSION);
        },
        suppressErrorToast: (status) => status === 409,
      });
      showToast({
        type: 'success',
        message: result.observe
          ? t('runVendorUpdatesDialog.observeQueued', { hostname: device.hostname })
          : result.skippedCategories?.length
            ? t('runVendorUpdatesDialog.queuedSkipped', { hostname: device.hostname })
            : t('runVendorUpdatesDialog.queued', { hostname: device.hostname }),
      });
      onCompleted(result);
      onClose();
    } catch (err) {
      if (err instanceof ActionError) {
        // A 401 is handled by the auth redirect, and anything else but a 409 was toasted.
        if (err.status === 409) setError(err.message);
      } else {
        showToast({ type: 'error', message: t('runVendorUpdatesDialog.genericError') });
      }
    } finally {
      setSubmitting(false);
    }
  }, [reboot, submitting, device.id, device.hostname, t, onCompleted, onClose]);

  const choice = (
    value: RebootChoice,
    testId: string,
    label: string,
    description: string,
    extra: { disabled?: boolean; note?: { testId: string; text: string } } = {},
  ) => (
    <label
      className={`flex items-start gap-3 rounded-md border p-3 text-sm has-[:checked]:border-primary ${
        extra.disabled ? 'cursor-not-allowed' : 'cursor-pointer'
      }`}
    >
      <input
        type="radio"
        name="vendor-updates-reboot"
        value={value}
        checked={reboot === value}
        onChange={() => {
          setReboot(value);
          setError(null);
        }}
        disabled={submitting || extra.disabled}
        data-testid={testId}
        className="mt-0.5"
      />
      <span className="min-w-0">
        <span className={`block font-medium ${extra.disabled ? 'text-muted-foreground' : 'text-foreground'}`}>{label}</span>
        <span className="block text-muted-foreground">{description}</span>
        {extra.note && (
          <span data-testid={extra.note.testId} className="mt-1 block text-foreground">
            {extra.note.text}
          </span>
        )}
      </span>
    </label>
  );

  return (
    <Dialog open={open} onClose={submitting ? () => {} : onClose} title={t('runVendorUpdatesDialog.title')} maxWidth="lg" className="p-6">
      <div data-testid="run-vendor-updates-dialog">
        <div className="flex gap-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10">
            <PackageCheck className="h-5 w-5 text-primary" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-base font-semibold text-foreground">{t('runVendorUpdatesDialog.title')}</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('runVendorUpdatesDialog.description', { vendor, hostname: device.hostname })}
            </p>
          </div>
        </div>

        <fieldset className="mt-5 space-y-2">
          <legend className="mb-2 text-sm font-medium text-foreground">{t('runVendorUpdatesDialog.rebootLegend')}</legend>
          {choice(
            'when_finished',
            'run-vendor-updates-reboot-when-finished',
            t('runVendorUpdatesDialog.whenFinishedLabel'),
            t('runVendorUpdatesDialog.whenFinishedDescription'),
            restartsItself
              ? {
                  note: {
                    testId: 'run-vendor-updates-dell-restart-note',
                    text: t('runVendorUpdatesDialog.vendorRestartsItselfNote', { vendor }),
                  },
                }
              : {},
          )}
          {choice(
            'leave_to_me',
            'run-vendor-updates-reboot-leave-to-me',
            t('runVendorUpdatesDialog.leaveToMeLabel'),
            t('runVendorUpdatesDialog.leaveToMeDescription'),
            restartsItself
              ? {
                  disabled: true,
                  note: {
                    testId: 'run-vendor-updates-leave-to-me-unavailable',
                    text: t('runVendorUpdatesDialog.leaveToMeUnavailable', { vendor }),
                  },
                }
              : {},
          )}
        </fieldset>

        {reboot === 'leave_to_me' && (
          <p
            data-testid="run-vendor-updates-skipped-note"
            className="mt-4 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
          >
            {t('runVendorUpdatesDialog.skippedNote')}
          </p>
        )}

        {error != null && (
          <p className="mt-4 flex items-start gap-2 text-sm text-destructive" role="alert" data-testid="run-vendor-updates-error">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </p>
        )}

        <div className="mt-6 flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            data-testid="run-vendor-updates-cancel"
            className="rounded-md border px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
          >
            {t('runVendorUpdatesDialog.cancel')}
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!reboot || submitting}
            data-testid="run-vendor-updates-confirm"
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:opacity-90 disabled:opacity-50"
          >
            {submitting ? t('runVendorUpdatesDialog.submitting') : t('runVendorUpdatesDialog.confirm')}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
