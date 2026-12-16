/**
 * Cross-process agent socket eviction: the `relay-evict` operation (#4142 W2).
 *
 * Closing an agent's WebSocket used to be socket-local (`disconnectAgent` in
 * routes/agentWs.ts): a tenant sever or a Quick Support end reached only the
 * sockets of the process that ran it, and a worker-role process reached none.
 * This module closes them wherever they live:
 *
 *   1. Local first. A process that may own sockets closes its own at once,
 *      with no Redis round trip.
 *   2. Everything else is routed by presence lease to the owning instance's
 *      relay shard (the same per-instance queue command sends use, #4134), as
 *      list-shaped jobs of at most {@link RELAY_EVICT_MAX_ENTRIES} entries.
 *   3. The owner closes a socket only when its live connection record still
 *      carries the lease's `connectionToken` (`disconnectAgentConnection`), so
 *      an eviction never closes a newer connection that replaced the one the
 *      producer saw.
 *   4. Fan-out to every live API process (#13656 W2c): one pub/sub message on
 *      {@link AGENT_DISCONNECT_CHANNEL}, for every request, whether or not
 *      step 1 closed it. With more than one API process an agent can hold a
 *      socket on a process the lease does not name (a superseded socket that
 *      has not noticed yet), so a local close or the lease owner's close does
 *      not prove the agent is gone everywhere. Each receiver closes its own
 *      sockets for those agents, unfenced like step 1. At-most-once and never
 *      awaited by anyone beyond a short publish bound: a receiver that misses
 *      it still meets the credential and org re-checks on its socket.
 *
 * Every entry gets its own typed {@link EvictOutcome}; callers audit it.
 * Nothing secret travels, so the job is not sealed. The job deliberately has
 * no top-level `agentId` / `commandId` / `sealedCommand`: a consumer from
 * before this operation existed reads it as a send job, finds no socket for an
 * undefined agent, closes nothing and acks `offline`. An awaiting producer
 * maps that to `indeterminate` for every entry; a queued eviction
 * (`awaitAck: false`) never reads the ack, so on such an instance it is
 * reported `queued` and simply does not happen (rolling deploys; see
 * docs/deploy/worker-split.md).
 *
 * Call it after the transaction that made the change commits
 * (`runAfterDbContextCommit`), or outside any DB context: like the command
 * relay, it refuses to wait on Redis inside a held context (#1105).
 */
import { randomUUID } from 'crypto';
import type { Redis } from 'ioredis';
import { hasDbAccessContext, runAfterDbContextCommit } from '../db';
import { breezeRole } from '../config/env';
import { captureException } from './sentry';
import { getRedis } from './redis';
import { INSTANCE_ID } from './instanceIdentity';
import { readAgentPresenceBatch, type AgentPresenceLease } from './agentPresence';
import {
  agentCommandRelayQueueName,
  beforeTransportDeadline,
  closeLocalAgentSockets,
  getAgentCommandRelayQueue,
  isRelayShardLive,
  logRelayDispatchIssue,
  logRelayRedisFailure,
  pollRelayAck,
  RELAY_DELIVERY_DEADLINE_MS,
  RELAY_TRANSPORT_DEADLINE_MS,
  TRANSPORT_DEADLINE,
  writeRelayAckPayload,
} from './agentCommandRelay';
import { listLiveInstances } from './instanceRegistry';
import { localAgentSockets, type LocalAgentSockets } from './localAgentSockets';
import {
  recordAgentRoutingDisconnectReceived,
  recordAgentRoutingFanout,
  recordAgentRoutingRevalidation,
  recordAgentRoutingSubscribeFailure,
  setAgentRoutingSubscriberUp,
  type AgentRoutingFanoutResult,
} from './agentRoutingMetrics';

/**
 * Close codes an eviction may use: 4001 credential/tenant cutoff, 4040 org
 * change, 4041 the device is gone (decommission, Quick Support end). The
 * consumer refuses any other, so a tampered job cannot pick a code the agent
 * treats differently.
 */
export type AgentEvictCloseCode = 4001 | 4040 | 4041;
const AGENT_EVICT_CLOSE_CODES: ReadonlySet<number> = new Set<AgentEvictCloseCode>([4001, 4040, 4041]);

/** Entries per `relay-evict` job; a larger request is split. */
export const RELAY_EVICT_MAX_ENTRIES = 500;
/** WebSocket close reasons are capped at 123 bytes; ours stay ASCII and short. */
export const RELAY_EVICT_REASON_MAX_LENGTH = 120;
export const RELAY_EVICT_JOB_NAME = 'relay-evict';
/**
 * Expiry of an eviction nobody waits on (`awaitAck: false`). Longer than the
 * awaited path's {@link RELAY_DELIVERY_DEADLINE_MS}: the fence makes a late
 * close safe (it only ever closes the connection the lease named), and with no
 * caller left to act on an answer, a 5 s expiry would only turn a briefly
 * backed-up shard into a silently dropped sever.
 */
