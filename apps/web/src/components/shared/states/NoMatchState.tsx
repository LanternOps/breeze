import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, type EmptyStateProps } from '../EmptyState';
import { STATE_BUTTON } from './stateButton';

export interface NoMatchStateProps extends Pick<EmptyStateProps, 'size' | 'variant'> {
  onClearFilters?(): void;
  /** What the list holds, in the plural and already translated ("scripts"): the title names it. `common:stateParts.objects` has the usual ones. */
  object: string;
  testId?: string;
  /** Defaults to `<testId>-clear-filters`. */
  clearTestId?: string;
}

/** The filter or search excludes everything. It never offers to create something: that is the empty state. */
export function NoMatchState({
  onClearFilters,
  object,
  size,
  variant,
  testId = 'no-match-state',
  clearTestId = `${testId}-clear-filters`,
}: NoMatchStateProps): JSX.Element {
  const { t } = useTranslation('common');
  return (
    <EmptyState
      title={t('stateParts.noMatch.titleFor', { object })}
      description={t('stateParts.noMatch.description')}
      size={size}
      variant={variant}
      testId={testId}
      action={
        onClearFilters ? (
          <button type="button" className={STATE_BUTTON} onClick={() => onClearFilters()} data-testid={clearTestId}>
            {t('stateParts.noMatch.clearFilters')}
          </button>
        ) : undefined
      }
    />
  );
}
