import { Hono } from 'hono';
import type { Context, MiddlewareHandler, Next } from 'hono';
import { zValidator } from '../../lib/validation';
import { z } from 'zod';
import { eq, gt, sql, desc, and, inArray, isNull, or } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db, runAfterDbContextCommit } from '../../db';
import { deviceCommands, devices, scripts } from '../../db/schema';
import { authMiddleware, requireInteractiveSession, requireMfa, requireScope, requirePermission, withAuthDbAccessContext, dbAccessContextFromAuth, type AuthContext } from '../../middleware/auth';
import { lockOfflinePolicy, lockRefusal, type LockRefusalCode } from '../../services/deviceLock';
import type { LockSkipReason } from '@breeze/shared';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import { getPagination, getDeviceWithOrgCheck, canAccessDeviceSite, projectPublicDeviceForCaller } from './helpers';
import { deviceCommandsInCurrentOrg } from './commandOrgScope';
import { refuseBitLockerChoiceMisuse } from './bitLockerChoiceGuard';
import { createCommandSchema, bulkCommandSchema, maintenanceModeSchema, bulkMaintenanceSchema } from './schemas';
import {
  MAINTENANCE_ENTRY_ALLOWED_STATUSES,
  MaintenanceLeaseError,
  applyMaintenanceEntry,
  clearMaintenanceLease,
} from '../../services/deviceMaintenanceLease';
import { canonicalIds, consumeStepUpGrant, maintenanceResourceDigest, validateStepUpGrant, type StepUpGrantBinding } from '../../services/mfaStepUpGrant';
import { getUserEpochs } from '../../services/authEpochs';
import { lockActorAssurance } from '../../services/stepUpActorAssurance';
import { ENABLE_2FA } from '../auth/schemas';
import { writeRouteAudit } from '../../services/auditEvents';
import { commandAuditDetails, sanitizeCommandForHistory } from '../../services/commandAudit';
import { runBulkIsolated } from '../../lib/bulkOps';
import { resolveWakeAvailability, WAKE_LOOKUP_FAILED_AVAILABILITY } from '../../services/wakeAvailability';
import { dispatchWake, type WakeFailure, type WakeFailureCode, type WakePrepared } from '../../services/wakeOnLan';
import { dispatchDeviceCommand } from '../../services/dispatchDeviceCommand';
import type { QueuedCommand } from '../../services/commandQueue';
import { terminalPayloadErasureSet } from '../../services/sensitiveCommandPayload';
import { cancelDeviceCommands } from '../../services/commandCancelPropagation';
import { getTrustedClientIpOrUndefined } from '../../services/clientIp';
import { assertDeviceExecuteAllowed, TrustDeniedError } from '../../services/partnerTrust.commands';
import { trustDenyBody, type TrustDenyCode } from '../../services/partnerTrust';
import { cancelledCommandError } from '../../services/commandCancelMessage';
import { applyAutomationActionTerminal } from '../../services/automationActionResults';
import { SERVER_TIMEOUT_RESULT_STATUS } from '../../services/commandResultAcceptance';
import { captureException } from '../../services/sentry';
import { PG_UUID_REGEX } from '../../utils/uuid';
import { isNetworkIsolationCommand, USE_NETWORK_ISOLATION_ROUTES } from '../../services/networkIsolation/bypass';
import { wakeFailureStatus } from '../../services/wakeFailureStatus';
import {
  isTenantInactiveRefusal,
  TENANT_INACTIVE_COMMAND_REFUSAL_CODE,
  tenantInactiveRefusalResponse,
} from '../../services/tenantWorkEligibility';

export const commandsRoutes = new Hono();

commandsRoutes.use('*', authMiddleware);

const COMMAND_SET_AUTO_UPDATE = 'set_auto_update';

/** #5128 — the `?status=` values `GET /:id/commands` accepts. */
const LISTABLE_COMMAND_STATUSES = ['pending', 'sent', 'completed', 'failed', 'cancelled'] as const;
type ListableCommandStatus = (typeof LISTABLE_COMMAND_STATUSES)[number];
const COMMAND_WAKE_ON_LAN = 'wake_on_lan';

/**
 * A reboot of the device that is still waiting to be handed over (#14905).
 * Queued reboots each run when the device checks in, so a second one would
 * restart it twice. A row past its delivery deadline, or one queued before the
 * device came to its organization, is never handed over and does not count.
 */
async function findWaitingReboot(device: { id: string; orgId: string }): Promise<{ id: string } | undefined> {
  const [waiting] = await db
    .select({ id: deviceCommands.id })
    .from(deviceCommands)
    .where(
      and(
        eq(deviceCommands.deviceId, device.id),
        eq(deviceCommands.type, 'reboot'),
        eq(deviceCommands.status, 'pending'),
        or(isNull(deviceCommands.deliverBy), gt(deviceCommands.deliverBy, new Date())),
        or(
          eq(deviceCommands.submittedOrgId, device.orgId),
          and(isNull(deviceCommands.submittedOrgId), isNull(deviceCommands.deliverBy)),
        ),
      ),
    )
    .limit(1);
  return waiting;
}

// Run before schema validation too: release_containment is deliberately absent from the
// generic schemas, but must receive the same actionable refusal as isolation starts.
const refuseIsolationCommand: MiddlewareHandler = async (c, next) => {
  let body: unknown;
  try { body = await c.req.json(); } catch { return next(); }
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const { type, payload } = body as Record<string, unknown>;
    if (typeof type === 'string' && isNetworkIsolationCommand(type, payload)) {
      return c.json({ error: USE_NETWORK_ISOLATION_ROUTES }, 400);
    }
  }
  return next();
};

