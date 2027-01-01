import { neverAutoPrepare } from '../db/autoPrepare';
import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { runAfterDbContextExit, runOnDbTransaction, type db } from '../db';
import { deviceCommands } from '../db/schema';
import { isNetworkIsolationCommand } from './networkIsolation/bypass';
import { isolationDeliveryRefusal } from './networkIsolation/deliveryBinding';
import { isolationUpgradeFloorRefusal } from './networkIsolation/upgradeFloor';
import { agentOsFloorRefusal, commandOsFloorComponent } from './agentOsFloorCommands';
import type { RemovalRule } from './softwarePolicyService';
import { DR_COMMAND_TOO_LATE, DR_COMMAND_TOO_LATE_MESSAGE, type DR_RUN_STOPPED, drRunDeliveryRefusal, needsDrRunCheck, type REHEARSAL_NOT_SUPPORTED } from './drRehearsalDelivery';
import type { OsFloorHoldReason } from './agentOsFloor';
import {
  commandStoredAsCancelled,
  propagateCancelledDeviceCommands,
  propagateNarrowedDeviceCommand,
  type DeviceCommandCancelSubject,
} from './commandCancelPropagation';
import { createAuditLogAsync } from './auditService';
import { CommandTypes } from './commandTypes';
import {
  createDeviceExecuteBatchGate,
  TrustDeniedError,
} from './partnerTrust.commands';
import { readOrgTrustSnapshot } from './orgTrustSnapshot';
import { captureException } from './sentry';
import { callerVerificationEnabled, callerVerificationWorkstationEnabled } from '../config/env';
import { commandsWithLiveVerification } from './callerVerification/commandEligibility';
import { DRAIN_CLAIM_TYPE_ALLOWLIST } from './drainClaimAllowlist';
import { PARKED_DEVICE_CANCEL_REASON } from './unassignedPool/deliveryEligibility';
import { isUnassignedPoolOrgType } from './unassignedPool/orgType';
import { ALL_PATCHES_LEFT_OUT_BY_DECISION } from './patchDecisionLeftOut';
import { claimOrder } from './commandOlderInFlight';
import { terminalPayloadErasureSet } from './sensitiveCommandPayload';
import { commandStampIsCurrent, SUPERSEDED_BY_REATTACH_REASON } from './commandIncarnation';
import { payloadCarriesRestartSuspendKey, restartSuspendClaimRefusal } from './restartSuspendFence';
import type { UserPermissions } from './permissions';
import { lockDeliveryCancel, LOCK_NO_LONGER_SUPPORTED_CANCEL_REASON } from './deviceLock';
import { threatRestoreDeliveryCancel, THREAT_RESTORE_NOT_SUPPORTED_CANCEL_REASON } from './threatActions';
import { deploymentIdOfInstall, lockInstallRowsOfCommands } from './softwareInstallRowLock';
import { closedAfterSending, policyWindowRowOf } from './softwareDeploymentWaiting';
import {
  AUTHORIZATION_REVOKED_REASON,
  loadSubjectAuthorities,
  readCommandAuthorizationSubject,
  subjectStillAuthorized,
  type SubjectAuthorities,
} from './commandAuthorizationSubject';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Why a claim candidate was TERMINALISED. Deliberately a separate union from
 * `ClaimHoldReason`: a cancel writes a terminal row and erases its payload, a
 * hold leaves the row `pending` for the next heartbeat. Mixing them in one type
 * let a hold reason typecheck its way into `ClaimPartition.cancelled`.
 */
export type ClaimCancelReason =
  | 'device_moved_org'
  | 'device_lifecycle'
  | 'trust_denied'
  | 'requester_inactive'
  /**
   * #5137: the person who queued the row no longer holds the permission it was
   * queued on, for the device's organization and site
   * (services/commandAuthorizationSubject.ts). Types with their own requester
   * re-check say `scope_changed` for the same thing.
   */
  | typeof AUTHORIZATION_REVOKED_REASON
  | 'submitter_org_erased'
  /** A per-type revalidation found the authority the row was issued under gone. */
  | 'scope_changed'
  /**
   * #15470: a CIS fix has no active approver who holds devices:execute for the
   * device, its organization and its site
   * (services/deviceActionCommandRevalidation.ts).
   */
  | 'approver_not_authorized'
  /**
   * #12493: a queued install from a job that names its patches (the AI
   * `manage_patches` install) has at least one patch that is no longer
   * eligible on the device under its live policy and ring. The approval
   * pinned that exact set, so the whole install is cancelled rather than a
   * subset delivered (services/installPatchesRevalidation.ts).
   */
  | 'requested_patches_no_longer_eligible'
  /**
   * #14133: a queued install names a winget package that has gained a held
   * version since the command was built, and that version is not in the
   * entry's `heldVersions` (nor confirmed on the command). Delivery cannot
   * rewrite a queued payload, so the command is cancelled and the next install
   * is built with the current list (services/installPatchesRevalidation.ts).
   */
  | 'held_versions_changed'
  /**
   * Every patch of a queued install (from a job that does not name its patches)
   * was declined or deferred after it was queued, so nothing is left to install
   * (services/installPatchesRevalidation.ts). Some of them: the install is
   * delivered without those ({@link CommandRevalidationNarrowed}).
   */
  | typeof ALL_PATCHES_LEFT_OUT_BY_DECISION
  /**
   * An automatic software policy uninstall that the policy would not queue
   * now: it no longer applies to the device or no longer removes the title, or
   * the device no longer reports that version
   * (services/softwareUninstallRevalidation.ts).
   */
  | 'removal_no_longer_applies'
  /** The deployment an install belongs to was cancelled for the device (services/softwareInstallRevalidation.ts). */
  | 'deployment_cancelled'
  /**
   * #12321: the row carries the server-only BitLocker-suspend key without the
   * server's say-so: not marked `bitlocker_suspend`, not a restart, or the
   * device no longer Windows (services/restartSuspendFence.ts). Covers a row
   * queued before the write-time fence was deployed.
   */
  | 'restart_suspend_not_allowed'
  /**
   * #13202: a restart the server marked to suspend BitLocker, for a device
   * whose current agent cannot (downgraded since it was queued).
   */
  | 'restart_suspend_agent_too_old'
  /**
   * #14375: a queued `lock` for a device whose CURRENT OS or agent no longer
   * passes the lock rule (rolled back below the minimum, or now macOS) since
   * it was queued (services/deviceLock.ts `lockDeliveryCancel`).
   */
  | typeof LOCK_NO_LONGER_SUPPORTED_CANCEL_REASON
  /** The restore of a quarantined file, for an agent below the version it needs (services/threatActions.ts). */
  | typeof THREAT_RESTORE_NOT_SUPPORTED_CANCEL_REASON
  | 'isolation_episode_mismatch'
  | 'network-isolation-version-floor'
  /**
   * #12169: the agent build the row would install is above the device's
   * minimum macOS (or the device's macOS version is unknown while the build
   * has a floor). Terminal: the device stays on its installed agent.
   */
  | OsFloorHoldReason
  /** The verification a `caller_verify` row was queued for is not `pending` any more, or is gone. */
  | 'caller_verification_ended'
  /**
   * A restore command of a DR rehearsal whose step type has no rehearsal form
   * (services/drRehearsalDelivery.ts). The run fails with it.
   */
  | typeof REHEARSAL_NOT_SUPPORTED
  /** A restore command of a DR run that a person stopped (same module). */
  | typeof DR_RUN_STOPPED
  /** A restore of a DR run that its device did not collect in time (services/drRehearsalDelivery.ts). */
  | typeof DR_COMMAND_TOO_LATE
  /** The row carries its own absolute expiry and it has passed. */
  | 'expired'
  /** A type that REQUIRES revalidation had none registered — fail closed. */
  | 'authority_unavailable'
  /**
   * The device is parked in its partner's holding org, where only lifecycle
   * removal is delivered. An org-type fact, deliberately not folded into
   * `device_lifecycle` (that one is the device's own status).
   */
  | typeof PARKED_DEVICE_CANCEL_REASON
  /**
   * #8318 §4.2/§5.2: the row is stamped for an earlier install incarnation of
   * the device. The install it was queued for is gone, so nothing of it is
   * delivered to the install that now owns the row — removal included.
   */
  | typeof SUPERSEDED_BY_REATTACH_REASON;

