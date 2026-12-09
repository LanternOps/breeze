import type { RemediationTrigger } from '@breeze/shared';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { canonicalizeScriptParameters, hasVariableTokens } from '@breeze/shared';

import { db, runOutsideDbContext, withSystemDbAccessContext, withDbTransactionIfHeld } from '../db';
import {
  buildRestorePointRequest,
  discardRestorePointRequest,
  restorePointPayloadField,
} from './restorePointRequest';
import type { RestorePointRequestBlock } from '@breeze/shared';
import { devices, organizations, scriptExecutions, scripts, sites, users } from '../db/schema';
import type { ScriptProposalRow } from '../db/schema/scriptProposals';
import type { ScriptApprovalMethod } from '@breeze/shared';
import { sha256Content } from './scriptVersions';
import type { ProposalDispatchSnapshot } from './scriptProposals/dispatchSnapshot';
import {
  claimPendingCommandForDelivery,
  releaseClaimedCommandDelivery,
} from './commandDispatch';
import { cancelledCommandError } from './commandCancelMessage';
import { CommandTypes, queueCommand } from './commandQueue';
import { aiOriginAuditActor, aiOriginColumns } from './aiOriginColumns';
import type { AiOriginRef } from '@breeze/shared';
import { defaultOfflinePolicy, deliverByFor, type OfflinePolicy } from './commandOfflinePolicy';
import {
  decryptCommandForDelivery,
  toAgentCommandFrame,
  encryptSensitivePayloadFields,
} from './sensitiveCommandPayload';
import { dispatchCommandToAgent, dispatchDisposition } from './agentCommandRelay';
import { captureException } from './sentry';
import { isParkedDevice, PARKED_DEVICE_COMMAND_REFUSAL_MESSAGE } from './unassignedPool/deliveryEligibility';
import { createAuditLogAsync } from './auditService';
import { checkScriptMaintenanceSuppression } from './scriptMaintenanceGate';
import {
  devicesOutsideRequesterScriptAuthority,
  REQUESTER_NO_SCRIPT_AUTHORITY_MESSAGE,
  REQUESTER_NO_SCRIPT_AUTHORITY_REASON,
} from './scriptRequesterAuthority';
import {
  describeVariableFailure,
  resolveForOrg,
  substituteTenantVariables,
  unreadableForOrg,
  type ResolvedVariable,
  type TenantVariableScope,
} from './tenantVariableResolution';
import {
  AGENT_UPGRADE_REQUIRED_MESSAGE,
  SECRET_GATE_UNAVAILABLE_MESSAGE,
  failClaimedSecretCommandsForUnsupportedAgent,
  secretDeliveryPreflight,
  type SecretDeliveryPreflightFailureCode,
} from './scriptSecretDelivery';
import {
  builtinNameContextNeeds,
  EXECUTION_PARAMETER_BINDINGS_KEY,
  hasTenantVariableBoundParameters,
  resolveSourcedParameters,
  type ScriptParameterBindingDescriptor,
  type SourcedParameterNameContext,
} from './sourcedParameters';

/**
 * Single seam through which every script reaches a device (#3409 PR 0).
 * Owns: invariant checks → script_executions row (saved sources) → payload
 * build → sensitive-field encryption at enqueue → queueCommand (audit +
 * dispatch metrics) → claim / JIT-decrypt / WS send / release.
 *
 * Maintenance windows are OWNED HERE (#4919). They used to be "the caller's
 * job", and three of the four callers never did it — an assistant-, automation-
 * or auto-migration-initiated script ran on a device where the identical
 * human-initiated run would have been suppressed. The gate now lives on this
 * seam so every path inherits it, and it is fail-closed: `bypassMaintenanceWindow`
 * is the only way past it and no caller sets it today.
 *
 * Callers own: auth, site permissions, batching, and any caller-specific
 * status bookkeeping (e.g. automation's 'queued' state).
 * Inserts run in the caller's ambient DB context — request paths stay under
 * RLS; system-context callers must validate ownership before calling.
 */
// Matches the fallback actor id commandQueue.ts uses for a non-user dispatch
// (commandQueue.ts's own system-actor literal) — kept as a local literal
// rather than importing that module's internal, since this file already
// avoids depending on commandQueue for anything but queueCommand/CommandTypes.
const SYSTEM_ACTOR_ID = '00000000-0000-0000-0000-000000000000';

export type ScriptDispatchSource =
  | { kind: 'saved'; script: typeof scripts.$inferSelect; automationRunId?: string | null }
  | { kind: 'raw'; content: string; language: string; provenance: string }
  // AI-authored, reviewed, immutable content. NOT a hidden library script
  // (spec D11): a phantom `scripts` row created only to satisfy the FK would
  // contradict D5's "promotion is an explicit human action after a verified
  // run" and would pollute the library with one-offs.
  | { kind: 'proposal'; proposal: ScriptProposalRow; snapshot: ProposalDispatchSnapshot };

/** Written onto the execution row so "who authorised this, and on what evidence" survives erasure. */
export interface ScriptDispatchProvenance {
  scriptVersionId?: string | null;
  reviewId?: string | null;
  approvedBy?: string | null;
  approvalMethod?: ScriptApprovalMethod | null;
  reviewRiskTier?: string | null;
  reviewSummary?: string | null;
}

export type DispatchScriptInput = {
  /** Recorded cause; independent of triggerType. */
  trigger?: RemediationTrigger;
  // `hostname`, `siteId`, and `customFields` are carried for #3409 PR3's
  // sourced parameters: a `deviceCustomField` binding reads `customFields`
  // and the `builtin` source reads device/site/org properties. Nothing in
  // THIS file consumes them yet — widening the projection is deliberately a
  // separate step from adding the resolver, so every call site is already
  // supplying the data before resolution starts depending on it. Every
  // caller either selects whole device rows (scriptExecution.ts,
  // aiToolsScripts.ts via verifyDeviceAccess) or carries a run-level device
  // snapshot that was widened to match (automationRuntime.ts).
  device: Pick<
    typeof devices.$inferSelect,
    'id' | 'orgId' | 'osType' | 'status' | 'agentId' | 'hostname' | 'siteId' | 'customFields'
  >;
  source: ScriptDispatchSource;
  parameters?: Record<string, unknown>;
  // 'monitor' (#5291 W04): a diagnostic run dispatched by monitorScriptWorker
  // for a `script` monitor's own probe.
  triggerType?: 'manual' | 'scheduled' | 'alert' | 'policy' | 'automation' | 'monitor';
  triggeredBy?: string | null;
  createdBy?: string | null;
  runAs?: 'system' | 'user' | 'elevated';
  timeoutSeconds?: number;
  targetSessionId?: number;
  batchId?: string | null;
  /**
   * #5291 W04 — the `script` monitor this dispatch is a probe for. Stamped
   * onto `script_executions.monitor_id` so the scriptMonitor condition
   * handler can find its own run history. Set only by monitorScriptWorker
   * (paired with `triggerType: 'monitor'`); every other caller leaves it
   * unset and the row gets NULL.
   */
  monitorId?: string;
  /**
   * #5128 — explicit offline policy. Omit to take the registry default for
   * `script` (queue, standard TTL), which is what manual Run Script has always
   * done in practice.
   */
  offlinePolicy?: OfflinePolicy;
  /** AI script authoring: review/approval evidence stamped on the execution row. */
  provenance?: ScriptDispatchProvenance;
  // A snapshot preloaded ONCE per fan-out by the caller (#3409 PR2 Task 4) —
  // see tenantVariableResolution.ts. Required only when `source.kind ===
  // 'saved'` and the script content actually contains a {{var.*}} token; the
  // common token-free path never needs one.
  variableScope?: TenantVariableScope;
  /**
   * #4919 — skip the device maintenance-window gate for this dispatch.
   *
   * NO caller sets this today, and the default (`false`) is what makes every
   * path at least as strict as the human `POST /scripts/:id/execute` path has
   * always been. It exists so a future per-automation "ignore maintenance
   * windows" option has a seam to land on that is an explicit, greppable
   * opt-in rather than a fourth path that quietly never checked.
   */
  bypassMaintenanceWindow?: boolean;
  /**
   * #5022 W01 — who DECIDED this run, when an AI surface did. Stamped onto
   * BOTH the `script_executions` row and the `device_commands` row this
   * dispatch queues. Do not hand-thread it: AI callers go through
   * `services/aiDispatch.ts`, whose signatures make it mandatory.
   */
  aiOrigin?: AiOriginRef;
  /**
   * #5022 W01 — the AGENT principal's own id (an `ai_agents.id`), used as the
   * audit row's `actor_id` when `aiOrigin.kind === 'ai_agent'`. Supplied by the
   * AI dispatch adapter from `auth.user.id`; `audit_logs.actor_id` has no FK to
   * `users`, so an agent id is a legal value there (unlike
   * `device_commands.created_by`).
   */
  principalActorId?: string | null;
  /**
   * #3445 — create the execution + command rows but do NOT claim or send the
   * command; return a `deliver()` continuation instead.
   *
   * For callers that dispatch inside a transaction that stays open after this
   * function returns (the automation runtime holds the device row lock around
   * it). The rows are INSERTed through the ambient transaction, and the agent
   * result path reads `device_commands` on its own connection: a send before
   * commit lets a fast agent answer while the rows are still invisible, the
   * result is dropped as an orphan, and the execution is stranded until the
   * stale reaper fails it at timeout + 5 min. Such a caller passes this flag
   * and calls `deliver()` after its transaction commits.
   */
  deferDelivery?: boolean;
};

