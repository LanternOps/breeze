/**
 * Cross-process agent command relay (wave 3.5b, #4084).
 *
 * A worker process (no local WebSocket) that needs to reach an agent enqueues
 * a job for the API instance that owns the agent's socket; only a process
 * that may own sockets (`BREEZE_ROLE !== 'worker'`) consumes it
 * (agentCommandRelayWorker.ts) and performs the actual local send.
 *
 * Every socket-owning instance has its OWN queue, `agent-command-relay-<id>`,
 * keyed by its per-boot `INSTANCE_ID` (#4134). The producer reads the agent's
 * presence lease and enqueues on the queue of the instance the lease names,
 * so a consumer only ever sees jobs for sockets it can own. With one shared
 * queue, any API consumer could take a job for another instance's socket and
 * could only ack `offline`/`owner_mismatch`. The consumer's fencing check
 * stays as the fallback for a lease that moved after the job was built.
 *
 * This module holds the shared primitives:
 *
 *   - a sealed, AAD-bound envelope for the relay job payload (SNMP/discovery/
 *     backup commands carry DECRYPTED credentials — the job persists in Redis,
 *     AOF/snapshots, and failed-job tooling, so it must never carry plaintext)
 *   - an at-most-once send claim (Redis CAS) so a BullMQ stalled-job
 *     redelivery can never double-send
 *   - with it, a permit per relay that either the consumer takes or the
 *     producer withdraws, so a relay to a process that died is known not to
 *     have been sent (agentCommandRelayPermit.ts, #15336)
 *   - a typed ack channel the producer polls (never BRPOP/QueueEvents/
 *     waitUntilFinished — blocking commands on the shared connection stall
 *     every enqueue, #3299; no repo precedent for QueueEvents)
 */
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import type { Queue } from 'bullmq';
import { getRedis } from './redis';
import {
  decryptSecret,
  encryptSecret,
  getActiveSecretEncryptionKeyId,
  getSecretDerivedKeyMaterials,
} from './secretCrypto';
import { breezeRole } from '../config/env';
import { hasDbAccessContext } from '../db';
import { createInstrumentedQueue } from './bullmqQueue';
import { probeAgentPresence, readAgentPresence } from './agentPresence';
import { captureException } from './sentry';
import { INSTANCE_ID } from './instanceIdentity';
import { instanceOwnerKey, provenPeerInstances, readInstanceLiveness } from './instanceRegistry';
import type { AgentCommand, AgentWsDisconnectResult, LocalCommandWrite, LocalWriteOptions } from '../routes/agentWs';
import { openRelayPermit, relayPermitKey, RELAY_PERMIT_TTL_MS, TAKE_RELAY_PERMIT_LUA, withdrawRelayPermit, type RelayPermit } from './agentCommandRelayPermit';
import { recordAgentRelayOutcome, type AgentRelayOutcome } from './agentRelayMetrics';
import {
  databaseTimeUpperBound,
  RELAY_SEND_ONCE_JOB_NAME,
  type DatabaseClockReading,
  type OneShotBinding,
  type OneShotDeliveryOutcome,
  type OneShotWriteOutcome,
  type RelayOnceJobData,
} from './agentCommandOneShot';
import { readOneShotDatabaseClock, verifyOneShotLease } from './agentCommandOneShotGuard';
import type { AgentEvictCloseCode, RelayEvictJobData } from './agentCommandRelayEvict';
import { NOT_RECORDED } from './commandDeliveryOrder';
import { earlierFollowUps, ownFollowUpTurn } from './commandResultFollowUp';

interface SocketLocal {
  isAgentConnected: (agentId: string) => boolean;
  writeCommandToLocalSocket: (agentId: string, command: AgentCommand, opts?: LocalWriteOptions) => LocalCommandWrite | Promise<LocalCommandWrite>;
  sendCommandToAgentOnce: (binding: OneShotBinding, command: AgentCommand, clock: DatabaseClockReading) => OneShotWriteOutcome;
  disconnectAgent: (agentId: string, code?: number, reason?: string) => AgentWsDisconnectResult;
}

// Socket-local dispatch, loaded LAZILY (#4141). The static value-import of
// routes/agentWs.ts was the single edge pinning every facade caller
// (monitor/snmp/backup/discovery/networkBaseline workers) to socket-owner
// placement in the worker registry's mechanical closure classification —
// runtime was already safe (both call sites sit behind breezeRole() !==
// 'worker' guards, so a worker-role process never touches the socket map).
// The dynamic import is module-cached by Node after the first call; the
// extra await on the local-first hot path is a cache hit thereafter.
async function socketLocal(): Promise<SocketLocal> {
  return import('../routes/agentWs');
}

/**
 * Close this process's own sockets for the given agents (#4142, relay-evict
 * local-first step). Unfenced: the local map holds at most one socket per
 * agent and is authoritative on this process. `null` on the worker role, which
 * holds no sockets and must never load the socket map.
 */
export async function closeLocalAgentSockets(
  requests: ReadonlyArray<{ agentId: string; code: AgentEvictCloseCode; reason: string }>,
): Promise<Map<string, AgentWsDisconnectResult> | null> {
  if (breezeRole() !== 'worker') {
    const local = await socketLocal();
    return new Map(requests.map((r) => [r.agentId, local.disconnectAgent(r.agentId, r.code, r.reason)]));
  }
  return null;
}

/**
 * The single shared queue every API consumer drained before #4134. Builds
 * from before then still use it while a deploy replaces them. Once none run,
 * nothing enqueues on it, and the shard sweep removes what they left once no
 * consumer is connected to it (see agentCommandRelayShard.ts).
 */
export const LEGACY_AGENT_COMMAND_RELAY_QUEUE = 'agent-command-relay';
const SHARD_QUEUE_PREFIX = `${LEGACY_AGENT_COMMAND_RELAY_QUEUE}-`;
// INSTANCE_ID is a UUID. The bound keeps the name a plain token: BullMQ
// rejects ':' in a queue name, and the shard sweep matches these names with a
// Redis glob, so no glob metacharacter may appear in one either.
const INSTANCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Nobody reads the relay queues' BullMQ event streams (acks travel on their
 * own keys, never QueueEvents). BullMQ's 10,000-entry default per queue is
 * what filled a `noeviction` Redis in a past `maxmemory` incident, so the
 * producer handle caps it. The cap is stored in the queue's meta hash when a
 * handle is built; a queue whose meta is first written by a job add (after an
 * obliterate, say) gets BullMQ's default until the sweep removes it.
 */
export const RELAY_QUEUE_EVENTS_MAX_LEN = 1_000;

/**
 * Shard owner key: held by the one consumer of `agent-command-relay-<id>`.
 * It is the second-consumer guard (agentCommandRelayShard.ts) and the
 * producer's test that a shard has a consumer at all.
 */
export function relayShardOwnerKey(instanceId: string): string {
  // The live-instance registry's entry for the instance (#13656 W2a).
  return instanceOwnerKey(instanceId);
}

const REDIS_FAILURE_LOG_INTERVAL_MS = 60_000;
const redisFailureLog = new Map<string, { at: number; suppressed: number }>();

/**
 * Warn about a relay Redis call that failed and was answered by a fallback.
 * At most one line per operation per minute, with a count of what was
 * suppressed, so a refresh loop during an outage stays readable.
 */
export function logRelayRedisFailure(operation: string, err: unknown): void {
  warnRateLimited(operation, `${operation} failed`, err);
}