// POST /devices/bulk/commands - Queue a command for multiple devices
commandsRoutes.post(
  '/bulk/commands',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  refuseIsolationCommand,
  refuseBitLockerChoiceMisuse('restart-route'),
  zValidator('json', bulkCommandSchema),
  async (c) => {
    const auth = c.get('auth');
    const data = c.req.valid('json');

    if (data.type === 'script') {
      return c.json({ error: 'Script commands must be executed through the scripts endpoint' }, 400);
    }

    const deviceIds = [...new Set(data.deviceIds)];

    // Wake-on-LAN takes a separate path from the generic device_commands
    // insertion: each device needs a relay picked on its LAN, the command
    // row is addressed to that relay (not the offline target), and the
    // dispatch result includes per-device failure codes (NO_RELAY,
    // NO_MACS, etc.) that the UI surfaces in a grouped summary. See
    // services/wakeOnLan.ts + Discussion #694.
    if (data.type === 'wake') {
      const bulkId = randomUUID();
      const succeeded: Array<{
        deviceId: string;
        commandId: string;
        wakeAttemptId: string;
        relayDeviceId: string;
        relayHostname: string;
        broadcast: string;
        delivery?: 'unconfirmed';
      }> = [];
      const failed: Array<{
        deviceId: string;
        code: WakeFailureCode | 'DECOMMISSIONED' | 'TARGET_NOT_FOUND' | 'SITE_ACCESS_DENIED' | TrustDenyCode;
        message: string;
      }> = [];
      const ipAddress = getTrustedClientIpOrUndefined(c);
      const userAgent = c.req.header('user-agent');

      // One availability lookup for the whole batch (fixed statement count),
      // inside the caller's RLS context. Bulk never honours testWake.
      const availability = await withAuthDbAccessContext(auth, () => resolveWakeAvailability(deviceIds));

      // Each authorization and preparation commits independently. Delivery runs
      // in runBulkIsolated's post-commit hook so fast relay results can see both
      // the command and attempt even while later devices are still preparing.
      await runBulkIsolated<WakePrepared | WakeFailure | undefined>(
        dbAccessContextFromAuth(auth),
        deviceIds,
        async (deviceId) => {
          // Per-device authorization — org filtering happens in
          // getDeviceWithOrgCheck and site filtering happens immediately
          // below. dispatchWake itself does NOT independently authorize the
          // caller, so these gates must run before the wake dispatches.
          const device = await getDeviceWithOrgCheck(deviceId, auth);
          if (!device) {
            failed.push({ deviceId, code: 'TARGET_NOT_FOUND', message: 'Device not found or access denied.' });
            return;
          }
          if (!canAccessDeviceSite(device, c.get('permissions') as UserPermissions | undefined)) {
            failed.push({ deviceId, code: 'SITE_ACCESS_DENIED', message: 'Access to this site denied.' });
            return;
          }
          if (device.status === 'decommissioned') {
            failed.push({ deviceId, code: 'DECOMMISSIONED', message: 'Cannot wake a decommissioned device.' });
            return;
          }
          try {
            await assertDeviceExecuteAllowed(deviceId, COMMAND_WAKE_ON_LAN, auth.user.id);
          } catch (error) {
            if (!(error instanceof TrustDeniedError)) throw error;
            failed.push({ deviceId, code: error.code, message: error.reason });
            return;
          }
          return dispatchWake(deviceId, auth.user.id, {
            ipAddress,
            userAgent,
            bulkId,
            availability: availability.get(deviceId) ?? WAKE_LOOKUP_FAILED_AVAILABILITY,
          });
        },
        async (deviceId, prepared) => {
          if (!prepared) return;
          const result = prepared.ok ? await prepared.deliver() : prepared;
          if (result.ok) {
            succeeded.push({
              deviceId,
              commandId: result.commandId,
              wakeAttemptId: result.wakeAttemptId,
              relayDeviceId: result.relayDeviceId,
              relayHostname: result.relayHostname,
              broadcast: result.broadcast,
              ...(result.delivery ? { delivery: result.delivery } : {}),
            });
          } else {
            failed.push({ deviceId, code: result.code, message: result.message });
          }
        },
      );
      // A transaction or delivery exception must still produce one result for
      // that device; never report an uncommitted preparation as successful.
      for (const deviceId of deviceIds) {
        if (!succeeded.some(item => item.deviceId === deviceId) && !failed.some(item => item.deviceId === deviceId)) {
          failed.push({ deviceId, code: 'WS_SEND_FAILED', message: 'Failed to dispatch wake command.' });
        }
      }

      return c.json({ bulkId, succeeded, failed }, 202);
    }

    // Keep admission and preparation in the existing batch transaction. Only
    // deliver and audit after the whole batch has committed.
    type BulkFailureCode =
      | 'TARGET_NOT_FOUND'
      | 'SITE_ACCESS_DENIED'
      | 'DECOMMISSIONED'
      | 'INSERT_FAILED'
      // The device's organization or partner is not active.
      | typeof TENANT_INACTIVE_COMMAND_REFUSAL_CODE
      // Created, then cancelled by the push's claim-time check before delivery.
      | 'CANCELLED'
      // #12321: the payload carried the server-only BitLocker-suspend key.
      | 'BITLOCKER_SUSPEND_NOT_ALLOWED'
      // #13202: the patch policy suspends BitLocker before restarts and the
      // agent is too old to; the restart was not sent.
      | 'AGENT_UPGRADE_REQUIRED'
      // #13202: the same policy, and the restart carried a delay.
      | 'BITLOCKER_SUSPEND_DELAY'
      // #13203: the BitLocker choice was sent for something that is not an operator restart.
      | 'BITLOCKER_CHOICE_NOT_APPLICABLE'
      | TrustDenyCode;
    type BulkFailure = { deviceId: string; code: BulkFailureCode; message: string };
    const { prepared, skipped } = await withAuthDbAccessContext(auth, async () => {
      const prepared: Array<
        | { failure: BulkFailure }
        | { deviceId: string; orgId: string; res: Awaited<ReturnType<typeof dispatchDeviceCommand>> }
      > = [];
      // Devices that completed successfully on a prior call and would queue
      // a duplicate now (the refresh_inventory and reboot dedup paths).
      // Surfaced separately from `failed` so the caller can say "N queued,
      // M already pending" without misreporting deduped devices as failures.
      //
      // #14375: a device whose agent cannot lock its session is also
      // skipped, with the reason, rather than sent a `lock` that could not work.
      const skipped: Array<
        | { deviceId: string; code: 'ALREADY_PENDING'; commandId: string }
        | { deviceId: string; code: LockRefusalCode; reason: LockSkipReason; message: string; minAgentVersion?: string }
      > = [];

      for (const deviceId of deviceIds) {
        const device = await getDeviceWithOrgCheck(deviceId, auth);
        if (!device) {
          prepared.push({ failure: { deviceId, code: 'TARGET_NOT_FOUND', message: 'Device not found or access denied.' } });
          continue;
        }
        // Site denial must win over device-state denials: returning
        // `DECOMMISSIONED` to a site-restricted caller would confirm the
        // device exists, is in a reachable org, and is decommissioned.
        // Keep this in the same order as the wake/single/maintenance paths.
        if (!canAccessDeviceSite(device, c.get('permissions') as UserPermissions | undefined)) {
          prepared.push({ failure: { deviceId, code: 'SITE_ACCESS_DENIED', message: 'Access to this site denied.' } });
          continue;
        }
        if (device.status === 'decommissioned') {
          prepared.push({ failure: { deviceId, code: 'DECOMMISSIONED', message: 'Cannot send commands to a decommissioned device.' } });
          continue;
        }

        try {
          await assertDeviceExecuteAllowed(deviceId, data.type, auth.user.id);
        } catch (error) {
          if (!(error instanceof TrustDeniedError)) throw error;
          prepared.push({ failure: { deviceId, code: error.code, message: error.reason } });
          continue;
        }

        if (data.type === 'lock') {
          const refusal = lockRefusal(device);
          if (refusal) {
            skipped.push({
              deviceId,
              code: refusal.code,
              reason: refusal.skipReason,
              message: refusal.message,
              ...(refusal.minAgentVersion ? { minAgentVersion: refusal.minAgentVersion } : {}),
            });
            continue;
          }
        }

        // Same dedup #856 added to /:id/commands. The bulk path was missed
        // — caught by @xxiaoxiong on #831. Record into `skipped` (not
        // `failed`) so the caller can show an accurate "N queued, M already
        // pending" without misreporting it as an error.
        if (data.type === 'refresh_inventory') {
          const [existingPending] = await db
            .select({ id: deviceCommands.id })
            .from(deviceCommands)
            .where(
              and(
                eq(deviceCommands.deviceId, deviceId),
                eq(deviceCommands.type, 'refresh_inventory'),
                eq(deviceCommands.status, 'pending'),
              ),
            )
            .limit(1);
          if (existingPending) {
            skipped.push({ deviceId, code: 'ALREADY_PENDING', commandId: existingPending.id });
            continue;
          }
        }
        if (data.type === 'reboot') {
          const waiting = await findWaitingReboot(device);
          if (waiting) {
            skipped.push({ deviceId, code: 'ALREADY_PENDING', commandId: waiting.id });
            continue;
          }
        }

        // Persist through the shared enqueue seam, leaving the claim and push
        // for after commit. Keep failures in selection order with preparations.
        try {
          const res = await dispatchDeviceCommand({
            deviceId, type: data.type, payload: data.payload || {}, userId: auth.user.id, deferDelivery: true,
            // #14375: a lock waits at most 15 minutes for an offline device.
            ...(data.type === 'lock' ? { offlinePolicy: lockOfflinePolicy() } : {}),
            bitLockerChoice: data.bitLockerChoice,
          });
          prepared.push({ deviceId, orgId: device.orgId, res });
        } catch (err) {
          prepared.push({ failure: {
            deviceId,
            code: 'INSERT_FAILED',
            message: err instanceof Error ? err.message : 'Failed to queue command.',
          } });
        }
      }
      return { prepared, skipped };
    });

    const commandList: Array<{
      id: string;
      deviceId: string;
      type: string;
      status: string;
      createdAt: Date;
    }> = [];
    const failed: BulkFailure[] = [];
    // Accepted offline work remains separate from failures.
    const queuedOffline: string[] = [];
    for (const entry of prepared) {
      if ('failure' in entry) {
        failed.push(entry.failure);
        continue;
      }
      const { deviceId } = entry;
      let command: QueuedCommand | undefined;
      let delivery: 'delivered' | 'indeterminate' | 'queued_offline' | 'queued_live' | 'cancelled' | undefined;
      try {
        // `wake` never reaches here — it returns from its own relay path above.
        const res = entry.res.ok && entry.res.deliver ? await entry.res.deliver() : entry.res;
        if (!res.ok) {
          if (res.code === 'trust_denied' && res.trust) {
            failed.push({ deviceId, code: res.error as TrustDenyCode, message: res.trust.reason });
          } else if (res.code === 'bitlocker_suspend_not_allowed') {
            failed.push({ deviceId, code: 'BITLOCKER_SUSPEND_NOT_ALLOWED', message: res.error });
          } else if (res.code === 'bitlocker_agent_too_old') {
            failed.push({ deviceId, code: 'AGENT_UPGRADE_REQUIRED', message: res.error });
          } else if (res.code === 'bitlocker_suspend_delay') {
            failed.push({ deviceId, code: 'BITLOCKER_SUSPEND_DELAY', message: res.error });
          } else if (res.code === 'bitlocker_choice_not_applicable') {
            failed.push({ deviceId, code: 'BITLOCKER_CHOICE_NOT_APPLICABLE', message: res.error });
          } else if (isTenantInactiveRefusal(res)) {
            failed.push({ deviceId, code: TENANT_INACTIVE_COMMAND_REFUSAL_CODE, message: res.error });
          } else {
            failed.push({
              deviceId,
              code: res.code === 'device_decommissioned' ? 'DECOMMISSIONED' : 'INSERT_FAILED',
              message: res.error,
            });
          }
          continue;
        }
        if (res.delivery === 'cancelled') {
          // The row exists but will never run: report it as a failure with the
          // reason, not as a queued command.
          failed.push({ deviceId, code: 'CANCELLED', message: cancelledCommandError(res.cancelReason) });
          continue;
        }
        command = res.command;
        delivery = res.delivery;
      } catch (err) {
        failed.push({
          deviceId,
          code: 'INSERT_FAILED',
          message: err instanceof Error ? err.message : 'Failed to queue command.',
        });
        continue;
      }

      commandList.push({
        id: command.id,
        deviceId: command.deviceId,
        type: command.type,
        status: command.status,
        createdAt: command.createdAt
      });
      if (delivery === 'queued_offline') queuedOffline.push(deviceId);

      writeRouteAudit(c, {
        orgId: entry.orgId,
        action: 'device.command.queue',
        resourceType: 'device_command',
        resourceId: command.id,
        resourceName: data.type,
        details: {
          deviceId,
          ...commandAuditDetails(command.id, data.type, data.payload || {}),
          bulk: true,
          delivery,
          ...(data.bitLockerChoice === 'none' ? { bitLockerChoice: 'none' } : {}),
        }
      });
    }

    return c.json({
      commands: commandList,
      failed,
      skipped,
      queuedOffline,
      ...(data.bitLockerChoice ? { bitLockerChoice: data.bitLockerChoice } : {}),
    }, 201);
  }
);

