import { cancelledCommandError } from './commandCancelMessage';
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { POLICY_WINDOW_WAIT_DAYS, findVariableTokens, isSoftwareFileType, variableToken } from '@breeze/shared';
import { assertInTransaction, db, withDbTransaction, withDbTransactionIfHeld } from '../db';
import {
  deploymentResults,
  devices,
  organizations,
  sites,
  softwareCatalog,
  softwareDeployments,
  softwareInstallMethods,
  softwareVersions,
} from '../db/schema';
import { resolveEdrInstaller, type EdrResolveError, type ResolvedInstaller } from './edrInstallerResolver';
import { isBuiltinProvider } from './builtinDeploymentPackages';
import { isEdrInstallerProviderKey } from './edrProviders/providerKeys';
import { resolveInstallerVariables, type InstallerVariableContext } from './installerVariables';
import { buildInstallScriptPayload, type InstallScriptPayload } from './installScriptPayload';
import {
  agentSupportsInstallScripts,
  agentUpdateRequiredInstallMessage,
  stripUnsupportedDetectionClauses,
  versionNeedsInstallScriptSupport,
} from './softwareInstallAgentSupport';
import { loadTenantVariableScope, resolveForOrg } from './tenantVariableResolution';
import { getPresignedUrl, isS3Configured, isS3NotFound } from './s3Storage';
import { deliveryTtlMs } from './commandOfflinePolicy';
import { dispatchDeviceCommand } from './dispatchDeviceCommand';
import { TrustDeniedError } from './partnerTrust.commands';
import { TenantInactiveCommandRefusedError } from './tenantWorkEligibility';
import { ParkedDeviceCommandRefusedError } from './unassignedPool/deliveryEligibility';
import {
  buildRestorePointRequest,
  discardRestorePointRequest,
  linkRestorePointCommand,
  recordRestorePointRequest,
  resolveRestorePointRequest,
  restorePointPayloadField,
} from './restorePointRequest';
import {
  evaluateManagedSoftwareDispatch,
  type ManagedSoftwareDispatchDenialReason,
  getManagedSoftwarePolicyMode,
} from './managedSoftwareDispatchPolicy';
import { getEffectiveSoftwareDownloadPolicy } from './softwareDownloadPolicy';
import { captureException } from './sentry';
import type { AgentCommand } from '../routes/agentWs';
import {
  fingerprintSoftwareInstallMethodDependency,
  fingerprintSoftwareVersionDependency,
} from './softwareDependencyIdentity';
import { isPolicyWindowScheduleType, POLICY_WINDOW_SCHEDULE_TYPE } from './softwareDeploymentScheduleTypes';

export interface CreateSoftwareDeploymentInput {
  orgId: string;
  /**
   * Uploaded/URL target. EXACTLY ONE of softwareVersionId / installMethodId
   * must be set (mirrors the DB's software_deployments_one_target_chk).
   */
  softwareVersionId?: string;
  /**
   * Package-manager target: a software_install_methods row id. The route
   * resolves the catalog item's enabled methods and creates one deployment
   * per platform, so a deployment always references exactly one method.
   */
  installMethodId?: string;
  /** Manager deploys only: 'latest' (default) or a pinned 'exact' version. */
  versionMode?: 'latest' | 'exact';
  /** Required by the route when versionMode is 'exact'. */
  requestedVersion?: string;
  deploymentType: 'install' | 'update' | 'uninstall';
  deviceIds: string[];
  scheduleType: 'immediate' | 'scheduled' | 'maintenance';
  createdBy: string | null;
  name?: string;
  scheduledAt?: Date | null;
  options?: Record<string, unknown>;
  /** Preserved from the original route; omit for automation callers. Defaults to null. */
  maintenanceWindowId?: string | null;
  /**
   * The original targetType from the HTTP payload. When provided the stored
   * row reflects the user's intent (e.g. 'all', 'groups'). When omitted
   * (automation callers that pass a pre-resolved deviceIds list) defaults to
   * 'devices'. The dispatch always uses the resolved `deviceIds` either way.
   */
  targetType?: 'devices' | 'groups' | 'sites' | 'all' | 'filter';
  /**
   * The original targetIds from the HTTP payload. When provided the stored
   * row reflects the user's raw selection. When omitted defaults to the
   * resolved `deviceIds` list.
   */
  targetIds?: string[] | null;
  /**
   * #5505 W03: the software policy whose autoInstall remediation produced this
   * deployment. Set ONLY by services/softwarePolicyInstallRemediation.ts —
   * HTTP callers never pass it, because an operator-created deployment is not
   * policy-owned. Stamped by this function's INSERT so the origin is durable
   * from the first moment the row exists (the remediation worker's dedup reads
   * it on the very next pass, 15 minutes later).
   */
  softwarePolicyId?: string;
  /**
   * #13183: the fleet request (`POST /software/deployment-requests`) this row
   * belongs to. Set only by `createSoftwareDeploymentFromRequest` on a fleet
   * request's behalf; every other caller omits it and the row stores NULL.
   */
  requestId?: string | null;
  /**
   * #7187 — create every row but push nothing; the result carries a
   * `deliver()` that pushes the live devices' commands. For a caller whose
   * transaction stays open after this returns (the automation runtime's claim
   * transaction): it calls `deliver()` once that transaction has committed.
   * See `DispatchDeviceCommandInput.deferDelivery`.
   */
  deferDelivery?: boolean;
}

export interface CreateSoftwareDeploymentResult {
  deploymentId: string;
  /** Full deployment row returned by the DB insert — pass through to the HTTP caller. */
  deployment: typeof softwareDeployments.$inferSelect;
  status: 'pending' | 'failed';
  message?: string;
  dispatchedDeviceIds: string[];
  deviceResults: SoftwareInstallFanoutDeviceResult[];
  /** #7187 — see `SoftwareInstallFanoutResult.deliver`. */
  deliver?: () => Promise<SoftwareInstallDeliveryReport>;
}

/** What a deferred fan-out's `deliver()` pushed after commit (#7187). */
export interface SoftwareInstallDeliveryReport {
  /** Devices whose command went out over the live socket; the rest stay queued for the heartbeat claim. */
  deliveredDeviceIds: string[];
}

export type SoftwareInstallDispatchTransport = 'ws' | 'queued';

export interface SoftwareInstallDispatchOutcome {
  /** 'ws' = delivered over the live agent socket; 'queued' = written to device_commands for pickup on next poll/reconnect. */
  transport: SoftwareInstallDispatchTransport;
  /**
   * The `device_commands` row id. #5128: ALWAYS set — the row is persisted
   * before either transport, so a WS push the agent never acted on is still
   * visible to the reaper, the device-page queued list and the cancel route.
   * It used to be `null` on the WS path, which created no row at all.
   */
  deviceCommandId: string;
  /**
   * #7187 — present only for a `deferDelivery` dispatch to a live agent
   * (`transport` is then `queued`). Pushes the persisted command after the
   * caller's transaction commits and resolves to the real transport. Never
   * rejects.
   */
  deliver?: () => Promise<SoftwareInstallDispatchTransport>;
}

/**
 * Dispatch one software_install command to one device — the shared per-device
 * unit reused by the immediate path (createSoftwareDeployment), the scheduler
 * (jobs/softwareDeploymentScheduler), and the retry endpoint.
 *
 * Callers are responsible for everything that happens BEFORE dispatch
 * (presign/EDR resolution, `{{...}}` variable substitution, failure
 * pre-writes) and hand this function the fully-resolved command payload.
 * The payload MUST carry `deploymentId` and `retryCount` — result
 * reconciliation on both transports keys on them
 * (`reconcileSoftwareInstallResult`).
 *
 * #5128 — PERSIST BEFORE PUSH. This used to try the websocket first and, on
 * success, return without creating a `device_commands` row at all. That row is
 * the only durable record of the install: with none, a push the agent never
 * acted on was invisible to the reaper, to the device's queued-actions list and
 * to cancel, and `deployment_results.device_command_id` stayed NULL so the
 * result reaper could not tell "delivered" from "never sent". The row is now
 * always written first, by the one enqueue seam, and the push carries that
 * row's UUID rather than the synthetic
 * `sw-install-<deployment>-<device>-<attempt>` id.
 *
 * `retryCount` is the CURRENT attempt number at dispatch time (0 for the first
 * attempt). It travels in the payload so a late result from a superseded
 * attempt can never be misattributed to a later retry: applySoftwareInstallResult
 * rejects any result whose attempt doesn't match the row's current retryCount.
 * The caller (routes/software.ts retry endpoint) MUST bump retryCount in the DB
 * before calling this, and pass that same post-bump value here.
 */
/**
 * Thrown by {@link dispatchSoftwareInstallToDevice} when the install was NOT
 * handed to the agent: the seam refused it (no command row) or the push claim
 * cancelled it. Distinguishes "nothing was sent" from a failure after the
 * command row already exists (e.g. the deployment-result link write).
 */
export class SoftwareInstallDispatchRefusedError extends Error {
  constructor(
    message: string,
    /** The seam's refusal code (`dispatchDeviceCommand`), when the seam refused. */
    readonly code?: string,
  ) {
    super(message);
    this.name = 'SoftwareInstallDispatchRefusedError';
  }
}