export const RELAY_EVICT_QUEUED_TTL_MS = 60_000;

export interface EvictRequest {
  agentId: string;
  code: AgentEvictCloseCode;
  /** At most {@link RELAY_EVICT_REASON_MAX_LENGTH} characters. */
  reason: string;
}

export type EvictOutcome =
  /**
   * `close()` succeeded on the live socket (not "the agent is offline
   * everywhere"). Via `relay` it is fenced to the lease's connection; the
   * local path closes whatever this process holds for the agent (at most one).
   */
  | { status: 'closed'; via: 'local' | 'relay' }
  /** `close()` threw: the channel plausibly stayed live. */
  | { status: 'close_failed'; via: 'local' | 'relay' }
  /** The lease read answered and there is none, or the owner holds no socket. */
  | { status: 'not_connected' }
  /** The lease moved, the job reached another instance, or the owner's socket is a newer connection. */
  | { status: 'owner_mismatch' }
  | { status: 'expired' }
  /** `awaitAck: false` and the enqueue was accepted. */
  | { status: 'queued' }
  /** The enqueue or the ack is uncertain, or a consumer that predates relay-evict answered. */
  | { status: 'indeterminate' }
  /** Nothing was attempted for this entry: see `reason`. */
  | { status: 'unavailable'; reason: EvictUnavailableReason };

export type EvictUnavailableReason =
  | 'invalid_request'
  | 'held_db_context'
  | 'presence_unavailable'
  | 'transport_deadline'
  | 'invalid_instance'
  | 'shard_dead'
  | 'enqueue_failed'
  | 'unexpected_error';

export interface RelayEvictJobEntry {
  agentId: string;
  connectionToken: string;
  code: AgentEvictCloseCode;
  reason: string;
}

export interface RelayEvictJobData {
  relayId: string;
  targetInstanceId: string;
  expiresAt: number;
  /** False when the producer does not wait: the consumer then writes no ack. */
  awaitAck: boolean;
  entries: RelayEvictJobEntry[];
}

/** The ack body of a `relay-evict` job: one outcome per entry, keyed by agent id. */
export interface RelayEvictAck {
  kind: 'evict';
  outcomes: Record<string, EvictOutcome>;
}

/** A request (producer) or job entry (consumer) the eviction may act on. */
export function isValidEvictRequest<T extends { agentId?: unknown; code?: unknown; reason?: unknown }>(
  r: T,
): r is T & EvictRequest {
  return typeof r.agentId === 'string' && r.agentId.length > 0
    && typeof r.code === 'number' && AGENT_EVICT_CLOSE_CODES.has(r.code)
    && typeof r.reason === 'string' && r.reason.length <= RELAY_EVICT_REASON_MAX_LENGTH;
}

/**
 * The job-level shape of a `relay-evict` payload read back from Redis, or
 * null when it is not one this build can act on. Entries are only checked to
 * be a bounded list here: the consumer validates each entry on its own, so
 * one bad entry never voids the rest.
 */
export function parseRelayEvictJob(raw: unknown): RelayEvictJobData | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Partial<RelayEvictJobData>;
  if (typeof d.relayId !== 'string' || d.relayId.length === 0) return null;
  if (typeof d.targetInstanceId !== 'string') return null;
  if (typeof d.expiresAt !== 'number' || !Number.isFinite(d.expiresAt)) return null;
  if (typeof d.awaitAck !== 'boolean') return null;
  if (!Array.isArray(d.entries) || d.entries.length > RELAY_EVICT_MAX_ENTRIES) return null;
  return d as RelayEvictJobData;
}

export async function writeRelayEvictAck(relayId: string, outcomes: Record<string, EvictOutcome>): Promise<void> {
  const ack: RelayEvictAck = { kind: 'evict', outcomes };
  await writeRelayAckPayload(relayId, ack);
}

const UNAVAILABLE_REASONS: ReadonlySet<string> = new Set<EvictUnavailableReason>([
  'invalid_request', 'held_db_context', 'presence_unavailable', 'transport_deadline',
  'invalid_instance', 'shard_dead', 'enqueue_failed', 'unexpected_error',
]);

/** One entry of a consumer's ack, or null when this build cannot trust it. */
function readAckedOutcome(value: unknown): EvictOutcome | null {
  if (!value || typeof value !== 'object') return null;
  const o = value as { status?: unknown; via?: unknown; reason?: unknown };
  switch (o.status) {
    case 'closed':
    case 'close_failed':
      return o.via === 'local' || o.via === 'relay' ? { status: o.status, via: o.via } : null;
    case 'not_connected':
    case 'owner_mismatch':
    case 'expired':
      return { status: o.status };
    case 'unavailable':
      return typeof o.reason === 'string' && UNAVAILABLE_REASONS.has(o.reason)
        ? { status: 'unavailable', reason: o.reason as EvictUnavailableReason }
        : null;
    default:
      return null;
  }
}

