/**
 * The single dispatch seam for the vendor update command (#11065).
 *
 * The only caller of the queue for `oem_update_run`
 * (`oemUpdateExposure.contract.test.ts`). The Run Now route (W04) and the
 * scheduler (W07) both come through here, so a run reaches a device only when
 * every lock is open at send time: the env flag, the manifest gates, the kill
 * switches and the minimum agent version. The claim rechecks what can change
 * while a row waits (`revalidation.ts`).
 *
 * The caller authorizes the actor and supplies `expectedOrgId`; the device is
 * read under system scope, so that org check is what keeps a moved or foreign
 * device out. Runs on its own transaction and pushes to the socket after commit,
 * because a fast agent can answer before an open transaction would be visible.
 */
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import {
  agentSupportsOemUpdateRelease,
  agentSupportsOemUpdates,
  OEM_LANES,
  oemCategoryNeedsRestartControl,
  oemLaneHonoursBlockedUpdateIds,
  oemUpdateReleasePayloadSchema,
  oemUpdateRunPayloadSchema,
  type OemCategory,
  type OemDispatchRefusal,
  type OemLane,
} from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  deviceCommands,
  deviceHardware,
  deviceOemUpdateStatus,
  devices,
  organizations,
} from '../../db/schema';
import { CommandTypes } from '../commandTypes';
import { dispatchDeviceCommand, type DispatchDeviceCommandResult } from '../dispatchDeviceCommand';
import { assertDeviceExecuteAllowed } from '../partnerTrust.commands';
import { terminalPayloadErasureSet } from '../sensitiveCommandPayload';
import { isUnassignedPoolOrgType } from '../unassignedPool/orgType';
import { laneFor, OEM_FLASH_CATEGORIES, resolveApplicability, stillNotSupported } from './applicability';
import { escrowedProtectorIds } from './escrowedProtectors';
import { observedHpPlatformUnsupported } from './observe';
import { laneDisabledByKillSwitch, oemUpdatesEnabled } from './flags';
import {
  getLaneManifest,
  isLaneOpen,
  openCategoriesForLane,
  payloadToolFor,
  SHIPPED_OEM_LANES,
} from './toolManifest';

export type OemDispatchInput = {
  deviceId: string;
  /** The org the decision was made under. A device that has moved since gets nothing. */
  expectedOrgId: string;
  trigger: 'scheduled' | 'on_demand';
  requestedCategories: OemCategory[];
  blockedUpdateIds: string[];
  /**
   * False skips the lane's categories that need a reboot Breeze controls (spec 4.5,
   * `OEM_RESTART_CONTROLLED_CATEGORIES`): bios and firmware, and on Dell every category.
   */
  rebootControlled: boolean;
  /** The agent refuses to start after this, and the row stops being deliverable. */
  notAfter: Date;
  occurrenceKey: string | null;
  actorUserId: string | null;
};

export type { OemDispatchRefusal };

export type OemDispatchResult =
  | {
      ok: true;
      commandId: string;
      categories: OemCategory[];
      /** Open and requested, dropped only because Breeze does not control the reboot. */
      skippedCategories: OemCategory[];
    }
  | { ok: false; refusal: OemDispatchRefusal };

/**
 * The partner trust check a caller makes before asking for a run, so a denial can
 * answer with its reason. This module keeps the command type to itself: everything
 * outside the seam reaches the run through these exports, and none of them can queue.
 */
export function assertOemRunAllowedForActor(deviceId: string, userId: string): Promise<void> {
  return assertDeviceExecuteAllowed(deviceId, CommandTypes.OEM_UPDATE_RUN, userId);
}

/** Selects run rows for a read. A condition, not the type: it cannot be handed to a queue. */
export function oemRunCommandFilter(): SQL {
  return eq(deviceCommands.type, CommandTypes.OEM_UPDATE_RUN);
}

/** A BIOS or firmware run that has not shown the device came back within this raises an alert. */
export const OEM_RETURN_DEADLINE_MS = 24 * 60 * 60 * 1000;

