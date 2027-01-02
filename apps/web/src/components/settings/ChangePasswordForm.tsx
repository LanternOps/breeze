import { i18n } from '@/lib/i18n';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { useId, useMemo } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { meetsPasswordRule } from '@/lib/passwordRule';
import { cn, widthPercentClass } from '@/lib/utils';
import { FieldError, FormError, fieldState } from '../auth/FormMessage';
import { useUnsavedForm } from './unsavedForms';

const createChangePasswordSchema = (t: TFunction) => z
  .object({
    currentPassword: z.string().min(1, t('changePasswordForm.currentPasswordIsRequired')),
    newPassword: z.string().refine(meetsPasswordRule, t('changePasswordForm.passwordRule')),
    confirmPassword: z.string().min(1, t('changePasswordForm.confirmYourNewPassword'))
  })
  .refine(data => data.newPassword === data.confirmPassword, {
    message: t('changePasswordForm.passwordsDoNotMatch'),
    path: ['confirmPassword']
  })
  .refine(data => data.currentPassword !== data.newPassword, {
    message: t('changePasswordForm.newPasswordMustBeDifferentFromCurrentPassword'),
    path: ['newPassword']
  });

type ChangePasswordFormValues = z.infer<ReturnType<typeof createChangePasswordSchema>>;

type ChangePasswordFormProps = {
  /** False: the change was refused, and what was typed stays. */
  onSubmit?: (values: ChangePasswordFormValues) => boolean | Promise<boolean>;
  errorMessage?: string;
  successMessage?: string;
  submitLabel?: string;
  loading?: boolean;
};

type StrengthConfig = {
  labelKey: string;
  className: string;
  minScore: number;
};

const strengthScale: StrengthConfig[] = [
  { labelKey: 'changePasswordForm.tooWeak', className: 'bg-destructive', minScore: 0 },
  { labelKey: 'changePasswordForm.weak', className: 'bg-destructive/70', minScore: 2 },
  { labelKey: 'changePasswordForm.fair', className: 'bg-warning', minScore: 3 },
  { labelKey: 'changePasswordForm.good', className: 'bg-success/80', minScore: 4 },
  { labelKey: 'changePasswordForm.strong', className: 'bg-success', minScore: 5 }
];

function getStrengthScore(password: string) {
  let score = 0;

  if (password.length >= 8) {
    score += 1;
  }
  if (/[A-Z]/.test(password)) {
    score += 1;
  }
  if (/[a-z]/.test(password)) {
    score += 1;
  }
  if (/\d/.test(password)) {
    score += 1;
  }
  if (/[^A-Za-z0-9]/.test(password)) {
    score += 1;
  }

  // A password that the server refuses is never better than weak.
  return meetsPasswordRule(password) ? score : Math.min(score, 2);
}

