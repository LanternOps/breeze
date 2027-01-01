import type { RemediationTrigger } from '@breeze/shared';
import { randomUUID } from 'node:crypto';

import type { ScriptAdmissionResult, ScriptTargetAdmission } from '@breeze/shared';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';

import { db, withSystemDbAccessContext } from '../db';
import {
  devices,
  scriptExecutionBatches,
  scriptExecutions,
  scripts,
} from '../db/schema';
import { runWithConcurrency } from './aiToolsExportWriter';
import { checkDeviceMaintenanceWindows } from './maintenanceWindowBatch';
import { canAccessSite, type UserPermissions } from './permissions';
import { dispatchScriptToDevice, type DispatchScriptResult } from './scriptDispatch';
import { deliverDeferredDispatch } from './scriptDeferredDelivery';
import { prepareScriptDispatches } from './scriptDispatchPreparation';
import { TrustDeniedError } from './partnerTrust.commands';
import type { TrustDenyCode } from './partnerTrust';
import { choosesAnotherRunAs, mayChooseRunAs, RUN_AS_CHOICE_CODE, RUN_AS_CHOICE_MESSAGE } from './scriptRunAsAuthority';
import { captureException } from './sentry';
import { loadTenantVariableScope, type TenantVariableScope } from './tenantVariableResolution';
import { scriptNeedsVariableScope, type SourcedParameterNameContext } from './sourcedParameters';
import { loadBuiltinNameContext } from './sourcedParameterNames';
import {
  findDevicesOutsideRequesterScriptAuthority,
  REQUESTER_NO_SCRIPT_AUTHORITY_CODE,
  REQUESTER_NO_SCRIPT_AUTHORITY_MESSAGE,
  REQUESTER_NO_SCRIPT_AUTHORITY_REASON,
} from './scriptRequesterAuthority';

/** Each one takes a pooled connection (30 by default), so one run leaves most of the pool free. */
const DELIVERY_CONCURRENCY = 4;

export type ScriptExecutionAuth = {
  user: { id: string };
  orgId: string | null;
  canAccessOrg: (orgId: string) => boolean;
};

type ExecuteScriptOnDevicesInput = {
  trigger?: RemediationTrigger;
  scriptId: string;
  deviceIds: string[];
  parameters?: Record<string, unknown>;
  triggerType?: 'manual' | 'scheduled' | 'alert' | 'policy';
  runAs?: 'system' | 'user';
  targetSessionId?: number;
  auth: ScriptExecutionAuth;
  /** Also decides whether `runAs` may differ from the saved one; without it, it may not. */
  permissions?: UserPermissions;
  /**
   * #7103 — commit the rows before any command is sent.
   *
   * Pass this from a route registered in selfManagedDbContextRoutes.ts (so no
   * request transaction is held), with a runner that opens a short context and
   * COMMITS when it returns — `(fn) => withAuthDbAccessContext(auth, fn)`.
   * The service then reads and creates every row through the runner, and only
   * after the runner has returned claims and sends each device's command.
   *
   * Without it, everything runs in the caller's ambient context and each
   * device's command is sent the moment its rows are inserted — before the
   * caller commits. A fast agent can answer a row the result path cannot see
   * yet. Every route caller passes it (POST /scripts/:id/execute, the mobile
   * run_script quick action and remediation execute — #7109); a new caller
   * must too, or it reopens that race.
   */
  runInDbContext?: <T>(fn: () => Promise<T>) => Promise<T>;
  /**
   * A last check on exactly what will run, called once after the script row
   * is read and the tenant variables are loaded, and before any row is
   * written or command sent. It receives the very script row and variable
   * scope that dispatch then uses, so nothing is read again after it. A
   * returned string refuses the run (`refused_before_dispatch`). Not called
   * when no target is admitted. The remediation approval binding uses it to
   * compare what runs with what was approved.
   */
  beforeDispatch?: (observed: ScriptDispatchObservation) => Promise<string | null> | string | null;
};

