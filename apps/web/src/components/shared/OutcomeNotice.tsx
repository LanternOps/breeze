import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import type { NoticeState } from '../../hooks/useOutcomeCheck';
import ReadFailed from './ReadFailed';

/** What a button that waits for the check takes: reachable, with the notice as its reason. */
export const heldBy = ({ waiting }: { waiting: boolean }, noticeId: string) =>
  (waiting ? { 'aria-disabled': true, 'aria-describedby': noticeId } : {});

/** The look of a button that waits. */
export const HELD_BUTTON = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

/** The line about the check, for each state. `retrying` keeps the words of `unread`: only its button changes. */
export type NoticeLines = Partial<Record<Exclude<NoticeState, 'retrying'>, string>>;

interface Props {
  /** The control that waits names it in `aria-describedby`. */
  id: string;
  state: NoticeState;
  /** That no answer came and what is therefore not known, in the page's own words. */
  message: string;
  /** Where the general words do not fit: what is read, and where it would show. */
  lines?: NoticeLines;
  onRetry: () => void;
  /** Retry goes while the focus is on it: where the person goes on. */
  returnFocus: () => void;
  testId?: string;
  retryTestId?: string;
  /** What was typed, where the form itself does not show it meanwhile. */
  children?: ReactNode;
}

/**
 * Stands while the page reads what became of a write whose answer was lost
 * (`lib/outcomeCheck`), and after it while nobody knows. The first sentence
 * stays as it is, so it is read out once; only the line about the check changes.
 */
export default function OutcomeNotice({ id, state, message, lines = {}, onRetry, returnFocus, testId, retryTestId, children }: Props) {
  const { t } = useTranslation('common');
  const general: NoticeLines = {
    checking: t('lostAnswer.checking'), unread: t('lostAnswer.checkFailed'), absent: t('lostAnswer.absent'),
  };
  const line = { ...general, ...lines }[state === 'retrying' ? 'unread' : state];
  return (
    <div id={id} className="mt-2 space-y-1 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-ink" data-testid={testId}>
      <p role="alert">{message}</p>
      {children}
      {state === 'open' || state === 'saved'
        ? line && <p role="alert">{line}</p>
        : <CheckLine line={line!} retrying={state === 'checking' || state === 'retrying'} onRetry={onRetry} returnFocus={returnFocus} retryTestId={retryTestId} />}
    </div>
  );
}

/** One line for every state that has Retry, so that the button stays where it is, with the focus on it. */
function CheckLine({ line, retrying, onRetry, returnFocus, retryTestId }: { line: string; retrying: boolean } & Pick<Props, 'onRetry' | 'returnFocus' | 'retryTestId'>) {
  const root = useRef<HTMLDivElement>(null);
  const latest = useRef(returnFocus);
  latest.current = returnFocus;
  // The clean-up of a layout effect runs while the line is still in the page.
  useLayoutEffect(() => {
    const node = root.current;
    return () => { if (node?.contains(document.activeElement)) latest.current(); };
  }, []);
  return (
    <div ref={root} className="[&>div]:text-inherit">
      <ReadFailed message={line} retrying={retrying} onRetry={onRetry} retryTestId={retryTestId} />
    </div>
  );
}
