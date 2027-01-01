/**
 * Software deployment cancel and retry, shared by routes/software.ts and the
 * AI software tools. Moved verbatim from POST /software/deployments/:id/cancel
 * and /retry (after org resolution) so REST and tools run the same code. Each
 * returns `{ status, body }`, exactly what the route sends.
 */
import { z } from 'zod';
import { SOFTWARE_INSTALL_SERVER_TIMEOUT_MS } from '@breeze/shared';
import { and, asc, eq, sql, inArray, isNull, type SQL } from 'drizzle-orm';
import { db, withDbTransaction } from '../db';
import {
  softwareCatalog,
  softwareVersions,
  softwareDeployments,
  deploymentResults,
  softwareInstallMethods,
  devices,
  deviceCommands,
} from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import type { RouteAuditInput } from './auditEvents';
import { canAccessSite, type UserPermissions } from './permissions';
import { buildAndDispatchSoftwareInstalls } from './softwareDeployment';
import {
  dependencyFingerprintError,
  fingerprintSoftwareInstallMethodDependency,
  fingerprintSoftwareVersionDependency,
} from './softwareDependencyIdentity';
import { terminalPayloadErasureSet } from './sensitiveCommandPayload';
import { applyAutomationActionTerminal } from './automationActionResults';
import {
  emptyStatusCounts,
  getDeploymentStatusMap,
  loadScopedSoftwareDeployment,
} from './softwareDeploymentQueries';
import type { PendingInstallDeliveries, SoftwareOpResult } from './softwareDeploymentOps';
import { RESULT_PROCESSING_FAILED_RESULT_STATUS } from './commandResultAcceptance';
import { isPolicyWindowScheduleType } from './softwareDeploymentScheduleTypes';
import { closedAfterSending, wasSentOnce } from './softwareDeploymentWaiting';
import { isOneOf, lockInstallRowsWhere, type InstallRow } from './softwareInstallRowLock';
import { tightenLockTimeout } from '../db/lockTimeout';
import { pgErrorCode } from '../utils/pgErrors';

export const retryDeploymentSchema = z.object({
  deviceIds: z.array(z.string().guid()).max(1000).optional(),
});

export const cancelDeploymentSchema = z.object({
  reason: z.string().max(500).optional()
});

/**
 * POST /deployments/:id/cancel after org resolution: flip pending results to
 * cancelled, settle their automation actions, purge still-queued offline
 * commands, audit, and return the re-aggregated deployment.
 */
