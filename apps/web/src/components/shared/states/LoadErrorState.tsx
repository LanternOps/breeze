import type { JSX } from 'react';
import AccessDenied from '../AccessDenied';
import { ErrorState } from './ErrorState';
import type { LoadError } from './loadError';

export interface LoadErrorStateProps {
  error: LoadError;
  /** Reads again. Offered only when the same read can succeed. */
  onRetry(): void;
  /** What failed ("The assets could not be loaded"). */
  title: string;
  size?: 'sm' | 'md';
  testId: string;
}

/**
 * A `LoadError` as its state: a refusal as `AccessDenied`, the rest as
 * `ErrorState`. For the place of a list that did not load; a record's page
 * draws `notFound` itself, with `NotFoundState`.
 */
export function LoadErrorState({ error, onRetry, title, size, testId }: LoadErrorStateProps): JSX.Element {
  if (error.kind === 'forbidden') return <AccessDenied testId={testId} />;
  return (
    <ErrorState
      kind={error.kind === 'timeout' ? 'timeout' : 'error'}
      title={title}
      message={error.message}
      onRetry={error.retryable ? onRetry : undefined}
      size={size}
      testId={testId}
    />
  );
}
