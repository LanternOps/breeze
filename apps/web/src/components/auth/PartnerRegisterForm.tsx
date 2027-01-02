import { useId, useMemo } from 'react';
import { DEFAULT_SIGNUP_INTENT, signupIntentHandoffQuery, type SignupIntent } from '@breeze/shared';
import { useTranslation } from 'react-i18next';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { FieldError, FormError, fieldState } from './FormMessage';
import PasswordInput from './PasswordInput';
import PasswordStrength from './PasswordStrength';
import { meetsPasswordRule } from '@/lib/passwordRule';
import { formatCents, type SignupOffer } from '../../lib/signupOffer';

type PartnerRegisterFormValues = {
  companyName: string;
  name: string;
  email: string;
  password: string;
  confirmPassword: string;
  acceptTerms: boolean;
};

type PartnerRegisterFormProps = {
  onSubmit?: (values: PartnerRegisterFormValues) => void | Promise<void>;
  errorMessage?: string;
  // A recoverable rejection (e.g. a consumer email address at hosted signup)
  // ships the way out with the message. The caller has already validated the
  // scheme; this component only renders it.
  errorAction?: { url: string; label: string };
  loading?: boolean;
  signupIntent?: SignupIntent;
  // Billing's quote for the intent. Null or absent means no price is shown.
  offer?: SignupOffer | null;
};

