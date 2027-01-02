/**
 * The cells of the device facts. Three answers stay three: a device that sent
 * no report reads "Not reported", a report without the value "Unknown", and a
 * count of zero is a number.
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '../../../lib/i18n/format';
import { cn } from '../../../lib/utils';

const TONES = {
  green: 'bg-success/15 text-success-ink border-success/30',
  amber: 'bg-warning/15 text-warning-ink border-warning/30',
  red: 'bg-destructive/15 text-destructive-ink border-destructive/30',
  slate: 'bg-muted text-foreground/70 dark:text-muted-foreground border-border',
} as const;

export type PillTone = keyof typeof TONES;

export function Pill({ tone, testId, children }: { tone: PillTone; testId?: string; children: ReactNode }) {
  return (
    <span
      data-testid={testId}
      className={cn('inline-flex whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-semibold', TONES[tone])}
    >
      {children}
    </span>
  );
}

/** The device sent no report of this kind. */
export function NotReported({ testId }: { testId?: string }) {
  const { t } = useTranslation('factsSecurity');
  return <span className="text-sm text-muted-foreground" data-testid={testId}>{t('factsSecurity:values.notReported')}</span>;
}

/** The device's report has no value for this. */
export function Unknown({ testId }: { testId?: string }) {
  const { t } = useTranslation('factsSecurity');
  return <span className="text-sm text-muted-foreground" data-testid={testId}>{t('factsSecurity:values.unknown')}</span>;
}

/** A count of a device that reported: 0 is a number, and a missing one is unknown. */
export function CountValue({ value, testId, warnAbove }: {
  value: number | null | undefined;
  testId?: string;
  /** Marks a count above this one. */
  warnAbove?: number;
}) {
  if (typeof value !== 'number') return <Unknown testId={testId} />;
  const warn = warnAbove !== undefined && value > warnAbove;
  return <span data-testid={testId} className={cn('tabular-nums', warn && 'font-medium text-warning-ink')}>{formatNumber(value)}</span>;
}
