/**
 * Per-instance relay shards (#4134): ownership, drain and cleanup.
 *
 * Each socket-owning API instance consumes its own relay queue,
 * `agent-command-relay-<INSTANCE_ID>` (see agentCommandRelay.ts). This module
 * holds the consumer-side lifecycle of those queues:
 *
 *   - The shard owner key `agent-relay-shard:<instanceId>`: a consumer takes
 *     it with SET NX before it starts and refreshes it while it runs. A second
 *     consumer for the same shard finds the key held and refuses to start. Two
 *     consumers on one shard would compete for jobs exactly as the old shared
 *     queue did. Producers read the key too: no key, no consumer, so a send
 *     answers `offline` and an eviction `unavailable` instead of enqueuing.
 *   - The drain: pause the queue, ack every job that never started
 *     `owner_mismatch` (its send claim was never taken, so nothing was sent;
 *     a `relay-evict` job gets one `owner_mismatch` per entry, or nothing
 *     when nobody waits on it), then obliterate the queue, which removes its
 *     BullMQ keys.
 *   - The sweep: INSTANCE_ID changes on every boot, so every restart leaves a
 *     queue behind. A graceful shutdown drains its own; a crash cannot. Live
 *     consumers remove a relay queue (a shard, or the pre-#4134 shared queue)
 *     once it has had no owner key on two consecutive sweeps AND no BullMQ
 *     Worker is connected to it. Without this, each crash would leave a BullMQ
 *     event stream and its jobs in a `noeviction` Redis for good.
 *
 * Discovery reads the registry set `agent-relay-queues`: acquiring and each
 * refresh add the shard's queue name, and a drain that removes the queue takes
 * it out. Queues from builds that predate the registry (shards, and the
 * pre-#4134 shared queue) are added by a keyspace SCAN at most once an hour
 * per process.
 */
import { getRedis } from './redis';
import { registerInstance } from './instanceRegistry';
import { createInstrumentedQueue } from './bullmqQueue';
import {
  agentCommandRelayQueueName,
  isRelayShardLive,
  LEGACY_AGENT_COMMAND_RELAY_QUEUE,
  logRelayRedisFailure,
  relayQueueOwner,
  relayShardOwnerKey,
  writeRelayAck,
  type RelayQueueJobData,
} from './agentCommandRelay';
import { parseRelayEvictJob, RELAY_EVICT_JOB_NAME, writeRelayEvictAck, type EvictOutcome } from './agentCommandRelayEvict';

export const RELAY_SHARD_OWNER_TTL_MS = 30_000;
export const RELAY_SHARD_REFRESH_INTERVAL_MS = 10_000;
export const RELAY_SHARD_SWEEP_INTERVAL_MS = 5 * 60_000;
/** Upper bound on acks one drain writes; the rest of the queue is still removed. */
export const RELAY_DRAIN_MAX_ACKS = 1_000;

/** Set of relay queue names that may exist in Redis; the sweep reads it. */
export const RELAY_QUEUE_REGISTRY_KEY = 'agent-relay-queues';
const SCAN_COUNT = 500;

// A plain SADD, not part of the owner-key scripts: the registry and an owner
// key live in different Redis Cluster slots, so one script cannot touch both.
async function registerRelayQueue(instanceId: string): Promise<void> {
  await getRedis()?.sadd(RELAY_QUEUE_REGISTRY_KEY, agentCommandRelayQueueName(instanceId));
}

// Best effort and independent of the shard: a failed write to the live-instance
// registry's discovery set (instanceRegistry.ts, #13656 W2a) never changes what
// an acquire or a refresh reports, and never keeps the owner key from being set.
function registerInstanceBestEffort(instanceId: string): Promise<void> {
  return registerInstance(instanceId).catch((err: unknown) => {
    logRelayRedisFailure('instance registry write', err);
  });
}

export type RelayShardAcquireResult = 'acquired' | 'held' | 'unavailable';

