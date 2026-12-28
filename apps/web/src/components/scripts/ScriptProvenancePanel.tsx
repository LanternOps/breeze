import { useTranslation } from 'react-i18next';
import { ShieldCheck, PencilLine } from 'lucide-react';
import type { ScriptOrigin, ScriptVersionDto } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { LoadErrorState, LoadingState, readBody, StateRegion, useRead } from '../shared/states';

type ScriptProvenancePanelProps = {
  scriptId: string;
};

// Mirrors scripts.json's provenance.origin* keys — see CLAUDE.md's i18n note:
// these keys already exist and must not be duplicated.
const ORIGIN_KEY_SUFFIX: Record<ScriptOrigin, string> = {
  human: 'Human',
  ai_proposal: 'AiProposal',
  imported: 'Imported',
  system: 'System',
};

async function loadVersions(url: string): Promise<ScriptVersionDto[]> {
  const response = await fetchWithAuth(url);
  if (response.status === 401) void navigateTo('/login', { replace: true });
  const { versions } = await readBody<{ versions?: ScriptVersionDto[] }>(response);
  if (!Array.isArray(versions)) throw new Error('The versions came without a list');
  return versions;
}

export default function ScriptProvenancePanel({ scriptId }: ScriptProvenancePanelProps) {
  const { t } = useTranslation(['scripts', 'common']);
  const read = useRead(`/scripts/${scriptId}/versions`, loadVersions);
  return (
    <StateRegion label={t('provenance.provenanceTitle')}>
      {read.data ? (
        <Provenance versions={read.data} />
      ) : read.error ? (
        // Reuses ScriptVersionHistory's existing error copy — this panel reads
        // the same underlying version history, just shaped for provenance.
        <LoadErrorState
          error={read.error}
          onRetry={read.reload}
          title={t('scriptVersionHistory.errors.fetch')}
          size="sm"
          testId="script-provenance-failed"
        />
      ) : (
        // Waits before it shows, so what is usually a near-instant read does not flash.
        <LoadingState layout="block" label={t('scriptVersionHistory.loading')} testId="script-provenance-loading" />
      )}
    </StateRegion>
  );
}

function Provenance({ versions }: { versions: ScriptVersionDto[] }) {
  const { t } = useTranslation(['scripts', 'common']);
  if (versions.length === 0) {
    return (
      <div className="rounded-lg border bg-card p-6 shadow-xs" data-testid="script-provenance-empty">
        <h2 className="text-lg font-semibold">{t('provenance.provenanceTitle')}</h2>
        <p className="mt-2 text-sm text-muted-foreground">{t('provenance.originHuman')}</p>
      </div>
    );
  }

  const head = versions[0];
  const earlierVersionWasReviewed = versions.slice(1).some((v) => !!v.reviewId);
  const headIsReviewed = !!head.reviewId && !head.reviewEvidenceErased;
  const editedSinceReview = !headIsReviewed && head.origin === 'human' && earlierVersionWasReviewed;
  const hasReviewCitation = !!head.reviewId;
  // Fleet Design apply creates ai_proposal-origin scripts with no proposal and
  // no review — AI-authored, human-approved at apply, never model-reviewed
  // (#5654). Say so plainly instead of falling through to "edited since
  // review" (which this panel's editedSinceReview never fires for anyway,
  // since it's gated on origin === 'human') or showing nothing at all.
  const neverReviewed = head.origin === 'ai_proposal' && !head.reviewId;

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">{t('provenance.provenanceTitle')}</h2>
        <div className="flex items-center gap-2 text-sm">
          <span data-testid="script-provenance-origin" className="font-medium">
            {t(/* i18n-dynamic */ `provenance.origin${ORIGIN_KEY_SUFFIX[head.origin]}`)}
          </span>
          {headIsReviewed && (
            <span
              data-testid="script-provenance-badge-reviewed"
              className="inline-flex items-center gap-1 rounded-full bg-success/15 px-2 py-0.5 text-xs font-medium text-success"
            >
              <ShieldCheck className="h-3 w-3" />
              {t('provenance.reviewed')}
            </span>
          )}
          {editedSinceReview && (
            <span
              data-testid="script-provenance-edited-since-review"
              className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning"
            >
              <PencilLine className="h-3 w-3" />
              {t('provenance.editedSinceReview')}
            </span>
          )}
        </div>
      </div>

      {hasReviewCitation && (
        head.reviewEvidenceErased ? (
          <p data-testid="script-provenance-erased" className="mt-4 text-sm text-muted-foreground">
            {t('provenance.evidenceErased')}
          </p>
        ) : (
          <div className="mt-4 space-y-2 text-sm">
            {head.reviewSummary && (
              <p data-testid="script-provenance-review-summary">
                <span className="font-medium text-muted-foreground">{t('provenance.reviewSummary')}: </span>
                {head.reviewSummary}
              </p>
            )}
            <p data-testid="script-provenance-approver" className="text-muted-foreground">
              <span className="font-medium">{t('provenance.approvedBy')}: </span>
              {head.approverName ?? head.approvedBy ?? t('common:states.unknown')}
              {head.approvalMethod ? ` (${head.approvalMethod})` : ''}
            </p>
            {head.proposalId && (
              // bare-hash-anchor-exempt: rendered on /scripts pages only, a real cross-page link
              <a
                data-testid="script-provenance-proposal-link"
                href={`/approvals#proposal-${head.proposalId}`}
                className="inline-block text-primary underline underline-offset-2 hover:no-underline"
              >
                {t('provenance.provenanceTitle')}
              </a>
            )}
          </div>
        )
      )}

      {neverReviewed && (
        <div className="mt-4 space-y-2 text-sm">
          <p data-testid="script-provenance-not-reviewed" className="text-muted-foreground">
            {t('provenance.notReviewedDetail')}
          </p>
          {head.approvedBy && (
            <p data-testid="script-provenance-approver" className="text-muted-foreground">
              <span className="font-medium">{t('provenance.approvedBy')}: </span>
              {head.approverName ?? head.approvedBy}
              {head.approvalMethod ? ` (${head.approvalMethod})` : ''}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
