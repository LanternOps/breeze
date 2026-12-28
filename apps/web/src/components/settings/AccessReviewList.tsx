import { i18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useCallback, useMemo } from 'react';
import { cn } from '@/lib/utils';
import { formatDate as formatLocaleDate } from '@/lib/dateTimeFormat';
import { UserLink } from '../remote/UserLink';
import { FilterSelect } from '../shared/FilterSelect';
import { SearchBox } from '../shared/filter/SearchBox';
import { ObjectList, type ListColumn, type ListSource } from '../shared/list';
import type { ListQueryState, ObjectAction } from '../shared/list/types';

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
  onViewReview?: (review: AccessReview) => void;
  /** The completed reviews: their completion day instead of a status, the newest first, and their report. */
  history?: { onReport: (review: AccessReview) => void; reporting: boolean };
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

const REVIEWS_LIST_ID = 'settings.access-reviews';
const HISTORY_LIST_ID = 'settings.access-review-history';
const LIST_COLUMNS = ['name', 'status', 'reviewer', 'dueDate', 'created'];
const HISTORY_COLUMNS = ['name', 'completed', 'reviewer', 'dueDate'];
const reviewId = (review: AccessReview) => review.id;
const reviewName = (review: AccessReview) => review.name;
const isStatus = (value: string | null | undefined): value is AccessReviewStatus => !!value && Object.hasOwn(statusLabelKeys, value);

export default function AccessReviewList({ reviews, onViewReview, history }: AccessReviewListProps) {
  const { t } = useTranslation('settings');
  const isHistory = history !== undefined;

  const matches = useCallback((review: AccessReview, state: ListQueryState) => {
    const wanted = state.search.trim().toLowerCase();
    return [review.name, review.description, review.reviewerName].some((text) => text?.toLowerCase().includes(wanted))
      && (!isStatus(state.cls) || review.status === state.cls);
  }, []);
  const source = useMemo<ListSource<AccessReview, never>>(() => ({ kind: 'static', rows: reviews, matches }), [reviews, matches]);

  const columns = useMemo<ListColumn<AccessReview>[]>(() => {
    const statusLabel = (review: AccessReview) => (isStatus(review.status) ? t(/* i18n-dynamic */ statusLabelKeys[review.status]) : review.status);
    const all: ListColumn<AccessReview>[] = [
      {
        id: 'name',
        label: isHistory ? t('accessReviewPage.campaign') : t('accessReviewList.name'),
        cell: (review) => (
          <span className="block min-w-0">
            <span className="font-medium">{review.name}</span>
            {review.description && <span className="block max-w-xs truncate text-xs text-muted-foreground">{review.description}</span>}
          </span>
        ),
        sortKey: 'name',
        exportValue: reviewName,
        locked: true,
        card: 'title',
      },
      {
        id: 'status',
        label: t('accessReviewList.status'),
        cell: (review) => (
          <span className={cn('inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium', statusStyles[review.status])}>
            {statusLabel(review)}
          </span>
        ),
        sortKey: 'status',
        exportValue: statusLabel,
      },
      {
        id: 'completed',
        label: t('accessReviewList.completed'),
        cell: (review) => (review.completedAt ? formatDate(review.completedAt) : '—'),
        sortKey: 'completed',
        exportValue: (review) => review.completedAt ?? null,
      },
      {
        id: 'reviewer',
        label: t('accessReviewList.reviewer'),
        cell: (review) => (review.reviewerName ? <UserLink id={review.reviewerId} name={review.reviewerName} /> : t('accessReviewPage.unassigned')),
        sortKey: 'reviewer',
        exportValue: (review) => review.reviewerName ?? null,
      },
      {
        id: 'dueDate',
        label: t('accessReviewList.dueDate'),
        cell: (review) => {
          if (!review.dueDate) return '—';
          // A finished review is not late, however long ago it was due.
          const due = review.status === 'completed' ? null : getDueStatus(review.dueDate);
          return (
            <span className={cn('block', due?.isOverdue && 'font-medium text-destructive')}>
              {formatDueDate(review.dueDate)}
              {due && <span className="block text-xs">{due.label}</span>}
            </span>
          );
        },
        sortKey: 'dueDate',
        exportValue: (review) => review.dueDate ?? null,
      },
      {
        id: 'created',
        label: t('accessReviewList.created'),
        cell: (review) => formatDate(review.createdAt),
        sortKey: 'created',
        exportValue: (review) => review.createdAt,
      },
    ];
    return all.filter((column) => (isHistory ? HISTORY_COLUMNS : LIST_COLUMNS).includes(column.id));
  }, [t, isHistory]);

  const on = (act: (review: AccessReview) => void): ObjectAction<AccessReview, never>['run'] => async (targets) => {
    const review = targets.mode === 'ids' ? reviews.find((row) => row.id === targets.ids[0]) : undefined;
    if (review) act(review);
  };
  const actions: ObjectAction<AccessReview, never>[] = [];
  if (onViewReview) {
    actions.push({
      id: 'open',
      label: t('accessReviewList.view'),
      rowLabel: (review) => (review.status === 'completed' ? t('accessReviewList.view') : t('accessReviewList.review')),
      appliesTo: () => true,
      run: on(onViewReview),
      surfaces: ['row'],
      primary: true,
    });
  }
  if (history) {
    actions.push({
      id: 'report',
      label: t('accessReviewPage.report'),
      blockedReason: history.reporting ? t('accessReviewPage.generating') : undefined,
      appliesTo: () => true,
      run: on(history.onReport),
      surfaces: ['row'],
    });
  }

  return (
    <ObjectList<AccessReview, never>
      listId={isHistory ? HISTORY_LIST_ID : REVIEWS_LIST_ID}
      hashPrefix={isHistory ? 'history' : undefined}
      label={isHistory ? t('accessReviewPage.reviewHistory') : t('accessReviewList.accessReviews')}
      object={t('accessReviewList.object')}
      columns={columns}
      defaultColumns={isHistory ? HISTORY_COLUMNS : LIST_COLUMNS}
      defaultSort={isHistory ? { key: 'completed', dir: 'desc' } : undefined}
      source={source}
      getRowId={reviewId}
      getRowLabel={reviewName}
      rowSelection={false}
      actions={actions}
      toolbar={isHistory ? undefined : (api) => (
        <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
          <div className="flex h-10 w-full items-center rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring sm:w-96">
            <SearchBox value={api.search} onChange={api.setSearch} scope={t('accessReviewList.searchByNameOrDescription')} testId="access-reviews-search" />
          </div>
          <FilterSelect
            label={t('accessReviewList.status')}
            value={isStatus(api.cls) ? api.cls : 'all'}
            onChange={(event) => api.setClass(event.target.value === 'all' ? null : event.target.value)}
            className="w-full sm:w-44"
          >
            <option value="all">{t('accessReviewList.allStatuses')}</option>
            <option value="pending">{t('accessReviewList.pending')}</option>
            <option value="in_progress">{t('accessReviewList.inProgress')}</option>
            <option value="completed">{t('accessReviewList.completed')}</option>
          </FilterSelect>
        </div>
      )}
      states={{
        empty: (
          <p className="py-6 text-center text-sm text-muted-foreground">
            {isHistory ? t('accessReviewPage.noCompletedAccessReviewCampaignsYet') : t('accessReviewList.empty')}
          </p>
        ),
      }}
      testId={isHistory ? 'access-review-history' : 'access-reviews'}
    />
  );
}
