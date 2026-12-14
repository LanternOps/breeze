import { useEffect, useState } from 'react';
import type { JSX, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import AccessDenied from '../AccessDenied';
import { EmptyState } from '../EmptyState';

export type ListViewState =
  | { kind: 'loading' }
  | { kind: 'empty' }
  | { kind: 'noMatch' }
  | { kind: 'error'; message: string }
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

/** True only once `active` has stayed true for `delayMs`; false at once when it drops. */
export function useDelayedFlag(active: boolean, delayMs = 300): boolean {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!active) {
      setElapsed(false);
      return undefined;
    }
    const id = setTimeout(() => setElapsed(true), delayMs);
    return () => clearTimeout(id);
  }, [active, delayMs]);
  return active && elapsed;
}

export function ListSkeleton({
  columnCount,
  rows = 5,
  testId,
}: {
  columnCount: number;
  rows?: number;
  testId: string;
}): JSX.Element {
  const { t } = useTranslation('common');
  return (
    <div role="status" aria-label={t('list.states.loading')} className="space-y-3 p-3" data-testid={testId}>
      {Array.from({ length: rows }, (_, r) => (
        <div
          key={r}
          className="grid gap-4"
          style={{ gridTemplateColumns: `repeat(${Math.max(1, columnCount)}, minmax(0, 1fr))` }}
        >
          {Array.from({ length: columnCount }, (_, c) => (
            <div key={c} className="h-4 animate-pulse rounded bg-muted" data-testid={`${testId}-cell`} />
          ))}
        </div>
      ))}
    </div>
  );
}

const RETRY_BUTTON =
  'inline-flex h-9 items-center rounded-md border bg-background px-3 text-sm font-medium text-foreground hover:bg-muted';

export function ListStates({
  state,
  columnCount,
  overrides,
  onRetry,
  onClearFilters,
  testId,
}: ListStatesProps): JSX.Element {
  const { t } = useTranslation('common');

  const errorPanel = (kind: 'error' | 'timeout', message: string): JSX.Element => (
    <div
      role="alert"
      className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
      data-testid={`${testId}-${kind}`}
    >
      <p className="font-medium">
        {kind === 'error' ? t('list.states.errorTitle') : t('list.states.timeoutTitle')}
      </p>
      {kind === 'timeout' && <p>{t('list.states.timeoutDescription')}</p>}
      {message && <p>{message}</p>}
      <button type="button" className={`${RETRY_BUTTON} mt-2`} onClick={onRetry} data-testid={`${testId}-retry`}>
        {t('list.states.retry')}
      </button>
    </div>
  );

  switch (state.kind) {
    case 'loading':
      return <ListSkeleton columnCount={columnCount} testId={`${testId}-loading`} />;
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
            <EmptyState
              title={t('list.states.noMatchTitle')}
              description={t('list.states.noMatchDescription')}
              testId={`${testId}-no-match`}
              action={
                onClearFilters ? (
                  <button
                    type="button"
                    className={RETRY_BUTTON}
                    onClick={onClearFilters}
                    data-testid={`${testId}-clear-filters`}
                  >
                    {t('list.states.clearFilters')}
                  </button>
                ) : undefined
              }
            />
          )}
        </>
      );
    case 'error':
      return <>{overrides?.error ?? errorPanel('error', state.message)}</>;
    case 'timeout':
      return errorPanel('timeout', state.message);
    case 'forbidden':
      return <>{overrides?.forbidden ?? <AccessDenied message={state.message} testId={`${testId}-forbidden`} />}</>;
    case 'orgRequired':
      return (
        <>
          {overrides?.orgRequired ?? (
            <EmptyState
              title={t('list.states.orgRequiredTitle')}
              description={t('list.states.orgRequiredDescription')}
              testId={`${testId}-org-required`}
            />
          )}
        </>
      );
  }
}
