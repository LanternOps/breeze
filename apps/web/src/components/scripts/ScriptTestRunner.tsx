import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Play, Loader2, CheckCircle, XCircle, AlertTriangle, Clock, Terminal, AlertOctagon, ExternalLink, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError } from '@/lib/runAction';
import { requestScriptRun } from '@/lib/scriptExecute';
import { toastUnknownScriptOutcome } from '../devices/scriptOutcomeToast';
import { navigateTo } from '@/lib/navigation';
import { asList } from '@/lib/asList';
import { deviceScriptsHref } from '@/lib/deviceScriptsLink';
import { RunContextSelect, RunContextChip, type RunContextChoice, type RunContextValue } from '../common/RunContext';
import ReadFailed from '../shared/ReadFailed';
import { fetchLiveSessions, scriptTargetSessions, type LiveSession } from '@/services/deviceActions';
import { usePermissions } from '@/lib/permissions';
import { refusedTargetMessage } from './admissionReason';
import { OutputSection, CustomFieldWriteSummarySection } from './ExecutionDetails';
import type { ScriptCustomFieldWriteResult } from './scriptRun';
import type { OSType } from './ScriptList';
import { runtimeParameters, type ScriptParameter } from './ScriptFormSchema';
import type { ExecutionStatus } from '@breeze/shared';

export type TestDevice = {
  id: string;
  hostname: string;
  os: OSType;
  status: 'online' | 'offline' | 'maintenance';
  /**
   * #4888 — decides whether a `runAs: 'user'` test run can pin a specific
   * Windows session. Only an on-demand helper has per-session targeting; an
   * always-on helper (or a null mode) runs in whichever interactive session it
   * owns, and the API rejects a `targetSessionId` it cannot honour.
   */
  helperLifecycleMode: 'always-on' | 'on-demand' | null;
};

// Reuses the shared execution-status union (not a private copy) so a widened
// DB enum value is a compile error here too, not a silent missing switch case
// (#3525 W01 — the same unguarded-status bug ExecutionHistory/ExecutionDetails
// had, just not yet exercised here since the API doesn't emit 'cancelling' yet).
type TestRunStatus = ExecutionStatus;

type TestRunExecution = {
  id: string;
  status: TestRunStatus;
  exitCode?: number | null;
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
  /**
   * #4888 — the context the run ACTUALLY used, as recorded on the execution
   * row. Read from the poll response rather than echoed back from what this
   * component sent, so the header reports the server's resolution (including
   * the script default it filled in) rather than the client's intent.
   */
  runAs?: RunContextValue | null;
  targetSessionId?: number | null;
  /**
   * #6537 — the #2698 custom-field write-back outcome. NULL for a run that
   * emitted no marker. Shown here because the test runner is where a script
   * author checks a marker, and a rejected write (every new field starts
   * `script_write = false`) is otherwise invisible.
   */
  customFieldResult?: ScriptCustomFieldWriteResult | null;
};

type ScriptTestRunnerProps = {
  /** Undefined while the script has never been saved — test runs are disabled. */
  scriptId?: string;
  osTypes: OSType[];
  parameters?: ScriptParameter[];
  timeoutSeconds?: number;
  isDirty: boolean;
  /** Save the form in place (no navigation). Resolves true when the save succeeded. */
  onSaveChanges: () => Promise<boolean>;
  /** Reports the pinned device so the AI panel context can carry it. */
  onTestDeviceChange?: (deviceId: string | null) => void;
  /** Reports the most recent test-run execution id for the AI panel context. */
  onExecutionChange?: (executionId: string | null) => void;
  /**
   * The script form's CURRENT `runAs` value (#4888). Used only to name the
   * "Script default (…)" option — the run itself sends no `runAs` while that
   * option is selected, so the server keeps resolving the default, including
   * `elevated`, which is not a launch-time choice.
   */
  scriptRunAs?: RunContextValue;
};

const POLL_INTERVAL_MS = 2000;
const TERMINAL_STATUSES: TestRunStatus[] = ['completed', 'failed', 'timeout', 'cancelled'];

