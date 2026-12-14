import { useEffect, useRef, useState } from 'react';
import { signupIntentSchema, signupIntentHandoffQuery } from '@breeze/shared';
import { useTranslation } from 'react-i18next';
import StatusIcon from './StatusIcon';
import { apiVerifyEmail, useAuthStore } from '../../stores/auth';
import { navigateTo } from '../../lib/navigation';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';

type State =
  | { phase: 'loading' }
  | { phase: 'no-token' }
  // #6539: the token was read from the URL but has NOT been submitted. The page
  // renders a "Confirm" button and only the click consumes the token. This
  // defeats automated link fetchers (M365 Safe Links, Proofpoint/Mimecast URL
  // detonation) that render JS and would otherwise auto-complete the pending
  // registration for a mailbox they merely scanned — verifying an address for
  // someone who never controlled it. A human clicks; a scanner does not.
  // A signup confirmation also asks for the password chosen at signup; the
  // first click without it comes back as `password_required`. A wrong password
  // and an account locked out after failed sign-ins get the same answer, as at
  // sign-in, so the message covers both.
  | { phase: 'confirm'; token: string; requirePassword?: boolean; passwordRejected?: boolean }
  | { phase: 'success'; autoActivated: boolean }
  // SR2-21 step 2: the token completed a PENDING REGISTRATION — the account was
  // just created and this browser is now logged in. We navigate to the dashboard;
  // this phase is the brief bridge state while that navigation happens.
  | { phase: 'registered' }
  // SR2-21: the address was registered while the link sat in the mailbox. No
  // account was created for this token; send the holder to sign in.
  | { phase: 'sign_in'; loginUrl: string }
  | {
      phase: 'error';
      // The verify endpoint returns ONE generic failure for every consume error
      // (invalid / expired / used / superseded / address-changed) to avoid an
      // enumeration oracle, so the client cannot distinguish them. We present a
      // single recoverable failure ('invalid') that always offers a fresh link,
      // and keep 'network' distinct because it is client-side (retry, not resend).
      reason: 'invalid' | 'network';
    };

