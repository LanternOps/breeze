/**
 * Wisp autonomy ladder W02 (#12956, wave map C7/C10): a person acknowledges the
 * failures that paused one kind of fix.
 *
 * - The request names exactly the attempts the person saw and ticked, each with
 *   the kind and adverse time the server sent (byte-for-byte), and a reason.
 * - A fresh second factor is asked for here, at the moment of the action: an
 *   operation-bound step-up grant `wisp_acknowledge_failures`, bound to
 *   `{ orgId, opKey, attempts, reason }`. The POST carries that grant.
 * - The server refuses the whole request when any attempt is no longer as shown
 *   (409 `not_as_shown`); the dialog says so and changes nothing until the
 *   person reloads.
 * - Nothing here edits the section's list. On success the caller re-reads it.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { WispAcknowledgeAttempt, WispAcknowledgeResponse } from '@breeze/shared';
import type { ParsedWispAttempt } from '@/lib/wispTrustReport';
import { Dialog } from '@/components/shared/Dialog';
import type { ReauthTier } from '@/components/settings/StepUpPrompt';
import { useDiscardGuard } from '@/components/settings/useDiscardGuard';
import { mintStepUpGrant, StepUpMintError, type StepUpReauth } from '@/lib/mfaStepUp';
import { submitOnEnter } from '@/lib/submitOnEnter';
import { discoverReauthTier, ReauthDiscoveryError } from '@/lib/reauthTier';
import { ActionError, runAction } from '@/lib/runAction';
import { parseWispAcknowledgeResponse } from '@/lib/wispTrustReport';
import { fetchWithAuth } from '../../stores/auth';

export const WISP_ACKNOWLEDGE_STEP_UP_OPERATION = 'wisp_acknowledge_failures';
/**
 * The server's limit, after trimming, in characters (code points): the DB CHECK
 * (`char_length`), the step-up resource and the POST body all count that way.
 */
const REASON_MAX = 500;
/**
 * The textarea's own cap counts UTF-16 units, two for an emoji. Twice the limit
 * never cuts a reason the server would accept; the count below gates sending.
 */
const REASON_INPUT_MAX_UNITS = REASON_MAX * 2;
/** Characters as the server counts them (code points). */
const characterCount = (text: string): number => [...text].length;

export interface WispTrustAcknowledgeDialogProps {
  open: boolean;
  orgId: string;
  opKey: string;
  /** The kind of fix, in words. */
  opLabel: string;
  /** Exactly the attempts the person ticked, as the server sent them. */
  attempts: ParsedWispAttempt[];
  /** The section's own sentence for an attempt, so the dialog repeats what the list said. */
  describe: (attempt: ParsedWispAttempt) => string;
  onClose(): void;
  /** The list is no longer as shown; the caller re-reads it. */
  onChanged(): void;
  /** Acknowledged. `null` when the 2xx body could not be read; the caller re-reads either way. */
  onAcknowledged(result: WispAcknowledgeResponse | null): void;
}

type Problem = 'stepUp' | 'changed' | 'invalidCode' | 'stepUpUnavailable' | 'failed';