// GET /devices caps page size at DEVICES_LIST_HARD_MAX (1000) and defaults to
// 500, so an unparameterised fetch silently truncates any fleet over 500 —
// devices past the cut simply cannot be picked. We ask for the hard max AND
// filter server-side by osType (one request per target OS), so the cap applies
// per-OS to an already-compatible set rather than fleet-wide to a set we then
// throw most of away.
const DEVICE_PAGE_LIMIT = 1000;

const storageKey = (scriptId: string) => `breeze:script-test-device:${scriptId}`;

export default function ScriptTestRunner({
  scriptId,
  osTypes,
  parameters,
  timeoutSeconds,
  isDirty,
  onSaveChanges,
  onTestDeviceChange,
  onExecutionChange,
  scriptRunAs,
}: ScriptTestRunnerProps) {
  const { t } = useTranslation('scripts');
  // One state object, not three correlated ones, and it carries the `key` (the
  // OS targets) it was fetched for. The pin reconcile below must only act on a
  // fleet list that is settled AND belongs to the CURRENT targets: on the render
  // where `osTypes` changes, separate state would still read as 'loaded' from
  // the previous fetch, and the reconcile would clear the pin against a device
  // list that no longer applies.
  type FleetState = {
    key: string;
    status: 'loading' | 'loaded' | 'error';
    devices: TestDevice[];
    /** A full page means the fleet exceeded the cap — this is NOT the complete set. */
    truncated: boolean;
  };
  const [fleet, setFleet] = useState<FleetState>({
    key: '', status: 'loading', devices: [], truncated: false,
  });
  const devices = fleet.devices;
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [phase, setPhase] = useState<'idle' | 'saving' | 'starting' | 'polling'>('idle');
  const [execution, setExecution] = useState<TestRunExecution | null>(null);
  const [executionDeviceId, setExecutionDeviceId] = useState<string>('');
  const [runError, setRunError] = useState<string | null>(null);
  // Says that no answer came to the last start. While it stands, Run is held
  // back: the same press could start the script twice. Another device or run
  // context, or an edited script, is a new choice.
  const [notKnown, setNotKnown] = useState<string | null>(null);
  // #4888 — null means "send no runAs and let the server resolve the script's
  // saved default". That has to be the initial value, not a prefill of
  // `scriptRunAs`: the launch-time enum has no 'elevated', so prefilling an
  // elevated script's control would silently downgrade the very next test run
  // to 'system'.
  const [runAs, setRunAs] = useState<RunContextChoice | null>(null);
  const [targetSessionId, setTargetSessionId] = useState<number | null>(null);
  const [liveSessions, setLiveSessions] = useState<LiveSession[]>([]);
  const [sessionsUnread, setSessionsUnread] = useState(false);
  const sessionReadSeq = useRef(0);
  // Set when polling gave up (permanent poll error / deadline) so the user can
  // re-read THAT execution instead of starting a second run on a real device.
  const [retryExecutionId, setRetryExecutionId] = useState<string | null>(null);
  const pollTokenRef = useRef(0);

  useEffect(() => {
    setNotKnown(null);
  }, [scriptId, selectedDeviceId, runAs, targetSessionId, isDirty]);

  // Stable key for the OS target list — `osTypes` is a prop array whose identity
  // changes every render, so it can't be an effect dep directly.
  const osTypesKey = useMemo(() => [...(osTypes ?? [])].sort().join(','), [osTypes]);

  useEffect(() => {
    // The runner is disabled for never-saved scripts — don't fetch the fleet
    // list for /scripts/new.
    if (!scriptId) return;
    const key = osTypesKey;
    const targets = key ? key.split(',') : [];
    if (targets.length === 0) {
      // No OS targets means nothing can be compatible. That's a settled answer,
      // not a failure — mark it loaded so the pin reconcile can act on it.
      setFleet({ key, status: 'loaded', devices: [], truncated: false });
      return;
    }
    let cancelled = false;
    // Park the previous result immediately: it was fetched for different OS
    // targets and must not be reconciled against the new ones.
    setFleet(prev => ({ ...prev, key, status: 'loading' }));
    (async () => {
      try {
        const responses = await Promise.all(targets.map(osType =>
          fetchWithAuth(`/devices?osType=${encodeURIComponent(osType)}&limit=${DEVICE_PAGE_LIMIT}`)
        ));
        if (cancelled) return;
        // Any failed page means we'd be rendering a silently partial fleet.
        // Surface it rather than showing an empty picker the operator would
        // read as "no compatible devices".
        if (responses.some(r => !r.ok)) {
          setFleet(prev => ({ ...prev, key, status: 'error' }));
          return;
        }
        const pages = await Promise.all(responses.map(r => r.json()));
        if (cancelled) return;
        // GET /devices emits `osType`; normalise so the OS filter below works
        // (other consumers do the same, see ScriptsPage's device mapping).
        const byId = new Map<string, TestDevice>();
        let truncated = false;
        for (const page of pages) {
          const rows = asList<Record<string, unknown>>(page, 'devices');
          if (rows.length >= DEVICE_PAGE_LIMIT) truncated = true;
          for (const d of rows) {
            const id = String(d.id);
            if (byId.has(id)) continue;
            byId.set(id, {
              id,
              hostname: String(d.hostname ?? ''),
              os: (d.osType ?? d.os ?? '') as TestDevice['os'],
              status: (d.status ?? 'offline') as TestDevice['status'],
              helperLifecycleMode: (d.helperLifecycleMode ?? null) as TestDevice['helperLifecycleMode'],
            });
          }
        }
        setFleet({ key, status: 'loaded', devices: [...byId.values()], truncated });
      } catch {
        if (!cancelled) setFleet(prev => ({ ...prev, key, status: 'error' }));
      }
    })();
    return () => { cancelled = true; };
  }, [scriptId, osTypesKey]);

  const compatibleDevices = useMemo(() => {
    const matching = devices.filter(device => osTypes?.includes(device.os));
    // Online first, then by hostname, so the sensible pick is on top.
    return [...matching].sort((a, b) => {
      if ((a.status === 'online') !== (b.status === 'online')) {
        return a.status === 'online' ? -1 : 1;
      }
      return a.hostname.localeCompare(b.hostname);
    });
  }, [devices, osTypes]);

  // Restore the per-script pinned device once devices are known.
  useEffect(() => {
    if (!scriptId || compatibleDevices.length === 0) return;
    const stored = localStorage.getItem(storageKey(scriptId));
    if (stored && compatibleDevices.some(d => d.id === stored)) {
      setSelectedDeviceId(stored);
      onTestDeviceChange?.(stored);
    }
    // Restore once per script (deliberately not keyed on onTestDeviceChange's
    // identity — re-running would fight the user's manual selection).
  }, [scriptId, compatibleDevices.length]);

  // Drop a pinned device that the current OS targets no longer allow. Without
  // this the <select> renders as unselected (no matching <option>) while the Run
  // button stays enabled and would still POST the hidden device id.
  useEffect(() => {
    if (!selectedDeviceId) return;
    // Only act on a settled, complete view of the fleet that was fetched for the
    // CURRENT OS targets. While loading, after a failed fetch, or on the render
    // where the targets just changed, "not in the list" carries no information
    // about the pin — clearing on that would fight the restore effect above and
    // would silently discard the operator's pin whenever the network hiccuped.
    if (fleet.key !== osTypesKey || fleet.status !== 'loaded') return;
    // Same reasoning for a truncated page: the pin may simply be past the cap.
    // Leaving a stale pin selected is the lesser harm — it stays visible in the
    // <select>, whereas deleting it destroys the operator's choice for good.
    if (fleet.truncated) return;
    if (compatibleDevices.some(d => d.id === selectedDeviceId)) return;
    setSelectedDeviceId('');
    if (scriptId) localStorage.removeItem(storageKey(scriptId));
    onTestDeviceChange?.(null);
    // onTestDeviceChange is deliberately not a dep — callers pass an inline
    // closure, and re-running on its identity would re-check needlessly.
  }, [fleet, osTypesKey, compatibleDevices, selectedDeviceId, scriptId]);

  // Cancel any in-flight poll loop on unmount.
  useEffect(() => () => { pollTokenRef.current += 1; }, []);

  const handleDeviceSelect = (deviceId: string) => {
    setSelectedDeviceId(deviceId);
    if (scriptId) {
      if (deviceId) localStorage.setItem(storageKey(scriptId), deviceId);
      else localStorage.removeItem(storageKey(scriptId));
    }
    onTestDeviceChange?.(deviceId || null);
  };

  // Runtime parameters only (#3409 PR3/PR4c-2). A BOUND parameter is resolved
  // per target device by the server, so a `required` one with no default is not
  // missing anything the author can supply here — and a `tenantSecret` row is
  // `required` by default (#12613 made it optional, not unneeded) with a
  // `defaultValue` the shared schema REJECTS, so gating on the whole list
  // disabled Test Run forever and asked the author for something the schema
  // forbids.
  const missingRequiredParams = useMemo(
    () => runtimeParameters(parameters).filter(p => p.required && !p.defaultValue).map(p => p.name),
    [parameters]
  );

  // Same reason on the submit side: a bound parameter's `defaultValue` is the
  // SERVER's fallback (resolved value -> definition default -> missing), so
  // sending it as a runtime value would be ignored and reported back in
  // `ignoredParameters`.
  const defaultParameters = useMemo(() => {
    const result: Record<string, string | number | boolean> = {};
    for (const p of runtimeParameters(parameters)) {
      if (p.defaultValue === undefined || p.defaultValue === '') continue;
      if (p.type === 'number') result[p.name] = Number(p.defaultValue);
      else if (p.type === 'boolean') result[p.name] = p.defaultValue === 'true';
      else result[p.name] = p.defaultValue;
    }
    return result;
  }, [parameters]);

  // #4888 — session targeting is only offered where the API will accept it:
  // one device, a run as the user (chosen here or saved with the script), and an
  // ON-DEMAND helper (an always-on helper owns whichever session it was started
  // in). Anything else and the picker stays hidden and `targetSessionId` stays
  // null, rather than rendering a control whose value the server would reject.
  const pinnedDevice = compatibleDevices.find(d => d.id === selectedDeviceId);
  const showSessionTarget =
    (runAs ?? scriptRunAs) === 'user' && !!selectedDeviceId && pinnedDevice?.helperLifecycleMode === 'on-demand';
  // Listing a device's live sessions needs devices.execute or remote.access on
  // the API; without either the picker offers "any active session" alone.
  const { can } = usePermissions();
  const canListLiveSessions = can('devices', 'execute') || can('remote', 'access');

  // A session belongs to its device: the same number is another person's on the next one.
  useEffect(() => {
    setTargetSessionId(null);
    setLiveSessions([]);
  }, [selectedDeviceId]);

  const readSessions = useCallback(async () => {
    const mine = ++sessionReadSeq.current;
    if (!showSessionTarget || !selectedDeviceId || !canListLiveSessions) {
      setLiveSessions([]);
      setSessionsUnread(false);
      return;
    }
    let sessions: LiveSession[] | null = null;
    try {
      sessions = scriptTargetSessions(await fetchLiveSessions(selectedDeviceId));
    } catch {
      // A probe failure is not a run failure: "any active session" can still be
      // chosen, and the line below the controls says why there is nothing else.
    }
    if (mine !== sessionReadSeq.current) return;
    setLiveSessions(sessions ?? []);
    setSessionsUnread(sessions === null);
  }, [showSessionTarget, selectedDeviceId, canListLiveSessions]);
  useEffect(() => {
    void readSessions();
    return () => { sessionReadSeq.current += 1; };
  }, [readSessions]);

  // A session id pinned against a device (or context) that no longer supports
  // one must not ride along on the next POST — the API refuses the pair.
  useEffect(() => {
    if (!showSessionTarget && targetSessionId !== null) setTargetSessionId(null);
  }, [showSessionTarget, targetSessionId]);

  const pollExecution = useCallback(async (executionId: string) => {
    const token = ++pollTokenRef.current;
    // Poll to the script's own timeout plus slack for queue + agent pickup.
    // Number(): the form registers timeoutSeconds without valueAsNumber, so an
    // edited field arrives as a string and would string-concatenate here.
    const timeoutSecs = Number(timeoutSeconds) || 300;
    const deadline = Date.now() + (timeoutSecs + 120) * 1000;

    // Give up on reading the result without claiming the run is still in flight:
    // dropping `execution` stops the animated status chip (which would otherwise
    // spin forever while the Run button was re-enabled) and offers a re-poll of
    // the SAME execution so recovery never means a second run on a real device.
    const abandonPoll = (message: string) => {
      setPhase('idle');
      setExecution(null);
      setRetryExecutionId(executionId);
      setRunError(message);
    };

    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
      if (pollTokenRef.current !== token) return;

      try {
        const response = await fetchWithAuth(`/scripts/executions/${executionId}`);
        if (response.status === 401) {
          void navigateTo('/login', { replace: true });
          return;
        }
        if (!response.ok) {
          // Most 4xx are permanent (execution deleted, access revoked) — stop
          // instead of hammering the endpoint to the deadline. 408 and 429 are
          // NOT permanent: the app-wide globalRateLimit() can trip on a 2s poll
          // loop, so those fall through and retry alongside 5xx.
          const permanent = response.status >= 400 && response.status < 500
            && response.status !== 408 && response.status !== 429;
          if (permanent) {
            abandonPoll(t('testRunner.errors.pollFailed'));
            return;
          }
          continue;
        }
        const detail = await response.json() as TestRunExecution;
        if (pollTokenRef.current !== token) return;
        setExecution(detail);
        if (TERMINAL_STATUSES.includes(detail.status)) {
          setPhase('idle');
          return;
        }
      } catch {
        // transient network failure — keep polling until deadline
      }
    }

    if (pollTokenRef.current === token) {
      abandonPoll(t('testRunner.errors.pollDeadline'));
    }
  }, [timeoutSeconds, t]);

  // Re-read the SAME execution after a poll failure — never a second run.
  const handleRetryPoll = () => {
    if (!retryExecutionId || phase !== 'idle') return;
    const executionId = retryExecutionId;
    setRunError(null);
    setRetryExecutionId(null);
    setExecution({ id: executionId, status: 'pending' });
    setPhase('polling');
    void pollExecution(executionId);
  };

  const handleRun = async () => {
    if (!scriptId || !selectedDeviceId || phase !== 'idle' || notKnown) return;
    setRunError(null);
    setRetryExecutionId(null);

    if (isDirty) {
      setPhase('saving');
      const saved = await onSaveChanges();
      if (!saved) {
        setPhase('idle');
        setRunError(t('testRunner.errors.save'));
        return;
      }
    }

    setPhase('starting');
    setExecution(null);
    try {
      const data = await requestScriptRun(scriptId, {
        deviceIds: [selectedDeviceId],
        parameters: defaultParameters,
        triggerType: 'manual',
        // #4888 — omitted entirely on "Script default" so the server keeps
        // resolving `script.runAs` (which may be 'elevated', a value this
        // control cannot express). Sending 'system' there would be a
        // silent downgrade.
        ...(runAs ? { runAs } : {}),
        // The API takes a session only with the identity named beside it.
        ...(showSessionTarget && liveSessions.some((session) => session.sessionId === targetSessionId)
          ? { runAs: 'user', targetSessionId }
          : {}),
      }, { errorFallback: t('testRunner.errors.execute') });

      const target = data.targets.find(candidate => candidate.requestedDeviceId === selectedDeviceId);
      const executionId = target?.admission === 'admitted' ? target.executionId : undefined;
      if (!executionId) {
        setPhase('idle');
        setRunError(target && target.admission !== 'admitted' ? refusedTargetMessage(t, target) : t('testRunner.errors.notStarted'));
        return;
      }

      setExecutionDeviceId(selectedDeviceId);
      setExecution({ id: executionId, status: 'pending' });
      onExecutionChange?.(executionId);
      setPhase('polling');
      void pollExecution(executionId);
    } catch (err) {
      setPhase('idle');
      if (toastUnknownScriptOutcome(err, scriptId, t)) {
        setNotKnown((err as Error).message);
        return;
      }
      if (err instanceof ActionError && err.status === 401) return;
      // runAction already toasted; keep the inline strip in sync too.
      setRunError(err instanceof Error && !(err instanceof ActionError)
        ? t('testRunner.errors.execute')
        : null);
    }
  };

  const selectedDevice = pinnedDevice;
  const busy = phase !== 'idle';
  const running = execution && !TERMINAL_STATUSES.includes(execution.status);

  const statusChip = () => {
    if (!execution) return null;
    switch (execution.status) {
      case 'pending':
      case 'queued':
      case 'running':
      case 'cancelling':
        return (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-blue-500/40 bg-blue-500/20 px-2.5 py-1 text-xs font-medium text-blue-700">
            <Loader2 className="h-3 w-3 animate-spin" />
            {t(/* i18n-dynamic */ `testRunner.status.${execution.status}`)}
          </span>
        );
      case 'completed':
        return (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-success/30 bg-success/15 px-2.5 py-1 text-xs font-medium text-success">
            <CheckCircle className="h-3 w-3" />
            {t('testRunner.status.completed')}
          </span>
        );
      case 'failed':
        return (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-destructive/30 bg-destructive/15 px-2.5 py-1 text-xs font-medium text-destructive">
            <XCircle className="h-3 w-3" />
            {t('testRunner.status.failed')}
          </span>
        );
      case 'timeout':
        return (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-warning/30 bg-warning/15 px-2.5 py-1 text-xs font-medium text-warning">
            <AlertTriangle className="h-3 w-3" />
            {t('testRunner.status.timeout')}
          </span>
        );
      case 'cancelled':
        return (
          <span className="inline-flex items-center gap-1.5 rounded-full border bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground">
            <XCircle className="h-3 w-3" />
            {t('testRunner.status.cancelled')}
          </span>
        );
    }
  };

  return (
    <div className="rounded-md border" data-testid="script-test-runner">
      <div className="flex flex-wrap items-center gap-2 bg-muted/20 px-3 py-2">
        <span className="inline-flex items-center gap-1.5 text-sm font-medium">
          <Terminal className="h-4 w-4 text-muted-foreground" />
          {t('testRunner.title')}
        </span>
        <label htmlFor="test-device-select" className="sr-only">
          {t('testRunner.deviceSelectLabel')}
        </label>
        <select
          id="test-device-select"
          value={selectedDeviceId}
          onChange={event => handleDeviceSelect(event.target.value)}
          disabled={!scriptId || busy}
          data-testid="test-device-select"
          className="h-9 min-w-48 flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-60 sm:flex-none"
        >
          <option value="">
            {fleet.status === 'error'
              ? t('testRunner.devicesLoadFailed')
              : compatibleDevices.length === 0
                ? t('testRunner.noDevices')
                : t('testRunner.devicePlaceholder')}
          </option>
          {compatibleDevices.map(device => (
            <option key={device.id} value={device.id}>
              {device.hostname}
              {device.status !== 'online' ? ` (${t(/* i18n-dynamic */ `testRunner.deviceStatus.${device.status}`)})` : ''}
            </option>
          ))}
        </select>
        {/* #4888 — the Test Run used to launch with whatever the form's
            advanced-settings default happened to be, with nothing on screen
            saying which. "Script default" stays selected until the author
            deliberately overrides it, so the button's behaviour is unchanged
            for anyone who ignores this control. */}
        <RunContextSelect
          value={runAs}
          onChange={setRunAs}
          allowScriptDefault
          scriptDefault={scriptRunAs ?? null}
          disabled={!scriptId || busy}
          testId="test-run-context"
          sessionTarget={showSessionTarget ? {
            sessions: liveSessions,
            value: targetSessionId,
            onChange: setTargetSessionId,
            testId: 'test-run-session-target',
          } : undefined}
        />
        <button
          type="button"
          onClick={handleRun}
          disabled={!scriptId || !selectedDeviceId || busy || notKnown !== null || missingRequiredParams.length > 0}
          data-testid="test-run-button"
          className="inline-flex h-9 items-center gap-1.5 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
          {phase === 'saving'
            ? t('common:states.saving')
            : isDirty
              ? t('testRunner.saveAndRun')
              : t('testRunner.run')}
        </button>
        {statusChip()}
        {/* The context the run ACTUALLY used, straight off the execution row —
            not an echo of what this component sent. That distinction is the
            point: a run that inherited the script default reports the resolved
            value, so "why did this behave differently?" stops being a guess
            (#4882). */}
        {execution && (
          <RunContextChip
            runAs={execution.runAs ?? null}
            targetSessionId={execution.targetSessionId ?? null}
            withLabel
            testId="test-run-effective-context"
          />
        )}
        {execution && typeof execution.exitCode === 'number' && (
          <span className={cn(
            'inline-flex items-center rounded px-2 py-0.5 text-xs font-mono',
            execution.exitCode === 0 ? 'bg-success/15 text-success' : 'bg-destructive/15 text-destructive'
          )}>
            {t('testRunner.exitCode', { code: execution.exitCode })}
          </span>
        )}
        {/* #4886 — once this run has an execution id, link straight to it on
            the device's own Scripts tab (same hash convention as the
            post-run redirects elsewhere) rather than only the script-wide
            history list. */}
        {execution?.id && executionDeviceId && (
          <a
            href={deviceScriptsHref(executionDeviceId, execution.id)}
            data-testid="test-view-on-device"
            className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            {t('testRunner.viewOnDevice')}
            <ExternalLink className="h-3 w-3" />
          </a>
        )}
        {scriptId && (
          <a
            href={`/scripts/${scriptId}/executions`}
            className={cn(
              'inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground',
              !(execution?.id && executionDeviceId) && 'ml-auto'
            )}
          >
            {t('testRunner.viewHistory')}
            <ExternalLink className="h-3 w-3" />
          </a>
        )}
      </div>

      {!scriptId && (
        <p className="border-t px-3 py-2 text-xs text-muted-foreground">
          {t('testRunner.saveFirst')}
        </p>
      )}
      {scriptId && missingRequiredParams.length > 0 && (
        <p className="border-t px-3 py-2 text-xs text-warning">
          {t('testRunner.requiredParams', { params: missingRequiredParams.join(', ') })}
        </p>
      )}
      {/* sweep E5: this "will wait until it reconnects" notice must not
          survive the wait — once a completed/failed/timed-out/cancelled
          result is showing below, the device's now-stale online/offline
          status (it can, and often does, go back offline right after the
          run) is no longer relevant to what's on screen. */}
      {scriptId && selectedDevice && selectedDevice.status !== 'online' && !busy &&
        !(execution && TERMINAL_STATUSES.includes(execution.status)) && (
        <p className="flex items-center gap-1.5 border-t px-3 py-2 text-xs text-warning">
          <Clock className="h-3 w-3" />
          {t('testRunner.offlineWarning')}
        </p>
      )}
      {sessionsUnread && (
        <div className="border-t px-3 py-2">
          <ReadFailed message={t('testRunner.sessionsUnread')} onRetry={readSessions} testId="test-run-sessions-unread" />
        </div>
      )}
      {notKnown && (
        <p role="status" data-testid="test-run-not-known" className="border-t px-3 py-2 text-xs text-warning">{notKnown}</p>
      )}
      {runError && (
        <p className="flex flex-wrap items-center gap-2 border-t px-3 py-2 text-xs text-destructive">
          <span>{runError}</span>
          {retryExecutionId && !busy && (
            <button
              type="button"
              onClick={handleRetryPoll}
              data-testid="test-poll-retry"
              className="inline-flex items-center gap-1 rounded border border-destructive/40 px-2 py-0.5 font-medium transition hover:bg-destructive/10"
            >
              <RefreshCw className="h-3 w-3" />
              {t('common:actions.retry')}
            </button>
          )}
        </p>
      )}

      {execution && !running && TERMINAL_STATUSES.includes(execution.status) && (
        <div className="space-y-3 border-t p-3">
          <div className="flex items-center justify-between gap-2">
            {execution.errorMessage ? (
              <p className="text-sm text-destructive">{execution.errorMessage}</p>
            ) : <span />}
            {/* #4885 — an explicit action beside the result, rather than
                relying on the operator noticing the header's Run button is
                enabled again. */}
            <button
              type="button"
              onClick={handleRun}
              disabled={busy || !selectedDeviceId || missingRequiredParams.length > 0}
              data-testid="test-run-again"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
            >
              <RefreshCw className="h-3 w-3" />
              {t('testRunner.runAgain')}
            </button>
          </div>
          <CustomFieldWriteSummarySection result={execution.customFieldResult} />
          <OutputSection
            title={t('executionDetails.output.stdout')}
            content={execution.stdout ?? undefined}
            icon={Terminal}
            defaultOpen={true}
          />
          <OutputSection
            title={t('executionDetails.output.stderr')}
            content={execution.stderr ?? undefined}
            icon={AlertOctagon}
            defaultOpen={!!execution.stderr}
            variant="error"
          />
        </div>
      )}
    </div>
  );
}
