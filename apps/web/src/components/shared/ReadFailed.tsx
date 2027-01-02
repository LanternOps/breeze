import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { useStateRegion } from './states/StateRegion';

interface Props {
  /** What could not be read, in the page's own words. */
  message: ReactNode;
  /**
   * Return the read's promise, or pass `retrying`: Retry takes no second press until the read
   * is over, and a failure that leaves this notice where it is gets announced again.
   */
  onRetry: () => unknown;
  /** True while the retried read is on its way, when the host tracks it. */
  retrying?: boolean;
  /** `inline`: one line inside a card or form. `warning`: a notice above content that is still shown. */
  variant?: 'inline' | 'warning';
  testId?: string;
  retryTestId?: string;
}

const isPromise = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as PromiseLike<unknown> | null | undefined)?.then === 'function';

const STYLES = {
  inline: 'text-xs text-destructive',
  warning: 'rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-foreground dark:text-warning',
} as const;

/**
 * A failed read said in one line, for the places `ErrorState` is too much: a
 * field of a form, a row, or above content that stays on screen. A page or
 * section that shows nothing else uses `ErrorState`. Inside a `StateRegion`,
 * Retry keeps focus.
 */
export default function ReadFailed({ message, onRetry, retrying = false, variant = 'inline', testId, retryTestId }: Props) {
  const { t } = useTranslation('common');
  const region = useStateRegion();
  const [pending, setPending] = useState(false);
  const busy = retrying || pending;
  const noticeRef = useRef<HTMLDivElement>(null);
  /** What the notice said when Retry was pressed, until that read is over. */
  const asked = useRef<{ node: Node | null | undefined; text: string | null | undefined; started: boolean } | null>(null);
  const [failedAgain, setFailedAgain] = useState(0);
  const retry = async () => {
    asked.current = { node: noticeRef.current?.firstChild, text: noticeRef.current?.textContent, started: false };
    const read = onRetry();
    if (!isPromise(read)) return;
    setPending(true);
    try { await read; } finally { setPending(false); }
  };
  // The same words that stay are not read out a second time, so they are put in anew.
  // Not when the host brought new ones, nor after a refresh that nobody asked for.
  useEffect(() => {
    const before = asked.current;
    if (!before) return;
    if (busy) before.started = true;
    else if (before.started) {
      asked.current = null;
      const now = noticeRef.current;
      const active = document.activeElement;
      // A link in the message keeps the focus: it would go with the words.
      const inMessage = now?.contains(active) && !active?.matches('[data-state-retry]');
      if (now?.firstChild === before.node && now?.textContent === before.text && !inMessage) {
        setFailedAgain((n) => n + 1);
      }
    }
  });
  return (
    <div ref={noticeRef} role="alert" className={STYLES[variant]} data-testid={testId}>
      <Fragment key={failedAgain}>{message}</Fragment>{' '}
      <button
        type="button"
        // Not `disabled`, which would drop focus.
        aria-disabled={busy || undefined}
        onClick={(event) => {
          if (busy) return;
          region?.retryStarted(event.currentTarget);
          void retry();
        }}
        data-state-retry=""
        data-testid={retryTestId}
        className="font-medium underline hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
      >
        {t('actions.retry')}
      </button>
    </div>
  );
}