// POST /devices/bulk/maintenance - Enter maintenance mode on many devices
//
// RMM-QA-176 D2. ENTRY ONLY (exit stays per-device — ending suppression needs
// no batching). Registered before the `/:id/…` routes IN THIS FILE so `bulk` is
// never read as a device id: `POST /:id/maintenance` is registered further down
// this file, so this handler must appear above it or Hono matches it with
// id='bulk'. (`POST /bulk/commands` directly above is the existing precedent
// for static-before-:id in this file.) That is not hypothetical: before this
// route existed, `POST /devices/bulk/maintenance` reached the `/:id/maintenance`
// handler and was rejected 400 by `maintenanceModeSchema` — the RED for this
// task. Cross-router shadowing is not the hazard: no other router under
// routes/devices registers POST /bulk/* or /:id/maintenance. Note commandsRoutes
// is NOT mounted last — it is at routes/devices/index.ts:103 with 14 routers
// after it — but later mounts cannot shadow an already-registered path, so the
// mount position is moot.
//
// The gates and helpers this route reuses (requireInteractiveSession,
// STEP_UP_REQUIRED_BODY, maintenanceLeaseErrorResponse) are declared further
// down beside the single-device route; the function declaration is hoisted and
// the consts are only read inside this handler, which runs long after module
// evaluation.
//
// Admission and write order:
//   1. PREFLIGHT, no writes — validate the grant against the digest of the
//      WHOLE deduplicated set, then authorize every device, collecting the
//      ineligible ones. Authorization is decided before anything is written.
//   2. One transaction: SHARE-lock the actor, recheck token/grant epochs,
//      consume the grant once, then lock devices in sorted order and recheck
//      each authorized location before writing. A failed batch rolls back
//      device writes; a consumed Redis grant requires a fresh factor on retry.
commandsRoutes.post(
  '/bulk/maintenance',
  requireScope('organization', 'partner', 'system'),
  requireInteractiveSession(),
  requirePermission(PERMISSIONS.DEVICES_WRITE.resource, PERMISSIONS.DEVICES_WRITE.action),
  requireMfa(),
  zValidator('json', bulkMaintenanceSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const data = c.req.valid('json');
    const now = new Date();
    const permissions = c.get('permissions') as UserPermissions | undefined;
    // Canonical, deduplicated and sorted through the same helper the digest
    // uses, so the set the route acts on is exactly the set the grant covers.
    // A case-sensitive `new Set` here would keep two spellings of one device as
    // two entries, apply the lease twice and write two audit rows (#10119).
    const deviceIds = canonicalIds(data.deviceIds);

    type BulkMaintenanceFailureCode = 'TARGET_NOT_FOUND' | 'SITE_ACCESS_DENIED' | 'DECOMMISSIONED' | 'STATE_CONFLICT';
    const failed: Array<{ deviceId: string; code: BulkMaintenanceFailureCode; message: string }> = [];
    const eligible: Array<{ id: string; orgId: string; siteId?: string | null; hostname: string | null; displayName?: string | null }> = [];

    let grantBinding: StepUpGrantBinding | null = null;
    if (ENABLE_2FA) {
      const epochs = await getUserEpochs(auth.user.id);
      const sid = auth.token?.sid;
      if (!epochs || !sid) {
        return c.json({ error: 'Service temporarily unavailable' }, 503);
      }
      grantBinding = {
        userId: auth.user.id,
        operation: 'device_maintenance',
        authEpoch: epochs.authEpoch,
        mfaEpoch: epochs.mfaEpoch,
        sid,
        // The digest covers the WHOLE deduplicated set: one grant for the set
        // the technician was shown, not one per device.
        resourceDigest: maintenanceResourceDigest({
          deviceIds,
          reason: data.reason,
          durationHours: data.durationHours,
        }),
      };
      if (!data.stepUpGrant || !(await validateStepUpGrant(data.stepUpGrant, grantBinding))) {
        return c.json(STEP_UP_REQUIRED_BODY, 403);
      }
    }

    // Phase 1 — preflight. No writes.
    for (const deviceId of deviceIds) {
      const device = await getDeviceWithOrgCheck(deviceId, auth);
      if (!device) {
        failed.push({ deviceId, code: 'TARGET_NOT_FOUND', message: 'Device not found.' });
        continue;
      }
      // Same precedence as the single-device and bulk-command paths: site
      // denial wins over device-state denials so a state code never confirms
      // the existence of a device the caller may not see.
      if (!canAccessDeviceSite(device, permissions)) {
        failed.push({ deviceId, code: 'SITE_ACCESS_DENIED', message: 'Access to this site denied.' });
        continue;
      }
      if (device.status === 'decommissioned') {
        failed.push({ deviceId, code: 'DECOMMISSIONED', message: 'Cannot change maintenance mode for a decommissioned device.' });
        continue;
      }
      if (!(MAINTENANCE_ENTRY_ALLOWED_STATUSES as readonly string[]).includes(device.status)) {
        failed.push({ deviceId, code: 'STATE_CONFLICT', message: `Cannot enter maintenance mode while the device is "${device.status}".` });
        continue;
      }
      eligible.push(device);
    }

    // Nothing to do: report and leave the grant unspent so the technician can
    // fix the selection and retry without a second factor prompt.
    if (eligible.length === 0) {
      return c.json({ succeeded: [], failed });
    }

    // Phase 3 — one transaction, all-or-nothing.
    let results: Array<{ device: typeof eligible[number]; result: Awaited<ReturnType<typeof applyMaintenanceEntry>> }>;
    try {
      results = await db.transaction(async (tx) => {
        if (grantBinding && (!(await lockActorAssurance(tx, auth, grantBinding))
          || !(await consumeStepUpGrant(data.stepUpGrant!, grantBinding)))) {
          throw new MaintenanceStepUpConsumedError();
        }
        const applied: Array<{ device: typeof eligible[number]; result: Awaited<ReturnType<typeof applyMaintenanceEntry>> }> = [];
        for (const device of eligible) {
          applied.push({
            device,
            result: await applyMaintenanceEntry(tx, {
              deviceId: device.id,
              authorizedLocation: device,
              reason: data.reason,
              durationHours: data.durationHours,
              actorUserId: auth.user.id,
              now,
            }),
          });
        }
        return applied;
      });
    } catch (err) {
      if (err instanceof MaintenanceStepUpConsumedError) return c.json(STEP_UP_REQUIRED_BODY, 403);
      // A state change that surfaced only under the lock aborts the whole batch
      // — reported, not partially applied.
      if (err instanceof MaintenanceLeaseError) {
        return maintenanceLeaseErrorResponse(c, err);
      }
      throw err;
    }

    // Per-device audit rows after commit — same shape as the single route, no
    // aggregate row, so the trail stays per-resource like bulk wake.
    for (const { device, result } of results) {
      writeRouteAudit(c, {
        orgId: device.orgId,
        action: result.action === 'extend' ? 'device.maintenance.extend' : 'device.maintenance.enable',
        resourceType: 'device',
        resourceId: result.device.id,
        resourceName: result.device.hostname ?? result.device.displayName ?? device.hostname,
        details: {
          reason: data.reason,
          durationHours: data.durationHours,
          maintenanceUntil: result.until.toISOString(),
          maintenanceStartedAt: result.startedAt.toISOString(),
          previousMaintenanceUntil: result.previousUntil?.toISOString() ?? null,
          previousReason: result.previousReason,
          stepUp: grantBinding ? 'grant' : 'disabled_2fa',
          bulk: true,
        },
      });
    }

    return c.json({
      succeeded: results.map(({ result }) => ({
        deviceId: result.device.id,
        action: result.action,
        maintenanceUntil: result.until.toISOString(),
      })),
      failed,
    });
  }
);

