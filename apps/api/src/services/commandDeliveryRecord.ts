/**
 * Which agent sessions each command was handed to (#14621, command reconcile).
 *
 * An agent that reconnects can say "I never accepted this command". That is
 * only proof when its store was opened by every session the command was handed
 * to, so each hand-off is recorded in Redis BEFORE it is made. A record that
 * cannot be written means the command is not handed over on that path. A record
 * for a hand-off that then failed is harmless: it only makes the server more
 * careful.
 *
 * Whether a command's deliveries are recorded is settled by the process that
 * claims it (`commandReconcileEnabledForOrg`), once for the whole claim. Nothing
 * here is called for a claim made with the switch off. Every call is bounded by
 * COMMAND_DELIVERY_RECORD_WAIT_MS and rejects when Redis fails or is late.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { ChainableCommander } from 'ioredis';
import { Counter } from 'prom-client';
import { getCommandTimeoutMs } from './commandTimeouts';
import { metricsRegistry } from './metricsRegistry';
import { getRedis } from './redis';

export type CommandDelivery = {
  /**
   * The session whose durable store has the command, if any has. Null when that
   * is not known: the agent named no usable session, or its connection offered
   * no reconcile, so that it need not have noted what it got.
   */
  sessionId: string | null;
  /** The connection's presence epoch. Null for a heartbeat, or while Redis has not given one. */
  epoch: number | null;
  transport: 'ws' | 'heartbeat';
  /** The claim it was made under: the row's `executed_at` in epoch ms. */
  claimedAtMs: number;
  /** When it was recorded, by the Redis clock. Can be late: a record that timed out may still land. */
  atMs: number;
};

/** One command of a hand-off. `claimedAt` is what the claim wrote to `executed_at`. */
export type RecordedCommand = { id: string; ttlMs: number; claimedAt: Date };

/** How long a hand-off waits for its record. A healthy Redis answers in one round trip. */
export const COMMAND_DELIVERY_RECORD_WAIT_MS = 500;
const HOUR_MS = 3_600_000;
const MAX_RECORD_TTL_MS = 25 * HOUR_MS;
/** Longer than any record. Every delivery to the session starts it again, over either transport. */
const SESSION_TTL_MS = 26 * HOUR_MS;
const OPEN_MARKER_RETRY_MS = 30_000;
/** A live socket writes its open marker again this often, so a connection that lasts for days stays on record. */
const OPEN_MARKER_RENEW_MS = 6 * HOUR_MS;

const deliveryKey = (commandId: string) => `cmd-reconcile:delivery:${commandId.toLowerCase()}`;
const sessionKey = (agentId: string, sessionId: string) => `cmd-reconcile:session:${agentId}:${sessionId}`;
/** A connection whose epoch is not known can never be matched with its close, so its session is never taken to have ended. */
const markerField = (event: 'open' | 'closed', epoch: number | null) => `${event}:${epoch ?? 'unknown'}`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The session id from the agent's session header, in lower case. Anything but one UUID is null, as if absent. */
export function parseAgentSessionHeader(value: string | undefined): string | null {
  return value !== undefined && UUID_RE.test(value) ? value.toLowerCase() : null;
}

/** The command's own deadline plus one hour, at most 25 hours. */
export function commandDeliveryRecordTtlMs(type: string, payload: unknown): number {
  const fields = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  return Math.min(Math.max(0, getCommandTimeoutMs(type, fields)) + HOUR_MS, MAX_RECORD_TTL_MS);
}

// KEYS[1] the session's markers, KEYS[2..] one list per command. ARGV: the
// marker field ('' for none), the markers' TTL, the part of the entry the
// commands share, then per list its TTL and its claim. The
// connection is marked open together with the delivery, so an open marker that
// was lost earlier cannot hide it. PEXPIRE makes no key where there is none.
const RECORD_LUA = `
local t = redis.call('TIME')
local at = string.format('%.0f', tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000))
if ARGV[1] ~= '' then redis.call('HSETNX', KEYS[1], ARGV[1], at) end
redis.call('PEXPIRE', KEYS[1], ARGV[2])
for i = 2, #KEYS do
  local ttl, claim = ARGV[2 * i], ARGV[2 * i + 1]
  redis.call('RPUSH', KEYS[i], ARGV[3] .. ',"claimedAtMs":' .. claim .. ',"atMs":' .. at .. '}')
  if redis.call('PTTL', KEYS[i]) < tonumber(ttl) then redis.call('PEXPIRE', KEYS[i], ttl) end
end
return #KEYS - 1
`;

// KEYS[1] the session's markers, each with the Redis time (ms) it was first set. ARGV: field, TTL.
const MARK_LUA = `
local t = redis.call('TIME')
redis.call('HSETNX', KEYS[1], ARGV[1], string.format('%.0f', tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)))
return redis.call('PEXPIRE', KEYS[1], ARGV[2])
`;

function redisClient() {
  const redis = getRedis();
  if (!redis) throw new Error('Redis is not available');
  return redis;
}

