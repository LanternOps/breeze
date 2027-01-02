import type { JSX, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import AccessDenied from '../AccessDenied';
import { EmptyState } from '../EmptyState';
import { UnreadableFilterState } from '../filter/UnreadableFilterState';
import { OrgRequiredState } from '../OrgRequiredState';
import { ErrorState } from '../states/ErrorState';
import { LoadingState } from '../states/LoadingState';
import { NoMatchState } from '../states/NoMatchState';

export { ListSkeleton } from '../states/LoadingState';
export { useDelayedFlag } from '../states/useDelayedFlag';

export type ListViewState =
  | { kind: 'loading' }
  | { kind: 'empty' }
  | { kind: 'noMatch' }
  /** The filter cannot be read, or the source cannot send it; nothing was loaded. */
  | { kind: 'unreadable' }
  /** `retryable: false`: the server refused the request itself, so the same one fails again. */
  | { kind: 'error'; message: string; retryable?: boolean }
  | { kind: 'timeout'; message: string }
  | { kind: 'forbidden'; message?: string }
  | { kind: 'orgRequired' };

export type ListStateOverrides = Partial<
  Record<'empty' | 'noMatch' | 'error' | 'timeout' | 'forbidden' | 'orgRequired', ReactNode>
>;

export interface ListStatesProps {
  state: ListViewState;
  columnCount: number;
  /** What the list holds, in the plural (`NoMatchState`). */
  object: string;
  overrides?: ListStateOverrides;
  onRetry?(): void;
  onClearFilters?(): void;
  testId: string;
}

/** The shared state parts, with a list's own words and test ids. */
export function ListStates({
  state,
  columnCount,
  object,
  overrides,
  onRetry,
  onClearFilters,
  testId,
}: ListStatesProps): JSX.Element {
  const { t } = useTranslation('common');

  switch (state.kind) {
    case 'loading':
      return <LoadingState layout="rows" columns={columnCount} testId={`${testId}-loading`} />;
    case 'empty':
      return (
        <>
          {overrides?.empty ?? (
            <EmptyState title={t('list.states.emptyTitle')} testId={`${testId}-empty`} />
          )}
        </>
      );
    case 'noMatch':
      return (
        <>
          {overrides?.noMatch ?? (
            <NoMatchState
              object={object}
              onClearFilters={onClearFilters}
              testId={`${testId}-no-match`}
              clearTestId={`${testId}-clear-filters`}
            />
          )}
        </>
      );
    case 'unreadable':
      return (
        <UnreadableFilterState
          onClear={onClearFilters}
          testId={`${testId}-unreadable`}
          clearTestId={`${testId}-clear-filters`}
        />
      );
    case 'error':
      return (
        <>
          {overrides?.error ?? (
            <ErrorState
              title={t('list.states.errorTitle')}
              message={state.message}
              onRetry={state.retryable === false ? undefined : onRetry}
              testId={`${testId}-error`}
              retryTestId={`${testId}-retry`}
            />
          )}
        </>
      );
    case 'timeout':
      return (
        <>
          {overrides?.timeout ?? (
            <ErrorState
              kind="timeout"
              title={t('list.states.timeoutTitle')}
              hint={t('list.states.timeoutDescription')}
              message={state.message}
              onRetry={onRetry}
              testId={`${testId}-timeout`}
              retryTestId={`${testId}-retry`}
            />
          )}
        </>
      );
    case 'forbidden':
      return <>{overrides?.forbidden ?? <AccessDenied message={state.message} testId={`${testId}-forbidden`} />}</>;
    case 'orgRequired':
      return <>{overrides?.orgRequired ?? <OrgRequiredState testId={`${testId}-org-required`} />}</>;
  }
}
