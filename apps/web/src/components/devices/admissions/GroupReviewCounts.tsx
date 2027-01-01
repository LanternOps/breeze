// Review counts on a Device Groups card (#13824 A3b): for a reviewed group,
// "N admitted · M proposed" and a "To review" count, each a link to its set on
// the Devices list (ui-coherence rule 5), or plain text where that list would
// show fewer devices than the count. An organization user gets no counts
// for a partner-wide group: the server redacts it.
import type { GroupExecutionSummary } from '@breeze/shared';
import { useTranslation } from 'react-i18next';
import { reviewListHref } from './admissionHash';

export type GroupReviewSummary = {
  admitted: number;
  proposed: number;
  removalProposed: number;
  /** proposed + removalProposed */
  toReview: number;
};

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** The review counts of a group the server reports as reviewed, else null. */
export function readReviewSummary(execution: GroupExecutionSummary | null | undefined): GroupReviewSummary | null {
  if (!execution || typeof execution !== 'object' || execution.source !== 'admissions') return null;
  const proposed = count(execution.proposed);
  const removalProposed = count(execution.removalProposed);
  return { admitted: count(execution.admitted), proposed, removalProposed, toReview: proposed + removalProposed };
}

const pill = 'rounded-full border bg-muted px-2 py-0.5';
const link = `${pill} hover:bg-muted/70 hover:text-foreground underline-offset-2 hover:underline`;

export function GroupReviewCounts({ groupId, execution, linked = true }: {
  groupId: string;
  execution: GroupExecutionSummary | null | undefined;
  /**
   * False while the Devices list cannot show every device that is counted: a
   * group for all organizations while one of them is selected.
   */
  linked?: boolean;
}) {
  const { t } = useTranslation('devices');
  const summary = readReviewSummary(execution);
  if (!summary) return null;
  const cell = (testId: string, text: string, state: 'admitted' | 'proposed' | 'removal_proposed', className = '') => (linked
    ? <a data-testid={testId} href={reviewListHref(groupId, state)} className={`${link} ${className}`}>{text}</a>
    : <span data-testid={testId} className={`${pill} ${className}`}>{text}</span>
  );
  return (
    <>
      {/* The server's admitted figure counts every admitted row, including the ones
          proposed for removal; the review bar and the Devices list count them apart. */}
      {cell(`group-admitted-count-${groupId}`, t('deviceGroupsPage.review.admitted', { count: Math.max(0, summary.admitted - summary.removalProposed) }), 'admitted')}
      {cell(`group-proposed-count-${groupId}`, t('deviceGroupsPage.review.proposed', { count: summary.proposed }), 'proposed')}
      {summary.toReview > 0 &&
        cell(
          `group-review-count-${groupId}`,
          t('deviceGroupsPage.review.toReview', { count: summary.toReview }),
          summary.proposed > 0 ? 'proposed' : 'removal_proposed',
          'border-primary text-primary',
        )}
    </>
  );
}