/** Why an attempted delivery did or did not reach the agent. */
export type ScriptDeliveryOutcome =
  | 'sent'
  | 'claim_lost'
  | 'decrypt_failed'
  | 'send_failed'
  // #4142: the relay could not confirm the frame reached the agent. The claim
  // is kept; the result or the stale reaper settles the row. Not a failure.
  | 'indeterminate'
  | 'no_agent';

export type DispatchScriptResult =
  | {
      ok: true;
      commandId: string;
      executionId: string | null;
      delivered: boolean;
      /**
       * #5128 — the instant after which the command expires undelivered. For a
       * queued (offline) dispatch this is the honest answer to "how long will
       * this wait?"; the UI copy renders it as the expiry date.
       */
      deliverBy: Date | null;
      // Distinguishes WHY `delivered` is false. 'no_agent' is the normal
      // "queued for later" case; 'claim_lost', 'decrypt_failed', and
      // 'send_failed' all mean we had a connected agent and still failed to
      // reach it — operationally different, and worth a log line (see below).
      //
      // Every value here is a QUEUED outcome: the command exists and can
      // still reach the agent. A terminal refusal is never reported on this
      // arm — the claim-time secret gate's outcome is an `ok: false` /
      // 'agent_upgrade_required_recorded' refusal (see below), because every
      // caller branches on `ok` alone and would otherwise report a run that
      // had already been failed as successfully queued.
      //
      // 'deferred' (#3445) is returned ONLY when the caller passed
      // `deferDelivery: true`: nothing has been attempted yet, and the caller
      // owns calling `deliver()` once its transaction has committed.
      deliveryOutcome: ScriptDeliveryOutcome | 'deferred';
      executedAt: Date | null;
      /**
       * #3445 — present only for a `deferDelivery: true` dispatch. Claims the
       * queued command, sends it over the agent's WebSocket, and marks the
       * execution `running`, then resolves to the dispatch result with the real
       * delivery fields. MUST be called with no ambient transaction (it opens
       * its own short system contexts), after the transaction that created the
       * rows has committed. It can resolve to an `ok: false` claim-time
       * refusal, exactly as an immediate dispatch can.
       */
      deliver?: () => Promise<DispatchScriptResult>;
      // Bound parameter keys the caller supplied a value for (#3409 PR3
      // §2.2). The binding wins authoritatively and the supplied value is
      // dropped — reported rather than rejected, because a stored automation
      // action is validated without consulting the referenced script's
      // definitions and so literally cannot pre-validate against a binding.
      ignoredParameters: string[];
      // The run context this dispatch RESOLVED to — `input.runAs` when the
      // caller overrode it, otherwise the saved script default (#4888). One
      // source of truth for every caller that has to report or echo what
      // actually ran: recomputing `input.runAs ?? script.runAs` at the call
      // site is how a UI ends up disagreeing with the payload it sent.
      runAs: 'system' | 'user' | 'elevated';
      /** The Windows session a `runAs: 'user'` dispatch was pinned to, if any. */
      targetSessionId: number | null;
    }
  | {
      ok: false;
      code:
        | 'device_decommissioned'
        // The device is parked in a holding org, where only lifecycle removal
        // is delivered. Refused before any row is written or secret sealed.
        | 'device_pending_assignment'
        | 'device_offline'
        // #13624 — the requester (`createdBy`) holds no authority over this
        // device that the delivery-time check would accept (no partner or
        // organization membership granting scripts:execute there). Refused
        // before any row is written; see scriptRequesterAuthority.ts.
        | typeof REQUESTER_NO_SCRIPT_AUTHORITY_REASON
        // #4919 — an active maintenance window with `suppressScripts`. The
        // operator's own schedule: every caller records this as a SKIP, keeps
        // the run green, and does not retry now.
        | 'maintenance_suppressed'
        // #4919 — the maintenance check could not be EVALUATED (the config
        // resolve threw). We still refuse — fail-closed — but this is a fault
        // in a safety dependency, not a policy decision, and it must not be
        // reported as a scheduled skip.
        //
        // It is a separate code rather than a field on `maintenance_suppressed`
        // BECAUSE of how callers are written: each one tests
        // `code === 'maintenance_suppressed'` for its skip branch and lets
        // everything else fall through to its existing failure handling. A
        // caller that never learns this code therefore treats it as a failure
        // — which is the correct, conservative outcome. Folding both into one
        // code had the opposite failure mode: a fleet-wide maintenance-check
        // outage rendered as green automation runs with zero on-failure
        // notifications.
        | 'maintenance_check_failed'
        | 'os_mismatch'
        | 'org_mismatch'
        | 'insert_failed'
        // A {{var.*}} token in the script content had no resolvable value (or
        // resolved to a secret) for this device's org. Per-device — Task 4
        // (#3409 PR2) is what actually produces this code; this task only
        // gives the fan-out a channel to carry it without aborting the batch.
        | 'unresolved_variables'
        // A SOURCED PARAMETER could not be resolved for this device (#3409
        // PR3): a required parameter with no source value and no default, or
        // a `tenantVariable` binding whose target is a secret. Deliberately
        // distinct from 'unresolved_variables' above — a parameter-binding
        // failure and a content-token failure are different operational
        // conditions and must stay distinguishable in execution history.
        | 'unresolved_parameters'
        // #3409 PR4c-2 — the three ENQUEUE-time secret-delivery refusals,
        // raised ONLY when the script actually resolved a `tenantSecret`
        // parameter (see services/scriptSecretDelivery.ts for the messages):
        //   'secrets_unsupported_run_as'   — runAs 'user' / a targetSessionId:
        //       the helper IPC carries no environment, so the credential
        //       simply could not arrive.
        //   'secret_delivery_unavailable'  — this server has no active
        //       secret-encryption key, so the envelope cannot be sealed.
        //   'agent_upgrade_required'       — the device agent does not declare
        //       secret-env support and would run the script with the
        //       credential UNSET. The ORDINARY outcome for any pre-PR4b agent.
        // All three are per-device and refuse BEFORE the execution insert, so
        // a refused device leaves NO rows behind and its caller owes it the
        // ordinary per-device failure row.
        | SecretDeliveryPreflightFailureCode
        // The two CLAIM-time refusals from the immediate-send path below.
        // Split from the enqueue codes above because row ownership differs,
        // and `DISPATCH_CODES_ALREADY_RECORDED` (scriptExecution.ts) keys on
        // the code alone:
        //   'agent_upgrade_required_recorded' — the gate returned a verdict
        //       and, in doing so, already drove the command AND the linked
        //       execution row to 'failed' and already spent the batch's
        //       `devicesFailed` slot. The ONLY code a fan-out must record
        //       WITHOUT writing its own failure row. Rare: it needs an agent
        //       downgrade between enqueue and claim. Carries
        //       AGENT_UPGRADE_REQUIRED_MESSAGE, same as the enqueue refusal —
        //       only the bookkeeping differs, not the remediation.
        //   'secret_gate_unavailable'        — the gate FAULTED (its
        //       capability select threw) instead of returning a verdict. We
        //       fail closed, but nothing was written on this path, so it must
        //       stay OUT of DISPATCH_CODES_ALREADY_RECORDED, and its message
        //       must not blame an agent version that may be perfectly current.
        | 'agent_upgrade_required_recorded'
        | 'secret_gate_unavailable'
        // The push's claim-time eligibility check (the same one the heartbeat
        // claim runs: requester still active, device still in the org it was
        // queued for, lifecycle, partner trust, …) refused the command and,
        // in the same transaction, cancelled it AND its execution row (batch
        // counters included). Row ownership matches
        // 'agent_upgrade_required_recorded': a fan-out records it WITHOUT
        // writing its own failure row. `error` carries the reason.
        | 'delivery_cancelled_recorded';
      error: string;
    };

