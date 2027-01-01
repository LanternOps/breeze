import { useMemo } from 'react';
import { Loader2, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { cn } from '@/lib/utils';
import { type CheckpointAction, flattenCheckpoints, type VmActionKey } from '@/lib/unansweredActions';
import type { HypervCheckpoint } from './HypervDashboard';
import '../../lib/i18n';

const FIELD_CLASS = 'w-full rounded-md border bg-background px-3 py-1.5 text-xs';
const ACTION_ICONS = { create: Plus, apply: RotateCcw, delete: Trash2 } as const;

export type CheckpointChoice = { name: string; createdAt: string | null; count: number };

/**
 * The checkpoints to choose from, one entry per name as the host compares them:
 * in any case, spaces included. It acts on a name only when one checkpoint has it.
 * Empty when the list names none: the host sends the same for a machine without
 * checkpoints and for a list it could not read, so the name is typed then.
 */
export function useCheckpointChoices(checkpoints: HypervCheckpoint[] | undefined): CheckpointChoice[] {
  return useMemo(() => {
    const choices: CheckpointChoice[] = [];
    for (const { name, createdAt } of flattenCheckpoints(checkpoints) ?? []) {
      if (name.trim() === '') continue;
      const same = choices.find((choice) => choice.name.toLowerCase() === name.toLowerCase());
      if (same) same.count += 1;
      else choices.push({ name, createdAt, count: 1 });
    }
    return choices;
  }, [checkpoints]);
}

/** A new checkpoint is named by typing; one to apply or to delete is chosen from the list, when there is one. */
export default function HypervCheckpointControls({ vmId, choices, typedName, onTypedName, chosenName, onChosenName, isOff, pendingAction, onAction }: {
  vmId: string;
  choices: CheckpointChoice[];
  typedName: string;
  onTypedName: (name: string) => void;
  chosenName: string;
  onChosenName: (name: string) => void;
  isOff: (key: VmActionKey) => boolean;
  pendingAction: VmActionKey | null;
  onAction: (action: CheckpointAction) => void;
}) {
  const { t } = useTranslation('backup');
  const listed = choices.length > 0;
  const target = listed ? chosenName : typedName;

  const choiceText = ({ name, createdAt, count }: CheckpointChoice) => {
    if (count > 1) return t('hypervVMActions.checkpointsWithName', { name, count });
    return createdAt ? `${name} — ${formatDateTime(createdAt)}` : name;
  };

  const button = (action: CheckpointAction, label: string) => {
    const Icon = ACTION_ICONS[action];
    return (
      <button
        type="button"
        onClick={() => onAction(action)}
        disabled={isOff(`checkpoint-${action}`) || (action !== 'create' && !target)}
        className={cn(
          'inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium disabled:opacity-50',
          action === 'delete' ? 'text-destructive hover:bg-destructive/10' : 'text-foreground hover:bg-muted',
        )}
      >
        {pendingAction === `checkpoint-${action}` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Icon className="h-3.5 w-3.5" />}
        {label}
      </button>
    );
  };

  const onChosen = <>{button('apply', t('hypervVMActions.apply'))}{button('delete', t('hypervVMActions.delete'))}</>;

  return (
    <div className="space-y-2">
      {listed && (
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-[180px] flex-1">
            <label htmlFor={`cp-list-${vmId}`} className="sr-only">{t('hypervVMActions.checkpoint')}</label>
            <select id={`cp-list-${vmId}`} className={FIELD_CLASS} value={chosenName} onChange={(event) => onChosenName(event.target.value)}>
              <option value="" disabled>{t('hypervVMActions.chooseACheckpoint')}</option>
              {choices.map((choice) => <option key={choice.name} value={choice.name} disabled={choice.count > 1}>{choiceText(choice)}</option>)}
            </select>
          </div>
          {onChosen}
        </div>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-[180px] flex-1">
          <label htmlFor={`cp-name-${vmId}`} className="sr-only">{t('hypervVMActions.checkpointName')}</label>
          <input
            id={`cp-name-${vmId}`}
            className={FIELD_CLASS}
            placeholder={listed ? t('hypervVMActions.newCheckpointName') : t('hypervVMActions.checkpointName2')}
            value={typedName}
            onChange={(event) => onTypedName(event.target.value)}
          />
        </div>
        {button('create', t('hypervVMActions.create'))}
        {!listed && onChosen}
      </div>
    </div>
  );
}
