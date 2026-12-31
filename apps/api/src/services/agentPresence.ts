// apps/api/src/services/agentPresence.ts
import { randomUUID } from 'node:crypto';
import { Counter } from 'prom-client';
import { metricsRegistry } from './metricsRegistry';
import { getRedis } from './redis';

// Fenced presence leases for agent WebSockets (wave 3.5b, #4084; epoch order
// #13656 W2a). A lease is an ADMISSION HINT for the command relay: the
// socket-owning process's in-memory map stays authoritative.
//
// Order. When two sockets of one agent overlap on two API processes, the one
// accepted later owns the lease. "Later" is decided by Redis, the one clock
// every process shares: fixAgentPresenceEpoch() runs one script at accept that
// returns max(last epoch + 1, Redis TIME in microseconds). If that call fails
// or takes longer than AGENT_PRESENCE_EPOCH_WAIT_MS the socket connects
// without an epoch, and its first lease write derives one: Redis TIME minus
// the socket's age on this process's monotonic clock. No process's wall clock
// is ever compared with another's. A derived epoch is as late as that write was
// delayed, so an older socket can then outrank a newer one; the newer one
// closes, and its next dial wins.
//
// Two rules, both one server-side compare (Lua):
//   - write:   take or refresh the lease unless a newer socket holds it;
//   - release: delete the lease unless a newer socket holds it.
// A lease written by a process that predates epochs has none: any write
// replaces it, and no other socket's release deletes it (its order is unknown).
//
// `since` is the lease's creation id: set when the script creates the lease,
// kept by every refresh, and returned by every write. A socket that reads the
// same `since` twice knows its lease existed without a gap in between, whatever
// happened to the answers (a lost reply, a command ioredis sent twice).
//
// The live-instance registry (instanceRegistry.ts) is never consulted here: a
// registry miss does not prove the other process is dead.
const PRESENCE_KEY_PREFIX = 'agent-presence:';
/** One key for the whole fleet: upgrade requests are not authenticated yet when it is used, so they must not create keys. */
export const AGENT_PRESENCE_EPOCH_KEY = 'agent-presence-epoch';
export const AGENT_PRESENCE_TTL_MS = 90_000;
/**
 * How long after accept an epoch answer still counts. Short: an epoch request
 * that executes late ranks its socket as if it had been accepted late.
 */
export const AGENT_PRESENCE_EPOCH_WAIT_MS = 250;

export interface AgentPresenceLease {
  instanceId: string;
  connectionToken: string;
  /** Absent on a lease written by a process that predates epochs. */
  epoch?: number;
}

/** One accepted socket, as the lease sees it. */
export interface AgentPresenceIdentity {
  readonly connectionToken: string;
  /** This process's monotonic clock (ms) at accept. Compared only within the process. */
  readonly acceptedAt: number;
  /** Null until Redis gave one (at accept, or at the first lease write that answered). */
  epoch: number | null;
}

/**
 * `created`: this write made the lease (it was empty, or held an older
 * socket's). `refreshed`: it already was this socket's. `superseded`: a newer
 * socket holds it and nothing was written. `error`: Redis did not answer; the
 * write may or may not have happened.
 */
export type AgentPresenceWriteResult = 'created' | 'refreshed' | 'superseded' | 'error';
export type AgentPresenceWrite =
  | { result: 'created'; since: number }
  | { result: 'refreshed'; since: number }
  | { result: 'superseded' }
  | { result: 'error' };
/**
 * `released`: after this call neither this socket nor an older one holds the
 * lease. `superseded`: another socket holds it, newer or of unknown order, and
 * it was left alone. `error`: Redis did not answer. A close skips its offline
 * write only on `superseded`.
 */
export type AgentPresenceReleaseResult = 'released' | 'superseded' | 'error';

// The scripts run server-side in Redis (ioredis Lua API, not JS eval). Values
// come in as ARGV, never interpolated. Redis runs as a standalone primary
// (services/remoteWsRedisTopology.ts). `%.0f`, not tostring or cjson: both
// round a microsecond number.

// KEYS[1] epoch counter. A lost or expired counter costs nothing: TIME is past it.
const TAKE_EPOCH_LUA = `
local t = redis.call('TIME')
local epoch = math.max((tonumber(redis.call('GET', KEYS[1])) or 0) + 1, tonumber(t[1]) * 1000000 + tonumber(t[2]))
redis.call('SET', KEYS[1], string.format('%.0f', epoch), 'EX', 86400)
return epoch
`;

