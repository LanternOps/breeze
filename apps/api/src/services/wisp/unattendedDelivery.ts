/**
 * Wisp autonomy ladder W03b (#12956; plan D5, D6, D7, D11; wave map C11 "The
 * claim", C7 "Disposition"): delivering ONE unattended Wisp service restart
 * that the decision authorised (`decided_via = 'policy'`,
 * `wisp_unattended_reason = 'authorized'`).
 *
 * The `intent_approved` consumer (`jobs/intentReleaseWorker.ts`) routes such a
 * row here; the generic release never runs it.
 *
 * 1. **Availability off** withdraws the attempt in one small system
 *    transaction (`availability:off`).
 * 2. **The claim**, transaction L (system scope, its own connection): the row
 *    is read unlocked to learn its run's grant and its scope device, then the
 *    locks are taken in the one order every Wisp writer uses: the operation
 *    lock, the exposure lock, the kill row `FOR SHARE`, the grant `FOR SHARE`,
 *    the device `FOR KEY SHARE`, the intent `FOR UPDATE`. Nothing is written
 *    unless the locked row is still an authorised, unbound attempt.
 * 3. The **last check** (`evaluateWispUnattended`, phase `last_check`) against
 *    the locked kill row, the decision's promotion, its kill epoch and its own
 *    reservation.
 * 4. The **release checks** on L (`revalidateWispUnattendedRelease`): every
 *    read joins L, the guardrails get the locked kill row, nothing reads a
 *    cache or opens a context of its own.
 * 5. The **presence lease** of the device's agent, bounded to 500 ms, and the
 *    absolute deadline (database clock + 15 s) the binding carries.
 * 6. The **command**, in a nested transaction (a savepoint): the insert with
 *    the remote-tools decision resolved uncached on L, the delivery claim
 *    (`pending -> sent`), then the binding statement, which must match
 *    exactly one row while the release lease (`release_by`) is still open.
 * 7. Any refusal withdraws the attempt (`approved -> cancelled`,
 *    `wisp_withdrawn:<reason>`; the reservation stays) and commits with no
 *    command row. A pass commits the binding: **this commit is the claim.**
 *    A fault (any other throw) rolls L back entirely: nothing is written, no
 *    command is left, and the job is retried; a retry after the release lease
 *    closed withdraws `lease_expired`.
 * 8. After the commit, one guarded send (`dispatchClaimedCommandOnce`):
 *    - `not_sent`: one system transaction under the operation lock cancels
 *      the unwritten command; when it was still unwritten the attempt ends
 *      `failed`, `not_dispatched`, `wisp_not_delivered`. When a result had
 *      already landed, that result is honoured instead;
 *    - `written` / `could_not_confirm`: wait for the device's answer, then the
 *      release's own terminal tail (`completeReleasedIntent`): an accepted
 *      `completed` is `dispatched` with the fix watch, an accepted `failed` is
 *      a dispatched failure, no answer is `indeterminate` (which blocks the
 *      operation until someone reviews it).
 *
 * Redelivery after a committed claim finds the row `executing` and does
 * nothing. Database time decides every boundary.
 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import {
  WISP_NOT_DELIVERED_ERROR_CODE,
  WISP_UNATTENDED_AUTHORIZED,
  wispWithdrawnErrorCode,
  type WispWithdrawalReason,
} from '@breeze/shared';
import { wispActingAvailability } from '../../config/env';
import {
  db,
  hasDbAccessContext,
  runOutsideDbContext,
  withDbTransaction,
  withSystemDbAccessContext,
} from '../../db';
import { actionIntents, type ActionIntent } from '../../db/schema/actionIntents';
import { deviceCommands } from '../../db/schema';
import { revalidateWispUnattendedRelease } from '../actionIntents/revalidateRelease';
import { aiInsertQueuedCommandInTransaction, RawNetworkIsolationCommandError } from '../aiDispatch';
import { checkAiRemoteToolsPolicyUncached, RemoteToolsDisabledByPolicyError } from '../aiRemoteToolsPolicy';
import { readAgentPresence } from '../agentPresence';
import { dispatchClaimedCommandOnce } from '../agentCommandRelay';
import { publishIntentTerminalOutbox } from '../aiOperator/taskOutbox';
import type { OneShotBinding, OneShotDeliveryOutcome } from '../agentCommandOneShot';
import { claimPendingCommandForDelivery } from '../commandDispatch';
import {
  cancelUnwrittenCommand,
  terminalCommandAgentStatus,
  waitForCommandResult,
  type CommandQueueTx,
  type DeviceCommandReport,
} from '../commandQueue';
import { ParkedDeviceCommandRefusedError } from '../unassignedPool/deliveryEligibility';
import { wispOperationLockKey } from './effectIdentity';
import { evaluateWispUnattended, WISP_UNATTENDED_OP_KEY, type WispUnattendedConsent } from './unattendedEligibility';

/** The command an unattended restart sends: the same type and payload the `manage_services` handler sends. */
const COMMAND_TYPE = 'restart_service';
const COMMAND_TIMEOUT_SECONDS = 30;
/** How long the device's answer is waited for after the send, as the handler waits. */
const RESULT_WAIT_MS = 30_000;
/** The presence read is bounded; a slow or failed read is `device:offline`. */
const PRESENCE_TIMEOUT_MS = 500;