// POST /devices/:id/commands - Queue a command for device
commandsRoutes.post(
  '/:id/commands',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  refuseIsolationCommand,
  refuseBitLockerChoiceMisuse('restart-route'),
  zValidator('json', createCommandSchema),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const data = c.req.valid('json');

    if (data.type === 'script') {
      return c.json({ error: 'Script commands must be executed through the scripts endpoint' }, 400);
    }

    // This route is registered in middleware/selfManagedDbContextRoutes.ts: wake
    // must commit its attempt and command before the relay can answer. Other
    // commands also commit their row before delivery, response and audit.
    const outcome = await withAuthDbAccessContext(auth, async () => {
      const device = await getDeviceWithOrgCheck(deviceId, auth);
      if (!device) {
        return c.json({ error: 'Device not found' }, 404);
      }
      if (!canAccessDeviceSite(device, c.get('permissions') as UserPermissions | undefined)) {
        return c.json({ error: 'Access to this site denied' }, 403);
      }

      // Don't allow commands to decommissioned devices
      if (device.status === 'decommissioned') {
        return c.json({ error: 'Cannot send commands to a decommissioned device' }, 400);
      }

      try {
        await assertDeviceExecuteAllowed(
          deviceId,
          data.type === 'wake' ? COMMAND_WAKE_ON_LAN : data.type,
          auth.user.id,
        );
      } catch (error) {
        if (!(error instanceof TrustDeniedError)) throw error;
        return c.json(trustDenyBody({
          allow: false,
          code: error.code,
          capability: 'device_execute',
          reason: error.reason,
        }, false), 403);
      }

      // #14375: never send `lock` to a device whose agent cannot lock its
      // session (macOS, or an agent older than the helper-based lock).
      if (data.type === 'lock') {
        const refusal = lockRefusal(device);
        if (refusal) {
          return c.json({
            error: refusal.message,
            code: refusal.code,
            reason: refusal.skipReason,
            ...(refusal.minAgentVersion
              ? { agentVersion: device.agentVersion, minAgentVersion: refusal.minAgentVersion }
              : {}),
          }, 409);
        }
      }

      // Dedup refresh_inventory: each click fans out ~12 collectors on the
      // agent, and the API returns 201 as soon as the row is inserted, so a
      // fast clicker could queue an unbounded backlog. Reject when a pending
      // refresh_inventory already exists for this device. Reboot has the same
      // guard below: it is not self-limiting while it waits for a device that
      // is away. The other commands have none. (#830)
      if (data.type === 'refresh_inventory') {
        const [existingPending] = await db
          .select({ id: deviceCommands.id })
          .from(deviceCommands)
          .where(
            and(
              eq(deviceCommands.deviceId, deviceId),
              eq(deviceCommands.type, 'refresh_inventory'),
              eq(deviceCommands.status, 'pending'),
            ),
          )
          .limit(1);
        if (existingPending) {
          return c.json(
            {
              error: 'An inventory refresh is already pending for this device',
              code: 'ALREADY_PENDING',
              commandId: existingPending.id,
            },
            409,
          );
        }
      }
      if (data.type === 'reboot') {
        const waiting = await findWaitingReboot(device);
        if (waiting) {
          return c.json(
            {
              error: 'A reboot is already waiting for this device',
              code: 'ALREADY_PENDING',
              commandId: waiting.id,
            },
            409,
          );
        }
      }

      // Wake-on-LAN takes a separate path: the command row must be addressed to
      // an online relay agent on the target's LAN, not the offline target.
      if (data.type === 'wake') {
        const wake = await dispatchWake(deviceId, auth.user.id, {
          ipAddress: getTrustedClientIpOrUndefined(c),
          userAgent: c.req.header('user-agent'),
          testWake: data.payload?.testWake === true,
        });
        if (!wake.ok) {
          return c.json({ error: wake.message, code: wake.code }, wakeFailureStatus(wake.code));
        }
        return wake;
      }

      // #5128: through the one enqueue seam. The row now carries a delivery
      // deadline and its submitting org, and an online device gets the socket
      // push after commit instead of waiting for its next heartbeat.
      const res = await dispatchDeviceCommand({
        deviceId,
        type: data.type,
        payload: data.payload || {},
        userId: auth.user.id,
        deferDelivery: true,
        // #14375: a lock waits at most 15 minutes for an offline device.
        ...(data.type === 'lock' ? { offlinePolicy: lockOfflinePolicy() } : {}),
        bitLockerChoice: data.bitLockerChoice,
      });
      return { res, orgId: device.orgId };
    });
    if (outcome instanceof Response) return outcome;

    if ('res' in outcome) {
      // Await the committed claim so the client and audit see its real outcome,
      // including a refusal that happened between admission and delivery.
      const res = outcome.res.ok && outcome.res.deliver ? await outcome.res.deliver() : outcome.res;
      if (!res.ok) {
        if (res.code === 'device_decommissioned') {
          return c.json({ error: 'Cannot send commands to a decommissioned device' }, 400);
        }
        if (res.code === 'device_not_found') {
          return c.json({ error: 'Device not found' }, 404);
        }
        if (res.code === 'trust_denied' && res.trust) {
          return c.json(trustDenyBody({
            allow: false,
            code: res.error as TrustDenyCode,
            capability: 'device_execute',
            reason: res.trust.reason,
          }, false), 403);
        }
        if (res.code === 'bitlocker_suspend_not_allowed') {
          return c.json({ error: res.error, code: 'BITLOCKER_SUSPEND_NOT_ALLOWED' }, 400);
        }
        // #13202: the device's patch policy suspends BitLocker before restarts.
        if (res.code === 'bitlocker_agent_too_old') {
          return c.json({
            error: res.error,
            code: 'AGENT_UPGRADE_REQUIRED',
            agentVersion: res.agentVersion,
            minAgentVersion: res.minAgentVersion,
          }, 409);
        }
        if (res.code === 'bitlocker_suspend_delay') {
          return c.json({ error: res.error, code: 'BITLOCKER_SUSPEND_DELAY' }, 400);
        }
        if (res.code === 'bitlocker_choice_not_applicable') {
          return c.json({ error: res.error, code: 'BITLOCKER_CHOICE_NOT_APPLICABLE' }, 400);
        }
        if (isTenantInactiveRefusal(res)) return tenantInactiveRefusalResponse(c);
        return c.json({ error: res.error }, 500);
      }
      const command = res.command;

      writeRouteAudit(c, {
        orgId: outcome.orgId,
        action: 'device.command.queue',
        resourceType: 'device_command',
        resourceId: command.id,
        resourceName: data.type,
        details: {
          deviceId,
          ...commandAuditDetails(command.id, data.type, data.payload || {}),
          delivery: res.delivery,
          ...(res.cancelReason ? { cancelReason: res.cancelReason } : {}),
          ...(data.bitLockerChoice === 'none' ? { bitLockerChoice: 'none' } : {}),
        }
      });

      return c.json({
        id: command.id,
        deviceId: command.deviceId,
        type: command.type,
        status: command.status,
        createdAt: command.createdAt,
        // #5128: how the command was handed over, and when it expires if the
        // device never comes back. 'queued_offline' is what the UI renders as
        // "Runs when the device is online — expires <date>". 'cancelled' means
        // the push's claim-time check refused it; `cancelReason` says why.
        delivery: res.delivery,
        deliverBy: res.deliverBy,
        ...(res.cancelReason ? { cancelReason: res.cancelReason } : {}),
        ...(data.bitLockerChoice ? { bitLockerChoice: data.bitLockerChoice } : {}),
      }, 201);
    }

    const delivered = await outcome.deliver();
    if (!delivered.ok) {
      return c.json({ error: delivered.message, code: delivered.code }, wakeFailureStatus(delivered.code));
    }
    return c.json({
      id: delivered.commandId,
      deviceId,
      type: 'wake_on_lan',
      status: 'sent',
      wakeAttemptId: delivered.wakeAttemptId,
      relay: { deviceId: delivered.relayDeviceId, hostname: delivered.relayHostname },
      network: delivered.network,
      broadcast: delivered.broadcast,
      macs: delivered.macs,
      // Present only when the send could not be confirmed (it may have been
      // made): the attempt is still open. See services/wakeOnLan.ts.
      ...(delivered.delivery ? { delivery: delivered.delivery } : {}),
    }, 202);
  }
);