function refusalForEnqueueCode(code: Extract<DispatchDeviceCommandResult, { ok: false }>['code']): OemDispatchRefusal {
  switch (code) {
    case 'device_not_found':
      return 'device_not_found';
    case 'device_offline':
      return 'offline';
    case 'device_decommissioned':
      return 'decommissioned';
    case 'device_pending_assignment':
      return 'parked';
    case 'tenant_inactive':
      return 'tenant_inactive';
    case 'trust_denied':
      return 'trust_denied';
    case 'backup_helper_update_required':
    // #12321: vendor-update payloads never carry the BitLocker-suspend key.
    case 'bitlocker_suspend_not_allowed':
    // #13624: only a `script` command is refused for its requester's authority.
    case 'requester_no_authority':
    // #13202: the BitLocker restart refusals apply to restart commands only.
    case 'bitlocker_agent_too_old':
    case 'bitlocker_suspend_delay':
    // #13203: only an operator's console restart carries a BitLocker choice.
    case 'bitlocker_choice_not_applicable':
      // Refusals this type cannot reach. Refuse rather than assume.
      return 'not_applicable';
  }
}

type Prepared =
  | { ok: false; refusal: OemDispatchRefusal }
  | {
      ok: true;
      commandId: string;
      categories: OemCategory[];
      skippedCategories: OemCategory[];
      dispatched: Extract<DispatchDeviceCommandResult, { ok: true }>;
    };

