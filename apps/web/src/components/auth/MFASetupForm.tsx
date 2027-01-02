import type { FormEvent } from 'react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import CodeBoxes, { CODE_LENGTH, emptyCode, type CodeBoxesHandle } from './CodeBoxes';
import { FormError } from './FormMessage';

type MFASetupFormProps = {
  qrCodeDataUrl?: string;
  /**
   * #5319: the base32 TOTP secret returned alongside the QR image. Forced MFA
   * enrollment is mandatory, so a QR-only screen locks out anyone enrolling on
   * this same device or using a screen reader.
   */
  totpSecret?: string;
  onSubmit?: (code: string) => void | Promise<void>;
  errorMessage?: string;
  submitLabel?: string;
  loading?: boolean;
};

export default function MFASetupForm({
  qrCodeDataUrl,
  totpSecret,
  onSubmit,
  errorMessage,
  submitLabel,
  loading
}: MFASetupFormProps) {
  const { t } = useTranslation('auth');
  const [digits, setDigits] = useState(emptyCode);
  const [isSubmitting, setIsSubmitting] = useState(false);
  /** Counts the answers, so that two refusals in a row are two. */
  const [answers, setAnswers] = useState(0);
  const [secretCopyState, setSecretCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const boxesRef = useRef<CodeBoxesHandle>(null);
  const helpId = useId();
  const errorId = useId();

  const isLoading = useMemo(() => loading ?? isSubmitting, [loading, isSubmitting]);
  // Authenticator apps take the key unspaced; humans read it in groups of four.
  const normalizedSecret = totpSecret?.replace(/\s+/g, '').toUpperCase() || undefined;
  const groupedSecret = normalizedSecret
    ? (normalizedSecret.match(/.{1,4}/g) ?? []).join(' ')
    : undefined;

  // A denied clipboard (insecure context, permissions policy, missing gesture)
  // must say so — this is the only place the key is ever shown.
  const handleCopySecret = async () => {
    if (!normalizedSecret) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(normalizedSecret);
      setSecretCopyState('copied');
      window.setTimeout(() => setSecretCopyState(state => (state === 'copied' ? 'idle' : state)), 2000);
    } catch {
      setSecretCopyState('failed');
    }
  };
  const code = digits.join('');

  // After a wrong code the boxes are empty and the next one starts in the first.
  // Only the answer does that, not a text that comes later.
  useEffect(() => {
    if (answers === 0 || !errorMessage) return;
    boxesRef.current?.focusFirst();
    setDigits(emptyCode());
  }, [answers]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isLoading || code.length !== CODE_LENGTH) {
      return;
    }
    try {
      setIsSubmitting(true);
      await onSubmit?.(code);
    } finally {
      setIsSubmitting(false);
      setAnswers((n) => n + 1);
    }
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="space-y-6 rounded-lg border bg-card p-6 shadow-xs"
    >
      <div className="space-y-3">
        <h2 className="text-lg font-semibold">{t('mfaSetup.title', { defaultValue: 'Set up multi-factor authentication' })}</h2>
        <p className="text-sm text-muted-foreground">
          {t('mfaSetup.description', {
            defaultValue: 'Scan this QR code with your authenticator app, then enter the 6-digit code.',
          })}
        </p>
        <div className="flex items-center justify-center rounded-md border bg-muted p-4">
          {qrCodeDataUrl ? (
            <img
              src={qrCodeDataUrl}
              alt={t('mfaSetup.qrAlt', { defaultValue: 'Authenticator QR code' })}
              className="h-48 w-48"
            />
          ) : (
            <div className="flex h-48 w-48 items-center justify-center text-sm text-muted-foreground">
              {t('mfaSetup.qrUnavailable', { defaultValue: 'QR code unavailable' })}
            </div>
          )}
        </div>
        {groupedSecret && (
          <div className="space-y-2 rounded-md border bg-muted/30 p-4">
            <p className="text-sm font-medium">
              {t('mfaSetup.manualKeyPrompt', { defaultValue: "Can't scan the code?" })}
            </p>
            <p className="text-sm text-muted-foreground">
              {t('mfaSetup.manualKeyHelp', {
                defaultValue: 'Enter this setup key in your authenticator app instead.',
              })}
            </p>
            <div className="flex flex-wrap items-center gap-3">
              {/* sr-only SIBLING, not an aria-label: an accessible name would
                  replace the key's text for a screen reader. */}
              <span>
                <span className="sr-only">
                  {t('mfaSetup.manualKeyLabel', { defaultValue: 'Setup key' })}
                </span>
                <code
                  data-testid="mfa-totp-secret"
                  className="rounded-sm bg-background px-2 py-1 font-mono text-sm tracking-wider break-all select-all"
                >
                  {groupedSecret}
                </code>
              </span>
              <button
                type="button"
                data-testid="mfa-copy-totp-secret"
                onClick={handleCopySecret}
                className="inline-flex h-9 items-center justify-center rounded-md border px-3 text-sm font-medium text-muted-foreground transition hover:text-foreground"
              >
                {secretCopyState === 'copied'
                  ? t('mfaSetup.manualKeyCopied', { defaultValue: 'Copied' })
                  : t('mfaSetup.manualKeyCopy', { defaultValue: 'Copy setup key' })}
              </button>
            </div>
            {secretCopyState === 'failed' && (
              <p
                data-testid="mfa-copy-totp-secret-error"
                role="alert"
                className="text-sm text-destructive"
              >
                {t('mfaSetup.manualKeyCopyFailed', {
                  defaultValue: "Couldn't copy the setup key. Select it and copy it manually.",
                })}
              </p>
            )}
          </div>
        )}
      </div>

      <div className="space-y-2">
        <CodeBoxes
          ref={boxesRef}
          label={t('fields.verificationCode', { defaultValue: 'Verification code' })}
          digits={digits}
          onChange={setDigits}
          busy={isLoading}
          describedBy={`${helpId} ${errorId}`}
          autoFocus
        />
        <p id={helpId} className="text-xs text-muted-foreground">
          {t('mfaSetup.codeHelp', { defaultValue: 'Enter the 6-digit code generated by your authenticator app.' })}
        </p>
      </div>

      <FormError id={errorId}>{errorMessage}</FormError>

      <button
        type="submit"
        disabled={code.length !== CODE_LENGTH}
        aria-disabled={isLoading || undefined}
        className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
      >
        {isLoading ? t('common.verifying', { defaultValue: 'Verifying...' }) : submitLabel ?? t('mfaSetup.submit', { defaultValue: 'Verify and enable' })}
      </button>
    </form>
  );
}