const STEP_UP_REQUIRED_BODY = { error: 'Step-up required', code: 'STEP_UP_REQUIRED' } as const;

/** Thrown inside the write transaction when the grant lost a consume race. */
class MaintenanceStepUpConsumedError extends Error {}

/**
 * Entry and extension need an assured session; EXIT deliberately does not —
 * "keep exit safely available" (D3). Sits AFTER zValidator so `enable` is
 * parsed, not read off an unvalidated body.
 */
function requireMaintenanceEntryMfa(): MiddlewareHandler {
  const mfaGate = requireMfa();
  return async (c: Context, next: Next) => {
    const data = (c.req as unknown as { valid: (t: 'json') => { enable: boolean } }).valid('json');
    if (data?.enable !== true) return next();
    return mfaGate(c, next);
  };
}

function maintenanceLeaseErrorResponse(c: Context, err: MaintenanceLeaseError) {
  const body = err.code === 'state_conflict'
    ? { error: err.message, code: 'MAINTENANCE_STATE_CONFLICT' as const }
    : { error: err.message };
  return c.json(body, err.status as 400 | 404 | 409);
}

// POST /devices/:id/maintenance - Enter, extend or exit maintenance mode
//
// RMM-QA-176: entry and extension mutate monitoring posture, so they require an
// assured session AND a single-use, operation-bound step-up grant; exit is
// un-gated but truthful. Preflight denials avoid a transaction; denials found
// under locks roll back the transaction with no maintenance state change.
commandsRoutes.post(
  '/:id/maintenance',
  requireScope('organization', 'partner', 'system'),
  requireInteractiveSession(),
  requirePermission(PERMISSIONS.DEVICES_WRITE.resource, PERMISSIONS.DEVICES_WRITE.action),
  zValidator('json', maintenanceModeSchema),
  requireMaintenanceEntryMfa(),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const data = c.req.valid('json');
    const now = new Date();

    const device = await getDeviceWithOrgCheck(c.req.param('id')!, auth);
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }
    // From here on, the device's canonical id, never the raw path segment: an
    // uppercase uuid in the URL finds the same device, and the step-up binding,
    // the lease and the audit rows must all use one spelling (#10119).
    const deviceId = device.id;
    if (!canAccessDeviceSite(device, c.get('permissions') as UserPermissions | undefined)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (device.status === 'decommissioned') {
      return c.json({ error: 'Cannot change maintenance mode for a decommissioned device' }, 400);
    }

    if (!data.enable) {
      let result: Awaited<ReturnType<typeof clearMaintenanceLease>>;
      try {
        result = await db.transaction(async (tx) => clearMaintenanceLease(tx, { deviceId, now, authorizedLocation: device }));
      } catch (err) {
        if (err instanceof MaintenanceLeaseError) return maintenanceLeaseErrorResponse(c, err);
        throw err;
      }
      // No audit row when nothing changed: an audit event must never claim a
      // transition that did not happen.
      if (result.changed) {
        writeRouteAudit(c, {
          orgId: device.orgId,
          action: 'device.maintenance.disable',
          resourceType: 'device',
          resourceId: result.device.id,
          resourceName: result.device.hostname ?? result.device.displayName ?? device.hostname,
          details: {
            previousMaintenanceUntil: result.previousUntil?.toISOString() ?? null,
            previousReason: result.previousReason,
            resolvedStatus: result.resolvedStatus,
            endedEarly: result.previousUntil != null && result.previousUntil.getTime() > now.getTime(),
          },
        });
      }
      return c.json({ success: true, changed: result.changed, device: await projectPublicDeviceForCaller(result.device, auth) });
    }

    // Advisory pre-check so a state denial costs no lock and no write; the
    // lease service re-checks under the FOR UPDATE lock.
    if (!(MAINTENANCE_ENTRY_ALLOWED_STATUSES as readonly string[]).includes(device.status)) {
      return c.json(
        { error: `Cannot enter maintenance mode while the device is "${device.status}"`, code: 'MAINTENANCE_STATE_CONFLICT' },
        409,
      );
    }

    // `maintenance_reason` is varchar(500) and deviceMaintenanceLease does NOT
    // clamp — the caller owns that contract. `maintenanceReasonSchema` is
    // `.trim().min(3).max(500)`, so the value reaching the service is already
    // trimmed and <= 500; an over-long reason is REJECTED with a named 400
    // rather than silently truncated, which is the better direction for a
    // field that ends up in an audit trail.
    let grantBinding: StepUpGrantBinding | null = null;
    if (ENABLE_2FA) {
      const epochs = await getUserEpochs(auth.user.id);
      const sid = auth.token?.sid;
      if (!epochs || !sid) {
        return c.json({ error: 'Service temporarily unavailable' }, 503);
      }
      grantBinding = {
        userId: auth.user.id,
        operation: 'device_maintenance',
        authEpoch: epochs.authEpoch,
        mfaEpoch: epochs.mfaEpoch,
        sid,
        resourceDigest: maintenanceResourceDigest({
          deviceIds: [deviceId],
          reason: data.reason,
          durationHours: data.durationHours,
        }),
      };
      // Missing, stale and mismatched are ONE response on purpose: telling a
      // caller which of the three it hit is a probing oracle for the binding.
      if (!data.stepUpGrant || !(await validateStepUpGrant(data.stepUpGrant, grantBinding))) {
        return c.json(STEP_UP_REQUIRED_BODY, 403);
      }
    }

    try {
      const result = await db.transaction(async (tx) => {
        // Consume INSIDE the transaction, before the write: a grant burned by a
        // racing request must abort this one with no row change.
        if (grantBinding && (!(await lockActorAssurance(tx, auth, grantBinding))
          || !(await consumeStepUpGrant(data.stepUpGrant!, grantBinding)))) {
          throw new MaintenanceStepUpConsumedError();
        }
        return applyMaintenanceEntry(tx, {
          deviceId,
          authorizedLocation: device,
          reason: data.reason,
          durationHours: data.durationHours,
          actorUserId: auth.user.id,
          now,
        });
      });

      writeRouteAudit(c, {
        orgId: device.orgId,
        action: result.action === 'extend' ? 'device.maintenance.extend' : 'device.maintenance.enable',
        resourceType: 'device',
        resourceId: result.device.id,
        resourceName: result.device.hostname ?? result.device.displayName ?? device.hostname,
        details: {
          reason: data.reason,
          durationHours: data.durationHours,
          maintenanceUntil: result.until.toISOString(),
          maintenanceStartedAt: result.startedAt.toISOString(),
          previousMaintenanceUntil: result.previousUntil?.toISOString() ?? null,
          previousReason: result.previousReason,
          stepUp: grantBinding ? 'grant' : 'disabled_2fa',
        },
      });

      return c.json({
        success: true,
        action: result.action,
        maintenance: {
          until: result.until.toISOString(),
          startedAt: result.startedAt.toISOString(),
          reason: data.reason,
        },
        device: await projectPublicDeviceForCaller(result.device, auth),
      });
    } catch (err) {
      if (err instanceof MaintenanceStepUpConsumedError) {
        return c.json(STEP_UP_REQUIRED_BODY, 403);
      }
      if (err instanceof MaintenanceLeaseError) {
        return maintenanceLeaseErrorResponse(c, err);
      }
      throw err;
    }
  }
);

