import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

/** So many names are shown at once; the others are one press away. */
const SHOWN = 5;

/** The groups a run was chosen for, by name and, where the list named them, with their owners. */
export function ChosenGroups({ groups }: { groups: ReadonlyArray<{ id: string; name: string; ownerLabel: string | null }> }) {
  const { t } = useTranslation('scripts');
  const [all, setAll] = useState(false);
  const listId = useId();
  const more = groups.length - SHOWN;
  return (
    <div>
      <ul id={listId} data-testid="group-confirm-names" className="list-disc space-y-0.5 pl-5">
        {(all ? groups : groups.slice(0, SHOWN)).map(({ id, name, ownerLabel }) => (
          <li key={id} className="wrap-break-word">
            <span className="font-medium">{name}</span>
            {ownerLabel !== null && ` · ${ownerLabel}`}
          </li>
        ))}
      </ul>
      {more > 0 && (
        <button
          type="button"
          aria-expanded={all}
          aria-controls={listId}
          onClick={() => setAll((now) => !now)}
          data-testid="group-confirm-more"
          className="mt-1 rounded-sm pl-5 text-left font-medium underline underline-offset-2 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          {all ? t('scriptExecutionModal.groups.showFewer') : t('scriptExecutionModal.groups.andMore', { count: more })}
        </button>
      )}
    </div>
  );
}