/**
 * The refusal code of an install that was refused before anything was sent:
 * the seam's own code, or `tenant_inactive` when the command queue refused it
 * for a tenant that is not active. Undefined for any other failure.
 */
function installRefusalCode(err: unknown): string | undefined {
  if (err instanceof SoftwareInstallDispatchRefusedError) return err.code;
  if (err instanceof TenantInactiveCommandRefusedError) return 'tenant_inactive';
  return undefined;
}

/**
 * Whether Breeze refused the install, by a rule that gives the same answer at
 * the next try. The last three are thrown by the command queue, which asks the
 * rules of the seam again. Anything else is an error: nobody decided anything.
 */
function isInstallRefusal(err: unknown): boolean {
  return err instanceof SoftwareInstallDispatchRefusedError
    || err instanceof TenantInactiveCommandRefusedError
    || err instanceof ParkedDeviceCommandRefusedError
    || err instanceof TrustDeniedError;
}

export async function dispatchSoftwareInstallToDevice(
  deploymentId: string,
  device: { id: string; agentId: string },
  payload: AgentCommand['payload'],
  createdBy?: string | null,
  retryCount = 0,
  options: { deferDelivery?: boolean; deliverBy?: Date } = {},
): Promise<SoftwareInstallDispatchOutcome> {
  void retryCount; // carried in `payload.retryCount` by the caller; kept for the signature's contract

  const res = await dispatchDeviceCommand({
    deviceId: device.id,
    type: 'software_install',
    payload: (payload ?? {}) as Record<string, unknown>,
    ...(createdBy ? { userId: createdBy } : {}),
    offlinePolicy: options.deliverBy
      ? { kind: 'queue', deliverBy: options.deliverBy }
      : { kind: 'queue', deliverWithinMs: deliveryTtlMs('standard') },
    ...(options.deferDelivery ? { deferDelivery: true } : {}),
  });

  if (!res.ok) {
    throw new SoftwareInstallDispatchRefusedError(
      `software_install dispatch refused for device ${device.id}: ${res.error}`,
      res.code,
    );
  }
  // The push's claim-time eligibility cancelled the row before the result row
  // below is linked to it, so nothing else will terminalise that result: refuse
  // like the seam's own refusals, and the caller fails it with this reason.
  if (res.delivery === 'cancelled') {
    throw new SoftwareInstallDispatchRefusedError(
      `software_install dispatch refused for device ${device.id}: ${cancelledCommandError(res.cancelReason)}`,
    );
  }

  // Link the row for reconciliation, cancel purge, and the "queued — device
  // offline" display. Always populated now, on both transports.
  await db
    .update(deploymentResults)
    .set({ deviceCommandId: res.command.id })
    .where(
      and(
        eq(deploymentResults.deploymentId, deploymentId),
        eq(deploymentResults.deviceId, device.id),
      ),
    );

  const deliver = res.deliver;
  return {
    transport: res.delivery === 'delivered' ? 'ws' : 'queued',
    deviceCommandId: res.command.id,
    ...(deliver
      ? {
        deliver: async () => {
          const delivered = await deliver();
          return delivered.ok && delivered.delivery === 'delivered' ? 'ws' : 'queued';
        },
      }
      : {}),
  };
}

/**
 * #4609 W05: stamp the System Restore checkpoint decision onto one device's
 * install payload, then dispatch it. The ONE place both fan-out builders (the
 * package-manager path and the download-URL path) resolve it, so neither can
 * drift. Runs inside each builder's per-device try, so a resolution failure
 * fails that device visibly through the builder's existing catch.
 *
 * Every business attempt (first dispatch, or a retry that bumped retryCount
 * and so gets a new command id) re-enters here and re-resolves with a fresh
 * requestId; transport redelivery of the same command id never does.
 */
async function dispatchSoftwareInstallWithRestorePoint(
  deploymentId: string,
  orgId: string,
  device: { id: string; agentId: string; osType: string | null },
  payload: AgentCommand['payload'] & { softwareName?: unknown },
  createdBy: string | null | undefined,
  retryCount: number,
  options: { deferDelivery?: boolean; deliverBy?: Date; inCallersTransaction?: boolean },
): Promise<SoftwareInstallDispatchOutcome> {
  const { inCallersTransaction, ...dispatchOptions } = options;
  const request = {
    deviceId: device.id,
    orgId,
    osType: device.osType,
    trigger: 'software_install' as const,
    label: `install ${typeof payload.softwareName === 'string' ? payload.softwareName : 'software'}`,
    softwareDeploymentId: deploymentId,
  };
  if (inCallersTransaction) {
    // The ledger row is written beside the command, so one rollback undoes both,
    // and no second connection waits for a lock that this transaction holds.
    const block = await resolveRestorePointRequest(request);
    const queued = await dispatchSoftwareInstallToDevice(
      deploymentId, device, { ...payload, ...restorePointPayloadField(block) }, createdBy, retryCount, dispatchOptions,
    );
    await recordRestorePointRequest(block, { ...request, deviceCommandId: queued.deviceCommandId });
    return queued;
  }
  const restorePoint = await buildRestorePointRequest(request);
  let dispatch: SoftwareInstallDispatchOutcome;
  try {
    dispatch = await dispatchSoftwareInstallToDevice(
      deploymentId,
      device,
      { ...payload, ...restorePointPayloadField(restorePoint) },
      createdBy,
      retryCount,
      dispatchOptions,
    );
  } catch (err) {
    // Only a refusal means nothing was sent. Any other throw can come after the
    // command row exists (it still carries the block), so the row is kept.
    if (err instanceof SoftwareInstallDispatchRefusedError) await discardRestorePointRequest(restorePoint);
    throw err;
  }
  await linkRestorePointCommand(restorePoint, dispatch.deviceCommandId);
  return dispatch;
}

/** Structural subset of a software_versions row the install fan-out needs. */
export interface SoftwareInstallFanoutVersionRecord {
  downloadUrl: string | null;
  s3Key: string | null;
  checksum: string | null;
  originalFileName: string | null;
  fileType: string | null;
  silentInstallArgs: string | null;
  version: string;
  detectionRules?: unknown;
  successExitCodes?: number[] | null;
  /**
   * #6958 pre/post-install scripts. Sent ONLY when installScriptsEnabled is
   * true; scripts stored before that column existed stay dormant. Optional so
   * callers that build a record by hand keep today's payload.
   */
  installScriptsEnabled?: boolean;
  preInstallScript?: string | null;
  postInstallScript?: string | null;
  /** jsonb; a script-enabled version declares exactly one OS. */
  supportedOs?: unknown;
}

/** Structural subset of a software_catalog row the install fan-out needs. */
export interface SoftwareInstallFanoutCatalogItem {
  name: string;
  integrationProvider: string | null;
}

/**
 * Structural subset of a software_install_methods row the manager fan-out
 * needs. Exactly one method drives one deployment (see
 * CreateSoftwareDeploymentInput.installMethodId).
 */
export interface SoftwareInstallFanoutMethod {
  id: string;
  catalogId: string;
  platform: string;
  kind: string;
  packageId: string;
}

export interface BuildAndDispatchSoftwareInstallsInput {
  deploymentId: string;
  orgId: string;
  /** URL/upload path. Omitted (with `installMethod` set) for manager deploys. */
  versionRecord?: SoftwareInstallFanoutVersionRecord | null;
  /**
   * Package-manager path. When set the fan-out skips presign, EDR resolution,
   * download-policy evaluation, checksum and `{{...}}` variable substitution —
   * all of them URL-path concerns — and ships an installMethod payload the
   * agent resolves through winget/brew.
   */
  installMethod?: SoftwareInstallFanoutMethod | null;
  /** Manager deploys only; defaults to 'latest'. */
  versionMode?: 'latest' | 'exact';
  /** Manager deploys only; sent only when versionMode is 'exact'. */
  requestedVersion?: string | null;
  catalogItem: SoftwareInstallFanoutCatalogItem;
  /** Resolved target device ids (the immediate path passes the create input; the scheduler passes the pending deployment_results rows). */
  deviceIds: string[];
  options?: Record<string, unknown> | null;
  createdBy: string | null;
  /**
   * When true (immediate path) this function stamps
   * `software_deployments.dispatched_at` itself, right before the per-device
   * loop. The scheduler passes false because it already claimed the row via
   * the `dispatched_at IS NULL` conditional update.
   */
  markDispatched: boolean;
  /**
   * Retry path (#1.6): restrict the fan-out to a device subset. When set,
   * every failure pre-write (EDR resolution error, missing installer URL,
   * unresolvable `{{...}}` variables) additionally filters
   * `inArray(deploymentResults.deviceId, scopeToDeviceIds)` and the dispatch
   * loop only targets these devices — so previously COMPLETED result rows of
   * the deployment are never clobbered to 'failed'. When unset, behavior is
   * unchanged: deployment-wide pre-writes are fine for the create/scheduler
   * paths where every result row is still pending.
   */
  scopeToDeviceIds?: string[];
  /**
   * Per-device retryCount at dispatch time, keyed by deviceId. The retry
   * endpoint (routes/software.ts) bumps deployment_results.retryCount BEFORE
   * calling this function and passes the post-bump values here so the WS
   * command id / payload this fan-out builds carry the NEW attempt number —
   * see dispatchSoftwareInstallToDevice. Devices absent from the map (the
   * create and scheduler paths, which are always a device's first attempt)
   * default to 0.
   */
  deviceRetryCounts?: Record<string, number>;
  /**
   * The time until which each device's install may be handed over, keyed by
   * device id and stored unchanged. Without it every install waits the standard
   * length. With it a device that it leaves out fails (`deadlineOf`).
   */
  deliverByForDevice?: Record<string, Date>;
  /**
   * What an error at one device does, one that is not a refusal. `fail`, when
   * absent: its row is failed with the message. `return_to_caller`: each device
   * runs in a savepoint; the error undoes its command, its restore point and
   * every change of its row, the next device goes on, and the caller finds it in
   * `deviceFailures`. A refusal is written in both.
   *
   * `return_to_caller` needs a transaction that the caller holds, and
   * `deferDelivery`: a push cannot be undone. Failures before the devices are
   * written only for the devices of the call.
   */
  onDeviceError?: 'fail' | 'return_to_caller';
  /** Exact rows created/claimed for this fan-out, keyed by device id. */
  deploymentResultIdsByDevice?: ReadonlyMap<string, string>;
  /** #7187 — see `CreateSoftwareDeploymentInput.deferDelivery`. */
  deferDelivery?: boolean;
}

