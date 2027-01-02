import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { useRegistrationGate } from '../../stores/featuresStore';
import { FieldError, FormError, fieldState } from './FormMessage';

type LoginFormValues = {
  email: string;
  password: string;
};

// Org-axis SSO discovered from the address the user typed (#3229). When set,
// the form collapses its PASSWORD controls only and keeps the email field
// visible — unlike the partner-axis collapse in LoginPage, which happens at
// page load and can drop the whole form because nothing has been typed yet.
// Collapsing the email field here would delete the very input the discovery
// keys on, and the user could no longer correct a typo'd address.
// The answer can come while the user is already typing the password. Then
// nothing is taken away: see `collapsed`.
type LoginFormSsoPrompt = {
  /** The address that was answered. */
  email: string;
  providerName: string;
  onSelect: () => void;
  onUsePassword: () => void;
  busy?: boolean;
};

type LoginFormProps = {
  onSubmit?: (values: LoginFormValues) => void | Promise<void>;
  errorMessage?: string;
  submitLabel?: string;
  loading?: boolean;
  /** Fired with the raw field value when the email input loses focus. */
  onEmailSettled?: (email: string) => void;
  ssoPrompt?: LoginFormSsoPrompt | null;
  /** The person asked for this form, and the button for it is gone. */
  autoFocus?: boolean;
};