/** Why a claim candidate was withheld this heartbeat but left `pending`. */
export type ClaimHoldReason =
  | 'held_maintenance_suppression'
  /** The end of an elevation that waits for another one on the device (services/pamCleanupHold.ts). */
  | 'held_other_elevation_open'
  /** A new elevation that waits for the end of another one on its way to the device (services/pamCleanupHold.ts). */
  | 'held_cleanup_first'
  /** An install of a patch run whose site has no free place for it (services/patchSiteInstalls.ts). */
  | 'held_site_installs'
  /** A feature-gated type whose feature is currently dark; recoverable when re-enabled. */
  | 'held_feature_disabled'
  | 'power_state_barrier'
  | 'eligibility_check_failed'
  /**
   * #7268: the type's revalidation needs an input resolved before the claim
   * locked any row (`prepareCommandRevalidations`), and this row was not covered
   * (it arrived after that read, its arm changed hands, or the type's preparer
   * threw — logged there). The next claim prepares it.
   */
  | 'revalidation_unprepared'
  /**
   * #15086: an older command of its group may still be on its way to the agent
   * (services/commandOlderInFlight.ts). Only a claim asks for it, never a reconcile re-send.
   */
  | 'behind_older_command'
  /**
   * An install the claim would cancel, whose deployment result row another
   * transaction holds. The claim holds the command, so it may not wait for the
   * row ({@link holdInstallsWithBusyRow}). Judged again at the next claim.
   */
  | 'install_row_busy';

/**
 * The device facts claim-time eligibility needs. Deliberately NOT carrying a
 * partner id: `devices` has no `partner_id` column (partner ownership is
 * resolved through the org), and the trust gate resolves it from `orgId` on
 * the claim transaction (`readOrgTrustSnapshot`).
 */
export type ClaimEligibilityDevice = {
  id: string;
  orgId: string;
  status: string;
  /**
   * `organizations.type` of the device's org. Required, so a claim path cannot
   * forget to read it: a holding-org device gets lifecycle removal only.
   */
  orgType: string;
  /**
   * `devices.install_incarnation` (#8318). Required for the same reason as
   * `orgType`: a claim path that forgot to read it could deliver an earlier
   * install's work.
   */
  installIncarnation: number;
  /**
   * `devices.os_type` and `devices.agent_version` (#13202). Required for the
   * same reason: a restart the server marked to suspend BitLocker is delivered
   * only to a Windows device whose CURRENT agent can do it, so a claim path
   * that forgot to read them must not compile.
   */
  osType: string;
  agentVersion: string | null;
};

export type ClaimCandidate = {
  id: string;
  type: string;
  /** `device_commands.device_incarnation`; NULL counts as incarnation 1. */
  deviceIncarnation: number | null;
  createdBy: string | null;
  submittedOrgId: string | null;
  deliverBy: Date | null;
  /**
   * Needed to terminalise the OWNING record when this row is cancelled here
   * (the `script_executions` id lives in `payload.executionId`). The caller
   * (`claimPendingCommandsForDevice`) selects whole `device_commands` rows, so
   * it is always present at runtime — `unknown` because that is what the jsonb
   * column's Drizzle type is; it is narrowed at the one place it is read.
   */
  payload: unknown;
  /**
   * `device_commands.bitlocker_suspend` (#13202): the server's restart decision
   * put the BitLocker-suspend key on this row. A row carrying the key without
   * it is cancelled.
   */
  bitlockerSuspend: boolean;
  /**
   * `device_commands.authorization_subject` (#5137): who asked, and the
   * permission the command needs, re-checked below. NULL = none. Required for
   * the same reason as `installIncarnation` on the device: a claim path that
   * forgot to read it must not compile.
   */
  authorizationSubject: unknown;
};

/**
 * One row `partitionClaimable` terminalised. `detail` and `recordReasonOnOwner`
 * come only from a revalidation's object-form cancel ({@link CommandRevalidationCancel}).
 */
export type ClaimCancellation = {
  id: string;
  reason: ClaimCancelReason;
  detail?: Readonly<Record<string, unknown>>;
  /** A sentence for the command history, written as `result.error` (#14375 lock, threat restore). */
  error?: string;
  recordReasonOnOwner?: true;
  /** What the claim left out before it cancelled the rest ({@link CommandRevalidationCancel}). */
  narrowedPayload?: Readonly<Record<string, unknown>>;
};

export type ClaimPartition = {
  claimable: ClaimCandidate[];
  cancelled: ClaimCancellation[];
  held: Array<{ id: string; reason: ClaimHoldReason }>;
};

/** Which of the rows that may be delivered must wait behind an older command (`holdBehindOlder` in commandOlderInFlight.ts). */
export type HoldBehindOlder = (
  claimable: readonly ClaimCandidate[],
  cancelled: readonly ClaimCancellation[],
) => Promise<ReadonlySet<string>>;

/**
 * Disruptive power-state changes. Claimed alone and only when nothing else is
 * in flight (#5128 §E.4): the agent runs non-interactive commands concurrently
 * (heartbeat worker pool, per-command goroutines), so FIFO order alone cannot
 * stop a queued reboot from landing in the middle of a script.
 *
 * `schedule_reboot` is deliberately NOT here — it only asks the agent to
 * schedule a restart (with its own delay and user deferral), so it does not
 * need to be serialised against other work.
 */
// `force_reboot` (#8729) is here on purpose: it force-closes apps, but it still
// waits its turn behind real in-flight work. Mark failed (#8508) is the way past
// a stuck command, not a barrier bypass.
export const POWER_STATE_BARRIER_TYPES: ReadonlySet<string> = new Set(['reboot', 'shutdown', 'reboot_safe_mode', 'force_reboot']);

/**
 * Types the UNINSTALL DRAIN owns. Exempt from EVERY claim-time eligibility
 * cancel — lifecycle, partner trust, requester-active and org drift alike.
 *
 * Each of those checks answers "should this device still be asked to do work
 * for this tenant?", and for a removal the answer is always yes: the whole
 * point is to stop managing the machine. A Remove-with-uninstall is queued
 * against a device that is about to be (or already is) `decommissioned`, by a
 * tech who is frequently deactivated before the machine next checks in, and
 * often as part of the same offboarding that moves or erases the org. Cancel it
 * for any of those and the agent stays installed on a customer's box forever
 * (#3986; regression caught by deviceUninstallDrain.integration.test.ts).
 *
 * The drain is not unguarded: it carries its own deadline
 * (`device_remove_expires_at`, enforced by the reaper) and its own auth gate
 * (`agentAuth`'s 30-minute drain window). The only claim-time rules that still
 * apply to it are the caller's `deliver_by` predicate and the power-state
 * barrier — neither of which can strand it.
 */
const DRAIN_EXEMPT_TYPES: ReadonlySet<string> = new Set(DRAIN_CLAIM_TYPE_ALLOWLIST);

/**
 * Teardown types: commands that only END or REVOKE something Breeze itself
 * started on the device — a desktop stream or session, a terminal, a tunnel, a
 * running script or diagnostic, a backup job, a PAM elevation grant, a quick
 * support session, a pending reboot. Exempt from the requester-active, org
 * drift, erased-submitter-org, device-lifecycle and partner-trust cancels.
 *
 * Each of those checks answers "should this device still do work for this
 * requester / tenant?". For a teardown the answer is always yes, because NOT
 * delivering it keeps the capability alive: cancelling a `desktop_stream_stop`
 * queued for a since-deactivated starter leaves that user's live session
 * running, which is the opposite of what deactivating them intends. The same
 * holds after an org move, on a quarantined device, or for a partner whose
 * trust was revoked (most of these are already trust-exempt lifecycle types,
 * `LIFECYCLE_COMMAND_TYPES` in partnerTrust.ts).
 *
 * Membership rule: a type is listed ONLY if it reduces capability and carries
 * no device-executed operator content, target, credential or binary. A release
 * reason is audit text only. Nothing that
 * starts, executes, changes or reveals anything may be added (kill_process,
 * stop_service, task_disable and software_uninstall act on the customer's own
 * workload with an operator-chosen target and are deliberately NOT here).
 * `commandClaimEligibility.test.ts` pins a forbidden list.
 *
 * Still applied to these rows: the parked-holding-org cancel (a parked device
 * is claimed under the removal allowlist and its socket refuses everything but
 * removal), the per-type delivery revalidation, holds, and the caller's
 * `deliver_by` predicate.
 */
