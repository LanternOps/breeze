/**
 * Delivers the stop of a remote session that has ended here to the agent,
 * wherever its socket is now (#13656 W3b). Used only with BREEZE_API_SLOTS set.
 *
 * An agent keeps its shells and tunnels when its socket drops, and has no
 * reaper for a shell. So a stop written to the old socket would leave the shell
 * running: it goes to the process the presence lease names, through the
 * command relay, and is tried again while the agent is connected nowhere.
 *
 * A written stop is not a done one: the agent answers "rejected" when its
 * worker pool is full, and a frame can be lost with its socket. So the stop is
 * repeated until the agent answers that it is done, or that it knows no such
 * session. The answer arrives on the process that holds the agent, which tells
 * the others by id (services/clusterWaiters.ts). A refusal is not passed on: the
 * waiting process repeats when it has heard nothing.
 *
 * Every repeat has its own command id. The relay and the agent run one id once,
 * so a repeat under the same id would be dropped. A stop names its session, and
 * stopping one that is gone does nothing, so running it twice is harmless.
 */
import { Counter } from 'prom-client';
import { runOutsideDbContext } from '../db';
import { readAgentPresence } from './agentPresence';
import { dispatch } from './agentRouting';
import { apiSlotsConfigured } from './apiSlots';
import { createClusterWaiters } from './clusterWaiters';
import { INSTANCE_ID } from './instanceIdentity';
import { localAgentSockets } from './localAgentSockets';
import { metricsRegistry } from './metricsRegistry';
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
/** Up to this share is added to each wait, so the stops of one lost process do not repeat in step. */
export const AGENT_STOP_RETRY_JITTER = 0.25;
/** How long the agent has to answer a stop that was sent, before it is repeated. */
export const AGENT_STOP_ANSWER_WAIT_MS = 10_000;
/** After this the stop is given up and logged: an agent gone this long has usually restarted, and its shells with it. */
export const AGENT_STOP_RETRY_WINDOW_MS = 5 * 60_000;
/** Attempts in flight at once on this process. One is a lease read and, when the agent is elsewhere, one relay (7 s at most). */
export const AGENT_STOP_MAX_CONCURRENT = 20;
/** Stops that may wait for their answer at once. One more gets a single direct write, as with no slots. */
export const AGENT_STOP_MAX_PENDING = 5_000;

const OVERFLOW_LOG_INTERVAL_MS = 60_000;
const STOP_COMMAND_ID = /^(?:term-stop|tun-close)-/;
const REPEAT_SUFFIX = /-r\d+$/;
/** agent/internal/terminal/terminal.go StopSession. A tunnel_close of an unknown tunnel answers `completed`. */
const UNKNOWN_SESSION = /\b(?:session|tunnel) \S+ not found\b/i;

interface PendingStop {
  key: string;
  agentId: string;
  command: AgentStopCommand;
  tries: number;
  /** What became of the last attempt, for the log. */
  lastAnswer: string;
  timer?: ReturnType<typeof setTimeout>;
}

const stops = new Map<string, PendingStop>();
const answers = createClusterWaiters<'done'>('agent-stop', { remoteResolve: true });
/** Attempts that wait for one of the {@link AGENT_STOP_MAX_CONCURRENT}. */
const queued: PendingStop[] = [];
let inFlight = 0;
let overflowLoggedAt = 0;
let stopped = false;

const STOPS_METRIC = 'breeze_agent_session_stops_total';
const stopsTotal = (metricsRegistry.getSingleMetric(STOPS_METRIC) as Counter<'result'> | undefined) ?? new Counter({
  name: STOPS_METRIC,
  help: 'Stops of ended remote sessions: confirmed by the agent, given up after five minutes, or not tracked because too many were waiting (#13656 W3b)',
  labelNames: ['result'],
  registers: [metricsRegistry],
});
for (const result of ['confirmed', 'given_up', 'overflow'] as const) stopsTotal.inc({ result }, 0);

/** One agent's stop. The agent is part of it, so no agent can answer for another. */
const keyOf = (agentId: string, commandId: string) => `${agentId}:${commandId.replace(REPEAT_SUFFIX, '')}`;
const describe = ({ command, agentId }: Pick<PendingStop, 'command' | 'agentId'>) =>
  `${command.type} ${command.id} for agent ${agentId.slice(0, 12)}`;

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

async function attempt(stop: PendingStop): Promise<void> {
  const { agentId, command, tries } = stop;
  stop.tries += 1;
  stop.lastAnswer = '';
  const outcome = await send(agentId, tries === 0 ? command : { ...command, id: `${command.id}-r${tries}` })
    .catch((err: unknown) => {
      console.error(`[agentStopDelivery] sending ${describe(stop)} threw:`, err);
      return 'error';
    });
  // The agent may have refused it already, while the lease was read.
  stop.lastAnswer ||= outcome;
  scheduleRepeat(stop);
}