async function withinBound<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        // setImmediate: after an event-loop stall the answer may already be there, waiting to be read.
        timer = setTimeout(() => setImmediate(() => {
          reject(new Error(`Redis did not answer within ${COMMAND_DELIVERY_RECORD_WAIT_MS} ms`));
        }), COMMAND_DELIVERY_RECORD_WAIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Record one hand-off of `commands` to one agent session, all or nothing as
 * far as the caller may assume. Await it before the hand-off, and hand nothing
 * over when it rejects. `connectedSessionId` is the session whose socket it goes
 * out on, also where the delivery does not count as that session's: the
 * connection is on record as open either way.
 */
export async function recordCommandDeliveries(
  agentId: string,
  commands: ReadonlyArray<RecordedCommand>,
  delivery: Omit<CommandDelivery, 'claimedAtMs' | 'atMs'>,
  connectedSessionId: string | null = delivery.sessionId,
): Promise<void> {
  if (commands.length === 0) return;
  const { sessionId, epoch, transport } = delivery;
  const marker = connectedSessionId !== null && transport === 'ws' ? markerField('open', epoch) : '';
  try {
    await withinBound(redisClient().eval(
      RECORD_LUA, commands.length + 1,
      sessionKey(agentId, connectedSessionId ?? 'unknown'), ...commands.map(({ id }) => deliveryKey(id)),
      marker, String(SESSION_TTL_MS), JSON.stringify({ sessionId, epoch, transport }).slice(0, -1),
      ...commands.flatMap(({ ttlMs, claimedAt }) => [String(Math.ceil(ttlMs)), String(claimedAt.getTime())]),
    ));
    recordsTotal.inc({ result: 'recorded' }, commands.length);
  } catch (err) {
    recordsTotal.inc({ result: 'failed' }, commands.length);
    warnFailure('delivery record', err);
    throw err;
  }
}

/** Every recorded delivery, oldest first; null when there is none. Rejects when Redis cannot say. */
export async function readCommandDeliveries(commandId: string): Promise<CommandDelivery[] | null> {
  const entries = await withinBound(redisClient().lrange(deliveryKey(commandId), 0, -1));
  return entries.length === 0 ? null : entries.map((entry) => JSON.parse(entry) as CommandDelivery);
}

/** What Redis holds about some commands of one agent, all it takes to judge a "never accepted". */
export interface DeliveryEvidence {
  /** The Redis clock when this was read (ms), the one `atMs` is on. */
  nowMs: number;
  /** By command id in lower case, oldest delivery first. A command without a record is missing. */
  deliveries: ReadonlyMap<string, CommandDelivery[]>;
  /** The markers of every session named in those deliveries but the one asking. */
  sessions: ReadonlyMap<string, Readonly<Record<string, string>>>;
}

/** Two round trips however many commands. Rejects when Redis cannot say. */
export async function readDeliveryEvidence(
  agentId: string,
  ownSessionId: string,
  commandIds: readonly string[],
): Promise<DeliveryEvidence> {
  const pipeline = redisClient().pipeline().time();
  for (const id of commandIds) pipeline.lrange(deliveryKey(id), 0, -1);
  const [time, ...lists] = await answersOf(pipeline) as [[string, string], ...string[][]];
  const deliveries = new Map(commandIds.flatMap((id, i) =>
    (lists[i]!.length === 0 ? [] : [[id.toLowerCase(), lists[i]!.map((entry) => JSON.parse(entry) as CommandDelivery)]])));

  const others = new Set([...deliveries.values()].flat().map(({ sessionId }) => sessionId));
  others.delete(ownSessionId);
  others.delete(null);
  const sessionIds = [...others] as string[];
  const sessions = new Map<string, Record<string, string>>();
  if (sessionIds.length > 0) {
    const markers = redisClient().pipeline();
    for (const id of sessionIds) markers.hgetall(sessionKey(agentId, id));
    (await answersOf(markers) as Array<Record<string, string>>).forEach((fields, i) => sessions.set(sessionIds[i]!, fields));
  }
  return { nowMs: Number(time[0]) * 1_000 + Math.floor(Number(time[1]) / 1_000), deliveries, sessions };
}

/** Every answer of the pipeline; rejects when one of them is an error, or late. */
async function answersOf(pipeline: ChainableCommander): Promise<unknown[]> {
  const replies = await withinBound(pipeline.exec());
  if (!replies) throw new Error('Redis did not run the pipeline');
  return replies.map(([err, value]) => {
    if (err) throw err;
    return value;
  });
}

/**
 * Whether one of the deliveries was made under the row's current claim. Matched
 * exactly, never by time: a record that timed out can land after a later claim,
 * and a claim made with the switch off is handed over without a record. Without
 * one for this claim, where the command went is not known.
 */
export function recordedUnderClaim(deliveries: readonly CommandDelivery[], executedAt: Date): boolean {
  return deliveries.some(({ claimedAtMs }) => claimedAtMs === executedAt.getTime());
}

/** Mark that a connection of the session opened or closed. One field per connection and event, so order does not matter. */
export async function markAgentSessionConnection(
  agentId: string,
  sessionId: string,
  epoch: number | null,
  event: 'open' | 'closed',
): Promise<void> {
  await withinBound(redisClient().eval(
    MARK_LUA, 1, sessionKey(agentId, sessionId), markerField(event, epoch), String(SESSION_TTL_MS),
  ));
}

/**
 * Whether these markers of a session say that it had ended when the connection
 * `epoch` was accepted: every connection of it on record opened, closed, and had
 * closed by then, and the last close came after the last delivery to it. An
 * epoch is the Redis time of its accept in microseconds (agentPresence.ts), so
 * one clock decides. A close that came after it says nothing: taking an agent's
 * place is what closes the other one, which may live on. Nor does a delivery
 * after the last close: that session's heartbeats went on without a socket.
 * False when nothing is known, so a process that died, and wrote no `closed`,
 * leaves its sessions open.
 */
export function sessionEndedBefore(
  markers: Readonly<Record<string, string>>,
  epoch: number | null,
  lastDeliveryAtMs: number,
): boolean {
  if (epoch === null) return false;
  const connections = new Set(Object.keys(markers).map((field) => field.slice(field.indexOf(':') + 1)));
  let lastCloseAtMs = -Infinity;
  for (const connection of connections) {
    const closedAtMs = Number(markers[`closed:${connection}`]); // NaN when it has not closed
    // A close alone: what else was known about the session has expired.
    if (!(`open:${connection}` in markers) || !Number.isFinite(closedAtMs)) return false;
    lastCloseAtMs = Math.max(lastCloseAtMs, closedAtMs);
  }
  // The markers have whole milliseconds, rounded down.
  return lastCloseAtMs > lastDeliveryAtMs && (lastCloseAtMs + 1) * 1_000 <= epoch;
}

/**
 * The markers of one socket. The connect does not wait for `opened`; it is
 * retried, and later renewed, while the socket lives. `closed` is written once,
 * and only for a socket that opened: one that was turned away says nothing
 * about the session. Losing it only leaves the session looking open.
 */
export function trackAgentSessionConnection(
  agentId: string,
  sessionId: string,
  socket: { readonly epoch: number | null },
): { opened(): void; closed(): void } {
  let state: 'new' | 'open' | 'closed' = 'new';
  let next: ReturnType<typeof setTimeout> | undefined;
  const open = async (): Promise<void> => {
    let delayMs = OPEN_MARKER_RENEW_MS;
    try {
      await markAgentSessionConnection(agentId, sessionId, socket.epoch, 'open');
    } catch (err) {
      warnFailure('session open marker', err);
      delayMs = OPEN_MARKER_RETRY_MS;
    }
    if (state !== 'open') return;
    next = setTimeout(() => void open(), delayMs);
    next.unref?.();
  };
  return {
    opened: () => {
      state = 'open';
      void open();
    },
    closed: () => {
      const opened = state === 'open';
      state = 'closed';
      clearTimeout(next);
      if (!opened || socket.epoch === null) return;
      markAgentSessionConnection(agentId, sessionId, socket.epoch, 'closed')
        .catch((err: unknown) => warnFailure('session closed marker', err));
    },
  };
}

/**
 * Whether commands handed to the device's agent have no result yet, as a column
 * of a select on `devices`: the connect reads it on the row it already loads.
 * Served by the partial index idx_device_commands_device_open, whose predicate
 * the literal status proves. `devices.id` is written out as in
 * `deviceHasBackupCatchUp`: Drizzle would render it unqualified here.
 */
export function deviceHasOpenSentCommands(): SQL<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM device_commands
    WHERE device_commands.device_id = devices.id
      AND device_commands.status = 'sent'
      AND device_commands.target_role = 'agent'
  )`;
}

// During a Redis outage every hand-off fails: one line per operation per minute.
const FAILURE_LOG_INTERVAL_MS = 60_000;
const lastFailureLog = new Map<string, { at: number; suppressed: number }>();

function warnFailure(operation: string, err: unknown): void {
  const now = Date.now();
  const last = lastFailureLog.get(operation);
  if (last && now - last.at < FAILURE_LOG_INTERVAL_MS) {
    last.suppressed += 1;
    return;
  }
  lastFailureLog.set(operation, { at: now, suppressed: 0 });
  const more = last?.suppressed ? ` (${last.suppressed} more since the last report)` : '';
  console.warn(`[CommandReconcile] ${operation} failed${more}:`, err instanceof Error ? err.message : err);
}

export const COMMAND_DELIVERY_RECORDS_METRIC = 'breeze_command_delivery_records_total';

const recordsTotal: Counter<'result'> =
  (metricsRegistry.getSingleMetric(COMMAND_DELIVERY_RECORDS_METRIC) as Counter<'result'> | undefined)
  ?? new Counter({
    name: COMMAND_DELIVERY_RECORDS_METRIC,
    help: 'Command hand-offs recorded for command reconcile (#14621). failed: not handed over on that path. withheld: not handed over either, to keep its place behind one that was given back (its record failed, or its deadline passed)',
    labelNames: ['result'],
    registers: [metricsRegistry],
  });
for (const result of ['recorded', 'failed', 'withheld'] as const) recordsTotal.inc({ result }, 0);

export const countWithheldDelivery = (): void => recordsTotal.inc({ result: 'withheld' });
