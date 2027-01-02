/**
 * When did this server last turn an agent signal away? (#15963)
 *
 * A heartbeat answered 503 because no database connection came free, a backup
 * progress message that could not be stored for the same reason, or a refused
 * agent connection: the agent did send, and nothing was written. The
 * stale-backup reaper must not count that time as the agent's silence
 * (jobs/backupSignalRecording.ts).
 *
 * The API process that refuses and the process that runs the reaper can be two,
 * so the time is kept in Redis. It is one time for the whole server, not one
 * per device: whoever was refused did not get as far as being recorded.
 */
import { getRedis } from './redis';
import { classifyAgentRequest } from './admission/agentRouteClasses';
import { findDbSaturationError } from '../middleware/dbSaturationResponse';

const KEY = 'agent-signals:refused-at';
/** The reaper looks every two minutes and keeps what it has seen. */
const KEY_TTL_SECONDS = 60 * 60;
/** Refusals come in bursts of thousands; one write in this time is enough. */
const WRITE_INTERVAL_MS = 5_000;

let lastRefusedMs: number | null = null;
let lastWriteMs: number | null = null;

/** Never throws and never waits for Redis: it runs on the way to a refusal. */
export function noteAgentSignalRefused(nowMs: number = Date.now()): void {
  lastRefusedMs = nowMs;
  if (lastWriteMs !== null && nowMs - lastWriteMs < WRITE_INTERVAL_MS) return;
  lastWriteMs = nowMs;
  try {
    getRedis()?.set(KEY, String(nowMs), 'EX', KEY_TTL_SECONDS)?.catch(logStoreFailure);
  } catch (err) {
    logStoreFailure(err);
  }
}

/** A request that failed for want of a database connection: note it when it was a heartbeat. */
export function noteRefusedAgentRequest(method: string, path: string): void {
  if (classifyAgentRequest(method, path)?.key === 'POST /:id/heartbeat') noteAgentSignalRefused();
}

/** A backup message from an agent that could not be stored: note it when no database connection came free. */
export function noteUnrecordedAgentMessage(err: unknown): void {
  if (findDbSaturationError(err)) noteAgentSignalRefused();
}

/** The last refusal by any process, or null. A time ahead of this clock counts as now. */
export async function readLastAgentSignalRefusal(nowMs: number = Date.now()): Promise<number | null> {
  let stored = 0;
  try {
    stored = Number(await getRedis()?.get(KEY) ?? 0);
  } catch (err) {
    logStoreFailure(err);
  }
  const last = Math.max(Number.isFinite(stored) ? stored : 0, lastRefusedMs ?? 0);
  return last > 0 ? Math.min(last, nowMs) : null;
}

function logStoreFailure(err: unknown): void {
  console.warn('[agentSignalRefusals] Redis did not answer; only the refusals of this process count:', err instanceof Error ? err.message : err);
}

export function resetAgentSignalRefusalsForTests(): void {
  lastRefusedMs = null;
  lastWriteMs = null;
}
