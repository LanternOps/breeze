import { randomUUID } from 'crypto';
import { Worker, type Job } from 'bullmq';
import { encodeInstanceRecord } from '../services/instanceRegistry';
import { getBullMQConnection } from '../services/redis';
import { attachWorkerObservability } from './workerObservability';
import { INSTANCE_ID } from '../services/instanceIdentity';
import { readAgentPresence } from '../services/agentPresence';
import { captureException } from '../services/sentry';
import { workerReadinessRegistry } from '../services/workerReadinessRegistry';
import { localAgentSockets } from '../services/localAgentSockets';
import { NOT_RECORDED } from '../services/commandDeliveryOrder';
import { earlierFollowUps } from '../services/commandResultFollowUp';
import {
  agentCommandRelayQueueName,
  beforeTransportDeadline,
  claimRelaySend,
  claimRelaySendOnce,
  earlierRelaySend,
  markRelaySendComplete,
  openRelayCommand,
  RELAY_SEND_JOB_NAME,
  releaseRelaySendClaim,
  writeRelayAck,
  writeRelayAckPayload,
  type RelayJobData,
  type RelaySendAck,
  type RelayQueueJobData,
} from '../services/agentCommandRelay';
// Read from the vocabulary module, not the relay module: the relay module's
// unit tests mock it wholesale, and every job (not only a one-shot) compares
// its name with this constant.
import {
  databaseTimeUpperBound,
  RELAY_SEND_ONCE_JOB_NAME,
  type RelayOnceAck,
  type RelayOnceJobData,
} from '../services/agentCommandOneShot';
import { readOneShotDatabaseClock, verifyOneShotLease } from '../services/agentCommandOneShotGuard';
import {
  isValidEvictRequest,
  parseRelayEvictJob,
  RELAY_EVICT_JOB_NAME,
  writeRelayEvictAck,
  type EvictOutcome,
} from '../services/agentCommandRelayEvict';
import {
  RELAY_SHARD_REFRESH_INTERVAL_MS,
  RELAY_SHARD_SWEEP_INTERVAL_MS,
  acquireRelayShard,
  drainRelayQueue,
  refreshRelayShard,
  releaseRelayShard,
  sweepDeadRelayShards,
} from '../services/agentCommandRelayShard';
import {
  disconnectAgentConnection,
  isAgentConnected,
  sendCommandToAgentOnce,
  writeCommandToLocalSocket,
  type AgentWsDisconnectResult,
} from '../routes/agentWs';
import { observeAgentCommandRelayConsumer, observeAgentRelayQueueAge } from '../services/agentRelayMetrics';

const READINESS_NAME = 'agentCommandRelay';

/**
 * Api-role relay consumer (wave 3.5b, #4084).
 *
 * Runs ONLY on a process that may own sockets — registration in index.ts is
 * gated on `breezeRole() !== 'worker'`. It consumes only this instance's own
 * shard, `agent-command-relay-<INSTANCE_ID>` (#4134), so every job it sees was
 * routed here by a presence lease naming this instance.
 *
 * Dispatches on the BullMQ job name: `relay-send` runs
 * {@link processRelaySendJob}, `relay-evict` (#4142) runs
 * {@link processRelayEvictJob}, `relay-send-once` (#12956) runs
 * {@link processRelaySendOnceJob}, and any other name (a newer producer's)
 * acks `infrastructure_error` and does nothing.
 */
export async function processAgentCommandRelayJob(job: Job<RelayQueueJobData>): Promise<void> {
  // How long the job waited in this shard (#13656 W2b, #4136). `timestamp` is
  // the producer's clock at the add; a skewed clock only shifts the series.
  if (typeof job.timestamp === 'number') observeAgentRelayQueueAge((Date.now() - job.timestamp) / 1000);
  if (job.name === RELAY_EVICT_JOB_NAME) return processRelayEvictJob(job.data);
  if (job.name === RELAY_SEND_ONCE_JOB_NAME) return processRelaySendOnceJob(job.data);
  if (job.name !== RELAY_SEND_JOB_NAME) {
    const relayId = (job.data as { relayId?: unknown } | undefined)?.relayId;
    console.warn(`[AgentCommandRelayWorker] relay job name ${JSON.stringify(job.name)} is unknown to this build; nothing was sent`);
    if (typeof relayId !== 'string' || relayId.length === 0) return;
    return writeRelayAck(relayId, {
      status: 'infrastructure_error',
      message: `unknown relay job name ${job.name}: nothing was sent`,
    });
  }
  return processRelaySendJob(job.data as RelayJobData);
}

/**
 * A `relay-send` job. Presence merely ADMITTED it onto the queue; this
 * process's in-memory socket map (agentWs.isAgentConnected) is the actual
 * authority for whether the send can happen at all, and the
 * lease/target-instance checks below re-verify the routing decision wasn't
 * made against a since-superseded lease. Those checks are the fallback for a
 * lease that moved after the job was built: the job acks `owner_mismatch` and
 * nothing is sent.
 *
 * The local send path also records the orphaned-result expectation (the
 * dispatch record that authorizes the eventual `command_result`), which is why
 * this consumer calls the socket owner's write (`writeCommandToLocalSocket`)
 * and never re-implements the socket write itself. That record lives in Redis
 * (#4135), so the result is honored on whichever replica the agent is
 * connected to when it replies.
 *
 * Pre-send answers (#13656 W2b): `owner_mismatch`, and `offline` with
 * `beforeClaim: true`, are given before the send claim is taken, so the
 * producer may relay the same command to the agent's new owner. Every answer
 * after the claim is final. A write that threw acks `send_failed` and keeps
 * the claim: the frame may have been partly written, so the command must not
 * be sent again (a stalled re-run of this job finds the claim and answers
 * `indeterminate`).
 *
 * A job with a permit (`permitRunId`, #15336) is written only after this process
 * took it, in the same script as the claim: a producer that heard nothing in
 * time withdraws it, and its caller then hands the command on.
 */
