import { i18n } from '@/lib/i18n';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { cn, widthPercentClass } from '@/lib/utils';
import { useJwtClaims } from '@/lib/authScope';
import { handleActionError, runAction } from '@/lib/runAction';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { usePermissions } from '@/lib/permissions';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { PageHeader } from '../shared/PageHeader';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import AccessReviewList, { calendarDaysUntil, type AccessReview } from './AccessReviewList';
import { useDiscardGuard } from './useDiscardGuard';
import AccessReviewForm, { type AccessReviewFormValues } from './AccessReviewForm';
import { formatDate as formatLocaleDate } from '@/lib/dateTimeFormat';
import { asList } from '@/lib/asList';
import { csvRow } from '@/lib/csvExport';
import { showToast } from '@/components/shared/Toast';
import { requestReviewerNotification, type NotifyFallbackReason } from '@/lib/accessReviewNotify';

type AccessReviewDecision = 'pending' | 'approved' | 'revoked';

type AccessReviewItem = {
  id: string;
  userId: string;
  userName: string;
  userEmail: string;
  roleId: string;
  roleName: string;
  decision: AccessReviewDecision;
  notes?: string;
  reviewedAt?: string;
  permissions?: string[];
  lastActiveAt?: string | null;
  /** Decided by the user it is about, under the single-admin exception. */
  selfDecided?: boolean;
};

/**
 * How the viewer's own item may be decided (server-computed; PATCH enforces).
 * 'blocked': another admin can decide it, so the viewer may not.
 * 'single_admin_exception': nobody else can, so the viewer may, and the
 * decision is recorded as a self-decision. null: no own item in an open review.
 */
type SelfDecisionGate = 'blocked' | 'single_admin_exception' | null;

type AccessReviewDetail = AccessReview & {
  items: AccessReviewItem[];
  viewer?: { userId: string; selfDecision: SelfDecisionGate };
};

/** True when the viewer may not decide this item (it is their own and another admin can). */
function isOwnItemBlocked(review: AccessReviewDetail, item: AccessReviewItem): boolean {
  return (
    review.viewer?.userId === item.userId && review.viewer.selfDecision !== 'single_admin_exception'
  );
}

/**
 * User-facing message for a failed decision PATCH: the localized `errors:<CODE>`
 * string when the API sent a known code (e.g. ACCESS_REVIEW_SELF_DECISION),
 * else the API's `error` prose, else `fallback`. Same precedence as runAction.
 */
export async function decisionErrorMessage(response: Response, fallback: string): Promise<string> {
  let body: { error?: unknown; code?: unknown } | null = null;
  try {
    body = (await response.json()) as { error?: unknown; code?: unknown };
  } catch {
    return fallback;
  }
  if (typeof body?.code === 'string' && i18n.exists(`errors:${body.code}`)) {
    return i18n.t(/* i18n-dynamic */ `errors:${body.code}`);
  }
  return typeof body?.error === 'string' && body.error ? body.error : fallback;
}

type ModalMode = 'closed' | 'create' | 'review';

type ReviewerOption = {
  id: string;
  name: string;
  email: string;
};

type DeadlineStatus = {
  label: string;
  isOverdue: boolean;
};

const decisionStyles: Record<AccessReviewDecision, string> = {
  pending: 'bg-warning/15 text-warning-ink',
  approved: 'bg-success/15 text-success-ink',
  revoked: 'bg-destructive/15 text-destructive-ink'
};

const decisionLabelKeys: Record<AccessReviewDecision, string> = {
  pending: 'accessReviewPage.pending',
  approved: 'accessReviewPage.approved',
  revoked: 'accessReviewPage.revoked'
};

const reviewStatusLabelKeys: Record<AccessReview['status'], string> = {
  pending: 'accessReviewPage.pending',
  in_progress: 'accessReviewPage.inProgress',
  completed: 'accessReviewPage.completed'
};

const dayMs = 1000 * 60 * 60 * 24;