export async function cancelSoftwareDeployment(params: {
  auth: AuthContext;
  permissions: UserPermissions | undefined;
  orgId: string;
  deploymentId: string;
  payload: z.infer<typeof cancelDeploymentSchema>;
  audit: (event: RouteAuditInput) => void;
}): Promise<SoftwareOpResult> {
  const { auth, permissions, orgId, deploymentId: id, audit } = params;

  let deployment = await loadScopedSoftwareDeployment({ permissions, orgId, deploymentId: id });
  if (deployment && isPolicyWindowScheduleType(deployment.scheduleType)) return cancelPolicyWindowDeployment(params);
  // While the scheduler can still claim the deployment: its row first, before any
  // result row. The claim holds the same row from its first statement to its
  // commit, so a cancel and a claim run one after the other: the claim then finds
  // no pending result, or this cancel finds the commands the claim has queued.
  // The result rows are read by the UPDATE below, after the lock. Any other
  // deployment is not locked: its automation actions are settled below on a
  // second connection, which must never wait for this transaction.
  if (deployment && deployment.scheduleType !== 'immediate' && !deployment.dispatchedAt) {
    deployment = await loadScopedSoftwareDeployment({ permissions, orgId, deploymentId: id, lock: true });
  }
  if (!deployment) return { status: 404, body: { error: 'Deployment not found' } };

  // Update pending results to cancelled. `.returning()` surfaces which rows
  // carried a queued device_commands link (offline-queue fallback) so the
  // not-yet-delivered commands can be purged below.
  const cancellationCompletedAt = new Date();
  const flipped = await db.update(deploymentResults)
    .set({ status: 'cancelled', completedAt: cancellationCompletedAt })
    .where(and(
      eq(deploymentResults.deploymentId, id),
      eq(deploymentResults.status, 'pending')
    ))
    .returning({
      id: deploymentResults.id,
      deviceCommandId: deploymentResults.deviceCommandId,
    });

  for (const result of flipped) {
    await applyAutomationActionTerminal({
      source: 'cancellation',
      deploymentResultId: result.id,
      terminalStatus: 'cancelled',
      completedAt: cancellationCompletedAt,
    });
  }

  // Honest cancel: a queued-offline install must not execute when the agent
  // eventually reconnects. Cancel the linked device_commands rows that are
  // STILL 'pending' (not yet claimed by the agent) — mirrors the stale
  // reaper's tier-2 guarded cancel, same result payload shape. Delivered
  // ('sent') commands are left alone: in-flight installs run to completion
  // by design, and their late results no-op against the already-cancelled
  // result rows via the pending-status guard.
  const queuedCommandIds = [
    ...new Set(
      flipped
        .map((row) => row.deviceCommandId)
        .filter((commandId): commandId is string => typeof commandId === 'string'),
    ),
  ];
  let cancelledQueuedCommands = 0;
  if (queuedCommandIds.length > 0) {
    const cancelledCommands = await db.update(deviceCommands)
      .set({
        status: 'cancelled',
        completedAt: new Date(),
        result: {
          status: 'cancelled',
          error: 'Deployment cancelled before delivery',
          cancelledBy: auth.user?.id ?? 'software-deployment-cancel',
        },
        ...terminalPayloadErasureSet(),
      })
      .where(and(
        inArray(deviceCommands.id, queuedCommandIds),
        eq(deviceCommands.status, 'pending'),
      ))
      .returning({ id: deviceCommands.id });
    cancelledQueuedCommands = cancelledCommands.length;
  }

  audit({
    orgId,
    action: 'software.deployment.cancel',
    resourceType: 'software_deployment',
    resourceId: id,
    resourceName: deployment.name,
    details: {
      cancelledResultCount: flipped.length,
      cancelledQueuedCommands,
    },
  });

  const statusMap = await getDeploymentStatusMap([deployment]);
  const entry = statusMap.get(id);

  return {
    status: 200,
    body: {
      data: {
        ...deployment,
        status: entry?.status ?? 'cancelled',
        counts: entry?.counts ?? emptyStatusCounts(),
      },
      cancelledQueuedCommands,
    },
  };
}

// ---------------------------------------------------------------------------
// Retry dispatch helper
// ---------------------------------------------------------------------------

