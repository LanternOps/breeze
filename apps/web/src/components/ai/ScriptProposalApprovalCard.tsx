import { useEffect, useMemo, useState, type ComponentType } from 'react';
import type { EditorProps } from '@monaco-editor/react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useScriptProposal } from '@/hooks/useScriptProposal';
import { overrideRunScriptProposal, requestScriptProposalChanges } from '@/lib/api/scriptProposals';
import { ActionError } from '@/lib/runAction';
import { configureMonacoLoader } from '@/lib/monacoLoader';
import { formatRemaining, REVIEW_VERDICT_KEY } from './scriptProposalWords';
import SaveProposalToLibraryDialog from './SaveProposalToLibraryDialog';

const COLLAPSE_AFTER_LINES = 40;

const RISK_CLASS: Record<string, string> = {
  low: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200',
  medium: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200',
  high: 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-200',
  critical: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200',
};

const VERIFICATION_KEY_BY_OUTCOME: Record<string, string> = {
  pending: 'ai:scriptProposal.verificationPending',
  verified: 'ai:scriptProposal.verified',
  verification_failed: 'ai:scriptProposal.verificationFailed',
  unknown: 'ai:scriptProposal.verificationUnknown',
};

/** Statuses a proposal only reaches once it has been dispatched to a device. */
const RAN_STATUSES = new Set(['executed', 'verified', 'verification_failed', 'promoted']);

/** The pre-run line for a proposal that has not run, by lifecycle status.
 *  Anything not listed (rejected, expired, superseded, ...) can no longer run. */
const NOT_RUN_KEY_BY_STATUS: Record<string, string> = {
  proposed: 'ai:scriptProposal.notRunAwaitingReview',
  reviewed: 'ai:scriptProposal.notRunReviewed',
  approved: 'ai:scriptProposal.notRunApproved',
};

/**
 * The run/verification line (#10399). The detail read reports outcome
 * `pending` for EVERY proposal that has not verified — including one that
 * never ran — so `pending` with no run and a pre-run status reads as "not run
 * yet", not "Verification pending" (a post-run state).
 */
function runStateLine(
  status: string,
  executionCount: number,
  outcome: string,
): { outcome: string; key: string } {
  if (outcome === 'pending' && executionCount === 0 && !RAN_STATUSES.has(status)) {
    return { outcome: 'not_run', key: NOT_RUN_KEY_BY_STATUS[status] ?? 'ai:scriptProposal.notRun' };
  }
  return { outcome, key: VERIFICATION_KEY_BY_OUTCOME[outcome] ?? 'ai:scriptProposal.verificationUnknown' };
}

export interface ScriptProposalApprovalCardProps {
  proposalId: string;
  /** Called with the acknowledged STRICT descriptions. The PARENT owns the
   *  approve call, because the approve endpoint differs per surface
   *  (AiApprovalDialog decides an intent, the inbox decides an approval row). */
  onApprove?: (acknowledgedPatterns: string[]) => void;
  onReject?: () => void;
  /** Hide the decision footer on a read-only surface (e.g. a promoted
   *  proposal, or a four-eyes card the viewer cannot decide themself). */
  readOnly?: boolean;
  onChanged?: () => void;
  /** When set, the load-failure alert gets a dismiss button that calls this. */
  onDismissError?: () => void;
}

/** `cap('info') -> 'Info'` — matches the `severity<Cap>` i18n key suffix. */
function cap(s: string): string {
  return s.length === 0 ? s : s[0].toUpperCase() + s.slice(1);
}

/** Renders the author's Zod-union verification claim as one sentence. Falls
 *  back to the raw `kind` for a shape this hasn't been taught yet — never
 *  throws on an unrecognized union member. */
