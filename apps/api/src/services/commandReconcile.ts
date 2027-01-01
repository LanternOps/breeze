/**
 * Command reconcile, the server's decisions (#14621, spec §4.3 and §6): which
 * commands an agent is asked about, when its "I never accepted this" is
 * believed, and the one re-send or early failure that follows. The frames and
 * their fencing are routes/agentWsReconcile.ts.
 *
 * A command must never run twice, so every doubt leaves the row as it is: it
 * stays `sent` and the reaper fails it at its deadline, as without reconcile.
 */
import { and, asc, eq, inArray, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { RECONCILE_LIMITS, type ReconcileHello } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { neverAutoPrepare } from '../db/autoPrepare';
import { deviceCommands, devices, organizations } from '../db/schema';
import { verifyOneShotLease } from './agentCommandOneShotGuard';
import { dispatchCommandToAgent, type DispatchOutcome } from './agentCommandRelay';
import { ANONYMOUS_ACTOR_ID } from './auditEvents';
import { createAuditLogAsync } from './auditService';
import { applyAutomationActionTerminal } from './automationActionResults';
import { partitionClaimable } from './commandClaimEligibility';
import { preparePayloadForRedelivery } from './commandDelivery';
import { withinDeliveryDeadline } from './commandDispatch';
import { recordedUnderClaim, sessionEndedBefore, type DeliveryEvidence } from './commandDeliveryRecord';
import { commandIncarnationAcceptedForCallerCondition } from './commandIncarnation';
import {
  COMMAND_RECONCILE_POLICY_REGISTRY,
  reconcilePolicyFor,
  typesSupersedingRedelivery,
} from './commandReconcilePolicy';
import type { ReconcileOutcome } from './commandReconcileMetrics';
import { commandReconcileEnabledForOrg } from './commandReconcileRollout';
import { isQueuedBefore } from './commandOlderInFlight';
import { reconcileResendQueue } from './commandReconcileBudget';
import { earlierFollowUps } from './commandResultFollowUp';
import { getCommandTimeoutMs } from './commandTimeouts';
import { INSTANCE_ID } from './instanceIdentity';
import { decryptCommandForDelivery, terminalPayloadErasureSet, toAgentCommandFrame } from './sensitiveCommandPayload';
import { captureException } from './sentry';

/** The connection an agent is asked on: who it authenticated as, and which socket it is. */
export interface ReconcileConnection {
  readonly agentId: string;
  readonly deviceId: string;
  readonly orgId: string;
  readonly installIncarnation: number;
  readonly connectionToken: string;
  /** Its presence epoch, or null while Redis has not given one. */
  epoch(): number | null;
}

export interface ReconcileRow {
  readonly id: string;
  readonly type: string;
  /** The claim this is about. A row that was claimed again since is another case. */
  readonly executedAt: Date;
  /** The time by which it was to be delivered, if it has one. A second delivery keeps to it. */
  readonly deliverBy: Date | null;
}

const ASKED_TYPES = Object.keys(COMMAND_RECONCILE_POLICY_REGISTRY)
  .filter((type) => COMMAND_RECONCILE_POLICY_REGISTRY[type] !== 'leave');

/** A restart of a patch job has its own recovery, `releaseStrandedPatchRestart`, which needs the row `sent`. */
const notPatchRestart = (): SQL =>
  or(ne(deviceCommands.type, 'schedule_reboot'), sql`${deviceCommands.payload}->>'patchJobId' IS NULL`)!;

/** Still the delivery that was asked about: not answered, cancelled, timed out, released, claimed again or already re-sent. */
const unresolved = (): SQL => and(
  eq(deviceCommands.status, 'sent'),
  eq(deviceCommands.targetRole, 'agent'),
  isNull(deviceCommands.redeliveredAt),
)!;

/**
 * The open commands of these connections' devices that may be asked about, by
 * device, oldest first and at most `limit` for each. One statement, one probe of
 * the open-rows partial index per device. A row is the connection's only if the
 * device is still the one it authenticated as: identity, install and
 * organization, as a claim checks them.
 */
export async function selectReconcileRows(
  connections: readonly ReconcileConnection[],
  /** `quietSince`: only claims older than this with no progress reported since (the sweep). */
  opts: { limit: number; quietSince?: Date },
): Promise<Map<string, ReconcileRow[]>> {
  if (connections.length === 0) return new Map();
  const byDevice = new Map(connections.map((connection) => [connection.deviceId, connection]));
  const open = db
    .select({ id: deviceCommands.id, type: deviceCommands.type, executedAt: deviceCommands.executedAt, deliverBy: deviceCommands.deliverBy })
    .from(deviceCommands)
    .where(and(
      eq(deviceCommands.deviceId, devices.id),
      unresolved(),
      inArray(deviceCommands.type, ASKED_TYPES),
      notPatchRestart(),
      sql`${deviceCommands.executedAt} IS NOT NULL`,
      sql`COALESCE(${deviceCommands.deviceIncarnation}, 1) = ${devices.installIncarnation}`,
      or(isNull(deviceCommands.submittedOrgId), eq(deviceCommands.submittedOrgId, devices.orgId)),
      opts.quietSince
        ? and(
            lt(deviceCommands.executedAt, opts.quietSince),
            sql`(${deviceCommands.progressAt} IS NULL OR ${deviceCommands.progressAt} < ${deviceCommands.executedAt} AT TIME ZONE 'UTC')`,
          )
        : undefined,
    ))
    .orderBy(asc(deviceCommands.executedAt))
    .limit(opts.limit)
    .as('open_commands');
  // #13913: never automatically prepared. `status` is bound, and only a custom
  // plan can prove idx_device_commands_device_open usable for it.
  const rows = await runOutsideDbContext(() => withSystemDbAccessContext(() => neverAutoPrepare(db
    .select({
      deviceId: devices.id,
      agentId: devices.agentId,
      orgId: devices.orgId,
      installIncarnation: devices.installIncarnation,
      id: open.id,
      type: open.type,
      executedAt: open.executedAt,
      deliverBy: open.deliverBy,
    })
    .from(devices)
    .innerJoinLateral(open, sql`true`)
    .where(inArray(devices.id, [...byDevice.keys()]))), 'commandReconcile.select'));

  const found = new Map<string, ReconcileRow[]>();
  for (const { deviceId, agentId, orgId, installIncarnation, id, type, executedAt, deliverBy } of rows) {
    const connection = byDevice.get(deviceId)!;
    if (agentId !== connection.agentId || orgId !== connection.orgId || installIncarnation !== connection.installIncarnation) continue;
    const own = found.get(deviceId) ?? [];
    own.push({ id, type, executedAt: executedAt!, deliverBy });
    found.set(deviceId, own);
  }
  return found;
}

/**
 * Whether a "never accepted" from this agent would prove that the command was
 * lost (spec §4.3). `in_flight`: a delivery may still arrive; ask in `waitMs`.
 * `unproven`: it never will on this connection.
 */
export type Belief = { kind: 'proof' } | { kind: 'in_flight'; waitMs: number } | { kind: 'unproven' };

export function beliefInNeverAccepted(
  row: Pick<ReconcileRow, 'id' | 'executedAt'>,
  hello: Pick<ReconcileHello, 'sessionId' | 'lineage'>,
  epoch: number | null,
  evidence: DeliveryEvidence,
): Belief {
  const unproven: Belief = { kind: 'unproven' };
  const after = (atMs: number): Belief => {
    const waitMs = atMs + RECONCILE_LIMITS.inFlightWindowMs - evidence.nowMs;
    return waitMs > 0 ? { kind: 'in_flight', waitMs } : { kind: 'proof' };
  };
  const deliveries = evidence.deliveries.get(row.id.toLowerCase());
  // Rule 1: every delivery is on record, this claim's among them, and none went to an unknown session.
  if (!deliveries || !recordedUnderClaim(deliveries, row.executedAt)) {
    // A claim is committed before its delivery is recorded, so a young one may be about to be.
    const young = after(row.executedAt.getTime());
    return young.kind === 'in_flight' ? young : unproven;
  }
  const own = hello.sessionId.toLowerCase();
  const lineage = new Set(hello.lineage.map((id) => id.toLowerCase()));
  const lastBySession = new Map<string, number>();
  for (const { sessionId, atMs } of deliveries) {
    // Rule 2: every session that got it opened the store that answers.
    if (sessionId === null || !lineage.has(sessionId)) return unproven;
    lastBySession.set(sessionId, Math.max(atMs, lastBySession.get(sessionId) ?? -Infinity));
  }
  // Rule 3: any other session had ended before this connection. One that may be alive may be running it.
  for (const [sessionId, lastDeliveryAtMs] of lastBySession) {
    if (sessionId !== own && !sessionEndedBefore(evidence.sessions.get(sessionId) ?? {}, epoch, lastDeliveryAtMs)) return unproven;
  }
  // Rule 4: nothing is still on its way.
  return after(Math.max(...lastBySession.values()));
}

const RESEND_MIN_REMAINING_MS = 60_000;

/**
 * Whether it may still be delivered, with a fair part of the command's own time
 * left to run: a minute, or a tenth of it.
 */
export function hasTimeForResend(row: ReconcileRow, payload: unknown, nowMs: number = Date.now()): boolean {
  if (row.deliverBy !== null && row.deliverBy.getTime() <= nowMs) return false;
  const fields = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  const timeoutMs = getCommandTimeoutMs(row.type, fields);
  return row.executedAt.getTime() + timeoutMs - nowMs >= Math.max(RESEND_MIN_REMAINING_MS, timeoutMs / 10);
}

/**
 * Whether asking about the row can lead anywhere. An ask is not free: an agent
 * that never accepted a command gives it up for good when it says so, and a
 * later ask gets no usable answer. So nothing is asked that could not be acted on.
 */
export function worthAsking(row: ReconcileRow, nowMs: number = Date.now()): boolean {
  return reconcilePolicyFor(row.type) === 'fail_fast' || hasTimeForResend(row, null, nowMs);
}

/** The row as the agent was asked about it, still owned by the install and organization that answered. */
const sameDelivery = (row: ReconcileRow, connection: ReconcileConnection): SQL => and(
  eq(deviceCommands.id, row.id),
  eq(deviceCommands.deviceId, connection.deviceId),
  unresolved(),
  eq(deviceCommands.executedAt, row.executedAt),
  commandIncarnationAcceptedForCallerCondition(connection),
  sql`EXISTS (SELECT 1 FROM ${devices} WHERE ${devices.id} = ${deviceCommands.deviceId}
    AND ${devices.agentId} = ${connection.agentId} AND ${devices.orgId} = ${connection.orgId})`,
)!;

/**
 * No newer command of these types exists that the agent has, or will get. An
 * older one arriving after it would undo it. One probe of a partial index that
 * leads with device and type: idx_device_commands_latest_wins, or for
 * set_log_level idx_device_commands_keep_newest. A type that joins these needs
 * one too (commandReconcilePlans.integration.test.ts).
 */
function notSuperseded(types: readonly string[]): SQL {
  const newer = alias(deviceCommands, 'newer');
  return sql`NOT EXISTS (SELECT 1 FROM ${deviceCommands} AS "newer" WHERE ${and(
    eq(newer.deviceId, deviceCommands.deviceId),
    inArray(newer.type, [...types]),
    // Follows from the line after it, and is there for the index: that one cannot be a bound of the probe.
    sql`${newer.createdAt} >= ${deviceCommands.createdAt}`,
    isQueuedBefore(deviceCommands, newer),
    // One that ended without ever being claimed never went out.
    sql`(${newer.status} IN ('pending', 'sent') OR ${newer.executedAt} IS NOT NULL)`,
  )})`;
}

/**
 * Take the row's one re-send. The deadline does not move: `executed_at` stays.
 * Only one caller ever wins, and none once the row was answered, cancelled,
 * timed out, claimed again or replaced by a newer command.
 */
async function takeRedelivery(row: ReconcileRow, connection: ReconcileConnection, payload: unknown): Promise<boolean> {
  if (!commandReconcileEnabledForOrg(connection.orgId) || !hasTimeForResend(row, payload)) return false;
  const superseding = typesSupersedingRedelivery(row.type);
  // #13913: never automatically prepared. The types are bound, and only a custom
  // plan can prove the partial index of `notSuperseded` usable for them.
  const taken = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    // Locked first: an update that waits for the row does not read the clock again.
    await db.select({ id: deviceCommands.id }).from(deviceCommands).where(eq(deviceCommands.id, row.id)).for('no key update');
    return neverAutoPrepare(db
      .update(deviceCommands)
      .set({ redeliveredAt: sql`now()` })
      .where(and(
        sameDelivery(row, connection),
        withinDeliveryDeadline(),
        superseding.length > 0 ? notSuperseded(superseding) : undefined,
      ))
      .returning({ id: deviceCommands.id }));
  }, 'commandReconcile.takeRedelivery'));
  return taken.length === 1;
}

