import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { parseWispAttempt } from '@/lib/wispAttempt';
import { wispAttemptSentence, type WispAttemptRowState } from '@/lib/wispAttemptSentence';

/**
 * #12956 W03b (plan D11): what became of a request Wisp's own policy decided,
 * in words. Read-only: it carries no control, so a request Wisp is handling
 * can never be approved or denied from here. The same sentences as the concern
 * card (one helper), so the three places never disagree.
 */

/** The attempt the approvals wire carries on a row (`wispAttempt`), or null when absent or unreadable. */
export function approvalWispAttempt(row: { wispAttempt?: unknown }) {
  return parseWispAttempt(row.wispAttempt);
}

export default function WispHandledLine({
  attempt,
  state,
  target,
  testId,
}: {
  attempt: NonNullable<ReturnType<typeof approvalWispAttempt>>;
  state: WispAttemptRowState;
  target: string;
  testId: string;
}) {
  const { t } = useTranslation('ai');
  const sentence = wispAttemptSentence(t, attempt, { state, target });
  // A phase with nothing to say for this state still says who is handling it.
  const text = sentence ?? t('wispConcerns.proposal.attempt.inProgress');
  return (
    <p className="text-sm" data-testid={testId} data-attempt={attempt.phase}>
      {text}
    </p>
  );
}