function describeClaim(claim: unknown): string {
  if (!claim || typeof claim !== 'object') return String(claim ?? '');
  const obj = claim as Record<string, unknown>;
  const kind = typeof obj.kind === 'string' ? obj.kind : 'unknown';
  const name = typeof obj.name === 'string' ? obj.name : undefined;
  const path = typeof obj.path === 'string' ? obj.path : undefined;
  switch (kind) {
    case 'service_running':
      return name ? `Service "${name}" is running` : 'A service is running';
    case 'process_running':
      return name ? `Process "${name}" is running` : 'A process is running';
    case 'file_exists':
      return path ? `File "${path}" exists` : 'A file exists';
    case 'registry_value':
      return path ? `Registry value at "${path}" matches the expected value` : 'A registry value matches';
    case 'exit_code':
      return 'The script exits with code 0';
    case 'none':
      return 'No automated verification';
    default:
      return kind;
  }
}

/**
 * Read-only script body. Monaco is dynamically imported (mirrors
 * ScriptForm.tsx / monacoLoader.ts) so it never lands in the eager bundle, and
 * self-hosted via `configureMonacoLoader()` so it never reaches
 * cdn.jsdelivr.net (CSP, #1023). Renders a plain `<pre>` — the SAME text the
 * editor would show — until the chunk resolves, and permanently if it never
 * does, so the script content is never gated behind Monaco actually loading.
 */