/**
 * Map an ack body to an outcome per agent. Anything this build cannot read
 * (no ack, a scalar ack from a consumer that predates relay-evict, a missing
 * or malformed entry) is `indeterminate`: the close may or may not have run.
 */
function outcomesFromAck(raw: unknown, agentIds: readonly string[]): Map<string, EvictOutcome> {
  const ack = raw as Partial<RelayEvictAck> | undefined;
  const outcomes = ack?.kind === 'evict' && ack.outcomes && typeof ack.outcomes === 'object' ? ack.outcomes : null;
  return new Map(agentIds.map((agentId) => {
    const entry = outcomes && Object.prototype.hasOwnProperty.call(outcomes, agentId) ? outcomes[agentId] : undefined;
    return [agentId, readAckedOutcome(entry) ?? { status: 'indeterminate' }];
  }));
}

type RemoteEntry = RelayEvictJobEntry;

/**
 * Close the live agent sockets named by `requests`, on whichever instance owns
 * each one. Never rejects. Answers one outcome per distinct agent id (the
 * first request for an id wins), in request order.
 *
 * `awaitAck` (default true) waits for the owners' per-entry answers within one
 * absolute {@link RELAY_TRANSPORT_DEADLINE_MS} budget. `false` answers
 * `queued` once each job is enqueued, for fleet-wide work no caller audits
 * entry by entry (a tenant sever).
 */
export async function evictAgentSockets(
  requests: readonly EvictRequest[],
  opts: { awaitAck?: boolean } = {},
): Promise<Map<string, EvictOutcome>> {
  const outcomes = new Map<string, EvictOutcome | null>();
  const unique: EvictRequest[] = [];
  for (const request of requests) {
    if (outcomes.has(request.agentId)) continue;
    outcomes.set(request.agentId, null);
    unique.push(request);
  }
  // Entries whose job add was issued: an unexpected throw after that point
  // cannot prove nothing reached the owner.
  const issued = new Set<string>();
  try {
    await evictUnguarded(unique, opts.awaitAck ?? true, outcomes, issued);
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
    logRelayDispatchIssue('eviction threw unexpectedly', err);
  }
  const answered = new Map<string, EvictOutcome>();
  for (const [agentId, outcome] of outcomes) {
    answered.set(agentId, outcome ?? (issued.has(agentId)
      ? { status: 'indeterminate' }
      : { status: 'unavailable', reason: 'unexpected_error' }));
  }
  return answered;
}

async function evictUnguarded(
  requests: readonly EvictRequest[],
  awaitAck: boolean,
  outcomes: Map<string, EvictOutcome | null>,
  issued: Set<string>,
): Promise<void> {
  const valid: EvictRequest[] = [];
  for (const request of requests) {
    const { agentId } = request;
    if (isValidEvictRequest(request)) valid.push(request);
    else outcomes.set(agentId, { status: 'unavailable', reason: 'invalid_request' });
  }
  if (valid.length === 0) return;

  // 1. Local first: no Redis, no wait. Null on the worker role.
  const local = await closeLocalAgentSockets(valid);
  const remote: EvictRequest[] = [];
  for (const request of valid) {
    const result = local?.get(request.agentId);
    if (result === 'closed') outcomes.set(request.agentId, { status: 'closed', via: 'local' });
    else if (result === 'close-failed') outcomes.set(request.agentId, { status: 'close_failed', via: 'local' });
    else remote.push(request);
  }

  // 2. The relay waits on Redis; inside a held DB context that would pin a
  // pooled connection idle-in-transaction (#1105). Refuse it: nothing is read
  // or enqueued. Callers evict post-commit.
  if (hasDbAccessContext()) {
    // The fan-out is a plain publish: it still reaches the other processes,
    // after this context commits (never on a rollback), as agentRouting's
    // disconnect does. Only the awaited relay is refused.
    runAfterDbContextCommit('agentCommandRelayEvict.fanout', () => broadcastAgentDisconnect(valid));
    if (remote.length > 0) {
      logRelayDispatchIssue('eviction refused inside a held DB context', `${remote.length} remote agent(s)`);
    }
    for (const request of remote) outcomes.set(request.agentId, { status: 'unavailable', reason: 'held_db_context' });
    return;
  }

  // 3. The fan-out (step 4 of the module header) carries every request, the
  // ones closed here included, beside the lease-routed relay of the rest. It
  // changes no outcome: each stays the local close's or the relay's answer.
  await Promise.all([
    broadcastAgentDisconnect(valid),
    remote.length > 0 ? evictRemote(remote, awaitAck, outcomes, issued) : Promise.resolve(),
  ]);
}

