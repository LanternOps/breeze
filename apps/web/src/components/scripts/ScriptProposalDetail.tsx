import { useTranslation } from 'react-i18next';
import type { ScriptProposalDetailDto } from '@breeze/shared';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { EntityLink } from '../shared/EntityLink';
import { LoadErrorState, loadErrorFromStatus, LoadingState, readBody, StateRegion, useRead } from '../shared/states';
import { usePageItemName } from '../layout/usePageItemName';
import { formatDateTime } from '@/lib/dateTimeFormat';
import Breadcrumbs from '../layout/Breadcrumbs';
import { PageHeader } from '../shared/PageHeader';
import { REVIEW_VERDICT_KEY } from '../ai/scriptProposalWords';
import { formatDuration } from './ExecutionHistory';
import { ScriptProposalEvidence } from './ScriptProposalEvidence';

type RiskTier = 'low' | 'medium' | 'high' | 'critical';

const RISK_KEYS: Record<RiskTier, string> = {
  low: 'scriptProposalDetail.riskLow',
  medium: 'scriptProposalDetail.riskMedium',
  high: 'scriptProposalDetail.riskHigh',
  critical: 'scriptProposalDetail.riskCritical',
};

const STATUS_KEYS: Record<string, string> = {
  proposed: 'scriptProposalDetail.status.proposed',
  scan_rejected: 'scriptProposalDetail.status.scan_rejected',
  review_failed: 'scriptProposalDetail.status.review_failed',
  reviewed: 'scriptProposalDetail.status.reviewed',
  approved: 'scriptProposalDetail.status.approved',
  rejected: 'scriptProposalDetail.status.rejected',
  changes_requested: 'scriptProposalDetail.status.changes_requested',
  expired: 'scriptProposalDetail.status.expired',
  superseded: 'scriptProposalDetail.status.superseded',
  executed: 'scriptProposalDetail.status.executed',
  verified: 'scriptProposalDetail.status.verified',
  verification_failed: 'scriptProposalDetail.status.verification_failed',
  promoted: 'scriptProposalDetail.status.promoted',
};

// States the approvals page can act on: approve/request changes (proposed,
// reviewed, approved), the failed-review override (review_failed) and save to
// library (verified). See ScriptProposalApprovalCard.
const ACTIONABLE_STATUSES = new Set(['proposed', 'reviewed', 'approved', 'review_failed', 'verified']);

// Not decided yet: from here on `expiresAt` ends the proposal.
const UNDECIDED_STATUSES = new Set(['proposed', 'reviewed', 'approved', 'review_failed']);

function isRiskTier(value: string | null): value is RiskTier {
  return value === 'low' || value === 'medium' || value === 'high' || value === 'critical';
}

/**
 * Only a genuine "row is gone" 404 reads as "evidence erased" (org merge /
 * retention). A 404 the route returns because the whole feature is flag-off
 * (`error: 'feature_disabled'`), or a 403 for a proposal the caller can't
 * read, must not tell the operator audit evidence was destroyed when it wasn't.
 */
async function loadProposal(url: string): Promise<ScriptProposalDetailDto | 'erased'> {
  const res = await fetchWithAuth(url);
  if (res.status === 404) {
    const body: unknown = await res.json().catch(() => null);
    if ((body as { error?: unknown } | null)?.error === 'not_found') return 'erased';
    throw loadErrorFromStatus(404); // without the body: its text is a code (`feature_disabled`)
  }
  const detail = await readBody<ScriptProposalDetailDto>(res);
  if (!detail?.proposal) throw new Error('The answer came without the proposal');
  return detail;
}

export default function ScriptProposalDetail({ proposalId }: { proposalId: string }) {
  const { t } = useTranslation(['scripts', 'ai']);
  const read = useRead(`/ai/script-proposals/${proposalId}`, loadProposal);
  const proposal = read.data === 'erased' ? null : read.data;

  usePageItemName(proposal?.proposal.goal);

  return (
    <StateRegion label={t('scriptProposalDetail.object')}>
      <div className="space-y-6">
        <Breadcrumbs items={[
          { label: t('scriptEditPage.breadcrumb.scripts'), href: '/scripts' },
          { label: t('scriptProposalDetail.pageName') },
        ]} />
        {read.data === 'erased' ? (
          <div data-testid="script-proposal-evidence-erased" className="rounded-lg border bg-card p-6 text-sm text-muted-foreground">
            {t('scriptProposalDetail.evidenceErased')}
          </div>
        ) : proposal ? (
          <ProposalContent proposalId={proposalId} proposal={proposal} />
        ) : read.error ? (
          <LoadErrorState error={read.error} onRetry={read.reload} title={t('scriptProposalDetail.loadError')} testId="script-proposal-failed" />
        ) : (
          <LoadingState layout="record" label={t('scriptProposalDetail.loading')} testId="script-proposal-loading" />
        )}
      </div>
    </StateRegion>
  );
}

