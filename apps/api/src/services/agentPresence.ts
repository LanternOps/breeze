// apps/api/src/services/agentPresence.ts
import { Counter } from 'prom-client';
import { metricsRegistry } from './metricsRegistry';
import { getRedis } from './redis';

// Fenced presence leases for agent WebSockets (wave 3.5b, #4084; epoch order
// #13656 W2a). A lease is an ADMISSION HINT for the command relay: the
// socket-owning process's in-memory map stays authoritative.
//
// Ownership is ordered by a per-agent epoch. A socket takes
// `epoch = INCR agent-presence-epoch:<agentId>` when it opens, and every lease
// write is one server-side compare (Lua): write when the key is absent, holds
// this socket's own token, or holds a lower epoch; otherwise answer
// `superseded`. So an older socket on another process can never take the lease
// back from a newer one, whatever the order its pongs arrive in. A lease
// written by a process that predates the epoch has none and counts as epoch 0.
// Two cases where an epoch's order against the holder's is unknown never
// displace another socket's lease: an epoch taken after open (the take at open
// failed, so a socket that opened later may hold a lower one) writes only into
// an empty key until its first write lands, and an epoch above the counter
// (the counter was lost, e.g. a flush) answers `superseded`.
// The live-instance registry (instanceRegistry.ts) is never consulted here: a
// registry miss does not prove the other process is dead.
const PRESENCE_KEY_PREFIX = 'agent-presence:';
const PRESENCE_EPOCH_KEY_PREFIX = 'agent-presence-epoch:';
export const AGENT_PRESENCE_TTL_MS = 90_000;
/** The epoch counter outlives any lease; every lease write refreshes it. */
export const AGENT_PRESENCE_EPOCH_TTL_MS = 24 * 60 * 60_000;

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
 * `superseded`: another connection's lease is newer (or of unknown order and
 * this epoch is from a lost counter). `deferred`: an absent-only write found
 * another connection's lease; nothing changed, retry later.
 */
export type AgentPresenceWriteResult = 'written' | 'superseded' | 'deferred' | 'error';
/**
 * `cleared`: this connection's lease was removed. `absent`: there was no lease
 * (it expired, or was never written). `not_owner`: another connection holds
 * it. `error`: Redis could not answer. The socket lifecycle writes the device
 * offline on `cleared` and `absent` only: with `not_owner` the agent may be
 * online through that other connection.
 */
export type AgentPresenceClearResult = 'cleared' | 'absent' | 'not_owner' | 'error';
type WriteMode = 'newer' | 'absent';

// Runs server-side in Redis (ioredis Lua API, not JS eval). Values come in as
// ARGV, never interpolated into a script. Both keys belong to one agent; Redis
// runs as a standalone primary (services/remoteWsRedisTopology.ts).
//
// KEYS[1] lease, KEYS[2] epoch counter. ARGV: value, token, epoch, lease TTL,
// counter TTL, mode (`newer` | `absent`). 1 = written (or refreshed),
// 0 = superseded, 2 = deferred (absent-only, another connection holds it).
// A malformed value is no lease at all (readers treat it so) and is replaced.
const WRITE_IF_NEWER_LUA = `
local epoch = tonumber(ARGV[3])
local raw = redis.call('GET', KEYS[1])
if raw then
  local ok, lease = pcall(cjson.decode, raw)
  if ok and type(lease) == 'table' and lease.connectionToken ~= ARGV[2] then
    if ARGV[6] == 'absent' then return 2 end
    local held = tonumber(lease.epoch) or 0
    if held >= epoch then return 0 end
    local counter = tonumber(redis.call('GET', KEYS[2])) or 0
    if epoch > counter then return 0 end
  end
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[4])
local counter = tonumber(redis.call('GET', KEYS[2])) or 0
if counter < epoch then
  redis.call('SET', KEYS[2], epoch, 'PX', ARGV[5])
else
  redis.call('PEXPIRE', KEYS[2], ARGV[5])
end
return 1
`;

// KEYS[1] epoch counter, KEYS[2] lease. ARGV[1] counter TTL. The counter is
// raised past the held lease's epoch, so a counter lost while a lease lives
// still hands the next socket a newer epoch. (Every lease write also raises
// the counter to the writer's epoch.)
const TAKE_EPOCH_LUA = `
local epoch = redis.call('INCR', KEYS[1])
local raw = redis.call('GET', KEYS[2])
if raw then
  local ok, lease = pcall(cjson.decode, raw)
  if ok and type(lease) == 'table' then
    local held = tonumber(lease.epoch) or 0
    if held >= epoch then
      epoch = held + 1
      redis.call('SET', KEYS[1], epoch)
    end
  end
end
redis.call('PEXPIRE', KEYS[1], ARGV[1])
return epoch
`;