async function processRelaySendJob(d: RelayJobData): Promise<void> {
  if (Date.now() >= d.expiresAt) return ackNotSent(d, { status: 'expired' });
  if (!isAgentConnected(d.agentId)) return ackNotSent(d, { status: 'offline', beforeClaim: true });

  // A follow-up this process owes the agent because of a command result goes
  // first, as for a send that starts here (`dispatchCommandToAgent`): a
  // result that arrives over the agent's socket is handled on this process,
  // the owner, so its follow-ups take their turn here (#14423). With none
  // under way, which is nearly always, it is one map lookup and no await.
  //
  // The wait is never spent in a worker slot: the consumer serves every agent
  // with `concurrency` slots, and sends held behind one agent's follow-up
  // would stall every other agent's sends, evictions and one-shot deliveries.
  // The job ends here and the send continues outside the slot, once the turn
  // has ended or at this command's delivery deadline, with every check below
  // made after the wait. Only `relay-send` jobs wait.
  const followUps = earlierFollowUps(d.agentId);
  if (followUps) {
    sendAfterFollowUps(d, followUps);
    return;
  }
  return sendRelayed(d);
}

/**
 * An answer, given before the claim, that nothing was sent. The caller then hands
 * the command on, so it must also hold for an earlier run of this job (#15350): a
 * process that wrote the command and died before it answered leaves the job to be
 * run again. When that cannot be read, it is not known.
 */
async function ackNotSent(d: RelayJobData, outcome: RelaySendAck): Promise<void> {
  const earlier = await earlierRelaySend(d.agentId, d.commandId, d.relayId).catch(() => 'unknown' as const);
  if (earlier === 'sent') return writeRelayAckPayload(d.relayId, { status: 'sent', via: 'relay' } satisfies RelaySendAck);
  return writeRelayAckPayload(d.relayId, earlier === 'no' ? outcome : { status: 'indeterminate' } satisfies RelaySendAck);
}

/** Relay sends waiting outside a worker slot for an owed follow-up (#14423); shutdown lets them end. */
const sendsAwaitingFollowUps = new Set<Promise<void>>();

function sendAfterFollowUps(d: RelayJobData, followUps: Promise<unknown>): void {
  const sending: Promise<void> = (async () => {
    await beforeTransportDeadline(followUps, d.expiresAt);
    await sendRelayed(d);
  })()
    .catch(async (err: unknown) => {
      // In a slot a throw failed the job and the producer's ack wait ran out; here it is answered.
      console.error('[AgentCommandRelayWorker] a relay send waiting for a follow-up failed', {
        relayId: d.relayId, commandId: d.commandId, error: err instanceof Error ? err.message : String(err),
      });
      captureException(err instanceof Error ? err : new Error(String(err)));
      await writeRelayAckPayload(d.relayId, {
        status: 'infrastructure_error', message: 'relay send failed after waiting for a follow-up',
      } satisfies RelaySendAck).catch(() => {});
    })
    .finally(() => { sendsAwaitingFollowUps.delete(sending); });
  sendsAwaitingFollowUps.add(sending);
}

