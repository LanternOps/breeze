import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Ban,
  CheckCircle2,
  CircleHelp,
  CircleSlash,
  Clock3,
  Copy,
  KeyRound,
  Loader2,
  OctagonX,
  Square,
  X,
  XCircle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatPercent } from '@/lib/i18n/format';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { usePermissions } from '@/lib/permissions';
import { Dialog } from '../shared/Dialog';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EntityLink } from '../shared/EntityLink';
import { ErrorState, loadErrorFromStatus, loadErrorFromThrown, StateRegion, type LoadError } from '../shared/states';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, runAction } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import { suppressSecondFactorStepUpToast, useSecondFactorStepUp } from '../shared/useSecondFactorStepUp';
import { navigateTo } from '@/lib/navigation';
import { useTranslation } from 'react-i18next';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { executionProgress, isActiveExecution, type ExecutionGroup, type ProgressStatus } from './drExecutionProgress';
import { isAnswerLost, sameOrganization, suppressLostAnswerToast } from './drAnswer';
import { DrRunTime, DrStatusChip, drTypeLabel, formatDrDate, formatDrMinutes } from './drLabels';
import { DRPlanName } from './DRPlanName';
import { useRepeatedRead } from './useRepeatedRead';
import { useInitiators } from './useInitiators';
import '../../lib/i18n';

type Device = { id: string; hostname?: string | null; displayName?: string | null };

type ExecutionRecord = {
  id: string;
  executionType: string;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  initiatedBy: string | null;
  createdAt: string;
  results?: Record<string, unknown> | null;
  planId?: string;
  plan?: { id: string; name: string; status?: string } | null;
  groups?: ExecutionGroup[];
  /** False when nothing was stored about the groups this execution ran. */
  groupsRecorded?: boolean;
};

type DRExecutionViewProps = {
  open: boolean;
  executionId: string | null;
  onClose: () => void;
  onUpdated?: () => void;
};

type GroupFailure = {
  groupId: string;
  error: string;
  deviceId?: string;
};

/** `bare_metal_recoveries.status` values (W04a), mirrored in the execution
 *  results for BARE_METAL_REBUILD steps (W05b). */
const RECOVERY_STATUSES = [
  'created',
  'media_booted',
  'planned',
  'restoring',
  'validated',
  'rebooted',
  'checked_in',
  'completed',
  'failed',
  'refused',
] as const;
type RecoveryStatus = (typeof RECOVERY_STATUSES)[number];

/** Mirrors BARE_METAL_RECOVERY_TERMINAL on the API: nothing left to cancel. */
const RECOVERY_TERMINAL: ReadonlySet<RecoveryStatus> = new Set(['checked_in', 'completed', 'failed', 'refused']);
/** The reissue route only rotates a code that has not been consumed yet. */
const RECOVERY_REISSUABLE: ReadonlySet<RecoveryStatus> = new Set(['created', 'media_booted']);

function isRecoveryStatus(value: unknown): value is RecoveryStatus {
  return typeof value === 'string' && (RECOVERY_STATUSES as readonly string[]).includes(value);
}

type DeviceRecovery = {
  recoveryId: string;
  recoveryStatus: RecoveryStatus | null;
  executingDeviceId: string | null;
  reason?: string;
};

function readDeviceRecovery(record: Record<string, unknown> | undefined): DeviceRecovery | null {
  if (!record || typeof record.recoveryId !== 'string' || !record.recoveryId) return null;
  return {
    recoveryId: record.recoveryId,
    recoveryStatus: isRecoveryStatus(record.recoveryStatus) ? record.recoveryStatus : null,
    executingDeviceId: typeof record.executingDeviceId === 'string' ? record.executingDeviceId : null,
    reason: typeof record.reason === 'string' && record.reason ? record.reason : undefined,
  };
}

/** How long the code of an answer is valid, by the clock of the server where it tells its time; null when it names no end. */
function codeValidity({ codeExpiresAt, updatedAt }: { codeExpiresAt?: unknown; updatedAt?: unknown }): number | null {
  const end = Date.parse(String(codeExpiresAt));
  if (!Number.isFinite(end)) return null;
  const issued = Date.parse(String(updatedAt));
  return end - (Number.isFinite(issued) ? issued : Date.now());
}

function recoveryStatusClass(status: RecoveryStatus | null): string {
  if (status === 'checked_in' || status === 'completed') return 'text-success bg-success/10';
  if (status === 'failed' || status === 'refused') return 'text-destructive bg-destructive/10';
  if (status === 'created' || status === 'media_booted') return 'text-warning-strong bg-warning/10';
  return 'text-primary bg-primary/10';
}