export type WispUnattendedDeliveryResult =
  /** Nothing to do: not an authorised, unbound attempt (already claimed, ended, or not one of ours). */
  | { outcome: 'not_applicable' }
  /** Withdrawn before anything was sent; no command row exists. */
  | { outcome: 'withdrawn'; reason: WispWithdrawalReason }
  /** Claimed, refused before anything left this process; the command was cancelled. */
  | { outcome: 'not_sent' }
  /** Claimed and handed off (or a result had already landed); the attempt was ended from the command's state. */
  | { outcome: 'settled'; delivery: OneShotDeliveryOutcome['kind'] | 'result_present' };

/**
 * TEST-ONLY pause and fault points. Production never sets them:
 * `__setWispDeliveryTestHooks` refuses outside the test runner.
 */
export interface WispDeliveryTestHooks {
  /** Inside the nested transaction, after the delivery claim, before the binding statement. */
  beforeBind?: (intentId: string) => Promise<void> | void;
  /** After the binding statement, before L commits (a throw here is a commit that fails). */
  afterBind?: (intentId: string) => Promise<void> | void;
  /** After L committed, before the send (a throw here is a crash after the claim). */
  afterCommit?: (intentId: string) => Promise<void> | void;
  /** The wait for the device's answer, in ms. */
  resultWaitMs?: number;
}

let testHooks: WispDeliveryTestHooks = {};

export function __setWispDeliveryTestHooks(hooks: WispDeliveryTestHooks): void {
  if (process.env.VITEST !== 'true') {
    throw new Error('__setWispDeliveryTestHooks is for the test runner only');
  }
  testHooks = hooks;
}

/** A refusal inside the claim: the nested transaction rolls back and the attempt is withdrawn. */
class WispWithdrawal extends Error {
  constructor(readonly reason: WispWithdrawalReason) {
    super(`withdrawn: ${reason}`);
  }
}

async function rowsOf<T>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from((await db.execute(statement)) as unknown as Iterable<T>);
}