/** The send itself: every check from the lease to the write, made when the send can go. */
async function sendRelayed(d: RelayJobData): Promise<void> {
  const ack = (outcome: RelaySendAck) => writeRelayAckPayload(d.relayId, outcome);

  // Again after a wait, which may have used up the deadline or seen the agent go.
  if (Date.now() >= d.expiresAt) return ackNotSent(d, { status: 'expired' });
  if (!isAgentConnected(d.agentId)) return ackNotSent(d, { status: 'offline', beforeClaim: true });

  const lease = await readAgentPresence(d.agentId);
  if (
    !lease
    || lease.instanceId !== d.targetInstanceId
    || lease.connectionToken !== d.connectionToken
    || d.targetInstanceId !== INSTANCE_ID
  ) {
    return ackNotSent(d, { status: 'owner_mismatch' });
  }

  let claim: Awaited<ReturnType<typeof claimRelaySend>>;
  try {
    claim = await claimRelaySend(
      d.agentId, d.commandId,
      d.permitRunId === undefined ? undefined : { relayId: d.relayId, serverRunId: d.permitRunId },
    );
  } catch (err) {
    return ack({
      status: 'infrastructure_error',
      message: `send claim failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  if (claim === 'already-sent') return ack({ status: 'sent', via: 'relay' });
  if (claim === 'in-flight') return ack({ status: 'indeterminate' });
  if (claim === 'no-permit') {
    // As a rule the producer gave the relay up, and nobody reads this answer.
    // Not `expired`: when Redis has lost the permit, an earlier run of this job
    // may have written the command.
    console.warn('[AgentCommandRelayWorker] a relay\'s permit could not be taken (withdrawn, already taken, expired, or Redis restarted); nothing was sent now', {
      relayId: d.relayId, agentId: d.agentId, commandId: d.commandId,
    });
    return ack({ status: 'indeterminate' });
  }

  let command;
  try {
    command = openRelayCommand(d.sealedCommand, {
      agentId: d.agentId, commandId: d.commandId,
      targetInstanceId: d.targetInstanceId, expiresAt: d.expiresAt,
    });
  } catch (err) {
    // Tamper or a key this instance does not hold: nothing was sent, so the
    // claim goes back (#4142), and the cause is reported here because the ack
    // carries only a fixed message.
    console.error('[AgentCommandRelayWorker] relay envelope failed to open', {
      relayId: d.relayId,
      commandId: d.commandId,
      error: err instanceof Error ? err.message : String(err),
    });
    captureException(err instanceof Error ? err : new Error(String(err)));
    await releaseRelaySendClaim(d.agentId, d.commandId);
    return ack({ status: 'infrastructure_error', message: 'relay envelope failed to open (tamper or key mismatch)' });
  }

  // Re-checked here, not only on entry (#4142): the presence read and the
  // claim take time, and once `expiresAt` passes the producer may already
  // have answered its caller, which then acts on that answer.
  if (Date.now() >= d.expiresAt) {
    await releaseRelaySendClaim(d.agentId, d.commandId);
    return ack({ status: 'expired' });
  }

  // The socket generation, with no await between this and the write (#14423):
  // the job names the connection its lease named, and the lease was read
  // before the claim's round trip. A newer socket of the agent here, whose
  // lease is not yet rewritten, is not that connection: answered as "not the
  // owner here", before any write and with the claim given back, so the
  // producer re-reads the lease and relays again. No live socket here is left
  // to the write, which answers `offline` as before.
  const liveToken = localAgentSockets()?.liveSocketToken(d.agentId) ?? null;
  if (liveToken !== null && liveToken !== d.connectionToken) {
    await releaseRelaySendClaim(d.agentId, d.commandId);
    return ack({ status: 'owner_mismatch' });
  }
  // A command that needs a delivery record (#14621) waits for it here, and the
  // write is then made only on this same connection, before the deadline.
  const written = await writeCommandToLocalSocket(d.agentId, command, {
    recordUnder: d.recordUnderMs === undefined ? undefined : new Date(d.recordUnderMs),
    stillWanted: () => Date.now() < d.expiresAt,
  });
  switch (written) {
    case 'written':
      try {
        await markRelaySendComplete(d.agentId, d.commandId);
      } catch (err) {
        // The write happened, and the `claimed` state still blocks another one.
        reportAfterWrite(d, 'marking the send claim sent', err);
      }
      return ackAfterWrite(d, { status: 'sent', via: 'relay' });
    case 'write_failed':
      // The frame may have been partly written: the claim is kept, so neither
      // a stalled re-run of this job nor a relay of the same command can
      // write it again while it holds.
      return ackAfterWrite(d, { status: 'send_failed' });
    case 'not_connected':
    case 'superseded':
    case 'refused':
      // Nothing was written: give the claim back so a later delivery of this
      // command (the heartbeat) can take it.
      await releaseRelaySendClaim(d.agentId, d.commandId);
      return ack({ status: 'offline' });
    case 'not_recorded':
      // As a local send answers it (`dispatchUnguarded`, #14948). The socket is
      // there, so not `offline`, which a caller may try again under the same claim.
      await releaseRelaySendClaim(d.agentId, d.commandId);
      return ack(NOT_RECORDED);
    case 'withdrawn':
      await releaseRelaySendClaim(d.agentId, d.commandId);
      return ack({ status: 'expired' });
    default:
      written satisfies never;
      return ack({ status: 'send_failed' });
  }
}

/**
 * Nothing may throw once the frame has, or may have, gone out (#14816): a send
 * behind a follow-up answers a throw with "nothing was sent", the caller gives
 * its claim back, and the heartbeat delivers the command again. No answer at all
 * is `indeterminate` to the producer, which keeps the claim.
 */
async function ackAfterWrite(d: RelayJobData, outcome: RelaySendAck): Promise<void> {
  try {
    await writeRelayAckPayload(d.relayId, outcome);
  } catch (err) {
    reportAfterWrite(d, 'its answer', err);
  }
}

function reportAfterWrite(d: RelayJobData, what: string, err: unknown): void {
  console.error(`[AgentCommandRelayWorker] ${what} failed after the command was written`, {
    relayId: d.relayId, commandId: d.commandId, error: err instanceof Error ? err.message : String(err),
  });
  captureException(err instanceof Error ? err : new Error(String(err)));
}

/**
 * A `relay-send-once` job (#12956 W03b, D6, B20): a one-shot delivery bound,
 * at claim time, to one agent, this instance, one connection token and one
 * absolute deadline. The producer treats every ack as "could not confirm";
 * only `sent` is recorded as "the relay reported a write".
 *
 *   1. One reading of the database clock (unreadable → `not_sent
 *      clock_unavailable`, no claim), then the deadline by database time
 *      (expired → `expired`, no claim). The carried deadline is database
 *      time; this process's wall clock never decides it.
 *   2. The send claim, FIRST, before anything else that could lead to a
 *      write. Same key family as `relay-send` (`agent-relay-claim:<agent>:<command>`),
 *      so the two job kinds of one command id exclude each other. A claim
 *      already present (claimed or sent) → `indeterminate`, nothing sent.
 *      The claim is NEVER released on any path below, so a stalled job that
 *      BullMQ hands out again can never write again.
 *   3. The target instance, then the envelope (AAD binds agent, command,
 *      target and deadline); a failure acks, claim kept.
 *   4. The agent's current presence lease must still name this instance and
 *      the carried token (`not_sent lease_changed` / `lease_unavailable`,
 *      claim kept): read to refuse, never to re-bind.
 *   5. `sendCommandToAgentOnce` with the CARRIED token and deadline and the
 *      clock reading. It compares them with the LIVE connection synchronously
 *      at the write and may refuse the binding; nothing here replaces it: no
 *      fallback to `sendCommandToAgent`.
 */
async function processRelaySendOnceJob(raw: unknown): Promise<void> {
  const d = parseRelayOnceJob(raw);
  if (!d) {
    const relayId = (raw as { relayId?: unknown } | undefined)?.relayId;
    console.warn('[AgentCommandRelayWorker] relay-send-once job rejected: malformed job data; nothing was sent');
    if (typeof relayId !== 'string' || relayId.length === 0) return;
    return writeRelayAckPayload(relayId, {
      status: 'infrastructure_error', message: 'relay-send-once job rejected: invalid job data',
    } satisfies RelayOnceAck);
  }
  const ack = (outcome: RelayOnceAck) => writeRelayAckPayload(d.relayId, outcome);

  // The deadline is database time: one reading of the database clock, and
  // every comparison below adds the local monotonic time since it was issued.
  const clock = await readOneShotDatabaseClock();
  if (!clock) return ack({ status: 'not_sent', reason: 'clock_unavailable' });
  if (!(databaseTimeUpperBound(clock) < d.deadlineAt)) return ack({ status: 'expired' });

  let claim: Awaited<ReturnType<typeof claimRelaySendOnce>>;
  try {
    claim = await claimRelaySendOnce(d.agentId, d.commandId);
  } catch (err) {
    return ack({
      status: 'infrastructure_error',
      message: `send claim failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  if (claim === 'already-sent') return ack({ status: 'indeterminate', reason: 'already_sent' });
  if (claim === 'in-flight') return ack({ status: 'indeterminate', reason: 'claim_held' });

  // From here the claim is held for good.
  if (d.targetInstanceId !== INSTANCE_ID) return ack({ status: 'not_sent', reason: 'wrong_instance' });

  let command;
  try {
    command = openRelayCommand(d.sealedCommand, {
      agentId: d.agentId, commandId: d.commandId,
      targetInstanceId: d.targetInstanceId, expiresAt: d.deadlineAt,
    });
  } catch (err) {
    console.error('[AgentCommandRelayWorker] relay-send-once envelope failed to open', {
      relayId: d.relayId,
      commandId: d.commandId,
      error: err instanceof Error ? err.message : String(err),
    });
    captureException(err instanceof Error ? err : new Error(String(err)));
    return ack({ status: 'infrastructure_error', message: 'relay envelope failed to open (tamper or key mismatch)' });
  }
  if (command?.id !== d.commandId) return ack({ status: 'not_sent', reason: 'command_mismatch' });

  const binding = { agentId: d.agentId, instanceId: INSTANCE_ID, connectionToken: d.connectionToken, deadlineAt: d.deadlineAt };
  // The last await before the write: the agent's CURRENT presence lease must
  // still name this instance and the carried token. A reconnect on another
  // instance replaces the lease but closes nothing here, so the socket's own
  // token check cannot see it. Read to refuse, never to re-bind.
  const lease = await verifyOneShotLease(binding);
  if (lease !== 'holds') return ack({ status: 'not_sent', reason: lease });

  const written = sendCommandToAgentOnce(binding, command, clock);
  switch (written.outcome) {
    case 'written':
      try {
        await markRelaySendComplete(d.agentId, d.commandId);
      } catch (err) {
        // The write happened. The `claimed` state still blocks a second
        // write until it lapses (as long as a `sent` marker), so only the
        // marker's wording is lost.
        console.error('[AgentCommandRelayWorker] relay-send-once: marking the claim sent failed after the write', {
          relayId: d.relayId,
          error: err instanceof Error ? err.message : String(err),
        });
        captureException(err instanceof Error ? err : new Error(String(err)));
      }
      return ack({ status: 'sent', via: 'relay' });
    case 'not_sent':
      return ack({ status: 'not_sent', reason: written.reason });
    case 'could_not_confirm':
      return ack({ status: 'could_not_confirm', reason: written.reason });
    default:
      written satisfies never;
      return ack({ status: 'infrastructure_error', message: 'unknown one-shot write outcome' });
  }
}

/** The job data, or `null` when any field is missing or of the wrong type. */
function parseRelayOnceJob(raw: unknown): RelayOnceJobData | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  const text = (key: string) => typeof d[key] === 'string' && (d[key] as string).length > 0;
  if (!['relayId', 'agentId', 'commandId', 'targetInstanceId', 'connectionToken', 'sealedCommand'].every(text)) return null;
  if (typeof d.deadlineAt !== 'number' || !Number.isFinite(d.deadlineAt)) return null;
  return {
    relayId: d.relayId as string,
    agentId: d.agentId as string,
    commandId: d.commandId as string,
    targetInstanceId: d.targetInstanceId as string,
    connectionToken: d.connectionToken as string,
    deadlineAt: d.deadlineAt,
    sealedCommand: d.sealedCommand as string,
  };
}

/**
 * A `relay-evict` job (#4142): close each listed socket, but only the exact
 * connection the producer's lease named (`disconnectAgentConnection` compares
 * the job's `connectionToken` with the live connection record and closes in
 * the same synchronous step). A job addressed to another instance closes
 * nothing. The job shape is checked first (`parseRelayEvictJob`); each entry
 * is then validated on its own (close-code allowlist, reason length, token),
 * and expiry is re-checked right before each close.
 *
 * One outcome per entry is acked. A queued eviction (`awaitAck: false`) is
 * acked to nobody, so what it could not close is logged here instead: this
 * line is the only evidence of it. A `close()` that threw is reported to
 * Sentry once per job, with the count, not once per socket.
 */
async function processRelayEvictJob(raw: unknown): Promise<void> {
  const d = parseRelayEvictJob(raw);
  if (!d) {
    const relayId = (raw as { relayId?: unknown } | undefined)?.relayId;
    console.warn('[AgentCommandRelayWorker] relay-evict job rejected: malformed job data; nothing was closed');
    if (typeof relayId !== 'string' || relayId.length === 0) return;
    return writeRelayAck(relayId, { status: 'infrastructure_error', message: 'relay-evict job rejected: invalid job data' });
  }
  // Keys are agent ids from the wire: no prototype for one to land on.
  const outcomes: Record<string, EvictOutcome> = Object.create(null);
  const elsewhere = d.targetInstanceId !== INSTANCE_ID;
  for (const entry of d.entries) {
    const agentId = typeof entry?.agentId === 'string' ? entry.agentId : null;
    if (!agentId) continue;
    if (elsewhere) {
      outcomes[agentId] = { status: 'owner_mismatch' };
      continue;
    }
    if (!isValidEvictRequest(entry) || typeof entry.connectionToken !== 'string' || entry.connectionToken.length === 0) {
      outcomes[agentId] = { status: 'unavailable', reason: 'invalid_request' };
      continue;
    }
    if (Date.now() > d.expiresAt) {
      outcomes[agentId] = { status: 'expired' };
      continue;
    }
    outcomes[agentId] = fencedCloseOutcome(
      disconnectAgentConnection(agentId, entry.connectionToken, entry.code, entry.reason),
    );
  }

  const notClosed = new Map<string, number>();
  for (const outcome of Object.values(outcomes)) {
    if (outcome.status === 'closed' || outcome.status === 'not_connected') continue;
    const key = outcome.status === 'unavailable' ? `unavailable:${outcome.reason}` : outcome.status;
    notClosed.set(key, (notClosed.get(key) ?? 0) + 1);
  }
  const total = Object.keys(outcomes).length;
  const closeFailed = notClosed.get('close_failed') ?? 0;
  if (closeFailed > 0) {
    captureException(new Error(
      `[AgentCommandRelayWorker] relay-evict ${d.relayId}: close() threw for ${closeFailed} of ${total} socket(s)`,
    ));
  }
  if (!d.awaitAck) {
    if (notClosed.size > 0) {
      const tally = [...notClosed].map(([key, n]) => `${key}=${n}`).join(', ');
      console.warn(`[AgentCommandRelayWorker] queued relay-evict ${d.relayId}: ${tally} (of ${total})`);
    }
    return;
  }
  await writeRelayEvictAck(d.relayId, outcomes);
}

function fencedCloseOutcome(result: AgentWsDisconnectResult | 'token_mismatch'): EvictOutcome {
  switch (result) {
    case 'closed':
      return { status: 'closed', via: 'relay' };
    case 'close-failed':
      return { status: 'close_failed', via: 'relay' };
    case 'token_mismatch':
      return { status: 'owner_mismatch' };
    case 'not-connected':
      return { status: 'not_connected' };
    default:
      result satisfies never;
      return { status: 'unavailable', reason: 'unexpected_error' };
  }
}

/**
 * Thrown by initializeAgentCommandRelayWorker when the shard's owner key is
 * held by another consumer, or a consumer already runs (or lost its shard) in
 * this process. Also the error reported, not thrown, when the refresh finds
 * the key taken by another consumer at runtime.
 */
export class RelayShardConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RelayShardConflictError';
  }
}

