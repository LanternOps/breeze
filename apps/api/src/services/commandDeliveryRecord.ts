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
 * Callers ask `commandReconcileEnabledForOrg` first; nothing here is called
 * while the switch is off. Every call is bounded by
 * COMMAND_DELIVERY_RECORD_WAIT_MS and rejects when Redis fails or is late.
 */
import { sql, type SQL } from 'drizzle-orm';
import { Counter } from 'prom-client';
import { getCommandTimeoutMs } from './commandTimeouts';
import { metricsRegistry } from './metricsRegistry';
import { getRedis } from './redis';

export type CommandDelivery = {
  /** Null when the agent sent no usable session header. */
  sessionId: string | null;
  /** The connection's presence epoch. Null for a heartbeat, or while Redis has not given one. */
  epoch: number | null;
  transport: 'ws' | 'heartbeat';
  /** The claim it was made under: the row's `executed_at` in epoch ms. Null when the caller named none. */
  claimedAtMs: number | null;
  /** When it was recorded, by the Redis clock. Can be late: a record that timed out may still land. */
  atMs: number;
};

/** One command of a hand-off. `claimedAt` is what the claim wrote to `executed_at`. */
export type RecordedCommand = { id: string; ttlMs: number; claimedAt?: Date };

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

/**
 * Whether a command can have a server row an agent could be asked about. Rows
 * have UUID ids; session-bound frames (terminal, desktop, tunnel, proxy) and
 * probes have prefixed ones and are never recorded.
 */
export function isRecordableCommandId(commandId: string): boolean {
  return UUID_RE.test(commandId);
}

/** The command's own deadline plus one hour, at most 25 hours. */
export function commandDeliveryRecordTtlMs(type: string, payload: unknown): number {
  const fields = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  return Math.min(Math.max(0, getCommandTimeoutMs(type, fields)) + HOUR_MS, MAX_RECORD_TTL_MS);
}

// KEYS[1] the session's markers, KEYS[2..] one list per command. ARGV: the
// marker field ('' for none), the markers' TTL, the part of the entry the
// commands share, then per list its TTL and its claim ('null' for none). The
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
 * over when it rejects.
 */
export async function recordCommandDeliveries(
  agentId: string,
  commands: ReadonlyArray<RecordedCommand>,
  delivery: Omit<CommandDelivery, 'claimedAtMs' | 'atMs'>,
): Promise<void> {
  if (commands.length === 0) return;
  const { sessionId, epoch, transport } = delivery;
  const marker = sessionId !== null && transport === 'ws' ? markerField('open', epoch) : '';
  try {
    await withinBound(redisClient().eval(
      RECORD_LUA, commands.length + 1,
      sessionKey(agentId, sessionId ?? 'unknown'), ...commands.map(({ id }) => deliveryKey(id)),
      marker, String(SESSION_TTL_MS), JSON.stringify({ sessionId, epoch, transport }).slice(0, -1),
      ...commands.flatMap(({ ttlMs, claimedAt }) => [String(Math.ceil(ttlMs)), String(claimedAt?.getTime() ?? null)]),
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

/**
 * Whether one of the deliveries was made under the row's current claim. Matched
 * exactly, never by time: a record that timed out can land after a later claim,
 * and a process or organization with the switch off hands a claim over without
 * a record. Without one for this claim, where the command went is not known.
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
 * Whether the session is known to have ended before the connection `epoch` was
 * accepted: every connection of it that is on record opened, closed, and was
 * accepted earlier, and the last close came after the last delivery to it. A
 * later delivery means its heartbeats went on without a socket. False when
 * nothing is known: a process that died writes no `closed`, so its sessions are
 * never taken to have ended. Rejects when Redis cannot say.
 */
export async function agentSessionEndedBefore(
  agentId: string,
  sessionId: string,
  epoch: number | null,
  lastDeliveryAtMs: number,
): Promise<boolean> {
  if (epoch === null) return false;
  const markers = await withinBound(redisClient().hgetall(sessionKey(agentId, sessionId)));
  const connections = new Set(Object.keys(markers).map((field) => field.slice(field.indexOf(':') + 1)));
  let lastCloseAtMs = -Infinity;
  for (const connection of connections) {
    const closedAtMs = Number(markers[`closed:${connection}`]); // NaN when it has not closed
    // A close alone: what else was known about the session has expired.
    if (!(`open:${connection}` in markers) || !Number.isFinite(closedAtMs) || !(Number(connection) < epoch)) return false;
    lastCloseAtMs = Math.max(lastCloseAtMs, closedAtMs);
  }
  return lastCloseAtMs > lastDeliveryAtMs;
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
    help: 'Command hand-offs recorded for command reconcile; failed means the command was not handed over on that path (#14621)',
    labelNames: ['result'],
    registers: [metricsRegistry],
  });
for (const result of ['recorded', 'failed'] as const) recordsTotal.inc({ result }, 0);
