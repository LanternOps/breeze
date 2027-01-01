/**
 * Technician bind flow (spec Task 25): acquires a fresh Entra identity token
 * (silent Office SSO, falling back to the MSAL popup — this component IS the
 * user gesture that unblocks the popup), then collects the Breeze login
 * credential (email + password + MFA code) and calls `bindTechnician` to
 * establish the Entra <-> Breeze technician binding. The form says which
 * Microsoft account that is, and links only after the person confirmed that it
 * is their own: on a shared computer Office can be signed in as somebody else.
 *
 * On success, `onBound()` fires — the caller (OutlookAuthExtras) is
 * responsible for the subsequent silent `signIn` against
 * `/office-addin/auth/exchange` and re-entering the normal App flow; this
 * component only owns the bind step itself.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  entraErrorForLog,
  entraFailureMessage,
  entraTokenAddress,
  getEntraTokenChooseAccount,
  getEntraTokenInteractive,
  getEntraTokenSilent,
  getSessionToken,
  holdEntraAccount,
} from '@breeze/office-addin-core';
import { bindTechnician, TechApiError } from './api';

export interface BindFlowProps {
  /** The form stays busy until this is done. Not called when the person went back meanwhile. */
  onBound(): void | Promise<void>;
  onBack(): void;
}

type TokenState =
  | { status: 'acquiring' }
  | { status: 'ready'; token: string }
  | { status: 'failed'; message: string };

const BIND_ERROR_MESSAGES: Record<string, string> = {
  // The same answer covers a wrong password, a locked account, an account that
  // is not a technician and a suspended partner, as at Breeze sign-in.
  invalid_credentials:
    'Could not sign in with that email and password. Check them and try again; after several failed attempts, wait a few minutes before trying again.',
  invalid_mfa: 'Incorrect verification code. Try again.',
  ip_not_allowed: "Signing in from this network isn't allowed for your organization.",
  rate_limited: 'Too many attempts. Wait a few minutes, then try again.',
  mfa_enrollment_required: 'Multi-factor authentication is required for your account but is not set up yet. Enroll in MFA in Breeze first, then try again.',
  mfa_method_not_allowed:
    'Linking needs a code from an authenticator app, and your organization does not allow that method. Ask your Breeze administrator.',
  not_enabled: 'Technician sign-in is not turned on for this Breeze server. Ask your Breeze administrator.',
  service_unavailable: 'Breeze is not available right now. Try again in a few minutes.',
  identity_already_bound: 'This Microsoft identity is already linked to a different Breeze technician.',
};

function bindErrorMessage(err: unknown): string {
  if (err instanceof TechApiError) {
    return BIND_ERROR_MESSAGES[err.code] ?? 'Something went wrong linking your account. Try again.';
  }
  return 'Something went wrong linking your account. Try again.';
}