// POST /devices/:id/auto-update - Set auto_update configuration
commandsRoutes.post(
  '/:id/auto-update',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('json', z.object({ enabled: z.boolean() })),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const data = c.req.valid('json');

    // Persist under the caller scope, then release the transaction before
    // claiming or pushing the command to the agent.
    const outcome = await withAuthDbAccessContext(auth, async () => {
      const device = await getDeviceWithOrgCheck(deviceId, auth);
      if (!device) {
        return c.json({ error: 'Device not found' }, 404);
      }
      // Site denial must win over device-state denials — see bulk-generic
      // for rationale.
      if (!canAccessDeviceSite(device, c.get('permissions') as UserPermissions | undefined)) {
        return c.json({ error: 'Access to this site denied' }, 403);
      }
      if (device.status === 'decommissioned') {
        return c.json({ error: 'Cannot send commands to a decommissioned device' }, 400);
      }

      try {
        await assertDeviceExecuteAllowed(deviceId, COMMAND_SET_AUTO_UPDATE, auth.user.id);
      } catch (error) {
        if (!(error instanceof TrustDeniedError)) throw error;
        return c.json(trustDenyBody({
          allow: false,
          code: error.code,
          capability: 'device_execute',
          reason: error.reason,
        }, false), 403);
      }

      // #5128: through the one enqueue seam (see the single-command route).
      const res = await dispatchDeviceCommand({
        deviceId,
        type: COMMAND_SET_AUTO_UPDATE,
        payload: { enabled: data.enabled },
        userId: auth.user.id,
        deferDelivery: true,
      });
      return { res, orgId: device.orgId };
    });
    if (outcome instanceof Response) return outcome;

    const res = outcome.res.ok && outcome.res.deliver ? await outcome.res.deliver() : outcome.res;
    if (!res.ok) {
      if (res.code === 'device_decommissioned') {
        return c.json({ error: 'Cannot send commands to a decommissioned device' }, 400);
      }
      if (res.code === 'device_not_found') {
        return c.json({ error: 'Device not found' }, 404);
      }
      if (res.code === 'trust_denied' && res.trust) {
        return c.json(trustDenyBody({
          allow: false,
          code: res.error as TrustDenyCode,
          capability: 'device_execute',
          reason: res.trust.reason,
        }, false), 403);
      }
      if (isTenantInactiveRefusal(res)) return tenantInactiveRefusalResponse(c);
      return c.json({ error: res.error }, 500);
    }
    const command = res.command;

    writeRouteAudit(c, {
      orgId: outcome.orgId,
      action: 'device.auto_update.set',
      resourceType: 'device_command',
      resourceId: command.id,
      resourceName: 'set_auto_update',
      details: {
        deviceId,
        enabled: data.enabled,
        ...commandAuditDetails(command.id, 'set_auto_update', { enabled: data.enabled }),
        delivery: res.delivery,
        ...(res.cancelReason ? { cancelReason: res.cancelReason } : {}),
      }
    });

    return c.json({
      id: command.id,
      deviceId: command.deviceId,
      type: command.type,
      status: command.status,
      createdAt: command.createdAt,
      delivery: res.delivery,
      deliverBy: res.deliverBy,
      ...(res.cancelReason ? { cancelReason: res.cancelReason } : {}),
    }, 201);
  }
);

