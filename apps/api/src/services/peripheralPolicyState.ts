import type {
  PeripheralDeviceIdentity,
  PeripheralPolicyEnvelopeV2,
  PeripheralPolicyV2,
} from './peripheralEffectivePolicy';
import {
  digestPeripheralEnvelope,
  loadAndResolveEffectivePeripheralPolicySetInCurrentDbContext,
} from './peripheralEffectivePolicy';
import { and, eq, inArray, or } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import {
  deviceCommands,
  devices,
  organizations,
  partners,
  peripheralPolicies,
  peripheralPolicyDeliveryEvents,
  peripheralPolicyDeviceStates,
} from '../db/schema';
import { storedGroupIdsForDevices } from './executionGroupMembers';
import { assertDeviceExecuteAllowed, TrustDeniedError } from './partnerTrust.commands';
// The insert chokepoint, from its LEAF module -- never from `commandQueue.ts`,
// the heavy command-queue hub (hundreds of modules). This module sits in the
// import closure of `jobs/peripheralJobs.ts` -> `services/groupMembership.ts` ->
// `contractQuantities` -> the quote and contract workers, so an edge to
// `commandQueue.ts` from here drags that whole graph into two
// `global`-placement worker processes. (Before the relay facade that graph
// reached `routes/agentWs.ts`, which `workerEntrypointClosure.contract.test.ts`
// (#4086) forbids; `pnpm --filter @breeze/api worker:closure` shows the
// current state.) A lazy `await import()` would not help either.
import { insertQueuedCommandInTransaction } from './commandQueueInsert';
import type { CommandPayload } from './commandQueue';
import { CommandTypes } from './commandTypes';
import { randomUUID } from 'node:crypto';
import type { AiOriginRef } from '@breeze/shared';
import { isParkedDevice } from './unassignedPool/deliveryEligibility';

// Org lifecycle states whose devices are reconciled (same set the auth
// middleware admits). Keep in step with the sweep page query (#10362).
const ACTIVE_ORG_STATUSES: ReadonlySet<string> = new Set(['active', 'trial']);

export type PeripheralReconcileReason =
  | 'policy_changed'
  | 'membership_changed'
  | 'clear_legacy_applied'
  | 'periodic_drift'
  | (string & {});

export type PeripheralPolicyResultV2 = {
  schemaVersion: 2;
  phase: 'clear_legacy' | 'enforce';
  revision: number;
  digest: string;
  outcome: 'applied' | 'rejected';
  reasonCode?:
    | 'wrong_identity'
    | 'lower_revision'
    | 'revision_digest_conflict'
    | 'malformed_digest'
    | 'invalid_payload'
    | 'detection_failed'
    | 'enforcement_failed'
    | 'persistence_failed';
};

export type PeripheralPolicyStateSnapshot = {
  desiredPhase: 'clear_legacy' | 'enforce';
  desiredRevision: number;
  desiredDigest: string;
  deliveryStatus: 'pending' | 'applied' | 'rejected';
  appliedPhase: 'clear_legacy' | 'enforce' | null;
  appliedRevision: number | null;
  appliedDigest: string | null;
};

type ReconciliationPlan =
  | { kind: 'coalesced' }
  | { kind: 'queued'; envelope: PeripheralPolicyEnvelopeV2 };

function buildEnvelope(input: {
  identity: PeripheralDeviceIdentity;
  effectivePolicies: readonly PeripheralPolicyV2[];
  phase: 'clear_legacy' | 'enforce';
  revision: number;
  generatedAt: string;
  reason: string;
}): PeripheralPolicyEnvelopeV2 {
  const digestInput = {
    schemaVersion: 2 as const,
    phase: input.phase,
    identity: {
      deviceId: input.identity.deviceId,
      orgId: input.identity.orgId,
      siteId: input.identity.siteId,
      groupIds: [...input.identity.groupIds].sort(),
    },
    revision: input.revision,
    effectivePolicies: [...input.effectivePolicies],
  };
  return {
    ...digestInput,
    digest: digestPeripheralEnvelope(digestInput),
    generatedAt: input.generatedAt,
    reason: input.reason,
  };
}

