import { useSyncExternalStore } from 'react';

// Threat actions that are being sent, for the whole page: a list and a detail
// panel can show the same threat, and a request from one blocks the other.
const inFlight = new Set<string>();
let snapshot: ReadonlySet<string> = new Set();
const EMPTY: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function publish() {
  snapshot = new Set(inFlight);
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** SentinelOne: one device takes one request at a time, whichever of its threats it is for. */
export const s1RequestKey = (threat: { id: string; deviceId: string | null }): string =>
  threat.deviceId ? `s1:device:${threat.deviceId}` : `s1:threat:${threat.id}`;

/** The Breeze agent: one request at a time for one threat. */
export const threatRequestKey = (threatId: string): string => `threat:${threatId}`;

/** True at once, also for a second click that lands before the next render. */
export const hasThreatRequest = (key: string): boolean => inFlight.has(key);

/** Runs `send` unless a request for `key` is under way; then it does nothing and answers false. */
export async function runThreatRequest(key: string, send: () => Promise<void>): Promise<boolean> {
  if (inFlight.has(key)) return false;
  inFlight.add(key);
  publish();
  try {
    await send();
    return true;
  } finally {
    inFlight.delete(key);
    publish();
  }
}

/** The keys with a request under way, to draw them. */
export function useThreatRequests(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => snapshot, () => EMPTY);
}