/** Command history asks for `devices:read`; the details of a script run need `scripts:read` as well. */
function callerCanReadScripts(c: Context): boolean {
  const permissions = c.get('permissions') as UserPermissions | undefined;
  return !!permissions && hasPermission(permissions, PERMISSIONS.SCRIPTS_READ.resource, PERMISSIONS.SCRIPTS_READ.action);
}

/** The library script a command runs; null for any other command, and for a text that is not an id. */
function commandScriptId(command: { type: string; payload: unknown }): string | null {
  if (command.type !== 'script') return null;
  const id = (command.payload as { scriptId?: unknown } | null)?.scriptId;
  return typeof id === 'string' && PG_UUID_REGEX.test(id) ? id.toLowerCase() : null;
}

/** The names of the scripts these commands run, by script id, in one read. A script the caller cannot see has none. */
async function readScriptNames(commands: Array<{ type: string; payload: unknown }>): Promise<Map<string, string>> {
  const ids = [...new Set(commands.map(commandScriptId).filter((id) => id !== null))];
  if (ids.length === 0) return new Map();
  const rows = await db.select({ id: scripts.id, name: scripts.name }).from(scripts).where(inArray(scripts.id, ids));
  return new Map(rows.map((row) => [row.id, row.name]));
}

// GET /devices/:id/commands - Get command history
commandsRoutes.get(
  '/:id/commands',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const { page = '1', limit = '50', status } = c.req.query();
    const pagination = getPagination({ page, limit });

    // #5128: `?status=pending` is what the device page's "Queued actions"
    // section reads. Validated against the known set so an unrecognised value
    // is a 400 rather than a silently empty list.
    if (status !== undefined && !LISTABLE_COMMAND_STATUSES.includes(status as ListableCommandStatus)) {
      return c.json(
        { error: `Invalid status filter. Expected one of: ${LISTABLE_COMMAND_STATUSES.join(', ')}` },
        400,
      );
    }

    const device = await getDeviceWithOrgCheck(deviceId, auth);
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }
    if (!canAccessDeviceSite(device, c.get('permissions') as UserPermissions | undefined)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    const inScope = and(eq(deviceCommands.deviceId, deviceId), await deviceCommandsInCurrentOrg(device));
    const listFilter = status ? and(inScope, eq(deviceCommands.status, status)) : inScope;

    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(deviceCommands)
      .where(listFilter);
    const total = Number(countResult[0]?.count ?? 0);

    const commands = await db
      .select()
      .from(deviceCommands)
      .where(listFilter)
      .orderBy(desc(deviceCommands.createdAt), desc(deviceCommands.id))
      .limit(pagination.limit)
      .offset(pagination.offset);

    const canReadScripts = callerCanReadScripts(c);
    const scriptNames = canReadScripts ? await readScriptNames(commands) : new Map<string, string>();
    return c.json({
      data: commands.map((command) => {
        const scriptName = scriptNames.get(commandScriptId(command) ?? '');
        return {
          ...sanitizeCommandForHistory(command, { canReadScripts }),
          ...(scriptName === undefined ? {} : { scriptName }),
        };
      }),
      pagination: {
        page: pagination.page,
        limit: pagination.limit,
        total
      }
    });
  }
);

// GET /devices/:id/commands/:commandId - Get a single command
commandsRoutes.get(
  '/:id/commands/:commandId',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const commandId = c.req.param('commandId')!;

    const device = await getDeviceWithOrgCheck(deviceId, auth);
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }
    if (!canAccessDeviceSite(device, c.get('permissions') as UserPermissions | undefined)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    const [command] = await db
      .select()
      .from(deviceCommands)
      .where(
        and(
          eq(deviceCommands.id, commandId),
          eq(deviceCommands.deviceId, deviceId),
          await deviceCommandsInCurrentOrg(device)
        )
      )
      .limit(1);

    if (!command) {
      return c.json({ error: 'Command not found' }, 404);
    }

    // allowRawStdout only takes effect for artifact-bearing command types
    // (capture_pprof profiles); everything else stays redacted (#2401).
    return c.json({ data: sanitizeCommandForHistory(command, {
      allowRawStdout: true,
      canReadScripts: callerCanReadScripts(c),
    }) });
  }
);

// POST /devices/:id/commands/:commandId/cancel — user cancel of a queued command (#5128 §G).
//
// Same permission and MFA gate as issuing one: cancelling is not a read. CAS on
// status='pending' so a command the agent claimed a millisecond ago is a 409,
// never a silent "cancelled" for work that is already running on the machine.
commandsRoutes.post(
  '/:id/commands/:commandId/cancel',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const commandId = c.req.param('commandId')!;

    const device = await getDeviceWithOrgCheck(deviceId, auth);
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }
    if (!canAccessDeviceSite(device, c.get('permissions') as UserPermissions | undefined)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    // The read, the CAS and the propagation are ONE transaction. Without it a
    // crash between the flip and the propagation leaves a cancelled command
    // owning a `script_executions` / `deployment_results` row that is still
    // `pending` — and nothing revisits it, because the reaper only scans
    // pending/sent COMMANDS. The HTTP response is chosen after the commit.
    const inCurrentOrg = await deviceCommandsInCurrentOrg(device);
    const outcome = await db.transaction(async (tx) => {
      // Read the payload BEFORE the update: `terminalPayloadErasureSet()` strips
      // it, and `returning()` reflects post-update values, so a propagator that
      // keys on `payload.executionId` would get nothing back from the UPDATE.
      const [existing] = await tx
        .select({
          id: deviceCommands.id,
          type: deviceCommands.type,
          payload: deviceCommands.payload,
          status: deviceCommands.status,
        })
        .from(deviceCommands)
        .where(and(eq(deviceCommands.id, commandId), eq(deviceCommands.deviceId, deviceId), inCurrentOrg))
        .limit(1);

      if (!existing) return { kind: 'not_found' } as const;
      if (existing.type === 'execute_containment') {
        const { findEpisodeByCommand } = await import('../../services/networkIsolation/episodeStore');
        if (await findEpisodeByCommand(tx, commandId)) return { kind: 'isolation_owned' } as const;
      }

      if (existing.status !== 'pending') {
        return { kind: 'not_pending' as const, status: existing.status };
      }

      // Same helper the bulk paths use (#9719): CAS UPDATE on `pending`, then
      // the per-type hooks for the rows it flipped, in THIS transaction.
      const [row] = await cancelDeviceCommands({
        executor: tx,
        result: { status: 'cancelled', reason: 'user_cancelled', cancelledBy: auth.user.id },
        where: and(
          eq(deviceCommands.id, commandId),
          eq(deviceCommands.deviceId, deviceId),
          eq(deviceCommands.status, 'pending'),
        )!,
      });

      // Lost the CAS race — the agent claimed it between the SELECT and here.
      if (!row) return { kind: 'cas_lost' } as const;

      return { kind: 'cancelled' as const, id: row.id, type: existing.type };
    });

    if (outcome.kind === 'not_found') {
      return c.json({ error: 'Command not found' }, 404);
    }
    if (outcome.kind === 'isolation_owned') {
      return c.json({ error: 'Use Release to release this network isolation' }, 409);
    }
    if (outcome.kind === 'not_pending') {
      return c.json({ error: 'Command is not pending', status: outcome.status }, 409);
    }
    if (outcome.kind === 'cas_lost') {
      return c.json({ error: 'Command is not pending' }, 409);
    }

    writeRouteAudit(c, {
      orgId: device.orgId,
      action: 'device.command.cancel',
      resourceType: 'device_command',
      resourceId: outcome.id,
      resourceName: outcome.type,
      details: { deviceId, commandType: outcome.type },
    });

    return c.json({ id: outcome.id, status: 'cancelled' });
  }
);

