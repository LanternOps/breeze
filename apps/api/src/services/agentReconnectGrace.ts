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
 */
import { readAgentPresence } from './agentPresence';
import { INSTANCE_ID } from './instanceIdentity';

/** How long an agent may take to come back to this process. */
export const AGENT_RECONNECT_GRACE_MS = 10_000;
/** How often the lease is read meanwhile, so a move is noticed this late at most. */
export const AGENT_LEASE_POLL_MS = 500;

/** One timer per agent that is awaited. */
const waits = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Wait for the agent, then call `gone` unless it came back here. A second end
 * of the same agent (a pong timeout, then the close it caused) does not start
 * the wait again. `readLease` false saves the reads when no session would be told.
 */
export function awaitAgentReturn(agentId: string, readLease: boolean, gone: () => void): void {
  if (waits.has(agentId)) return;
  const finish = () => {
    if (waits.get(agentId) !== timer) return;
    agentReturnedHere(agentId);
    gone();
  };
  let reading = false;
  const readOwner = async () => {
    if (reading) return;
    reading = true;
    // Answers null when Redis cannot: that says nothing, and the wait goes on.
    const lease = await readAgentPresence(agentId);
    reading = false;
    if (lease && lease.instanceId !== INSTANCE_ID) finish();
  };
  let polls = 0;
  const timer = readLease
    ? setInterval(() => {
        polls += 1;
        if (polls * AGENT_LEASE_POLL_MS >= AGENT_RECONNECT_GRACE_MS) finish();
        else void readOwner();
      }, AGENT_LEASE_POLL_MS)
    : setTimeout(finish, AGENT_RECONNECT_GRACE_MS);
  timer.unref?.();
  waits.set(agentId, timer);
  if (readLease) void readOwner();
}

/** The agent connected to this process again, or its sessions have ended: nothing to wait for. */
export function agentReturnedHere(agentId: string): void {
  clearTimeout(waits.get(agentId));
  waits.delete(agentId);
}

/** Whether the agent's socket here ended a moment ago and its sessions still wait for it. */
export function isAwaitingAgentReturn(agentId: string): boolean {
  return waits.has(agentId);
}

/** Shutdown: no wait ends any more. */
export async function stopAgentReconnectGrace(): Promise<void> {
  for (const agentId of [...waits.keys()]) agentReturnedHere(agentId);
}