async function evictRemote(
  remote: readonly EvictRequest[],
  awaitAck: boolean,
  outcomes: Map<string, EvictOutcome | null>,
  issued: Set<string>,
): Promise<void> {
  const answerRemote = (outcome: EvictOutcome) => {
    for (const request of remote) outcomes.set(request.agentId, outcome);
  };
  const deadlineAt = Date.now() + RELAY_TRANSPORT_DEADLINE_MS;
  let leases: Map<string, AgentPresenceLease | null> | typeof TRANSPORT_DEADLINE;
  try {
    leases = await beforeTransportDeadline(readAgentPresenceBatch(remote.map((r) => r.agentId)), deadlineAt);
  } catch (err) {
    logRelayDispatchIssue('eviction presence read failed', err);
    answerRemote({ status: 'unavailable', reason: 'presence_unavailable' });
    return;
  }
  if (leases === TRANSPORT_DEADLINE) {
    logRelayDispatchIssue('eviction presence read passed the transport deadline', `${remote.length} agent(s)`);
    answerRemote({ status: 'unavailable', reason: 'transport_deadline' });
    return;
  }

  // 4. Group by the instance each lease names.
  const byInstance = new Map<string, RemoteEntry[]>();
  for (const request of remote) {
    const lease = leases.get(request.agentId);
    if (!lease) {
      outcomes.set(request.agentId, { status: 'not_connected' });
      continue;
    }
    const group = byInstance.get(lease.instanceId) ?? [];
    group.push({
      agentId: request.agentId, connectionToken: lease.connectionToken, code: request.code, reason: request.reason,
    });
    byInstance.set(lease.instanceId, group);
  }

  await Promise.all([...byInstance].map(([instanceId, entries]) =>
    evictOnInstance(instanceId, entries, awaitAck, deadlineAt, outcomes, issued)));
}

async function evictOnInstance(
  instanceId: string,
  entries: RemoteEntry[],
  awaitAck: boolean,
  deadlineAt: number,
  outcomes: Map<string, EvictOutcome | null>,
  issued: Set<string>,
): Promise<void> {
  const answer = (outcome: EvictOutcome) => {
    for (const entry of entries) outcomes.set(entry.agentId, outcome);
  };
  try {
    agentCommandRelayQueueName(instanceId);
  } catch (err) {
    logRelayDispatchIssue('eviction lease names an instance that cannot name a relay shard', err);
    answer({ status: 'unavailable', reason: 'invalid_instance' });
    return;
  }
  // A shard with no owner key has no consumer. Unlike a command send, that is
  // not proof the socket is gone (the owner may have lost Redis while still
  // serving), so the answer is `unavailable`, never `not_connected`.
  const live = await beforeTransportDeadline(isRelayShardLive(instanceId), deadlineAt);
  if (live === TRANSPORT_DEADLINE) {
    answer({ status: 'unavailable', reason: 'transport_deadline' });
    return;
  }
  if (!live) {
    logRelayDispatchIssue('eviction target shard has no consumer', `instance ${instanceId}`);
    answer({ status: 'unavailable', reason: 'shard_dead' });
    return;
  }

  const jobs: RemoteEntry[][] = [];
  for (let i = 0; i < entries.length; i += RELAY_EVICT_MAX_ENTRIES) {
    jobs.push(entries.slice(i, i + RELAY_EVICT_MAX_ENTRIES));
  }
  await Promise.all(jobs.map((jobEntries) =>
    enqueueEvictJob(instanceId, jobEntries, awaitAck, deadlineAt, outcomes, issued)));
}

async function enqueueEvictJob(
  instanceId: string,
  entries: RemoteEntry[],
  awaitAck: boolean,
  deadlineAt: number,
  outcomes: Map<string, EvictOutcome | null>,
  issued: Set<string>,
): Promise<void> {
  const answer = (outcome: EvictOutcome) => {
    for (const entry of entries) outcomes.set(entry.agentId, outcome);
  };
  const relayId = randomUUID();
  const data: RelayEvictJobData = {
    relayId,
    targetInstanceId: instanceId,
    expiresAt: Date.now() + (awaitAck ? RELAY_DELIVERY_DEADLINE_MS : RELAY_EVICT_QUEUED_TTL_MS),
    awaitAck,
    entries,
  };
  let added: Promise<unknown>;
  try {
    added = getAgentCommandRelayQueue(instanceId).add(RELAY_EVICT_JOB_NAME, data, {
      jobId: `relay-${relayId}`,
      attempts: 1, // a redelivered eviction is harmless (fenced), but there is no reason to retry one
      priority: 5, // ahead of routine sends (10), behind probes (1)
      removeOnComplete: true,
      removeOnFail: 100,
    });
  } catch (err) {
    // A synchronous throw: the add was never issued, nothing reached the owner.
    logRelayDispatchIssue('eviction enqueue failed', err);
    answer({ status: 'unavailable', reason: 'enqueue_failed' });
    return;
  }
  for (const entry of entries) issued.add(entry.agentId);

  // From here the job may exist even when the add reports failure.
  let enqueued: unknown;
  try {
    enqueued = await beforeTransportDeadline(added, deadlineAt);
  } catch (err) {
    logRelayDispatchIssue('eviction enqueue rejected after it was issued; outcome indeterminate', err);
    answer({ status: 'indeterminate' });
    return;
  }
  if (enqueued === TRANSPORT_DEADLINE) {
    logRelayDispatchIssue('eviction enqueue did not settle within the transport deadline', `instance ${instanceId}`);
    answer({ status: 'indeterminate' });
    return;
  }
  if (!awaitAck) {
    answer({ status: 'queued' });
    return;
  }

  const raw = await beforeTransportDeadline(pollRelayAck(relayId, Math.max(0, deadlineAt - Date.now())), deadlineAt);
  const ack = raw === TRANSPORT_DEADLINE ? undefined : raw;
  // The evidence for an `indeterminate` the caller only sees as a status: no
  // consumer answered in time (dead consumer, backlog, Redis), or the answer
  // is not an evict ack (a consumer from before relay-evict, mid-deploy).
  if (ack === undefined) {
    logRelayDispatchIssue('eviction ack did not arrive within the transport deadline', `instance ${instanceId}, ${entries.length} agent(s)`);
  } else if ((ack as Partial<RelayEvictAck> | null)?.kind !== 'evict') {
    logRelayDispatchIssue('eviction ack is not an evict ack (consumer predates relay-evict?)', `instance ${instanceId}, ${entries.length} agent(s)`);
  }
  const mapped = outcomesFromAck(ack, entries.map((e) => e.agentId));
  for (const [agentId, outcome] of mapped) outcomes.set(agentId, outcome);
}

