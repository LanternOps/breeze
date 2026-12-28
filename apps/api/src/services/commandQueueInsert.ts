import { deviceCommands } from '../db/schema';
import { aiOriginColumns } from './aiOriginColumns';
import { assertCommandDeliverable } from './unassignedPool/deliveryEligibility';
import { assertNoRestartSuspendKey } from './restartSuspendFence';
import { assertDeviceTenantAcceptsCommand } from './tenantWorkEligibility';
import type { AiOriginRef } from '@breeze/shared';
// TYPE-ONLY, and load-bearing that it stays that way: `commandQueue.ts` is the
// heavy command-queue hub (and re-exports this module), and a RUNTIME edge from
// this module to it would re-create the import-closure regression this file
// exists to avoid. Type imports are erased, so this is inert at runtime — see the header
// below and `workerEntrypointClosure.contract.test.ts`.
import type { CommandPayload, CommandQueueTx, CommandType, QueuedCommand } from './commandQueue';
import { assertNotProtectedSoftwareUninstall } from './softwareProtectedTitles';

/**
 * Persist a command inside a caller-owned transaction, with no dispatch side
 * effects — one of the insert chokepoints `aiDispatch.contract.test.ts`
 * enforces (#5022 W01).
 *
 * It lives in its own leaf module rather than in `commandQueue.ts` for an
 * import-closure reason, not a stylistic one. `commandQueue.ts` is the heavy
 * command-queue hub (it used to reach `routes/agentWs.ts`, the live
 * agent-socket registry, before the relay facade), and
 * `services/peripheralPolicyState.ts` — which must reach this function to stop
 * hand-rolling its own `device_commands` insert — sits in the closure of
 * `jobs/peripheralJobs.ts` -> `services/groupMembership.ts` ->
 * `services/contractQuantities.ts` -> the quote and contract workers. Importing
 * `commandQueue.ts` from there drags that whole graph into two
 * `global`-placement worker processes, where
 * `workerEntrypointClosure.contract.test.ts` (#4086) polices socket-local
 * reach — and a lazy `await import()` does not help, because that test's
 * per-entry check follows dynamic edges too.
 *
 * So the rule for this file: it may import schema, pure helpers and TYPES, and
 * nothing that reaches `routes/`.
 */
export async function insertQueuedCommandInTransaction(
  tx: CommandQueueTx,
  input: {
    id: string;
    deviceId: string;
    type: CommandType;
    payload: CommandPayload;
    /**
     * `device_commands.created_by` is a NULLABLE uuid. Pass `null` for a
     * synthetic principal that `resolveCommandCreatedBy` degraded — NOT `''`,
     * which Postgres rejects with `22P02 invalid input syntax for type uuid`
     * and which rolls back the caller's whole transaction (#3525 W02b).
     */
    createdBy: string | null;
    /** #5022 W01 — who DECIDED this command, when an AI surface did. */
    aiOrigin?: AiOriginRef;
    /**
     * Which consumer on the device picks this up. Defaults to 'agent' (the
     * column default). Needed so callers that previously hand-rolled an insert
     * straight into the table to set it can route through this chokepoint
     * instead — see `aiDispatch.contract.test.ts`.
     */
    targetRole?: 'agent' | 'watchdog';
    /**
     * Delivery deadline (the instant by which an agent must have CLAIMED the
     * row) and the device's org at submission — the same two columns
     * `queueCommand` stamps (#5128). Omitted, they keep their column defaults.
     */
    deliverBy?: Date | null;
    submittedOrgId?: string;
  },
): Promise<QueuedCommand> {
  // #12321: the BitLocker-suspend key is server-only; refused before any read.
  assertNoRestartSuspendKey(input.payload);
  // #8959: no caller may uninstall the Breeze agent or Breeze Assist.
  assertNotProtectedSoftwareUninstall(input.type, input.payload);
  // A device parked in a holding org receives lifecycle removal only. Read on
  // the caller's transaction, so the check and the insert share a snapshot.
  await assertCommandDeliverable(tx, { deviceId: input.deviceId, commandType: input.type });
  await assertDeviceTenantAcceptsCommand({ deviceId: input.deviceId, commandType: input.type });
  const [command] = await tx
    .insert(deviceCommands)
    .values({
      id: input.id,
      deviceId: input.deviceId,
      type: input.type,
      payload: input.payload,
      status: 'pending',
      createdBy: input.createdBy,
      ...(input.targetRole ? { targetRole: input.targetRole } : {}),
      ...(input.deliverBy ? { deliverBy: input.deliverBy } : {}),
      ...(input.submittedOrgId ? { submittedOrgId: input.submittedOrgId } : {}),
      ...aiOriginColumns(input.aiOrigin),
    })
    .returning();
  if (!command) throw new Error('failed to persist queued command');
  return command as QueuedCommand;
}