/**
 * Take the shard for a new consumer. `held` means another consumer owns it.
 * `unavailable` means Redis could not answer: the caller starts anyway and
 * the refresh loop takes the key once Redis is back, because a Redis blip at
 * boot must not leave the instance without a relay consumer until restart.
 */
export async function acquireRelayShard(instanceId: string, token: string): Promise<RelayShardAcquireResult> {
  const redis = getRedis();
  if (!redis) return 'unavailable';
  try {
    // Registered before the key is taken, so a crash right after still leaves
    // the queue findable. A name registered for a shard someone else holds is
    // harmless: the sweep skips live shards.
    await registerRelayQueue(instanceId);
    // Not awaited before the SET: its failure must not suppress the owner key.
    const instanceWrite = registerInstanceBestEffort(instanceId);
    const res = await redis.set(relayShardOwnerKey(instanceId), token, 'PX', RELAY_SHARD_OWNER_TTL_MS, 'NX');
    await instanceWrite;
    return res === 'OK' ? 'acquired' : 'held';
  } catch (err) {
    logRelayRedisFailure('relay shard owner key acquire', err);
    return 'unavailable';
  }
}

// 1 = still ours, TTL extended; 2 = had lapsed, taken back; 0 = another token.
const REFRESH_LUA = `
local v = redis.call('GET', KEYS[1])
if v == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
if not v then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return 2
end
return 0
`;

export type RelayShardRefreshResult = 'refreshed' | 'reacquired' | 'lost' | 'unavailable';

export async function refreshRelayShard(instanceId: string, token: string): Promise<RelayShardRefreshResult> {
  const redis = getRedis();
  if (!redis) return 'unavailable';
  try {
    const res = await redis.eval(REFRESH_LUA, 1, relayShardOwnerKey(instanceId), token, String(RELAY_SHARD_OWNER_TTL_MS));
    if (res !== 1 && res !== 2) return 'lost';
    // Re-registered on every refresh: Redis may have lost the entry with a
    // lapsed key, or a sweep that raced the lapse may have removed it.
    await registerRelayQueue(instanceId).catch((err: unknown) => {
      logRelayRedisFailure('relay queue registry write', err);
    });
    await registerInstanceBestEffort(instanceId);
    return res === 1 ? 'refreshed' : 'reacquired';
  } catch (err) {
    // Logged here, rate-limited: a refresh that keeps failing lets the key
    // lapse, and the producer then answers `offline` for this shard.
    logRelayRedisFailure('relay shard owner key refresh', err);
    return 'unavailable';
  }
}

const RELEASE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

/** Remove the owner key, only while it still holds `token`. Throws on a Redis error. */
export async function releaseRelayShard(instanceId: string, token: string): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return false;
  return (await redis.eval(RELEASE_LUA, 1, relayShardOwnerKey(instanceId), token)) === 1;
}

export type RelayQueueDrainResult =
  | { removed: true; acked: number }
  | { removed: false; reason: 'consumer_connected' | 'consumer_check_failed' };

/**
 * Empty and remove one relay queue. The queue is paused first so no consumer
 * starts a job while it is read. Jobs that never started are then acked
 * `owner_mismatch`, so a producer still waiting gets that answer instead of
 * timing out; any retry is the producer's caller's decision. A `relay-evict`
 * job is acked in its own shape, `owner_mismatch` per entry, and one nobody
 * waits on (`awaitAck: false`) is not acked at all (#4142). Active jobs are
 * not acked: on shutdown none remain, and in a sweep they belonged to a
 * consumer that is gone, so their producers have timed out already.
 *
 * `skipIfConsumerConnected` (the sweep) first asks Redis whether any BullMQ
 * Worker is connected to the queue, and leaves the queue alone if one is, or
 * if the answer cannot be had (a Redis that refuses CLIENT LIST never has its
 * queues removed). Throws if the queue could not be removed.
 */
