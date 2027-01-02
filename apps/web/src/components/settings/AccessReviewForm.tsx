import { i18n } from '@/lib/i18n';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { useMemo, useState, useEffect } from 'react';
import { Dialog } from '../shared/Dialog';
import { useDiscardGuard } from './useDiscardGuard';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';

const createAccessReviewSchema = (t: TFunction) => z.object({
  name: z.string().min(1, t('accessReviewForm.reviewNameIsRequired')).max(255),
  description: z.string().optional(),
  /** Empty = the person who creates the review. */
  reviewerId: z.string(),
  dueDate: z.string().optional(),
  notifyReviewer: z.boolean().optional()
});

export type AccessReviewFormValues = z.infer<ReturnType<typeof createAccessReviewSchema>>;

type ReviewerOption = {
  id: string;
  name: string;
  email: string;
};

type AccessReviewFormProps = {
  isOpen: boolean;
  /** Who a review covers: the partner's own staff, or the people of one organization. */
  covers: 'partner' | 'organization';
  /** The people who can review, without the person who creates the review. */
  reviewers?: ReviewerOption[];
  reviewersError?: string;
  onSubmit?: (values: AccessReviewFormValues) => void | Promise<void>;
  onCancel?: () => void;
  loading?: boolean;
};

export default function AccessReviewForm({
  isOpen,
  covers,
  reviewers = [],
  reviewersError,
  onSubmit,
  onCancel,
  loading
}: AccessReviewFormProps) {
  const { t } = useTranslation('settings');
  const [step, setStep] = useState(0);
  const [reviewerQuery, setReviewerQuery] = useState('');
  const {
    register,
    handleSubmit,
    formState: { errors, isDirty, isSubmitting },
    reset,
    watch,
    trigger
  } = useForm<AccessReviewFormValues>({
    resolver: zodResolver(createAccessReviewSchema(t)),
    defaultValues: {
      name: '',
      description: '',
      reviewerId: '',
      dueDate: '',
      notifyReviewer: true
    }
  });

  const isLoading = useMemo(() => loading ?? isSubmitting, [loading, isSubmitting]);
  const reviewerId = watch('reviewerId');
  const steps = [t('accessReviewForm.basics'), t('accessReviewForm.reviewer'), t('accessReviewForm.deadline')];

  useEffect(() => {
    if (isOpen) {
      reset();
      setStep(0);
      setReviewerQuery('');
    }
  }, [isOpen, reset]);

  // The chosen reviewer stays in the list, so a search never hides the choice.
  const filteredReviewers = useMemo(() => {
    const normalized = reviewerQuery.trim().toLowerCase();
    if (!normalized) return reviewers;
    return reviewers.filter((reviewer) => {
      return (
        reviewer.id === reviewerId ||
        reviewer.name.toLowerCase().includes(normalized) ||
        reviewer.email.toLowerCase().includes(normalized)
      );
    });
  }, [reviewerId, reviewerQuery, reviewers]);

  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: isOpen && isDirty,
    busy: isLoading,
    onClose: () => onCancel?.()
  });

  const handleNext = async () => {
    if (step === 0) {
      const isValid = await trigger(['name']);
      if (!isValid) return;
    }
    setStep((current) => Math.min(current + 1, steps.length - 1));
  };

  const handleBack = () => {
    setStep((current) => Math.max(current - 1, 0));
  };

  if (!isOpen) return null;

  return (
    <>
      <Dialog open onClose={requestClose} title={t('accessReviewForm.createAccessReview')} alignTop dismissOnBackdrop={!isDirty} className="my-auto p-6">
        <div className="space-y-1">
          <h2 className="text-lg font-semibold">{t('accessReviewForm.createAccessReview')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('accessReviewForm.startANewAccessReviewToAuditUserPermissionsThisWillGener')}</p>
          <p className="text-sm" data-testid="access-review-covers">
            {covers === 'partner' ? t('accessReviewForm.coversPartnerStaff') : t('accessReviewForm.coversOrganization')}</p>
        </div>

        <form
          onSubmit={handleSubmit(async (values) => {
            await onSubmit?.(values);
          })}
          className="mt-6 space-y-5"
        >
          <div className="flex items-center justify-between text-sm text-muted-foreground">
            <span>
              {t('accessReviewForm.stepSummary', { current: step + 1, total: steps.length })}
            </span>
            <div className="flex items-center gap-2">
              {steps.map((label, index) => (
                <span
                  key={label}
                  className={
                    index === step
                      ? 'rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary'
                      : 'rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground'
                  }
                >
                  {label}
                </span>
              ))}
            </div>
          </div>

          {step === 0 && (
            <>
              <div className="space-y-2">
                <label htmlFor="review-name" className="text-sm font-medium">
                  {t('accessReviewForm.reviewName')}</label>
                <input
                  id="review-name"
                  placeholder={t('accessReviewForm.q12024AccessReview')}
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  {...register('name')}
                />
                {errors.name && (
                  <p className="text-sm text-destructive">{errors.name.message}</p>
                )}
              </div>

              <div className="space-y-2">
                <label htmlFor="review-description" className="text-sm font-medium">
                  {t('accessReviewForm.descriptionOptional')}</label>
                <textarea
                  id="review-description"
                  placeholder={t('accessReviewForm.describeThePurposeOfThisAccessReview')}
                  rows={3}
                  className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring resize-none"
                  {...register('description')}
                />
              </div>
            </>
          )}

          {step === 1 && (
            <>
              <div className="space-y-2">
                <p id="reviewer-label" className="text-sm font-medium">{t('accessReviewForm.reviewer')}</p>
                <p className="text-xs text-muted-foreground">{t('accessReviewForm.oneReviewer')}</p>
                <input
                  id="reviewer-search"
                  type="search"
                  placeholder={t('accessReviewForm.searchReviewers')}
                  aria-label={t('accessReviewForm.searchReviewers')}
                  value={reviewerQuery}
                  onChange={(event) => setReviewerQuery(event.target.value)}
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                />
                <div
                  role="radiogroup"
                  aria-labelledby="reviewer-label"
                  className="max-h-48 space-y-2 overflow-y-auto rounded-md border bg-muted/20 p-3"
                >
                  <label className="flex items-start gap-2 text-sm">
                    <input type="radio" value="" className="mt-1 h-4 w-4 border-muted-foreground" {...register('reviewerId')} />
                    <span className="font-medium text-foreground">{t('accessReviewForm.youDefault')}</span>
                  </label>
                  {filteredReviewers.map((reviewer) => (
                    <label key={reviewer.id} className="flex items-start gap-2 text-sm">
                      <input
                        type="radio"
                        value={reviewer.id}
                        className="mt-1 h-4 w-4 border-muted-foreground"
                        {...register('reviewerId')}
                      />
                      <span>
                        <span className="font-medium text-foreground">{reviewer.name}</span>
                        <span className="ml-2 text-xs text-muted-foreground">{reviewer.email}</span>
                      </span>
                    </label>
                  ))}
                  {reviewersError ? (
                    <p role="alert" className="text-sm text-destructive">{reviewersError}</p>
                  ) : filteredReviewers.length === 0 && reviewerQuery.trim() !== '' && (
                    <p className="text-sm text-muted-foreground">{t('accessReviewForm.noReviewersFound')}</p>
                  )}
                </div>
              </div>
            </>
          )}

          {step === 2 && (
            <>
              <div className="space-y-2">
                <label htmlFor="review-due-date" className="text-sm font-medium">
                  {t('accessReviewForm.deadline')}</label>
                <input
                  id="review-due-date"
                  type="date"
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  {...register('dueDate')}
                />
                <p className="text-xs text-muted-foreground">
                  {t('accessReviewForm.setADeadlineToKeepReviewersOnSchedule')}</p>
              </div>

              {/* The person who creates a review for themselves needs no e-mail about it. */}
              {reviewerId !== '' && (
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    {...register('notifyReviewer')}
                    className="h-4 w-4 rounded border-muted-foreground"
                  />
                  <span>{t('accessReviewForm.emailReviewerWhenTheReviewStarts')}</span>
                </label>
              )}
            </>
          )}

          <div className="flex flex-wrap items-center justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={requestClose}
              className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
            >
              {t('accessReviewForm.cancel')}</button>
            {step > 0 && (
              <button
                type="button"
                onClick={handleBack}
                disabled={isLoading}
                className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
              >
                {t('accessReviewForm.back')}</button>
            )}
            {step < steps.length - 1 && (
              <button
                type="button"
                onClick={handleNext}
                disabled={isLoading}
                className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {t('accessReviewForm.next')}</button>
            )}
            {step === steps.length - 1 && (
              <button
                type="submit"
                disabled={isLoading}
                className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isLoading ? t('accessReviewForm.creating') : t('accessReviewForm.createReview')}
              </button>
            )}
          </div>
        </form>
      </Dialog>
      {discardDialog}
    </>
  );
}
