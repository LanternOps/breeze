/**
 * The sentence for what became of an attempt Wisp's policy decided (#12956
 * W03b, plan D11). One place, so the concern card and both approvals views say
 * the same thing, in words: no operation key, id, code or raw key reaches a
 * person.
 *
 * "Did this" is said only for an attempt a device result confirms (phase `sent`
 * on a finished row). A could-not-confirm attempt never says it, whatever else
 * the row holds. `null` means the attempt adds nothing to the caller's own
 * wording (an older API, or a phase with nothing to say).
 */
import type { TFunction } from 'i18next';
import type { WispConcernAttempt } from '@breeze/shared';
import { withdrawalCategory } from './wispAttempt';

export type WispAttemptRowState = 'in_progress' | 'done' | 'failed' | 'other';

export function wispAttemptSentence(
  t: TFunction,
  attempt: WispConcernAttempt,
  row: { state: WispAttemptRowState; verification?: string | null; target: string },
): string | null {
  const { target } = row;
  if (attempt.phase === 'unconfirmed') return t('ai:wispConcerns.proposal.attempt.unconfirmed', { target });
  if (attempt.phase === 'not_sent') return t('ai:wispConcerns.proposal.attempt.notSent', { target });
  if (attempt.phase === 'withdrawn') {
    return t('ai:wispConcerns.proposal.attempt.withdrawn', {
      target,
      reason: t(/* i18n-dynamic */ `ai:wispConcerns.proposal.attempt.why.${withdrawalCategory(attempt.reason)}`),
    });
  }
  if (row.state === 'in_progress') return t('ai:wispConcerns.proposal.attempt.inProgress');
  if (attempt.phase === 'sent' && row.state === 'done') {
    return row.verification
      ? t(/* i18n-dynamic */ `ai:wispConcerns.proposal.attempt.restarted.${row.verification}`, { target })
      : t('ai:wispConcerns.proposal.attempt.done', { target });
  }
  if (attempt.phase === 'sent' && row.state === 'failed') return t('ai:wispConcerns.proposal.attempt.failed', { target });
  return null;
}
