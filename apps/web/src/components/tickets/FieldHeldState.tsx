// In place of the rows while one condition cannot be asked for on this tab: an
// assignee where the tab chooses it itself, or a status the tab does not list.
// The filter can be read, so the text of an unreadable one does not fit, and
// only this condition has to go.
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { FilterX } from 'lucide-react';
import { EmptyState } from '../shared/EmptyState';
import { useStateRegion } from '../shared/states/StateRegion';
import { STATE_BUTTON } from '../shared/states/stateButton';

/** The fields a tab can be in the way of. */
export const HELD_FIELDS = ['assignee', 'status'] as const;
export type HeldField = (typeof HELD_FIELDS)[number];

export default function FieldHeldState({ field, onRemove }: { field: HeldField; onRemove(): void }) {
  const { t } = useTranslation('tickets');
  const region = useStateRegion();
  const text = field === 'assignee'
    ? { title: t('ticketFilters.assigneeHeld.title'), description: t('ticketFilters.assigneeHeld.description'), remove: t('ticketFilters.assigneeHeld.remove') }
    : { title: t('ticketFilters.statusHeld.title'), description: t('ticketFilters.statusHeld.description'), remove: t('ticketFilters.statusHeld.remove') };
  return (
    <div role="alert">
      <EmptyState
        icon={<FilterX className="h-7 w-7" />}
        title={text.title}
        description={text.description}
        testId={`tickets-${field}-held`}
        action={
          <button
            type="button"
            className={STATE_BUTTON}
            onClick={(event) => {
              region?.retryStarted(event.currentTarget);
              onRemove();
            }}
            data-testid={`tickets-${field}-held-remove`}
          >
            {text.remove}
          </button>
        }
      />
    </div>
  );
}