export interface SoftwareInstallFanoutResult {
  status: 'pending' | 'failed';
  message?: string;
  dispatchedDeviceIds: string[];
  /** With `return_to_caller` a device that came back with an error has no entry here: its row did not change. */
  deviceResults: SoftwareInstallFanoutDeviceResult[];
  /** Only with `onDeviceError: 'return_to_caller'`: every device of the call that got no command, in the order of the call. */
  deviceFailures?: SoftwareInstallDeviceFailure[];
  /**
   * #7187 — present only for a `deferDelivery` fan-out that queued at least one
   * command for a live agent. Pushes those commands (their `deviceResults`
   * entries read `queued` until then) and reports which went out. MUST run
   * after the caller's transaction commits, with no ambient context. Never
   * rejects: a command that fails to push stays queued for the heartbeat.
   */
  deliver?: () => Promise<SoftwareInstallDeliveryReport>;
}

export interface SoftwareInstallDeviceFailure {
  deviceId: string;
  /** `refusal`: the row has ended with the reason. `error`: nothing was written for the device. */
  kind: 'refusal' | 'error';
}

/**
 * Runs the work of one device. With `return_to_caller` in a savepoint of its
 * own: an error is logged and noted in `erroredDeviceIds`, and the answer is
 * null. Call it for one device after the other (`withDbTransaction`).
 */
async function runForDevice(
  input: BuildAndDispatchSoftwareInstallsInput,
  deviceId: string,
  erroredDeviceIds: Set<string>,
  work: () => Promise<SoftwareInstallDispatchOutcome | null>,
): Promise<SoftwareInstallDispatchOutcome | null> {
  if (input.onDeviceError !== 'return_to_caller') return work();
  try {
    return await withDbTransaction(work);
  } catch (err) {
    console.error(`[software-deploy] device ${deviceId} in deployment ${input.deploymentId} goes back to the caller:`, err);
    erroredDeviceIds.add(deviceId);
    return null;
  }
}

/**
 * Writes why a device gets no command. With `return_to_caller` the row must
 * have been there: a device without a written row has not ended, so it throws
 * and the device comes back as an error.
 */
async function endDeviceRow(
  input: BuildAndDispatchSoftwareInstallsInput,
  deviceId: string,
  errorMessage: string,
  onlyWhen?: SQL,
): Promise<void> {
  const update = db
    .update(deploymentResults)
    .set({ status: 'failed', errorMessage, completedAt: new Date() })
    .where(and(eq(deploymentResults.deploymentId, input.deploymentId), eq(deploymentResults.deviceId, deviceId), onlyWhen));
  if (input.onDeviceError !== 'return_to_caller') {
    await update;
    return;
  }
  const ended = await update.returning({ id: deploymentResults.id });
  if (ended.length === 0) throw new Error(`No row was ended (${errorMessage})`);
}

/** A device that got no command either came back with an error or was refused: every path that skips one writes its reason. */
function deviceFailures(
  input: BuildAndDispatchSoftwareInstallsInput,
  fanoutDeviceIds: string[],
  dispatchedDeviceIds: string[] = [],
  erroredDeviceIds: ReadonlySet<string> = new Set(),
): Pick<SoftwareInstallFanoutResult, 'deviceFailures'> {
  if (input.onDeviceError !== 'return_to_caller') return {};
  const dispatched = new Set(dispatchedDeviceIds);
  return {
    deviceFailures: [...new Set(fanoutDeviceIds)].filter((deviceId) => !dispatched.has(deviceId))
      .map((deviceId) => ({ deviceId, kind: erroredDeviceIds.has(deviceId) ? 'error' : 'refusal' })),
  };
}

/** Never the standard length for a device that `deliverByForDevice` leaves out: that install could start days after its window. */
function deadlineOf(input: BuildAndDispatchSoftwareInstallsInput, deviceId: string): { deliverBy?: Date } {
  if (!input.deliverByForDevice) return {};
  const deliverBy = input.deliverByForDevice[deviceId];
  if (!deliverBy) throw new Error('No delivery deadline was given for this device');
  return { deliverBy };
}

type PendingInstallDelivery = { deviceId: string; deliver: () => Promise<SoftwareInstallDispatchTransport> };

/** Folds a deferred fan-out's per-device pushes into one continuation (#7187). */
function deferredFanoutDelivery(
  pending: PendingInstallDelivery[],
): Pick<SoftwareInstallFanoutResult, 'deliver'> {
  if (pending.length === 0) return {};
  return {
    deliver: async () => {
      const deliveredDeviceIds: string[] = [];
      for (const { deviceId, deliver } of pending) {
        if ((await deliver()) === 'ws') deliveredDeviceIds.push(deviceId);
      }
      return { deliveredDeviceIds };
    },
  };
}

export interface SoftwareInstallFanoutDeviceResult {
  deviceId: string;
  deploymentResultId: string;
  status: 'queued' | 'delivered' | 'failed';
  deviceCommandId: string | null;
  message?: string;
  /** Set on a failed result whose install was refused before anything was sent (see `installRefusalCode`). */
  refusalCode?: string;
}

function fanoutDeviceResult(
  input: BuildAndDispatchSoftwareInstallsInput,
  deviceId: string,
  status: SoftwareInstallFanoutDeviceResult['status'],
  deviceCommandId: string | null,
  message?: string,
  refusalCode?: string,
): SoftwareInstallFanoutDeviceResult | null {
  const deploymentResultId = input.deploymentResultIdsByDevice?.get(deviceId);
  if (!deploymentResultId) return null;
  return {
    deviceId,
    deploymentResultId,
    status,
    deviceCommandId,
    ...(message ? { message } : {}),
    ...(refusalCode ? { refusalCode } : {}),
  };
}

/**
 * Build per-device software_install payloads and dispatch them — the shared
 * fan-out used by the immediate path (createSoftwareDeployment), the
 * scheduler (jobs/softwareDeploymentScheduler), and the retry endpoint
 * (routes/software.ts, which passes scopeToDeviceIds so failure pre-writes
 * never touch completed rows). Covers everything between
 * "deployment + result rows exist" and "commands are on the wire":
 * S3 presign, built-in EDR installer resolution, `{{...}}` installer-variable
 * substitution, detection rules / forceReinstall, the failure pre-writes
 * (EDR error, missing installer, unresolvable variables), and per-device
 * WS-vs-queue delivery via dispatchSoftwareInstallToDevice.
 */
/** Error text a device gets when its OS doesn't match the deployment's method. */
export const NO_INSTALL_METHOD_FOR_OS = 'No install method for this device OS';

/**
 * Error text for a target that no longer resolves at dispatch time (#3603) —
 * the device row was deleted, or moved to another org, between deployment
 * creation and dispatch.
 */
export const DEVICE_NO_LONGER_AVAILABLE =
  'Device no longer exists or is no longer in this organization';

/** Message of a `return_to_caller` call in which no device had another common reason. */
const EVERY_DEVICE_REFUSED = 'Every target device was refused (see each device)';

/** Result statuses that a dispatch-time failure may still overwrite. */
const NON_TERMINAL_RESULT_STATUSES = ['pending', 'running', 'downloading', 'installing'] as const;

