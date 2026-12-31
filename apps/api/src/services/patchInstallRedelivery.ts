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
 * (job, device) pair ({@link lockPatchJobDevice}), so two concurrent runs serialise: the second waits until
 * the first commits and then sees the command row the first one wrote.
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db';
import { deviceCommands } from '../db/schema/devices';
import { devicePatches, patchJobResults, patches } from '../db/schema';
import type { ApprovedPatchRef } from './patchJobFinalizer';
import { EFFECTIVE_PATCH_REQUIRES_REBOOT_SQL } from './patchReportedAttributes';

export type EarlierPatchInstall =
  /** No install was sent for this job and device, and nothing is recorded: send one. */
  | { kind: 'none' }
  /**
   * The device already has result rows for the job (queued for an offline
   * device, or closed): another door owns it. `commandId` is null for a device
   * that was recorded without an install, such as a skipped one.
   */
  | { kind: 'recorded'; commandId: string | null }
  /**
   * An install was sent and nothing is recorded yet: the run that sent it
   * stopped while waiting for the result. Hand that command over instead of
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

/**
 * One writer at a time for a device of a job, until the caller's transaction
 * ends: the task that sends its install, the task that waited for the result,
 * and the sweep that finds either of them gone (jobs/patchRunRecovery.ts).
 * Taken before any row lock.
 */
export async function lockPatchJobDevice(patchJobId: string, deviceId: string): Promise<void> {
  await db.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`patch-job-device-install:${patchJobId}:${deviceId}`}, 0))`,
  );
}

/**
 * Keeps the end of a run and its sending tasks apart, until the caller's
 * transaction ends. A task that prepares an install shares the lock; a completion
 * check that may close the job, and record the devices nothing was sent to, has it
 * alone. Taken before every other lock.
 */
export async function lockPatchRun(patchJobId: string, mode: 'to-send' | 'to-close'): Promise<void> {
  const key = sql`hashtextextended(${`patch-job-run:${patchJobId}`}, 0)`;
  await db.execute(mode === 'to-send' ? sql`SELECT pg_advisory_xact_lock_shared(${key})` : sql`SELECT pg_advisory_xact_lock(${key})`);
}

/** Must run inside the device's preparation transaction (the lock is transaction-scoped). */
export async function findEarlierPatchInstall(patchJobId: string, deviceId: string): Promise<EarlierPatchInstall> {
  await lockPatchJobDevice(patchJobId, deviceId);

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

  const recorded = await db
    .select({ id: patchJobResults.id })
    .from(patchJobResults)
    .where(and(eq(patchJobResults.jobId, patchJobId), eq(patchJobResults.deviceId, deviceId)))
    .limit(1);
  if (recorded.length > 0) return { kind: 'recorded', commandId: earlier?.id ?? null };
  if (!earlier) return { kind: 'none' };

  return { kind: 'in_flight', commandId: earlier.id, approvedPatches: await patchesOfInstall(db, deviceId, earlier.payload) };
}

/** The patches a sent install carries, for a device that has no rows to read them from. */
export async function patchesOfInstall(
  executor: Pick<typeof db, 'select'>,
  deviceId: string,
  payload: unknown,
): Promise<ApprovedPatchRef[]> {
  const refs = patchRefsFromPayload(payload);
  if (refs.length === 0) return [];
  // The static reboot flag is only the fallback the finalizer uses when the
  // agent's own report carries none. It is this device's effective flag, as
  // the first run read it (patchEligibility.ts): agent reports no longer
  // write the shared column.
  const rebootRows = await executor
    .select({ id: patches.id, requiresReboot: EFFECTIVE_PATCH_REQUIRES_REBOOT_SQL })
    .from(patches)
    .leftJoin(
      devicePatches,
      and(eq(devicePatches.patchId, patches.id), eq(devicePatches.deviceId, deviceId)),
    )
    .where(inArray(patches.id, refs.map((r) => r.patchId)));
  const requiresReboot = new Map(rebootRows.map((row) => [row.id, row.requiresReboot]));
  return refs.map((ref) => ({ ...ref, requiresReboot: requiresReboot.get(ref.patchId) ?? false }));
}
