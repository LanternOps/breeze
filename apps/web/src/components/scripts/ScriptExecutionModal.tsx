import { useState, useMemo, useEffect, useId, useRef, useCallback, type MouseEvent as ReactMouseEvent } from 'react';
import { admissionReasonMessage } from './admissionReason';
import { useTranslation } from 'react-i18next';
import { X, Play, Loader2, Clock, AlertCircle, Filter } from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatNumber } from '@/lib/i18n/format';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { replaceUrl } from '@/lib/replaceUrl';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import { showToast } from '../shared/Toast';
import { Dialog, armGestureTailGuard, armTouchTailGuard } from '../shared/Dialog';
import ProgressBar from '../shared/ProgressBar';
import ReadFailed from '../shared/ReadFailed';
import type { Script } from './ScriptList';
import { hasSecretParameters, runtimeParameters, secretsBlockedForRun, type ScriptParameter } from './ScriptFormSchema';
import type { DeviceOption, FilterConditionGroup } from '@breeze/shared';
import { FilterBuilder, DEFAULT_FILTER_FIELDS } from '../filters/FilterBuilder';
import { firstIncompleteRuleEntry } from '@/lib/filterConditionCompleteness';
import { useFilteredDeviceOptions } from '../../hooks/useFilteredDeviceOptions';
import ScriptParametersForm, { validateParameters as validateParamsHelper } from './ScriptParametersForm';
import { useRequestOrgId } from '../../hooks/useRequestOrgId';
import { useDeviceOptions, type UseDeviceOptionsResult } from '../../hooks/useDeviceOptions';
import { DeviceOptionPicker } from '../filters/DeviceOptionPicker';
import { countDeviceOrgs, deviceOrgName, useDeviceOrgNamer } from '../filters/deviceOrganization';
import { ChosenGroups } from './ChosenGroups';
import GroupTargetPicker, { type GroupSelectionSummary } from './GroupTargetPicker';
import { ScheduleButton } from './schedule/ScheduleButton';
import { useScheduleScript, type ScheduleTarget } from './schedule/useScheduleScript';
import { launchRunContextFor, RunContextPermissionHint, useMayChooseRunContext } from '../common/RunContext';
import {
  MAX_SCRIPT_RUN_TARGETS,
  describeScriptExecuteError,
  goneGroupIds,
  type ScriptExecuteResult,
  type ScriptRunTarget,
} from '../../lib/scriptExecute';
import { ActionError } from '../../lib/runAction';
import { isUnknownOutcome } from '../../lib/unknownOutcome';
import { toastUnknownScriptOutcome } from '../devices/scriptOutcomeToast';

export type Device = {
  id: string;
  hostname: string;
  os: 'windows' | 'macos' | 'linux';
  status: 'online' | 'offline' | 'maintenance';
  siteId: string;
  siteName: string;
};

export type Site = {
  id: string;
  name: string;
  orgId?: string;
};

type ScriptExecutionModalProps = {
  script: Script & { parameters?: ScriptParameter[]; content?: string };
  devices?: Device[];
  sites?: Site[];
  /** Set when the sites could not be read: without them there is no choice of sites. */
  onRetrySites?: () => Promise<void>;
  /** Set when the person may not read the sites. */
  sitesForbidden?: boolean;
  /** Whether something was chosen or typed here, or a run was started: closing would lose it. */
  onTouchedChange?: (touched: boolean) => void;
  isOpen: boolean;
  onClose: () => void;
  onExecute: (
    scriptId: string,
    // Explicit device ids, or `{ type: 'groups', groupIds }` for a saved-group
    // run (#8599). The caller owns the POST.
    target: ScriptRunTarget,
    parameters: Record<string, string | number | boolean>,
    runAs: 'system' | 'user'
  ) => Promise<ScriptExecuteResult>;
  // #4885 "Run again" — pre-fill the picker/form from a past execution instead
  // of opening blank. Both are read once at mount (the modal is remounted
  // fresh on every open by every caller today), so a parent re-render with a
  // new object identity does not fight the operator's in-progress edits.
  initialDeviceIds?: string[];
  initialParameters?: Record<string, string | number | boolean>;
  // #7479 — pin the fetched device picker to this org instead of the top-bar
  // org switcher's (callers opened from a device page pass the device's org).
  orgId?: string;
};

/** How long a question that opens after a read takes no press: one made out of impatience must not answer it. */
const QUESTION_HOLD_MS = 500;
/** How long a press waits for the groups. Then it goes on with what is known, and the question says so. */
const GROUP_READ_LIMIT_MS = 10_000;

type ExecutionState = 'idle' | 'submitting' | 'admitted' | 'partially_admitted' | 'rejected' | 'transport_error';

/**
 * True when the server said why it did not start the run. "Internal Server
 * Error" is what the API answers for any failure, also one after the runs were
 * stored, and a 503 can come from there too: neither says that nothing runs.
 */
function isClearRefusal({ status, code, body }: ActionError): boolean {
  if (status === 408 || isUnknownOutcome(status, code, body)) return false;
  if (status < 500) return true;
  const reason = (body as { error?: unknown } | null)?.error;
  return status === 500 && typeof reason === 'string' && reason !== 'Internal Server Error';
}

/**
 * #3705: an answer to **Schedule…** moves the buttons of a small dialog, and the
 * run button can come to lie where the press was. So the second half of a double
 * click or double tap is swallowed. A key reports 0 and arms nothing.
 */
function guardAfterPress(event: ReactMouseEvent) {
  if (event.detail === 0) return;
  armGestureTailGuard();
  // Older browsers send a click without its pointer type.
  const by = (event.nativeEvent as PointerEvent).pointerType
    || (window.matchMedia?.('(pointer: coarse)')?.matches ? 'touch' : 'mouse');
  if (by !== 'mouse') armTouchTailGuard(event);
}

/** The link of this dialog in the address of the Scripts list. Elsewhere `run` names a run, not a script. */
const linksToDialog = (scriptId: string) => parseHashGrammar(window.location.hash, []).params.run?.join() === scriptId;

/** Whether the address names a dialog of the Scripts list, this one or another. */
const linksToAnyDialog = () => {
  const { params } = parseHashGrammar(window.location.hash, []);
  return Boolean(params.run?.[0] || params.open?.[0]);
};

function setDialogLink(scriptId: string | null) {
  const hash = writeHashKeys(window.location.hash, { run: scriptId === null ? null : [scriptId] }, []);
  replaceUrl(window.location.pathname + window.location.search + hash);
}

