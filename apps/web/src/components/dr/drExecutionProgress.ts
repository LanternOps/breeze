export type ExecutionGroup = {
  id: string;
  name: string;
  sequence: number;
  devices: string[];
  estimatedDurationMinutes: number | null;
};

/**
 * `stopped`: under way when the run ended. `not_run`: the run ended before it
 * started. `unknown`: the run is over and holds no result for it.
 */
export type ProgressStatus = 'pending' | 'running' | 'completed' | 'failed' | 'stopped' | 'not_run' | 'unknown';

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
    return {
      ...group,
      status: shownStatus(storedStatus(result?.status), active),
      error: text(result?.error),
      devices: group.devices.map((id) => {
        const device = deviceResults.get(id);
        return { id, status: shownStatus(storedStatus(device?.status), active), error: text(device?.error), result: device };
      }),
    };
  });
}
