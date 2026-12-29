/**
 * One `install_patches` command per patch job and device.
 *
 * The per-device patch worker can run the same (job, device) task more than
 * once: BullMQ redelivers a task whose worker stalled (`maxStalledCount`), and
 * a retry re-runs it. Each run used to resolve approvals and send a fresh
 * `install_patches`, so a worker that died while polling sent the install a
 * second time.
 *
 * {@link findEarlierPatchInstall} runs at the start of the device's
 * preparation transaction. It takes a transaction-scoped advisory lock on the
 * (job, device) pair, so two concurrent runs serialise: the second waits until
 * the first commits and then sees the command row the first one wrote.
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db';
import { deviceCommands } from '../db/schema/devices';
import { devicePatches, patchJobResults, patches } from '../db/schema';
import type { ApprovedPatchRef } from './patchJobFinalizer';
import { EFFECTIVE_PATCH_REQUIRES_REBOOT_SQL } from './patchReportedAttributes';

export type EarlierPatchInstall =
  /** No install was sent for this job and device: send one. */
  | { kind: 'none' }
  /**
   * An install was sent and the device already has result rows for the job
   * (queued for an offline device, or closed): another door owns it.
   */
  | { kind: 'recorded'; commandId: string }
  /**
   * An install was sent and nothing is recorded yet: the run that sent it
   * stopped while waiting for the result. Follow that command instead of
   * sending another; `approvedPatches` is the set the command carried.
   */
  | { kind: 'in_flight'; commandId: string; approvedPatches: ApprovedPatchRef[] };

type InstallPayload = {
  patchIds?: unknown;
  patches?: unknown;
};

function patchRefsFromPayload(payload: unknown): Array<{ patchId: string; externalId: string | null }> {
  const value = (payload && typeof payload === 'object' ? payload : {}) as InstallPayload;
  const ids = Array.isArray(value.patchIds) ? value.patchIds.filter((id): id is string => typeof id === 'string') : [];
  const externalIds = new Map<string, string | null>();
  if (Array.isArray(value.patches)) {
    for (const record of value.patches) {
      if (record && typeof record === 'object' && typeof (record as { id?: unknown }).id === 'string') {
        const externalId = (record as { externalId?: unknown }).externalId;
        externalIds.set((record as { id: string }).id, typeof externalId === 'string' ? externalId : null);
      }
    }
  }
  return ids.map((patchId) => ({ patchId, externalId: externalIds.get(patchId) ?? null }));
}

/** Must run inside the device's preparation transaction (the lock is transaction-scoped). */
export async function findEarlierPatchInstall(patchJobId: string, deviceId: string): Promise<EarlierPatchInstall> {
  await db.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`patch-job-device-install:${patchJobId}:${deviceId}`}, 0))`,
  );

  const [earlier] = await db
    .select({ id: deviceCommands.id, payload: deviceCommands.payload })
    .from(deviceCommands)
    .where(
      and(
        eq(deviceCommands.deviceId, deviceId),
        eq(deviceCommands.type, 'install_patches'),
        sql`${deviceCommands.payload}->>'patchJobId' = ${patchJobId}`,
      ),
    )
    .orderBy(desc(deviceCommands.createdAt))
    .limit(1);
  if (!earlier) return { kind: 'none' };

  const recorded = await db
    .select({ id: patchJobResults.id })
    .from(patchJobResults)
    .where(and(eq(patchJobResults.jobId, patchJobId), eq(patchJobResults.deviceId, deviceId)))
    .limit(1);
  if (recorded.length > 0) return { kind: 'recorded', commandId: earlier.id };

  const refs = patchRefsFromPayload(earlier.payload);
  // The static reboot flag is only the fallback the finalizer uses when the
  // agent's own report carries none. It is this device's effective flag, as
  // the first run read it (patchEligibility.ts): agent reports no longer
  // write the shared column.
  const rebootRows = refs.length > 0
    ? await db
      .select({ id: patches.id, requiresReboot: EFFECTIVE_PATCH_REQUIRES_REBOOT_SQL })
      .from(patches)
      .leftJoin(
        devicePatches,
        and(eq(devicePatches.patchId, patches.id), eq(devicePatches.deviceId, deviceId)),
      )
      .where(inArray(patches.id, refs.map((r) => r.patchId)))
    : [];
  const requiresReboot = new Map(rebootRows.map((row) => [row.id, row.requiresReboot]));

  return {
    kind: 'in_flight',
    commandId: earlier.id,
    approvedPatches: refs.map((ref) => ({ ...ref, requiresReboot: requiresReboot.get(ref.patchId) ?? false })),
  };
}
