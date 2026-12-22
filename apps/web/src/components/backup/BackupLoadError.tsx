import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';

/** A part of the backup page that could not be read. Shown in place of the content, never beside an empty state. */
export default function BackupLoadError({
  message,
  onRetry,
  testId,
  className = '',
}: {
  message: string;
  onRetry?: () => void;
  testId?: string;
  className?: string;
}) {
  const { t } = useTranslation('common');
  return (
    <div
      role="alert"
      data-testid={testId}
      className={`flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive ${className}`}
    >
      <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">{message}</span>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="rounded-md border border-destructive/40 px-2.5 py-1 text-xs font-medium hover:bg-destructive/10"
        >
          {t('actions.retry')}
        </button>
      )}
    </div>
  );
}
