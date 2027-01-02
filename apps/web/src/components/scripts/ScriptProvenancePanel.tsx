import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { History, ShieldCheck, PencilLine } from 'lucide-react';
import type { ScriptOrigin, ScriptVersionDto } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { loadErrorFromStatus, LoadErrorState, LoadingState, readBody, StateRegion, useRead } from '../shared/states';
import { ScriptApprover, useApproverNames } from './ScriptApprover';

type ScriptProvenancePanelProps = {
  scriptId: string;
  /** How often the script was saved on this page: a save can make a new version. */
  saves?: number;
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

/** The page of a proposal opens for who asked for it and for who decides on it, in its organization. */
async function loadOpens(url: string): Promise<{ opens: boolean }> {
  const response = await fetchWithAuth(url);
  if (response.ok) return { opens: true };
  if (response.status === 403 || response.status === 404) return { opens: false };
  throw loadErrorFromStatus(response.status, null);
}

export default function ScriptProvenancePanel({ scriptId, saves = 0 }: ScriptProvenancePanelProps) {
  const { t } = useTranslation(['scripts', 'common']);
  const read = useRead(`/scripts/${scriptId}/versions`, loadVersions);
  const readFor = useRef(saves);
  useEffect(() => {
    if (readFor.current === saves) return;
    readFor.current = saves;
    read.reload();
  }, [saves, read.reload]);
  return (
    <StateRegion label={t('provenance.provenanceTitle')}>
      {read.data ? (
        <Provenance versions={read.data} />
      ) : read.error ? (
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
  const [showsEarlier, setShowsEarlier] = useState(false);
  const earlierId = useId();
  const nameOf = useApproverNames(showsEarlier ? versions : versions.slice(0, 1));
  if (versions.length === 0) {
    return (
      <div className="rounded-lg border bg-card p-6 shadow-xs" data-testid="script-provenance-empty">
        <h2 className="text-lg font-semibold">{t('provenance.provenanceTitle')}</h2>
        <p className="mt-2 text-sm text-muted-foreground">{t('provenance.originHuman')}</p>
      </div>
    );
  }

  const [head, ...earlier] = versions;
  const earlierVersionWasReviewed = earlier.some((v) => !!v.reviewId);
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
        <div>
          <h2 className="text-lg font-semibold">{t('provenance.provenanceTitle')}</h2>
          <p data-testid="script-version-current" className="text-sm text-muted-foreground">
            {t('scriptVersionHistory.version', { number: head.version })} · {formatDateTime(head.createdAt)}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span data-testid="script-provenance-origin" className="font-medium">
            <Origin version={head} />
          </span>
          {headIsReviewed && (
            <span
              data-testid="script-provenance-badge-reviewed"
              className="inline-flex items-center gap-1 rounded-full bg-success/15 px-2 py-0.5 text-xs font-medium text-success-ink"
            >
              <ShieldCheck className="h-3 w-3" />
              {t('provenance.reviewed')}
            </span>
          )}
          {editedSinceReview && (
            <span
              data-testid="script-provenance-edited-since-review"
              className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning-ink"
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
            <ScriptApprover version={head} name={nameOf(head)} testId="script-provenance-approver" />
            <ProposalLink proposalId={head.proposalId} testId="script-provenance-proposal-link" />
          </div>
        )
      )}

      {neverReviewed && (
        <div className="mt-4 space-y-2 text-sm">
          <p data-testid="script-provenance-not-reviewed" className="text-muted-foreground">
            {t('provenance.notReviewedDetail')}
          </p>
          {head.approvedBy && <ScriptApprover version={head} name={nameOf(head)} testId="script-provenance-approver" />}
        </div>
      )}

      {earlier.length > 0 && (
        <div className="mt-4 border-t pt-4">
          <button
            type="button"
            onClick={() => setShowsEarlier((shown) => !shown)}
            aria-expanded={showsEarlier}
            aria-controls={showsEarlier ? earlierId : undefined}
            data-testid="script-versions-toggle"
            className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium transition hover:bg-muted"
          >
            <History className="h-4 w-4" aria-hidden="true" />
            {showsEarlier ? t('scriptVersionHistory.hideEarlier') : t('scriptVersionHistory.showEarlier', { count: earlier.length })}
          </button>
          {showsEarlier && (
            <ol id={earlierId} className="mt-3 max-h-96 divide-y overflow-y-auto">
              {earlier.map((version) => (
                <EarlierVersion key={version.id} version={version} head={head} approver={nameOf(version)} />
              ))}
            </ol>
          )}
        </div>
      )}
    </div>
  );
}

function Origin({ version }: { version: ScriptVersionDto }) {
  const { t } = useTranslation('scripts');
  return <>{t(/* i18n-dynamic */ `provenance.origin${ORIGIN_KEY_SUFFIX[version.origin]}`)}</>;
}

function ProposalLink({ proposalId, testId }: { proposalId: string | null; testId?: string }) {
  const { t } = useTranslation('scripts');
  const { can } = usePermissions();
  // Who asked for the proposal is not in the versions, so the proposal itself says whether it opens for this person.
  const read = useRead(proposalId && `/ai/script-proposals/${proposalId}`, loadOpens);
  // Without an answer it goes by the right that opens most of them.
  const opens = read.data?.opens ?? (read.error !== null && can('approvals', 'decide'));
  if (!proposalId || !opens) return null;
  return (
    <a
      data-testid={testId}
      href={`/ai-script-proposals/${proposalId}`}
      className="inline-block text-primary underline underline-offset-2 hover:no-underline"
    >
      {t('scriptVersionHistory.openProposal')}
    </a>
  );
}

function EarlierVersion({ version, head, approver }: { version: ScriptVersionDto; head: ScriptVersionDto; approver: string | null | undefined }) {
  const { t } = useTranslation('scripts');
  return (
    <li className="space-y-1 py-3 text-sm [overflow-wrap:anywhere]" data-testid={`script-version-row-${version.version}`}>
      <p className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-medium">{t('scriptVersionHistory.version', { number: version.version })}</span>
        <span className="text-muted-foreground">{formatDateTime(version.createdAt)} · <Origin version={version} /></span>
      </p>
      {/* The note of a version from a proposal is written by the server, in English and with ids. */}
      {version.changelog && !version.proposalId && <p>{version.changelog}</p>}
      {version.proposalId && !version.reviewId && <p>{t('provenance.notReviewed')}</p>}
      {/* The digest is over the whole text. The text itself is not in the answer. */}
      <p className="text-muted-foreground">
        {version.contentDigest === head.contentDigest ? t('scriptVersionHistory.sameText') : t('scriptVersionHistory.differentText')}
      </p>
      {(version.approvedBy || version.approvalMethod) && <ScriptApprover version={version} name={approver} />}
      {!version.reviewEvidenceErased && <ProposalLink proposalId={version.proposalId} />}
    </li>
  );
}
