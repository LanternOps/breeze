import { useState } from 'react';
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
import { fetchWithAuth } from '../../stores/auth';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import type { HypervCheckpoint } from './HypervDashboard';
import '../../lib/i18n';

// ── Types ──────────────────────────────────────────────────────────

type VmState = 'Running' | 'Off' | 'Saved' | 'Paused' | 'Starting' | 'Stopping' | 'Unknown';

type PowerAction = 'start' | 'stop' | 'force_stop' | 'pause' | 'resume' | 'save';

type CheckpointAction = 'create' | 'delete' | 'apply';

/** The actions that ask first. */
type ConfirmedAction = 'stop' | 'force_stop' | 'apply' | 'delete';

type HypervVMActionsProps = {
  vmName: string;
  vmId: string;
  deviceId: string;
  currentState: VmState;
  /** From the last discovery; gives the checkpoint to apply its time. */
  checkpoints?: HypervCheckpoint[];
  /** The actions stay disabled until it settles: until then the state shown is the old one. */
  onStateChange?: () => void | Promise<void>;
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

const powerActionConfig: Record<PowerAction, { label: string; icon: typeof Play; destructive?: boolean }> = {
  start: { label: 'Start', icon: Play },
  stop: { label: 'Stop', icon: Square, destructive: true },
  force_stop: { label: 'Force Stop', icon: Power, destructive: true },
  pause: { label: 'Pause', icon: Pause },
  resume: { label: 'Resume', icon: Play },
  save: { label: 'Save', icon: Save },
};

/**
 * The time of a checkpoint as the host reports it. Windows PowerShell 5.1 writes
 * dates as `/Date(<ms>)/`, and the API stores what it gets. Null when unreadable.
 */
export function readCheckpointTime(value: string | null | undefined): string | null {
  const ms = /^\/Date\((-?\d+)/.exec(value ?? '');
  const time = ms ? Number(ms[1]) : Date.parse(value ?? '');
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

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
  deviceId,
  currentState,
  checkpoints = [],
  onStateChange,
}: HypervVMActionsProps) {
  const { t } = useTranslation('backup');
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<ConfirmedAction | null>(null);
  const [checkpointName, setCheckpointName] = useState('');

  const visiblePowerActions = (Object.keys(powerActionVisibility) as PowerAction[]).filter(
    (action) => powerActionVisibility[action].includes(currentState)
  );

  const send = async (loadingKey: string, path: string, body: Record<string, string>, onDone?: () => void) => {
    setActionLoading(loadingKey);
    try {
      await runAction({
        request: () => fetchWithAuth(path, { method: 'POST', body: JSON.stringify(body) }),
        errorFallback: t('hypervVMActions.actionFailed', { vm: vmName }),
        successMessage: t('hypervVMActions.actionDone', { vm: vmName }),
        friendly: (code) => (code === 'command_timeout' ? t('hypervVMActions.actionNoAnswer', { vm: vmName }) : undefined),
      });
      onDone?.();
      await onStateChange?.();
    } catch (err) {
      handleActionError(err, t('hypervVMActions.actionFailed', { vm: vmName }));
      // It may have happened all the same, so the state shown needs a new look.
      if (err instanceof ActionError && err.code === 'command_timeout') await onStateChange?.();
    } finally {
      setActionLoading(null);
    }
  };

  const sendPower = (action: PowerAction) =>
    send(action, `/backup/hyperv/vm-state/${deviceId}/${vmId}`, { state: action });

  const sendCheckpoint = (action: CheckpointAction) =>
    send(
      `checkpoint-${action}`,
      `/backup/hyperv/checkpoints/${deviceId}/${vmId}`,
      { action, checkpointName: checkpointName || (action === 'create' ? `${vmName}-checkpoint` : '') },
      () => setCheckpointName(''),
    );

  const handlePowerAction = (action: PowerAction) => {
    if (action === 'stop' || action === 'force_stop') setConfirmAction(action);
    else void sendPower(action);
  };

  const handleCheckpointAction = (action: CheckpointAction) => {
    if (action === 'create') void sendCheckpoint(action);
    else setConfirmAction(action);
  };

  const handleConfirm = () => {
    setConfirmAction(null);
    if (confirmAction === 'stop' || confirmAction === 'force_stop') void sendPower(confirmAction);
    else if (confirmAction) void sendCheckpoint(confirmAction);
  };

  const appliedTime = checkpointTime(checkpoints, checkpointName);
  const names = { vm: vmName, checkpoint: checkpointName };
  const confirmText = {
    stop: {
      title: t('hypervVMActions.stopTitle', names),
      message: t('hypervVMActions.stopMessage', names),
      label: t('hypervVMActions.stopConfirm'),
    },
    force_stop: {
      title: t('hypervVMActions.forceStopTitle', names),
      message: t('hypervVMActions.forceStopMessage', names),
      label: t('hypervVMActions.forceStopConfirm'),
    },
    apply: {
      title: t('hypervVMActions.applyTitle', names),
      message: appliedTime
        ? t('hypervVMActions.applyMessage', { ...names, time: formatDateTime(appliedTime) })
        : t('hypervVMActions.applyMessageTimeUnknown', names),
      label: t('hypervVMActions.applyConfirm'),
    },
    delete: {
      title: t('hypervVMActions.deleteTitle', names),
      message: t('hypervVMActions.deleteMessage', names),
      label: t('hypervVMActions.deleteConfirm'),
    },
  }[confirmAction ?? 'stop'];

  return (
    <div className="space-y-3">
      {/* Power Actions */}
      <div>
        <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {t('hypervVMActions.powerControls')} </h4>
        <div className="flex flex-wrap gap-2">
          {visiblePowerActions.map((action) => {
            const cfg = powerActionConfig[action];
            const Icon = cfg.icon;
            const isLoading = actionLoading === action;
            return (
              <button
                key={action}
                type="button"
                onClick={() => handlePowerAction(action)}
                disabled={actionLoading !== null}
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
                {cfg.label}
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
            disabled={actionLoading !== null}
            className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
          >
            {actionLoading === 'checkpoint-create' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Plus className="h-3.5 w-3.5" />
            )}
            {t('hypervVMActions.create')} </button>
          <button
            type="button"
            onClick={() => handleCheckpointAction('apply')}
            disabled={actionLoading !== null || !checkpointName}
            className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
          >
            {actionLoading === 'checkpoint-apply' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RotateCcw className="h-3.5 w-3.5" />
            )}
            {t('hypervVMActions.apply')} </button>
          <button
            type="button"
            onClick={() => handleCheckpointAction('delete')}
            disabled={actionLoading !== null || !checkpointName}
            className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
          >
            {actionLoading === 'checkpoint-delete' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
            {t('hypervVMActions.delete')} </button>
        </div>
      </div>

      <ConfirmDialog
        open={confirmAction !== null}
        onClose={() => setConfirmAction(null)}
        onConfirm={handleConfirm}
        title={confirmText.title}
        message={confirmText.message}
        confirmLabel={confirmText.label}
        confirmTestId="hyperv-action-confirm"
        dialogTestId="hyperv-action-dialog"
      />
    </div>
  );
}
