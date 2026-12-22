import type { JSX, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import AccessDenied from '../AccessDenied';
import { FilterX } from 'lucide-react';
import { EmptyState } from '../EmptyState';
import { OrgRequiredState } from '../OrgRequiredState';
import { ErrorState } from '../states/ErrorState';
import { LoadingState } from '../states/LoadingState';
import { NoMatchState } from '../states/NoMatchState';
import { STATE_BUTTON } from '../states/stateButton';
import { useStateRegion } from '../states/StateRegion';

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
  Record<'empty' | 'noMatch' | 'error' | 'forbidden' | 'orgRequired', ReactNode>
>;

export interface ListStatesProps {
  state: ListViewState;
  columnCount: number;
  overrides?: ListStateOverrides;
  onRetry?(): void;
  onClearFilters?(): void;
  testId: string;
}

/** The shared state parts, with a list's own words and test ids. */
export function ListStates({
  state,
  columnCount,
  overrides,
  onRetry,
  onClearFilters,
  testId,
}: ListStatesProps): JSX.Element {
  const { t } = useTranslation('common');
  const region = useStateRegion();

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
              onClearFilters={onClearFilters}
              testId={`${testId}-no-match`}
              clearTestId={`${testId}-clear-filters`}
            />
          )}
        </>
      );
    case 'unreadable':
      return (
        <div role="alert">
          <EmptyState
            icon={<FilterX className="h-7 w-7" />}
            title={t('filterBar.unreadable.title')}
            description={t('filterBar.unreadable.description')}
            testId={`${testId}-unreadable`}
            action={
              onClearFilters && (
                <button
                  type="button"
                  className={STATE_BUTTON}
                  onClick={(event) => {
                    // The button goes with the state: the region keeps keyboard focus, as after Retry.
                    region?.retryStarted(event.currentTarget);
                    onClearFilters();
                  }}
                  data-testid={`${testId}-clear-filters`}
                >
                  {t('filterBar.clear')}
                </button>
              )
            }
          />
        </div>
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
        <ErrorState
          kind="timeout"
          title={t('list.states.timeoutTitle')}
          hint={t('list.states.timeoutDescription')}
          message={state.message}
          onRetry={onRetry}
          testId={`${testId}-timeout`}
          retryTestId={`${testId}-retry`}
        />
      );
    case 'forbidden':
      return <>{overrides?.forbidden ?? <AccessDenied message={state.message} testId={`${testId}-forbidden`} />}</>;
    case 'orgRequired':
      return <>{overrides?.orgRequired ?? <OrgRequiredState testId={`${testId}-org-required`} />}</>;
  }
}
