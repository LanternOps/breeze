import { useId, useMemo, useRef, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import TimezoneSelect from '@/components/shared/TimezoneSelect';
import { heldBy, LostAnswerFields, LostAnswerNotice } from '@/components/shared/LostAnswerNotice';
import type { LostAnswer } from '@/lib/useLostAnswer';

// Only `name` is required server-side (timezone defaults to 'UTC' in the API).
// The empty-string branch on contactEmail is load-bearing: react-hook-form
// sends `''` for unfilled inputs, so `z.string().email().optional()` alone
// would block submit on a name-only form.
const createSiteSchema = (t: (key: string) => string) => z.object({
  name: z.string().min(1, t('siteForm.validation.nameRequired')),
  timezone: z.string().optional(),
  addressLine1: z.string().optional(),
  addressLine2: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  postalCode: z.string().optional(),
  country: z.string().optional(),
  contactName: z.string().optional(),
  contactEmail: z.union([z.string().email(t('siteForm.validation.email')), z.literal('')]).optional(),
  contactPhone: z.string().optional()
});

type SiteFormValues = z.infer<ReturnType<typeof createSiteSchema>>;

type SiteFormProps = {
  onSubmit?: (values: SiteFormValues) => void | Promise<void>;
  onCancel?: () => void;
  defaultValues?: Partial<SiteFormValues>;
  submitLabel?: string;
  loading?: boolean;
  /** A save got no answer: says what is known, above the buttons. */
  lost?: LostAnswer;
  /** The organization chosen above the form, where there is a choice: a part of what is sent. */
  orgId?: string | null;
  /** Classes on the `<form>`. Defaults to a standalone card; a host that is
   *  already a card (the site dialogs) passes flat padding instead so the
   *  form never renders as a card inside a card. */
  className?: string;
};

export default function SiteForm({
  onSubmit,
  onCancel,
  defaultValues,
  submitLabel,
  loading,
  lost,
  orgId,
  className = 'space-y-6 rounded-lg border bg-card p-6 shadow-xs'
}: SiteFormProps) {
  const { t } = useTranslation('settings');
  const siteSchema = useMemo(() => createSiteSchema(t), [t]);
  const {
    register,
    control,
    handleSubmit,
    getValues,
    formState: { errors, isSubmitting }
  } = useForm<SiteFormValues>({
    resolver: zodResolver(siteSchema),
    defaultValues: {
      name: '',
      addressLine1: '',
      addressLine2: '',
      city: '',
      state: '',
      postalCode: '',
      country: '',
      contactName: '',
      contactEmail: '',
      contactPhone: '',
      ...defaultValues,
      // After the spread, so an explicitly-undefined/empty incoming timezone
      // cannot leave the form value diverging from the 'UTC' the picker shows.
      timezone: defaultValues?.timezone || 'UTC'
    }
  });

  const isLoading = useMemo(() => loading ?? isSubmitting, [loading, isSubmitting]);
  const resolvedSubmitLabel = submitLabel ?? t('siteForm.actions.save');

  // `loading` comes back with the next drawing; a second press can come before it.
  const sending = useRef(false);
  const lostId = useId();
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isLoading || sending.current || lost?.waiting) return;
    sending.current = true;
    try {
      await handleSubmit(async values => {
        await onSubmit?.(values);
      })(event);
    } finally {
      sending.current = false;
    }
  };

  return (
    <form
      onSubmit={submit}
      className={className}
    >
      <LostAnswerFields lost={lost} content={() => ({ ...getValues(), orgId })} noticeId={lostId} className="space-y-6">
      <p className="text-sm text-muted-foreground">
        {t('siteForm.description')}
      </p>
      <div className="grid gap-6 md:grid-cols-2">
        <div className="space-y-2">
          <label htmlFor="site-name" className="text-sm font-medium">
            {t('siteForm.fields.name')}
          </label>
          <input
            id="site-name"
            data-testid="site-form-name"
            placeholder={t('siteForm.placeholders.name')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...register('name')}
            aria-invalid={errors.name ? true : undefined}
            aria-describedby={errors.name ? 'site-name-error' : undefined}
          />
          {errors.name && <p id="site-name-error" className="text-sm text-destructive">{errors.name.message}</p>}
        </div>

        <div className="space-y-2">
          <label htmlFor="site-timezone" className="text-sm font-medium">
            {t('siteForm.fields.timezone')}
          </label>
          <Controller
            name="timezone"
            control={control}
            render={({ field }) => (
              <TimezoneSelect
                id="site-timezone"
                label={t('siteForm.fields.timezone')}
                value={field.value || 'UTC'}
                onChange={field.onChange}
                testId="site-timezone"
              />
            )}
          />
          {errors.timezone && (
            <p className="text-sm text-destructive">{errors.timezone.message}</p>
          )}
        </div>

        <div className="space-y-2 md:col-span-2">
          <label htmlFor="address-line-1" className="text-sm font-medium">
            {t('siteForm.fields.addressLine1')}
          </label>
          <input
            id="address-line-1"
            placeholder={t('siteForm.placeholders.addressLine1')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...register('addressLine1')}
          />
          {errors.addressLine1 && (
            <p className="text-sm text-destructive">{errors.addressLine1.message}</p>
          )}
        </div>

        <div className="space-y-2 md:col-span-2">
          <label htmlFor="address-line-2" className="text-sm font-medium">
            {t('siteForm.fields.addressLine2')}
          </label>
          <input
            id="address-line-2"
            placeholder={t('siteForm.placeholders.addressLine2')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...register('addressLine2')}
          />
        </div>

        <div className="space-y-2">
          <label htmlFor="city" className="text-sm font-medium">
            {t('siteForm.fields.city')}
          </label>
          <input
            id="city"
            placeholder={t('siteForm.placeholders.city')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...register('city')}
          />
          {errors.city && <p className="text-sm text-destructive">{errors.city.message}</p>}
        </div>

        <div className="space-y-2">
          <label htmlFor="state" className="text-sm font-medium">
            {t('siteForm.fields.state')}
          </label>
          <input
            id="state"
            placeholder={t('siteForm.placeholders.state')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...register('state')}
          />
          {errors.state && <p className="text-sm text-destructive">{errors.state.message}</p>}
        </div>

        <div className="space-y-2">
          <label htmlFor="postal-code" className="text-sm font-medium">
            {t('siteForm.fields.postalCode')}
          </label>
          <input
            id="postal-code"
            placeholder={t('siteForm.placeholders.postalCode')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...register('postalCode')}
          />
          {errors.postalCode && (
            <p className="text-sm text-destructive">{errors.postalCode.message}</p>
          )}
        </div>

        <div className="space-y-2">
          <label htmlFor="country" className="text-sm font-medium">
            {t('siteForm.fields.country')}
          </label>
          <input
            id="country"
            placeholder={t('siteForm.placeholders.country')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...register('country')}
          />
          {errors.country && (
            <p className="text-sm text-destructive">{errors.country.message}</p>
          )}
        </div>
      </div>

      <div className="rounded-md border bg-muted/20 p-4">
        <h3 className="text-sm font-semibold">{t('siteForm.primaryContact')}</h3>
        <div className="mt-4 grid gap-4 md:grid-cols-3">
          <div className="space-y-2">
            <label htmlFor="contact-name" className="text-sm font-medium">
              {t('common:labels.name')}
            </label>
            <input
              id="contact-name"
              placeholder={t('siteForm.placeholders.contactName')}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              {...register('contactName')}
            />
            {errors.contactName && (
              <p className="text-sm text-destructive">{errors.contactName.message}</p>
            )}
          </div>

          <div className="space-y-2">
            <label htmlFor="contact-email" className="text-sm font-medium">
              {t('siteForm.fields.email')}
            </label>
            <input
              id="contact-email"
              type="email"
              placeholder={t('siteForm.placeholders.contactEmail')}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              {...register('contactEmail')}
              aria-invalid={errors.contactEmail ? true : undefined}
              aria-describedby={errors.contactEmail ? 'contact-email-error' : undefined}
            />
            {errors.contactEmail && (
              <p id="contact-email-error" className="text-sm text-destructive">{errors.contactEmail.message}</p>
            )}
          </div>

          <div className="space-y-2">
            <label htmlFor="contact-phone" className="text-sm font-medium">
              {t('siteForm.fields.phone')}
            </label>
            <input
              id="contact-phone"
              placeholder={t('siteForm.placeholders.contactPhone')}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              {...register('contactPhone')}
            />
            {errors.contactPhone && (
              <p className="text-sm text-destructive">{errors.contactPhone.message}</p>
            )}
          </div>
        </div>
      </div>

      </LostAnswerFields>

      {lost && <LostAnswerNotice lost={lost} id={lostId} testId="site-form-lost" />}

      <div className="flex flex-col gap-3 sm:flex-row sm:justify-end">
        <button
          type="button"
          onClick={() => { if (!isLoading) onCancel?.(); }}
          aria-disabled={isLoading}
          className="h-11 w-full rounded-md border bg-background text-sm font-medium text-foreground transition hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60 sm:w-auto sm:px-6"
        >
          {t('common:actions.cancel')}
        </button>
        <button
          type="submit"
          data-testid="site-form-submit"
          // Not `disabled`: that would drop the focus while it saves.
          aria-disabled={isLoading}
          {...(lost && heldBy(lost, lostId))}
          className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60 sm:w-auto sm:px-6"
        >
          {isLoading ? t('common:states.saving') : resolvedSubmitLabel}
        </button>
      </div>
    </form>
  );
}
