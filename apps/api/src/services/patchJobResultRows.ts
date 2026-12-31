// What the results of a patch job say, which of them a list shows, and in what
// order. Pure: `patchJobResultsRead.ts` reads the rows. The browser has the same
// rules for a server that sends no pages (`components/patches/patchJobResults.ts`).

/** The states of a listed result, the ones to look at first. `other` is a status without a state of its own. */
export const PATCH_JOB_RESULT_STATES = ['failed', 'restartHeld', 'restartNeeded', 'other', 'running', 'queued', 'pending', 'skipped', 'completed'] as const;
export type PatchJobResultState = (typeof PATCH_JOB_RESULT_STATES)[number];

export const PATCH_JOB_RESULT_SORT_KEYS = ['device', 'patch', 'status', 'started', 'completed'] as const;
export type PatchJobResultSortKey = (typeof PATCH_JOB_RESULT_SORT_KEYS)[number];

/** How far the clock of a device may be off: a start this soon after a result says nothing. */
export const RESTART_CLOCK_TOLERANCE_MS = 5 * 60_000;

export interface PatchJobResultFacts {
  id: string;
  deviceId: string;
  deviceHostname: string | null;
  deviceDisplayName: string | null;
  patchId: string | null;
  patchTitle: string | null;
  status: string;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  hasError: boolean;
  rebootRequired: boolean;
  rebootedAt: Date | null;
  restartedAt: Date | null;
  restartHoldReason: string | null;
}

export type ListedPatchJobResult<T extends PatchJobResultFacts> = T & {
  state: PatchJobResultState;
  /** Why the restart of the device was held; the same on each of its rows. */
  deviceRestartHoldReason: string | null;
};

/**
 * The device's summary row (no patch) that exists only to carry a restart hold.
 * It is no result of a patch, so it is listed only for a device without another row.
 */
const isHoldOnly = (row: PatchJobResultFacts): boolean =>
  row.patchId === null && row.restartHoldReason !== null && row.status === 'completed' && !row.hasError && !row.rebootRequired;

/** A device that restarted since is not held any more. */
const holdOf = (row: PatchJobResultFacts): string | null => (row.restartedAt === null ? row.restartHoldReason : null);

function stateOf(row: PatchJobResultFacts): PatchJobResultState {
  if (isHoldOnly(row)) return holdOf(row) === null ? 'completed' : 'restartHeld';
  // A skipped or failed row can carry the flag of an update that was never installed.
  if (row.status === 'completed' && row.rebootRequired && row.rebootedAt === null && row.restartedAt === null) return 'restartNeeded';
  return (PATCH_JOB_RESULT_STATES as readonly string[]).includes(row.status) ? (row.status as PatchJobResultState) : 'other';
}

/** One row for each device and patch, with the held restart of its device. */
export function listedPatchJobResults<T extends PatchJobResultFacts>(rows: readonly T[]): ListedPatchJobResult<T>[] {
  const holds = new Map<string, string>();
  for (const row of rows) {
    const hold = holdOf(row);
    if (hold !== null && !holds.has(row.deviceId)) holds.set(row.deviceId, hold);
  }
  const listed = new Set(rows.filter((row) => !isHoldOnly(row)).map((row) => row.deviceId));
  const results: ListedPatchJobResult<T>[] = [];
  for (const row of rows) {
    if (isHoldOnly(row)) {
      if (listed.has(row.deviceId)) continue;
      listed.add(row.deviceId);
    }
    results.push({ ...row, state: stateOf(row), deviceRestartHoldReason: holds.get(row.deviceId) ?? null });
  }
  return results;
}

/** A held restart is one of the device, so each of its rows is found by it, whatever became of the update. */
const isIn = (row: ListedPatchJobResult<PatchJobResultFacts>, state: PatchJobResultState): boolean =>
  state === row.state || (state === 'restartHeld' && row.deviceRestartHoldReason !== null);