/**
 * Warn about a dispatch that ended without a confirmed answer (#4142): a relay
 * refused inside a held DB context, a transport deadline, an enqueue whose
 * outcome is unknown. Same per-minute limit as {@link logRelayRedisFailure}.
 * The caller only sees the outcome status, so this line is the evidence.
 */
export function logRelayDispatchIssue(issue: string, detail: unknown): void {
  warnRateLimited(`dispatch: ${issue}`, issue, detail);
}

function warnRateLimited(key: string, headline: string, detail: unknown): void {
  const now = Date.now();
  const entry = redisFailureLog.get(key);
  if (entry && now - entry.at < REDIS_FAILURE_LOG_INTERVAL_MS) {
    entry.suppressed += 1;
    return;
  }
  const suppressed = entry?.suppressed ?? 0;
  redisFailureLog.set(key, { at: now, suppressed: 0 });
  console.warn(
    `[agentCommandRelay] ${headline}${suppressed > 0 ? ` (${suppressed} more since the last report)` : ''}:`,
    detail instanceof Error ? detail.message : detail,
  );
}

/** TEST ONLY: forget the failure-log rate limit. */
export function __resetRelayRedisFailureLogForTests(): void {
  redisFailureLog.clear();
}

/**
 * Whether a consumer owns the shard `instanceId`. A failed read counts as
 * live: the producer then enqueues as it would have before the check, and a
 * sweep never removes a shard on doubt.
 */
export async function isRelayShardLive(instanceId: string): Promise<boolean> {
  try {
    return (await readRelayShardOwnerKey(instanceId)) ?? true;
  } catch (err) {
    logRelayRedisFailure('relay shard liveness read', err);
    return true;
  }
}

/**
 * The shard liveness read itself: whether the owner key of `instanceId`
 * exists. `null` without Redis; rejects when the read fails. Shared by
 * {@link isRelayShardLive} (which counts both as live) and the one-shot
 * producer (which counts both as "not sent": nothing has left the process).
 */
async function readRelayShardOwnerKey(instanceId: string): Promise<boolean | null> {
  return readInstanceLiveness(instanceId);
}

/** The relay queue consumed only by the instance `instanceId`. */
export function agentCommandRelayQueueName(instanceId: string): string {
  if (!INSTANCE_ID_PATTERN.test(instanceId)) {
    throw new Error(`[agentCommandRelay] instance id ${JSON.stringify(instanceId)} cannot name a relay shard queue`);
  }
  return `${SHARD_QUEUE_PREFIX}${instanceId}`;
}

export type RelayQueueOwner =
  | { kind: 'shard'; instanceId: string }
  | { kind: 'legacy' };

/**
 * Who a relay queue name belongs to: one instance's shard, or the legacy
 * shared queue. `null` for any name that is not a relay queue.
 */
export function relayQueueOwner(name: string): RelayQueueOwner | null {
  if (name === LEGACY_AGENT_COMMAND_RELAY_QUEUE) return { kind: 'legacy' };
  if (!name.startsWith(SHARD_QUEUE_PREFIX)) return null;
  const instanceId = name.slice(SHARD_QUEUE_PREFIX.length);
  return INSTANCE_ID_PATTERN.test(instanceId) ? { kind: 'shard', instanceId } : null;
}

export const RELAY_DELIVERY_DEADLINE_MS = 5_000;
/** BullMQ job name of a command send on a relay shard; see agentCommandRelayEvict.ts for `relay-evict`. */
export const RELAY_SEND_JOB_NAME = 'relay-send';
/**
 * One absolute budget for the whole relay path (presence read, shard check,
 * enqueue, ack wait) (#4142). Longer than the job's own 5 s `expiresAt`, so an
 * ack for a job the consumer ran in time still lands inside it. The BullMQ
 * connection retries forever (`maxRetriesPerRequest: null`), so without this
 * bound a Redis outage could hang `queue.add`, and every caller with it.
 */
export const RELAY_TRANSPORT_DEADLINE_MS = 7_000;
/**
 * The end of that budget, kept for withdrawing a relay nobody answered (#15336).
 * Withdrawing is safe at any time. This late, a healthy owner has had the 5 s in
 * which it may write, less only what a slow lease read took from the budget.
 */
export const RELAY_WITHDRAW_BUDGET_MS = 500;
const ACK_POLL_INTERVAL_MS = 100;
const ACK_TTL_MS = 30_000;
const CLAIM_TTL_MS = 60_000;
const SENT_MARKER_TTL_MS = 600_000; // outlives any BullMQ stalled-job redelivery window

// AAD-bound ciphertext (secretCrypto v3) prefix. encryptSecret silently drops
// to the un-bound v1 fallback and IGNORES aad entirely when no
// APP_ENCRYPTION_KEY_ID is configured (see scriptSecretEnvelope.ts's identical
// guard) — that degradation is unacceptable here, where AAD binding IS the
// tamper defense the design authority requires.
const AAD_BOUND_PREFIX = 'enc:v3:';

/**
 * What a dispatch did. `infrastructure_error` means nothing was sent: the
 * failure happened before the enqueue (producer) or before the socket write
 * (relay consumer). A failure after the enqueue was issued, with no consumer
 * answer, is `indeterminate` (#4142), unless the relay could be withdrawn: then
 * nothing was sent and nothing will be, `expired` (#15336).
 */
export type DispatchOutcome =
  | { status: 'sent'; via: 'local' | 'relay' }
  | { status: 'offline' }
  | { status: 'expired' }
  | { status: 'owner_mismatch' }
  | { status: 'indeterminate' }
  /** `reason`: `not_recorded` when only the delivery record was missing (`NOT_RECORDED`). An older relay consumer leaves it out. */
  | { status: 'infrastructure_error'; message: string; reason?: 'not_recorded' };

/**
 * How a caller holding a delivery claim must treat a {@link DispatchOutcome}
 * (#4142):
 *   - `delivered`: the frame reached the socket. Keep the claim.
 *   - `uncertain`: it may have reached the agent. Keep the claim, never retry,
 *     never report the agent unreachable; the result or the reaper settles it.
 *   - `not_delivered`: nothing was sent. Release the claim for the heartbeat.
 */
export type DispatchDisposition = 'delivered' | 'uncertain' | 'not_delivered';

export function dispatchDisposition(outcome: DispatchOutcome): DispatchDisposition {
  switch (outcome.status) {
    case 'sent':
      return 'delivered';
    case 'indeterminate':
      return 'uncertain';
    case 'offline':
    case 'expired':
    case 'owner_mismatch':
    case 'infrastructure_error':
      return 'not_delivered';
    default:
      // Compile-time exhaustiveness; at runtime an ack status this build does
      // not know (a newer consumer's) may have been sent, so keep the claim.
      outcome satisfies never;
      return 'uncertain';
  }
}

const KNOWN_OUTCOME_STATUSES: ReadonlySet<string> = new Set<DispatchOutcome['status']>([
  'sent', 'offline', 'expired', 'owner_mismatch', 'indeterminate', 'infrastructure_error',
]);

