import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import MFASetupForm from './MFASetupForm';
import {
  AuthSessionExpiredError,
  AuthRefreshUnavailableError,
  AuthThrottledError,
  apiEnableSmsMfa,
  apiEnableTotpMfa,
  apiEnrollPasskey,
  apiGetMfaEnrollmentOptions,
  fetchWithAuth,
  restoreAccessTokenFromCookie,
  type MfaEnrollmentCompletion,
  type MfaEnrollmentOptions,
  type MfaEnrollmentProof,
  type MfaPrimaryMethod,
  useAuthStore,
} from '../../stores/auth';
import { extractApiError } from '../../lib/apiError';
import { navigateTo } from '../../lib/navigation';
import { ActionError, runAction } from '../../lib/runAction';
import { signOutOfServer } from '../../lib/signOut';
import { clearSsoReauthGrant, readSsoReauthGrant, stashSsoReauthGrant } from '../../lib/ssoReauthGrant';
import { takeSsoReauthIntent } from '../../lib/ssoReauthIntent';
import { ssoReauthErrorKey, takeSsoReauthErrorFromQuery, takeSsoReauthGrantFromHash } from '../../lib/ssoReauthReturn';
// Initializes the shared i18next singleton. This page's layout has no Sidebar
// (which is what pulls i18n in elsewhere), so without this every t() call here
// renders its raw key.
import '../../lib/i18n';

type Step = 'password' | 'enroll' | 'done';
type EnrollmentMethod = 'totp' | 'sms' | 'passkey';

/** The server no longer accepts this identity provider proof: verify again. */
const DEAD_PROOF_CODES: readonly unknown[] = ['enrollment_grant_expired', 'enrollment_proof_required'];

/**
 * An account without a password proves itself at its identity provider and
 * cannot use text messages (that enrollment takes the password). Only the
 * server's explicit `false` selects this road; an API that does not say keeps
 * the password prompt.
 */
const isPasswordless = (options: MfaEnrollmentOptions) => options.hasPassword === false;

function firstUsableMethod(options: MfaEnrollmentOptions): EnrollmentMethod | undefined {
  const { totp, sms, passkey } = options.allowedMethods;
  if (totp) return 'totp';
  if (sms && options.phoneConfigured && !isPasswordless(options)) return 'sms';
  return passkey ? 'passkey' : undefined;
}

