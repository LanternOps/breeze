import type { JSX, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import ReadFailed from '../ReadFailed';
import AccessDenied from '../AccessDenied';
import { ErrorState } from './ErrorState';
import { LoadingState, type LoadingStateProps } from './LoadingState';
import { StateRegion } from './StateRegion';
import type { Read } from './useRead';

export interface ReadRegionProps<T> {
  read: Read<T>;
  /** What is read ("Conversations"), for screen readers. */
  label: string;
  /** What failed ("The conversations could not be loaded"). */
  errorTitle: string;
  layout: LoadingStateProps['layout'];
  /** Said above data that was kept when a refresh failed (`keepOnFailure`). */
  refreshFailed?: string;
  /** Prefix: `<testId>-error`, `<testId>-loading`, `<testId>-denied`, `<testId>-stale`. */
  testId: string;
  size?: 'sm' | 'md';
  children: (data: T) => ReactNode;
}

/** The states of a `useRead` and its content, taking turns in one `StateRegion`. */
export function ReadRegion<T>({ read, label, errorTitle, refreshFailed, layout, testId, size, children }: ReadRegionProps<T>): JSX.Element {
  const { t } = useTranslation('common');
  let content: ReactNode;
  if (read.data !== null) {
    content = (
      <>
        {read.error && (
          <div className="mb-4">
            <ReadFailed
              variant="warning"
              message={refreshFailed ?? t('stateParts.error.refreshFailed')}
              onRetry={read.reload}
              retrying={read.loading}
              testId={`${testId}-stale`}
              retryTestId={`${testId}-stale-retry`}
            />
          </div>
        )}
        {children(read.data)}
      </>
    );
  }
  else if (read.error?.kind === 'forbidden') content = <AccessDenied testId={`${testId}-denied`} />;
  else if (read.error) {
    content = (
      <ErrorState
        title={errorTitle}
        message={read.error.message}
        kind={read.error.kind === 'timeout' ? 'timeout' : 'error'}
        size={size}
        onRetry={read.error.retryable ? read.reload : undefined}
        testId={`${testId}-error`}
      />
    );
  } else content = <LoadingState layout={layout} label={label} testId={`${testId}-loading`} />;
  return <StateRegion label={label}>{content}</StateRegion>;
}