/**
 * Terminally fail the result rows of requested targets that the target-devices
 * SELECT did not return (#3603).
 *
 * Both dispatch paths iterate the resolved device ROWS, so a device that
 * disappeared between create and dispatch was simply absent from the loop and
 * its result row stayed 'pending' forever — the deployment showed fewer
 * results than targets and never reached a terminal state.
 *
 * Two ways a target goes missing, and the UPDATE is the right shape for both:
 *   - moved to another org: the device row still exists but fails the
 *     `devices.org_id = orgId` predicate; its result row is still there and is
 *     what this fails;
 *   - deleted outright: the device cascade (CORE_DEVICE_CASCADE_DELETE_TABLES)
 *     already took `deployment_results` with it, so this matches zero rows —
 *     and an INSERT would be impossible anyway, `deployment_results.device_id`
 *     being a NOT NULL FK to a row that is gone.
 *
 * Restricted to non-terminal statuses so the retry path can never clobber a
 * previously completed row.
 *
 * Returns the number of requested ids that went missing (NOT the row count) —
 * the caller uses it to decide whether a fan-out that dispatched nothing
 * should report 'failed' rather than a false 'pending'.
 *
 * With `return_to_caller` each one is written by itself, like every device.
 */
async function failMissingTargetDevices(
  input: BuildAndDispatchSoftwareInstallsInput,
  fanoutDeviceIds: string[],
  resolvedDevices: ReadonlyArray<{ id: string }>,
  erroredDeviceIds: Set<string>,
): Promise<number> {
  const { deploymentId } = input;
  const resolved = new Set(resolvedDevices.map((d) => d.id));
  const missing = fanoutDeviceIds.filter((id) => !resolved.has(id));
  if (missing.length === 0) return 0;

  if (input.onDeviceError === 'return_to_caller') {
    for (const deviceId of new Set(missing)) {
      await runForDevice(input, deviceId, erroredDeviceIds, async () => {
        await endDeviceRow(input, deviceId, DEVICE_NO_LONGER_AVAILABLE, inArray(deploymentResults.status, [...NON_TERMINAL_RESULT_STATUSES]));
        return null;
      });
    }
    return missing.length;
  }

  await db
    .update(deploymentResults)
    .set({
      status: 'failed',
      errorMessage: DEVICE_NO_LONGER_AVAILABLE,
      completedAt: new Date(),
    })
    .where(
      and(
        eq(deploymentResults.deploymentId, deploymentId),
        inArray(deploymentResults.deviceId, missing),
        inArray(deploymentResults.status, [...NON_TERMINAL_RESULT_STATUSES]),
      ),
    );
  return missing.length;
}

/**
 * Package-manager fan-out (winget / Homebrew). Deliberately NOT a variant of
 * the URL path: there is no installer binary, so presign, EDR resolution,
 * checksum, the managed-download destination policy and `{{...}}` variable
 * substitution are all inapplicable — the agent asks the OS package manager
 * for `installMethod.packageId`.
 *
 * A deployment references exactly ONE install method, so a device whose
 * osType doesn't match `installMethod.platform` can never be served by it.
 * Those devices get their result row failed in place (same UPDATE shape as
 * the unresolved-variable branch above) rather than being silently dropped;
 * when that's every device, the whole deployment reports 'failed'.
 */
async function dispatchManagerInstalls(
  input: BuildAndDispatchSoftwareInstallsInput,
  installMethod: SoftwareInstallFanoutMethod,
  fanoutDeviceIds: string[],
): Promise<SoftwareInstallFanoutResult> {
  const { deploymentId, orgId, catalogItem, options, createdBy, markDispatched, deviceRetryCounts } = input;
  const versionMode = input.versionMode ?? 'latest';
  const forceReinstall = options?.forceReinstall === true;
  const returnErrors = input.onDeviceError === 'return_to_caller';

  const targetDevices = await db
    .select({
      id: devices.id,
      agentId: devices.agentId,
      osType: devices.osType,
    })
    .from(devices)
    .where(and(eq(devices.orgId, orgId), inArray(devices.id, fanoutDeviceIds)));

  const erroredDeviceIds = new Set<string>();
  const missingDeviceCount = await failMissingTargetDevices(
    input,
    fanoutDeviceIds,
    targetDevices,
    erroredDeviceIds,
  );

  if (markDispatched) {
    await db
      .update(softwareDeployments)
      .set({ dispatchedAt: new Date() })
      .where(eq(softwareDeployments.id, deploymentId));
  }

  const dispatchedDeviceIds: string[] = [];
  const pendingDeliveries: PendingInstallDelivery[] = [];
  const deviceResults: SoftwareInstallFanoutDeviceResult[] = [];
  for (const deviceId of fanoutDeviceIds) {
    if (!erroredDeviceIds.has(deviceId) && !targetDevices.some((device) => device.id === deviceId)) {
      const result = fanoutDeviceResult(input, deviceId, 'failed', null, DEVICE_NO_LONGER_AVAILABLE);
      if (result) deviceResults.push(result);
    }
  }
  let osMismatchCount = 0;
  /** Queues the install of one device, or writes why it gets none and answers null. */
  const startDevice = async (device: (typeof targetDevices)[number]): Promise<SoftwareInstallDispatchOutcome | null> => {
    if (device.osType !== installMethod.platform) {
      await endDeviceRow(input, device.id, `${NO_INSTALL_METHOD_FOR_OS} (${device.osType})`);
      osMismatchCount++;
      const result = fanoutDeviceResult(
        input,
        device.id,
        'failed',
        null,
        `${NO_INSTALL_METHOD_FOR_OS} (${device.osType})`,
      );
      if (result) deviceResults.push(result);
      return null;
    }

    const retryCount = deviceRetryCounts?.[device.id] ?? 0;
    const payload: AgentCommand['payload'] = {
      deploymentId,
      retryCount,
      installMethod: { kind: installMethod.kind, packageId: installMethod.packageId },
      versionMode,
      ...(versionMode === 'exact' && input.requestedVersion
        ? { requestedVersion: input.requestedVersion }
        : {}),
      softwareName: catalogItem.name,
      forceReinstall,
    };
    // #5128: the seam refuses (and this throws) for a device that is
    // decommissioned or trust-denied — checks that did NOT exist on this path
    // before. Isolate per device: an uncaught throw here would abort the whole
    // fan-out and leave every device AFTER it with a `pending` deployment_results
    // row that is never dispatched and never failed, which is precisely the
    // silent-death bug this feature exists to remove.
    let dispatch: SoftwareInstallDispatchOutcome;
    try {
      dispatch = await dispatchSoftwareInstallWithRestorePoint(deploymentId, orgId, device, payload, createdBy, retryCount, {
        deferDelivery: input.deferDelivery,
        ...deadlineOf(input, device.id),
        inCallersTransaction: returnErrors,
      });
    } catch (err) {
      if (returnErrors && !isInstallRefusal(err)) throw err;
      const errorMessage = err instanceof Error ? err.message : 'Failed to dispatch software install';
      console.error(`[software-deploy] dispatch failed for device ${device.id} in deployment ${deploymentId}:`, err);
      await endDeviceRow(input, device.id, errorMessage);
      const failedResult = fanoutDeviceResult(input, device.id, 'failed', null, errorMessage, installRefusalCode(err));
      if (failedResult) deviceResults.push(failedResult);
      return null;
    }
    return dispatch;
  };
  for (const device of targetDevices) {
    // Noted only once the device's savepoint is released: until then it can be undone.
    const dispatch = await runForDevice(input, device.id, erroredDeviceIds, () => startDevice(device));
    if (!dispatch) continue;
    dispatchedDeviceIds.push(device.id);
    if (dispatch.deliver) pendingDeliveries.push({ deviceId: device.id, deliver: dispatch.deliver });
    const result = fanoutDeviceResult(
      input,
      device.id,
      dispatch.transport === 'ws' ? 'delivered' : 'queued',
      dispatch.deviceCommandId,
    );
    if (result) deviceResults.push(result);
  }

  const failures = deviceFailures(input, fanoutDeviceIds, dispatchedDeviceIds, erroredDeviceIds);
  // Nothing queued and no error below: then these are all refusals.
  const allRefused = returnErrors && fanoutDeviceIds.length > 0;
  if (dispatchedDeviceIds.length === 0 && erroredDeviceIds.size === 0 &&
    (osMismatchCount > 0 || missingDeviceCount > 0 || allRefused)) {
    return {
      status: 'failed',
      message:
        osMismatchCount > 0
          ? `${NO_INSTALL_METHOD_FOR_OS} on any target device`
          : missingDeviceCount > 0 ? 'No target device is still available' : EVERY_DEVICE_REFUSED,
      dispatchedDeviceIds: [],
      deviceResults,
      ...failures,
    };
  }
  return { status: 'pending', dispatchedDeviceIds, deviceResults, ...failures, ...deferredFanoutDelivery(pendingDeliveries) };
}

