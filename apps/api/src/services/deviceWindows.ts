/**
 * The maintenance window of many devices: the part that is open now, and the
 * next opening (#15454, wave 2a of the deployment windows).
 *
 * Whether a window is open has one source, `isInMaintenanceWindow`. This
 * module only decides WHEN to ask it: its answer can change where an
 * occurrence starts or ends and where the zone's clocks change, nowhere else.
 * Those moments come from the same recurrence helpers the evaluator and
 * `projectNextConfigPolicyWindow` use. The projection itself names one start
 * and one end per occurrence; when clocks go back an occurrence can have two
 * open parts, and here each part counts.
 *
 * Runs in the caller's own DB context, as `checkDeviceMaintenanceWindows` does.
 */
import {
  isInMaintenanceWindow,
  maintenanceNextOccurrenceStart,
  maintenanceOccurrenceStart,
  maintenanceWallClock,
  parseRecurringWindowAnchor,
} from './featureConfigResolver';
import { resolveMaintenanceSettingsForDevices } from './maintenanceWindowBatch';
import { isValidTimeZone, zoneOffsetMs } from './maintenanceWindowProjection';

export interface DeviceWindow {
  /** The open part now, or null. `closesAt` is the end of this part (§2.4). */
  open: { opensAt: Date; closesAt: Date } | null;
  /** The next opening after now, up to 366 days ahead, or null. */
  next: { opensAt: Date; closesAt: Date } | null;
  timezone: string;
  suppressPatching: boolean;
}

type MaintenanceSettings = Parameters<typeof isInMaintenanceWindow>[0];

const SECOND_MS = 1000;
const HOUR_MS = 60 * 60 * SECOND_MS;
const DAY_MS = 24 * HOUR_MS;
const NEXT_OPENING_HORIZON_MS = 366 * DAY_MS;
/** Zones lie between UTC-12 and UTC+14, so digits read as UTC are at most this far from their instant. */
const MAX_OFFSET_MS = 15 * HOUR_MS;
/** Enough to pass an occurrence that lies wholly in a skipped hour. */
const OCCURRENCES_AHEAD = 3;

/** The clock changes of one zone, each UTC day read once. */
function momentsIn(timezone: string): (wall: number) => number[] {
  const offsets = new Map<number, number>();
  const offsetAt = (ms: number): number => {
    const known = offsets.get(ms);
    if (known !== undefined) return known;
    const offset = zoneOffsetMs(new Date(ms), timezone);
    offsets.set(ms, offset);
    return offset;
  };
  const changeOfDay = new Map<number, number | null>();
  /** The first instant of the new offset within the UTC day, or null. */
  const changeIn = (day: number): number | null => {
    const known = changeOfDay.get(day);
    if (known !== undefined) return known;
    let change: number | null = null;
    const after = offsetAt(day + DAY_MS);
    if (offsetAt(day) !== after) {
      let [lo, hi] = [day / SECOND_MS, (day + DAY_MS) / SECOND_MS];
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (offsetAt(mid * SECOND_MS) === after) hi = mid;
        else lo = mid;
      }
      change = hi * SECOND_MS;
    }
    changeOfDay.set(day, change);
    return change;
  };

  /**
   * The instants at which the wall clock can reach, repeat or jump over
   * `wall`: its readings, and the clock changes around them.
   */
  return (wall: number): number[] => {
    const changes: number[] = [];
    const known = new Set<number>();
    for (let day = Math.floor((wall - MAX_OFFSET_MS) / DAY_MS) * DAY_MS; day <= wall + MAX_OFFSET_MS; day += DAY_MS) {
      known.add(offsetAt(day)).add(offsetAt(day + DAY_MS));
      const change = changeIn(day);
      if (change !== null) changes.push(change);
    }
    const readings = [...known]
      // The evaluator compares whole seconds.
      .map((offset) => ({ offset, instant: Math.ceil((wall - offset) / SECOND_MS) * SECOND_MS }))
      .filter(({ offset, instant }) => offsetAt(instant) === offset)
      .map(({ instant }) => instant);
    return [...changes, ...readings];
  };
}

const zoneOf = (stored: MaintenanceSettings): string => (stored.timezone && isValidTimeZone(stored.timezone) ? stored.timezone : 'UTC');

/**
 * Pure: the window that maintenance settings give at `now`. Null when they
 * describe no window, or a "once" window that will not open any more.
 */