export function planPeripheralPolicyReconciliation(input: {
  identity: PeripheralDeviceIdentity;
  effectivePolicies: readonly PeripheralPolicyV2[];
  currentState: PeripheralPolicyStateSnapshot | null;
  generatedAt: string;
  reason: PeripheralReconcileReason;
}): ReconciliationPlan {
  const current = input.currentState;
  if (!current) {
    return {
      kind: 'queued',
      envelope: buildEnvelope({ ...input, phase: 'clear_legacy', revision: 1, effectivePolicies: [] }),
    };
  }

  const exactClearApplied = current.desiredPhase === 'clear_legacy'
    && current.deliveryStatus === 'applied'
    && current.appliedPhase === 'clear_legacy'
    && current.appliedRevision === current.desiredRevision
    && current.appliedDigest === current.desiredDigest;
  const phase = current.desiredPhase === 'clear_legacy' && !exactClearApplied
    ? 'clear_legacy'
    : 'enforce';
  const effectivePolicies = phase === 'clear_legacy' ? [] : input.effectivePolicies;
  const sameRevisionEnvelope = buildEnvelope({
    ...input,
    phase,
    revision: current.desiredRevision,
    effectivePolicies,
  });
  if (
    current.deliveryStatus !== 'rejected'
    && current.desiredPhase === phase
    && current.desiredDigest === sameRevisionEnvelope.digest
  ) {
    return { kind: 'coalesced' };
  }

  return {
    kind: 'queued',
    envelope: buildEnvelope({
      ...input,
      phase,
      revision: current.desiredRevision + 1,
      effectivePolicies,
    }),
  };
}

export function planPeripheralPolicyResult(
  state: PeripheralPolicyStateSnapshot,
  result: PeripheralPolicyResultV2,
): {
  accepted: boolean;
  deliveryStatus?: 'applied' | 'rejected';
  lastErrorCode?: string | null;
  scheduleEnforce: boolean;
} {
  if (
    result.schemaVersion !== 2
    || result.phase !== state.desiredPhase
    || result.revision !== state.desiredRevision
    || result.digest !== state.desiredDigest
  ) {
    return { accepted: false, scheduleEnforce: false };
  }
  return {
    accepted: true,
    deliveryStatus: result.outcome,
    lastErrorCode: result.outcome === 'rejected' ? (result.reasonCode ?? 'invalid_payload') : null,
    scheduleEnforce: result.phase === 'clear_legacy' && result.outcome === 'applied',
  };
}

function stateSnapshot(
  state: typeof peripheralPolicyDeviceStates.$inferSelect,
): PeripheralPolicyStateSnapshot {
  return {
    desiredPhase: state.desiredPhase,
    desiredRevision: state.desiredRevision,
    desiredDigest: state.desiredDigest,
    deliveryStatus: state.deliveryStatus,
    appliedPhase: state.appliedPhase,
    appliedRevision: state.appliedRevision,
    appliedDigest: state.appliedDigest,
  };
}

/**
 * The devices a periodic reconcile would coalesce, found without locking them.
 * Only devices whose organization and partner own no active policy are judged,
 * so the effective set is known to be empty; every other device is left out and
 * must go through {@link reconcilePeripheralPolicyDevice}. System context is
 * required: without one, row security hides every policy and all devices look
 * policy-free.
 */