// ---------------------------------------------------------------------------
// Fan-out to every live API process (#13656 W2c)
// ---------------------------------------------------------------------------

/** Every socket-owning process subscribes (see {@link startAgentDisconnectSubscriber}). */
export const AGENT_DISCONNECT_CHANNEL = 'breeze:agent-routing:disconnect';
/** A publish that has not settled by then is counted `timeout`; no caller waits longer. */
export const AGENT_DISCONNECT_PUBLISH_TIMEOUT_MS = 1_000;
export const AGENT_DISCONNECT_SUBSCRIBE_TIMEOUT_MS = 1_000;
/** Retry delays of a subscribe that failed or timed out: doubling from the first, capped at the max. */
export const AGENT_DISCONNECT_SUBSCRIBE_RETRY_MIN_MS = 1_000;
export const AGENT_DISCONNECT_SUBSCRIBE_RETRY_MAX_MS = 30_000;
/**
 * How often a socket owner re-checks its sockets while another socket owner
 * is live (or the registry cannot say). Equal to the per-socket credential
 * re-check TTL (routes/agentWs.ts AGENT_CREDENTIAL_RECHECK_TTL_MS; a test pins
 * the two together), so a missed fan-out message is bounded by the same clock
 * the per-frame re-check already promised, without waiting for a frame.
 */
export const AGENT_SOCKET_REVALIDATE_INTERVAL_MS = 30_000;

/**
 * One close code and reason for up to {@link RELAY_EVICT_MAX_ENTRIES} agents.
 * Ids only: nothing secret. `fence` is Redis TIME (microseconds) read just
 * before the publish, on the clock presence epochs come from (agentPresence.ts):
 * a socket accepted after it has an epoch above it and was admitted against
 * the committed change, so a late message never closes it.
 */
interface AgentDisconnectBroadcast {
  v: 1;
  origin: string;
  code: AgentEvictCloseCode;
  reason: string;
  fence: number;
  agentIds: string[];
}

export type DisconnectBroadcastOutcome = AgentRoutingFanoutResult;

function parseAgentDisconnectBroadcast(raw: string): AgentDisconnectBroadcast | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const m = parsed as Partial<AgentDisconnectBroadcast>;
  if (m.v !== 1 || typeof m.origin !== 'string' || m.origin.length === 0) return null;
  if (typeof m.fence !== 'number' || !Number.isSafeInteger(m.fence) || m.fence <= 0) return null;
  if (!Array.isArray(m.agentIds) || m.agentIds.length === 0 || m.agentIds.length > RELAY_EVICT_MAX_ENTRIES) return null;
  // The code and reason are checked by the same rule as an eviction request.
  if (!m.agentIds.every((agentId) => isValidEvictRequest({ agentId, code: m.code, reason: m.reason }))) return null;
  return m as AgentDisconnectBroadcast;
}

function sharedRedis(): Redis | null {
  try {
    return getRedis();
  } catch {
    return null;
  }
}

/** Redis TIME as microseconds, the presence epoch clock. */
async function redisMicros(redis: Redis): Promise<number> {
  const [seconds, micros] = await redis.time();
  const fence = Number(seconds) * 1_000_000 + Number(micros);
  if (!Number.isSafeInteger(fence) || fence <= 0) throw new Error(`unusable Redis TIME ${seconds}.${micros}`);
  return fence;
}