export async function dispatchScriptToDevice(input: DispatchScriptInput): Promise<DispatchScriptResult> {
  const { device, source } = input;

  // Decommission is permanent, so the caller's snapshot is fine for it — no
  // live re-read needed.
  if (device.status === 'decommissioned') {
    return { ok: false, code: 'device_decommissioned', error: 'Device is decommissioned' };
  }
  // A device parked in a holding org receives lifecycle removal only — never a
  // script. Live read (the org type is not on the caller's snapshot), ahead of
  // the maintenance gate and every write, so no execution row is created and
  // no secret is sealed for it.
  if (await isParkedDevice(db, device.id)) {
    return { ok: false, code: 'device_pending_assignment', error: PARKED_DEVICE_COMMAND_REFUSAL_MESSAGE };
  }
  // #4919 — before the liveness read and before any row is written. Ordered
  // ahead of the offline gate deliberately: "we would not have run this
  // anyway" is the more useful answer than "the device is offline", and it
  // stays the reported reason whatever the device's status happens to be.
  if (!input.bypassMaintenanceWindow) {
    const maintenance = await checkScriptMaintenanceSuppression(device.id);
    if (maintenance.suppressed) {
      // The gate's `reason` is carried through as the CODE, not flattened into
      // free text: callers branch on `code` and never parse `error`, so a
      // discriminator that survives only in the message reaches no decision.
      return {
        ok: false,
        code: maintenance.reason === 'check_failed' ? 'maintenance_check_failed' : 'maintenance_suppressed',
        error: maintenance.message,
      };
    }
  }

  const offlinePolicy: OfflinePolicy =
    input.offlinePolicy ?? defaultOfflinePolicy(CommandTypes.SCRIPT);
  // A `reject` row is only created against a device we just observed online, so
  // it gets the short race grace rather than a queue window.
  const deliverBy = deliverByFor(offlinePolicy);

  if (offlinePolicy.kind === 'reject') {
    // Re-read live status rather than trusting `device.status` (the caller's
    // snapshot). Automation fleet runs snapshot every target device ONCE at
    // run start (automationRuntime.ts:1712/2269) and can dispatch minutes
    // later, so a device that went offline in between must still be caught
    // here. This mirrors the old `queueCommandForExecution`
    // (commandQueue.ts:650), which re-selected `devices.status` fresh on
    // every dispatch — a deleted test once pinned the opposite contract
    // ("must NOT pre-filter on it") for this codepath, which this restores.
    // Only a `reject` policy gets the extra query: manual/route dispatch
    // deliberately queues offline devices, so no live read runs for it.
    const [liveDevice] = await db
      .select({ status: devices.status })
      .from(devices)
      .where(eq(devices.id, device.id))
      .limit(1);
    if (!liveDevice) {
      // `code` stays 'device_offline' — every caller only branches on
      // ok/error text, never on `code`, so a distinct value isn't worth
      // adding just to distinguish "gone" from "offline" here.
      return { ok: false, code: 'device_offline', error: 'Device not found' };
    }
    if (liveDevice.status !== 'online') {
      return { ok: false, code: 'device_offline', error: `Device is ${liveDevice.status}, cannot execute command` };
    }
  }

  if (source.kind === 'saved') {
    const script = source.script;
    // Org-equality invariant (mirrors scriptExecution.ts / playbooks.ts): an
    // org-less script (system or partner-wide) is universally runnable, but a
    // non-null script org must match the target device's org.
    if (script.orgId !== null && script.orgId !== device.orgId) {
      return { ok: false, code: 'org_mismatch', error: 'Script and device must belong to the same organization' };
    }
    if (!script.osTypes.includes(device.osType)) {
      return { ok: false, code: 'os_mismatch', error: 'Script is not compatible with device OS' };
    }
  }

  const parameters = input.parameters ?? {};
  // The payload SHAPE is identical for every source kind — handlers_script.go
  // receives the same fields, so the Go agent is untouched by proposals.
  const language = source.kind === 'saved' ? source.script.language
    : source.kind === 'proposal' ? source.proposal.language
      : source.language;
  let content = source.kind === 'saved' ? source.script.content
    : source.kind === 'proposal' ? source.proposal.content
      : source.content;
  const runAs = input.runAs ?? (source.kind === 'saved' ? source.script.runAs
    : source.kind === 'proposal' ? source.proposal.runAs
      : 'system');
  const timeoutSeconds = input.timeoutSeconds ?? (source.kind === 'saved' ? source.script.timeoutSeconds
    : source.kind === 'proposal' ? source.proposal.timeoutSeconds
      : 300);
  const payloadScriptId = source.kind === 'saved' ? source.script.id
    : source.kind === 'proposal' ? `proposal:${source.proposal.id}`
      : source.provenance;
  // #5129 — the agent STRICT-pattern descriptions a human acknowledged on the
  // script record. Server-decided and delivered over the authenticated command
  // channel; the agent never supplies it.
  //
  // A `raw` source has no script record and therefore no acknowledgement, so
  // ad-hoc content (the automation `execute_command` action, remediation
  // suggestions) keeps the pre-#5129 behaviour exactly: any Strict match is
  // refused on the device. That is deliberate — there is no human decision on
  // file for content that exists only for the duration of one dispatch.
  //
  // W03 (#5612): a `proposal` source carries the set the APPROVER ticked on
  // the card, resolved server-side as (submitted ∩ strict_hits) at decide time
  // (services/approvals/strictAcknowledgement.ts) and persisted on
  // script_proposals.acknowledged_patterns. Same wire field, so the Go agent
  // is unchanged.
  const acknowledgedSecurityPatterns =
    source.kind === 'saved' ? (source.script.acknowledgedSecurityPatterns ?? [])
    : source.kind === 'proposal' ? (source.proposal.acknowledgedPatterns ?? [])
    : [];

  // #3409 PR2 Task 4: resolve {{var.*}} tokens for this device's org before
  // anything else happens with `content`. `hasVariableTokens` comes first so
  // the common token-free path does no work at all — no scope lookup, no
  // substitution pass. `{kind:'raw'}` is deliberately skipped: an ad-hoc
  // execute_command has no declaring script, so nothing could have been
  // validated at save time (routes/scripts.ts's secret-token rejection only
  // runs against a saved script's content) — its tokens pass through
  // verbatim. This sits BEFORE the script_executions insert below so a
  // failed device leaves no orphan 'pending' row for the caller's per-device
  // failure channel (scriptExecution.ts) to clean up.
  if (source.kind === 'saved' && hasVariableTokens(content)) {
    if (!input.variableScope) {
      throw new Error('variableScope is required to dispatch a script containing {{var.*}} tokens');
    }
    const outcome = substituteTenantVariables(content, resolveForOrg(input.variableScope, device.orgId));
    const failure = describeVariableFailure(outcome);
    if (failure) {
      return { ok: false, code: 'unresolved_variables', error: failure };
    }
    content = outcome.content;
  }

  // #3409 PR3: sourced-parameter resolution. Sits AFTER content substitution
  // and BEFORE the script_executions insert below, for the same reason PR2's
  // substitution does — a device that fails resolution must leave no orphan
  // 'pending' row behind for the reaper to later mislabel 'timeout'.
  //
  // `{kind:'raw'}` (execute_command) is skipped entirely: there is no
  // declaring script, so there are no definitions to bind and nothing to
  // resolve.
  let resolvedParameters: Record<string, string | number | boolean> = parameters as Record<
    string,
    string | number | boolean
  >;
  let parameterBindings: ScriptParameterBindingDescriptor[] = [];
  let ignoredParameters: string[] = [];
  let secretEnv: Record<string, string> = {};
  if (source.kind === 'saved' && Array.isArray(source.script.parameters) && source.script.parameters.length > 0) {
    const definitions = source.script.parameters;
    // Only a tenantVariable binding needs the snapshot; the other three
    // sources read the device row (or the name lookup below), so a script
    // with no such binding never requires a scope — mirroring the
    // content-token gate directly above.
    let variables: Map<string, ResolvedVariable> | undefined;
    // Keys whose row EXISTS for this org but failed to decrypt (#3409 PR4c-1).
    // Loaded from the SAME snapshot and in the same branch as `variables` —
    // the two are read together or not at all. Without it the resolver cannot
    // tell an undecryptable secret from an unset one and reports "no value
    // for required parameter", which sends a tech to create a duplicate
    // variable mid-rotation instead of looking at the encryption keys.
    let unreadableVariableKeys: ReadonlySet<string> | undefined;
    if (hasTenantVariableBoundParameters(definitions)) {
      if (!input.variableScope) {
        throw new Error('variableScope is required to dispatch a script with a tenantVariable-bound parameter');
      }
      variables = resolveForOrg(input.variableScope, device.orgId);
      unreadableVariableKeys = unreadableForOrg(input.variableScope, device.orgId);
    }

    const resolution = resolveSourcedParameters({
      definitions,
      callerParameters: parameters,
      device,
      names: await loadBuiltinNameContext(definitions, device),
      variables,
      unreadableVariableKeys,
      // The script's own ownership tier, read off the row dispatch already
      // holds. `scripts.org_id IS NULL` is partner-wide (or system) — the
      // same expression the org-equality invariant above uses. This is the
      // AUTHORITATIVE input to the "never resolve a secret above your own
      // tier" gate; see ResolveSourcedParametersInput.scriptOwnerScope for
      // why save-time validation cannot stand in for it.
      scriptOwnerScope: source.script.orgId === null ? 'partner' : 'organization',
    });
    if (!resolution.ok) {
      return { ok: false, code: resolution.code, error: resolution.error };
    }
    resolvedParameters = resolution.parameters;
    parameterBindings = resolution.bindings;
    ignoredParameters = resolution.ignoredParameters;
    secretEnv = resolution.secretEnv;
  }

  // #3409 PR4c-2: the enqueue-time secret-delivery gate. Only a script that
  // actually resolved a `tenantSecret` parameter pays for it — `hasSecrets`
  // is known locally here, so the hot path never inspects a payload and never
  // reads the device's capability column.
  //
  // Sits BEFORE the script_executions insert for the same reason PR2's
  // substitution and PR3's resolution do: a refused device must leave no
  // orphan 'pending' row for the reaper to later mislabel 'timeout'.
  const hasSecrets = Object.keys(secretEnv).length > 0;
  if (hasSecrets) {
    const preflight = await secretDeliveryPreflight({
      deviceId: device.id,
      runAs,
      targetSessionId: input.targetSessionId,
    });
    if (!preflight.ok) {
      return { ok: false, code: preflight.code, error: preflight.error };
    }
  }

  // #3826 Wave 4A Task 3: agent principals reach dispatch through the SAME
  // handlers humans use (an `ai_agent` AuthContext's `auth.user.id` is the
  // agent's `ai_agents.id`, not a `users.id` — see
  // services/aiAgents/agentAuthContext.ts). Both `triggeredBy` (inserted
  // below into `script_executions.triggered_by`, FK -> users.id,
  // schema/scripts.ts:126) and `createdBy` (forwarded to queueCommand, whose
  // `device_commands.created_by` is the SAME FK shape) would otherwise die on
  // a 23503 the first time an agent-released run reaches here. Mirrors the
  // shipped `commandQueue.ts:855-889` probe precedent: one indexed PK lookup
  // on whichever id is present, run inside `withSystemDbAccessContext` (same
  // as the precedent) since `users` is an RLS-forced dual-axis table and a
  // contextless read DENIES rather than bypassing — any id that isn't a
  // users row degrades to NULL on both columns rather than aborting the
  // dispatch.
  //
  // Single probe for both columns: every real caller passes the SAME id for
  // triggeredBy and createdBy (or supplies only one — automation's raw
  // command action has no execution row and so no triggeredBy at all), so
  // one lookup on whichever is present settles both writes. `createdBy` is
  // preferred as the probe candidate since it is the one that always reaches
  // queueCommand.
  //
  // #4299: the probe must ESCAPE the caller's context before opening the
  // system one. `withDbAccessContext` short-circuits when a store already
  // exists, so `withSystemDbAccessContext` on its own is a no-op inside a
  // request — the "system" probe silently inherits the caller's scope. Under
  // the org-scoped, user-less context `dbAccessContextFromAuth` builds for an
  // `ai_agent` principal, a partner-level human (`users.org_id IS NULL`)
  // matches NO branch of the RLS SELECT policy on `users` (partner access is
  // not granted to an org-scoped caller, the org branch is skipped on a NULL
  // `org_id`, and `breeze_current_user_id()` is null), so the probe reads zero
  // rows and degrades a REAL human to NULL on both columns. This path is
  // FK-safe, so that damage is silent — no 23503, just attribution quietly
  // lost. `runOutsideDbContext` clears both stores, which is what lets the
  // nested `withSystemDbAccessContext` open a genuinely fresh system-scoped
  // transaction. Mirrors the fix shipped for `resolveCommandCreatedBy` in
  // commandQueue.ts (#4292); note the directly-imported `runOutsideDbContext`
  // is used, never `db.runOutsideDbContext` (the `db` proxy delegates to the
  // active transaction, which has no such method).
  //
  // #13624: the same system context also answers the delivery-time requester
  // authority question for `createdBy` (scriptRequesterAuthority.ts) — the
  // rule `scriptCommandRevalidation.ts` applies to this command's
  // `created_by` before it is handed to the agent. A requester it would
  // cancel for is refused HERE, before the execution or command row exists.
  // Only a real `createdBy` is asked: a degraded id becomes `created_by =
  // NULL`, which delivery does not revalidate, and a dispatch with no
  // requester (automation, monitors, system work) is never refused by it.
  const actorCandidateId = input.createdBy ?? input.triggeredBy ?? null;
  const actorProbe = actorCandidateId
    ? await runOutsideDbContext(() =>
        withSystemDbAccessContext(async () => {
          const [userRow] = await db
            .select({ id: users.id })
            .from(users)
            .where(eq(users.id, actorCandidateId))
            .limit(1);
          if (!userRow) return { isRealUser: false, requesterOutsideAuthority: false };
          const requesterOutsideAuthority = input.createdBy
            ? (await devicesOutsideRequesterScriptAuthority(db, input.createdBy, [device])).size > 0
            : false;
          return { isRealUser: true, requesterOutsideAuthority };
        }),
      )
    : { isRealUser: true, requesterOutsideAuthority: false };
  if (actorProbe.requesterOutsideAuthority) {
    return { ok: false, code: REQUESTER_NO_SCRIPT_AUTHORITY_REASON, error: REQUESTER_NO_SCRIPT_AUTHORITY_MESSAGE };
  }
  const actorIsRealUser = actorProbe.isRealUser;
  const safeTriggeredBy = actorIsRealUser ? input.triggeredBy ?? null : null;
  const safeCreatedBy = actorIsRealUser ? input.createdBy ?? null : null;
  // Attribution for a degraded id survives in the execution record's
  // `parameters` sidecar (below) — never on the users-FK column itself.
  const degradedActorId = actorIsRealUser ? null : actorCandidateId;
  if (degradedActorId) {
    // #5022 W01: the mirror of `resolveCommandCreatedBy`'s degrade warning.
    // The probe is right to degrade (these columns are users FKs), but the
    // drop used to be observable only in the `$actor` sidecar inside the
    // execution's `parameters` jsonb. Log it once so a lane that loses the
    // sidecar too is visible in Postgres/app logs rather than only in a row
    // nobody reads.
    const hasAiOrigin = Boolean(input.aiOrigin);
    console.warn('[scriptDispatch] triggered_by/created_by degraded to NULL: actor is not a users row', {
      degradedActorId,
      deviceId: device.id,
      hasAiOrigin,
      aiInitiatorKind: input.aiOrigin?.kind ?? null,
    });
    // `hasAiOrigin: false` means this is NOT the expected ai_agent/synthetic-
    // principal degrade — mirrors resolveCommandCreatedBy's own branch in
    // commandQueue.ts. A plain user id that does not resolve to a users row
    // is anomalous enough to want triage, not just a log line.
    if (!hasAiOrigin) {
      captureException(
        new Error('[scriptDispatch] triggered_by/created_by degraded to NULL for a non-AI dispatch: candidate actor id does not resolve to a users row'),
      );
    }
  }

  let executionId: string | null = null;
  if (source.kind === 'saved' || source.kind === 'proposal') {
    const [execution] = await db
      .insert(scriptExecutions)
      .values(buildExecutionValues({
        device,
        source,
        runAs,
        // #3409 PR3 P4: the CALLER's raw parameters, never the resolved map.
        // A resolved bound value must not be persisted — in PR4 that would
        // mean writing a resolved SECRET into execution history, exactly the
        // leak the out-of-band delivery channel exists to prevent. What IS
        // persisted alongside is an identity-only binding descriptor
        // (`{key, source, variableId?, ownerScope?, version?}`), so history
        // can answer "which variable fed this run" without carrying what it
        // was worth.
        parameters: buildExecutionParameters(parameters, parameterBindings, degradedActorId),
        triggerType: input.triggerType,
        trigger: input.trigger,
        safeTriggeredBy,
        targetSessionId: input.targetSessionId ?? null,
        provenance: input.provenance,
        aiOrigin: input.aiOrigin,
        monitorId: input.monitorId,
      }) as typeof scriptExecutions.$inferInsert)
      .returning({ id: scriptExecutions.id });
    if (!execution) {
      return { ok: false, code: 'insert_failed', error: 'Failed to create execution' };
    }
    executionId = execution.id;
  }

  // Discards a pending execution row that would otherwise be orphaned —
  // stuck 'pending' with no command for the reaper to later mislabel
  // 'timeout' (the #3162 failure mode, mirrors the old
  // discardQueuelessExecution in automationRuntime). Used on BOTH the
  // queueCommand-throws path and the queueCommand-resolves-falsy path: only
  // one of those raises, so a catch block alone used to miss the other.
  // `.returning` + a 0-row warning restores the diagnostic the old
  // discardQueuelessExecution had: a 0-row delete here means the row wasn't
  // 'pending' anymore for some other reason, which is worth knowing about.
  // The delete itself is wrapped in its own try/catch: a transient DB error
  // here must never replace or mask the ORIGINAL failure the caller is about
  // to see/return.
  const discardPendingExecution = async (reason: string) => {
    if (!executionId) return;
    try {
      const deleted = await withDbTransactionIfHeld(() => db
        .delete(scriptExecutions)
        .where(and(eq(scriptExecutions.id, executionId), eq(scriptExecutions.status, 'pending')))
        .returning({ id: scriptExecutions.id }));
      if (deleted.length === 0) {
        console.warn(
          '[scriptDispatch] execution row was not pending at discard time; leaving it alone',
          { executionId, deviceId: device.id, reason },
        );
      }
    } catch (cleanupErr) {
      console.error(
        '[scriptDispatch] failed to discard pending execution row',
        { executionId, deviceId: device.id, reason, error: cleanupErr },
      );
      captureException(cleanupErr);
    }
  };

  let payload: Record<string, unknown>;
  let command: Awaited<ReturnType<typeof queueCommand>>;
  let stage: 'payload build' | 'queueCommand' = 'payload build';
  let restorePoint: RestorePointRequestBlock | null = null;
  try {
    // Payload build lives inside this guarded region (not after it) so a seal
    // failure — #3409 PR4a made the 'script' entry real — also discards the
    // pending execution row instead of orphaning it.
    //
    // The secret envelope's AAD binds the command id, so the id must exist
    // BEFORE encryption. Reserving it here (rather than reading it back from
    // the insert) is what keeps encryption inside this guarded region.
    // Live since PR4c-2: `secretEnv` is set for `tenantSecret` parameters and
    // sealed here into `secretEnvEnvelope`; without one this is a passthrough.
    const reservedCommandId = randomUUID();
    // #4609 W05: the System Restore checkpoint decision, resolved inside this
    // guarded region so a resolution failure also discards the pending
    // execution row. Stamped BEFORE encryption; the block carries no secret
    // material and the encryptor passes it through untouched. Null (no
    // policy, toggle off, non-Windows) adds no key at all.
    restorePoint = await buildRestorePointRequest({
      deviceId: device.id,
      orgId: device.orgId,
      osType: device.osType,
      trigger: 'script',
      label: source.kind === 'saved' ? `run script ${source.script.name}`
        : source.kind === 'proposal' ? 'run reviewed script'
          : 'run command',
      deviceCommandId: reservedCommandId,
      scriptExecutionId: executionId,
    });
    payload = encryptSensitivePayloadFields('script', {
      scriptId: payloadScriptId,
      ...(executionId ? { executionId } : {}),
      ...(input.batchId ? { batchId: input.batchId } : {}),
      language,
      content,
      // #3409 PR2 Task 7: canonicalize to strings ONCE, here, at the single
      // dispatch chokepoint — the agent's wire type is `map[string]string`
      // (agent/internal/executor/executor.go:39) and silently drops any
      // non-string value (agent/internal/heartbeat/handlers_script.go:37-43).
      // Every ingress (route, mobile, automation, AI tools, script builder,
      // remediation suggestions) funnels through here, so this is the one
      // place that guarantees the wire form regardless of caller.
      // #3409 PR3: the RESOLVED map (caller runtime values + server-resolved
      // bound values) — the only place a resolved value is ever allowed to
      // exist. For a script with no parameter definitions this is the
      // caller's map unchanged, i.e. exactly PR2's behaviour.
      parameters: canonicalizeScriptParameters(resolvedParameters),
      // #3409 PR4c-2: resolved `tenantSecret` values, deliberately OUTSIDE
      // `parameters` (which the agent substitutes into the script text and
      // mirrors as BREEZE_PARAM_*). `encryptSensitivePayloadFields` consumes
      // this key and replaces it with the sealed `secretEnvEnvelope` string,
      // so no plaintext secret is ever stored on the command row. The key is
      // omitted entirely when there are none — the seal path is opt-in.
      ...(hasSecrets ? { secretEnv } : {}),
      timeoutSeconds,
      runAs,
      // #5129. Omitted when empty so the wire stays identical to pre-#5129 for
      // every script that acknowledges nothing — and an absent key is what the
      // agent already treats as fail-closed.
      ...(acknowledgedSecurityPatterns.length > 0 ? { acknowledgedSecurityPatterns } : {}),
      ...(input.targetSessionId != null ? { targetSessionId: input.targetSessionId } : {}),
      ...restorePointPayloadField(restorePoint),
    }, { commandId: reservedCommandId, deviceId: device.id });
    stage = 'queueCommand';
    command = await queueCommand(device.id, 'script', payload, safeCreatedBy ?? undefined, {
      commandId: reservedCommandId,
      // #5128: the DELIVERY deadline. Before this, a script queued for an
      // offline laptop was reaped after ~10 min by its own 300 s EXECUTION
      // timeout, even though the UI promised "the run will wait until it
      // reconnects".
      deliverBy,
      submittedOrgId: device.orgId,
      // #5022 W01: the script's own command row carries the origin too, so a
      // reader of device_commands alone can still answer "who decided this" --
      // but NOT a second audit row, ONLY when the `ai.script.executed` write
      // below will actually fire. That write is gated on `executionId`
      // (`source.kind === 'saved' || 'proposal'`); a `source.kind === 'raw'`
      // dispatch never gets an execution row, so suppressing here
      // unconditionally would leave it with ZERO `ai.` audit rows, breaking
      // the one-`ai.`-row-per-mutation invariant W02's Overview count
      // depends on. Fall back to commandQueue's own `ai.command.executed`
      // write for that case by only suppressing when we know the other write
      // will happen.
      ...(input.aiOrigin
        ? { aiOrigin: input.aiOrigin, suppressAiCommandAudit: Boolean(executionId) }
        : {}),
    });
  } catch (err) {
    await discardPendingExecution(`${stage} threw`);
    await discardRestorePointRequest(restorePoint);
    throw err;
  }
  if (!command) {
    await discardPendingExecution('queueCommand returned no row');
    await discardRestorePointRequest(restorePoint);
    return { ok: false, code: 'insert_failed', error: 'Failed to create command' };
  }

  // Claim → claim-time secret gate → JIT decrypt → WS send → mark running.
  // Runs inline for an ordinary dispatch, or later through `deliver()` for a
  // `deferDelivery` one (#3445).
  const commandId = command.id;
  const deliverPayload = payload;
  const deliverNow = async (): Promise<
    | Extract<DispatchScriptResult, { ok: false }>
    | { ok: true; delivered: boolean; deliveryOutcome: ScriptDeliveryOutcome; executedAt: Date | null }
  > => {
    let delivered = false;
    let executedAt: Date | null = null;
    let deliveryOutcome: ScriptDeliveryOutcome = 'no_agent';
    if (device.agentId) {
      const claimed = await claimPendingCommandForDelivery(commandId);
      if (claimed.status === 'cancelled') {
        return { ok: false, code: 'delivery_cancelled_recorded', error: cancelledCommandError(claimed.reason) };
      }
      if (claimed.status === 'claimed') {
        // #3409 PR4c-2: the immediate-send path claims the command itself and
        // hands it straight to the WS, bypassing
        // `prepareClaimedCommandsForDelivery` — so the claim-time gate has to
        // run HERE too, or a device whose agent lost the capability between the
        // preflight above and this claim would receive the script with the
        // credential unset. Only the secret-bearing path pays for it.
        //
        // A `[]` return means the gate already drove the command AND its
        // execution row terminal: do not send, and do NOT release the claim
        // back to pending (an incapable agent would just re-claim it).
        //
        // The gate's own try/catch covers only its writes — the capability
        // SELECT (and its multi-device contract-violation throw) propagates
        // out of here. Left bare that would escape AFTER
        // `claimPendingCommandForDelivery` already flipped the row to 'sent',
        // 500 the caller, and abort a large fan-out mid-run. So a throw fails
        // CLOSED (never decrypt, never send) and returns a per-device refusal
        // so the fan-out continues — but under its OWN code
        // ('secret_gate_unavailable'), not the capability one: nothing was
        // written on that path, and the agent may be perfectly current. The
        // command row is deliberately LEFT 'sent' with its envelope intact for
        // the stale-command reaper to strip — this path cannot know whether the
        // gate's terminal write landed, and writing over it blind could clobber
        // a row something else already moved.
        // `false` = deliver; a code = refuse with it. Distinct values because
        // the two refusals differ in whether rows were already written.
        let gated: false | 'agent_upgrade_required_recorded' | 'secret_gate_unavailable' = false;
        if (hasSecrets) {
          try {
            // Own system context: a no-op when a caller's context is already
            // held (the immediate path), and the write's context when deliver()
            // runs after the caller committed (#3445).
            const survivors = await withSystemDbAccessContext(() => failClaimedSecretCommandsForUnsupportedAgent([
              {
                id: commandId,
                type: 'script',
                deviceId: device.id,
                payload: deliverPayload,
                executedAt: claimed.executedAt,
              },
            ]));
            gated = survivors.length === 0 ? 'agent_upgrade_required_recorded' : false;
          } catch (gateErr) {
            // ids only — never the payload, sealed or otherwise.
            console.error('[scriptDispatch] secret claim gate threw; refusing delivery', {
              commandId,
              deviceId: device.id,
              executionId,
              error: gateErr instanceof Error ? gateErr.message : String(gateErr),
            });
            captureException(gateErr);
            // NOT the capability refusal: this branch wrote nothing, and the
            // agent may be perfectly current. A distinct code keeps it out of
            // DISPATCH_CODES_ALREADY_RECORDED (so the device still gets its
            // failure row) and off the "go upgrade your agent" remediation.
            gated = 'secret_gate_unavailable';
          }
        }
        if (gated) {
          return gated === 'agent_upgrade_required_recorded'
            ? { ok: false, code: gated, error: AGENT_UPGRADE_REQUIRED_MESSAGE }
            : { ok: false, code: gated, error: SECRET_GATE_UNAVAILABLE_MESSAGE };
        }
        const deliverable = decryptCommandForDelivery({
          id: commandId,
          type: 'script',
          deviceId: device.id,
          payload: deliverPayload,
        });
        // #4142: through the relay facade, which never rejects by contract and
        // answers for an agent on another instance. delivered -> as before;
        // uncertain -> the frame may be out, so KEEP the claim (never release,
        // never retry) and let the agent's result or the reaper settle it;
        // not_delivered -> hand the claim back, as the old `false` did.
        let disposition: 'delivered' | 'uncertain' | 'not_delivered' = 'not_delivered';
        if (deliverable) {
          try {
            // #8318 §6.4: to the agent_id read IN the claim, not `device.agentId`
            // read before it (a reattach or re-enroll may have committed since).
            disposition = dispatchDisposition(
              await dispatchCommandToAgent(claimed.agentId, toAgentCommandFrame(deliverable)),
            );
          } catch (sendErr) {
            // Contract violation (the facade never rejects). The frame may
            // already be on the wire, so releasing the claim could let a second
            // delivery race the first: KEEP the claim, report, and propagate.
            // The row stays 'sent'; the agent's result or the stale reaper
            // settles it.
            console.error('[scriptDispatch] relay facade rejected; keeping the delivery claim', {
              commandId,
              deviceId: device.id,
              error: sendErr instanceof Error ? sendErr.message : String(sendErr),
            });
            captureException(sendErr);
            throw sendErr;
          }
        }
        if (disposition === 'delivered') {
          delivered = true;
          deliveryOutcome = 'sent';
          executedAt = claimed.executedAt;
          if (executionId) {
            // Guarded on pending: a fast agent can already have driven the row
            // terminal (see handleScriptResult in services/commandResultHandlers.ts).
            // Same context rule as the secret gate above.
            //
            // The command is already on the wire, so a failure here is
            // bookkeeping, not a delivery failure: report it and still return
            // `delivered`. The agent's result closes the row either way —
            // handleScriptResult's CAS accepts `pending` too.
            const runningAt = claimed.executedAt;
            const runningExecutionId = executionId;
            try {
              await withSystemDbAccessContext(() => db
                .update(scriptExecutions)
                .set({ status: 'running', startedAt: runningAt })
                .where(and(eq(scriptExecutions.id, runningExecutionId), eq(scriptExecutions.status, 'pending'))));
            } catch (runningErr) {
              console.error('[scriptDispatch] failed to mark a delivered execution running', {
                commandId,
                executionId: runningExecutionId,
                error: runningErr instanceof Error ? runningErr.message : String(runningErr),
              });
              captureException(runningErr);
            }
          }
        } else if (disposition === 'uncertain') {
          // The relay could not tell us whether the frame reached the agent.
          // Not delivered as far as we can report, not failed either: the claim
          // stays (no release, no retry) and the execution is NOT stamped
          // running. The agent's result (handleScriptResult accepts
          // pending/queued/running) or the stale reaper settles it.
          deliveryOutcome = 'indeterminate';
        } else {
          // We had a claimed command and a connected agent and still failed to
          // reach it — operationally different from the normal "no agent
          // connected, queued for later" case, so this is worth a log line.
          deliveryOutcome = deliverable ? 'send_failed' : 'decrypt_failed';
          console.warn('[scriptDispatch] failed to deliver claimed command to connected agent', {
            commandId,
            deviceId: device.id,
            deliveryOutcome,
          });
          await releaseClaimedCommandDelivery(commandId, claimed.executedAt);
        }
      } else {
        deliveryOutcome = 'claim_lost';
      }
    }
    return { ok: true, delivered, deliveryOutcome, executedAt };
  };

  const settle = (
    attempt: Awaited<ReturnType<typeof deliverNow>>,
  ): DispatchScriptResult => (attempt.ok
    ? {
      ok: true,
      commandId,
      executionId,
      delivered: attempt.delivered,
      deliveryOutcome: attempt.deliveryOutcome,
      executedAt: attempt.executedAt,
      deliverBy,
      ignoredParameters,
      runAs,
      targetSessionId: input.targetSessionId ?? null,
    }
    : attempt);

  let immediate: DispatchScriptResult | null = null;
  if (!input.deferDelivery) {
    immediate = settle(await deliverNow());
    if (!immediate.ok) return immediate;
  }

  // #5022 / W05: an AI-authored (proposal-backed) run writes its own audit
  // row here, sourced ONLY from the same `provenance` snapshot that
  // `buildExecutionValues` just wrote onto this execution's
  // approval_method/review_risk_tier/review_summary columns above (line
  // ~855) — never a live join to script_proposals, and deliberately not a
  // re-read of script_executions either (that would just re-fetch the same
  // values this function already holds, and would collide with every
  // existing proposal-dispatch test's own `db.select` mock). This is why the
  // device activity feed that reads this row back (W05 Task 3) survives
  // erasure of the source proposal. Fire-and-forget like every other
  // createAuditLogAsync caller: a lost audit row must never fail the dispatch
  // that already succeeded.
  // #5022 W01: the gate is widened from "proposal-backed" to "proposal-backed
  // OR AI-initiated", so an AI-run LIBRARY script is audited too -- the case
  // that made an assistant-run saved script indistinguishable from a human one
  // on the device page.
  if (executionId && (source.kind === 'proposal' || input.aiOrigin)) {
    // Actor type and id BOTH derive from the AUTHENTICATED PRINCIPAL, never
    // from authorship. (#5022 W01: the previous version read actorType off
    // source.proposal.authorKind while actorId came from the invoker, so an
    // AI-AUTHORED script hand-run by a human wrote actor_type='ai_agent'
    // against a HUMAN user id.) Authorship is a separate fact and now lives in
    // `details.authorKind`. Tool catalog W04 (#5219), Decision 16: the shared
    // mapping makes a flow origin system automation carrying its run.
    const humanActorId = safeCreatedBy ?? safeTriggeredBy;
    const actor = input.aiOrigin
      ? aiOriginAuditActor(input.aiOrigin, { agentActorId: input.principalActorId, humanActorId })
      : {
        actorType: 'user' as const,
        actorId: humanActorId ?? SYSTEM_ACTOR_ID,
        initiatedBy: 'ai' as const,
        originDetails: aiOriginColumns(undefined),
      };
    void createAuditLogAsync({
      trigger: input.trigger,
      orgId: device.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: 'ai.script.executed',
      resourceType: 'device',
      resourceId: device.id,
      resourceName: device.hostname,
      initiatedBy: actor.initiatedBy,
      result: 'dispatched',
      details: {
        executionId,
        commandId: command.id,
        proposalId: source.kind === 'proposal' ? source.proposal.id : null,
        sourceKind: source.kind === 'proposal' ? 'proposal' : 'library',
        // Authorship — who WROTE the script — kept, but as its own field
        // rather than laundered into actor_type.
        authorKind: source.kind === 'proposal' ? source.proposal.authorKind : null,
        // `resourceId` is already device.id (what the events feed's resource
        // arm indexes); `deviceId` is set as well so the feed's details arm can
        // also find it.
        deviceId: device.id,
        ...actor.originDetails,
        approvalMethod: input.provenance?.approvalMethod ?? null,
        reviewRiskTier: input.provenance?.reviewRiskTier ?? null,
        reviewSummary: input.provenance?.reviewSummary ?? null,
      },
    });
  }

  if (immediate) return immediate;
  // Deferred (#3445): the rows exist but nothing has been attempted. The AI
  // audit row above is written now rather than after delivery (#7103: the AI
  // run_script paths defer too). Its `result: 'dispatched'` means "the command
  // exists", which is true from here on whether or not the send succeeds.
  return {
    ok: true,
    commandId,
    executionId,
    delivered: false,
    deliveryOutcome: 'deferred',
    executedAt: null,
    deliverBy,
    ignoredParameters,
    runAs,
    targetSessionId: input.targetSessionId ?? null,
    deliver: async () => settle(await deliverNow()),
  };
}

