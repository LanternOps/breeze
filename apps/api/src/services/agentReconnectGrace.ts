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
/**
 * After the agent came back here from a wait, how long the periodic check of a
 * viewer socket may still pass an offline device row while the online write of
 * the new socket runs (#14399 item 1). The write is normally done in well under
 * a second; past this the offline answer stands, as on main.
 */
export const AGENT_ONLINE_WRITE_BOUND_MS = 10_000;

interface Wait {
  deadline: ReturnType<typeof setTimeout>;
  /** Whether a session of the agent is still here; once not, its lease is no longer read. */
  holdsSessions: () => boolean;
  reads: boolean;
  gone: () => void;
}

const waits = new Map<string, Wait>();
/** One return of an agent from a wait; settling its online write ends only this one. */
export interface AgentReturn { until: number }
/** Agents back here from a wait whose online write has not settled yet, until {@link AGENT_ONLINE_WRITE_BOUND_MS}. */
const returns = new Map<string, AgentReturn>();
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

/**
 * The agent connected to this process again. Ends its wait, as
 * {@link agentReturnedHere}; when a wait was running, the offline device row is
 * still passed for {@link AGENT_ONLINE_WRITE_BOUND_MS} at most, until the caller
 * reports with the returned token that the online write has settled.
 */
export function agentReconnectedHere(agentId: string): AgentReturn | undefined {
  const waited = waits.has(agentId);
  agentReturnedHere(agentId);
  if (!waited || stopped) return undefined;
  const entry: AgentReturn = { until: Date.now() + AGENT_ONLINE_WRITE_BOUND_MS };
  returns.set(agentId, entry);
  return entry;
}

/** The online write of the socket that returned settled, whether it committed or not: the device row decides again. */
export function agentOnlineWriteSettled(agentId: string, entry: AgentReturn | undefined): void {
  if (entry && returns.get(agentId) === entry) returns.delete(agentId);
}

/** Whether the agent's socket here ended a moment ago and its sessions still wait for it. */
export function isAwaitingAgentReturn(agentId: string): boolean {
  return waits.has(agentId);
}

/**
 * Whether the agent may be back on this process (#14399 item 1): a wait started
 * by the end of its socket here is running, until that wait's own deadline; or
 * it came back here from such a wait on a socket that is still live, and the
 * online write of that socket has not settled, for
 * {@link AGENT_ONLINE_WRITE_BOUND_MS} at most. A live socket alone, with no wait
 * before it, is not enough: a device row that stays offline then answers as on
 * main. Always false with no slots configured, where nothing waits.
 */
export function agentMayStillReturnHere(agentId: string): boolean {
  if (!apiSlotsConfigured()) return false;
  if (waits.has(agentId)) return true;
  const entry = returns.get(agentId);
  if (!entry) return false;
  if (Date.now() >= entry.until) {
    returns.delete(agentId);
    return false;
  }
  return localAgentSockets()?.hasLiveSocket(agentId) ?? false;
}

/** Shutdown has begun: no session is ended or retried for a move any more. */
export function agentSessionTeardownStopped(): boolean {
  return stopped;
}

/** Shutdown: no wait ends any more, and none starts. */
export async function stopAgentReconnectGrace(): Promise<void> {
  stopped = true;
  for (const agentId of [...waits.keys()]) agentReturnedHere(agentId);
  returns.clear();
}

export function __resetAgentReconnectGraceForTest(): void {
  for (const agentId of [...waits.keys()]) agentReturnedHere(agentId);
  returns.clear();
  stopPoll();
  reading = false;
  stopped = false;
}