export async function drainRelayQueue(
  queueName: string,
  opts: { skipIfConsumerConnected?: boolean } = {},
): Promise<RelayQueueDrainResult> {
  // skipMetasUpdate: this handle exists to remove the queue, so it must not
  // write the queue's meta hash back on construction.
  const queue = createInstrumentedQueue<RelayQueueJobData>(queueName, { skipMetasUpdate: true });
  try {
    if (opts.skipIfConsumerConnected) {
      let workers: number;
      try {
        workers = await queue.getWorkersCount();
      } catch (err) {
        logRelayRedisFailure('relay queue consumer lookup', err);
        return { removed: false, reason: 'consumer_check_failed' };
      }
      if (workers > 0) return { removed: false, reason: 'consumer_connected' };
    }
    await queue.pause();
    const jobs = await queue.getJobs(['waiting', 'prioritized', 'paused', 'delayed'], 0, RELAY_DRAIN_MAX_ACKS - 1);
    const pendingAcks: Array<() => Promise<void>> = [];
    let droppedQueuedEvictions = 0;
    for (const job of jobs) {
      const relayId = job?.data?.relayId;
      if (typeof relayId !== 'string' || relayId.length === 0) continue;
      const evict = job.name === RELAY_EVICT_JOB_NAME ? parseRelayEvictJob(job.data) : null;
      if (evict && !evict.awaitAck) {
        droppedQueuedEvictions += 1;
      } else if (evict) {
        // Keys are agent ids from the wire: no prototype for one to land on.
        const outcomes: Record<string, EvictOutcome> = Object.create(null);
        for (const entry of evict.entries) {
          if (typeof entry?.agentId === 'string') outcomes[entry.agentId] = { status: 'owner_mismatch' };
        }
        pendingAcks.push(() => writeRelayEvictAck(relayId, outcomes));
      } else {
        // A send, or an evict job this build cannot read: the scalar answer,
        // which an evict producer maps to `indeterminate`.
        pendingAcks.push(() => writeRelayAck(relayId, { status: 'owner_mismatch' }));
      }
    }
    if (droppedQueuedEvictions > 0) {
      // Nobody waits on these, so nothing else records that they never ran.
      console.warn(
        `[AgentRelayShard] ${droppedQueuedEvictions} queued relay-evict job(s) on ${queueName} dropped unrun by the drain`,
      );
    }
    const acks = await Promise.allSettled(pendingAcks.map((write) => write()));
    const failed = acks.filter((ack) => ack.status === 'rejected');
    if (failed.length > 0) {
      // Those producers get no answer instead, and withdraw the relay; the queue must still go.
      console.warn(
        `[AgentRelayShard] ${failed.length} of ${pendingAcks.length} owner_mismatch ack(s) on ${queueName} failed:`,
        (failed[0] as PromiseRejectedResult).reason,
      );
    }
    await queue.obliterate({ force: true });
    // A stale entry only costs the next sweep a no-op drain, so a failure here
    // does not fail the removal.
    await getRedis()?.srem(RELAY_QUEUE_REGISTRY_KEY, queueName).catch((err: unknown) => {
      console.warn(`[AgentRelayShard] queue registry removal for ${queueName} failed:`, err);
    });
    return { removed: true, acked: pendingAcks.length - failed.length };
  } finally {
    await queue.close().catch((err: unknown) => {
      console.warn(`[AgentRelayShard] closing drain handle for ${queueName} failed:`, err);
    });
  }
}

// Hourly, not once: an older build still running mid-rollout keeps creating
// unregistered shards until it is replaced.
const RELAY_QUEUE_BACKFILL_INTERVAL_MS = 60 * 60_000;
let relayQueueBackfilledAt = 0;

/**
 * Builds that predate the registry never added their queues to it. Find those
 * from their BullMQ `meta` hash (written by every job add),
 * under the prefix the queue factory actually uses. Drop this once no
 * supported upgrade path starts from such a build.
 */