export default function PartnerRegisterForm({
  onSubmit,
  errorMessage,
  errorAction,
  loading,
  signupIntent = DEFAULT_SIGNUP_INTENT,
  offer = null
}: PartnerRegisterFormProps) {
  const { t, i18n } = useTranslation('auth');
  const locale = i18n.language || 'en';
  const money = (cents: number) => formatCents(cents, locale);
  const count = (n: number) => new Intl.NumberFormat(locale).format(n);
  const partnerRegisterSchema = useMemo(
    () =>
      z
        .object({
          companyName: z.string().min(2, t('validation.companyNameMin', { defaultValue: 'Company name must be at least 2 characters' })),
          name: z.string().min(2, t('validation.nameMin', { defaultValue: 'Name must be at least 2 characters' })),
          email: z.string().email(t('validation.email', { defaultValue: 'Enter a valid email address' })),
          password: z.string().refine(meetsPasswordRule, t('validation.passwordRule')),
          confirmPassword: z.string().min(1, t('validation.confirmPassword', { defaultValue: 'Confirm your password' })),
          acceptTerms: z.boolean().refine(val => val === true, {
            message: t('validation.acceptTerms', { defaultValue: 'You must accept the terms of service' }),
          }),
        })
        .refine(data => data.password === data.confirmPassword, {
          message: t('validation.passwordsDoNotMatch', { defaultValue: 'Passwords do not match' }),
          path: ['confirmPassword'],
        }),
    [t],
  );
  const {
    register,
    handleSubmit,
    watch,
    trigger,
    formState: { errors, isSubmitting, touchedFields }
  } = useForm<PartnerRegisterFormValues>({
    resolver: zodResolver(partnerRegisterSchema),
    // From leaving a field on, at each key: a message goes as soon as its rule is met.
    mode: 'onTouched',
    defaultValues: {
      companyName: '',
      name: '',
      email: '',
      password: '',
      confirmPassword: '',
      acceptTerms: false
    }
  });

  const isLoading = useMemo(() => loading ?? isSubmitting, [loading, isSubmitting]);
  const passwordValue = watch('password');

  const companyErrId = useId();
  const nameErrId = useId();
  const emailErrId = useId();
  const passwordErrId = useId();
  const confirmErrId = useId();
  const termsErrId = useId();

  const inputClass = 'h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring';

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
    >
      {(offer || signupIntent.intent === 'wisp') && (
        <section data-testid="register-purchase-selection" className="space-y-1 rounded-md border bg-muted/40 p-4">
          <h2 className="font-semibold">{t('partnerRegister.purchase.title', { defaultValue: 'Breeze Cloud' })}</h2>
          {offer?.kind === 'cloud_beta' && (
            <p className="text-sm text-muted-foreground">
              {t('partnerRegister.purchase.beta', {
                defaultValue: 'Beta pricing: {{monthly}} a month for each {{devices}} devices. Or {{annual}} a year, or {{twoYear}} for two years. Price held {{holdMonths}} months ({{holdMonthsTwoYear}} on two years).',
                monthly: money(offer.terms.monthly),
                devices: count(offer.perDevices),
                annual: money(offer.terms.annual),
                twoYear: money(offer.terms.two_year),
                holdMonths: offer.holdMonths.monthly,
                holdMonthsTwoYear: offer.holdMonths.two_year,
              })}
            </p>
          )}
          {offer?.kind === 'cloud_per_device' && (
            <p className="text-sm text-muted-foreground">
              {offer.tiers.map(([from, cents], i) => i === 0 && from === 1
                ? t('partnerRegister.purchase.perDeviceRate', {
                  defaultValue: '{{price}} a device a month',
                  price: money(cents),
                })
                : t('partnerRegister.purchase.perDeviceTier', {
                  defaultValue: '{{price}} from {{from}} devices',
                  from: count(from),
                  price: money(cents),
                })).join(', ')}.{' '}
              {t('partnerRegister.purchase.perDeviceFloor', {
                defaultValue: '{{floor}} a month minimum under {{devices}} devices.',
                floor: money(offer.floorCents),
                devices: count(offer.floorUnder),
              })}
            </p>
          )}
          {signupIntent.intent === 'wisp' && (
            <p data-testid="register-wisp-note" className="text-sm text-muted-foreground">
              {t('partnerRegister.purchase.wispNote', { defaultValue: 'Wisp is not open for checkout yet. Your account starts on Breeze Cloud, and we will tell you when Wisp seats open.' })}
            </p>
          )}
        </section>
      )}
      {/* Company section */}
      <div>
        <h2 className="text-base font-semibold">{t('partnerRegister.company.title', { defaultValue: 'Your company' })}</h2>
        <p className="mt-0.5 text-sm text-muted-foreground">
          {t('partnerRegister.company.description', { defaultValue: 'This creates your MSP account in Breeze' })}
        </p>
      </div>

      <div className="space-y-2">
        <label htmlFor="companyName" className="text-sm font-medium">
          {t('fields.companyName', { defaultValue: 'Company name' })}
        </label>
        <div>
          <input
            id="companyName"
            type="text"
            placeholder={t('placeholders.companyName', { defaultValue: 'Acme IT Services' })}
            className={inputClass}
            data-testid="register-company-name"
            {...register('companyName')}
            {...fieldState(companyErrId, errors.companyName)}
          />
          <FieldError id={companyErrId}>{errors.companyName?.message}</FieldError>
        </div>
      </div>

      {/* Account section */}
      <div className="border-t pt-6">
        <h2 className="text-base font-semibold">{t('partnerRegister.account.title', { defaultValue: 'Your account' })}</h2>
        <p className="mt-0.5 text-sm text-muted-foreground">
          {t('partnerRegister.account.description', { defaultValue: "You'll be the first admin for this company" })}
        </p>
      </div>

      <div className="space-y-4">
        <div className="space-y-2">
          <label htmlFor="name" className="text-sm font-medium">
            {t('fields.fullName', { defaultValue: 'Full name' })}
          </label>
          <div>
            <input
              id="name"
              type="text"
              autoComplete="name"
              placeholder={t('placeholders.fullName', { defaultValue: 'Jane Doe' })}
              className={inputClass}
              data-testid="register-name"
              {...register('name')}
              {...fieldState(nameErrId, errors.name)}
            />
            <FieldError id={nameErrId}>{errors.name?.message}</FieldError>
          </div>
        </div>

        <div className="space-y-2">
          <label htmlFor="email" className="text-sm font-medium">
            {t('fields.workEmail', { defaultValue: 'Work email' })}
          </label>
          <div>
            <input
              id="email"
              type="email"
              autoComplete="email"
              placeholder={t('placeholders.email', { defaultValue: 'you@company.com' })}
              className={inputClass}
              data-testid="register-email"
              {...register('email')}
              {...fieldState(emailErrId, errors.email)}
            />
            <FieldError id={emailErrId}>{errors.email?.message}</FieldError>
          </div>
        </div>

        <div className="space-y-2">
          <label htmlFor="password" className="text-sm font-medium">
            {t('fields.password', { defaultValue: 'Password' })}
          </label>
          <div>
            <PasswordInput
              id="password"
              autoComplete="new-password"
              placeholder={t('placeholders.createPassword', { defaultValue: 'Create a password' })}
              data-testid="register-password"
              {...register('password', {
                onChange: () => {
                  if (touchedFields.confirmPassword) trigger('confirmPassword');
                }
              })}
              {...fieldState(passwordErrId, errors.password)}
            />
            <FieldError id={passwordErrId}>{errors.password?.message}</FieldError>
          </div>
          <PasswordStrength password={passwordValue ?? ''} />
        </div>

        <div className="space-y-2">
          <label htmlFor="confirmPassword" className="text-sm font-medium">
            {t('fields.confirmPassword', { defaultValue: 'Confirm password' })}
          </label>
          <div>
            <PasswordInput
              id="confirmPassword"
              autoComplete="new-password"
              placeholder={t('placeholders.confirmPassword', { defaultValue: 'Re-enter your password' })}
              data-testid="register-confirm-password"
              {...register('confirmPassword')}
              {...fieldState(confirmErrId, errors.confirmPassword)}
            />
            <FieldError id={confirmErrId}>{errors.confirmPassword?.message}</FieldError>
          </div>
        </div>
      </div>

      <div>
        {/* As at the link to the sign-in page, for the box, its words and both links. */}
        <div className="flex items-start gap-3" onMouseDown={(event) => event.preventDefault()}>
          <input
            id="acceptTerms"
            type="checkbox"
            className="mt-0.5 h-4 w-4 rounded border-input accent-primary"
            data-testid="register-accept-terms"
            {...fieldState(termsErrId, errors.acceptTerms)}
            {...register('acceptTerms')}
          />
          <label htmlFor="acceptTerms" className="text-sm leading-snug text-muted-foreground">
            {t('partnerRegister.terms.prefix', { defaultValue: 'I agree to the' })}{' '}
            <a
              href="https://breezermm.com/legal/terms-of-service"
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:underline"
            >
              {t('partnerRegister.terms.termsOfService', { defaultValue: 'Terms of Service' })}
            </a>{' '}
            {t('partnerRegister.terms.and', { defaultValue: 'and' })}{' '}
            <a
              href="https://breezermm.com/legal/privacy-policy"
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:underline"
            >
              {t('partnerRegister.terms.privacyPolicy', { defaultValue: 'Privacy Policy' })}
            </a>
          </label>
        </div>
        <FieldError id={termsErrId}>{errors.acceptTerms?.message}</FieldError>
      </div>

      <FormError>
        {errorMessage && (
          <div className="space-y-2">
            <p>{errorMessage}</p>
            {errorAction && (
              <a
                href={errorAction.url}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="register-error-action"
                className="inline-block font-medium underline underline-offset-2"
              >
                {errorAction.label}
              </a>
            )}
          </div>
        )}
      </FormError>

      <button
        type="submit"
        aria-disabled={isLoading || undefined}
        aria-busy={isLoading}
        data-testid="register-submit"
        className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
      >
        {isLoading
          ? t('partnerRegister.creating', { defaultValue: 'Creating account...' })
          : t('partnerRegister.createCompanyAccount', { defaultValue: 'Create company account' })}
      </button>

      <p className="text-center text-sm text-muted-foreground">
        {t('common.alreadyHaveAccount', { defaultValue: 'Already have an account?' })}{' '}
        {/* The field keeps the focus: its message would push the link from under the pointer, and the click would be lost. */}
        <a href={`/login?next=${encodeURIComponent(`/billing/plans?${signupIntentHandoffQuery(signupIntent)}`)}`} onMouseDown={(event) => event.preventDefault()} className="font-medium text-primary hover:underline">
          {t('common.signIn', { defaultValue: 'Sign in' })}
        </a>
      </p>
    </form>
  );
}