/** Builds a Worker on THIS instance's shard. The ownership guard lives in initialize. */
export function createAgentCommandRelayWorker(): Worker<RelayQueueJobData> {
  return new Worker<RelayQueueJobData>(agentCommandRelayQueueName(INSTANCE_ID), processAgentCommandRelayJob, {
    connection: getBullMQConnection(),
    // ws.send is fast; 25 is deliberately conservative — tune from queue-age
    // measurements after 3.5d rolls out, mirroring eventDispatchWorker's note.
    concurrency: 25,
  });
}

interface RelayConsumer {
  worker: Worker<RelayQueueJobData>;
  sweepTimer: ReturnType<typeof setInterval>;
  sweeping: Promise<void> | null;
  /** Ownerless queues from the last sweep: removed if still ownerless on the next. */
  suspects: ReadonlySet<string>;
}

/**
 * This process's hold on its shard: the owner key (taken before serving) and,
 * once initialize runs, the consumer. Kept after `lost` until shutdown, so a
 * second initialize in the same process is refused rather than retried.
 */
interface RelayShardState {
  queueName: string;
  /** Per-claim token held in the owner key; fences refresh and release. */
  token: string;
  /** Another consumer took the shard. Nothing here consumes or refreshes any more. */
  lost: boolean;
  /** Shutdown has begun. Background work stops at its next check. */
  stopping: boolean;
  refreshTimer: ReturnType<typeof setInterval>;
  refreshing: Promise<void> | null;
  consumer: RelayConsumer | null;
}