// #3826 Wave 4A Task 3: reserved sidecar key for the users-FK probe-and-degrade
// above. Same rationale as EXECUTION_PARAMETER_BINDINGS_KEY (no migration, no
// new column) — `$` can never start a real parameter name, so this can never
// collide with caller-supplied data. Written ONLY when the probe actually
// degraded an id, so a real-user dispatch never gains this key.
const EXECUTION_PARAMETER_ACTOR_KEY = '$actor';

/**
 * The value written to `script_executions.parameters` — the caller's raw
 * parameters, plus the binding descriptors under a reserved `$bindings` key
 * when there are any (#3409 PR3 P4), plus a reserved `$actor` key when the
 * users-FK probe above degraded `triggeredBy`/`createdBy` to NULL (#3826 Wave
 * 4A Task 3) — attribution for the agent that actually ran this survives here
 * instead of on the users-FK column.
 *
 * The descriptors ride INSIDE the existing jsonb rather than in a new sibling
 * column because PR3 ships no migration: `script_executions` carries an
 * `org_id`, so a new column would also have to be classified in
 * `CORE_TENANT_EXPORT_POLICY` (the registration step this repo has shipped
 * bugs on five times), and a `jsonb` column would land in `excludedOpen`
 * anyway. `$` can never start a parameter name
 * (`SCRIPT_PARAMETER_KEY_PATTERN`), so the reserved key cannot collide with a
 * real one; when there are no bindings and no degraded actor, the stored
 * value is byte-identical to what PR2 wrote.
 */