export async function findSettledPolicyFreeDevices(
  candidates: ReadonlyArray<{ id: string; orgId: string; siteId: string; partnerId: string | null }>,
): Promise<Set<string>> {
  if (candidates.length === 0) return new Set();
  return runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const orgIds = [...new Set(candidates.map((device) => device.orgId))];
    const partnerIds = [...new Set(candidates.flatMap((device) => device.partnerId ?? []))];
    const owners = await db
      .selectDistinct({ orgId: peripheralPolicies.orgId, partnerId: peripheralPolicies.partnerId })
      .from(peripheralPolicies)
      .where(and(
        eq(peripheralPolicies.isActive, true),
        or(inArray(peripheralPolicies.orgId, orgIds), inArray(peripheralPolicies.partnerId, partnerIds)),
      ));
    const ownerIds = new Set(owners.flatMap((owner) => [owner.orgId, owner.partnerId]));
    const policyFree = candidates.flatMap(({ partnerId, ...device }) =>
      partnerId && !ownerIds.has(device.orgId) && !ownerIds.has(partnerId) ? [{ ...device, partnerId }] : []);
    if (policyFree.length === 0) return new Set<string>();

    const deviceIds = policyFree.map((device) => device.id);
    const groupIds = await storedGroupIdsForDevices(deviceIds);
    const states = await db
      .select({
        deviceId: peripheralPolicyDeviceStates.deviceId,
        desiredPhase: peripheralPolicyDeviceStates.desiredPhase,
        desiredRevision: peripheralPolicyDeviceStates.desiredRevision,
        desiredDigest: peripheralPolicyDeviceStates.desiredDigest,
        deliveryStatus: peripheralPolicyDeviceStates.deliveryStatus,
        appliedPhase: peripheralPolicyDeviceStates.appliedPhase,
        appliedRevision: peripheralPolicyDeviceStates.appliedRevision,
        appliedDigest: peripheralPolicyDeviceStates.appliedDigest,
      })
      .from(peripheralPolicyDeviceStates)
      .where(inArray(peripheralPolicyDeviceStates.deviceId, deviceIds));
    const stateByDevice = new Map(states.map((state) => [state.deviceId, state]));
    const generatedAt = new Date().toISOString();

    return new Set(policyFree.filter(({ id, orgId, siteId, partnerId }) =>
      planPeripheralPolicyReconciliation({
        identity: { deviceId: id, orgId, siteId, partnerId, groupIds: groupIds.get(id) ?? [] },
        effectivePolicies: [],
        currentState: stateByDevice.get(id) ?? null,
        generatedAt,
        reason: 'periodic_drift',
      }).kind === 'coalesced').map((device) => device.id));
  }));
}

