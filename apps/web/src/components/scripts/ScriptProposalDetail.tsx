import { useTranslation } from 'react-i18next';
import type { ScriptProposalDetailDto } from '@breeze/shared';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { EntityLink } from '../shared/EntityLink';
import { RecordFacts, RecordPage, type RecordFact, type RecordHeaderSpec, type RecordLoadError } from '../shared/record';
import { readBody } from '../shared/states';
import type { StatusPillRole } from '../billing/shared/statusPillRoles';
import { formatDateTime } from '@/lib/dateTimeFormat';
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

const STATUS_ROLE: Record<string, StatusPillRole> = {
  proposed: 'info',
  reviewed: 'info',
  approved: 'success',
  executed: 'info',
  verified: 'success',
  promoted: 'success',
  changes_requested: 'warning',
  review_failed: 'danger',
  scan_rejected: 'danger',
  rejected: 'danger',
  verification_failed: 'danger',
  expired: 'neutral',
  superseded: 'neutral',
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
async function loadProposal(proposalId: string): Promise<ScriptProposalDetailDto> {
  const res = await fetchWithAuth(`/ai/script-proposals/${proposalId}`);
  if (res.status === 404) {
    const body: unknown = await res.json().catch(() => null);
    const erased = (body as { error?: unknown } | null)?.error === 'not_found';
    // Without the message of the body: its text is a code (`feature_disabled`).
    throw (erased ? { kind: 'notFound' } : { kind: 'error', retryable: false }) satisfies RecordLoadError;
  }
  const detail = await readBody<ScriptProposalDetailDto>(res);
  if (!detail?.proposal) throw new Error('The answer came without the proposal');
  return detail;
}

/** A review that failed has no risk and no summary to go by. */
function readReview(detail: ScriptProposalDetailDto) {
  const failure =
    detail.reviewFailure ?? (detail.proposal.status === 'review_failed' && !detail.review ? { reason: null, humanApproved: false } : null);
  const review = failure ? null : detail.review;
  const riskTier = failure ? null : (review?.riskTier ?? detail.proposal.riskTier);
  return { failure, review, riskTier: isRiskTier(riskTier) ? riskTier : null };
}

/** What an AI proposed to run, on the shared record layout. Read only: Approvals decides. */
export default function ScriptProposalDetail({ proposalId }: { proposalId: string }) {
  const { t } = useTranslation(['scripts', 'ai']);
  // An unknown future status falls back to the raw value rather than a blank.
  const statusLabel = (status: string) => (STATUS_KEYS[status] ? t(/* i18n-dynamic */ STATUS_KEYS[status]) : status);

  const header = ({ proposal }: ScriptProposalDetailDto): RecordHeaderSpec<ScriptProposalDetailDto> => {
    const secondsLeft = (new Date(proposal.expiresAt).getTime() - Date.now()) / 1000;
    return {
      // Written by a model, and as long as it likes: not clamped, because all of it has to be read.
      title: proposal.goal,
      status: { label: statusLabel(proposal.status), role: STATUS_ROLE[proposal.status] ?? 'neutral' },
      // The answer does not say whose proposal it is.
      scope: { orgId: null },
      facts: UNDECIDED_STATUSES.has(proposal.status)
        ? [
            <span className="text-sm text-muted-foreground" data-testid="script-proposal-expiry">
              {secondsLeft > 0 ? t('ai:scriptProposal.expiresIn', { duration: formatDuration(secondsLeft) }) : statusLabel('expired')}
              {` · ${formatDateTime(proposal.expiresAt)}`}
            </span>,
          ]
        : [],
      actions: [
        {
          id: 'review',
          label: t('scriptProposalDetail.reviewInApprovals'),
          testId: 'script-proposal-review-link',
          primary: true,
          surfaces: ['record'],
          appliesTo: () => true,
          visibleFor: (d) => ACTIONABLE_STATUSES.has(d.proposal.status),
          href: `/approvals#proposal-${proposalId}`,
        },
      ],
    };
  };

  return (
    <RecordPage<ScriptProposalDetailDto>
      // There is no link kind for a proposal; the header reads the kind only for an organization's own record.
      kind="script"
      id={proposalId}
      object={t('scriptProposalDetail.object')}
      home={{ href: '/scripts', label: t('scriptEditPage.actions.backToScripts') }}
      copy={{ errorTitle: t('scriptProposalDetail.loadError') }}
      notFoundDetail={async () => <p data-testid="script-proposal-evidence-erased">{t('scriptProposalDetail.evidenceErased')}</p>}
      testId="script-proposal"
      load={loadProposal}
      breadcrumbs={() => [
        { label: t('scriptEditPage.breadcrumb.scripts'), href: '/scripts' },
        { label: t('scriptProposalDetail.pageName') },
      ]}
      header={header}
      body={(detail) => (
        <>
          <ProposalReview detail={detail} />
          <ScriptProposalEvidence detail={detail} />
        </>
      )}
    />
  );
}

/** What the reviewer found, or that there is no review to go by. */
function ProposalReview({ detail }: { detail: ScriptProposalDetailDto }) {
  const { t } = useTranslation(['scripts', 'ai']);
  const { failure, review, riskTier } = readReview(detail);
  // The words of the approval card.
  const verdict = review?.recommendedAction ? REVIEW_VERDICT_KEY[review.recommendedAction] : undefined;
  const { promotedScriptId } = detail.proposal;
  const facts: RecordFact[] = [
    ...(riskTier ? [{ id: 'risk', label: t('scriptProposalDetail.riskTierLabel'), value: t(/* i18n-dynamic */ RISK_KEYS[riskTier]) }] : []),
    ...(review?.summary ? [{ id: 'summary', label: t('scriptProposalDetail.reviewSummaryLabel'), value: review.summary }] : []),
    ...(promotedScriptId
      ? [{
          id: 'script',
          label: t('scriptProposalDetail.savedScript'),
          value: <EntityLink kind="script" id={promotedScriptId} name={t('scriptProposalDetail.openSavedScript')} />,
        }]
      : []),
  ];
  if (facts.length === 0 && !verdict && review) return null;
  return (
    <div className="space-y-4 rounded-lg border bg-card p-6 shadow-xs max-md:p-4">
      {facts.length > 0 && <RecordFacts facts={facts} layout="side" />}
      {verdict && <p className="text-sm font-medium" data-testid="script-proposal-review-verdict">{t(/* i18n-dynamic */ verdict)}</p>}
      {/* Without it the missing findings would read as "nothing was found". */}
      {!review && (
        <div className="text-sm" data-testid="script-proposal-review-state">
          {failure ? (
            <>
              <p className="font-medium text-destructive">
                {failure.humanApproved ? t('ai:scriptProposal.overrideApproved') : t('ai:scriptProposal.reviewFailedTitle')}
              </p>
              <p>{failure.reason ?? t('ai:scriptProposal.reviewFailureUnknown')}</p>
            </>
          ) : (
            <p className="font-medium">{t('scriptProposalDetail.noReview')}</p>
          )}
        </div>
      )}
    </div>
  );
}
