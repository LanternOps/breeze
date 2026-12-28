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
 *    command row. Anything else that throws inside the nested transaction
 *    rolls it back the same way and withdraws `other` (B19, C11): the attempt
 *    never stays `approved` for a retry to send. A pass commits the binding:
 *    **this commit is the claim.** A throw outside the nested transaction (L
 *    itself unusable, or its commit failing) rolls L back entirely: nothing
 *    is written, no command is left, and the job is retried; a retry after
 *    the release lease closed withdraws `lease_expired`.
 * 8. After the commit, one guarded send (`dispatchClaimedCommandOnce`). The
 *    attempt is reported once the claim commits and again on every exit (the
 *    `finally` of `deliverWispUnattended`). Settlement:
 *    - `not_sent` (the send did not reach the device): one system transaction
 *      under the operation lock with the bound command row locked `FOR UPDATE`.
 *      An unwritten (`sent`) command is cancelled and the attempt ends
 *      `failed`, `not_dispatched`, `wisp_not_delivered`. A command the server
 *      already ended (a reinstall cancelled it, a timeout) ends the attempt
 *      the same way: nothing was written. A device result already accepted on
 *      the command is honoured instead, through the ordinary tail below and
 *      outside that transaction. A command that is neither `sent` nor ended
 *      (`unsettled`) cannot be proven unwritten, so it is treated as sent and
 *      waits;
 *    - `written` / `could_not_confirm` / `unsettled`: wait for the device's
 *      answer. An accepted answer goes through the release's own terminal tail
 *      (`completeReleasedIntent`): an accepted `completed` is `dispatched`
 *      with the fix watch, an accepted `failed` is a dispatched failure. With
 *      no answer from the wait, the same lock-and-read runs once more: a
 *      result accepted since is honoured, otherwise the attempt is
 *      `indeterminate` (which blocks the operation until someone reviews it)
 *      and a result arriving after that commit is a late result (D7). The
 *      attempt's result records whether the relay reported a write
 *      (`relayReportedWrite`, D6).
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
import { captureException } from '../sentry';
import { wispOperationLockKey } from './effectIdentity';
import { evaluateWispUnattended, WISP_UNATTENDED_OP_KEY, type WispUnattendedConsent } from './unattendedEligibility';
import { TenantInactiveCommandRefusedError } from '../tenantWorkEligibility';

/** The command an unattended restart sends: the same type and payload the `manage_services` handler sends. */
const COMMAND_TYPE = 'restart_service';
const COMMAND_TIMEOUT_SECONDS = 30;
/** How long the device's answer is waited for after the send, as the handler waits. */
const RESULT_WAIT_MS = 30_000;
/** The presence read is bounded; a slow or failed read is `device:offline` (a failed read is also logged and captured). */
const PRESENCE_TIMEOUT_MS = 500;

export type WispUnattendedDeliveryResult =
  /** Nothing to do: not an authorised, unbound attempt (already claimed, ended, or not one of ours). */
  | { outcome: 'not_applicable' }
  /** Withdrawn before anything was sent; no command row exists. */
  | { outcome: 'withdrawn'; reason: WispWithdrawalReason }
  /** Claimed, but the send did not reach the device: the command was cancelled, or the server had already ended it. */
  | { outcome: 'not_sent' }
  /** Claimed and handed off (or a result had already landed); the attempt was ended from the command's state. */
  | { outcome: 'settled'; delivery: OneShotDeliveryOutcome['kind'] | 'result_present' };

/**
 * TEST-ONLY pause and fault points. Production never sets them:
 * `__setWispDeliveryTestHooks` refuses outside the test runner.
 */