export async function reconcilePeripheralPolicyDevice(
  deviceId: string,
  reason: PeripheralReconcileReason,
  /**
   * #5022 W01 -- who DECIDED this reconciliation, when an AI surface did.
   * Undefined on every caller today (this always runs from a BullMQ job); see
   * the comment at the command insert below.
   */
  aiOrigin?: AiOriginRef,
): Promise<'coalesced' | 'queued' | 'incompatible'> {
  return runOutsideDbContext(() => withSystemDbAccessContext(() => db.transaction(async (tx) => {
    const [device] = await tx
      .select({
        id: devices.id,
        orgId: devices.orgId,
        peripheralPolicyProtocolVersion: devices.peripheralPolicyProtocolVersion,
        status: devices.status,
        orgStatus: organizations.status,
        orgDeletedAt: organizations.deletedAt,
        partnerStatus: partners.status,
        partnerDeletedAt: partners.deletedAt,
      })
      .from(devices)
      .innerJoin(organizations, eq(organizations.id, devices.orgId))
      .innerJoin(partners, eq(partners.id, organizations.partnerId))
      .where(eq(devices.id, deviceId))
      .limit(1)
      // Lock only the device row; the org/partner rows are read, not locked.
      .for('update', { of: devices });
    // A decommissioned device can never execute a command, and reconciling it
    // would reach the partner-trust gate below and spam capability_denied audit
    // rows every sweep (issue #5590). Bail before any trust check or write.
    if (device?.status === 'decommissioned') return 'incompatible';
    // Same for a device of an inactive tenant (#10362): a suspended, churned,
    // offboarding or soft-deleted org/partner is never pushed a policy. Mirrors
    // the sweep's page predicate in jobs/peripheralJobs.ts.
    if (
      device
      && (
        !ACTIVE_ORG_STATUSES.has(device.orgStatus)
        || device.orgDeletedAt !== null
        || device.partnerStatus !== 'active'
        || device.partnerDeletedAt !== null
      )
    ) {
      return 'incompatible';
    }
    // A device parked in a holding org receives lifecycle removal only, so a
    // policy push is never planned for it (no desired state, no command).
    if (device && (await isParkedDevice(tx, deviceId))) return 'incompatible';

    const resolved = device
      ? await loadAndResolveEffectivePeripheralPolicySetInCurrentDbContext(deviceId)
      : null;
    if (
      !device
      || !resolved
      || device.peripheralPolicyProtocolVersion !== 2
      || device.orgId !== resolved.identity.orgId
    ) {
      return 'incompatible';
    }

    const [current] = await tx
      .select()
      .from(peripheralPolicyDeviceStates)
      .where(eq(peripheralPolicyDeviceStates.deviceId, deviceId))
      .limit(1)
      .for('update');
    const generatedAt = new Date().toISOString();
    const plan = planPeripheralPolicyReconciliation({
      identity: resolved.identity,
      effectivePolicies: resolved.effectivePolicies,
      currentState: current ? stateSnapshot(current) : null,
      generatedAt,
      reason,
    });
    if (plan.kind === 'coalesced') return 'coalesced';

    try {
      await assertDeviceExecuteAllowed(deviceId, 'peripheral_policy_sync_v2', null);
    } catch (error) {
      if (!(error instanceof TrustDeniedError)) throw error;
      console.warn('Skipping peripheral policy push because partner trust denied device execution', {
        deviceId,
        code: error.code,
      });
      return 'incompatible';
    }

    const now = new Date(generatedAt);
    if (current) {
      await tx
        .update(peripheralPolicyDeviceStates)
        .set({
          desiredPhase: plan.envelope.phase,
          desiredRevision: plan.envelope.revision,
          desiredDigest: plan.envelope.digest,
          desiredEnvelope: plan.envelope as unknown as Record<string, unknown>,
          deliveryStatus: 'pending',
          lastErrorCode: null,
          updatedAt: now,
        })
        .where(eq(peripheralPolicyDeviceStates.deviceId, deviceId));
    } else {
      await tx.insert(peripheralPolicyDeviceStates).values({
        deviceId,
        orgId: device.orgId,
        desiredPhase: plan.envelope.phase,
        desiredRevision: plan.envelope.revision,
        desiredDigest: plan.envelope.digest,
        desiredEnvelope: plan.envelope as unknown as Record<string, unknown>,
        deliveryStatus: 'pending',
        createdAt: now,
        updatedAt: now,
      });
    }

    // #5022 W01: was a raw transaction-scoped insert straight into the
    // device_commands table, with no `createdBy` at all, which bypassed the queue chokepoint entirely -- so nothing here
    // could ever stamp an AI origin, and `aiDispatch.contract.test.ts` would
    // have had a permanent hole. Routed through the chokepoint instead.
    //
    // `aiOrigin` is threaded in from the caller and is undefined on every
    // path today: this reconciliation is always reached through a BullMQ job
    // (jobs/peripheralJobs.ts), i.e. one of the INDIRECT lanes that W01
    // deliberately leaves unattributed (spec OD-3 B). The parameter exists so
    // the indirect-lane follow-up has a seam to land on rather than a raw
    // insert to re-discover.
    const command = await insertQueuedCommandInTransaction(tx, {
      id: randomUUID(),
      deviceId,
      type: CommandTypes.PERIPHERAL_POLICY_SYNC_V2,
      payload: plan.envelope as unknown as CommandPayload,
      createdBy: null,
      targetRole: 'agent',
      ...(aiOrigin ? { aiOrigin } : {}),
    });
    if (!command) throw new Error('Failed to create peripheral policy v2 command');

    await tx.insert(peripheralPolicyDeliveryEvents).values({
      orgId: device.orgId,
      deviceId,
      commandId: command.id,
      eventKind: 'requested',
      phase: plan.envelope.phase,
      revision: plan.envelope.revision,
      digest: plan.envelope.digest,
      outcome: null,
      reasonCode: null,
      evidence: { reason },
      occurredAt: now,
    });
    return 'queued';
  })));
}

