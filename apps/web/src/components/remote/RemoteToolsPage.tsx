import { useState, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { usePageHistory } from '@/lib/usePageHistory';
import type { DesktopAccessState, RemoteAccessPolicy } from '@breeze/shared';
import {
  Activity,
  Settings2,
  Database,
  FileText,
  Clock,
  Terminal,
  FolderOpen,
  Monitor,
  Loader2,
  ShieldOff
} from 'lucide-react';
import * as Sentry from '@sentry/astro';
import { fetchWithAuth, handleSessionExpired } from '@/stores/auth';
import { fetchSystemTools, systemToolsTimeoutMs } from '@/lib/systemToolsFetch';
import { extractApiError } from '@/lib/apiError';
import { apiErrorMessage } from '@/lib/apiErrorMessage';
import { ActionError, runAction } from '@/lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { useHashTab } from '@/lib/useHashState';
import { useEventStream } from '@/hooks/useEventStream';

// Import actual components
import ProcessManager, { type Process } from './ProcessManager';
import ServicesManager, { type WindowsService, type ServiceStatus, type StartupType, isAgentService } from './ServicesManager';
import EventViewer, { type EventFilter, type EventPage, type EventLog, type EventLogEntry, type EventLevel } from './EventViewer';
import ScheduledTasks, { type ScheduledTask, type TaskDetails, type TaskHistory, type TaskStatus } from './ScheduledTasks';
import { isUnverifiedWrite, UnverifiedOperationError } from './fileOperations';
import RegistryEditor, { type RegistryExpectedValue, type RegistryShownValue, type RegistryValue } from './RegistryEditor';
import RemoteTerminal from './RemoteTerminal';
import FileManager from './FileManager';
import { RemoteDeviceLine } from './RemoteDeviceLine';
import ConnectDesktopButton, { type RemoteToolOption } from './ConnectDesktopButton';
import { hasNoDefaultTool } from './connectMenuModel';
import { ErrorState, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '@/components/shared/states';
import { showToast } from '@/components/shared/Toast';
import { getInitialFilePath } from './filePathUtils';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import MaturityBadge from '../shared/MaturityBadge';
import { maturityForOs } from '@/lib/maturityForOs';

type RemoteToolsPageProps = {
  deviceId: string;
  deviceName: string;
  deviceOs: 'windows' | 'macos' | 'linux' | 'darwin';
  initialTab?: ToolTab;
  onClose?: () => void;
  showClose?: boolean;
};

type ToolTab = 'processes' | 'services' | 'registry' | 'eventlog' | 'tasks' | 'terminal' | 'files';

const tabs: { id: ToolTab; label: string; icon: typeof Activity; windowsOnly?: boolean }[] = [
  { id: 'processes', label: 'Processes', icon: Activity },
  { id: 'services', label: 'Services', icon: Settings2 },
  { id: 'registry', label: 'Registry', icon: Database, windowsOnly: true },
  { id: 'eventlog', label: 'Event Log', icon: FileText, windowsOnly: true },
  { id: 'tasks', label: 'Scheduled Tasks', icon: Clock, windowsOnly: true },
  { id: 'terminal', label: 'Terminal', icon: Terminal },
  { id: 'files', label: 'File Browser', icon: FolderOpen }
];

// The full set of tab ids, used to validate a deep-linked hash (#4512) — every
// id in `tabs` above, regardless of `windowsOnly`, since the hash can be
// followed before the device's OS (and therefore tab availability) resolves.
const VALID_TABS: readonly ToolTab[] = tabs.map((tab) => tab.id);

type DeviceOs = 'windows' | 'macos' | 'linux';

type DeviceApiResponse = {
  hostname: string;
  orgId?: string | null;
  orgName?: string | null;
  displayName?: string | null;
  osType?: string | null;
  isHeadless?: boolean;
  desktopAccess?: DesktopAccessState | null;
  remoteAccessPolicy?: RemoteAccessPolicy | null;
  helperLifecycleMode?: 'always-on' | 'on-demand' | null;
  // #10922 — the Connect button's tool menu.
  remoteAccessProviders?: RemoteToolOption[];
  remoteAccessDefaultProviderId?: string | null;
  hasRemoteAccessLauncher?: boolean;
  remoteAccessLaunchSkipReason?: string | null;
};

type ApiProcess = {
  pid: number;
  name: string;
  user: string;
  cpuPercent: number;
  memoryMB?: number;
  memoryMb?: number;
  commandLine?: string;
  startTime?: string;
  threads?: number;
  parentPid?: number | null;
  priority?: number;
};

type ApiService = {
  name: string;
  displayName: string;
  status: string;
  startType: string;
  account: string;
  description?: string;
  path?: string;
  dependencies?: string[];
};

type ApiEventLog = {
  name: string;
  displayName: string;
  recordCount?: number;
  lastWriteTime?: string;
};

type ApiEventEntry = {
  recordId: number;
  timeCreated: string;
  level: string;
  levelText?: string;
  source: string;
  eventId: number;
  message: string;
  category: string;
  user: string | null;
  computer: string;
  rawXml?: string;
};

type ApiTask = {
  path: string;
  name: string;
  state?: string;
  lastRunTime?: string | null;
  lastRunResult?: number | null;
  nextRunTime?: string | null;
  author?: string;
  description?: string;
  triggers?: Array<{ type: string; enabled: boolean; schedule?: string }>;
  actions?: Array<{ type: string; path?: string; arguments?: string }>;
};

type ApiTaskHistory = {
  id: string;
  eventId: number;
  timestamp: string;
  level: string;
  message: string;
  resultCode?: number;
};

/** The most the agent lists: it sends the first 500 tasks and says when there are more. */
const TASK_LIST_LIMIT = 500;
/** Events per request; "Load older" asks for the next ones. The API allows 100. */
const EVENT_PAGE_SIZE = 100;

const normalizeDeviceOs = (value?: string | null): DeviceOs => {
  switch (value) {
    case 'windows':
      return 'windows';
    case 'macos':
    case 'darwin':
      return 'macos';
    case 'linux':
      return 'linux';
    default:
      return 'windows';
  }
};

const isKnownOs = (value?: string | null): boolean =>
  value === 'windows' || value === 'macos' || value === 'darwin' || value === 'linux';

const formatDeviceOs = (value: DeviceOs): string => {
  if (value === 'macos') return 'macOS';
  return value.charAt(0).toUpperCase() + value.slice(1);
};

const mapProcess = (proc: ApiProcess): Process => ({
  pid: proc.pid,
  name: proc.name,
  user: proc.user,
  cpuPercent: Number(proc.cpuPercent ?? 0),
  memoryMb: Number(proc.memoryMB ?? proc.memoryMb ?? 0),
  commandLine: proc.commandLine ?? '',
  startTime: proc.startTime,
  threads: proc.threads,
  parentPid: proc.parentPid ?? undefined,
  priority: proc.priority
});

const mapServiceStatus = (status: string): ServiceStatus => {
  switch (status) {
    case 'running':
      return 'Running';
    case 'stopped':
      return 'Stopped';
    case 'paused':
      return 'Paused';
    case 'starting':
      return 'Starting';
    case 'stopping':
      return 'Stopping';
    case 'failed':
      return 'Failed';
    default:
      return 'Unknown';
  }
};

const mapStartupType = (value: string): StartupType => {
  switch (value) {
    case 'auto':
      return 'Automatic';
    case 'auto_delayed':
      return 'Automatic (Delayed)';
    case 'manual':
      return 'Manual';
    case 'disabled':
      return 'Disabled';
    case 'masked':
      return 'Masked';
    default:
      return 'Unknown';
  }
};

const mapService = (service: ApiService): WindowsService => ({
  name: service.name,
  displayName: service.displayName,
  status: mapServiceStatus(service.status),
  startupType: mapStartupType(service.startType),
  account: service.account,
  description: service.description,
  path: service.path,
  dependencies: service.dependencies
});

const mapEventLevel = (level?: string): EventLevel => {
  switch ((level ?? '').toLowerCase()) {
    case 'information':
      return 'Information';
    case 'warning':
      return 'Warning';
    case 'error':
      return 'Error';
    case 'critical':
      return 'Critical';
    case 'verbose':
      return 'Verbose';
    default:
      return 'Unknown';
  }
};

const mapEventLog = (log: ApiEventLog): EventLog => ({
  name: log.name,
  displayName: log.displayName,
  recordCount: log.recordCount,
  lastWriteTime: log.lastWriteTime
});

const mapEventEntry = (entry: ApiEventEntry, logName: string): EventLogEntry => ({
  recordId: String(entry.recordId),
  logName,
  level: mapEventLevel(entry.level),
  levelText: entry.levelText,
  // The agent writes year 1 for a time it could not read.
  timeCreated: entry.timeCreated.startsWith('0001-') ? '' : entry.timeCreated,
  source: entry.source,
  eventId: entry.eventId,
  message: entry.message,
  taskCategory: entry.category,
  userId: entry.user ?? undefined,
  computerName: entry.computer,
  rawXml: entry.rawXml
});

const normalizeTaskStatus = (state?: string): TaskStatus => {
  switch (state) {
    case 'ready':
    case 'running':
    case 'disabled':
    case 'queued':
      return state;
    default:
      return 'unknown';
  }
};

/** Windows gives a task that never ran this date. */
const NEVER_RAN = '1999-11-30T00:00:00';

const mapTaskSummary = (task: ApiTask): ScheduledTask => {
  const folder = task.path.split('\\').slice(0, -1).join('\\') || '\\';
  return {
    name: task.name,
    path: task.path,
    folder,
    status: normalizeTaskStatus(task.state),
    lastRun: task.lastRunTime && !task.lastRunTime.startsWith(NEVER_RAN) ? task.lastRunTime : undefined,
    lastResult: task.lastRunResult ?? undefined,
    nextRun: task.nextRunTime ?? undefined,
    author: task.author,
    description: task.description,
    triggers: (task.triggers ?? []).map(({ type, schedule }) => ({ type, schedule }))
  };
};

const mapTaskDetails = (task: ApiTask): TaskDetails => ({
  ...mapTaskSummary(task),
  triggers: (task.triggers ?? []).map((trigger) => ({
    type: trigger.type,
    schedule: trigger.schedule,
    enabled: trigger.enabled
  })),
  // The device's own word for the kind of action: only `execute` starts a program.
  actions: (task.actions ?? []).map(({ type, path, arguments: args }) => ({ type, path, arguments: args }))
});

const mapTaskHistoryLevel = (level?: string): TaskHistory['level'] => {
  switch ((level ?? '').toLowerCase()) {
    case 'error':
    case 'critical':
      return 'error';
    case 'warning':
      return 'warning';
    default:
      return 'info';
  }
};

const mapTaskHistoryEntry = (entry: ApiTaskHistory): TaskHistory => ({
  id: String(entry.id),
  eventId: Number(entry.eventId ?? 0),
  timestamp: entry.timestamp ?? '',
  level: mapTaskHistoryLevel(entry.level),
  message: entry.message ?? '',
  ...(entry.resultCode === undefined ? {} : { resultCode: Number(entry.resultCode) })
});

// A registry edit asks the device twice, 30 seconds each at most. A request that
// gave up earlier would call a value unwritten that the device then writes.
const REGISTRY_WRITE_TIMEOUT_MS = 75_000;

const registryWriteSignal = () => AbortSignal.timeout(REGISTRY_WRITE_TIMEOUT_MS);

/** What the device itself said, in its own words: the code alone would only say that it refused. */
const DEVICE_REASON_CODES: ReadonlySet<string> = new Set(['AGENT_EXECUTION_FAILED', 'AGENT_COMMAND_REJECTED', 'PATH_NOT_FOUND', 'PATH_CONFLICT']);
const deviceReason = (code: string, _message: string, body?: unknown): string | undefined => {
  const raw = body && typeof body === 'object' ? (body as Record<string, unknown>).error : undefined;
  return DEVICE_REASON_CODES.has(code) && typeof raw === 'string' && raw.length > 0 ? raw : undefined;
};

/** The agent's words for a process that ended before it was told to. */
const processIsGone = (body: unknown): boolean => {
  const raw = body && typeof body === 'object' ? (body as Record<string, unknown>).error : undefined;
  return typeof raw === 'string' && /process does not exist|process already finished|no such process/i.test(raw);
};

/** For `runAction`: `deviceWrite` tells an outcome that nobody knows, in its own words. */
const outcomeUnknown = (status: number, _code: string | undefined, body?: unknown) => isUnverifiedWrite(status, body);

/** Turns an outcome nobody knows into `UnverifiedOperationError`, so that it is never told as a plain failure. */
async function deviceWrite(unverified: string, write: () => Promise<unknown>): Promise<void> {
  try {
    await write();
  } catch (err) {
    if (!(err instanceof ActionError) || !isUnverifiedWrite(err.status, err.body)) throw err;
    showToast({ type: 'error', message: unverified });
    throw new UnverifiedOperationError(unverified);
  }
}

export default function RemoteToolsPage({
  deviceId,
  deviceName,
  deviceOs,
  initialTab = 'processes',
  onClose,
  showClose = false
}: RemoteToolsPageProps) {
  usePageHistory();
  const { t } = useTranslation('remote');
  // Tab selection is persisted in the URL hash (#4512) rather than plain
  // component state, so a browser refresh (or a deep link) lands back on the
  // tab the user was on instead of always resetting to Processes — same
  // pattern as DeviceDetails.tsx / DnsSecurityPage.tsx (CLAUDE.md "URL State
  // in Components": hash, not query params). `useHashTab` is SSR-safe: the
  // first render uses `initialTab` and the hash is adopted post-mount.
  const [activeTab, setActiveTabState] = useHashTab<ToolTab>(VALID_TABS, initialTab);
  const [resolvedDeviceName, setResolvedDeviceName] = useState(deviceName);
  const [resolvedDeviceOs, setResolvedDeviceOs] = useState<DeviceOs>(normalizeDeviceOs(deviceOs));
  // The system in words. Null until it is known: the props may hold a
  // placeholder (the terminal address knows only the id).
  const [deviceOsLabel, setDeviceOsLabel] = useState<string | null>(null);
  const [deviceError, setDeviceError] = useState<LoadError | null>(null);
  /** Who the device is, once it has been read. */
  const [deviceRecord, setDeviceRecord] = useState<Pick<DeviceApiResponse, 'displayName' | 'hostname' | 'orgId' | 'orgName'> | null>(null);
  const [isHeadless, setIsHeadless] = useState(false);
  const [desktopAccess, setDesktopAccess] = useState<DesktopAccessState | null>(null);
  const [remoteAccessPolicy, setRemoteAccessPolicy] = useState<RemoteAccessPolicy | null>(null);
  const [helperLifecycleMode, setHelperLifecycleMode] = useState<'always-on' | 'on-demand' | null>(null);
  const [remoteTools, setRemoteTools] = useState<{ providers: RemoteToolOption[]; defaultProviderId: string | null; noDefaultTool: boolean }>({
    providers: [],
    defaultProviderId: null,
    noDefaultTool: false,
  });

  // Each list counts as loading from the start: until its first read nothing is
  // known, and a "0" would be a claim.
  // Process state
  const [processes, setProcesses] = useState<Process[]>([]);
  const [processLoading, setProcessLoading] = useState(true);
  // Reason the last process-list fetch failed, or null. Kept separate from
  // `processes` because an empty list and a failed fetch must not render the
  // same thing (#4935).
  const [processError, setProcessError] = useState<string | null>(null);

  // Services state
  const [services, setServices] = useState<WindowsService[]>([]);
  const [serviceLoading, setServiceLoading] = useState(true);
  // Reason the last service-list fetch failed, or null — same "don't render
  // an offline device as an empty list" contract as `processError` (#4935).
  const [serviceError, setServiceError] = useState<string | null>(null);

  // Agent restart polling state
  const [agentRestarting, setAgentRestarting] = useState(false);
  /** The page stopped waiting for a restarted agent, and has not heard from the device since.
   *  `unread`: not one request for the status of the device was answered, so nothing is known of the agent. */
  const [restartGaveUp, setRestartGaveUp] = useState<false | 'silent' | 'unread'>(false);
  /** How many processes the device has; null when it did not say. */
  const [processTotal, setProcessTotal] = useState<number | null>(null);
  const [servicesCut, setServicesCut] = useState(false);
  const restartPollRef = useRef<{ interval: ReturnType<typeof setInterval>; timeout: ReturnType<typeof setTimeout> } | null>(null);

  // Event logs state
  const [eventLogs, setEventLogs] = useState<EventLog[]>([]);
  const [eventLoading, setEventLoading] = useState(true);
  const [eventLogError, setEventLogError] = useState<string | null>(null);

  // Scheduled tasks state
  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [taskLoading, setTaskLoading] = useState(true);
  const [taskError, setTaskError] = useState<string | null>(null);
  // The device has tasks it did not list.
  const [tasksCut, setTasksCut] = useState(false);

  // Once opened the terminal stays, hidden behind the other tabs, so its session goes on.
  // Another device starts without one.
  const [terminalOpenedFor, setTerminalOpenedFor] = useState<string | null>(null);
  const terminalOpened = terminalOpenedFor === deviceId;
  const [terminalRunning, setTerminalRunning] = useState(false);
  // In the first render the tab is still the page's own first one; the address
  // can name another. Only then is it known whether the terminal is wanted.
  const [addressRead, setAddressRead] = useState(false);
  useLayoutEffect(() => setAddressRead(true), []);
  const terminalShown = addressRead && activeTab === 'terminal';
  useEffect(() => {
    if (terminalShown) setTerminalOpenedFor(deviceId);
  }, [terminalShown, deviceId]);

  const isWindows = resolvedDeviceOs === 'windows';
  const desktopMaturity = maturityForOs(resolvedDeviceOs);
  const availableTabs = tabs.filter(tab => !tab.windowsOnly || isWindows);
  // Until the device is read the name can be a placeholder.
  const readDeviceName = deviceRecord ? resolvedDeviceName : undefined;
  const shouldShowClose = showClose || Boolean(onClose);

  // Reflect tab clicks into the URL hash (CLAUDE.md "URL State in
  // Components") — matches DnsSecurityPage.tsx's switchTab.
  const switchTab = useCallback((tab: ToolTab) => {
    window.location.hash = tab;
    setActiveTabState(tab);
  }, [setActiveTabState]);

  // A hash can restore a windows-only tab (bookmarked/shared link, or a stale
  // fragment left over from a different device) for a device that turns out
  // not to be Windows. `availableTabs` below already hides that tab's button
  // and none of the tab-content branches render for it, so without this the
  // page would silently show no active tab and an empty content pane — the
  // hash gives that state a second, unguarded path that clicking a tab button
  // never could. Reset to the always-available Processes tab when that
  // happens, and reflect the correction into the hash too.
  useEffect(() => {
    const tabDef = tabs.find(tab => tab.id === activeTab);
    if (tabDef?.windowsOnly && !isWindows) {
      switchTab('processes');
    }
  }, [activeTab, isWindows, switchTab]);

  const handleClose = useCallback(() => {
    if (onClose) {
      onClose();
      return;
    }
    // Navigate deterministically back to the device's detail page (the only
    // entry point to this page). Using window.history.back() was unreliable:
    // after the user clicked around, intermediate SPA history entries meant
    // "back" landed inside Remote Tools instead of leaving it.
    void navigateTo(`/devices/${deviceId}`);
  }, [onClose, deviceId]);

  useEffect(() => {
    setResolvedDeviceOs(normalizeDeviceOs(deviceOs));
  }, [deviceOs]);

  // #5250 — pulled out of the mount-only effect below so it can also be
  // invoked from the live-update paths (device.updated event, tab
  // visibility regain) without duplicating the fetch/parse logic. A ref
  // tracks mount state across every caller, not just the initial effect.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchDevice = useCallback(async () => {
    try {
      const response = await fetchWithAuth(`/devices/${deviceId}`);
      if (!response.ok) {
        console.error(`[RemoteToolsPage] Failed to load device info: HTTP ${response.status}`);
        // #5250 — this fetch is now a load-bearing live-update path (the
        // desktopAccess event's "value not in payload" fallback, and the
        // visibility-regain refetch below), not just a one-shot mount call.
        // A silent failure here reproduces the exact staleness this fix
        // closes, with nothing in telemetry to show it happened.
        Sentry.captureMessage('RemoteToolsPage failed to refresh device info', {
          level: 'warning',
          extra: { deviceId, status: response.status },
        });
        const body: unknown = await response.json().catch(() => null);
        if (mountedRef.current) setDeviceError(loadErrorFromStatus(response.status, body));
        return;
      }
      const data: DeviceApiResponse = await response.json();
      if (!mountedRef.current) return;
      setResolvedDeviceName(data.displayName || data.hostname || deviceName);
      setResolvedDeviceOs(normalizeDeviceOs(data.osType));
      setDeviceOsLabel(isKnownOs(data.osType) ? formatDeviceOs(normalizeDeviceOs(data.osType)) : null);
      setDeviceError(null);
      setDeviceRecord({ displayName: data.displayName, hostname: data.hostname, orgId: data.orgId, orgName: data.orgName });
      setIsHeadless(data.isHeadless === true);
      setDesktopAccess(data.desktopAccess ?? null);
      setRemoteAccessPolicy(data.remoteAccessPolicy ?? null);
      setHelperLifecycleMode(data.helperLifecycleMode ?? null);
      setRemoteTools({
        providers: Array.isArray(data.remoteAccessProviders) ? data.remoteAccessProviders : [],
        defaultProviderId: data.remoteAccessDefaultProviderId ?? null,
        noDefaultTool: hasNoDefaultTool(data),
      });
    } catch (error) {
      console.error('Failed to load device info:', error);
      Sentry.captureException(error, { extra: { deviceId } });
      if (mountedRef.current) setDeviceError(loadErrorFromThrown(error));
    }
  }, [deviceId, deviceName]);

  useEffect(() => {
    fetchDevice();
  }, [fetchDevice]);

  // #5250 — Remote Tools previously only ever fetched device access state
  // once on mount, so a helper recovering (or dropping) while this page
  // stayed open left Connect Desktop stuck on its stale gray/lit state until
  // the operator navigated away and back. Two live-update paths, same as the
  // Overview page's device.updated subscription:
  //  1. The heartbeat now publishes `device.updated` with
  //     `fields: ['desktopAccess']` when the reported value changes
  //     (apps/api/src/routes/agents/heartbeat.ts) — apply it directly rather
  //     than round-tripping through another fetch.
  //  2. A tab regaining visibility (operator switches back to this browser
  //     tab/window) refetches once, covering the case where the socket was
  //     disconnected while backgrounded.
  const handleDeviceUpdatedEvent = useCallback(
    (event: { type: string; payload: Record<string, unknown> }) => {
      if (event.type !== 'device.updated') return;
      if (event.payload.deviceId !== deviceId) return;
      const fields = event.payload.fields as string[] | undefined;
      if (!fields?.includes('desktopAccess')) return;
      const nextDesktopAccess = event.payload.desktopAccess as DesktopAccessState | null | undefined;
      if (nextDesktopAccess !== undefined) {
        setDesktopAccess(nextDesktopAccess);
      } else {
        // Payload didn't carry the value (older API build) — fall back to a
        // full refetch so we still pick up the change.
        fetchDevice();
      }
    },
    [deviceId, fetchDevice],
  );

  const { subscribe } = useEventStream({ onEvent: handleDeviceUpdatedEvent });

  useEffect(() => {
    subscribe(['device.updated']);
  }, [subscribe]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        fetchDevice();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [fetchDevice]);

  // Cleanup restart polling on unmount
  useEffect(() => {
    return () => {
      if (restartPollRef.current) {
        clearInterval(restartPollRef.current.interval);
        clearTimeout(restartPollRef.current.timeout);
      }
    };
  }, []);

  // Process API calls
  const processSeq = useRef(0);
  const fetchProcesses = useCallback(async () => {
    // An older answer never replaces a newer one.
    const seq = ++processSeq.current;
    setProcessLoading(true);
    try {
      const res = await fetchSystemTools(`/system-tools/devices/${deviceId}/processes?limit=500`, {}, systemToolsTimeoutMs(60));
      if (!res.ok) {
        // An offline device answers 503 with
        // `{ error: 'The device is offline.', code: 'DEVICE_OFFLINE' }`
        // (apps/api/src/routes/systemTools/fileBrowserHelpers.ts). Discarding
        // that body and logging in the catch below is what made this tab read
        // "Processes 0 / No Data" — indistinguishable from a genuinely idle
        // box (#4935). Keep the server's reason so the pane says why.
        const body = await res.json().catch(() => null);
        throw new Error(extractApiError(body, t('remoteToolsPage.errors.fetchProcesses')));
      }
      const json = await res.json();
      if (seq !== processSeq.current) return;
      const data: ApiProcess[] = Array.isArray(json.data) ? json.data : [];
      setProcesses(data.map(mapProcess));
      setProcessTotal(typeof json.meta?.total === 'number' ? json.meta.total : null);
      setProcessError(null);
    } catch (err) {
      if (seq !== processSeq.current) return;
      console.error('Failed to fetch processes:', err);
      // Drop any rows from an earlier successful fetch: leaving them beside the
      // error banner would show a stale list as if it were current.
      setProcesses([]);
      setProcessError(
        err instanceof Error ? err.message : t('remoteToolsPage.errors.fetchProcesses')
      );
    } finally {
      if (seq === processSeq.current) setProcessLoading(false);
    }
  }, [deviceId]);

  const handleKillProcess = useCallback(async (pid: number, name: string) => {
    const ended = async () => {
      // What was wanted is so.
      showToast({ type: 'success', message: t('processManager.alreadyEnded', { name, pid }) });
      await fetchProcesses();
    };
    // The list can be minutes old, and a device gives the number of a process
    // that ended to a new one: ask the device who has it now. Between this
    // answer and the command there stays a moment in which that can change.
    let nameNow: unknown;
    try {
      const res = await fetchSystemTools(`/system-tools/devices/${deviceId}/processes/${pid}`);
      if (res.status === 401) {
        handleSessionExpired();
        throw new ActionError('Unauthorized', 401);
      }
      const body = await res.json();
      if (!res.ok && processIsGone(body)) return await ended();
      nameNow = res.ok ? body?.data?.name : undefined;
      if (typeof nameNow !== 'string' || nameNow === '') throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      if (err instanceof ActionError) throw err;
      console.error('[RemoteToolsPage] The process could not be checked:', err);
      throw new Error(t('processManager.errors.notChecked'), { cause: err });
    }
    if (nameNow !== name) return await ended();

    // Kill / task run-enable-disable / registry writes: runAction toasts the
    // failure (ScheduledTasks only console.error'd it, and the other panels'
    // inline errors can sit behind their confirm dialogs), and the rejection
    // still propagates so the calling panel keeps its dialog open (#3531).
    try {
      await deviceWrite(t('remoteToolsPage.errors.actionUnverified'), () => runAction({
        request: () => fetchSystemTools(`/system-tools/devices/${deviceId}/processes/${pid}/kill`, {
          method: 'POST'
        }),
        errorFallback: t('remoteToolsPage.errors.killProcess'),
        successMessage: t('processManager.toldToEnd', { name, pid }),
        friendly: deviceReason,
        suppressErrorToast: (status, code, body) => outcomeUnknown(status, code, body) || processIsGone(body),
        onUnauthorized: handleSessionExpired,
      }));
    } catch (err) {
      if (err instanceof ActionError && processIsGone(err.body)) {
        return await ended();
      }
      if (err instanceof UnverifiedOperationError) await fetchProcesses();
      throw err;
    }
    await fetchProcesses();
  }, [deviceId, fetchProcesses, t]);

  const handleGetProcess = useCallback(async (pid: number): Promise<Process> => {
    const res = await fetchSystemTools(`/system-tools/devices/${deviceId}/processes/${pid}`);
    if (!res.ok) {
      const json = await res.json();
      throw new Error(json.error || t('remoteToolsPage.errors.processDetails'));
    }
    const json = await res.json();
    return mapProcess(json.data as ApiProcess);
  }, [deviceId]);

  // Services API calls
  const serviceSeq = useRef(0);
  const fetchServices = useCallback(async () => {
    // An older answer never replaces a newer one.
    const seq = ++serviceSeq.current;
    setServiceLoading(true);
    try {
      // Fetch with a high limit; ServicesManager paginates/filters client-side.
      // 500 is the agent's max accepted page size (same as the Processes tab) and
      // covers realistic Windows service counts (the agent caps the list at 512).
      const res = await fetchSystemTools(`/system-tools/devices/${deviceId}/services?limit=500`);
      if (!res.ok) {
        // Same reasoning as fetchProcesses above (#4935): an offline device's
        // 503 body carries `{ error, code: 'DEVICE_OFFLINE' }` — discarding it
        // here made the Services tab read "0 of 0 / No Services Available",
        // indistinguishable from a device that genuinely has none.
        const body = await res.json().catch(() => null);
        throw new Error(extractApiError(body, t('remoteToolsPage.errors.fetchServices')));
      }
      const json = await res.json();
      if (seq !== serviceSeq.current) return;
      const data: ApiService[] = Array.isArray(json.data) ? json.data : [];
      setServices(data.map(mapService));
      // The agent stops counting at its own limit, so this says only that there are more.
      setServicesCut(typeof json.meta?.total === 'number' && json.meta.total > data.length);
      setRestartGaveUp(false);
      setServiceError(null);
    } catch (err) {
      if (seq !== serviceSeq.current) return;
      console.error('Failed to fetch services:', err);
      // Drop any rows from an earlier successful fetch — see fetchProcesses.
      setServices([]);
      setServiceError(
        err instanceof Error ? err.message : t('remoteToolsPage.errors.fetchServices')
      );
    } finally {
      if (seq === serviceSeq.current) setServiceLoading(false);
    }
  }, [deviceId]);

  const handleStartService = useCallback(async (name: string, displayName: string) => {
    try {
      await deviceWrite(t('remoteToolsPage.errors.actionUnverified'), () => runAction({
        request: () => fetchSystemTools(`/system-tools/devices/${deviceId}/services/${encodeURIComponent(name)}/start`, {
          method: 'POST'
        }),
        errorFallback: t('remoteToolsPage.errors.startService'),
        successMessage: t('remoteToolsPage.done.serviceStarted', { service: displayName }),
        friendly: deviceReason,
        suppressErrorToast: outcomeUnknown,
        onUnauthorized: handleSessionExpired,
      }));
    } finally {
      // Re-sync from the server whether the command succeeded or failed, so
      // a failed command never leaves the row showing a stale pre-action
      // status with no indication anything went wrong (#5088).
      await fetchServices();
    }
  }, [deviceId, fetchServices, t]);

  const handleStopService = useCallback(async (name: string, displayName: string) => {
    try {
      await deviceWrite(t('remoteToolsPage.errors.actionUnverified'), () => runAction({
        request: () => fetchSystemTools(`/system-tools/devices/${deviceId}/services/${encodeURIComponent(name)}/stop`, {
          method: 'POST'
        }),
        errorFallback: t('remoteToolsPage.errors.stopService'),
        successMessage: t('remoteToolsPage.done.serviceStopped', { service: displayName }),
        friendly: deviceReason,
        suppressErrorToast: outcomeUnknown,
        onUnauthorized: handleSessionExpired,
      }));
    } finally {
      await fetchServices();
    }
  }, [deviceId, fetchServices, t]);

  const handleRestartService = useCallback(async (name: string, displayName: string) => {
    const isAgent = isAgentService(name);

    try {
      await deviceWrite(t('remoteToolsPage.errors.actionUnverified'), () => runAction({
        request: () => fetchSystemTools(
          `/system-tools/devices/${deviceId}/services/${encodeURIComponent(name)}/restart`,
          { method: 'POST' }
        ),
        errorFallback: t('remoteToolsPage.errors.restartService'),
        successMessage: isAgent ? t('remoteToolsPage.done.agentRestarting') : t('remoteToolsPage.done.serviceRestarted', { service: displayName }),
        friendly: deviceReason,
        suppressErrorToast: outcomeUnknown,
        onUnauthorized: handleSessionExpired,
      }));
    } catch (err) {
      // Same re-sync-on-failure rule as start/stop above (#5088).
      await fetchServices();
      throw err;
    }

    if (isAgent) {
      setAgentRestarting(true);
      setRestartGaveUp(false);
      let statusRead = false;
      const interval = setInterval(async () => {
        try {
          const statusRes = await fetchWithAuth(`/devices/${deviceId}`);
          if (statusRes.ok) {
            const data = await statusRes.json();
            statusRead = true;
            if (data.status === 'online') {
              clearInterval(interval);
              if (restartPollRef.current) clearTimeout(restartPollRef.current.timeout);
              restartPollRef.current = null;
              setAgentRestarting(false);
              fetchServices();
            }
          }
        } catch (pollError) {
          console.warn('[RemoteTools] Polling error during agent restart:', pollError);
        }
      }, 3000);
      const timeout = setTimeout(() => {
        clearInterval(interval);
        restartPollRef.current = null;
        setAgentRestarting(false);
        setRestartGaveUp(statusRead ? 'silent' : 'unread');
        console.error('[RemoteTools] Agent restart polling timed out after 60s');
        fetchServices();
      }, 60000);
      restartPollRef.current = { interval, timeout };
    } else {
      await fetchServices();
    }
  }, [deviceId, fetchServices, t]);

  // Event logs API calls
  const fetchEventLogs = useCallback(async () => {
    setEventLoading(true);
    try {
      const res = await fetchSystemTools(`/system-tools/devices/${deviceId}/eventlogs`);
      if (!res.ok) {
        // Same offline-vs-empty distinction as fetchProcesses (#4935).
        const body = await res.json().catch(() => null);
        throw new Error(extractApiError(body, t('remoteToolsPage.errors.fetchEventLogs')));
      }
      const json = await res.json();
      const data: ApiEventLog[] = Array.isArray(json.data) ? json.data : [];
      setEventLogs(data.map(mapEventLog));
      setEventLogError(null);
    } catch (err) {
      console.error('Failed to fetch event logs:', err);
      setEventLogs([]);
      setEventLogError(
        err instanceof Error ? err.message : t('remoteToolsPage.errors.fetchEventLogs')
      );
    } finally {
      setEventLoading(false);
    }
  }, [deviceId]);

  const handleQueryEvents = useCallback(async (logName: string, filter: EventFilter): Promise<EventPage> => {
    const params = new URLSearchParams();
    params.set('limit', String(EVENT_PAGE_SIZE));
    if (filter.levels?.length) params.set('levels', filter.levels.join(',').toLowerCase());
    if (filter.sources?.length) params.set('source', filter.sources[0]);
    if (filter.startDate) params.set('startTime', filter.startDate);
    if (filter.endDate) params.set('endTime', filter.endDate);
    if (filter.eventId !== undefined) params.set('eventId', String(filter.eventId));
    if (filter.beforeRecordId !== undefined) params.set('beforeRecordId', filter.beforeRecordId);

    const res = await fetchSystemTools(`/system-tools/devices/${deviceId}/eventlogs/${encodeURIComponent(logName)}/events?${params}`);
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(extractApiError(body, t('remoteToolsPage.errors.queryEvents')));
    }
    const json = await res.json();
    const data: ApiEventEntry[] = Array.isArray(json.data) ? json.data : [];
    return {
      events: data.map(entry => mapEventEntry(entry, logName)),
      hasMore: json.meta?.hasMore === true,
      filterApplied: json.meta?.filterApplied !== false
    };
  }, [deviceId]);

  const handleGetEvent = useCallback(async (logName: string, recordId: string) => {
    const res = await fetchSystemTools(`/system-tools/devices/${deviceId}/eventlogs/${encodeURIComponent(logName)}/events/${encodeURIComponent(recordId)}`);
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(extractApiError(body, t('remoteToolsPage.errors.eventDetails')));
    }
    const json = await res.json();
    return mapEventEntry(json.data as ApiEventEntry, logName);
  }, [deviceId]);

  // Scheduled tasks API calls
  const taskSeq = useRef(0);
  const fetchTasks = useCallback(async () => {
    // An older answer never replaces a newer one.
    const seq = ++taskSeq.current;
    setTaskLoading(true);
    try {
      const res = await fetchSystemTools(`/system-tools/devices/${deviceId}/tasks?limit=${TASK_LIST_LIMIT}`);
      if (!res.ok) {
        // Same offline-vs-empty distinction as fetchProcesses (#4935).
        const body = await res.json().catch(() => null);
        throw new Error(extractApiError(body, t('remoteToolsPage.errors.fetchTasks')));
      }
      const json = await res.json();
      if (seq !== taskSeq.current) return;
      const data: ApiTask[] = Array.isArray(json.data) ? json.data : [];
      setTasks(data.map(mapTaskSummary));
      const total = typeof json.meta?.total === 'number' ? json.meta.total : data.length;
      // `truncated` alone may also mean one long text that was shortened.
      setTasksCut(total > data.length || (json.meta?.truncated === true && total >= TASK_LIST_LIMIT));
      setTaskError(null);
    } catch (err) {
      if (seq !== taskSeq.current) return;
      console.error('Failed to fetch tasks:', err);
      setTasks([]);
      setTasksCut(false);
      setTaskError(
        err instanceof Error ? err.message : t('remoteToolsPage.errors.fetchTasks')
      );
    } finally {
      if (seq === taskSeq.current) setTaskLoading(false);
    }
  }, [deviceId]);

  const handleRunTask = useCallback(async (path: string, name: string) => {
    try {
      await deviceWrite(t('remoteToolsPage.errors.actionUnverified'), () => runAction({
        request: () => fetchSystemTools(`/system-tools/devices/${deviceId}/tasks/${encodeURIComponent(path)}/run`, {
          method: 'POST'
        }),
        errorFallback: t('remoteToolsPage.errors.runTask'),
        successMessage: t('remoteToolsPage.done.taskStarted', { task: name }),
        friendly: deviceReason,
        suppressErrorToast: outcomeUnknown,
        onUnauthorized: handleSessionExpired,
      }));
    } catch (err) {
      if (err instanceof UnverifiedOperationError) await fetchTasks();
      throw err;
    }
    await fetchTasks();
  }, [deviceId, fetchTasks, t]);

  const handleSelectTask = useCallback(async (path: string): Promise<TaskDetails> => {
    const res = await fetchSystemTools(`/system-tools/devices/${deviceId}/tasks/${encodeURIComponent(path)}`);
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(extractApiError(body, t('remoteToolsPage.errors.taskDetails')));
    }
    const json = await res.json();
    const details = mapTaskDetails(json.data as ApiTask);
    // The buttons beside these details act on the task that was chosen.
    if (details.path.toLowerCase() !== path.toLowerCase()) {
      throw new Error(t('remoteToolsPage.errors.otherTask'));
    }
    return details;
  }, [deviceId]);

  const handleGetTaskHistory = useCallback(async (path: string): Promise<TaskHistory[]> => {
    const res = await fetchSystemTools(`/system-tools/devices/${deviceId}/tasks/${encodeURIComponent(path)}/history?limit=100`);
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(extractApiError(body, t('remoteToolsPage.errors.taskHistory')));
    }
    const json = await res.json();
    const data: ApiTaskHistory[] = Array.isArray(json.data) ? json.data : [];
    return data.map(mapTaskHistoryEntry);
  }, [deviceId]);

  const handleEnableTask = useCallback(async (path: string, name: string) => {
    try {
      await deviceWrite(t('remoteToolsPage.errors.actionUnverified'), () => runAction({
        request: () => fetchSystemTools(`/system-tools/devices/${deviceId}/tasks/${encodeURIComponent(path)}/enable`, {
          method: 'POST'
        }),
        errorFallback: t('remoteToolsPage.errors.enableTask'),
        successMessage: t('remoteToolsPage.done.taskEnabled', { task: name }),
        friendly: deviceReason,
        suppressErrorToast: outcomeUnknown,
        onUnauthorized: handleSessionExpired,
      }));
    } catch (err) {
      if (err instanceof UnverifiedOperationError) await fetchTasks();
      throw err;
    }
    await fetchTasks();
  }, [deviceId, fetchTasks, t]);

  const handleDisableTask = useCallback(async (path: string, name: string) => {
    try {
      await deviceWrite(t('remoteToolsPage.errors.actionUnverified'), () => runAction({
        request: () => fetchSystemTools(`/system-tools/devices/${deviceId}/tasks/${encodeURIComponent(path)}/disable`, {
          method: 'POST'
        }),
        errorFallback: t('remoteToolsPage.errors.disableTask'),
        successMessage: t('remoteToolsPage.done.taskDisabled', { task: name }),
        friendly: deviceReason,
        suppressErrorToast: outcomeUnknown,
        onUnauthorized: handleSessionExpired,
      }));
    } catch (err) {
      if (err instanceof UnverifiedOperationError) await fetchTasks();
      throw err;
    }
    await fetchTasks();
  }, [deviceId, fetchTasks, t]);

  const handleGetRegistryKeys = useCallback(async (hive: string, path: string) => {
    const params = new URLSearchParams({ hive, path });
    const res = await fetchSystemTools(`/system-tools/devices/${deviceId}/registry/keys?${params}`);
    if (!res.ok) {
      const json = await res.json();
      throw new Error(apiErrorMessage(json, t('remoteToolsPage.errors.registryKeys')));
    }
    const json = await res.json();
    const data: Array<{ name: string; path: string; subKeyCount?: number }> = Array.isArray(json.data) ? json.data : [];
    const items = data.map((entry) => {
      const normalizedPath = entry.path.startsWith(`${hive}\\`)
        ? entry.path.slice(hive.length + 1)
        : entry.path;
      return {
        name: entry.name,
        path: normalizedPath,
        hasChildren: (entry.subKeyCount ?? 0) > 0
      };
    });
    return { items, truncated: json.truncated === true };
  }, [deviceId]);

  const handleGetRegistryValues = useCallback(async (hive: string, path: string) => {
    const params = new URLSearchParams({ hive, path });
    const res = await fetchSystemTools(`/system-tools/devices/${deviceId}/registry/values?${params}`);
    if (!res.ok) {
      const json = await res.json();
      throw new Error(apiErrorMessage(json, t('remoteToolsPage.errors.registryValues')));
    }
    const json = await res.json();
    const items: RegistryValue[] = Array.isArray(json.data) ? json.data : [];
    return { items, truncated: json.truncated === true };
  }, [deviceId]);

  const handleSetRegistryValue = useCallback(async (hive: string, path: string, name: string, type: string, data: unknown, expected: RegistryExpectedValue | null) => {
    await deviceWrite(t('remoteToolsPage.errors.registryUnverified'), () => runAction({
      request: () => fetchSystemTools(`/system-tools/devices/${deviceId}/registry/value`, {
        method: 'PUT',
        signal: registryWriteSignal(),
        body: JSON.stringify({ hive, path, name, type, data, expected })
      }),
      errorFallback: t('remoteToolsPage.errors.setRegistryValue'),
      suppressErrorToast: outcomeUnknown,
      onUnauthorized: handleSessionExpired,
      friendly: (code) => ({
        registry_value_changed: t('remoteToolsPage.errors.registryValueChanged'),
        registry_value_exists: t('remoteToolsPage.errors.registryValueExists'),
        registry_value_not_exact: t('registryEditor.notExactReason'),
        registry_list_not_exact: t('remoteToolsPage.errors.registryListNotExact'),
      })[code],
    }));
  }, [deviceId]);

  const handleDeleteRegistryValue = useCallback(async (hive: string, path: string, name: string, expected: RegistryShownValue) => {
    const params = new URLSearchParams({ hive, path, name });
    await deviceWrite(t('remoteToolsPage.errors.registryUnverified'), () => runAction({
      request: () => fetchSystemTools(`/system-tools/devices/${deviceId}/registry/value?${params}`, {
        method: 'DELETE',
        signal: registryWriteSignal(),
        body: JSON.stringify({ expected }),
      }),
      errorFallback: t('remoteToolsPage.errors.deleteRegistryValue'),
      suppressErrorToast: outcomeUnknown,
      onUnauthorized: handleSessionExpired,
      friendly: (code) => code === 'registry_value_changed' ? t('remoteToolsPage.errors.registryValueChangedDelete') : undefined,
    }));
  }, [deviceId]);

  const handleCreateRegistryKey = useCallback(async (hive: string, path: string) => {
    let existed = false;
    await deviceWrite(t('remoteToolsPage.errors.registryUnverified'), async () => {
      const answer = await runAction<{ existed?: boolean } | undefined>({
        request: () => fetchSystemTools(`/system-tools/devices/${deviceId}/registry/key`, {
          method: 'POST',
          signal: registryWriteSignal(),
          body: JSON.stringify({ hive, path })
        }),
        errorFallback: t('remoteToolsPage.errors.createRegistryKey'),
        suppressErrorToast: outcomeUnknown,
        onUnauthorized: handleSessionExpired,
      });
      existed = answer?.existed === true;
    });
    if (existed) {
      const message = t('remoteToolsPage.errors.registryKeyExists');
      showToast({ type: 'error', message });
      throw new ActionError(message, 409, 'registry_key_exists');
    }
  }, [deviceId]);

  const handleDeleteRegistryKey = useCallback(async (hive: string, path: string) => {
    const params = new URLSearchParams({ hive, path });
    await deviceWrite(t('remoteToolsPage.errors.registryUnverified'), () => runAction({
      request: () => fetchSystemTools(`/system-tools/devices/${deviceId}/registry/key?${params}`, {
        method: 'DELETE',
        signal: registryWriteSignal(),
      }),
      errorFallback: t('remoteToolsPage.errors.deleteRegistryKey'),
      suppressErrorToast: outcomeUnknown,
      onUnauthorized: handleSessionExpired,
    }));
  }, [deviceId]);

  // Load data on tab change
  useEffect(() => {
    switch (activeTab) {
      case 'processes':
        fetchProcesses();
        break;
      case 'services':
        fetchServices();
        break;
      case 'eventlog':
        if (isWindows) fetchEventLogs();
        break;
      case 'tasks':
        if (isWindows) fetchTasks();
        break;
    }
  }, [activeTab, isWindows, fetchProcesses, fetchServices, fetchEventLogs, fetchTasks]);

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      <div data-testid="remote-tools-header" className="flex flex-wrap items-center justify-between gap-3 border-b bg-card px-6 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <Monitor className="h-5 w-5 shrink-0 text-primary" />
          <div className="min-w-0">
            <h1 className="text-lg font-semibold">{t('remoteToolsPage.title')}</h1>
            {deviceRecord ? (
              <RemoteDeviceLine deviceId={deviceId} {...deviceRecord} fallback={resolvedDeviceName}>
                {deviceOsLabel && <span>({deviceOsLabel})</span>}
              </RemoteDeviceLine>
            ) : !deviceError && (
              <p className="text-sm text-muted-foreground wrap-break-word">{resolvedDeviceName}</p>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {desktopMaturity && <MaturityBadge feature={desktopMaturity} />}
          <ConnectDesktopButton
            deviceId={deviceId}
            isHeadless={isHeadless}
            desktopAccess={desktopAccess}
            remoteAccessPolicy={remoteAccessPolicy}
            helperLifecycleMode={helperLifecycleMode}
            remoteAccessProviders={remoteTools.providers}
            remoteAccessDefaultProviderId={remoteTools.defaultProviderId}
            noDefaultTool={remoteTools.noDefaultTool}
          />
          {shouldShowClose && (
            <button
              onClick={handleClose}
              className="rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:bg-muted"
          >
            {t('common:actions.close')}
          </button>
          )}
        </div>
      </div>

      <StateRegion label={t('remoteToolsPage.deviceRegion')}>
        {deviceError && (
          <div className="border-b px-6 py-3">
            <ErrorState
              size="sm"
              kind={deviceError.kind === 'timeout' ? 'timeout' : 'error'}
              title={t('remoteToolsPage.errors.device')}
              message={deviceError.message}
              onRetry={deviceError.retryable ? () => void fetchDevice() : undefined}
              testId="remote-tools-device-error"
            />
          </div>
        )}
      </StateRegion>

      {/* Tab Navigation */}
      <div className="flex shrink-0 gap-1 overflow-x-auto border-b bg-muted/30 px-4">
        {availableTabs.map(tab => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => switchTab(tab.id)}
              className={`flex shrink-0 items-center gap-2 border-b-2 px-4 py-3 text-sm font-medium transition-colors ${
                isActive
                  ? 'border-primary text-primary'
                  : 'border-transparent text-muted-foreground hover:border-border hover:text-foreground'
              }`}
            >
              <Icon className="h-4 w-4" />
              {t(/* i18n-dynamic */ `remoteToolsPage.tabs.${tab.id}`)}
              {tab.id === 'terminal' && terminalRunning && (
                <span className="h-2 w-2 rounded-full bg-success" title={t('remoteToolsPage.terminalRunning')}>
                  <span className="sr-only">{t('remoteToolsPage.terminalRunning')}</span>
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Policy blocked banner */}
      {remoteAccessPolicy?.remoteTools === false && (
        <div className="mx-4 mt-4 flex items-center gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 dark:border-amber-800 dark:bg-amber-950">
          <ShieldOff className="h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
          <div>
            <p className="text-sm font-medium text-amber-800 dark:text-amber-300">
              {t('remoteToolsPage.policyDisabledTitle')}
            </p>
            <p className="text-xs text-amber-700 dark:text-amber-400">
              {remoteAccessPolicy.policyName
                ? t('remoteToolsPage.policyDisabledNamed', { name: remoteAccessPolicy.policyName })
                : t('remoteToolsPage.policyDisabled')}
            </p>
          </div>
        </div>
      )}

      {/* Tool Content */}
      <div data-testid="remote-tools-pane" className="flex min-h-0 flex-1 flex-col overflow-auto p-6">
        {activeTab === 'processes' && (
          <ProcessManager
            deviceId={deviceId}
            deviceName={readDeviceName}
            processes={processes}
            loading={processLoading}
            loadError={processError}
            totalOnDevice={processTotal}
            onRefresh={fetchProcesses}
            onKillProcess={handleKillProcess}
            onGetProcess={handleGetProcess}
          />
        )}
        {activeTab === 'services' && agentRestarting && (
          <div className="mb-4 flex items-center gap-3 rounded-md border border-blue-500/40 bg-blue-500/10 p-4">
            <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
            <div>
              <h3 className="font-medium text-blue-700">{t('remoteToolsPage.agentRestartingTitle')}</h3>
              <p className="text-sm text-blue-600">
                {t('remoteToolsPage.agentRestartingDescription')}
              </p>
            </div>
          </div>
        )}
        {activeTab === 'services' && restartGaveUp && (
          <div role="alert" data-testid="agent-restart-gave-up" className="mb-4 rounded-md border border-warning/40 bg-warning/10 p-4">
            <h3 className="font-medium">{t('remoteToolsPage.restartGaveUp.title')}</h3>
            <p className="text-sm text-muted-foreground">
              {restartGaveUp === 'unread' ? t('remoteToolsPage.restartGaveUp.statusUnread') : t('remoteToolsPage.restartGaveUp.body')}
            </p>
          </div>
        )}
        {activeTab === 'services' && (
          <ServicesManager
            deviceId={deviceId}
            deviceName={readDeviceName}
            deviceOs={resolvedDeviceOs}
            services={services}
            loading={serviceLoading}
            loadError={serviceError}
            cut={servicesCut}
            onRefresh={fetchServices}
            onStartService={handleStartService}
            onStopService={handleStopService}
            onRestartService={handleRestartService}
          />
        )}
        {activeTab === 'registry' && isWindows && (
          <RegistryEditor
            deviceId={deviceId}
            deviceName={resolvedDeviceName}
            onGetKeys={handleGetRegistryKeys}
            onGetValues={handleGetRegistryValues}
            onSetValue={handleSetRegistryValue}
            onDeleteValue={handleDeleteRegistryValue}
            onCreateKey={handleCreateRegistryKey}
            onDeleteKey={handleDeleteRegistryKey}
          />
        )}
        {activeTab === 'eventlog' && isWindows && (
          <EventViewer
            deviceId={deviceId}
            deviceName={resolvedDeviceName}
            logs={eventLogs}
            loading={eventLoading}
            loadError={eventLogError}
            onReloadLogs={fetchEventLogs}
            onQueryEvents={handleQueryEvents}
            onGetEvent={handleGetEvent}
          />
        )}
        {activeTab === 'tasks' && isWindows && (
          <ScheduledTasks
            deviceId={deviceId}
            deviceName={readDeviceName}
            tasks={tasks}
            cut={tasksCut}
            loading={taskLoading}
            loadError={taskError}
            onRefresh={fetchTasks}
            onSelectTask={handleSelectTask}
            onGetHistory={handleGetTaskHistory}
            onRunTask={handleRunTask}
            onEnableTask={handleEnableTask}
            onDisableTask={handleDisableTask}
          />
        )}
        {(terminalOpened || terminalShown) && (
          <div
            key={deviceId}
            hidden={!terminalShown}
            className={terminalShown ? 'flex min-h-0 flex-1 flex-col' : undefined}
            data-testid="remote-terminal-pane"
          >
          <RemoteTerminal
            shown={terminalShown}
            onRunningChange={setTerminalRunning}
            deviceId={deviceId}
            deviceHostname={readDeviceName}
            // Without this the terminal's only failure report went nowhere: it
            // calls onError and, before #4152, did nothing else — so a dead
            // terminal was indistinguishable from an idle one. The in-pane
            // retry overlay is the primary signal now; the toast is what makes
            // the failure noticeable if the user is looking elsewhere.
            onError={(msg) => {
              console.error('[RemoteToolsPage] Terminal error:', msg);
              showToast({ type: 'error', message: msg });
            }}
          />
          </div>
        )}
        {activeTab === 'files' && (
          <FileManager
            deviceId={deviceId}
            deviceHostname={resolvedDeviceName}
            initialPath={getInitialFilePath(resolvedDeviceOs)}
            osType={resolvedDeviceOs}
            onError={(msg) => console.error('[RemoteToolsPage] File manager error:', msg)}
          />
        )}
      </div>
    </div>
  );
}