export default function ScriptExecutionModal({
  script,
  devices,
  sites = [],
  onRetrySites,
  sitesForbidden,
  onTouchedChange,
  isOpen,
  onClose,
  onExecute,
  initialDeviceIds,
  initialParameters,
  orgId: callerOrgId
}: ScriptExecutionModalProps) {
  const { t } = useTranslation('scripts');
  // #9934 — an org-owned script can only run on devices in its own org (the
  // server denies anything else with `script_org_mismatch`), so the pickers
  // are pinned to the script's org and never offer another org's devices or
  // groups. A partner-wide or system script (orgId null) falls back to the
  // caller's pin (#7479) or the top-bar org scope.
  const orgId = script.orgId ?? callerOrgId;
  const [query, setQuery] = useState('');
  const [siteFilter, setSiteFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('online');
  const [selectedDeviceIds, setSelectedDeviceIds] = useState<Set<string>>(
    () => new Set(initialDeviceIds ?? [])
  );
  const [parameters, setParameters] = useState<Record<string, string | number | boolean>>({});
  const [parametersEdited, setParametersEdited] = useState(false);
  const [runAs, setRunAs] = useState<'system' | 'user'>('system');
  const mayChooseRunAs = useMayChooseRunContext();
  const [executionState, setExecutionState] = useState<ExecutionState>('idle');
  const [admissionResult, setAdmissionResult] = useState<ScriptExecuteResult | null>(null);
  // #8599 — what the operator is targeting. Component state, not the URL hash:
  // this modal opens over pages (e.g. the device Scripts tab) that already own
  // the hash for their own tab/selection.
  const [targetMode, setTargetMode] = useState<'devices' | 'groups'>('devices');
  const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>([]);
  const [groupSummary, setGroupSummary] = useState<GroupSelectionSummary | null>(null);
  /** Names stay known while the picker reads its list again: the question must not call a chosen group unknown. */
  const seenGroups = useRef(new Map<string, GroupSelectionSummary['groups'][number]>());
  const handleGroupSummary = useCallback((summary: GroupSelectionSummary) => {
    for (const group of summary.groups) seenGroups.current.set(group.id, group);
    setGroupSummary(summary);
  }, []);
  const groupMode = targetMode === 'groups';
  const [errorMessage, setErrorMessage] = useState<string>();
  /** Presses on Execute: the same reason twice is a new text, which is read again. */
  const [presses, setPresses] = useState(0);
  const [showConfirm, setShowConfirm] = useState(false);
  /** Counts the questions that opened after a read: each takes no press at first. */
  const [held, setHeld] = useState(0);
  const [released, setReleased] = useState(0);
  const holding = showConfirm && held !== released;
  useEffect(() => {
    if (held === released) return;
    const timer = setTimeout(() => setReleased(held), QUESTION_HOLD_MS);
    return () => clearTimeout(timer);
  }, [held, released]);
  const [showAdvancedFilter, setShowAdvancedFilter] = useState(false);
  const [advancedFilter, setAdvancedFilter] = useState<FilterConditionGroup>({
    operator: 'AND',
    conditions: [{ field: 'hostname', operator: 'contains', value: '' }]
  });

  const questionId = useId();
  const footerNotesId = useId();
  const offReasonId = useId();
  const filterReasonId = useId();
  const runAsLabelId = useId();
  const saidRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  // They stand at the end of a part that scrolls. The focus stays on the button, so they are brought into view.
  useEffect(() => {
    if ((showConfirm || admissionResult) && saidRef.current) scrollWithinNearest(saidRef.current);
  }, [showConfirm, admissionResult]);
  useEffect(() => {
    if (errorMessage && errorRef.current) scrollWithinNearest(errorRef.current);
  }, [errorMessage, presses]);

  const touched = executionState !== 'idle' || parametersEdited || query !== '' || showAdvancedFilter
    || selectedGroupIds.length > 0 || runAs !== launchRunContextFor(script.runAs)
    || selectedDeviceIds.size !== (initialDeviceIds?.length ?? 0) || (initialDeviceIds ?? []).some((id) => !selectedDeviceIds.has(id));
  useEffect(() => {
    onTouchedChange?.(touched);
    return () => onTouchedChange?.(false);
  }, [touched, onTouchedChange]);

  // The chosen groups, what was read of them and an open question belong to one
  // organization. It can change while the dialog is open: the header's is chosen
  // after loading, or switched. A run that was sent keeps its form until the
  // dialog can start one again.
  const requestOrgId = useRequestOrgId(orgId);
  const [formOrgId, setFormOrgId] = useState(requestOrgId);
  if (formOrgId !== requestOrgId && executionState === 'idle') {
    setFormOrgId(requestOrgId);
    setSelectedGroupIds([]);
    setGroupSummary(null);
    setShowConfirm(false);
  }

  // An unfinished condition is never sent: the dialog says so, and offers no
  // device until the filter is complete or closed.
  const filterIncomplete = showAdvancedFilter
    && firstIncompleteRuleEntry(advancedFilter, DEFAULT_FILTER_FIELDS) !== null;
  // The label of every device ticked here, kept for when a later list lacks it.
  const [pickedOptions, setPickedOptions] = useState<ReadonlyMap<string, DeviceOption>>(() => new Map());

  const filteredDeviceOptions = useFilteredDeviceOptions({
    filter: isOpen && showAdvancedFilter && !filterIncomplete ? advancedFilter : null,
    search: query,
    status: statusFilter === 'all' ? undefined : statusFilter,
    siteId: siteFilter === 'all' ? undefined : siteFilter,
    osTypes: script.osTypes,
    orgId,
  });

  // Behind an advanced filter this list is not shown: it only resolves a
  // selected device that was never ticked here ("Run again").
  const fetchedDeviceOptions = useDeviceOptions({
    search: query,
    status: showAdvancedFilter || statusFilter === 'all' ? undefined : statusFilter,
    siteId: showAdvancedFilter || siteFilter === 'all' ? undefined : siteFilter,
    osType: script.osTypes.length === 1 ? script.osTypes[0] : undefined,
    orgId,
    includeIds: [...selectedDeviceIds].filter((id) => !showAdvancedFilter || !pickedOptions.has(id)),
    enabled: devices === undefined && isOpen,
    limit: showAdvancedFilter ? 1 : 100,
  });

  const providedDeviceOptions = useMemo<UseDeviceOptionsResult | null>(() => {
    if (!devices) return null;
    const normalizedQuery = query.trim().toLowerCase();
    const options = devices
      .filter((device) => script.osTypes.includes(device.os))
      .filter((device) => !normalizedQuery || device.hostname.toLowerCase().includes(normalizedQuery) || selectedDeviceIds.has(device.id))
      .filter((device) => siteFilter === 'all' || device.siteId === siteFilter || selectedDeviceIds.has(device.id))
      .filter((device) => statusFilter === 'all' || device.status === statusFilter || selectedDeviceIds.has(device.id))
      .map((device) => ({
        id: device.id,
        hostname: device.hostname,
        displayName: null,
        osType: device.os,
        status: device.status,
        siteId: device.siteId || null,
        siteName: device.siteName || null,
      }));
    const resolved = new Set(options.map((option) => option.id));
    const unresolved = [...selectedDeviceIds].some((id) => !resolved.has(id));
    return {
      options,
      page: { nextCursor: null, returned: options.length, total: options.length, hasMore: false, observedAt: '' },
      state: unresolved ? 'truncated' : options.length > 0 ? 'ready' : 'empty',
      error: null,
      canSubmit: !unresolved,
      loadMore: async () => {},
      retry: () => {},
    };
  }, [devices, query, script.osTypes, selectedDeviceIds, siteFilter, statusFilter]);

  const unfilteredDeviceOptions = useMemo<UseDeviceOptionsResult>(() => {
    const source = providedDeviceOptions ?? fetchedDeviceOptions;
    if (providedDeviceOptions || script.osTypes.length === 1) return source;
    const allowed = new Set(script.osTypes);
    return {
      ...source,
      options: source.options.filter((option) => allowed.has(option.osType as Device['os']) || selectedDeviceIds.has(option.id)),
    };
  }, [fetchedDeviceOptions, providedDeviceOptions, script.osTypes, selectedDeviceIds]);

  // The list the picker offers. While an advanced filter is on, only its matches
  // are offered; a selected device that is not among them comes first and is
  // listed in `selectedOutside`.
  const { deviceOptions, selectedOutside } = useMemo<{ deviceOptions: UseDeviceOptionsResult; selectedOutside: DeviceOption[] }>(() => {
    const base = unfilteredDeviceOptions;
    if (!showAdvancedFilter) return { deviceOptions: base, selectedOutside: [] };
    let source: UseDeviceOptionsResult = filteredDeviceOptions
      ?? { ...base, options: [], page: null, state: 'ready', error: null, canSubmit: true };
    if (filteredDeviceOptions && devices) {
      // The caller's own list is the bound; its matches are counted once all are read.
      const provided = new Set(devices.map((device) => device.id));
      const options = source.options.filter((option) => provided.has(option.id));
      source = {
        ...source,
        options,
        page: source.page && { ...source.page, total: source.page.hasMore ? source.page.total : options.length },
        state: source.state === 'ready' && options.length === 0 ? 'empty' : source.state,
      };
    }

    const offered = new Set(source.options.map((option) => option.id));
    const missing = [...selectedDeviceIds].filter((id) => !offered.has(id));
    const resolved = new Map(base.options.map((option) => [option.id, option]));
    const outside = missing.flatMap((id) => resolved.get(id) ?? pickedOptions.get(id) ?? []);

    let { state, error, retry } = source;
    if (outside.length < missing.length && source.canSubmit) {
      if (base.state === 'loading' || base.state === 'stale') state = 'stale';
      else if (base.state === 'error') ({ state, error, retry } = base);
      else state = 'truncated';
    }
    return {
      deviceOptions: {
        ...source,
        options: [...outside, ...source.options],
        state,
        error,
        retry,
        canSubmit: !filterIncomplete && (state === 'ready' || state === 'empty'),
      },
      selectedOutside: outside,
    };
  }, [devices, filterIncomplete, filteredDeviceOptions, pickedOptions, selectedDeviceIds, showAdvancedFilter, unfilteredDeviceOptions]);

  // Said only of a settled filtered list; "outside" only once all of it is loaded.
  const filterSettled = filteredDeviceOptions?.canSubmit === true;
  const allMatchesLoaded = filterSettled && deviceOptions.page?.hasMore === false;
  const outsideFilterIds = useMemo(
    () => (filterSettled ? new Set(selectedOutside.map((option) => option.id)) : undefined),
    [filterSettled, selectedOutside]
  );

  // Ticked devices outside the filters that the last Select all took out of the selection.
  const [removedOutside, setRemovedOutside] = useState(0);
  useEffect(() => setRemovedOutside(0), [advancedFilter, showAdvancedFilter, query, statusFilter, siteFilter, isOpen]);

  const handleSelectedIdsChange = (ids: string[]) => {
    setRemovedOutside(0);
    const listed = new Map(deviceOptions.options.map((option) => [option.id, option]));
    setPickedOptions(new Map(ids.flatMap((id) => {
      const option = listed.get(id) ?? pickedOptions.get(id);
      return option ? [[id, option] as const] : [];
    })));
    setSelectedDeviceIds(new Set(ids));
    setShowConfirm(false);
  };

  const handleSelectAll = (ids: string[]) => {
    const kept = new Set(ids);
    handleSelectedIdsChange(ids);
    setRemovedOutside([...selectedDeviceIds].filter((id) => !kept.has(id)).length);
  };

  // #4172 re-port (spec D4): the status filter defaults to 'online', so a fleet
  // of OS-compatible-but-offline devices renders an empty picker. Saying "no
  // compatible devices — this script requires Windows" there sends the tech off
  // to check OS compatibility for no reason. When the picker is empty ONLY
  // because the status filter hid compatible devices, blame the filter and
  // offer the reset instead.
  const statusFilterActive = statusFilter !== 'all';
  const pickerEmpty = !showAdvancedFilter && deviceOptions.state === 'empty';

  // Legacy `devices`-prop path: main's exact computation — the OS-compatible
  // devices, and how many of them survive the status filter alone (ignoring the
  // query/site/advanced filters).
  const legacyCompatible = useMemo(() => {
    if (!devices) return null;
    const compatible = devices.filter(device => script.osTypes.includes(device.os));
    const afterStatus = statusFilter === 'all'
      ? compatible.length
      : compatible.filter(device => device.status === statusFilter).length;
    return { count: compatible.length, hiddenByStatus: compatible.length > 0 && afterStatus === 0 };
  }, [devices, script.osTypes, statusFilter]);

  // Server-options path: an exact count from a one-row probe with the status
  // filter lifted. `page.total` is the full match count, so limit 1 is enough.
  //
  // The endpoint takes one `osType`, so a MULTI-OS script cannot narrow the
  // probe (neither can the primary query above, which filters OS client-side
  // after fetching). An un-narrowed total would let us claim N hidden
  // "compatible" devices when none of them can run this script, and the reset
  // would then land the operator on a blank pane. Over-fetching is survivable;
  // over-asserting is not — so a multi-OS script does not probe at all, and
  // only the filter itself is named above its list.
  const probeEnabled = devices === undefined
    && isOpen
    && !groupMode
    && !showAdvancedFilter
    && statusFilterActive
    && script.osTypes.length === 1;
  const unfilteredProbe = useDeviceOptions({
    search: query,
    status: undefined,
    siteId: siteFilter === 'all' ? undefined : siteFilter,
    osType: script.osTypes.length === 1 ? script.osTypes[0] : undefined,
    orgId,
    enabled: probeEnabled,
    limit: 1,
  });

  // Settled evidence only. `page` is null while the probe is in flight and
  // stays null when it fails, and a disabled hook also reports state 'empty' —
  // so "no answer yet" and "answered zero" must not collapse into one value.
  // `null` here means: assert nothing about this fleet.
  const probeTotal = probeEnabled
    && (unfilteredProbe.state === 'ready' || unfilteredProbe.state === 'empty')
    && unfilteredProbe.page
      ? unfilteredProbe.page.total
      : null;

  // Which empty-state message the evidence supports: blame the status filter,
  // blame the OS, or — while the probe is unsettled, failed, or unavailable —
  // neither.
  const emptyBlame: 'statusFilter' | 'osMismatch' | null = !pickerEmpty
    ? null
    : legacyCompatible
      ? (statusFilterActive && legacyCompatible.hiddenByStatus ? 'statusFilter' : 'osMismatch')
      : probeTotal === null
        ? null
        : probeTotal > 0 ? 'statusFilter' : 'osMismatch';
  const hiddenCompatibleCount = legacyCompatible ? legacyCompatible.count : probeTotal ?? 0;

  // Above a list that is not empty: how many more devices could take the script
  // but for the status filter. Null: it is on, and the number is not known.
  const listedCount = deviceOptions.page?.total ?? null;
  // A chosen device is listed whatever its status, and `total` does not count it.
  const listedAnyway = deviceOptions.options.filter((device) => device.status !== statusFilter).length;
  // Behind a search it need not be one that `probeTotal` counts, so there is no number then.
  const leftOut = devices !== undefined || (query.trim() !== '' && listedAnyway > 0) || probeTotal === null || listedCount === null || showAdvancedFilter
    ? null
    : Math.max(0, probeTotal - listedCount - listedAnyway);
  const probePending = probeEnabled && (unfilteredProbe.state === 'loading' || unfilteredProbe.state === 'stale');
  const saysLeftOut = statusFilterActive && !pickerEmpty && deviceOptions.options.length > 0
    && deviceOptions.state !== 'loading' && deviceOptions.state !== 'stale' && !probePending && leftOut !== 0;
  const statusFilterLabel = statusFilter === 'maintenance'
    ? t('scriptExecutionModal.status.maintenance')
    : t(/* i18n-dynamic */ `common:states.${statusFilter}`);

  // Initialize parameters with defaults. Runtime parameters only (#3409 PR3):
  // a bound parameter is resolved per target device by the server, so it is
  // neither prompted for nor seeded — a value supplied for one is ignored and
  // reported in `ignoredParameters`.
  //
  // #4885 "Run again": `initialParameters` (the previous execution's runtime
  // values) wins over the definition's own default when both are present for
  // the same name. A key in `initialParameters` that no longer matches a
  // runtime parameter (the script was edited since that run) is silently
  // dropped rather than smuggled into the submitted payload.
  useEffect(() => {
    if (script.parameters) {
      const defaults: Record<string, string | number | boolean> = {};
      runtimeParameters(script.parameters).forEach(param => {
        const carriedOver = initialParameters?.[param.name];
        if (carriedOver !== undefined) {
          defaults[param.name] = carriedOver;
        } else if (param.defaultValue !== undefined) {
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
      });
      setParameters(defaults);
    }
    // `initialParameters` is deliberately NOT a dep — it is read once at mount
    // (see the prop doc comment) so a parent re-render never resets an
    // in-progress edit. Only a script.parameters change re-derives defaults.
  }, [script.parameters]);

  useEffect(() => {
    setRunAs(launchRunContextFor(script.runAs));
  }, [script.id, script.runAs, isOpen]);

  // #5270 — the success path schedules a 1.5s auto-close. Left untracked it
  // outlived the component: in Test Web it fired after that file's jsdom had
  // been torn down and threw `ReferenceError: window is not defined` as an
  // unhandled error, failing the job with every test passing. In the app it
  // would call `onClose` on a modal the operator had already closed and
  // re-opened. Track it and cancel it on unmount and on every close.
  const autoCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelAutoClose = useCallback(() => {
    if (autoCloseTimer.current !== null) {
      clearTimeout(autoCloseTimer.current);
      autoCloseTimer.current = null;
    }
  }, []);

  // The result goes with the dialog, maybe before it was read out. The region of a message stays, also when a
  // run leads to another page. Who closes the dialog by hand was done with it.
  const sayAdmitted = () => showToast({ type: 'success', message: t('scriptExecutionModal.admission.allAdmitted') });
  const sayAdmittedNow = useRef(sayAdmitted);
  sayAdmittedNow.current = sayAdmitted;
  useEffect(() => () => {
    if (autoCloseTimer.current !== null) sayAdmittedNow.current();
    cancelAutoClose();
  }, [cancelAutoClose]);

  const handleSelectedGroupsChange = (ids: string[]) => {
    setSelectedGroupIds(ids);
    setShowConfirm(false);
    // What was said about the groups before is not about these. While Execute
    // stays locked, the text is the reason for that and stays too.
    if (executionState === 'idle') setErrorMessage(undefined);
  };

  const handleClearSelection = () => {
    if (groupMode) handleSelectedGroupsChange([]);
    else handleSelectedIdsChange([]);
  };

  const selectedTargetCount = groupMode ? selectedGroupIds.length : selectedDeviceIds.size;
  // Unique devices across the chosen groups, once the server has counted them.
  const groupDeviceCount = groupMode && groupSummary?.status === 'ready' ? groupSummary.uniqueDevices : null;
  // #9934 — the confirm copy must not promise an immediate start for a target
  // that is offline; those runs wait in the queue until the device checks in.
  // Null: how many are offline is not known.
  const groupOfflineCount = groupMode ? groupSummary?.offlineCompatible ?? null : 0;
  const runAsLabel = runAs === 'system' ? t('scriptExecutionModal.runAs.system') : t('scriptExecutionModal.runAs.user');
  const selectedOfflineCount = useMemo(
    () => deviceOptions.options.filter((option) => selectedDeviceIds.has(option.id) && option.status === 'offline').length,
    [deviceOptions.options, selectedDeviceIds]
  );
  // Whose the chosen devices are. Nothing of it is said while one of them does not tell.
  const orgNameOfDevice = useDeviceOrgNamer(deviceOptions.options);
  const chosenDevices = useMemo(() => {
    const known = new Map([...pickedOptions.values(), ...deviceOptions.options].map((option) => [option.id, option]));
    return [...selectedDeviceIds].map((id) => known.get(id));
  }, [deviceOptions.options, pickedOptions, selectedDeviceIds]);
  const deviceQuestion = () => {
    const [device] = chosenDevices;
    if (chosenDevices.length === 1 && device) {
      const named = { name: script.name, device: deviceDisplayLabel(device.displayName, device.hostname, device.id), runAs: runAsLabel };
      const organization = deviceOrgName(device, orgNameOfDevice);
      return organization
        ? t('scriptExecutionModal.confirm.questionDeviceOf', { ...named, organization })
        : t('scriptExecutionModal.confirm.questionDevice', named);
    }
    const organizations = countDeviceOrgs(chosenDevices.map((chosen) => chosen ?? {}));
    return organizations !== null && organizations > 1
      ? t('scriptExecutionModal.confirm.questionOrganizations', { name: script.name, devices: chosenDevices.length, organizations, runAs: runAsLabel })
      : t('scriptExecutionModal.confirm.question', { name: script.name, count: chosenDevices.length, runAs: runAsLabel });
  };
  // Sites of several organizations: a name such as "Archive" stands there once for each.
  const orgNameOfSite = useDeviceOrgNamer(sites);
  const siteChoices = useMemo(() => {
    const named = sites.map((site) => ({ id: site.id, site: site.name, org: deviceOrgName(site, orgNameOfSite) }));
    if (new Set(named.map(({ org }) => org)).size < 2) return named.map(({ id, site }) => ({ id, label: site }));
    // One of an organization that is not known comes last.
    return named
      .sort((a, b) => Number(!a.org) - Number(!b.org) || (a.org ?? '').localeCompare(b.org ?? '') || a.site.localeCompare(b.site))
      .map(({ id, site, org }) => ({ id, label: org ? `${org} · ${site}` : site }));
  }, [orgNameOfSite, sites]);
  const overGroupCap = groupDeviceCount !== null && groupSummary?.overLimit === true;
  const noGroupDevice = groupDeviceCount === 0;
  /** A run now leaves these devices out; a schedule runs on the groups as they are. */
  const groupsHoldOtherSystems = groupDeviceCount !== null && groupSummary?.compatibleDevices != null
    && groupSummary.compatibleDevices < groupDeviceCount;
  const overDeviceCap = !groupMode && selectedDeviceIds.size > MAX_SCRIPT_RUN_TARGETS;
  const groupNames = groupSummary?.groupNames ?? new Map<string, string>();
  // One that a later list no longer holds is still chosen, so it is not left out.
  const chosenGroups = selectedGroupIds.map((id) => seenGroups.current.get(id)
    ?? { id, name: t('scriptExecutionModal.groups.unknownGroup'), ownerLabel: null });
  const groupOwners = new Map(chosenGroups.flatMap(({ id, ownerLabel }) => (ownerLabel === null ? [] : [[id, ownerLabel] as const])));
  /** When the runs start. `offline`: on how many devices not at once; null when that is not known. */
  const startsText = (offline: number | null) => {
    if (offline === null) return t('scriptExecutionModal.confirm.offlineUnknown');
    return offline > 0
      ? t('scriptExecutionModal.confirm.offlineLater', { count: offline })
      : t('scriptExecutionModal.confirm.startsNow');
  };

  const handleParameterChange = (name: string, value: string | number | boolean) => {
    setParameters(prev => ({ ...prev, [name]: value }));
    setParametersEdited(true);
    // The values were checked when the question was asked; another value is checked and asked about again.
    setShowConfirm(false);
    // What was said about the value before is not about this one. While Execute
    // stays locked, the text is the reason for that and stays too.
    if (executionState === 'idle') setErrorMessage(undefined);
  };

  const validateParameters = (): boolean => {
    if (!script.parameters) return true;
    const error = validateParamsHelper(script.parameters, parameters, t);
    if (error) {
      setErrorMessage(error);
      return false;
    }
    return true;
  };

  // **Schedule…** (#15666). A press and its answer belong to the choice on screen:
  // when that changes, the answer goes, and a press still at work opens nothing.
  const scheduler = useScheduleScript();
  const scheduleNoticesId = useId();
  const choiceWith = (groupIds: string[]) => JSON.stringify([
    isOpen, script.id, orgId, targetMode, groupMode ? groupIds : [...selectedDeviceIds], parameters, runAs,
    // The refusal can be about the filter, so it goes with it.
    !groupMode && filterIncomplete,
  ]);
  const choice = choiceWith(selectedGroupIds);
  /**
   * How often the groups were read again. A press on Execute or Schedule… for
   * groups waits for such a read, so that what follows counts and names what is
   * there now. It belongs to the choice on screen: with another one it is over.
   */
  const [groupReading, setGroupReading] = useState(0);
  const [waiting, setWaiting] = useState<{ reading: number; choice: string; then: 'ask' | 'schedule' } | null>(null);
  if (waiting && waiting.choice !== choice) setWaiting(null);
  const readGroupsThen = (then: 'ask' | 'schedule') => {
    setGroupReading(groupReading + 1);
    setWaiting({ reading: groupReading + 1, choice, then });
  };
  /** `ended`: the press is over and the page was not left. */
  const [pressed, setPressed] = useState<{ choice: string; refusal: string | null; ended?: boolean } | null>(null);
  if (pressed && pressed.choice !== choice) setPressed(null);
  const livePress = useRef(pressed);
  livePress.current = pressed?.choice === choice ? pressed : null;
  const scheduling = pressed !== null && pressed.refusal === null && scheduler.busy;
  // The editor is opening: closing the dialog now could not stop it.
  const [leaving, setLeaving] = useState(false);
  const closingHeld = executionState === 'submitting' || (scheduling && leaving);
  // A press can end without a text of its own, when the header changed during the read.
  const pressAnswer = pressed && (pressed.refusal ?? scheduler.message ?? (pressed.ended ? t('scriptSchedule:checkFailed') : null));
  /** A press took the link of this dialog out of the address, and it is not back yet. */
  const linkRemoved = useRef(false);
  // Someone followed a link to a dialog during the read: the press is over. The list decides
  // what the address and the screen show then.
  const linkFollowed = () => linkRemoved.current && linksToAnyDialog();
  const reading = scheduling && !leaving;
  useEffect(() => {
    if (!reading) return;
    const onHashChange = () => {
      if (!linkFollowed()) return;
      linkRemoved.current = false;
      livePress.current = null;
      setPressed((now) => now && { ...now, refusal: t('scriptSchedule:checkFailed') });
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [reading, t]);
  const isOpenNow = useRef(false);
  useEffect(() => {
    isOpenNow.current = isOpen;
    return () => { isOpenNow.current = false; };
  }, [isOpen]);
  // Before a run, and again after one that was clearly refused.
  const offersSchedule = scheduler.available && executionState === 'idle';

  /** Of the chosen groups, as far as is known. */
  const goneGroups = groupMode ? selectedGroupIds.filter((id) => groupSummary?.goneIds.includes(id)) : [];
  const scheduleTarget = (): ScheduleTarget => {
    if (groupMode) {
      const known = new Map((groupSummary?.groups ?? []).map((group) => [group.id, group]));
      // One that is gone is taken out when the groups are read again. One that the list does not name
      // for another reason stays in the choice, without an owner: then nothing is handed over.
      const there = selectedGroupIds.filter((id) => !goneGroups.includes(id));
      return { type: 'groups', groups: there.map((id) => known.get(id) ?? { id, name: id, partnerWide: false }) };
    }
    // The server's settled list for the pinned organization holds only its devices.
    // For any other device the organization is read on the press, never taken from the header.
    const lists = orgId ? [filteredDeviceOptions, devices === undefined ? fetchedDeviceOptions : null] : [];
    const ofPinnedOrg = new Set(lists.flatMap((list) => (list?.canSubmit ? list.options.map((option) => option.id) : [])));
    const seen = new Map([...pickedOptions.values(), ...deviceOptions.options].map((option) => [option.id, option]));
    return {
      type: 'devices',
      devices: [...selectedDeviceIds].map((id) => {
        const option = seen.get(id);
        return {
          id,
          name: option ? deviceDisplayLabel(option.displayName, option.hostname, id) : id,
          ...(ofPinnedOrg.has(id) ? { orgId } : {}),
          ...(option?.siteId ? { siteId: option.siteId } : {}),
        };
      }),
    };
  };
  const scheduleBlock = offersSchedule ? scheduler.blockFor(script, scheduleTarget()) : null;

  /** Takes groups that are gone out of the choice, as it is by now. Returns the text that names them. */
  const takeOut = (gone: readonly string[]): string => {
    const names = chosenGroups.filter(({ id }) => gone.includes(id)).map(({ name, ownerLabel }) =>
      (ownerLabel !== null && chosenGroups.filter((group) => group.name === name).length > 1 ? `${name} · ${ownerLabel}` : name));
    setSelectedGroupIds((now) => now.filter((id) => !gone.includes(id)));
    return t('scriptExecutionModal.groups.errors.takenOut', { count: names.length, groups: names.join(', ') });
  };

  /**
   * What a run would refuse too, except the limit for groups, which counts for
   * each organization of a flow. A device that the list does not hold is no
   * reason here: the press asks for it and says so.
   */
  const scheduleRefusal = (): string | null => {
    if (overDeviceCap) return t('scriptExecutionModal.overDeviceCap', { count: selectedDeviceIds.size, max: MAX_SCRIPT_RUN_TARGETS });
    if (groupMode && (noGroupDevice || groupSummary?.allSkipped)) return t('devices:deviceGroupsPage.bulkScriptNoDevices');
    const wrongValue = script.parameters ? validateParamsHelper(script.parameters, parameters, t) : null;
    if (wrongValue) return wrongValue;
    if (selectedTargetCount === 0) return groupMode ? t('scriptExecutionModal.groups.errors.selectGroup') : t('scriptExecutionModal.errors.selectDevice');
    return !groupMode && filterIncomplete ? t('scriptExecutionModal.advancedFilter.incomplete') : null;
  };

  const handleSchedule = (event: ReactMouseEvent) => {
    guardAfterPress(event);
    // An open question of the run must not be answered by a click meant for this.
    setShowConfirm(false);
    setErrorMessage(undefined);
    if (groupMode && selectedGroupIds.length > 0) {
      setPressed(null);
      readGroupsThen('schedule');
    } else startSchedule();
  };

  /** The names or the count: the last read failed, or has not answered within the limit. */
  const groupsNotRead = groupSummary?.readFailed === true || groupSummary?.countedReading == null;

  const startSchedule = () => {
    if (goneGroups.length > 0) {
      setPressed({ choice: choiceWith(selectedGroupIds.filter((id) => !goneGroups.includes(id))), refusal: takeOut(goneGroups) });
      return;
    }
    const press = { choice, refusal: scheduleRefusal() };
    livePress.current = press;
    setPressed(press);
    if (press.refusal !== null) return;
    // The page is left, so this stays above the next one.
    if (groupMode && groupsNotRead) showToast({ type: 'warning', message: t('scriptExecutionModal.groups.notReadAgain') });
    setLeaving(false);
    // Back shows the list, not this dialog again without the choice.
    if (linksToDialog(script.id)) {
      linkRemoved.current = true;
      setDialogLink(null);
    }
    let opening = false;
    void scheduler.schedule(
      { script, parameters, runAs, target: scheduleTarget() },
      {
        isCurrent: () => livePress.current === press && !linkFollowed(),
        keepKey: () => { opening = true; setLeaving(true); },
      },
    ).then((left) => {
      if (left) return;
      // Not under a later press, which also needs the address without it.
      const later = livePress.current !== null && livePress.current !== press && livePress.current.refusal === null;
      if (linkRemoved.current && !later) {
        if (isOpenNow.current && !linksToAnyDialog()) setDialogLink(script.id);
        linkRemoved.current = false;
      }
      // When the person chose to stay there is nothing to say.
      if (!opening) setPressed((now) => (now === press ? { ...press, ended: true } : now));
    });
  };

  // The button is not `disabled`, so that the focus stays on it while the run is sent and after.
  const executeOff = executionState !== 'idle'
    || scheduling
    || waiting !== null
    || holding
    || selectedTargetCount === 0
    || (groupMode ? overGroupCap || noGroupDevice || groupSummary?.allSkipped === true : overDeviceCap || !deviceOptions.canSubmit);

  // Why it is off: the limit or the filter where one of them says so, and always the number chosen.
  const offDescription = [
    (groupMode ? overGroupCap || noGroupDevice : overDeviceCap) && offReasonId,
    !groupMode && filterIncomplete && filterReasonId,
    footerNotesId,
  ].filter(Boolean).join(' ');

  /** The groups have been read again after a press: what it was for goes on with what is there now. */
  const goOn = useRef<(after: NonNullable<typeof waiting>) => void>(() => {});
  goOn.current = ({ then }) => {
    if (then === 'schedule') startSchedule();
    else if (goneGroups.length > 0) setErrorMessage(takeOut(goneGroups));
    // Else the reason appears beside the groups, and the button is off.
    else if (!overGroupCap && !noGroupDevice && !groupSummary?.allSkipped) {
      setHeld((count) => count + 1);
      setShowConfirm(true);
    }
  };
  useEffect(() => {
    if (!waiting || groupSummary?.settledReading !== waiting.reading) return;
    setWaiting(null);
    goOn.current(waiting);
  }, [waiting, groupSummary]);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => {
      setWaiting(null);
      goOn.current(waiting);
    }, GROUP_READ_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [waiting]);

  const handleExecute = async (event: ReactMouseEvent) => {
    if (executeOff) return;
    setPresses((count) => count + 1);
    // The answer to Schedule… is not one to the run.
    setPressed(null);
    // Also at the answer to the question: the list can have been read since it was asked.
    if (showConfirm && goneGroups.length > 0) {
      setShowConfirm(false);
      setErrorMessage(takeOut(goneGroups));
      return;
    }
    if (!showConfirm) {
      // The second half of a double click must not answer the question that the first half opens.
      guardAfterPress(event);
      if (!validateParameters()) return;
      setErrorMessage(undefined);
      if (groupMode) readGroupsThen('ask');
      else setShowConfirm(true);
      return;
    }

    setExecutionState('submitting');
    setErrorMessage(undefined);
    setAdmissionResult(null);

    try {
      const target: ScriptRunTarget = groupMode
        ? { type: 'groups', groupIds: selectedGroupIds }
        : Array.from(selectedDeviceIds);
      const result = await onExecute(script.id, target, parameters, runAs);
      setAdmissionResult(result);
      const admittedCount = result.targets.filter(target => target.admission === 'admitted').length;
      const presentationState: ExecutionState = admittedCount === result.targets.length && admittedCount > 0
        ? 'admitted'
        : admittedCount > 0
          ? 'partially_admitted'
          : 'rejected';
      setExecutionState(presentationState);
      setShowConfirm(false);
      // #5128 W2 — an admitted target isn't necessarily running yet: a
      // target dispatched while its device was offline is `queued_offline`,
      // and the inline admission panel alone doesn't say so. `deliverBy` isn't
      // on the admission contract yet, so this is always the no-expiry copy
      // for now.
      const waiting = result.targets.filter(target => target.delivery === 'queued_offline').length;
      if (waiting > 0) {
        showToast({
          type: 'success',
          // For some of them only: the others start at once.
          message: result.targets.length > 1
            ? t('scriptExecutionModal.toasts.someRunWhenOnline', {
              count: waiting, formatted: formatNumber(waiting), total: formatNumber(result.targets.length),
            })
            : t('scriptExecutionModal.toasts.runsWhenOnline'),
        });
      }
      const unknown = result.targets.filter(target => target.delivery === 'indeterminate').length;
      if (unknown > 0) {
        showToast({ type: 'warning', message: t('scriptExecutionModal.toasts.deliveryUnknown', { count: unknown, formatted: formatNumber(unknown) }) });
      }
      // Keep the modal open when the server attached notes (a refused group,
      // devices dropped for site access): a fully admitted run that silently
      // excluded something must not look like a clean one.
      if (presentationState === 'admitted' && !(result.warnings && result.warnings.length > 0)) {
        cancelAutoClose();
        autoCloseTimer.current = setTimeout(() => {
          autoCloseTimer.current = null;
          onClose();
          sayAdmittedNow.current();
          setExecutionState('idle');
          setAdmissionResult(null);
          setSelectedDeviceIds(new Set());
          setSelectedGroupIds([]);
        }, 1500);
      }
    } catch (err) {
      if (toastUnknownScriptOutcome(err, script.id, t)) {
        // It may be running. The toast stays and links to the runs; an open
        // form with the same devices would only invite a second run.
        setExecutionState('idle');
        setShowConfirm(false);
        onClose();
        return;
      }
      // A clear refusal started nothing: the person can correct the form and try
      // again, through the confirmation. Anything less clear stays final here.
      const refused = err instanceof ActionError && isClearRefusal(err);
      setExecutionState(refused ? 'idle' : 'transport_error');
      const gone = groupMode ? goneGroupIds(err).filter((id) => selectedGroupIds.includes(id)) : [];
      if (gone.length > 0) {
        setErrorMessage(takeOut(gone));
        setShowConfirm(false);
        // So that the list does not offer them any more.
        setGroupReading((count) => count + 1);
        return;
      }
      // Only an ActionError carries a sentence for a person; anything else is the browser's English.
      setErrorMessage(describeScriptExecuteError(err instanceof ActionError ? err : null, t, groupNames, t('scriptExecutionModal.errors.executionFailed'), groupOwners));
      setShowConfirm(false);
    }
  };

  const handleClose = () => {
    if (closingHeld) return;
    cancelAutoClose();
    onClose();
    setExecutionState('idle');
    setShowConfirm(false);
    setErrorMessage(undefined);
    setAdmissionResult(null);
  };

  return (
    <Dialog open={isOpen} onClose={handleClose} title={t('scriptExecutionModal.title')} maxWidth="3xl" className="max-h-[90vh] overflow-hidden flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between border-b px-6 py-4">
          <div>
            <h2 className="text-lg font-semibold">{t('scriptExecutionModal.title')}</h2>
            <p className="text-sm text-muted-foreground">{script.name}</p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-disabled={closingHeld || undefined}
            aria-label={t('common:actions.close')}
            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-6">
          {/* What is changed while a press of Schedule… is at work would not go along with it. */}
          <fieldset disabled={scheduling} className="min-w-0 space-y-6 disabled:opacity-60">
          {/* Script Info */}
          <div className="rounded-md border bg-muted/20 p-4">
            <div className="grid gap-4 sm:grid-cols-3">
              <div>
                <p className="text-xs font-medium text-muted-foreground">{t('scriptExecutionModal.fields.language')}</p>
                <p className="text-sm font-medium">{t(/* i18n-dynamic */ `scriptExecutionModal.languages.${script.language}`)}</p>
              </div>
              <div>
                <p className="text-xs font-medium text-muted-foreground">{t('scriptExecutionModal.fields.category')}</p>
                <p className="text-sm font-medium">{script.category || t('scriptForm.noCategory')}</p>
              </div>
              <div>
                <p className="text-xs font-medium text-muted-foreground">{t('scriptExecutionModal.fields.targetOs')}</p>
                <p className="text-sm font-medium">{script.osTypes.map(os => t(/* i18n-dynamic */ `scriptExecutionModal.os.${os}`)).join(', ')}</p>
              </div>
            </div>
            {script.description && (
              <p className="mt-3 text-sm text-muted-foreground">{script.description}</p>
            )}
          </div>

          {/* Execution Context */}
          <div className="space-y-2">
            <h3 id={runAsLabelId} className="text-sm font-semibold">{t('scriptExecutionModal.fields.runAs')}</h3>
            <select
              value={runAs}
              aria-labelledby={runAsLabelId}
              aria-describedby={mayChooseRunAs ? undefined : 'script-run-as-hint'}
              onChange={e => setRunAs(e.target.value as 'system' | 'user')}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-80"
            >
              <option value="system" disabled={!mayChooseRunAs && runAs !== 'system'}>{t('scriptExecutionModal.runAs.system')}</option>
              <option value="user" disabled={!mayChooseRunAs && runAs !== 'user'}>{t('scriptExecutionModal.runAs.user')}</option>
            </select>
            <RunContextPermissionHint id="script-run-as-hint" />
            <p className="text-xs text-muted-foreground">
              {runAs === 'system'
                ? t('scriptExecutionModal.runAs.systemDescription')
                : t('scriptExecutionModal.runAs.userDescription')}
            </p>
            {/* Secrets ride an environment variable in the sealed command
                envelope, which the user-context helper IPC cannot carry, so the
                server refuses the run per device (#3409 PR4c-2). The full rule
                lives in `secretsBlockedForRun` — this surface targets no
                session today, but reading the shared predicate is what keeps
                the wording honest if it ever gains one. Advisory only: the
                operator may still submit and get that same message back per
                device — this just says it before the round trip. */}
            {hasSecretParameters(script.parameters) && secretsBlockedForRun({ runAs }) && (
              <p
                data-testid="script-secrets-require-system"
                className="text-xs text-amber-600 dark:text-amber-500"
              >
                {t('secretParameters.requiresSystemContext')}
              </p>
            )}
          </div>

          {/* Parameters — shown whenever the script HAS parameters, bound or
              not. The form prompts only for the runtime ones; an all-bound
              script still shows its read-only chips so the operator can see
              what will be injected into a run on customer machines. */}
          {script.parameters && script.parameters.length > 0 && (
            <ScriptParametersForm
              parameters={script.parameters}
              values={parameters}
              onChange={(name, value) => handleParameterChange(name, value as string | number | boolean)}
            />
          )}

          {/* Target selection */}
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">
                {groupMode ? t('scriptExecutionModal.groups.title') : t('scriptExecutionModal.sections.selectDevices')}
              </h3>
              <div className="flex items-center gap-2">
                {selectedTargetCount > 0 && (
                  <button
                    type="button"
                    onClick={handleClearSelection}
                    className="text-xs text-muted-foreground hover:underline"
                  >
                    {t('scriptExecutionModal.actions.clear', { count: selectedTargetCount })}
                  </button>
                )}
              </div>
            </div>

            <div className="flex items-center gap-2" role="group" aria-label={t('scriptExecutionModal.targetMode.label')}>
              {(['devices', 'groups'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={targetMode === mode}
                  data-testid={`run-target-mode-${mode}`}
                  disabled={executionState === 'submitting'}
                  onClick={() => {
                    setTargetMode(mode);
                    setShowConfirm(false);
                    setErrorMessage(undefined);
                  }}
                  className={cn(
                    'h-8 rounded-md border px-3 text-xs font-medium transition disabled:opacity-50',
                    targetMode === mode ? 'border-primary bg-primary/10 text-primary' : 'hover:bg-muted'
                  )}
                >
                  {t(/* i18n-dynamic */ `scriptExecutionModal.targetMode.${mode}`)}
                </button>
              ))}
            </div>

            {groupMode && (
              <>
                <GroupTargetPicker
                  key={formOrgId ?? ''}
                  scriptOsTypes={script.osTypes}
                  selectedIds={selectedGroupIds}
                  onSelectedIdsChange={handleSelectedGroupsChange}
                  onSummaryChange={handleGroupSummary}
                  orgId={orgId}
                  reading={groupReading}
                />
                {overGroupCap && groupDeviceCount !== null && (
                  <div
                    id={offReasonId}
                    role="alert"
                    data-testid="group-over-cap"
                    className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive"
                  >
                    {t('scriptExecutionModal.groups.overCap', { count: groupDeviceCount, max: groupSummary?.maxTargets })}
                  </div>
                )}
                {noGroupDevice && (
                  <div
                    id={offReasonId}
                    role="alert"
                    data-testid="group-no-devices"
                    className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive"
                  >
                    {t('devices:deviceGroupsPage.bulkScriptNoDevices')}
                  </div>
                )}
              </>
            )}

            {!groupMode && (
              <>
            {/* Filters */}
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              {sites.length > 0 && (
                <select
                  value={siteFilter}
                  aria-label={t('common:labels.site')}
                  onChange={e => setSiteFilter(e.target.value)}
                  className="h-9 min-w-0 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                >
                  <option value="all">{t('scriptExecutionModal.filters.allSites')}</option>
                  {siteChoices.map(({ id, label }) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              )}
              <select
                value={statusFilter}
                aria-label={t('common:labels.status')}
                onChange={e => setStatusFilter(e.target.value)}
                className="h-9 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              >
                <option value="all">{t('scriptExecutionModal.filters.allStatus')}</option>
                <option value="online">{t('common:states.online')}</option>
                <option value="offline">{t('common:states.offline')}</option>
                <option value="maintenance">{t('scriptExecutionModal.status.maintenance')}</option>
              </select>
            </div>

            {sitesForbidden && (
              <p data-testid="script-run-sites-unread" className="text-xs text-muted-foreground">{t('scriptExecutionModal.errors.sitesForbidden')}</p>
            )}
            {onRetrySites && (
              <ReadFailed message={t('scriptExecutionModal.errors.sitesUnread')} onRetry={onRetrySites} testId="script-run-sites-unread" />
            )}

            {saysLeftOut && (
              <p role="status" data-testid="script-run-left-out" className="text-xs text-muted-foreground">
                {leftOut === null
                  ? t('scriptExecutionModal.leftOut.some', { status: statusFilterLabel })
                  : t('scriptExecutionModal.leftOut.counted', { count: leftOut, formatted: formatNumber(leftOut), status: statusFilterLabel })}
                {' '}
                <button type="button" onClick={() => setStatusFilter('all')} className="font-medium text-primary hover:underline">
                  {t('scriptExecutionModal.empty.showAllDevices')}
                </button>
              </p>
            )}

            {/* Advanced Filter Toggle */}
            <div>
              <button
                type="button"
                onClick={() => { setShowAdvancedFilter(!showAdvancedFilter); setShowConfirm(false); }}
                className={cn(
                  'inline-flex h-8 items-center gap-2 rounded-md border px-3 text-xs font-medium transition',
                  showAdvancedFilter ? 'border-primary bg-primary/10 text-primary' : 'hover:bg-muted'
                )}
              >
                <Filter className="h-3 w-3" />
                {t('scriptExecutionModal.actions.advancedFilters')}
                {filterSettled && deviceOptions.page && (
                  <span className="rounded-full bg-primary/20 px-1.5 py-0.5 text-[10px]">
                    {t('scriptExecutionModal.matchCount', { count: deviceOptions.page.total })}
                  </span>
                )}
              </button>
              {showAdvancedFilter && (
                <div className="mt-3" data-testid="script-advanced-filter">
                  <FilterBuilder
                    value={advancedFilter}
                    onChange={(filter) => { setAdvancedFilter(filter); setShowConfirm(false); }}
                    filterFields={DEFAULT_FILTER_FIELDS}
                    showPreview={false}
                  />
                </div>
              )}
              {filterIncomplete && (
                <p id={filterReasonId} role="status" data-testid="script-advanced-filter-incomplete" className="mt-2 text-xs text-muted-foreground">
                  {t('scriptExecutionModal.advancedFilter.incomplete')}
                </p>
              )}
            </div>

            {allMatchesLoaded && selectedOutside.length > 0 && (
              <p
                role="status"
                data-testid="script-selection-outside-filter"
                className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-ink"
              >
                {t('scriptExecutionModal.advancedFilter.selectedOutside', { count: selectedOutside.length })}
              </p>
            )}

            <DeviceOptionPicker
              result={deviceOptions}
              selectedIds={[...selectedDeviceIds]}
              onSelectedIdsChange={handleSelectedIdsChange}
              onSelectAll={handleSelectAll}
              search={query}
              onSearchChange={setQuery}
              showSelectAll
              outsideIds={outsideFilterIds}
              outsideLabel={allMatchesLoaded
                ? t('scriptExecutionModal.advancedFilter.outside')
                : t('scriptExecutionModal.advancedFilter.notLoaded')}
              errorText={showAdvancedFilter ? deviceOptions.error?.message : undefined}
            />

            {removedOutside > 0 && (
              <p
                role="status"
                data-testid="script-selection-removed"
                className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-ink"
              >
                {t('scriptExecutionModal.advancedFilter.removedOutside', { count: removedOutside })}
              </p>
            )}
            {overDeviceCap && (
              <div
                id={offReasonId}
                role="alert"
                data-testid="device-over-cap"
                className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive"
              >
                {t('scriptExecutionModal.overDeviceCap', { count: selectedDeviceIds.size, max: MAX_SCRIPT_RUN_TARGETS })}
              </div>
            )}

            {/* #4172: offline-vs-OS disambiguation for the empty picker, shown
                only where the evidence supports it (`emptyBlame`). The picker
                keeps its own neutral "No devices found." line — it has no
                empty-state slot, and that line is all the operator sees while
                the evidence is still missing. */}
            {emptyBlame === 'statusFilter' ? (
              <div className="p-4 text-center text-sm text-muted-foreground space-y-2">
                <p>
                  {t('scriptExecutionModal.empty.offlineFiltered', {
                    count: hiddenCompatibleCount,
                    status: statusFilterLabel
                  })}
                </p>
                <button
                  type="button"
                  onClick={() => setStatusFilter('all')}
                  className="text-xs text-primary hover:underline"
                >
                  {t('scriptExecutionModal.empty.showAllDevices')}
                </button>
              </div>
            ) : emptyBlame === 'osMismatch' ? (
              <p className="p-4 text-center text-sm text-muted-foreground">
                {t('scriptExecutionModal.empty.noCompatibleDevices', {
                  os: script.osTypes.map(os => t(/* i18n-dynamic */ `scriptExecutionModal.os.${os}`)).join(t('scriptExecutionModal.orSeparator'))
                })}
              </p>
            ) : null}
              </>
            )}
          </div>
          </fieldset>

          {/* The question before a run, and then what became of it. Always there, so that a text is read out when it appears: only the new part, when more names are shown. */}
          <div ref={saidRef} role="status" aria-atomic="false" className="space-y-3 [&:not(:empty)]:mt-6">
            {showConfirm && executionState === 'idle' && (
              <div id={questionId} className="rounded-md border border-warning/30 bg-warning/10 px-4 py-3">
                <p className="text-sm font-medium text-warning-ink">
                  {t('scriptExecutionModal.confirm.title')}
                </p>
                {groupMode ? (
                  <div data-testid="group-confirm-text" className="mt-1 space-y-1 text-sm text-warning-ink">
                    <p>{t('scriptExecutionModal.groups.question', { name: script.name, count: selectedGroupIds.length, runAs: runAsLabel })}</p>
                    <ChosenGroups groups={chosenGroups} />
                    <p>
                      {startsText(groupOfflineCount)}{' '}
                      {groupDeviceCount !== null
                        ? t('scriptExecutionModal.groups.confirmMembers', { count: groupDeviceCount })
                        : t('scriptExecutionModal.groups.confirmMembersUnknown')}
                    </p>
                    {groupsNotRead && <p>{t('scriptExecutionModal.groups.notReadAgain')}</p>}
                  </div>
                ) : (
                  <p data-testid="device-confirm-text" className="wrap-anywhere text-sm text-warning-ink mt-1">
                    {deviceQuestion()}{' '}
                    {startsText(selectedOfflineCount)}
                  </p>
                )}
              </div>
            )}
            {admissionResult && (
              <p className="text-sm font-medium">
                {executionState === 'admitted'
                  ? t('scriptExecutionModal.admission.allAdmitted')
                  : executionState === 'partially_admitted'
                    ? t('scriptExecutionModal.admission.partiallyAdmitted')
                    : t('scriptExecutionModal.admission.rejected')}
              </p>
            )}
            {/* Notes of the server, such as a group that it refused as a target */}
            {admissionResult?.warnings && admissionResult.warnings.length > 0 && (
              <div
                data-testid="script-execute-warnings"
                className="rounded-md border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-800 dark:text-amber-400"
              >
                <p className="font-medium">{t('scriptExecutionModal.groups.warningsTitle')}</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-5">
                  {admissionResult.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
          <div ref={errorRef} role="alert" className="[&:not(:empty)]:mt-6">
            {errorMessage && (
              <div key={presses} data-testid="script-execute-error" className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
                {errorMessage}
              </div>
            )}
          </div>

          {/* Execution Progress */}
          {(executionState === 'submitting' || admissionResult) && (
            <div className="mt-6 rounded-md border bg-muted/20 p-4 space-y-3">
              <ProgressBar
                current={admissionResult?.targets.filter(target => target.admission === 'admitted').length ?? 0}
                total={groupMode ? (admissionResult?.targets.length ?? groupDeviceCount ?? 0) : selectedDeviceIds.size}
                label={executionState === 'submitting'
                  ? groupMode
                    ? t('scriptExecutionModal.groups.submitting', { count: selectedGroupIds.length })
                    : t('scriptExecutionModal.progress.submitting', { count: selectedDeviceIds.size })
                  : t('scriptExecutionModal.progress.admitted', {
                    admitted: admissionResult?.targets.filter(target => target.admission === 'admitted').length ?? 0,
                    count: admissionResult?.targets.length ?? (groupMode ? groupDeviceCount ?? 0 : selectedDeviceIds.size),
                  })}
                variant={executionState === 'rejected' ? 'error' : executionState === 'partially_admitted' ? 'warning' : 'default'}
              />
              <div className="space-y-1">
                {(admissionResult?.targets ?? (groupMode ? [] : Array.from(selectedDeviceIds)).map(requestedDeviceId => ({
                  requestedDeviceId,
                  admission: 'admitted' as const,
                  reasonCode: undefined,
                }))).map((target) => {
                  const device = deviceOptions.options.find(d => d.id === target.requestedDeviceId);
                  const label = device?.displayName ?? device?.hostname
                    ?? groupSummary?.deviceLabels.get(target.requestedDeviceId)
                    ?? target.requestedDeviceId;
                  const targetState = executionState === 'submitting'
                    ? t('scriptExecutionModal.progress.submittingTarget')
                    : target.admission === 'admitted'
                      ? t('scriptExecutionModal.admission.queued')
                      : t(/* i18n-dynamic */ `scriptExecutionModal.admission.notQueued.${target.admission}`, { defaultValue: target.admission });
                  return (
                    <div key={target.requestedDeviceId} className="flex items-center justify-between gap-3 rounded-md px-3 py-1.5 text-sm">
                      <span className="truncate font-medium">{label}</span>
                      <span className="shrink-0 text-right text-xs text-muted-foreground">
                        <span className="font-medium">{targetState}</span>
                        {executionState !== 'submitting' && target.reasonCode && (
                          <span className="ml-2" title={target.reasonCode}>{admissionReasonMessage(t, target.reasonCode)}</span>
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Why nothing can be scheduled, and what became of the last press */}
        {offersSchedule && (
          <div
            id={scheduleNoticesId}
            data-testid="script-run-schedule-notices"
            className="px-6 text-sm text-muted-foreground [&:has(p)]:space-y-1 [&:has(p)]:border-t [&:has(p)]:py-3"
          >
            {scheduleBlock
              ? <p>{t(/* i18n-dynamic */ `scriptSchedule:block.${scheduleBlock}`)}</p>
              : overGroupCap && <p>{t('scriptSchedule:limitPerOrganization')}</p>}
            {!scheduleBlock && groupsHoldOtherSystems && <p>{t('scriptSchedule:osMismatch.notice')}</p>}
            {/* Always there, so that a text is read out when it appears. */}
            <div role="status">
              {pressAnswer && <p className="text-foreground">{pressAnswer}</p>}
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t px-6 py-4">
          <div id={footerNotesId} className="text-sm text-muted-foreground">
            <p>
              {groupMode
                ? t('scriptExecutionModal.groups.selectedCount', { count: selectedGroupIds.length })
                : t('scriptExecutionModal.selectedCount', { count: selectedDeviceIds.size })}
            </p>
            {!groupMode && selectedDeviceIds.size > 0 && deviceOptions.state === 'truncated' && (
              <p data-testid="script-execute-blocked-reason" role="alert" className="mt-0.5 text-destructive">
                {t('scriptExecutionModal.executeBlocked')}
              </p>
            )}
          </div>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-3">
            <button
              type="button"
              onClick={handleClose}
              aria-disabled={closingHeld || undefined}
              className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              {t('common:actions.cancel')}
            </button>
            {offersSchedule && (
              <ScheduleButton
                testId="script-run-schedule"
                block={scheduleBlock}
                busy={scheduling || waiting?.then === 'schedule'}
                describedBy={scheduleNoticesId}
                onPress={handleSchedule}
              />
            )}
            <button
              type="button"
              onClick={handleExecute}
              // An Enter that is held down presses again and again, and would answer the question it opened.
              onKeyDown={(event) => { if (event.repeat && event.key === 'Enter') event.preventDefault(); }}
              aria-disabled={executeOff || undefined}
              aria-busy={executionState === 'submitting' || waiting?.then === 'ask' || undefined}
              aria-describedby={executionState !== 'idle' ? undefined : showConfirm ? questionId : executeOff ? offDescription : undefined}
              className={cn(
                'inline-flex h-10 items-center justify-center gap-2 rounded-md px-4 text-sm font-medium transition aria-disabled:cursor-not-allowed aria-disabled:opacity-60',
                showConfirm
                    ? 'bg-warning text-warning-foreground hover:bg-warning/90'
                    : 'bg-primary text-primary-foreground hover:bg-primary/90'
              )}
            >
              {(executionState === 'submitting' || waiting?.then === 'ask') && (
                <Loader2 className="h-4 w-4 animate-spin" />
              )}
              {executionState === 'admitted' && (
                <Clock className="h-4 w-4" />
              )}
              {(executionState === 'partially_admitted' || executionState === 'rejected' || executionState === 'transport_error') && (
                <AlertCircle className="h-4 w-4" />
              )}
              {executionState === 'idle' && !showConfirm && waiting?.then !== 'ask' && (
                <Play className="h-4 w-4" />
              )}
              {executionState === 'submitting'
                ? t('scriptExecutionModal.actions.executing')
                : executionState === 'admitted'
                  ? t('scriptExecutionModal.actions.queued')
                  : executionState === 'partially_admitted' || executionState === 'rejected'
                    ? t('scriptExecutionModal.actions.reviewResult')
                  : showConfirm && !holding
                    ? t('scriptExecutionModal.actions.confirmExecute')
                    : t('scriptExecutionModal.actions.execute')}
            </button>
          </div>
        </div>
    </Dialog>
  );
}