/**
 * Ask every other API process to close its sockets for these agents. Never
 * rejects; waits at most {@link AGENT_DISCONNECT_PUBLISH_TIMEOUT_MS}. One TIME
 * read for the fence, then one PUBLISH per distinct (code, reason) per
 * {@link RELAY_EVICT_MAX_ENTRIES} agents. Invalid requests are dropped. This
 * process ignores its own message: the caller has closed its sockets here.
 */
export async function broadcastAgentDisconnect(requests: readonly EvictRequest[]): Promise<DisconnectBroadcastOutcome> {
  const groups = new Map<string, { code: AgentEvictCloseCode; reason: string; agentIds: Set<string> }>();
  for (const request of requests) {
    if (!isValidEvictRequest(request)) continue;
    const key = `${request.code}\n${request.reason}`;
    const group = groups.get(key) ?? { code: request.code, reason: request.reason, agentIds: new Set<string>() };
    group.agentIds.add(request.agentId);
    groups.set(key, group);
  }
  if (groups.size === 0) return 'published';

  const finish = (result: DisconnectBroadcastOutcome, detail?: unknown): DisconnectBroadcastOutcome => {
    recordAgentRoutingFanout('disconnect_broadcast', result);
    if (result === 'failed' || result === 'timeout') {
      logRelayDispatchIssue(`agent disconnect fan-out ${result}; sockets on other processes stay open until their re-check`, detail);
    }
    return result;
  };

  const redis = sharedRedis();
  if (!redis || typeof redis.publish !== 'function') return finish('unavailable');

  const publishAll = async (): Promise<void> => {
    const fence = await redisMicros(redis);
    const messages: string[] = [];
    for (const { code, reason, agentIds } of groups.values()) {
      const ids = [...agentIds];
      for (let i = 0; i < ids.length; i += RELAY_EVICT_MAX_ENTRIES) {
        const message: AgentDisconnectBroadcast = {
          v: 1, origin: INSTANCE_ID, code, reason, fence, agentIds: ids.slice(i, i + RELAY_EVICT_MAX_ENTRIES),
        };
        messages.push(JSON.stringify(message));
      }
    }
    await Promise.all(messages.map((message) => redis.publish(AGENT_DISCONNECT_CHANNEL, message)));
  };
  try {
    const sent = await beforeTransportDeadline(publishAll(), Date.now() + AGENT_DISCONNECT_PUBLISH_TIMEOUT_MS);
    if (sent === TRANSPORT_DEADLINE) return finish('timeout', `${groups.size} group(s)`);
    return finish('published');
  } catch (err) {
    return finish('failed', err);
  }
}

/** What a receiver needs of this process's socket map (services/localAgentSockets.ts). */
export type DisconnectReceiverSockets = Pick<LocalAgentSockets, 'disconnectAgent' | 'getAgentPresenceEpoch'>;

/**
 * Apply one fan-out message on this process. Exported for the tests and the
 * subscriber; answers how many local sockets it closed. A socket whose
 * presence epoch is above the message's fence connected after the
 * disconnect was sent and stays open. A socket without an epoch (Redis gave
 * none at accept, and no lease write has fixed one yet) has no order and is
 * closed, as every socket was before the fence.
 */
export function handleAgentDisconnectBroadcast(raw: string, sockets: DisconnectReceiverSockets | null): number {
  const message = parseAgentDisconnectBroadcast(raw);
  if (!message) {
    recordAgentRoutingDisconnectReceived('malformed');
    return 0;
  }
  if (message.origin === INSTANCE_ID) {
    recordAgentRoutingDisconnectReceived('self');
    return 0;
  }
  recordAgentRoutingDisconnectReceived('applied');
  if (!sockets) return 0;
  let closed = 0;
  for (const agentId of message.agentIds) {
    const epoch = sockets.getAgentPresenceEpoch(agentId);
    if (epoch !== null && epoch > message.fence) {
      recordAgentRoutingDisconnectReceived('fenced');
      continue;
    }
    if (sockets.disconnectAgent(agentId, message.code, message.reason) === 'closed') closed += 1;
  }
  return closed;
}

// --- The subscriber and the re-check backstop --------------------------------

interface SubscriberState {
  subscriber: Redis;
  /** SUBSCRIBE confirmed on the current connection. False from start until then, and from a drop until the resubscribe. */
  up: boolean;
  stopped: boolean;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryDelayMs: number;
  revalidateTimer: ReturnType<typeof setInterval> | null;
  revalidating: Promise<void> | null;
  /** The bounded wait of the SUBSCRIBE in flight: a second trigger joins it. */
  attempting: Promise<SubscribeAttemptResult> | null;
}

let subscriberState: SubscriberState | null = null;

export type SubscribeAttemptResult = 'subscribed' | 'timeout' | 'failed';

