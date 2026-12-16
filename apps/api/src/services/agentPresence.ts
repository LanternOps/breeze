// apps/api/src/services/agentPresence.ts
import { Counter } from 'prom-client';
import { metricsRegistry } from './metricsRegistry';
import { getRedis } from './redis';

// Fenced presence leases for agent WebSockets (wave 3.5b, #4084; epoch order
// #13656 W2a). A lease is an ADMISSION HINT for the command relay: the
// socket-owning process's in-memory map stays authoritative.
//
// Ownership is ordered by an epoch fixed when the socket's upgrade request is
// accepted, before authorization (nextAgentPresenceEpoch): the wall clock in
// microseconds, strictly increasing within a process. The Go agent dials one
// socket at a time and the server reads the old socket's upgrade request
// before it can answer it, so a later dial is accepted later. No Redis call
// hands out the epoch: it cannot fail, cannot be lost with a flushed or
// expired key, and a socket that stalls in authorization keeps the epoch of
// the moment it arrived. Every lease write is one server-side compare (Lua):
// write when the key is absent, holds this socket's own token, or holds a
// lower (epoch, token); otherwise answer `superseded`. A lease written by a
// process that predates epochs has none and counts as epoch 0.
//
// Displaced connections. A write that replaces another connection's lease
// adds that connection's token to `agent-presence-displaced:<agentId>`: it
// may still be live (an older socket whose next pong will find it
// superseded). A connection removes its own token when it writes or releases.
// A release that finds another token still listed answers `displaced`, not
// `cleared`/`absent`: the agent may be online through that connection, so the
// close does not write the device offline; the displaced connection's own
// close does it later.
//
// The live-instance registry (instanceRegistry.ts) is never consulted here: a
// registry miss does not prove the other process is dead.
const PRESENCE_KEY_PREFIX = 'agent-presence:';
const PRESENCE_DISPLACED_KEY_PREFIX = 'agent-presence-displaced:';
export const AGENT_PRESENCE_TTL_MS = 90_000;

export interface AgentPresenceLease {
  instanceId: string;
  connectionToken: string;
  /** Absent on a lease written by a process that predates epochs (read as 0). */
  epoch?: number;
}

export interface FencedAgentPresenceLease extends AgentPresenceLease {
  epoch: number;
}

/**
 * `created`: the key was empty (or held another connection's lower lease,
 * now displaced). `refreshed`: it held this connection's lease.
 * `superseded`: another connection's lease is newer; nothing changed.
 */
export type AgentPresenceWriteResult = 'created' | 'refreshed' | 'superseded' | 'error';
/**
 * `cleared`: this connection's lease was removed. `absent`: there was no lease
 * (it expired, or was never written). `not_owner`: another connection holds
 * it. `displaced`: this connection's lease is gone (removed now or before) but
 * a connection it displaced has not released yet. `error`: Redis could not
 * answer. The socket lifecycle writes the device offline on `cleared` and
 * `absent` only: otherwise the agent may be online through another connection.
 */
export type AgentPresenceClearResult = 'cleared' | 'absent' | 'not_owner' | 'displaced' | 'error';

// Runs server-side in Redis (ioredis Lua API, not JS eval). Values come in as
// ARGV, never interpolated into a script. Both keys belong to one agent; Redis
// runs as a standalone primary (services/remoteWsRedisTopology.ts). The lease
// value is written as given (the script only decodes, never re-encodes, so a
// microsecond epoch keeps its precision).
//
// KEYS[1] lease, KEYS[2] displaced set. ARGV: value, token, epoch, TTL.
// 2 = created, 1 = refreshed, 0 = superseded. A malformed value is no lease at
// all (readers treat it so) and is replaced.
const WRITE_LEASE_LUA = `
local epoch = tonumber(ARGV[3])
local result = 2
local raw = redis.call('GET', KEYS[1])
if raw then
  local ok, lease = pcall(cjson.decode, raw)
  if ok and type(lease) == 'table' and type(lease.connectionToken) == 'string' then
    if lease.connectionToken == ARGV[2] then
      result = 1
    else
      local held = tonumber(lease.epoch) or 0
      if held > epoch or (held == epoch and lease.connectionToken > ARGV[2]) then return 0 end
      redis.call('SADD', KEYS[2], lease.connectionToken)
    end
  end
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[4])
redis.call('SREM', KEYS[2], ARGV[2])
redis.call('PEXPIRE', KEYS[2], ARGV[4])
return result
`;

// KEYS[1] lease, KEYS[2] displaced set. ARGV[1] token. 1 = cleared,
// 2 = absent, 3 = displaced (cleared or absent, but another listed token
// remains), 0 = another connection's lease (or a malformed one).
const RELEASE_LEASE_LUA = `
redis.call('SREM', KEYS[2], ARGV[1])
local others = redis.call('SCARD', KEYS[2])
local raw = redis.call('GET', KEYS[1])
if not raw then
  if others > 0 then return 3 end
  return 2
end
local ok, lease = pcall(cjson.decode, raw)
if ok and type(lease) == 'table' and lease.connectionToken == ARGV[1] then
  redis.call('DEL', KEYS[1])
  if others > 0 then return 3 end
  return 1
end
return 0
`;