/**
 * What `beforeDispatch` is shown: the script row, variable scope, admitted
 * device rows and the org/site names for `builtin` parameters, each the very
 * object dispatch then uses.
 */
export type ScriptDispatchObservation = {
  script: typeof scripts.$inferSelect;
  variableScope: TenantVariableScope;
  devices: Array<typeof devices.$inferSelect>;
  /** Per admitted device id; `{}` when the script binds no org or site name. */
  builtinNames: ReadonlyMap<string, SourcedParameterNameContext>;
};

type ExecuteScriptOnDevicesFailure =
  | { ok: false; status: 404; error: string }
  | { ok: false; status: 409; code: 'refused_before_dispatch'; error: string }
  // #13624 — every requested device is one the requester has no authority
  // over that the delivery-time check would accept. Nothing was written.
  | { ok: false; status: 403; code: typeof REQUESTER_NO_SCRIPT_AUTHORITY_CODE; error: string }
  // The caller asked for another identity than the saved one and may not
  // edit scripts (scriptRunAsAuthority.ts). Nothing was written.
  | { ok: false; status: 403; code: typeof RUN_AS_CHOICE_CODE; error: string }
  // #13482 — the partner trust gate denied a device's command. The denial
  // rolled back the dispatch transaction: no execution, batch or command row
  // of the run remains.
  | { ok: false; status: 403; code: TrustDenyCode; error: string };

type ExecuteScriptOnDevicesSuccess = {
  ok: true;
  admission: ScriptAdmissionResult;
  script: typeof scripts.$inferSelect;
  auditOrgId: string | null;
  /**
   * Each requested device's organization as read at admission, for devices
   * that were found in an organization the caller can access. A device's
   * execution, command and batch are created in this organization; a caller
   * that records the run per organization keys on it, not on an organization
   * read earlier.
   */
  deviceOrgIds: Record<string, string>;
  triggerType: 'manual' | 'scheduled' | 'alert' | 'policy';
  runAs: string;
  ignoredParameters: string[];
};

export type ExecuteScriptOnDevicesResult = ExecuteScriptOnDevicesSuccess | ExecuteScriptOnDevicesFailure;

/**
 * Dispatch failure codes whose `script_executions` row and `devicesFailed`
 * batch increment were ALREADY written before `dispatchScriptToDevice`
 * returned — so this fan-out must record the refusal in admission but must
 * NOT write its own duplicate row or double-spend the batch slot.
 *
 * Exactly one code qualifies: the claim-time secret gate's refusal (#3409
 * PR4c-2). `failClaimedSecretCommandsForUnsupportedAgent` drives the command
 * AND its linked execution row to 'failed' and bumps the batch itself before
 * dispatch turns that into an 'agent_upgrade_required_recorded' refusal.
 *
 * Membership must be argued per code, not inferred from the message. The
 * three neighbours that look similar and are NOT members:
 *
 * - 'agent_upgrade_required' — the ENQUEUE preflight, which refuses before
 *   any row exists. It is the ORDINARY outcome for any pre-PR4b agent, and
 *   it originally shared a code with the claim-time gate: on 10 devices with
 *   3 old agents the batch showed 7 accounted rows and
 *   `devicesCompleted + devicesFailed >= devicesTargeted` never held, so the
 *   batch could never finalize. That is why the claim-time path carries a
 *   code of its own.
 * - 'secret_gate_unavailable' — the claim gate FAULTED rather than returning
 *   a verdict, so it wrote nothing.
 * - 'secrets_unsupported_run_as' / 'secret_delivery_unavailable' — enqueue
 *   refusals, likewise nothing written.
 *
 * A named set rather than an inline `===` so a future code is added here
 * deliberately, with that ownership question answered.
 */
