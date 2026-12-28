/**
 * Live API instance registry (#13656 W2a).
 *
 * Every socket-owning API process (`BREEZE_ROLE` `all` or `api`) already holds
 * one Redis key with a TTL heartbeat: its relay shard owner key,
 * `agent-relay-shard:<instanceId>` (agentCommandRelayShard.ts: 30 s TTL,
 * refreshed every 10 s while the relay consumer runs). The registry IS that
 * key. Its value, which used to be a bare random token, is now an
 * {@link InstanceRecord} JSON string carrying the same random token plus the
 * process's role, version, start time and slot, and that it takes relay permits
 * (agentCommandRelayPermit.ts reads that in Redis). The value is fixed for the
 * life of the process, so the shard scripts' exact-match compares work
 * unchanged, and there is one liveness clock, not two.
 *
 * What the registry is for: dispatch decisions (a relay producer sends only to
 * an instance whose key exists), metrics, and telling whether another API
 * process is certainly running (provenPeerInstances). What it is NOT for: taking an
 * agent presence lease over. A registry miss does not prove a process is dead
 * (the relay consumer keeps consuming while its key has lapsed during a Redis
 * outage); presence ownership is ordered by the per-agent epoch alone
 * (agentPresence.ts).
 *
 * Discovery: acquiring and refreshing a shard adds the instance id to the set
 * `api-instances`. A process of the previous release never does; it is only in
 * `agent-relay-queues`, as the queue name `agent-command-relay-<instanceId>`
 * (the pre-#4134 shared queue is the bare name and is not an instance). A
 * listing reads the union of both sets, then the owner keys. An
 * `api-instances` member whose key is gone is not live and is taken out of
 * that set; `agent-relay-queues` is never written here (the relay sweep owns it).
 *
 * Serving state (#14262), only with API slots configured: each process also
 * publishes its `/health/serving` status in the hash {@link INSTANCE_SERVING_KEY}
 * (field = instance id), on the same refresh as its owner key, so there is
 * still one liveness clock: a field counts only while its owner key lives.
 * The operator drain reads it to refuse draining the last serving process.
 * With one process nothing installs a source and nothing is written.
 *
 * Admission level (#14773), only with API slots configured: each process also
 * writes its admission level (the level it refuses at: 0 outside `enforce`
 * mode) to its own key {@link instanceLoadKey}, with an
 * expiry of {@link INSTANCE_LOAD_TTL_MS}, on the same refresh and on every
 * level change. A drain reads its takers' levels from it
 * (services/apiProcessDrainPacing.ts); a process that misses a refresh loses
 * its record, and the drains of other processes that send agents to it hold.
 *
 * LEAF: imports Redis, env, metrics and the list of features only (and a type), so agentCommandRelay.ts and the
 * shard module can both import it.
 */
import { Gauge } from 'prom-client';
import { breezeInstanceSlot, breezeRole } from '../config/env';
import { API_VERSION } from '../version';
import { INSTANCE_ID } from './instanceIdentity';
import { metricsRegistry } from './metricsRegistry';
import { getRedis } from './redis';
import { SERVER_FEATURES } from './serverFeatureNames';
import type { PeerLoad } from './apiProcessDrainPacing';

/** Set of instance ids that may be live; listings prune it. */
export const INSTANCE_INDEX_KEY = 'api-instances';
/** Hash: instance id -> `<generation>:<serving status>` (#14262). Listings prune it with the set. */
export const INSTANCE_SERVING_KEY = 'api-instance-serving';
/** Key prefix of each process's admission level record (#14773): `api-instance-load:<instanceId>`. */
export const INSTANCE_LOAD_KEY_PREFIX = 'api-instance-load:';
/**
 * Lifetime of a level record: one refresh (10 s) plus margin (5 s), so a
 * refresh more than 5 s late already expires it, and a process that misses one
 * refresh has none: its level is unknown, and a drain sending to it holds.
 */