export interface WispDeliveryTestHooks {
  /** On L, after the last check passed, before the release checks. */
  afterLastCheck?: (intentId: string) => Promise<void> | void;
  /** Inside the nested transaction, after the delivery claim, before the binding statement. */
  beforeBind?: (intentId: string) => Promise<void> | void;
  /** After the binding statement, before L commits (a throw here is a commit that fails). */
  afterBind?: (intentId: string) => Promise<void> | void;
  /** After L committed, before the send (a throw here is a crash after the claim). */
  afterCommit?: (intentId: string) => Promise<void> | void;
  /** The wait for the device's answer, in ms. */
  resultWaitMs?: number;
  /** After the wait for the device's answer returned, before the attempt is settled. */
  afterResultWait?: (intentId: string) => Promise<void> | void;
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
export async function bindAttempt(intentId: string, commandId: string): Promise<boolean> {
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

export function wispWithdrawalReasonOfError(err: unknown): WispWithdrawalReason | null {
  if (err instanceof WispWithdrawal) return err.reason;
  // The remote-tools policy, a parked device and the raw-isolation refusal are
  // refusals of the command before it exists, never faults.
  if (
    err instanceof RemoteToolsDisabledByPolicyError
    || err instanceof ParkedDeviceCommandRefusedError
    || err instanceof TenantInactiveCommandRefusedError
    || err instanceof RawNetworkIsolationCommandError
  ) {
    return 'release:other';
  }
  return null;
}

/** The device's presence lease, or null when absent, unreadable or slower than the bound. */
export async function readPresenceBounded(agentId: string): Promise<{ instanceId: string; connectionToken: string } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readAgentPresence(agentId).catch((err: unknown) => {
        // Still withdrawn as device:offline (fail closed), but a store fault is
        // not a device fact: record it so it is never silent.
        console.error('[wisp] unattended delivery could not read agent presence', err);
        captureException(err instanceof Error ? err : new Error(String(err)));
        return null;
      }),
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
  await testHooks.afterLastCheck?.(intentId);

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
    // The nested transaction has rolled back: no command row exists. L is
    // still usable, so the attempt is withdrawn and committed with L whether
    // this was a refusal or a fault (B19, C11); if L is not usable, the
    // withdrawal throws and L rolls back whole for the retry.
    const reason = wispWithdrawalReasonOfError(err);
    if (reason === null) {
      console.error(`[wispUnattendedDelivery] the claim of intent ${intentId} failed inside its nested transaction; withdrawing it`, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
    return withdraw(reason ?? 'other');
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
}, delivery?: OneShotDeliveryOutcome): { report: DeviceCommandReport; rawResult: string } {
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
  // D6: whether the bound instance reported writing the frame. An
  // observation kept with the attempt; it never changes the disposition.
  if (delivery?.kind === 'could_not_confirm') body.relayReportedWrite = delivery.relayReportedWrite;
  return { report, rawResult: JSON.stringify(body) };
}

type ObservedCommandRow = {
  id: string;
  status: string;
  result: unknown;
  provenance: 'agent_result' | 'server_outcome';
};

const ENDED_COMMAND_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled']);

/**
 * On the settlement transaction, after the operation lock: the bound command
 * row, locked `FOR UPDATE` so device ingress (its terminal compare-and-set)
 * waits until this transaction commits. `null` when the row is gone.
 */
async function lockBoundCommand(commandId: string): Promise<ObservedCommandRow | null> {
  const [row] = await db
    .select({ id: deviceCommands.id, status: deviceCommands.status, result: deviceCommands.result })
    .from(deviceCommands)
    .where(eq(deviceCommands.id, commandId))
    .for('update');
  if (!row) return null;
  return { ...row, provenance: terminalCommandAgentStatus(row) ? 'agent_result' : 'server_outcome' };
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
  try {
    return await deliverOnce(intentId);
  } finally {
    // D12: whatever ended here (withdrawn, not sent, settled) owes its report
    // now. A call with nothing owed writes nothing.
    await reportWispAttemptNow(intentId);
  }
}

/**
 * D12: writes what a policy-authorised attempt owes now (attempt, final or
 * follow-up), in its own system transaction; idempotent. Never throws: a
 * failure is logged and reported, and the fix-watch `recover` tick's
 * reconciler writes it within minutes. Call only after the transition commits.
 */
export async function reportWispAttemptNow(intentId: string): Promise<void> {
  try {
    // Lazy, like the release worker's tail: keeps the report's thread and
    // notification graph out of the module graphs that import this one.
    const { reportWispUnattendedAttempt } = await import('./actionReports');
    await reportWispUnattendedAttempt(intentId);
  } catch (err) {
    console.error(`[wispUnattendedDelivery] reporting attempt ${intentId} failed; the reconciler will retry`, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
}

async function deliverOnce(intentId: string): Promise<WispUnattendedDeliveryResult> {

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

  // D12: the bound attempt is reported before anything is sent.
  await reportWispAttemptNow(intentId);
  await testHooks.afterCommit?.(intentId);
  const { intent, opKey, binding, commandId, payload } = claim;
  // Lazy: the worker imports this module lazily too; the tail lives there.
  const { completeReleasedIntent, terminalizeIntent } = await import('../../jobs/intentReleaseWorker');

  // 8. One guarded send, with no context held.
  const delivery = await dispatchClaimedCommandOnce(binding, { id: commandId, type: COMMAND_TYPE, payload });
  const complete = (observed: ObservedCommandRow) => {
    const { report, rawResult } = reportOf(observed, delivery);
    return completeReleasedIntent(intent, { rawResult, deviceCommandReport: report });
  };

  if (delivery.kind === 'not_sent') {
    const settled = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      await opLock(intent.orgId, opKey);
      const locked = await lockBoundCommand(commandId);
      if (locked?.status === 'sent') {
        // Locked and still `sent`: the cancel cannot miss.
        if ((await cancelUnwrittenCommand(commandId, { reason: delivery.reason })) !== 'cancelled') {
          throw new Error(`deliverWispUnattended: command ${commandId} left \`sent\` under its row lock`);
        }
      } else if (locked?.provenance === 'agent_result') {
        // The device answered: honoured through the terminal tail after this commits.
        return { kind: 'honour' as const, observed: locked };
      } else if (locked && !ENDED_COMMAND_STATUSES.has(locked.status)) {
        // Neither the claim's `sent` nor ended: nothing here proves it can no
        // longer reach the device, so it is settled as a sent attempt.
        return { kind: 'unsettled' as const };
      }
      // Proven unwritten here, and cancelled now or already ended by the
      // server (no device answer): nothing was dispatched.
      // Joins this transaction (`terminalizeIntent` takes the same lock again, re-entrantly).
      const ended = await terminalizeIntent(intent, 'failed', {
        errorCode: WISP_NOT_DELIVERED_ERROR_CODE,
        wispDispatch: 'not_dispatched',
      });
      if (!ended) {
        throw new Error(`deliverWispUnattended: intent ${intentId} left executing before its unsent command was settled`);
      }
      return { kind: 'not_sent' as const };
    }));
    if (settled.kind === 'not_sent') return { outcome: 'not_sent' };
    if (settled.kind === 'honour') {
      await complete(settled.observed);
      return { outcome: 'settled', delivery: 'result_present' };
    }
  }

  // Written, or could not confirm: wait for the device's answer (none held).
  const waited = await waitForCommandResult(commandId, testHooks.resultWaitMs ?? RESULT_WAIT_MS);
  await testHooks.afterResultWait?.(intentId);
  if (waited.provenance === 'agent_result') {
    // An accepted device answer is final.
    await complete(waited);
    return { outcome: 'settled', delivery: delivery.kind };
  }
  // No answer seen by the wait. Settle from the command as it stands under its
  // row lock: a result accepted since the wait ended is honoured; one arriving
  // after this commits is a late result (D7).
  const answered = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    await opLock(intent.orgId, opKey);
    const locked = await lockBoundCommand(commandId);
    if (locked?.provenance === 'agent_result') return locked;
    // `completeReleasedIntent` joins this transaction for the terminal write
    // (`indeterminate`); its audit runs on its own connection.
    await complete(locked ?? { id: commandId, status: 'failed', result: null, provenance: 'server_outcome' });
    return null;
  }));
  // Completed outside any transaction: a completed restart enqueues its fix watch.
  if (answered) await complete(answered);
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
  const ended = after?.status !== 'executing';
  if (ended) await reportWispAttemptNow(intentId);
  return ended;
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
      return 'Wisp already attempted a restart on this device in the last day';
    case 'lease_expired':
      return 'it could not be sent in time';
    case 'release:guardrail':
      return "the AI agent's guardrails no longer allow it";
    case 'release:permission':
      return 'the person who delegated to Wisp no longer has permission to do this';
    case 'blocked':
      return 'an earlier restart attempt here still needs someone to review it';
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
      return 'an earlier restart attempt here still needs someone to review it';
    case 'claim':
      return 'the device changed before the restart could be sent';
    case 'release':
      return 'a safety check before sending did not pass';
    default:
      return 'a check before sending did not pass';
  }
}
