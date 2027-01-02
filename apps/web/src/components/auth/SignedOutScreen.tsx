import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import type { UnconfirmedSignOut } from '../../stores/auth';
import { useMaskFocusAndInertPage } from './useMaskFocusAndInertPage';
// Islands hydrate on their own: see AuthOverlay.
import '../../lib/i18n';

/** While a sign-out from a waiting mask runs: no action yet, so the screen itself has the focus. */
export function SigningOutScreen() {
  const { t } = useTranslation('auth');
  const ref = useRef<HTMLDivElement>(null);
  useMaskFocusAndInertPage(ref, ref);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="status"
      data-testid="mask-signout-pending"
      className="fixed inset-0 z-50 flex items-center justify-center bg-background outline-none"
    >
      <Loader2 className="h-8 w-8 animate-spin text-primary" aria-hidden="true" />
      <span className="sr-only">{t('common.signingOut')}</span>
    </div>
  );
}

interface SignedOutScreenProps {
  /** Which part of the sign-out the server did not confirm. */
  unconfirmed: UnconfirmedSignOut;
  testId: string;
  retryTestId: string;
  onRetry: () => void;
  continueTestId?: string;
  onContinue?: () => void;
}

/**
 * Signed out in this browser, not confirmed on the server. The header menu and
 * the waiting masks show the same screen (#13522).
 */
export function SignedOutScreen({ unconfirmed, testId, retryTestId, onRetry, continueTestId, onContinue }: SignedOutScreenProps) {
  const { t } = useTranslation('auth');
  const screenRef = useRef<HTMLElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  useMaskFocusAndInertPage(screenRef, retryRef);
  const titleId = `${testId}-title`;
  const textId = `${testId}-text`;
  return (
    <section
      ref={screenRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={textId}
      data-testid={testId}
      className="fixed inset-0 z-[100] flex items-center justify-center bg-background px-4"
    >
      <div className="w-full max-w-md rounded-lg border bg-card p-6 text-center shadow-lg">
        <h1 id={titleId} className="text-lg font-semibold">{t('common.signedOutHere')}</h1>
        <p id={textId} className="mt-2 text-sm text-muted-foreground">
          {unconfirmed === 'cloudflare' ? t('common.signedOutCloudflareUnconfirmed') : t('common.signedOutServerUnconfirmed')}
        </p>
        <div className="mt-4 flex items-center justify-center gap-4">
          <button
            type="button"
            ref={retryRef}
            data-testid={retryTestId}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground"
            onClick={onRetry}
          >
            {t('common.retryServerSignOut')}
          </button>
          {onContinue && (
            <button
              type="button"
              data-testid={continueTestId}
              className="text-sm text-muted-foreground underline underline-offset-4"
              onClick={onContinue}
            >
              {t('common.goToSignIn')}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