export const INSTANCE_LOAD_TTL_MS = 15_000;
/** The serving status that counts as taking agents (routes/servingProbe.ts). */
export const SERVING_STATUS_OK = 'ok';
export const UNSUPPORTED_TOPOLOGY_METRIC = 'breeze_api_unsupported_topology';
export const LIVE_INSTANCES_METRIC = 'breeze_api_live_instances';
/** How often {@link startInstanceRegistry} re-reads the topology: the shard refresh interval. */
export const INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS = 10_000;
/**
 * How long two live `all` records must overlap before the topology counts as
 * unsupported: longer than the owner key's 30 s TTL plus one refresh, so the
 * key a crashed process left behind has expired by then (a restart gets a new
 * instance id and briefly sees its predecessor).
 */
export const UNSUPPORTED_TOPOLOGY_GRACE_MS = 40_000;

/** A listing older than this (two checks missed) says nothing about who is live now. */
export const PEER_VIEW_MAX_AGE_MS = 2.5 * INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS;

/** Captured once per process. */
const PROCESS_STARTED_AT = new Date().toISOString();

/**
 * Relay queue names are `agent-command-relay-<instanceId>`
 * (agentCommandRelayQueueName in agentCommandRelay.ts, which this leaf module
 * cannot import; a test pins the two together).
 */
const RELAY_QUEUE_NAME_PREFIX = 'agent-command-relay-';
/** The set of relay queue names the relay sweep owns (agentCommandRelayShard.ts). */
const RELAY_QUEUE_SET_KEY = 'agent-relay-queues';

/** The instance id behind a relay queue name; `null` for the legacy shared queue or anything else. */
export function instanceIdFromRelayQueueName(queueName: string): string | null {
  if (!queueName.startsWith(RELAY_QUEUE_NAME_PREFIX)) return null;
  const id = queueName.slice(RELAY_QUEUE_NAME_PREFIX.length);
  return id.length > 0 ? id : null;
}

export function instanceOwnerKey(instanceId: string): string {
  return `agent-relay-shard:${instanceId}`;
}

export interface InstanceRecord {
  instanceId: string;
  /** `all`, `api` or `worker`; `null` for a value written by a process that predates the registry. */
  role: string | null;
  version: string | null;
  startedAt: string | null;
  /** The process's stable slot name (`BREEZE_INSTANCE_SLOT`), or `null`. Not proof of identity: a restart keeps it. */
  slot: string | null;
  /** What the process says it can do (serverFeatureNames.ts); empty for one that predates the list. */
  features: string[];
}

/**
 * The owner-key value for this process: the shard's random fencing `token`
 * plus this process's identity. Built once per claim and reused verbatim for
 * every refresh and the release.
 */
export function encodeInstanceRecord(token: string): string {
  return JSON.stringify({
    v: 1,
    token,
    instanceId: INSTANCE_ID,
    role: breezeRole(),
    version: API_VERSION,
    startedAt: PROCESS_STARTED_AT,
    slot: breezeInstanceSlot(),
    // This process takes a relay's permit before it writes the command
    // (services/agentCommandRelayPermit.ts, #15336). Read there, in Lua.
    relayPermit: true,
    // Read by services/serverFeatures.ts (#15431).
    features: SERVER_FEATURES,
  });
}

const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

/**
 * Read an owner-key value. A value that is not a v1 record (a bare token from
 * an older process) is still a live instance, with unknown role and version.
 */
export function parseInstanceRecord(instanceId: string, raw: string): InstanceRecord {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && parsed.v === 1) {
      const str = (value: unknown) => (typeof value === 'string' ? value : null);
      return {
        instanceId,
        role: str(parsed.role),
        version: str(parsed.version),
        startedAt: str(parsed.startedAt),
        slot: str(parsed.slot),
        features: isTextList(parsed.features) ? parsed.features : [],
      };
    }
  } catch {
    // A bare token: fall through.
  }
  return { instanceId, role: null, version: null, startedAt: null, slot: null, features: [] };
}

