import type { FormEvent } from 'react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MfaMethod } from '../../stores/auth';
import CodeBoxes, { CODE_LENGTH, emptyCode, type CodeBoxesHandle } from './CodeBoxes';
import { FormError } from './FormMessage';

type MFAVerifyFormProps = {
  onSubmit?: (code: string) => void | Promise<void>;
  onPasskeyVerify?: () => void | Promise<void>;
  errorMessage?: string;
  submitLabel?: string;
  loading?: boolean;
  mfaMethod?: MfaMethod;
  methods?: MfaMethod[];
  onMethodChange?: (method: MfaMethod) => void;
  /**
   * #2153: true when the account has a passkey registered as an ALTERNATE
   * second factor while the primary method is totp/sms. Surfaces a "use a
   * passkey instead" affordance without changing the primary prompt.
   */
  passkeyAvailable?: boolean;
  phoneLast4?: string;
  onSendSmsCode?: () => Promise<boolean | void>;
  smsSending?: boolean;
  smsSent?: boolean;
};

export default function MFAVerifyForm({
  onSubmit,
  onPasskeyVerify,
  errorMessage,
  submitLabel,
  loading,
  mfaMethod = 'totp',
  methods = [mfaMethod],
  onMethodChange,
  passkeyAvailable = false,
  phoneLast4,
  onSendSmsCode,
  smsSending,
  smsSent
}: MFAVerifyFormProps) {
  const { t } = useTranslation('auth');
  const [digits, setDigits] = useState(emptyCode);
  const [recoveryCode, setRecoveryCode] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);
  /** Counts the answers to a code, so that two refusals in a row are two. */
  const [answers, setAnswers] = useState(0);
  const boxesRef = useRef<CodeBoxesHandle>(null);
  const selectRef = useRef<HTMLSelectElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const smsAutoSent = useRef(false);
  /** Text message is the way this account signs in, and not one that the person picked here. */
  const startedWithSms = useRef(mfaMethod === 'sms');
  const helpId = useId();
  const errorId = useId();

  const isLoading = useMemo(() => loading ?? isSubmitting, [loading, isSubmitting]);
  const code = digits.join('');
  const isSms = mfaMethod === 'sms';
  const isPasskey = mfaMethod === 'passkey';
  const isRecovery = mfaMethod === 'recovery';
  // #2153: offer the passkey as an alternate factor when the primary method is
  // the code-based totp/sms flow but the account also has a passkey.
  const showBoxes = !isPasskey && !isRecovery && (!isSms || Boolean(smsSent));
  const showPasskeyAlternate = !isPasskey && passkeyAvailable && Boolean(onPasskeyVerify);

  // Resend cooldown timer
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setTimeout(() => setResendCooldown(resendCooldown - 1), 1000);
    return () => clearTimeout(timer);
  }, [resendCooldown]);

  // Only for the way the form starts with. A list is looked through with the
  // arrow keys, and passing "Text message" there must not send one: then the
  // button "Send code" does.
  useEffect(() => {
    if (!isSms) {
      smsAutoSent.current = false;
      startedWithSms.current = false;
      return;
    }
    if (!startedWithSms.current) return;
    if (smsSent || smsSending || smsAutoSent.current || !onSendSmsCode) return;
    smsAutoSent.current = true;
    void onSendSmsCode().then((sent) => {
      if (sent !== false) setResendCooldown(60);
      else smsAutoSent.current = false;
    });
  }, [isSms, onSendSmsCode, smsSending, smsSent]);

  // Into the first box when the boxes come, unless the person is somewhere: in
  // the list of methods, or gone on while the message was being sent.
  useEffect(() => {
    const active = document.activeElement;
    const free = !active || active === document.body || active === headingRef.current;
    if (showBoxes && free) boxesRef.current?.focusFirst();
  }, [showBoxes]);

  // This form takes the place of the one before it, and the focus with it. A
  // step without boxes is read from its heading. Never on a button: the key
  // that sent the password would press it.
  useEffect(() => {
    if (!document.activeElement || document.activeElement === document.body) headingRef.current?.focus();
  }, []);

  // After a wrong code the boxes are empty and the next one starts in the first.
  // Only the answer does that, not a text that comes later.
  useEffect(() => {
    if (answers === 0 || !errorMessage) return;
    boxesRef.current?.focusFirst();
    setDigits(emptyCode());
  }, [answers]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const submittedCode = isRecovery ? recoveryCode.trim() : code;
    if (isLoading || (isRecovery ? submittedCode.length === 0 : submittedCode.length !== CODE_LENGTH)) {
      return;
    }
    try {
      setIsSubmitting(true);
      await onSubmit?.(submittedCode);
    } finally {
      setIsSubmitting(false);
      setAnswers((n) => n + 1);
    }
  };

  const handleSendSms = async () => {
    if (smsSending) return;
    const pressed = document.activeElement;
    const before = digits;
    const sent = await onSendSmsCode?.();
    if (sent === false) return;
    setResendCooldown(60);
    // The code before this one is worth nothing now. What was typed in the
    // meantime is the new one.
    setDigits((now) => (now === before ? emptyCode() : now));
    // The code goes into the boxes, and the button for another one waits now.
    // Not when the person went on in the meantime.
    if (document.activeElement === pressed) boxesRef.current?.focusFirst();
  };

  const handlePasskeyVerify = async () => {
    if (isLoading) return;
    try {
      setIsSubmitting(true);
      await onPasskeyVerify?.();
    } finally {
      setIsSubmitting(false);
    }
  };

  const methodSelector = methods.length > 1 ? (
    <label className="block space-y-2 text-sm font-medium">
      <span>{t('mfaVerify.method.label', { defaultValue: 'Verification method' })}</span>
      <select
        ref={selectRef}
        data-testid="mfa-method-select"
        value={mfaMethod}
        onChange={(event) => onMethodChange?.(event.target.value as MfaMethod)}
        disabled={isLoading}
        className="h-11 w-full rounded-md border bg-background px-3"
      >
        {methods.map((method) => (
          <option key={method} value={method}>
            {{ totp: 'Authenticator app', sms: 'Text message', passkey: 'Passkey', recovery: 'Recovery code' }[method]}
          </option>
        ))}
      </select>
    </label>
  ) : null;

  if (isPasskey) {
    return (
      <div className="space-y-6">
        {methodSelector}
        <div className="space-y-2">
          <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold focus:outline-hidden">{t('mfaVerify.passkey.title', { defaultValue: 'Use your passkey' })}</h2>
          <p className="text-sm text-muted-foreground">
            {t('mfaVerify.passkey.description', { defaultValue: 'Continue with the passkey registered to your account.' })}
          </p>
        </div>

        <FormError>{errorMessage}</FormError>

        <button
          type="button"
          data-testid="mfa-passkey-submit"
          onClick={handlePasskeyVerify}
          aria-disabled={isLoading || undefined}
          className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
        >
          {isLoading ? t('common.verifying', { defaultValue: 'Verifying...' }) : submitLabel ?? t('mfaVerify.submit', { defaultValue: 'Verify' })}
        </button>
      </div>
    );
  }

  // The list stands outside the form, at the same place as above: it must not
  // be drawn anew under the person who looks through it.
  return (
    <div className="space-y-6">
      {methodSelector}
      <form
        onSubmit={handleSubmit}
        className="space-y-6"
      >
        <div className="space-y-2">
          <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold focus:outline-hidden">{t('mfaVerify.code.title', { defaultValue: 'Enter your verification code' })}</h2>
          <p id={helpId} className="text-sm text-muted-foreground">
            {isRecovery
              ? t('mfaVerify.recovery.description', { defaultValue: 'Enter one of your recovery codes.' })
              : isSms
              ? smsSent
                ? t('mfaVerify.sms.sentDescription', {
                    defaultValue: `Enter the 6-digit code sent to your phone ending in ${phoneLast4 || '****'}.`,
                    phoneLast4: phoneLast4 || '****',
                  })
                : t('mfaVerify.sms.readyDescription', {
                    defaultValue: `We'll send a code to your phone ending in ${phoneLast4 || '****'}.`,
                    phoneLast4: phoneLast4 || '****',
                  })
              : t('mfaVerify.totp.description', {
                  defaultValue: 'Use your authenticator app to get the 6-digit code.',
                })}
          </p>
        </div>

        {isSms && !smsSent && (
          <button
            type="button"
            onClick={handleSendSms}
            aria-disabled={smsSending || undefined}
            className="flex h-11 w-full items-center justify-center rounded-md border bg-muted text-sm font-medium transition hover:bg-muted/80 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            {smsSending ? t('mfaVerify.sms.sending', { defaultValue: 'Sending...' }) : t('mfaVerify.sms.sendCode', { defaultValue: 'Send code' })}
          </button>
        )}

        {isRecovery && (
          <div className="space-y-2">
            <label htmlFor="mfa-recovery-code" className="text-sm font-medium">
              {t('mfaVerify.recovery.label', { defaultValue: 'Recovery code' })}
            </label>
            <input
              id="mfa-recovery-code"
              data-testid="mfa-recovery-code"
              type="text"
              autoComplete="one-time-code"
              value={recoveryCode}
              onChange={(event) => setRecoveryCode(event.target.value)}
              readOnly={isLoading}
              aria-describedby={`${helpId} ${errorId}`}
              className="h-11 w-full rounded-md border bg-background px-3 font-mono uppercase"
            />
          </div>
        )}

        {showBoxes && (
          <>
            <div className="space-y-2">
              <CodeBoxes
                ref={boxesRef}
                label={t('fields.verificationCode', { defaultValue: 'Verification code' })}
                digits={digits}
                onChange={setDigits}
                busy={isLoading}
                describedBy={`${helpId} ${errorId}`}
                testIdPrefix="mfa-digit"
              />
              <p className="text-xs text-muted-foreground">
                {isSms
                  ? t('mfaVerify.sms.recoveryHelp', {
                      defaultValue: 'If you lose access to your phone, use a recovery code.',
                    })
                  : t('mfaVerify.totp.recoveryHelp', {
                      defaultValue: 'If you lose access to your device, use a recovery code.',
                    })}
              </p>
            </div>

            {isSms && (
              <button
                type="button"
                onClick={() => { if (resendCooldown === 0) void handleSendSms(); }}
                aria-disabled={smsSending || resendCooldown > 0 || undefined}
                className="text-sm text-muted-foreground underline hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
              >
                {resendCooldown > 0
                  ? t('mfaVerify.sms.resendCooldown', {
                      defaultValue: `Resend code (${resendCooldown}s)`,
                      seconds: resendCooldown,
                    })
                  : smsSending
                    ? t('mfaVerify.sms.sending', { defaultValue: 'Sending...' })
                    : t('mfaVerify.sms.resendCode', { defaultValue: 'Resend code' })}
              </button>
            )}
          </>
        )}

        <FormError id={errorId}>{errorMessage}</FormError>

        {(isRecovery || !isSms || smsSent) && (
          <button
            type="submit"
            data-testid="mfa-submit"
            disabled={isRecovery ? recoveryCode.trim().length === 0 : code.length !== CODE_LENGTH}
            aria-disabled={isLoading || undefined}
            className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            {isLoading ? t('common.verifying', { defaultValue: 'Verifying...' }) : submitLabel ?? t('mfaVerify.submit', { defaultValue: 'Verify' })}
          </button>
        )}

        {showPasskeyAlternate && (
          <div className="space-y-3">
            <div className="flex items-center gap-3">
              <span className="h-px flex-1 bg-border" />
              <span className="text-xs uppercase tracking-wide text-muted-foreground">{t('common.or', { defaultValue: 'or' })}</span>
              <span className="h-px flex-1 bg-border" />
            </div>
            <button
              type="button"
              data-testid="mfa-passkey-alternate"
              onClick={handlePasskeyVerify}
              aria-disabled={isLoading || undefined}
              className="flex h-11 w-full items-center justify-center rounded-md border text-sm font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {t('mfaVerify.passkey.useInstead', { defaultValue: 'Use a passkey instead' })}
            </button>
          </div>
        )}
      </form>
    </div>
  );
}