type Frame = { id: string; type: string; payload: Record<string, unknown> };

/**
 * The command as it would be delivered now, or why it may not be: the claim's
 * own eligibility (organization, trust, requester, holds) is asked again, and the
 * payload prepared as for any delivery. Nothing here releases the claim: a
 * released row would go out with the next heartbeat as the original, on top of
 * the re-send. `check_failed`: the eligibility could not be read, which is
 * neither a yes nor a no.
 */
async function prepareRedelivery(row: ReconcileRow, connection: ReconcileConnection): Promise<Frame | 'changed' | 'not_eligible' | 'check_failed'> {
  return runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const [found] = await db
      .select({ command: deviceCommands, device: devices, orgType: organizations.type })
      .from(deviceCommands)
      .innerJoin(devices, eq(devices.id, deviceCommands.deviceId))
      .innerJoin(organizations, eq(organizations.id, devices.orgId))
      .where(sameDelivery(row, connection))
      .limit(1);
    if (!found) return 'changed';
    const { command, device, orgType } = found;
    // It cancels only rows that are `pending`, so for this one it only answers.
    const { claimable, cancelled, held } = await db.transaction((tx) => partitionClaimable(tx, {
      id: device.id, orgId: device.orgId, status: device.status, orgType,
      installIncarnation: device.installIncarnation, osType: device.osType, agentVersion: device.agentVersion,
    }, [command]));
    if (held[0]?.reason === 'eligibility_check_failed') return 'check_failed'; // logged there
    if (claimable.length === 0) {
      console.warn(`[commandReconcile] command ${row.id} may not be delivered any more: ${cancelled[0]?.reason ?? held[0]?.reason}`);
      return 'not_eligible';
    }
    // Both of these log why they fail.
    const payload = await preparePayloadForRedelivery(
      command.type,
      command.payload && typeof command.payload === 'object' && !Array.isArray(command.payload) ? command.payload as Record<string, unknown> : {},
      { commandId: command.id, deviceId: device.id, type: command.type, claimedAt: command.executedAt },
    );
    const deliverable = payload && decryptCommandForDelivery({ id: command.id, type: command.type, deviceId: device.id, payload });
    return deliverable ? toAgentCommandFrame(deliverable) : 'not_eligible';
  }, 'commandReconcile.prepareRedelivery'));
}

