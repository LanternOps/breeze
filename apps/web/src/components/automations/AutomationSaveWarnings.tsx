import { useTranslation } from 'react-i18next';
import { useGroupExecutionVerdicts } from '@/lib/groupExecutionVerdicts';
import { GroupExecutionNotice } from '../filters/GroupExecutionNotice';

type AutomationSaveWarningsProps = {
  /** The save answer's warnings: about groups as the server words them, about the filter in the page's language. */
  warnings: string[];
  /** The device groups of the saved target. */
  groupIds: string[];
  groupName: (groupId: string) => string | undefined;
  onDone: () => void;
};

/**
 * Shown in place of the form after a save whose answer carries warnings: the
 * automation is saved, and a chosen group, or the filter it already had, runs
 * on no device. Each group is worded from its verdict, as in the picker; a warning whose group has no
 * verdict to show (still on its way, or the request failed) is shown as the
 * server wrote it. Server warnings name their group by id.
 */
export function AutomationSaveWarnings({ warnings, groupIds, groupName, onDone }: AutomationSaveWarningsProps) {
  const { t } = useTranslation('common');
  const verdicts = useGroupExecutionVerdicts(groupIds);
  const noticed = groupIds.filter((id) => verdicts.verdictFor(id)?.execution.source === 'refused');
  const unworded = warnings.filter((warning) => !noticed.some((id) => warning.toLowerCase().includes(id.toLowerCase())));

  return (
    <div
      role="status"
      data-testid="automation-save-warnings"
      className="space-y-3 rounded-lg border border-warning/40 bg-warning/10 p-6"
    >
      <h2 className="text-sm font-semibold">{t('states.saved')}</h2>
      {noticed.map((id) => (
        <GroupExecutionNotice key={id} verdict={verdicts.verdictFor(id)} groupName={groupName(id)} className="text-sm" />
      ))}
      {unworded.map((warning) => (
        <p key={warning} className="text-sm text-warning-ink">{warning}</p>
      ))}
      <button
        type="button"
        onClick={onDone}
        className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
      >
        {t('actions.done')}
      </button>
    </div>
  );
}