/**
 * The `script_executions` values for one dispatch.
 *
 * Snapshot columns (`language`, `timeout_seconds`, `content_digest`) are
 * written for BOTH kinds, not just proposals. That is the whole point of the
 * change: the stale reaper INNER JOINed `scripts` for `timeout_seconds`
 * (staleCommandReaper.ts), so a parentless row was previously impossible.
 * Filling the snapshot for library runs too means the readers can stop joining
 * altogether instead of carrying two code paths forever.
 */
function buildExecutionValues(input: {
  device: { id: string; orgId: string };
  source: ScriptDispatchSource;
  runAs: 'system' | 'user' | 'elevated';
  /** Already shaped by buildExecutionParameters (raw caller map + sidecar). */
  parameters?: unknown;
  triggerType?: DispatchScriptInput['triggerType'];
  trigger?: RemediationTrigger;
  safeTriggeredBy?: string | null;
  targetSessionId?: number | null;
  provenance?: ScriptDispatchProvenance;
  aiOrigin?: AiOriginRef;
  monitorId?: string;
}): Record<string, unknown> {
  const { device, source, provenance } = input;
  const isProposal = source.kind === 'proposal';
  const script = source.kind === 'saved' ? source.script : null;
  // The head version id for a library run, so the execution says exactly
  // which immutable definition ran (W01a cut it). Resolved as a subquery on
  // the row's own `scripts.version` (the same predicate as headScriptVersion)
  // rather than a second round trip before the insert.
  const headVersionId = script
    ? sql`(SELECT sv.id FROM script_versions sv WHERE sv.script_id = ${script.id} AND sv.version = ${script.version ?? null})`
    : null;

  return {
    sourceKind: isProposal ? 'proposal' : 'library',
    scriptId: script?.id ?? null,
    proposalId: isProposal ? source.proposal.id : null,
    // Child rows always take the DEVICE's org (partner-wide fan-out rule).
    deviceId: device.id,
    orgId: device.orgId,
    triggeredBy: input.safeTriggeredBy ?? null,
    triggerType: input.triggerType ?? 'manual',
    triggerKind: input.trigger?.kind ?? null,
    triggerRefId: input.trigger?.refId ?? null,
    triggerKey: input.trigger?.key ?? null,
    // #5291 W04 — the `script` monitor this run is a probe for, or NULL for
    // every non-monitor dispatch.
    monitorId: input.monitorId ?? null,
    ...(source.kind === 'saved' && source.automationRunId
      ? { automationRunId: source.automationRunId }
      : {}),
    // A proposal has no parameter contract (its digest pins literal content),
    // so nothing is ever persisted for it.
    parameters: isProposal ? null : (input.parameters ?? null),
    // #4888 — stamp the RESOLVED run context onto the execution row so
    // history can answer "SYSTEM or the logged-in user?" without reading
    // the (sanitised, independently reaped) command payload.
    runAs: input.runAs,
    targetSessionId: input.targetSessionId ?? null,
    status: 'pending',
    // --- snapshot ---
    language: isProposal ? source.proposal.language : script!.language,
    timeoutSeconds: isProposal ? source.proposal.timeoutSeconds : script!.timeoutSeconds,
    contentDigest: isProposal ? source.proposal.contentDigest : sha256Content(script!.content),
    // --- provenance ---
    scriptVersionId: provenance?.scriptVersionId ?? headVersionId,
    reviewId: provenance?.reviewId ?? null,
    approvedBy: provenance?.approvedBy ?? null,
    approvalMethod: provenance?.approvalMethod ?? null,
    reviewRiskTier: provenance?.reviewRiskTier ?? null,
    reviewSummary: provenance?.reviewSummary?.slice(0, 600) ?? null,
    // --- AI origin attribution (#5022 W01) ---
    // Always all three keys, explicitly NULL when absent: an omitted key would
    // be dropped by Drizzle, which is "unattributed by omission".
    ...aiOriginColumns(input.aiOrigin),
  };
}

