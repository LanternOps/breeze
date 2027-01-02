import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { ThumbsDown, ThumbsUp } from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatPercent } from '@/lib/i18n/format';
import type { AlertAiVerdictSummaryDto } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { handleActionError, runAction } from '../../lib/runAction';
import { i18n } from '../../lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { CHIP_TONE } from '../shared/chipTones';

/**
 * Phase 2 wave P2-1 (alert verdicts), Task 15. The literal `error` string
 * `POST /ai/agents/verdicts/:id/feedback` answers with on 409 — Task 8's
 * `recordVerdictFeedback` 'conflict' branch, wired in
 * `apps/api/src/routes/aiAgents.ts`. No machine `code` accompanies it, so the
 * token itself is what `runAction`'s `friendly` callback matches on to swap
 * the generic feedbackFailed toast for a clearer "already recorded" message.
 */
const FEEDBACK_CONFLICT_ERROR = 'Feedback already recorded by another user';

/**
 * POSTs thumbs up/down for one alert verdict. Exported (rather than folded
 * into a component) so the alert list row (AlertList.tsx), the routed detail
 * page (AlertDetailPage.tsx), and the inline detail modal (AlertDetails.tsx)
 * share one runAction-wrapped implementation instead of each duplicating the
 * fetch — mirrors `decideIntentApproval` in `lib/intentApprovals.ts`.
 *
 * Unlike `decideIntentApproval` (which deliberately OMITS `onUnauthorized`
 * because ITS route's 401 means a rejected WebAuthn assertion, not session
 * expiry — see that function's own docstring), this route
 * (`POST /ai/agents/verdicts/:id/feedback`) is gated only by the standard
 * `requireAiRead` auth middleware, so a 401 here really does mean the
 * session expired. `onUnauthorized` therefore mirrors
 * `AlertDetailPage.tsx`'s `handleAcknowledge`/`handleResolve` exactly: same
 * redirect, no toast on top of the navigation (review fix, P2-1 Task 15).
 */
export async function submitVerdictFeedback(
  verdictId: string,
  feedback: 'up' | 'down',
): Promise<void> {
  await runAction({
    request: () =>
      fetchWithAuth(`/ai/agents/verdicts/${verdictId}/feedback`, {
        method: 'POST',
        body: JSON.stringify({ feedback }),
      }),
    errorFallback: i18n.t('alerts:alertVerdict.feedbackFailed'),
    friendly: (token) =>
      token === FEEDBACK_CONFLICT_ERROR ? i18n.t('alerts:alertVerdict.feedbackTaken') : undefined,
    successMessage: i18n.t('alerts:alertVerdict.feedbackThanks'),
    onUnauthorized: () => void navigateTo('/login', { replace: true }),
  });
}

const CLASSIFICATION_STYLES: Record<AlertAiVerdictSummaryDto['classification'], string> = {
  actionable: CHIP_TONE.warning,
  transient_self_healed: CHIP_TONE.neutral,
  recurring_pattern: CHIP_TONE.neutral,
  duplicate_of_group: CHIP_TONE.neutral,
  needs_human: CHIP_TONE.info,
};

type AlertVerdictBadgeProps = {
  verdict: AlertAiVerdictSummaryDto;
  /** Left out for a person who may not vote: the verdict then has no buttons. */
  onFeedback?: (feedback: 'up' | 'down') => Promise<void>;
  /** In a list: the confidence is a number, its word only in the title and for a screen reader. */
  compact?: boolean;
};

