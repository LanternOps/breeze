import { scrollWithinNearest } from '@/lib/scrollWithin';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ActionError } from '../../lib/runAction';
import { mintStepUpGrant, sendStepUpSmsCode } from '../../lib/mfaStepUp';
import { isWrongStepUpCode } from '../../lib/stepUpErrorMessage';
import { submitOnEnter } from '../../lib/submitOnEnter';
import { apiGetMfaEnrollmentOptions, fetchWithAuth, restoreAccessTokenFromCookie } from '../../stores/auth';
import { showToast } from './Toast';

/**
 * Second-factor confirmation for revealing a recovery key and minting a
 * recovery credential (apps/api/src/middleware/provenSecondFactor.ts).
 *
 * The server stays the only enforcer. The first submit carries no grant; a
 * `403 MFA_STEP_UP_REQUIRED` names the operation and the exact resource, the
 * prompt mints an operation-bound grant for it with one of the account's
 * factors (passkey, authenticator code, or text-message code), and the request
 * is resubmitted with `secondFactorGrant`. The prompt offers only the methods
 * the account holds and the tenant's policy allows, strongest first, with
 * "Use another method" for the rest (a passkey that is lost or not on this
 * machine). A `403 MFA_FACTOR_ENROLLMENT_REQUIRED`
 * links to the profile to set a factor up, and Retry resubmits. Any other
 * failure (including `TWO_FACTOR_DISABLED`, whose message runAction shows) is
 * the caller's.
 *
 * The grant is spent only when the server produces the secret, so a resubmit
 * the server refuses for another reason (for example the unattested-restore
 * confirmation) leaves it valid: it is kept here and offered on the next run,
 * so the user confirms their factor once.
 *
 * `submit` must call runAction with `suppressErrorToast:
 * suppressSecondFactorStepUpToast` (combined with any of its own) and send
 * `secondFactorGrant` when given one.
 */
export type SecondFactorSubmit<T> = (secondFactorGrant?: string) => Promise<T>;
/** `confirmed: false`: the user closed the prompt, or it could not be shown (an error was shown instead). */
export type SecondFactorOutcome<T> = { confirmed: true; value: T } | { confirmed: false };

const STEP_UP_REQUIRED = 'MFA_STEP_UP_REQUIRED';
const ENROLLMENT_REQUIRED = 'MFA_FACTOR_ENROLLMENT_REQUIRED';
/** Where a user sets up an authenticator app or a passkey. */
const ENROLL_HREF = '/settings/profile';
/** A little under the server's 300 s grant lifetime. */
const GRANT_REUSE_MS = 240_000;

type Operation = 'recovery_key_reveal' | 'recovery_credential_mint';
type Details = { kind: 'step_up' | 'enroll'; operation: Operation; resource: unknown };
/** A factor the prompt can confirm with. */
type Method = 'passkey' | 'code' | 'sms';
type Mode = Method | 'none' | 'enroll';
type Pending = {
  details: Details;
  mode: Mode;
  /** Every method the account can use here, in the order offered. */
  methods: Method[];
  /** A resubmit is in flight: only its own result may settle the caller. */
  submitting: boolean;
  submit: SecondFactorSubmit<unknown>;
  resolve: (outcome: SecondFactorOutcome<unknown>) => void;
  reject: (cause: unknown) => void;
};

function stepUpDetails(err: unknown): Details | null {
  if (!(err instanceof ActionError) || err.status !== 403) return null;
  if (err.code !== STEP_UP_REQUIRED && err.code !== ENROLLMENT_REQUIRED) return null;
  const body = err.body && typeof err.body === 'object' ? err.body as Record<string, unknown> : {};
  const stepUp = body.stepUp && typeof body.stepUp === 'object' ? body.stepUp as Record<string, unknown> : null;
  const operation = stepUp?.operation;
  if (operation !== 'recovery_key_reveal' && operation !== 'recovery_credential_mint') return null;
  return { kind: err.code === ENROLLMENT_REQUIRED ? 'enroll' : 'step_up', operation, resource: stepUp!.resource };
}

/** For runAction's `suppressErrorToast`: these answers open the prompt instead. */
export function suppressSecondFactorStepUpToast(status: number, code: string | undefined): boolean {
  return status === 403 && (code === STEP_UP_REQUIRED || code === ENROLLMENT_REQUIRED);
}

/**
 * The methods this account holds that the tenant's policy allows, in the order
 * the other step-up prompts rank them (`pickReauthTier`: passkey, then
 * authenticator code), with a text-message code last. The step-up endpoint
 * refuses a method the policy does not allow, so offering one would only fail.
 */