let shard: RelayShardState | null = null;
let pendingClaim: Promise<RelayShardState> | null = null;
let starting = false;

async function stopOnLostShard(state: RelayShardState): Promise<void> {
  state.lost = true;
  clearInterval(state.refreshTimer);
  if (state.consumer) clearInterval(state.consumer.sweepTimer);
  // Stop consuming before reporting, so a reporting failure can never leave
  // two consumers on one shard.
  await state.consumer?.worker.close().catch((closeErr: unknown) => {
    console.error(`[AgentCommandRelayWorker] closing the consumer for ${state.queueName} failed:`, closeErr);
  });
  const err = new RelayShardConflictError(
    `relay shard ${state.queueName} was taken by another consumer; this consumer stopped so two consumers never compete for one shard`,
  );
  console.error(`[AgentCommandRelayWorker] ${err.message}`);
  try {
    captureException(err);
    workerReadinessRegistry.recordInitializationFailure(READINESS_NAME, err);
  } catch (reportErr) {
    console.error('[AgentCommandRelayWorker] reporting the lost relay shard failed:', reportErr);
  }
}

function refreshShard(state: RelayShardState): void {
  if (state.lost || state.stopping || state.refreshing) return;
  state.refreshing = (async () => {
    const result = await refreshRelayShard(INSTANCE_ID, state.token);
    if (result === 'reacquired') {
      console.warn(`[AgentCommandRelayWorker] owner key for relay shard ${state.queueName} was absent (Redis was unavailable or the key lapsed); taken`);
    } else if (result === 'lost') {
      await stopOnLostShard(state);
    }
    // 'unavailable' (logged, rate-limited, by refreshRelayShard): keep
    // consuming. The 30 s TTL survives two missed 10 s refreshes. Past that,
    // producers answer `offline` for this shard until a refresh takes it back.
  })()
    .catch((err: unknown) => {
      console.error(`[AgentCommandRelayWorker] owner key refresh for relay shard ${state.queueName} failed:`, err);
    })
    .finally(() => { state.refreshing = null; });
}

