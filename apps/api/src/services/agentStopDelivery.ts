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
 * stopping one that is gone does nothing, so running it twice is harmless; but a
 * session id can be taken again by a newer owner, whose shell or tunnel a late
 * attempt would stop. So every attempt checks first, and again right before a
 * relay, that no newer generation has STARTED one under the id
 * ({@link AgentStopFence}, {@link markRemoteSessionStarted}, #14399 item 2). A
 * newer reservation that never started anything does not count: it would leave
 * this stop's shell running.
 *
 * Past the caps a stop is not tracked, but still gets one attempt through the
 * agent's owner, so that a moved agent hears of it. Past the cap on those
 * attempts it is not taken at all, and the caller keeps it (#14399 item 3).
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
import { getRedis } from './redis';
import type { RemoteWsKind } from './remoteWsOwnership';
import { getRemoteWsRedisKeys } from './remoteWsSharedLease';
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
/** Stops that may wait for their answer at once. One more gets a single attempt through the agent's owner, not repeated. */
export const AGENT_STOP_MAX_PENDING = 5_000;
/** Of those, one agent's: no agent can fill the process's cap for the others. */
export const AGENT_STOP_MAX_PENDING_PER_AGENT = 500;
/**
 * How long the newest started generation of a session id is kept. Longer than
 * any older stop can still be attempted: it is issued before the newer start
 * (its generation gives the id up after issuing it), offered again for about a
 * minute at most when no cap takes it ({@link deliverAgentStopUntilTaken}), and
 * repeated for {@link AGENT_STOP_RETRY_WINDOW_MS} at most.
 */
export const STARTED_GENERATION_TTL_MS = 2 * AGENT_STOP_RETRY_WINDOW_MS;

const OVERFLOW_LOG_INTERVAL_MS = 60_000;
const STOP_COMMAND_ID = /^(?:term-stop|tun-close)-/;
const REPEAT_SUFFIX = /-r\d+$/;
/** agent/internal/terminal/terminal.go StopSession. A tunnel_close of an unknown tunnel answers `completed`. */
const UNKNOWN_SESSION = /\b(?:session|tunnel) \S+ not found\b/i;

/**
 * The session the stop ends and the generation of its owner that issued it. No
 * attempt is sent once a newer generation has started a shell or taken over a
 * tunnel under the session id ({@link markRemoteSessionStarted}): the stop would
 * end it. The generation counter the shared WebSocket lease INCRs on every
 * acquire (services/remoteWsSharedLease.ts) is not the fence, because a
 * reservation that fails before it starts anything moves it as well.
 */
export interface AgentStopFence {
  kind: RemoteWsKind;
  sessionId: string;
  generation: number;
}

/** The newest generation that started something under the session id. Same hash slot as the lease keys. */
const startedKeyOf = (kind: RemoteWsKind, sessionId: string) => `${getRemoteWsRedisKeys(kind, sessionId).generation}:started`;

/** Raises the started generation, never lowers it; renews its TTL either way. */
const MARK_STARTED_LUA = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0') or 0
if tonumber(ARGV[1]) > current then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
else
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 1
`;

/**
 * A generation of the session is about to start a shell on the agent, or take
 * over a tunnel there (#14399 item 2). Called before the start is sent, so that
 * an attempt of an older generation's stop that reads after this does not go,
 * and only once the generation is past every check that could still refuse it,
 * so that a reservation that fails does not keep an older stop from going.
 * False when Redis did not take it: the caller then does not start.
 */
export async function markRemoteSessionStarted(kind: RemoteWsKind, sessionId: string, generation: number): Promise<boolean> {
  try {
    const redis = getRedis();
    if (!redis) return false;
    // The shared client has a command timeout (services/redis.ts).
    await redis.eval(MARK_STARTED_LUA, 1, startedKeyOf(kind, sessionId), String(generation), String(STARTED_GENERATION_TTL_MS));
    return true;
  } catch (err) {
    console.error(`[agentStopDelivery] could not record that ${kind} ${sessionId.slice(0, 12)} generation ${generation} starts:`, err);
    return false;
  }
}

interface PendingStop {
  key: string;
  agentId: string;
  command: AgentStopCommand;
  fence?: AgentStopFence;
  tries: number;
  /** What became of the last attempt, for the log. */
  lastAnswer: string;
  timer?: ReturnType<typeof setTimeout>;
}

const stops = new Map<string, PendingStop>();
const answers = createClusterWaiters<'done'>('agent-stop', { remoteResolve: true });
/** Attempts that wait for one of the {@link AGENT_STOP_MAX_CONCURRENT}, in order. A stop that is done leaves it at once. */
const queued = new Set<PendingStop>();
/** Stops in {@link stops}, by agent. */
const perAgent = new Map<string, number>();
let inFlight = 0;
/** Single attempts of stops past the caps; at most {@link AGENT_STOP_MAX_CONCURRENT}. */
let overflowInFlight = 0;
/** Timers of stops handed back by {@link deliverAgentStop} and offered again by {@link deliverAgentStopUntilTaken}. */
const requeued = new Set<ReturnType<typeof setTimeout>>();
/** Bumped by a test reset, so an attempt of an earlier test does not count against a later one. */
let epoch = 0;
let overflowLoggedAt = 0;
let unsentLoggedAt = 0;
let stopped = false;

const STOPS_METRIC = 'breeze_agent_session_stops_total';
const stopsTotal = (metricsRegistry.getSingleMetric(STOPS_METRIC) as Counter<'result'> | undefined) ?? new Counter({
  name: STOPS_METRIC,
  help: 'Stops of ended remote sessions: confirmed by the agent, given up after five minutes, not sent because a newer generation started under the session id, or not tracked because too many were waiting: sent once through the owner, handed back to the caller when those attempts are at their limit, or not sent at all (#13656 W3b, #14399)',
  labelNames: ['result'],
  registers: [metricsRegistry],
});
for (const result of ['confirmed', 'given_up', 'superseded', 'overflow', 'overflow_deferred', 'overflow_unsent'] as const) stopsTotal.inc({ result }, 0);

/** One agent's stop. The agent is part of it, so no agent can answer for another. */
const keyOf = (agentId: string, commandId: string) => `${agentId}:${commandId.replace(REPEAT_SUFFIX, '')}`;
const describe = ({ command, agentId }: Pick<PendingStop, 'command' | 'agentId'>) =>
  `${command.type} ${command.id} for agent ${agentId.slice(0, 12)}`;

/**
 * What became of one attempt: `sent`, the relay's answer (`offline`: connected
 * nowhere), or `superseded` when the fence, read again after the lease, says a
 * newer generation has started meanwhile. The caller has read the fence just
 * before.
 */
async function send(agentId: string, command: AgentStopCommand, fence?: AgentStopFence): Promise<string> {
  if (localAgentSockets()?.sendCommandToAgent(agentId, command)) {
    // Written here, but the agent may have moved without this process knowing
    // yet; a half-open socket takes the write and nobody reads it. A lease that
    // cannot be read says nothing against the write.
    const lease = await readAgentPresence(agentId);
    if (!lease || lease.instanceId === INSTANCE_ID) return 'sent';
    // The lease read took a round trip: read the fence again right before the relay.
    if (fence && await fenceVerdict(fence) === 'superseded') return 'superseded';
  }
  // The relay's write on the agent's process comes later still; the agent stops by session id.
  return (await dispatch(agentId, command, { forceRelay: true })).status;
}

/** Whether no newer generation has started under the session id. `unknown` when Redis cannot say. */
async function fenceVerdict(fence: AgentStopFence): Promise<'current' | 'superseded' | 'unknown'> {
  try {
    const redis = getRedis();
    if (!redis) return 'unknown';
    // The shared client has a command timeout (services/redis.ts).
    const raw = await redis.get(startedKeyOf(fence.kind, fence.sessionId));
    // Absent: nothing started under the id within STARTED_GENERATION_TTL_MS.
    if (raw === null) return 'current';
    const generation = Number(raw);
    if (!Number.isSafeInteger(generation)) return 'unknown';
    return generation > fence.generation ? 'superseded' : 'current';
  } catch {
    return 'unknown';
  }
}

async function attempt(stop: PendingStop): Promise<void> {
  const { agentId, command, tries } = stop;
  // Every attempt, the first too: it may have waited its turn in the queue.
  if (stop.fence) {
    const verdict = await fenceVerdict(stop.fence);
    // Answered, given up or forgotten meanwhile.
    if (stops.get(stop.key) !== stop) return;
    if (verdict === 'superseded') {
      finish(stop, 'superseded');
      return;
    }
    if (verdict === 'unknown') {
      // Held back, not sent: tried again at the same wait.
      stop.lastAnswer = 'generation unknown';
      scheduleRepeat(stop);
      return;
    }
  }
  stop.tries += 1;
  stop.lastAnswer = '';
  const outcome = await send(agentId, tries === 0 ? command : { ...command, id: `${command.id}-r${tries}` }, stop.fence)
    .catch((err: unknown) => {
      console.error(`[agentStopDelivery] sending ${describe(stop)} threw:`, err);
      return 'error';
    });
  if (outcome === 'superseded') {
    finish(stop, 'superseded');
    return;
  }
  // The agent may have refused it already, while the lease was read.
  stop.lastAnswer ||= outcome;
  scheduleRepeat(stop);
}

/** Attempts beyond the limit wait their turn; a stop has one timer, one place here or one attempt, never two. */
function run(stop: PendingStop): void {
  stop.timer = undefined;
  if (inFlight >= AGENT_STOP_MAX_CONCURRENT) {
    queued.add(stop);
    return;
  }
  inFlight += 1;
  const started = epoch;
  void attempt(stop).finally(() => {
    if (started !== epoch) return;
    inFlight -= 1;
    const next = queued.values().next().value;
    if (!next) return;
    queued.delete(next);
    run(next);
  });
}

/** Repeat until the answer, or the end of the window, takes the stop out of {@link stops}. */
function scheduleRepeat(stop: PendingStop): void {
  if (stopped || stops.get(stop.key) !== stop) return;
  if (stop.timer) clearTimeout(stop.timer);
  const wait = AGENT_STOP_RETRY_WAITS_MS[Math.max(Math.min(stop.tries, AGENT_STOP_RETRY_WAITS_MS.length), 1) - 1]!;
  const base = stop.lastAnswer === 'sent' ? Math.max(wait, AGENT_STOP_ANSWER_WAIT_MS) : wait;
  stop.timer = setTimeout(() => run(stop), base * (1 + Math.random() * AGENT_STOP_RETRY_JITTER));
  stop.timer.unref?.();
}

/** Take the stop out of every structure here. Its answer waiter is the caller's. */
function forget(stop: PendingStop): void {
  stops.delete(stop.key);
  queued.delete(stop);
  if (stop.timer) clearTimeout(stop.timer);
  const left = (perAgent.get(stop.agentId) ?? 1) - 1;
  if (left > 0) perAgent.set(stop.agentId, left);
  else perAgent.delete(stop.agentId);
}

function finish(stop: PendingStop, result: 'confirmed' | 'given_up' | 'superseded'): void {
  if (stops.get(stop.key) !== stop) return;
  forget(stop);
  stopsTotal.inc({ result });
  if (result === 'confirmed') return;
  if (result === 'superseded') {
    // Clears the answer's timer; `finish` finds the stop gone.
    answers.resolveLocal(stop.key, 'done');
    console.warn(`[agentStopDelivery] ${describe(stop)} is not repeated after ${stop.tries} attempts: a newer owner holds the session id`);
    return;
  }
  const message = `[agentStopDelivery] ${describe(stop)} was not confirmed after ${stop.tries} attempts (last answer: ${stop.lastAnswer || 'none'}); what it stops may still be running`;
  console.error(message);
  // An agent that stays away is ordinary. Any other answer is a fault on this side.
  if (stop.lastAnswer !== 'offline') captureException(new Error(message));
}

/**
 * Past the caps: one attempt through the agent's owner, not tracked and not
 * repeated. Those attempts are capped too. Past that it is not taken: a write
 * here alone would reach nothing for an agent that moved, so the caller keeps
 * it. Returns whether it was taken.
 */
function sendOnce(agentId: string, command: AgentStopCommand, fence?: AgentStopFence): boolean {
  if (Date.now() - overflowLoggedAt >= OVERFLOW_LOG_INTERVAL_MS) {
    overflowLoggedAt = Date.now();
    console.error(`[agentStopDelivery] ${stops.size} stops are waiting (${perAgent.get(agentId) ?? 0} of this agent): ${describe({ command, agentId })} and others now get one attempt, not repeated`);
  }
  if (overflowInFlight >= AGENT_STOP_MAX_CONCURRENT) {
    stopsTotal.inc({ result: 'overflow_deferred' });
    return false;
  }
  overflowInFlight += 1;
  const started = epoch;
  runOutsideDbContext(() => {
    void (async () => {
      const verdict = fence ? await fenceVerdict(fence) : 'current';
      if (verdict === 'superseded') return 'superseded';
      // Held back, as a tracked attempt is; with no repeat, it is not sent.
      if (verdict === 'unknown') return 'generation unknown';
      return send(agentId, command, fence);
    })()
      .catch((err: unknown) => {
        console.error(`[agentStopDelivery] sending ${describe({ command, agentId })} threw:`, err);
        return 'error';
      })
      .then((outcome) => {
        // `indeterminate` may have been written, or not: it is not reported as sent.
        if (outcome === 'sent') stopsTotal.inc({ result: 'overflow' });
        else if (outcome === 'superseded') stopsTotal.inc({ result: 'superseded' });
        else reportUnsent(agentId, command, outcome);
      })
      .finally(() => { if (started === epoch) overflowInFlight -= 1; });
  });
  return true;
}

/**
 * A stop past the caps did not reach the agent, and is not repeated: what it
 * stops may still be running. Counted every time; logged, and reported unless
 * the agent is connected nowhere, once a minute.
 */
function reportUnsent(agentId: string, command: AgentStopCommand, outcome: string): void {
  stopsTotal.inc({ result: 'overflow_unsent' });
  if (Date.now() - unsentLoggedAt < OVERFLOW_LOG_INTERVAL_MS) return;
  unsentLoggedAt = Date.now();
  const message = `[agentStopDelivery] ${describe({ command, agentId })} was past the caps and did not reach the agent (${outcome}); what it stops may still be running`;
  console.error(message);
  if (outcome !== 'offline') captureException(new Error(message));
}

/**
 * Never throws and waits for nothing. The relay refuses to run inside a DB
 * context, so this leaves the caller's. A stop that is already being delivered
 * is not started again. `fence` names the session and the generation that
 * issued the stop, when a newer generation may start under the session id.
 *
 * Returns whether the stop was taken. False only when every cap is full: it
 * was not sent anywhere, and the caller keeps it, to offer it again later
 * ({@link deliverAgentStopUntilTaken}) or at its own next sweep.
 */
export function deliverAgentStop(agentId: string, command: AgentStopCommand, fence?: AgentStopFence): boolean {
  const key = keyOf(agentId, command.id);
  if (stops.has(key)) return true;
  if (stopped) {
    localAgentSockets()?.sendCommandToAgent(agentId, command);
    return true;
  }
  const ofAgent = perAgent.get(agentId) ?? 0;
  if (stops.size >= AGENT_STOP_MAX_PENDING || ofAgent >= AGENT_STOP_MAX_PENDING_PER_AGENT) {
    return sendOnce(agentId, command, fence);
  }
  const stop: PendingStop = { key, agentId, command, ...(fence ? { fence } : {}), tries: 0, lastAnswer: '' };
  stops.set(key, stop);
  perAgent.set(agentId, ofAgent + 1);
  runOutsideDbContext(() => {
    answers.register(key, AGENT_STOP_RETRY_WINDOW_MS, ({ kind }) => finish(stop, kind !== 'timeout' ? 'confirmed' : 'given_up'));
    run(stop);
  });
  return true;
}

/**
 * {@link deliverAgentStop} for a caller with no retry of its own: a stop that
 * is not taken is offered again at {@link AGENT_STOP_RETRY_WAITS_MS}, and past
 * the last of them counted and reported as not sent. Never throws.
 */
export function deliverAgentStopUntilTaken(agentId: string, command: AgentStopCommand, fence?: AgentStopFence, offered = 0): void {
  if (deliverAgentStop(agentId, command, fence)) return;
  if (offered >= AGENT_STOP_RETRY_WAITS_MS.length) {
    reportUnsent(agentId, command, 'not taken');
    return;
  }
  const started = epoch;
  const timer = setTimeout(() => {
    requeued.delete(timer);
    if (started !== epoch) return;
    deliverAgentStopUntilTaken(agentId, command, fence, offered + 1);
  }, AGENT_STOP_RETRY_WAITS_MS[offered]!);
  timer.unref?.();
  requeued.add(timer);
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
    forget(stop);
    // Clears its timer; `finish` finds the stop gone.
    answers.resolveLocal(stop.key, 'done');
  }
  queued.clear();
  perAgent.clear();
}

function clearRequeued(): void {
  for (const timer of requeued) clearTimeout(timer);
  requeued.clear();
}

/** Shutdown: nothing is tried any more. */
export async function stopAgentStopDelivery(): Promise<void> {
  stopped = true;
  for (const stop of stops.values()) {
    console.warn(`[agentStopDelivery] ${describe(stop)} is given up for shutdown; what it stops may still be running`);
  }
  if (requeued.size > 0) console.warn(`[agentStopDelivery] ${requeued.size} stops not taken yet are given up for shutdown; what they stop may still be running`);
  forgetAll();
  clearRequeued();
}

export function __resetAgentStopDeliveryForTest(): void {
  forgetAll();
  clearRequeued();
  epoch += 1;
  inFlight = 0;
  overflowInFlight = 0;
  overflowLoggedAt = 0;
  unsentLoggedAt = 0;
  stopped = false;
}

export function __agentStopDeliveryStateForTest(): { pending: number; queued: number; perAgent: number } {
  return { pending: stops.size, queued: queued.size, perAgent: perAgent.size };
}
