import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Wrench } from 'lucide-react';
import { Dialog } from '../shared/Dialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { pickReauthTier, type ReauthTier } from '../settings/StepUpPrompt';
import { discoverReauthTier } from '../../lib/reauthTier';
import { mintStepUpGrant } from '../../lib/mfaStepUp';
import { stepUpErrorMessage } from '../../lib/stepUpErrorMessage';
import { submitOnEnter } from '../../lib/submitOnEnter';
import { assertRead, notBefore } from '../../lib/outcomeCheck';
import { isUnknownOutcome } from '../../lib/unknownOutcome';
import { useLostAnswer } from '../../lib/useLostAnswer';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { HELD_BUTTON, heldBy, LostAnswerFields, LostAnswerNotice } from '../shared/LostAnswerNotice';
import {
  canonicalMaintenanceResource,
  MAINTENANCE_DURATION_OPTIONS,
  MAINTENANCE_REASON_MAX,
  MAINTENANCE_REASON_MIN,
} from '../../lib/maintenanceResource';
import {
  bulkEnterMaintenanceMode,
  enterMaintenanceMode,
} from '../../services/deviceActions';
import '../../lib/i18n';

export interface MaintenanceDialogDevice {
  id: string;
  hostname: string;
}

export interface MaintenanceModeDialogProps {
  open: boolean;
  devices: MaintenanceDialogDevice[];
  /**
   * The account's step-up factors, when the caller knows them (ProfilePage
   * loads passkeys; the device pages do not). BOTH must be supplied for the
   * tier to be decidable. Otherwise the dialog loads the account and passkeys
   * after the server asks for step-up. No factor discovery or client refusal
   * is needed on a deployment that accepts the initial request without MFA.
   */
  passkeyCount?: number;
  mfaMethod?: string | null;
  /** Whether an authenticator app is enrolled (`GET /users/me`), as primary or backup. */
  totpEnrolled?: boolean;
  onClose: () => void;
  onCompleted: (result: unknown) => void;
  /** Closed before it was known whether maintenance was started: read the devices again. The dialog says it. */
  onUnknown?: () => void;
}

type Phase = 'form' | 'stepUp';

const DEFAULT_DURATION_HOURS = 4;
const LOST_ID = 'maintenance-lost';
/** The ids stand in the address of the request. */
const IDS_PER_READ = 100;

/**
 * Every device holds the window that was asked for at `pressedAt`. Each start
 * sets the end anew, `durationHours` from then: an earlier or a later end is of
 * another window.
 * Throws when the devices cannot be read.
 */
async function allInMaintenance(deviceIds: readonly string[], durationHours: number, pressedAt: number): Promise<boolean> {
  for (let from = 0; from < deviceIds.length; from += IDS_PER_READ) {
    const ids = deviceIds.slice(from, from + IDS_PER_READ);
    const response = await fetchWithAuth(`/devices/options?limit=1&includeIds=${ids.join(',')}`, { skipOrgIdInjection: true });
    assertRead(response);
    const body = (await response.json().catch(() => null)) as { data?: Array<{ id: string; maintenanceUntil: string | null }> } | null;
    if (!Array.isArray(body?.data)) throw new Error('the devices answered without rows');
    const until = new Map(body.data.map((device) => [device.id, device.maintenanceUntil]));
    const length = durationHours * 3_600_000;
    const isThis = (end: string | null | undefined) =>
      notBefore(end, pressedAt + length, response) && !notBefore(end, Date.now() + length + 60_000, response);
    if (!ids.every((id) => isThis(until.get(id)))) return false;
  }
  return true;
}

/**
 * Enter (or extend) manual maintenance mode — RMM-QA-176 D10.
 *
 * SERVER-DRIVEN STEP-UP, the load-bearing choice: the first submit carries NO
 * grant. A `403 { code: 'STEP_UP_REQUIRED' }` is what reveals the factor step.
 * The web never reads ENABLE_2FA, so a 2FA-off deployment simply succeeds on
 * the first submit and the server stays the only enforcer. A client that
 * decided for itself whether a factor was needed would be a second, weaker copy
 * of the gate.
 */