export const TEARDOWN_CLAIM_EXEMPT_TYPES: ReadonlySet<string> = new Set([
  'desktop_stream_stop',
  'stop_desktop',
  'terminal_stop',
  'tunnel_close',
  'support_end',
  'script_cancel',
  'network_diagnostic_cancel',
  'backup_stop',
  'pam_cleanup_v2',
  'cancel_reboot',
  'release_containment',
]);

/** Device states in which ordinary queued work must never be delivered. */
const NON_DELIVERABLE_LIFECYCLE: ReadonlySet<string> = new Set(['decommissioned', 'quarantined']);

/**
 * Per-type "hold" predicates: `true` = leave the row `pending` this heartbeat
 * and re-evaluate on the next one. W3 registers `install_patches` here so an
 * install is not delivered inside an active `suppressPatching` window;
 * `software_uninstall` holds only automatic policy uninstalls inside a
 * `suppressAutomations` window (#8959 W2), which is why a hold sees the row
 * (payload source, requester) and not only the device.
 */
export type TypeHoldRow = {
  id: string;
  deviceId: string;
  type: string;
  payload: unknown;
  createdBy: string | null;
};
/** `true` holds for maintenance; another reason is named. */
export type TypeHold = (row: TypeHoldRow) => Promise<boolean | ClaimHoldReason>;

export const typeHolds: Record<string, TypeHold> = {};

/**
 * Register a per-type hold. Refuses to overwrite: two modules silently
 * competing for one command type is how a suppression window stops being
 * applied — the last import order wins and nothing reports it.
 */
export function registerTypeHold(type: string, hold: TypeHold): void {
  if (typeHolds[type]) {
    throw new Error(`A claim-time hold is already registered for "${type}"`);
  }
  typeHolds[type] = hold;
}

/** Test-only: drop every registered hold so a suite can install its own. */
export function __resetTypeHoldsForTests(): void {
  for (const key of Object.keys(typeHolds)) delete typeHolds[key];
}

/**
 * The row facts a delivery-time revalidation needs. Deliberately the same shape
 * on both transports: the HTTP poll claim and the WebSocket push both run this
 * immediately before the row flips to `sent`, so there is exactly one place a
 * command's authority is re-derived and no bypass socket path.
 */
export type CommandRevalidationRow = {
  id: string;
  type: string;
  deviceId: string;
  payload: unknown;
  /** Optional so revalidations that don't need requester identity (e.g. the
   * existing network_diagnostic one) aren't forced to plumb it through. */
  createdBy?: string | null;
  /**
   * What each requester holds on the device, by user id, shared by the rows of
   * one claim batch so a requester is read once (scriptCommandRevalidation.ts).
   * Never outlives the batch. Absent: the row reads for itself.
   */
  requestersOnDevice?: Map<string, Promise<RequesterOnDevice | null>>;
  /** What each software policy removes from the device, by policy id, shared the same way (softwareUninstallRevalidation.ts). */
  policyRemovalsOnDevice?: Map<string, Promise<PolicyRemovals | null>>;
};
/**
 * What a policy removes from a device now. `rule` is the rule that made the
 * finding behind the uninstall, null when no rule names the title, undefined
 * for a command from before commands named one. `vendor` and `catalogId` say
 * which copy the uninstall is for, and count with `rule`. All texts are trimmed
 * and folded (the name with `foldRuleName`), except those of the rule.
 */
export type PolicyRemovals = {
  stillRemoves: (uninstall: {
    name: string;
    version: string;
    vendor: string;
    catalogId: string;
    rule: RemovalRule | null | undefined;
  }) => boolean;
  /** Whether a title that is still removed has to wait first, as the policy, its rules and the finding are now. */
  mustWait: PolicyRemovals['stillRemoves'];
};
/** `permissions` null: no membership to judge the requester on. */
export type RequesterOnDevice = { orgId: string; siteId: string; permissions: UserPermissions | null };

/**
 * The holds a revalidation may answer with. Deliberately narrower than
 * `ClaimHoldReason`: the barrier, suppression and feature-gate holds are the
 * partitioner's own and carry semantics a revalidation must not borrow.
 */
export type RevalidationHoldReason = Extract<ClaimHoldReason, 'revalidation_unprepared'>;
/** A revalidation's answer that leaves the row `pending` for the next claim instead of cancelling it. */
export type CommandRevalidationHold = { readonly hold: RevalidationHoldReason };
/**
 * A cancel that says more than its reason (#12493).
 *  - `detail` is merged into the cancelled row's `result` as `result.detail`.
 *    Ids and reason codes only, bounded, never tenant text: the result is
 *    shown to operators and kept in command history.
 *  - `recordReasonOnOwner` also writes the reason on the owning record where
 *    the type has one (an install's `patch_job_results` rows), instead of the
 *    generic `cancelled` every other claim cancel leaves there.
 *  - `narrowedPayload` is stored before the cancel, when the revalidation had
 *    already left a part of the command out for a reason of its own.
 */
export type CommandRevalidationCancel = {
  readonly cancel: ClaimCancelReason;
  readonly detail: Readonly<Record<string, unknown>>;
  readonly recordReasonOnOwner?: true;
  readonly narrowedPayload?: Readonly<Record<string, unknown>>;
  /** What a person reads as the command's error; the reason code when absent. */
  readonly error?: string;
};
/**
 * Deliver the command with this payload instead of the stored one: a part of it
 * may not go out any more, the rest must. {@link partitionClaimable} stores it in
 * the claim's own transaction, before the row is delivered, so the agent, a later
 * claim of a row that was given back, and every reader of the finished command see
 * the same payload; and it records on the owning rows what was left out.
 */
export type CommandRevalidationNarrowed = { readonly narrowedPayload: Readonly<Record<string, unknown>> };
export type CommandRevalidationResult =
  | ClaimCancelReason
  | CommandRevalidationHold
  | CommandRevalidationCancel
  | CommandRevalidationNarrowed
  | null;

/**
 * Re-derive a queued command's authority from live rows. Returns `null` to
 * deliver, the cancel reason that terminalises the row, a hold, or the narrower
 * payload to deliver. A revalidation must never write: cancelling and storing a
 * payload are the caller's, inside its own claim transaction. `execute` / `transaction` are there only for savepointed
 * reads through SECURITY DEFINER resolvers on the claim's own connection (the
 * agent's org-scoped context cannot see partner-level rows, and escalating to a
 * system context would borrow a second pooled connection — #1105).
 *
 * This runs while the claim holds `device_commands` row locks, so it must not
 * wait on anything outside this connection either (Redis, HTTP). An input that
 * lives elsewhere comes from the registration's prepare half, as `prepared`.
 */
export type CommandRevalidationReader = Pick<Tx, 'select' | 'execute' | 'transaction'>;
export type CommandRevalidation = (
  reader: CommandRevalidationReader,
  row: CommandRevalidationRow,
  prepared?: unknown,
) => Promise<CommandRevalidationResult>;

export const commandRevalidations: Record<string, CommandRevalidation> = {};

/**
 * #7268 — the lock-free half of a revalidation: resolves, BEFORE the claim
 * locks any `device_commands` row, the inputs that live outside Postgres (the
 * topology arm actor's permission-authority version is in Redis). Waiting on
 * Redis while holding those locks lets every writer of the rows queue behind
 * the wait, each on its own pooled connection — the #6671 pool-wedge shape.
 *
 * Gets the pending rows of its type the claim may pick (read on the claim's own
 * connection), runs in a savepoint on that connection, and returns whatever its
 * in-lock half expects as `prepared`. The in-lock half must treat a row it
 * cannot answer from that value as a hold (`revalidation_unprepared`), never as
 * a reason to read live: rows can arrive between this read and the claim's
 * lock. An input that is merely unavailable (Redis down) is the preparer's to
 * encode in its result; the topology poll encodes it as `null`, which its
 * in-lock half cancels on, exactly as the live read did.
 */
