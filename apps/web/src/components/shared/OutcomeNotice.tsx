import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import type { NoticeState } from '../../hooks/useOutcomeCheck';
import ReadFailed from './ReadFailed';

interface Props {
  /** The control that waits names it in `aria-describedby`. */
  id: string;
  state: NoticeState;
  /** That no answer came and what is therefore not known, in the page's own words. */
  message: string;
  onRetry: () => void;
  /** The notice goes while the focus is on its Retry: where the person goes on. */
  returnFocus: () => void;
  testId?: string;
  retryTestId?: string;
  /** What was typed, where the form itself does not show it meanwhile. */
  children?: ReactNode;
}

/**
 * Stands while the page reads what became of a write whose answer was lost
 * (`lib/outcomeCheck`). The first sentence stays as it is, so it is read out
 * once; only the line about the check changes.
 */
export default function OutcomeNotice({ id, state, message, onRetry, returnFocus, testId, retryTestId, children }: Props) {
  const { t } = useTranslation('common');
  const root = useRef<HTMLDivElement>(null);
  const latest = useRef(returnFocus);
  latest.current = returnFocus;
  // The clean-up of a layout effect runs while the notice is still in the page.
  useLayoutEffect(() => {
    const node = root.current;
    return () => { if (node?.contains(document.activeElement)) latest.current(); };
  }, []);
  return (
    <div ref={root} id={id} className="mt-2 space-y-1 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-ink" data-testid={testId}>
      <p role="alert">{message}</p>
      {children}
      {state === 'open' ? null : state === 'checking'
        ? <p>{t('outcome.checking')}</p>
        : <ReadFailed message={t('outcome.checkFailed')} retrying={state === 'retrying'} onRetry={onRetry} retryTestId={retryTestId} />}
    </div>
  );
}
