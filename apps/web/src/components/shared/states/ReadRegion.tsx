import type { JSX, ReactNode } from 'react';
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
  /** Prefix: `<testId>-error`, `<testId>-loading`, `<testId>-denied`. */
  testId: string;
  size?: 'sm' | 'md';
  children: (data: T) => ReactNode;
}

/** The states of a `useRead` and its content, taking turns in one `StateRegion`. */
export function ReadRegion<T>({ read, label, errorTitle, layout, testId, size, children }: ReadRegionProps<T>): JSX.Element {
  let content: ReactNode;
  if (read.data !== null) content = children(read.data);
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