const STATUS_META: Record<ProgressStatus, { icon: typeof Clock3; className: string; labelKey: string }> = {
  pending: { icon: Clock3, className: 'text-muted-foreground bg-muted', labelKey: 'dRExecutionView.progress.pending' },
  running: { icon: Loader2, className: 'text-primary bg-primary/10', labelKey: 'dRExecutionView.progress.running' },
  completed: { icon: CheckCircle2, className: 'text-success bg-success/10', labelKey: 'dRExecutionView.progress.completed' },
  failed: { icon: XCircle, className: 'text-destructive bg-destructive/10', labelKey: 'dRExecutionView.progress.failed' },
  stopped: { icon: OctagonX, className: 'text-warning bg-warning/10', labelKey: 'dRExecutionView.progress.stopped' },
  not_run: { icon: CircleSlash, className: 'text-muted-foreground bg-muted', labelKey: 'dRExecutionView.progress.notRun' },
  maybe_started: { icon: CircleHelp, className: 'text-warning-strong bg-warning/10', labelKey: 'dRExecutionView.progress.maybeStarted' },
  unknown: { icon: CircleHelp, className: 'text-muted-foreground bg-muted', labelKey: 'dRExecutionView.progress.unknown' },
};

function deviceName(device: Device | undefined, id: string): string {
  return deviceDisplayLabel(device?.displayName, device?.hostname, id);
}