/**
 * What a `relay-send` consumer acks (#13656 W2b): a {@link DispatchOutcome},
 * plus
 *   - `send_failed`: the socket write threw. The frame may have been partly
 *     written; the consumer kept its send claim. A producer answers its
 *     caller `indeterminate` and never relays the command again.
 *   - `beforeClaim: true` on `offline`: no socket here, answered before the
 *     send claim was taken. With `owner_mismatch` (always before the claim),
 *     the only answers after which the producer may relay the same command to
 *     the agent's new owner. An `offline` without it (a consumer that found
 *     the socket gone after taking the claim, or a build from before this
 *     marker, which also acked a throwing write `offline`) is final.
 * A producer of an earlier build reads `send_failed` as a status it does not
 * know (`indeterminate`) and ignores `beforeClaim`.
 */
export type RelaySendAck =
  | Exclude<DispatchOutcome, { status: 'offline' }>
  | { status: 'offline'; beforeClaim?: true }
  | { status: 'send_failed' };

const KNOWN_SEND_ACK_STATUSES: ReadonlySet<string> = new Set<string>([...KNOWN_OUTCOME_STATUSES, 'send_failed']);

/**
 * The answer a caller gets for an ack: `send_failed` is `indeterminate`, and the before-claim marker is dropped.
 *
 * Mixed versions: a consumer of a build from before #13656 W2b also acks
 * `offline`, unmarked, for a write that threw, so from one of those it can
 * stand for a partly written frame. It is answered as that build's producer
 * answered it: not delivered, so the caller may release its claim for the
 * heartbeat (never relayed again here). No shipped topology runs such a
 * consumer beside this producer: several API processes ship only after W2b.
 */
function outcomeOfAck(ack: RelaySendAck): DispatchOutcome {
  if (ack.status === 'send_failed') return { status: 'indeterminate' };
  if (ack.status === 'offline') return { status: 'offline' };
  return ack;
}

/** The message of the outcome a relay refused inside a held DB context. */
export const HELD_DB_CONTEXT_REFUSAL = 'relay refused inside a held DB context (#1105): nothing was enqueued';

export interface RelayEnvelopeBinding {
  agentId: string;
  commandId: string;
  targetInstanceId: string;
  expiresAt: number;
}

export interface RelayJobData {
  relayId: string;
  agentId: string;
  commandId: string;
  targetInstanceId: string;
  connectionToken: string;
  expiresAt: number;
  sealedCommand: string;
  /** {@link DispatchOptions.recordUnder} in epoch ms. */
  recordUnderMs?: number;
  /** The relay has a permit, on this run of the Redis server: without taking it nothing may be written (#15336). */
  permitRunId?: string;
}

// The BullMQ payload persists in Redis (and its AOF/snapshots, failed-job
// tooling) — SNMP/discovery/backup commands carry DECRYPTED credentials, so
// the whole command is sealed and the AAD binds the routing metadata: any
// tamper of agentId/commandId/target/expiry makes decryption fail closed.
function relayAad(b: RelayEnvelopeBinding): string {
  return `agent_command_relay:${b.agentId}:${b.commandId}:${b.targetInstanceId}:${b.expiresAt}`;
}

export function sealRelayCommand(command: AgentCommand, binding: RelayEnvelopeBinding): string {
  // A live command must never ride the v1 fallback — AAD binding is the
  // entire tamper defense for this envelope.
  if (!getActiveSecretEncryptionKeyId()) {
    throw new Error(
      '[agentCommandRelay] APP_ENCRYPTION_KEY_ID is not configured; AAD-bound (v3) encryption is required to seal a relay command',
    );
  }
  const sealed = encryptSecret(JSON.stringify(command), { aad: relayAad(binding) });
  if (!sealed || !sealed.startsWith(AAD_BOUND_PREFIX)) {
    throw new Error('[agentCommandRelay] encryption did not produce an AAD-bound envelope');
  }
  return sealed;
}

export function openRelayCommand(sealed: string, binding: RelayEnvelopeBinding): AgentCommand {
  if (typeof sealed !== 'string' || !sealed.startsWith(AAD_BOUND_PREFIX)) {
    throw new Error('[agentCommandRelay] sealed command is not AAD-bound ciphertext');
  }
  const plain = decryptSecret(sealed, { aad: relayAad(binding) });
  if (!plain) {
    throw new Error('[agentCommandRelay] sealed command decrypted to empty');
  }
  return JSON.parse(plain) as AgentCommand;
}

const CLAIM_LUA = `
local existing = redis.call('GET', KEYS[1])
if existing == 'sent' then return 2 end
if existing then return 0 end
${TAKE_RELAY_PERMIT_LUA}
redis.call('SET', KEYS[1], 'claimed', 'PX', ARGV[1])
return 1
`;

function claimKey(agentId: string, commandId: string): string {
  return `agent-relay-claim:${agentId}:${commandId}`;
}

/**
 * Take the send claim, and with it the relay's permit when the job has one.
 * `no-permit`: it cannot be taken, because the producer gave the relay up, an
 * earlier run of the job took it, or Redis has lost it. Nothing was claimed, and
 * nothing may be written.
 */
export async function claimRelaySend(
  agentId: string, commandId: string, permit?: RelayPermit,
): Promise<'claimed' | 'already-sent' | 'in-flight' | 'no-permit'> {
  const redis = getRedis();
  if (!redis) throw new Error('[AgentRelay] Redis unavailable — cannot take send claim');
  const key = claimKey(agentId, commandId);
  const res = permit
    ? await redis.eval(
      CLAIM_LUA, 2, key, relayPermitKey(permit.relayId), String(CLAIM_TTL_MS), permit.serverRunId, String(RELAY_PERMIT_TTL_MS),
    )
    : await redis.eval(CLAIM_LUA, 1, key, String(CLAIM_TTL_MS));
  if (res === 2) return 'already-sent';
  if (res === 3) return 'no-permit';
  if (res === 1) return 'claimed';
  return 'in-flight';
}

/**
 * The send claim of a `relay-send-once` job (#12956 W03b, B20). Same key
 * family and script as {@link claimRelaySend} (`agent-relay-claim:<agent>:<command>`),
 * so a `relay-send` and a `relay-send-once` of one command id can never both
 * write. Its `claimed` state lives as long as a `sent` marker, outliving the
 * job's deadline and any stalled-job redelivery window: the one-shot consumer
 * never releases it, so a second processing of the same job always finds it.
 */
export async function claimRelaySendOnce(
  agentId: string, commandId: string,
): Promise<'claimed' | 'already-sent' | 'in-flight'> {
  const redis = getRedis();
  if (!redis) throw new Error('[AgentRelay] Redis unavailable — cannot take one-shot send claim');
  const res = await redis.eval(CLAIM_LUA, 1, claimKey(agentId, commandId), String(SENT_MARKER_TTL_MS));
  if (res === 2) return 'already-sent';
  if (res === 1) return 'claimed';
  return 'in-flight';
}

/**
 * Whether an earlier run of this relay's job got as far as its write (#15350).
 * Asked before an answer that says nothing was sent, by a run that has not taken
 * the claim itself. `sent`: the command was written. `unknown`: it may have been,
 * because a send claim is held or the permit is taken. `no`: neither is there.
 */
export async function earlierRelaySend(
  agentId: string, commandId: string, relayId: string,
): Promise<'sent' | 'unknown' | 'no'> {
  const redis = getRedis();
  if (!redis) return 'unknown';
  // Two reads, not one of two keys: those can live on different nodes of a cluster.
  const [claim, permit] = await Promise.all([redis.get(claimKey(agentId, commandId)), redis.get(relayPermitKey(relayId))]);
  if (claim === 'sent') return 'sent';
  return claim || permit === 'taken' ? 'unknown' : 'no';
}

