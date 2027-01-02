import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import type { LostAnswer } from '../../lib/useLostAnswer';
import OutcomeNotice, { type NoticeLines } from './OutcomeNotice';

export { HELD_BUTTON, heldBy } from './OutcomeNotice';

/**
 * The fields of the form. They are locked while it waits: what is typed then
 * would go when the entry is found and the form closes. The browser drops the
 * focus of a field that is locked, so it goes to Retry in the notice, and back
 * to the field when that is open again.
 */
export function LostAnswerFields({ lost, content, noticeId, className = '', children }: {
  lost?: LostAnswer;
  /** What the person entered. Changed after "not in the list yet", it is not thrown away when the first entry is found. */
  content: () => unknown;
  noticeId: string;
  /** The spacing between the fields: they are no direct children of the form. */
  className?: string;
  children: ReactNode;
}) {
  const fields = useRef<HTMLFieldSetElement>(null);
  const cameFrom = useRef<HTMLElement | null>(null);
  const waiting = lost?.waiting ?? false;
  // Here and not in an effect: the notice after it asks for it in the same drawing.
  if (lost) lost.content.current = content;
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
export function LostAnswerNotice({ lost, id, messages, testId = 'lost-answer', retryTestId = `${testId}-retry` }: {
  lost: LostAnswer;
  id: string;
  /** Where the general words do not fit: what is not known, and the lines of the check. */
  messages?: NoticeLines & { notKnown: string; savedBefore?: string };
  testId?: string;
  retryTestId?: string;
}) {
  const { t } = useTranslation('common');
  if (!lost.state) return null;
  const { notKnown, savedBefore, ...lines } = messages ?? { notKnown: t('lostAnswer.notKnown'), open: t('lostAnswer.refused') };
  const saved = lost.state === 'saved' ? lost.saved : null;
  const changes = saved?.changes?.(lost.content.current?.()) ?? false;
  const general = saved && {
    saved: changes === 'name' ? t('lostAnswer.needsName') : changes ? t('lostAnswer.changesIt') : t('lostAnswer.makesAnother'),
  };
  return (
    <OutcomeNotice
      id={id}
      state={lost.state}
      message={saved ? (savedBefore ?? t('lostAnswer.savedBefore', { name: saved.name })) : notKnown}
      lines={{ checking: t('lostAnswer.reading'), unread: t('lostAnswer.unread'), ...(savedBefore ? {} : general), ...lines }}
      onRetry={lost.lookAgain}
      // To the button that waits for it (`heldBy`).
      returnFocus={() => document.querySelector<HTMLElement>(`button[aria-describedby="${id}"]`)?.focus()}
      testId={testId}
      retryTestId={retryTestId}
    >
      {saved && (
        <button type="button" onClick={saved.done} data-testid={`${testId}-keep`} className="font-medium underline hover:text-foreground">
          {t('lostAnswer.keepAsSent')}
        </button>
      )}
    </OutcomeNotice>
  );
}
