import { i18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useMemo, useState } from 'react';
import { cn } from '@/lib/utils';
import { formatDate as formatLocaleDate } from '@/lib/dateTimeFormat';

export type AccessReviewStatus = 'pending' | 'in_progress' | 'completed';

export type AccessReview = {
  id: string;
  name: string;
  description?: string;
  status: AccessReviewStatus;
  reviewerId?: string;
  reviewerName?: string;
  dueDate?: string;
  createdAt: string;
  completedAt?: string;
};

type AccessReviewListProps = {
  reviews: AccessReview[];
  /** Left out when the person may not create a review. */
  onCreateNew?: () => void;
  onViewReview?: (review: AccessReview) => void;
};

const statusStyles: Record<AccessReviewStatus, string> = {
  pending: 'bg-warning/15 text-warning-ink',
  in_progress: 'bg-info/15 text-info',
  completed: 'bg-success/15 text-success-ink'
};

const statusLabelKeys: Record<AccessReviewStatus, string> = {
  pending: 'accessReviewList.pending',
  in_progress: 'accessReviewList.inProgress',
  completed: 'accessReviewList.completed'
};

const dayMs = 1000 * 60 * 60 * 24;

function formatDate(dateString: string): string {
  return formatLocaleDate(dateString, { year: 'numeric', month: 'short', day: 'numeric' });
}

// Due dates are date-only values stored as UTC midnight; format in UTC so a
// US-timezone browser doesn't show the previous day (matches AccessReviewPage, #7805).
function formatDueDate(dateString: string): string {
  return formatLocaleDate(dateString, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/**
 * Calendar days from today, in the time zone of the person, to a due date: 0 on
 * the day itself, negative once it is past, null when it is not a date. The due
 * date is a day without a time, stored as UTC midnight.
 */
export function calendarDaysUntil(dueDate: string): number | null {
  const due = new Date(dueDate);
  if (Number.isNaN(due.getTime())) return null;
  const now = new Date();
  const dueDay = Date.UTC(due.getUTCFullYear(), due.getUTCMonth(), due.getUTCDate());
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return (dueDay - today) / dayMs;
}

function getDueStatus(dueDate?: string): { label: string; isOverdue: boolean } {
  if (!dueDate) {
    return { label: i18n.t('settings:accessReviewList.noDeadline'), isOverdue: false };
  }
  const remainingDays = calendarDaysUntil(dueDate);
  if (remainingDays === null) {
    return { label: i18n.t('settings:accessReviewList.noDeadline'), isOverdue: false };
  }
  if (remainingDays < 0) {
    return { label: i18n.t('settings:accessReviewList.daysOverdue', { count: -remainingDays }), isOverdue: true };
  }
  if (remainingDays === 0) {
    return { label: i18n.t('settings:accessReviewList.dueToday'), isOverdue: false };
  }
  return { label: i18n.t('settings:accessReviewList.daysRemaining', { count: remainingDays }), isOverdue: false };
}

export default function AccessReviewList({
  reviews,
  onCreateNew,
  onViewReview
}: AccessReviewListProps) {
  const { t } = useTranslation('settings');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<AccessReviewStatus | 'all'>('all');

  const filteredReviews = useMemo(() => {
    let result = reviews;

    // Filter by status
    if (statusFilter !== 'all') {
      result = result.filter((review) => review.status === statusFilter);
    }

    // Filter by search query
    const normalized = query.trim().toLowerCase();
    if (normalized) {
      result = result.filter((review) => {
        return (
          review.name.toLowerCase().includes(normalized) ||
          review.description?.toLowerCase().includes(normalized) ||
          review.reviewerName?.toLowerCase().includes(normalized)
        );
      });
    }

    return result;
  }, [query, reviews, statusFilter]);

  return (
    <div className="space-y-4 rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{t('accessReviewList.accessReviews')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('accessReviewList.periodicallyReviewUserAccessAndPermissionsToMaintainSecu')}</p>
        </div>
        {onCreateNew && (
        <button
          type="button"
          onClick={onCreateNew}
          className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          {t('accessReviewList.newReview')}</button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="flex-1 min-w-[220px]">
          <label htmlFor="review-search" className="sr-only">
            {t('accessReviewList.searchReviews')}</label>
          <input
            id="review-search"
            type="search"
            placeholder={t('accessReviewList.searchByNameOrDescription')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as AccessReviewStatus | 'all')}
          className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        >
          <option value="all">{t('accessReviewList.allStatuses')}</option>
          <option value="pending">{t('accessReviewList.pending')}</option>
          <option value="in_progress">{t('accessReviewList.inProgress')}</option>
          <option value="completed">{t('accessReviewList.completed')}</option>
        </select>
        <div className="text-sm text-muted-foreground">
          {t('accessReviewList.countSummary', { shown: filteredReviews.length, total: reviews.length })}</div>
      </div>

      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full border-collapse text-left text-sm">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3">{t('accessReviewList.name')}</th>
              <th className="px-4 py-3">{t('accessReviewList.status')}</th>
              <th className="px-4 py-3">{t('accessReviewList.reviewer')}</th>
              <th className="px-4 py-3">{t('accessReviewList.dueDate')}</th>
              <th className="px-4 py-3">{t('accessReviewList.created')}</th>
              <th className="px-4 py-3 text-right">{t('accessReviewList.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {filteredReviews.map((review) => (
              <tr key={review.id} className="border-t">
                <td className="px-4 py-3">
                  <div>
                    <span className="font-medium">{review.name}</span>
                    {review.description && (
                      <p className="text-xs text-muted-foreground truncate max-w-xs">
                        {review.description}
                      </p>
                    )}
                  </div>
                </td>
                <td className="px-4 py-3">
                  <span
                    className={cn(
                      'inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium',
                      statusStyles[review.status]
                    )}
                  >
                    {t(/* i18n-dynamic */ statusLabelKeys[review.status])}
                  </span>
                </td>
                <td className="px-4 py-3 text-muted-foreground">
                  {review.reviewerName || '-'}
                </td>
                <td
                  className={cn(
                    'px-4 py-3 text-muted-foreground',
                    review.dueDate && review.status !== 'completed' && getDueStatus(review.dueDate).isOverdue
                      ? 'text-destructive font-medium'
                      : ''
                  )}
                >
                  <div>
                    <span>{review.dueDate ? formatDueDate(review.dueDate) : '-'}</span>
                    {review.dueDate && review.status !== 'completed' && (
                      <p
                        className={cn(
                          'text-xs',
                          getDueStatus(review.dueDate).isOverdue
                            ? 'text-destructive'
                            : 'text-muted-foreground'
                        )}
                      >
                        {getDueStatus(review.dueDate).label}
                      </p>
                    )}
                  </div>
                </td>
                <td className="px-4 py-3 text-muted-foreground">
                  {formatDate(review.createdAt)}
                </td>
                <td className="px-4 py-3 text-right">
                  <button
                    type="button"
                    onClick={() => onViewReview?.(review)}
                    className="text-sm font-medium text-primary hover:underline"
                  >
                    {review.status === 'completed' ? t('accessReviewList.view') : t('accessReviewList.review')}
                  </button>
                </td>
              </tr>
            ))}
            {filteredReviews.length === 0 && (
              <tr className="border-t">
                <td className="px-4 py-8 text-center text-sm text-muted-foreground" colSpan={6}>
                  {t('accessReviewList.noAccessReviewsMatchYourCriteria')}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
