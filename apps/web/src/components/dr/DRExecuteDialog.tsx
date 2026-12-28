import { useId, useMemo, useState } from 'react';
import { Loader2, PlayCircle, ShieldAlert, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { asList } from '@/lib/asList';
import { ActionError, runAction } from '@/lib/runAction';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { fetchWithAuth } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { drTypeLabel } from './drLabels';
import type { DRPlanSize } from './useDrDashboardData';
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
  dr_plan_changed: 'dRDashboard.executeErrorPlanChanged',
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

/** The plan as it was read for the confirmation; the start is for this revision only. */
type ConfirmedPlan = {
  name: string;
  updatedAt: string;
  groups: Array<{ id: string; name: string; devices: number }>;
  deviceIds: string[];
};

/** The plan as it is now, or the key of the sentence that says why it cannot be confirmed. */
async function readPlanToConfirm(planId: string): Promise<ConfirmedPlan | string> {
  try {
    const response = await fetchWithAuth(`/dr/plans/${planId}`);
    if (response.status === 404) return EXECUTE_ERROR_KEYS.plan_not_found!;
    if (!response.ok) return 'dRDashboard.planToConfirmUnread';
    const { name, status, updatedAt, groups } = (await response.json())?.data ?? {};
    if (typeof name !== 'string' || typeof updatedAt !== 'string' || !Array.isArray(groups)) return 'dRDashboard.planToConfirmUnread';
    if (status === 'archived') return EXECUTE_ERROR_KEYS.plan_archived!;
    const devicesOf = (group: { devices?: unknown }) => new Set(Array.isArray(group.devices) ? group.devices : []);
    return {
      name,
      updatedAt,
      groups: groups.map((group) => ({ id: group.id, name: group.name, devices: devicesOf(group).size })),
      deviceIds: [...new Set(groups.flatMap((group) => [...devicesOf(group)] as string[]))],
    };
  } catch {
    return 'dRDashboard.planToConfirmUnread';
  }
}

/** How many of the devices are offline at this moment, or that it is not known. */
function OfflineDevices({ deviceIds }: { deviceIds: string[] }) {
  const { t } = useTranslation('backup');
  const wanted = useMemo(() => new Set(deviceIds), [deviceIds]);
  const { options, state } = useDeviceOptions({ includeIds: deviceIds, enabled: deviceIds.length > 0 });
  if (deviceIds.length === 0 || state === 'loading' || state === 'stale') return null;
  // A device that was not answered may be offline as well: a number would then be too low.
  if (state !== 'ready') return <p className="text-foreground">{t('dRDashboard.offlineUnread')}</p>;
  const offline = options.filter((device) => wanted.has(device.id) && device.status === 'offline').length;
  return offline > 0 ? <p className="text-foreground">{t('dRDashboard.devicesOffline', { count: offline })}</p> : null;
}

type DRExecuteDialogProps = {
  plan: { id: string; name: string };
  /** What its groups come to. Undefined when not known: the server then decides. */
  size?: DRPlanSize;
  onClose: () => void;
  onStarted: (executionId: string | null) => void;
};

/**
 * Starts a run of one plan. Mount it per plan: a choice, a typed name or a
 * refusal never carries over to the next one. A rehearsal starts at once; a
 * failover or failback reads the plan again, shows it, and is confirmed by
 * typing its name. The server refuses it if the plan has changed since.
 */
export function DRExecuteDialog({ plan, size, onClose, onStarted }: DRExecuteDialogProps) {
  const { t } = useTranslation('backup');
  const inputId = useId();
  const [executionType, setExecutionType] = useState<ExecutionType>('rehearsal');
  const [reading, setReading] = useState(false);
  const [toConfirm, setToConfirm] = useState<ConfirmedPlan | null>(null);
  const [typedName, setTypedName] = useState('');
  const [starting, setStarting] = useState(false);
  const [refusal, setRefusal] = useState<string>();
  const needsConfirm = executionType !== 'rehearsal';
  const rehearsalBlockers = size?.rehearsalBlockers ?? [];
  const rehearsalBlocked = !needsConfirm && rehearsalBlockers.length > 0;
  const rehearsalBlockedText = (groups: string[]) =>
    [
      t('dRDashboard.rehearsalBlocked'),
      ...(groups.length > 0 ? [t('dRDashboard.rehearsalBlockedGroups', { groups: groups.join(', ') })] : []),
      t('dRDashboard.rehearsalBlockedNext'),
    ].join(' ');

  const askToConfirm = async () => {
    setReading(true);
    setRefusal(undefined);
    const read = await readPlanToConfirm(plan.id);
    setReading(false);
    if (typeof read === 'string') {
      setRefusal(t(/* i18n-dynamic */ read));
      return;
    }
    setTypedName('');
    setToConfirm(read);
  };

  const start = async () => {
    setStarting(true);
    setRefusal(undefined);
    try {
      const payload = await runAction<{ data?: { id?: string }; id?: string } | null>({
        request: () =>
          fetchWithAuth(`/dr/plans/${plan.id}/execute`, {
            method: 'POST',
            body: JSON.stringify({ executionType, ...(toConfirm && { updatedAt: toConfirm.updatedAt }) }),
          }),
        errorFallback: t('dRDashboard.executeErrorFallback'),
        successMessage: t('dRDashboard.executionStarted', { type: drTypeLabel(t, executionType), plan: toConfirm?.name ?? plan.name }),
        friendly: (code, _message, body) => {
          if (code === 'rehearsal_not_supported') {
            return rehearsalBlockedText(asList<string>((body as { groups?: unknown }).groups ?? []));
          }
          const key = EXECUTE_ERROR_KEYS[code];
          if (key) return t(/* i18n-dynamic */ key);
          return /^[a-z]+(_[a-z]+)+$/.test(code) ? `${t('dRDashboard.executeErrorFallback')} (${code})` : undefined;
        },
      });
      onStarted(payload?.data?.id ?? payload?.id ?? null);
    } catch (err) {
      setToConfirm(null);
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
      <Dialog open={!toConfirm} onClose={close} title={t('dRDashboard.executeRecoveryPlan')} maxWidth="md" className="p-6">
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
              disabled={starting || reading}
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

        {!needsConfirm && !rehearsalBlocked && (
          <div className="mt-4 space-y-1 text-sm">
            <p className="font-medium text-foreground">
              {size
                ? t('dRDashboard.runFacts', { type: drTypeLabel(t, executionType), plan: plan.name, count: size.devices })
                : t('dRDashboard.runFactsUncounted', { type: drTypeLabel(t, executionType), plan: plan.name })}
            </p>
            <p className="text-muted-foreground">{t('dRDashboard.rehearsalEffect')}</p>
          </div>
        )}

        {rehearsalBlocked && (
          <p
            role="note"
            data-testid="dr-rehearsal-blocked"
            className="mt-4 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground"
          >
            {rehearsalBlockedText(rehearsalBlockers)}
          </p>
        )}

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
            onClick={() => void (needsConfirm ? askToConfirm() : start())}
            disabled={starting || reading || rehearsalBlocked}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {starting || reading
              ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              : !needsConfirm && <PlayCircle className="h-4 w-4" aria-hidden="true" />}
            {needsConfirm ? t('dRDashboard.continue') : t('dRDashboard.startExecution')}
          </button>
        </div>
      </Dialog>

      {toConfirm && (
        <ConfirmDialog
          open
          onClose={() => {
            if (!starting) setToConfirm(null);
          }}
          onConfirm={() => void start()}
          title={executionType === 'failback' ? t('dRDashboard.confirmFailbackTitle') : t('dRDashboard.confirmFailoverTitle')}
          message={t('dRDashboard.confirmStart', { name: toConfirm.name, count: toConfirm.deviceIds.length })}
          confirmLabel={executionType === 'failback' ? t('dRDashboard.startFailback') : t('dRDashboard.startFailover')}
          confirmDisabled={typedName.trim() !== toConfirm.name.trim()}
          isLoading={starting}
          confirmTestId="dr-start-confirm-button"
          dialogTestId="dr-start-confirm"
        >
          <div className="space-y-4 text-sm">
            {toConfirm.groups.length > 0 && (
              <ol className="max-h-40 list-inside list-decimal space-y-1 overflow-y-auto text-muted-foreground">
                {toConfirm.groups.map((group) => (
                  <li key={group.id}>{t('dRDashboard.confirmGroup', { name: group.name, count: group.devices })}</li>
                ))}
              </ol>
            )}
            <OfflineDevices deviceIds={toConfirm.deviceIds} />
            <p className="text-foreground">{t('dRDashboard.confirmStartEffect')}</p>
            <div className="space-y-1.5">
              <label htmlFor={inputId} className="block font-medium text-foreground">
                {t('dRDashboard.typeNameToConfirm', { name: toConfirm.name })}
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
      )}
    </>
  );
}
