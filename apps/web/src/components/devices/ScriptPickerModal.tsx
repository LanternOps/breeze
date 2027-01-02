import { useState, useMemo, useEffect, useId, useRef, type MouseEvent as ReactMouseEvent } from 'react';
import { X, Search, Play, Loader2, ChevronLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Dialog, armGestureTailGuard, armTouchTailGuard } from '../shared/Dialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { fetchLiveSessions, scriptTargetSessions, type LiveSession } from '../../services/deviceActions';
import { usePermissions } from '../../lib/permissions';
import { hasSecretParameters, runtimeParameters, secretsBlockedForRun, type ScriptParameter } from '../scripts/ScriptFormSchema';
import ScriptParametersForm, { validateParameters } from '../scripts/ScriptParametersForm';
import { fetchWithAuth } from '@/stores/auth';
import { fetchAllScripts } from '@/lib/scriptsFetch';
import { ScopeBadge } from '../shared/ScopeBadge';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import { ScheduleButton } from '../scripts/schedule/ScheduleButton';
import { systemCheck, type ScheduleBlock, type ScheduleDevice, type SystemCheck } from '../scripts/schedule/scheduleRules';
import { RunContextChip, RunContextSelect, isRunContextValue, launchRunContextFor } from '../common/RunContext';

export type ScriptLanguage = 'powershell' | 'bash' | 'python' | 'cmd';
export type OSType = 'windows' | 'macos' | 'linux';
export type ScriptRunAsSelection = 'system' | 'user';

export type Script = {
  id: string;
  name: string;
  description?: string;
  language: ScriptLanguage;
  category: string;
  osTypes: OSType[];
  isSystem?: boolean;
  /**
   * Ownership (#9935): importing a catalog (system) script creates an org or
   * partner-wide copy with the same name, so the picker badges each row's
   * source. Absent when the caller's rows don't carry them — no badge then.
   */
  orgId?: string | null;
  partnerId?: string | null;
  parameters?: ScriptParameter[];
  /**
   * The script's SAVED run context (#4888). `GET /scripts` selects whole rows,
   * so this has always been on the wire — it is surfaced on the type now that
   * callers need to name the default they are inheriting ("Script default
   * (Elevated)") instead of silently replacing it.
   */
  runAs?: 'system' | 'user' | 'elevated';
};

type ScriptPickerModalProps = {
  isOpen: boolean;
  onClose: () => void;
  /** `false`: the choice was not taken and the caller has said why; the picker then stays open. */
  onSelect: (script: Script, runAs: ScriptRunAsSelection, parameters?: Record<string, unknown>, targetSessionId?: number) => unknown;
  deviceHostname?: string;
  /** How many devices the script runs on, named when there is no single `deviceHostname`. */
  deviceCount?: number;
  deviceOs?: OSType | OSType[];
  // Single-device context only: enables the RDS session-target dropdown for
  // runs as the logged-in user when the device reports on-demand helper lifecycle.
  deviceId?: string;
  helperLifecycleMode?: 'always-on' | 'on-demand' | null;
  /**
   * #4888 — lets a host that owns its OWN run-context control suppress this
   * modal's. The fleet Fix flow does exactly that: this select has no "script
   * default" option and resets to `'system'` on every open, so a host that
   * forwarded its value straight into a request would silently downgrade an
   * `elevated` script to `system` the moment the picker started being
   * honoured. FixPickerModal hides it and renders a `RunContextSelect` that
   * can express "leave the script's default alone".
   *
   * When hidden, `onSelect` still receives a `runAs` argument: the script's
   * saved context mapped by `launchRunContextFor` (#13076; it was a constant
   * `'system'` before). A host that hides the control owns the decision and
   * should ignore it, as FixPickerModal does.
   */
  showRunAsSelector?: boolean;
  /**
   * The organization whose scripts are offered (#14310): a list pinned to an
   * organization other than the switcher's (an organization record) runs
   * scripts on that organization's devices. Null: a list over every
   * organization, whatever the switcher names. Absent = the switcher's scope.
   */
  orgId?: string | null;
  /**
   * Adds **Schedule…** to each script and to the parameter step (#15666).
   * Absent = no such button. The host stores the choice and leaves the page;
   * until then the picker stays open with what was typed.
   */
  schedule?: {
    blockFor(script: Script): ScheduleBlock | null;
    /** The parameters have been checked. A chosen signed-in session belongs to a run now and is not handed over. */
    onSchedule(script: Script, runAs: ScriptRunAsSelection, parameters?: Record<string, unknown>): void;
    /**
     * For chosen devices: those whose system a script does not support are named before the schedule is made,
     * and the person can leave them out. Absent for a device group: the dialog then says it without a number.
     */
    chosen?: {
      devices: readonly ScheduleDevice[];
      /** As `onSchedule`, without the devices of these ids. */
      onScheduleWithout(leaveOut: string[], script: Script, runAs: ScriptRunAsSelection, parameters?: Record<string, unknown>): void;
    };
    busy: boolean;
    /** What the host does with the press, or why the last one did not leave the page. */
    message: string | null;
    note?: string;
  };
  /** Why nothing can run now: shown once, and the run controls are disabled. */
  runBlocked?: string;
};