function ProposalContent({ proposalId, proposal }: { proposalId: string; proposal: ScriptProposalDetailDto }) {
  const { t } = useTranslation(['scripts', 'ai']);
  const rawStatus = proposal.proposal.status;
  // The words of the approval card. A review that failed has no risk and no summary to go by.
  const reviewFailure = proposal.reviewFailure ?? (rawStatus === 'review_failed' && !proposal.review ? { reason: null, humanApproved: false } : null);
  const review = reviewFailure ? null : proposal.review;
  const verdict = review?.recommendedAction ? REVIEW_VERDICT_KEY[review.recommendedAction] : undefined;
  const riskTier = reviewFailure ? null : (review?.riskTier ?? proposal.proposal.riskTier);
  const { expiresAt, promotedScriptId } = proposal.proposal;
  const secondsLeft = (new Date(expiresAt).getTime() - Date.now()) / 1000;
  // An unknown future status falls back to the raw value rather than a blank.
  const statusLabel = (status: string) => (STATUS_KEYS[status] ? t(/* i18n-dynamic */ STATUS_KEYS[status]) : status);

  return (
    <div className="space-y-6">
      {/* The goal is written by a model: a long word in it must not widen the page. */}
      <div className="[overflow-wrap:anywhere]">
        <PageHeader title={proposal.proposal.goal} />
      </div>
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <dl className="space-y-2 text-sm">
          <div>
            <dt className="text-muted-foreground">{t('scriptProposalDetail.statusLabel')}</dt>
            <dd>{statusLabel(proposal.proposal.status)}</dd>
          </div>
          {riskTier && isRiskTier(riskTier) && (
            <div>
              <dt className="text-muted-foreground">{t('scriptProposalDetail.riskTierLabel')}</dt>
              <dd>{t(/* i18n-dynamic */ RISK_KEYS[riskTier])}</dd>
            </div>
          )}
          {review?.summary && (
            <div>
              <dt className="text-muted-foreground">{t('scriptProposalDetail.reviewSummaryLabel')}</dt>
              <dd>{review.summary}</dd>
            </div>
          )}
          {promotedScriptId && (
            <div>
              <dt className="text-muted-foreground">{t('scriptProposalDetail.savedScript')}</dt>
              <dd><EntityLink kind="script" id={promotedScriptId} name={t('scriptProposalDetail.openSavedScript')} /></dd>
            </div>
          )}
        </dl>
        {verdict && <p className="mt-4 text-sm font-medium" data-testid="script-proposal-review-verdict">{t(/* i18n-dynamic */ verdict)}</p>}
        {/* Without it the missing findings would read as "nothing was found". */}
        {!review && (
          <div className="mt-4 text-sm" data-testid="script-proposal-review-state">
            {reviewFailure ? (
              <>
                <p className="font-medium text-destructive">
                  {reviewFailure.humanApproved ? t('ai:scriptProposal.overrideApproved') : t('ai:scriptProposal.reviewFailedTitle')}
                </p>
                <p>{reviewFailure.reason ?? t('ai:scriptProposal.reviewFailureUnknown')}</p>
              </>
            ) : (
              <p className="font-medium">{t('scriptProposalDetail.noReview')}</p>
            )}
          </div>
        )}
        {UNDECIDED_STATUSES.has(rawStatus) && (
          <p className="mt-4 text-sm text-muted-foreground" data-testid="script-proposal-expiry">
            {secondsLeft > 0
              ? t('ai:scriptProposal.expiresIn', { duration: formatDuration(secondsLeft) })
              : statusLabel('expired')}
            {` · ${formatDateTime(expiresAt)}`}
          </p>
        )}
        {ACTIONABLE_STATUSES.has(rawStatus) && (
          // bare-hash-anchor-exempt: rendered on /scripts pages only, a real cross-page link
          <a
            href={`/approvals#proposal-${proposalId}`}
            className="mt-4 inline-block text-sm font-medium text-primary hover:underline"
            data-testid="script-proposal-review-link"
          >
            {t('scriptProposalDetail.reviewInApprovals')}
          </a>
        )}
      </div>
      <ScriptProposalEvidence detail={proposal} />
    </div>
  );
}
