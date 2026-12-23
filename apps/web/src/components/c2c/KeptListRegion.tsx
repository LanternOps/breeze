import type { JSX, ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ErrorState, LoadErrorState, LoadingState, StateRegion, useDelayedFlag } from '../shared/states';
import type { KeptList } from './useKeptList';

interface KeptListRegionProps<T> {
  list: KeptList<T>;
  /** What the list holds, for screen readers. */
  label: string;
  /** What failed ("Failed to load jobs"). */
  errorTitle: string;
  /** What an empty list says, once an answer said that it is empty. */
  emptyText: string;
  columns: number;
  /** Prefix: `<testId>-list`, `<testId>-error`, `<testId>-loading`. */
  testId: string;
  children: (rows: T[], emptyText: string) => ReactNode;
}

/**
 * The table of a `KeptList` with its states. Rows that were read stay while the
 * list is read again and after a read that failed; the error stands above them.
 */
export function KeptListRegion<T>({
  list, label, errorTitle, emptyText, columns, testId, children,
}: KeptListRegionProps<T>): JSX.Element {
  const { t } = useTranslation('common');
  const { rows, error, loading, reload } = list;
  const slow = useDelayedFlag(loading && rows !== null);

  let content: ReactNode;
  if (rows === null) {
    content = error && !loading
      ? <LoadErrorState error={error} onRetry={reload} title={errorTitle} testId={`${testId}-error`} />
      : <LoadingState layout="rows" columns={columns} label={label} testId={`${testId}-loading`} />;
  } else {
    content = (
      <>
        {error && (
          <ErrorState
            kind={error.kind === 'timeout' ? 'timeout' : 'error'}
            title={errorTitle}
            message={error.message}
            onRetry={error.retryable ? reload : undefined}
            busy={loading}
            testId={`${testId}-error`}
          />
        )}
        {/* An empty answer from before the failure says nothing about now. */}
        {!(error && rows.length === 0) && (
          <div className="relative">
            {children(rows, loading ? t('stateParts.loading') : emptyText)}
            {slow && rows.length > 0 && (
              <p
                role="status"
                className="pointer-events-none absolute right-3 top-3 inline-flex items-center gap-1 rounded-full border bg-card px-2 py-0.5 text-xs text-muted-foreground"
              >
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> {t('stateParts.loading')}
              </p>
            )}
          </div>
        )}
      </>
    );
  }
  return (
    <StateRegion label={label}>
      <div className="space-y-3" aria-busy={loading} data-testid={`${testId}-list`}>{content}</div>
    </StateRegion>
  );
}
