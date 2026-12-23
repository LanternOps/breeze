// In place of the rows while the filter names an assignee on a tab that chooses
// the assignee itself: the filter can be read, so the text of an unreadable one
// does not fit, and only this condition has to go.
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { FilterX } from 'lucide-react';
import { EmptyState } from '../shared/EmptyState';
import { useStateRegion } from '../shared/states/StateRegion';
import { STATE_BUTTON } from '../shared/states/stateButton';

export default function AssigneeHeldState({ onRemove }: { onRemove(): void }) {
  const { t } = useTranslation('tickets');
  const region = useStateRegion();
  return (
    <div role="alert">
      <EmptyState
        icon={<FilterX className="h-7 w-7" />}
        title={t('ticketFilters.assigneeHeld.title')}
        description={t('ticketFilters.assigneeHeld.description')}
        testId="tickets-assignee-held"
        action={
          <button
            type="button"
            className={STATE_BUTTON}
            onClick={(event) => {
              region?.retryStarted(event.currentTarget);
              onRemove();
            }}
            data-testid="tickets-assignee-held-remove"
          >
            {t('ticketFilters.assigneeHeld.remove')}
          </button>
        }
      />
    </div>
  );
}
