import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { useStateRegion } from './states/StateRegion';

interface Props {
  /** What could not be read, in the page's own words. */
  message: ReactNode;
  /** Return the read's promise and Retry takes no second press until it settles. */
  onRetry: () => unknown;
  /** True while the retried read is on its way, when the host tracks it. */
  retrying?: boolean;
  /** `inline`: one line inside a card or form. `warning`: a notice above content that is still shown. */
  variant?: 'inline' | 'warning';
  testId?: string;
  retryTestId?: string;
}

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
  const retry = async () => {
    setPending(true);
    try { await onRetry(); } finally { setPending(false); }
  };
  return (
    <div role="alert" className={STYLES[variant]} data-testid={testId}>
      {message}{' '}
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
