import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { STATE_BUTTON } from './stateButton';

export interface ErrorStateProps {
  /** The server's message, when it sent one. */
  message?: string;
  /** Pass it only when the failure can pass: a request the server refused as invalid fails again. */
  onRetry?(): void;
  kind?: 'error' | 'timeout';
  /** `sm` = a section or tab panel. */
  size?: 'sm' | 'md';
  /** What failed, when the page can name it ("The alerts could not be loaded"). */
  title?: string;
  /** What the user can do about it, in place of the timeout's own sentence. */
  hint?: string;
  testId: string;
  /** Defaults to `<testId>-retry`. */
  retryTestId?: string;
}

const SIZE_CLASSES = { sm: 'px-2 py-1.5 text-xs', md: 'px-3 py-2 text-sm' } as const;

/** A load that failed, drawn in the place of what did not load. Never a toast. */
export function ErrorState({
  message,
  onRetry,
  kind = 'error',
  size = 'md',
  title,
  hint,
  testId,
  retryTestId = `${testId}-retry`,
}: ErrorStateProps): JSX.Element {
  const { t } = useTranslation('common');
  const timedOut = kind === 'timeout';
  const advice = hint ?? (timedOut && onRetry ? t('stateParts.error.timeoutHint') : undefined);
  return (
    <div
      role="alert"
      className={`rounded-md border border-destructive/40 bg-destructive/10 text-destructive ${SIZE_CLASSES[size]}`}
      data-testid={testId}
    >
      <p className="font-medium">
        {title ?? (timedOut ? t('stateParts.error.timeoutTitle') : t('stateParts.error.title'))}
      </p>
      {advice && <p>{advice}</p>}
      {message && <p>{message}</p>}
      {onRetry && (
        <button type="button" className={`${STATE_BUTTON} mt-2`} onClick={() => onRetry()} data-testid={retryTestId}>
          {t('stateParts.error.retry')}
        </button>
      )}
    </div>
  );
}