export default function LoginForm({
  onSubmit,
  errorMessage,
  submitLabel,
  loading,
  onEmailSettled,
  ssoPrompt,
  autoFocus
}: LoginFormProps) {
  const { t } = useTranslation('auth');
  const loginSchema = useMemo(
    () =>
      z.object({
        email: z.string().email(t('validation.email', { defaultValue: 'Enter a valid email address' })),
        password: z.string().min(8, t('validation.passwordMin', { defaultValue: 'Password must be at least 8 characters' })),
      }),
    [t],
  );
  const {
    control,
    register,
    handleSubmit,
    setFocus,
    formState: { errors, isSubmitting }
  } = useForm<LoginFormValues>({
    resolver: zodResolver(loginSchema),
    defaultValues: {
      email: '',
      password: ''
    }
  });

  const isLoading = useMemo(() => loading ?? isSubmitting, [loading, isSubmitting]);
  /** One way at a time: with both buttons on the form, each waits for the other. */
  const waiting = isLoading || isSubmitting || Boolean(ssoPrompt?.busy);
  // Gate the registration link on the runtime /config flag, not a build-time
  // constant — prebuilt images can't honor PUBLIC_ENABLE_REGISTRATION (#1308).
  // Hidden until /config confirms it's enabled, so we never flash a link that
  // the server would reject.
  const { enabled: registrationEnabled } = useRegistrationGate();

  /** The line speaks of "this address": it goes while another one is in the field. */
  const email = useWatch({ control, name: 'email' });
  const isAnsweredAddress = email.trim().toLowerCase() === ssoPrompt?.email.trim().toLowerCase();

  const emailErrorId = useId();
  const passwordErrorId = useId();

  // Collapsed: the password controls are replaced by the SSO button. Enter in
  // the email field and a click on the button must do the same thing, so the
  // button IS the submit control and the form's submit handler is swapped —
  // otherwise implicit submission would run the password validator against a
  // field that isn't rendered and surface a "password must be 8 characters"
  // error for a flow that has no password.
  //
  // Not while the focus is in the password controls: a field that goes takes
  // what is being typed with it, and a button in its place would be pressed by
  // the next Enter. Then the form stays as it is, the line says where the
  // address signs in, and the SSO button comes after "Sign in".
  const [collapsed, setCollapsed] = useState(false);
  const passwordBlockRef = useRef<HTMLDivElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const providerName = ssoPrompt?.providerName;
  useLayoutEffect(() => {
    const active = document.activeElement;
    const inUse = active !== null && (passwordBlockRef.current?.contains(active) || active === submitRef.current);
    setCollapsed(providerName !== undefined && !inUse);
  }, [providerName]);

  /** "Sign in with password instead" was pressed, and goes with the collapse. */
  const wantsPassword = useRef(false);
  useEffect(() => {
    if (collapsed || !wantsPassword.current) return;
    wantsPassword.current = false;
    setFocus('password');
  }, [collapsed, setFocus]);

  const emailField = register('email');

  return (
    <form
      onSubmit={(event) => {
        // The buttons stay focusable while they wait, so Enter still gets here.
        if (collapsed && ssoPrompt) {
          event.preventDefault();
          if (!waiting) ssoPrompt.onSelect();
        } else if (waiting) {
          event.preventDefault();
        } else {
          void handleSubmit(async values => {
            await onSubmit?.(values);
          })(event);
        }
      }}
      className="space-y-6"
    >
      <div className="space-y-2">
        <label htmlFor="email" className="text-sm font-medium">
          {t('fields.email', { defaultValue: 'Email' })}
        </label>
        <div>
          <input
            id="email"
            type="email"
            autoFocus={autoFocus}
            {...fieldState(emailErrorId, errors.email)}
            autoComplete="email"
            placeholder={t('placeholders.email', { defaultValue: 'you@company.com' })}
            data-testid="login-email-input"
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...emailField}
            onBlur={(event) => {
              // Compose, never replace: react-hook-form's own onBlur is what marks
              // the field touched and runs its validation.
              void emailField.onBlur(event);
              onEmailSettled?.(event.target.value);
            }}
          />
          <FieldError id={emailErrorId} testId="login-email-error">{errors.email?.message}</FieldError>
        </div>
      </div>

      {!collapsed && (
        <div ref={passwordBlockRef} className="grid grid-cols-[1fr_auto] items-center gap-y-2">
          <label htmlFor="password" className="justify-self-start text-sm font-medium">
            {t('fields.password', { defaultValue: 'Password' })}
          </label>
          <div className="col-span-2">
            <input
              id="password"
              type="password"
              {...fieldState(passwordErrorId, errors.password)}
              autoComplete="current-password"
              placeholder={t('placeholders.currentPassword', { defaultValue: 'Enter your password' })}
              data-testid="login-password-input"
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              {...register('password')}
            />
            <FieldError id={passwordErrorId} testId="login-password-error">{errors.password?.message}</FieldError>
          </div>
          {/* After the field for Tab, above it for the eye: who types without looking must not open it. */}
          <a href="/forgot-password" className="col-start-2 row-start-1 text-sm text-primary hover:underline">
            {t('login.forgotPassword', { defaultValue: 'Forgot password?' })}
          </a>
        </div>
      )}

      <p role="status" className="text-sm text-muted-foreground empty:sr-only">
        {ssoPrompt && isAnsweredAddress ? t('login.ssoForAddress', { providerName: ssoPrompt.providerName }) : null}
      </p>

      <FormError testId="login-error">{errorMessage}</FormError>

      {collapsed && ssoPrompt ? (
        <div className="space-y-3">
          <button
            type="submit"
            aria-disabled={waiting || undefined}
            data-testid="org-sso-button"
            className="flex min-h-11 w-full py-2 items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            {t('login.signInWithProvider', {
              defaultValue: `Sign in with ${ssoPrompt.providerName}`,
              providerName: ssoPrompt.providerName,
            })}
          </button>
          {/*
            The reveal is NOT a bypass: the server refuses the password anyway
            (ssoPolicy). It exists so a user whose IdP is down, or who reached a
            shared login page from a different tenant, is never trapped in a
            dead end with no way back to the form — the #4067 lockout lesson.
          */}
          <button
            type="button"
            data-testid="org-sso-use-password"
            onClick={() => {
              wantsPassword.current = true;
              ssoPrompt.onUsePassword();
            }}
            className="w-full text-center text-sm text-muted-foreground hover:text-foreground hover:underline"
          >
            {t('login.signInWithPasswordInstead', { defaultValue: 'Sign in with password instead' })}
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          <button
            ref={submitRef}
            type="submit"
            aria-disabled={waiting || undefined}
            data-testid="login-submit"
            className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            {isLoading ? t('login.signingIn', { defaultValue: 'Signing in...' }) : submitLabel ?? t('common.signIn', { defaultValue: 'Sign in' })}
          </button>
          {ssoPrompt && (
            <button
              type="button"
              onClick={() => { if (!waiting) ssoPrompt.onSelect(); }}
              aria-disabled={waiting || undefined}
              data-testid="org-sso-button"
              className="flex min-h-11 w-full py-2 items-center justify-center rounded-md border border-input bg-background text-sm font-medium transition hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {t('login.signInWithProvider', {
                defaultValue: `Sign in with ${ssoPrompt.providerName}`,
                providerName: ssoPrompt.providerName,
              })}
            </button>
          )}
        </div>
      )}

      {registrationEnabled && (
        <div className="space-y-2 text-center text-sm text-muted-foreground">
          <p>
            {t('login.newHere', { defaultValue: 'New here?' })}{' '}
            <a href="/register-partner" className="font-medium text-primary hover:underline">
              {t('login.registerMsp', { defaultValue: 'Register your MSP' })}
            </a>
          </p>
        </div>
      )}
    </form>
  );
}
