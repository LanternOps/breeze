import React, { useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Loader2, AlertCircle, CheckCircle } from 'lucide-react';
import { buildPortalApiUrl } from '@/lib/api';
import { cn } from '@/lib/utils';
import { usePortalAuth } from '@/lib/auth';
import { navigateTo } from '@/lib/navigation';
import { forgetPlace, readDestination, readPlace, useSignInLink } from '@/lib/nextPath';
import {
  getInviteMethods,
  startGoogleSignIn,
  startMicrosoftSignIn,
  type InviteMethods,
  type StartResult
} from '@/lib/oidc';
import { MicrosoftSignInButton } from './MicrosoftSignInButton';
import { GoogleSignInButton } from './GoogleSignInButton';
import { BTN_PRIMARY, INPUT } from './ui';

const acceptInviteSchema = z
  .object({
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
      .regex(/[a-z]/, 'Password must contain at least one lowercase letter')
      .regex(/[0-9]/, 'Password must contain at least one number'),
    confirmPassword: z.string()
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: "Passwords don't match",
    path: ['confirmPassword']
  });

type AcceptInviteFormData = z.infer<typeof acceptInviteSchema>;

interface AcceptInviteFormProps {
  token: string;
}

export default function AcceptInviteForm({ token }: AcceptInviteFormProps) {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  // False during SSR and until React hydrates. Before hydration the submit
  // button stays disabled so the browser can never perform a native form
  // submit that would serialize the password fields into the URL (#2868).
  const [hydrated, setHydrated] = useState(false);

  const { login } = usePortalAuth();
  // The invite link carries no place; one kept in this tab (from "Request
  // access") still counts.
  const signInLink = useSignInLink({ remembered: true });

  useEffect(() => {
    setHydrated(true);
  }, []);

  // null = still asking the API which options this invite offers.
  const [methods, setMethods] = useState<InviteMethods | null>(null);
  const [inviteInvalid, setInviteInvalid] = useState(false);
  const [msBusy, setMsBusy] = useState(false);
  const [googleBusy, setGoogleBusy] = useState(false);
  const autoStarted = useRef(false);

  const startSso = async (
    start: typeof startMicrosoftSignIn,
    setBusy: (busy: boolean) => void
  ) => {
    setBusy(true);
    setError(null);
    const next = readPlace({ remembered: true })?.kept;
    const result: StartResult = await start({
      purpose: 'invite',
      inviteToken: token,
      ...(next ? { next } : {})
    });
    if (result.ok) return;
    // A 400 from an invite start means this invite can't be used for that
    // sign-in (e.g. its account already holds that provider's identity): the
    // same invalid-invite state as a dead token, never a different message.
    if (result.inviteInvalid) setInviteInvalid(true);
    else setError(result.error);
    setBusy(false);
  };
  const startMicrosoft = () => startSso(startMicrosoftSignIn, setMsBusy);
  const startGoogle = () => startSso(startGoogleSignIn, setGoogleBusy);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    void getInviteMethods(token).then((result) => {
      if (cancelled) return;
      if (result.status === 'invalid') setInviteInvalid(true);
      // Any other failure: fall back to today's password form so nothing regresses.
      else setMethods(result.status === 'ok' ? result.methods : { password: true, microsoft: false, google: false });
    });
    return () => {
      cancelled = true;
    };
  }, [token]);

  // The invite email's SSO buttons link here with ?method=microsoft|google:
  // start that provider at once, only when this invite offers it.
  useEffect(() => {
    if (!methods || autoStarted.current) return;
    const method = new URLSearchParams(window.location.search).get('method');
    if (method === 'microsoft' && methods.microsoft) {
      autoStarted.current = true;
      void startMicrosoft();
    } else if (method === 'google' && methods.google) {
      autoStarted.current = true;
      void startGoogle();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [methods]);

  const {
    register,
    handleSubmit,
    formState: { errors }
  } = useForm<AcceptInviteFormData>({
    resolver: zodResolver(acceptInviteSchema)
  });

  const onSubmit = async (data: AcceptInviteFormData) => {
    setIsLoading(true);
    setError(null);

    try {
      const response = await fetch(buildPortalApiUrl('/portal/auth/accept-invite'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ token, password: data.password })
      });

      const result = await response.json();

      if (!response.ok) {
        // A 400 can mean a refused password or an invite that was used up since
        // this page opened (a second tab). Ask which, rather than read the text.
        if (response.status === 400 && (await getInviteMethods(token)).status === 'invalid') {
          setInviteInvalid(true);
          return;
        }
        setError(result.error || 'We couldn\'t finish setting up your account. Try the link again, or ask your IT team to resend it.');
        return;
      }

      // The API has ALREADY signed this customer in: /portal/auth/accept-invite
      // calls setPortalSessionCookies and returns the user + tokens, and this
      // fetch uses credentials:'include', so the session cookie is in the
      // browser by now. The old success screen threw that away and sent them to
      // /login to retype the password they created seconds earlier, at the
      // single highest-drop-off moment in the product. Hydrate the store and
      // take them where they were going.
      if (result.user && result.tokens) {
        login(result.user, result.tokens);
        const next = readDestination({ remembered: true });
        forgetPlace();
        await navigateTo(next ?? '/', { replace: true });
        return;
      }

      // No user payload (an older API build): fall back to the manual sign-in
      // screen rather than stranding them on a spinner.
      setSuccess(true);
    } catch (err) {
      console.error('[AcceptInviteForm] Request failed:', err);
      setError('We couldn\'t reach the server. Check your connection and try again.');
    } finally {
      setIsLoading(false);
    }
  };

  // Until the API answers (and on SSR) show today's password form: the pre-hydration
  // safety net must exist in the server HTML, and a failed lookup must not regress.
  const showMicrosoft = methods?.microsoft === true;
  const showGoogle = methods?.google === true;
  const showPassword = methods?.password !== false;

  if (!token || inviteInvalid) {
    return (
      <div className="border-y border-border/70 py-12 text-center">
        {/* The API gives one answer for both endings on purpose, and so does
            this page: it never says whether an account exists. */}
        <div role={inviteInvalid ? 'alert' : undefined}>
          <h3 className="font-display text-lg font-semibold text-foreground">This invite link doesn't work</h3>
          <p className="mx-auto mt-1 max-w-[38ch] text-sm text-muted-foreground">
            This link has expired or was already used. If you still need an
            account, ask your IT team for a new invite.
          </p>
        </div>
        <p className="mt-4 text-sm text-muted-foreground">
          Already set up?{' '}
          <a
            href={signInLink('/login')}
            className="font-medium text-primary-on-tint underline-offset-4 hover:underline"
          >
            Sign in
          </a>
        </p>
      </div>
    );
  }

  if (success) {
    return (
      <div className="space-y-6">
        <div role="status" className="border-y border-border/70 py-12 text-center">
          <h3 className="font-display text-lg font-semibold text-foreground">You're in</h3>
          <p className="mx-auto mt-1 max-w-[38ch] text-sm text-muted-foreground">
            Your account is active. Sign in to see what your IT team keeps for
            you.
          </p>
        </div>

        <a
          href={signInLink('/login')}
          className={cn(BTN_PRIMARY, 'w-full')}
        >
          Sign in
        </a>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {showMicrosoft && (
        <MicrosoftSignInButton
          onClick={startMicrosoft}
          busy={msBusy}
          label="Continue with Microsoft"
          testId="portal-accept-invite-microsoft"
        />
      )}

      {showGoogle && (
        <GoogleSignInButton
          onClick={startGoogle}
          busy={googleBusy}
          label="Continue with Google"
          testId="portal-accept-invite-google"
        />
      )}

      {!showPassword && error && (
        <div role="alert" className="flex items-center gap-2 rounded-md bg-destructive/10 p-3 text-sm text-destructive-on-tint">
          <AlertCircle className="h-4 w-4" />
          {error}
        </div>
      )}

      {(showMicrosoft || showGoogle) && showPassword && (
        <p className="text-center text-xs uppercase tracking-[0.08em] text-muted-foreground">or set a password</p>
      )}

      {showPassword && (
    // method="post" is a pre-hydration safety net: if the island fails to
    // hydrate, a native submit must never be a GET that puts the password in
    // the URL / browser history / access logs (#2868). Once hydrated,
    // react-hook-form's handleSubmit preventDefaults and fetch() takes over.
    <form method="post" onSubmit={handleSubmit(onSubmit)} className="space-y-6">
      <div className="text-center">
        <p className="text-sm text-muted-foreground">
          Choose a password and you're in.
        </p>
      </div>

      {error && (
        <div role="alert" className="flex items-center gap-2 rounded-md bg-destructive/10 p-3 text-sm text-destructive-on-tint">
          <AlertCircle className="h-4 w-4" />
          {error}
        </div>
      )}

      <div>
        <label
          htmlFor="password"
          className="block text-sm font-medium text-foreground"
        >
          New password
        </label>
        <input
          id="password"
          type="password"
          autoComplete="new-password"
          aria-invalid={!!errors.password}
          aria-describedby={errors.password ? 'password-rules password-error' : 'password-rules'}
          {...register('password')}
          className={cn(INPUT, errors.password && 'border-destructive')}
        />
        <p id="password-rules" className="mt-1 text-xs text-muted-foreground">
          8+ characters, with a capital letter, a lowercase letter, and a number.
        </p>
        {errors.password && (
          <p id="password-error" role="alert" className="mt-1 text-sm text-destructive-on-tint">
            {errors.password.message}
          </p>
        )}
      </div>

      <div>
        <label
          htmlFor="confirmPassword"
          className="block text-sm font-medium text-foreground"
        >
          Confirm password
        </label>
        <input
          id="confirmPassword"
          type="password"
          autoComplete="new-password"
          aria-invalid={!!errors.confirmPassword}
          aria-describedby={errors.confirmPassword ? 'confirmPassword-error' : undefined}
          {...register('confirmPassword')}
          className={cn(INPUT, errors.confirmPassword && 'border-destructive')}
        />
        {errors.confirmPassword && (
          <p id="confirmPassword-error" role="alert" className="mt-1 text-sm text-destructive-on-tint">
            {errors.confirmPassword.message}
          </p>
        )}
      </div>

      <button
        type="submit"
        disabled={!hydrated || isLoading}
        className={cn(BTN_PRIMARY, 'w-full')}
      >
        {isLoading ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" />
            Setting up
          </>
        ) : (
          'Set password & activate'
        )}
      </button>
    </form>
      )}
    </div>
  );
}