function ReadOnlyScript({ language, content }: { language: string; content: string }) {
  const [Editor, setEditor] = useState<ComponentType<EditorProps> | null>(null);

  useEffect(() => {
    let cancelled = false;
    configureMonacoLoader()
      .then(() => import('@monaco-editor/react'))
      .then((mod) => {
        if (!cancelled) setEditor(() => mod.default);
      })
      .catch((err) => {
        // Stay on the <pre> fallback — the content is still fully readable.
        console.error('[ScriptProposalApprovalCard] script editor failed to load', err);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!Editor) {
    return (
      <pre className="max-h-[300px] overflow-auto rounded bg-gray-900 px-3 py-2 text-xs text-gray-200">
        {content}
      </pre>
    );
  }

  return (
    <Editor
      height="300px"
      language={language}
      value={content}
      theme="vs-dark"
      options={{
        readOnly: true,
        domReadOnly: true,
        minimap: { enabled: false },
        lineNumbers: 'on',
        scrollBeyondLastLine: false,
        automaticLayout: true,
      }}
    />
  );
}

/** One card per proposal: what was read, typed or acknowledged for one is never shown with another. */
export default function ScriptProposalApprovalCard(props: ScriptProposalApprovalCardProps) {
  return <ProposalCard key={props.proposalId} {...props} />;
}

function ProposalCard({
  proposalId,
  onApprove,
  onReject,
  readOnly = false,
  onChanged,
  onDismissError,
}: ScriptProposalApprovalCardProps) {
  const { t } = useTranslation(['ai', 'approvals', 'common']);
  const { data, loading, error, errorStatus, reload } = useScriptProposal(proposalId);
  const [acked, setAcked] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState('');
  const [noteError, setNoteError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [overrideConfirmOpen, setOverrideConfirmOpen] = useState(false);
  const [overrideError, setOverrideError] = useState<string | null>(null);
  const [undeliveredCount, setUndeliveredCount] = useState(0);

  const strictHits = data?.proposal.strictHits ?? [];
  const lineCount = useMemo(() => data?.proposal.content.split('\n').length ?? 0, [data?.proposal.content]);
  const collapsible = lineCount > COLLAPSE_AFTER_LINES;
  const collapsed = collapsible && !expanded;

  // Approve is gated on the FULL acknowledgement set AND on the viewer's live
  // ability to acknowledge. The server re-checks both (422
  // strict_acknowledgement_not_permitted / _incomplete) — this only stops the
  // user wasting a ceremony on a request that will be refused.
  const allAcked = strictHits.every((h) => acked.has(h));
  const approveDisabled = submitting || (strictHits.length > 0 && (!allAcked || !data?.viewer.canAcknowledge));

  const submitNote = async () => {
    const trimmed = note.trim();
    if (!trimmed) {
      setNoteError(t('ai:scriptProposal.noteRequired'));
      return;
    }
    setSubmitting(true);
    try {
      await requestScriptProposalChanges(proposalId, trimmed);
      setNoteOpen(false);
      setNote('');
      reload();
      onChanged?.();
    } catch (err) {
      // 401 lets the auth redirect handle it; any non-ActionError needs its
      // own surface because runAction only toasts the ones it produced.
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) setNoteError(String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const submitOverrideRun = async () => {
    setSubmitting(true);
    setOverrideError(null);
    try {
      const result = await overrideRunScriptProposal(proposalId, strictHits.filter((h) => acked.has(h)));
      setOverrideConfirmOpen(false);
      setUndeliveredCount(result.results.filter((r) => !r.ok).length);
      reload();
      onChanged?.();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (err instanceof ActionError) {
        // Already toasted. The proposal may have moved under this card.
        setOverrideConfirmOpen(false);
        reload();
        return;
      }
      setOverrideError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  // Before the first read starts there is neither an answer nor an error.
  if (loading || (!data && !error)) return <div data-testid="script-proposal-loading">{t('common:states.loading')}</div>;
  if (error || !data) {
    // Never surface the API's error code. 404 and 403 read the same on purpose:
    // the viewer is not told whether the proposal is missing or not theirs.
    const unavailable = errorStatus === 404 || errorStatus === 403;
    return (
      <div
        data-testid="script-proposal-error"
        role="alert"
        className={onDismissError ? 'flex items-center justify-between gap-3' : undefined}
      >
        <span>{unavailable ? t('ai:scriptProposal.unavailable') : t('ai:scriptProposal.loadFailed')}</span>
        {onDismissError && (
          <button
            type="button"
            onClick={onDismissError}
            className="rounded p-1 text-muted-foreground hover:text-foreground"
            data-testid="script-proposal-error-dismiss"
            aria-label={t('approvals:dismiss')}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>
    );
  }

  const tier = data.review?.riskTier ?? data.proposal.riskTier ?? 'medium';
  const runState = runStateLine(data.proposal.status, data.executions.length, data.verification.outcome);
  const verdict = data.review?.recommendedAction ?? null;
  const verdictKey = verdict ? REVIEW_VERDICT_KEY[verdict] : undefined;
  // #10954: no verdict exists, so there is no risk tier or summary to show, and
  // the normal decision footer has no intent behind it.
  const reviewFailure = data.reviewFailure ?? null;
  const reviewFailed = data.proposal.status === 'review_failed';
  const canOverrideRun = reviewFailed && data.viewer.canOverrideRun;
  const canOverrideSave = reviewFailed && data.viewer.canOverrideSave;
  const overrideBlockedByStrict = strictHits.length > 0 && (!allAcked || !data.viewer.canAcknowledge);

  return (
    <section data-testid="script-proposal-card" className="rounded-lg border border-border p-4">
      {/* Risk band + reviewer summary */}
      {reviewFailure ? (
        <div
          data-testid="script-proposal-review-failed-band"
          className="inline-flex rounded-full bg-red-100 px-2 py-0.5 text-xs font-semibold text-red-800 dark:bg-red-900/40 dark:text-red-200"
        >
          {reviewFailure.humanApproved ? t('ai:scriptProposal.overrideApproved') : t('ai:scriptProposal.reviewFailedTitle')}
        </div>
      ) : (
        <div
          data-testid={`script-proposal-risk-${tier}`}
          className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${RISK_CLASS[tier] ?? RISK_CLASS.medium}`}
        >
          {t(/* i18n-dynamic */ `approvals:risk.${tier}`)}
        </div>
      )}
      {verdict && verdictKey && (
        // #10399: the reviewer's recommendation in words. Without it a
        // "changes" verdict was visible only by inference from the findings.
        <p data-testid="script-proposal-review-verdict" data-verdict={verdict} className="mt-2 text-sm font-medium">
          {t(/* i18n-dynamic */ verdictKey)}
        </p>
      )}
      {data.review?.summary && !reviewFailure && (
        <p data-testid="script-proposal-summary" className="mt-2 text-sm">
          {data.review.summary}
        </p>
      )}

      {/* Author's claims */}
      <dl className="mt-3 grid gap-2 text-sm">
        <div>
          <dt className="text-xs text-muted-foreground">{t('ai:scriptProposal.goal')}</dt>
          <dd data-testid="script-proposal-goal">{data.proposal.goal}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('ai:scriptProposal.expectedEffect')}</dt>
          <dd data-testid="script-proposal-expected-effect">{data.proposal.expectedEffect}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('ai:scriptProposal.verificationClaim')}</dt>
          <dd data-testid="script-proposal-verification">{describeClaim(data.proposal.verification)}</dd>
        </div>
        {data.proposal.rollbackNote && (
          <div>
            <dt className="text-xs text-muted-foreground">{t('ai:scriptProposal.rollback')}</dt>
            <dd data-testid="script-proposal-rollback">{data.proposal.rollbackNote}</dd>
          </div>
        )}
      </dl>

      {/* Reviewer findings */}
      {(data.review?.findings.length ?? 0) > 0 && (
        <div className="mt-3">
          <p className="text-xs text-muted-foreground">{t('ai:scriptProposal.findings')}</p>
          <ul className="mt-1 space-y-1">
            {data.review!.findings.map((f, i) => (
              <li key={i} data-testid={`script-proposal-finding-${i}`} data-severity={f.severity} className="text-sm">
                <span className="font-semibold">
                  {t(/* i18n-dynamic */ `ai:scriptProposal.severity${cap(f.severity)}`)}
                </span>{' '}
                {f.text}
                {typeof f.lineRef === 'number' ? ` (L${f.lineRef})` : ''}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Advisory chips — labelled advisory because NOTHING enforces
          blastRadius; it is the reviewer's judgment, not a guardrail. */}
      {(data.review?.blastRadius.length ?? 0) > 0 && (
        <div data-testid="script-proposal-blast-radius" className="mt-3 flex flex-wrap items-center gap-1">
          <span className="text-xs text-muted-foreground">{t('ai:scriptProposal.blastRadius')}</span>
          {data.review!.blastRadius.map((b) => (
            <span key={b} className="rounded bg-muted px-2 py-0.5 text-xs">
              {b}
            </span>
          ))}
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-1">
        <span className="text-xs text-muted-foreground">{t('ai:scriptProposal.touches')}</span>
        {data.proposal.touchClasses.map((c) => (
          <span key={c} data-testid={`script-proposal-touch-${c}`} className="rounded bg-muted px-2 py-0.5 text-xs">
            {c}
          </span>
        ))}
      </div>

      {/* Devices */}
      <div className="mt-3">
        <span className="text-xs text-muted-foreground">{t('ai:scriptProposal.devices')}</span>
        <div data-testid="script-proposal-devices" className="mt-1 flex flex-wrap gap-1">
          {data.devices.map((d) => (
            <span key={d.id} data-testid={`script-proposal-device-${d.id}`} className="rounded bg-muted px-2 py-0.5 text-xs">
              {d.hostname}
            </span>
          ))}
        </div>
      </div>

      {/* Body — read-only Monaco, collapsed past COLLAPSE_AFTER_LINES lines */}
      <div className="mt-3">
        <div
          data-testid="script-proposal-body"
          data-collapsed={String(collapsed)}
          className={collapsed ? 'max-h-64 overflow-hidden' : ''}
        >
          <ReadOnlyScript language={data.proposal.language} content={data.proposal.content} />
        </div>
        {collapsible && (
          <button
            type="button"
            data-testid="script-proposal-body-toggle"
            onClick={() => setExpanded((v) => !v)}
            className="mt-1 text-xs text-blue-500 underline hover:text-blue-400"
          >
            {expanded ? t('ai:scriptProposal.hideCode') : t('ai:scriptProposal.showCode')}
          </button>
        )}
      </div>

      {/* STRICT acknowledgements */}
      {strictHits.length > 0 && (
        <fieldset className="mt-3 rounded-md border border-border p-2" data-testid="script-proposal-acknowledgements">
          <legend className="px-1 text-xs font-medium">{t('ai:scriptProposal.acknowledgeTitle')}</legend>
          {!data.viewer.canAcknowledge && (
            <p data-testid="script-proposal-ack-requirement" className="text-xs text-amber-700 dark:text-amber-300">
              {t('ai:scriptProposal.acknowledgeRequirement')}
            </p>
          )}
          {strictHits.map((hit, i) => (
            <label key={hit} className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                data-testid={`script-proposal-ack-${i}`}
                disabled={!data.viewer.canAcknowledge}
                checked={acked.has(hit)}
                onChange={(e) =>
                  setAcked((prev) => {
                    const next = new Set(prev);
                    if (e.target.checked) next.add(hit);
                    else next.delete(hit);
                    return next;
                  })
                }
              />
              <span>{hit}</span>
            </label>
          ))}
          {!allAcked && data.viewer.canAcknowledge && (
            <p className="text-xs text-muted-foreground">{t('ai:scriptProposal.acknowledgeIncomplete')}</p>
          )}
        </fieldset>
      )}

      <p data-testid="script-proposal-expiry" className="mt-3 text-xs text-muted-foreground">
        {t('ai:scriptProposal.expiresIn', { duration: formatRemaining(data.proposal.expiresAt) })}
      </p>

      {/* Run / verification state — makes the reason Save-to-library is
          absent visible instead of mysterious, and says plainly when the
          proposal has not run at all (#10399). */}
      <p data-testid="script-proposal-verification-state" data-outcome={runState.outcome} className="mt-1 text-xs text-muted-foreground">
        {t(/* i18n-dynamic */ runState.key)}
      </p>

      {/* The page reads what this card read: who got here may open it. */}
      <a
        data-testid="script-proposal-open-page"
        href={`/ai-script-proposals/${proposalId}`}
        // Beside the card: a note typed here is not lost.
        target="_blank"
        rel="noopener"
        className="mt-1 inline-block text-sm font-medium text-primary hover:underline"
      >
        {t('ai:scriptProposal.openPage')}{' '}
        <span className="sr-only">{t('ai:scriptProposal.opensInNewTab')}</span>
      </a>

      {/* #10954: the failure, next to what a person may do about it. Not gated
          on readOnly: the deep link is exactly where such a proposal is opened,
          and with no intent there is no other surface to decide it on. */}
      {reviewFailure && (
        <div
          data-testid="script-proposal-review-failure"
          className="mt-3 rounded-md border border-red-300 bg-red-50 p-3 dark:border-red-900 dark:bg-red-950/30"
        >
          <p className="text-sm font-medium">{t('ai:scriptProposal.reviewFailedTitle')}</p>
          <p data-testid="script-proposal-review-failure-reason" className="mt-1 text-xs">
            {reviewFailure.reason ?? t('ai:scriptProposal.reviewFailureUnknown')}
          </p>
          {(canOverrideRun || canOverrideSave) && (
            <>
              <p className="mt-2 text-xs text-muted-foreground">{t('ai:scriptProposal.overrideExplain')}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {canOverrideRun && (
                  <button
                    type="button"
                    data-testid="script-proposal-override-run"
                    disabled={submitting || overrideBlockedByStrict}
                    onClick={() => setOverrideConfirmOpen(true)}
                    className="rounded-md border border-red-400 px-3 py-1.5 text-xs font-medium transition-colors hover:bg-red-100 disabled:opacity-50 dark:hover:bg-red-900/40"
                  >
                    {t('ai:scriptProposal.overrideRun')}
                  </button>
                )}
                {canOverrideSave && (
                  <button
                    type="button"
                    data-testid="script-proposal-override-save"
                    disabled={submitting || overrideBlockedByStrict}
                    onClick={() => setPromoteOpen(true)}
                    className="rounded-md border px-3 py-1.5 text-xs font-medium transition-colors hover:bg-muted disabled:opacity-50"
                  >
                    {t('ai:scriptProposal.overrideSave')}
                  </button>
                )}
              </div>
            </>
          )}
          {overrideConfirmOpen && canOverrideRun && (
            <div data-testid="script-proposal-override-confirm" className="mt-2 rounded-md border border-border bg-background p-2">
              <p className="text-xs">{t('ai:scriptProposal.overrideRunNotice')}</p>
              <div className="mt-2 flex justify-end gap-2">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => setOverrideConfirmOpen(false)}
                  className="rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
                >
                  {t('common:actions.cancel')}
                </button>
                <button
                  type="button"
                  data-testid="script-proposal-override-confirm-submit"
                  disabled={submitting}
                  onClick={() => void submitOverrideRun()}
                  className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-50"
                >
                  {t('ai:scriptProposal.overrideRunConfirm')}
                </button>
              </div>
            </div>
          )}
          {overrideError && (
            <p data-testid="script-proposal-override-error" className="mt-2 text-xs text-destructive">
              {overrideError}
            </p>
          )}
        </div>
      )}
      {undeliveredCount > 0 && (
        <p data-testid="script-proposal-override-undelivered" className="mt-2 text-xs text-amber-700 dark:text-amber-300">
          {t('ai:scriptProposal.overrideRunUndelivered', { count: undeliveredCount })}
        </p>
      )}

      {!readOnly && !reviewFailed && data.viewer.canDecide && (
        <div className="mt-3 flex gap-2">
          <button
            type="button"
            data-testid="script-proposal-approve-button"
            disabled={approveDisabled}
            onClick={() => onApprove?.(strictHits.filter((h) => acked.has(h)))}
            className="flex items-center gap-1.5 rounded-md bg-green-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-green-500 disabled:opacity-50"
          >
            {t('ai:aiApprovalDialog.approve')}
          </button>
          <button
            type="button"
            data-testid="script-proposal-request-changes-button"
            onClick={() => setNoteOpen(true)}
            className="flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors hover:bg-muted"
          >
            {t('ai:scriptProposal.requestChanges')}
          </button>
          <button
            type="button"
            data-testid="script-proposal-reject-button"
            onClick={() => onReject?.()}
            className="flex items-center gap-1.5 rounded-md bg-gray-200 px-3 py-1.5 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-300 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600"
          >
            {t('ai:aiApprovalDialog.reject')}
          </button>
        </div>
      )}

      {noteOpen && (
        <div className="mt-2">
          <textarea
            data-testid="script-proposal-note-input"
            value={note}
            placeholder={t('ai:scriptProposal.notePlaceholder')}
            onChange={(e) => {
              setNote(e.target.value);
              setNoteError(null);
            }}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm"
          />
          {noteError && (
            <p data-testid="script-proposal-note-error" className="text-xs text-destructive">
              {noteError}
            </p>
          )}
          <button
            type="button"
            data-testid="script-proposal-request-changes-submit"
            disabled={submitting}
            onClick={() => void submitNote()}
            className="mt-1 rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
          >
            {t('ai:scriptProposal.sendBack')}
          </button>
        </div>
      )}

      {/* Save to library — status-gated (spec §4.8 / D5): the button appears
          only once the proposal has actually run and verified, and is then
          ENABLED on the viewer's own canPromote so a read-only viewer still
          sees why the action is unavailable rather than the button vanishing. */}
      {data.proposal.status === 'verified' && (
        <div className="mt-3">
          <button
            type="button"
            data-testid="script-proposal-save-to-library"
            disabled={!data.viewer.canPromote}
            onClick={() => setPromoteOpen(true)}
            className="rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
          >
            {t('ai:scriptProposal.saveToLibrary')}
          </button>
        </div>
      )}
      {promoteOpen && (
        <SaveProposalToLibraryDialog
          proposalId={proposalId}
          goal={data.proposal.goal}
          onClose={() => setPromoteOpen(false)}
          onPromoted={() => {
            reload();
            onChanged?.();
          }}
          override={canOverrideSave ? { acknowledgedPatterns: strictHits.filter((h) => acked.has(h)) } : undefined}
        />
      )}
    </section>
  );
}