export async function markRelaySendComplete(agentId: string, commandId: string): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  await redis.set(claimKey(agentId, commandId), 'sent', 'PX', SENT_MARKER_TTL_MS);
}

// Compare-and-delete: a `sent` marker must survive, so a stalled-job
// redelivery still answers already-sent instead of sending twice.
const RELEASE_CLAIM_LUA = `
if redis.call('GET', KEYS[1]) == 'claimed' then return redis.call('DEL', KEYS[1]) end
return 0
`;

/**
 * Give back a send claim taken for a send that did not happen (the job
 * expired before the send, or the local send returned false), so a later relay
 * of the same command can claim it instead of answering `indeterminate` until
 * the claim's TTL lapses (#4142). Never throws: a failed release only leaves
 * the claim to expire on its own.
 */
export async function releaseRelaySendClaim(agentId: string, commandId: string): Promise<void> {
  try {
    const redis = getRedis();
    if (!redis) return;
    await redis.eval(RELEASE_CLAIM_LUA, 1, claimKey(agentId, commandId));
  } catch (err) {
    logRelayRedisFailure('relay send claim release', err);
  }
}

// Sealed acks live under a versioned key. The previous release wrote and read
// a plain JSON ack under the unversioned key, so a sealed body there would read
// as no ack to a producer of that release (and a plain body as no ack to this
// one) while both run during a rolling deploy.
function ackKey(relayId: string): string {
  return `agent-relay-ack:v1:${relayId}`;
}

/**
 * The previous release's ack key. For one release the consumer also writes a
 * plain ack here so a producer of that release still reads its answer; this
 * build never reads it. Drop the write in the release after.
 */
function legacyAckKey(relayId: string): string {
  return `agent-relay-ack:${relayId}`;
}

/*
 * Relay acks are sealed by the server that writes them. The producer decides
 * from an ack whether a command reached the agent (and so whether to keep or
 * release its send claim), so it reads only an ack that carries a keyed MAC
 * over this relay id and the exact body. Anything else (a plain JSON body, a
 * body sealed for another relay id, an altered one) reads as no ack, which the
 * callers already treat as an unknown outcome.
 *
 * Format: `v1.<base64url HMAC-SHA256>.<json>`. The key is the server secret
 * helper's derived key for its own domain: the same key names, keyring and
 * production rule as every other sealed value, and independent of them. Acks
 * are sealed with the active key and opened with any retained key, so a key
 * change does not strand an ack written just before it.
 */
const ACK_SEAL_VERSION = 'v1';
const ACK_SEAL_KEY_DOMAIN = 'agent-relay-ack:v1';

function ackMac(key: Buffer, relayId: string, json: string): Buffer {
  return createHmac('sha256', key).update(`${ackKey(relayId)}\n${json}`).digest();
}

/** The stored form of an ack body for `relayId`. Exported for tests that stand in for a relay consumer. */
export function sealRelayAck(relayId: string, payload: unknown): string {
  const json = JSON.stringify(payload);
  const { key } = getSecretDerivedKeyMaterials(ACK_SEAL_KEY_DOMAIN).active;
  return `${ACK_SEAL_VERSION}.${ackMac(key, relayId, json).toString('base64url')}.${json}`;
}

/**
 * The ack body sealed in `raw` for `relayId`, or `undefined` when `raw` is not
 * an ack this server sealed for that relay id. Never throws on bad input.
 */
export function openRelayAck(relayId: string, raw: string): unknown {
  const first = raw.indexOf('.');
  const second = first < 0 ? -1 : raw.indexOf('.', first + 1);
  if (second < 0 || raw.slice(0, first) !== ACK_SEAL_VERSION) return undefined;
  const given = Buffer.from(raw.slice(first + 1, second), 'base64url');
  const json = raw.slice(second + 1);
  const opens = getSecretDerivedKeyMaterials(ACK_SEAL_KEY_DOMAIN).retained.some(({ key }) => {
    const expected = ackMac(key, relayId, json);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!opens) return undefined;
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return undefined;
  }
}

export async function writeRelayAck(relayId: string, outcome: DispatchOutcome): Promise<void> {
  await writeRelayAckPayload(relayId, outcome);
}

/**
 * Write any ack body (a send's outcome, or an eviction's per-entry map) under
 * `relayId`, sealed. The plain copy under the previous release's key is best
 * effort: only a producer of that release reads it, and failing to write it
 * leaves that producer exactly where it was without it (an unknown outcome).
 *
 * The first answer stands (`NX`, #15350): BullMQ runs a job again when the end
 * of its first run got lost, and by then the second run may find the deadline
 * past, which must not replace "sent".
 */
export async function writeRelayAckPayload(relayId: string, payload: unknown): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  await redis.set(ackKey(relayId), sealRelayAck(relayId, payload), 'PX', ACK_TTL_MS, 'NX');
  try {
    await redis.set(legacyAckKey(relayId), JSON.stringify(payload), 'PX', ACK_TTL_MS, 'NX');
  } catch (err) {
    logRelayRedisFailure('relay ack write (previous-release key)', err);
  }
}

/**
 * Poll for the ack under `relayId` until `deadlineMs` passes. Answers the
 * opened ack body, or `undefined` when none arrived in time (or there is no
 * Redis). A body that does not open as an ack sealed for `relayId` counts as
 * no ack: polling continues, and at the deadline the outcome is unknown.
 *
 * Plain GET polling on the shared connection — deliberately NOT BRPOP /
 * QueueEvents / waitUntilFinished (blocking commands on the shared connection
 * stall every enqueue, #3299; QueueEvents has no repo precedent).
 */
export async function pollRelayAck(relayId: string, deadlineMs: number): Promise<unknown> {
  const redis = getRedis();
  if (!redis) return undefined;
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    try {
      const raw = await redis.get(ackKey(relayId));
      if (raw) {
        const opened = openRelayAck(relayId, raw);
        if (opened !== undefined) return opened;
      }
    } catch (err) {
      // Transient read failure: keep polling until the deadline. Logged
      // (rate-limited), or a Redis outage reads as a consumer that never
      // answered.
      logRelayRedisFailure('relay ack read', err);
    }
    if (Date.now() >= deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, ACK_POLL_INTERVAL_MS));
  }
}

export async function awaitRelayAck(relayId: string, deadlineMs: number): Promise<DispatchOutcome> {
  return outcomeOfAck((await awaitRelaySendAck(relayId, deadlineMs)) ?? { status: 'indeterminate' });
}

/**
 * The consumer's ack for a `relay-send` as it was written, or undefined when
 * none arrived in time. An ack whose status this build does not know says
 * nothing it can trust about the send: uncertain, never a not-delivered answer.
 */
async function awaitRelaySendAck(relayId: string, deadlineMs: number): Promise<RelaySendAck | undefined> {
  const parsed = (await pollRelayAck(relayId, deadlineMs)) as RelaySendAck | undefined;
  if (parsed === undefined) return undefined;
  if (!KNOWN_SEND_ACK_STATUSES.has(parsed?.status)) return { status: 'indeterminate' };
  if (parsed.status === 'offline') return parsed.beforeClaim === true ? { status: 'offline', beforeClaim: true } : { status: 'offline' };
  return parsed;
}

