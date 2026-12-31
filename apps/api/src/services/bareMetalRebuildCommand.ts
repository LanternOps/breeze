// Bare-metal recovery W05a: the `bare_metal_rebuild` device command. A helper
// host runs `breeze-backup rebuild --token` against a server-minted recovery
// token and reports phases to /bmr/recover/progress; this module owns the
// payload contract and the one queue chokepoint (Restore-as-VM engine path,
// DR rehearsals). See docs/superpowers/plans/backup/2026-09-18-bare-metal-w05-restore-as-vm-dr-plans.md
// Task 2.
import { z } from 'zod';
import { runAfterDbContextCommit } from '../db';
import { createAuditLogAsync } from './auditService';
import { hypervOptionsSchema, isAbsoluteRebuildPath } from './bareMetalRebuildSchemas';
import { queueCommandForExecution, type QueueCommandForExecutionResult } from './commandQueue';
import { CommandTypes } from './commandTypes';
import { encryptSensitivePayloadFields } from './sensitiveCommandPayload';
import { isTenantInactiveRefusal } from './tenantWorkEligibility';

const SYSTEM_ACTOR_ID = '00000000-0000-0000-0000-000000000000';

// The payload carries a RECOVERY TOKEN, never the 9-character code: the
// exchange route is public, so a code in a device_commands row would be a
// bearer credential for anyone who can read the table. `identity` is
// informational — the helper takes it from the bootstrap's `recovery.identity`,
// which the server enforces, exactly as token mode does today.
export const bareMetalRebuildPayloadSchema = z.object({
  recoveryId: z.string().guid(),
  token: z.string().min(1),
  server: z.string().url(),
  target: z.object({
    kind: z.enum(['vhdx', 'image']),
    // POSIX `/…` or a Windows drive-letter `X:\…` (W06d); never UNC.
    path: z.string().min(1).max(1024).refine(isAbsoluteRebuildPath, 'absolute path required (POSIX or a Windows drive letter, no UNC)'),
    imageSizeBytes: z.number().int().positive().optional(),
  }),
  identity: z.enum(['original', 'new']),
  // W06d: create a Hyper-V VM from the rebuilt VHDX (Windows rebuild hosts
  // only — the caller refuses it for any other host before queueing).
  hyperv: hypervOptionsSchema,
});
export type BareMetalRebuildPayload = z.infer<typeof bareMetalRebuildPayloadSchema>;

type QueueBareMetalRebuildInput = {
  orgId: string;
  hostDeviceId: string;
  payload: BareMetalRebuildPayload;
  userId?: string;
};
type QueueBareMetalRebuildResult = {
  command: { id: string; status: string } | null;
  error: string | null;
  /** Set when the host's organization or partner is not active. */
  refusal?: 'tenant_inactive';
  /** With `deferDelivery`: sends the row, after the caller's transaction has committed. */
  deliver?: QueueCommandForExecutionResult['deliver'];
};

/** For a caller that writes the row in its own transaction and sends it after the commit. */
type QueueInTransactionOptions = Pick<
  NonNullable<Parameters<typeof queueCommandForExecution>[3]>,
  'commandId' | 'deferDelivery' | 'deliverWithinMs'
>;

async function queueBareMetalRebuildVia(
  dispatch: (
    deviceId: string,
    type: string,
    payload: Record<string, unknown>,
    options: { userId?: string; expectedOrgId: string },
  ) => Promise<{
    command?: { id: string; status: string } | null; error?: string; refusal?: string;
    deliver?: QueueCommandForExecutionResult['deliver'];
  }>,
  input: QueueBareMetalRebuildInput,
  auditAfterCommit = false,
): Promise<QueueBareMetalRebuildResult> {
  // `token` is registered in SENSITIVE_PAYLOAD_FIELDS: encrypted at rest here,
  // decrypted just-in-time on delivery, and erased by every terminal writer.
  const payload = encryptSensitivePayloadFields(CommandTypes.BARE_METAL_REBUILD, input.payload);

  const res = await dispatch(input.hostDeviceId, CommandTypes.BARE_METAL_REBUILD, payload, {
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
    expectedOrgId: input.orgId,
  });

  const command = res.command ? { id: res.command.id, status: res.command.status } : null;
  const error = res.error ?? (command ? null : 'Failed to queue bare-metal rebuild');

  const audit = () => void createAuditLogAsync({
    orgId: input.orgId,
    actorType: input.userId ? 'user' : 'system',
    actorId: input.userId ?? SYSTEM_ACTOR_ID,
    action: 'bmr.rebuild.command',
    resourceType: 'bare_metal_recovery',
    resourceId: input.payload.recoveryId,
    result: error ? 'failure' : 'success',
    ...(error ? { errorMessage: error } : {}),
    details: {
      recoveryId: input.payload.recoveryId,
      hostDeviceId: input.hostDeviceId,
      commandId: command?.id ?? null,
      target: input.payload.target,
      identity: input.payload.identity,
      ...(input.payload.hyperv ? { hyperv: input.payload.hyperv } : {}),
    },
  }).catch(() => {
    // Already retried + Sentry-captured inside createAuditLogAsync.
  });
  if (auditAfterCommit) runAfterDbContextCommit('bareMetalRebuild.audit', audit);
  else audit();

  return {
    command,
    error,
    ...(isTenantInactiveRefusal(res) ? { refusal: 'tenant_inactive' as const } : {}),
    ...(res.deliver ? { deliver: res.deliver } : {}),
  };
}

/**
 * For a caller that holds a database context, a request or a DR tick. With
 * `inTransaction` the row is only written; the caller runs the returned
 * `deliver` after its commit.
 */
export async function queueBareMetalRebuild(
  input: QueueBareMetalRebuildInput,
  inTransaction?: QueueInTransactionOptions,
): Promise<QueueBareMetalRebuildResult> {
  return queueBareMetalRebuildVia(
    inTransaction
      ? (deviceId, type, payload, options) => queueCommandForExecution(deviceId, type, payload, { ...options, ...inTransaction })
      : queueCommandForExecution,
    input,
    inTransaction !== undefined,
  );
}