/**
 * Subscribe this process to {@link AGENT_DISCONNECT_CHANNEL} and start the
 * re-check backstop. Started with the relay consumer, so exactly the
 * processes that may own sockets subscribe. Never rejects; waits at most
 * {@link AGENT_DISCONNECT_SUBSCRIBE_TIMEOUT_MS} for the first SUBSCRIBE.
 *
 * The subscriber is never silently absent. Until a SUBSCRIBE is confirmed
 * (at start, and again after every Redis reconnect) the process is "deaf":
 * `breeze_agent_routing_disconnect_subscriber_up` is 0, every failed or timed
 * out attempt is counted and logged, and the attempt is retried with backoff
 * until one succeeds. A disconnect broadcast while deaf is lost (pub/sub is
 * at-most-once); it is applied when the subscription is (re)established,
 * by a batched re-check of every socket here ({@link revalidateAgentSockets}).
 */
export async function startAgentDisconnectSubscriber(): Promise<'subscribed' | 'unavailable' | 'timeout' | 'failed'> {
  try {
    return await startSubscriberUnguarded();
  } catch (err) {
    // The fan-out is an addition to the relay consumer, never a reason for it not to start.
    logRelayRedisFailure('agent disconnect subscriber start', err);
    return 'failed';
  }
}

async function startSubscriberUnguarded(): Promise<'subscribed' | 'unavailable' | 'timeout' | 'failed'> {
  // The worker role holds no sockets.
  if (breezeRole() === 'worker') return 'unavailable';
  if (subscriberState) return subscriberState.up ? 'subscribed' : 'timeout';
  const redis = sharedRedis();
  if (!redis || typeof redis.duplicate !== 'function') return 'unavailable';
  const subscriber = redis.duplicate({
    connectionName: 'breeze:agent-routing:disconnect',
    // A subscriber waits on Redis indefinitely by design.
    commandTimeout: undefined,
  });
  const state: SubscriberState = {
    subscriber,
    up: false,
    stopped: false,
    retryTimer: null,
    retryDelayMs: AGENT_DISCONNECT_SUBSCRIBE_RETRY_MIN_MS,
    revalidateTimer: null,
    revalidating: null,
    attempting: null,
  };
  subscriberState = state;
  setAgentRoutingSubscriberUp(false);
  subscriber.on('message', (channel: string, message: string) => {
    if (channel !== AGENT_DISCONNECT_CHANNEL) return;
    try {
      handleAgentDisconnectBroadcast(message, localAgentSockets());
    } catch (err) {
      logRelayDispatchIssue('agent disconnect fan-out message could not be applied', err);
    }
  });
  subscriber.on('error', (err: Error) => logRelayRedisFailure('agent disconnect subscriber', err));
  // A dropped connection loses the subscription: deaf until the resubscribe
  // below is confirmed on the new connection.
  const markDown = () => {
    if (state.stopped || !state.up) return;
    state.up = false;
    setAgentRoutingSubscriberUp(false);
    console.warn('[agentRouting] disconnect subscriber lost its Redis connection; deaf until it resubscribes');
  };
  subscriber.on('close', markDown);
  subscriber.on('end', markDown);
  subscriber.on('ready', () => {
    if (!state.stopped && !state.up) void attemptSubscribe(state);
  });
  state.revalidateTimer = setInterval(() => {
    void revalidateAgentSockets('interval');
  }, AGENT_SOCKET_REVALIDATE_INTERVAL_MS);
  state.revalidateTimer.unref?.();
  return attemptSubscribe(state);
}

/**
 * One SUBSCRIBE. A confirmation, however late, marks the subscriber up and
 * runs the re-check (a resubscribe ends a window in which messages were lost).
 * A failure or a timeout schedules the next attempt with backoff.
 */
function attemptSubscribe(state: SubscriberState): Promise<SubscribeAttemptResult> {
  if (state.stopped) return Promise.resolve('failed');
  // ioredis's first `ready` arrives while the start's own attempt is pending:
  // one SUBSCRIBE, one count, one log.
  if (state.attempting) return state.attempting;
  const attempt = runSubscribeAttempt(state).finally(() => {
    if (state.attempting === attempt) state.attempting = null;
  });
  state.attempting = attempt;
  return attempt;
}

async function runSubscribeAttempt(state: SubscriberState): Promise<SubscribeAttemptResult> {
  let pending: Promise<unknown>;
  try {
    pending = state.subscriber.subscribe(AGENT_DISCONNECT_CHANNEL);
  } catch (err) {
    pending = Promise.reject(err);
  }
  const confirmed = pending.then(() => {
    if (state.stopped || subscriberState !== state) return;
    if (state.retryTimer) clearTimeout(state.retryTimer);
    state.retryTimer = null;
    state.retryDelayMs = AGENT_DISCONNECT_SUBSCRIBE_RETRY_MIN_MS;
    if (state.up) return;
    state.up = true;
    setAgentRoutingSubscriberUp(true);
    void revalidateAgentSockets('resubscribe');
  });
  try {
    const answer = await beforeTransportDeadline(confirmed, Date.now() + AGENT_DISCONNECT_SUBSCRIBE_TIMEOUT_MS);
    if (state.stopped) return 'failed';
    if (answer !== TRANSPORT_DEADLINE) return 'subscribed';
    recordAgentRoutingSubscribeFailure('timeout');
    logRelayRedisFailure('agent disconnect subscribe (deaf; retrying)', 'timed out');
    scheduleSubscribeRetry(state);
    return 'timeout';
  } catch (err) {
    if (state.stopped) return 'failed';
    recordAgentRoutingSubscribeFailure('failed');
    logRelayRedisFailure('agent disconnect subscribe (deaf; retrying)', err);
    scheduleSubscribeRetry(state);
    return 'failed';
  }
}