// KEYS[1] lease, KEYS[2] epoch counter. ARGV: instanceId, token, epoch ('' =
// not known), socket age in ms, TTL. Returns { result, epoch, since } with
// result 2 = created, 1 = refreshed, 0 = superseded. Where this script assigns
// an epoch or refuses one, the counter is raised to the winner's, so the next
// socket accepted ranks above both: a refused socket's redial wins.
const WRITE_LEASE_LUA = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000000 + tonumber(t[2])
local function raise(to)
  if to > (tonumber(redis.call('GET', KEYS[2])) or 0) then
    redis.call('SET', KEYS[2], string.format('%.0f', to), 'EX', 86400)
  end
end
local holder, held, since
local raw = redis.call('GET', KEYS[1])
if raw then
  local ok, lease = pcall(cjson.decode, raw)
  if ok and type(lease) == 'table' and type(lease.connectionToken) == 'string' then
    holder, held, since = lease.connectionToken, tonumber(lease.epoch), tonumber(lease.since)
  end
end
if holder == ARGV[2] and held and since then
  redis.call('PEXPIRE', KEYS[1], ARGV[5])
  return { 1, held, since }
end
local epoch = tonumber(ARGV[3])
if not epoch then
  epoch = now - math.floor(tonumber(ARGV[4]) * 1000)
  raise(epoch)
end
if holder and holder ~= ARGV[2] and held and (held > epoch or (held == epoch and holder > ARGV[2])) then
  raise(held)
  return { 0, epoch, 0 }
end
redis.call('SET', KEYS[1],
  '{"instanceId":' .. cjson.encode(ARGV[1]) .. ',"connectionToken":' .. cjson.encode(ARGV[2])
  .. ',"epoch":' .. string.format('%.0f', epoch) .. ',"since":' .. string.format('%.0f', now) .. '}',
  'PX', ARGV[5])
return { 2, epoch, now }
`;

// KEYS[1] lease. ARGV: token, epoch ('' = not known). 1 = released, 0 =
// superseded. With an epoch missing on either side the order is unknown, so
// another token's lease stays.
const RELEASE_LEASE_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 1 end
local ok, lease = pcall(cjson.decode, raw)
if ok and type(lease) == 'table' and type(lease.connectionToken) == 'string' and lease.connectionToken ~= ARGV[1] then
  local held = tonumber(lease.epoch)
  local mine = tonumber(ARGV[2])
  if not held or not mine or held > mine or (held == mine and lease.connectionToken > ARGV[1]) then return 0 end
end
redis.call('DEL', KEYS[1])
return 1
`;

function presenceKey(agentId: string): string {
  return `${PRESENCE_KEY_PREFIX}${agentId}`;
}

function shortId(agentId: string): string {
  return agentId.slice(0, 12);
}

// During a Redis outage every socket's pong fails; one line per operation per
// minute, with a count of what was suppressed, keeps the log readable.
const FAILURE_LOG_INTERVAL_MS = 60_000;
const failureLog = new Map<string, { at: number; suppressed: number }>();

function warnPresenceFailure(operation: string, agentId: string, err: unknown): void {
  const now = Date.now();
  const entry = failureLog.get(operation);
  if (entry && now - entry.at < FAILURE_LOG_INTERVAL_MS) {
    entry.suppressed += 1;
    return;
  }
  failureLog.set(operation, { at: now, suppressed: 0 });
  const more = entry && entry.suppressed > 0 ? ` (${entry.suppressed} more since the last report)` : '';
  console.warn(`[AgentPresence] ${operation} failed for ${shortId(agentId)}${more}:`, err instanceof Error ? err.message : err);
}

/** TEST ONLY: forget the failure-log rate limit. */
export function __resetAgentPresenceFailureLogForTests(): void {
  failureLog.clear();
}

/**
 * Unconditional SET of a lease. TEST AND FIXTURE SEEDING ONLY: production
 * writes go through {@link writeAgentPresenceFenced} (agentPresence.test.ts
 * fails on any other production caller).
 */
export async function setAgentPresence(agentId: string, lease: AgentPresenceLease): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.set(presenceKey(agentId), JSON.stringify(lease), 'PX', AGENT_PRESENCE_TTL_MS);
  } catch (err) {
    console.warn(`[AgentPresence] set failed for ${shortId(agentId)}:`, err);
  }
}

