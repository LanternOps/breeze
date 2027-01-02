import { useId, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import PasswordInput from './PasswordInput';
import PasswordStrength from './PasswordStrength';
import { meetsPasswordRule } from '@/lib/passwordRule';

type ResetPasswordFormValues = {
  password: string;
  confirmPassword: string;
};

type ResetPasswordFormProps = {
  onSubmit?: (values: ResetPasswordFormValues) => void | Promise<void>;
  errorMessage?: string;
  submitLabel?: string;
  loading?: boolean;
};

export default function ResetPasswordForm({
  onSubmit,
  errorMessage,
  submitLabel,
  loading
}: ResetPasswordFormProps) {
  const { t } = useTranslation('auth');
  const resetPasswordSchema = useMemo(
    () =>
      z
        .object({
          password: z.string().refine(meetsPasswordRule, t('validation.passwordRule')),
          confirmPassword: z.string().min(1, t('validation.confirmPassword', { defaultValue: 'Confirm your password' })),
        })
        .refine(values => values.password === values.confirmPassword, {
          message: t('validation.passwordsDoNotMatch', { defaultValue: 'Passwords do not match' }),
          path: ['confirmPassword'],
        }),
    [t],
  );
  const {
    register,
    handleSubmit,
    watch,
    formState: { errors, isSubmitting }
  } = useForm<ResetPasswordFormValues>({
    resolver: zodResolver(resetPasswordSchema),
    defaultValues: {
      password: '',
      confirmPassword: ''
    }
  });

  const isLoading = useMemo(() => loading ?? isSubmitting, [loading, isSubmitting]);
  const password = watch('password');
  const passwordErrId = useId();
  const confirmErrId = useId();
  const formErrId = useId();

  return (
    <form
      onSubmit={(event) => {
        // The button stays focusable while it waits, so Enter still gets here.
        if (isLoading || isSubmitting) {
          event.preventDefault();
          return;
        }
        void handleSubmit(async values => {
          await onSubmit?.(values);
        })(event);
      }}
      className="space-y-6 rounded-lg border bg-card p-6 shadow-xs"
      aria-describedby={errorMessage ? formErrId : undefined}
    >
      <div className="space-y-2">
        <label htmlFor="password" className="text-sm font-medium">
          {t('fields.newPassword', { defaultValue: 'New password' })}
        </label>
        <PasswordInput
          id="password"
          autoComplete="new-password"
          autoFocus
          placeholder={t('placeholders.newPassword', { defaultValue: 'Enter a new password' })}
          aria-invalid={errors.password ? true : undefined}
          aria-describedby={errors.password ? passwordErrId : undefined}
          {...register('password')}
        />
        {errors.password && (
          <p id={passwordErrId} className="text-sm text-destructive">{errors.password.message}</p>
        )}
        <PasswordStrength password={password ?? ''} />
      </div>

      <div className="space-y-2">
        <label htmlFor="confirmPassword" className="text-sm font-medium">
          {t('fields.confirmPassword', { defaultValue: 'Confirm password' })}
        </label>
        <PasswordInput
          id="confirmPassword"
          autoComplete="new-password"
          placeholder={t('placeholders.confirmNewPassword', { defaultValue: 'Re-enter your new password' })}
          aria-invalid={errors.confirmPassword ? true : undefined}
          aria-describedby={errors.confirmPassword ? confirmErrId : undefined}
          {...register('confirmPassword')}
        />
        {errors.confirmPassword && (
          <p id={confirmErrId} className="text-sm text-destructive">
            {errors.confirmPassword.message}
          </p>
        )}
      </div>

      {errorMessage && (
        <div
          id={formErrId}
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {errorMessage}
        </div>
      )}

      <button
        type="submit"
        aria-disabled={isLoading || undefined}
        aria-busy={isLoading || undefined}
        className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
      >
        {isLoading
          ? t('resetPassword.form.resetting', { defaultValue: 'Resetting password…' })
          : submitLabel ?? t('resetPassword.form.submit', { defaultValue: 'Reset password' })}
      </button>

      <p className="text-center text-sm text-muted-foreground">
        {t('resetPassword.form.backTo', { defaultValue: 'Back to' })}{' '}
        <a href="/login" className="font-medium text-primary hover:underline">
          {t('common.signInLower', { defaultValue: 'sign in' })}
        </a>
      </p>
    </form>
  );
}