function formatDate(dateString?: string | null): string {
  if (!dateString) return '-';
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return '-';
  // Due dates are date-only values stored as UTC midnight; format in UTC so a
  // US-timezone browser doesn't show the previous day (#7805).
  return formatLocaleDate(date, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/** A moment, in the day of the person who reads it; a due date is a calendar day and goes through `formatDate`. */
function formatMomentDay(at: string): string {
  return formatLocaleDate(at, { year: 'numeric', month: 'short', day: 'numeric', fallback: '-' });
}

function formatRelativeDate(dateString?: string | null): string {
  if (!dateString) return i18n.t('settings:accessReviewPage.never');
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return '-';
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  if (diffMs < dayMs) return i18n.t('settings:accessReviewPage.today');
  const days = Math.floor(diffMs / dayMs);
  if (days < 7) return i18n.t('settings:accessReviewPage.daysAgo', { count: days });
  return formatDate(dateString);
}

function getDeadlineStatus(dueDate?: string | null): DeadlineStatus {
  if (!dueDate) {
    return { label: i18n.t('settings:accessReviewPage.noDeadline'), isOverdue: false };
  }
  const remainingDays = calendarDaysUntil(dueDate);
  if (remainingDays === null) {
    return { label: i18n.t('settings:accessReviewPage.noDeadline'), isOverdue: false };
  }
  if (remainingDays < 0) {
    return {
      label: i18n.t('settings:accessReviewPage.daysOverdue', { count: -remainingDays }),
      isOverdue: true
    };
  }
  if (remainingDays === 0) {
    return { label: i18n.t('settings:accessReviewPage.dueToday'), isOverdue: false };
  }
  return {
    label: i18n.t('settings:accessReviewPage.daysRemaining', { count: remainingDays }),
    isOverdue: false
  };
}

function buildReviewCsv(review: AccessReviewDetail, t: TFunction): string {
  const rows: string[][] = [
    ['Review Name', review.name],
    ['Status', review.status],
    ['Due Date', review.dueDate ? formatDate(review.dueDate) : ''],
    ['']
  ];

  rows.push(['User', 'Email', 'Role', 'Permissions', 'Last login', 'Decision', 'Notes', 'Reviewed At', 'Self-Decided']);

  review.items.forEach((item) => {
    rows.push([
      item.userName,
      item.userEmail,
      item.roleName,
      (item.permissions ?? []).join(' | '),
      item.lastActiveAt ? formatDate(item.lastActiveAt) : i18n.t('settings:accessReviewPage.never'),
      t(/* i18n-dynamic */ decisionLabelKeys[item.decision]),
      item.notes ?? '',
      item.reviewedAt ? formatDate(item.reviewedAt) : '',
      item.selfDecided ? 'Yes (single-admin exception)' : 'No'
    ]);
  });

  return rows.map(csvRow).join('\n');
}

export default function AccessReviewPage() {
  const { t } = useTranslation('settings');
  const [reviews, setReviews] = useState<AccessReview[]>([]);
  const [selectedReview, setSelectedReview] = useState<AccessReviewDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const jwt = useJwtClaims();
  const { can } = usePermissions();
  const canWrite = can('users', 'write');
  const [confirmingComplete, setConfirmingComplete] = useState(false);
  const [modalMode, setModalMode] = useState<ModalMode>('closed');
  const [submitting, setSubmitting] = useState(false);
  const [reviewers, setReviewers] = useState<ReviewerOption[]>([]);
  const ownUserId = useAuthStore((state) => state.user?.id);
  const otherReviewers = useMemo(() => reviewers.filter((reviewer) => reviewer.id !== ownUserId), [ownUserId, reviewers]);
  const [reviewersError, setReviewersError] = useState<string>();
  const [decisionFilter, setDecisionFilter] = useState<AccessReviewDecision | 'all'>('all');
  const [selectedItemIds, setSelectedItemIds] = useState<string[]>([]);
  const [itemNotes, setItemNotes] = useState<Record<string, string>>({});
  const [bulkReason, setBulkReason] = useState('');
  const openReviewRef = useRef<AccessReviewDetail | null>(null);
  openReviewRef.current = selectedReview;
  // The newest read of details wins, and closing a window ends the ones before.
  const detailRequestRef = useRef(0);
  const openingReviewIdRef = useRef<string>(undefined);
  const [expandedItemIds, setExpandedItemIds] = useState<string[]>([]);
  const [notifying, setNotifying] = useState(false);
  const [reporting, setReporting] = useState(false);

  // A quiet read keeps the page, and an open review, on screen.
  // An older answer never replaces a newer one.
  const listReadRef = useRef(0);
  const fetchReviews = useCallback(async ({ quiet = false }: { quiet?: boolean } = {}) => {
    const read = ++listReadRef.current;
    try {
      // A quiet read follows something else, whose message stays.
      if (!quiet) {
        setLoading(true);
        setError(undefined);
      }
      setLoadError(null);
      const response = await fetchWithAuth('/access-reviews');
      if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
      const result = await response.json();
      if (read !== listReadRef.current) return;
      const rows: AccessReview[] = result.data ?? [];
      setReviews(rows);
      // The first decision starts the review; its status is the server's to say.
      setSelectedReview((open) => {
        const row = open && rows.find((review) => review.id === open.id);
        return row && row.status !== open.status ? { ...open, status: row.status } : open;
      });
    } catch (err) {
      if (read === listReadRef.current) setLoadError(loadErrorFromThrown(err));
    } finally {
      if (read === listReadRef.current) setLoading(false);
    }
  }, []);

  const fetchReviewers = useCallback(async () => {
    try {
      setReviewersError(undefined);
      const response = await fetchWithAuth('/users');
      if (!response.ok) {
        throw new Error(t('accessReviewPage.failedToFetchReviewers'));
      }
      const data = await response.json();
      const users = asList(data, 'users');
      setReviewers(
        users.map((user: ReviewerOption) => ({
          id: user.id,
          name: user.name,
          email: user.email
        }))
      );
    } catch (err) {
      setReviewersError(err instanceof Error ? err.message : t('accessReviewPage.anErrorOccurred'));
    }
  }, []);

  const fetchReviewDetail = useCallback(async (reviewId: string) => {
    const request = ++detailRequestRef.current;
    openingReviewIdRef.current = reviewId;
    try {
      setError(undefined);
      const response = await fetchWithAuth(`/access-reviews/${reviewId}`);
      if (!response.ok) {
        throw new Error(t('accessReviewPage.failedToFetchReviewDetails'));
      }
      const result = await response.json();
      if (request !== detailRequestRef.current) return;
      setSelectedReview(result);
      setModalMode('review');
      setItemNotes(
        Object.fromEntries(
          (result.items ?? []).map((item: AccessReviewItem) => [item.id, item.notes ?? ''])
        )
      );
      setSelectedItemIds([]);
      setBulkReason('');
      setDecisionFilter('all');
    } catch (err) {
      if (request !== detailRequestRef.current) return;
      setError(err instanceof Error ? err.message : t('accessReviewPage.anErrorOccurred'));
    } finally {
      if (request === detailRequestRef.current) openingReviewIdRef.current = undefined;
    }
  }, []);

  /**
   * Read the open review again without touching what the person set up in it:
   * other admins decide too. False when the rows could not be read.
   */
  const refreshOpenReview = useCallback(async (reviewId: string): Promise<boolean> => {
    // Opened again while the decision was being saved: that read may be older than it.
    if (openingReviewIdRef.current === reviewId) {
      await fetchReviewDetail(reviewId);
      return true;
    }
    if (openReviewRef.current?.id !== reviewId) return true;
    const request = ++detailRequestRef.current;
    let fresh: AccessReviewDetail;
    try {
      const response = await fetchWithAuth(`/access-reviews/${reviewId}`);
      if (!response.ok) return false;
      fresh = await response.json();
      if (!Array.isArray(fresh.items)) return false;
    } catch {
      return false;
    }
    const shown = openReviewRef.current;
    if (request !== detailRequestRef.current || shown?.id !== reviewId) return true;

    // The server sends the rows in no fixed order; the ones on screen keep theirs.
    const place = new Map(shown.items.map((item, index) => [item.id, index]));
    const items = [...fresh.items].sort(
      (a, b) => (place.get(a.id) ?? shown.items.length) - (place.get(b.id) ?? shown.items.length)
    );
    setSelectedReview({ ...fresh, items });
    // A reason that was typed stays. One that was not follows the server, or the
    // next decision would put the old one back.
    const before = new Map(shown.items.map((item) => [item.id, item.notes ?? '']));
    setItemNotes((prev) => ({
      ...prev,
      ...Object.fromEntries(
        items
          .filter((item) => (prev[item.id] ?? '') === (before.get(item.id) ?? ''))
          .map((item) => [item.id, item.notes ?? ''])
      )
    }));
    return true;
  }, [fetchReviewDetail]);

  useEffect(() => {
    fetchReviews();
    fetchReviewers();
  }, [fetchReviews, fetchReviewers]);

  const handleCreateNew = () => {
    detailRequestRef.current++;
    openingReviewIdRef.current = undefined;
    setModalMode('create');
  };

  const handleViewReview = (review: AccessReview) => {
    fetchReviewDetail(review.id);
  };

  const handleCloseModal = () => {
    detailRequestRef.current++;
    openingReviewIdRef.current = undefined;
    setError(undefined);
    setModalMode('closed');
    setSelectedReview(null);
    setSelectedItemIds([]);
    setItemNotes({});
    setBulkReason('');
    setDecisionFilter('all');
    setExpandedItemIds([]);
  };

  // A typed reason that was not saved with a decision goes with the window.
  const reasonsTyped = selectedReview !== null && (
    bulkReason !== '' ||
    selectedReview.items.some((item) => (itemNotes[item.id] ?? '') !== (item.notes ?? ''))
  );
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: reasonsTyped, onClose: handleCloseModal });

  const handleNotifyReviewers = useCallback(
    async (context: { id: string; name: string; dueDate?: string; reviewerId?: string | null; created?: boolean }) => {
      if (!context.id) return false;
      setNotifying(true);
      setError(undefined);
      try {
        const outcome = await requestReviewerNotification(fetchWithAuth, context.id);

        if (outcome.emailed) {
          showToast({ type: 'success', message: t('accessReviewPage.reviewersEmailed') });
          return true;
        }

        if (outcome.reason === 'rejected') {
          throw new Error(outcome.message);
        }

        const fallbackReasonKeys: Record<NotifyFallbackReason, string> = {
          email_not_configured: 'accessReviewPage.fallbackEmailNotConfigured',
          no_reviewer_email: 'accessReviewPage.fallbackNoReviewerEmail',
          send_failed: 'accessReviewPage.fallbackSendFailed',
          request_failed: 'accessReviewPage.fallbackRequestFailed'
        };

        const reviewerEmail = reviewers.find((reviewer) => reviewer.id === context.reviewerId)?.email;

        if (!reviewerEmail) {
          throw new Error(
            `${t(/* i18n-dynamic */ fallbackReasonKeys[outcome.reason])} ${t('accessReviewPage.noReviewerEmailsAvailableForNotifications')}`
          );
        }

        if (typeof window !== 'undefined') {
          const subject = encodeURIComponent(t('accessReviewPage.emailSubject', { name: context.name }));
          const dueLabel = context.dueDate
            ? t('accessReviewPage.emailDeadline', { date: formatDate(context.dueDate) })
            : t('accessReviewPage.noDeadlineSet');
          const body = encodeURIComponent(
            t('accessReviewPage.emailBody', { name: context.name, dueLabel })
          );
          showToast({
            type: 'warning',
            message: t('accessReviewPage.fallbackToMailClient', { reason: t(/* i18n-dynamic */ fallbackReasonKeys[outcome.reason]) })
          });
          window.location.href = `mailto:${reviewerEmail}?subject=${subject}&body=${body}`;
          return true;
        }

        throw new Error(t('accessReviewPage.unableToLaunchEmailNotification'));
      } catch (err) {
        // Sticky, and outside the window, which closes after a review was created.
        const reason = err instanceof Error ? err.message : t('accessReviewPage.anErrorOccurred');
        showToast({
          type: 'error',
          message: context.created ? t('accessReviewPage.createdButNotNotified') : t('accessReviewPage.reviewerNotNotified'),
          detail: reason,
          duration: 0
        });
        return false;
      } finally {
        setNotifying(false);
      }
    },
    [reviewers, t]
  );

  const handleCreateSubmit = async (values: AccessReviewFormValues) => {
    setSubmitting(true);
    try {
      const result = await runAction<{ id: string }>({
        request: () => fetchWithAuth('/access-reviews', {
          method: 'POST',
          body: JSON.stringify({
            name: values.name,
            description: values.description,
            dueDate: values.dueDate ? new Date(values.dueDate).toISOString() : undefined,
            reviewerId: values.reviewerId || undefined
          })
        }),
        errorFallback: t('accessReviewPage.failedToCreateAccessReview'),
        successMessage: t('accessReviewPage.reviewCreated')
      });

      if (values.notifyReviewer && values.reviewerId) {
        await handleNotifyReviewers({
          id: result.id,
          name: values.name,
          dueDate: values.dueDate,
          reviewerId: values.reviewerId,
          created: true
        });
      }

      await fetchReviews({ quiet: true });
      handleCloseModal();
    } catch (err) {
      handleActionError(err, t('accessReviewPage.failedToCreateAccessReview'));
    } finally {
      setSubmitting(false);
    }
  };

  /** Put what the server saved for one person into the open review; nothing else moves. */
  const applyDecision = (reviewId: string, itemId: string, saved: Partial<AccessReviewItem>) => {
    setSelectedReview((open) =>
      open?.id === reviewId
        ? {
            ...open,
            items: open.items.map((item) =>
              item.id === itemId
                ? {
                    ...item,
                    decision: saved.decision ?? item.decision,
                    notes: saved.notes ?? undefined,
                    reviewedAt: saved.reviewedAt,
                    selfDecided: saved.selfDecided
                  }
                : item
            )
          }
        : open
    );
    // Decided: the next decision for the selection is not about this person.
    setSelectedItemIds((prev) => prev.filter((id) => id !== itemId));
  };

  /** The reason goes into the window of its review, or into a toast once that is closed. */
  const showDecisionError = (review: AccessReviewDetail, err: unknown) => {
    const reason = err instanceof Error ? err.message : t('accessReviewPage.anErrorOccurred');
    if (openReviewRef.current?.id === review.id) setError(reason);
    else showToast({ type: 'error', message: t('accessReviewPage.failedToUpdateDecision'), detail: `${review.name}: ${reason}` });
  };

  /** After a decision, saved or refused: the rows, then the list with the status. */
  const readAfterDecision = async (review: AccessReviewDetail, refusal?: { reason: unknown }) => {
    const read = await refreshOpenReview(review.id);
    await fetchReviews({ quiet: true });
    if (refusal) showDecisionError(review, refusal.reason);
    else if (!read && openReviewRef.current?.id === review.id) setError(t('accessReviewPage.savedButNotReadAgain'));
  };

  const handleUpdateDecision = async (
    itemId: string,
    decision: AccessReviewDecision,
    notes?: string
  ) => {
    if (!selectedReview) return;
    const review = selectedReview;

    setSubmitting(true);
    setError(undefined);
    let refusal: { reason: unknown } | undefined;
    try {
      const response = await fetchWithAuth(
        `/access-reviews/${review.id}/items/${itemId}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ decision, notes })
        }
      );

      if (!response.ok) {
        throw new Error(await decisionErrorMessage(response, t('accessReviewPage.failedToUpdateDecision')));
      }

      applyDecision(review.id, itemId, await response.json());
    } catch (reason) {
      refusal = { reason };
    }
    await readAfterDecision(review, refusal);
    setSubmitting(false);
  };

  const handleBulkDecision = async (decision: AccessReviewDecision) => {
    if (!selectedReview || shownSelectedIds.length === 0) return;

    // Never send the viewer's own item when another admin must decide it — the
    // server would refuse it and fail the whole batch.
    const decidableIds = shownSelectedIds.filter((itemId) => {
      const item = selectedReview.items.find((i) => i.id === itemId);
      return !item || !isOwnItemBlocked(selectedReview, item);
    });
    if (decidableIds.length === 0) return;

    const review = selectedReview;
    setSubmitting(true);
    setError(undefined);
    // Every answer is waited for: the ones that were saved show as saved, and
    // the refused ones stay selected with their reason.
    const outcomes = await Promise.allSettled(
      decidableIds.map(async (itemId) => {
        const notes = bulkReason || itemNotes[itemId];
        const response = await fetchWithAuth(
          `/access-reviews/${review.id}/items/${itemId}`,
          {
            method: 'PATCH',
            body: JSON.stringify({ decision, notes })
          }
        );

        if (!response.ok) {
          throw new Error(await decisionErrorMessage(response, t('accessReviewPage.failedToUpdateDecision')));
        }
        const saved: Partial<AccessReviewItem> = await response.json();
        applyDecision(review.id, itemId, saved);
        setItemNotes((prev) => ({ ...prev, [itemId]: saved.notes ?? '' }));
      })
    );

    const refused = outcomes.find((outcome) => outcome.status === 'rejected');
    if (!refused && openReviewRef.current?.id === review.id) setBulkReason('');
    await readAfterDecision(review, refused);
    setSubmitting(false);
  };

  const handleGenerateReport = useCallback(
    async (review?: AccessReviewDetail | AccessReview) => {
      const reviewId = review?.id ?? selectedReview?.id;
      if (!reviewId) return;

      setReporting(true);
      try {
        let detail = review as AccessReviewDetail | null;
        if (!detail?.items) {
          const response = await fetchWithAuth(`/access-reviews/${reviewId}`);
          if (!response.ok) {
            throw new Error(t('accessReviewPage.failedToFetchReviewForReport'));
          }
          detail = await response.json();
        }

        if (!detail) {
          throw new Error(t('accessReviewPage.failedToFetchReviewDetailsForReport'));
        }
        const csv = buildReviewCsv(detail, t);
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `access-review-${detail.name.toLowerCase().replace(/\s+/g, '-')}.csv`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
      } catch (err) {
        setError(err instanceof Error ? err.message : t('accessReviewPage.anErrorOccurred'));
      } finally {
        setReporting(false);
      }
    },
    [selectedReview, t]
  );

  const handleCompleteReview = async () => {
    if (!selectedReview) return;

    const pendingItems = selectedReview.items.filter((item) => item.decision === 'pending');
    if (pendingItems.length > 0) {
      setError(t('accessReviewPage.pleaseReviewAllItemsBeforeCompleting'));
      return;
    }

    const reviewId = selectedReview.id;

    setConfirmingComplete(false);
    setSubmitting(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/access-reviews/${selectedReview.id}/complete`, { method: 'POST' }),
        errorFallback: t('accessReviewPage.failedToCompleteReview'),
        successMessage: t('accessReviewPage.reviewCompleted')
      });

      await fetchReviews({ quiet: true });
      // Another review may be open, or opening, by now.
      if (openReviewRef.current?.id === reviewId) handleCloseModal();
    } catch (err) {
      // The reason is in a toast, above the window of the review, which stays open.
      handleActionError(err, t('accessReviewPage.failedToCompleteReview'));
    } finally {
      setSubmitting(false);
    }
  };

  const filteredItems = useMemo(() => {
    if (!selectedReview) return [];
    if (decisionFilter === 'all') return selectedReview.items;
    return selectedReview.items.filter((item) => item.decision === decisionFilter);
  }, [decisionFilter, selectedReview]);

  const selectableItems = useMemo(
    () => (selectedReview ? filteredItems.filter((item) => !isOwnItemBlocked(selectedReview, item)) : []),
    [filteredItems, selectedReview]
  );
  const selectedItemSet = useMemo(() => new Set(selectedItemIds), [selectedItemIds]);
  // Only what is on screen is decided on: a filter may hide people who are ticked.
  const shownSelectedIds = filteredItems.filter((item) => selectedItemSet.has(item.id)).map((item) => item.id);
  const allSelected =
    selectableItems.length > 0 && selectableItems.every((item) => selectedItemSet.has(item.id));

  const decisionCounts = useMemo(() => {
    if (!selectedReview) {
      return { approved: 0, revoked: 0, pending: 0, reviewed: 0, total: 0 };
    }
    const approved = selectedReview.items.filter((item) => item.decision === 'approved').length;
    const revoked = selectedReview.items.filter((item) => item.decision === 'revoked').length;
    const pending = selectedReview.items.filter((item) => item.decision === 'pending').length;
    const reviewed = approved + revoked;
    return { approved, revoked, pending, reviewed, total: selectedReview.items.length };
  }, [selectedReview]);

  // Decisions are open: the review is not finished, and the person may change it.
  const editable = canWrite && selectedReview !== null && selectedReview.status !== 'completed';
  // A finished review is not late, however long ago it was due.
  const deadlineStatus =
    selectedReview && selectedReview.status !== 'completed' ? getDeadlineStatus(selectedReview.dueDate) : null;
  const progressPercent =
    decisionCounts.total > 0 ? Math.round((decisionCounts.reviewed / decisionCounts.total) * 100) : 0;

  const assignedReviewer = useMemo(() => {
    if (!selectedReview?.reviewerId) return null;
    return reviewers.find((reviewer) => reviewer.id === selectedReview.reviewerId) ?? null;
  }, [reviewers, selectedReview]);

  const historyReviews = useMemo(() => {
    return reviews
      .filter((review) => review.status === 'completed')
      .slice()
      .sort((a, b) => {
        const aDate = new Date(a.completedAt ?? a.createdAt).getTime();
        const bDate = new Date(b.completedAt ?? b.createdAt).getTime();
        return bDate - aDate;
      });
  }, [reviews]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent mx-auto" />
          <p className="mt-4 text-sm text-muted-foreground">{t('accessReviewPage.loadingAccessReviews')}</p>
        </div>
      </div>
    );
  }

  const loadFailure = loadError && (
    <LoadErrorState
      error={loadError}
      onRetry={() => void fetchReviews()}
      title={t('accessReviewPage.failedToFetchAccessReviews')}
      testId="access-reviews-error"
    />
  );
  if (loadFailure && reviews.length === 0) return loadFailure;

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('accessReviewPage.accessReviews')}
        description={t('accessReviewPage.conductPeriodicReviewsOfUserAccessAndPermissionsToEnsure')}
      />

      {loadFailure}

      {error && modalMode !== 'review' && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {reviewersError && (
        <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink">
          {reviewersError}
        </div>
      )}

      <AccessReviewList
        reviews={reviews}
        onCreateNew={canWrite ? handleCreateNew : undefined}
        onViewReview={handleViewReview}
      />

      <div className="space-y-4 rounded-lg border bg-card p-6 shadow-xs">
        <div>
          <h2 className="text-lg font-semibold">{t('accessReviewPage.reviewHistory')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('accessReviewPage.completedCampaignsAndCertificationEvidenceForAudits')}</p>
        </div>

        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full border-collapse text-left text-sm">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-3">{t('accessReviewPage.campaign')}</th>
                <th className="px-4 py-3">{t('accessReviewPage.completed')}</th>
                <th className="px-4 py-3">{t('accessReviewPage.reviewer')}</th>
                <th className="px-4 py-3">{t('accessReviewPage.dueDate')}</th>
                <th className="px-4 py-3 text-right">{t('accessReviewPage.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {historyReviews.map((review) => (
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
                  <td className="px-4 py-3 text-muted-foreground">
                    {review.completedAt ? formatMomentDay(review.completedAt) : '-'}
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">
                    {review.reviewerName || t('accessReviewPage.unassigned')}
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">
                    {review.dueDate ? formatDate(review.dueDate) : '-'}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <div className="flex items-center justify-end gap-3">
                      <button
                        type="button"
                        onClick={() => handleViewReview(review)}
                        className="text-sm font-medium text-primary hover:underline"
                      >
                        {t('accessReviewPage.view')}</button>
                      <button
                        type="button"
                        onClick={() => handleGenerateReport(review)}
                        disabled={reporting}
                        className="text-sm font-medium text-muted-foreground hover:text-foreground"
                      >
                        {reporting ? t('accessReviewPage.generating') : t('accessReviewPage.report')}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
              {historyReviews.length === 0 && (
                <tr className="border-t">
                  <td className="px-4 py-8 text-center text-sm text-muted-foreground" colSpan={5}>
                    {t('accessReviewPage.noCompletedAccessReviewCampaignsYet')}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Create Review Modal */}
      <AccessReviewForm
        isOpen={modalMode === 'create'}
        onSubmit={handleCreateSubmit}
        onCancel={handleCloseModal}
        loading={submitting}
        reviewers={otherReviewers}
        reviewersError={reviewersError}
        covers={jwt.status === 'resolved' && jwt.claims.scope === 'organization' ? 'organization' : 'partner'}
      />

      {/* Review Detail Modal */}
      {modalMode === 'review' && selectedReview && (
        <Dialog open onClose={requestClose} title={selectedReview.name} maxWidth="5xl" alignTop dismissOnBackdrop={!reasonsTyped} className="my-8 p-6">
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1">
                <h2 className="text-lg font-semibold">{selectedReview.name}</h2>
                {selectedReview.description && (
                  <p className="text-sm text-muted-foreground">{selectedReview.description}</p>
                )}
                <div className="flex flex-wrap items-center gap-4 text-sm text-muted-foreground">
                  <span
                    className={cn(
                      'inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium',
                      selectedReview.status === 'pending' && 'bg-warning/15 text-warning-ink',
                      selectedReview.status === 'in_progress' && 'bg-info/15 text-info',
                      selectedReview.status === 'completed' && 'bg-success/15 text-success-ink'
                    )}
                  >
                    {t(/* i18n-dynamic */ reviewStatusLabelKeys[selectedReview.status])}
                  </span>
                  <span>{selectedReview.items.length} {t('accessReviewPage.usersToReview')}</span>
                  {selectedReview.dueDate && (
                    <span
                      className={cn(
                        deadlineStatus?.isOverdue ? 'text-destructive font-medium' : ''
                      )}
                    >
                      {t('accessReviewPage.dueOn', { date: formatDate(selectedReview.dueDate) })}
                    </span>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={requestClose}
                className="text-muted-foreground hover:text-foreground"
                aria-label={t('accessReviewPage.close')}
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            </div>

            {/* Sticky: the row it is about can be far down a long list. */}
            {error && (
              <div className="sticky top-2 z-10 mt-4 rounded-md bg-card">
                <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  {error}
                </p>
              </div>
            )}

            <div className="mt-6 rounded-lg border bg-muted/30 p-4">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-2">
                  <p className="text-xs uppercase text-muted-foreground">{t('accessReviewPage.progress')}</p>
                  <p className="text-sm font-medium">
                    {t('accessReviewPage.reviewedSummary', { reviewed: decisionCounts.reviewed, total: decisionCounts.total })}</p>
                  <div className="h-2 w-48 rounded-full bg-muted">
                    <div
                      className={cn('h-2 rounded-full bg-success', widthPercentClass(progressPercent))}
                    />
                  </div>
                </div>
                <div className="space-y-2">
                  <p className="text-xs uppercase text-muted-foreground">{t('accessReviewPage.deadline')}</p>
                  <p
                    className={cn(
                      'text-sm font-medium',
                      deadlineStatus?.isOverdue ? 'text-destructive' : 'text-foreground'
                    )}
                  >
                    {selectedReview.dueDate ? formatDate(selectedReview.dueDate) : t('accessReviewPage.noDeadline')}
                  </p>
                  {deadlineStatus && (
                    <p
                      className={cn(
                        'text-xs',
                        deadlineStatus.isOverdue ? 'text-destructive' : 'text-muted-foreground'
                      )}
                    >
                      {deadlineStatus.label}
                    </p>
                  )}
                </div>
                <div className="space-y-2">
                  <p className="text-xs uppercase text-muted-foreground">{t('accessReviewPage.reviewer')}</p>
                  <p className="text-sm font-medium">
                    {assignedReviewer?.name || selectedReview.reviewerName || t('accessReviewPage.unassigned')}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {assignedReviewer?.email || ''}
                  </p>
                </div>
              </div>
            </div>

            <div className="mt-6 flex flex-wrap items-center justify-between gap-4">
              <div className="flex flex-wrap items-center gap-2">
                <label htmlFor="decision-filter" className="text-sm font-medium">
                  {t('accessReviewPage.filter')}</label>
                <select
                  id="decision-filter"
                  value={decisionFilter}
                  onChange={(event) => setDecisionFilter(event.target.value as AccessReviewDecision | 'all')}
                  className="h-9 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                >
                  <option value="all">{t('accessReviewPage.allDecisions')}</option>
                  <option value="pending">{t('accessReviewPage.pending')}</option>
                  <option value="approved">{t('accessReviewPage.approved')}</option>
                  <option value="revoked">{t('accessReviewPage.revoked')}</option>
                </select>
              </div>
              <div className="text-sm text-muted-foreground">
                {t('accessReviewPage.showingSummary', { shown: filteredItems.length, total: selectedReview.items.length })}</div>
            </div>

            {editable && (
              <div className="mt-4 rounded-lg border bg-muted/30 p-4">
                <div className="flex flex-wrap items-center gap-3">
                  <input
                    type="text"
                    value={bulkReason}
                    onChange={(event) => setBulkReason(event.target.value)}
                    placeholder={t('accessReviewPage.reasonForBulkActionOptional')}
                    className="h-10 flex-1 min-w-[220px] rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                  <button
                    type="button"
                    onClick={() => handleBulkDecision('approved')}
                    disabled={submitting || shownSelectedIds.length === 0}
                    className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {t('accessReviewPage.approveSelected')}</button>
                  <button
                    type="button"
                    onClick={() => handleBulkDecision('revoked')}
                    disabled={submitting || shownSelectedIds.length === 0}
                    className="inline-flex h-10 items-center justify-center rounded-md bg-destructive px-4 text-sm font-medium text-destructive-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {t('accessReviewPage.revokeSelected')}</button>
                  <button
                    type="button"
                    onClick={() => setSelectedItemIds([])}
                    disabled={selectedItemIds.length === 0}
                    className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {t('accessReviewPage.clear')}</button>
                </div>
                <p className="mt-2 text-xs text-muted-foreground">
                  {shownSelectedIds.length} {t('accessReviewPage.selected')}</p>
              </div>
            )}

            <div className="mt-6 overflow-x-auto rounded-lg border">
              <table className="w-full border-collapse text-left text-sm">
                <thead className="bg-muted/40">
                  <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {editable && (
                      <th className="px-4 py-3">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          onChange={() => {
                            if (allSelected) {
                              setSelectedItemIds([]);
                              return;
                            }
                            setSelectedItemIds(selectableItems.map((item) => item.id));
                          }}
                          disabled={selectableItems.length === 0}
                          className="h-4 w-4 rounded border-muted-foreground"
                          aria-label={t('accessReviewPage.selectAll')}
                        />
                      </th>
                    )}
                    <th className="px-4 py-3">{t('accessReviewPage.user')}</th>
                    <th className="px-4 py-3">{t('accessReviewPage.role')}</th>
                    <th className="px-4 py-3">{t('accessReviewPage.permissions')}</th>
                    <th className="px-4 py-3">{t('accessReviewPage.lastLogin')}</th>
                    <th className="px-4 py-3">{t('accessReviewPage.decision')}</th>
                    <th className="px-4 py-3">{t('accessReviewPage.reason')}</th>
                    <th className="px-4 py-3 text-right">{t('accessReviewPage.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredItems.map((item) => {
                    const permissions = item.permissions ?? [];
                    const showAllPermissions = expandedItemIds.includes(item.id);
                    const ownItemBlocked = isOwnItemBlocked(selectedReview, item);
                    const ownItemSelfDecision =
                      selectedReview.viewer?.userId === item.userId &&
                      selectedReview.viewer.selfDecision === 'single_admin_exception';
                    return (
                      <tr key={item.id} className="border-t">
                        {editable && (
                          <td className="px-4 py-3">
                            <input
                              type="checkbox"
                              checked={selectedItemSet.has(item.id)}
                              onChange={() => {
                                setSelectedItemIds((prev) =>
                                  prev.includes(item.id)
                                    ? prev.filter((id) => id !== item.id)
                                    : [...prev, item.id]
                                );
                              }}
                              disabled={ownItemBlocked}
                              title={ownItemBlocked ? t('accessReviewPage.ownItemBlocked') : undefined}
                              className="h-4 w-4 rounded border-muted-foreground"
                              aria-label={t('accessReviewPage.selectUser', { name: item.userName })}
                            />
                          </td>
                        )}
                        <td className="px-4 py-3">
                          <div>
                            <span className="font-medium">{item.userName}</span>
                            <p className="text-xs text-muted-foreground">{item.userEmail}</p>
                          </div>
                        </td>
                        <td className="px-4 py-3">{item.roleName}</td>
                        <td className="px-4 py-3">
                          {permissions.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {(showAllPermissions ? permissions : permissions.slice(0, 3)).map((permission) => (
                                <span
                                  key={`${item.id}-${permission}`}
                                  className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground"
                                >
                                  {permission}
                                </span>
                              ))}
                              {permissions.length > 3 && (
                                <button
                                  type="button"
                                  aria-expanded={showAllPermissions}
                                  onClick={() =>
                                    setExpandedItemIds((prev) =>
                                      prev.includes(item.id)
                                        ? prev.filter((id) => id !== item.id)
                                        : [...prev, item.id]
                                    )
                                  }
                                  className="rounded-sm text-xs font-medium text-primary hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                                >
                                  {showAllPermissions
                                    ? t('accessReviewPage.showFewer')
                                    : `+${permissions.length - 3} ${t('accessReviewPage.more')}`}
                                </button>
                              )}
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">-</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-muted-foreground">
                          {formatRelativeDate(item.lastActiveAt)}
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={cn(
                              'inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium',
                              decisionStyles[item.decision]
                            )}
                          >
                            {t(/* i18n-dynamic */ decisionLabelKeys[item.decision])}
                          </span>
                          {item.selfDecided && (
                            <span
                              className="ml-1.5 inline-flex items-center rounded-full bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning-ink"
                              title={t('accessReviewPage.selfDecidedHint')}
                              data-testid={`access-review-self-decided-${item.id}`}
                            >
                              {t('accessReviewPage.selfDecided')}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          {!editable ? (
                            <span className="text-xs text-muted-foreground">{item.notes || '-'}</span>
                          ) : (
                            <input
                              type="text"
                              value={itemNotes[item.id] ?? ''}
                              onChange={(event) =>
                                setItemNotes((prev) => ({ ...prev, [item.id]: event.target.value }))
                              }
                              placeholder={t('accessReviewPage.reasonOptional')}
                              className="h-9 w-full rounded-md border bg-background px-2 text-xs focus:outline-hidden focus:ring-2 focus:ring-ring"
                            />
                          )}
                        </td>
                        <td className="px-4 py-3 text-right">
                          {editable && ownItemBlocked && (
                            <span
                              className="cursor-help text-xs text-muted-foreground"
                              title={t('accessReviewPage.ownItemBlocked')}
                              data-testid={`access-review-own-item-blocked-${item.id}`}
                            >
                              {t('accessReviewPage.ownItemBlockedShort')}
                            </span>
                          )}
                          {editable && !ownItemBlocked && (
                            <div className="flex items-center justify-end gap-2">
                              <button
                                type="button"
                                onClick={() => handleUpdateDecision(item.id, 'approved', itemNotes[item.id])}
                                disabled={submitting || item.decision === 'approved'}
                                className={cn(
                                  'text-sm font-medium transition',
                                  item.decision === 'approved'
                                    ? 'text-success-ink cursor-default'
                                    : 'text-success-ink hover:underline'
                                )}
                              >
                                {t('accessReviewPage.approve')}</button>
                              <span className="text-muted-foreground">|</span>
                              <button
                                type="button"
                                onClick={() => handleUpdateDecision(item.id, 'revoked', itemNotes[item.id])}
                                disabled={submitting || item.decision === 'revoked'}
                                className={cn(
                                  'text-sm font-medium transition',
                                  item.decision === 'revoked'
                                    ? 'text-destructive cursor-default'
                                    : 'text-destructive/80 hover:text-destructive hover:underline'
                                )}
                              >
                                {t('accessReviewPage.revoke')}</button>
                            </div>
                          )}
                          {editable && ownItemSelfDecision && (
                            <p
                              className="mt-1 text-xs text-warning-ink"
                              data-testid={`access-review-self-decision-warning-${item.id}`}
                            >
                              {t('accessReviewPage.ownItemSelfDecisionWarning')}
                            </p>
                          )}
                          {!editable && (
                            <span className="text-sm text-muted-foreground">-</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {filteredItems.length === 0 && (
                    <tr className="border-t">
                      <td className="px-4 py-8 text-center text-sm text-muted-foreground" colSpan={editable ? 8 : 7}>
                        {t('accessReviewPage.noUsersMatchThisFilter')}</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            <div className="mt-6 flex flex-wrap items-center justify-between gap-4 border-t pt-6">
              <div className="text-sm text-muted-foreground">
                <span className="font-medium text-success-ink">
                  {decisionCounts.approved} {t('accessReviewPage.approved2')}</span>
                {' | '}
                <span className="font-medium text-destructive">
                  {decisionCounts.revoked} {t('accessReviewPage.revoked2')}</span>
                {' | '}
                <span className="font-medium text-warning-ink">
                  {decisionCounts.pending} {t('accessReviewPage.pending2')}</span>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() =>
                    handleGenerateReport({
                      ...selectedReview,
                      items: selectedReview.items
                    })
                  }
                  disabled={reporting}
                  className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {reporting ? t('accessReviewPage.generating') : t('accessReviewPage.generateReport')}
                </button>
                {editable && (
                  <button
                    type="button"
                    onClick={() =>
                      handleNotifyReviewers({
                        id: selectedReview.id,
                        name: selectedReview.name,
                        dueDate: selectedReview.dueDate,
                        reviewerId: selectedReview.reviewerId
                      })
                    }
                    disabled={notifying || !selectedReview.reviewerId}
                    className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {notifying ? t('accessReviewPage.sending') : t('accessReviewPage.notifyReviewers')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={requestClose}
                  className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
                >
                  {t('accessReviewPage.close')}</button>
                {editable && (
                  <button
                    type="button"
                    onClick={() => setConfirmingComplete(true)}
                    disabled={submitting || selectedReview.items.some((i) => i.decision === 'pending')}
                    className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {submitting ? t('accessReviewPage.completing') : t('accessReviewPage.completeReview')}
                  </button>
                )}
              </div>
            </div>
        </Dialog>
      )}
      {discardDialog}
      <ConfirmDialog
        open={confirmingComplete && selectedReview !== null}
        onClose={() => setConfirmingComplete(false)}
        onConfirm={() => void handleCompleteReview()}
        title={t('accessReviewPage.completeTitle', { name: selectedReview?.name })}
        message={[
          reasonsTyped ? t('accessReviewPage.completeLosesReasons') : '',
          decisionCounts.revoked > 0
            ? t('accessReviewPage.completeWithRevocations', { count: decisionCounts.revoked })
            : t('accessReviewPage.completeConfirm'),
        ].filter(Boolean).join(' ')}
        confirmLabel={t('accessReviewPage.completeReview')}
        variant={decisionCounts.revoked > 0 ? 'destructive' : 'warning'}
        confirmTestId="access-review-complete-confirm"
        dialogTestId="access-review-complete-dialog"
      />
    </div>
  );
}
