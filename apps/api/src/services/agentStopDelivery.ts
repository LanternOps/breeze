/**
 * Delivers the stop of a remote session that has ended here to the agent,
 * wherever its socket is now (#13656 W3b). Used only with BREEZE_API_SLOTS set.
 *
 * An agent keeps its shells and tunnels when its socket drops, and has no
 * reaper for a shell. So a stop written to the old socket would leave the shell
 * running: it goes to the process the presence lease names, through the
 * command relay, and is tried again while the agent is connected nowhere.
 *
 * Every attempt carries the same command id, and the agent runs an id once, so
 * an attempt whose outcome is uncertain is safe to repeat.
 */
import { runOutsideDbContext } from '../db';
import { readAgentPresence } from './agentPresence';
import { dispatch } from './agentRouting';
import { INSTANCE_ID } from './instanceIdentity';
import { localAgentSockets } from './localAgentSockets';
import { captureException } from './sentry';
import type { AgentCommand } from '../routes/agentWs';

/** What ends a terminal or a tunnel on the agent. (A desktop stream's stop is a durable command and needs none of this.) */
export type AgentStopCommand = AgentCommand & { type: 'terminal_stop' | 'tunnel_close' };

/**
 * Waits between attempts; the last one repeats until the window ends. An agent
 * whose socket was closed dials again within 30 s by default, and within 60 s
 * once it backs off.
 */
export const AGENT_STOP_RETRY_WAITS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000] as const;
/** After this the stop is given up and logged: an agent gone this long has usually restarted, and its shells with it. */
export const AGENT_STOP_RETRY_WINDOW_MS = 5 * 60_000;

/** Every waiting retry, with what it would send. */
const retries = new Map<ReturnType<typeof setTimeout>, string>();
let stopped = false;

/** What became of one attempt: `sent`, or the relay's answer (`offline`: connected nowhere). */
async function send(agentId: string, command: AgentStopCommand): Promise<string> {
  if (localAgentSockets()?.sendCommandToAgent(agentId, command)) {
    // Written here, but the agent may have moved without this process knowing
    // yet; a half-open socket takes the write and nobody reads it. A lease that
    // cannot be read says nothing against the write.
    const lease = await readAgentPresence(agentId);
    if (!lease || lease.instanceId === INSTANCE_ID) return 'sent';
  }
  return (await dispatch(agentId, command, { forceRelay: true })).status;
}

async function attempt(agentId: string, command: AgentStopCommand, tries: number, giveUpAt: number): Promise<void> {
  const outcome = await send(agentId, command).catch((err: unknown) => {
    console.error(`[agentStopDelivery] sending ${command.type} ${command.id} threw:`, err);
    return 'error';
  });
  if (outcome === 'sent') return;
  const what = `${command.type} ${command.id} for agent ${agentId.slice(0, 12)}`;
  const wait = AGENT_STOP_RETRY_WAITS_MS[Math.min(tries, AGENT_STOP_RETRY_WAITS_MS.length - 1)]!;
  if (stopped || Date.now() + wait > giveUpAt) {
    const message = `[agentStopDelivery] ${what} was not confirmed after ${tries + 1} attempts (last answer: ${outcome}); what it stops may still be running`;
    console.error(message);
    // An agent that stays away is ordinary. Any other answer is a fault on this side.
    if (!stopped && outcome !== 'offline') captureException(new Error(message));
    return;
  }
  const timer = setTimeout(() => {
    retries.delete(timer);
    start(agentId, command, tries + 1, giveUpAt);
  }, wait);
  timer.unref?.();
  retries.set(timer, what);
}

function start(agentId: string, command: AgentStopCommand, tries: number, giveUpAt: number): void {
  void attempt(agentId, command, tries, giveUpAt);
}

/** Never throws and waits for nothing. The relay refuses to run inside a DB context, so this leaves the caller's. */
export function deliverAgentStop(agentId: string, command: AgentStopCommand): void {
  runOutsideDbContext(() => start(agentId, command, 0, Date.now() + AGENT_STOP_RETRY_WINDOW_MS));
}

export function pendingAgentStops(): number {
  return retries.size;
}

/** Shutdown: no attempt is scheduled any more. */
export async function stopAgentStopDelivery(): Promise<void> {
  stopped = true;
  for (const [timer, what] of retries) {
    clearTimeout(timer);
    console.warn(`[agentStopDelivery] ${what} is given up for shutdown; what it stops may still be running`);
  }
  retries.clear();
}

export function __resetAgentStopDeliveryForTest(): void {
  for (const timer of retries.keys()) clearTimeout(timer);
  retries.clear();
  stopped = false;
}