function scheduleSubscribeRetry(state: SubscriberState): void {
  if (state.stopped || state.up || state.retryTimer) return;
  const delay = state.retryDelayMs;
  state.retryDelayMs = Math.min(delay * 2, AGENT_DISCONNECT_SUBSCRIBE_RETRY_MAX_MS);
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    if (!state.stopped && !state.up) void attemptSubscribe(state);
  }, delay);
  state.retryTimer.unref?.();
}

/**
 * Whether another process that may own sockets is live. A failed registry
 * read answers true: this process cannot then prove it is alone.
 */
async function anotherSocketOwnerLive(): Promise<boolean> {
  try {
    const live = await listLiveInstances();
    return live.some((instance) => instance.instanceId !== INSTANCE_ID && instance.role !== 'worker');
  } catch {
    return true;
  }
}

export type AgentSocketRevalidationTrigger = 'resubscribe' | 'interval';

/**
 * The wall-clock backstop for a fan-out message this process missed: one
 * batched credential, lifecycle and tenant re-check of every socket held here
 * (routes/agentWs.ts revalidateLocalAgentSockets), on every (re)subscribe and
 * every {@link AGENT_SOCKET_REVALIDATE_INTERVAL_MS}.
 *
 * It runs only when another socket-owning process is live, or the instance
 * registry cannot be read. A process that is alone can have missed nothing
 * (every disconnect was issued here and closed here synchronously), so with
 * one API process this adds no DB work to main: one registry read per tick
 * while this process holds sockets, and nothing else. At most one runs at a
 * time. Never rejects.
 */
export async function revalidateAgentSockets(trigger: AgentSocketRevalidationTrigger): Promise<void> {
  const state = subscriberState;
  if (state?.revalidating) return state.revalidating;
  const run = (async () => {
    try {
      const sockets = localAgentSockets();
      if (!sockets || sockets.getConnectedAgentCount() === 0) return;
      if (!(await anotherSocketOwnerLive())) {
        recordAgentRoutingRevalidation(trigger, 'alone');
        return;
      }
      const outcome = await sockets.revalidateLocalAgentSockets();
      recordAgentRoutingRevalidation(trigger, outcome.unknown > 0 ? 'partial' : 'checked', outcome.closed);
      if (outcome.closed > 0) {
        console.warn(`[agentRouting] socket re-check (${trigger}) closed ${outcome.closed} of ${outcome.checked} socket(s)`);
      }
    } catch (err) {
      // Run from a timer and from a subscribe confirmation: it must never reject.
      try {
        recordAgentRoutingRevalidation(trigger, 'failed');
      } catch {
        // A metrics fault must not turn into an unhandled rejection either.
      }
      logRelayDispatchIssue('agent socket re-check failed; none closed', err);
    }
  })();
  if (state) state.revalidating = run;
  try {
    await run;
  } finally {
    if (state && state.revalidating === run) state.revalidating = null;
  }
}

/** Waits at most {@link AGENT_DISCONNECT_SUBSCRIBE_TIMEOUT_MS} for a clean QUIT, then drops the connection. */
export async function stopAgentDisconnectSubscriber(): Promise<void> {
  const state = subscriberState;
  subscriberState = null;
  if (!state) return;
  state.stopped = true;
  setAgentRoutingSubscriberUp(false);
  if (state.retryTimer) clearTimeout(state.retryTimer);
  if (state.revalidateTimer) clearInterval(state.revalidateTimer);
  const subscriber = state.subscriber;
  try {
    const quit = await beforeTransportDeadline(subscriber.quit(), Date.now() + AGENT_DISCONNECT_SUBSCRIBE_TIMEOUT_MS);
    if (quit !== TRANSPORT_DEADLINE) return;
    logRelayRedisFailure('agent disconnect subscriber quit', 'timed out; disconnecting');
  } catch (err) {
    logRelayRedisFailure('agent disconnect subscriber quit', err);
  }
  subscriber.disconnect();
}

/** Whether a SUBSCRIBE is confirmed on the current connection. Tests and diagnostics. */
export function isAgentDisconnectSubscriberUp(): boolean {
  return subscriberState?.up ?? false;
}
