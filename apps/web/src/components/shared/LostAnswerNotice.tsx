import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import type { LostAnswer, LostAnswerState } from '../../lib/useLostAnswer';
import ReadFailed from './ReadFailed';

/** What a button that waits for `lost` takes: reachable, with the notice as its reason. */
export const heldBy = (lost: LostAnswer, noticeId: string) =>
  (lost.waiting ? { 'aria-disabled': true, 'aria-describedby': noticeId } : {});

/** The look of a button that waits. */
export const HELD_BUTTON = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

/**
 * The fields of the form. They are locked while it waits: what is typed then
 * would go when the entry is found and the form closes. The browser drops the
 * focus of a field that is locked, so it goes to Retry in the notice, and back
 * to the field when that is open again.
 */
export function LostAnswerFields({ lost, noticeId, className = '', children }: {
  lost?: LostAnswer;
  noticeId: string;
  /** The spacing between the fields: they are no direct children of the form. */
  className?: string;
  children: ReactNode;
}) {
  const fields = useRef<HTMLFieldSetElement>(null);
  const cameFrom = useRef<HTMLElement | null>(null);
  const waiting = lost?.waiting ?? false;
  useLayoutEffect(() => {
    const active = document.activeElement;
    const nowhere = !active || active === document.body;
    const notice = document.getElementById(noticeId);
    if (waiting) {
      const inFields = fields.current?.contains(active) ?? false;
      cameFrom.current = inFields ? (active as HTMLElement) : null;
      if (inFields || nowhere) notice?.querySelector('button')?.focus();
      return;
    }
    if (cameFrom.current && (nowhere || notice?.contains(active))) cameFrom.current.focus();
    cameFrom.current = null;
  }, [waiting, noticeId]);
  return (
    <fieldset ref={fields} disabled={waiting} className={`min-w-0 disabled:opacity-60 ${className}`}>
      {children}
    </fieldset>
  );
}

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