/**
 * Deliver a command once more on the connection that proved it lost, and only
 * there. Its delivery is recorded, then the row's one re-send is taken, then the
 * frame is written with nothing in between: a cancel, a result, the reaper or a
 * newer command that got there first means nothing is sent. When the write does
 * not happen after that, the row keeps its mark and ends at its deadline.
 * `check_failed`: nothing was recorded, taken or sent, so the caller may try again.
 */
export async function resendOnce(
  row: ReconcileRow,
  connection: ReconcileConnection,
  answered: { requestId: string; storeId: string },
): Promise<ReconcileOutcome> {
  // The turn is waited for first: everything below is then as fresh as it can be.
  const timeLeftMs = row.executedAt.getTime() + getCommandTimeoutMs(row.type, null) - Date.now();
  if (!(await reconcileResendQueue.take(timeLeftMs))) return 'over_budget';
  await earlierFollowUps(connection.agentId);
  const frame = await prepareRedelivery(row, connection).catch((err: unknown) => {
    // No Sentry: with the database down, every row of every connection comes here, at each try.
    console.error(`[commandReconcile] whether command ${row.id} may be sent again could not be read:`, err);
    return 'check_failed' as const;
  });
  if (typeof frame === 'string') return frame;
  // Both are asked once more with the row; here they still have their own outcome.
  if (!commandReconcileEnabledForOrg(connection.orgId)) return notWritten(row, 'the switch is off');
  if (!hasTimeForResend(row, frame.payload)) return 'over_budget';
  // The answer was fenced against the lease; the wait since makes that stale.
  const lease = await verifyOneShotLease(connectionLease(connection));
  if (lease !== 'holds') return notWritten(row, lease);

  // Not set when the row was never asked, or its answer failed or came too late.
  const mark: { taken?: boolean } = {};
  const { status } = await dispatchCommandToAgent(connection.agentId, { ...frame, redeliveryOf: answered.requestId }, {
    recordUnder: row.executedAt,
    only: {
      connectionToken: connection.connectionToken,
      confirm: async () => (mark.taken = await takeRedelivery(row, connection, frame.payload)),
    },
  });
  if (!mark.taken) return mark.taken === false ? 'changed' : notWritten(row, status);
  await auditReconcile('device_command.redelivered', row, connection, answered.storeId, REDELIVERED[status]);
  if (status === 'sent') return 'resent';
  return status === 'indeterminate' ? 'unconfirmed' : notWritten(row, `${status}, after its one re-send was taken`);
}

