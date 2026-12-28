import { useState, type JSX, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useStateRegion } from './StateRegion';
import { useDelayedFlag } from './useDelayedFlag';

const BONE = 'animate-pulse rounded bg-muted';

const times = <T,>(n: number, draw: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => draw(i));

/** The rows shape without the wait: `columnCount` cells per row in a status region. */
export function ListSkeleton({
  columnCount,
  rows = 5,
  label,
  testId,
}: {
  columnCount: number;
  rows?: number;
  label?: string;
  testId: string;
}): JSX.Element {
  const { t } = useTranslation('common');
  return (
    <div role="status" aria-label={label ?? t('stateParts.loading')} className="space-y-3 p-3" data-state-loading="" data-testid={testId}>
      {times(rows, (r) => (
        <div
          key={r}
          className="grid gap-4"
          style={{ gridTemplateColumns: `repeat(${Math.max(1, columnCount)}, minmax(0, 1fr))` }}
        >
          {times(columnCount, (c) => (
            <div key={c} className={`h-4 ${BONE}`} data-testid={`${testId}-cell`} />
          ))}
        </div>
      ))}
    </div>
  );
}

export interface LoadingStateProps {
  /** The shape of the content that will replace it. */
  layout: 'rows' | 'record' | 'cards' | 'block';
  /** Cells per row; `rows` only. */
  columns?: number;
  /** The header is a card, as `RecordHeader` draws it; `record` only. */
  framed?: boolean;
  /** Rows, cards, or lines of a block. */
  rows?: number;
  /** What is loading, for screen readers. Defaults to "Loading…". */
  label?: string;
  testId: string;
}

/**
 * The first load of a region. Draws nothing for the first 300 ms, so a fast
 * answer never flashes a skeleton; after a Retry in a `StateRegion` it is drawn at once.
 */
export function LoadingState({ layout, columns = 4, rows, framed = false, label, testId }: LoadingStateProps): JSX.Element | null {
  const { t } = useTranslation('common');
  const region = useStateRegion();
  const [retrying] = useState(() => region?.isRetrying() ?? false);
  const due = useDelayedFlag(true);
  if (!due && !retrying) return null;
  if (layout === 'rows') return <ListSkeleton columnCount={columns} rows={rows} label={label} testId={testId} />;
  return (
    <div role="status" aria-label={label ?? t('stateParts.loading')} data-state-loading="" data-testid={testId}>
      {SHAPES[layout](testId, rows, framed)}
    </div>
  );
}

const block = (testId: string, rows = 3): ReactNode => (
  <div className="space-y-3">
    {times(rows, (i) => (
      <div key={i} className={`h-4 ${i === rows - 1 ? 'w-2/3' : 'w-full'} ${BONE}`} data-testid={`${testId}-line`} />
    ))}
  </div>
);

const SHAPES: Record<'record' | 'cards' | 'block', (testId: string, rows?: number, framed?: boolean) => ReactNode> = {
  // Title, identity line and one action; the tab strip; the first panel.
  record: (testId, rows, framed) => (
    <div className="space-y-6">
      <div className={`flex items-start justify-between gap-4${framed ? ' rounded-lg border bg-card p-6 shadow-xs max-md:p-4' : ''}`} data-testid={`${testId}-header`}>
        <div className="min-w-0 flex-1 space-y-2">
          <div className={`h-7 w-64 max-w-full ${BONE}`} />
          <div className={`h-4 w-40 max-w-full ${BONE}`} />
        </div>
        <div className={`h-9 w-24 shrink-0 ${BONE}`} />
      </div>
      <div className="flex gap-4 border-b pb-3" data-testid={`${testId}-tabs`}>
        {times(4, (i) => (
          <div key={i} className={`h-4 w-20 ${BONE}`} />
        ))}
      </div>
      <div data-testid={`${testId}-panel`}>{block(testId, rows)}</div>
    </div>
  ),
  cards: (testId, rows = 3) => (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {times(rows, (i) => (
        <div key={i} className="space-y-3 rounded-lg border p-4" data-testid={`${testId}-card`}>
          <div className={`h-4 w-1/2 ${BONE}`} />
          <div className={`h-4 w-full ${BONE}`} />
          <div className={`h-4 w-2/3 ${BONE}`} />
        </div>
      ))}
    </div>
  ),
  block,
};