async function discoverMethods(): Promise<Method[]> {
  const [user, passkeys, options] = await Promise.all([
    fetchWithAuth('/users/me'),
    fetchWithAuth('/auth/passkeys'),
    apiGetMfaEnrollmentOptions(),
  ]);
  if (!user.ok || !passkeys.ok || !options.success) throw new Error('factor discovery failed');
  const me = await user.json() as { mfaEnabled?: boolean | null; mfaMethod?: string | null; totpEnrolled?: boolean } | null;
  const keys = await passkeys.json() as unknown;
  const list = Array.isArray(keys) ? keys : (keys as { passkeys?: unknown[] } | null)?.passkeys;
  if (!me || !Array.isArray(list)) throw new Error('factor discovery failed');
  const { allowedMethods, phoneConfigured } = options.options;
  const methods: Method[] = [];
  if (allowedMethods.passkey && list.length > 0) methods.push('passkey');
  if (allowedMethods.totp && (me.mfaMethod === 'totp' || me.totpEnrolled === true)) methods.push('code');
  if (allowedMethods.sms && me.mfaEnabled === true && me.mfaMethod === 'sms' && phoneConfigured) methods.push('sms');
  return methods;
}

export function useSecondFactorStepUp(): {
  run: <T>(submit: SecondFactorSubmit<T>) => Promise<SecondFactorOutcome<T>>;
  prompt: ReactNode;
  pending: boolean;
  /**
   * Close the prompt because the view it was raised in moved on (closed, or
   * now shows another resource). Settles the caller unconfirmed, unless a
   * resubmit is in flight (it settles the caller itself).
   */
  cancel: () => void;
} {
  const { t } = useTranslation('security');
  const [pending, setPending] = useState<Pending | null>(null);
  const [code, setCode] = useState('');
  const [smsSent, setSmsSent] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  /** The list of other methods is open. */
  const [choosing, setChoosing] = useState(false);
  const live = useRef(true);
  const current = useRef<Pending | null>(null);
  const codeField = useRef<HTMLInputElement>(null);
  const promptBox = useRef<HTMLDivElement | null>(null);
  /** The last grant minted here and not yet known to be spent. */
  const lastGrant = useRef<{ id: string; at: number } | null>(null);
  /** Advanced by every host close, so a run that started before it opens no prompt. */
  const closeGeneration = useRef(0);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      // An unmounted prompt can never be confirmed: settle the caller, unless a
      // resubmit is in flight (it settles the caller itself).
      if (current.current && !current.current.submitting) current.current.resolve({ confirmed: false });
      current.current = null;
    };
  }, []);

  const show = (next: Pending | null) => { current.current = next; setPending(next); };

  /**
   * Callers render the prompt where their layout has room, which can be
   * outside the viewport while the control that triggered it stays in view.
   * When the prompt opens it is scrolled into view and takes focus; a change
   * of method keeps the same element, so it does not move the page again.
   */
  const reveal = useCallback((node: HTMLDivElement | null) => {
    promptBox.current = node;
    if (!node) return;
    scrollWithinNearest(node, { block: 'center' });
    node.focus({ preventScroll: true });
  }, []);

  const run = useCallback(async <T,>(submit: SecondFactorSubmit<T>): Promise<SecondFactorOutcome<T>> => {
    // A host close (the view closed, or moved to another item) before this
    // run's prompt exists still ends the run: its prompt must not open later.
    const generation = closeGeneration.current;
    setError(undefined);
    const held = lastGrant.current;
    const reusable = held && Date.now() - held.at <= GRANT_REUSE_MS ? held.id : undefined;
    if (!reusable) lastGrant.current = null;
    try {
      const value = await submit(reusable);
      lastGrant.current = null;
      return { confirmed: true, value };
    } catch (cause) {
      const details = stepUpDetails(cause);
      if (!details) throw cause;
      lastGrant.current = null;
      let methods: Method[] = [];
      if (details.kind === 'step_up') {
        try {
          methods = await discoverMethods();
        } catch {
          // A toast, not an inline error: the caller may close the view that renders the prompt.
          showToast({ type: 'error', message: t('secondFactorStepUp.unavailable') });
          return { confirmed: false };
        }
      }
      if (!live.current || generation !== closeGeneration.current) return { confirmed: false };
      const mode: Mode = details.kind === 'enroll' ? 'enroll' : methods[0] ?? 'none';
      return new Promise<SecondFactorOutcome<T>>((resolve, reject) => {
        // One prompt at a time: a prompt this one replaces can no longer be
        // confirmed, so settle its caller (one whose resubmit is in flight
        // settles itself).
        const replaced = current.current;
        if (replaced && !replaced.submitting) replaced.resolve({ confirmed: false });
        setCode('');
        setSmsSent(false);
        setChoosing(false);
        setError(undefined);
        show({ details, mode, methods, submitting: false, submit: submit as SecondFactorSubmit<unknown>,
          resolve: resolve as Pending['resolve'], reject });
      });
    }
  }, [t]);

  /** Resubmit with `grant`; settles the caller unless the factor answer comes back. */
  const resubmit = async (active: Pending, grant: string | undefined) => {
    active.submitting = true;
    try {
      const value = await active.submit(grant);
      lastGrant.current = null;
      if (current.current === active) show(null);
      active.resolve({ confirmed: true, value });
    } catch (cause) {
      const details = stepUpDetails(cause);
      if (!details) {
        // Another refusal (the caller or runAction surfaced it). The grant was
        // not spent, so it stays offered for the caller's next attempt.
        if (current.current === active) show(null);
        active.reject(cause);
        return;
      }
      active.submitting = false;
      lastGrant.current = null;
      if (current.current !== active) {
        // Replaced by a newer prompt while this resubmit was in flight.
        active.resolve({ confirmed: false });
        return;
      }
      if (!live.current) return;
      if (details.kind === 'enroll') {
        setError(t('secondFactorStepUp.enrollStillRequired'));
        return;
      }
      if (active.mode === 'enroll' || active.mode === 'none') {
        // A factor may now exist: look again and ask for it.
        let methods: Method[];
        try {
          methods = await discoverMethods();
        } catch {
          setError(t('secondFactorStepUp.unavailable'));
          return;
        }
        if (!live.current || current.current !== active) return;
        show({ ...active, details, methods, mode: methods[0] ?? 'none' });
        return;
      }
      setError(t('secondFactorStepUp.failed'));
    }
  };

  const confirm = async () => {
    const active = current.current;
    if (!active || busy || active.mode === 'none' || active.mode === 'enroll') return;
    if (active.mode === 'sms' && !smsSent) return;
    setBusy(true);
    setError(undefined);
    try {
      let grant: string;
      try {
        grant = await mintStepUpGrant({
          operation: active.details.operation,
          resource: active.details.resource,
          reauth: active.mode === 'passkey'
            ? { method: 'passkey' }
            : { method: active.mode === 'sms' ? 'sms' : 'totp', code },
        });
      } catch (cause) {
        // Only a refused authenticator code has words of its own: anything else keeps the prompt's sentence.
        if (live.current) setError(active.mode === 'code' && isWrongStepUpCode(cause) ? t('common:stepUp.codeWrong') : t('secondFactorStepUp.failed'));
        return;
      }
      lastGrant.current = { id: grant, at: Date.now() };
      if (!live.current || current.current !== active) return;
      await resubmit(active, grant);
    } finally {
      if (live.current) {
        setBusy(false);
        // Wrong, used, or perhaps used when no answer came: a code is not sent twice.
        setCode('');
        // Sent with the button, which goes off without a code: the next thing to do is to type one.
        // Not if the person has gone on to something outside the prompt.
        const at = document.activeElement;
        const stayed = !at || at === document.body || promptBox.current?.contains(at);
        if (current.current === active && stayed) codeField.current?.focus();
      }
    }
  };

  const sendSms = async () => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await sendStepUpSmsCode();
      if (live.current) setSmsSent(true);
    } catch {
      if (live.current) setError(t('secondFactorStepUp.smsSendFailed'));
    } finally {
      if (live.current) setBusy(false);
    }
  };

  // After the user set up a factor (in another tab), resubmit as first sent.
  const retry = async () => {
    const active = current.current;
    if (!active || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      // Setting up a factor ends this tab's session tokens: refresh first so
      // the resubmit carries a current token.
      await restoreAccessTokenFromCookie();
      await resubmit(active, undefined);
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const chooseMethod = (method: Method) => {
    const active = current.current;
    if (!active || busy || active.submitting) return;
    setCode('');
    setSmsSent(false);
    setChoosing(false);
    setError(undefined);
    show({ ...active, mode: method });
  };

  const cancel = () => {
    const active = current.current;
    if (!active || active.submitting) return;
    show(null);
    setError(undefined);
    active.resolve({ confirmed: false });
  };

  const close = useCallback(() => {
    closeGeneration.current += 1;
    const active = current.current;
    if (!active) return;
    current.current = null;
    setPending(null);
    setCode('');
    setSmsSent(false);
    setChoosing(false);
    setError(undefined);
    if (!active.submitting) active.resolve({ confirmed: false });
  }, []);

  if (!pending) return { run, prompt: null, pending: false, cancel: close };

  const { details, mode, methods } = pending;
  const otherMethods = methods.filter((method) => method !== mode);
  const needsCode = mode === 'code' || (mode === 'sms' && smsSent);
  const prompt = (
    <div
      ref={reveal}
      tabIndex={-1}
      data-testid="second-factor-stepup"
      role="group"
      aria-labelledby="second-factor-stepup-heading"
      className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 focus:outline-none"
    >
      <p id="second-factor-stepup-heading" className="text-sm font-medium">{t('secondFactorStepUp.heading')}</p>
      <p className="text-sm text-foreground/70 dark:text-muted-foreground">
        {details.operation === 'recovery_key_reveal'
          ? t('secondFactorStepUp.introRecoveryKeyReveal')
          : t('secondFactorStepUp.introRecoveryCredentialMint')}
      </p>
      {mode === 'enroll' || mode === 'none' ? (
        <>
          <p className="text-xs text-foreground/70 dark:text-muted-foreground">
            {mode === 'enroll' ? t('secondFactorStepUp.enrollIntro') : t('secondFactorStepUp.noUsableFactor')}
          </p>
          <a
            data-testid="second-factor-stepup-enroll"
            href={ENROLL_HREF}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-block text-sm font-medium underline underline-offset-4"
          >
            {t('secondFactorStepUp.enrollLink')}
          </a>
        </>
      ) : (
        <p className="text-xs text-foreground/70 dark:text-muted-foreground">{t('secondFactorStepUp.ssoNote')}</p>
      )}
      {mode === 'passkey' && <p className="text-xs text-foreground/70 dark:text-muted-foreground">{t('secondFactorStepUp.passkey')}</p>}
      {mode === 'sms' && !smsSent && (
        <button
          type="button"
          data-testid="second-factor-stepup-send-sms"
          className="rounded border px-3 py-2 text-sm disabled:opacity-50"
          disabled={busy}
          onClick={() => void sendSms()}
        >
          {t('secondFactorStepUp.sendSms')}
        </button>
      )}
      {mode === 'sms' && smsSent && <p role="status" className="text-xs text-foreground/70 dark:text-muted-foreground">{t('secondFactorStepUp.smsSent')}</p>}
      {needsCode && (
        <label className="block text-sm">{mode === 'sms' ? t('secondFactorStepUp.smsCode') : t('secondFactorStepUp.code')}
          <input
            ref={codeField}
            data-testid="second-factor-stepup-code"
            className="mt-1 h-10 w-full rounded border bg-background px-3"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, ''))}
            onKeyDown={submitOnEnter(code.length === 6 && (mode !== 'sms' || smsSent), () => void confirm())}
            // Not `disabled`, which would drop the focus.
            readOnly={busy}
          />
        </label>
      )}
      {otherMethods.length > 0 && (mode === 'passkey' || mode === 'code' || mode === 'sms') && (
        choosing ? (
          <div className="flex flex-col items-start gap-1">
            {otherMethods.map((method) => (
              <button
                key={method}
                type="button"
                data-testid={`second-factor-stepup-method-${method}`}
                className="text-sm text-primary-ink underline underline-offset-4 disabled:opacity-50"
                disabled={busy}
                onClick={() => chooseMethod(method)}
              >
                {method === 'passkey'
                  ? t('secondFactorStepUp.methodPasskey')
                  : method === 'code'
                    ? t('secondFactorStepUp.methodCode')
                    : t('secondFactorStepUp.methodSms')}
              </button>
            ))}
          </div>
        ) : (
          <button
            type="button"
            data-testid="second-factor-stepup-other-methods"
            className="text-sm text-primary-ink underline underline-offset-4 disabled:opacity-50"
            disabled={busy}
            onClick={() => setChoosing(true)}
          >
            {t('secondFactorStepUp.useAnotherMethod')}
          </button>
        )
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex gap-2">
        {mode === 'enroll' || mode === 'none' ? (
          <button
            type="button"
            data-testid="second-factor-stepup-retry"
            className="rounded bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
            disabled={busy}
            onClick={() => void retry()}
          >
            {t('common:actions.retry')}
          </button>
        ) : (
          <button
            type="button"
            data-testid="second-factor-stepup-confirm"
            className="rounded bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
            disabled={busy || (mode === 'sms' && !smsSent) || (needsCode && code.length !== 6)}
            onClick={() => void confirm()}
          >
            {t('common:actions.confirm')}
          </button>
        )}
        <button
          type="button"
          data-testid="second-factor-stepup-cancel"
          className="rounded border px-3 py-2 text-sm"
          disabled={busy}
          onClick={cancel}
        >
          {t('common:actions.cancel')}
        </button>
      </div>
    </div>
  );
  return { run, prompt, pending: true, cancel: close };
}