async function prepareRun(input: OemDispatchInput): Promise<Prepared> {
  const [device] = await db
    .select({
      id: devices.id,
      orgId: devices.orgId,
      partnerId: organizations.partnerId,
      orgType: organizations.type,
      status: devices.status,
      agentVersion: devices.agentVersion,
      osType: devices.osType,
      isVirtual: devices.isVirtual,
      isEphemeral: devices.isEphemeral,
      deviceRole: devices.deviceRole,
      manufacturer: deviceHardware.manufacturer,
      model: deviceHardware.model,
      biosVersion: deviceHardware.biosVersion,
    })
    .from(devices)
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .leftJoin(deviceHardware, eq(deviceHardware.deviceId, devices.id))
    .where(eq(devices.id, input.deviceId))
    .limit(1);

  if (!device || device.orgId !== input.expectedOrgId) return { ok: false, refusal: 'device_not_found' };
  if (!oemUpdatesEnabled(device.partnerId)) return { ok: false, refusal: 'flag_off' };
  if (device.isEphemeral) return { ok: false, refusal: 'ephemeral' };
  if (isUnassignedPoolOrgType(device.orgType)) return { ok: false, refusal: 'parked' };
  if (device.status === 'decommissioned') return { ok: false, refusal: 'decommissioned' };

  const applicability = resolveApplicability({
    osType: device.osType,
    isVirtual: device.isVirtual,
    deviceRole: device.deviceRole,
    manufacturer: device.manufacturer ?? null,
    model: device.model ?? null,
    // Run Now works with or without a policy, and the scheduler has already
    // resolved its link: only the shipped lanes narrow here.
    enabledLanes: OEM_LANES,
    shippedLanes: SHIPPED_OEM_LANES,
    // Consumer HP (observe-first O4b): a 404 from HP's platform catalog keeps
    // HPIA off the machine. Read only for an HP, the one lane it narrows.
    observedHpPlatformUnsupported: laneFor(device.manufacturer ?? null, device.model ?? null) === 'hp'
      && await observedHpPlatformUnsupported(device.id),
  });
  if (applicability.state !== 'applicable') return { ok: false, refusal: 'not_applicable' };
  const { lane } = applicability;
  // #12265: the agent refuses a Dell run with any blocked ID and runs nothing. The
  // scheduler already sends none (`blocked_ids_unsupported`), so this is a caller bug.
  if (input.blockedUpdateIds.length > 0 && !oemLaneHonoursBlockedUpdateIds(lane)) {
    throw new RangeError(`oem_update_run dispatch with blocked update IDs for the ${lane} lane, which cannot honour them`);
  }

  if (laneDisabledByKillSwitch(lane)) return { ok: false, refusal: 'kill_switch' };
  const gateScope = { deviceId: device.id };
  if (!isLaneOpen(lane, gateScope)) return { ok: false, refusal: 'lane_closed' };
  if (!agentSupportsOemUpdates(device.agentVersion)) return { ok: false, refusal: 'agent_too_old' };

  const [status] = await db
    .select({
      applicability: deviceOemUpdateStatus.applicability,
      notSupportedToolVersion: deviceOemUpdateStatus.notSupportedToolVersion,
      notSupportedModel: deviceOemUpdateStatus.notSupportedModel,
    })
    .from(deviceOemUpdateStatus)
    .where(eq(deviceOemUpdateStatus.deviceId, device.id))
    .limit(1);
  if (stillNotSupported(status, getLaneManifest(lane).tool?.version ?? null, device.model ?? null)) {
    return { ok: false, refusal: 'not_supported' };
  }

  const open = new Set(openCategoriesForLane(lane, gateScope));
  const requestedOpen = [...new Set(input.requestedCategories)].filter((category) => open.has(category));
  const categories = requestedOpen.filter((category) => input.rebootControlled || !oemCategoryNeedsRestartControl(lane, category));
  const skippedCategories = requestedOpen.filter((category) => !categories.includes(category));
  if (categories.length === 0) return { ok: false, refusal: 'no_open_categories' };

  // The seam's own policy is `reject`. It is overridden only to carry a deadline
  // on the row, so online is checked here: maintenance mode does not count, the
  // same definition of online the enqueue seam uses.
  if (device.status !== 'online') return { ok: false, refusal: 'offline' };

  const deliverWithinMs = input.notAfter.getTime() - Date.now();
  if (deliverWithinMs <= 0) {
    throw new RangeError(`oem_update_run dispatch with notAfter in the past (${input.notAfter.toISOString()})`);
  }

  // One run per device. There is no unique index to lean on, since device_commands
  // holds every type, so two dispatches serialize on the device for this transaction.
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`oem_update_run:${device.id}`}, 0))`);
  const inFlight = await db
    .select({ commandId: deviceCommands.id })
    .from(deviceCommands)
    .where(and(
      eq(deviceCommands.deviceId, device.id),
      eq(deviceCommands.type, CommandTypes.OEM_UPDATE_RUN),
      inArray(deviceCommands.status, ['pending', 'sent']),
    ))
    .limit(1);
  if (inFlight.length > 0) return { ok: false, refusal: 'run_in_flight' };

  const payload = oemUpdateRunPayloadSchema.parse({
    lane,
    trigger: input.trigger,
    occurrenceKey: input.occurrenceKey,
    categories,
    blockedUpdateIds: input.blockedUpdateIds,
    rebootControlled: input.rebootControlled,
    notAfter: input.notAfter.toISOString(),
    escrowedProtectorIds: await escrowedProtectorIds(device.id),
    tool: payloadToolFor(getLaneManifest(lane)),
  });

  const dispatched = await dispatchDeviceCommand({
    deviceId: device.id,
    type: CommandTypes.OEM_UPDATE_RUN,
    payload,
    ...(input.actorUserId ? { userId: input.actorUserId } : {}),
    expectedOrgId: input.expectedOrgId,
    offlinePolicy: { kind: 'queue', deliverWithinMs },
    deferDelivery: true,
  });
  if (!dispatched.ok) return { ok: false, refusal: refusalForEnqueueCode(dispatched.code) };

  // A BIOS or firmware run arms the not-returned monitor. A driver-only run leaves
  // an armed monitor from an earlier flash alone.
  const now = new Date();
  const armed = categories.some((category) => OEM_FLASH_CATEGORIES.has(category))
    ? {
        biosVersionBefore: device.biosVersion ?? null,
        runStartedAt: now,
        returnDeadlineAt: new Date(now.getTime() + OEM_RETURN_DEADLINE_MS),
        notReturnedAlertedAt: null,
      }
    : {};
  const run = {
    lane,
    applicability: 'applicable' as const,
    reason: null,
    lastAttemptAt: now,
    // Only a scheduled run uses up the night (#12266). Run Now leaves the key out,
    // rather than nulling it, so it cannot erase tonight's scheduled attempt either.
    ...(input.trigger === 'scheduled' ? { lastScheduledAttemptAt: now } : {}),
    lastCommandId: dispatched.command.id,
    updatedAt: now,
    // A scheduled run opens its occurrence with no outcome yet: last month's success
    // must not read as this month's. Run Now belongs to no occurrence and leaves both.
    ...(input.occurrenceKey ? { occurrenceKey: input.occurrenceKey, lastOutcome: null, lastErrorCode: null } : {}),
    ...armed,
  };
  await db
    .insert(deviceOemUpdateStatus)
    .values({ deviceId: device.id, orgId: device.orgId, ...run })
    .onConflictDoUpdate({
      target: deviceOemUpdateStatus.deviceId,
      set: {
        ...run,
        // Attempts count per occurrence. Compared here, in the statement that moves
        // the key, because a read outside it could be stale by the time this runs.
        ...(input.occurrenceKey
          ? {
              attempts: sql`CASE WHEN ${deviceOemUpdateStatus.occurrenceKey} IS DISTINCT FROM ${input.occurrenceKey} THEN 0 ELSE ${deviceOemUpdateStatus.attempts} END`,
            }
          : {}),
      },
    });

  return { ok: true, commandId: dispatched.command.id, categories, skippedCategories, dispatched };
}

/** Selects release rows for a read. A condition, not the type: it cannot be handed to a queue. */
export function oemReleaseCommandFilter(): SQL {
  return eq(deviceCommands.type, CommandTypes.OEM_UPDATE_RELEASE);
}

/**
 * Cancels a release still waiting to be delivered, when the policy that went away
 * has come back. False when there was none: compare-and-set on `pending`, because a
 * row claimed in between is on its way to the agent and only its ack can say what
 * happened. Runs on the caller's context.
 */
export async function cancelPendingOemUpdateRelease(deviceId: string, now: Date): Promise<boolean> {
  const cancelled = await db
    .update(deviceCommands)
    .set({
      status: 'cancelled',
      completedAt: now,
      result: { status: 'cancelled', reason: 'lane_enabled_again', cancelledBy: 'oem_updates_scheduler' },
      ...terminalPayloadErasureSet(),
    })
    .where(and(
      eq(deviceCommands.deviceId, deviceId),
      oemReleaseCommandFilter(),
      eq(deviceCommands.status, 'pending'),
    ))
    .returning({ id: deviceCommands.id });
  return cancelled.length > 0;
}

export type OemReleaseRefusal = Extract<
  OemDispatchRefusal,
  | 'agent_too_old'
  | 'ephemeral'
  | 'parked'
  | 'offline'
  | 'not_applicable'
  | 'device_not_found'
  | 'decommissioned'
  | 'trust_denied'
  | 'cancelled_at_claim'
  | 'tenant_inactive'
> | 'release_in_flight';

/**
 * The release path's own mapping of an enqueue refusal. Exhaustive on purpose:
 * a new enqueue refusal does not compile until the release path names it.
 */
function releaseRefusalForEnqueueCode(code: Extract<DispatchDeviceCommandResult, { ok: false }>['code']): OemReleaseRefusal {
  switch (code) {
    case 'device_not_found':
      return 'device_not_found';
    case 'device_offline':
      return 'offline';
    case 'device_decommissioned':
      return 'decommissioned';
    case 'device_pending_assignment':
      return 'parked';
    case 'tenant_inactive':
      return 'tenant_inactive';
    case 'trust_denied':
      return 'trust_denied';
    case 'backup_helper_update_required':
    case 'bitlocker_suspend_not_allowed':
    // Only a `script` command is refused for its requester's authority.
    case 'requester_no_authority':
    // #13202: the BitLocker restart refusals apply to restart commands only.
    case 'bitlocker_agent_too_old':
    case 'bitlocker_suspend_delay':
    // #13203: only an operator's console restart carries a BitLocker choice.
    case 'bitlocker_choice_not_applicable':
      return 'not_applicable';
    default: {
      const unhandled: never = code;
      return unhandled;
    }
  }
}

export type OemReleaseResult =
  | { ok: true; commandId: string }
  | { ok: false; refusal: OemReleaseRefusal };

type PreparedRelease =
  | { ok: false; refusal: OemReleaseRefusal }
  | { ok: true; commandId: string; dispatched: Extract<DispatchDeviceCommandResult, { ok: true }> };

async function prepareRelease(input: {
  deviceId: string;
  expectedOrgId: string;
  lane: OemLane;
  actorUserId: string | null;
}): Promise<PreparedRelease> {
  const [device] = await db
    .select({
      id: devices.id,
      orgId: devices.orgId,
      orgType: organizations.type,
      status: devices.status,
      agentVersion: devices.agentVersion,
      isEphemeral: devices.isEphemeral,
    })
    .from(devices)
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(eq(devices.id, input.deviceId))
    .limit(1);

  if (!device || device.orgId !== input.expectedOrgId) return { ok: false, refusal: 'device_not_found' };
  if (device.isEphemeral) return { ok: false, refusal: 'ephemeral' };
  if (isUnassignedPoolOrgType(device.orgType)) return { ok: false, refusal: 'parked' };
  if (device.status === 'decommissioned') return { ok: false, refusal: 'decommissioned' };
  // Fails closed, and before anything is queued: an older agent would only fail an unknown type.
  if (!agentSupportsOemUpdateRelease(device.agentVersion)) return { ok: false, refusal: 'agent_too_old' };

  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`oem_update_release:${device.id}`}, 0))`);
  const inFlight = await db
    .select({ commandId: deviceCommands.id })
    .from(deviceCommands)
    .where(and(
      eq(deviceCommands.deviceId, device.id),
      eq(deviceCommands.type, CommandTypes.OEM_UPDATE_RELEASE),
      inArray(deviceCommands.status, ['pending', 'sent']),
    ))
    .limit(1);
  if (inFlight.length > 0) return { ok: false, refusal: 'release_in_flight' };

  const payload = oemUpdateReleasePayloadSchema.parse({ lane: input.lane });

  // No offlinePolicy override: the registry class is `standard`, which queues, so
  // the release waits for an offline device.
  const dispatched = await dispatchDeviceCommand({
    deviceId: device.id,
    type: CommandTypes.OEM_UPDATE_RELEASE,
    payload,
    ...(input.actorUserId ? { userId: input.actorUserId } : {}),
    expectedOrgId: input.expectedOrgId,
    deferDelivery: true,
  });
  if (!dispatched.ok) return { ok: false, refusal: releaseRefusalForEnqueueCode(dispatched.code) };

  return { ok: true, commandId: dispatched.command.id, dispatched };
}