export function instanceLoadKey(instanceId: string): string {
  return `${INSTANCE_LOAD_KEY_PREFIX}${instanceId}`;
}

/**
 * Add an instance to the discovery set, and publish this process's serving
 * status and admission level. Called by every shard acquire and refresh.
 */
export async function registerInstance(instanceId: string): Promise<void> {
  await getRedis()?.sadd(INSTANCE_INDEX_KEY, instanceId);
  if (instanceId === INSTANCE_ID) await Promise.all([publishServingState(), publishLoadState()]);
}

/** Set only with API slots configured (routes/apiProcessDrain.ts mountApiProcessDrain). `null`: no level known. */
let loadSource: (() => number | null) | null = null;

export function setLoadStateSource(source: (() => number | null) | null): void {
  loadSource = source;
}

export function hasLoadStateSource(): boolean {
  return loadSource !== null;
}

/**
 * Write this process's admission level now, with its expiry. False with no
 * source (no API slots), no level (admission not started) or no Redis client:
 * nothing written. Rejects when the write fails. Writes go out on this
 * process's one Redis connection, so they land in the order they were made.
 */
export async function publishLoadState(): Promise<boolean> {
  const source = loadSource;
  if (!source) return false;
  const level = source();
  if (level === null) return false;
  const redis = getRedis();
  if (!redis) return false;
  await redis.set(instanceLoadKey(INSTANCE_ID), JSON.stringify({ v: 1, level }), 'PX', INSTANCE_LOAD_TTL_MS);
  return true;
}

function parseLoadRecord(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; level?: unknown };
    const level = parsed?.v === 1 ? parsed.level : null;
    return typeof level === 'number' && Number.isInteger(level) && level >= 0 && level <= 3 ? level : null;
  } catch {
    return null;
  }
}

export interface ServingPublication {
  /** Raised by every drain claim and cancel (services/apiProcessDrain.ts servingGeneration). */
  generation: number;
  /** `/health/serving`'s status: `ok`, `starting`, `draining` or `shutting-down`. */
  status: string;
}

/** Set only with API slots configured (routes/apiProcessDrain.ts mountApiProcessDrain). */
let servingSource: (() => ServingPublication) | null = null;

export function setServingStateSource(source: (() => ServingPublication) | null): void {
  servingSource = source;
}

export function hasServingStateSource(): boolean {
  return servingSource !== null;
}

// KEYS[1] the hash; ARGV: instance id, generation, status. Writes unless the
// stored generation is higher: a refresh read before a drain claim or a cancel
// lands after it and must not undo it. 1 = written.
const PUBLISH_SERVING_LUA = `
local cur = redis.call('HGET', KEYS[1], ARGV[1])
if cur then
  local gen = tonumber(string.match(cur, '^(%d+):'))
  if gen and gen > tonumber(ARGV[2]) then return 0 end
end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2] .. ':' .. ARGV[3])
return 1
`;

/**
 * Publish this process's serving status now. False with no source (no API
 * slots) or no Redis client: nothing written. Rejects when the write fails.
 */
export async function publishServingState(): Promise<boolean> {
  const source = servingSource;
  if (!source) return false;
  const redis = getRedis();
  if (!redis) return false;
  const { generation, status } = source();
  await redis.eval(PUBLISH_SERVING_LUA, 1, INSTANCE_SERVING_KEY, INSTANCE_ID, String(generation), status);
  return true;
}

