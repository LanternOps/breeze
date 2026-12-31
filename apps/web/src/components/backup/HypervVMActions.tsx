import { useCallback, useState } from 'react';
import {
  Loader2,
  Pause,
  Play,
  Plus,
  Power,
  Save,
  Square,
  Trash2,
  RotateCcw,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import type { HypervCheckpoint } from './HypervDashboard';
import type { VmState } from './hypervVmFilter';
import {
  type CheckpointAction,
  flattenCheckpoints,
  isCheckpointNamed,
  type PowerAction,
  readCheckpointTime,
  type VmAction,
  type VmActionKey,
  type VmActionRequest,
} from '@/lib/unansweredActions';
import '../../lib/i18n';

// ── Types ──────────────────────────────────────────────────────────

/** The actions that always ask first. */
const ASKS_FIRST: readonly VmActionKey[] = ['stop', 'force_stop', 'checkpoint-apply', 'checkpoint-delete'];

/** An action waiting for the user's yes. `again`: the answer to the last one never came. */
type Confirmation = { key: VmActionKey; checkpointName?: string; again: boolean };

type HypervVMActionsProps = {
  vmName: string;
  vmId: string;
  /** The id the host gives the machine: only with it can a discovery show what an action did. */
  hostVmId?: string;
  deviceId: string;
  /** Named in every question: two hosts can each have a machine of this name. */
  hostName: string;
  /** The host is known to be not online: the server refuses every action then. */
  hostNotOnline?: boolean;
  /** Asks for the state of the host again. */
  onCheckHost?: () => void;
  currentState: VmState;
  /** From the last discovery; gives the checkpoint to apply its time. */
  checkpoints?: HypervCheckpoint[];
  /** The action of this VM that has no answer yet. Kept by the page, so it survives closing the row. */
  pendingAction: VmActionKey | null;
  /** Actions of this VM whose answer never came: off until a discovery shows their effect or the user says yes again. */
  unknownActions: readonly VmAction[];
  onAction: (request: VmActionRequest, onDone?: () => void) => Promise<void>;
};

// ── Visibility rules ──────────────────────────────────────────────

const powerActionVisibility: Record<PowerAction, VmState[]> = {
  start: ['Off', 'Saved'],
  stop: ['Running'],
  force_stop: ['Running', 'Paused', 'Starting', 'Stopping'],
  pause: ['Running'],
  resume: ['Paused'],
  save: ['Running'],
};

/** What a button is called, in a sentence about it. */
export function useVmActionLabel(): (key: VmActionKey) => string {
  const { t } = useTranslation('backup');
  return useCallback((key) => {
    if (key === 'checkpoint-create') return t('hypervVMActions.createConfirm');
    if (key === 'checkpoint-apply') return t('hypervVMActions.applyConfirm');
    if (key === 'checkpoint-delete') return t('hypervVMActions.deleteConfirm');
    return powerActionLabel(t, key);
  }, [t]);
}

function powerActionLabel(t: TFunction<'backup'>, action: PowerAction): string {
  switch (action) {
    case 'start': return t('hypervVMActions.power.start');
    case 'stop': return t('hypervVMActions.power.stop');
    case 'force_stop': return t('hypervVMActions.power.forceStop');
    case 'pause': return t('hypervVMActions.power.pause');
    case 'resume': return t('hypervVMActions.power.resume');
    case 'save': return t('hypervVMActions.power.save');
  }
}

const powerActionConfig: Record<PowerAction, { icon: typeof Play; destructive?: boolean }> = {
  start: { icon: Play },
  stop: { icon: Square, destructive: true },
  force_stop: { icon: Power, destructive: true },
  pause: { icon: Pause },
  resume: { icon: Play },
  save: { icon: Save },
};

/** The time of the checkpoint with this name (in any case, as the host compares), unless none or several carry it. */
function checkpointTime(checkpoints: HypervCheckpoint[], name: string): string | null {
  const wanted = name.toLowerCase();
  const times: Array<string | null> = [];
  const visit = (list: HypervCheckpoint[]) => {
    for (const checkpoint of list) {
      if (checkpoint.name.toLowerCase() === wanted) times.push(readCheckpointTime(checkpoint.createdAt));
      if (checkpoint.children) visit(checkpoint.children);
    }
  };
  visit(checkpoints);
  return times.length === 1 ? times[0] ?? null : null;
}

// ── Component ─────────────────────────────────────────────────────

export default function HypervVMActions({
  vmName,
  vmId,
  hostVmId,
  deviceId,
  hostName,
  hostNotOnline = false,
  onCheckHost,
  currentState,
  checkpoints,
  pendingAction,
  unknownActions,
  onAction,
}: HypervVMActionsProps) {
  const { t } = useTranslation('backup');
  const actionLabel = useVmActionLabel();
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [checkpointName, setCheckpointName] = useState('');

  const visiblePowerActions = (Object.keys(powerActionVisibility) as PowerAction[]).filter(
    (action) => powerActionVisibility[action].includes(currentState)
  );

  // A name typed since the action started stays.
  const send = ({ key, checkpointName: name }: { key: VmActionKey; checkpointName?: string }) => {
    // After an earlier create without an answer, a new checkpoint can be that one's.
    const known = key === 'checkpoint-create' && name !== undefined && !unknownActions.some((action) => action.key === key)
      ? flattenCheckpoints(checkpoints)?.filter(isCheckpointNamed(name)).map(({ id }) => id)
      : undefined;
    void onAction(
      {
        vmId, deviceId, vmName, hostName, key, hostVmId,
        ...(name !== undefined ? { checkpointName: name } : {}),
        ...(known ? { knownCheckpointIds: known } : {}),
      },
      name !== undefined ? () => setCheckpointName((typed) => (typed === name ? '' : typed)) : undefined,
    );
  };

  const request = (action: { key: VmActionKey; checkpointName?: string }) => {
    if (ASKS_FIRST.includes(action.key)) setConfirmation({ ...action, again: false });
    else send(action);
  };

  const handleCheckpointAction = (action: CheckpointAction) => request({
    key: `checkpoint-${action}`,
    checkpointName: checkpointName || (action === 'create' ? `${vmName}-checkpoint` : ''),
  });

  const handleConfirm = () => {
    setConfirmation(null);
    if (confirmation) send(confirmation);
  };

  const isOff = (key: VmActionKey) => hostNotOnline || pendingAction !== null || unknownActions.some((action) => action.key === key);

  const confirmText = (() => {
    const key = confirmation?.key ?? 'stop';
    const names = { vm: t('hypervVMActions.vmOnHost', { vm: vmName, host: hostName }), checkpoint: confirmation?.checkpointName ?? '' };
    const appliedTime = checkpointTime(checkpoints ?? [], names.checkpoint);
    const own = {
      stop: {
        title: t('hypervVMActions.stopTitle', names),
        message: t('hypervVMActions.stopMessage', names),
        label: t('hypervVMActions.stopConfirm'),
      },
      force_stop: {
        title: t('hypervVMActions.forceStopTitle', names),
        message: [
          unknownActions.some((action) => action.key === 'stop')
            ? t('hypervVMActions.forceStopStillStopping', { action: actionLabel('stop') })
            : undefined,
          t('hypervVMActions.forceStopMessage', names),
        ].filter(Boolean).join(' '),
        label: t('hypervVMActions.forceStopConfirm'),
      },
      'checkpoint-apply': {
        title: t('hypervVMActions.applyTitle', names),
        message: appliedTime
          ? t('hypervVMActions.applyMessage', { ...names, time: formatDateTime(appliedTime) })
          : t('hypervVMActions.applyMessageTimeUnknown', names),
        label: t('hypervVMActions.applyConfirm'),
      },
      'checkpoint-delete': {
        title: t('hypervVMActions.deleteTitle', names),
        message: t('hypervVMActions.deleteMessage', names),
        label: t('hypervVMActions.deleteConfirm'),
      },
    }[key as 'stop' | 'force_stop' | 'checkpoint-apply' | 'checkpoint-delete'] as
      | { title: string; message: string; label: string }
      | undefined;
    if (own && !confirmation?.again) return own;
    const action = actionLabel(key);
    // What a second run does when the first one did run.
    const secondRun: Record<VmActionKey, string> = {
      start: t('hypervVMActions.runAgainStart'),
      stop: t('hypervVMActions.runAgainStop'),
      force_stop: t('hypervVMActions.runAgainForceStop'),
      pause: t('hypervVMActions.runAgainPause'),
      resume: t('hypervVMActions.runAgainResume'),
      save: t('hypervVMActions.runAgainSave'),
      'checkpoint-create': t('hypervVMActions.runAgainCreate', names),
      'checkpoint-delete': t('hypervVMActions.runAgainDelete', names),
      'checkpoint-apply': t('hypervVMActions.runAgainApply', names),
    };
    return {
      title: t('hypervVMActions.runAgainTitle', { action, vm: names.vm }),
      message: [t('hypervVMActions.runAgainMessage'), secondRun[key], own?.message].filter(Boolean).join(' '),
      label: t('hypervVMActions.runAgain', { action }),
    };
  })();

  return (
    <div className="space-y-3">
      {hostNotOnline && (
        <div role="status" data-testid="hyperv-host-not-online" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground">
          {t('hypervVMActions.hostNotOnline', { host: hostName })}{' '}
          {onCheckHost && (
            <button type="button" onClick={onCheckHost} className="font-medium text-primary hover:text-primary/80">
              {t('common:actions.refresh')}
            </button>
          )}
        </div>
      )}
      {/* Power Actions */}
      <div>
        <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {t('hypervVMActions.powerControls')} </h4>
        <div className="flex flex-wrap gap-2">
          {visiblePowerActions.map((action) => {
            const cfg = powerActionConfig[action];
            const Icon = cfg.icon;
            const isLoading = pendingAction === action;
            return (
              <button
                key={action}
                type="button"
                onClick={() => request({ key: action })}
                disabled={isOff(action)}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50',
                  cfg.destructive
                    ? 'text-destructive hover:bg-destructive/10'
                    : 'text-foreground hover:bg-muted'
                )}
              >
                {isLoading ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Icon className="h-3.5 w-3.5" />
                )}
                {powerActionLabel(t, action)}
              </button>
            );
          })}
          {visiblePowerActions.length === 0 && (
            <span className="text-xs text-muted-foreground">
              {t('hypervVMActions.noPowerActionsAvailableInCurrentState')} </span>
          )}
        </div>
      </div>

      {/* Checkpoint Actions */}
      <div>
        <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {t('hypervVMActions.checkpointControls')} </h4>
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex-1 min-w-[180px]">
            <label htmlFor={`cp-name-${vmId}`} className="sr-only">{t('hypervVMActions.checkpointName')}</label>
            <input
              id={`cp-name-${vmId}`}
              className="w-full rounded-md border bg-background px-3 py-1.5 text-xs"
              placeholder={t('hypervVMActions.checkpointName2')}
              value={checkpointName}
              onChange={(e) => setCheckpointName(e.target.value)}
            />
          </div>
          <button
            type="button"
            onClick={() => handleCheckpointAction('create')}
            disabled={isOff('checkpoint-create')}
            className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
          >
            {pendingAction === 'checkpoint-create' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Plus className="h-3.5 w-3.5" />
            )}
            {t('hypervVMActions.create')} </button>
          <button
            type="button"
            onClick={() => handleCheckpointAction('apply')}
            disabled={isOff('checkpoint-apply') || !checkpointName}
            className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
          >
            {pendingAction === 'checkpoint-apply' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RotateCcw className="h-3.5 w-3.5" />
            )}
            {t('hypervVMActions.apply')} </button>
          <button
            type="button"
            onClick={() => handleCheckpointAction('delete')}
            disabled={isOff('checkpoint-delete') || !checkpointName}
            className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
          >
            {pendingAction === 'checkpoint-delete' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
            {t('hypervVMActions.delete')} </button>
        </div>
      </div>

      {unknownActions.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {unknownActions.map(({ key, checkpointName: name }) => (
            <button
              key={key}
              type="button"
              data-testid={`hyperv-run-again-${key}`}
              onClick={() => setConfirmation({ key, checkpointName: name, again: true })}
              disabled={hostNotOnline || pendingAction !== null}
              className="rounded-md border border-warning/40 px-3 py-1.5 text-xs font-medium text-foreground hover:bg-warning/10 disabled:opacity-50"
            >
              {t('hypervVMActions.runAgain', { action: actionLabel(key) })}
            </button>
          ))}
        </div>
      )}

      <ConfirmDialog
        open={confirmation !== null}
        onClose={() => setConfirmation(null)}
        onConfirm={handleConfirm}
        // It can go offline while the question is open.
        confirmDisabled={hostNotOnline}
        title={confirmText.title}
        message={confirmText.message}
        confirmLabel={confirmText.label}
        confirmTestId="hyperv-action-confirm"
        dialogTestId="hyperv-action-dialog"
      />
    </div>
  );
}
