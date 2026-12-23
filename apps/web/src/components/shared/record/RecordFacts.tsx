import type { JSX, ReactNode } from 'react';
import { MissingValue, type MissingValueReason } from '../states/MissingValue';

export interface RecordFact {
  id: string;
  label: string;
  /** Null, undefined or an empty string is a missing value. */
  value: ReactNode;
  /** Why it is missing. Defaults to `notReported`. */
  missing?: MissingValueReason;
  testId?: string;
}

export interface RecordFactsProps {
  facts: readonly RecordFact[];
  /** `grid` for a card across the page, `side` for the side column of a leaf record. */
  layout?: 'grid' | 'side';
  testId?: string;
}

const LAYOUTS = { grid: 'grid gap-4 md:grid-cols-3', side: 'space-y-4' } as const;

/** The facts about a record, as one list of label and value. */
export function RecordFacts({ facts, layout = 'grid', testId }: RecordFactsProps): JSX.Element {
  return (
    <dl data-testid={testId} className={LAYOUTS[layout]}>
      {facts.map(({ id, label, value, missing = 'notReported', testId: factTestId }) => (
        <div key={id} className="min-w-0">
          <dt className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</dt>
          <dd data-testid={factTestId} className="mt-1 break-words text-sm">
            {value === null || value === undefined || value === '' ? <MissingValue reason={missing} /> : value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
