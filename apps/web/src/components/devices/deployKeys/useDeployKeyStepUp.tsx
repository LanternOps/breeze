import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ActionError, handleActionError } from '../../../lib/runAction';
import { mintStepUpGrant } from '../../../lib/mfaStepUp';
import { stepUpErrorMessage } from '../../../lib/stepUpErrorMessage';
import { discoverReauthTier, ReauthDiscoveryError } from '../../../lib/reauthTier';
import type { ReauthTier } from '../../settings/StepUpPrompt';
import '../../../lib/i18n';

/** The step-up operations of the holding area's key tab (routes/auth/schemas.ts). */
export type DeployKeyStepUpOperation =
  | 'deploy_key_mint'
  | 'deploy_key_rotate'
  | 'pre_assignment_enable'
  | 'holding_area_technician_access_enable';

export interface DeployKeyStepUpRequest {
  operation: DeployKeyStepUpOperation;
  /** Exactly the resource the server digests for the operation. */
  resource: unknown;
  /** Sends the request, with the grant on the retry. Throws ActionError (runAction). */
  submit: (stepUpGrant?: string) => Promise<void>;
  /** Shown if the request fails other than with an ActionError. */
  fallback: string;
}

/** runAction option: the first, grant-less attempt's 403 is expected, not an error to toast. */
export function suppressStepUpToast(status: number, code: string | undefined): boolean {
  return status === 403 && code === 'STEP_UP_REQUIRED';
}

function isStepUpRequired(err: unknown): boolean {
  return err instanceof ActionError && err.status === 403 && err.code === 'STEP_UP_REQUIRED';
}

/**
 * Server-driven step-up for minting, rotating and turning the deploy-key
 * switch on (same contract as TopologyArmStepUp and MaintenanceModeDialog):
 * the first submit carries no grant, and only a 403 `STEP_UP_REQUIRED` reveals
 * the factor prompt. The grant is minted for the exact resource the request
 * is bound to, then the request is sent again with it, so a deployment with
 * two-factor authentication off goes through on the first click and the
 * server stays the only enforcer.
 *
 * `run` resolves true when the request went through, false otherwise (the
 * prompt opened, or it failed and runAction already said why).
 */
/**
 * `introKey` names the line under the prompt's heading that says why the action
 * needs a second factor; the key tab's default speaks of enrolling machines.
 */
export function useDeployKeyStepUp(testIdPrefix: string, introKey = 'deployKeys.stepUp.intro'): {
  run: (request: DeployKeyStepUpRequest) => Promise<boolean>;
  prompt: ReactNode;
  pending: boolean;
  cancel: () => void;
} {
  const { t } = useTranslation('devices');
  const [pending, setPending] = useState<DeployKeyStepUpRequest | null>(null);
  const [tier, setTier] = useState<ReauthTier | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  const resolveRef = useRef<((done: boolean) => void) | null>(null);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  const settle = useCallback((done: boolean) => {
    resolveRef.current?.(done);
    resolveRef.current = null;
  }, []);

  const run = useCallback(async (request: DeployKeyStepUpRequest): Promise<boolean> => {
    try {
      await request.submit();
      return true;
    } catch (err) {
      if (!isStepUpRequired(err)) {
        handleActionError(err, request.fallback);
        return false;
      }
    }
    try {
      const discovered = await discoverReauthTier();
      if (!live.current) return false;
      setTier(discovered);
      setPending(request);
      setCode('');
      setError(null);
    } catch (err) {
      if (!live.current) return false;
      setPending(null);
      setError(err instanceof ReauthDiscoveryError && err.twoFactorUnavailable
        ? t('deployKeys.stepUp.twoFactorUnavailable')
        : t('deployKeys.stepUp.unavailable'));
      return false;
    }
    // Resolves when the prompt is confirmed (true) or cancelled (false).
    return new Promise<boolean>((resolve) => { resolveRef.current = resolve; });
  }, [t]);

  const cancel = useCallback(() => {
    setPending(null);
    setError(null);
    settle(false);
  }, [settle]);

  const confirm = useCallback(async () => {
    if (!pending || !tier || busy) return;
    setBusy(true);
    setError(null);
    try {
      let grant: string;
      try {
        grant = await mintStepUpGrant({
          operation: pending.operation,
          resource: pending.resource,
          reauth: tier === 'passkey' ? { method: 'passkey' } : { method: 'totp', code },
        });
      } catch (err) {
        if (live.current) setError(stepUpErrorMessage(t, err, tier === 'totp', t('deployKeys.stepUp.failed')));
        return;
      }
      if (!live.current) return;
      try {
        await pending.submit(grant);
        if (!live.current) return;
        setPending(null);
        settle(true);
      } catch (err) {
        if (!live.current) return;
        if (isStepUpRequired(err)) {
          // The grant was refused (expired, or the session changed): ask again.
          setCode('');
          setError(t('deployKeys.stepUp.retry'));
          return;
        }
        handleActionError(err, pending.fallback);
        setPending(null);
        settle(false);
      }
    } finally {
      if (live.current) setBusy(false);
    }
  }, [pending, tier, busy, code, settle, t]);

  const prompt: ReactNode = pending && tier ? (
    <div
      data-testid={`${testIdPrefix}-stepup`}
      role="group"
      aria-labelledby={`${testIdPrefix}-stepup-heading`}
      className="space-y-2 rounded-md border border-primary/40 p-3"
    >
      <p id={`${testIdPrefix}-stepup-heading`} className="text-sm font-medium">{t('deployKeys.stepUp.heading')}</p>
      <p className="text-xs text-muted-foreground" data-testid={`${testIdPrefix}-stepup-intro`}>{t(/* i18n-dynamic */ introKey)}</p>
      {tier === 'password' ? (
        <p role="alert" className="text-sm text-destructive">{t('deployKeys.stepUp.noFactor')}</p>
      ) : tier === 'totp' ? (
        <label className="block text-sm">
          {t('deployKeys.stepUp.code')}
          <input
            data-testid={`${testIdPrefix}-stepup-code`}
            className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, ''))}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              // The key form around this prompt must not be sent instead.
              event.preventDefault();
              if (code.length === 6) void confirm();
            }}
            disabled={busy}
          />
        </label>
      ) : (
        <p className="text-xs text-muted-foreground">{t('deployKeys.stepUp.passkey')}</p>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex gap-2">
        <button
          type="button"
          data-testid={`${testIdPrefix}-stepup-confirm`}
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          disabled={busy || tier === 'password' || (tier === 'totp' && code.length !== 6)}
          onClick={() => void confirm()}
        >
          {t('deployKeys.stepUp.confirm')}
        </button>
        <button
          type="button"
          data-testid={`${testIdPrefix}-stepup-cancel`}
          className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
          disabled={busy}
          onClick={cancel}
        >
          {t('common:actions.cancel')}
        </button>
      </div>
    </div>
  ) : error ? (
    <p role="alert" className="text-sm text-destructive" data-testid={`${testIdPrefix}-stepup-error`}>{error}</p>
  ) : null;

  return { run, prompt, pending: pending !== null, cancel };
}