/**
 * #8296 — how long a delivered (`sent`) command must have been running before
 * an operator may mark it failed. Long enough that a click can't race the
 * normal result of a quick command; well short of the reaper's per-type
 * budgets (services/commandTimeouts.ts), which run up to two hours.
 */
export const MARK_FAILED_MIN_AGE_MS = 10 * 60 * 1000;

// POST /devices/:id/commands/:commandId/mark-failed — operator force-fail of a
// delivered command that never answered (#8296).
//
// A `sent` row counts as in flight, and the claim-time power-state barrier
// (commandClaimEligibility.ts) holds every reboot/shutdown behind it until the
// stale-command reaper's budget runs out — two hours for install_patches. This
// does the reaper's timeout early, on request: same result shape, same
// propagation. The result keeps `status:'timeout'` + `timedOutBy`, the marker
// `commandAcceptsAgentResultCondition` reopens on, so if the agent's real
// result arrives later it still overwrites this one. The held reboot is
// released at its next claim, since the row no longer counts as in flight.
//
// Same permission and MFA gate as issuing or cancelling a command. CAS on the observed
// (status='sent', executed_at) so a result landing between the read and the
// write is a 409, never overwritten.
//
// Deliberately NOT limited to the types the reaper times out: the reaper
// skips EXCLUDED_COMMAND_TYPES (terminal_*) entirely, so a reboot held behind
// one of those has no other way out.
commandsRoutes.post(
  '/:id/commands/:commandId/mark-failed',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const commandId = c.req.param('commandId')!;

    const device = await getDeviceWithOrgCheck(deviceId, auth);
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }
    if (!canAccessDeviceSite(device, c.get('permissions') as UserPermissions | undefined)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    const inCurrentOrg = await deviceCommandsInCurrentOrg(device);
    const outcome = await db.transaction(async (tx) => {
      // Payload is read BEFORE the update: terminalPayloadErasureSet() strips
      // it, and the propagation keys on payload.executionId / patchJobId / ….
      const [existing] = await tx
        .select({
          id: deviceCommands.id,
          type: deviceCommands.type,
          payload: deviceCommands.payload,
          status: deviceCommands.status,
          executedAt: deviceCommands.executedAt,
          createdAt: deviceCommands.createdAt,
        })
        .from(deviceCommands)
        .where(and(eq(deviceCommands.id, commandId), eq(deviceCommands.deviceId, deviceId), inCurrentOrg))
        .limit(1);

      if (!existing) return { kind: 'not_found' } as const;
      if (existing.status !== 'sent') {
        return { kind: 'not_sent' as const, status: existing.status };
      }
      // Aged from delivery. A legacy `sent` row with no executed_at is aged
      // from creation instead — the reaper's own fallback for that shape, and
      // what the device page shows — so its eligibility is always reachable.
      const executedAt = existing.executedAt;
      const startedAt = executedAt ?? existing.createdAt;
      const now = Date.now();
      if (now - startedAt.getTime() < MARK_FAILED_MIN_AGE_MS) {
        const eligibleAt = new Date(startedAt.getTime() + MARK_FAILED_MIN_AGE_MS);
        return { kind: 'too_recent' as const, eligibleAt };
      }

      const ageMs = now - startedAt.getTime();
      const errorMsg = `Marked failed by an operator: no response from agent after ${Math.floor(ageMs / 60000)} minutes`;
      const completedAt = new Date(now);
      const [row] = await tx
        .update(deviceCommands)
        .set({
          status: 'failed',
          completedAt,
          result: {
            status: SERVER_TIMEOUT_RESULT_STATUS,
            reason: 'operator_marked_failed',
            error: errorMsg,
            timedOutBy: 'server',
            markedFailedBy: auth.user.id,
          },
          ...terminalPayloadErasureSet(),
        })
        .where(
          and(
            eq(deviceCommands.id, commandId),
            eq(deviceCommands.deviceId, deviceId),
            eq(deviceCommands.status, 'sent'),
            executedAt ? eq(deviceCommands.executedAt, executedAt) : isNull(deviceCommands.executedAt),
          ),
        )
        .returning({ id: deviceCommands.id });

      // Lost the CAS: the agent's result (or the reaper) got there first.
      if (!row) return { kind: 'cas_lost' } as const;

      return {
        kind: 'failed' as const,
        id: row.id,
        type: existing.type,
        payload: (existing.payload as Record<string, unknown> | null) ?? null,
        ageMs,
        errorMsg,
        completedAt,
      };
    });

    if (outcome.kind === 'not_found') {
      return c.json({ error: 'Command not found' }, 404);
    }
    if (outcome.kind === 'not_sent') {
      return c.json({ error: 'Command is not running', code: 'NOT_SENT', status: outcome.status }, 409);
    }
    if (outcome.kind === 'too_recent') {
      return c.json(
        {
          error: `A running command can be marked failed once it has run for ${MARK_FAILED_MIN_AGE_MS / 60000} minutes`,
          code: 'TOO_RECENT',
          eligibleAt: outcome.eligibleAt.toISOString(),
        },
        409,
      );
    }
    if (outcome.kind === 'cas_lost') {
      return c.json({ error: 'Command is not running', code: 'NOT_SENT' }, 409);
    }

    // The reaper's timeout follow-through, so the script execution / patch job /
    // deployment / restore row that owns this command is failed with it. NOT
    // caught: it writes through the request's transaction, so a SQL fault here
    // must roll the status flip back with it (a caught one would leave the
    // transaction aborted and still answer 200).
    // Imported lazily: the reaper module carries BullMQ and the command-queue
    // graph, which every importer of this route file would otherwise load.
    const { propagateTimedOutDeviceCommand } = await import('../../jobs/staleCommandReaper');
    await propagateTimedOutDeviceCommand({
      commandId: outcome.id,
      payload: outcome.payload,
      errorMsg: outcome.errorMsg,
      completedAt: outcome.completedAt,
      kind: 'timeout',
      commandType: outcome.type,
      deviceId,
    });
    // The automation ledger writes on its own system-scope connection
    // (automationActionResults.ts `inDeliberateSystemContext`). Opening that
    // second pooled connection while this request still holds its transaction
    // deadlocks the pool under load (#1105 — the cancel path defers it for the
    // same reason), and a mark that rolls back must not time the action out.
    // So it runs once the request's transaction has committed, contained like
    // the reaper's. Recorded as a reaper timeout on purpose: that is the
    // transition a late real agent result is allowed to repair.
    const { id: markedId, errorMsg, completedAt } = outcome;
    runAfterDbContextCommit('commands.markFailed.automationActionTerminal', async () => {
      try {
        await applyAutomationActionTerminal({
          source: 'reaper',
          commandId: markedId,
          terminalStatus: 'timed_out',
          error: errorMsg,
          completedAt,
        });
      } catch (error) {
        console.error(`[commands] mark-failed: automation action terminal failed for ${markedId}:`, error);
        captureException(error instanceof Error ? error : new Error(String(error)));
      }
    });

    writeRouteAudit(c, {
      orgId: device.orgId,
      action: 'device.command.mark_failed',
      resourceType: 'device_command',
      resourceId: outcome.id,
      resourceName: outcome.type,
      details: { deviceId, commandType: outcome.type, ageMs: outcome.ageMs },
    });

    return c.json({ id: outcome.id, status: 'failed' });
  }
);