export default function VerifyEmailPage() {
  const { t } = useTranslation('auth');
  const login = useAuthStore((s) => s.login);
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [signupPassword, setSignupPassword] = useState('');
  // Consume the single-use token at most once — guards a double-click of Confirm
  // and dev strict-mode double-invocation of the click handler.
  const submittedRef = useRef(false);

  // Read the token on mount but DO NOT submit it (#6539). Submission is deferred
  // to an explicit user click so a JS-rendering mail scanner cannot consume it.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const token = params.get('token');
    setState(token ? { phase: 'confirm', token } : { phase: 'no-token' });
  }, []);

  const verify = async (token: string) => {
    if (submittedRef.current) return;
    submittedRef.current = true;
    setState({ phase: 'loading' });

    {
      const result = signupPassword ? await apiVerifyEmail(token, signupPassword) : await apiVerifyEmail(token);
      if (result.status === 'password_required') {
        submittedRef.current = false;
        setState({ phase: 'confirm', token, requirePassword: true, passwordRejected: !!signupPassword });
        return;
      }
      if (result.success) {
        // SR2-21: a registration-completion response carries the auto-login
        // session. This is the ONLY place partner signup logs a user in now —
        // the register form itself no longer does. Establish the session, then
        // navigate to the dashboard.
        if (result.user && result.tokens) {
          login(result.user, result.tokens);
          setState({ phase: 'registered' });
          // A hosted signup is created `pending` and cannot use the dashboard
          // until it pays, so honour the hook's redirect (/billing/plans) when
          // there is one. Hard-navigating to '/' instead meant a fresh signup
          // took an immediate 403 PARTNER_INACTIVE and bounced to the
          // "account is being set up" screen — with no way to pay.
          await navigateTo(result.redirectUrl ?? '/');
          return;
        }
        setState({ phase: 'success', autoActivated: !!result.autoActivated });
        return;
      }
      // SR2-21: the address already had an account by step 2. Nothing was
      // created; point the holder at sign-in rather than an error.
      if (result.status === 'sign_in') {
        // A bare sign_in is an existing account holder with no recorded intent:
        // plain /login. Only a valid intent resumes the billing destination.
        const intent = signupIntentSchema.safeParse(result.signupIntent);
        setState({ phase: 'sign_in', loginUrl: intent.success
          ? `/login?next=${encodeURIComponent(`/billing/plans?${signupIntentHandoffQuery(intent.data)}`)}`
          : '/login' });
        return;
      }
      // Network is the only failure the client can distinguish; it warrants a
      // retry, not a resend. Every server-side consume failure is deliberately
      // indistinguishable (enumeration-safe), so it collapses to 'invalid',
      // which always offers a fresh link — the correct recovery for the whole
      // class (and resend-verification no-ops safely if already verified).
      if (result.error === 'Network error') {
        setState({ phase: 'error', reason: 'network' });
        return;
      }
      setState({ phase: 'error', reason: 'invalid' });
    }
  };

  if (state.phase === 'loading') {
    return (
      <div className="space-y-6 rounded-lg border bg-card p-6 shadow-xs" aria-busy="true">
        <div className="space-y-2 text-center">
          <StatusIcon variant="pending" label={t('verifyEmail.loading.iconLabel', { defaultValue: 'Verifying' })} />
          <h2 className="text-lg font-semibold">{t('verifyEmail.loading.title', { defaultValue: 'Verifying your email…' })}</h2>
        </div>
      </div>
    );
  }

  if (state.phase === 'confirm') {
    // #6539: require an explicit click to consume the token. The button — not
    // page load — is what calls verify(), so an automated link scanner cannot
    // complete the verification.
    const token = state.token;
    return (
      <div className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
        <div className="space-y-2 text-center">
          <StatusIcon variant="pending" label={t('verifyEmail.confirm.iconLabel', { defaultValue: 'Confirm' })} />
          <h2 className="text-lg font-semibold">{t('verifyEmail.confirm.title', { defaultValue: 'Confirm your email' })}</h2>
          <p className="text-sm text-muted-foreground">
            {t('verifyEmail.confirm.description', {
              defaultValue: 'Click the button below to confirm your email address and finish setting up your account.',
            })}
          </p>
        </div>
        {state.requirePassword && (
          <label className="block space-y-2 text-sm">
            <span>{t('verifyEmail.password.label', { defaultValue: 'Signup password' })}</span>
            <input type="password" autoComplete="current-password" value={signupPassword}
              onChange={(event) => setSignupPassword(event.target.value)}
              className="h-11 w-full rounded-md border bg-background px-3" />
            <span className="block text-muted-foreground">
              {t('verifyEmail.password.description', { defaultValue: 'Enter the password you chose when signing up to finish creating your account.' })}
            </span>
            {state.passwordRejected && (
              <span role="alert" className="block text-destructive">
                {t('verifyEmail.password.notAccepted', {
                  defaultValue: 'That password was not accepted. Check it and try again. After several failed attempts, wait a few minutes before trying again.',
                })}
              </span>
            )}
          </label>
        )}
        <button
          type="button"
          disabled={state.requirePassword && !signupPassword}
          onClick={() => void verify(token)}
          className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          {t('verifyEmail.confirm.button', { defaultValue: 'Confirm my email' })}
        </button>
      </div>
    );
  }

  if (state.phase === 'no-token') {
    return (
      <div className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
        <div className="space-y-2 text-center">
          <StatusIcon variant="error" />
          <h2 className="text-lg font-semibold">{t('verifyEmail.noToken.title', { defaultValue: 'No verification token' })}</h2>
          <p className="text-sm text-muted-foreground">
            {t('verifyEmail.noToken.description', {
              defaultValue: 'This link is missing its token. Open the verification email and click the button again.',
            })}
          </p>
        </div>
        <a
          href="/login"
          className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          {t('common.goToSignIn', { defaultValue: 'Go to sign in' })}
        </a>
      </div>
    );
  }

  if (state.phase === 'registered') {
    return (
      <div className="space-y-6 rounded-lg border bg-card p-6 shadow-xs" aria-busy="true">
        <div className="space-y-2 text-center">
          <StatusIcon variant="success" />
          <h2 className="text-lg font-semibold">
            {t('verifyEmail.registered.title', { defaultValue: 'Account created' })}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t('verifyEmail.registered.description', {
              defaultValue: "You're all set — taking you to your dashboard.",
            })}
          </p>
        </div>
      </div>
    );
  }

  if (state.phase === 'sign_in') {
    return (
      <div className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
        <div className="space-y-2 text-center">
          <StatusIcon variant="success" />
          <h2 className="text-lg font-semibold">
            {t('verifyEmail.signIn.title', { defaultValue: 'This address already has an account' })}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t('verifyEmail.signIn.description', {
              defaultValue: 'Your email is already registered. Sign in to continue.',
            })}
          </p>
        </div>
        <a
          href={state.loginUrl}
          className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          {t('common.signIn', { defaultValue: 'Sign in' })}
        </a>
      </div>
    );
  }

  if (state.phase === 'success') {
    return (
      <div className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
        <div className="space-y-2 text-center">
          <StatusIcon variant="success" />
          <h2 className="text-lg font-semibold">{t('verifyEmail.success.title', { defaultValue: 'Email verified' })}</h2>
          <p className="text-sm text-muted-foreground">
            {state.autoActivated
              ? t('verifyEmail.success.autoActivated', {
                  defaultValue: 'Your account is now active. You can sign in to start using Breeze.',
                })
              : t('verifyEmail.success.confirmed', {
                  defaultValue: 'Thanks for confirming your email. You can close this tab and return to Breeze.',
                })}
          </p>
        </div>
        <a
          href="/login"
          className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          {t('common.signIn', { defaultValue: 'Sign in' })}
        </a>
      </div>
    );
  }

  const errorCopy = {
    invalid: {
      title: t('verifyEmail.errors.invalid.title', { defaultValue: 'This link has expired' }),
      body: t('verifyEmail.errors.invalid.body', {
        defaultValue:
          'This verification link has expired or was replaced by a newer one. If you were signing up, start your sign-up again. If you already have an account, sign in to request a new link.',
      }),
    },
    network: {
      title: t('verifyEmail.errors.network.title', { defaultValue: 'We couldn’t reach Breeze' }),
      body: t('verifyEmail.errors.network.body', { defaultValue: 'Check your connection and try the link again.' }),
    },
  };
  const copy = errorCopy[state.reason];
  // Every server-side failure collapses to 'invalid' (see the consume handler),
  // so the recoverable case must always offer a fresh link — the user's route
  // back is a new link for their current address, and PATCH /users/me clears
  // email_verified_at so /auth/resend-verification will actually mint one (it
  // refuses while the account reads as already-verified). Network is a retry.
  const showResendLink = state.reason === 'invalid';

  return (
    <div className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
      <div className="space-y-2 text-center">
        <StatusIcon variant="error" />
        <h2 className="text-lg font-semibold">{copy.title}</h2>
        <p className="text-sm text-muted-foreground">{copy.body}</p>
      </div>
      <a
        href="/login"
        className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90"
      >
        {showResendLink
          ? t('verifyEmail.signInToRequestNewLink', { defaultValue: 'Sign in to request a new link' })
          : t('common.goToSignIn', { defaultValue: 'Go to sign in' })}
      </a>
      {showResendLink && (
        // A sign-up link that no longer opens leaves its holder with no
        // account to sign in to; starting over is their way back.
        <a href="/register-partner" className="block text-center text-sm font-medium text-primary hover:underline">
          {t('verifyEmail.startSignupAgain', { defaultValue: 'Start sign-up again' })}
        </a>
      )}
    </div>
  );
}
