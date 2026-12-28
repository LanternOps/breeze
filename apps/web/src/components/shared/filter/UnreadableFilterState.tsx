import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterX } from 'lucide-react';
import { EmptyState } from '../EmptyState';
import { useStateRegion } from '../states/StateRegion';
import { STATE_BUTTON } from '../states/stateButton';

export interface UnreadableFilterStateProps {
  onClear?(): void;
  testId: string;
  clearTestId?: string;
}

/**
 * In place of the rows while the filter cannot be read, or cannot be sent
 * here: nothing was loaded. Draw it in a `StateRegion`, which keeps keyboard
 * focus after Clear.
 */
export function UnreadableFilterState({ onClear, testId, clearTestId = `${testId}-clear` }: UnreadableFilterStateProps): JSX.Element {
  const { t } = useTranslation('common');
  const region = useStateRegion();
  return (
    <div role="alert">
      <EmptyState
        icon={<FilterX className="h-7 w-7" />}
        title={t('filterBar.unreadable.title')}
        description={t('filterBar.unreadable.description')}
        testId={testId}
        action={
          onClear && (
            <button
              type="button"
              className={STATE_BUTTON}
              onClick={(event) => {
                region?.retryStarted(event.currentTarget);
                onClear();
              }}
              data-testid={clearTestId}
            >
              {t('filterBar.clear')}
            </button>
          )
        }
      />
    </div>
  );
}