function notWritten(row: ReconcileRow, why: string): 'not_written' {
  console.warn(`[commandReconcile] command ${row.id} was not sent again (${why}); it ends at its deadline`);
  return 'not_written';
}

const REDELIVERED: Record<DispatchOutcome['status'], 'yes' | 'no' | 'unknown'> = {
  sent: 'yes', indeterminate: 'unknown',
  offline: 'no', expired: 'no', owner_mismatch: 'no', infrastructure_error: 'no',
};

export const connectionLease = (connection: ReconcileConnection) =>
  ({ agentId: connection.agentId, instanceId: INSTANCE_ID, connectionToken: connection.connectionToken });

/** `device_commands.result.status` of a command the agent proved it never got and must not get late. */
export const NOT_RECEIVED_RESULT_STATUS = 'not_received';
const NOT_RECEIVED_MESSAGE =
  'The device never received this command because its connection dropped. It was not sent again: a late restart or shutdown could interrupt someone.';

/** Fail a command that must not run late, now instead of at its deadline. The agent has given it up, so no result can follow. */
export async function failNotReceived(
  row: ReconcileRow,
  connection: ReconcileConnection,
  answered: { storeId: string },
): Promise<ReconcileOutcome> {
  const completedAt = new Date();
  const [failed] = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
    .update(deviceCommands)
    .set({
      status: 'failed',
      completedAt,
      result: { status: NOT_RECEIVED_RESULT_STATUS, reason: 'agent_never_accepted', error: NOT_RECEIVED_MESSAGE },
      ...terminalPayloadErasureSet(),
    })
    .where(and(sameDelivery(row, connection), notPatchRestart()))
    .returning({ payload: deviceCommands.payload }), 'commandReconcile.failNotReceived'));
  if (!failed) return 'changed';

  await auditReconcile('device_command.not_received', row, connection, answered.storeId, 'no');
  // The records that own the command, as the reaper does it for one that was never
  // delivered. The row is final, so nothing comes back for these: one that fails
  // must not take the other with it.
  const end = async (owner: string, work: () => Promise<unknown>): Promise<void> => {
    try {
      await work();
    } catch (err) {
      console.error(`[commandReconcile] ${row.type} command ${row.id} of device ${connection.deviceId} failed as not received, but not its ${owner}:`, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  };
  await end('automation action', () => applyAutomationActionTerminal({
    source: 'command', commandId: row.id, terminalStatus: 'failed', error: NOT_RECEIVED_MESSAGE, completedAt,
  }));
  await end('owning records', async () => {
    const { propagateTimedOutDeviceCommand } = await import('../jobs/staleCommandReaper');
    await runOutsideDbContext(() => withSystemDbAccessContext(() => propagateTimedOutDeviceCommand({
      commandId: row.id,
      payload: failed.payload as Record<string, unknown> | null,
      errorMsg: NOT_RECEIVED_MESSAGE,
      completedAt,
      kind: 'expired',
      endKind: 'no_answer',
      commandType: row.type,
      deviceId: connection.deviceId,
    }), 'commandReconcile.propagateNotReceived'));
  });
  return 'not_received';
}

/** One entry per re-send and per early failure (spec §6.4). Never rejects: a failed write is retried by the audit service. */
async function auditReconcile(
  action: 'device_command.redelivered' | 'device_command.not_received',
  row: ReconcileRow,
  connection: ReconcileConnection,
  storeId: string,
  delivered: 'yes' | 'no' | 'unknown',
): Promise<void> {
  await createAuditLogAsync({
    orgId: connection.orgId,
    actorType: 'system',
    actorId: ANONYMOUS_ACTOR_ID,
    action,
    resourceType: 'device_command',
    resourceId: row.id,
    resourceName: row.type,
    details: {
      deviceId: connection.deviceId,
      commandType: row.type,
      firstSentAt: row.executedAt.toISOString(),
      reason: 'agent_never_accepted',
      storeId,
      delivered,
    },
    result: action === 'device_command.redelivered' && delivered === 'yes' ? 'success' : 'failure',
  });
}