export default function WispTrustAcknowledgeDialog({
  open,
  orgId,
  opKey,
  opLabel,
  attempts,
  describe,
  onClose,
  onChanged,
  onAcknowledged,
}: WispTrustAcknowledgeDialogProps) {
  const { t } = useTranslation('settings');
  const [tier, setTier] = useState<ReauthTier | null>(null);
  /** Why the factors could not be read: two-factor authentication is off on the server, or anything else (retryable). */
  const [tierFailed, setTierFailed] = useState<'twoFactorOff' | 'failed' | null>(null);
  const [tierAttempt, setTierAttempt] = useState(0);
  const [reason, setReason] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setTier(null);
    setTierFailed(null);
    discoverReauthTier()
      .then((next) => { if (!cancelled) setTier(next); })
      .catch((err: unknown) => {
        if (cancelled) return;
        console.warn('[wisp-trust] step-up factor discovery failed', err);
        setTierFailed(err instanceof ReauthDiscoveryError && err.twoFactorUnavailable ? 'twoFactorOff' : 'failed');
      });
    return () => { cancelled = true; };
  }, [open, tierAttempt]);

  const trimmedReason = reason.trim();
  const reasonLength = characterCount(trimmedReason);
  const factorReady = tier === 'passkey' || (tier === 'totp' && code.length === 6);
  const canConfirm = !busy && problem !== 'changed' && attempts.length > 0 && reasonLength > 0 && reasonLength <= REASON_MAX && factorReady;

  // The code is not counted: it is typed again in a moment, and only once valid.
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: open && trimmedReason !== '', busy, onClose });

  const problemText: Record<Problem, string> = {
    stepUp: t('aiAgentsPage.wispTrust.ack.stepUp'),
    changed: t('aiAgentsPage.wispTrust.ack.changed'),
    invalidCode: t('aiAgentsPage.wispTrust.ack.invalidCode'),
    stepUpUnavailable: t('aiAgentsPage.wispTrust.ack.stepUpUnavailable'),
    failed: t('aiAgentsPage.wispTrust.ack.failed'),
  };

  const submit = async () => {
    if (!canConfirm || !tier) return;
    setBusy(true);
    setProblem(null);
    // The same list, in the same order, for the grant and for the request.
    const shown: WispAcknowledgeAttempt[] = attempts.map((a) => ({ intentId: a.intentId, kind: a.kind, adverseAt: a.adverseAt }));
    const reauth: StepUpReauth = tier === 'passkey' ? { method: 'passkey' } : { method: 'totp', code };
    const readResult = (body: unknown) =>
      parseWispAcknowledgeResponse(body && typeof body === 'object' && 'data' in body ? (body as { data: unknown }).data : undefined);
    let phase: 'proof' | 'request' = 'proof';
    let result: WispAcknowledgeResponse | null;
    try {
      const stepUpGrantId = await mintStepUpGrant({
        operation: WISP_ACKNOWLEDGE_STEP_UP_OPERATION,
        resource: { orgId, opKey, attempts: shown, reason: trimmedReason },
        reauth,
      });
      phase = 'request';
      const body = await runAction<unknown>({
        request: () =>
          fetchWithAuth('/ai/agents/wisp-trust/acknowledge', {
            method: 'POST',
            body: JSON.stringify({ orgId, opKey, attempts: shown, reason: trimmedReason, stepUpGrantId }),
          }),
        errorFallback: t('aiAgentsPage.wispTrust.ack.failed'),
        // A success toast only for what the server says it acknowledged; the
        // section's notice says the rest (none, someone else first, unreadable).
        successMessage: (data) => ((readResult(data)?.acknowledged.length ?? 0) > 0 ? t('aiAgentsPage.wispTrust.ack.success') : ''),
        // Said in the dialog instead: a proof the server no longer accepts, and
        // a list that changed since it was shown.
        suppressErrorToast: (status, errorCode) =>
          (status === 403 && errorCode === 'STEP_UP_REQUIRED') || (status === 409 && errorCode === 'not_as_shown'),
      });
      result = readResult(body);
    } catch (err) {
      if (!live.current) return;
      setBusy(false);
      // A TOTP code is single-use, and a grant is spent by any attempt.
      setCode('');
      if (err instanceof StepUpMintError) {
        setProblem(err.code === 'invalid_factor' ? 'invalidCode' : 'stepUpUnavailable');
      } else if (phase === 'proof') {
        // A cancelled passkey prompt or a network failure before any grant:
        // nothing was sent.
        console.warn('[wisp-trust] step-up failed', err);
        setProblem('stepUpUnavailable');
      } else if (err instanceof ActionError) {
        if (err.status === 401) return; // the auth redirect handles it
        if (err.status === 403 && err.code === 'STEP_UP_REQUIRED') setProblem('stepUp');
        else if (err.status === 409 && err.code === 'not_as_shown') setProblem('changed');
        // Anything else was already toasted by runAction; the dialog stays open.
      } else {
        console.error('[wisp-trust] acknowledgement failed', err);
        setProblem('failed');
      }
      return;
    }
    // Outside the try: the server acknowledged, so nothing the caller does next
    // may be reported here as a failed acknowledgement.
    if (live.current) setBusy(false);
    onAcknowledged(result);
  };

  const title = t('aiAgentsPage.wispTrust.ack.title');
  return (
    <>
    <Dialog open={open} onClose={requestClose} title={title} maxWidth="md" className="p-5">
      <div data-testid="wisp-trust-ack-dialog" className="space-y-4">
        <h2 className="text-base font-semibold">{title}</h2>
        <p className="text-sm font-medium">{opLabel}</p>
        <p className="text-sm text-muted-foreground">{t('aiAgentsPage.wispTrust.ack.body')}</p>
        <div>
          <p className="text-xs font-medium text-muted-foreground">{t('aiAgentsPage.wispTrust.ack.listHeading')}</p>
          <ul className="mt-1 max-h-48 list-disc space-y-0.5 overflow-y-auto pl-5 text-sm">
            {attempts.map((a) => (
              <li key={a.intentId} data-testid={`wisp-trust-ack-attempt-${a.intentId}`}>{describe(a)}</li>
            ))}
          </ul>
        </div>
        <label className="block text-sm font-medium">
          {t('aiAgentsPage.wispTrust.ack.reasonLabel')}
          <textarea
            data-testid="wisp-trust-ack-reason"
            className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
            rows={3}
            maxLength={REASON_INPUT_MAX_UNITS}
            value={reason}
            disabled={busy}
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
        <p
          className={`text-xs ${reasonLength > REASON_MAX ? 'text-destructive' : 'text-muted-foreground'}`}
          data-testid="wisp-trust-ack-reason-count"
        >
          {t('aiAgentsPage.wispTrust.ack.reasonCount', { n: reasonLength, max: REASON_MAX })}
        </p>

        {tier === 'password' ? (
          <p role="alert" className="text-sm text-destructive" data-testid="wisp-trust-ack-no-factor">
            {t('aiAgentsPage.wispTrust.ack.noFactor')}{' '}
            <a href="/settings/profile" className="underline">{t('aiAgentsPage.wispTrust.ack.profileLink')}</a>
          </p>
        ) : tier === 'totp' ? (
          <label className="block text-sm font-medium">
            {t('aiAgentsPage.wispTrust.ack.code')}
            <input
              data-testid="wisp-trust-ack-code"
              className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              disabled={busy}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              onKeyDown={submitOnEnter(canConfirm, () => void submit())}
            />
          </label>
        ) : tier === 'passkey' ? (
          <p className="text-xs text-muted-foreground">{t('aiAgentsPage.wispTrust.ack.passkey')}</p>
        ) : null}

        {tierFailed === 'twoFactorOff' && !problem && (
          <p role="alert" className="text-sm text-destructive" data-testid="wisp-trust-ack-error">{t('aiAgentsPage.wispTrust.ack.twoFactorOff')}</p>
        )}
        {tierFailed === 'failed' && !problem && (
          <div className="flex flex-wrap items-center gap-3">
            <p role="alert" className="text-sm text-destructive" data-testid="wisp-trust-ack-error">{problemText.stepUpUnavailable}</p>
            <button
              type="button"
              className="rounded-md border px-3 py-1.5 text-sm"
              onClick={() => setTierAttempt((n) => n + 1)}
              data-testid="wisp-trust-ack-factor-retry"
            >
              {t('aiAgentsPage.wispTrust.retry')}
            </button>
          </div>
        )}
        {problem && (
          <p role="alert" className="text-sm text-destructive" data-testid="wisp-trust-ack-error">{problemText[problem]}</p>
        )}

        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="rounded-md border px-3 py-2 text-sm" disabled={busy} onClick={requestClose} data-testid="wisp-trust-ack-cancel">
            {t('aiAgentsPage.wispTrust.ack.cancel')}
          </button>
          {problem === 'changed' ? (
            <button type="button" className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground" onClick={onChanged} data-testid="wisp-trust-ack-reload">
              {t('aiAgentsPage.wispTrust.ack.reload')}
            </button>
          ) : (
            <button
              type="button"
              className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
              disabled={!canConfirm}
              onClick={() => void submit()}
              data-testid="wisp-trust-ack-confirm"
            >
              {busy ? t('aiAgentsPage.wispTrust.ack.confirming') : t('aiAgentsPage.wispTrust.ack.confirm')}
            </button>
          )}
        </div>
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}