/** How many devices are named whose system the script does not support. */
const NAMED_DEVICES = 5;

/** Reasons that do not depend on the script: one text for all buttons. */
const SHARED_BLOCKS: ReadonlySet<ScheduleBlock> = new Set<ScheduleBlock>(['no_permission', 'several_owners', 'partner_forbidden']);

/**
 * #3705: the parameter step puts Run Script where the pressed button was, or near
 * it, and valid defaults would run at once. So the second half of the double click
 * or double tap that opened the step is swallowed, as after an item of an
 * ActionMenu. A key reports 0 and arms nothing.
 */
function guardStepOpenedBy(event: ReactMouseEvent) {
  if (event.detail === 0) return;
  armGestureTailGuard();
  // Older browsers send a click without its pointer type.
  const by = (event.nativeEvent as PointerEvent).pointerType
    || (window.matchMedia?.('(pointer: coarse)')?.matches ? 'touch' : 'mouse');
  if (by !== 'mouse') armTouchTailGuard(event);
}

const languageConfig: Record<ScriptLanguage, { label: string; color: string; icon: string }> = {
  powershell: { label: 'PowerShell', color: 'bg-blue-500/20 text-blue-700', icon: 'PS' },
  bash: { label: 'Bash', color: 'bg-green-500/20 text-green-700', icon: '$' },
  python: { label: 'Python', color: 'bg-yellow-500/20 text-yellow-700', icon: 'Py' },
  cmd: { label: 'CMD', color: 'bg-gray-500/20 text-gray-700', icon: '>' }
};