export default function AlertVerdictBadge({ verdict, onFeedback, compact = false }: AlertVerdictBadgeProps) {
  const { t } = useTranslation('alerts');
  // The verdict a vote is on its way for.
  const [submittingFor, setSubmittingFor] = useState<string | null>(null);
  // Seeded from the verdict's own persisted feedback — a page landing on an
  // already-decided verdict must render the SELECTED state immediately, not
  // just after a fresh click in this session.
  //
  // Minor 9 (P2-1 wave B task 16d): a recorded vote no longer locks the
  // buttons. The API's compare-and-swap (`recordVerdictFeedback`'s `WHERE
  // feedback_by IS NULL OR feedback_by = <this user>`) lets the SAME user
  // change their own vote, so both buttons stay enabled after a decision —
  // only an in-flight submission disables them. `decided` still drives the
  // selected (`aria-pressed`) visual.
  const [vote, setVote] = useState({ id: verdict.id, stored: verdict.feedback, decided: verdict.feedback });
  // Another verdict took the place of this one, or its stored vote changed.
  if (vote.id !== verdict.id || vote.stored !== verdict.feedback) {
    setVote({ id: verdict.id, stored: verdict.feedback, decided: verdict.feedback });
  }
  const { decided } = vote;
  const locked = submittingFor === verdict.id;

  // #4445 — a decided verdict used to look identical whether the CURRENT
  // tech voted or a colleague did, so a same-alert-different-tech click
  // only found out via a bare 409 toast. `feedbackByName` (resolved by the
  // alerts route, `routes/alerts/actorNames.ts`) answers "who voted" up
  // front. Only shown once decided — an undecided verdict has no voter to
  // name — and only when the name actually resolved (a deleted user's
  // `feedbackByName` comes back `null`, not a raw uuid).
  const feedbackByLabel = decided && verdict.feedbackByName
    ? t('alertVerdict.feedbackBy', { name: verdict.feedbackByName })
    : null;

  const pct = Math.round(verdict.confidence * 100);
  const confidence = t('alertVerdict.confidence', { pct });

  const handleFeedback = async (value: 'up' | 'down') => {
    if (locked || !onFeedback) return;
    const { id } = verdict;
    setSubmittingFor(id);
    try {
      await onFeedback(value);
      setVote((now) => (now.id === id ? { ...now, decided: value } : now));
    } catch (err) {
      // CLAUDE.md "Web Mutation Handlers" catch pattern: a 401 was already
      // redirected (submitVerdictFeedback's onUnauthorized) with no toast on
      // top of the navigation; any other ActionError was already toasted by
      // runAction inside submitVerdictFeedback; anything else (a non-runAction
      // onFeedback implementation) gets a fallback toast so a failure is
      // never silent. Buttons just re-enable either way so the user can retry.
      handleActionError(err, t('alertVerdict.feedbackFailed'));
    } finally {
      setSubmittingFor((now) => (now === id ? null : now));
    }
  };

  // 24 px for a mouse, 36 px on a phone. The padding of the badge gives way, so a row of the list stays as high.
  const buttonStyle = (value: 'up' | 'down') =>
    cn(
      'inline-flex h-6 w-6 items-center justify-center rounded-full transition disabled:cursor-not-allowed max-sm:h-9 max-sm:w-9',
      decided === value ? 'bg-primary text-primary-foreground' : locked ? 'opacity-40' : 'hover:bg-foreground/10',
    );

  return (
    <span
      data-testid="alert-verdict-badge"
      title={[compact && confidence, verdict.rationale, feedbackByLabel].filter(Boolean).join('\n')}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border font-medium',
        'max-w-full text-xs',
        compact ? 'px-2' : 'px-2.5',
        onFeedback ? 'pr-0.5' : compact ? 'py-0.5' : 'py-1',
        CLASSIFICATION_STYLES[verdict.classification]
      )}
    >
      <span>{t(/* i18n-dynamic */ `alertVerdict.label.${verdict.classification}`)}</span>
      {compact ? (
        <span className="relative whitespace-nowrap">
          <span aria-hidden="true">{formatPercent(pct / 100)}</span>
          <span className="sr-only">{confidence}</span>
        </span>
      ) : <span>{confidence}</span>}
      {feedbackByLabel && (
        <span data-testid="alert-verdict-feedback-by" className="min-w-0 max-w-[8rem] truncate">
          {feedbackByLabel}
        </span>
      )}
      {onFeedback && (
        <span className="-ml-1 flex shrink-0 items-center">
          <button
            type="button"
            data-testid="alert-verdict-feedback-up"
            aria-label={t('alertVerdict.feedbackUp')}
            title={t('alertVerdict.feedbackUp')}
            aria-pressed={decided === 'up'}
            disabled={locked}
            onClick={(e) => {
              e.stopPropagation();
              void handleFeedback('up');
            }}
            className={buttonStyle('up')}
          >
            <ThumbsUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            data-testid="alert-verdict-feedback-down"
            aria-label={t('alertVerdict.feedbackDown')}
            title={t('alertVerdict.feedbackDown')}
            aria-pressed={decided === 'down'}
            disabled={locked}
            onClick={(e) => {
              e.stopPropagation();
              void handleFeedback('down');
            }}
            className={buttonStyle('down')}
          >
            <ThumbsDown className="h-3.5 w-3.5" />
          </button>
        </span>
      )}
    </span>
  );
}
