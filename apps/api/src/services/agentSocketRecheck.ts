/**
 * The periodic re-check of every agent socket this process holds (#13656 W2c).
 *
 * Every {@link AGENT_SOCKET_RECHECK_INTERVAL_MS}, in every process that serves
 * agent sockets, whatever Redis or the other processes are doing: it is what
 * bounds a revocation when the disconnect broadcast does not arrive, so it must
 * not depend on anything that broadcast depends on. Started with the socket
 * server in index.ts. The work is routes/agentWs.ts revalidateLocalAgentSockets.
 */
import { breezeRole } from '../config/env';
import { recordAgentSocketRecheck } from './agentRoutingMetrics';
import { localAgentSockets } from './localAgentSockets';
import { captureException } from './sentry';

/** Equal to the per-socket credential re-check TTL (AGENT_CREDENTIAL_RECHECK_TTL_MS; a test pins the two together). */
export const AGENT_SOCKET_RECHECK_INTERVAL_MS = 30_000;

let timer: ReturnType<typeof setInterval> | null = null;
let current: { ended: Promise<void>; stopped: boolean } | null = null;
/** A tick came while a pass was running. */
let due = false;

/** Idempotent. Does nothing on the worker role, which holds no sockets. */
export function startAgentSocketRecheck(): void {
  if (timer || breezeRole() === 'worker') return;
  timer = setInterval(() => void recheckAgentSockets(), AGENT_SOCKET_RECHECK_INTERVAL_MS);
  timer.unref?.();
}

/**
 * No further pass, and none left running when this resolves: the pool closes
 * after it. A running pass ends after the batches it has started, which are
 * bounded. Never rejects.
 */
export async function stopAgentSocketRecheck(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  due = false;
  if (!current) return;
  current.stopped = true;
  await current.ended;
}

/**
 * One pass, one at a time. Never rejects. Each batch of a pass is bounded, so a
 * pass always ends. A tick that finds one still running starts the next pass as
 * soon as that one ends: passes start every 30 s, or one after the other when a
 * pass takes longer (#14299).
 */
export async function recheckAgentSockets(): Promise<void> {
  if (current) {
    due = timer !== null;
    return;
  }
  const pass = { stopped: false, ended: Promise.resolve() };
  pass.ended = runPass(() => pass.stopped);
  current = pass;
  await pass.ended;
  current = null;
  if (!due) return;
  due = false;
  void recheckAgentSockets();
}

async function runPass(stopped: () => boolean): Promise<void> {
  try {
    const outcome = await localAgentSockets()?.revalidateLocalAgentSockets(stopped);
    if (!outcome) return;
    recordAgentSocketRecheck(outcome.batches, outcome.closed);
    if (outcome.closed > 0) console.warn(`[agentSocketRecheck] closed ${outcome.closed} socket(s)`);
  } catch (err) {
    console.error('[agentSocketRecheck] pass failed; the next one runs on time:', err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
}
