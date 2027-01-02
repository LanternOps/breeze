import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import type { LostAnswer, LostAnswerState } from '../../lib/useLostAnswer';
import ReadFailed from './ReadFailed';

/** What a button that waits for `lost` takes: reachable, with the notice as its reason. */
export const heldBy = (lost: LostAnswer, noticeId: string) =>
  (lost.waiting ? { 'aria-disabled': true, 'aria-describedby': noticeId } : {});

/** The look of a button that waits. */
export const HELD_BUTTON = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

/** What is known after a lost answer, above the buttons of the form. See `useLostAnswer`. */
export function LostAnswerNotice({ lost, id, messages, testId = 'lost-answer' }: {
  lost: LostAnswer;
  id: string;
  /** Where the general words do not fit. */
  messages?: Partial<Record<LostAnswerState, string>>;
  testId?: string;
}) {
  const { t } = useTranslation('common');
  if (!lost.state) return null;
  const general: Record<LostAnswerState, string> = {
    reading: t('lostAnswer.reading'),
    unread: t('lostAnswer.unread'),
    absent: t('lostAnswer.absent'),
  };
  return (
    <div id={id}>
      <ReadFailed
        variant="warning"
        message={messages?.[lost.state] ?? general[lost.state]}
        onRetry={lost.lookAgain}
        retrying={lost.state === 'reading'}
        testId={testId}
        retryTestId={`${testId}-retry`}
      />
    </div>
  );
}
