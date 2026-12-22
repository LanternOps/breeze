/**
 * Stop removal runs and list a title's runs (#8959 W3a). Request path, under
 * the caller's DB context: a run the caller cannot see (another organization)
 * is not found.
 *
 * Stop cancels only the run's commands that no agent has claimed yet
 * (`pending`), through cancelDeviceCommands; a claimed command keeps running
 * and its result still lands on its target (W3b).
 */
import { and, desc, eq, inArray, isNull, notExists, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { SOFTWARE_REMOVAL_STOP_MAX_RUNS, type SoftwareRemovalRunSummary } from '@breeze/shared';
import { db } from '../../db';
import { deviceCommands, devices, softwareRemovalRuns, softwareRemovalRunTargets } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { CommandTypes } from '../commandQueue';
import { cancelDeviceCommands } from '../commandCancelPropagation';
import type { RemovalTitle } from './scope';

export const SOFTWARE_REMOVAL_LIST_LIMIT = 10;

export interface StoppedRemovalRun {
  runId: string;
  orgId: string;
  softwareName: string;
  /** Uninstall commands cancelled before any agent claimed them. */
  cancelled: number;
  /** False when the run had already finished or been stopped. */
  stopped: boolean;
}

export type StopRemovalRunsResult =
  | { ok: true; runs: StoppedRemovalRun[] }
  | { ok: false; reason: 'not_found' | 'outside_sites' };

export async function stopRemovalRuns(params: {
  auth: AuthContext;
  allowedSiteIds: string[] | null;
  runIds: readonly string[];
  userId: string;
}): Promise<StopRemovalRunsResult> {
  const { auth, allowedSiteIds, runIds, userId } = params;
  const conditions: SQL[] = [inArray(softwareRemovalRuns.id, [...runIds])];
  const orgCondition = auth.orgCondition(softwareRemovalRuns.orgId);
  if (orgCondition) conditions.push(orgCondition);

  // Lock order (outcomes.ts): command rows before the run row. A result, a
  // cancel or the reaper holds its command row when it settles the run, so
  // stop takes the runs' pending uninstall commands first; taking the run
  // first could deadlock with them.
  const runIdList = sql.join([...new Set(runIds)].map((id) => sql`${id}`), sql`, `);
  await db.execute(sql`
    SELECT id FROM device_commands
    WHERE type = ${CommandTypes.SOFTWARE_UNINSTALL}
      AND status = 'pending'
      AND payload ->> 'removalRunId' IN (${runIdList})
    ORDER BY id
    FOR UPDATE`);

  const runs = await db
    .select({
      id: softwareRemovalRuns.id,
      orgId: softwareRemovalRuns.orgId,
      softwareName: softwareRemovalRuns.softwareName,
      status: softwareRemovalRuns.status,
    })
    .from(softwareRemovalRuns)
    .where(and(...conditions))
    .for('update');
  if (runs.length !== new Set(runIds).size) return { ok: false, reason: 'not_found' };

  // A site-restricted caller may stop only runs whose every device sits in
  // their sites now: stopping cancels commands on all of them. The device's
  // current site decides (site_id_snapshot is for display); a device that is
  // gone or not visible counts as outside.
  if (allowedSiteIds) {
    const allowed = new Set(allowedSiteIds);
    const targets = await db
      .select({ siteId: devices.siteId })
      .from(softwareRemovalRunTargets)
      .leftJoin(devices, eq(devices.id, softwareRemovalRunTargets.targetDeviceUuid))
      .where(inArray(softwareRemovalRunTargets.runId, runs.map((r) => r.id)));
    if (targets.some((t) => !t.siteId || !allowed.has(t.siteId))) return { ok: false, reason: 'outside_sites' };
  }

  const out: StoppedRemovalRun[] = [];
  for (const run of runs) {
    if (run.status !== 'running') {
      out.push({ runId: run.id, orgId: run.orgId, softwareName: run.softwareName, cancelled: 0, stopped: false });
      continue;
    }
    const now = new Date();
    const cancelled = await cancelDeviceCommands({
      where: and(
        eq(deviceCommands.type, CommandTypes.SOFTWARE_UNINSTALL),
        eq(deviceCommands.status, 'pending'),
        sql`${deviceCommands.payload} ->> 'removalRunId' = ${run.id}`,
      )!,
      result: { status: 'cancelled', error: 'Removal stopped by a technician' },
      completedAt: now,
    });
    const cancelledIds = cancelled.map((c) => c.id);

    // A target is cancelled once none of its commands can still run. A device
    // with several versions has one command per version, so a target whose
    // other uninstall an agent already claimed stays queued for its result.
    let cancelledTargets = 0;
    if (cancelledIds.length > 0) {
      const touched = await db
        .select({ deviceId: deviceCommands.deviceId })
        .from(deviceCommands)
        .where(inArray(deviceCommands.id, cancelledIds));
      const touchedDevices = Array.from(new Set(touched.map((r) => r.deviceId)));
      const stillRunning = await db
        .select({ deviceId: deviceCommands.deviceId })
        .from(deviceCommands)
        .where(and(
          inArray(deviceCommands.deviceId, touchedDevices),
          eq(deviceCommands.type, CommandTypes.SOFTWARE_UNINSTALL),
          inArray(deviceCommands.status, ['pending', 'sent']),
          sql`${deviceCommands.payload} ->> 'removalRunId' = ${run.id}`,
        ));
      const running = new Set(stillRunning.map((r) => r.deviceId));
      const settled = touchedDevices.filter((id) => !running.has(id));
      if (settled.length > 0) {
        const rows = await db.update(softwareRemovalRunTargets)
          .set({ status: 'cancelled', completedAt: now })
          .where(and(
            eq(softwareRemovalRunTargets.runId, run.id),
            eq(softwareRemovalRunTargets.status, 'queued'),
            inArray(softwareRemovalRunTargets.targetDeviceUuid, settled),
          ))
          .returning({ id: softwareRemovalRunTargets.targetDeviceUuid });
        cancelledTargets = rows.length;
      }
    }

    await db.update(softwareRemovalRuns)
      .set({
        status: 'stopped',
        stoppedByUserId: userId,
        stoppedAt: now,
        devicesCancelled: sql`${softwareRemovalRuns.devicesCancelled} + ${cancelledTargets}`,
      })
      .where(eq(softwareRemovalRuns.id, run.id));
    out.push({ runId: run.id, orgId: run.orgId, softwareName: run.softwareName, cancelled: cancelledIds.length, stopped: true });
  }
  return { ok: true, runs: out };
}

/**
 * The latest runs for one title, newest first, in the caller's organizations.
 * A caller with a site ceiling sees only runs whose every device sits in their
 * sites now (the rule stop applies), so the counters never cover other sites.
 */
export async function listRemovalRuns(params: {
  auth: AuthContext;
  allowedSiteIds: string[] | null;
  orgId?: string;
  title: RemovalTitle;
  /** #8959 W7: only runs in this state (the AI stop reads every running run, up to the stop cap, not the latest 10). */
  status?: SoftwareRemovalRunSummary['status'];
}): Promise<SoftwareRemovalRunSummary[]> {
  const { auth, allowedSiteIds, title } = params;
  if (allowedSiteIds && allowedSiteIds.length === 0) return [];
  const conditions: SQL[] = [
    sql`lower(${softwareRemovalRuns.softwareName}) = lower(${title.name})`,
    title.vendor
      ? sql`lower(coalesce(${softwareRemovalRuns.vendor}, '')) = lower(${title.vendor})`
      : isNull(softwareRemovalRuns.vendor),
  ];
  const orgCondition = params.orgId ? eq(softwareRemovalRuns.orgId, params.orgId) : auth.orgCondition(softwareRemovalRuns.orgId);
  if (orgCondition) conditions.push(orgCondition);
  if (params.status) conditions.push(eq(softwareRemovalRuns.status, params.status));
  if (allowedSiteIds) {
    // The device's current site decides, as for stop; a device that is gone
    // or not visible counts as outside.
    conditions.push(notExists(
      db.select({ one: sql`1` })
        .from(softwareRemovalRunTargets)
        .leftJoin(devices, eq(devices.id, softwareRemovalRunTargets.targetDeviceUuid))
        .where(and(
          eq(softwareRemovalRunTargets.runId, softwareRemovalRuns.id),
          or(
            isNull(devices.siteId),
            notInArray(devices.siteId, allowedSiteIds),
          ),
        )),
    ));
  }

  const rows = await db
    .select()
    .from(softwareRemovalRuns)
    .where(and(...conditions))
    .orderBy(desc(softwareRemovalRuns.createdAt), desc(softwareRemovalRuns.id))
    .limit(params.status ? SOFTWARE_REMOVAL_STOP_MAX_RUNS : SOFTWARE_REMOVAL_LIST_LIMIT);

  return rows.map((r) => ({
    id: r.id,
    orgId: r.orgId,
    softwareName: r.softwareName,
    vendor: r.vendor,
    status: r.status,
    devicesTargeted: r.devicesTargeted,
    devicesSkipped: r.devicesSkipped,
    devicesRemoved: r.devicesRemoved,
    devicesFailed: r.devicesFailed,
    devicesCancelled: r.devicesCancelled,
    requestedByUserId: r.requestedByUserId,
    createdAt: r.createdAt.toISOString(),
    completedAt: r.completedAt?.toISOString() ?? null,
    stoppedAt: r.stoppedAt?.toISOString() ?? null,
  }));
}