export default function ScriptPickerModal({
  isOpen,
  onClose,
  onSelect,
  deviceHostname,
  deviceCount,
  deviceOs,
  deviceId,
  helperLifecycleMode,
  showRunAsSelector = true,
  orgId,
  schedule,
  runBlocked
}: ScriptPickerModalProps) {
  const { t } = useTranslation('devices');
  const { t: tScripts } = useTranslation('scripts');
  const runBlockedId = useId();
  const scheduleBlockId = useId();
  // `busy` and `message` of the host can be those of an earlier dialog, or be about
  // another script: they count only after a press for what is on screen.
  const [schedulePressed, setSchedulePressed] = useState(false);
  // A press that waits for an answer: the script does not support the system of some chosen devices.
  const [systemQuestion, setSystemQuestion] = useState<
    (SystemCheck & { script: Script; runAs: ScriptRunAsSelection; parameters?: Record<string, unknown> }) | null
  >(null);
  const systemTextId = useId();
  const systemNoticeId = useId();
  useEffect(() => {
    setSchedulePressed(false);
    setSystemQuestion(null);
  }, [isOpen]);
  const [scripts, setScripts] = useState<Script[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  // An answer of an older read never replaces a newer one.
  const readSeq = useRef(0);
  const [query, setQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  // #13076 — the run context starts from the script's SAVED value, mapped the
  // same way as the Scripts page Run dialog (`launchRunContextFor`). It used to
  // start at 'system' for every script, so a script saved and tested as a
  // logged-in-user script ran as SYSTEM/root from here unless the operator
  // spotted the select.
  //
  // The list step is chosen BEFORE any script, and a parameterless script runs
  // the moment its row is clicked, so this control cannot be prefilled from
  // one script: `null` ("Script default") means "each script's own saved
  // context". An explicit value here is the operator's override for whatever
  // they pick next.
  const [runAsChoice, setRunAsChoice] = useState<ScriptRunAsSelection | null>(null);
  // The parameter step's context, prefilled for the selected script and bound
  // to it: a hand-made change survives Back + re-selecting the same script, and
  // a different script starts again from its own saved value. Its session starts
  // from the one chosen in the list.
  const [scriptRunAs, setScriptRunAs] = useState<
    { scriptId: string; value: ScriptRunAsSelection; sessionId?: number } | null
  >(null);

  // RDS session targeting: only offered for a single on-demand device when
  // running as the logged-in user. All sessions (incl. disconnected) are
  // selectable for scripts — a process keeps running in a disconnected session.
  const [liveSessions, setLiveSessions] = useState<LiveSession[]>([]);
  // The session chosen in the list, for every script that runs as the user.
  const [targetSessionId, setTargetSessionId] = useState<number | undefined>();
  const sessionTargetEligible = showRunAsSelector && helperLifecycleMode === 'on-demand' && !!deviceId;
  // The session for a run in `runAs`: only a user run on an eligible device
  // carries one (the API refuses it for anything else), and only one that the
  // dropdown lists, so that what is sent is what is shown.
  const sessionFor = (runAs: ScriptRunAsSelection, sessionId: number | undefined) =>
    sessionTargetEligible && runAs === 'user' && liveSessions.some((session) => session.sessionId === sessionId)
      ? sessionId
      : undefined;

  // Parameter step state
  const [view, setView] = useState<'list' | 'params'>('list');
  const [selectedScript, setSelectedScript] = useState<Script | null>(null);
  const [paramValues, setParamValues] = useState<Record<string, unknown>>({});
  /** What the step was filled with. */
  const [paramDefaults, setParamDefaults] = useState<Record<string, unknown>>({});
  const [paramError, setParamError] = useState<string | undefined>();

  // Whichever control is on screen decides whether a session can be chosen.
  // "Script default" is a user run for the scripts saved that way.
  const visibleRunAs = view === 'params' ? scriptRunAs?.value ?? null : runAsChoice;
  const showSessionTarget = isOpen && sessionTargetEligible
    && (visibleRunAs === 'user'
      || (visibleRunAs === null && scripts.some((script) => launchRunContextFor(script.runAs) === 'user')));

  useEffect(() => {
    if (isOpen) {
      setRunAsChoice(null);
      setScriptRunAs(null);
      setView('list');
      setSelectedScript(null);
      setParamValues({});
      setParamError(undefined);
      fetchScripts();
    }
  }, [isOpen]);

  // Reset the session target whenever the modal opens or closes.
  useEffect(() => {
    setTargetSessionId(undefined);
    setLiveSessions([]);
  }, [isOpen]);

  // Fetch live sessions only once the dropdown is actually shown, and only for
  // a caller the API lets list them (devices.execute or remote.access). Without
  // either, the dropdown offers "any active session" alone.
  const { can } = usePermissions();
  const canListLiveSessions = can('devices', 'execute') || can('remote', 'access');
  useEffect(() => {
    if (!showSessionTarget || !deviceId || !canListLiveSessions) return;
    fetchLiveSessions(deviceId)
      .then((sessions) => setLiveSessions(scriptTargetSessions(sessions)))
      .catch(() => setLiveSessions([]));
  }, [showSessionTarget, deviceId, canListLiveSessions]);

  async function fetchScripts() {
    const seq = ++readSeq.current;
    try {
      setLoading(true);
      setError(null);

      // #3301 — walk every page; a bare request returned only the first 50, so
      // a script past that could not be picked to run on a device.
      const { data: scriptList } = await fetchAllScripts({
        includeSystem: true,
        ...(orgId ? { orgId } : {}),
        ...(orgId === null
          ? { fetcher: (url, init) => fetchWithAuth(url, { ...init, skipOrgIdInjection: true }) }
          : {}),
      });
      if (seq !== readSeq.current) return;

      // Transform scripts
      const transformedScripts: Script[] = scriptList
        .map((s: Record<string, unknown>) => ({
          id: s.id as string,
          name: (s.name ?? t('scriptPickerModal.unnamedScript')) as string,
          description: s.description as string | undefined,
          language: (s.language ?? 'bash') as ScriptLanguage,
          category: (s.category ?? t('scriptPickerModal.generalCategory')) as string,
          osTypes: (s.osTypes ?? s.os_types ?? ['macos', 'linux']) as OSType[],
          isSystem: s.isSystem as boolean | undefined,
          orgId: s.orgId as string | null | undefined,
          partnerId: s.partnerId as string | null | undefined,
          parameters: Array.isArray(s.parameters) ? (s.parameters as ScriptParameter[]) : undefined,
          // #13076 — the saved context was dropped here, so nothing downstream
          // could start from it.
          runAs: isRunContextValue(s.runAs) ? s.runAs : undefined
        }));

      setScripts(transformedScripts);
      setLoading(false);
    } catch (err) {
      if (seq !== readSeq.current) return;
      // fetchAllScripts throws the failed Response, not an Error: its status says what failed.
      const failure = loadErrorFromThrown(err instanceof Response ? { status: err.status } : err);
      // Null: the session ended and the auth redirect takes over.
      if (!failure) return;
      setError(failure);
      setLoading(false);
    }
  }

  const categories = useMemo(() => {
    const cats = new Set(scripts.map(s => s.category));
    return Array.from(cats).sort();
  }, [scripts]);

  const filteredScripts = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    let osFilter: OSType[] | null = null;
    if (deviceOs) {
      osFilter = Array.isArray(deviceOs) ? deviceOs : [deviceOs];
    }

    return scripts.filter(script => {
      const matchesQuery = normalizedQuery.length === 0
        ? true
        : script.name.toLowerCase().includes(normalizedQuery) ||
          (script.description?.toLowerCase().includes(normalizedQuery) ?? false);
      const matchesCategory = categoryFilter === 'all' ? true : script.category === categoryFilter;
      const matchesOs = !osFilter || osFilter.some(os => script.osTypes.includes(os));

      return matchesQuery && matchesCategory && matchesOs;
    });
  }, [scripts, query, categoryFilter, deviceOs]);

  // Nothing else starts while the host works on a press of Schedule….
  const scheduling = schedulePressed && (schedule?.busy ?? false);
  const runDisabled = Boolean(runBlocked) || scheduling;
  const { requestClose, discardDialog, release } = useDiscardGuard({
    // Not while the host works on Schedule…: it goes to the flow, which takes the values along.
    // It only reads until then, and Cancel takes the press back.
    dirty: isOpen && view === 'params' && !scheduling
      && Object.keys(paramValues).some((name) => paramValues[name] !== paramDefaults[name]),
    onClose,
    // The pages of the devices draw it beside their tabs and lists, where it stays. Elsewhere it goes with its row.
    closesOnHash: () => !/^\/devices(?:\/|$)/.test(window.location.pathname),
  });

  const systemsFor = (script: Script) =>
    systemCheck(script.osTypes, schedule?.chosen?.devices, Array.isArray(deviceOs) ? deviceOs : undefined);

  const handOver = (script: Script, runAs: ScriptRunAsSelection, parameters?: Record<string, unknown>, leaveOut?: string[]) => {
    setSystemQuestion(null);
    setSchedulePressed(true);
    release();
    if (leaveOut) schedule?.chosen?.onScheduleWithout(leaveOut, script, runAs, parameters);
    else schedule?.onSchedule(script, runAs, parameters);
  };

  /** Hands over, or asks first what becomes of the devices that cannot run the script. */
  const requestSchedule = (event: ReactMouseEvent, script: Script, runAs: ScriptRunAsSelection, parameters?: Record<string, unknown>) => {
    const check = systemsFor(script);
    if (check.unsupported.length === 0) {
      handOver(script, runAs, parameters);
      return;
    }
    guardStepOpenedBy(event);
    setSystemQuestion({ ...check, script, runAs, parameters });
  };

  const handleSelect = (script: Script, event: ReactMouseEvent, action: 'run' | 'schedule' = 'run') => {
    setSchedulePressed(false);
    const runAs = runAsChoice ?? launchRunContextFor(script.runAs);

    // The parameter STEP is gated on the whole definition list: a fully-bound
    // script asks for nothing but still injects values per device, so the
    // operator sees the contract (and a Run button) rather than a run that
    // fires the instant they click the row. Only a script with no parameters
    // at all runs straight through.
    if (!script.parameters || script.parameters.length === 0) {
      if (action === 'schedule') {
        requestSchedule(event, script, runAs);
        return;
      }
      if (onSelect(script, runAs, undefined, sessionFor(runAs, targetSessionId)) === false) return;
      onClose();
      return;
    }

    // Seeding stays runtime-only (#3409 PR3). A bound parameter is resolved per
    // target device by the server, so it must never enter `paramValues` — a
    // supplied value would be ignored and reported back in `ignoredParameters`.
    const defaults: Record<string, unknown> = {};
    for (const param of runtimeParameters(script.parameters)) {
      if (param.defaultValue !== undefined) {
        if (param.type === 'number') {
          defaults[param.name] = Number(param.defaultValue) || 0;
        } else if (param.type === 'boolean') {
          defaults[param.name] = param.defaultValue === 'true';
        } else {
          defaults[param.name] = param.defaultValue;
        }
      } else {
        defaults[param.name] = param.type === 'boolean' ? false : param.type === 'number' ? 0 : '';
      }
    }
    setParamValues(defaults);
    setParamDefaults(defaults);
    if (scriptRunAs?.scriptId !== script.id) {
      setScriptRunAs({ scriptId: script.id, value: runAs, sessionId: sessionFor(runAs, targetSessionId) });
    }
    setSelectedScript(script);
    setParamError(undefined);
    guardStepOpenedBy(event);
    setView('params');
  };

  // Secrets ride an environment variable in the sealed command envelope, which
  // neither the user-context helper IPC nor a session-targeted run can carry —
  // the server refuses both (#3409 PR4c-2). The run context is chosen on the
  // list step and the script on the parameter step, so this is the first point
  // where both halves are known. Advisory only: the server gate is
  // authoritative and the operator may still submit.
  const paramRunAs: ScriptRunAsSelection = scriptRunAs?.value ?? 'system';
  const paramSessionId = sessionFor(paramRunAs, scriptRunAs?.sessionId);
  const secretsBlocked = hasSecretParameters(selectedScript?.parameters)
    && secretsBlockedForRun({ runAs: paramRunAs, targetSessionId: paramSessionId });

  const sessionTargetFor = (value: number | undefined, choose: (sessionId: number | undefined) => void) => ({
    sessions: liveSessions,
    value: value ?? null,
    onChange: (next: number | null) => choose(next ?? undefined),
    testId: 'script-session-target',
  });

  const handleBack = () => {
    setSchedulePressed(false);
    setSelectedScript(null);
    setParamValues({});
    setParamError(undefined);
    setView('list');
  };

  const handleRunScript = () => {
    if (!selectedScript?.parameters) return;
    const error = validateParameters(selectedScript.parameters, paramValues, tScripts);
    if (error) {
      setParamError(error);
      return;
    }
    if (onSelect(selectedScript, paramRunAs, paramValues, paramSessionId) === false) return;
    onClose();
  };

  const handleSchedule = (event: ReactMouseEvent) => {
    if (!selectedScript?.parameters) return;
    const error = validateParameters(selectedScript.parameters, paramValues, tScripts);
    setParamError(error ?? undefined);
    setSchedulePressed(false);
    if (!error) requestSchedule(event, selectedScript, paramRunAs, paramValues);
  };

  // The texts of both steps that belong to no single row: why nothing runs, why
  // nothing can be scheduled, and what became of the last press.
  const firstBlock = (scripts[0] && schedule?.blockFor(scripts[0])) ?? null;
  const sharedBlock = firstBlock && SHARED_BLOCKS.has(firstBlock) ? firstBlock : null;
  const stepBlock = !schedule
    ? null
    : view === 'params'
      ? selectedScript && schedule.blockFor(selectedScript)
      : sharedBlock;
  // Said only where no device can be named; otherwise the press asks.
  const systemNotice = Boolean(schedule) && !stepBlock && (view === 'params'
    ? selectedScript !== null && systemsFor(selectedScript).unnamed
    : filteredScripts.some((script) => systemsFor(script).unnamed));
  const pressAnswer = schedulePressed ? schedule?.message : null;
  const notices = (schedule || runBlocked) && (
    <div className="px-6 text-sm text-muted-foreground [&:has(p)]:space-y-1 [&:has(p)]:border-b [&:has(p)]:py-3" data-testid="script-picker-notices">
      {runBlocked && <p id={runBlockedId} className="text-foreground">{runBlocked}</p>}
      {schedule?.note && <p>{schedule.note}</p>}
      <div id={scheduleBlockId}>
        {stepBlock && <p>{t(/* i18n-dynamic */ `scriptSchedule:block.${stepBlock}`)}</p>}
      </div>
      {systemNotice && <p id={systemNoticeId}>{t('scriptSchedule:osMismatch.notice')}</p>}
      {/* Always there, so that a text is read out when it appears. */}
      <div role="status">{pressAnswer && <p className="text-foreground">{pressAnswer}</p>}</div>
    </div>
  );

  const closeSystemQuestion = () => setSystemQuestion(null);
  const answerSystemQuestion = (leaveOut?: string[]) => {
    if (systemQuestion) handOver(systemQuestion.script, systemQuestion.runAs, systemQuestion.parameters, leaveOut);
  };
  const systemDialog = systemQuestion && (
    <Dialog open onClose={closeSystemQuestion} title={t('scriptSchedule:osMismatch.title')} describedBy={systemTextId} maxWidth="md" className="max-h-[80vh] overflow-y-auto p-6">
      <div data-testid="script-schedule-systems" className="min-w-0 break-words">
        <h3 className="text-base font-semibold text-foreground">{t('scriptSchedule:osMismatch.title')}</h3>
        <div id={systemTextId} className="mt-1 space-y-2 text-sm text-muted-foreground">
          <p>{t('scriptSchedule:osMismatch.question', { count: systemQuestion.unsupported.length, script: systemQuestion.script.name })}</p>
          <ul className="list-disc pl-5 text-foreground">
            {systemQuestion.unsupported.slice(0, NAMED_DEVICES).map((device) => <li key={device.id}>{device.name}</li>)}
            {systemQuestion.unsupported.length > NAMED_DEVICES && (
              <li>{t('scriptSchedule:osMismatch.more', { count: systemQuestion.unsupported.length - NAMED_DEVICES })}</li>
            )}
          </ul>
          {systemQuestion.unknown > 0 && <p>{t('scriptSchedule:osMismatch.unknown', { count: systemQuestion.unknown })}</p>}
          <p>{t('scriptSchedule:osMismatch.result')}</p>
        </div>
      </div>
      <div className="mt-6 flex flex-wrap justify-end gap-3">
        <button
          type="button"
          onClick={closeSystemQuestion}
          className="rounded-md border px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted"
        >
          {t('common:actions.cancel')}
        </button>
        <button
          type="button"
          data-testid="script-schedule-systems-keep"
          onClick={() => answerSystemQuestion()}
          className="rounded-md border px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted"
        >
          {t('scriptSchedule:osMismatch.keep')}
        </button>
        <button
          type="button"
          data-testid="script-schedule-systems-leave-out"
          onClick={() => answerSystemQuestion(systemQuestion.unsupported.map(({ id }) => id))}
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
        >
          {t('scriptSchedule:osMismatch.leaveOut')}
        </button>
      </div>
    </Dialog>
  );

  return (
    <>
    <Dialog open={isOpen} onClose={requestClose} title={t('scriptPickerModal.title')} maxWidth="2xl" className="max-h-[80vh] overflow-hidden flex flex-col">
      {view === 'list' ? (
        <>
          {/* Header */}
          <div className="flex items-center justify-between border-b px-6 py-4">
            <div>
              <h2 className="text-lg font-semibold">{t('scriptPickerModal.title')}</h2>
              {(deviceHostname || deviceCount) && (
                <p className="text-sm text-muted-foreground">
                  {deviceHostname
                    ? t('scriptPickerModal.runOnDevice', { hostname: deviceHostname })
                    : t('scriptPickerModal.runOnDevices', { count: deviceCount })}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={requestClose}
              className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
            >
              <X className="h-5 w-5" />
            </button>
          </div>

          {/* Filters */}
          <div className="border-b px-6 py-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="relative flex-1">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="search"
                  placeholder={t('scriptPickerModal.searchPlaceholder')}
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  className="h-9 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                />
              </div>
              {categories.length > 0 && (
                <select
                  value={categoryFilter}
                  onChange={e => setCategoryFilter(e.target.value)}
                  className="h-9 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                >
                  <option value="all">{t('scriptPickerModal.allCategories')}</option>
                  {categories.map(cat => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              )}
            </div>
            {/* In a row of its own: its hints are wide and would take the width of the search field. */}
            {showRunAsSelector && (
              <RunContextSelect
                id="script-picker-run-as"
                className="mt-2"
                showLabel
                value={runAsChoice}
                onChange={(next) => {
                  setRunAsChoice(next);
                  // A new list-level decision supersedes one made for a
                  // script, session included.
                  setScriptRunAs(null);
                  setTargetSessionId(undefined);
                }}
                allowScriptDefault
                disabled={scheduling}
                testId="script-run-as"
                // "Script default" names no identity, so it asks for a session
                // only when there is one to choose.
                sessionTarget={showSessionTarget && (runAsChoice === 'user' || liveSessions.length > 0)
                  ? sessionTargetFor(targetSessionId, (sessionId) => {
                      setTargetSessionId(sessionId);
                      // Like the identity: a new list-level choice supersedes a script's own.
                      setScriptRunAs(null);
                    })
                  : undefined}
              />
            )}
          </div>

          {notices}

          {/* Content */}
          <div className="flex-1 overflow-y-auto p-4">
            <StateRegion label={t('scriptPickerModal.title')}>
            {loading ? (
              <div className="flex items-center justify-center py-12" data-state-loading="">
                <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
              </div>
            ) : error ? (
              <LoadErrorState
                error={error}
                onRetry={() => void fetchScripts()}
                title={t('scriptPickerModal.errors.load')}
                size="sm"
                testId="script-picker-error"
              />
            ) : filteredScripts.length === 0 ? (
              <div className="py-12 text-center text-sm text-muted-foreground">
                {scripts.length === 0 ? t('scriptPickerModal.empty') : t('scriptPickerModal.emptySearch')}
              </div>
            ) : (
              <div className="space-y-2">
                {filteredScripts.map(script => {
                  // Two separate facts, so two separate badges: how many values
                  // the operator will be asked for, and how many the server
                  // injects. Collapsing them into one total would over-report
                  // the work ("2 param(s)" for one question) and hiding the
                  // bound ones would under-report what actually reaches the
                  // device — a fully-bound script would look parameterless.
                  const runtimeCount = runtimeParameters(script.parameters).length;
                  const boundCount = (script.parameters?.length ?? 0) - runtimeCount;
                  const row = (
                    <button
                      key={script.id}
                      type="button"
                      data-testid={`script-picker-row-${script.id}`}
                      onClick={(event) => handleSelect(script, event)}
                      disabled={runDisabled}
                      aria-describedby={runBlocked ? runBlockedId : undefined}
                      className={cn(
                        'flex w-full items-start gap-3 rounded-lg p-4 text-left transition hover:bg-muted/50 disabled:cursor-not-allowed disabled:opacity-60',
                        // Beside Schedule… the frame is around both buttons.
                        schedule ? 'min-w-0 flex-1' : 'border'
                      )}
                    >
                      <div className={cn(
                        'flex h-8 w-8 shrink-0 items-center justify-center rounded text-xs font-bold',
                        languageConfig[script.language].color
                      )}>
                        {languageConfig[script.language].icon}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <p className="font-medium">{script.name}</p>
                          {(script.isSystem !== undefined || script.orgId !== undefined || script.partnerId !== undefined) && (
                            <ScopeBadge
                              testId={`script-source-badge-${script.id}`}
                              orgId={script.orgId ?? null}
                              partnerId={script.partnerId ?? null}
                              isSystem={script.isSystem ?? false}
                            />
                          )}
                        </div>
                        {script.description && (
                          <p className="mt-0.5 text-sm text-muted-foreground line-clamp-2">
                            {script.description}
                          </p>
                        )}
                        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5">
                            {script.category}
                          </span>
                          <span>
                            {script.osTypes.join(', ')}
                          </span>
                          {runtimeCount > 0 && (
                            <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5">
                              {t('scriptPickerModal.paramCount', { count: runtimeCount })}
                            </span>
                          )}
                          {/* #13076 — a parameterless script runs on click, so
                              its saved context has to be readable before then.
                              Only the non-default one is badged. */}
                          {launchRunContextFor(script.runAs) === 'user' && (
                            <RunContextChip
                              runAs="user"
                              testId={`script-run-context-${script.id}`}
                              className="px-2 py-0.5"
                            />
                          )}
                          {boundCount > 0 && (
                            <span
                              data-testid={`script-bound-param-count-${script.id}`}
                              className="inline-flex items-center rounded-full bg-muted px-2 py-0.5"
                            >
                              {t('scriptPickerModal.boundParamCount', { count: boundCount })}
                            </span>
                          )}
                        </div>
                      </div>
                      <Play className="h-4 w-4 shrink-0 text-muted-foreground" />
                    </button>
                  );
                  if (!schedule) return row;
                  const block = schedule.blockFor(script);
                  return (
                    <div key={script.id} className="flex flex-col rounded-lg border sm:flex-row sm:items-center">
                      {row}
                      <div className="px-4 pb-4 sm:py-4 sm:pl-0">
                        <ScheduleButton
                          testId={`script-picker-schedule-${script.id}`}
                          scriptName={script.name}
                          block={block}
                          busy={scheduling}
                          describedBy={block === null && systemsFor(script).unnamed
                            ? systemNoticeId
                            : block === null || block === stepBlock ? scheduleBlockId : undefined}
                          onPress={(event) => handleSelect(script, event, 'schedule')}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            </StateRegion>
          </div>

          {/* Footer */}
          <div className="flex items-center justify-between border-t px-6 py-4">
            <p className="text-sm text-muted-foreground">
              {!error && t('scriptPickerModal.availableCount', { count: filteredScripts.length })}
            </p>
            <button
              type="button"
              onClick={requestClose}
              className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
            >
              {t('common:actions.cancel')}
            </button>
          </div>
        </>
      ) : (
        <>
          {/* Parameter step header */}
          <div className="flex items-center justify-between border-b px-6 py-4">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={handleBack}
                disabled={scheduling}
                className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
                aria-label={t('scriptPickerModal.backToList')}
              >
                <ChevronLeft className="h-5 w-5" />
              </button>
              <div>
                <h2 className="text-lg font-semibold">{t('scriptPickerModal.configureParameters')}</h2>
                {selectedScript && (
                  <p className="text-sm text-muted-foreground">{selectedScript.name}</p>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={requestClose}
              className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
            >
              <X className="h-5 w-5" />
            </button>
          </div>

          {notices}

          {/* Parameter step content */}
          <div className="flex-1 overflow-y-auto p-6 space-y-4">
            {paramError && (
              <div className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
                {paramError}
              </div>
            )}
            {secretsBlocked && (
              <p
                data-testid="script-picker-secrets-require-system"
                className="rounded-md border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-600 dark:text-amber-500"
              >
                {t('scripts:secretParameters.requiresSystemContext')}
              </p>
            )}
            {/* What is typed while the host works on a press would not go along with it. */}
            <fieldset disabled={scheduling} className="min-w-0 space-y-4 disabled:opacity-60">
              {showRunAsSelector && scriptRunAs && (
                <RunContextSelect
                  id="script-picker-param-run-as"
                  showLabel
                  value={scriptRunAs.value}
                  onChange={(next) => {
                    if (next) setScriptRunAs({ scriptId: scriptRunAs.scriptId, value: next });
                  }}
                  testId="script-param-run-as"
                  sessionTarget={showSessionTarget
                    ? sessionTargetFor(scriptRunAs.sessionId, (sessionId) =>
                        setScriptRunAs((current) => current && { ...current, sessionId }))
                    : undefined}
                />
              )}
              {selectedScript?.parameters && (
                <ScriptParametersForm
                  parameters={selectedScript.parameters}
                  values={paramValues}
                  onChange={(name, value) => setParamValues(prev => ({ ...prev, [name]: value }))}
                />
              )}
            </fieldset>
          </div>

          {/* Parameter step footer */}
          <div className="flex flex-wrap items-center justify-end gap-3 border-t px-6 py-4">
            <button
              type="button"
              onClick={requestClose}
              className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
            >
              {t('common:actions.cancel')}
            </button>
            {schedule && selectedScript && (
              <ScheduleButton
                testId="script-picker-schedule"
                block={stepBlock}
                busy={scheduling}
                describedBy={systemNotice ? systemNoticeId : scheduleBlockId}
                onPress={handleSchedule}
              />
            )}
            <button
              type="button"
              onClick={handleRunScript}
              disabled={runDisabled}
              aria-describedby={runBlocked ? runBlockedId : undefined}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <Play className="h-4 w-4" />
              {t('scriptPickerModal.runScript')}
            </button>
          </div>
        </>
      )}
      {systemDialog}
    </Dialog>
    {discardDialog}
    </>
  );
}