const DISPATCH_CODES_ALREADY_RECORDED: ReadonlySet<string> = new Set([
  'agent_upgrade_required_recorded',
  // The push's claim-time eligibility cancelled the command and its execution
  // row (and advanced the batch counters) in one transaction.
  'delivery_cancelled_recorded',
]);

function ensureOrgAccess(orgId: string, auth: Pick<ScriptExecutionAuth, 'canAccessOrg'>) {
  return auth.canAccessOrg(orgId);
}

async function getScriptWithOrgCheck(scriptId: string, auth: Pick<ScriptExecutionAuth, 'canAccessOrg'>) {
  const [script] = await db
    .select()
    .from(scripts)
    .where(and(eq(scripts.id, scriptId), isNull(scripts.deletedAt)))
    .limit(1);

  if (!script) return null;
  if (script.isSystem) return script;
  if (script.orgId && !ensureOrgAccess(script.orgId, auth)) return null;
  return script;
}

function canAccessDeviceSite(siteId: string | null | undefined, userPerms: UserPermissions | undefined): boolean {
  if (!userPerms?.allowedSiteIds) return true;
  return typeof siteId === 'string' && canAccessSite(userPerms, siteId);
}

function resolveScriptAuditOrgId(
  auth: { orgId: string | null },
  scriptOrgId?: string | null,
  deviceOrgId?: string | null,
): string | null {
  return scriptOrgId ?? deviceOrgId ?? auth.orgId ?? null;
}

type ExecutableDevice = typeof devices.$inferSelect;

type AdmissionPhase =
  | ExecuteScriptOnDevicesFailure
  | {
      ok: true;
      script: typeof scripts.$inferSelect;
      requestedDeviceIds: string[];
      targetById: Map<string, ScriptTargetAdmission>;
      executableDevices: ExecutableDevice[];
      /**
       * Every found device the caller may address (not `denied`), whatever its
       * admission — the set the requester-authority check runs over.
       */
      addressableDevices: ExecutableDevice[];
      deviceOrgIds: Record<string, string>;
    };

async function admitTargets(input: ExecuteScriptOnDevicesInput): Promise<AdmissionPhase> {
  const script = await getScriptWithOrgCheck(input.scriptId, input.auth);
  if (!script) {
    return { ok: false, status: 404, error: 'Script not found' };
  }

  const requestedDeviceIds = [...new Set(input.deviceIds)];
  const deviceRecords = await db
    .select()
    .from(devices)
    .where(inArray(devices.id, requestedDeviceIds));

  const deviceById = new Map(deviceRecords.map((device) => [device.id, device]));
  const targetById = new Map<string, ScriptTargetAdmission>();
  const executableDevices: ExecutableDevice[] = [];
  const addressableDevices: ExecutableDevice[] = [];
  const deviceOrgIds: Record<string, string> = {};

  for (const requestedDeviceId of requestedDeviceIds) {
    const device = deviceById.get(requestedDeviceId);
    let target: ScriptTargetAdmission;
    if (device && ensureOrgAccess(device.orgId, input.auth)) {
      deviceOrgIds[requestedDeviceId] = device.orgId;
    }
    if (!device || !ensureOrgAccess(device.orgId, input.auth)) {
      target = { requestedDeviceId, admission: 'denied', reasonCode: 'not_found_or_inaccessible' };
    } else if (!canAccessDeviceSite(device.siteId, input.permissions)) {
      target = { requestedDeviceId, admission: 'denied', reasonCode: 'site_access_denied' };
    } else if (script.orgId !== null && script.orgId !== device.orgId) {
      target = { requestedDeviceId, admission: 'denied', reasonCode: 'script_org_mismatch' };
    } else if (!script.osTypes.includes(device.osType)) {
      target = { requestedDeviceId, admission: 'excluded', reasonCode: 'os_incompatible' };
    } else if (device.status === 'decommissioned') {
      target = { requestedDeviceId, admission: 'excluded', reasonCode: 'device_decommissioned' };
    } else {
      target = { requestedDeviceId, admission: 'admitted' };
      executableDevices.push(device);
    }
    targetById.set(requestedDeviceId, target);
    if (device && target.admission !== 'denied') addressableDevices.push(device);
  }

  // #4919 — this pre-check STAYS even though `dispatchScriptToDevice` now
  // runs the same gate for every caller. It is not duplication for its own
  // sake: only a check that runs HERE can classify the device as
  // `admission: 'suppressed'` (its own admission state, distinct from a
  // failure) and keep it out of `devicesTargeted` and the per-org batch
  // sizing below — a device suppressed inside dispatch has already been
  // counted as targeted and can only be reported as an excluded failure.
  //
  // The dispatch-side gate is therefore the backstop for the narrow race
  // where a window opens between this loop and the dispatch loop; that
  // outcome lands in the generic per-device failure branch further down with
  // `reasonCode: 'maintenance_suppressed'` (the same token this loop emits —
  // `normalizeDispatchReasonCode` passes it through), so the operator sees
  // the same reason either way, just with a failed execution row that keeps
  // the batch counters balanced.
  const maintenanceEligibleDevices = [...executableDevices];
  executableDevices.length = 0;
  const maintenance = await checkDeviceMaintenanceWindows(maintenanceEligibleDevices.map((device) => device.id), new Date());
  for (const device of maintenanceEligibleDevices) {
    const maintenanceStatus = maintenance.get(device.id);
    if (maintenanceStatus?.active && maintenanceStatus.suppressScripts) {
      targetById.set(device.id, {
        requestedDeviceId: device.id,
        admission: 'suppressed',
        reasonCode: 'maintenance_suppressed',
      });
    } else {
      executableDevices.push(device);
    }
  }

  return { ok: true, script, requestedDeviceIds, targetById, executableDevices, addressableDevices, deviceOrgIds };
}