function sweepShards(state: RelayShardState): void {
  const consumer = state.consumer;
  if (!consumer || state.lost || state.stopping || consumer.sweeping) return;
  consumer.sweeping = (async () => {
    try {
      const result = await sweepDeadRelayShards(INSTANCE_ID, consumer.suspects, () => state.stopping || state.lost);
      consumer.suspects = result.suspects;
    } catch (err) {
      console.error('[AgentCommandRelayWorker] relay shard sweep failed; retrying next interval:', err);
    }
  })().finally(() => { consumer.sweeping = null; });
}

/** Take the owner key once per process; concurrent callers share one attempt. */
function claimShard(): Promise<RelayShardState> {
  if (shard) return Promise.resolve(shard);
  pendingClaim ??= (async () => {
    const queueName = agentCommandRelayQueueName(INSTANCE_ID);
    // The owner key's value is this process's live-instance registry record
    // (#13656 W2a): a fresh random token plus role, version and start time. It
    // is fixed for the claim, so every refresh and the release compare it as is.
    const token = encodeInstanceRecord(randomUUID());
    const result = await acquireRelayShard(INSTANCE_ID, token);
    if (result === 'held') {
      throw new RelayShardConflictError(
        `relay shard ${queueName} is already owned by another consumer; refusing to start a second consumer on it`,
      );
    }
    if (result === 'unavailable') {
      console.warn(`[AgentCommandRelayWorker] could not take the owner key for relay shard ${queueName} (Redis unavailable); the refresh loop takes it once Redis answers`);
    }
    const state: RelayShardState = {
      queueName,
      token,
      lost: false,
      stopping: false,
      refreshTimer: setInterval(() => refreshShard(state), RELAY_SHARD_REFRESH_INTERVAL_MS),
      refreshing: null,
      consumer: null,
    };
    state.refreshTimer.unref?.();
    shard = state;
    return state;
  })().finally(() => { pendingClaim = null; });
  return pendingClaim;
}

async function releaseClaim(state: RelayShardState): Promise<void> {
  state.stopping = true;
  clearInterval(state.refreshTimer);
  if (shard === state) shard = null;
  // A refresh still in flight could take the key back after the release.
  await state.refreshing?.catch(() => {});
  await releaseRelayShard(INSTANCE_ID, state.token).catch((err: unknown) => {
    console.warn(`[AgentCommandRelayWorker] releasing the owner key for ${state.queueName} failed; it expires on its own:`, err);
  });
}

/**
 * Give up a shard claimed before serving when no consumer will start on it
 * (index.ts skips every queue consumer when Redis is unavailable at worker
 * start). Producers then answer `offline` for this instance rather than
 * enqueuing on a queue nobody reads. No-op once a consumer runs.
 */
export async function releaseAgentCommandRelayClaim(): Promise<void> {
  if (pendingClaim) await pendingClaim.catch(() => null);
  if (shard && !shard.consumer && !shard.lost) await releaseClaim(shard);
}

/**
 * Take this instance's relay shard before the API serves (#4134). An agent
 * socket names this instance in its presence lease the moment it connects,
 * and producers answer `offline` for a shard with no owner key, so the key
 * must exist before the first socket does. Never throws: a shard held by
 * another consumer is refused by initializeAgentCommandRelayWorker, which
 * records the readiness failure.
 */
export async function claimAgentCommandRelayShard(): Promise<void> {
  try {
    await claimShard();
  } catch (err) {
    if (!(err instanceof RelayShardConflictError)) {
      console.error('[AgentCommandRelayWorker] claiming the relay shard before serving failed; initialize retries:', err);
    }
  }
}

/**
 * Whether this process's relay consumer runs now: started, its shard not taken
 * by another consumer, and not shutting down. Read by the proxy probe
 * (routes/servingProbe.ts, #14533).
 */
