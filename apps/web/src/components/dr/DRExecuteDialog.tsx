import { useId, useState } from 'react';
import { Loader2, PlayCircle, ShieldAlert, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { ActionError, runAction } from '@/lib/runAction';
import { fetchWithAuth } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import '../../lib/i18n';

/**
 * #6382: the execute route answers a refusal as a bare machine token
 * (`{ error: 'no_restorable_snapshot' }`). Executing a recovery plan is the
 * highest-stakes button on this page, so every refusal it can raise gets a
 * sentence naming the missing prerequisite instead of the token. A token
 * without one follows the general message; a written message is shown as it is.
 */
const EXECUTE_ERROR_KEYS: Record<string, string> = {
  no_restorable_snapshot: 'dRDashboard.executeErrorNoRestorableSnapshot',
  no_recovery_source: 'dRDashboard.executeErrorNoRecoverySource',
  group_has_no_valid_devices: 'dRDashboard.executeErrorGroupHasNoValidDevices',
  invalid_recovery_source_reference: 'dRDashboard.executeErrorInvalidSourceReference',
  invalid_step_config: 'dRDashboard.executeErrorInvalidStepConfig',
  resource_not_found: 'dRDashboard.executeErrorResourceNotFound',
  backup_write_required: 'dRDashboard.executeErrorBackupWriteRequired',
  step_type_unavailable: 'dRDashboard.executeErrorStepTypeUnavailable',
  dr_plan_execution_in_progress: 'dRDashboard.executeErrorInProgress',
  plan_archived: 'dRDashboard.archivedCannotExecute',
  plan_not_found: 'dRDashboard.executeErrorPlanNotFound',
  site_access_denied: 'dRDashboard.executeErrorSiteAccess',
};

const EXECUTION_TYPES = [
  { type: 'rehearsal', icon: PlayCircle, label: 'dRDashboard.typeRehearsal', hint: 'dRDashboard.typeRehearsalHint' },
  { type: 'failover', icon: ShieldAlert, label: 'dRDashboard.typeFailover', hint: 'dRDashboard.typeFailoverHint' },
  { type: 'failback', icon: PlayCircle, label: 'dRDashboard.typeFailback', hint: 'dRDashboard.typeFailbackHint' },
] as const;
type ExecutionType = (typeof EXECUTION_TYPES)[number]['type'];

type DRExecuteDialogProps = {
  plan: { id: string; name: string };
  /** Undefined when the groups of the plan could not be read. */
  deviceCount?: number;
  onClose: () => void;
  onStarted: (executionId: string | null) => void;
};

/**
 * Starts a run of one plan. Mount it per plan: a choice, a typed name or a
 * refusal never carries over to the next one. A rehearsal starts at once; a
 * failover or failback is confirmed by typing the plan's name.
 */
export function DRExecuteDialog({ plan, deviceCount, onClose, onStarted }: DRExecuteDialogProps) {
  const { t } = useTranslation('backup');
  const inputId = useId();
  const [executionType, setExecutionType] = useState<ExecutionType>('rehearsal');
  const [confirming, setConfirming] = useState(false);
  const [typedName, setTypedName] = useState('');
  const [starting, setStarting] = useState(false);
  const [refusal, setRefusal] = useState<string>();
  const needsConfirm = executionType !== 'rehearsal';

  const start = async () => {
    setStarting(true);
    setRefusal(undefined);
    try {
      const payload = await runAction<{ data?: { id?: string }; id?: string } | null>({
        request: () =>
          fetchWithAuth(`/dr/plans/${plan.id}/execute`, {
            method: 'POST',
            body: JSON.stringify({ executionType }),
          }),
        errorFallback: t('dRDashboard.executeErrorFallback'),
        friendly: (code) => {
          const key = EXECUTE_ERROR_KEYS[code];
          if (key) return t(/* i18n-dynamic */ key);
          return /^[a-z]+(_[a-z]+)+$/.test(code) ? `${t('dRDashboard.executeErrorFallback')} (${code})` : undefined;
        },
      });
      onStarted(payload?.data?.id ?? payload?.id ?? null);
    } catch (err) {
      setConfirming(false);
      if (err instanceof ActionError && err.status === 401) return;
      // runAction showed a toast, which goes away. The reason stays here.
      setRefusal(err instanceof ActionError ? err.message : t('dRDashboard.executeErrorFallback'));
    } finally {
      setStarting(false);
    }
  };

  const close = () => {
    if (!starting) onClose();
  };

  return (
    <>
      <Dialog open={!confirming} onClose={close} title={t('dRDashboard.executeRecoveryPlan')} maxWidth="md" className="p-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-base font-semibold text-foreground">{t('dRDashboard.launchExecution')}</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('dRDashboard.startANewDrRunFor')} <span className="font-medium text-foreground">{plan.name}</span>.
            </p>
          </div>
          <button type="button" onClick={close} aria-label={t('common:actions.close')} className="rounded-md p-1 hover:bg-muted">
            <X className="h-4 w-4 text-muted-foreground" />
          </button>
        </div>

        <div className="mt-5 grid gap-3">
          {EXECUTION_TYPES.map(({ type, icon: Icon, label, hint }) => (
            <button
              key={type}
              type="button"
              aria-pressed={executionType === type}
              disabled={starting}
              onClick={() => {
                setExecutionType(type);
                setRefusal(undefined);
              }}
              className={cn(
                'rounded-lg border p-4 text-left transition-colors',
                executionType === type ? 'border-primary bg-primary/5' : 'hover:bg-muted/40'
              )}
            >
              <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                <Icon className="h-4 w-4 text-primary" aria-hidden="true" />
                {t(/* i18n-dynamic */ label)}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">{t(/* i18n-dynamic */ hint)}</p>
            </button>
          ))}
        </div>

        {refusal && (
          <p role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {refusal}
          </p>
        )}

        <div className="mt-6 flex justify-end gap-3">
          <button
            type="button"
            onClick={close}
            disabled={starting}
            className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50"
          >
            {t('dRDashboard.cancel')}
          </button>
          <button
            type="button"
            onClick={() => {
              if (!needsConfirm) {
                void start();
                return;
              }
              setTypedName('');
              setConfirming(true);
            }}
            disabled={starting}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {!needsConfirm && (starting ? <Loader2 className="h-4 w-4 animate-spin" /> : <PlayCircle className="h-4 w-4" />)}
            {needsConfirm ? t('dRDashboard.continue') : t('dRDashboard.startExecution')}
          </button>
        </div>
      </Dialog>

      <ConfirmDialog
        open={confirming}
        onClose={() => {
          if (!starting) setConfirming(false);
        }}
        onConfirm={() => void start()}
        title={executionType === 'failback' ? t('dRDashboard.confirmFailbackTitle') : t('dRDashboard.confirmFailoverTitle')}
        message={
          deviceCount === undefined
            ? t('dRDashboard.confirmStartAllDevices', { name: plan.name })
            : t('dRDashboard.confirmStart', { name: plan.name, count: deviceCount })
        }
        confirmLabel={executionType === 'failback' ? t('dRDashboard.startFailback') : t('dRDashboard.startFailover')}
        confirmDisabled={typedName.trim() !== plan.name.trim()}
        isLoading={starting}
        confirmTestId="dr-start-confirm-button"
        dialogTestId="dr-start-confirm"
      >
        <div className="space-y-4 text-sm">
          <p className="text-foreground">{t('dRDashboard.confirmStartEffect')}</p>
          <div className="space-y-1.5">
            <label htmlFor={inputId} className="block font-medium text-foreground">
              {t('dRDashboard.typeNameToConfirm', { name: plan.name })}
            </label>
            <input
              id={inputId}
              type="text"
              autoComplete="off"
              value={typedName}
              onChange={(event) => setTypedName(event.target.value)}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>
        </div>
      </ConfirmDialog>
    </>
  );
}