// KEYS[1] the hash; ARGV: this instance id, its generation, force ('1'/'0'),
// then the other live instance ids. Returns the ids whose status is `ok`; when
// there is one, or force, publishes this instance as `draining` (unless a
// higher generation is stored). One key, so the read and the write are atomic
// and cluster-safe: of two processes claimed together, the second sees the
// first draining.
const CLAIM_DRAIN_LUA = `
local serving = {}
for i = 4, #ARGV do
  local v = redis.call('HGET', KEYS[1], ARGV[i])
  if v and string.match(v, '^%d+:(.*)$') == '${SERVING_STATUS_OK}' then serving[#serving + 1] = ARGV[i] end
end
if #serving > 0 or ARGV[3] == '1' then
  local cur = redis.call('HGET', KEYS[1], ARGV[1])
  local gen = cur and tonumber(string.match(cur, '^(%d+):'))
  if not gen or gen <= tonumber(ARGV[2]) then
    redis.call('HSET', KEYS[1], ARGV[1], ARGV[2] .. ':draining')
  end
end
return serving
`;

/**
 * The drain's claim (services/apiProcessDrain.ts ServingRegistry.claimDrain):
 * the slots of the other live API processes that serve now. Peers are the
 * live records (owner key present) of other instances in other slots: a
 * record a dead predecessor in this slot left behind never counts. A process
 * that publishes no status (one of the previous release) does not count.
 * Rejects when Redis cannot answer: the caller refuses the drain.
 */
export async function claimDrainWhileOthersServe(opts: { generation: number; force: boolean }): Promise<{ servingPeers: string[] }> {
  const redis = getRedis();
  if (!redis) throw new Error('[instanceRegistry] Redis unavailable: cannot read who serves');
  const peers = await otherSlotPeers();
  const raw = await redis.eval(
    CLAIM_DRAIN_LUA, 1, INSTANCE_SERVING_KEY, INSTANCE_ID, String(opts.generation), opts.force ? '1' : '0',
    ...peers.map((peer) => peer.instanceId),
  );
  const servingIds = new Set(Array.isArray(raw) ? raw.map(String) : []);
  return {
    servingPeers: peers.filter((peer) => servingIds.has(peer.instanceId)).map((peer) => peer.slot ?? peer.instanceId),
  };
}

/** The live records of the other API processes in other slots: what a drain sends its agents to. */
async function otherSlotPeers(): Promise<InstanceRecord[]> {
  const ownSlot = breezeInstanceSlot();
  return (await listLiveInstances())
    .filter((instance) => instance.instanceId !== INSTANCE_ID && (ownSlot === null || instance.slot !== ownSlot));
}

/**
 * The other live API processes in other slots (as the drain claim reads them),
 * each with its published serving status and admission level; `null` where it
 * has none (a record that expired, or a process that predates it). Rejects
 * when Redis cannot answer: the drain then holds (services/apiProcessDrainPacing.ts).
 */
export async function readPeerLoads(): Promise<PeerLoad[]> {
  const redis = getRedis();
  if (!redis) throw new Error('[instanceRegistry] Redis unavailable: cannot read the other processes\' load');
  const peers = await otherSlotPeers();
  if (peers.length === 0) return [];
  const ids = peers.map((peer) => peer.instanceId);
  const [statuses, loads] = await Promise.all([
    redis.hmget(INSTANCE_SERVING_KEY, ...ids),
    redis.mget(...ids.map(instanceLoadKey)),
  ]);
  return peers.map((peer, i) => {
    const raw = statuses[i];
    const status = typeof raw === 'string' ? (/^\d+:(.*)$/.exec(raw)?.[1] ?? null) : null;
    return { instanceId: peer.instanceId, slot: peer.slot, status, level: parseLoadRecord(loads[i]) };
  });
}

/**
 * Whether `instanceId` holds its owner key. `null` without a Redis client;
 * rejects when the read fails. Callers decide what doubt means: the relay
 * producer treats it as live, the one-shot send as "not sent".
 */
export async function readInstanceLiveness(instanceId: string): Promise<boolean | null> {
  const redis = getRedis();
  if (!redis) return null;
  return (await redis.exists(instanceOwnerKey(instanceId))) === 1;
}