async function backfillRelayQueueRegistry(redis: NonNullable<ReturnType<typeof getRedis>>): Promise<void> {
  // skipMetasUpdate: this handle only supplies the key prefix; it must not
  // create the legacy queue's meta hash.
  const handle = createInstrumentedQueue(LEGACY_AGENT_COMMAND_RELAY_QUEUE, { skipMetasUpdate: true });
  try {
    const prefixLength = handle.qualifiedName.length - LEGACY_AGENT_COMMAND_RELAY_QUEUE.length;
    const names = new Set<string>();
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', `${handle.qualifiedName}*:meta`, 'COUNT', SCAN_COUNT);
      for (const key of keys) {
        const name = key.slice(prefixLength, -':meta'.length);
        if (relayQueueOwner(name)) names.add(name);
      }
      cursor = next;
    } while (cursor !== '0');
    if (names.size > 0) await redis.sadd(RELAY_QUEUE_REGISTRY_KEY, ...names);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Test hook: whether the backfill counts as just run. */
export function __setRelayQueueBackfillDoneForTests(done: boolean): void {
  relayQueueBackfilledAt = done ? Date.now() : 0;
}

/** Names of every relay queue that may be present in Redis: shards and the legacy shared queue. */
export async function listRelayQueueNames(): Promise<string[]> {
  const redis = getRedis();
  if (!redis) return [];
  if (Date.now() - relayQueueBackfilledAt >= RELAY_QUEUE_BACKFILL_INTERVAL_MS) {
    try {
      await backfillRelayQueueRegistry(redis);
      relayQueueBackfilledAt = Date.now();
    } catch (err) {
      // Retried next sweep; the registered queues are still swept now.
      logRelayRedisFailure('relay queue registry backfill', err);
    }
  }
  return redis.smembers(RELAY_QUEUE_REGISTRY_KEY);
}

export interface RelayShardSweepResult {
  /** Ownerless queues seen this sweep; removed if still ownerless on the next. */
  suspects: ReadonlySet<string>;
  /** Queues removed this sweep. */
  reaped: string[];
}

/**
 * One cleanup pass. A queue is removed only when it had no owner key on the
 * previous pass too, and no Worker is connected to it now. So a shard whose
 * consumer is still starting, briefly lost Redis, or belongs to an older build
 * that is still running is never touched. The caller's own shard is always
 * skipped. A queue that is not removed stays a suspect. `shouldStop` is
 * checked before each queue, so a shutdown never waits on more than one drain.
 */
export async function sweepDeadRelayShards(
  selfInstanceId: string,
  previousSuspects: ReadonlySet<string>,
  shouldStop: () => boolean = () => false,
): Promise<RelayShardSweepResult> {
  const suspects = new Set<string>();
  const reaped: string[] = [];
  for (const name of await listRelayQueueNames()) {
    if (shouldStop()) break;
    const owner = relayQueueOwner(name);
    if (!owner) continue;
    if (owner.kind === 'shard') {
      if (owner.instanceId === selfInstanceId) continue;
      if (await isRelayShardLive(owner.instanceId)) continue;
    }
    // The legacy shared queue never has an owner key: only the connected-
    // Worker check below protects an older build still consuming it.
    if (!previousSuspects.has(name)) {
      suspects.add(name);
      continue;
    }
    try {
      const result = await drainRelayQueue(name, { skipIfConsumerConnected: true });
      if (result.removed) {
        reaped.push(name);
        console.log(`[AgentRelayShard] removed relay queue ${name}: no owner and no consumer (${result.acked} waiting job(s) acked owner_mismatch)`);
      } else {
        suspects.add(name);
      }
    } catch (err) {
      suspects.add(name);
      console.error(`[AgentRelayShard] removing relay queue ${name} with no owner failed; retrying next sweep:`, err);
    }
  }
  return { suspects, reaped };
}
