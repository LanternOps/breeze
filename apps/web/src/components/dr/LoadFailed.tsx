import { AlertTriangle, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';

type LoadFailedProps = {
  message: string;
  onRetry: () => void;
  testId: string;
  /** `block` stands in place of content that was never read; `notice` sits above content that is still shown. */
  variant?: 'block' | 'notice';
};

/** A read that failed, said where its content belongs, with Retry. */
export function LoadFailed({ message, onRetry, testId, variant = 'block' }: LoadFailedProps) {
  const { t } = useTranslation('common');
  const retry = (
    <button
      type="button"
      onClick={onRetry}
      className="inline-flex shrink-0 items-center gap-1.5 rounded-md border bg-background px-3 py-1.5 text-sm text-foreground hover:bg-muted"
    >
      <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
      {t('actions.retry')}
    </button>
  );

  if (variant === 'notice') {
    return (
      <div
        role="status"
        data-testid={testId}
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
      >
        <span className="flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
          {message}
        </span>
        {retry}
      </div>
    );
  }

  return (
    <div
      role="alert"
      data-testid={testId}
      className="flex flex-col items-center gap-3 rounded-lg border border-dashed px-6 py-12 text-center"
    >
      <AlertTriangle className="h-7 w-7 text-destructive" aria-hidden="true" />
      <p className="text-sm font-medium text-foreground">{message}</p>
      {retry}
    </div>
  );
}
