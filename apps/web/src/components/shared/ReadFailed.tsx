import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';

interface Props {
  /** What could not be read, in the page's own words. */
  message: ReactNode;
  /** Return the read's promise and Retry stays disabled until it settles. */
  onRetry: () => unknown;
  /** True while the retried read is on its way, when the host tracks it. */
  retrying?: boolean;
  /** `inline`: one line inside a card or form. `box`: a bordered notice.
   *  `warning`: a bordered notice above content that is still shown. */
  variant?: 'inline' | 'box' | 'warning';
  testId?: string;
  retryTestId?: string;
}

const STYLES = {
  inline: 'text-xs text-destructive',
  box: 'rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive',
  warning: 'rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-foreground dark:text-warning',
} as const;

/** A read that failed, said where its result would have been, with Retry. */
export default function ReadFailed({ message, onRetry, retrying = false, variant = 'inline', testId, retryTestId }: Props) {
  const { t } = useTranslation('common');
  const [pending, setPending] = useState(false);
  const retry = async () => {
    setPending(true);
    try { await onRetry(); } finally { setPending(false); }
  };
  return (
    <div role="alert" className={STYLES[variant]} data-testid={testId}>
      {message}{' '}
      <button
        type="button"
        onClick={() => void retry()}
        disabled={retrying || pending}
        data-testid={retryTestId}
        className="font-medium underline hover:text-foreground disabled:opacity-50"
      >
        {t('actions.retry')}
      </button>
    </div>
  );
}