/** Whether any of `instanceIds` holds its owner key. One command. Rejects when the read fails. */
export async function anyInstanceLive(instanceIds: string[]): Promise<boolean> {
  const redis = getRedis();
  if (!redis) throw new Error('[instanceRegistry] Redis unavailable: cannot read instance liveness');
  return (await redis.exists(...instanceIds.map(instanceOwnerKey))) > 0;
}

/** The slot `instanceId` registered, or `null` (none, or not live). Rejects when the read fails. */
export async function readInstanceSlot(instanceId: string): Promise<string | null> {
  const redis = getRedis();
  if (!redis) throw new Error('[instanceRegistry] Redis unavailable: cannot read a slot');
  const raw = await redis.get(instanceOwnerKey(instanceId));
  return raw ? parseInstanceRecord(instanceId, raw).slot : null;
}

/** Every instance whose owner key exists. Throws when Redis cannot answer. */
export async function listLiveInstances(): Promise<InstanceRecord[]> {
  const redis = getRedis();
  if (!redis) throw new Error('[instanceRegistry] Redis unavailable: cannot list instances');
  const [indexed, queueNames] = await Promise.all([
    redis.smembers(INSTANCE_INDEX_KEY),
    redis.smembers(RELAY_QUEUE_SET_KEY),
  ]);
  const indexedIds = new Set(indexed);
  const idSet = new Set(indexed);
  for (const name of queueNames) {
    const id = instanceIdFromRelayQueueName(name);
    if (id) idSet.add(id);
  }
  const ids = [...idSet].sort();
  if (ids.length === 0) return [];
  const raws = await redis.mget(...ids.map(instanceOwnerKey));
  const live: InstanceRecord[] = [];
  const gone: string[] = [];
  ids.forEach((id, i) => {
    const raw = raws[i];
    if (typeof raw === 'string') live.push(parseInstanceRecord(id, raw));
    else if (indexedIds.has(id)) gone.push(id);
  });
  // A live instance pruned here by a race with its own lapse re-adds itself
  // on its next refresh. A failed prune is retried by the next listing.
  if (gone.length > 0) {
    await Promise.all([
      redis.srem(INSTANCE_INDEX_KEY, ...gone),
      redis.hdel(INSTANCE_SERVING_KEY, ...gone),
    ]).catch((err: unknown) => {
      console.warn('[instanceRegistry] pruning expired instances failed:', err instanceof Error ? err.message : err);
    });
  }
  return live;
}

function existingGauge<T extends string>(name: string): Gauge<T> | undefined {
  return metricsRegistry.getSingleMetric(name) as Gauge<T> | undefined;
}

const unsupportedTopology: Gauge =
  existingGauge(UNSUPPORTED_TOPOLOGY_METRIC)
  ?? new Gauge({
    name: UNSUPPORTED_TOPOLOGY_METRIC,
    help: '1 while more than one live API process runs BREEZE_ROLE=all (multi-API topologies run api plus a worker), else 0 (#13656 W2a)',
    registers: [metricsRegistry],
  });

const liveInstances: Gauge<'role'> =
  existingGauge<'role'>(LIVE_INSTANCES_METRIC)
  ?? new Gauge({
    name: LIVE_INSTANCES_METRIC,
    help: 'Live API processes in the instance registry, by role (unknown = a process older than the registry) (#13656 W2a)',
    labelNames: ['role'],
    registers: [metricsRegistry],
  });

unsupportedTopology.set(0);

let unsupportedTopologyLogged = false;
let registryReadFailing = false;
let overlapSince: number | null = null;

/** The other instances in the latest listing, each with the time of the first listing in a row that had it. */
let peers = new Map<string, number>();
/** When that listing was read; `null` after a failed read. */
let peersReadAt: number | null = null;

function notePeers(live: InstanceRecord[], now: number): void {
  const previous = peersReadAt !== null && now - peersReadAt <= PEER_VIEW_MAX_AGE_MS ? peers : new Map<string, number>();
  peers = new Map(
    live.filter((instance) => instance.instanceId !== INSTANCE_ID)
      .map((instance) => [instance.instanceId, previous.get(instance.instanceId) ?? now]),
  );
  peersReadAt = now;
}