export const __testOnly = { buildExecutionValues };

function buildExecutionParameters(
  callerParameters: Record<string, unknown>,
  bindings: ScriptParameterBindingDescriptor[],
  degradedActorId: string | null,
): Record<string, unknown> {
  let result = callerParameters;
  if (bindings.length > 0) {
    result = { ...result, [EXECUTION_PARAMETER_BINDINGS_KEY]: bindings };
  }
  if (degradedActorId) {
    result = {
      ...result,
      [EXECUTION_PARAMETER_ACTOR_KEY]: { actorType: 'ai_agent', actorId: degradedActorId },
    };
  }
  return result;
}

/**
 * Load the two builtin values that are not columns on the device row.
 * `org.id`, `site.id` and `device.hostname` come off the widened device
 * projection for free; only `org.name` / `site.name` cost a query, and
 * {@link builtinNameContextNeeds} keeps both queries off the path for every
 * script that doesn't bind them — which is all of them today.
 *
 * Runs in the caller's ambient DB context deliberately: the caller was
 * already authorized to dispatch to this device, so an org-scoped request
 * transaction can read its own org/site, and the system-context callers
 * (automation worker, AI tools) are unconstrained. No context escape is
 * needed or wanted here.
 */
async function loadBuiltinNameContext(
  definitions: unknown,
  device: Pick<typeof devices.$inferSelect, 'orgId' | 'siteId'>,
): Promise<SourcedParameterNameContext> {
  const needs = builtinNameContextNeeds(definitions);
  if (!needs.orgName && !needs.siteName) return {};

  const context: SourcedParameterNameContext = {};
  if (needs.orgName) {
    const [org] = await db
      .select({ name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, device.orgId))
      .limit(1);
    context.orgName = org?.name ?? null;
  }
  if (needs.siteName && device.siteId) {
    const [site] = await db
      .select({ name: sites.name })
      .from(sites)
      .where(eq(sites.id, device.siteId))
      .limit(1);
    context.siteName = site?.name ?? null;
  }
  return context;
}