/**
 * Hands a vendor tool's own update schedule back to the device (restores what Breeze
 * changed when it took the schedule over). Queued only here
 * (`oemUpdateExposure.contract.test.ts`).
 *
 * Deliberately does NOT check the env flag, the manifest gates or the kill switches:
 * a release must still reach a device after the feature is switched off, because that
 * is exactly when a schedule has to be handed back. It still refuses a foreign,
 * decommissioned, ephemeral or parked device and an agent below the release minimum,
 * and it queues while the device is offline. It does not write the status row; the
 * scheduler owns `takeover_state`.
 */
export async function dispatchOemUpdateRelease(input: {
  deviceId: string;
  expectedOrgId: string;
  lane: OemLane;
  actorUserId: string | null;
}): Promise<OemReleaseResult> {
  const prepared = await runOutsideDbContext(() => withSystemDbAccessContext(() => prepareRelease(input)));
  if (!prepared.ok) return prepared;

  const { commandId, dispatched } = prepared;
  if (dispatched.deliver) {
    const delivered = await dispatched.deliver();
    if (delivered.ok && delivered.delivery === 'cancelled') return { ok: false, refusal: 'cancelled_at_claim' };
  }
  return { ok: true, commandId };
}

export async function dispatchOemUpdateRun(input: OemDispatchInput): Promise<OemDispatchResult> {
  // Off the caller's context: the row commits, and only then is it pushed.
  const prepared = await runOutsideDbContext(() => withSystemDbAccessContext(() => prepareRun(input)));
  if (!prepared.ok) return prepared;

  const { commandId, categories, skippedCategories, dispatched } = prepared;
  if (dispatched.deliver) {
    const delivered = await dispatched.deliver();
    if (delivered.ok && delivered.delivery === 'cancelled') return { ok: false, refusal: 'cancelled_at_claim' };
  }
  return { ok: true, commandId, categories, skippedCategories };
}
