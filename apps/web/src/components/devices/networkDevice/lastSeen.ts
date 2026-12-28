import type { Reachability } from './types';

const DAY_MS = 86_400_000;
const timeOf = (value: string | null | undefined): number => (value ? Date.parse(value) : NaN);

/**
 * When the device was last seen by anything: its last scan, or a newer check
 * or poll that it answered. A check without an answer is not a sighting.
 */
export function latestSighting(lastSeen: string | null | undefined, reachability: Reachability | null): string | null {
  const answered = reachability?.state === 'responding' ? reachability.observedAt
    : reachability?.lastKnown?.state === 'responding' ? reachability.lastKnown.observedAt : null;
  let latest: string | null = null;
  for (const value of [lastSeen, answered]) {
    if (value && !Number.isNaN(timeOf(value)) && (latest === null || timeOf(value) > timeOf(latest))) latest = value;
  }
  return latest;
}

/** Whether a sighting is more than a day old. False without a time that can be read. */
export function isOldSighting(value: string | null | undefined): value is string {
  return Date.now() - timeOf(value) > DAY_MS;
}