export function deviceWindowOf(stored: MaintenanceSettings, now: Date): DeviceWindow | null {
  if (!(stored.durationHours > 0)) return null;
  // The evaluator reads a zone it does not know as UTC and an unreadable
  // recurring start as midnight, with a warning each time. Same answers here,
  // without a warning per question.
  const timezone = zoneOf(stored);
  const startIsUnreadable = stored.recurrence !== 'once' && parseRecurringWindowAnchor(stored.windowStart) === 'invalid';
  const settings: MaintenanceSettings = { ...stored, timezone, ...(startIsUnreadable ? { windowStart: null } : {}) };
  const durationMs = settings.durationHours * HOUR_MS;

  const isOpen = (ms: number): boolean => isInMaintenanceWindow(settings, new Date(ms)).active;
  const wallAt = (ms: number): Date => maintenanceWallClock(new Date(ms), timezone);
  /** The start (wall clock) of the occurrence that governs the moment. */
  const occurrenceAt = (ms: number): number | null => maintenanceOccurrenceStart(settings, wallAt(ms))?.getTime() ?? null;

  const nowMs = now.getTime();
  const governing = occurrenceAt(nowMs);
  if (governing === null) return null;

  // The one before counts too: when clocks go back it can govern again.
  const occurrences = new Set([
    maintenanceOccurrenceStart(settings, new Date(governing - 1))!.getTime(),
    governing,
  ]);
  for (let start = governing, i = 0; i < OCCURRENCES_AHEAD; i += 1) {
    const next = maintenanceNextOccurrenceStart(settings, new Date(start));
    if (next === null) break;
    start = next.getTime();
    occurrences.add(start);
  }
  // A clock change in the middle of a long occurrence changes nothing, so only its two ends are searched.
  const momentsAround = momentsIn(timezone);
  const moments = [...new Set([...occurrences].flatMap((start) => [start, start + durationMs]).flatMap(momentsAround))].sort((a, b) => a - b);

  // The latest occurrence that has begun, at each moment. When clocks go back
  // the wall clock can stand before its start again; it does not begin twice.
  const begunAt = new Map<number, number>();
  let latest = -Infinity;
  for (const ms of moments) {
    latest = Math.max(latest, occurrenceAt(ms) ?? -Infinity);
    begunAt.set(ms, latest);
  }
  const occurrenceBegunBy = (ms: number): number => begunAt.get(moments.filter((moment) => moment <= ms).at(-1)!)!;

  /** A closed window opens, or a later occurrence begins while an earlier one is still open. */
  const opensAt = (ms: number): boolean => {
    if (!isOpen(ms)) return false;
    if (!isOpen(ms - 1)) return true;
    const before = moments.filter((moment) => moment < ms).at(-1);
    return before !== undefined && begunAt.get(ms)! > begunAt.get(before)!;
  };
  /** From an open moment: the first one at which the window is closed, at the latest the end of the occurrence. */
  const partFrom = (openMoment: number, opened: number) => {
    const occurrenceEnd = occurrenceBegunBy(openMoment) + durationMs;
    const closesAt = moments.find((ms) => ms > openMoment && (!isOpen(ms) || wallAt(ms).getTime() >= occurrenceEnd));
    if (closesAt === undefined) throw new Error(`maintenance window ${stored.id} has no end`);
    return { opensAt: new Date(opened), closesAt: new Date(closesAt) };
  };

  let open: DeviceWindow['open'] = null;
  if (isOpen(nowMs)) {
    const opened = moments.filter((ms) => ms <= nowMs && opensAt(ms)).at(-1);
    if (opened === undefined) throw new Error(`maintenance window ${stored.id} is open without an opening`);
    open = partFrom(nowMs, opened);
  }
  const opening = moments.find((ms) => ms > nowMs && opensAt(ms));
  if (!open && opening === undefined) return null;
  return {
    open,
    next: opening !== undefined && opening - nowMs <= NEXT_OPENING_HORIZON_MS ? partFrom(opening, opening) : null,
    timezone,
    suppressPatching: settings.suppressPatching,
  };
}

/** Everything {@link deviceWindowOf} reads from the settings. */
const settingsKey = (s: MaintenanceSettings): string => JSON.stringify([
  s.recurrence, s.windowStart, s.dayOfWeek, s.dayOfMonth, s.durationHours, s.timezone, s.suppressPatching,
]);

/** An answer of its own for each device: a caller may change the one it got. */
function copyOf(window: DeviceWindow | null): DeviceWindow | null {
  const part = (of: DeviceWindow['open']) => of && { opensAt: new Date(of.opensAt), closesAt: new Date(of.closesAt) };
  return window && { ...window, open: part(window.open), next: part(window.next) };
}

/**
 * Null: no policy gives the device a window, or its "once" window is over. A device that is not visible is absent.
 * `open` and `next` both null: a window whose next opening is out of reach, or settings that cannot be calculated.
 */
export async function readDeviceWindows(deviceIds: readonly string[], now: Date): Promise<Map<string, DeviceWindow | null>> {
  const computed = new Map<string, DeviceWindow | null>();
  const out = new Map<string, DeviceWindow | null>();
  const failed: Array<{ settingsId: string; error: string }> = [];
  for (const [deviceId, settings] of await resolveMaintenanceSettingsForDevices(deviceIds)) {
    if (!settings) {
      out.set(deviceId, null);
      continue;
    }
    const key = settingsKey(settings);
    if (!computed.has(key)) {
      try {
        computed.set(key, deviceWindowOf(settings, now));
      } catch (err) {
        // Its devices have a policy, so not null: a window that never opens.
        failed.push({ settingsId: settings.id, error: err instanceof Error ? err.message : 'unknown error' });
        computed.set(key, { open: null, next: null, timezone: zoneOf(settings), suppressPatching: settings.suppressPatching });
      }
    }
    out.set(deviceId, copyOf(computed.get(key)!));
  }
  if (failed.length > 0) {
    console.error(`[DeviceWindows] ${failed.length} maintenance settings could not be calculated and count as never open`, failed.slice(0, 10));
  }
  return out;
}