export default function ForcedMfaSetupPage() {
  const { t } = useTranslation('auth');
  const [step, setStep] = useState<Step>('password');
  const [currentPassword, setCurrentPassword] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [info, setInfo] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [qrCodeDataUrl, setQrCodeDataUrl] = useState<string | undefined>();
  // #5319: forced enrollment is mandatory — a QR image alone is unusable
  // without a second device or with a screen reader.
  const [totpSecret, setTotpSecret] = useState<string | undefined>();
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | undefined>();
  const [forced, setForced] = useState(false);
  const [options, setOptions] = useState<MfaEnrollmentOptions>();
  const [optionsError, setOptionsError] = useState<string>();
  const [selectedMethod, setSelectedMethod] = useState<EnrollmentMethod>();
  // The identity provider road. This page's layout mounts no toast container,
  // so its messages are drawn inline, from an i18n key.
  const [ssoGrantId, setSsoGrantId] = useState<string>();
  const [noticeKey, setNoticeKey] = useState<string>();
  const [leavingForProvider, setLeavingForProvider] = useState(false);
  const [signOutPhase, setSignOutPhase] = useState<'idle' | 'pending' | 'unconfirmed'>('idle');

  const commitMfaEnrollmentIfCurrent = useAuthStore((state) => state.commitMfaEnrollmentIfCurrent);
  const mountedRef = useRef(true);

  useEffect(() => () => { mountedRef.current = false; }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    setForced(params.get('forced') === '1');
  }, []);

  useEffect(() => {
    let current = true;
    // Taken out of the address before anything can fail, so a reload never
    // replays a spent proof or an old message.
    const returnedGrant = takeSsoReauthGrantFromHash();
    const returnedError = takeSsoReauthErrorFromQuery();
    const viewerId = useAuthStore.getState().user?.id;
    if (returnedGrant) stashSsoReauthGrant(returnedGrant, 'mfa_enrollment', viewerId);
    void apiGetMfaEnrollmentOptions().then((result) => {
      if (!current) return;
      if (!result.success) {
        setOptionsError(result.error);
        return;
      }
      setOptions(result.options);
      setSelectedMethod(firstUsableMethod(result.options));
      const restored = readSsoReauthGrant(viewerId);
      const ownRestored = restored?.intent === 'mfa_enrollment' ? restored.grantId : undefined;
      if (isPasswordless(result.options)) {
        setSsoGrantId(returnedGrant ?? ownRestored);
        if (returnedError) setNoticeKey(ssoReauthErrorKey(returnedError));
        return;
      }
      // An account with a password never uses the grant.
      if (ownRestored) clearSsoReauthGrant();
      if (returnedError === 'password_set') setNoticeKey(ssoReauthErrorKey(returnedError));
    });
    return () => { current = false; };
  }, []);

  // Back from an identity provider that did not answer can restore this page
  // from the browser's cache exactly as it was left: waiting.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setLeavingForProvider(false);
      setSignOutPhase((phase) => (phase === 'pending' ? 'idle' : phase));
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  /** Forgets a proof the server refused and offers a new verification. */
  const dropDeadProof = (code: unknown): boolean => {
    if (!ssoGrantId || !DEAD_PROOF_CODES.includes(code)) return false;
    clearSsoReauthGrant();
    setSsoGrantId(undefined);
    setNoticeKey('settings:profilePage.ssoReauthProofExpired');
    setStep('password');
    return true;
  };

  /** The text for a request that got no answer, or undefined when a redirect to /login is under way. */
  const requestErrorText = (err: unknown): string | undefined => {
    // Session died and fetchWithAuth is already redirecting to /login — don't
    // flash a misleading "Network error" over the navigation.
    if (err instanceof AuthSessionExpiredError) return undefined;
    // A rate-limited /auth/refresh is not a network error and not an expiry —
    // the session is fine and the user just has to wait. Saying "Network
    // error" on a security-sensitive enrollment page sends people to support
    // for something that resolves itself (#3696).
    if (err instanceof AuthThrottledError) {
      return t('common.refreshThrottledError', {
        defaultValue: 'Too many requests — you are still signed in. Please wait a moment and try again.'
      });
    }
    // No verdict from the refresh (#13507): the session stays; the server
    // just could not be reached. Same reasoning as the throttled case.
    if (err instanceof AuthRefreshUnavailableError) {
      return t('common.refreshUnavailableError', {
        defaultValue: "Couldn't reach the server — you are still signed in. Please wait a moment and try again."
      });
    }
    return t('common.networkError', { defaultValue: 'Network error' });
  };

  // Always a click, never automatic: a provider that keeps refusing must not
  // become a redirect loop.
  const handleVerifyAtProvider = async () => {
    setLeavingForProvider(true);
    setNoticeKey(undefined);
    setError(undefined);
    let requestError: unknown;
    try {
      const { authUrl } = await runAction<{ authUrl?: string }>({
        request: () => fetchWithAuth('/sso/reauth/start', {
          method: 'POST',
          body: JSON.stringify({ returnTo: 'mfa_enrollment' }),
        }).catch((err) => { requestError = err; throw err; }),
        errorFallback: t('forcedMfa.sso.startFailed'),
        suppressErrorToast: () => true,
      });
      if (authUrl) {
        // Whatever an earlier trip left behind must not meet this one's return.
        takeSsoReauthIntent();
        clearSsoReauthGrant();
        window.location.assign(authUrl);
        return;
      }
      setNoticeKey('forcedMfa.sso.startFailed');
    } catch (err) {
      const status = err instanceof ActionError ? err.status : 0;
      if (status === 0 && requestError) setError(requestErrorText(requestError));
      else if (status === 429) setNoticeKey('forcedMfa.sso.startThrottled');
      else if (status === 400 || status === 404) setNoticeKey('forcedMfa.sso.startUnavailable');
      else if (status !== 401) setNoticeKey('forcedMfa.sso.startFailed');
    }
    setLeavingForProvider(false);
  };

  const handleSignOut = async () => {
    setSignOutPhase('pending');
    const result = await signOutOfServer({ readConfigFirst: true }).catch(() => ({ kind: 'partial' as const }));
    if (result.kind === 'complete') void navigateTo('/login', { replace: true });
    else if (result.kind === 'partial' && mountedRef.current) setSignOutPhase('unconfirmed');
  };

  const finishEnrollment = (result: MfaEnrollmentCompletion, generation: number, method: MfaPrimaryMethod) => {
    if (!mountedRef.current) return false;
    if (!result.success) {
      if (!dropDeadProof(result.code)) setError(result.error);
      return false;
    }
    clearSsoReauthGrant();
    // The refresh/CSRF cookies were installed by the terminal API response;
    // adopt only its replacement access metadata before leaving the gate.
    if (!commitMfaEnrollmentIfCurrent(generation, method, result.tokens)) return false;
    setRecoveryCodes(result.recoveryCodes);
    setStep('done');
    setInfo(t('forcedMfa.done.saveCodes', { defaultValue: 'MFA is enabled. Save your recovery codes before continuing.' }));
    return true;
  };

  // NOTE: AuthLayout mounts no AuthOverlay, so the refresh-throttle mask that
  // covers the dashboard (#3696) does NOT appear here. This page therefore has
  // to recognise AuthThrottledError and AuthRefreshUnavailableError itself —
  // see requestErrorText.
  //
  // This page renders under AuthLayout, not the dashboard shell, and it
  // is always reached via a full-page navigation, so the in-memory access token
  // is gone on mount. Proactively trade the refresh cookie for a fresh access
  // token now so the Bearer is in place before the user
  // submits their password (rather than discovering a dead session only at
  // submit time). If recovery fails, fetchWithAuth/AuthSessionExpiredError will
  // bounce the user to /login on their first action.
  useEffect(() => {
    const { isAuthenticated, tokens } = useAuthStore.getState();
    if (isAuthenticated && !tokens?.accessToken) {
      void restoreAccessTokenFromCookie();
    }
  }, []);

  // Step 1: re-prompt for the current password and start TOTP enrollment.
  const handleStart = async (event: React.FormEvent) => {
    event.preventDefault();
    const proof: MfaEnrollmentProof = ssoGrantId ? { ssoReauthGrantId: ssoGrantId } : currentPassword;
    if (!proof || !selectedMethod) return;
    setLoading(true);
    setNoticeKey(undefined);
    setError(undefined);
    try {
      if (selectedMethod === 'sms') {
        const generation = useAuthStore.getState().sessionGeneration;
        finishEnrollment(await apiEnableSmsMfa(currentPassword), generation, 'sms');
        return;
      }
      if (selectedMethod === 'passkey') {
        const generation = useAuthStore.getState().sessionGeneration;
        finishEnrollment(await apiEnrollPasskey(proof), generation, 'passkey');
        return;
      }
      const response = await fetchWithAuth('/auth/mfa/setup', {
        method: 'POST',
        body: JSON.stringify(typeof proof === 'string' ? { currentPassword: proof } : proof)
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (dropDeadProof(data.code ?? data.error)) return;
        setError(extractApiError(data, t('forcedMfa.errors.startFailed', { defaultValue: 'Could not start MFA setup' })));
        return;
      }
      setQrCodeDataUrl(data.qrCodeDataUrl);
      setTotpSecret(typeof data.secret === 'string' ? data.secret : undefined);
      setStep('enroll');
    } catch (err) {
      setError(requestErrorText(err));
    } finally {
      setLoading(false);
    }
  };

  // Step 2: verify the 6-digit code to actually enable MFA.
  const handleEnable = async (code: string) => {
    setLoading(true);
    setError(undefined);
    try {
      const generation = useAuthStore.getState().sessionGeneration;
      finishEnrollment(await apiEnableTotpMfa(code, ssoGrantId ? { ssoReauthGrantId: ssoGrantId } : currentPassword), generation, 'totp');
    } catch (err) {
      setError(requestErrorText(err));
    } finally {
      setLoading(false);
    }
  };

  if (optionsError) {
    return (
      <div data-testid="mfa-options-error" className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
        {optionsError}. {t('forcedMfa.contactAdmin', { defaultValue: 'Contact your administrator for help.' })}
      </div>
    );
  }
  if (!options) {
    return <div data-testid="mfa-options-loading" className="text-sm text-muted-foreground">Loading MFA options…</div>;
  }
  const passwordless = isPasswordless(options);
  // The provider's return address carries no `forced` marker; the server's
  // answer says the same.
  const showForcedBanner = forced || (passwordless && options.mfaEnrollmentRequired === true);
  const notice = noticeKey ? t(/* i18n-dynamic */ noticeKey) : error;
  const signOutButton = (
    <button
      type="button"
      data-testid="forced-mfa-sign-out"
      onClick={() => { void handleSignOut(); }}
      disabled={signOutPhase === 'pending' || leavingForProvider || loading}
      className="flex h-11 w-full items-center justify-center rounded-md border text-sm font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
    >
      {t('common.signOut')}
    </button>
  );

  if (signOutPhase === 'unconfirmed') {
    return (
      <div className="space-y-4">
        <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {t('forcedMfa.signOutUnconfirmed')}
        </div>
        <button
          type="button"
          data-testid="forced-mfa-go-to-login"
          onClick={() => { void navigateTo('/login', { replace: true }); }}
          className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground"
        >
          {t('common.goToSignIn')}
        </button>
      </div>
    );
  }
  if (!selectedMethod) {
    return (
      <div className="space-y-4">
        <div data-testid="mfa-options-empty" className="rounded-md border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm">
          {t('forcedMfa.noMethods', { defaultValue: 'No MFA enrollment method is available. Contact your administrator.' })}
        </div>
        {passwordless && signOutButton}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="text-center">
        <p className="text-sm font-medium text-muted-foreground">{t('forcedMfa.eyebrow', { defaultValue: 'Account security' })}</p>
        <h1 className="mt-1 text-2xl font-bold tracking-tight">
          {step === 'done'
            ? t('forcedMfa.done.title', { defaultValue: 'MFA enabled' })
            : t('forcedMfa.title', { defaultValue: 'Set up multi-factor authentication' })}
        </h1>
      </div>

      {showForcedBanner && step !== 'done' && (
        <div
          data-testid="forced-mfa-banner"
          className="rounded-md border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-700 dark:text-amber-300"
        >
          {t('forcedMfa.requiredBanner', {
            defaultValue:
              'Your role requires multi-factor authentication. You must enroll an authenticator app before you can continue using Breeze.',
          })}
        </div>
      )}

      {step === 'password' && passwordless && !ssoGrantId && (
        <div className="space-y-4 rounded-lg border bg-card p-6 shadow-xs">
          <div className="space-y-1">
            <h2 className="text-lg font-semibold">{t('forcedMfa.sso.title')}</h2>
            <p className="text-sm text-muted-foreground">{t('forcedMfa.sso.description')}</p>
          </div>
          {notice && (
            <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {notice}
            </div>
          )}
          <button
            type="button"
            data-testid="forced-mfa-sso-verify"
            onClick={() => { void handleVerifyAtProvider(); }}
            disabled={leavingForProvider || signOutPhase === 'pending'}
            className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {t('settings:profilePage.verifyWithYourIdentityProvider')}
          </button>
        </div>
      )}

      {step === 'password' && (!passwordless || ssoGrantId) && (
        <form
          onSubmit={handleStart}
          className="space-y-4 rounded-lg border bg-card p-6 shadow-xs"
        >
          <div className="space-y-1">
            <h2 className="text-lg font-semibold">{t('forcedMfa.method.title', { defaultValue: 'Choose an MFA method' })}</h2>
            <p className="text-sm text-muted-foreground">
              {passwordless
                ? t('forcedMfa.sso.verified')
                : t('forcedMfa.password.description', {
                    defaultValue: 'Choose a permitted method, then re-enter your password to continue.',
                  })}
            </p>
          </div>
          <div className="grid gap-2 sm:grid-cols-3">
            {options.allowedMethods.totp && (
              <button type="button" data-testid="enroll-method-totp" onClick={() => setSelectedMethod('totp')} className={`rounded-md border px-3 py-2 text-sm ${selectedMethod === 'totp' ? 'border-primary bg-primary/10' : ''}`}>
                Authenticator app
              </button>
            )}
            {options.allowedMethods.sms && !passwordless && (
              <button type="button" data-testid="enroll-method-sms" disabled={!options.phoneConfigured} onClick={() => setSelectedMethod('sms')} className={`rounded-md border px-3 py-2 text-sm disabled:opacity-50 ${selectedMethod === 'sms' ? 'border-primary bg-primary/10' : ''}`}>
                Text message
              </button>
            )}
            {options.allowedMethods.passkey && (
              <button type="button" data-testid="enroll-method-passkey" onClick={() => setSelectedMethod('passkey')} className={`rounded-md border px-3 py-2 text-sm ${selectedMethod === 'passkey' ? 'border-primary bg-primary/10' : ''}`}>
                Passkey
              </button>
            )}
          </div>
          {options.allowedMethods.sms && !passwordless && !options.phoneConfigured && (
            <p className="text-xs text-muted-foreground">Add and verify a phone number before choosing text-message MFA.</p>
          )}
          {!passwordless && (
            <div className="space-y-2">
              <label htmlFor="forced-mfa-password" className="text-sm font-medium">
                {t('fields.currentPassword', { defaultValue: 'Current password' })}
              </label>
              <input
                id="forced-mfa-password"
                type="password"
                autoComplete="current-password"
                autoFocus
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                disabled={loading}
              />
            </div>
          )}
          {notice && (
            <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {notice}
            </div>
          )}
          <button
            type="submit"
            disabled={loading || !(ssoGrantId || currentPassword)}
            className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {loading ? t('common.verifying', { defaultValue: 'Verifying...' }) : t('common.continue', { defaultValue: 'Continue' })}
          </button>
        </form>
      )}

      {step === 'enroll' && (
        <>
          <MFASetupForm
            qrCodeDataUrl={qrCodeDataUrl}
            totpSecret={totpSecret}
            onSubmit={handleEnable}
            errorMessage={error}
            loading={loading}
          />
          {recoveryCodes && recoveryCodes.length > 0 && (
            <div className="rounded-md border bg-card p-4 text-sm">
              <p className="mb-2 font-medium">{t('recoveryCodes.title', { defaultValue: 'Save your recovery codes' })}</p>
              <p className="mb-3 text-muted-foreground">
                {t('forcedMfa.recoveryDescription', {
                  defaultValue:
                    'Store these somewhere safe. Each code can only be used once if you lose access to your authenticator app.',
                })}
              </p>
              <div className="grid grid-cols-2 gap-2 rounded-md border bg-muted/30 p-3 font-mono text-xs">
                {recoveryCodes.map((code, index) => (
                  <div key={`recovery-${index}`} className="text-center">
                    {code}
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {passwordless && step !== 'done' && signOutButton}

      {step === 'done' && (
        <div className="space-y-4">
          {info && (
            <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-600">
              {info}
            </div>
          )}
          {recoveryCodes && recoveryCodes.length > 0 && (
            <div data-testid="enrollment-recovery-codes" className="grid grid-cols-2 gap-2 rounded-md border bg-muted/30 p-3 font-mono text-xs">
              {recoveryCodes.map((code, index) => <div key={`done-recovery-${index}`} className="text-center">{code}</div>)}
            </div>
          )}
          <button
            type="button"
            data-testid="enrollment-continue"
            onClick={() => { void navigateTo('/'); }}
            className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground"
          >
            I saved these codes — continue
          </button>
        </div>
      )}
    </div>
  );
}
