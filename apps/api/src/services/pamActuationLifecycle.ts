import { sql } from 'drizzle-orm';
import { db } from '../db';
import { deviceCommands } from '../db/schema';
import { PAM_NOT_DISPATCHED_FAILURE_CODE } from './pamOutcomeCodes';
import { PAM_USER_REASON_UNVERIFIED, enqueuePamRequestNotify } from './pamRequestNotify';
import { terminalPayloadErasureSet } from './sensitiveCommandPayload';

export type PamRequestSnapshot = {
  id: string;
  orgId: string;
  deviceId: string;
  targetExecutablePath: string;
  targetExecutableHash: string | null;
  subjectUsername: string;
};

export type PamActuationRef = {
  actuationId: string;
  elevationRequestId: string;
  requestRevision: number;
  generation: number;
  desiredState: 'active' | 'cleanup';
  // Set when createPamDecisionIntent refused to create an active actuation
  // (see PAM_TARGET_HASH_UNVERIFIED_REASON below) instead of creating one.
  // actuationId is '' and generation is 0 in that case — no pam_actuations
  // row was created.
  refusalReason?: string;
};

// Shown to whoever reads the elevation request's outcome (approver UI,
// elevation history, agent ingest response) when a decision that would
// dispatch an actuation is refused because the target executable's hash
// could not be verified. Kept as a single exported string so every caller
// and every test refers to the exact same wording.
export const PAM_TARGET_HASH_UNVERIFIED_REASON =
  'Target identity could not be verified on the device; re-request elevation.';

/** `details.source` on the elevation_audit 'denied' row written for that refusal. */
const PAM_TARGET_HASH_UNVERIFIED_SOURCE = 'target_hash_unverified';

function hasVerifiableTargetHash(hash: string | null): boolean {
  return typeof hash === 'string' && hash.trim().length > 0;
}

/**
 * Thrown by {@link requestPamCleanup} when the elevation has no
 * pam_actuations row at all — i.e. nothing was ever dispatched to the device,
 * so there is nothing to clean up there. Typed so a batch caller (the expiry
 * enforcer) can tell this apart from a genuine cleanup failure
 * The message is unchanged for existing callers.
 */
export class PamActuationNotFoundError extends Error {
  constructor(public readonly elevationRequestId: string) {
    super('PAM actuation not found');
    this.name = 'PamActuationNotFoundError';
  }
}

type PamLifecycleTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

type RequestRow = Record<string, unknown> & {
  id: string;
  org_id: string;
  device_id: string;
  revision: number;
};

type ActuationRow = Record<string, unknown> & {
  id: string;
  elevation_request_id: string;
  request_revision: number;
  generation: number;
  desired_state: 'active' | 'cleanup';
  current_command_id?: string | null;
  observed_state?: string;
};

function rows<T>(result: unknown): T[] {
  const value = (result as { rows?: T[] }).rows ?? result;
  return Array.isArray(value) ? value : [];
}

function toRef(row: ActuationRow): PamActuationRef {
  return {
    actuationId: row.id,
    elevationRequestId: row.elevation_request_id,
    requestRevision: row.request_revision,
    generation: row.generation,
    desiredState: row.desired_state,
  };
}