/** The identity of a socket whose upgrade request is being accepted now. No I/O. */
export function acceptAgentSocket(): AgentPresenceIdentity {
  return { connectionToken: randomUUID(), acceptedAt: performance.now(), epoch: null };
}

/**
 * Ask Redis for the socket's place in the acceptance order. Resolves within
 * AGENT_PRESENCE_EPOCH_WAIT_MS and never rejects. Without an answer by then the
 * socket has no epoch (a later answer is ignored) and its first lease write
 * derives one, so a connect never depends on this call.
 */
export async function fixAgentPresenceEpoch(socket: AgentPresenceIdentity): Promise<void> {
  try {
    const epoch = await takeEpoch();
    if (epoch === 'no-redis') return;
    // The age, not only the timer: after an event-loop stall a late answer can
    // still win the race.
    const age = performance.now() - socket.acceptedAt;
    if (epoch === null || age > AGENT_PRESENCE_EPOCH_WAIT_MS) throw new Error(`no answer within ${AGENT_PRESENCE_EPOCH_WAIT_MS} ms`);
    socket.epoch = epoch;
  } catch (err) {
    warnPresenceFailure('epoch', socket.connectionToken, err);
  }
}

/**
 * A disconnect's place in the same acceptance order (#13656 W2c): every socket
 * accepted before this call has a lower epoch, every one accepted after it a
 * higher one, also when the Redis clock steps back (the counter never does).
 * Resolves within AGENT_PRESENCE_EPOCH_WAIT_MS and never rejects; null when
 * Redis gave no answer, so the caller cannot order the disconnect.
 */
export async function takeAgentDisconnectFence(): Promise<number | null> {
  try {
    const epoch = await takeEpoch();
    if (epoch === 'no-redis') return null;
    if (epoch === null) throw new Error(`no answer within ${AGENT_PRESENCE_EPOCH_WAIT_MS} ms`);
    return epoch;
  } catch (err) {
    warnPresenceFailure('disconnect fence', 'all', err);
    return null;
  }
}

/** The next value of the shared order, or null without one within AGENT_PRESENCE_EPOCH_WAIT_MS. Rejects when Redis does. */
async function takeEpoch(): Promise<number | null | 'no-redis'> {
  const redis = getRedis();
  if (!redis) return 'no-redis';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const epoch = await Promise.race([
      redis.eval(TAKE_EPOCH_LUA, 1, AGENT_PRESENCE_EPOCH_KEY),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), AGENT_PRESENCE_EPOCH_WAIT_MS);
      }),
    ]);
    return typeof epoch === 'number' ? epoch : null;
  } finally {
    clearTimeout(timer);
  }
}

/** The one lease write: take or refresh the lease unless a newer socket holds it. Never throws. */
export async function writeAgentPresenceFenced(
  agentId: string,
  instanceId: string,
  socket: AgentPresenceIdentity,
): Promise<AgentPresenceWrite> {
  try {
    const redis = getRedis();
    if (!redis) return { result: recordLeaseWrite('error') };
    const [code, epoch, since] = await redis.eval(
      WRITE_LEASE_LUA, 2, presenceKey(agentId), AGENT_PRESENCE_EPOCH_KEY,
      instanceId, socket.connectionToken, socket.epoch === null ? '' : String(socket.epoch),
      String(performance.now() - socket.acceptedAt), String(AGENT_PRESENCE_TTL_MS),
    ) as [number, number, number];
    socket.epoch = epoch;
    if (code === 0) return { result: recordLeaseWrite('superseded') };
    return { result: recordLeaseWrite(code === 2 ? 'created' : 'refreshed'), since };
  } catch (err) {
    warnPresenceFailure('write', agentId, err);
    return { result: recordLeaseWrite('error') };
  }
}

/** The one lease delete: remove the lease unless a newer socket holds it. Never throws. */
export async function releaseAgentPresence(
  agentId: string,
  socket: AgentPresenceIdentity,
): Promise<AgentPresenceReleaseResult> {
  try {
    const redis = getRedis();
    if (!redis) return 'error';
    const res = await redis.eval(
      RELEASE_LEASE_LUA, 1, presenceKey(agentId),
      socket.connectionToken, socket.epoch === null ? '' : String(socket.epoch),
    );
    return res === 1 ? 'released' : 'superseded';
  } catch (err) {
    warnPresenceFailure('release', agentId, err);
    return 'error';
  }
}