export type CommandRevalidationPrepareReader = Pick<Tx, 'select'>;
export type CommandRevalidationPrepare<P = unknown> = (
  reader: CommandRevalidationPrepareReader,
  rows: ReadonlyArray<CommandRevalidationRow>,
) => Promise<P>;

const commandRevalidationPreparers: Record<string, CommandRevalidationPrepare> = {};

/** What `prepareCommandRevalidations` resolved, keyed by command type. Opaque to the claim. */
export type CommandRevalidationPreparation = ReadonlyMap<string, unknown>;

/**
 * Types that must NOT be delivered unless a revalidation actually ran. Without
 * this the registration is a side-effect import away from silently vanishing,
 * and the failure mode would be "deliver anyway" — the wrong direction for a
 * command whose whole authority is time- and origin-bound.
 */
export const REVALIDATION_REQUIRED_TYPES: ReadonlySet<string> = new Set([
  'network_diagnostic',
  // M3-D2: a standing-arm poll is only deliverable while its arm generation,
  // collector, credential revision and actor epochs are unchanged.
  'topology_interface_poll',
  'script',
  // Vendor updates (#11065): a queued run must not outlive its gates. Registered by
  // services/oemUpdates/revalidation.ts: a kill switch, a closed gate or the flag going
  // off cancels the row while it is still unclaimed. A running one is never touched.
  'oem_update_run',
  // Read-only vendor observation: rechecks the flag, the canary stage and the kill
  // switches at claim (services/oemUpdates/observe.ts).
  'oem_observe',
  // #12493: a queued install from a job that names its patches is re-judged
  // under the device's live policy and ring (services/installPatchesRevalidation.ts).
  // Every install carries the check, so a lost registration cancels installs
  // (`authority_unavailable`) rather than delivering AI installs unchecked.
  'install_patches',
  // A requester-issued device action or software install re-checks the
  // requester's devices:execute, org and site at claim
  // (services/deviceActionCommandRevalidation.ts). A lost registration cancels
  // rather than delivering on stale authority.
  'reboot',
  'cancel_reboot',
  'shutdown',
  'reboot_safe_mode',
  'force_reboot',
  // #14375: queued on devices:execute like reboot; re-checked the same way.
  'lock',
  'execute_containment',
  'software_install',
  'software_uninstall',
  'software_update',
  'restart_service',
  // #14129: broken-install Repair and Re-check (deviceActionCommandRevalidation.ts).
  'repair_package',
  'verify_packages',
  // An elevation goes out only while it is still wanted and inside its window
  // (services/pamApplyRevalidation.ts).
  'pam_apply_v2',
  // #15470: a CIS fix waits for its device for days (deviceActionCommandRevalidation.ts).
  'apply_cis_remediation',
]);

const NO_SUBJECT = { kind: 'none' } as const;

/**
 * Audit action of a claim-time cancel of a type registered with
 * {@link auditClaimCancels}, or of any type for `authorization_revoked`.
 */
export const CLAIM_CANCEL_AUDIT_ACTION = 'device_command.claim_cancelled';
const ZERO_ACTOR_ID = '00000000-0000-0000-0000-000000000000';

const claimCancelAuditTypes = new Set<string>();

/**
 * A claim-time cancel of these types writes one audit row (action, device,
 * requester, reason) and names its reason on what the command owned, so the
 * operator sees why an action they or their automation asked for never ran.
 */
export function auditClaimCancels(types: readonly string[]): void {
  for (const type of types) claimCancelAuditTypes.add(type);
}

type ClaimCancelAuditSubject = {
  commandId: string;
  commandType: string;
  requesterId: string | null;
  reason: ClaimCancelReason;
  /**
   * `device_commands.submitted_org_id`: the org whose user or automation asked
   * for the command. The audit row names that requester, so it is written to
   * that org; a device that moved org since must not carry it to the new one.
   * NULL only on legacy rows, which are never cancelled for org drift.
   */
  submittedOrgId: string | null;
};

/**
 * Runs after the claim's context has ended, on its own connection: never while
 * the claim holds `device_commands` row locks (#1105). Writes only for a
 * command stored as cancelled, so a claim (or push savepoint) that rolled back
 * leaves no row.
 */
