/**
 * Live API instance registry (#13656 W2a).
 *
 * Every socket-owning API process (`BREEZE_ROLE` `all` or `api`) already holds
 * one Redis key with a TTL heartbeat: its relay shard owner key,
 * `agent-relay-shard:<instanceId>` (agentCommandRelayShard.ts: 30 s TTL,
 * refreshed every 10 s while the relay consumer runs). The registry IS that
 * key. Its value, which used to be a bare random token, is now an
 * {@link InstanceRecord} JSON string carrying the same random token plus the
 * process's role, version, start time and slot. The value is fixed for the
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
 * LEAF: imports Redis, env and metrics only, so agentCommandRelay.ts and the
 * shard module can both import it.
 */
import { Gauge } from 'prom-client';
import { breezeInstanceSlot, breezeRole } from '../config/env';
import { API_VERSION } from '../version';
import { INSTANCE_ID } from './instanceIdentity';
import { metricsRegistry } from './metricsRegistry';
import { getRedis } from './redis';

/** Set of instance ids that may be live; listings prune it. */
export const INSTANCE_INDEX_KEY = 'api-instances';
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
  });
}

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
      };
    }
  } catch {
    // A bare token: fall through.
  }
  return { instanceId, role: null, version: null, startedAt: null, slot: null };
}

/** Add an instance to the discovery set. Called by every shard acquire and refresh. */
export async function registerInstance(instanceId: string): Promise<void> {
  await getRedis()?.sadd(INSTANCE_INDEX_KEY, instanceId);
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
    await redis.srem(INSTANCE_INDEX_KEY, ...gone).catch((err: unknown) => {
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