export async function readAgentPresence(agentId: string): Promise<AgentPresenceLease | null> {
  const redis = getRedis();
  if (!redis) return null;
  try {
    const raw = await redis.get(presenceKey(agentId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AgentPresenceLease;
    if (typeof parsed?.instanceId !== 'string' || typeof parsed?.connectionToken !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

export type AgentPresenceLeaseRead = { lease: AgentPresenceLease | null } | { unavailable: true };

/**
 * Like {@link readAgentPresence}, but tells "no lease" (or a malformed one)
 * apart from "Redis could not answer". The one-shot send (#12956 W03b, B20)
 * refuses on either; the distinction is only its reason.
 */
export async function readAgentPresenceLease(agentId: string): Promise<AgentPresenceLeaseRead> {
  let redis: ReturnType<typeof getRedis>;
  try {
    redis = getRedis();
  } catch {
    return { unavailable: true };
  }
  if (!redis) return { unavailable: true };
  try {
    return { lease: parseLease(await redis.get(presenceKey(agentId))) };
  } catch {
    return { unavailable: true };
  }
}

export type AgentPresenceProbe = { present: boolean } | { unavailable: true };

/**
 * Like {@link readAgentPresence}, but tells "no lease" apart from "Redis could
 * not answer". The reattach confirm (#8318 §6.5) counts a live lease as a
 * liveness signal of the target and must fail closed (`liveness_unknown`)
 * when it cannot read one.
 */
export async function probeAgentPresence(agentId: string): Promise<AgentPresenceProbe> {
  let redis: ReturnType<typeof getRedis>;
  try {
    redis = getRedis();
  } catch {
    return { unavailable: true };
  }
  if (!redis) return { unavailable: true };
  try {
    const raw = await redis.get(presenceKey(agentId));
    return { present: typeof raw === 'string' && raw.length > 0 };
  } catch {
    return { unavailable: true };
  }
}

/** Keys per MGET in {@link readAgentPresenceBatch}. */
export const PRESENCE_BATCH_READ_SIZE = 500;

/**
 * Read many leases at once (#4142), one MGET per {@link PRESENCE_BATCH_READ_SIZE}
 * ids. Absent and malformed leases map to `null`. Unlike
 * {@link readAgentPresence}, a Redis failure (or no Redis client) THROWS: the
 * relay-evict producer then answers `unavailable` for those agents, never
 * `not_connected`, because a failed read proves nothing about a live socket.
 * Duplicate ids are read once.
 */
export async function readAgentPresenceBatch(
  agentIds: readonly string[],
): Promise<Map<string, AgentPresenceLease | null>> {
  const ids = [...new Set(agentIds)];
  const leases = new Map<string, AgentPresenceLease | null>();
  if (ids.length === 0) return leases;
  const redis = getRedis();
  if (!redis) throw new Error('[AgentPresence] Redis unavailable: cannot read presence leases');
  for (let i = 0; i < ids.length; i += PRESENCE_BATCH_READ_SIZE) {
    const chunk = ids.slice(i, i + PRESENCE_BATCH_READ_SIZE);
    const raws = await redis.mget(...chunk.map(presenceKey));
    chunk.forEach((id, j) => leases.set(id, parseLease(raws[j])));
  }
  return leases;
}

function parseLease(raw: string | null | undefined): AgentPresenceLease | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as AgentPresenceLease;
    if (typeof parsed?.instanceId !== 'string' || typeof parsed?.connectionToken !== 'string') return null;
    return typeof parsed.epoch === 'number'
      ? { instanceId: parsed.instanceId, connectionToken: parsed.connectionToken, epoch: parsed.epoch }
      : { instanceId: parsed.instanceId, connectionToken: parsed.connectionToken };
  } catch {
    return null;
  }
}

export const AGENT_PRESENCE_LEASE_WRITES_METRIC = 'breeze_agent_presence_lease_writes_total';

const leaseWritesTotal: Counter<'result'> =
  (metricsRegistry.getSingleMetric(AGENT_PRESENCE_LEASE_WRITES_METRIC) as Counter<'result'> | undefined)
  ?? new Counter({
    name: AGENT_PRESENCE_LEASE_WRITES_METRIC,
    help: 'Agent presence lease writes by result; superseded means an older socket met a newer one (#13656 W2a)',
    labelNames: ['result'],
    registers: [metricsRegistry],
  });
for (const result of ['created', 'refreshed', 'superseded', 'error'] as const) leaseWritesTotal.inc({ result }, 0);

function recordLeaseWrite<R extends AgentPresenceWriteResult>(result: R): R {
  leaseWritesTotal.inc({ result });
  return result;
}