export function agentCommandRelayConsuming(): boolean {
  return shard !== null && shard.consumer !== null && !shard.lost && !shard.stopping;
}
observeAgentCommandRelayConsumer(agentCommandRelayConsuming);

/**
 * Start this instance's relay consumer (#4134). Takes the shard owner key
 * (unless claimAgentCommandRelayShard already did) and refuses to start if
 * another consumer holds it, then consumes the shard and sweeps the queues of
 * instances that are gone. If Redis cannot answer, it consumes anyway and the
 * refresh loop takes the key later.
 */
export async function initializeAgentCommandRelayWorker(options: { recovery?: boolean } = {}): Promise<void> {
  const queueName = agentCommandRelayQueueName(INSTANCE_ID);
  if (starting || shard?.consumer || shard?.lost) {
    throw new RelayShardConflictError(
      shard?.lost
        ? `relay shard ${queueName} was taken by another consumer; not starting a consumer on it`
        : `a relay consumer for ${queueName} is already running in this process`,
    );
  }
  starting = true;
  let state: RelayShardState | null = null;
  let worker: Worker<RelayQueueJobData> | null = null;
  try {
    state = await claimShard();
    worker = createAgentCommandRelayWorker();
    // A restart by the recovery loop replaces the earlier (failed) readiness attachment.
    attachWorkerObservability(worker, READINESS_NAME, { replaceReadinessAttachment: options.recovery === true });
    const owner = state;
    const consumer: RelayConsumer = {
      worker,
      sweepTimer: setInterval(() => sweepShards(owner), RELAY_SHARD_SWEEP_INTERVAL_MS),
      sweeping: null,
      suspects: new Set(),
    };
    consumer.sweepTimer.unref?.();
    state.consumer = consumer;
    sweepShards(state);
    console.log(`[AgentCommandRelayWorker] Initialized on ${queueName}`);
  } catch (error) {
    if (worker) await worker.close().catch(() => {});
    // An owner key with no consumer would have producers enqueue on a queue
    // nobody reads. Without the key they answer `offline` at once.
    if (state && !state.consumer) await releaseClaim(state);
    // The recovery loop logs once per transition, not once per attempt.
    if (!options.recovery) console.error('[AgentCommandRelayWorker] Failed to initialize:', error);
    throw error;
  } finally {
    starting = false;
  }
}

/**
 * Drain path (#4134). Release the owner key first, so producers answer
 * `offline` for this shard at once instead of enqueuing on a queue about to
 * close. Then stop consuming (in-flight sends finish), ack every job still
 * waiting `owner_mismatch`, and remove the queue. A failed drain is logged,
 * not thrown: another instance's sweep removes the queue later. A failed
 * close is thrown after the drain has run.
 */
export async function shutdownAgentCommandRelayWorker(): Promise<void> {
  await stopAgentCommandRelayRecovery();
  if (pendingClaim) await pendingClaim.catch(() => null);
  const state = shard;
  if (!state) return;
  shard = null;
  state.stopping = true;
  clearInterval(state.refreshTimer);
  if (state.consumer) clearInterval(state.consumer.sweepTimer);
  await Promise.allSettled([state.refreshing, state.consumer?.sweeping]);
  // A consumer that lost its shard already stopped, and the shard is not its to drain.
  if (state.lost) return;

  try {
    await releaseRelayShard(INSTANCE_ID, state.token);
  } catch (err) {
    console.warn(`[AgentCommandRelayWorker] releasing the owner key for ${state.queueName} failed; it expires on its own:`, err);
  }
  let closeError: unknown = null;
  if (state.consumer) {
    try {
      await state.consumer.worker.close();
    } catch (err) {
      closeError = err;
      console.error(`[AgentCommandRelayWorker] closing the consumer for ${state.queueName} failed; draining anyway:`, err);
    }
  }
  // Sends that left their slot to wait for a follow-up end by their delivery deadline (#14423).
  await Promise.allSettled([...sendsAwaitingFollowUps]);
  try {
    const result = await drainRelayQueue(state.queueName);
    if (result.removed) {
      console.log(`[AgentCommandRelayWorker] drained ${state.queueName} on shutdown (${result.acked} waiting job(s) acked owner_mismatch)`);
    }
  } catch (err) {
    console.error(`[AgentCommandRelayWorker] drain of ${state.queueName} on shutdown failed; a live instance's sweep removes it later:`, err);
  }
  if (closeError) throw closeError;
}

/** How often the recovery loop looks at a consumer that runs, or waits for Redis (#14533). */
export const RELAY_RECOVERY_CHECK_MS = 5_000;
/** First wait after a failed attempt; it doubles up to RELAY_RECOVERY_MAX_BACKOFF_MS. */
export const RELAY_RECOVERY_INITIAL_BACKOFF_MS = 1_000;
export const RELAY_RECOVERY_MAX_BACKOFF_MS = 30_000;

interface RelayRecovery {
  stopped: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  attempt: Promise<void> | null;
  backoffMs: number;
  /** The last state logged; null before the first look. */
  wasRunning: boolean | null;
  /** Failed attempts since the consumer last ran. */
  failures: number;
  redisAvailable: () => boolean | Promise<boolean>;
  /** Shutdown has begun in this process (round 4): from then on nothing is claimed or started. */
  shuttingDown: () => boolean;
}

let recovery: RelayRecovery | null = null;