/** Attempts beyond the limit wait their turn; a stop has one timer, one place here or one attempt, never two. */
function run(stop: PendingStop): void {
  stop.timer = undefined;
  if (inFlight >= AGENT_STOP_MAX_CONCURRENT) {
    queued.push(stop);
    return;
  }
  inFlight += 1;
  void attempt(stop).finally(() => {
    inFlight -= 1;
    let next = queued.shift();
    while (next && stops.get(next.key) !== next) next = queued.shift();
    if (next) run(next);
  });
}

/** Repeat until the answer, or the end of the window, takes the stop out of {@link stops}. */
function scheduleRepeat(stop: PendingStop): void {
  if (stopped || stops.get(stop.key) !== stop) return;
  if (stop.timer) clearTimeout(stop.timer);
  const wait = AGENT_STOP_RETRY_WAITS_MS[Math.min(stop.tries, AGENT_STOP_RETRY_WAITS_MS.length) - 1]!;
  const base = stop.lastAnswer === 'sent' ? Math.max(wait, AGENT_STOP_ANSWER_WAIT_MS) : wait;
  stop.timer = setTimeout(() => run(stop), base * (1 + Math.random() * AGENT_STOP_RETRY_JITTER));
  stop.timer.unref?.();
}

function finish(stop: PendingStop, confirmed: boolean): void {
  if (stops.get(stop.key) !== stop) return;
  stops.delete(stop.key);
  if (stop.timer) clearTimeout(stop.timer);
  stopsTotal.inc({ result: confirmed ? 'confirmed' : 'given_up' });
  if (confirmed) return;
  const message = `[agentStopDelivery] ${describe(stop)} was not confirmed after ${stop.tries} attempts (last answer: ${stop.lastAnswer || 'none'}); what it stops may still be running`;
  console.error(message);
  // An agent that stays away is ordinary. Any other answer is a fault on this side.
  if (stop.lastAnswer !== 'offline') captureException(new Error(message));
}

/**
 * Never throws and waits for nothing. The relay refuses to run inside a DB
 * context, so this leaves the caller's. A stop that is already being delivered
 * is not started again.
 */
export function deliverAgentStop(agentId: string, command: AgentStopCommand): void {
  const key = keyOf(agentId, command.id);
  if (stops.has(key)) return;
  if (stopped || stops.size >= AGENT_STOP_MAX_PENDING) {
    localAgentSockets()?.sendCommandToAgent(agentId, command);
    if (stopped) return;
    stopsTotal.inc({ result: 'overflow' });
    if (Date.now() - overflowLoggedAt < OVERFLOW_LOG_INTERVAL_MS) return;
    overflowLoggedAt = Date.now();
    console.error(`[agentStopDelivery] ${stops.size} stops are waiting: ${describe({ command, agentId })} and others now get one direct write only`);
    return;
  }
  const stop: PendingStop = { key, agentId, command, tries: 0, lastAnswer: '' };
  stops.set(key, stop);
  runOutsideDbContext(() => {
    answers.register(key, AGENT_STOP_RETRY_WINDOW_MS, ({ kind }) => finish(stop, kind !== 'timeout'));
    run(stop);
  });
}

/**
 * The agent answered a command on this process. Returns whether it was the
 * answer to a stop, which then needs nothing else; always false with no slots
 * configured. `agentId` is the authenticated one.
 */
export function noteAgentStopAnswer(agentId: string, commandId: string, status: string, error?: string): boolean {
  if (!apiSlotsConfigured() || !STOP_COMMAND_ID.test(commandId)) return false;
  const key = keyOf(agentId, commandId);
  if (status === 'completed' || UNKNOWN_SESSION.test(error ?? '')) {
    if (!answers.resolveLocal(key, 'done')) answers.announceResolved(key);
    return true;
  }
  const stop = stops.get(key);
  if (stop) {
    stop.lastAnswer = `refused: ${(error ?? status).slice(0, 200)}`;
    // Without a timer the attempt is still running, and schedules the repeat itself.
    if (stop.timer) runOutsideDbContext(() => scheduleRepeat(stop));
  }
  return true;
}

export function pendingAgentStops(): number {
  return stops.size;
}

function forgetAll(): void {
  for (const stop of [...stops.values()]) {
    stops.delete(stop.key);
    if (stop.timer) clearTimeout(stop.timer);
    // Clears its timer; `finish` finds the stop gone.
    answers.resolveLocal(stop.key, 'done');
  }
  queued.length = 0;
}

/** Shutdown: nothing is tried any more. */
export async function stopAgentStopDelivery(): Promise<void> {
  stopped = true;
  for (const stop of stops.values()) {
    console.warn(`[agentStopDelivery] ${describe(stop)} is given up for shutdown; what it stops may still be running`);
  }
  forgetAll();
}

export function __resetAgentStopDeliveryForTest(): void {
  forgetAll();
  overflowLoggedAt = 0;
  stopped = false;
}