export async function buildAndDispatchSoftwareInstalls(
  input: BuildAndDispatchSoftwareInstallsInput,
): Promise<SoftwareInstallFanoutResult> {
  const { deploymentId, orgId, versionRecord, installMethod, catalogItem, deviceIds, options, createdBy, markDispatched, scopeToDeviceIds, deviceRetryCounts } = input;

  const returnErrors = input.onDeviceError === 'return_to_caller';
  if (returnErrors) {
    assertInTransaction("onDeviceError: 'return_to_caller'");
    if (!input.deferDelivery) throw new Error("onDeviceError: 'return_to_caller' needs deferDelivery: a push cannot be undone");
  }

  // Device ids the dispatch loop targets: intersection with the scope when set.
  const scopeSet = scopeToDeviceIds ? new Set(scopeToDeviceIds) : null;
  const fanoutDeviceIds = scopeSet ? deviceIds.filter((id) => scopeSet.has(id)) : deviceIds;

  // WHERE clause for the deployment-wide failure pre-writes below. Scoped to
  // the retried subset when scopeToDeviceIds is set (retry path); otherwise
  // the whole deployment, byte-for-byte the pre-existing behavior.
  const failurePreWriteScope = scopeToDeviceIds
    ? and(
        eq(deploymentResults.deploymentId, deploymentId),
        inArray(deploymentResults.deviceId, scopeToDeviceIds),
      )
    : eq(deploymentResults.deploymentId, deploymentId);
  /** Ends the call before any device starts: `errorMessage` on the rows, `message` in the answer. */
  const failBeforeDevices = async (errorMessage: string, message: string): Promise<SoftwareInstallFanoutResult> => {
    const erroredDeviceIds = new Set<string>();
    if (returnErrors) {
      for (const deviceId of new Set(fanoutDeviceIds)) {
        await runForDevice(input, deviceId, erroredDeviceIds, async () => {
          await endDeviceRow(input, deviceId, errorMessage);
          return null;
        });
      }
    } else {
      await db
        .update(deploymentResults)
        .set({ status: 'failed', errorMessage, completedAt: new Date() })
        .where(failurePreWriteScope);
    }
    return {
      ...(erroredDeviceIds.size > 0 ? { status: 'pending' as const } : { status: 'failed' as const, message }),
      dispatchedDeviceIds: [],
      deviceResults: fanoutDeviceIds.flatMap((deviceId) => {
        const result = erroredDeviceIds.has(deviceId) ? null : fanoutDeviceResult(input, deviceId, 'failed', null, message);
        return result ? [result] : [];
      }),
      ...deviceFailures(input, fanoutDeviceIds, [], erroredDeviceIds),
    };
  };

  // Package-manager deploys take a completely different (and much shorter)
  // path: no installer to presign, no checksum, no destination policy to
  // evaluate and no `{{...}}` templates to resolve.
  if (installMethod) {
    return dispatchManagerInstalls(input, installMethod, fanoutDeviceIds);
  }
  if (!versionRecord) {
    throw new Error(
      `Software deployment ${deploymentId} has neither a version record nor an install method`,
    );
  }

  // Get presigned URL for download
  let downloadUrl: string | null = null;
  let storageFailed = false;
  if (versionRecord.s3Key && isS3Configured()) {
    try {
      downloadUrl = await getPresignedUrl(versionRecord.s3Key, 3600);
    } catch (err) {
      // Don't swallow: a transport/auth fault must be visible even though we
      // still fall back to the stored downloadUrl below (#1808).
      storageFailed = !isS3NotFound(err);
      console[isS3NotFound(err) ? 'warn' : 'error'](
        `[software-deploy] S3 presign failed for ${versionRecord.s3Key}, falling back to stored downloadUrl:`,
        err,
      );
    }
  }
  // #5128: remember whether the URL we are about to ship was MINTED from the
  // S3 key. Only then may the payload carry `s3Key` for the delivery-time
  // refresher — a stored/EDR-resolved URL must never be silently replaced by a
  // presigned one at claim time.
  const presignedFromS3 = downloadUrl;
  downloadUrl = downloadUrl ?? versionRecord.downloadUrl;

  // Built-in EDR packages: resolve per-org keys server-side BEFORE the dispatch
  // gate. On resolution failure, mark every result failed and return — never
  // dispatch and never silently no-op.
  let resolvedInstaller: ResolvedInstaller | null = null;
  const integrationProvider = catalogItem.integrationProvider;
  if (integrationProvider != null) {
    // Any provider without an installer path fails closed: the version row of a
    // built-in package holds a template, never something to hand an agent.
    const resolved: ResolvedInstaller | EdrResolveError = isBuiltinProvider(integrationProvider)
      ? await resolveEdrInstaller({
          provider: integrationProvider,
          orgId,
          downloadUrlTemplate: versionRecord.downloadUrl,
          silentInstallArgsTemplate: versionRecord.silentInstallArgs,
        })
      : { error: `Unsupported integration provider: ${integrationProvider}` };
    if ('error' in resolved) {
      return failBeforeDevices(resolved.error, resolved.error);
    }
    resolvedInstaller = resolved;
  }

  const finalDownloadUrl = resolvedInstaller?.downloadUrl ?? downloadUrl;
  const finalSilentInstallArgs =
    resolvedInstaller?.silentInstallArgs ?? versionRecord.silentInstallArgs;

  // The file may well be there: that is an error of every device, not a refusal.
  if (!finalDownloadUrl && storageFailed && returnErrors) {
    return {
      status: 'pending',
      dispatchedDeviceIds: [],
      deviceResults: [],
      ...deviceFailures(input, fanoutDeviceIds, [], new Set(fanoutDeviceIds)),
    };
  }

  if (!finalDownloadUrl) {
    // No installer binary/URL to dispatch — fail the results instead of leaving
    // them 'pending' forever and reporting a false success to the caller.
    return failBeforeDevices(
      'No installer available for this version — upload an installer (or check storage configuration) before deploying.',
      'No installer available for this version',
    );
  }

  // Get agentIds + variable context for target devices. hostname/siteId/
  // customFields feed deploy-time `{{...}}` variable substitution below.
  const targetDevices = await db
    .select({
      id: devices.id,
      agentId: devices.agentId,
      siteId: devices.siteId,
      hostname: devices.hostname,
      customFields: devices.customFields,
      osType: devices.osType,
      // #6958: install scripts, zip archives and the service_running detection
      // clause are gated on the agent version (softwareInstallAgentSupport.ts).
      agentVersion: devices.agentVersion,
      // Wave 6 Task 5: the agent's outbound-network-policy capability, written
      // from the heartbeat handshake. 0 = pre-Wave-6 agent with no dial-time
      // destination policy.
      outboundNetworkPolicyVersion: devices.outboundNetworkPolicyVersion,
    })
    .from(devices)
    .where(
      and(
        eq(devices.orgId, orgId),
        inArray(devices.id, fanoutDeviceIds),
      ),
    );

  const erroredDeviceIds = new Set<string>();
  const missingDeviceCount = await failMissingTargetDevices(
    input,
    fanoutDeviceIds,
    targetDevices,
    erroredDeviceIds,
  );

  // #6958 pre/post-install scripts: sent only when the version enables them
  // (dormant otherwise), and blank text counts as no script.
  const scriptsEnabled = versionRecord.installScriptsEnabled === true;
  const enabledScript = (s: string | null | undefined): string | null =>
    scriptsEnabled && typeof s === 'string' && s.trim().length > 0 ? s : null;
  const preInstallScript = enabledScript(versionRecord.preInstallScript);
  const postInstallScript = enabledScript(versionRecord.postInstallScript);
  const hasScripts = preInstallScript !== null || postInstallScript !== null;
  // Scripts or a zip archive need an agent that runs install scripts. An older
  // agent ignores unknown payload keys, so it would install WITHOUT the script.
  const needsScriptAgent = versionNeedsInstallScriptSupport({
    fileType: versionRecord.fileType,
    installScriptsEnabled: scriptsEnabled,
    preInstallScript,
    postInstallScript,
  });
  // A script's language is bound to one OS, so a script-enabled version
  // declares exactly one (enforced on create). Defensive: null if it does not.
  // Lowercased to compare with devices.os_type: the chunked-upload UI stores
  // capitalized names ("Windows").
  const scriptOs =
    Array.isArray(versionRecord.supportedOs) &&
    versionRecord.supportedOs.length === 1 &&
    typeof versionRecord.supportedOs[0] === 'string'
      ? versionRecord.supportedOs[0].trim().toLowerCase()
      : null;

  // When a template references variables, load the org name + ALL of the org's
  // site names once here (gated below) rather than per-device inside the loop —
  // avoids an N+1 across the dispatch fan-out. Script text counts as a
  // template: a `{{...}}` there must be substituted (and secret-checked) too.
  const templatesUseVariables =
    (finalDownloadUrl?.includes('{{') ?? false) ||
    (finalSilentInstallArgs?.includes('{{') ?? false) ||
    (preInstallScript?.includes('{{') ?? false) ||
    (postInstallScript?.includes('{{') ?? false);

  let orgName = '';
  const siteNames = new Map<string, string>();
  // Tenant variables (#3409 PR2): flattened KEY -> non-secret VALUE map for
  // the `var.<key>` arm of installerVariables.ts's resolveInstallerVariableKey. Secret
  // variables never enter this map — a deploy template is substituted into a
  // download URL / install args that ride the command payload in the clear.
  //
  // #3409 PR4c-2: a template that references a secret is an EXPLICIT failure,
  // not a silent omission. Before PR4c-2 the secret was merely left out of
  // the map so the token fell through to the generic `unresolved` branch,
  // which read as "unknown variable" and sent the author looking for a typo.
  // `secretTemplateKeys` holds the secret KEYS the templates reference (keys
  // only — never values); when non-empty every device fails through the same
  // per-device channel the `unresolved` branch uses, with a message that
  // names the rule instead. The script path's declared-delivery arm
  // (`source: 'tenantSecret'`) has no deploy-template equivalent by design.
  const tenantVars: Record<string, string> = {};
  const secretTemplateKeys: string[] = [];
  if (templatesUseVariables) {
    const [org] = await db
      .select({ name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    orgName = org?.name ?? '';
    const siteRows = await db
      .select({ id: sites.id, name: sites.name })
      .from(sites)
      .where(eq(sites.orgId, orgId));
    for (const s of siteRows) siteNames.set(s.id, s.name);

    const referencedTemplateKeys = new Set([
      ...findVariableTokens(finalDownloadUrl ?? ''),
      ...findVariableTokens(finalSilentInstallArgs ?? ''),
      ...findVariableTokens(preInstallScript ?? ''),
      ...findVariableTokens(postInstallScript ?? ''),
    ]);
    const variableScope = await loadTenantVariableScope([orgId]);
    for (const [key, variable] of resolveForOrg(variableScope, orgId)) {
      if (variable.isSecret) {
        if (referencedTemplateKeys.has(key)) secretTemplateKeys.push(key);
      } else {
        tenantVars[key] = variable.value;
      }
    }
    secretTemplateKeys.sort();
  }

  // Detection rules (#2022) and the force-reinstall toggle ride along with the
  // install command so the agent can skip-if-already-present and verify the
  // real end state. forceReinstall is a per-deployment option (default off);
  // when set the agent installs even if the package is already detected.
  // The rules are narrowed per device below (#6958: an agent that predates
  // service_running would treat the whole rule set as unsupported).
  const forceReinstall = options?.forceReinstall === true;
  // #7038: vendor-documented success exit codes. Only sent when declared, so a
  // version without any produces the same payload an older agent always saw.
  const successExitCodes =
    Array.isArray(versionRecord.successExitCodes) && versionRecord.successExitCodes.length > 0
      ? versionRecord.successExitCodes
      : undefined;

  // Managed software destination policy (Wave 6 Task 5). The mode is read
  // ONCE per dispatch batch so every device in one deployment is decided
  // under the same rules, and the effective org ∪ site allowlist is fetched
  // once per distinct site rather than once per device. Applied uniformly
  // here in the shared fan-out so the create, scheduler, AND retry paths all
  // get the same gate — previously this only lived in one of the callers.
  const policyMode = getManagedSoftwarePolicyMode();
  const policyBySite = new Map<string, Promise<{ approvedPrivateOrigins: string[] }>>();
  const effectivePolicyFor = (siteId: string | null | undefined) => {
    const key = siteId ?? '';
    let pending = policyBySite.get(key);
    if (!pending) {
      pending = getEffectiveSoftwareDownloadPolicy(orgId, siteId ?? undefined).then((policy) => ({
        approvedPrivateOrigins: [...policy.approvedPrivateOrigins],
      }), (err: unknown) => {
        // A failed read is not the answer for the next device of this site.
        policyBySite.delete(key);
        throw err;
      });
      policyBySite.set(key, pending);
    }
    return pending;
  };

  // Claim marker (#1.2): the immediate dispatch path is now running for this
  // deployment. Scheduled/maintenance-window rows get theirs set by the
  // scheduler's conditional-claim update instead (markDispatched=false).
  if (markDispatched) {
    await db
      .update(softwareDeployments)
      .set({ dispatchedAt: new Date() })
      .where(eq(softwareDeployments.id, deploymentId));
  }

  const dispatchedDeviceIds: string[] = [];
  const pendingDeliveries: PendingInstallDelivery[] = [];
  const deviceResults: SoftwareInstallFanoutDeviceResult[] = [];
  for (const deviceId of fanoutDeviceIds) {
    if (!erroredDeviceIds.has(deviceId) && !targetDevices.some((device) => device.id === deviceId)) {
      const result = fanoutDeviceResult(input, deviceId, 'failed', null, DEVICE_NO_LONGER_AVAILABLE);
      if (result) deviceResults.push(result);
    }
  }
  let variableFailureCount = 0;
  // Distinct per-device variable-failure messages (token names only, never
  // values). When there is exactly one, the batch message repeats it (#10307).
  const variableFailureReasons = new Set<string>();
  // Devices whose dispatch threw: they keep the batch message from naming a
  // variable reason as if it were every device's (#10307).
  let dispatchFailureCount = 0;
  const countVariableFailure = (reason: string) => {
    variableFailureCount++;
    variableFailureReasons.add(reason);
  };
  // #6958 gates, counted apart so the batch message names the real cause.
  let agentVersionFailureCount = 0;
  let scriptOsFailureCount = 0;
  let policyDenialCount = 0;
  // Bounded reasons only (see managedSoftwareDispatchPolicy) — safe to
  // interpolate into the aggregate message, unlike a URL or host.
  const policyDenialReasons = new Set<ManagedSoftwareDispatchDenialReason>();
  // One per-device failure write + result, shared by the #6958 gates below.
  // Isolated per device: a failed write here must not abort the fan-out and
  // strand every later device's row as `pending` (the silent-death shape the
  // dispatch try/catch below guards against). Nothing was enqueued for this
  // device either way.
  const failDevice = async (deviceId: string, errorMessage: string) => {
    try {
      await withDbTransactionIfHeld(() => endDeviceRow(input, deviceId, errorMessage));
    } catch (err) {
      // The caller must not take a row that was not written for one that has ended.
      if (returnErrors) throw err;
      console.error(
        `[software-deploy] could not record a gate failure for device ${deviceId} in deployment ${deploymentId}:`,
        err,
      );
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
    const result = fanoutDeviceResult(input, deviceId, 'failed', null, errorMessage);
    if (result) deviceResults.push(result);
  };
  /** Queues the install of one device, or writes why it gets none and answers null. */
  const startDevice = async (device: (typeof targetDevices)[number]): Promise<SoftwareInstallDispatchOutcome | null> => {
    // #6958 agent gate at ENQUEUE: a version with enabled scripts, or a zip,
    // fails an agent too old to run them, and NO command is created. (The
    // same check repeats at claim, commandDelivery.ts, because the reported
    // version is not sticky across a downgrade.)
    if (needsScriptAgent && !agentSupportsInstallScripts(device.agentVersion)) {
      await failDevice(device.id, agentUpdateRequiredInstallMessage());
      agentVersionFailureCount++;
      return null;
    }
    // A script runs in the language of the version's one OS; a device on any
    // other OS would get the wrong interpreter, so it is failed, not sent.
    if (hasScripts && (scriptOs === null || device.osType !== scriptOs)) {
      await failDevice(
        device.id,
        scriptOs === null
          ? 'Install scripts require a version with exactly one supported OS'
          : `Install scripts on this version target ${scriptOs}; this device runs ${device.osType ?? 'an unknown OS'}`,
      );
      scriptOsFailureCount++;
      return null;
    }

    // Resolve `{{...}}` variables against this device's org/site/device context.
    // Skipped entirely unless `templatesUseVariables` (computed once above); the
    // resolver also fast-paths internally. An unresolvable token fails THIS
    // device rather than shipping a literal `{{...}}` to the agent.
    let deviceDownloadUrl = finalDownloadUrl;
    let deviceSilentInstallArgs = finalSilentInstallArgs;
    if (templatesUseVariables) {
      // Secret-referencing templates fail every device identically (the
      // check is template-level, not device-level) through the same
      // deployment_results write + counter as an unresolvable token, so the
      // batch-level outcome below is unchanged. Keys only in the message.
      if (secretTemplateKeys.length > 0) {
        const secretMessage =
          'Software deployment templates cannot use secret variable(s) ' +
          secretTemplateKeys.map(variableToken).join(', ');
        await endDeviceRow(input, device.id, secretMessage);
        countVariableFailure(secretMessage);
        const result = fanoutDeviceResult(input, device.id, 'failed', null, secretMessage);
        if (result) deviceResults.push(result);
        return null;
      }
      const ctx: InstallerVariableContext = {
        org: { id: orgId, name: orgName },
        site: { id: device.siteId, name: siteNames.get(device.siteId) ?? '' },
        device: {
          hostname: device.hostname,
          customFields: (device.customFields as Record<string, unknown> | null) ?? {},
        },
        vars: tenantVars,
      };
      const resolved = resolveInstallerVariables(finalDownloadUrl, finalSilentInstallArgs, ctx);
      if (resolved.unresolved.length > 0) {
        const unresolvedMessage = `Could not resolve installer variable(s): ${resolved.unresolved.join(', ')}`;
        await endDeviceRow(input, device.id, unresolvedMessage);
        countVariableFailure(unresolvedMessage);
        const result = fanoutDeviceResult(input, device.id, 'failed', null, unresolvedMessage);
        if (result) deviceResults.push(result);
        return null;
      }
      // Substituting a non-null template yields a non-null string; the ?? keeps
      // the type as string (finalDownloadUrl is non-null past the guard above).
      deviceDownloadUrl = resolved.downloadUrl ?? finalDownloadUrl;
      deviceSilentInstallArgs = resolved.silentInstallArgs;
    }

    // #6958 pre/post-install scripts. Built for EVERY device whenever a script
    // is enabled — not only inside the `templatesUseVariables` branch above —
    // so a token-free script is still sent. Values ride in `parameters` (the
    // agent turns them into BREEZE_PARAM_* env references); an unresolved
    // token fails this device with the same message as an installer template.
    let preScriptPayload: InstallScriptPayload | null = null;
    let postScriptPayload: InstallScriptPayload | null = null;
    if (hasScripts) {
      const scriptCtx: InstallerVariableContext = {
        org: { id: orgId, name: orgName },
        site: { id: device.siteId, name: siteNames.get(device.siteId) ?? '' },
        device: {
          hostname: device.hostname,
          customFields: (device.customFields as Record<string, unknown> | null) ?? {},
        },
        vars: tenantVars,
      };
      const pre = preInstallScript === null ? null : buildInstallScriptPayload(preInstallScript, device.osType ?? '', scriptCtx);
      const post = postInstallScript === null ? null : buildInstallScriptPayload(postInstallScript, device.osType ?? '', scriptCtx);
      if ((pre && !pre.ok && pre.unsupportedOs) || (post && !post.ok && post.unsupportedOs)) {
        // Unreachable past the OS check above; kept so a future OS value can
        // never fall through to a script with no interpreter.
        await failDevice(device.id, `Install scripts cannot run on ${device.osType ?? 'an unknown OS'}`);
        scriptOsFailureCount++;
        return null;
      }
      const unresolved = [
        ...(pre && !pre.ok ? pre.unresolved : []),
        ...(post && !post.ok ? post.unresolved : []),
      ];
      if (unresolved.length > 0) {
        const unresolvedMessage = `Could not resolve installer variable(s): ${[...new Set(unresolved)].join(', ')}`;
        await failDevice(device.id, unresolvedMessage);
        countVariableFailure(unresolvedMessage);
        return null;
      }
      preScriptPayload = pre && pre.ok ? pre.payload : null;
      postScriptPayload = post && post.ok ? post.payload : null;
    }

    // Destination gate — BEFORE dispatchSoftwareInstallToDevice. A denied
    // device gets a failed result carrying the bounded reason and NO
    // enqueued command; the agent's dial-time policy remains the
    // authoritative defense for the devices that do receive one.
    const { approvedPrivateOrigins } = await effectivePolicyFor(device.siteId);
    const decision = evaluateManagedSoftwareDispatch({
      downloadUrl: deviceDownloadUrl,
      approvedPrivateOrigins,
      outboundNetworkPolicyVersion: device.outboundNetworkPolicyVersion,
      mode: policyMode,
    });
    if (!decision.allowed) {
      await endDeviceRow(input, device.id, decision.reason);
      policyDenialCount++;
      policyDenialReasons.add(decision.reason);
      const result = fanoutDeviceResult(input, device.id, 'failed', null, decision.reason);
      if (result) deviceResults.push(result);
      return null;
    }

    // Attempt number for THIS dispatch — 0 unless the caller (the retry
    // endpoint) already bumped retryCount for this device and passed it
    // through. Threaded into both the payload (queued-transport result
    // reconciliation keys on it) and the WS command id.
    const retryCount = deviceRetryCounts?.[device.id] ?? 0;


    // deploymentId MUST be in the payload: the WS transport tracks it via
    // the sw-install-<deployment>-<device>-<attempt> command id, but the
    // queued fallback's device_commands row only has the payload to key
    // result reconciliation on (deploymentId AND retryCount).
    // file_type is a plain nullable varchar with no CHECK constraint, so the
    // column can hold anything a future route, import or manual UPDATE puts
    // there. Narrow on read: an unrecognized value would otherwise be
    // dispatched verbatim and only rejected by the agent AFTER the download,
    // as `unsupported fileType`. 'exe' remains the historical fallback for a
    // NULL — see deriveSoftwareFileTypeFromUrl on why we never guess better.
    //
    // Deliberately NOT inferred from deviceDownloadUrl here. Doing so would fix
    // dispatch for legacy URL-only rows created before #3571 stamped file_type,
    // but it reverses an explicit decision in that PR, so it is left as a
    // separate call rather than smuggled in by a rebase.
    const effectiveFileType = resolvedInstaller?.fileType
      ?? (isSoftwareFileType(versionRecord.fileType) ? versionRecord.fileType : 'exe');
    const detectionRules = stripUnsupportedDetectionClauses(versionRecord.detectionRules, device.agentVersion);
    const payload: AgentCommand['payload'] = {
      deploymentId,
      retryCount,
      downloadUrl: deviceDownloadUrl,
      // #5128 (OD-8): a presigned URL is valid for an hour, but a queued
      // install may be claimed days later. Ship the STABLE reference too, and
      // `deliveryRefreshers['software_install']` re-mints the URL at delivery.
      // Only when the URL we resolved for THIS device is exactly the presigned
      // one — an EDR-resolved or stored URL must not be overwritten.
      ...(versionRecord.s3Key && presignedFromS3 && deviceDownloadUrl === presignedFromS3
        ? { s3Key: versionRecord.s3Key }
        : {}),
      downloadPolicy: {
        version: 1,
        approvedPrivateOrigins,
      },
      // Absent on the resolver = keep the version's; null = the vendor publishes none.
      checksum: resolvedInstaller?.checksum !== undefined ? resolvedInstaller.checksum : versionRecord.checksum,
      // fileName and fileType are a COUPLED pair, not two independent fields:
      // the agent's validateInstallFileName rejects the command outright when
      // the filename's extension doesn't equal '.' + fileType. Building the
      // fallback name from the same resolved type is what keeps them in step.
      fileName:
        resolvedInstaller?.fileName ?? versionRecord.originalFileName ?? `package.${effectiveFileType}`,
      fileType: effectiveFileType,
      silentInstallArgs: deviceSilentInstallArgs,
      softwareName: catalogItem.name,
      version: versionRecord.version,
      ...(detectionRules ? { detectionRules } : {}),
      ...(successExitCodes ? { successExitCodes } : {}),
      forceReinstall,
      // Marks a framework provider's install so its result is scrubbed of the link
      // and file name when stored. Absent on every other payload (byte-identical).
      ...(integrationProvider != null && isEdrInstallerProviderKey(integrationProvider) ? { integrationProvider } : {}),
      // #6958: present only for a script-enabled version, so every other
      // payload is byte-identical to before.
      ...(preScriptPayload ? { preInstallScript: preScriptPayload } : {}),
      ...(postScriptPayload ? { postInstallScript: postScriptPayload } : {}),
    };
    // #5128: the seam refuses (and this throws) for a device that is
    // decommissioned or trust-denied — checks that did NOT exist on this path
    // before. Isolate per device: an uncaught throw here would abort the whole
    // fan-out and leave every device AFTER it with a `pending` deployment_results
    // row that is never dispatched and never failed, which is precisely the
    // silent-death bug this feature exists to remove.
    let dispatch: SoftwareInstallDispatchOutcome;
    try {
      dispatch = await dispatchSoftwareInstallWithRestorePoint(deploymentId, orgId, device, payload, createdBy, retryCount, {
        deferDelivery: input.deferDelivery,
        ...deadlineOf(input, device.id),
        inCallersTransaction: returnErrors,
      });
    } catch (err) {
      if (returnErrors && !isInstallRefusal(err)) throw err;
      const errorMessage = err instanceof Error ? err.message : 'Failed to dispatch software install';
      console.error(`[software-deploy] dispatch failed for device ${device.id} in deployment ${deploymentId}:`, err);
      await endDeviceRow(input, device.id, errorMessage);
      const failedResult = fanoutDeviceResult(input, device.id, 'failed', null, errorMessage, installRefusalCode(err));
      if (failedResult) deviceResults.push(failedResult);
      dispatchFailureCount++;
      return null;
    }
    return dispatch;
  };
  for (const device of targetDevices) {
    // Noted only once the device's savepoint is released: until then it can be undone.
    const dispatch = await runForDevice(input, device.id, erroredDeviceIds, () => startDevice(device));
    if (!dispatch) continue;
    dispatchedDeviceIds.push(device.id);
    if (dispatch.deliver) pendingDeliveries.push({ deviceId: device.id, deliver: dispatch.deliver });
    const result = fanoutDeviceResult(
      input,
      device.id,
      dispatch.transport === 'ws' ? 'delivered' : 'queued',
      dispatch.deviceCommandId,
    );
    if (result) deviceResults.push(result);
  }

  // If NOTHING dispatched because every target failed variable resolution or
  // was denied by the destination policy, report failure — mirrors the
  // EDR/no-installer paths rather than reporting a false 'pending' success to
  // the caller.
  const failures = deviceFailures(input, fanoutDeviceIds, dispatchedDeviceIds, erroredDeviceIds);
  // Nothing queued and no error below: then these are all refusals.
  const allRefused = returnErrors && fanoutDeviceIds.length > 0;
  if (
    dispatchedDeviceIds.length === 0 && erroredDeviceIds.size === 0 &&
    (variableFailureCount > 0 || agentVersionFailureCount > 0 || scriptOsFailureCount > 0 ||
      policyDenialCount > 0 || missingDeviceCount > 0 || allRefused)
  ) {
    return {
      status: 'failed',
      message:
        variableFailureCount > 0
          ? 'All target devices failed installer variable resolution' +
            (variableFailureReasons.size === 1 &&
            agentVersionFailureCount + scriptOsFailureCount + policyDenialCount + missingDeviceCount +
              dispatchFailureCount === 0
              ? `: ${[...variableFailureReasons][0]}`
              : '')
          : agentVersionFailureCount > 0 && scriptOsFailureCount === 0
            ? `No target device runs a new enough agent: ${agentUpdateRequiredInstallMessage()}`
          : scriptOsFailureCount > 0 && agentVersionFailureCount === 0
            ? `No target device runs this version's supported OS (${scriptOs ?? 'none declared'})`
          : agentVersionFailureCount > 0
            ? `No target device can run this version's install scripts (agent too old or wrong OS; see each device)`
          : policyDenialCount > 0
            ? 'All target devices denied by the managed software network policy: ' +
              [...policyDenialReasons].sort().join(', ')
            : missingDeviceCount > 0 ? 'No target device is still available' : EVERY_DEVICE_REFUSED,
      dispatchedDeviceIds: [],
      deviceResults,
      ...failures,
    };
  }
  return { status: 'pending', dispatchedDeviceIds, deviceResults, ...failures, ...deferredFanoutDelivery(pendingDeliveries) };
}

/**
 * The create of every schedule but `policy_window`, which its type and the check
 * below keep out: a caller has to choose {@link createPolicyWindowSoftwareDeployment}.
 */
export async function createSoftwareDeployment(
  input: CreateSoftwareDeploymentInput,
): Promise<CreateSoftwareDeploymentResult> {
  if (isPolicyWindowScheduleType(input.scheduleType)) {
    throw new Error("createSoftwareDeployment does not take the schedule type 'policy_window'");
  }
  return insertSoftwareDeployment(input);
}

export type CreatePolicyWindowSoftwareDeploymentInput = Omit<
  CreateSoftwareDeploymentInput,
  'scheduleType' | 'deploymentType' | 'scheduledAt' | 'maintenanceWindowId' | 'softwarePolicyId' | 'deferDelivery'
>;

/**
 * An install in which each device waits for the maintenance window of its own
 * Configuration Policy. Writes the deployment and one waiting row per device, and
 * queues and pushes nothing: the scheduler starts the devices
 * (jobs/policyWindowStarts.ts). The caller asks
 * `serverFeatureReady('policy_window')` first and runs this in one transaction.
 */
export function createPolicyWindowSoftwareDeployment(
  input: CreatePolicyWindowSoftwareDeploymentInput,
): Promise<CreateSoftwareDeploymentResult> {
  return insertSoftwareDeployment({ ...input, deploymentType: 'install', scheduleType: POLICY_WINDOW_SCHEDULE_TYPE });
}

/** What makes a row wait: a first check now, and the end of the wait. Without parameters, so that the limit of one statement stays as far away as before. */
const waitingRowValues = () => ({
  windowNextCheckAt: sql`statement_timestamp()`,
  // Hours, because a day of an interval is not always 24 of them.
  windowWaitUntil: sql`statement_timestamp() + interval '${sql.raw(String(POLICY_WINDOW_WAIT_DAYS * 24))} hours'`,
});

async function insertSoftwareDeployment(
  input: Omit<CreateSoftwareDeploymentInput, 'scheduleType'> & {
    scheduleType: CreateSoftwareDeploymentInput['scheduleType'] | typeof POLICY_WINDOW_SCHEDULE_TYPE;
  },
): Promise<CreateSoftwareDeploymentResult> {
  const {
    orgId,
    softwareVersionId,
    installMethodId,
    versionMode,
    requestedVersion,
    deploymentType,
    deviceIds,
    scheduleType,
    createdBy,
    name,
    scheduledAt,
    options,
    maintenanceWindowId,
    targetType,
    targetIds,
    softwarePolicyId,
    requestId,
  } = input;

  // Mirrors the DB CHECK (software_deployments_one_target_chk): a deployment
  // targets an uploaded/URL version OR a package-manager method, never both
  // and never neither.
  if ((softwareVersionId == null) === (installMethodId == null)) {
    throw new Error(
      'createSoftwareDeployment requires exactly one of softwareVersionId / installMethodId',
    );
  }

  // Look up the deployment target — a version row or an install-method row.
  let versionRecord: typeof softwareVersions.$inferSelect | null = null;
  let installMethod: SoftwareInstallFanoutMethod | null = null;
  let catalogId: string;
  if (installMethodId) {
    const [method] = await db
      .select()
      .from(softwareInstallMethods)
      .where(eq(softwareInstallMethods.id, installMethodId));
    if (!method) {
      throw new Error(`Install method not found: ${installMethodId}`);
    }
    installMethod = method;
    catalogId = method.catalogId;
  } else {
    const [record] = await db
      .select()
      .from(softwareVersions)
      .where(eq(softwareVersions.id, softwareVersionId!));
    if (!record) {
      throw new Error(`Software version not found: ${softwareVersionId}`);
    }
    versionRecord = record;
    catalogId = record.catalogId;
  }

  // Look up catalog item
  const [catalogItem] = await db
    .select({
      id: softwareCatalog.id,
      orgId: softwareCatalog.orgId,
      name: softwareCatalog.name,
      integrationProvider: softwareCatalog.integrationProvider,
    })
    .from(softwareCatalog)
    // Archived packages (#4980) take no new deployments.
    .where(and(eq(softwareCatalog.id, catalogId), isNull(softwareCatalog.deletedAt)));

  if (!catalogItem) {
    throw new Error(
      `Catalog item not found for ${installMethodId ? `install method ${installMethodId}` : `version ${softwareVersionId}`}`,
    );
  }

  const dependencyFingerprint = installMethod
    ? fingerprintSoftwareInstallMethodDependency(installMethod, catalogItem)
    : fingerprintSoftwareVersionDependency(versionRecord!, catalogItem);

  // Manager deploys persist their version intent in `options` so the
  // scheduler and the retry endpoint can rebuild the same payload later
  // without new columns.
  const storedOptions = installMethodId
    ? {
        ...(options ?? {}),
        versionMode: versionMode ?? 'latest',
        ...(requestedVersion ? { requestedVersion } : {}),
      }
    : options ?? null;

  // Insert deployment
  const [deployment] = await db
    .insert(softwareDeployments)
    .values({
      orgId,
      name: name ?? 'Software Deployment',
      softwareVersionId: softwareVersionId ?? null,
      installMethodId: installMethodId ?? null,
      deploymentType,
      targetType: targetType ?? 'devices',
      targetIds: targetIds !== undefined ? targetIds : deviceIds,
      scheduleType,
      scheduledAt: scheduledAt ?? null,
      maintenanceWindowId: maintenanceWindowId ?? null,
      createdBy,
      options: storedOptions,
      dependencyFingerprint,
      softwarePolicyId: softwarePolicyId ?? null,
      requestId: requestId ?? null,
    })
    .returning();

  if (!deployment) {
    throw new Error('Failed to create deployment record');
  }

  // Insert per-device results
  const insertedDeviceResults = deviceIds.length > 0
    ? await db.insert(deploymentResults).values(
      deviceIds.map((deviceId) => ({
        deploymentId: deployment.id,
        deviceId,
        status: 'pending' as const,
        ...(isPolicyWindowScheduleType(scheduleType) ? waitingRowValues() : {}),
      })),
    ).returning({ id: deploymentResults.id, deviceId: deploymentResults.deviceId })
    : [];
  const deploymentResultIdsByDevice = new Map(
    insertedDeviceResults.map((result) => [result.deviceId, result.id]),
  );

  // For immediate installs, dispatch software_install commands to online agents
  // via the shared fan-out (presign, EDR resolution, variable substitution,
  // detection rules, failure pre-writes, WS-vs-queue delivery).
  if (scheduleType === 'immediate' && deploymentType === 'install' && deviceIds.length > 0) {
    // Wave 6 Task 5's managed-software destination-policy gate (presign, EDR
    // resolution, {{...}} variables, the policy gate itself, WS-vs-queue
    // dispatch) now lives once inside buildAndDispatchSoftwareInstalls so
    // create/scheduler/retry apply it identically instead of each caller
    // carrying its own copy — see that function for the full gate.
    const fanout = await buildAndDispatchSoftwareInstalls({
      deploymentId: deployment.id,
      orgId,
      versionRecord,
      installMethod,
      versionMode,
      requestedVersion,
      catalogItem,
      deviceIds,
      options: options ?? null,
      createdBy,
      markDispatched: true,
      deploymentResultIdsByDevice,
      ...(input.deferDelivery ? { deferDelivery: true } : {}),
    });
    return { deploymentId: deployment.id, deployment, ...fanout };
  }

  return {
    deploymentId: deployment.id,
    deployment,
    status: 'pending',
    dispatchedDeviceIds: [],
    deviceResults: [],
  };
}