// Producer handles, one per target instance. They share the BullMQ connection,
// so a handle is cheap. Instance ids change on every API restart, so the map
// is bounded: the least recently used handle (a long-gone instance, in
// practice) is closed. A handle in use is the most recently used, so only more
// than 32 instances in use at once could close one under an in-flight add,
// which would then answer `indeterminate`: the add had been issued, and a
// rejected add cannot prove nothing was stored (#4142).
const MAX_CACHED_RELAY_QUEUES = 32;

/** Every job a relay shard carries: a command send, a fenced eviction (#4142), or a one-shot send (#12956). */
export type RelayQueueJobData = RelayJobData | RelayEvictJobData | RelayOnceJobData;

const relayQueues = new Map<string, Queue<RelayQueueJobData>>();

/** Producer handle for the shard queue consumed by `instanceId`. */
export function getAgentCommandRelayQueue(instanceId: string): Queue<RelayQueueJobData> {
  const name = agentCommandRelayQueueName(instanceId);
  const cached = relayQueues.get(name);
  if (cached) {
    // Re-insert so the map's iteration order stays least-recently-used first.
    relayQueues.delete(name);
    relayQueues.set(name, cached);
    return cached;
  }
  const queue = createInstrumentedQueue<RelayQueueJobData>(name, {
    streams: { events: { maxLen: RELAY_QUEUE_EVENTS_MAX_LEN } },
  });
  relayQueues.set(name, queue);
  if (relayQueues.size > MAX_CACHED_RELAY_QUEUES) {
    const [oldestName, oldest] = relayQueues.entries().next().value as [string, Queue<RelayQueueJobData>];
    relayQueues.delete(oldestName);
    void oldest.close().catch((err: unknown) => {
      console.warn(`[agentCommandRelay] closing evicted relay queue handle ${oldestName} failed:`, err);
    });
  }
  return queue;
}

export async function shutdownAgentCommandRelayQueue(): Promise<void> {
  const queues = [...relayQueues.values()];
  relayQueues.clear();
  await Promise.all(queues.map((queue) => queue.close()));
}

export async function isAgentConnectedAnywhere(agentId: string): Promise<boolean> {
  if (breezeRole() !== 'worker' && (await socketLocal()).isAgentConnected(agentId)) return true;
  return (await readAgentPresence(agentId)) !== null;
}

export type AgentReachability = 'connected' | 'absent' | 'unknown';

/**
 * Whether an agent is reachable from this process (#4142). `connected`: a
 * local socket, or a live presence lease naming another instance. `absent`:
 * the lease read answered and there is none. `unknown`: Redis could not
 * answer. Unlike {@link isAgentConnectedAnywhere}, a failed read is never
 * collapsed into absence, so a caller that fast-fails "unreachable" does so
 * only on `absent`.
 */
export async function agentReachability(agentId: string): Promise<AgentReachability> {
  if (breezeRole() !== 'worker' && (await socketLocal()).isAgentConnected(agentId)) return 'connected';
  const probe = await probeAgentPresence(agentId);
  if ('unavailable' in probe) return 'unknown';
  return probe.present ? 'connected' : 'absent';
}

export const TRANSPORT_DEADLINE = Symbol('relay transport deadline');