export default function DRExecutionView({
  open,
  executionId,
  onClose,
  onUpdated,
}: DRExecutionViewProps) {
  const { t } = useTranslation('backup');
  const { can } = usePermissions();
  const [loaded, setLoaded] = useState<ExecutionRecord | null>(null);
  // Only ever the execution that was asked for: one read earlier is not shown
  // in its place while the next one is still being read.
  const execution = loaded && loaded.id === executionId ? loaded : null;
  // Why the last read failed, with the execution it was for.
  const [readAt, setReadAt] = useState<string | null>(null);
  const [failedRead, setFailedRead] = useState<{ executionId: string; error: LoadError } | null>(null);
  const readError = failedRead && failedRead.executionId === executionId ? failedRead.error : null;
  const [aborting, setAborting] = useState(false);
  // The run the operator was asked about, as it was then.
  const [confirmAbort, setConfirmAbort] = useState<ExecutionRecord | null>(null);
  const [abortRefusal, setAbortRefusal] = useState<string>();
  // An abort without an answer, while the run could not be read either.
  const [abortUnknown, setAbortUnknown] = useState(false);
  // The recovery the operator was asked about, with the device it belongs to.
  const [confirmCancel, setConfirmCancel] = useState<{ recoveryId: string; deviceId: string } | null>(null);
  // A refused action, or one that got no answer (`unknown`), with the execution it was asked for.
  const [actionError, setActionError] = useState<{ executionId: string | null; message: string; unknown?: boolean }>();
  const error = actionError?.executionId === executionId ? actionError : undefined;
  const setError = useCallback(
    (message: string, unknown = false) => setActionError({ executionId, message, unknown }),
    [executionId]
  );
  // Codes are never persisted server-side (W05b): a reissued code lives only
  // in this component, for as long as it is of use (`forgetCode`), and is
  // written nowhere. `until`: the end of its validity, when the answer named one.
  const [revealedCodes, setRevealedCodes] = useState<Record<string, { code: string; until: number | null }>>({});
  const [copiedRecoveryId, setCopiedRecoveryId] = useState<string | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState<Record<string, 'reissue' | 'cancel'>>({});
  const executionDeviceIds = useMemo(
    () => [...new Set((execution?.groups ?? []).flatMap((group) => group.devices))],
    [execution?.groups]
  );
  const deviceOptions = useDeviceOptions({
    includeIds: executionDeviceIds,
    enabled: open && executionDeviceIds.length > 0,
  });
  const devices = useMemo(
    () => Object.fromEntries(deviceOptions.options.map((device) => [device.id, device])) as Record<string, Device>,
    [deviceOptions.options]
  );

  // Reads can overlap (polling, Refresh, switching): an answer counts only for
  // the execution now asked for, and never over one that was asked for later.
  const wantedId = useRef(executionId);
  wantedId.current = executionId;
  const reads = useRef({ started: 0, applied: 0 });

  // A fresh recovery code is a credential: the server may ask for a second
  // factor first, and the prompt resubmits with a grant for this recovery.
  const secondFactor = useSecondFactorStepUp();
  const { run: runWithSecondFactor, cancel: cancelSecondFactor } = secondFactor;

  // Moves on when the execution may no longer be seen: what an action answers
  // that was started before is then not shown any more.
  const access = useRef(0);
  const dropExecution = useCallback(() => {
    access.current += 1;
    setLoaded(null);
    setRevealedCodes({});
    setCopiedRecoveryId(null);
    setConfirmAbort(null);
    setAbortRefusal(undefined);
    setAbortUnknown(false);
    setConfirmCancel(null);
    setActionError(undefined);
    cancelSecondFactor();
  }, [cancelSecondFactor]);

  /** The execution as it is now, or null when it was not read. */
  const fetchExecution = useCallback(async (): Promise<ExecutionRecord | null> => {
    if (!executionId) return null;
    const read = ++reads.current.started;
    const isCurrent = () => wantedId.current === executionId && read > reads.current.applied;
    try {
      const response = await fetchWithAuth(`/dr/executions/${executionId}`);
      if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
      const payload = await response.json();
      const record = (payload?.data ?? payload) as ExecutionRecord;
      if (isCurrent()) {
        reads.current.applied = read;
        setLoaded(record);
        setReadAt(new Date().toISOString());
        setFailedRead(null);
      }
      return record;
    } catch (err) {
      if (!isCurrent()) return null;
      reads.current.applied = read;
      const reason = loadErrorFromThrown(err);
      setFailedRead(reason && { executionId, error: reason });
      if (reason?.kind === 'forbidden' || reason?.kind === 'notFound') dropExecution();
      return null;
    }
  }, [dropExecution, executionId]);

  const retryRead = () => {
    if (!execution) setFailedRead(null); // back to the spinner
    void fetchExecution();
  };

  useEffect(() => {
    if (!open || !executionId) return;
    setFailedRead(null);
    setActionError(undefined);
    setConfirmCancel(null);
    setConfirmAbort(null);
    setAbortUnknown(false);
    void fetchExecution();
  }, [executionId, fetchExecution, open]);

  const readAgain = useCallback(async () => (await fetchExecution()) !== null, [fetchExecution]);
  const { gaveUp } = useRepeatedRead(open && !!execution && isActiveExecution(execution.status), readAgain, readAt);

  // The list behind shows the status too; it is told when that is another one.
  const shownRun = useRef<{ id: string; status: string } | null>(null);
  useEffect(() => {
    const before = shownRun.current;
    shownRun.current = execution && { id: execution.id, status: execution.status };
    if (before && execution && before.id === execution.id && before.status !== execution.status) onUpdated?.();
  }, [execution, onUpdated]);

  /** What stands under the id of a device that has no name here. */
  const namesUnread = deviceOptions.state === 'error'
    ? t('dRDashboard.initiatedByUnread')
    : deviceOptions.state === 'truncated' ? t('dRExecutionView.deviceGone') : null;

  const groupProgress = useMemo(() => (execution ? executionProgress(execution) : []), [execution]);

  const executionFailures = useMemo(() => {
    const resultBag = (execution?.results ?? {}) as Record<string, unknown>;
    const rawFailures = Array.isArray(resultBag.failedDispatches) ? resultBag.failedDispatches : [];
    return rawFailures
      .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object' && !Array.isArray(entry))
      .map((entry) => ({
        groupId: typeof entry.groupId === 'string' ? entry.groupId : '',
        deviceId: typeof entry.deviceId === 'string' ? entry.deviceId : undefined,
        error: typeof entry.error === 'string' ? entry.error : t('dRExecutionView.dispatchFailed'),
      } satisfies GroupFailure))
      .filter((entry) => entry.groupId && entry.error);
  }, [execution, t]);

  const haltReason =
    execution?.results && typeof execution.results === 'object' && !Array.isArray(execution.results)
      ? typeof (execution.results as Record<string, unknown>).haltReason === 'string'
        ? (execution.results as Record<string, unknown>).haltReason as string
        : null
      : null;

  const initiator = useInitiators([execution?.initiatedBy ?? null]);
  const canAbort = can('devices', 'execute') && execution && !['completed', 'failed', 'aborted'].includes(execution.status);
  const mayCancelRecovery = can('backup', 'write');
  const mayReissueCode = mayCancelRecovery && can('devices', 'execute');

  const planName = (run: ExecutionRecord) => run.plan?.name ?? t('dRExecutionView.unknownPlan');
  /** What a question about a run is about: rehearsal or failover, the plan, and how many devices. */
  const runFacts = (run: ExecutionRecord, deviceCount?: number) => {
    const facts = { type: drTypeLabel(t, run.executionType), plan: planName(run) };
    if (deviceCount === undefined && run.groupsRecorded === false) return t('dRExecutionView.runFactsUncounted', facts);
    const count = deviceCount ?? new Set((run.groups ?? []).flatMap((group) => group.devices)).size;
    return t('dRDashboard.runFacts', { ...facts, count });
  };

  // Codes belong to one showing of one execution: they go with it, and one that
  // is answered after it is not taken into the next.
  const showing = useRef(0);
  useEffect(() => {
    showing.current += 1;
    setRevealedCodes({});
    setCopiedRecoveryId(null);
  }, [open, executionId]);

  // A code is of use only while its recovery waits for one.
  const waitingRecoveries = useMemo(
    () => new Set(groupProgress.flatMap((group) => group.devices).flatMap((device) => {
      const recovery = readDeviceRecovery(device.result);
      return recovery?.recoveryStatus && RECOVERY_REISSUABLE.has(recovery.recoveryStatus) ? [recovery.recoveryId] : [];
    })),
    [groupProgress]
  );
  useEffect(() => {
    const codes = Object.entries(revealedCodes);
    const keep = (left: typeof codes) => { if (left.length < codes.length) setRevealedCodes(Object.fromEntries(left)); };
    if (execution) keep(codes.filter(([recoveryId]) => waitingRecoveries.has(recoveryId)));
    const ends = codes.flatMap(([, { until }]) => (until === null ? [] : [until]));
    if (ends.length === 0) return undefined;
    const timer = window.setTimeout(
      () => keep(codes.filter(([, { until }]) => until === null || until > Date.now())),
      // A timer can come a moment early.
      Math.max(0, Math.min(...ends) - Date.now()) + 50,
    );
    return () => window.clearTimeout(timer);
  }, [execution, revealedCodes, waitingRecoveries]);

  const onUnauthorized = useCallback(() => navigateTo('/login'), []);

  // A prompt belongs to the execution it was raised for: closing the view or
  // switching it to another execution drops an unanswered one.
  useEffect(() => () => cancelSecondFactor(), [open, executionId, cancelSecondFactor]);

  /** What a request without an answer leaves open: in the view, or as a message once it shows something else. */
  const tellUnknown = useCallback((message: string) => {
    if (wantedId.current === executionId) setError(message, true);
    else showToast({ type: 'warning', message });
  }, [executionId, setError]);

  const forgetCode = useCallback((recoveryId: string) => setRevealedCodes((current) => {
    const next = { ...current };
    delete next[recoveryId];
    return next;
  }), []);

  /** Refused because the recovery is not what it was here: so is its code, and the run is read again. */
  const afterRefusal = useCallback(async (recoveryId: string, err: unknown) => {
    if (!(err instanceof ActionError) || err.status !== 409) return;
    forgetCode(recoveryId);
    await fetchExecution();
  }, [fetchExecution, forgetCode]);

  const handleReissueCode = useCallback(
    async (recoveryId: string) => {
      const seen = access.current;
      const shown = showing.current;
      const stillShown = sameOrganization();
      setActionError(undefined);
      setRecoveryBusy((current) => ({ ...current, [recoveryId]: 'reissue' }));
      try {
        const outcome = await runWithSecondFactor((secondFactorGrant) => runAction<{ code: string; validity: number | null }>({
          request: () => fetchWithAuth(
            `/backup/bmr/recoveries/${recoveryId}/reissue-code`,
            secondFactorGrant ? { method: 'POST', body: JSON.stringify({ secondFactorGrant }) } : { method: 'POST' },
          ),
          errorFallback: t('dRExecutionView.reissueCodeFailed'),
          suppressErrorToast: (status, code, body) =>
            !stillShown() || suppressSecondFactorStepUpToast(status, code) || suppressLostAnswerToast(status, code, body),
          parseSuccess: (data) => {
            const body = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
            const value = body?.code ?? (body?.data as Record<string, unknown> | undefined)?.code;
            if (typeof value !== 'string' || !value) throw new Error('malformed reissue response');
            return { code: value, validity: codeValidity({ ...(body?.data as object | undefined), ...body }) };
          },
          onUnauthorized,
        }));
        if (!outcome.confirmed || access.current !== seen || showing.current !== shown || !stillShown()) return;
        const { code, validity } = outcome.value;
        const until = validity === null ? null : Date.now() + validity;
        setRevealedCodes((current) => ({ ...current, [recoveryId]: { code, until } }));
        setCopiedRecoveryId(null);
      } catch (err) {
        if (access.current !== seen || !stillShown()) return;
        if (err instanceof ActionError && err.status === 401) return;
        if (isAnswerLost(err)) {
          // A new code may have been made, which takes the earlier one's place.
          forgetCode(recoveryId);
          tellUnknown(t('dRExecutionView.reissueCodeNotKnown'));
        } else {
          setError((err as ActionError).message);
          await afterRefusal(recoveryId, err);
        }
      } finally {
        setRecoveryBusy((current) => {
          const next = { ...current };
          delete next[recoveryId];
          return next;
        });
      }
    },
    [afterRefusal, forgetCode, onUnauthorized, runWithSecondFactor, setError, t, tellUnknown]
  );

  const handleCancelRecovery = useCallback(
    async (recoveryId: string) => {
      const seen = access.current;
      const stillShown = sameOrganization();
      setActionError(undefined);
      setRecoveryBusy((current) => ({ ...current, [recoveryId]: 'cancel' }));
      try {
        await runAction({
          request: () => fetchWithAuth(`/backup/bmr/recoveries/${recoveryId}/cancel`, { method: 'POST', body: JSON.stringify({}) }),
          errorFallback: t('dRExecutionView.cancelRecoveryFailed'),
          // The recovery as it is now. Any other answer says nothing about it.
          parseSuccess: (data) => {
            const body = (data ?? {}) as { id?: unknown; status?: unknown };
            if (body.id !== recoveryId || !isRecoveryStatus(body.status) || !RECOVERY_TERMINAL.has(body.status)) {
              throw new Error('no cancelled recovery in the answer');
            }
          },
          suppressErrorToast: (...failure) => !stillShown() || suppressLostAnswerToast(...failure),
          onUnauthorized,
        });
        if (!stillShown()) return;
        showToast({ type: 'success', message: t('dRExecutionView.recoveryCancelled') });
        forgetCode(recoveryId);
        await fetchExecution();
        onUpdated?.();
      } catch (err) {
        if (access.current !== seen || !stillShown()) return;
        if (err instanceof ActionError && err.status === 401) return;
        if (isAnswerLost(err)) {
          // The code of a cancelled recovery works no more.
          forgetCode(recoveryId);
          tellUnknown(t('dRExecutionView.cancelRecoveryNotKnown'));
          await fetchExecution();
        } else {
          setError((err as ActionError).message);
          await afterRefusal(recoveryId, err);
        }
      } finally {
        setRecoveryBusy((current) => {
          const next = { ...current };
          delete next[recoveryId];
          return next;
        });
      }
    },
    [afterRefusal, fetchExecution, forgetCode, onUnauthorized, onUpdated, setError, t, tellUnknown]
  );

  const handleCopyCode = useCallback(async (recoveryId: string, code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedRecoveryId(recoveryId);
    } catch {
      setCopiedRecoveryId(null);
    }
  }, []);

  const abortedMessage = (run: ExecutionRecord) =>
    t('dRExecutionView.abortDone', { type: drTypeLabel(t, run.executionType), plan: planName(run) });

  /** After an abort without an answer: only the run itself says whether it happened. */
  const checkAborted = async (run: ExecutionRecord) => {
    const seen = access.current;
    const stillShown = sameOrganization();
    const now = await fetchExecution();
    // Another execution is open by now, or this one may no longer be seen: its question is gone.
    if (wantedId.current !== run.id || access.current !== seen || !stillShown()) return;
    if (!now) {
      setAbortUnknown(true);
      setAbortRefusal(t('dRExecutionView.abortNotKnown'));
      return;
    }
    setAbortUnknown(false);
    if (isActiveExecution(now.status)) {
      setAbortRefusal(t('dRExecutionView.abortNotDone'));
      return;
    }
    if (now.status === 'aborted') showToast({ type: 'success', message: abortedMessage(run) });
    setConfirmAbort(null);
  };

  const handleAbort = async (run: ExecutionRecord) => {
    const stillShown = sameOrganization();
    setAborting(true);
    setAbortRefusal(undefined);
    try {
      if (abortUnknown) {
        await checkAborted(run);
        return;
      }
      await runAction({
        request: () => fetchWithAuth(`/dr/executions/${run.id}/abort`, { method: 'POST' }),
        errorFallback: t('dRExecutionView.abortFailed'),
        suppressErrorToast: (...failure) => !stillShown() || suppressLostAnswerToast(...failure),
        onUnauthorized,
      });
      if (!stillShown()) return;
      showToast({ type: 'success', message: abortedMessage(run) });
      setConfirmAbort(null);
      // The list hears of the other status with it. When it is not shown, the list has to look itself.
      if (!(await fetchExecution()) || wantedId.current !== run.id) onUpdated?.();
    } catch (err) {
      if ((err instanceof ActionError && err.status === 401) || !stillShown()) return;
      if (isAnswerLost(err)) await checkAborted(run);
      else setAbortRefusal((err as ActionError).message);
    } finally {
      setAborting(false);
    }
  };

  return (
    <>
      <Dialog open={open} onClose={onClose} title={t('dRExecutionView.executionDetails')} maxWidth="5xl" className="overflow-hidden">
        <div className="flex items-start justify-between gap-4 border-b px-6 py-4">
          <div>
            <h2 className="text-lg font-semibold text-foreground">{t('dRExecutionView.executionTracker')}</h2>
            <p className="text-sm text-muted-foreground">
              {t('dRExecutionView.liveGroupProgressAndDeviceLevelRestoreState')} </p>
          </div>
          <button type="button" onClick={onClose} aria-label={t('common:actions.close')} className="rounded-md p-1 hover:bg-muted">
            <X className="h-4 w-4 text-muted-foreground" />
          </button>
        </div>

        <StateRegion label={t('dRExecutionView.executionTracker')} className="space-y-5 overflow-y-auto p-6">
          {error && (
            <div
              role="alert"
              className={cn(
                'rounded-md border px-3 py-2 text-sm',
                error.unknown ? 'border-warning/40 bg-warning/10 text-foreground' : 'border-destructive/40 bg-destructive/10 text-destructive',
              )}
            >
              {error.message}
            </div>
          )}
          {secondFactor.prompt}
          {haltReason ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
              {haltReason}
            </div>
          ) : null}

          {!execution && !readError && executionId ? (
            <div className="py-12 text-center">
              <Loader2 className="mx-auto h-6 w-6 animate-spin text-primary" />
              <p className="mt-3 text-sm text-muted-foreground">{t('dRExecutionView.loadingExecutionData')}</p>
            </div>
          ) : execution ? (
            <>
              {readError || gaveUp ? (
                <ErrorState
                  testId="dr-execution-stale"
                  title={t('dRExecutionView.refreshFailed', { time: formatDrDate(readAt) })}
                  hint={gaveUp ? t('dRExecutionView.autoRefreshStopped') : undefined}
                  message={readError?.message}
                  onRetry={readError?.retryable !== false ? retryRead : undefined}
                />
              ) : null}
              <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                <div className="rounded-lg border bg-muted/20 p-4">
                  <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('dRExecutionView.plan')}</p>
                  <p className="mt-2 text-sm font-semibold text-foreground">
                    <DRPlanName planId={execution.plan?.id ?? execution.planId ?? ''} plan={execution.plan ?? null} />
                  </p>
                </div>
                <div className="rounded-lg border bg-muted/20 p-4">
                  <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('dRExecutionView.type')}</p>
                  <p className="mt-2 text-sm font-semibold text-foreground">{drTypeLabel(t, execution.executionType)}</p>
                </div>
                <div className="rounded-lg border bg-muted/20 p-4">
                  <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('dRExecutionView.status')}</p>
                  <p className="mt-2"><DrStatusChip status={execution.status} testId="dr-execution-status" /></p>
                </div>
                <div className="rounded-lg border bg-muted/20 p-4">
                  <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('dRExecutionView.duration')}</p>
                  <p className="mt-2 text-sm font-semibold text-foreground">
                    <DrRunTime run={execution} of="duration" />
                  </p>
                </div>
              </section>

              <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4">
                <div className="space-y-1 text-sm">
                  <p className="text-muted-foreground">{t('dRExecutionView.started')} <span className="text-foreground"><DrRunTime run={execution} of="start" /></span></p>
                  {execution.status !== 'pending' && (
                    <p className="text-muted-foreground">{t('dRExecutionView.completed')} <span className="text-foreground"><DrRunTime run={execution} of="end" /></span></p>
                  )}
                  <p className="text-muted-foreground">
                    {t('dRExecutionView.initiatedBy')}{' '}
                    <span className="text-foreground">
                      {initiator(execution.initiatedBy)}
                    </span>
                  </p>
                </div>
                <div className="flex gap-3">
                  <button
                    type="button"
                    onClick={() => void fetchExecution()}
                    className="rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted"
                  >
                    {t('dRExecutionView.refresh')} </button>
                  {canAbort && (
                    <button
                      type="button"
                      onClick={() => {
                        setAbortRefusal(undefined);
                        setConfirmAbort(execution);
                      }}
                      className="inline-flex items-center gap-2 rounded-md bg-destructive px-3 py-2 text-sm font-medium text-destructive-foreground hover:bg-destructive/90"
                    >
                      <Square className="h-4 w-4" />
                      {t('dRExecutionView.abortExecution')} </button>
                  )}
                </div>
              </section>

              <section className="space-y-4">
                {groupProgress.length === 0 ? (
                  <p
                    className="rounded-lg border border-dashed px-6 py-8 text-center text-sm text-muted-foreground"
                    data-testid={execution.groupsRecorded === false ? 'dr-execution-groups-not-recorded' : 'dr-execution-no-groups'}
                  >
                    {execution.groupsRecorded === false ? t('dRExecutionView.groupsNotRecorded') : t('dRExecutionView.noGroups')}
                  </p>
                ) : null}
                {groupProgress.map((group) => {
                  const meta = STATUS_META[group.status];
                  const Icon = meta.icon;
                  const completedDevices = group.devices.filter((device) => device.status === 'completed').length;
                  const percent = group.devices.length > 0 ? Math.round((completedDevices / group.devices.length) * 100) : 0;
                  return (
                    <article key={group.id} className="rounded-lg border">
                      <div className="flex items-center justify-between border-b px-4 py-3">
                        <div className="flex items-center gap-3">
                          <span className={cn('inline-flex h-9 w-9 items-center justify-center rounded-full', meta.className)}>
                            <Icon className={cn('h-4 w-4', group.status === 'running' && 'animate-spin')} />
                          </span>
                          <div>
                            <p className="text-sm font-semibold text-foreground">
                              {group.sequence + 1}. {group.name}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              {t('dRExecutionView.deviceCount', { count: group.devices.length })} ·{' '}
                              {group.estimatedDurationMinutes == null
                                ? t('dRExecutionView.noEstimate')
                                : t('dRExecutionView.estimated', { duration: formatDrMinutes(group.estimatedDurationMinutes) })}
                            </p>
                          </div>
                        </div>
                        <span
                          className="rounded-full bg-muted px-3 py-1 text-xs font-medium text-foreground"
                          data-testid="dr-group-status"
                        >
                          {t(/* i18n-dynamic */ meta.labelKey)}
                        </span>
                      </div>
                      <div className="space-y-4 p-4">
                        {group.status === 'stopped' ? (
                          <p className="text-xs text-muted-foreground">{t('dRExecutionView.stoppedNote')}</p>
                        ) : null}
                        {group.status === 'maybe_started' ? (
                          <p className="text-xs text-muted-foreground">{t('dRExecutionView.maybeStartedNote')}</p>
                        ) : null}
                        {group.error ? (
                          <div className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                            {group.error}
                          </div>
                        ) : null}
                        {executionFailures
                          .filter((failure) => failure.groupId === group.id && !failure.deviceId)
                          .map((failure) => (
                            <div key={`${group.id}-${failure.error}`} className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                              {failure.error}
                            </div>
                          ))}
                        <div>
                          <div className="mb-2 flex items-center justify-between text-xs text-muted-foreground">
                            <span>{t('dRExecutionView.deviceProgress')}</span>
                            <span>{t('dRExecutionView.complete', { percent: formatPercent(percent / 100, { maximumFractionDigits: 0 }) })}</span>
                          </div>
                          <div className="h-2 rounded-full bg-muted">
                            <div
                              className={cn(
                                'h-2 rounded-full transition-all',
                                group.status === 'failed' ? 'bg-destructive' : group.status === 'completed' ? 'bg-success' : 'bg-primary'
                              )}
                              style={{ width: `${group.status === 'completed' ? 100 : percent}%` }}
                            />
                          </div>
                        </div>

                        <div className="grid gap-2 md:grid-cols-2">
                          {group.devices.map((device) => {
                            const deviceMeta = STATUS_META[device.status];
                            const DeviceIcon = deviceMeta.icon;
                            const recovery = readDeviceRecovery(device.result);
                            const recoveryStatus = recovery?.recoveryStatus ?? null;
                            const canReissue = mayReissueCode && !!recovery && !!recoveryStatus && RECOVERY_REISSUABLE.has(recoveryStatus);
                            const canCancel = mayCancelRecovery && !!recovery && (!recoveryStatus || !RECOVERY_TERMINAL.has(recoveryStatus));
                            const revealedCode = canReissue ? revealedCodes[recovery.recoveryId]?.code : undefined;
                            const busy = recovery ? recoveryBusy[recovery.recoveryId] : undefined;
                            return (
                              <div key={device.id} className="space-y-2 rounded-md border bg-muted/20 px-3 py-2">
                                <div className="flex items-center justify-between">
                                  <div className="min-w-0">
                                    <p className="text-sm font-medium text-foreground">
                                      {devices[device.id]
                                        ? <EntityLink kind="device" id={device.id} name={deviceName(devices[device.id], device.id)} />
                                        : <span className="break-all">{device.id}</span>}
                                    </p>
                                    {!devices[device.id] && namesUnread && (
                                      <p className="text-xs text-muted-foreground">{namesUnread}</p>
                                    )}
                                    {device.error ? (
                                      <p className="mt-1 text-xs text-destructive">{device.error}</p>
                                    ) : null}
                                  </div>
                                  <span
                                    className={cn('inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium', deviceMeta.className)}
                                    data-testid="dr-device-status"
                                  >
                                    <DeviceIcon className={cn('h-3.5 w-3.5', device.status === 'running' && 'animate-spin')} />
                                    {t(/* i18n-dynamic */ deviceMeta.labelKey)}
                                  </span>
                                </div>
                                {recovery ? (
                                  <div className="space-y-2 border-t pt-2" data-testid="dr-device-recovery">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                      <span
                                        className={cn('inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium', recoveryStatusClass(recoveryStatus))}
                                        data-testid="dr-device-recovery-status"
                                      >
                                        {recoveryStatus
                                          ? t(/* i18n-dynamic */ `dRExecutionView.recoveryStatus.${recoveryStatus}`)
                                          : t('dRExecutionView.recoveryStatus.unknown')}
                                      </span>
                                      <div className="flex items-center gap-2">
                                        {canReissue ? (
                                          <button
                                            type="button"
                                            onClick={() => void handleReissueCode(recovery.recoveryId)}
                                            disabled={!!busy}
                                            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                                            data-testid="dr-device-reissue-code"
                                          >
                                            {busy === 'reissue' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <KeyRound className="h-3.5 w-3.5" />}
                                            {t('dRExecutionView.reissueCode')}
                                          </button>
                                        ) : null}
                                        {canCancel ? (
                                          <button
                                            type="button"
                                            onClick={() => setConfirmCancel({ recoveryId: recovery.recoveryId, deviceId: device.id })}
                                            disabled={!!busy}
                                            className="inline-flex items-center gap-1 rounded-md border border-destructive/40 px-2 py-1 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
                                            data-testid="dr-device-cancel-recovery"
                                          >
                                            {busy === 'cancel' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Ban className="h-3.5 w-3.5" />}
                                            {t('dRExecutionView.cancelRecovery')}
                                          </button>
                                        ) : null}
                                      </div>
                                    </div>
                                    {recovery.reason ? (
                                      <p className="text-xs text-destructive" data-testid="dr-device-recovery-reason">{recovery.reason}</p>
                                    ) : null}
                                    {revealedCode ? (
                                      <div className="space-y-1 rounded-md border bg-background p-2">
                                        <p className="text-xs text-muted-foreground">{t('dRExecutionView.codeShownOnce')}</p>
                                        <div className="flex items-center justify-between gap-2">
                                          <span className="font-mono text-lg tracking-widest text-foreground" data-testid="dr-device-recovery-code">
                                            {revealedCode}
                                          </span>
                                          <button
                                            type="button"
                                            onClick={() => void handleCopyCode(recovery.recoveryId, revealedCode)}
                                            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
                                            data-testid="dr-device-recovery-code-copy"
                                          >
                                            <Copy className="h-3.5 w-3.5" />
                                            {copiedRecoveryId === recovery.recoveryId
                                              ? t('dRExecutionView.copied')
                                              : t('dRExecutionView.copyCode')}
                                          </button>
                                        </div>
                                      </div>
                                    ) : null}
                                  </div>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </article>
                  );
                })}
              </section>
            </>
          ) : readError ? (
            <ErrorState
              testId="dr-execution-load-failed"
              title={t('dRExecutionView.loadFailed')}
              message={readError.message}
              onRetry={readError.retryable ? retryRead : undefined}
            />
          ) : null}
        </StateRegion>
      </Dialog>

      <ConfirmDialog
        open={open && !!confirmAbort}
        onClose={() => {
          if (aborting) return;
          setConfirmAbort(null);
          setAbortUnknown(false);
        }}
        onConfirm={() => {
          if (confirmAbort) void handleAbort(confirmAbort);
        }}
        title={t('dRExecutionView.abortDisasterRecoveryExecution')}
        message={confirmAbort ? runFacts(confirmAbort) : ''}
        confirmLabel={abortUnknown ? t('dRDashboard.checkAgain') : t('dRExecutionView.abortExecution')}
        cancelLabel={abortUnknown ? t('common:actions.close') : t('dRExecutionView.keepRunning')}
        isLoading={aborting}
        confirmTestId="dr-abort-confirm"
        dialogTestId="dr-abort-dialog"
      >
        <p className="text-sm text-foreground">{t('dRExecutionView.abortEffect')}</p>
        {abortRefusal && (
          <p role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {abortRefusal}
          </p>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={open && !!confirmCancel}
        onClose={() => setConfirmCancel(null)}
        onConfirm={() => {
          if (!confirmCancel) return;
          setConfirmCancel(null);
          void handleCancelRecovery(confirmCancel.recoveryId);
        }}
        title={t('dRExecutionView.cancelRecoveryTitle')}
        message={t('dRExecutionView.cancelRecoveryMessage', {
          name: confirmCancel ? deviceName(devices[confirmCancel.deviceId], confirmCancel.deviceId) : '',
        })}
        confirmLabel={t('dRExecutionView.cancelRecovery')}
        cancelLabel={t('dRExecutionView.keepRecovery')}
        confirmTestId="dr-cancel-recovery-confirm"
        dialogTestId="dr-cancel-recovery-dialog"
      >
        {execution && <p className="text-sm text-foreground">{runFacts(execution, 1)}</p>}
      </ConfirmDialog>
    </>
  );
}