function opLock(orgId: string, opKey: string) {
  return db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${wispOperationLockKey(orgId, opKey)}, 0))`);
}

/**
 * `approved -> cancelled` with the withdrawal code, on the ambient system
 * transaction, only while the attempt is still an unbound policy attempt. The
 * terminal outbox row (`intent_cancelled`) commits with it. The reservation is
 * kept. Returns whether the row moved.
 */
export async function withdrawWispAttempt(intent: Pick<ActionIntent, 'id' | 'orgId'>, reason: WispWithdrawalReason): Promise<boolean> {
  const moved = await rowsOf<{ id: string; task_id: string | null; requesting_flow_run_id: string | null }>(sql`
    UPDATE action_intents
       SET status = 'cancelled',
           error_code = ${wispWithdrawnErrorCode(reason)}
     WHERE id = ${intent.id}
       AND status = 'approved'
       AND wisp_command_id IS NULL
       AND decided_via = 'policy'
    RETURNING id, task_id, requesting_flow_run_id`);
  const row = moved[0];
  if (!row) return false;
  // The shared terminal publisher every terminal writer uses (outbox row,
  // flow-run wake and task outbox when the intent has them).
  await publishIntentTerminalOutbox(db, {
    id: intent.id,
    orgId: intent.orgId,
    taskId: row.task_id,
    requestingFlowRunId: row.requesting_flow_run_id,
  }, 'intent_cancelled');
  return true;
}

/**
 * The binding statement: the claim of the attempt, bound to its command, only
 * while the release lease is open by the statement's own clock. Exactly one
 * row, or the lease expired (or another writer moved the row).
 */
async function bindAttempt(intentId: string, commandId: string): Promise<boolean> {
  const bound = await rowsOf<{ id: string }>(sql`
    UPDATE action_intents
       SET status = 'executing',
           execution_started_at = clock_timestamp(),
           wisp_command_id = ${commandId}
     WHERE id = ${intentId}
       AND status = 'approved'
       AND release_by > clock_timestamp()
    RETURNING id`);
  return bound.length === 1;
}

function withdrawalReasonOf(err: unknown): WispWithdrawalReason | null {
  if (err instanceof WispWithdrawal) return err.reason;
  // The remote-tools policy, a parked device and the raw-isolation refusal are
  // refusals of the command before it exists, never faults.
  if (
    err instanceof RemoteToolsDisabledByPolicyError
    || err instanceof ParkedDeviceCommandRefusedError
    || err instanceof RawNetworkIsolationCommandError
  ) {
    return 'release:other';
  }
  return null;
}

/** The device's presence lease, or null when absent, unreadable or slower than the bound. */
async function readPresenceBounded(agentId: string): Promise<{ instanceId: string; connectionToken: string } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readAgentPresence(agentId).catch(() => null),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), PRESENCE_TIMEOUT_MS); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type ClaimResult =
  | { kind: 'none' }
  | { kind: 'withdrawn'; reason: WispWithdrawalReason }
  | {
    kind: 'claimed';
    intent: ActionIntent;
    opKey: string;
    binding: OneShotBinding;
    commandId: string;
    payload: Record<string, unknown>;
  };

/** Transaction L. Runs on the ambient system transaction the caller opened. */
async function claimOnL(intentId: string): Promise<ClaimResult> {
  // The unlocked read: which grant and which device to lock.
  const [route] = await rowsOf<{ org_id: string; wisp_op_key: string | null; scope_device_id: string | null; grant_id: string | null }>(sql`
    SELECT a.org_id, a.wisp_op_key, a.scope_device_id, r.grant_id
      FROM action_intents a
      LEFT JOIN ai_agent_runs r ON r.id = a.requesting_agent_run_id
     WHERE a.id = ${intentId}`);
  if (!route) return { kind: 'none' };
  const orgId = route.org_id;
  const opKey = route.wisp_op_key ?? WISP_UNATTENDED_OP_KEY;

  // The locks, in the one order every Wisp writer takes them.
  await opLock(orgId, opKey);
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ai-exposure:${orgId}`}, 0))`);
  const [kill] = await rowsOf<{ killed: boolean; epoch: string }>(sql`
    SELECT killed, epoch::text AS epoch FROM ai_kill_state WHERE id = 'global' FOR SHARE`);
  // No kill row reads as engaged, as the decision reads it.
  const killRow = kill ? { killed: kill.killed, epoch: kill.epoch } : { killed: true, epoch: '-1' };
  if (route.grant_id) {
    await db.execute(sql`SELECT id FROM wisp_grants WHERE id = ${route.grant_id} FOR SHARE`);
  }
  const [device] = route.scope_device_id
    ? await rowsOf<{ id: string; org_id: string; agent_id: string | null }>(sql`
        SELECT id, org_id, agent_id FROM devices WHERE id = ${route.scope_device_id} FOR KEY SHARE`)
    : [];
  const [intent] = await db.select().from(actionIntents).where(eq(actionIntents.id, intentId)).for('update');
  if (!intent) return { kind: 'none' };

  if (
    intent.status !== 'approved'
    || intent.decidedVia !== 'policy'
    || intent.wispUnattendedReason !== WISP_UNATTENDED_AUTHORIZED
    || intent.wispCommandId !== null
    || intent.triggerKind !== 'wisp_assessment'
  ) {
    return { kind: 'none' };
  }

  const withdraw = async (reason: WispWithdrawalReason): Promise<ClaimResult> =>
    ((await withdrawWispAttempt(intent, reason)) ? { kind: 'withdrawn', reason } : { kind: 'none' });

  if (!device || intent.scopeDeviceId === null || device.id !== intent.scopeDeviceId) return withdraw('claim:scope_mismatch');
  if (device.org_id !== intent.orgId || orgId !== intent.orgId) return withdraw('claim:org_mismatch');

  // The last check, against what this transaction locked.
  const evaluation = await evaluateWispUnattended(intent, 'last_check', {
    killRow,
    decisionPromotionId: intent.wispDecisionPromotionId,
    decisionKillEpoch: intent.policyKillEpoch,
    ownReservationId: intent.policyReservationId,
  });
  if (!evaluation.ok) return withdraw(evaluation.reason);
  const consent: WispUnattendedConsent = evaluation.consent;

  // The existing release checks, on this transaction, with the consent.
  const release = await revalidateWispUnattendedRelease(intent, consent, killRow);
  if (!release.ok) return withdraw(release.reason);

  // Presence: the binding's connection and the absolute deadline.
  if (!device.agent_id) return withdraw('device:offline');
  const presence = await readPresenceBounded(device.agent_id);
  if (!presence) return withdraw('device:offline');
  const [clock] = await rowsOf<{ now: string; deadline_ms: string }>(sql`
    SELECT c.t AS now, floor(extract(epoch FROM c.t + interval '15 seconds') * 1000)::bigint::text AS deadline_ms
      FROM (SELECT clock_timestamp() AS t) c`);
  const binding: OneShotBinding = {
    agentId: device.agent_id,
    instanceId: presence.instanceId,
    connectionToken: presence.connectionToken,
    deadlineAt: Number(clock!.deadline_ms),
  };

  // The remote-tools policy, uncached, on this transaction.
  const remoteToolsDecision = await checkAiRemoteToolsPolicyUncached(consent.deviceId, COMMAND_TYPE);
  const commandId = randomUUID();
  const payload = { name: consent.dispatchName, timeoutSeconds: COMMAND_TIMEOUT_SECONDS };

  try {
    await withDbTransaction(async () => {
      await aiInsertQueuedCommandInTransaction(
        { kind: 'ai_agent', agentRunId: consent.runId },
        db as unknown as CommandQueueTx,
        {
          id: commandId,
          deviceId: consent.deviceId,
          type: COMMAND_TYPE,
          payload,
          createdBy: null,
          submittedOrgId: intent.orgId,
        },
        { remoteToolsDecision },
      );
      const claimed = await claimPendingCommandForDelivery(commandId, new Date(clock!.now));
      if (claimed.status !== 'claimed' || claimed.agentId !== binding.agentId) throw new WispWithdrawal('claim:not_claimed');
      await testHooks.beforeBind?.(intentId);
      if (!(await bindAttempt(intentId, commandId))) throw new WispWithdrawal('lease_expired');
    });
  } catch (err) {
    const reason = withdrawalReasonOf(err);
    // A fault: rethrown, so L rolls back whole (no command, no write).
    if (reason === null) throw err;
    return withdraw(reason);
  }
  await testHooks.afterBind?.(intentId);
  return { kind: 'claimed', intent, opKey, binding, commandId, payload };
}

/** The DeviceCommandReport and the tool-shaped result body for a command row. */
function reportOf(row: {
  id: string;
  status: string;
  result: unknown;
  provenance: 'agent_result' | 'server_outcome';
}): { report: DeviceCommandReport; rawResult: string } {
  const agentStatus = row.provenance === 'agent_result' ? terminalCommandAgentStatus(row) : null;
  const report: DeviceCommandReport = {
    provenance: agentStatus ? 'agent_result' : 'server_outcome',
    status: agentStatus ?? 'failed',
    commandId: row.id,
  };
  const result = row.result && typeof row.result === 'object' && !Array.isArray(row.result)
    ? (row.result as Record<string, unknown>)
    : {};
  const body: Record<string, unknown> = { status: agentStatus ?? (typeof result.status === 'string' ? result.status : row.status) };
  for (const key of ['exitCode', 'stdout', 'stderr', 'error'] as const) {
    if (result[key] !== undefined) body[key] = result[key];
  }
  body.commandId = row.id;
  return { report, rawResult: JSON.stringify(body) };
}

/** The command row as it stands, with where its outcome came from (accepted agent result or not). */
async function readCommandAsObserved(commandId: string) {
  const [row] = await runOutsideDbContext(() => withSystemDbAccessContext(() =>
    db.select({ id: deviceCommands.id, status: deviceCommands.status, result: deviceCommands.result })
      .from(deviceCommands)
      .where(eq(deviceCommands.id, commandId))
      .limit(1)));
  if (!row) return { id: commandId, status: 'failed', result: null, provenance: 'server_outcome' as const };
  return { ...row, provenance: terminalCommandAgentStatus(row) ? 'agent_result' as const : 'server_outcome' as const };
}

/**
 * Delivers one authorised unattended Wisp restart (see the module header).
 * Must be called with no DB context held: it opens its own transactions and
 * sends with none held.
 */
export async function deliverWispUnattended(intentId: string): Promise<WispUnattendedDeliveryResult> {
  if (hasDbAccessContext()) {
    throw new Error('deliverWispUnattended must be called with no DB context held');
  }

  // 1. Availability off: withdraw in one small system transaction.
  const [head] = await withSystemDbAccessContext(() => rowsOf<{ org_id: string; wisp_op_key: string | null }>(sql`
    SELECT org_id, wisp_op_key FROM action_intents WHERE id = ${intentId}`));
  if (!head) return { outcome: 'not_applicable' };
  if (wispActingAvailability(head.org_id) === 'off') {
    const moved = await withSystemDbAccessContext(async () => {
      await opLock(head.org_id, head.wisp_op_key ?? WISP_UNATTENDED_OP_KEY);
      return withdrawWispAttempt({ id: intentId, orgId: head.org_id }, 'availability:off');
    });
    return moved ? { outcome: 'withdrawn', reason: 'availability:off' } : { outcome: 'not_applicable' };
  }

  // 2-7. Transaction L. Its commit is the claim.
  const claim = await runOutsideDbContext(() => withSystemDbAccessContext(() => claimOnL(intentId)));
  if (claim.kind === 'none') return { outcome: 'not_applicable' };
  if (claim.kind === 'withdrawn') return { outcome: 'withdrawn', reason: claim.reason };

  await testHooks.afterCommit?.(intentId);
  const { intent, opKey, binding, commandId, payload } = claim;
  // Lazy: the worker imports this module lazily too; the tail lives there.
  const { completeReleasedIntent, terminalizeIntent } = await import('../../jobs/intentReleaseWorker');

  // 8. One guarded send, with no context held.
  const delivery = await dispatchClaimedCommandOnce(binding, { id: commandId, type: COMMAND_TYPE, payload });

  if (delivery.kind === 'not_sent') {
    const settled = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      await opLock(intent.orgId, opKey);
      const cancelled = await cancelUnwrittenCommand(commandId, { reason: delivery.reason });
      if (cancelled !== 'cancelled') return 'result_present' as const;
      // Joins this transaction (`terminalizeIntent` takes the same lock again, re-entrantly).
      const ended = await terminalizeIntent(intent, 'failed', {
        errorCode: WISP_NOT_DELIVERED_ERROR_CODE,
        wispDispatch: 'not_dispatched',
      });
      if (!ended) {
        throw new Error(`deliverWispUnattended: intent ${intentId} left executing before its unsent command was settled`);
      }
      return 'cancelled' as const;
    }));
    if (settled === 'cancelled') return { outcome: 'not_sent' };
    // A result landed before the cancel: honour it.
    const observed = await readCommandAsObserved(commandId);
    const { report, rawResult } = reportOf(observed);
    await completeReleasedIntent(intent, { rawResult, deviceCommandReport: report });
    return { outcome: 'settled', delivery: 'result_present' };
  }

  // Written, or could not confirm: wait for the device's answer (none held).
  const observed = await waitForCommandResult(commandId, testHooks.resultWaitMs ?? RESULT_WAIT_MS);
  const { report, rawResult } = reportOf(observed);
  await completeReleasedIntent(intent, { rawResult, deviceCommandReport: report });
  return { outcome: 'settled', delivery: delivery.kind };
}

/**
 * #12956 W03b (plan D7): the stale reaper's branch for an `executing` Wisp
 * attempt whose bound command holds an ACCEPTED device result: the attempt
 * ends through the release's own terminal tail, as if the wait had seen it
 * (an accepted `completed` completes with the fix watch and no
 * `intent_failed`; an accepted `failed` is a dispatched failure). Returns
 * whether this call ended the attempt. Must be called with no DB context held.
 */
export async function completeBoundWispAttempt(intentId: string): Promise<boolean> {
  const [intent] = await runOutsideDbContext(() => withSystemDbAccessContext(() =>
    db.select().from(actionIntents).where(eq(actionIntents.id, intentId)).limit(1)));
  if (!intent || intent.status !== 'executing' || !intent.wispCommandId) return false;
  const observed = await readCommandAsObserved(intent.wispCommandId);
  if (observed.provenance !== 'agent_result') return false;
  const { completeReleasedIntent } = await import('../../jobs/intentReleaseWorker');
  const { report, rawResult } = reportOf(observed);
  await completeReleasedIntent(intent, { rawResult, deviceCommandReport: report });
  const [after] = await runOutsideDbContext(() => withSystemDbAccessContext(() =>
    db.select({ status: actionIntents.status }).from(actionIntents).where(eq(actionIntents.id, intentId)).limit(1)));
  return after?.status !== 'executing';
}

/**
 * D11: a withdrawal reason in plain words, for the outcome notification. No
 * codes and no ids: the sentence completes "Wisp did not restart X on D: ...".
 */
export function wispWithdrawalReasonInWords(reason: WispWithdrawalReason): string {
  switch (reason) {
    case 'device:offline':
      return 'the device was offline';
    case 'device:gone':
      return 'the device is no longer managed here';
    case 'device:repeat_24h':
      return 'Wisp already restarted a service on this device in the last day';
    case 'lease_expired':
      return 'it could not be sent in time';
    case 'release:guardrail':
      return "the AI agent's guardrails no longer allow it";
    case 'release:permission':
      return 'the person who delegated to Wisp no longer has permission to do this';
    case 'blocked':
      return 'an earlier restart here still needs someone to review it';
    default:
      break;
  }
  const family = reason.split(':')[0];
  switch (family) {
    case 'availability':
      return 'unattended restarts are switched off here';
    case 'kill':
      return 'the emergency stop for AI agents was used';
    case 'grant':
      return 'the delegation Wisp acts under changed';
    case 'promotion':
      return 'this restart is no longer approved to run on its own';
    case 'observation':
      return 'monitoring no longer showed the service stopped';
    case 'cap':
      return 'the limit for unattended restarts was reached';
    case 'run':
      return 'the assessment that proposed it had ended';
    case 'agent':
    case 'partner':
      return 'the AI agent was switched off or changed';
    case 'policy':
      return "the AI agent's policy no longer allows it";
    case 'standing':
      return 'a standing instruction says not to';
    case 'history':
      return 'an earlier restart here still needs someone to review it';
    case 'claim':
      return 'the device changed before the restart could be sent';
    case 'release':
      return 'a safety check before sending did not pass';
    default:
      return 'a check before sending did not pass';
  }
}