// Re-dispatch a retried device subset through the shared fan-out
// (services/softwareDeployment.ts). `scopeToDeviceIds` restricts the shared
// builder's failure pre-writes (EDR resolution error, missing installer,
// unresolvable `{{...}}` variables) to the retried rows only — previously
// COMPLETED rows are never clobbered to failed. The version/catalog lookups
// live here because the builder takes them as inputs; if either row has been
// deleted since the original dispatch, fail just the retried rows.
export async function redispatchSoftwareInstall(opts: {
  deployment: typeof softwareDeployments.$inferSelect;
  orgId: string;
  deviceIds: string[];
  createdBy: string | null;
  /** Post-bump retryCount per device, keyed by deviceId — see the caller. */
  deviceRetryCounts: Record<string, number>;
  /** #7347 — collects the fan-out's deferred push; the route runs it after commit. */
  deliveries: PendingInstallDeliveries;
}): Promise<{ dispatchedDeviceIds: string[]; error?: string }> {
  const { deployment, orgId, deviceIds, createdBy, deviceRetryCounts, deliveries } = opts;

  const failTargets = async (errorMessage: string) => {
    await db.update(deploymentResults)
      .set({ status: 'failed', errorMessage, completedAt: new Date() })
      .where(and(
        eq(deploymentResults.deploymentId, deployment.id),
        inArray(deploymentResults.deviceId, deviceIds),
      ));
  };

  // Package-manager deployment: re-resolve the install method instead of a
  // version. The version intent lives in `options` (written at create).
  if (deployment.installMethodId) {
    const [method] = await db.select().from(softwareInstallMethods)
      .where(eq(softwareInstallMethods.id, deployment.installMethodId));
    if (!method) {
      const error = 'Install method no longer exists for this deployment';
      await failTargets(error);
      return { dispatchedDeviceIds: [], error };
    }
    const [managerCatalogItem] = await db.select({
      id: softwareCatalog.id,
      orgId: softwareCatalog.orgId,
      name: softwareCatalog.name,
      integrationProvider: softwareCatalog.integrationProvider,
    }).from(softwareCatalog)
      // Deliberately NOT filtered on deletedAt: a deployment created before its
      // package was archived (#4980) still dispatches.
      .where(eq(softwareCatalog.id, method.catalogId));
    if (!managerCatalogItem) {
      const error = 'Catalog item no longer exists for this deployment';
      await failTargets(error);
      return { dispatchedDeviceIds: [], error };
    }
    const dependencyError = dependencyFingerprintError(
      deployment.dependencyFingerprint,
      fingerprintSoftwareInstallMethodDependency(method, managerCatalogItem),
    );
    if (dependencyError) {
      await failTargets(dependencyError);
      return { dispatchedDeviceIds: [], error: dependencyError };
    }
    const opts = (deployment.options ?? null) as Record<string, unknown> | null;
    const fanout = await buildAndDispatchSoftwareInstalls({
      deploymentId: deployment.id,
      orgId,
      installMethod: method,
      versionMode: opts?.versionMode === 'exact' ? 'exact' : 'latest',
      requestedVersion: typeof opts?.requestedVersion === 'string' ? opts.requestedVersion : null,
      catalogItem: managerCatalogItem,
      deviceIds,
      scopeToDeviceIds: deviceIds,
      options: opts,
      createdBy,
      markDispatched: false,
      deviceRetryCounts,
      deferDelivery: true,
    });
    if (fanout.deliver) deliveries.push(fanout.deliver);
    return {
      dispatchedDeviceIds: fanout.dispatchedDeviceIds,
      ...(fanout.status === 'failed' && fanout.message ? { error: fanout.message } : {}),
    };
  }

  const [versionRecord] = await db.select().from(softwareVersions)
    .where(eq(softwareVersions.id, deployment.softwareVersionId!));
  if (!versionRecord) {
    const error = 'Software version no longer exists for this deployment';
    await failTargets(error);
    return { dispatchedDeviceIds: [], error };
  }

  const [catalogItem] = await db.select({
    id: softwareCatalog.id,
    orgId: softwareCatalog.orgId,
    name: softwareCatalog.name,
    integrationProvider: softwareCatalog.integrationProvider,
  }).from(softwareCatalog)
    // Deliberately NOT filtered on deletedAt — see the manager branch above.
    .where(eq(softwareCatalog.id, versionRecord.catalogId));
  if (!catalogItem) {
    const error = 'Catalog item no longer exists for this deployment';
    await failTargets(error);
    return { dispatchedDeviceIds: [], error };
  }

  const dependencyError = dependencyFingerprintError(
    deployment.dependencyFingerprint,
    fingerprintSoftwareVersionDependency(versionRecord, catalogItem),
  );
  if (dependencyError) {
    await failTargets(dependencyError);
    return { dispatchedDeviceIds: [], error: dependencyError };
  }

  // markDispatched: false — the deployment already carries its dispatched_at
  // claim from the original run; a retry must not re-stamp it.
  const fanout = await buildAndDispatchSoftwareInstalls({
    deploymentId: deployment.id,
    orgId,
    versionRecord,
    catalogItem,
    deviceIds,
    scopeToDeviceIds: deviceIds,
    options: (deployment.options ?? null) as Record<string, unknown> | null,
    createdBy,
    markDispatched: false,
    deviceRetryCounts,
    deferDelivery: true,
  });
  if (fanout.deliver) deliveries.push(fanout.deliver);

  return {
    dispatchedDeviceIds: fanout.dispatchedDeviceIds,
    ...(fanout.status === 'failed' && fanout.message ? { error: fanout.message } : {}),
  };
}
/**
 * POST /deployments/:id/retry after org resolution: flip the targeted failed
 * rows back to pending (bumping retryCount), re-dispatch them through the
 * shared fan-out with every push deferred into `deliveries`, audit, and report
 * retried/skipped devices. Must run inside commitThenDeliverWithAuth (or the
 * route's commitThenDeliver) so the pushes go out only after commit (#7347).
 */