export default function MaintenanceModeDialog({
  open,
  devices,
  passkeyCount,
  mfaMethod,
  totpEnrolled,
  onClose,
  onCompleted,
  onUnknown,
}: MaintenanceModeDialogProps) {
  const { t } = useTranslation('devices');
  // A scope change can unmount this dialog while step-up proof is pending.
  // Invalidate at unmount commit, before a pending proof can resume; passive
  // cleanup can run after promise continuations.
  const live = useRef(false);
  useLayoutEffect(() => {
    live.current = open;
    return () => { live.current = false; };
  }, [open]);
  const [reason, setReason] = useState('');
  const [durationHours, setDurationHours] = useState<number>(DEFAULT_DURATION_HOURS);
  const [phase, setPhase] = useState<Phase>('form');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [discoveredTier, setDiscoveredTier] = useState<ReauthTier | null>(null);
  const lostStart = useLostAnswer();
  const { clear: clearLostStart, begin: beginLostStart, press: pressStart } = lostStart;

  // Reset when the dialog is reopened for a different selection: a stale reason
  // would otherwise be minted into a grant for the wrong devices.
  useEffect(() => {
    clearLostStart();
    if (!open) return;
    setReason('');
    setDurationHours(DEFAULT_DURATION_HOURS);
    setPhase('form');
    setCode('');
    setError(null);
    setSubmitting(false);
    setDiscoveredTier(null);
  }, [open, clearLostStart]);

  // See the props doc: the tier is decidable only when the caller actually
  // knows both halves.
  const tier: ReauthTier | null = useMemo(
    () =>
      passkeyCount === undefined || mfaMethod === undefined
        ? discoveredTier
        : pickReauthTier(passkeyCount, mfaMethod, totpEnrolled),
    [passkeyCount, mfaMethod, totpEnrolled, discoveredTier],
  );
  // `password` is not a valid step-up method for device_maintenance and there
  // is no authenticated step-up SMS sender, so a submit could only ever 403.
  const noUsableFactor = phase === 'stepUp' && tier === 'password';

  const trimmedReason = reason.trim();
  const reasonValid =
    trimmedReason.length >= MAINTENANCE_REASON_MIN &&
    trimmedReason.length <= MAINTENANCE_REASON_MAX;
  const isBulk = devices.length > 1;
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: open && trimmedReason !== '', busy: submitting, onClose });

  const submit = useCallback(async () => {
    // ONE canonical object for both the mint and the body: the server digests
    // { deviceIds: dedup+sorted, durationHours, reason: trimmed } on each side,
    // and a mismatch is a 403 indistinguishable from a missing grant.
    const resource = canonicalMaintenanceResource({
      deviceIds: devices.map((d) => d.id),
      reason,
      durationHours,
    });

    let stepUpGrant: string | undefined;
    if (phase === 'stepUp') {
      try {
        stepUpGrant = await mintStepUpGrant({
          operation: 'device_maintenance',
          resource,
          reauth: tier === 'passkey' ? { method: 'passkey' } : { method: 'totp', code },
        });
      } catch (err) {
        setError(
          stepUpErrorMessage(t, err, tier !== 'passkey', t('maintenanceModeDialog.genericError')),
        );
        return;
      }
    }

    if (!live.current) return;
    setError(null);
    const pressedAt = Date.now();

    const body = {
      reason: resource.reason,
      durationHours: resource.durationHours,
      ...(stepUpGrant ? { stepUpGrant } : {}),
    };

    try {
      const result = isBulk
        ? await bulkEnterMaintenanceMode({ ...resource, ...(stepUpGrant ? { stepUpGrant } : {}) })
        : await enterMaintenanceMode(resource.deviceIds[0]!, body);
      onCompleted(result);
      onClose();
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      const errCode = (err as { code?: string } | null)?.code;
      if (status === 403 && errCode === 'STEP_UP_REQUIRED') {
        // Device pages do not load account factors. Discover them only after
        // the server requires step-up, so disabled-2FA deployments still work.
        if (tier === null) {
          try {
            setDiscoveredTier(await discoverReauthTier());
          } catch {
            setError(t('maintenanceModeDialog.genericError'));
            return;
          }
        }
        // The SERVER decided a factor is needed. Only now does the factor step
        // appear, and only now is a grant minted.
        setPhase('stepUp');
        setCode('');
        setError(null);
        return;
      }
      if (status === 403 && errCode === 'MFA_REQUIRED') {
        // A step-up factor cannot substitute for a full MFA sign-in, so do NOT
        // reveal the factor step here.
        setError(t('maintenanceModeDialog.mfaRequired'));
        return;
      }
      // Without a status no answer came at all.
      if (isUnknownOutcome(status ?? 0, errCode, null)) {
        // A code works once.
        setCode('');
        beginLostStart(async () => (await allInMaintenance(resource.deviceIds, resource.durationHours, pressedAt)
          ? {
              name: '',
              done: () => {
                // As after an answer; the page behind says it.
                onCompleted(isBulk
                  ? { succeeded: resource.deviceIds.map((deviceId) => ({ deviceId })), failed: [] }
                  : { success: true });
                onClose();
              },
              // The next start takes the place of this one.
              keep: () => onUnknown?.(),
            }
          : null), () => {
          showToast({ type: 'warning', message: t('maintenanceModeDialog.lost.closed') });
          onUnknown?.();
        });
        return;
      }
      setError(
        (err as { message?: string } | null)?.message ??
          t('maintenanceModeDialog.genericError'),
      );
    }
  }, [devices, reason, durationHours, phase, tier, code, isBulk, onCompleted, onClose, onUnknown, t, beginLostStart]);

  const handleSubmit = useCallback(() => {
    if (submitting) return;
    void pressStart(async () => {
      setSubmitting(true);
      try { await submit(); } finally { setSubmitting(false); }
    });
  }, [submit, submitting, pressStart]);

  const title = isBulk
    ? t('maintenanceModeDialog.titleMany', { deviceCount: devices.length })
    : t('maintenanceModeDialog.title');

  const canSubmit =
    reasonValid && !submitting && (phase === 'form' || tier === 'passkey' || code.length === 6);

  return (
    <>
    <Dialog open={open} onClose={requestClose} title={title} maxWidth="lg" className="p-6">
      <div className="flex gap-4">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-warning/10">
          <Wrench className="h-5 w-5 text-warning" aria-hidden="true" />
        </div>
        <div className="flex-1 min-w-0">
          <h3 className="text-base font-semibold text-foreground">{title}</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            {isBulk
              ? t('maintenanceModeDialog.descriptionMany')
              : t('maintenanceModeDialog.description', { hostname: devices[0]?.hostname ?? '' })}
          </p>
        </div>
      </div>

      {noUsableFactor ? (
        <p
          className="mt-6 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
          data-testid="maintenance-no-factor"
        >
          {t('maintenanceModeDialog.noStepUpFactor')}
        </p>
      ) : (
        <LostAnswerFields lost={lostStart} content={() => [reason, durationHours]} noticeId={LOST_ID} className="mt-6 space-y-4">
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="maintenance-reason">
              {t('maintenanceModeDialog.reasonLabel')}
            </label>
            <textarea
              id="maintenance-reason"
              data-testid="maintenance-reason"
              rows={3}
              // Hard cap at the server's ceiling: maintenanceReasonSchema is
              // .max(500) and the route REJECTS an over-long reason with a
              // named 400 rather than truncating it (deliberately — the value
              // lands in an audit trail), so the input must not let one be
              // typed.
              maxLength={MAINTENANCE_REASON_MAX}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              disabled={submitting || phase === 'stepUp'}
              placeholder={t('maintenanceModeDialog.reasonPlaceholder')}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
            <p className="text-xs text-muted-foreground">
              {t('maintenanceModeDialog.reasonHint')}
            </p>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="maintenance-duration">
              {t('maintenanceModeDialog.durationLabel')}
            </label>
            <select
              id="maintenance-duration"
              data-testid="maintenance-duration"
              value={durationHours}
              onChange={(e) => setDurationHours(Number(e.target.value))}
              disabled={submitting || phase === 'stepUp'}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
            >
              {MAINTENANCE_DURATION_OPTIONS.map((hours) => (
                <option key={hours} value={hours}>
                  {hours === 1
                    ? t('maintenanceModeDialog.durationOptionOne')
                    : t('maintenanceModeDialog.durationOptionOther', { hours })}
                </option>
              ))}
            </select>
            {/* The server re-leases from `now` on every entry AND extension
                (D6), so copy that implied compounding would misdescribe the
                operation. */}
            <p className="text-xs text-muted-foreground">
              {t('maintenanceModeDialog.durationHint')}
            </p>
          </div>

          {phase === 'stepUp' && (
            <div className="space-y-2 rounded-md border p-3">
              <p className="text-sm font-medium">{t('maintenanceModeDialog.stepUpHeading')}</p>
              <p className="text-xs text-muted-foreground">
                {t('maintenanceModeDialog.stepUpIntro')}
              </p>
              {tier === 'passkey' ? (
                <p className="text-xs text-muted-foreground" data-testid="maintenance-stepup-passkey">
                  {t('maintenanceModeDialog.stepUpPasskeyNote')}
                </p>
              ) : (
                <>
                  <label className="text-sm font-medium" htmlFor="maintenance-stepup-code">
                    {t('maintenanceModeDialog.stepUpCodeLabel')}
                  </label>
                  <input
                    id="maintenance-stepup-code"
                    data-testid="maintenance-stepup-code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    value={code}
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                    onKeyDown={submitOnEnter(canSubmit, handleSubmit)}
                    disabled={submitting}
                    className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                  />
                </>
              )}
            </div>
          )}
        </LostAnswerFields>
      )}

      {error != null && (
        <p
          className="mt-4 flex items-start gap-2 text-sm text-destructive"
          role="alert"
          data-testid="maintenance-error"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}

      {lostStart.state && (
        <div className="mt-4">
          <LostAnswerNotice
            lost={lostStart}
            id={LOST_ID}
            testId="maintenance-lost"
            messages={{
              notKnown: t('maintenanceModeDialog.lost.notKnown'),
              savedBefore: t('maintenanceModeDialog.lost.savedBefore'),
              open: t('common:lostAnswer.refusedOther'),
              checking: t('maintenanceModeDialog.lost.reading'),
              unread: t('maintenanceModeDialog.lost.unread'),
              absent: isBulk ? t('maintenanceModeDialog.lost.absentMany') : t('maintenanceModeDialog.lost.absent'),
            }}
          />
        </div>
      )}

      <div className="mt-6 flex justify-end gap-3">
        <button
          type="button"
          onClick={requestClose}
          disabled={submitting}
          className="rounded-md border px-4 py-2 text-sm font-medium text-foreground hover:bg-muted transition-colors disabled:opacity-50"
        >
          {t('maintenanceModeDialog.cancel')}
        </button>
        {!noUsableFactor && (
          <button
            type="button"
            onClick={handleSubmit}
            disabled={!canSubmit && !lostStart.waiting}
            {...heldBy(lostStart, LOST_ID)}
            data-testid="maintenance-submit"
            className={`rounded-md bg-warning px-4 py-2 text-sm font-medium text-warning-foreground hover:bg-warning/90 transition-colors disabled:opacity-50 ${HELD_BUTTON}`}
          >
            {submitting
              ? t('maintenanceModeDialog.submitting')
              : phase === 'stepUp'
                ? t('maintenanceModeDialog.submitStepUp')
                : t('maintenanceModeDialog.submit')}
          </button>
        )}
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}
