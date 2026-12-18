/**
 * The wait after an agent's socket on this process ends, before its remote
 * sessions are ended (#13656 W3b). Used only with BREEZE_API_SLOTS set.
 *
 * Most ends are not a move: a short network fault, a late pong, a reconnect to
 * this same process. The agent keeps its shells and tunnels through them, and
 * commands are sent by agent id, so the sessions simply go on. Only the presence
 * lease tells the two apart, so it is read while waiting: it names another
 * process (a move, the wait is over at once), or the agent connects here again
 * ({@link agentReturnedHere}), or neither happens in time.
 *
 * One deadline timer per agent waited for. The leases of every agent that still
 * has a session here are read together, one MGET per 500 agents per poll, with
 * one read in flight at a time (#14399 item 4).
 */
import { readAgentPresenceBatch } from './agentPresence';
import { apiSlotsConfigured } from './apiSlots';
import { INSTANCE_ID } from './instanceIdentity';
import { localAgentSockets } from './localAgentSockets';

/** How long an agent may take to come back to this process. */
export const AGENT_RECONNECT_GRACE_MS = 10_000;
/** How often the leases are read meanwhile, so a move is noticed this late at most. */
export const AGENT_LEASE_POLL_MS = 500;

interface Wait {
  deadline: ReturnType<typeof setTimeout>;
  /** Whether a session of the agent is still here; once not, its lease is no longer read. */
  holdsSessions: () => boolean;
  reads: boolean;
  gone: () => void;
}

const waits = new Map<string, Wait>();
let poll: ReturnType<typeof setInterval> | null = null;
let reading = false;
let stopped = false;

function finish(agentId: string, wait: Wait): void {
  if (waits.get(agentId) !== wait) return;
  agentReturnedHere(agentId);
  wait.gone();
}

/** Read the leases of the agents given; one that names another process ends its wait. */
async function readLeases(agentIds: string[]): Promise<void> {
  if (reading || agentIds.length === 0) return;
  reading = true;
  const asked = agentIds.map((agentId) => [agentId, waits.get(agentId)] as const);
  let leases: Map<string, { instanceId: string } | null>;
  try {
    leases = await readAgentPresenceBatch(agentIds);
  } catch {
    // Redis could not answer, or there is no client yet: that says nothing, and the wait goes on.
    return;
  } finally {
    reading = false;
  }
  for (const [agentId, wait] of asked) {
    const lease = leases.get(agentId);
    if (wait && lease && lease.instanceId !== INSTANCE_ID) finish(agentId, wait);
  }
}

function tick(): void {
  const ids: string[] = [];
  for (const [agentId, wait] of waits) {
    if (wait.reads && !wait.holdsSessions()) wait.reads = false;
    if (wait.reads) ids.push(agentId);
  }
  if (ids.length === 0) {
    stopPoll();
    return;
  }
  void readLeases(ids);
}

function stopPoll(): void {
  if (poll) clearInterval(poll);
  poll = null;
}

/**
 * Wait for the agent, then call `gone` unless it came back here. A second end
 * of the same agent (a pong timeout, then the close it caused) does not start
 * the wait again. The lease is read only while `holdsSessions` says a session
 * would be told. Nothing is waited for once shutdown has begun.
 */
export function awaitAgentReturn(agentId: string, holdsSessions: () => boolean, gone: () => void): void {
  if (stopped || waits.has(agentId)) return;
  const wait: Wait = {
    deadline: setTimeout(() => finish(agentId, wait), AGENT_RECONNECT_GRACE_MS),
    holdsSessions,
    reads: holdsSessions(),
    gone,
  };
  wait.deadline.unref?.();
  waits.set(agentId, wait);
  if (!wait.reads) return;
  if (!poll) {
    poll = setInterval(tick, AGENT_LEASE_POLL_MS);
    poll.unref?.();
  }
  void readLeases([agentId]);
}

/** The agent connected to this process again, or its sessions have ended: nothing to wait for. */
export function agentReturnedHere(agentId: string): void {
  const wait = waits.get(agentId);
  if (!wait) return;
  clearTimeout(wait.deadline);
  waits.delete(agentId);
  if (waits.size === 0) stopPoll();
}

/** Whether the agent's socket here ended a moment ago and its sessions still wait for it. */
export function isAwaitingAgentReturn(agentId: string): boolean {
  return waits.has(agentId);
}

/**
 * Whether the agent may be back on this process: it is waited for, or its
 * socket here is live again while its device may not be written online yet
 * (#14399 item 1). Always false with no slots configured, where nothing waits.
 */
export function agentMayStillReturnHere(agentId: string): boolean {
  if (!apiSlotsConfigured()) return false;
  return waits.has(agentId) || (localAgentSockets()?.hasLiveSocket(agentId) ?? false);
}

/** Shutdown has begun: no session is ended or retried for a move any more. */
export function agentSessionTeardownStopped(): boolean {
  return stopped;
}

/** Shutdown: no wait ends any more, and none starts. */
export async function stopAgentReconnectGrace(): Promise<void> {
  stopped = true;
  for (const agentId of [...waits.keys()]) agentReturnedHere(agentId);
}

export function __resetAgentReconnectGraceForTest(): void {
  for (const agentId of [...waits.keys()]) agentReturnedHere(agentId);
  stopPoll();
  reading = false;
  stopped = false;
}