export function BindFlow({ onBound, onBack }: BindFlowProps) {
  const [tokenState, setTokenState] = useState<TokenState>({ status: 'acquiring' });
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  /** The token whose account the person confirmed; another token needs its own tick. */
  const [confirmedToken, setConfirmedToken] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const mounted = useRef(true);
  const linked = useRef(false);
  /** An account chosen for the link must not stay when nothing was linked: the
   *  next person who signs in here would silently become that one. */
  const putBackAccount = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    mounted.current = true;
    putBackAccount.current = holdEntraAccount();
    return () => {
      mounted.current = false;
      // With a session somebody signed in beside the form, and that account stays.
      if (!linked.current && !getSessionToken()) void putBackAccount.current();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Silent first (may already have a live Office SSO session); this
    // component only mounts from a user click, so the interactive (MSAL
    // popup) fallback is safe to fire from here. "Try again" is a click of its
    // own and goes straight there.
    const token = attempt === 0 ? getEntraTokenSilent() : getEntraTokenInteractive();
    token
      .catch((err: unknown) => {
        // No window for somebody who went back in the meantime.
        if (cancelled || attempt > 0) throw err;
        return getEntraTokenInteractive();
      })
      .then((token) => {
        if (!cancelled) setTokenState({ status: 'ready', token });
        else if (!mounted.current) void putBackAccount.current(); // the window answered after "Back"
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // Popup-blocked / consent / conditional-access / network all land here —
        // keep the code on the console so support isn't debugging blind.
        console.error('BindFlow: Entra token acquisition failed', entraErrorForLog(err));
        setTokenState({
          status: 'failed',
          message: entraFailureMessage(err) ?? "Couldn't get a Microsoft sign-in token. Try again.",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  function retryToken(): void {
    setTokenState({ status: 'acquiring' });
    setAttempt((n) => n + 1);
  }

  async function chooseAccount(): Promise<void> {
    if (choosing || submitting) return;
    setChoosing(true);
    setError(null);
    try {
      const token = await getEntraTokenChooseAccount();
      if (!mounted.current) {
        void putBackAccount.current();
        return;
      }
      setConfirmedToken(null);
      setTokenState({ status: 'ready', token });
    } catch (err) {
      console.error('BindFlow: choosing another account failed', entraErrorForLog(err));
      setError(entraFailureMessage(err) ?? "Couldn't change the Microsoft account. Try again.");
    } finally {
      setChoosing(false);
    }
  }

  const back = (
    <button
      type="button"
      onClick={onBack}
      className="rounded-md border border-gray-300 px-4 py-1.5 text-sm text-gray-700"
      data-testid="bind-back"
    >
      Back
    </button>
  );

  const ownAccount = tokenState.status === 'ready' && confirmedToken === tokenState.token;
  const formValid = ownAccount && email.trim() !== '' && password !== '' && mfaCode.trim() !== '';

  async function handleSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (tokenState.status !== 'ready' || !formValid || submitting || choosing) return;
    setSubmitting(true);
    setError(null);
    try {
      await bindTechnician({ accessToken: tokenState.token, email, password, mfaCode });
      linked.current = true;
      if (mounted.current) await onBound();
    } catch (err) {
      if (err instanceof TechApiError && err.code === 'invalid_token') {
        // The Microsoft token got too old while the form was open; the same
        // one would be refused every time. What was typed stays.
        setTokenState({ status: 'failed', message: 'Your Microsoft sign-in has run out. Try again.' });
      } else {
        setError(bindErrorMessage(err));
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (tokenState.status === 'acquiring') {
    return (
      <div className="flex flex-col items-center gap-3 p-4 text-center text-sm text-gray-500">
        <span role="status" data-testid="bind-loading">
          Connecting to Microsoft…
        </span>
        {back}
      </div>
    );
  }

  if (tokenState.status === 'failed') {
    return (
      <div className="flex flex-col items-center gap-3 p-4 text-center">
        <p className="text-sm text-red-600" role="alert" data-testid="bind-token-error">
          {tokenState.message}
        </p>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={retryToken}
            className="rounded-md bg-blue-600 px-4 py-1.5 text-sm font-medium text-white"
            data-testid="bind-token-retry"
          >
            Try again
          </button>
          {back}
        </div>
      </div>
    );
  }

  const { token } = tokenState;
  const address = entraTokenAddress(token);

  return (
    <form className="flex flex-col gap-3 p-4" onSubmit={handleSubmit}>
      <div className="text-sm font-semibold text-gray-800">Link your Breeze technician account</div>
      <p className="text-left text-xs text-gray-600 wrap-anywhere" role="status" data-testid="bind-account">
        {address ? (
          <>
            This Microsoft account will be linked to your Breeze login: <strong>{address}</strong>
          </>
        ) : (
          'Your Microsoft account will be linked to your Breeze login. Breeze could not read its address. If you are not sure which account it is, use another account.'
        )}
      </p>
      <label className="flex items-center gap-2 text-left text-xs text-gray-700">
        <input
          type="checkbox"
          checked={ownAccount}
          disabled={submitting || choosing}
          onChange={(e) => setConfirmedToken(e.target.checked ? token : null)}
          data-testid="bind-own-account"
        />
        This is my own account
      </label>
      <button
        type="button"
        onClick={() => void chooseAccount()}
        aria-disabled={choosing || submitting || undefined}
        className="self-start text-xs text-gray-600 underline aria-disabled:opacity-50"
        data-testid="bind-another-account"
      >
        Use another account
      </button>
      <label className="flex flex-col gap-1 text-left text-xs text-gray-600">
        Breeze email
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="rounded-md border border-gray-300 px-2 py-1.5 text-sm"
          data-testid="bind-email"
          autoComplete="username"
        />
      </label>
      <label className="flex flex-col gap-1 text-left text-xs text-gray-600">
        Password
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="rounded-md border border-gray-300 px-2 py-1.5 text-sm"
          data-testid="bind-password"
          autoComplete="current-password"
        />
      </label>
      <label className="flex flex-col gap-1 text-left text-xs text-gray-600">
        MFA code
        <input
          type="text"
          inputMode="numeric"
          value={mfaCode}
          onChange={(e) => setMfaCode(e.target.value)}
          className="rounded-md border border-gray-300 px-2 py-1.5 text-sm"
          data-testid="bind-mfa"
          autoComplete="one-time-code"
        />
      </label>
      {error && (
        <p className="text-xs text-red-600" role="alert" data-testid="bind-error">
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={!formValid || submitting || choosing}
        className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
        data-testid="bind-submit"
      >
        {submitting ? 'Linking…' : 'Link account'}
      </button>
      {back}
    </form>
  );
}