async function writeClaimCancelAudits(device: ClaimEligibilityDevice, subjects: ClaimCancelAuditSubject[]): Promise<void> {
  for (const subject of subjects) {
    try {
      if (!(await commandStoredAsCancelled(subject.commandId))) continue;
      await createAuditLogAsync({
        orgId: subject.submittedOrgId ?? device.orgId,
        actorType: 'system',
        actorId: ZERO_ACTOR_ID,
        action: CLAIM_CANCEL_AUDIT_ACTION,
        resourceType: 'device_command',
        resourceId: subject.commandId,
        result: 'denied',
        details: {
          commandType: subject.commandType,
          deviceId: device.id,
          // The submitting org was deleted, so this row falls back to the
          // device's current org, which may be another tenant since a move:
          // it does not name the requester there.
          ...(subject.reason === 'submitter_org_erased' ? {} : { requesterId: subject.requesterId }),
          reason: subject.reason,
        },
      });
    } catch (err) {
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  }
}

/**
 * Register a type's delivery revalidation. With a lock-free `prepare` half, its
 * result reaches `revalidate` as `prepared` — undefined when the claim did not
 * prepare this row's type, which the revalidation must answer with a hold.
 * `P` excludes undefined/null so "prepared as nothing" cannot read as "not prepared".
 */
export function registerCommandRevalidation(
  type: string,
  revalidate: (reader: CommandRevalidationReader, row: CommandRevalidationRow) => Promise<CommandRevalidationResult>,
): void;
export function registerCommandRevalidation<P extends {}>(
  type: string,
  revalidate: (
    reader: CommandRevalidationReader,
    row: CommandRevalidationRow,
    prepared: P | undefined,
  ) => Promise<CommandRevalidationResult>,
  prepare: CommandRevalidationPrepare<P>,
): void;
export function registerCommandRevalidation(
  type: string,
  revalidate: CommandRevalidation,
  prepare?: CommandRevalidationPrepare,
): void {
  if (commandRevalidations[type]) {
    throw new Error(`A delivery revalidation is already registered for "${type}"`);
  }
  // `prepared` reaching `revalidate` is only ever this type's own preparer
  // result (`revalidateCommandForDelivery` looks it up by `row.type`), which is
  // what the overloads above tie together.
  commandRevalidations[type] = revalidate;
  if (prepare) commandRevalidationPreparers[type] = prepare;
}

/** Test-only: drop every registered revalidation. */
export function __resetCommandRevalidationsForTests(): void {
  for (const key of Object.keys(commandRevalidations)) delete commandRevalidations[key];
  for (const key of Object.keys(commandRevalidationPreparers)) delete commandRevalidationPreparers[key];
}

/**
 * Pending rows of the prepared types one read covers. Every caller claims 10
 * rows per beat (`limit`), oldest first, so 100 leaves headroom; a row beyond it
 * is held as unprepared until older ones drain.
 */
const PREPARE_ROW_LIMIT = 100;
const NO_PREPARATION: CommandRevalidationPreparation = new Map();

/** Which rows the claim may lock: the one pushed command, or a device's pending queue for one role. */
export type CommandRevalidationPrepareScope =
  | { commandId: string }
  | { deviceId: string; targetRole: string; typeAllowlist?: readonly string[] };

/**
 * #7268 — runs every registered prepare half for the rows a claim is about to
 * lock. Call it on the claim's connection BEFORE the claim's transaction takes
 * its first `device_commands` lock (both legs in commandDispatch.ts), and pass
 * the result to `partitionClaimable` as `prepared`.
 *
 * The pending-row read is uncaught and runs outside any savepoint on purpose:
 * it reads the same table and index as the claim's own scan, with the same
 * `pending` and deadline predicates, so a fault there would fail the claim
 * anyway. A preparer that THROWS (a DB error in its reads) runs in a savepoint
 * with the catch outside it, so the claim's transaction stays usable; its type
 * is then unprepared and its rows are held (`revalidation_unprepared`) — never
 * delivered on an unchecked authority, never cancelled over that fault.
 */
export async function prepareCommandRevalidations(
  reader: Pick<typeof db, 'select' | 'transaction'>,
  scope: CommandRevalidationPrepareScope,
): Promise<CommandRevalidationPreparation> {
  const allowlist = 'typeAllowlist' in scope ? scope.typeAllowlist : undefined;
  const types = Object.keys(commandRevalidationPreparers).filter((type) => !allowlist || allowlist.includes(type));
  if (types.length === 0) return NO_PREPARATION;

  // #13913: never automatically prepared. `status` is bound, and only a
  // custom plan can prove the pending-only partial index usable for it.
  const rows: CommandRevalidationRow[] = await neverAutoPrepare(reader
    .select({
      id: deviceCommands.id,
      type: deviceCommands.type,
      deviceId: deviceCommands.deviceId,
      payload: deviceCommands.payload,
      createdBy: deviceCommands.createdBy,
    })
    .from(deviceCommands)
    .where(
      and(
        'commandId' in scope
          ? eq(deviceCommands.id, scope.commandId)
          : and(eq(deviceCommands.deviceId, scope.deviceId), eq(deviceCommands.targetRole, scope.targetRole)),
        eq(deviceCommands.status, 'pending'),
        // The claim never takes a row past its deadline (the reaper's), so
        // neither may such rows crowd live ones out of PREPARE_ROW_LIMIT.
        or(isNull(deviceCommands.deliverBy), gt(deviceCommands.deliverBy, new Date())),
        inArray(deviceCommands.type, types),
      ),
    )
    .orderBy(...claimOrder()) // as the claim, so that both take the same rows first
    .limit(PREPARE_ROW_LIMIT));
  if (rows.length === 0) return NO_PREPARATION;

  const prepared = new Map<string, unknown>();
  for (const type of types) {
    const typed = rows.filter((r) => r.type === type);
    if (typed.length === 0) continue;
    const prepare = commandRevalidationPreparers[type]!;
    try {
      prepared.set(type, await reader.transaction((sp) => prepare(sp, typed)));
    } catch (e) {
      const deviceId = typed[0]!.deviceId;
      console.error(
        '[commandClaimEligibility] revalidation prepare failed; holding the type\'s rows for the next claim',
        { type, deviceId, rows: typed.length, error: e instanceof Error ? e.message : String(e) },
      );
      if (shouldReportEligibilityFault(deviceId, Date.now())) {
        captureException(e instanceof Error ? e : new Error(String(e)));
      }
    }
  }
  return prepared;
}

function updatesAgentBinary(row: CommandRevalidationRow): boolean {
  if (row.type === 'update' || row.type === 'update_agent' || row.type === 'agent_rollback_v1') return true;
  if (row.type !== 'dev_update') return false;
  const payload = row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
    ? row.payload as Record<string, unknown> : {};
  return typeof payload.component !== 'string' || !payload.component || payload.component === 'agent';
}

function needsIsolationRevalidation(row: CommandRevalidationRow): boolean {
  return updatesAgentBinary(row) || isNetworkIsolationCommand(row.type, row.payload);
}

/** Built-in revalidations that read the database, so they run in a savepoint. */
function needsBuiltInRevalidation(row: CommandRevalidationRow): boolean {
  return needsIsolationRevalidation(row) || commandOsFloorComponent(row.type) !== null || needsDrRunCheck(row);
}

/**
 * Runs the registered revalidation for one row, fail-closed for every type in
 * {@link REVALIDATION_REQUIRED_TYPES}. Shared by both delivery legs. `prepared`
 * is the claim's {@link prepareCommandRevalidations} result; the row's type
 * entry reaches its revalidation.
 */
export async function revalidateCommandForDelivery(
  reader: CommandRevalidationReader,
  row: CommandRevalidationRow,
  prepared?: CommandRevalidationPreparation,
): Promise<CommandRevalidationResult> {
  // Built in rather than side-effect registered: HTTP and WebSocket delivery must
  // always re-derive the episode authority, including for legacy queued commands.
  // Both isolate and release are bound to the row the service issued (#10919).
  if (isNetworkIsolationCommand(row.type, row.payload)) {
    const refusal = await isolationDeliveryRefusal(reader, row);
    if (refusal) return refusal;
  }
  if (updatesAgentBinary(row)) {
    // Judged by the binary the payload selects, not its version label (#10919).
    const refusal = await isolationUpgradeFloorRefusal(reader, row);
    if (refusal) return refusal;
  }
  // #12169: a row queued before its release was promoted (or before the Mac's
  // OS was known) must not install a build the device's macOS is below.
  if (commandOsFloorComponent(row.type)) {
    const refusal = await agentOsFloorRefusal(reader, row);
    if (refusal) return refusal;
  }
  const drRunRefusal = await drRunDeliveryRefusal(reader, row);
  if (drRunRefusal === DR_COMMAND_TOO_LATE) return { cancel: drRunRefusal, detail: {}, error: DR_COMMAND_TOO_LATE_MESSAGE };
  if (drRunRefusal) return drRunRefusal;
  const revalidate = commandRevalidations[row.type];
  if (!revalidate) {
    return REVALIDATION_REQUIRED_TYPES.has(row.type) ? 'authority_unavailable' : null;
  }
  return revalidate(reader, row, prepared?.get(row.type));
}

/**
 * #5128 review round 2 (N) — the eligibility-fault capture below runs per ROW,
 * per heartbeat, per device. A partner-trust outage would turn one fault into
 * thousands of identical Sentry events per minute. Throttled per device;
 * `console.error` is deliberately NOT throttled, since the logs are where the
 * per-row detail belongs.
 */
const ELIGIBILITY_FAULT_REPORT_WINDOW_MS = 10 * 60 * 1000;
const eligibilityFaultLastReported = new Map<string, number>();

function shouldReportEligibilityFault(deviceId: string, now: number): boolean {
  const last = eligibilityFaultLastReported.get(deviceId);
  if (last !== undefined && now - last < ELIGIBILITY_FAULT_REPORT_WINDOW_MS) return false;
  eligibilityFaultLastReported.set(deviceId, now);
  return true;
}

/** Test-only: clear the per-device Sentry throttle. */
export function __resetEligibilityFaultThrottleForTests(): void {
  eligibilityFaultLastReported.clear();
}

/**
 * Is the command's requester still an active member of the device's tenant?
 *
 * NOT a plain `SELECT status FROM users`: on the heartbeat this runs inside the
 * AGENT's org-scoped context (device org only, no partner-axis access), and
 * `users` is dual-axis RLS — a partner-level technician (org_id NULL) is
 * invisible there, so a direct select read every technician as inactive and
 * cancelled their queued work. `breeze_command_requester_is_active` (migration
 * 2026-11-05-101500) is a SECURITY DEFINER resolver that returns only a
 * boolean: caller has access to the org, user active, same partner as the org,
 * and still attached to the tenant (own org, partner membership, or org
 * membership). Agent RLS on `users` stays as narrow as it was, and no second
 * pooled connection is opened inside the claim transaction.
 *
 * Wrapped in a savepoint so a failure (e.g. the function missing on a DB that
 * has not migrated) leaves the claim transaction usable and the caller can
 * hold the row instead of aborting the whole heartbeat.
 */
export async function resolveRequesterActive(tx: Pick<Tx, 'transaction'>, userId: string, orgId: string): Promise<boolean> {
  return tx.transaction(async (sp) => {
    const rows = (await sp.execute(
      sql`SELECT public.breeze_command_requester_is_active(${userId}::uuid, ${orgId}::uuid) AS active`,
    )) as unknown as Array<{ active: boolean | null }>;
    return rows[0]?.active === true;
  });
}

/**
 * A cancel of an install also ends its deployment result row. The order is row,
 * then command, and the claim already holds the command, so it takes the rows
 * without waiting, before it writes anything. An install whose row is busy moves
 * from `cancelled` to `held` and stays `pending`, untouched. The locks last
 * until the claim's transaction ends, so the cancel below never waits either.
 *
 * Returns the installs of `policy_window` deployments that were sent once and
 * given back: the device may have them, so they are not closed as cancelled.
 */
async function holdInstallsWithBusyRow(
  tx: Tx,
  rows: readonly ClaimCandidate[],
  cancelled: ClaimCancellation[],
  held: ClaimPartition['held'],
): Promise<ReadonlySet<string>> {
  const refused = new Set(cancelled.map(({ id }) => id));
  const installs = rows.filter((row) => refused.has(row.id) && deploymentIdOfInstall(row) !== null);
  if (installs.length === 0) return new Set();
  const locks = await lockInstallRowsOfCommands(tx, installs.map(({ id }) => id), { skipLocked: true });
  const isBusy = ({ id }: { id: string }) => locks.get(id)?.kind === 'busy';
  held.push(...cancelled.filter(isBusy).map(({ id }) => ({ id, reason: 'install_row_busy' as const })));
  cancelled.splice(0, cancelled.length, ...cancelled.filter((c) => !isBusy(c)));
  const inWindows = installs.filter(({ id }) => policyWindowRowOf(locks.get(id)) !== null).map(({ id }) => id);
  if (inWindows.length === 0) return new Set();
  const sentOnce = await tx
    .select({ id: deviceCommands.id })
    .from(deviceCommands)
    .where(and(inArray(deviceCommands.id, inWindows), sql`${deviceCommands.result}->'sentOnce' = 'true'::jsonb`));
  return new Set(sentOnce.map(({ id }) => id));
}

/**
 * Splits claim candidates into claimable / cancelled / held (#5128 §G).
 *
 * A queued command may be claimed days after it was requested, so the
 * authorization and targeting facts that were true at request time have to be
 * re-checked at delivery. Cancels are written INSIDE the caller's claim
 * transaction, so a row this function cancels can never be delivered by a
 * concurrent claim.
 *
 * KNOWN RESIDUAL — this does NOT serialise against a concurrent org move. The
 * claim reads `devices` without `FOR UPDATE` (deliberately: taking a row-
 * exclusive lock on the device on every heartbeat would serialise the hottest
 * path in the product against every other write to that row). So a move that
 * commits between this read and the claim's status flip can leave one command
 * delivered just after the device changed org — the move's own pending-row
 * sweep then misses it because the row is already `sent`. Closing this needs
 * the claim to lock `devices` before `device_commands` (matching org-move's
 * order, since the reverse would deadlock); deferred rather than risking
 * heartbeat contention here. The window is a few milliseconds and the blast
 * radius is one command inside the same partner.
 *
 * `held` rows are left `pending` and untouched; `cancelled` rows are terminal
 * with their payload erased. A `claimable` row carries the payload to deliver,
 * which a revalidation may have narrowed.
 *
 * The requester's CURRENT permission, org and site are re-checked for a row that
 * carries a captured requester (#5137, commandAuthorizationSubject.ts) and for
 * the types with their own requester re-check.
 *
 * NOT re-checked: script edit/delete (the payload is an immutable snapshot —
 * editing a script must never substitute the code a queued run will execute).
 */
export async function partitionClaimable(
  tx: Tx,
  device: ClaimEligibilityDevice,
  rows: ClaimCandidate[],
  // `prepared`: what `prepareCommandRevalidations` resolved before the caller
  // locked these rows (#7268). Omitted, every prepared type's row is held.
  // `holdBehindOlder`: the order rule, for a claim that has rows it applies to.
  opts: { inFlight?: number; prepared?: CommandRevalidationPreparation; holdBehindOlder?: HoldBehindOlder } = {},
): Promise<ClaimPartition> {
  const claimable: ClaimCandidate[] = [];
  const cancelled: ClaimCancellation[] = [];
  const held: Array<{ id: string; reason: ClaimHoldReason }> = [];
  // Payloads a revalidation narrowed, stored below for the rows that do go out.
  const narrowed = new Map<string, Readonly<Record<string, unknown>>>();
  const requesterActive = new Map<string, boolean | 'error'>();
  // One read per batch for every captured requester in it, made by the first
  // row that needs it and shared with its outcome, a failure included. No
  // captured requester, no statement.
  let subjectAuthorities: Promise<SubjectAuthorities> | undefined;
  const readSubjectAuthorities = () => (subjectAuthorities ??= loadSubjectAuthorities(
    tx,
    device.id,
    rows.flatMap((r) => {
      const reading = readCommandAuthorizationSubject(r.authorizationSubject);
      return reading.kind === 'subject' ? [reading.subject.userId] : [];
    }),
  ));
  // The same for the verifications of the batch's caller_verify rows.
  let liveVerifications: ReturnType<typeof commandsWithLiveVerification> | undefined;
  const readLiveVerifications = () => (liveVerifications ??= commandsWithLiveVerification(
    tx,
    rows.flatMap((r) => (r.type === 'caller_verify' ? [r.id] : [])),
  ));
  const requestersOnDevice: NonNullable<CommandRevalidationRow['requestersOnDevice']> = new Map();
  const policyRemovalsOnDevice: NonNullable<CommandRevalidationRow['policyRemovalsOnDevice']> = new Map();
  // One trust read per batch, on this transaction, and only if some row is
  // actually gated — never a nested connection per row.
  const assertTrusted = createDeviceExecuteBatchGate(device.id, () => readOrgTrustSnapshot(tx, device.orgId));

  for (const row of rows) {
    // #8318 §4.2/§5.2 — checked before everything, the drain exemption
    // included: a row stamped for an earlier install incarnation was queued
    // for an install that no longer exists. The boundary cancelled every such
    // row that was open when it ran; this catches one that slipped past it,
    // so it is terminalised here instead of waiting for the reaper. The flip
    // to `sent` re-checks the same thing in SQL (commandDispatch.ts).
    if (!commandStampIsCurrent(row.deviceIncarnation, device.installIncarnation)) {
      cancelled.push({ id: row.id, reason: SUPERSEDED_BY_REATTACH_REASON });
      continue;
    }

    // #12321: ahead of the drain and teardown exemptions, so no command type
    // can carry the server-only BitLocker-suspend key to an agent. #13202: the
    // one exception is a restart the server marked, for a Windows device whose
    // current agent can suspend; it then goes through every check below.
    if (payloadCarriesRestartSuspendKey(row.payload)) {
      const refusal = restartSuspendClaimRefusal(device, row);
      if (refusal) {
        cancelled.push({ id: row.id, reason: refusal });
        continue;
      }
    }

    // Checked FIRST among the rest, ahead of every other cancel: see DRAIN_EXEMPT_TYPES above.
    if (DRAIN_EXEMPT_TYPES.has(row.type)) {
      claimable.push(row);
      continue;
    }

    // A device parked in a holding org is not being managed yet: only the
    // drain-exempt removal above is delivered, and everything else is
    // cancelled with its own reason — ahead of the org-drift, lifecycle,
    // trust, requester and revalidation checks, none of which can make other
    // work deliverable to it.
    if (isUnassignedPoolOrgType(device.orgType)) {
      cancelled.push({ id: row.id, reason: PARKED_DEVICE_CANCEL_REASON });
      continue;
    }

    // Teardown types skip every requester / tenant cancel below (see
    // TEARDOWN_CLAIM_EXEMPT_TYPES) but still get the revalidation and holds.
    const teardown = TEARDOWN_CLAIM_EXEMPT_TYPES.has(row.type);

    const submittedOrgId = row.submittedOrgId ?? null;
    if (!teardown && submittedOrgId !== null && submittedOrgId !== device.orgId) {
      cancelled.push({ id: row.id, reason: 'device_moved_org' });
      continue;
    }
    // A NULL `submitted_org_id` means one of two very different things, and the
    // deadline tells them apart:
    //
    //  - `deliver_by IS NULL`  -> a LEGACY row, written before #5128 added the
    //    column. No recorded org is not evidence of a move; deliver it.
    //  - `deliver_by IS NOT NULL` -> a post-#5128 row. Every enqueue path stamps
    //    `submitted_org_id` from the device's org, so a NULL here can only have
    //    come from the FK's ON DELETE SET NULL — i.e. THE ORIGINATING ORG WAS
    //    DELETED. That erases the very fact the org check compares against, so
    //    the check would silently pass. Refuse instead: this is the residual
    //    the org-merge path leaves behind (the loser org survives as a shell,
    //    is later erased, and the row's provenance goes NULL underneath a
    //    device that has since been repointed to the surviving org).
    if (!teardown && submittedOrgId === null && row.deliverBy !== null && row.deliverBy !== undefined) {
      cancelled.push({ id: row.id, reason: 'submitter_org_erased' });
      continue;
    }

    if (!teardown && NON_DELIVERABLE_LIFECYCLE.has(device.status)) {
      cancelled.push({ id: row.id, reason: 'device_lifecycle' });
      continue;
    }

    try {
      if (!teardown) await assertTrusted(row.type, row.createdBy);
    } catch (e) {
      if (e instanceof TrustDeniedError) {
        cancelled.push({ id: row.id, reason: 'trust_denied' });
        continue;
      }
      // A failure of the trust check must NEVER be read as "allowed" — but it
      // must not take the heartbeat down with it either. This runs inside the
      // claim transaction of `claimPendingCommandsForDevice`, which the agent
      // heartbeat awaits; rethrowing aborts that transaction and 500s the
      // heartbeat, and because the row stays `pending` it is re-selected on
      // every subsequent heartbeat — turning one deterministic fault into a
      // device that can never check in again. HOLD the row instead: not
      // delivered (fail-closed), not cancelled (recoverable), and the rest of
      // the batch still goes out.
      console.error(
        '[commandClaimEligibility] trust check failed; holding the command rather than delivering or cancelling it',
        {
          commandId: row.id,
          deviceId: device.id,
          type: row.type,
          error: e instanceof Error ? e.message : String(e),
        },
      );
      if (shouldReportEligibilityFault(device.id, Date.now())) {
        captureException(e instanceof Error ? e : new Error(String(e)));
      }
      held.push({ id: row.id, reason: 'eligibility_check_failed' });
      continue;
    }

    if (row.createdBy && !teardown) {
      let active = requesterActive.get(row.createdBy);
      if (active === undefined) {
        try {
          active = await resolveRequesterActive(tx, row.createdBy, device.orgId);
        } catch (e) {
          // Same fail-closed contract as the trust check above: never deliver
          // on an unresolved requester, never cancel on a fault — hold. The
          // lookup ran inside its own savepoint, so the claim transaction is
          // still usable for the rest of the batch.
          console.error(
            '[commandClaimEligibility] requester check failed; holding the command rather than delivering or cancelling it',
            {
              commandId: row.id,
              deviceId: device.id,
              type: row.type,
              error: e instanceof Error ? e.message : String(e),
            },
          );
          if (shouldReportEligibilityFault(device.id, Date.now())) {
            captureException(e instanceof Error ? e : new Error(String(e)));
          }
          active = 'error';
        }
        requesterActive.set(row.createdBy, active);
      }
      if (active === 'error') {
        held.push({ id: row.id, reason: 'eligibility_check_failed' });
        continue;
      }
      if (!active) {
        cancelled.push({ id: row.id, reason: 'requester_inactive' });
        continue;
      }
    }

    // #5137: does the person who queued this still hold the permission it was
    // queued on? Same fail-closed contract as the checks above: an answer we
    // could not get, or a subject we cannot read, holds the row for the next
    // claim. It never delivers it and never cancels it.
    const reading = teardown ? NO_SUBJECT : readCommandAuthorizationSubject(row.authorizationSubject);
    if (reading.kind !== 'none') {
      let authorized: boolean;
      try {
        if (reading.kind === 'unreadable') throw new Error('unreadable device_commands.authorization_subject');
        authorized = subjectStillAuthorized(await readSubjectAuthorities(), reading.subject);
      } catch (e) {
        console.error(
          '[commandClaimEligibility] requester permission check failed; holding the command rather than delivering or cancelling it',
          {
            commandId: row.id,
            deviceId: device.id,
            type: row.type,
            error: e instanceof Error ? e.message : String(e),
          },
        );
        if (shouldReportEligibilityFault(device.id, Date.now())) {
          captureException(e instanceof Error ? e : new Error(String(e)));
        }
        held.push({ id: row.id, reason: 'eligibility_check_failed' });
        continue;
      }
      if (!authorized) {
        cancelled.push({ id: row.id, reason: AUTHORIZATION_REVOKED_REASON });
        continue;
      }
    }

    // Delivery-time authority re-derivation (M1 Task 15). Runs after the
    // tenant/trust checks and before the hold: a row whose issuing authority is
    // gone is terminal, not deferrable.
    //
    // A registered revalidation reads the database, so it runs inside its own
    // savepoint: a SQL error anywhere in it (device lookup, resolver call,
    // another type's reads) rolls back to that savepoint instead of aborting
    // the claim transaction, so only this row is held and the rest of the
    // batch — and the cancel writes below — still run. Types with no
    // registered or built-in isolation revalidation touch no SQL and skip the savepoint.
    const revalidationFacts: CommandRevalidationRow = {
      id: row.id,
      type: row.type,
      deviceId: device.id,
      payload: row.payload,
      createdBy: row.createdBy,
      requestersOnDevice,
      policyRemovalsOnDevice,
    };
    let revalidation: CommandRevalidationResult;
    try {
      revalidation = commandRevalidations[row.type] || needsBuiltInRevalidation(revalidationFacts)
        ? await tx.transaction((sp) => revalidateCommandForDelivery(sp, revalidationFacts, opts.prepared))
        : await revalidateCommandForDelivery(tx, revalidationFacts, opts.prepared);
    } catch (e) {
      // Same fail-closed contract as the trust and requester checks above:
      // never deliver on an unresolved authority, never cancel on a fault —
      // hold. The savepoint above has already rolled back, so the claim
      // transaction is still usable for the rest of the batch.
      console.error(
        '[commandClaimEligibility] delivery revalidation failed; holding the command rather than delivering or cancelling it',
        {
          commandId: row.id,
          deviceId: device.id,
          type: row.type,
          error: e instanceof Error ? e.message : String(e),
        },
      );
      if (shouldReportEligibilityFault(device.id, Date.now())) {
        captureException(e instanceof Error ? e : new Error(String(e)));
      }
      held.push({ id: row.id, reason: 'eligibility_check_failed' });
      continue;
    }
    if (typeof revalidation === 'object' && revalidation !== null) {
      if ('cancel' in revalidation) {
        cancelled.push({
          id: row.id,
          reason: revalidation.cancel,
          detail: revalidation.detail,
          ...(revalidation.recordReasonOnOwner ? { recordReasonOnOwner: true as const } : {}),
          ...(revalidation.narrowedPayload ? { narrowedPayload: revalidation.narrowedPayload } : {}),
          ...(revalidation.error ? { error: revalidation.error } : {}),
        });
        continue;
      }
      if ('hold' in revalidation) {
        held.push({ id: row.id, reason: revalidation.hold });
        continue;
      }
      // Still to pass the checks below; a held row keeps its payload.
      narrowed.set(row.id, revalidation.narrowedPayload);
    } else if (revalidation) {
      cancelled.push({ id: row.id, reason: revalidation });
      continue;
    }

    // #14375: a lock is checked again on the device's CURRENT OS and agent
    // version, with the rule and minimum used when it was queued (the same
    // delivery-time pattern as the BitLocker-suspend agent check above). An
    // agent rolled back below the minimum could report a lock it did not make.
    if (row.type === 'lock') {
      const lockCancel = lockDeliveryCancel(device);
      if (lockCancel) {
        cancelled.push({ id: row.id, reason: lockCancel.reason, detail: lockCancel.detail, error: lockCancel.error });
        continue;
      }
    }

    // The same for the restore of a quarantined file: the version rule of
    // admission, on the agent the device runs now.
    if (row.type === CommandTypes.SECURITY_THREAT_RESTORE) {
      const restoreCancel = threatRestoreDeliveryCancel(device);
      if (restoreCancel) {
        cancelled.push({ id: row.id, ...restoreCancel });
        continue;
      }
    }

    // Workstation prompts created before the tier went dark (or while the
    // feature is off) are not handed to an agent: held, not cancelled, so the
    // row stays pending and expires normally, or resumes if re-enabled.
    if (row.type === 'caller_verify' && !(callerVerificationEnabled() && callerVerificationWorkstationEnabled())) {
      held.push({ id: row.id, reason: 'held_feature_disabled' });
      continue;
    }

    // It is delivered only for a verification that is still pending.
    if (row.type === 'caller_verify') {
      let live: boolean;
      try {
        live = (await readLiveVerifications()).has(row.id);
      } catch (e) {
        // Same fail-closed contract as the checks above; the read had its own savepoint.
        console.error(
          '[commandClaimEligibility] caller verification check failed; holding the command rather than delivering or cancelling it',
          { commandId: row.id, deviceId: device.id, type: row.type, error: e instanceof Error ? e.message : String(e) },
        );
        if (shouldReportEligibilityFault(device.id, Date.now())) {
          captureException(e instanceof Error ? e : new Error(String(e)));
        }
        held.push({ id: row.id, reason: 'eligibility_check_failed' });
        continue;
      }
      if (!live) {
        cancelled.push({ id: row.id, reason: 'caller_verification_ended' });
        continue;
      }
    }

    const hold = typeHolds[row.type];
    if (hold) {
      let holdIt: boolean | ClaimHoldReason;
      try {
        // A hold reads the maintenance window through the ambient `db`, so it
        // runs in its own savepoint with the ambient executor rebound to that
        // savepoint (`runOnDbTransaction`). A callback that ignored `sp` would
        // leave its statements on the outer scope, where postgres.js rethrows
        // a caught failure when the claim transaction ends. Every claim path
        // holds a context (system on push, poll and drain; organization on the
        // heartbeat), which `runOnDbTransaction` asserts.
        holdIt = await tx.transaction((sp) => runOnDbTransaction(sp, () => hold({
          id: row.id,
          deviceId: device.id,
          type: row.type,
          payload: row.payload,
          createdBy: row.createdBy,
        })));
      } catch (e) {
        // Same fail-closed contract as the trust, requester and revalidation
        // checks above: never deliver past an unresolved hold, never cancel on
        // a fault, and never let one fault 500 the heartbeat.
        console.error(
          '[commandClaimEligibility] claim-time hold failed; holding the command rather than delivering or cancelling it',
          {
            commandId: row.id,
            deviceId: device.id,
            type: row.type,
            error: e instanceof Error ? e.message : String(e),
          },
        );
        if (shouldReportEligibilityFault(device.id, Date.now())) {
          captureException(e instanceof Error ? e : new Error(String(e)));
        }
        held.push({ id: row.id, reason: 'eligibility_check_failed' });
        continue;
      }
      if (holdIt) {
        held.push({ id: row.id, reason: holdIt === true ? 'held_maintenance_suppression' : holdIt });
        continue;
      }
    }

    claimable.push(row);
  }

  // Before the order rule, which must know what really ends here.
  const sentOnce = await holdInstallsWithBusyRow(tx, rows, cancelled, held);

  // Before the barrier: a command that waits does not go out, so it must not
  // keep a restart waiting.
  if (opts.holdBehindOlder) {
    const waiting = await opts.holdBehindOlder(claimable, cancelled);
    if (waiting.size > 0) {
      held.push(...claimable.filter(({ id }) => waiting.has(id)).map(({ id }) => ({ id, reason: 'behind_older_command' as const })));
      claimable.splice(0, claimable.length, ...claimable.filter(({ id }) => !waiting.has(id)));
    }
  }

  // Power-state barrier. Runs over the SURVIVORS only, so a reboot that was
  // cancelled above never consumes the single slot.
  const power = claimable.filter((r) => POWER_STATE_BARRIER_TYPES.has(r.type));
  if (power.length > 0) {
    const others = claimable.filter((r) => !POWER_STATE_BARRIER_TYPES.has(r.type));
    const inFlight = opts.inFlight ?? 0;
    if (others.length > 0 || inFlight > 0) {
      for (const p of power) held.push({ id: p.id, reason: 'power_state_barrier' });
      claimable.splice(0, claimable.length, ...others);
    } else {
      claimable.splice(0, claimable.length, power[0]!);
      for (const p of power.slice(1)) held.push({ id: p.id, reason: 'power_state_barrier' });
    }
  }

  // Only now is it known which rows go out. The caller holds their row locks, so
  // the other delivery leg reads either the stored payload or this one.
  for (const row of [...claimable]) {
    const payload = narrowed.get(row.id);
    if (!payload) continue;
    const [stored] = await tx
      .update(deviceCommands)
      .set({ payload })
      .where(and(eq(deviceCommands.id, row.id), eq(deviceCommands.status, 'pending')))
      .returning({ id: deviceCommands.id });
    if (!stored) {
      // No longer `pending`, so it is not ours to deliver, least of all whole.
      claimable.splice(claimable.findIndex(({ id }) => id === row.id), 1);
      held.push({ id: row.id, reason: 'eligibility_check_failed' });
      continue;
    }
    claimable[claimable.findIndex(({ id }) => id === row.id)] = { ...row, payload };
    await propagateNarrowedDeviceCommand({ type: row.type, deviceId: device.id, payload, completedAt: new Date(), executor: tx });
  }

  if (cancelled.length > 0) {
    const completedAt = new Date();
    const byId = new Map(rows.map((r) => [r.id, r]));
    const flipped: DeviceCommandCancelSubject[] = [];
    const auditSubjects: ClaimCancelAuditSubject[] = [];
    for (const c of cancelled) {
      if (c.narrowedPayload) {
        // First, so that the erasure below still decides what a terminal row keeps.
        await tx
          .update(deviceCommands)
          .set({ payload: c.narrowedPayload })
          .where(and(eq(deviceCommands.id, c.id), eq(deviceCommands.status, 'pending')));
      }
      const cancelResult = {
        status: 'cancelled',
        reason: c.reason,
        cancelledBy: 'claim_eligibility',
        ...(c.detail ? { detail: c.detail } : {}),
        ...(c.error ? { error: c.error } : {}),
      };
      const [updated] = await tx
        .update(deviceCommands)
        .set({
          ...(sentOnce.has(c.id) ? closedAfterSending(cancelResult) : { status: 'cancelled', result: cancelResult }),
          completedAt,
          ...terminalPayloadErasureSet(),
        })
        // CAS on `pending`: a row that was claimed between the SELECT and here
        // must not be terminalised out from under its delivery.
        .where(and(eq(deviceCommands.id, c.id), eq(deviceCommands.status, 'pending')))
        .returning({ id: deviceCommands.id });
      // Only a row this UPDATE actually flipped is ours to propagate. A row
      // that lost the CAS is being DELIVERED by a concurrent claim — cancelling
      // its script_executions / deployment_results row would terminalise work
      // that is about to run on the machine.
      if (!updated) continue;
      const source = byId.get(c.id);
      if (!source) continue;
      const cancelledPayload = c.narrowedPayload ?? source.payload;
      const payload =
        cancelledPayload && typeof cancelledPayload === 'object' && !Array.isArray(cancelledPayload)
          ? (cancelledPayload as Record<string, unknown>)
          : null;
      // A revoked requester is audited and named whatever the type.
      const audited = claimCancelAuditTypes.has(source.type) || c.reason === AUTHORIZATION_REVOKED_REASON;
      flipped.push({
        id: c.id,
        type: source.type,
        payload,
        // Only a revalidation that asked for it names its reason on the owning
        // patch result rows; every other claim cancel keeps the generic one.
        ...(c.recordReasonOnOwner ? { patchCancelReason: c.reason } : {}),
        ...(audited ? { claimCancelReason: c.reason } : {}),
        ...(c.error ? { sentence: c.error } : {}),
        ...(sentOnce.has(c.id) ? { sentOnce: true } : {}),
      });
      if (audited) {
        auditSubjects.push({
          commandId: c.id,
          commandType: source.type,
          requesterId: source.createdBy,
          reason: c.reason,
          submittedOrgId: source.submittedOrgId ?? null,
        });
      }
    }
    // Terminalise the OWNING records too, in this same transaction. Without
    // this a cancelled command leaves its script_executions / deployment_results
    // row `pending` forever: the command reaper only scans `pending`/`sent`
    // commands, so nothing would ever revisit it. Same contract as the
    // cancel-on-event sweeps (routes/devices/moveOrg.ts, core.ts).
    if (flipped.length > 0) {
      await propagateCancelledDeviceCommands(flipped, completedAt, tx);
    }
    if (auditSubjects.length > 0) {
      runAfterDbContextExit('commandClaimEligibility.claimCancelAudit', () =>
        writeClaimCancelAudits(device, auditSubjects));
    }
  }

  return { claimable, cancelled, held };
}