export async function executeScriptOnDevices(input: ExecuteScriptOnDevicesInput): Promise<ExecuteScriptOnDevicesResult> {
  // #7103 — with a runner, every read and write below runs in a context that
  // COMMITS when the runner returns, and delivery waits for that commit.
  // Without one, the caller's ambient context is used and each command is sent
  // inline (the pre-#7103 behaviour). No route caller takes that path any
  // more (#7109); it stays for callers that already hold the only context.
  const deferDelivery = input.runInDbContext !== undefined;
  const run = input.runInDbContext ?? (<T>(fn: () => Promise<T>): Promise<T> => fn());

  const admitted = await run(() => admitTargets(input));
  if (!admitted.ok) return admitted;
  const { script, requestedDeviceIds, targetById, deviceOrgIds } = admitted;

  if (choosesAnotherRunAs(input.runAs, script.runAs) && !mayChooseRunAs(input.permissions)) {
    return { ok: false, status: 403, code: RUN_AS_CHOICE_CODE, error: RUN_AS_CHOICE_MESSAGE };
  }

  // #13624 — the requester-authority rule the delivery check applies to every
  // queued `script` command (scriptRequesterAuthority.ts), applied before any
  // row exists. A device the requester could not have a script delivered on
  // is denied here rather than accepted and then cancelled as
  // `scope_changed`; when that is every requested device (a platform admin
  // with no partner or organization membership), the run is refused outright.
  //
  // BETWEEN the runner's phases, not inside one: the check opens its own
  // short system context, and a self-managed caller must never hold its
  // connection while a second one is opened (#6671).
  const outsideAuthority = await findDevicesOutsideRequesterScriptAuthority(
    input.auth.user.id,
    admitted.addressableDevices,
  );
  if (requestedDeviceIds.length > 0 && requestedDeviceIds.every((id) => outsideAuthority.has(id))) {
    return {
      ok: false,
      status: 403,
      code: REQUESTER_NO_SCRIPT_AUTHORITY_CODE,
      error: REQUESTER_NO_SCRIPT_AUTHORITY_MESSAGE,
    };
  }
  for (const deviceId of outsideAuthority) {
    targetById.set(deviceId, {
      requestedDeviceId: deviceId,
      admission: 'denied',
      reasonCode: REQUESTER_NO_SCRIPT_AUTHORITY_REASON,
    });
  }
  const executableDevices = admitted.executableDevices.filter((device) => !outsideAuthority.has(device.id));

  const triggerType = input.triggerType ?? 'manual';
  const parameters = input.parameters ?? {};
  const runAs = input.runAs ?? script.runAs;

  // Preload ONCE per fan-out (#3409 PR2 Task 4), never per device — one
  // snapshot covers every org in this batch's executable device set.
  //
  // Gated on the script actually needing a scope. Without the gate EVERY
  // script run — the overwhelming majority of which reference no variable at
  // all — would take a second connection (loadTenantVariableScope escapes
  // into its own system context) to run a join that is then never consulted.
  // loadTenantVariableScope short-circuits on an empty org list without
  // querying, so passing [] is the no-op path.
  //
  // #3409 PR3 P1: the gate is `scriptNeedsVariableScope`, not
  // `hasVariableTokens(content)` — a `tenantVariable`-bound parameter lives
  // in `scripts.parameters`, not in the content, and a content-only gate
  // would hand dispatch an EMPTY scope for it, making every bound parameter
  // resolve as "no value set" for a variable that exists.
  //
  // #7103: loaded BETWEEN the runner's phases, not inside one, so a
  // self-managed caller never holds its context's connection while this
  // opens a second one (the #6671 pool-deadlock shape). An in-transaction
  // caller still holds its own across it, as before.
  const variableScope = await loadTenantVariableScope(
    scriptNeedsVariableScope(script) ? [...new Set(executableDevices.map((d) => d.orgId))] : []
  );

  // With a check, the org and site names `builtin` parameters read are loaded
  // here once and handed to both the check and dispatch, so what is checked
  // is what is sent. Without one, dispatch loads them itself, as before.
  let builtinNames: Map<string, SourcedParameterNameContext> | undefined;
  if (input.beforeDispatch && executableDevices.length > 0) {
    const loaded = new Map<string, SourcedParameterNameContext>();
    await run(async () => {
      for (const device of executableDevices) {
        loaded.set(device.id, await loadBuiltinNameContext(script.parameters, device));
      }
    });
    builtinNames = loaded;
    const refusal = await input.beforeDispatch({
      script,
      variableScope,
      devices: [...executableDevices],
      builtinNames: loaded,
    });
    if (refusal) return { ok: false, status: 409, code: 'refused_before_dispatch', error: refusal };
  }

  // #15416 — the system-scope reads of every dispatch, also between the
  // phases: the creation phase below holds locks on each device it has written
  // a row for, so it opens no second connection.
  const actor = { triggeredBy: input.auth.user.id, createdBy: input.auth.user.id };
  const preparations = await prepareScriptDispatches({ source: { kind: 'saved', script }, ...actor }, executableDevices);

  const batchIdByOrg = new Map<string, string>();
  // By device: deliveries finish in any order, the report follows the device order.
  const ignoredParameters = new Map<string, string[]>();

  // One builder per target shape, shared by the normal path and the
  // post-commit bookkeeping fallback so the two cannot drift.
  const excludedTarget = (device: ExecutableDevice, code: string): ScriptTargetAdmission => {
    const batchId = batchIdByOrg.get(device.orgId);
    return {
      requestedDeviceId: device.id,
      admission: 'excluded',
      reasonCode: normalizeDispatchReasonCode(code),
      ...(batchId ? { batchId } : {}),
    };
  };
  const admittedTarget = (
    device: ExecutableDevice,
    dispatch: Extract<DispatchScriptResult, { ok: true }>,
  ): ScriptTargetAdmission => {
    const batchId = batchIdByOrg.get(device.orgId);
    return {
      requestedDeviceId: device.id,
      admission: 'admitted',
      ...(dispatch.executionId ? { executionId: dispatch.executionId } : {}),
      commandId: dispatch.commandId,
      ...(batchId ? { batchId } : {}),
      // #5128 W2 — the dispatch core's own delivery attempt, not a device
      // status read: `delivered: false` covers every queued outcome
      // ('no_agent' and the claim/decrypt/send-failed races alike), which
      // land the row in `queued` awaiting the next heartbeat. Except one: a
      // write that could not be confirmed keeps its claim, so no heartbeat
      // sends it again and nobody may be told that it runs later (#14831).
      delivery: dispatch.delivered
        ? 'delivered'
        : dispatch.deliveryOutcome === 'indeterminate' ? 'indeterminate' : 'queued_offline',
    };
  };

  // Records one device's dispatch outcome: its admission target, and the rows
  // a refusal still owes. Called inline for an immediate dispatch (and for a
  // refusal at creation time), and after commit for a deferred delivery.
  const recordDispatchOutcome = async (device: ExecutableDevice, dispatch: DispatchScriptResult): Promise<void> => {
    if (!dispatch.ok) {
      // Three-way branch on the code, by ROW OWNERSHIP:
      //
      //   1. 'insert_failed' — queueCommand/the execution insert itself broke.
      //      A programming error, not a per-device condition: throw and abort
      //      the run rather than recording N identical device failures.
      //   2. a DISPATCH_CODES_ALREADY_RECORDED code — a per-device condition
      //      whose failure row and batch slot the dispatch core's own gate
      //      already wrote. Report it, write nothing.
      //   3. everything else ('unresolved_variables' from PR2's content
      //      substitution, 'unresolved_parameters' from PR3's sourced
      //      parameters, the enqueue secret refusals, and the device-state
      //      codes) — a per-device condition that owns no rows yet, so this
      //      loop writes the failure row and spends the batch slot. It must
      //      not truncate the rest of the fan-out; `dispatchManagerInstalls`
      //      (softwareDeployment.ts) is the pattern this mirrors — named
      //      rather than cited by line number so the reference cannot rot.
      if (dispatch.code === 'insert_failed') {
        throw new Error(dispatch.error);
      }
      // The device still lands in the admission result — the operator must see it — but
      // its row and batch slot are already spent by whoever owns this code.
      if (DISPATCH_CODES_ALREADY_RECORDED.has(dispatch.code)) {
        targetById.set(device.id, excludedTarget(device, dispatch.code));
        return;
      }
      await db.insert(scriptExecutions).values({
        triggerKind: input.trigger?.kind ?? null,
        triggerRefId: input.trigger?.refId ?? null,
        triggerKey: input.trigger?.key ?? null,
        scriptId: input.scriptId,
        deviceId: device.id,
        // Child rows always take the DEVICE's org (partner-wide fan-out
        // rule) — never the script's, which may be null/partner-wide.
        orgId: device.orgId,
        triggeredBy: input.auth.user.id,
        triggerType,
        parameters,
        status: 'failed',
        errorMessage: dispatch.error,
        completedAt: new Date(),
      });
      const batchId = batchIdByOrg.get(device.orgId);
      if (batchId) {
        await db
          .update(scriptExecutionBatches)
          .set({ devicesFailed: sql`${scriptExecutionBatches.devicesFailed} + 1` })
          .where(eq(scriptExecutionBatches.id, batchId));
      }
      targetById.set(device.id, excludedTarget(device, dispatch.code));
      return;
    }
    ignoredParameters.set(device.id, dispatch.ignoredParameters);
    // #5128 — an admitted target whose command did NOT reach the device sits in
    // `queued`, not `pending` (offline-work-queue spec, "Per-feature
    // semantics": "Manual runs whose command was `queued_offline` sit in
    // `queued`"). Without this the web's "Queued — device offline" chip and the
    // Queued filter in ExecutionHistory describe a state no dispatch path ever
    // produced: W02 shipped the copy and the `delivery` field below, and W04
    // shipped this write for the AUTOMATION caller only
    // (executeRunScriptAction in automationRuntime.ts), leaving the manual run
    // — the path that actually renders the chip — stuck in `pending`.
    //
    // Guarded on `pending` for the same reason the core's `running` write is
    // (scriptDispatch.ts): a fast agent can already have driven the row
    // terminal via handleScriptResult, and a blind write would resurrect it.
    // The dispatch core owns the `running` write on the delivered path, so this
    // only ever fires when `delivered` is false.
    if (!dispatch.delivered && dispatch.executionId) {
      await db
        .update(scriptExecutions)
        .set({ status: 'queued' })
        .where(and(
          eq(scriptExecutions.id, dispatch.executionId),
          eq(scriptExecutions.status, 'pending'),
        ));
    }
    targetById.set(device.id, admittedTarget(device, dispatch));
  };

  type PendingDelivery = {
    device: ExecutableDevice;
    dispatch: Extract<DispatchScriptResult, { ok: true }>;
    deliver: () => Promise<DispatchScriptResult>;
  };

  const pendingDeliveries = await run(async (): Promise<PendingDelivery[]> => {
    const pending: PendingDelivery[] = [];

    // A multi-org run (partner/system script fanned out across orgs) must not
    // stamp every batch row with the first device's org — split one batch per
    // org instead. A single-org, single-device run keeps today's no-batch
    // behavior; a single-org multi-device run keeps today's one-batch
    // behavior. Once more than one org is targeted, every org's group gets its
    // own batch (even an org with just one device in that run) so no execution
    // is misattributed to another org's batch.
    const devicesByOrg = new Map<string, ExecutableDevice[]>();
    for (const device of executableDevices) {
      const group = devicesByOrg.get(device.orgId);
      if (group) {
        group.push(device);
      } else {
        devicesByOrg.set(device.orgId, [device]);
      }
    }
    const multiOrg = devicesByOrg.size > 1;

    const createdBatchIds: string[] = [];
    for (const [orgId, orgDevices] of devicesByOrg) {
      if (orgDevices.length <= 1 && !multiOrg) continue;
      const [batch] = await db
        .insert(scriptExecutionBatches)
        .values({
          scriptId: input.scriptId,
          orgId,
          triggeredBy: input.auth.user.id,
          triggerType,
          parameters,
          devicesTargeted: orgDevices.length,
          status: 'pending',
        })
        .returning();
      if (!batch) {
        throw new Error('Failed to create batch');
      }
      batchIdByOrg.set(orgId, batch.id);
      createdBatchIds.push(batch.id);
    }

    // This loop itself is sequential/awaited and therefore bounded, but
    // queueCommand (inside dispatchScriptToDevice) fires an un-awaited,
    // fire-and-forget audit transaction PER DEVICE for 'script' commands
    // (AUDITED_COMMANDS in commandQueue.ts) that this loop cannot see or wait
    // on. That's the actual unbounded fan-out risk — a large batch launches
    // that many concurrent transactions against a pool sized for far fewer
    // while this loop also holds a connection (pool-starvation shape).
    // The real mitigation is the `.max(500)` cap on `deviceIds` in
    // executeScriptSchema (routes/scripts.ts) — do not raise that cap without
    // also addressing this fan-out, and do not "fix" it by restructuring
    // queueCommand's audit dispatch out from under this loop.
    for (const device of executableDevices) {
      const dispatch = await dispatchScriptToDevice({
        device,
        source: { kind: 'saved', script },
        trigger: input.trigger,
        parameters,
        triggerType,
        ...actor,
        preparation: preparations.get(device.id),
        runAs,
        targetSessionId: input.targetSessionId,
        batchId: batchIdByOrg.get(device.orgId) ?? null,
        variableScope,
        ...(builtinNames ? { builtinNames: builtinNames.get(device.id) ?? {} } : {}),
        ...(deferDelivery ? { deferDelivery: true } : {}),
      });
      if (dispatch.ok && dispatch.deliver) {
        // Deliberately writes nothing yet: a `queued` status written here would
        // defeat the pending-guarded `running` flip deliver() performs.
        pending.push({ device, dispatch, deliver: dispatch.deliver });
        continue;
      }
      await recordDispatchOutcome(device, dispatch);
    }

    if (createdBatchIds.length > 0) {
      await db
        .update(scriptExecutionBatches)
        .set({ status: 'queued' })
        .where(inArray(scriptExecutionBatches.id, createdBatchIds));
    }
    return pending;
  }).catch((err: unknown) => {
    // #13482 — a trust denial is caught outside the runner, after its
    // transaction rolled back, and answered 403 instead of a 500.
    if (err instanceof TrustDeniedError) return err;
    throw err;
  });
  if (pendingDeliveries instanceof TrustDeniedError) {
    return { ok: false, status: 403, code: pendingDeliveries.code, error: pendingDeliveries.reason };
  }

  // #7103 — the runner has returned, so every row above is committed and
  // visible to the agent result path. Only now does any command go out. Each
  // deliver() opens its own short system contexts for the claim and the
  // `running` flip; the follow-up writes get one more. No transaction is held
  // across a send. A few devices at a time: each delivery claims its own command
  // and holds at most one connection, and only a refused one touches a shared
  // row (the batch counter, incremented in place).
  await runWithConcurrency(pendingDeliveries, DELIVERY_CONCURRENCY, async ({ device, dispatch, deliver }) => {
    // A throw inside deliver() comes back as `send_failed`: the command is
    // committed (pending: runs at the agent's next check-in; claimed and kept:
    // runs if the frame reached the agent, otherwise the stale reaper settles
    // it), so the device is reported queued, and one bad socket cannot strand
    // the rest of the fan-out.
    const settled = await deliverDeferredDispatch({ ...dispatch, deliver }, { deviceId: device.id });
    try {
      await withSystemDbAccessContext(() => recordDispatchOutcome(device, settled));
    } catch (err) {
      // Bookkeeping only: the command is committed and either sent or queued.
      // The execution row is still closed by the agent's result or the reaper.
      console.error('[scriptExecution] failed to record a delivery outcome', {
        deviceId: device.id,
        commandId: dispatch.commandId,
        executionId: dispatch.executionId,
        error: err instanceof Error ? err.message : String(err),
      });
      captureException(err);
      // The target is still reported. A refusal whose failure row or batch
      // increment did not land leaves that batch short of devicesTargeted; the
      // stale reaper still fails the device's own pending execution row.
      targetById.set(device.id, settled.ok ? admittedTarget(device, settled) : excludedTarget(device, settled.code));
    }
  });

  const targets = requestedDeviceIds.map((deviceId) => targetById.get(deviceId)!);
  const admittedCount = targets.filter((target) => target.admission === 'admitted').length;
  const status: ScriptAdmissionResult['status'] = admittedCount === 0
    ? 'rejected'
    : admittedCount === targets.length
      ? 'queued'
      : 'partially_queued';

  return {
    ok: true,
    admission: { requestId: randomUUID(), status, targets },
    script,
    auditOrgId: resolveScriptAuditOrgId(input.auth, script.orgId, executableDevices[0]?.orgId ?? null),
    deviceOrgIds,
    triggerType,
    runAs,
    ignoredParameters: [...new Set(executableDevices.flatMap(({ id }) => ignoredParameters.get(id) ?? []))],
  };
}

function normalizeDispatchReasonCode(code: string): string {
  if (code === 'org_mismatch') return 'script_org_mismatch';
  if (code === 'os_mismatch') return 'os_incompatible';
  if (code === 'device_decommissioned') return 'device_decommissioned';
  return code;
}