/** `work`, or {@link TRANSPORT_DEADLINE} if it has not settled by `deadlineAt`. */
export async function beforeTransportDeadline<T>(
  work: Promise<T>,
  deadlineAt: number,
): Promise<T | typeof TRANSPORT_DEADLINE> {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) {
    work.catch(() => {}); // a late rejection must not surface as unhandled
    return TRANSPORT_DEADLINE;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TRANSPORT_DEADLINE>((resolve) => {
    timer = setTimeout(() => resolve(TRANSPORT_DEADLINE), remaining);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export type DispatchOptions = {
  priority?: 'probe' | 'normal';
  forceRelay?: boolean;
  /**
   * For a command that has a `device_commands` row: its claim's `recordUnder`
   * (`PushClaimOutcome`). With it the delivery is recorded under that claim
   * before anything is written (#14621). A caller that leaves it out only keeps
   * the command from ever being sent a second time.
   */
  recordUnder?: Date;
  /**
   * Write on this one connection, held by this process, or not at all: never on
   * another socket and never relayed (a reconcile re-send, #14621). `confirm` is
   * asked once the delivery is recorded, with nothing but the write after it.
   */
  only?: { connectionToken: string; confirm: () => Promise<boolean> };
};

/**
 * Cross-process-safe agent command dispatch (wave 3.5b, #4084).
 *
 * Local-first: on a process that may own sockets, a locally-connected agent
 * gets today's direct send — zero Redis, zero behavior change. Otherwise the
 * presence lease admits (or refuses) a relay enqueue, and the api-role
 * consumer performs the actual socket write. `sent` means the frame reached
 * ws.send() successfully — it says nothing about execution; results flow
 * through device_commands exactly as before.
 *
 * Never rejects (#4142): a throw before the enqueue was issued answers
 * `infrastructure_error` (nothing was sent), a throw after it `indeterminate`.
 * A relay that nobody answers is withdrawn (agentCommandRelayPermit.ts, #15336):
 * `expired` if its owner had not started, else `indeterminate`.
 * The relay path runs inside one absolute {@link RELAY_TRANSPORT_DEADLINE_MS}
 * budget and refuses to run inside a held DB context. Map the outcome with
 * {@link dispatchDisposition}.
 *
 * A send goes out after any follow-up command this process still owes the
 * agent because of its result (#14401). That wait ends with the delivery, after
 * 7 s at most, and is not part of the relay's budget. With none open, which is
 * nearly always, it is one map lookup. A follow-up whose own turn has run out is
 * not written or relayed any more: it answers `expired`, so its claim is released.
 */
export async function dispatchCommandToAgent(
  agentId: string,
  command: AgentCommand,
  opts: DispatchOptions = {},
): Promise<DispatchOutcome> {
  const progress = { enqueueIssued: false };
  try {
    const followUps = earlierFollowUps(agentId);
    if (followUps) await followUps;
    return await dispatchUnguarded(agentId, command, opts, progress);
  } catch (err) {
    // Not a transport answer: something threw that the steps below do not
    // expect. Reported, then answered by whether the enqueue had been issued.
    captureException(err instanceof Error ? err : new Error(String(err)));
    logRelayDispatchIssue('dispatch threw unexpectedly', err);
    if (progress.enqueueIssued) return { status: 'indeterminate' };
    return { status: 'infrastructure_error', message: `dispatch failed before enqueue: ${errorMessage(err)}` };
  }
}

/** The answer of a follow-up delivery whose turn ran out: later sends may be out, so nothing is written (#14401). */
function followUpExpired(command: AgentCommand): DispatchOutcome {
  logRelayDispatchIssue('a follow-up was not sent within its turn; it waits for the agent\'s heartbeat', `command type ${command.type}`);
  return { status: 'expired' };
}

async function dispatchUnguarded(
  agentId: string,
  command: AgentCommand,
  opts: DispatchOptions,
  progress: { enqueueIssued: boolean },
): Promise<DispatchOutcome> {
  if (opts.only) return writeOnOneConnection(agentId, command, opts);
  if (!opts.forceRelay && breezeRole() !== 'worker') {
    const local = await socketLocal();
    if (local.isAgentConnected(agentId)) {
      const turn = ownFollowUpTurn();
      if (turn?.expired) return followUpExpired(command);
      switch (await local.writeCommandToLocalSocket(agentId, command, { recordUnder: opts.recordUnder, stillWanted: () => !turn?.expired })) {
        case 'written':
          return { status: 'sent', via: 'local' };
        case 'superseded':
          // The socket here closed itself for a newer connection on another
          // process (#13656 W2a): the lease names that one, so relay to it.
          // With no such process proven, `offline`, as the direct send answered.
          if (provenPeerInstances().length === 0) return { status: 'offline' };
          break;
        case 'write_failed':
          // The write threw: the frame may be partly or wholly on the wire.
          // `indeterminate` keeps the caller's claim so it is not written
          // again, as the relay consumer's `send_failed` does (#14621 W2).
          recordAgentRelayOutcome('local_write_failed');
          return { status: 'indeterminate' };
        case 'not_recorded':
          // Without its delivery record nothing was written (#14621): the
          // caller gives its claim back and the heartbeat tries again.
          return NOT_RECORDED;
        case 'withdrawn':
          return followUpExpired(command);
        default:
          // Not open or refused: nothing was written.
          return { status: 'offline' };
      }
    }
  }

  // The relay waits on Redis for up to the transport deadline. Inside a held
  // DB context that wait would pin a pooled connection idle-in-transaction
  // (#1105), so the relay refuses: nothing is enqueued, nothing waits, and the
  // caller releases its claim for the heartbeat. Work that must reach another
  // instance runs after the context: runAfterDbContextCommit, or
  // runOutsideDbContext for a send that deliberately does not wait on commit.
  if (hasDbAccessContext()) {
    logRelayDispatchIssue(
      'relay refused inside a held DB context; the command waits for the agent\'s heartbeat',
      `command type ${command.type}`,
    );
    return { status: 'infrastructure_error', message: HELD_DB_CONTEXT_REFUSAL };
  }

  const deadlineAt = Date.now() + RELAY_TRANSPORT_DEADLINE_MS;
  const lease = await beforeTransportDeadline(readAgentPresence(agentId), deadlineAt);
  if (lease === TRANSPORT_DEADLINE) {
    const message = 'relay transport deadline passed before enqueue (presence read)';
    logRelayDispatchIssue(message, `command type ${command.type}`);
    return { status: 'infrastructure_error', message };
  }
  if (!lease) return { status: 'offline' };

  // One delivery deadline for every relay of this command: a retry keeps it
  // (spec §6 W2 "Retry semantics"), so the consumer's expiry check means the
  // same instant whichever owner runs it.
  // A follow-up's own turn ends it earlier: the consumer may not write after that either (#14401).
  const expiresAt = Math.min(Date.now() + RELAY_DELIVERY_DEADLINE_MS, ownFollowUpTurn()?.endsAt ?? Infinity);
  let target: RelayTarget = lease;
  for (let attempt = 0; ; attempt += 1) {
    const result = await relayToOwner(agentId, command, opts, target, expiresAt, deadlineAt, progress);
    recordAgentRelayOutcome(result.label);
    if (!result.beforeSend) return result.outcome;

    // Nothing was sent and the owner took no claim: the lease named an
    // instance that no longer holds the agent's socket. Retry on the owner
    // the lease names now, a bounded number of times, inside the deadline.
    // Only another API process can hold the socket instead: with none proven
    // the first answer stands, as on main, and the lease is not read again. A
    // worker-role process runs no registry check, so it never retries.
    if (attempt >= RELAY_PRESEND_RETRY_LIMIT || provenPeerInstances().length === 0) return result.outcome;
    const delayMs = relayRetryDelayMs(attempt);
    if (Date.now() + delayMs >= Math.min(expiresAt, deadlineAt)) return result.outcome;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    const next = await beforeTransportDeadline(readAgentPresence(agentId), deadlineAt);
    // No lease (or no answer): the agent is not connected anywhere that can
    // be named, so the answer stands and the caller releases its claim for
    // the heartbeat, as before the retry existed.
    if (next === TRANSPORT_DEADLINE || !next) return result.outcome;
    // The same owner and connection would give the same answer.
    if (next.instanceId === target.instanceId && next.connectionToken === target.connectionToken) return result.outcome;
    // The re-read is a Redis round trip: the delivery deadline may have passed in it.
    if (Date.now() >= expiresAt) return result.outcome;
    target = next;
  }
}

async function writeOnOneConnection(agentId: string, command: AgentCommand, opts: DispatchOptions): Promise<DispatchOutcome> {
  const written = breezeRole() !== 'worker'
    ? await (await socketLocal()).writeCommandToLocalSocket(agentId, command, { recordUnder: opts.recordUnder, only: opts.only })
    : 'not_connected';
  switch (written) {
    case 'written': return { status: 'sent', via: 'local' };
    case 'write_failed': return { status: 'indeterminate' };
    case 'withdrawn': return { status: 'expired' };
    case 'not_recorded': return NOT_RECORDED;
    default: return { status: 'offline' };
  }
}

/**
 * Relays of one command after the first, each only after a before-claim answer
 * (`owner_mismatch`, or `offline` marked `beforeClaim`) from the owner the
 * previous relay went to (#13656 W2b).
 */
export const RELAY_PRESEND_RETRY_LIMIT = 2;
const RELAY_RETRY_BASE_MS = 20;
const RELAY_RETRY_JITTER_MS = 30;

/** Wait before retry `attempt + 1`: exponential from 20 ms, plus up to 30 ms of jitter, so movers of one agent do not retry in step. */
export function relayRetryDelayMs(attempt: number, random: () => number = Math.random): number {
  return RELAY_RETRY_BASE_MS * 2 ** attempt + Math.floor(random() * RELAY_RETRY_JITTER_MS);
}

interface RelayTarget {
  instanceId: string;
  connectionToken: string;
}

interface RelayAttempt {
  outcome: DispatchOutcome;
  /** The relay series label (`send_failed` is answered `indeterminate`). */
  label: AgentRelayOutcome;
  /** The owner answered before taking the send claim: nothing was written. */
  beforeSend: boolean;
}

/** One relay of `command` to the owner `target` names: shard check, permit, seal, enqueue, ack or withdrawal. */
async function relayToOwner(
  agentId: string,
  command: AgentCommand,
  opts: DispatchOptions,
  target: RelayTarget,
  expiresAt: number,
  deadlineAt: number,
  progress: { enqueueIssued: boolean },
): Promise<RelayAttempt> {
  const answer = (outcome: DispatchOutcome): RelayAttempt => ({ outcome, label: outcome.status, beforeSend: false });

  try {
    agentCommandRelayQueueName(target.instanceId);
  } catch (err) {
    return answer({
      status: 'infrastructure_error',
      message: `relay enqueue failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  // A lease can outlive its instance by up to its TTL: a crash, or a shutdown
  // whose lease clears did not land. No consumer reads that instance's shard,
  // so answer now rather than park a job nobody takes and time out. The shared
  // queue answered the same case at once, through another instance's consumer.
  const shardLive = await beforeTransportDeadline(isRelayShardLive(target.instanceId), deadlineAt);
  if (shardLive === TRANSPORT_DEADLINE) {
    const message = 'relay transport deadline passed before enqueue (shard check)';
    logRelayDispatchIssue(message, `command type ${command.type}`);
    return answer({ status: 'infrastructure_error', message });
  }
  if (!shardLive) return answer({ status: 'offline' });

  const relayId = randomUUID();
  const permit = await beforeTransportDeadline(
    openRelayPermit(relayId, target.instanceId).catch((err: unknown) => {
      logRelayRedisFailure('relay permit open (a relay without one waits for its timeout when its owner dies)', err);
      return null;
    }),
    deadlineAt,
  );
  if (permit === TRANSPORT_DEADLINE) {
    const message = 'relay transport deadline passed before enqueue (permit)';
    logRelayDispatchIssue(message, `command type ${command.type}`);
    return answer({ status: 'infrastructure_error', message });
  }
  // The deadline was set before the lease read, the shard read and the permit,
  // and a retry keeps the first relay's: any of them may have used it up
  // (#14332). Same rule as the consumer, which would refuse the job: expired AT
  // `expiresAt`.
  if (Date.now() >= expiresAt) return answer({ status: 'expired' });

  const binding: RelayEnvelopeBinding = {
    agentId, commandId: command.id, targetInstanceId: target.instanceId, expiresAt,
  };
  let sealedCommand: string;
  try {
    // Sealed for this owner: the AAD binds the target instance.
    sealedCommand = sealRelayCommand(command, binding);
  } catch (err) {
    return answer({
      status: 'infrastructure_error',
      message: `relay envelope seal failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  const data: RelayJobData = {
    relayId, agentId, commandId: command.id,
    targetInstanceId: target.instanceId, connectionToken: target.connectionToken,
    expiresAt, sealedCommand,
    ...(opts.recordUnder ? { recordUnderMs: opts.recordUnder.getTime() } : {}),
    ...(permit ? { permitRunId: permit.serverRunId } : {}),
  };
  if (ownFollowUpTurn()?.expired) return answer(followUpExpired(command));
  let added: Promise<unknown>;
  try {
    // The lease names the socket owner: its own shard is the only queue a
    // consumer that can deliver this command reads.
    added = getAgentCommandRelayQueue(target.instanceId).add(RELAY_SEND_JOB_NAME, data, {
      jobId: `relay-${relayId}`,
      attempts: 1, // at-most-once: claims (not BullMQ retries) guard the send
      priority: opts.priority === 'probe' ? 1 : 10,
      removeOnComplete: true,
      removeOnFail: 100,
    });
  } catch (err) {
    // A synchronous throw: the add was never issued, so nothing was sent.
    return answer({ status: 'infrastructure_error', message: `relay enqueue failed: ${errorMessage(err)}` });
  }
  progress.enqueueIssued = true;

  // From here the job may exist even when the add reports failure (Redis can
  // store it before the reply is lost), so every failure is `indeterminate`,
  // unless the relay's permit can still be withdrawn: then the owner has not
  // written the command and can not write it any more (#15336).
  const answerBy = permit ? deadlineAt - RELAY_WITHDRAW_BUDGET_MS : deadlineAt;
  const withdrawn: RelayAttempt = { outcome: { status: 'expired' }, label: 'withdrawn', beforeSend: false };
  const withdraw = async (why: string): Promise<boolean> => {
    if (!permit) return false;
    const done = await beforeTransportDeadline(
      withdrawRelayPermit(permit, claimKey(agentId, command.id)).catch((err: unknown) => {
        logRelayRedisFailure('relay permit withdrawal', err);
        return false;
      }),
      deadlineAt,
    );
    if (done === TRANSPORT_DEADLINE) {
      logRelayDispatchIssue('relay withdrawal did not settle within the transport deadline', `command type ${command.type}`);
    }
    if (done !== true) return false;
    logRelayDispatchIssue(`${why}; it was withdrawn and nothing was sent`, `command type ${command.type}, owner instance ${target.instanceId}`);
    return true;
  };
  let enqueued: unknown;
  try {
    enqueued = await beforeTransportDeadline(added, answerBy);
  } catch (err) {
    if (await withdraw('relay enqueue rejected after it was issued')) return withdrawn;
    logRelayDispatchIssue('relay enqueue rejected after it was issued; outcome indeterminate', err);
    return answer({ status: 'indeterminate' });
  }
  if (enqueued === TRANSPORT_DEADLINE) {
    if (await withdraw('relay enqueue did not settle in time')) return withdrawn;
    logRelayDispatchIssue(
      'relay enqueue did not settle within the transport deadline; outcome indeterminate',
      `command type ${command.type}`,
    );
    return answer({ status: 'indeterminate' });
  }

  const ackBy = async (endAt: number): Promise<RelaySendAck | undefined> => {
    const raw = await beforeTransportDeadline(awaitRelaySendAck(relayId, Math.max(0, endAt - Date.now())), endAt);
    return raw === TRANSPORT_DEADLINE ? undefined : raw;
  };
  let answered = await ackBy(answerBy);
  if (!answered && permit) {
    if (await withdraw('the relay had no answer from the agent\'s owner, which had not taken it')) return withdrawn;
    // The owner took it, or it cannot be told: its answer may still come.
    answered = await ackBy(deadlineAt);
  }
  const ack: RelaySendAck = answered ?? { status: 'indeterminate' };
  if (ack.status === 'indeterminate') {
    // No ack in time and no withdrawal, an ack this build cannot read, or a
    // consumer that found the send claim held by another delivery or no permit.
    logRelayDispatchIssue('relay delivery unconfirmed; outcome indeterminate', `command type ${command.type}`);
  } else if (ack.status === 'send_failed') {
    logRelayDispatchIssue('relay socket write threw on the owner; outcome indeterminate, never retried', `command type ${command.type}`);
  }
  return {
    outcome: outcomeOfAck(ack),
    label: ack.status,
    beforeSend: ack.status === 'owner_mismatch' || (ack.status === 'offline' && ack.beforeClaim === true),
  };
}

// ---------------------------------------------------------------------------
// One-shot delivery (#12956 W03b, D6, B20)
// ---------------------------------------------------------------------------

export { RELAY_SEND_ONCE_JOB_NAME };

/**
 * How long after the binding's deadline the producer still waits for the
 * enqueue to settle and for the consumer's ack. The consumer writes nothing
 * at or after the deadline (by database time), so this only lets an ack for a
 * write just before the deadline land. Any answer is "could not confirm"
 * either way; the grace only decides whether `relayReportedWrite` is seen.
 */
export const RELAY_ONCE_ACK_GRACE_MS = 1_000;

/**
 * Deliver a claimed command at most once, to the connection the claim bound
 * (#12956 W03b, D6, B20). Only services/wisp/unattendedDelivery.ts calls it
 * (oneShotDelivery.contract.test.ts); every other command uses
 * {@link dispatchCommandToAgent}.
 *
 * It never replaces the binding. It refuses inside a held DB context on BOTH
 * paths (dispatchCommandToAgent refuses only the relay): the claim must have
 * committed before any byte can leave, so a write can never precede a claim
 * that then rolls back. It then reads the database clock once
 * (services/agentCommandOneShotGuard.ts); an unreadable clock is `not_sent`,
 * and every deadline comparison bounds database time by that reading plus
 * local monotonic time since it was issued.
 *
 *   - Bound to this instance (and this process may own sockets): the agent's
 *     current presence lease must still name this instance and the bound
 *     token (`lease_changed` / `lease_unavailable` otherwise, `not_sent`; the
 *     lease is read to refuse, never to re-bind), then the guarded write
 *     `sendCommandToAgentOnce` (routes/agentWs.ts). Its refusals are
 *     `not_sent`; a throw from `ws.send` is `could_not_confirm`.
 *   - Bound to another instance (or this is the worker role, which holds no
 *     sockets): `not_sent` when the deadline has passed, the bound shard has
 *     no consumer, its liveness cannot be read (a failed or hung read: unlike
 *     {@link isRelayShardLive}, which counts it as live, nothing has left this
 *     process yet), or the envelope cannot be sealed. Then a
 *     `relay-send-once` job is added to the bound shard. From the moment
 *     `queue.add` is called, every answer is `could_not_confirm`, whatever
 *     the ack says or if none comes; a `sent` ack only sets
 *     `relayReportedWrite`. Non-delivery is never inferred from an ack.
 *
 * Never rejects: an unexpected throw is `not_sent` only if no write began and
 * no enqueue was issued, else `could_not_confirm`.
 *
 * Clocks: the deadline is database time. Before the enqueue it is compared
 * with this process's database-time bound (a `not_sent` that only saves a
 * doomed enqueue; the consumer re-checks at the write against its own reading
 * of the database clock), and it is translated onto this process's wall
 * clock only to bound the waits. No wall clock decides whether a frame may be
 * written.
 */
export async function dispatchClaimedCommandOnce(
  binding: OneShotBinding,
  command: AgentCommand,
): Promise<OneShotDeliveryOutcome> {
  const progress = { left: false };
  try {
    return await dispatchOnceUnguarded(binding, command, progress);
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
    logRelayDispatchIssue('one-shot dispatch threw unexpectedly', err);
    if (progress.left) return { kind: 'could_not_confirm', reason: 'dispatch_threw', relayReportedWrite: false };
    return { kind: 'not_sent', reason: 'dispatch_threw_before_send' };
  }
}

async function dispatchOnceUnguarded(
  binding: OneShotBinding,
  command: AgentCommand,
  /** `left`: a local write began, or `queue.add` was called. */
  progress: { left: boolean },
): Promise<OneShotDeliveryOutcome> {
  const notSent = (reason: string): OneShotDeliveryOutcome => ({ kind: 'not_sent', reason });
  const unconfirmed = (reason: string, relayReportedWrite = false): OneShotDeliveryOutcome =>
    ({ kind: 'could_not_confirm', reason, relayReportedWrite });

  if (hasDbAccessContext()) {
    logRelayDispatchIssue('one-shot dispatch refused inside a held DB context; nothing was sent', `command type ${command.type}`);
    return notSent('held_db_context');
  }
  // The deadline is database time: every comparison below bounds database
  // time by this one reading plus local monotonic time since it was issued.
  const clock = await readOneShotDatabaseClock();
  if (!clock) return notSent('clock_unavailable');
  const deadlinePassed = () => !(databaseTimeUpperBound(clock) < binding.deadlineAt);
  if (deadlinePassed()) return notSent('deadline_passed');

  if (breezeRole() !== 'worker' && binding.instanceId === INSTANCE_ID) {
    // This process holds the bound socket: its presence lease must still name
    // this instance and the bound token (a reconnect elsewhere replaces the
    // lease and closes nothing here). Read to refuse, never to re-bind. The
    // socket module is loaded first, so nothing yields between the lease check
    // and the synchronous write.
    const local = await socketLocal();
    const lease = await verifyOneShotLease(binding);
    if (lease !== 'holds') return notSent(lease);
    progress.left = true;
    const written = local.sendCommandToAgentOnce(binding, command, clock);
    switch (written.outcome) {
      case 'written':
        return { kind: 'written', via: 'local' };
      case 'not_sent':
        return notSent(written.reason);
      case 'could_not_confirm':
        return unconfirmed(written.reason);
      default:
        written satisfies never;
        return unconfirmed('unknown_write_outcome');
    }
  }

  try {
    agentCommandRelayQueueName(binding.instanceId);
  } catch {
    return notSent('invalid_instance');
  }

  // The binding's deadline on this process's wall clock, for the waits below
  // (which take `Date.now()`-based instants). Waits only: every refusal
  // compares database time.
  const localDeadline = Date.now() + (binding.deadlineAt - databaseTimeUpperBound(clock));

  let live: boolean | null | typeof TRANSPORT_DEADLINE;
  try {
    live = await beforeTransportDeadline(
      readRelayShardOwnerKey(binding.instanceId),
      Math.min(localDeadline, Date.now() + RELAY_TRANSPORT_DEADLINE_MS),
    );
  } catch (err) {
    logRelayRedisFailure('one-shot relay shard liveness read', err);
    return notSent('shard_liveness_unavailable');
  }
  if (live === TRANSPORT_DEADLINE) return notSent('shard_liveness_timeout');
  if (live === null) return notSent('shard_liveness_unavailable');
  if (!live) return notSent('shard_not_live');

  if (deadlinePassed()) return notSent('deadline_passed');

  const relayId = randomUUID();
  let sealedCommand: string;
  try {
    sealedCommand = sealRelayCommand(command, {
      agentId: binding.agentId,
      commandId: command.id,
      targetInstanceId: binding.instanceId,
      expiresAt: binding.deadlineAt,
    });
  } catch (err) {
    logRelayDispatchIssue('one-shot relay envelope seal failed; nothing was sent', err);
    return notSent('seal_failed');
  }
  const data: RelayOnceJobData = {
    relayId,
    agentId: binding.agentId,
    commandId: command.id,
    targetInstanceId: binding.instanceId,
    connectionToken: binding.connectionToken,
    deadlineAt: binding.deadlineAt,
    sealedCommand,
  };
  const queue = getAgentCommandRelayQueue(binding.instanceId);

  // From here on the job may exist whatever `add` reports.
  progress.left = true;
  const waitUntil = localDeadline + RELAY_ONCE_ACK_GRACE_MS;
  let added: Promise<unknown>;
  try {
    added = queue.add(RELAY_SEND_ONCE_JOB_NAME, data, {
      // Deterministic: a second enqueue for the same command is a no-op while
      // the first job is kept (one hour), on top of the never-released claim.
      jobId: `relay-once-${command.id}`,
      attempts: 1, // never retried by BullMQ: a retry could write twice
      priority: 10,
      removeOnComplete: { age: 3_600 },
      removeOnFail: { age: 3_600 },
    });
  } catch (err) {
    logRelayDispatchIssue('one-shot relay enqueue threw after it was called; could not confirm', err);
    return unconfirmed('relay_enqueue_rejected');
  }
  let enqueued: unknown;
  try {
    enqueued = await beforeTransportDeadline(added, waitUntil);
  } catch (err) {
    logRelayDispatchIssue('one-shot relay enqueue rejected after it was called; could not confirm', err);
    return unconfirmed('relay_enqueue_rejected');
  }
  if (enqueued === TRANSPORT_DEADLINE) return unconfirmed('relay_enqueue_unsettled');

  const ack = await beforeTransportDeadline(
    pollRelayAck(relayId, Math.max(0, waitUntil - Date.now())),
    waitUntil,
  );
  if (ack === TRANSPORT_DEADLINE || ack === undefined) return unconfirmed('relay_no_ack');
  const status = typeof ack === 'object' && ack !== null ? (ack as { status?: unknown }).status : undefined;
  if (status === 'sent') return unconfirmed('relay_reported_write', true);
  return unconfirmed(typeof status === 'string' && RELAY_ONCE_ACK_STATUSES.has(status)
    ? `relay_ack_${status}`
    : 'relay_ack_unknown');
}

/** Every ack status a relay consumer of any build may write for a send. */
const RELAY_ONCE_ACK_STATUSES: ReadonlySet<string> = new Set([
  ...KNOWN_OUTCOME_STATUSES, 'not_sent', 'could_not_confirm',
]);