/**
 * The other API processes known to be running, from the topology checks alone:
 * no Redis call. An instance is listed here once its record has been seen for
 * {@link UNSUPPORTED_TOPOLOGY_GRACE_MS}, which outlives the key a dead process
 * leaves behind: it has been refreshed since it was first seen, so a
 * predecessor that was already dead never counts. A peer that dies later still
 * counts until its key expires (30 s) and a check notices. Doubt is never
 * evidence of a peer: before the grace, after a failed read, or with no recent
 * one, the answer is empty. (#13656 W3a1)
 */
export function provenPeerInstances(now: number = Date.now()): string[] {
  if (peersReadAt === null || now - peersReadAt > PEER_VIEW_MAX_AGE_MS) return [];
  const readAt = peersReadAt;
  return [...peers].filter(([, since]) => readAt - since >= UNSUPPORTED_TOPOLOGY_GRACE_MS).map(([id]) => id);
}

/**
 * `overlap`: more than one live `all` record, not yet for longer than
 * {@link UNSUPPORTED_TOPOLOGY_GRACE_MS}. `unknown`: the registry could not be read.
 */
export type InstanceTopology = 'supported' | 'overlap' | 'unsupported' | 'unknown';

/**
 * Read the registry and publish the topology. More than one live `all`
 * process multiplies the global loops (topology, retention, event dispatch),
 * which run in every `all` process: once that has lasted past the grace, the
 * gauge goes to 1 and one error line is logged per episode. A failed read
 * changes neither and answers `unknown`. Every check also updates
 * {@link provenPeerInstances}, which a failed read empties.
 */
export async function checkInstanceTopology(now: number = Date.now()): Promise<InstanceTopology> {
  let live: InstanceRecord[];
  try {
    live = await listLiveInstances();
  } catch (err) {
    peersReadAt = null;
    if (!registryReadFailing) {
      registryReadFailing = true;
      console.warn('[instanceRegistry] topology check skipped until the registry can be read:', err instanceof Error ? err.message : err);
    }
    return 'unknown';
  }
  if (registryReadFailing) console.warn('[instanceRegistry] the registry can be read again; topology checks resumed');
  registryReadFailing = false;
  notePeers(live, now);
  const byRole = new Map<string, number>();
  for (const instance of live) {
    const role = instance.role ?? 'unknown';
    byRole.set(role, (byRole.get(role) ?? 0) + 1);
  }
  liveInstances.reset();
  for (const [role, count] of byRole) liveInstances.set({ role }, count);

  const allRole = live.filter((instance) => instance.role === 'all');
  if (allRole.length > 1) {
    overlapSince ??= now;
    if (now - overlapSince < UNSUPPORTED_TOPOLOGY_GRACE_MS) return 'overlap';
    unsupportedTopology.set(1);
    if (!unsupportedTopologyLogged) {
      unsupportedTopologyLogged = true;
      console.error(
        `[instanceRegistry] unsupported topology: ${allRole.length} live API processes run BREEZE_ROLE=all `
        + `(${allRole.map((instance) => instance.instanceId).join(', ')}). Run BREEZE_ROLE=api on every API process plus one worker.`,
      );
    }
    return 'unsupported';
  }
  overlapSince = null;
  unsupportedTopology.set(0);
  unsupportedTopologyLogged = false;
  return 'supported';
}

let topologyTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Start publishing the topology. The registry entry itself is written by the
 * relay shard claim (index.ts claims it just before this starts); this loop
 * only reads.
 */
export function startInstanceRegistry(): void {
  if (topologyTimer) return;
  void checkInstanceTopology();
  topologyTimer = setInterval(() => { void checkInstanceTopology(); }, INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS);
  topologyTimer.unref?.();
}

export function stopInstanceRegistry(): void {
  if (topologyTimer) clearInterval(topologyTimer);
  topologyTimer = null;
}