function presenceKey(agentId: string): string {
  return `${PRESENCE_KEY_PREFIX}${agentId}`;
}

export function agentPresenceDisplacedKey(agentId: string): string {
  return `${PRESENCE_DISPLACED_KEY_PREFIX}${agentId}`;
}

function shortId(agentId: string): string {
  return agentId.slice(0, 12);
}

let lastEpoch = 0;

/**
 * The epoch for a socket whose upgrade request is being accepted now: wall
 * clock microseconds, strictly increasing within this process. Taken before
 * authorization (routes/agentWs.ts), so a socket that stalls there cannot
 * out-rank one accepted after it. Across processes on one host the clock is
 * shared; across hosts, skew below the agent's redial gap keeps the order.
 */
export function nextAgentPresenceEpoch(now: number = Date.now()): number {
  lastEpoch = Math.max(now * 1000, lastEpoch + 1);
  return lastEpoch;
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

/**
 * The one lease write: install or refresh `lease` unless the key holds another
 * connection's lease with a higher (epoch, token).
 */
export async function writeAgentPresenceFenced(
  agentId: string,
  lease: FencedAgentPresenceLease,
): Promise<AgentPresenceWriteResult> {
  const redis = getRedis();
  if (!redis) return recordLeaseWrite('error');
  try {
    const value = JSON.stringify({ instanceId: lease.instanceId, connectionToken: lease.connectionToken, epoch: lease.epoch });
    const res = await redis.eval(
      WRITE_LEASE_LUA, 2, presenceKey(agentId), agentPresenceDisplacedKey(agentId),
      value, lease.connectionToken, String(lease.epoch), String(AGENT_PRESENCE_TTL_MS),
    );
    return recordLeaseWrite(res === 2 ? 'created' : res === 1 ? 'refreshed' : 'superseded');
  } catch (err) {
    warnPresenceFailure('fenced write', agentId, err);
    return recordLeaseWrite('error');
  }
}

/**
 * Delete the lease only when it is this connection's (`connectionToken`), and
 * take the token off the displaced list either way.
 */
export async function clearAgentPresence(agentId: string, connectionToken: string): Promise<AgentPresenceClearResult> {
  const redis = getRedis();
  if (!redis) return 'error';
  try {
    const res = await redis.eval(RELEASE_LEASE_LUA, 2, presenceKey(agentId), agentPresenceDisplacedKey(agentId), connectionToken);
    return res === 1 ? 'cleared' : res === 2 ? 'absent' : res === 3 ? 'displaced' : 'not_owner';
  } catch (err) {
    warnPresenceFailure('clear', agentId, err);
    return 'error';
  }
}

/** `released`: the holder was released, so it no longer writes. */
export type AgentPresenceRenewResult = AgentPresenceWriteResult | 'released';

/**
 * One socket's presence lease. The socket lifecycle calls `renew()` at open
 * and on every pong and heartbeat, and `release()` from close, error,
 * eviction or replacement. Calls run one at a time in call order, so a
 * release never overtakes a write still in flight and leaves a closed
 * socket's lease behind. Two latches: `release()` stops every later renew at
 * once, including one already queued (so a renew queued before a replacement
 * cannot recreate a dead socket's lease); a `superseded` answer is final
 * (epochs never change, so a newer lease never becomes older).
 */
export interface AgentPresenceHolder {
  readonly agentId: string;
  readonly connectionToken: string;
  /** This socket's epoch, fixed when its upgrade request was accepted. */
  readonly epoch: number;
  renew(): Promise<AgentPresenceRenewResult>;
  release(): Promise<AgentPresenceClearResult>;
}

export function createAgentPresenceHolder(
  agentId: string,
  instanceId: string,
  connectionToken: string,
  epoch: number,
): AgentPresenceHolder {
  let released = false;
  let superseded = false;
  let tail: Promise<unknown> = Promise.resolve();
  const serialize = <T>(op: () => Promise<T>): Promise<T> => {
    const run = tail.then(op, op);
    tail = run.catch(() => undefined);
    return run;
  };
  return {
    agentId,
    connectionToken,
    epoch,
    renew: () => serialize(async (): Promise<AgentPresenceRenewResult> => {
      if (released) return 'released';
      if (superseded) return 'superseded';
      const result = await writeAgentPresenceFenced(agentId, { instanceId, connectionToken, epoch });
      if (result === 'superseded') superseded = true;
      return result;
    }),
    release: () => {
      released = true;
      return serialize(() => clearAgentPresence(agentId, connectionToken));
    },
  };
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