function logRecoveryTransition(state: RelayRecovery, consuming: boolean, cause?: unknown): void {
  if (state.wasRunning === consuming) return;
  const first = state.wasRunning === null;
  state.wasRunning = consuming;
  if (consuming) {
    if (!first) console.log(`[AgentCommandRelayWorker] relay consumer is running again (after ${state.failures} failed attempt(s))`);
    return;
  }
  const reason = cause instanceof Error ? `: ${cause.message}` : '';
  console.warn(`[AgentCommandRelayWorker] relay consumer is not running; restarting it with backoff up to ${RELAY_RECOVERY_MAX_BACKOFF_MS}ms${reason}`);
}

/** Stopped, or shutdown has begun: recovery claims and starts nothing more. */
function recoveryHalted(state: RelayRecovery): boolean {
  return state.stopped || state.shuttingDown();
}

function scheduleRecovery(state: RelayRecovery, delayMs: number): void {
  if (recoveryHalted(state)) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    state.attempt = recoveryTick(state).finally(() => { state.attempt = null; });
  }, delayMs);
  state.timer.unref?.();
}

async function recoveryTick(state: RelayRecovery): Promise<void> {
  if (recoveryHalted(state)) return;
  if (agentCommandRelayConsuming()) {
    logRecoveryTransition(state, true);
    state.backoffMs = RELAY_RECOVERY_INITIAL_BACKOFF_MS;
    state.failures = 0;
    scheduleRecovery(state, RELAY_RECOVERY_CHECK_MS);
    return;
  }
  // Not an attempt: Redis is down, so a claim could not be made. Look again soon.
  const redisUp = await Promise.resolve().then(state.redisAvailable).catch(() => false);
  if (recoveryHalted(state)) return;
  if (!redisUp || starting || pendingClaim) {
    logRecoveryTransition(state, false);
    scheduleRecovery(state, RELAY_RECOVERY_CHECK_MS);
    return;
  }
  try {
    // A shard another consumer took: once its old consumer has closed and been
    // reported (stopOnLostShard runs inside the refresh), forget the claim and
    // claim again. The claim is SET NX, so a live owner keeps it.
    const lostState = shard?.lost ? shard : null;
    if (lostState) {
      await lostState.refreshing?.catch(() => {});
      if (recoveryHalted(state)) return;
      if (shard === lostState) shard = null;
    }
    await initializeAgentCommandRelayWorker({ recovery: true });
  } catch (err) {
    if (recoveryHalted(state)) return;
    logRecoveryTransition(state, false, err);
    state.failures += 1;
    const delay = state.backoffMs;
    state.backoffMs = Math.min(state.backoffMs * 2, RELAY_RECOVERY_MAX_BACKOFF_MS);
    scheduleRecovery(state, delay);
    return;
  }
  logRecoveryTransition(state, true);
  state.backoffMs = RELAY_RECOVERY_INITIAL_BACKOFF_MS;
  state.failures = 0;
  scheduleRecovery(state, RELAY_RECOVERY_CHECK_MS);
}

/**
 * With slots configured (#14533 round 3), keep this process's relay consumer
 * running: when it is not (its start failed, boot skipped it because Redis was
 * down, or another consumer took its shard), start it again, waiting 1 s, then
 * doubling up to 30 s between failed attempts, and only while Redis answers. A
 * lost shard is claimed again under the usual rule: SET NX, so a live owner is
 * never displaced. Logs once per transition; the state is the
 * `breeze_agent_command_relay_consumer_running` gauge.
 *
 * Without slots, or on a worker-role process, it does nothing and answers
 * false: the consumer's lifecycle is exactly what it was. Started by index.ts
 * after initializeWorkers(). Stopped by index.ts the moment shutdown begins
 * (stopAgentCommandRelayRecovery, round 4), and again, idempotently, by
 * shutdownAgentCommandRelayWorker(); a tick also refuses once `shuttingDown()`
 * answers true, so nothing is claimed or started in between.
 */
export function startAgentCommandRelayRecovery(options: {
  slotsConfigured: boolean;
  relayRole: boolean;
  /** Redis answers now. A live check: a consumer started while Redis is down would only wait for it. */
  redisAvailable: () => boolean | Promise<boolean>;
  /** Shutdown has begun. Default: never (tests, and a caller with no shutdown flag). */
  shuttingDown?: () => boolean;
}): boolean {
  if (!options.slotsConfigured || !options.relayRole || recovery) return false;
  const state: RelayRecovery = {
    stopped: false,
    timer: null,
    attempt: null,
    backoffMs: RELAY_RECOVERY_INITIAL_BACKOFF_MS,
    wasRunning: null,
    failures: 0,
    redisAvailable: options.redisAvailable,
    shuttingDown: options.shuttingDown ?? (() => false),
  };
  recovery = state;
  scheduleRecovery(state, 0);
  return true;
}

/** Settles when the stopped loop's in-flight attempt (if any) has. */
let recoveryStopping: Promise<void> | null = null;

/**
 * Stop the recovery loop (round 4): no attempt starts after this call returns,
 * synchronously. index.ts calls it as shutdown begins, beside the other stop
 * calls. The promise settles once an attempt already in flight has;
 * shutdownAgentCommandRelayWorker() awaits it before it shuts the consumer down.
 */
export function stopAgentCommandRelayRecovery(): Promise<void> {
  const state = recovery;
  if (state) {
    recovery = null;
    state.stopped = true;
    if (state.timer) clearTimeout(state.timer);
    const attempt = state.attempt?.catch(() => {}) ?? Promise.resolve();
    const stopping: Promise<void> = attempt.finally(() => {
      if (recoveryStopping === stopping) recoveryStopping = null;
    });
    recoveryStopping = stopping;
  }
  return recoveryStopping ?? Promise.resolve();
}