export async function retrySoftwareDeployment(params: {
  auth: AuthContext;
  permissions: UserPermissions | undefined;
  orgId: string;
  deploymentId: string;
  payload: z.infer<typeof retryDeploymentSchema>;
  createdBy: string | null;
  deliveries: PendingInstallDeliveries;
  audit: (event: RouteAuditInput) => void;
}): Promise<SoftwareOpResult> {
  const { permissions, orgId, deploymentId: id, createdBy, deliveries, audit } = params;
  const { deviceIds } = params.payload;

  // Strict parent, same as list/summary/get/cancel. The per-device retry
  // narrowing below is not sufficient on its own: without this the parent
  // still resolves for a site-restricted caller, so a deployment that
  // `GET /deployments/:id` refuses to show is still confirmed to exist here
  // (and remains mutable) — an existence oracle around the gate.
  const deployment = await loadScopedSoftwareDeployment({ permissions, orgId, deploymentId: id });
  if (!deployment) return { status: 404, body: { error: 'Deployment not found' } };
  if (isPolicyWindowScheduleType(deployment.scheduleType)) return retryPolicyWindowDeployment(params);

  // Retrying an undispatched scheduled/maintenance deployment makes no sense —
  // its rows are pending because the scheduler hasn't run it yet, not failed.
  if (!deployment.dispatchedAt) {
    return {
      status: 409,
      body: { error: 'Deployment has not been dispatched yet — only deployments that already ran can be retried' },
    };
  }

  // Site is an app-layer concept only — RLS doesn't defend it — so a
  // site-restricted caller must not be able to re-trigger installs on
  // devices in sites outside their allowlist (see PR #864/#868).
  let siteAllowedDeviceIds: string[] | null = null;
  if (permissions?.allowedSiteIds) {
    const orgDevices = await db
      .select({ id: devices.id, siteId: devices.siteId })
      .from(devices)
      .where(eq(devices.orgId, orgId));
    siteAllowedDeviceIds = orgDevices
      .filter((device) => typeof device.siteId === 'string' && canAccessSite(permissions, device.siteId))
      .map((device) => device.id);
    if (siteAllowedDeviceIds.length === 0) {
      return { status: 200, body: { retriedDeviceIds: [], skippedDeviceIds: deviceIds ?? [] } };
    }
  }

  // Flip targeted failed rows back to pending, bumping retryCount and
  // clearing prior-attempt fields. .returning() tells us which rows actually
  // flipped — requested devices that were not in failed status (or not part
  // of this deployment), or outside the caller's site scope, are reported as
  // skipped.
  const conditions = [
    eq(deploymentResults.deploymentId, id),
    eq(deploymentResults.status, 'failed'),
  ];
  if (deviceIds && deviceIds.length > 0) {
    conditions.push(inArray(deploymentResults.deviceId, deviceIds));
  }
  if (siteAllowedDeviceIds) {
    conditions.push(inArray(deploymentResults.deviceId, siteAllowedDeviceIds));
  }

  // .returning() also carries the post-increment retryCount per device
  // (not just deviceId) — the re-dispatch below MUST bake this NEW attempt
  // number into the WS command id it builds so a late result from the
  // attempt being retried can never be misattributed to this one (see
  // dispatchSoftwareInstallToDevice / applySoftwareInstallResult). This
  // UPDATE...RETURNING is the ordering guarantee: retryCount is bumped in
  // the DB before redispatchSoftwareInstall (and therefore the new command
  // id) is ever constructed.
  const flipped = await db.update(deploymentResults)
    .set({
      status: 'pending',
      retryCount: sql`${deploymentResults.retryCount} + 1`,
      startedAt: null,
      completedAt: null,
      exitCode: null,
      output: null,
      errorMessage: null,
      deviceCommandId: null,
    })
    .where(and(...conditions))
    .returning({ deviceId: deploymentResults.deviceId, retryCount: deploymentResults.retryCount });

  const retriedDeviceIds = flipped.map((row) => row.deviceId);
  const retriedSet = new Set(retriedDeviceIds);
  const skippedDeviceIds = (deviceIds ?? []).filter((deviceId) => !retriedSet.has(deviceId));
  const deviceRetryCounts = Object.fromEntries(
    flipped.map((row) => [row.deviceId, row.retryCount]),
  );

  let dispatchError: string | undefined;
  if (retriedDeviceIds.length > 0) {
    const dispatchResult = await redispatchSoftwareInstall({
      deployment,
      orgId,
      deviceIds: retriedDeviceIds,
      createdBy,
      deviceRetryCounts,
      deliveries,
    });
    dispatchError = dispatchResult.error;
  }

  audit({
    orgId,
    action: 'software.deployment.retry',
    resourceType: 'software_deployment',
    resourceId: id,
    resourceName: deployment.name,
    details: {
      retriedCount: retriedDeviceIds.length,
      skippedCount: skippedDeviceIds.length,
      ...(deviceIds && deviceIds.length > 0 ? { requestedDeviceIds: deviceIds } : {}),
    },
  });

  return {
    status: 200,
    body: {
      retriedDeviceIds,
      skippedDeviceIds,
      ...(dispatchError ? { message: dispatchError } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Deployments in each device's own maintenance window (`policy_window`)
// ---------------------------------------------------------------------------

/** How long a device waits for a window, from the creation of the deployment or from a retry. */
export const POLICY_WINDOW_WAIT_MS = 35 * 24 * 60 * 60 * 1000;

const LOCK_ATTEMPTS = 10;
const DEVICE_LOCK_WAIT_MS = 3000;

/** Ends the action with this answer. Thrown, so that its savepoint undoes every write and gives every lock back. */
class ActionRefused extends Error {
  constructor(readonly answer: SoftwareOpResult) {
    super('policy window action refused');
  }
}
/** Another transaction holds this device. */
class DeviceBusy extends Error {
  constructor(readonly deviceId: string) {
    super('device busy');
  }
}
const deploymentNotFound = (): ActionRefused =>
  new ActionRefused({ status: 404, body: { error: 'Deployment not found' } });
const deviceBeingChanged = (): ActionRefused =>
  new ActionRefused({ status: 409, body: { error: 'A device of this deployment is being changed. Try again in a moment.' } });

/**
 * Runs `action` with the deployment and the devices of its rows in `status`
 * locked, in this order; `action` goes on with result rows by id and then
 * commands by id. A start, a cancel and a retry run one after the other.
 *
 * It never waits for a device while it holds anything. A merge of two
 * organizations takes devices before deployments, and the clean-up of Quick
 * Support takes a device and its rows, then the next device and its rows, in no
 * fixed order: no order of waits fits both. So the devices are taken with skip.
 * When one is busy, everything is given back, that device alone is waited for,
 * and all starts again. While the devices are held, no path that takes the rows
 * of several devices can be inside one of them, so the rows can be waited for.
 *
 * The lock on a device is a key share: a heartbeat does not wait for it.
 */
async function withPolicyWindowLocks(
  params: { permissions: UserPermissions | undefined; orgId: string; deploymentId: string },
  rows: { status: 'pending' | 'failed'; deviceIds?: string[] },
  action: (deployment: typeof softwareDeployments.$inferSelect, devices: LockedDevice[]) => Promise<SoftwareOpResult>,
): Promise<SoftwareOpResult> {
  const { permissions, orgId, deploymentId } = params;
  const wanted = and(
    eq(deploymentResults.deploymentId, deploymentId),
    eq(deploymentResults.status, rows.status),
    rows.deviceIds && isOneOf(deploymentResults.deviceId, rows.deviceIds),
  );
  try {
    for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
      try {
        return await withDbTransaction(async () => {
          const deployment = await loadScopedSoftwareDeployment({ permissions, orgId, deploymentId, lock: true });
          if (!deployment) throw deploymentNotFound();
          const lockedDevices = await lockDevicesOfRows(wanted);
          // That read saw the sites from before it waited for the deployment. Asked
          // once more with a new statement: now no locked device can change its site.
          if (permissions?.allowedSiteIds && !await loadScopedSoftwareDeployment({ permissions, orgId, deploymentId })) throw deploymentNotFound();
          return action(deployment, lockedDevices);
        });
      } catch (err) {
        if (!(err instanceof DeviceBusy)) throw err;
        await waitForDevice(err.deviceId);
      }
    }
    throw deviceBeingChanged();
  } catch (err) {
    if (err instanceof ActionRefused) return err.answer;
    throw err;
  }
}

interface LockedDevice {
  id: string;
  orgId: string;
  status: string;
}

/** The devices of these rows, locked without waiting. Throws {@link DeviceBusy} when one is held. */
async function lockDevicesOfRows(rows: SQL | undefined): Promise<LockedDevice[]> {
  const ofRows = inArray(devices.id, db.select({ id: deploymentResults.deviceId }).from(deploymentResults).where(rows));
  const locked = await db
    .select({ id: devices.id, orgId: devices.orgId, status: devices.status })
    .from(devices)
    .where(ofRows)
    .orderBy(asc(devices.id))
    .for('key share', { skipLocked: true });
  const lockedIds = new Set(locked.map(({ id }) => id));
  // A plain read sees a device that is held.
  const all = await db.select({ id: devices.id }).from(devices).where(ofRows);
  const busy = all.find(({ id }) => !lockedIds.has(id));
  if (busy) throw new DeviceBusy(busy.id);
  return locked;
}

/** Waits until nobody else holds the device, for a bounded time, and keeps nothing. */
async function waitForDevice(deviceId: string): Promise<void> {
  const free = new Error('the device is free');
  try {
    await withDbTransaction(async () => {
      // Both end with the savepoint: the limit of the wait, and the lock.
      await tightenLockTimeout(db, DEVICE_LOCK_WAIT_MS);
      await db.select({ id: devices.id }).from(devices).where(eq(devices.id, deviceId)).for('key share');
      throw free;
    });
  } catch (err) {
    if (err === free) return;
    if (pgErrorCode(err) === '55P03') throw deviceBeingChanged();
    throw err;
  }
}

/** Whether the agent answered this command. What the server or a person wrote in its place is no answer. */
function wasAnswered(command: { status: string; result: unknown }): boolean {
  if (command.status === 'completed') return true;
  const status = (command.result as { status?: unknown } | null | undefined)?.status;
  return command.status === 'failed'
    && (status === 'completed' || status === 'failed' || status === RESULT_PROCESSING_FAILED_RESULT_STATUS);
}

/**
 * The commands that these rows name, locked by id. The rows are locked before.
 * Waits for a claim that holds one, and then sees it as handed over.
 */
async function lockCommandsOfRows(rows: readonly InstallRow[]) {
  return db
    .select({ id: deviceCommands.id, status: deviceCommands.status, executedAt: deviceCommands.executedAt, result: deviceCommands.result })
    .from(deviceCommands)
    .where(isOneOf(deviceCommands.id, rows.flatMap(({ deviceCommandId }) => deviceCommandId ?? [])))
    .orderBy(asc(deviceCommands.id))
    .for('update');
}

/**
 * Closes those of these locked commands that could still be handed over. One
 * that was sent once ends as a server timeout, which still accepts a late
 * answer. Returns how many it closed.
 */
async function closeQueuedCommands(
  commands: Awaited<ReturnType<typeof lockCommandsOfRows>>,
  end: { neverSent: Record<string, unknown>; sentOnce: Record<string, unknown> },
  now: Date,
): Promise<number> {
  const queued = commands.filter(({ status }) => status === 'pending');
  const close = async (sent: boolean, set: { status: 'cancelled' | 'failed'; result: Record<string, unknown> }) => (await db
    .update(deviceCommands)
    .set({ ...set, completedAt: now, ...terminalPayloadErasureSet() })
    .where(and(
      isOneOf(deviceCommands.id, queued.filter(({ result }) => wasSentOnce(result) === sent).map(({ id }) => id)),
      eq(deviceCommands.status, 'pending'),
    ))
    .returning({ id: deviceCommands.id })).length;
  return await close(false, { status: 'cancelled', result: { status: 'cancelled', ...end.neverSent } })
    + await close(true, closedAfterSending(end.sentOnce));
}

/**
 * Cancel (§2.6 of the spec). Decided for each row under the locks:
 * - it waits: cancelled;
 * - its command is queued, or ended without ever being handed over: row and
 *   command are cancelled. A command that was sent once is closed as a server
 *   timeout, which still accepts a late answer;
 * - the device has its command, or had it: the row stays pending and notes the
 *   request. What becomes of the command then ends it.
 *
 * Settles no automation action: no automation creates such a deployment, and it
 * would use a second connection while this one holds the deployment.
 */
function cancelPolicyWindowDeployment(params: Parameters<typeof cancelSoftwareDeployment>[0]): Promise<SoftwareOpResult> {
  const { auth, orgId, deploymentId: id, audit } = params;
  return withPolicyWindowLocks(params, { status: 'pending' }, async (deployment, lockedDevices) => {
    const rows = await lockInstallRowsWhere(db, and(
      eq(deploymentResults.deploymentId, id),
      eq(deploymentResults.status, 'pending'),
      isOneOf(deploymentResults.deviceId, lockedDevices.map((device) => device.id)),
    ));
    const commands = new Map((await lockCommandsOfRows(rows)).map((command) => [command.id, command]));

    const waiting: string[] = [];
    const queued: string[] = [];
    const handedOver: string[] = [];
    for (const row of rows) {
      const command = row.deviceCommandId === null ? undefined : commands.get(row.deviceCommandId);
      if (row.windowNextCheckAt !== null) waiting.push(row.id);
      else if (command && command.status !== 'sent' && command.executedAt === null && !wasAnswered(command)) queued.push(row.id);
      // Also a row whose command is missing: nobody knows, so the sweep of rows ends it.
      else handedOver.push(row.id);
    }

    const now = new Date();
    const cancelRows = async (ids: string[]) => (await db
      .update(deploymentResults)
      .set({ status: 'cancelled', completedAt: now, windowNextCheckAt: null })
      .where(and(isOneOf(deploymentResults.id, ids), eq(deploymentResults.status, 'pending')))
      .returning({ id: deploymentResults.id })).length;
    const cancelledWaiting = await cancelRows(waiting);
    const cancelledQueued = await cancelRows(queued);
    const alreadyHandedOver = (await db
      .update(deploymentResults)
      .set({ cancelRequestedAt: sql`clock_timestamp()` })
      .where(and(isOneOf(deploymentResults.id, handedOver), isNull(deploymentResults.cancelRequestedAt)))
      .returning({ id: deploymentResults.id })).length;

    // Every command that could still be handed over, also an old one of a waiting row.
    const cancelledBy = auth.user?.id ?? 'software-deployment-cancel';
    const cancelledQueuedCommands = await closeQueuedCommands([...commands.values()], {
      neverSent: { error: 'Deployment cancelled before delivery', cancelledBy },
      sentOnce: { reason: 'cancelled_after_sending', cancelledBy },
    }, now);

    const counted = { cancelledQueuedCommands, cancelledWaiting, cancelledQueued, alreadyHandedOver };
    audit({
      orgId,
      action: 'software.deployment.cancel',
      resourceType: 'software_deployment',
      resourceId: id,
      resourceName: deployment.name,
      details: { cancelledResultCount: cancelledWaiting + cancelledQueued, ...counted },
    });
    const entry = (await getDeploymentStatusMap([deployment])).get(id);
    return {
      status: 200,
      body: {
        data: { ...deployment, status: entry?.status ?? 'cancelled', counts: entry?.counts ?? emptyStatusCounts() },
        ...counted,
      },
    };
  });
}

/**
 * Retry (§2.7 of the spec). The failed devices wait for a window again, with a
 * new end of the wait and the next attempt number. It queues nothing: the
 * scheduler starts them, and asks {@link earliestSafeStart} first. For that the
 * link to the last command stays until the next start replaces it. A command that
 * is still queued is closed: it must not start while the device waits.
 *
 * A device that was decommissioned or is in another organization is left out:
 * nothing can start on it. The lock on the device holds off a decommission and a
 * move until the commit, and each of these two then ends the row that waits. One
 * that is decommissioned without them ends at the next check of the scheduler.
 */
function retryPolicyWindowDeployment(params: Parameters<typeof retrySoftwareDeployment>[0]): Promise<SoftwareOpResult> {
  const { orgId, deploymentId: id, audit } = params;
  // As the database writes them, each once: `skippedDeviceIds` is compared with its ids.
  const deviceIds = [...new Set((params.payload.deviceIds ?? []).map((deviceId) => deviceId.toLowerCase()))];
  const named = deviceIds.length > 0 ? { deviceIds } : {};
  return withPolicyWindowLocks(params, { status: 'failed', ...named }, async (deployment, lockedDevices) => {
    const startable = lockedDevices.filter((device) => device.orgId === deployment.orgId && device.status !== 'decommissioned');
    const rows = await lockInstallRowsWhere(db, and(
      eq(deploymentResults.deploymentId, id),
      eq(deploymentResults.status, 'failed'),
      isOneOf(deploymentResults.deviceId, startable.map((device) => device.id)),
    ));
    await closeQueuedCommands(await lockCommandsOfRows(rows), {
      neverSent: { reason: 'attempt_ended', error: 'Its attempt was over when a person retried the install. It was never sent to the device.' },
      sentOnce: { reason: 'attempt_ended' },
    }, new Date());
    const retried = await db
      .update(deploymentResults)
      .set({
        status: 'pending',
        retryCount: sql`${deploymentResults.retryCount} + 1`,
        // The clock that the scheduler's read and the deadline of a command compare with.
        windowNextCheckAt: sql`clock_timestamp()`,
        windowWaitUntil: sql`clock_timestamp() + make_interval(secs => ${POLICY_WINDOW_WAIT_MS / 1000})`,
        // What the last check found belongs to the wait that is over: not looked up yet.
        windowOpensAt: null,
        windowClosesAt: null,
        dispatchedAt: null,
        cancelRequestedAt: null,
        startedAt: null,
        completedAt: null,
        exitCode: null,
        output: null,
        errorMessage: null,
      })
      .where(and(isOneOf(deploymentResults.id, rows.map((row) => row.id)), eq(deploymentResults.status, 'failed')))
      .returning({ deviceId: deploymentResults.deviceId });

    const retriedSet = new Set(retried.map((row) => row.deviceId));
    const retriedDeviceIds = rows.map((row) => row.deviceId).filter((deviceId) => retriedSet.has(deviceId));
    const skippedDeviceIds = deviceIds.filter((deviceId) => !retriedSet.has(deviceId));
    audit({
      orgId,
      action: 'software.deployment.retry',
      resourceType: 'software_deployment',
      resourceId: id,
      resourceName: deployment.name,
      details: {
        retriedCount: retriedDeviceIds.length,
        skippedCount: skippedDeviceIds.length,
        // How many were named, not which. Nobody named any: all that failed.
        ...(deviceIds.length > 0 ? { requestedCount: deviceIds.length } : {}),
      },
    });
    return { status: 200, body: { retriedDeviceIds, skippedDeviceIds } };
  });
}

/**
 * When the next install of a waiting `policy_window` row may start without
 * running beside the last one (§2.7 of the spec). Null: at once. `command` is the
 * one that the row names, null when it is not there any more; read both under the
 * lock of the row.
 *
 * At once: the row never had a command, or its command was never handed over,
 * was given back, or was answered. Else twice the install timeout after the
 * handover: the timeout covers what the agent allows for one install, the second
 * one covers the agent's own queue. A timeout of the server and a command that a
 * person marked as failed are no answers.
 *
 * The caller compares the time with the clock of the database
 * (`clock_timestamp()`).
 */
export function earliestSafeStart(
  row: Pick<InstallRow, 'deviceCommandId' | 'windowWaitUntil'>,
  command: { status: string; executedAt: Date | null; deliverBy: Date | null; result: unknown } | null,
): Date | null {
  if (row.deviceCommandId === null) return null;
  const isOpen = command?.status === 'pending' || command?.status === 'sent';
  if (command && !isOpen && (command.executedAt === null || wasAnswered(command))) return null;
  // One that is queued can still be handed over until its deadline. Without any
  // time, the begin of the wait: the last command is older than the retry.
  const from = (command?.status === 'pending' ? command.deliverBy : command?.executedAt)?.getTime()
    ?? (row.windowWaitUntil === null ? Date.now() : row.windowWaitUntil.getTime() - POLICY_WINDOW_WAIT_MS);
  return new Date(from + 2 * SOFTWARE_INSTALL_SERVER_TIMEOUT_MS);
}
