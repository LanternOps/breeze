export type ExecutionGroup = {
  id: string;
  name: string;
  sequence: number;
  devices: string[];
  estimatedDurationMinutes: number | null;
};

/**
 * `stopped`: under way when the run ended. `not_run`: the run ended before it
 * was sent. `maybe_started`: it was sent, or was being sent, when the run ended,
 * and no result came. `unknown`: the run is over and holds no result for it.
 */
export type ProgressStatus =
  'pending' | 'running' | 'completed' | 'failed' | 'stopped' | 'not_run' | 'maybe_started' | 'unknown';

type StoredStatus = 'pending' | 'running' | 'completed' | 'failed';
type RecordBag = Record<string, unknown>;

export type DeviceProgress = {
  id: string;
  status: ProgressStatus;
  error?: string;
  /** The stored result of this device, for step-specific detail. */
  result?: RecordBag;
};

export type GroupProgress = Omit<ExecutionGroup, 'devices'> & {
  status: ProgressStatus;
  error?: string;
  devices: DeviceProgress[];
};

export const isActiveExecution = (status: string): boolean => status === 'pending' || status === 'running';

function storedStatus(value: unknown): StoredStatus | null {
  if (typeof value !== 'string' || !value) return null;
  const status = value.toLowerCase();
  if (status.includes('complete') || status === 'passed') return 'completed';
  if (status.includes('fail') || status === 'aborted' || status === 'cancelled') return 'failed';
  if (status.includes('run') || status.includes('progress')) return 'running';
  // A status this page does not know is no result, not one that never began.
  return status === 'pending' ? 'pending' : null;
}

function shownStatus(stored: StoredStatus | null, active: boolean): ProgressStatus {
  if (active) return stored ?? 'pending';
  if (stored === null) return 'unknown';
  if (stored === 'running') return 'stopped';
  if (stored === 'pending') return 'not_run';
  return stored;
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

function byId(entries: unknown, idKey: string): Map<string, RecordBag> {
  const map = new Map<string, RecordBag>();
  for (const entry of Array.isArray(entries) ? (entries as RecordBag[]) : []) {
    const id = entry?.[idKey] ?? entry?.id;
    if (typeof id === 'string') map.set(id, entry);
  }
  return map;
}

type Dispatch = { groupId?: unknown; deviceId?: unknown; error?: unknown };

/**
 * What an ended run came to for a device whose stored result is still
 * `pending`. The server stores what it sends and the results together, so this
 * is a run of an earlier version. That one stored the results before it sent a
 * group and again some seconds later: a run that ended in between has only the
 * record of the sending. It named the group (`activeGroupId`) before it sent it,
 * so a device of that group without a record may have got its work too.
 */
function unsettledDevice(results: RecordBag | null | undefined, groupId: string, deviceId: string): Pick<DeviceProgress, 'status' | 'error'> {
  const recorded = (key: string) => (Array.isArray(results?.[key]) ? (results[key] as Array<Dispatch | null>) : [])
    .filter((entry): entry is Dispatch => entry?.groupId === groupId);
  const failures = recorded('failedDispatches');
  const failure = failures.find((entry) => entry.deviceId === deviceId);
  if (failure) return { status: 'failed', error: text(failure.error) };
  if ([...recorded('queuedCommands'), ...recorded('queuedRecoveries')].some((entry) => entry.deviceId === deviceId)) {
    return { status: 'maybe_started' };
  }
  // A failure without a device: the group was refused before anything was sent.
  const wasBeingSent = results?.activeGroupId === groupId && !failures.some((entry) => !entry.deviceId);
  return { status: wasBeingSent ? 'maybe_started' : 'not_run' };
}

/** What each recorded group and device came to, only from what was stored for it. */
export function executionProgress(execution: {
  status: string;
  groups?: ExecutionGroup[];
  results?: RecordBag | null;
}): GroupProgress[] {
  const active = isActiveExecution(execution.status);
  const results = byId(execution.results?.groupResults, 'groupId');
  return (execution.groups ?? []).map((group) => {
    const result = results.get(group.id);
    const deviceResults = byId(result?.devices, 'deviceId');
    const devices = group.devices.map((id): DeviceProgress => {
      const device = deviceResults.get(id);
      const shown = { id, status: shownStatus(storedStatus(device?.status), active), error: text(device?.error), result: device };
      if (active || (shown.status !== 'not_run' && shown.status !== 'unknown')) return shown;
      const found = unsettledDevice(execution.results, group.id, id);
      // Nothing was sent: that says as little as before about a device without a result.
      return found.status === 'not_run' ? shown : { ...shown, status: found.status, error: found.error ?? shown.error };
    });
    let status = shownStatus(storedStatus(result?.status), active);
    if (!active && (status === 'not_run' || status === 'unknown')) {
      if (devices.some((device) => device.status === 'maybe_started')) status = 'maybe_started';
      else if (devices.some((device) => device.status === 'failed')) status = 'failed';
    }
    return { ...group, status, error: text(result?.error), devices };
  });
}