export default function ChangePasswordForm({
  onSubmit,
  errorMessage,
  successMessage,
  submitLabel,
  loading
}: ChangePasswordFormProps) {
  const { t } = useTranslation('settings');
  const {
    register,
    handleSubmit,
    watch,
    reset,
    formState: { errors, isSubmitting }
  } = useForm<ChangePasswordFormValues>({
    resolver: zodResolver(createChangePasswordSchema(t)),
    defaultValues: {
      currentPassword: '',
      newPassword: '',
      confirmPassword: ''
    }
  });

  const currentErrorId = useId();
  const newErrorId = useId();
  const confirmErrorId = useId();

  const isLoading = useMemo(() => loading ?? isSubmitting, [loading, isSubmitting]);
  const newPasswordValue = watch('newPassword');
  // Not the current password: the browser may fill that in by itself.
  useUnsavedForm(Boolean(newPasswordValue || watch('confirmPassword')));

  const strength = useMemo(() => {
    if (!newPasswordValue) {
      return {
        label: t('changePasswordForm.enterAPassword'),
        className: 'bg-muted',
        percent: 0
      };
    }

    const score = getStrengthScore(newPasswordValue);
    const tier = strengthScale
      .slice()
      .reverse()
      .find(item => score >= item.minScore);
    const percent = Math.min(100, Math.round((score / 5) * 100));
    const defaultTier = { label: t('changePasswordForm.weak'), className: 'bg-destructive', minScore: 0 };

    return {
      label: tier ? t(/* i18n-dynamic */ tier.labelKey) : defaultTier.label,
      className: tier?.className ?? defaultTier.className,
      percent
    };
  }, [newPasswordValue, t]);

  const handleFormSubmit = async (values: ChangePasswordFormValues) => {
    if (await onSubmit?.(values) !== false) reset();
  };

  return (
    <form
      onSubmit={(event) => {
        // The button stays focusable while it waits, so Enter still gets here.
        if (isLoading || isSubmitting) event.preventDefault();
        else void handleSubmit(handleFormSubmit)(event);
      }}
      className="space-y-6 rounded-lg border bg-card p-6 shadow-xs"
    >
      <div className="space-y-1">
        <h2 className="text-lg font-semibold">{t('changePasswordForm.changePassword')}</h2>
        <p className="text-sm text-muted-foreground">
          {t('changePasswordForm.signsYouOut')}</p>
      </div>

      <div className="space-y-2">
        <label htmlFor="currentPassword" className="text-sm font-medium">
          {t('changePasswordForm.currentPassword')}</label>
        <div>
          <input
            id="currentPassword"
            type="password"
            autoComplete="current-password"
            placeholder={t('changePasswordForm.enterYourCurrentPassword')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...register('currentPassword')}
            {...fieldState(currentErrorId, errors.currentPassword)}
          />
          <FieldError id={currentErrorId}>{errors.currentPassword?.message}</FieldError>
        </div>
      </div>

      <div className="space-y-2">
        <label htmlFor="newPassword" className="text-sm font-medium">
          {t('changePasswordForm.newPassword')}</label>
        <input
          id="newPassword"
          type="password"
          autoComplete="new-password"
          placeholder={t('changePasswordForm.createANewPassword')}
          className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          {...fieldState(newErrorId, errors.newPassword, 'newPasswordRule')}
          {...register('newPassword')}
        />
        <div>
          <p id="newPasswordRule" className="text-xs text-muted-foreground">{t('changePasswordForm.passwordRule')}</p>
          <FieldError id={newErrorId}>{errors.newPassword?.message}</FieldError>
        </div>
        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>{t('changePasswordForm.passwordStrength')}</span>
            <span>{strength.label}</span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
            <div
              className={cn('h-full transition-all', strength.className, widthPercentClass(strength.percent))}
              aria-hidden="true"
            />
          </div>
        </div>
      </div>

      <div className="space-y-2">
        <label htmlFor="confirmPassword" className="text-sm font-medium">
          {t('changePasswordForm.confirmNewPassword')}</label>
        <div>
          <input
            id="confirmPassword"
            type="password"
            autoComplete="new-password"
            placeholder={t('changePasswordForm.reEnterYourNewPassword')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...register('confirmPassword')}
            {...fieldState(confirmErrorId, errors.confirmPassword)}
          />
          <FieldError id={confirmErrorId}>{errors.confirmPassword?.message}</FieldError>
        </div>
      </div>

      <FormError>{errorMessage}</FormError>

      <div role="status" className="empty:sr-only">
        {successMessage ? (
          <div className="rounded-md border border-success/40 bg-success/10 px-3 py-2 text-sm text-success-ink">
            {successMessage}
          </div>
        ) : null}
      </div>

      <button
        type="submit"
        aria-disabled={isLoading || undefined}
        className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
      >
        {isLoading ? t('changePasswordForm.changingPassword') : (submitLabel ?? t('changePasswordForm.changePassword'))}
      </button>
    </form>
  );
}