// 1 = cleared, 2 = absent, 0 = another connection's lease (or a malformed one).
const DELETE_IF_TOKEN_MATCHES_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 2 end
local ok, lease = pcall(cjson.decode, raw)
if not ok or type(lease) ~= 'table' or lease.connectionToken ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
return 1
`;

function presenceKey(agentId: string): string {
  return `${PRESENCE_KEY_PREFIX}${agentId}`;
}

export function agentPresenceEpochKey(agentId: string): string {
  return `${PRESENCE_EPOCH_KEY_PREFIX}${agentId}`;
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

/** Take the next epoch for a new socket of `agentId`; `null` when Redis cannot answer. */
export async function takeAgentPresenceEpoch(agentId: string): Promise<number | null> {
  const redis = getRedis();
  if (!redis) return null;
  try {
    const res = await redis.eval(
      TAKE_EPOCH_LUA, 2, agentPresenceEpochKey(agentId), presenceKey(agentId), String(AGENT_PRESENCE_EPOCH_TTL_MS),
    );
    const epoch = Number(res);
    return Number.isSafeInteger(epoch) && epoch > 0 ? epoch : null;
  } catch (err) {
    warnPresenceFailure('epoch take', agentId, err);
    return null;
  }
}

/**
 * The one lease write: install or refresh `lease` unless the key holds another
 * connection's lease with an epoch at least `lease.epoch`. `mode: 'absent'`
 * writes only into an empty key (or over this connection's own lease).
 */
export async function writeAgentPresenceFenced(
  agentId: string,
  lease: FencedAgentPresenceLease,
  mode: WriteMode = 'newer',
): Promise<AgentPresenceWriteResult> {
  const redis = getRedis();
  if (!redis) return recordLeaseWrite('error');
  try {
    const value = JSON.stringify({ instanceId: lease.instanceId, connectionToken: lease.connectionToken, epoch: lease.epoch });
    const res = await redis.eval(
      WRITE_IF_NEWER_LUA, 2, presenceKey(agentId), agentPresenceEpochKey(agentId),
      value, lease.connectionToken, String(lease.epoch), String(AGENT_PRESENCE_TTL_MS), String(AGENT_PRESENCE_EPOCH_TTL_MS), mode,
    );
    return recordLeaseWrite(res === 1 ? 'written' : res === 2 ? 'deferred' : 'superseded');
  } catch (err) {
    warnPresenceFailure('fenced write', agentId, err);
    return recordLeaseWrite('error');
  }
}

/** Delete the lease only when it is this connection's (`connectionToken`). */
export async function clearAgentPresence(agentId: string, connectionToken: string): Promise<AgentPresenceClearResult> {
  const redis = getRedis();
  if (!redis) return 'error';
  try {
    const res = await redis.eval(DELETE_IF_TOKEN_MATCHES_LUA, 1, presenceKey(agentId), connectionToken);
    return res === 1 ? 'cleared' : res === 2 ? 'absent' : 'not_owner';
  } catch (err) {
    warnPresenceFailure('clear', agentId, err);
    return 'error';
  }
}

/** `released`: the holder was released, so it no longer writes. */
export type AgentPresenceRenewResult = AgentPresenceWriteResult | 'released';

/**
 * One socket's presence lease. The socket lifecycle calls `renew()` at open
 * and on every pong and heartbeat, and `release()` once from close or error
 * (or the evict path). Calls run one at a time in call order, so a release
 * never overtakes a write still in flight and leaves a closed socket's lease
 * behind. An epoch that could not be taken at open is taken at the next renew;
 * such a late epoch may be higher than that of a socket that opened after this
 * one, so until its first write lands it writes only into an empty key.
 */
export interface AgentPresenceHolder {
  readonly agentId: string;
  readonly connectionToken: string;
  /** This socket's epoch; `null` until one has been taken. */
  readonly epoch: number | null;
  renew(): Promise<AgentPresenceRenewResult>;
  release(): Promise<AgentPresenceClearResult>;
}

export function createAgentPresenceHolder(
  agentId: string,
  instanceId: string,
  connectionToken: string,
): AgentPresenceHolder {
  let epoch: number | null = null;
  let lateEpoch = false;
  let written = false;
  let renews = 0;
  let released = false;
  let tail: Promise<unknown> = Promise.resolve();
  const serialize = <T>(op: () => Promise<T>): Promise<T> => {
    const run = tail.then(op, op);
    tail = run.catch(() => undefined);
    return run;
  };
  return {
    agentId,
    connectionToken,
    get epoch() {
      return epoch;
    },
    renew: () => serialize(async (): Promise<AgentPresenceRenewResult> => {
      if (released) return 'released';
      renews += 1;
      if (epoch === null) {
        epoch = await takeAgentPresenceEpoch(agentId);
        if (epoch === null) return recordLeaseWrite('error');
        lateEpoch = renews > 1;
      }
      const result = await writeAgentPresenceFenced(
        agentId, { instanceId, connectionToken, epoch }, lateEpoch && !written ? 'absent' : 'newer',
      );
      if (result === 'written') written = true;
      return result;
    }),
    release: () => serialize(async (): Promise<AgentPresenceClearResult> => {
      released = true;
      return clearAgentPresence(agentId, connectionToken);
    }),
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
for (const result of ['written', 'superseded', 'deferred', 'error'] as const) leaseWritesTotal.inc({ result }, 0);

function recordLeaseWrite<R extends AgentPresenceWriteResult>(result: R): R {
  leaseWritesTotal.inc({ result });
  return result;
}
