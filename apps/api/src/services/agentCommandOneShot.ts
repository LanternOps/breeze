/**
 * Shared vocabulary of the one-shot command delivery (#12956 W03b, D6, B20).
 *
 * An unattended Wisp action is claimed once and delivered at most once, to
 * the exact connection named at claim time. Three functions carry it:
 *
 *   - `sendCommandToAgentOnce` (routes/agentWs.ts): the guarded local write.
 *   - `dispatchClaimedCommandOnce` (services/agentCommandRelay.ts): the
 *     producer, local or through a `relay-send-once` job on the bound
 *     instance's relay shard.
 *   - the `relay-send-once` branch of the relay consumer
 *     (jobs/agentCommandRelayWorker.ts).
 *
 * Only `services/wisp/unattendedDelivery.ts` calls them
 * (`oneShotDelivery.contract.test.ts`). Every other command keeps the
 * ordinary path (`dispatchCommandToAgent`, `relay-send`), recorded by
 * `commandDeliveryBaseline.test.ts`.
 *
 * Types, one constant and one pure function. This module imports nothing, so
 * both routes/agentWs.ts and services/agentCommandRelay.ts can import it
 * without a cycle, and the relay consumer can read the job name without
 * loading the relay module (whose unit tests mock it wholesale).
 */

/** BullMQ job name of a one-shot send on a relay shard. An older consumer refuses it without sending. */
export const RELAY_SEND_ONCE_JOB_NAME = 'relay-send-once';

/**
 * What the claim bound the delivery to. Carried unchanged from the claim to
 * the write; nothing on the way may replace it (no presence lookup, no
 * fallback to another connection).
 */
export interface OneShotBinding {
  agentId: string;
  /** The API instance whose process held the agent's socket at claim time. */
  instanceId: string;
  /** That socket's connection token (the token its presence lease carries). */
  connectionToken: string;
  /** Absolute epoch milliseconds. No write at or after it. */
  deadlineAt: number;
}

/**
 * One reading of PostgreSQL's clock, taken by the writer before its final
 * check (B20, B29). The binding's `deadlineAt` is database time, so the
 * writer bounds database time, never its own wall clock.
 */
export interface DatabaseClockReading {
  /** `clock_timestamp()` in epoch milliseconds, rounded up. */
  dbNowMs: number;
  /** `performance.now()` just BEFORE the read was issued. */
  readStartedAt: number;
}

/**
 * An upper bound on database time at `monotonicNow`: the reading plus all
 * local monotonic time since the read was ISSUED. The database took its
 * reading no earlier than that, so the bound never runs behind database time
 * (clock rates assumed equal). Wall-clock skew between this process and the
 * database does not enter it.
 */
export function databaseTimeUpperBound(reading: DatabaseClockReading, monotonicNow: number = performance.now()): number {
  return reading.dbNowMs + Math.max(0, monotonicNow - reading.readStartedAt);
}

/** Why a guarded write refused. Each is decided before any byte is written. */
export type OneShotNotSentReason =
  | 'no_connection'
  | 'token_mismatch'
  | 'parked'
  | 'untrusted'
  | 'deadline_passed'
  /** The delivery record (#14621) could not be written, so the frame was not. */
  | 'not_recorded';

/**
 * Why the socket-owning instance refused before its guarded write, from the
 * two reads that precede it (services/agentCommandOneShotGuard.ts):
 *
 *   - `lease_changed`: the agent's presence lease is absent or no longer names
 *     the bound instance and connection token (the agent reconnected,
 *     possibly on another instance, while the old socket stayed open).
 *   - `lease_unavailable`: the lease could not be read in time.
 *   - `clock_unavailable`: the database clock could not be read in time.
 */
export type OneShotGuardRefusal = 'lease_changed' | 'lease_unavailable' | 'clock_unavailable';

/** The answer of `sendCommandToAgentOnce`. */
export type OneShotWriteOutcome =
  | { outcome: 'written' }
  | { outcome: 'not_sent'; reason: OneShotNotSentReason | OneShotGuardRefusal }
  /** `ws.send` threw: a partial write may have happened. Never "not sent". */
  | { outcome: 'could_not_confirm'; reason: 'write_threw' };

/**
 * The answer of `dispatchClaimedCommandOnce`.
 *
 *   - `written`: this process wrote the frame to the bound local socket.
 *   - `not_sent`: refused before anything left this process (no write began,
 *     no enqueue was issued).
 *   - `could_not_confirm`: a write may have begun or an enqueue was issued.
 *     `relayReportedWrite` is true only when the bound instance acked `sent`;
 *     it is evidence, not confirmation, and every other ack (or none) is
 *     `false`. Non-delivery is never inferred from an ack.
 */
export type OneShotDeliveryOutcome =
  | { kind: 'written'; via: 'local' }
  | { kind: 'not_sent'; reason: string }
  | { kind: 'could_not_confirm'; reason: string; relayReportedWrite: boolean };

/** The payload of a `relay-send-once` job. */
export interface RelayOnceJobData {
  relayId: string;
  agentId: string;
  commandId: string;
  /** The bound instance; the job is enqueued on its shard only. */
  targetInstanceId: string;
  /** The binding's token, compared with the live connection at the write. */
  connectionToken: string;
  /** The binding's absolute deadline (epoch ms); also bound into the envelope's AAD. */
  deadlineAt: number;
  sealedCommand: string;
}

/**
 * What a `relay-send-once` consumer acks. The producer reads only whether the
 * status is `sent`; every answer is "could not confirm" on its side.
 */
export type RelayOnceAck =
  | { status: 'sent'; via: 'relay' }
  | { status: 'expired' }
  | { status: 'indeterminate'; reason: 'already_sent' | 'claim_held' }
  | { status: 'not_sent'; reason: OneShotNotSentReason | OneShotGuardRefusal | 'wrong_instance' | 'command_mismatch' }
  | { status: 'could_not_confirm'; reason: 'write_threw' }
  | { status: 'infrastructure_error'; message: string };