async function insertPamOutbox(
  tx: PamLifecycleTx,
  actuationId: string,
  generation: number,
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO intent_outbox (pam_actuation_id, event_type, payload)
    VALUES (
      ${actuationId},
      'pam.desired_state_changed',
      jsonb_build_object('generation', ${generation}::integer)
    )
  `);
}

export async function createPamDecisionIntent(tx: PamLifecycleTx, input: {
  request: PamRequestSnapshot;
  requestRevision: number;
  decision: 'approved' | 'auto_approved' | 'denied';
  expiresAt: Date | null;
}): Promise<PamActuationRef> {
  const active = input.decision !== 'denied';
  if (active && (!input.expiresAt || input.expiresAt.getTime() <= Date.now())) {
    throw new Error('approved PAM actuation requires a future expiry');
  }

  // Lock order (PAM ownership epochs spec §9): the device row FOR SHARE first,
  // then the request, then the actuation insert (whose epoch guard re-reads the
  // device FOR SHARE and refuses a non-current epoch or org). The actuation is
  // anchored to the epoch read here, so a move that commits between this read
  // and the insert fails the insert instead of re-homing the decision.
  const device = rows<{ ownership_epoch: number }>(await tx.execute<{ ownership_epoch: number }>(sql`
    SELECT ownership_epoch FROM devices WHERE id = ${input.request.deviceId} FOR SHARE
  `))[0];
  if (!device) throw new Error('PAM request device not found');
  const lockedRequest = rows<RequestRow>(await tx.execute<RequestRow>(sql`
    SELECT id, org_id, device_id, revision
    FROM elevation_requests
    WHERE id = ${input.request.id}
    FOR UPDATE
  `))[0];
  if (
    !lockedRequest
    || lockedRequest.org_id !== input.request.orgId
    || lockedRequest.device_id !== input.request.deviceId
    || lockedRequest.revision !== input.requestRevision
  ) {
    throw new Error('PAM request snapshot or revision changed');
  }

  const existing = rows<ActuationRow>(await tx.execute<ActuationRow>(sql`
    SELECT id, elevation_request_id, request_revision, generation, desired_state
    FROM pam_actuations
    WHERE elevation_request_id = ${input.request.id}
      AND request_revision = ${input.requestRevision}
    FOR UPDATE
  `))[0];
  if (existing) return toRef(existing);

  // The agent's PinTarget pinning step fails closed on a missing/blank
  // target hash (it has nothing to compare the file it's about to run
  // against, so a swap between approval and actuation would go
  // undetected). Refuse to even create an active actuation for a
  // path-targeting decision with no hash, rather than let it reach the
  // agent and fail invisibly after the request already shows
  // approved/auto_approved. tech_jit_admin / ai_tool_action decisions carry
  // no target path at all (PinTarget already fails those closed on the
  // empty-path check) and are unaffected.
  if (active && input.request.targetExecutablePath && !hasVerifiableTargetHash(input.request.targetExecutableHash)) {
    await tx.execute(sql`
      UPDATE elevation_requests
      SET status = 'denied',
          denial_reason = ${PAM_TARGET_HASH_UNVERIFIED_REASON},
          updated_at = now()
      WHERE id = ${input.request.id} AND revision = ${input.requestRevision}
    `);
    await tx.execute(sql`
      INSERT INTO elevation_audit (org_id, elevation_request_id, event_type, actor, details, occurred_at)
      VALUES (
        ${input.request.orgId}, ${input.request.id}, 'denied', 'system',
        jsonb_build_object('reason', ${PAM_TARGET_HASH_UNVERIFIED_REASON}::text, 'source', ${PAM_TARGET_HASH_UNVERIFIED_SOURCE}::text),
        now()
      )
    `);
    // #8928: a technician's approve (prior status pending) that is refused
    // here leaves the end user waiting on IT, so tell them it was denied. The
    // insert-time auto_approved refusal has nobody waiting and stays silent.
    // The internal constant is never shown; best-effort, never rolls back.
    if (input.decision === 'approved') {
      await enqueuePamRequestNotify(
        tx,
        { id: input.request.id, deviceId: input.request.deviceId },
        'denied',
        PAM_USER_REASON_UNVERIFIED,
      );
    }
    return {
      actuationId: '',
      elevationRequestId: input.request.id,
      requestRevision: input.requestRevision,
      generation: 0,
      desiredState: 'cleanup',
      refusalReason: PAM_TARGET_HASH_UNVERIFIED_REASON,
    };
  }

  const desiredState = active ? 'active' : 'cleanup';
  const observedState = active ? 'pending_dispatch' : 'cleanup_pending';
  const inserted = rows<ActuationRow>(await tx.execute<ActuationRow>(sql`
    INSERT INTO pam_actuations (
      org_id, device_id, device_epoch, elevation_request_id, request_revision, generation,
      desired_state, observed_state, target_executable_path,
      target_executable_hash, subject_username, expires_at, cleanup_requested_at
    ) VALUES (
      ${input.request.orgId}, ${input.request.deviceId}, ${device.ownership_epoch}::integer, ${input.request.id},
      ${input.requestRevision}, 1, ${desiredState}, ${observedState},
      ${input.request.targetExecutablePath}, ${input.request.targetExecutableHash},
      ${input.request.subjectUsername}, ${input.expiresAt?.toISOString() ?? null}::timestamptz,
      CASE WHEN ${desiredState} = 'cleanup' THEN now() ELSE NULL END
    )
    RETURNING id, elevation_request_id, request_revision, generation, desired_state
  `))[0];
  if (!inserted) throw new Error('failed to create PAM actuation');
  await insertPamOutbox(tx, inserted.id, inserted.generation);
  return toRef(inserted);
}

/**
 * An apply that still waits for the device ends together with its elevation.
 * True when the device never got it: it waited until now, or it was closed
 * before a claim set `executed_at` (it ran out, or was cancelled at delivery).
 *
 * One that is being handed over is decided by the delivery check
 * (pamApplyRevalidation.ts) and counts as sent: waiting for that command here,
 * after the actuation, could deadlock with a reinstall, which locks commands first.
 */
async function endUndeliveredApply(tx: PamLifecycleTx, commandId: string): Promise<boolean> {
  const cancelled = rows<{ id: string }>(await tx.execute<{ id: string }>(sql`
    UPDATE ${deviceCommands}
    SET status = 'cancelled', completed_at = now(),
        result = ${JSON.stringify({ status: 'cancelled', reason: 'scope_changed', cancelledBy: 'pam_cleanup' })}::jsonb,
        payload = ${terminalPayloadErasureSet().payload}
    WHERE ${deviceCommands.id} = (
      SELECT id FROM device_commands
      WHERE id = ${commandId}::uuid AND status = 'pending'
      FOR UPDATE SKIP LOCKED
    )
    RETURNING ${deviceCommands.id}
  `));
  if (cancelled.length > 0) return true;
  return rows<{ id: string }>(await tx.execute<{ id: string }>(sql`
    SELECT id FROM device_commands
    WHERE id = ${commandId}::uuid AND status IN ('failed', 'cancelled') AND executed_at IS NULL
  `)).length > 0;
}

export async function requestPamCleanup(tx: PamLifecycleTx, input: {
  elevationRequestId: string;
  cause: 'denied' | 'revoked' | 'expired' | 'policy_removed'
    | 'approval_failed' | 'entitlement_removed';
}): Promise<PamActuationRef> {
  const current = rows<ActuationRow>(await tx.execute<ActuationRow>(sql`
    SELECT id, elevation_request_id, request_revision, generation, desired_state, current_command_id, observed_state
    FROM pam_actuations
    WHERE elevation_request_id = ${input.elevationRequestId}
    ORDER BY request_revision DESC
    LIMIT 1
    FOR UPDATE
  `))[0];
  if (!current) throw new PamActuationNotFoundError(input.elevationRequestId);
  if (current.desired_state === 'cleanup') return toRef(current);
  const nextGeneration = current.generation + 1;
  // Never sent, so the device has nothing to end. It still gets the cleanup,
  // because only its confirmation closes the record, but not while another
  // elevation is in use (pamCleanupRules.ts reads `applyFailureCode`).
  const neverSent = current.current_command_id
    ? await endUndeliveredApply(tx, current.current_command_id)
    : current.observed_state === 'pending_dispatch' || current.observed_state === 'failed';
  const updated = rows<ActuationRow>(await tx.execute<ActuationRow>(sql`
    UPDATE pam_actuations
    SET generation = ${nextGeneration},
        desired_state = 'cleanup',
        observed_state = 'cleanup_pending',
        cleanup_requested_at = now(),
        current_command_id = NULL,
        failure_code = NULL,
        latest_evidence = latest_evidence || jsonb_build_object('cleanupCause', ${input.cause}::text)
          || CASE WHEN ${neverSent}::boolean
            THEN jsonb_build_object('applyFailureCode', COALESCE(failure_code, ${PAM_NOT_DISPATCHED_FAILURE_CODE}))
            ELSE '{}'::jsonb END,
        updated_at = now()
    WHERE id = ${current.id} AND generation = ${current.generation}
    RETURNING id, elevation_request_id, request_revision, generation, desired_state
  `))[0];
  if (!updated) throw new Error('PAM cleanup generation lost its lock');
  await insertPamOutbox(tx, updated.id, updated.generation);
  return toRef(updated);
}
