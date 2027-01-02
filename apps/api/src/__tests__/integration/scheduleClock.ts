/**
 * Schedule triggers accept a scan time only near the current time (see
 * `scheduleSlotRefusal` in jobs/automationWorker.ts). Fixtures that replay a
 * fixed slot run the trigger with the clock pinned to that job's scan time,
 * as the scanner would have when it enqueued the job. Only `Date` is faked;
 * timers stay real, so database I/O is unaffected. An already-faked clock
 * (a suite that drives its own time) is moved and then restored.
 */
import { vi } from 'vitest';

export function processAtScanTime<D extends { scanAt: string }, R>(
  processor: (data: D) => Promise<R>,
  data: D,
): Promise<R> {
  return atSlotTime(new Date(data.scanAt), () => processor(data));
}

/** The same for what comes after the trigger: a run does not start long after its slot either. */
export async function atSlotTime<R>(at: Date, work: () => Promise<R>): Promise<R> {
  const wasFake = vi.isFakeTimers();
  const previous = new Date();
  if (wasFake) vi.setSystemTime(at);
  else vi.useFakeTimers({ toFake: ['Date'], now: at });
  try {
    return await work();
  } finally {
    if (wasFake) vi.setSystemTime(previous);
    else vi.useRealTimers();
  }
}