/** How many rows each state finds, and all of them. A device's held restart counts beside the state of the row. */
export function countPatchJobResults(rows: readonly ListedPatchJobResult<PatchJobResultFacts>[]): Record<PatchJobResultState | 'total', number> {
  const counts = PATCH_JOB_RESULT_STATES.map((state) => [state, rows.filter((row) => isIn(row, state)).length] as const);
  return { total: rows.length, ...(Object.fromEntries(counts) as Record<PatchJobResultState, number>) };
}

/** Whether the row is in the list. The search looks in both names of the device and in the title of the patch. */
export function matchesPatchJobResult(
  row: ListedPatchJobResult<PatchJobResultFacts>,
  { states, search }: { states?: readonly PatchJobResultState[]; search?: string },
): boolean {
  if (states && !states.some((state) => isIn(row, state))) return false;
  if (!search) return true;
  const text = search.toLowerCase();
  return [row.deviceDisplayName, row.deviceHostname, row.patchTitle].some((name) => name?.toLowerCase().includes(text));
}

const byText = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

const SORT_VALUE: Record<PatchJobResultSortKey, (row: ListedPatchJobResult<PatchJobResultFacts>) => string | number | null> = {
  device: (row) => row.deviceDisplayName?.trim() || row.deviceHostname?.trim() || row.deviceId,
  patch: (row) => row.patchTitle,
  status: (row) => PATCH_JOB_RESULT_STATES.indexOf(row.state),
  started: (row) => row.startedAt?.getTime() ?? null,
  completed: (row) => row.completedAt?.getTime() ?? null,
};

/** The rows in order, blanks last in both directions. Equal ones keep the order they came in, which the read makes a fixed one. */
export function sortPatchJobResults<R extends ListedPatchJobResult<PatchJobResultFacts>>(rows: readonly R[], key: PatchJobResultSortKey, order: 'asc' | 'desc'): R[] {
  const sign = order === 'asc' ? 1 : -1;
  return rows
    .map((row) => ({ row, value: SORT_VALUE[key](row) }))
    .sort((a, b) => {
      if (a.value === null || b.value === null) return Number(a.value === null) - Number(b.value === null);
      if (typeof a.value === 'number' && typeof b.value === 'number') return sign * (a.value - b.value);
      return sign * byText.compare(String(a.value), String(b.value));
    })
    .map(({ row }) => row);
}

/**
 * When the device last started. The uptime of a heartbeat whose time is known
 * says it best: a reported start can be missing for the last one, and has the
 * clock of the device. The agent's socket moves `lastSeenAt` without a new
 * uptime (`oemUpdates/bootReading.ts`), so the uptime is read at the time of its
 * heartbeat. Without that time it is the newest reported start, and without one
 * of those the uptime at the last contact.
 */
export function lastDeviceStart(
  device: { lastSeenAt: Date | null; uptimeSeconds: number | null; powerReportedAt: string | null },
  reportedStart: Date | null,
): Date | null {
  if (!device.lastSeenAt || device.uptimeSeconds === null) return reportedStart;
  const heartbeat = device.powerReportedAt ? Date.parse(device.powerReportedAt) : Number.NaN;
  if (!Number.isFinite(heartbeat)) return reportedStart ?? new Date(device.lastSeenAt.getTime() - device.uptimeSeconds * 1000);
  const start = Math.min(heartbeat, device.lastSeenAt.getTime()) - device.uptimeSeconds * 1000;
  // The reported start of the same boot does not move with each heartbeat.
  if (reportedStart !== null && Math.abs(reportedStart.getTime() - start) <= RESTART_CLOCK_TOLERANCE_MS) return reportedStart;
  return new Date(start);
}

/** The device's last start when it was after the result, beyond what two clocks may differ; else null. */
export function restartAfter(completedAt: Date | null, lastStart: Date | null): Date | null {
  if (!completedAt || !lastStart) return null;
  return lastStart.getTime() > completedAt.getTime() + RESTART_CLOCK_TOLERANCE_MS ? lastStart : null;
}