export async function handlePeripheralPolicyResultV2(
  deviceId: string,
  commandId: string,
  result: PeripheralPolicyResultV2,
): Promise<'applied' | 'rejected' | 'ignored'> {
  const transition = await runOutsideDbContext(() => withSystemDbAccessContext(() => db.transaction(async (tx) => {
    const [device] = await tx
      .select({ id: devices.id, orgId: devices.orgId })
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1)
      .for('key share');
    if (!device) return { outcome: 'ignored' as const, scheduleEnforce: false };

    const [command] = await tx
      .select({ id: deviceCommands.id, deviceId: deviceCommands.deviceId, type: deviceCommands.type })
      .from(deviceCommands)
      .where(and(
        eq(deviceCommands.id, commandId),
        eq(deviceCommands.deviceId, deviceId),
        eq(deviceCommands.type, 'peripheral_policy_sync_v2'),
      ))
      .limit(1);
    if (!command) return { outcome: 'ignored' as const, scheduleEnforce: false };

    const [state] = await tx
      .select()
      .from(peripheralPolicyDeviceStates)
      .where(eq(peripheralPolicyDeviceStates.deviceId, deviceId))
      .limit(1)
      .for('update');
    if (!state) return { outcome: 'ignored' as const, scheduleEnforce: false };

    const plan = planPeripheralPolicyResult(stateSnapshot(state), result);
    if (!plan.accepted || !plan.deliveryStatus) {
      return { outcome: 'ignored' as const, scheduleEnforce: false };
    }

    const [insertedEvent] = await tx.insert(peripheralPolicyDeliveryEvents).values({
      orgId: device.orgId,
      deviceId,
      commandId,
      eventKind: 'result',
      phase: result.phase,
      revision: result.revision,
      digest: result.digest,
      outcome: result.outcome,
      reasonCode: result.reasonCode ?? null,
      evidence: { result },
      occurredAt: new Date(),
    }).onConflictDoNothing().returning({ id: peripheralPolicyDeliveryEvents.id });
    if (!insertedEvent) {
      return { outcome: result.outcome, scheduleEnforce: false };
    }

    await tx
      .update(peripheralPolicyDeviceStates)
      .set({
        deliveryStatus: plan.deliveryStatus,
        appliedPhase: result.outcome === 'applied' ? result.phase : state.appliedPhase,
        appliedRevision: result.outcome === 'applied' ? result.revision : state.appliedRevision,
        appliedDigest: result.outcome === 'applied' ? result.digest : state.appliedDigest,
        lastErrorCode: plan.lastErrorCode ?? null,
        updatedAt: new Date(),
      })
      .where(and(
        eq(peripheralPolicyDeviceStates.deviceId, deviceId),
        eq(peripheralPolicyDeviceStates.desiredPhase, result.phase),
        eq(peripheralPolicyDeviceStates.desiredRevision, result.revision),
        eq(peripheralPolicyDeviceStates.desiredDigest, result.digest),
      ));
    return { outcome: result.outcome, scheduleEnforce: plan.scheduleEnforce };
  })));

  if (transition.scheduleEnforce) {
    await reconcilePeripheralPolicyDevice(deviceId, 'clear_legacy_applied');
  }
  return transition.outcome;
}
