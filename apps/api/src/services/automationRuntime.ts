import { randomBytes, randomUUID } from 'crypto';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { WebhookDeliveryRepeatedError, runOfWebhookDelivery, type AutomationWebhookDelivery } from './automationWebhookDelivery';
import { switchedConvertedAutomationCondition } from './flows/conversion/claims';
import { automationActionSchema, CRON_MAX_LENGTH, scriptParametersSchema, alertTriggerKey, buildTriggerKey, interpolateAlertTemplate, isFiveFieldCron, type AutomationRunSkipReason, type RemediationTrigger, type DeploymentTargetConfig } from '@breeze/shared';
import { db, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../db';
import { AutomationValidationError } from './automationValidationError';
import {
  automationActionResults,
  automations,
  automationResourceBindings,
  automationRuns,
  automationRunDeviceResults,
  configPolicyAutomations,
  configPolicyEffectiveFeatureLinks,
  configurationPolicies,
  deviceGroups as deviceGroupsTable,
  devices,
  notificationChannels,
  organizations,
  scriptExecutions,
  scripts,
} from '../db/schema';
import type { NotificationChannelWithConfig } from './notificationChannelConfig';
import { resolveDeploymentTargets } from './deploymentEngine';
import { readExecutionGroupMembers, storedGroupIdsForDevices } from './executionGroupMembers';
import { resolveDeploymentTargetsWithWarnings } from './deploymentTargetResolver';
import { refusedFilterFieldsReason, refusedTargetFilterFields } from './targetFilterRefusal';
import { checkLegacyConditionGroups, legacyConditionGroupIds } from './automationRuntimeConditionGroups';
import { isDeploymentTargetConfig, isEffectiveTargetCondition, triggerTargetDeviceIds } from './automationTargetShape';
import { NO_MEMBERS_WARNING, resolvePartnerAutomationGroupTargets } from './automationRuntimePartnerGroups';
import { canAccessSite, type UserPermissions } from './permissions';
import { dispatchScriptToDevice, type DispatchScriptResult } from './scriptDispatch';
import { deliveryTtlMs, type OfflinePolicy } from './commandOfflinePolicy';
import { loadTenantVariableScope, type TenantVariableScope } from './tenantVariableResolution';
import { scriptNeedsVariableScope } from './sourcedParameters';
import { publishEvent } from './eventBus';
import { createAutomationStyleAlert } from './alertCreation';
import { captureException } from './sentry';
import {
  createAndEnqueueAgentRun,
  type AgentRunSkipReason,
  type CreateAgentRunInput,
  type CreateAgentRunResult,
} from './aiAgents/runService';
import { attachProvenFixes, hasAttachableProvenFix } from './fixMemory/attach';
import { inSystemDbContext } from './outcomeProbes';
import { resolveAlertCategory } from './aiAgents/patchWorkClassifier';
// Type-only: the module itself stays a lazy import in executeDeploySoftwareActions.
import type { CreateSoftwareDeploymentResult, SoftwareInstallDeliveryReport } from './softwareDeployment';
import {
  getEmailRecipients,
  sendEmailNotification,
  sendWebhookNotification,
} from './notificationSenders';
import {
  AutomationReferenceAuthorizationError,
  resolveOwnedAutomationReferences,
  type AutomationReferenceOwner,
  type ResolvedAutomationReferences,
} from './automationReferenceAuthorization';
import {
  claimAutomationActionDispatch,
  claimAutomationActionDispatches,
  readAutomationActionState,
  claimAutomationFailureNotification,
  skipLaterAutomationActionsInDispatch,
  failPendingAutomationActions,
  recordAutomationActionDispatch,
  reconcileAutomationRun,
  seedAutomationActionResults,
  stampClaimedAutomationActionOutcome,
  type AutomationActionLedgerState,
} from './automationActionResults';
import {
  assertRunNotCancelled,
  assertRunNotFinished,
  isRunCancelledError,
  RunCancelledError,
  RunFinishedError,
} from './automationRunCancellation';
import { notHoldingOrgCondition } from './unassignedPool/selectorPredicate';
import { targetDeviceIncarnationsSql } from './automationRunTargetIncarnations';
import { chunkRows } from '../utils/chunkRows';
import { isUnassignedPoolOrgType } from './unassignedPool/orgType';
import {
  AutomationTenantInactiveError,
  assertAutomationOwnerAcceptsWork,
  automationDevicesOfInactiveTenants,
  automationTargetsOfActiveTenants,
  TenantInactiveCommandRefusedError,
} from './tenantWorkEligibility';
// scriptCancellation is imported LAZILY (see cancelDispatchIfRunCancelled) for
// the same reason softwareDeployment is below: it pulls the command-queue /
// relay-facade import graph in at module load.
// softwareDeployment and softwareCurrency are imported lazily inside
// executeDeploySoftwareActions to avoid pulling the command-queue / relay-facade
// import graph into partial-mock test suites at module-load time.

const ALERT_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
/**
 * What a runner reports back to its caller (#3525 W05 added `cancelled`).
 * `skipped` (#9900 A1a) is never computed by a runner; it is here because a
 * run that is already over reports its stored status (`terminalRunOutcome`).
 */
export type AutomationRunOutcomeStatus = 'running' | 'completed' | 'failed' | 'partial' | 'cancelled' | 'skipped';
type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type AutomationOwnerAxes = { orgId: string | null; partnerId: string | null };

function withAutomationRuntimeDb<T>(fn: () => Promise<T>): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn));
}

function recordAutomationRuntimeActionDispatch(
  input: Parameters<typeof recordAutomationActionDispatch>[0],
): Promise<boolean> {
  // Runtime callers can be invoked beneath a request/test transaction. Keep
  // action-result locks and reconciliation publications out of that ambient
  // transaction, just like the action-side writes they describe.
  return withAutomationRuntimeDb(() => recordAutomationActionDispatch(input));
}

/**
 * #3525 W05 — the dispatch fence, CHECK-BEFORE half.
 *
 * A cheap early exit, not the correctness guarantee: this runs on the pooled
 * `db`, so the `FOR SHARE` lock lives only for the length of this one
 * statement and is gone before the dispatch it guards begins. What it buys is
 * that a job for a run cancelled earlier does no work at all. The guarantee
 * that nothing is left RUNNING comes from `cancelDispatchIfRunCancelled`
 * below — see the header of `automationRunCancellation.ts`.
 *
 * Throws `RunCancelledError`. Every dispatch-side caller either returns
 * quietly on it or lets it reach `executeAutomationRun`'s handler — it must
 * NEVER be recorded as an action failure, because nothing failed.
 */
function assertRunNotCancelledInRuntime(runId: string): Promise<void> {
  return withAutomationRuntimeDb(() => assertRunNotCancelled(db, runId));
}

/**
 * What the compensating cancel achieved for ONE racing dispatch.
 *
 * Deliberately not a boolean. The caller writes a line into the run log that
 * an MSP tech reads, so "we asked" and "it stopped" and "we could not even
 * ask" must not collapse into one value — that is precisely the dishonesty
 * the whole cancellation design exists to prevent.
 */
type DispatchCompensation =
  /** No race: the run is live, or the dispatch produced nothing stoppable. */
  | 'not_needed'
  /** Nothing is running any more: retracted, already terminal, or recovered. */
  | 'settled'
  /** A `script_cancel` is queued. The device has NOT confirmed. Not stopped. */
  | 'requested'
  /** We could not even ask. The script may still be running on the device. */
  | 'failed';

/**
 * The other half of the fence.
 *
 * This is where the "nothing is left running" guarantee actually lives — NOT
 * in the `FOR SHARE` check above, whose lock is released before the dispatch
 * begins (it cannot be held across a command insert and a WebSocket send for
 * five devices at a time without pinning the pool). So on every dispatch there
 * is a window in which a cancel commits, its fan-out reads the executions
 * table, and only THEN this dispatcher's own execution row lands — invisible
 * to that sweep and running on the device.
 *
 * Re-reading the run after the dispatch has committed closes it, with no lock
 * needed: whichever of {the cancel's sweep, this re-read} runs second sees the
 * other's committed write. If the run is cancelled by now, the execution we
 * just created is stopped here instead.
 *
 * Delete this and the race reopens.
 */
async function cancelDispatchIfRunCancelled(
  runId: string,
  deviceId: string,
  result: ActionExecutionResult,
): Promise<DispatchCompensation> {
  // Only a script execution can be stopped after the fact, so only a dispatch
  // that produced one pays for the extra read. `execute_command` and
  // deployments have no agent-side stop at all — they are reported to the
  // operator as uncancellable instead (automationRunCancellation.ts).
  const executionId = 'scriptExecutionId' in result.outcome ? result.outcome.scriptExecutionId : undefined;
  if (!executionId) return 'not_needed';

  const cancelled = await withAutomationRuntimeDb(async () => {
    const [row] = await db
      .select({ status: automationRuns.status })
      .from(automationRuns)
      .where(eq(automationRuns.id, runId))
      .limit(1);
    return row?.status === 'cancelled';
  });
  if (!cancelled) return 'not_needed';

  try {
    const { cancelScriptExecution, deliverCancelCommand } = await import('./scriptCancellation');
    const outcome = await cancelScriptExecution({
      executionId,
      actorId: null,
      actorLabel: 'automation run cancellation',
    });
    switch (outcome.kind) {
      case 'cancelling':
        // POST-COMMIT delivery, same contract as every other cancel caller.
        if (!outcome.alreadyQueued) {
          await deliverCancelCommand(outcome.cancelCommandId, outcome.deviceId);
        }
        return 'requested';
      // Retracted is a server-side PROOF; the other two mean the execution
      // closed (or is closing) on its own evidence. Nothing is left running.
      case 'retracted':
      case 'recovered':
      case 'already_terminal':
      case 'idempotent':
        return 'settled';
      // The execution vanished, or has no paired script command. Absence is
      // not proof that nothing is running — fail loud.
      case 'not_found':
      case 'inconsistent':
        console.error('[automationRuntime] could not stop an execution dispatched into a cancelled run', {
          runId,
          deviceId,
          executionId,
          outcome: outcome.kind,
        });
        captureException(
          new Error(`automation cancel compensation refused: ${outcome.kind}`),
          undefined,
          { runId, deviceId, executionId },
        );
        return 'failed';
      default: {
        // A new CancelOutcome variant must be classified deliberately rather
        // than silently reported as a stop. This fails the build instead.
        const unhandled: never = outcome;
        throw new Error(`unhandled CancelOutcome kind: ${(unhandled as { kind: string }).kind}`);
      }
    }
  } catch (err) {
    // Losing the compensation must not turn a cancelled run into a thrown
    // BullMQ job — but it MUST be visible, because it is the one path that can
    // leave a script running after a cancel.
    console.error('[automationRuntime] failed to cancel an execution dispatched into a cancelled run', {
      runId,
      deviceId,
      executionId,
      error: err instanceof Error ? err.message : String(err),
    });
    captureException(err, undefined, { runId, deviceId, executionId });
    return 'failed';
  }
}

/** The run-log line for each compensation outcome. Never overstates. */
const DISPATCH_COMPENSATION_LOG: Record<
  Exclude<DispatchCompensation, 'not_needed'>,
  { level: LogLevel; message: string }
> = {
  settled: {
    level: 'warning',
    message: 'Action dispatched into a run that was cancelled; the execution was stopped',
  },
  requested: {
    level: 'warning',
    message: 'Action dispatched into a run that was cancelled; a stop was requested but the device has not confirmed it',
  },
  failed: {
    level: 'error',
    message: 'Action dispatched into a run that was cancelled and the stop could NOT be requested; the script may still be running on the device',
  },
};

/**
 * Ownership → org fan-out (#2133). An org-owned automation targets devices in
 * its own org; a partner-wide automation (orgId NULL) fans out to every org
 * under the owning partner. Returns [] when the owner resolves to no orgs —
 * i.e. zero target devices.
 *
 * `onlyOrgId` narrows the answer to that one org (when it is an owner org),
 * for a resolution restricted to one device of that org.
 */
async function automationOwnerOrgIds(
  automation: Pick<AutomationRow, 'orgId' | 'partnerId'>,
  onlyOrgId?: string,
): Promise<string[]> {
  if (automation.orgId) {
    return onlyOrgId === undefined || onlyOrgId === automation.orgId ? [automation.orgId] : [];
  }

  if (!automation.partnerId) {
    // The one-owner CHECK makes this unreachable; guard against bad legacy
    // data. Log loudly — the downstream symptom is "automation targets zero
    // devices and the run completes", a silent no-op.
    console.error(
      '[AutomationRuntime] automation has neither orgId nor partnerId — resolving zero target devices',
    );
    return [];
  }

  const orgRows = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(
      eq(organizations.partnerId, automation.partnerId),
      ne(organizations.type, 'quick_support'),
      notHoldingOrgCondition(),
      onlyOrgId === undefined ? undefined : eq(organizations.id, onlyOrgId),
    ));

  return orgRows.map((row) => row.id);
}

export type AlertSeverity = typeof ALERT_SEVERITIES[number];

export type AutomationTrigger =
  | {
      type: 'schedule';
      cronExpression: string;
      timezone: string;
    }
  | {
      type: 'event';
      eventType: string;
      filter?: Record<string, unknown>;
    }
  | {
      type: 'webhook';
      secret?: string;
      webhookUrl?: string;
    }
  | {
      type: 'manual';
    };

export type RunScriptAction = {
  type: 'run_script';
  scriptId: string;
  // #3409 PR2 Task 7: matches scriptParametersSchema's inferred value type —
  // canonicalized to strings once, downstream, at scriptDispatch.ts.
  parameters?: Record<string, string | number | boolean>;
  /**
   * Run-context override for this action. Absent = the script's saved default
   * (`executeRunScriptAction` resolves `action.runAs ?? script.runAs`).
   *
   * #4888 narrowed this from `… | string`: the automation form now exposes the
   * control, so an unrecognised value is a bug rather than a shape the type
   * has to keep representing. `normalizeAutomationActions` drops anything
   * outside the enum back to `undefined` — see the note there for why it
   * drops rather than throws.
   */
  runAs?: 'system' | 'user' | 'elevated';
  /**
   * #5128 W4 — what happens when the device is offline at dispatch time.
   * Absent means 'queue' (the shared validator defaults it), so a stored
   * action authored before this field existed queues like a new one.
   */
  whenOffline?: 'queue' | 'skip';
};

export type SendNotificationAction = {
  type: 'send_notification';
  notificationChannelId: string;
  title?: string;
  message?: string;
  severity?: AlertSeverity;
};

export type CreateAlertAction = {
  type: 'create_alert';
  alertSeverity: AlertSeverity;
  alertMessage: string;
  alertTitle?: string;
};

export type ExecuteCommandAction = {
  type: 'execute_command';
  kind?: 'restart_service';
  maxAttempts?: number;
  cooldownSeconds?: number;
  command: string;
  shell?: 'bash' | 'powershell' | 'cmd';
  /** #5128 W4 — see RunScriptAction.whenOffline. */
  whenOffline?: 'queue' | 'skip';
};

export type DeploySoftwareAction = {
  type: 'deploy_software';
  catalogId: string;
};

// AI agents wave 3d (#3824). No config by design — see the shared
// validator arm: the agent comes from automation.managedByAgentId and
// the device from the event-target binding.
export type AiTriageAction = {
  type: 'ai_triage';
};

export type AutomationAction =
  | RunScriptAction
  | SendNotificationAction
  | CreateAlertAction
  | ExecuteCommandAction
  | DeploySoftwareAction
  | AiTriageAction;

/**
 * AI agents wave 3d (#3824): what the triggering EVENT was, threaded from
 * processTriggerEvent through the queue into every action's execution context.
 * Only populated for managed automations (automations.managedByAgentId).
 */
export type AutomationTriggerContext = {
  alertId: string | null;
  eventId: string | null;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info' | null;
  ruleId: string | null;
};

// Normalization is the trust boundary for persisted action JSON. Keep the
// explicit name for authorization/storage callers while preserving the
// existing AutomationAction public type for runtime consumers.
export type NormalizedAutomationAction = AutomationAction;

export type NotificationTargets = {
  channelIds?: string[];
  emails?: string[];
};

type AutomationRow = typeof automations.$inferSelect;
type AutomationRunRow = typeof automationRuns.$inferSelect;

type LogLevel = 'info' | 'warning' | 'error';

type AutomationLogEntry = {
  timestamp: string;
  level: LogLevel;
  message: string;
  actionType?: string;
  actionIndex?: number;
  deviceId?: string;
  commandId?: string;
  alertId?: string;
  channelId?: string;
  details?: Record<string, unknown>;
};

// Defined in its own module (light callers extend it); re-exported here so
// every existing import and instanceof check sees the same class.
export { AutomationValidationError };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Narrows a stored `run_script` action's run context to the `script_run_as`
 * enum (#4888).
 *
 * DROPS rather than throws on an unrecognised value, deliberately.
 * `normalizeAutomationActions` is not only the write validator — it also runs
 * over ALREADY-STORED rows every time an automation EXECUTES:
 * `createAutomationRunRecord` (via `normalizeAutomationInput`) and
 * `executeConfigPolicyAutomationRun` both normalize the loaded row, and both
 * are driven by `jobs/automationWorker.ts` on the scheduled/event path (plus
 * the manual-trigger routes in `routes/automations.ts`). Throwing here would
 * therefore not reject a bad edit — it would take a live automation offline
 * mid-run over a value that has been forwarded harmlessly for as long as the
 * field has existed. Falling back to `undefined` means "the script's saved
 * default", which is the conservative outcome and exactly what an action with
 * no run context has always done.
 */
function asRunAs(value: unknown): 'system' | 'user' | 'elevated' | undefined {
  return value === 'system' || value === 'user' || value === 'elevated' ? value : undefined;
}

/**
 * #5128 W4. Mirrors `asRunAs`: an unrecognised stored value falls back to the
 * schema default rather than throwing mid-run. 'queue' is the conservative
 * fallback in the sense that matters here — the work is not silently dropped;
 * it waits for the device and expires on the delivery deadline.
 */
function asWhenOffline(value: unknown): 'queue' | 'skip' {
  return value === 'skip' ? 'skip' : 'queue';
}

/** Queue until the standard delivery deadline unless the action explicitly skips offline devices. */
function automationOfflinePolicy(whenOffline: 'queue' | 'skip' | undefined): OfflinePolicy {
  if (asWhenOffline(whenOffline) === 'skip') {
    return { kind: 'reject' };
  }
  return { kind: 'queue', deliverWithinMs: deliveryTtlMs('standard') };
}

/** #5128 W4 — the operator-facing string for a step waiting on an OFFLINE device. */
const QUEUED_OFFLINE_MESSAGE = 'Queued — device offline';

/**
 * #5128 W4 — the same, for a device we DID have a socket to and still failed to
 * reach ('claim_lost' / 'decrypt_failed' / 'send_failed'). The command is
 * queued either way, but telling a tech "device offline" about a device that is
 * plainly online sends them chasing a connectivity problem that does not exist.
 * `scriptDispatch`'s `deliveryOutcome` is the only thing that distinguishes the
 * two, so the message has to be derived from it rather than from `delivered`.
 */
const QUEUED_UNDELIVERED_MESSAGE = 'Queued — delivery to the agent failed; will retry on its next check-in';

/**
 * #4142 — the relay could not confirm delivery ('indeterminate'). The command
 * may already be running and is NOT retried (the claim is kept), so neither
 * "device offline" nor "will retry" is true.
 */
const QUEUED_UNCONFIRMED_MESSAGE = 'Queued — delivery to the agent is unconfirmed; the step completes when the agent reports, or times out';

function queuedMessageFor(deliveryOutcome: string | undefined): string {
  // `undefined` is treated as the offline case: it is what the pre-W4 result
  // shape carried, and 'no_agent' is overwhelmingly the reason a dispatch is
  // undelivered.
  if (deliveryOutcome === 'indeterminate') return QUEUED_UNCONFIRMED_MESSAGE;
  return deliveryOutcome === undefined || deliveryOutcome === 'no_agent'
    ? QUEUED_OFFLINE_MESSAGE
    : QUEUED_UNDELIVERED_MESSAGE;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function normalizeSeverity(value: unknown, fallback: AlertSeverity = 'medium'): AlertSeverity {
  if (typeof value !== 'string') return fallback;
  if ((ALERT_SEVERITIES as readonly string[]).includes(value)) {
    return value as AlertSeverity;
  }
  return fallback;
}

function toTriggerBase(input: unknown): Record<string, unknown> {
  if (!isPlainRecord(input)) {
    throw new AutomationValidationError('trigger must be an object');
  }
  return input;
}

// The five-field rule lives in @breeze/shared (validators/automationTriggers.ts)
// so the config-policy trigger list and flows check schedules the same way.
export { isFiveFieldCron };

function validateCronExpression(cronExpression: string): void {
  if (cronExpression.trim().length > CRON_MAX_LENGTH) {
    throw new AutomationValidationError(`schedule trigger cron expression must be at most ${CRON_MAX_LENGTH} characters`);
  }
  if (!isFiveFieldCron(cronExpression)) {
    throw new AutomationValidationError('schedule trigger cron expression must have 5 fields');
  }
}

export function normalizeAutomationTrigger(input: unknown): AutomationTrigger {
  const value = toTriggerBase(input);
  const type = asString(value.type);

  if (!type) {
    throw new AutomationValidationError('trigger.type is required');
  }

  if (type === 'manual') {
    return { type: 'manual' };
  }

  if (type === 'schedule') {
    const cronExpression = asString(value.cronExpression) ?? asString(value.cron);
    if (!cronExpression) {
      throw new AutomationValidationError('schedule trigger requires cronExpression');
    }
    validateCronExpression(cronExpression);
    return {
      type: 'schedule',
      cronExpression,
      timezone: asString(value.timezone) ?? 'UTC',
    };
  }

  if (type === 'event') {
    const eventType = asString(value.eventType) ?? asString(value.event);
    if (!eventType) {
      throw new AutomationValidationError('event trigger requires eventType');
    }
    return {
      type: 'event',
      eventType,
      filter: isPlainRecord(value.filter) ? value.filter : undefined,
    };
  }

  if (type === 'webhook') {
    const secret = asNonEmptyString(value.secret) ?? asNonEmptyString(value.webhookSecret);
    const webhookUrl = asNonEmptyString(value.webhookUrl);
    return {
      type: 'webhook',
      secret,
      webhookUrl,
    };
  }

  throw new AutomationValidationError(`unsupported trigger type: ${type}`);
}

export function withWebhookDefaults(
  trigger: AutomationTrigger,
  automationId: string,
  requestUrl: string,
): AutomationTrigger {
  if (trigger.type !== 'webhook') {
    return trigger;
  }

  let origin = '';
  try {
    origin = new URL(requestUrl).origin;
  } catch {
    origin = '';
  }

  const webhookUrl = trigger.webhookUrl
    ?? (origin ? `${origin}/api/v1/automations/webhooks/${automationId}` : undefined);

  return {
    ...trigger,
    secret: trigger.secret ?? randomBytes(24).toString('hex'),
    webhookUrl,
  };
}

export function normalizeAutomationActions(input: unknown): AutomationAction[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new AutomationValidationError('actions must be a non-empty array');
  }

  const normalized: AutomationAction[] = [];

  for (const [index, action] of input.entries()) {
    if (!isPlainRecord(action)) {
      throw new AutomationValidationError(`actions[${index}] must be an object`);
    }

    const type = asString(action.type);
    if (!type) {
      throw new AutomationValidationError(`actions[${index}].type is required`);
    }

    if (type === 'run_script') {
      const scriptId = asString(action.scriptId) ?? asString(action.script_id);
      if (!scriptId) {
        throw new AutomationValidationError(`actions[${index}] run_script requires scriptId`);
      }
      // #3409 PR2 Task 7: the ONE script-parameter schema (@breeze/shared),
      // replacing the old hand-rolled isPlainRecord check — a malformed
      // parameters map is now a save-time AutomationValidationError instead
      // of a silent drop.
      let parameters: Record<string, string | number | boolean> | undefined;
      if (action.parameters !== undefined) {
        const parsed = scriptParametersSchema.safeParse(action.parameters);
        if (!parsed.success) {
          throw new AutomationValidationError(
            `actions[${index}] run_script has invalid parameters: ${parsed.error.issues[0]?.message ?? 'invalid parameters'}`
          );
        }
        parameters = parsed.data;
      }
      normalized.push({
        type: 'run_script',
        scriptId,
        parameters,
        runAs: asRunAs(action.runAs),
        whenOffline: asWhenOffline(action.whenOffline),
      });
      continue;
    }

    if (type === 'send_notification') {
      const notificationChannelId = asString(action.notificationChannelId)
        ?? asString(action.channelId)
        ?? asString(action.notification_channel_id);
      if (!notificationChannelId) {
        throw new AutomationValidationError(`actions[${index}] send_notification requires notificationChannelId`);
      }
      normalized.push({
        type: 'send_notification',
        notificationChannelId,
        title: asString(action.title),
        message: asString(action.message),
        severity: normalizeSeverity(action.severity),
      });
      continue;
    }

    if (type === 'create_alert') {
      const alertMessage = asString(action.alertMessage) ?? asString(action.message);
      if (!alertMessage) {
        throw new AutomationValidationError(`actions[${index}] create_alert requires alertMessage`);
      }
      normalized.push({
        type: 'create_alert',
        alertSeverity: normalizeSeverity(action.alertSeverity ?? action.severity),
        alertMessage,
        alertTitle: asString(action.alertTitle) ?? asString(action.title),
      });
      continue;
    }

    if (type === 'execute_command') {
      const command = asString(action.command);
      if (!command && action.kind !== 'restart_service') {
        throw new AutomationValidationError(`actions[${index}] execute_command requires command`);
      }
      const shell = asString(action.shell);
      const parsed = automationActionSchema.safeParse({
        type: 'execute_command',
        command,
        shell: shell === 'bash' || shell === 'powershell' || shell === 'cmd' ? shell : undefined,
        whenOffline: asWhenOffline(action.whenOffline),
        kind: action.kind,
        ...(action.maxAttempts !== undefined ? { maxAttempts: action.maxAttempts } : {}),
        ...(action.cooldownSeconds !== undefined ? { cooldownSeconds: action.cooldownSeconds } : {}),
      });
      if (!parsed.success) {
        throw new AutomationValidationError(
          `actions[${index}] execute_command has invalid restart options: ${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message}`,
        );
      }
      if (parsed.data.type === 'execute_command') normalized.push({ ...parsed.data, command: command ?? '' });
      continue;
    }

    if (type === 'deploy_software') {
      const catalogId = asString(action.catalogId) ?? asString(action.catalog_id);
      if (!catalogId) {
        throw new AutomationValidationError(`actions[${index}] deploy_software requires catalogId`);
      }
      normalized.push({ type: 'deploy_software', catalogId });
      continue;
    }

    if (type === 'ai_triage') {
      normalized.push({ type: 'ai_triage' });
      continue;
    }

    throw new AutomationValidationError(`unsupported action type: ${type}`);
  }

  return normalized;
}

export function normalizeNotificationTargets(input: unknown): NotificationTargets | undefined {
  if (!input) return undefined;

  if (Array.isArray(input)) {
    const channelIds = asStringArray(input);
    return channelIds.length > 0 ? { channelIds } : undefined;
  }

  if (!isPlainRecord(input)) return undefined;

  const channelIds = asStringArray(input.channelIds ?? input.notificationChannelIds);
  const emails = asStringArray(input.emails);

  if (channelIds.length === 0 && emails.length === 0) {
    return undefined;
  }

  return {
    channelIds: channelIds.length > 0 ? channelIds : undefined,
    emails: emails.length > 0 ? emails : undefined,
  };
}

export type NormalizedAutomationInput = {
  trigger: AutomationTrigger;
  actions: AutomationAction[];
  conditions?: unknown;
  onFailure: 'stop' | 'continue' | 'notify';
  notificationTargets?: NotificationTargets;
};

export function normalizeAutomationInput(input: {
  trigger: unknown;
  actions: unknown;
  conditions?: unknown;
  onFailure?: unknown;
  notificationTargets?: unknown;
}): NormalizedAutomationInput {
  const trigger = normalizeAutomationTrigger(input.trigger);
  const actions = normalizeAutomationActions(input.actions);

  const onFailure = input.onFailure === 'continue' || input.onFailure === 'notify'
    ? input.onFailure
    : 'stop';

  return {
    trigger,
    actions,
    conditions: input.conditions,
    onFailure,
    notificationTargets: normalizeNotificationTargets(input.notificationTargets),
  };
}

type AutomationResourceKind = 'script' | 'software_catalog' | 'notification_channel';
type AutomationReferenceDescriptor = {
  resourceKind: AutomationResourceKind;
  resourceId: string;
  expectedResourceOrgId: string | null;
  expectedResourcePartnerId: string | null;
  expectedResourceIsSystem: boolean;
};

function automationReferenceKey(kind: AutomationResourceKind, id: string): string {
  return `${kind}:${id}`;
}

function requestedAutomationReferenceKeys(
  actions: readonly AutomationAction[],
  notificationTargets?: NotificationTargets,
): Set<string> {
  const keys = new Set<string>();
  for (const action of actions) {
    if (action.type === 'run_script') {
      keys.add(automationReferenceKey('script', action.scriptId));
    } else if (action.type === 'deploy_software') {
      keys.add(automationReferenceKey('software_catalog', action.catalogId));
    } else if (action.type === 'send_notification') {
      keys.add(automationReferenceKey('notification_channel', action.notificationChannelId));
    }
  }
  for (const channelId of notificationTargets?.channelIds ?? []) {
    keys.add(automationReferenceKey('notification_channel', channelId));
  }
  return keys;
}

function descriptorsFromResolvedReferences(
  resolved: ResolvedAutomationReferences,
): Map<string, AutomationReferenceDescriptor> {
  const descriptors = new Map<string, AutomationReferenceDescriptor>();
  for (const row of resolved.scriptsById.values()) {
    const descriptor: AutomationReferenceDescriptor = {
      resourceKind: 'script',
      resourceId: row.id,
      expectedResourceOrgId: row.isSystem ? null : row.orgId,
      expectedResourcePartnerId: row.isSystem ? null : row.partnerId,
      expectedResourceIsSystem: row.isSystem,
    };
    descriptors.set(automationReferenceKey(descriptor.resourceKind, descriptor.resourceId), descriptor);
  }
  for (const row of resolved.softwareCatalogsById.values()) {
    const descriptor: AutomationReferenceDescriptor = {
      resourceKind: 'software_catalog',
      resourceId: row.id,
      expectedResourceOrgId: row.orgId,
      expectedResourcePartnerId: row.partnerId,
      expectedResourceIsSystem: false,
    };
    descriptors.set(automationReferenceKey(descriptor.resourceKind, descriptor.resourceId), descriptor);
  }
  for (const row of resolved.notificationChannelsById.values()) {
    const descriptor: AutomationReferenceDescriptor = {
      resourceKind: 'notification_channel',
      resourceId: row.id,
      expectedResourceOrgId: row.orgId,
      expectedResourcePartnerId: row.partnerId,
      expectedResourceIsSystem: false,
    };
    descriptors.set(automationReferenceKey(descriptor.resourceKind, descriptor.resourceId), descriptor);
  }
  return descriptors;
}

async function resolveAutomationReferenceOwner(
  tx: DbTransaction,
  axes: AutomationOwnerAxes,
): Promise<AutomationReferenceOwner> {
  if (axes.orgId) {
    const [org] = await tx
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, axes.orgId))
      .limit(1);
    if (!org?.partnerId) throw new AutomationReferenceAuthorizationError();
    return { scope: 'organization', orgId: axes.orgId, partnerId: org.partnerId };
  }
  if (axes.partnerId) {
    return { scope: 'partner', orgId: null, partnerId: axes.partnerId };
  }
  throw new AutomationReferenceAuthorizationError();
}

export async function resolveAutomationReferencesForOwner(
  tx: DbTransaction,
  axes: AutomationOwnerAxes,
  actions: readonly AutomationAction[],
  notificationTargets?: NotificationTargets,
): Promise<ResolvedAutomationReferences> {
  const owner = await resolveAutomationReferenceOwner(tx, axes);
  return resolveOwnedAutomationReferences(
    tx,
    owner,
    axes.orgId ? [axes.orgId] : [],
    actions,
    notificationTargets?.channelIds ?? [],
  );
}

export async function replaceAutomationResourceBindings(
  tx: DbTransaction,
  automationId: string,
  axes: AutomationOwnerAxes,
  resolved: ResolvedAutomationReferences,
): Promise<void> {
  await tx
    .delete(automationResourceBindings)
    .where(eq(automationResourceBindings.automationId, automationId));

  const descriptors = [...descriptorsFromResolvedReferences(resolved).values()];
  if (descriptors.length === 0) return;
  await tx.insert(automationResourceBindings).values(descriptors.map((descriptor) => ({
    automationId,
    orgId: axes.orgId,
    partnerId: axes.partnerId,
    ...descriptor,
    state: 'active' as const,
    reason: null,
  })));
}

async function resolveStandaloneAutomationReferencesForAdmission(
  tx: DbTransaction,
  automation: AutomationRow,
  normalized: NormalizedAutomationInput,
): Promise<ResolvedAutomationReferences> {
  const requestedKeys = requestedAutomationReferenceKeys(
    normalized.actions,
    normalized.notificationTargets,
  );
  const bindings = await tx
    .select()
    .from(automationResourceBindings)
    .where(eq(automationResourceBindings.automationId, automation.id));

  if (bindings.length !== requestedKeys.size) {
    throw new AutomationReferenceAuthorizationError();
  }
  for (const binding of bindings) {
    const key = automationReferenceKey(binding.resourceKind, binding.resourceId);
    if (binding.state !== 'active' || !requestedKeys.has(key)) {
      throw new AutomationReferenceAuthorizationError();
    }
  }

  const resolved = await resolveAutomationReferencesForOwner(
    tx,
    { orgId: automation.orgId, partnerId: automation.partnerId },
    normalized.actions,
    normalized.notificationTargets,
  );
  const descriptors = descriptorsFromResolvedReferences(resolved);
  for (const binding of bindings) {
    const descriptor = descriptors.get(automationReferenceKey(binding.resourceKind, binding.resourceId));
    if (
      !descriptor
      || descriptor.expectedResourceOrgId !== binding.expectedResourceOrgId
      || descriptor.expectedResourcePartnerId !== binding.expectedResourcePartnerId
      || descriptor.expectedResourceIsSystem !== binding.expectedResourceIsSystem
    ) {
      throw new AutomationReferenceAuthorizationError();
    }
  }
  return resolved;
}

function coerceToFilterValue(condition: Record<string, unknown>): string {
  return asString(condition.value) ?? '';
}

/**
 * Reached only through `resolveAutomationTargetsDetailed`, which has already
 * judged every group a `group` condition names (`automationRuntimeConditionGroups.ts`).
 * `onlyDeviceId` restricts the candidate devices to that one; each condition
 * is still evaluated against the device's own complete rows.
 */
async function resolveLegacyConditionTargets(
  orgIds: string[],
  conditionsInput: unknown,
  onlyDeviceId?: string,
): Promise<string[]> {
  if (orgIds.length === 0) return [];
  const onlyDevice = onlyDeviceId === undefined ? undefined : eq(devices.id, onlyDeviceId);
  // A condition the run does not apply selects every device, so only the others decide.
  const conditions = Array.isArray(conditionsInput) ? conditionsInput.filter(isEffectiveTargetCondition) : [];
  if (conditions.length === 0) {
    const orgDevices = await db
      .select({ id: devices.id })
      .from(devices)
      .where(and(inArray(devices.orgId, orgIds), onlyDevice));
    return orgDevices.map((device) => device.id);
  }

  const orgDevices = await db
    .select({
      id: devices.id,
      siteId: devices.siteId,
      osType: devices.osType,
      tags: devices.tags,
    })
    .from(devices)
    .where(and(inArray(devices.orgId, orgIds), onlyDevice));

  const deviceIds = orgDevices.map((device) => device.id);
  // Stored groups through the shared member reader. A `group` condition names
  // only groups the condition check accepted (`automationRuntimeConditionGroups.ts`).
  const storedGroups = deviceIds.length > 0 ? await storedGroupIdsForDevices(deviceIds) : new Map<string, string[]>();
  const groupsByDevice = new Map<string, Set<string>>();
  for (const [deviceId, groupIds] of storedGroups) {
    if (groupIds.length > 0) groupsByDevice.set(deviceId, new Set(groupIds));
  }

  const matchesCondition = (
    condition: Record<string, unknown>,
    device: { id: string; siteId: string; osType: string; tags: string[] | null },
  ) => {
    const type = asString(condition.type);
    const operator = asString(condition.operator) ?? 'is';
    const value = coerceToFilterValue(condition);

    if (!type || !value) return true;

    const evaluateString = (candidate: string | undefined) => {
      const normalizedCandidate = (candidate ?? '').toLowerCase();
      const normalizedValue = value.toLowerCase();

      if (operator === 'is') return normalizedCandidate === normalizedValue;
      if (operator === 'is_not') return normalizedCandidate !== normalizedValue;
      if (operator === 'contains') return normalizedCandidate.includes(normalizedValue);
      if (operator === 'not_contains') return !normalizedCandidate.includes(normalizedValue);
      return normalizedCandidate === normalizedValue;
    };

    if (type === 'site') {
      return evaluateString(device.siteId);
    }

    if (type === 'os') {
      return evaluateString(device.osType);
    }

    if (type === 'group') {
      const deviceGroups = groupsByDevice.get(device.id) ?? new Set<string>();
      const hasGroup = deviceGroups.has(value);
      if (operator === 'is_not' || operator === 'not_contains') {
        return !hasGroup;
      }
      return hasGroup;
    }

    if (type === 'tag') {
      const tags = (device.tags ?? []).map((tag) => tag.toLowerCase());
      const hasTag = tags.some((tag) => tag === value.toLowerCase() || tag.includes(value.toLowerCase()));
      if (operator === 'is_not' || operator === 'not_contains') {
        return !hasTag;
      }
      return hasTag;
    }

    return true;
  };

  return orgDevices
    .filter((device) => conditions.every((condition) => matchesCondition(condition, device)))
    .map((device) => device.id);
}

/**
 * #8598 — what a run needs to know about its target set beyond the device ids.
 *
 * - `warnings`: the run proceeds; each is written to the run log (a refused
 *   group, a valid group that currently has no members, a partner-wide filter
 *   that some of the organizations refuse).
 * - `problems`: the configured target is broken (a group that was deleted or
 *   is not in the owner org, every target group refused, a filter refused
 *   for the fields or the groups it uses, a partner-wide
 *   automation's group that is not one of its partner's groups, or a group in
 *   a partner-wide automation's condition array). The run is recorded `failed` with these as its
 *   reasons and dispatches nothing — never a quiet zero-device "completed".
 */
export interface AutomationTargetDiagnostics {
  warnings: string[];
  problems: string[];
}

export interface AutomationTargetResolution extends AutomationTargetDiagnostics {
  deviceIds: string[];
}

/**
 * Restricts a target resolution to one device. `orgId` is the device's current
 * org as the caller read it; it only narrows which owner orgs are searched, so
 * a wrong value can only remove the device from the answer, never add it.
 */
export interface AutomationTargetDeviceRestriction {
  deviceId: string;
  orgId: string;
}

export interface AutomationTargetResolutionOptions {
  /**
   * Answer for this one device only. Every statement that selects devices also
   * requires the device's id; the checks that decide whether the target can be
   * used (group judgement, problems, refusal warnings) run exactly as for the
   * whole target. So `deviceIds` is the full resolution's ids restricted to
   * the device, and `problems` are the full resolution's problems. One
   * exception: a partner-wide filter that references a group is asked in the
   * device's organization only, so a refusal there is a problem even when other
   * organizations take the filter.
   */
  onlyDevice?: AutomationTargetDeviceRestriction;
}

/**
 * A partner-wide automation's condition array that names a group, or a
 * partner-wide owner with no partner id. A `groups` target of a partner-wide
 * automation resolves its partner's groups instead (`automationRuntimePartnerGroups.ts`).
 */
export const PARTNER_WIDE_GROUP_TARGET_PROBLEM =
  'Device group targets are not supported on partner-wide automations (a group belongs to a single organization); change the target to all devices or a filter';

/**
 * Org-owned `groups` target: every group must still exist in the owner org.
 * Membership is the MATERIALIZED `device_group_memberships`, read through the
 * shared per-org resolver (which keeps `eq(devices.orgId, orgId)` and refuses +
 * audits groups keyed on execution-refused agent-reported fields).
 */
async function resolveAutomationGroupTargets(
  orgId: string,
  groupIds: string[],
  options: AutomationTargetResolutionOptions,
): Promise<AutomationTargetResolution> {
  const requested = [...new Set(groupIds)];
  const rows = requested.length > 0
    ? await db
      .select({ id: deviceGroupsTable.id, orgId: deviceGroupsTable.orgId })
      .from(deviceGroupsTable)
      .where(inArray(deviceGroupsTable.id, requested))
    : [];
  const inOwnerOrg = rows.filter((row) => row.orgId === orgId);
  const inOwnerOrgIds = new Set(inOwnerOrg.map((row) => row.id));
  const unusable = requested.filter((id) => !inOwnerOrgIds.has(id));

  const problems: string[] = [];
  if (unusable.length > 0) {
    problems.push(
      `Target device group(s) ${unusable.join(', ')} no longer exist or are not in this automation's organization`,
    );
  }

  const { deviceIds, warnings, refusedGroups } = inOwnerOrg.length > 0
    ? await resolveDeploymentTargetsWithWarnings({
      orgId,
      targetConfig: { type: 'groups', groupIds: inOwnerOrg.map((row) => row.id) },
      ...deploymentRestriction(options),
    })
    : { deviceIds: [], warnings: [], refusedGroups: [] };

  // The resolver's own verdicts, so the problem agrees with the devices it resolved.
  const refusedIds = new Set(refusedGroups.map((group) => group.id));
  if (inOwnerOrg.length > 0 && inOwnerOrg.every((row) => refusedIds.has(row.id))) {
    problems.push('Every target device group was refused as an execution target; nothing was run');
  }
  const resultWarnings = [...warnings];
  // Restricted to one device, no ids means "not a member", not "no members".
  if (problems.length === 0 && deviceIds.length === 0 && !options.onlyDevice) {
    resultWarnings.push(NO_MEMBERS_WARNING);
  }

  return { deviceIds, warnings: resultWarnings, problems };
}

/**
 * A `filter` target, resolved per owner org. The resolver refuses the whole
 * filter for the fields it matches on (the same answer in every org) or for a
 * group it references (judged per org). Refused everywhere: a problem, because
 * the empty device set says nothing about what the filter matches. Refused in
 * some orgs of a partner-wide automation: a warning, and the others run.
 */
async function resolveAutomationFilterTarget(
  automation: Pick<AutomationRow, 'orgId' | 'partnerId'>,
  targetConfig: DeploymentTargetConfig,
  options: AutomationTargetResolutionOptions,
): Promise<AutomationTargetResolution> {
  const ownerOrgIds = await automationOwnerOrgIds(automation, options.onlyDevice?.orgId);
  if (ownerOrgIds.length === 0) {
    // No organization to ask; the fields decide without one.
    const refusedFields = refusedTargetFilterFields(targetConfig);
    return { deviceIds: [], warnings: [], problems: refusedFields.length > 0 ? [refusedFilterFieldsReason(refusedFields)] : [] };
  }
  const deviceIds = new Set<string>();
  const refusals = new Set<string>();
  let refusedOrgs = 0;
  for (const orgId of ownerOrgIds) {
    const resolved = await resolveDeploymentTargetsWithWarnings({ orgId, targetConfig, ...deploymentRestriction(options) });
    if (resolved.filterRefused) {
      refusedOrgs += 1;
      for (const warning of resolved.warnings) refusals.add(warning);
    }
    for (const id of resolved.deviceIds) deviceIds.add(id);
  }
  if (refusedOrgs === ownerOrgIds.length) {
    return { deviceIds: [], warnings: [], problems: [...refusals] };
  }
  return { deviceIds: [...deviceIds], warnings: [...refusals], problems: [] };
}

/**
 * The automation's configured target set, with diagnostics. A `groups` target,
 * a `filter` target and a condition array that names a device group produce
 * diagnostics; every other shape has none (`resolveAutomationTargetDeviceIds` is
 * a thin wrapper over this). The only path to the condition-array resolver.
 */
export async function resolveAutomationTargetsDetailed(
  automation: Pick<AutomationRow, 'orgId' | 'partnerId' | 'conditions' | 'trigger'>,
  options: AutomationTargetResolutionOptions = {},
): Promise<AutomationTargetResolution> {
  if (isDeploymentTargetConfig(automation.conditions) && automation.conditions.type === 'groups') {
    if (!automation.orgId) {
      // Groups of the automation's own partner only, across its owner orgs
      // from stored membership (`automationRuntimePartnerGroups.ts`).
      if (!automation.partnerId) {
        return { deviceIds: [], warnings: [], problems: [PARTNER_WIDE_GROUP_TARGET_PROBLEM] };
      }
      return resolvePartnerAutomationGroupTargets({
        partnerId: automation.partnerId,
        groupIds: automation.conditions.groupIds ?? [],
        loadOwnerOrgIds: () => automationOwnerOrgIds(automation, options.onlyDevice?.orgId),
        onlyDeviceId: options.onlyDevice?.deviceId,
      });
    }
    return resolveAutomationGroupTargets(automation.orgId, automation.conditions.groupIds ?? [], options);
  }
  if (isDeploymentTargetConfig(automation.conditions) && automation.conditions.type === 'filter') {
    return resolveAutomationFilterTarget(automation, automation.conditions, options);
  }
  // A condition array that names a group is judged like a `groups` target
  // before any membership is read; any problem resolves no devices.
  const conditionGroupIds = legacyConditionGroupIds(automation.conditions);
  if (conditionGroupIds.length > 0) {
    if (!automation.orgId) {
      return { deviceIds: [], warnings: [], problems: [PARTNER_WIDE_GROUP_TARGET_PROBLEM] };
    }
    const { warnings, problems } = await checkLegacyConditionGroups(automation.orgId, conditionGroupIds);
    if (problems.length > 0) return { deviceIds: [], warnings, problems };
  }
  return { deviceIds: await resolveConfiguredTargetDeviceIds(automation, options), warnings: [], problems: [] };
}

/**
 * Is this device in the automation's configured target right now? The full
 * resolver restricted to the device (`resolveAutomationTargetsDetailed` with
 * `onlyDevice`), so the answer is exactly whether a scheduled run of the same
 * automation would resolve it. A target with problems includes no device.
 *
 * A caller that asks on every event writes no more refusal audit rows than a
 * scheduled run: each distinct refusal is recorded once per window
 * (`claimRefusalAuditWindow`).
 */
export async function automationTargetIncludesDevice(
  automation: Pick<AutomationRow, 'orgId' | 'partnerId' | 'conditions' | 'trigger'>,
  device: AutomationTargetDeviceRestriction,
): Promise<{ included: boolean } & AutomationTargetDiagnostics> {
  const resolution = await resolveAutomationTargetsDetailed(automation, { onlyDevice: device });
  return {
    included: resolution.problems.length === 0 && resolution.deviceIds.includes(device.deviceId),
    warnings: resolution.warnings,
    problems: resolution.problems,
  };
}

/** The restriction as the per-org deployment resolver takes it (which keeps its own org predicate). */
function deploymentRestriction(
  options: AutomationTargetResolutionOptions,
): { onlyDeviceId?: string } {
  return options.onlyDevice ? { onlyDeviceId: options.onlyDevice.deviceId } : {};
}

export async function resolveAutomationTargetDeviceIds(
  automation: Pick<AutomationRow, 'orgId' | 'partnerId' | 'conditions' | 'trigger'>,
): Promise<string[]> {
  return (await resolveAutomationTargetsDetailed(automation)).deviceIds;
}

async function resolveConfiguredTargetDeviceIds(
  automation: Pick<AutomationRow, 'orgId' | 'partnerId' | 'conditions' | 'trigger'>,
  options: AutomationTargetResolutionOptions,
): Promise<string[]> {
  // Dual-ownership fan-out (#2133): a partner-wide automation (orgId NULL)
  // resolves targets across EVERY org under the owning partner.
  const ownerOrgIds = await automationOwnerOrgIds(automation, options.onlyDevice?.orgId);
  if (ownerOrgIds.length === 0) return [];
  const onlyDeviceId = options.onlyDevice?.deviceId;
  const onlyDevice = onlyDeviceId === undefined ? undefined : eq(devices.id, onlyDeviceId);

  if (isDeploymentTargetConfig(automation.conditions)) {
    // resolveDeploymentTargets keeps its shared non-null-orgId contract —
    // loop per owner org and merge instead of widening its signature.
    const merged = new Set<string>();
    for (const orgId of ownerOrgIds) {
      const target = { orgId, targetConfig: automation.conditions, ...deploymentRestriction(options) };
      for (const id of await resolveDeploymentTargets(target)) merged.add(id);
    }
    return [...merged];
  }

  if (Array.isArray(automation.conditions)) {
    return resolveLegacyConditionTargets(ownerOrgIds, automation.conditions, onlyDeviceId);
  }

  const triggerDeviceIds = triggerTargetDeviceIds(automation.trigger);

  if (triggerDeviceIds.length > 0) {
    const scopedDevices = await db
      .select({ id: devices.id })
      .from(devices)
      .where(and(inArray(devices.orgId, ownerOrgIds), inArray(devices.id, triggerDeviceIds), onlyDevice));
    return scopedDevices.map((device) => device.id);
  }

  const orgDevices = await db
    .select({ id: devices.id })
    .from(devices)
    .where(and(inArray(devices.orgId, ownerOrgIds), onlyDevice));

  return orgDevices.map((device) => device.id);
}

/**
 * Returns true when the automation's target set is NOT statically bounded to an
 * explicit device list, i.e. it resolves to "every device in the org" (empty
 * conditions, legacy fallback, or a deployment config of type `all`/`filter`).
 *
 * Site-restricted callers must never own such an automation: even if the org
 * has zero out-of-scope devices today, a device added to a forbidden site
 * tomorrow would silently become a target of a schedule/event trigger that
 * runs with no caller context. We therefore reject these at create/update time.
 */
function isUnboundedOrgWideTarget(automation: Pick<AutomationRow, 'conditions' | 'trigger'>): boolean {
  if (isDeploymentTargetConfig(automation.conditions)) {
    const type = automation.conditions.type;
    // `devices` / `groups` enumerate a concrete set; `all` / `filter` do not.
    return type === 'all' || type === 'filter';
  }

  if (Array.isArray(automation.conditions)) {
    // Legacy condition arrays are evaluated against the full org device set.
    return true;
  }

  const triggerDeviceIds = triggerTargetDeviceIds(automation.trigger);
  // No explicit deviceIds means the resolver falls back to all org devices.
  return triggerDeviceIds.length === 0;
}

export interface AutomationSiteScopeCheck {
  ok: boolean;
  /** Device IDs in the resolved target set that fall outside the allowlist. */
  outOfScopeDeviceIds: string[];
  /** True when the target set is org-wide/unbounded (rejected for restricted callers). */
  unbounded: boolean;
  /**
   * True when this check actually resolved a target set against a
   * site-restricted caller (`perms.allowedSiteIds` was set). False for an
   * unrestricted caller, where `targetDeviceIds` is always `[]` but that
   * means "not resolved", not "resolved to zero devices" — a caller reusing
   * `targetDeviceIds` must check this flag, not just array length.
   */
  restricted: boolean;
  /**
   * The full resolved target set this check was computed against (empty for
   * an unbounded target, where no resolution was attempted, and for an
   * unrestricted caller, where `restricted` is false). A caller that needs
   * the target set AFTER this check (e.g. to bind a dispatch to it) should
   * reuse this instead of re-resolving — group/filter membership can change
   * between two independent resolutions of the same automation (TOCTOU), and
   * Field-provenance exclusions are themselves computed fresh on every
   * resolution, so two calls are not guaranteed to agree.
   */
  targetDeviceIds: string[];
  /**
   * #8598 — diagnostics from the same resolution as `targetDeviceIds` (only set
   * when a resolution happened). A caller that binds `targetDeviceIds` into a
   * run passes these along as `createAutomationRunRecord`'s
   * `targetDiagnostics`, so a broken group target still fails that run visibly.
   */
  targetDiagnostics?: AutomationTargetDiagnostics;
}

/**
 * Validates that every device an automation would target is within the caller's
 * site allowlist. Unrestricted callers (`allowedSiteIds` unset) always pass.
 *
 * Used at two seams:
 *  - create/update time: a site-restricted creator must not own an automation
 *    whose resolvable target set escapes their sites (this is the only gate for
 *    scheduled/event triggers, which run later with no caller context).
 *  - manual trigger/run time: re-validate against the *current* resolved set in
 *    case devices/sites drifted since creation.
 */
export async function checkAutomationTargetsWithinSiteScope(
  automation: AutomationRow,
  perms: Pick<UserPermissions, 'allowedSiteIds'> | undefined,
): Promise<AutomationSiteScopeCheck> {
  // Unrestricted (partner/system/org-admin without a site allowlist): unaffected.
  if (!perms?.allowedSiteIds) {
    return { ok: true, outOfScopeDeviceIds: [], unbounded: false, restricted: false, targetDeviceIds: [] };
  }

  const unbounded = isUnboundedOrgWideTarget(automation)
    || await groupTargetEscapesSiteAllowlist(automation, perms as UserPermissions);
  if (unbounded) {
    return { ok: false, outOfScopeDeviceIds: [], unbounded: true, restricted: true, targetDeviceIds: [] };
  }

  const resolution = await resolveAutomationTargetsDetailed(automation);
  const targetDiagnostics = { warnings: resolution.warnings, problems: resolution.problems };
  const targetDeviceIds = resolution.deviceIds;
  if (targetDeviceIds.length === 0) {
    return { ok: true, outOfScopeDeviceIds: [], unbounded: false, restricted: true, targetDeviceIds: [], targetDiagnostics };
  }

  const ownerOrgIds = await automationOwnerOrgIds(automation);
  const targetDevices = ownerOrgIds.length > 0
    ? await db
      .select({ id: devices.id, siteId: devices.siteId })
      .from(devices)
      .where(and(inArray(devices.orgId, ownerOrgIds), inArray(devices.id, targetDeviceIds)))
    : [];

  const outOfScopeDeviceIds = targetDevices
    .filter((device) => !(typeof device.siteId === 'string' && canAccessSite(perms as UserPermissions, device.siteId)))
    .map((device) => device.id);

  return {
    ok: outOfScopeDeviceIds.length === 0,
    outOfScopeDeviceIds,
    unbounded: false,
    restricted: true,
    targetDeviceIds,
    targetDiagnostics,
  };
}

/**
 * #8598 — `isUnboundedOrgWideTarget` treats `groups` as a concrete set, which
 * is only true for a group that cannot grow beyond the caller's sites. A
 * dynamic group gains members as devices start matching, and a static group
 * with no site (or another site) can be given members anywhere in the org —
 * then a scheduled run resolves devices outside the creator's allowlist with
 * no caller context. For a site-restricted caller a `groups` target is bounded
 * only when EVERY group is static and sits at an allowed site. (A group that
 * no longer exists contributes no devices and is the run's own problem.)
 *
 * Kept here, not in `isUnboundedOrgWideTarget`, because it needs a DB read and
 * that function stays pure and synchronous.
 */
async function groupTargetEscapesSiteAllowlist(
  automation: Pick<AutomationRow, 'conditions'>,
  perms: UserPermissions,
): Promise<boolean> {
  if (!isDeploymentTargetConfig(automation.conditions) || automation.conditions.type !== 'groups') return false;
  const groupIds = [...new Set(automation.conditions.groupIds ?? [])];
  if (groupIds.length === 0) return false;
  const rows = await db
    .select({ id: deviceGroupsTable.id, type: deviceGroupsTable.type, siteId: deviceGroupsTable.siteId })
    .from(deviceGroupsTable)
    .where(inArray(deviceGroupsTable.id, groupIds));
  return rows.some((group) => group.type !== 'static'
    || !(typeof group.siteId === 'string' && canAccessSite(perms, group.siteId)));
}

function getExistingLogs(logs: unknown): AutomationLogEntry[] {
  if (!Array.isArray(logs)) return [];
  return logs.filter((entry): entry is AutomationLogEntry => isPlainRecord(entry) && typeof entry.message === 'string').map((entry) => ({
    timestamp: asString(entry.timestamp) ?? new Date().toISOString(),
    level: (asString(entry.level) as LogLevel) ?? 'info',
    message: asString(entry.message) ?? '',
    actionType: asString(entry.actionType),
    actionIndex: typeof entry.actionIndex === 'number' ? entry.actionIndex : undefined,
    deviceId: asString(entry.deviceId),
    commandId: asString(entry.commandId),
    alertId: asString(entry.alertId),
    channelId: asString(entry.channelId),
    details: isPlainRecord(entry.details) ? entry.details : undefined,
  }));
}

function logEntry(
  message: string,
  level: LogLevel = 'info',
  extras: Omit<AutomationLogEntry, 'timestamp' | 'level' | 'message'> = {},
): AutomationLogEntry {
  return {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...extras,
  };
}

function parseNotificationChannelConfig(config: unknown): Record<string, unknown> {
  if (!isPlainRecord(config)) return {};
  return config;
}

type ActionExecutionContext = {
  automation: Pick<AutomationRow, 'id' | 'orgId' | 'name' | 'createdBy' | 'managedByAgentId'>;
  runId: string;
  /** Present only for event-bound managed runs. */
  trigger?: AutomationTriggerContext;
  remediationTrigger?: RemediationTrigger;
  device: {
    id: string;
    // Worker-created child rows (alerts, notifications) always take the
    // DEVICE's org — a partner-wide automation has no org of its own (#2133).
    orgId: string;
    hostname: string;
    displayName: string | null;
    osType: 'windows' | 'macos' | 'linux';
    status: (typeof devices.$inferSelect)['status'];
    // Needed by dispatchScriptToDevice (#3409 PR0) for WS delivery — carried
    // through the device snapshot rather than re-queried per action.
    agentId: string;
    // #3409 PR3: sourced script parameters bind to device/site properties
    // (`builtin`) and to the device's custom fields (`deviceCustomField`).
    // They ride the run's ONE device snapshot — a per-device re-query at
    // resolution time would reintroduce exactly the N-query shape the
    // variable-scope hoist below removes. Not consumed yet; the resolver
    // lands in a later task.
    siteId: (typeof devices.$inferSelect)['siteId'];
    customFields: (typeof devices.$inferSelect)['customFields'];
  };
  scriptsById: Map<string, typeof scripts.$inferSelect>;
  channelsById: Map<string, NotificationChannelWithConfig>;
  /**
   * Preloaded ONCE per run over the run's distinct org set — see
   * {@link loadAutomationRunVariableScope}. Required (not optional) on
   * purpose: an absent scope would silently resolve every `{{var.*}}` token
   * to "missing" rather than failing loudly, so the type forces every runner
   * to have done the preload.
   */
  variableScope: TenantVariableScope;
  /**
   * #3445 — set by the dispatch loop, which calls `executeAction` inside the
   * per-device lock transaction. A script action then creates its rows in that
   * transaction but defers the agent send to `ActionExecutionResult.afterCommit`,
   * which the loop runs once the transaction has committed. Direct callers that
   * hold no transaction leave it unset and get the immediate send.
   */
  deferDelivery?: boolean;
};

/**
 * Preloads the tenant-variable scope ONCE per automation run (#3409 PR3 P2).
 *
 * Previously `executeRunScriptAction` called `loadTenantVariableScope` itself,
 * which put the load inside `runWithConcurrency(deviceRows, 5, …)` × the
 * action loop — i.e. once PER DEVICE PER run_script action, each one escaping
 * the ambient context and taking a second pooled connection. A 200-device
 * automation with two run_script actions issued 400 of them. `scriptExecution.ts`
 * has always done this correctly (once per fan-out over the distinct org set);
 * this is the automation path catching up, and it must happen BEFORE PR3 adds
 * a second (parameter-level) resolver on the same code path, which would
 * otherwise compound the trap.
 *
 * The gate is preserved, just widened from one script to the run's script set:
 * if no `run_script` action references a script that needs a scope, we pass
 * `[]` and `loadTenantVariableScope` short-circuits without querying at all
 * (tenantVariableResolution.ts) — so a variable-free run, which is the
 * overwhelming majority, still does exactly zero work.
 *
 * #3409 PR3 P1: the per-script predicate is `scriptNeedsVariableScope`, NOT
 * `hasVariableTokens(content)`. A `tenantVariable`-bound parameter lives in
 * `scripts.parameters`, not in the content, so a content-only gate would pass
 * `[]` here and every bound parameter would then resolve against an EMPTY
 * scope at dispatch — failing as "no value set" for a variable that exists.
 *
 * `loadTenantVariableScope` owns the `runOutsideDbContext(() =>
 * withSystemDbAccessContext(...))` double wrapper; do not add or unwrap one
 * here. Both wrappers, in that order, are load-bearing — a bare system
 * context nested inside a held org-scoped transaction does not elevate.
 */
export async function loadAutomationRunVariableScope(
  actions: AutomationAction[],
  scriptsById: Map<string, typeof scripts.$inferSelect>,
  deviceOrgIds: string[],
): Promise<TenantVariableScope> {
  const anyScriptUsesVariables = actions.some((action) => {
    if (action.type !== 'run_script') return false;
    const script = scriptsById.get(action.scriptId);
    return script !== undefined && scriptNeedsVariableScope(script);
  });
  return loadTenantVariableScope(anyScriptUsesVariables ? [...new Set(deviceOrgIds)] : []);
}

type ActionExecutionOutcome =
  | {
      status: 'queued' | 'delivered' | 'running';
      commandId?: string;
      scriptExecutionId?: string;
      /**
       * #5290 — the child ai_triage agent run this action is waiting on. The
       * action stays NONTERMINAL until `ai.agent.run.completed/failed/skipped`
       * terminalises it through this correlation; reporting successful enqueue
       * as `succeeded` made a queued triage look like a completed remediation.
       */
      agentRunId?: string;
      /**
       * #5128 W4 — operator-facing reason this step is not running yet. Only
       * set on the queued-because-offline path; everything else keeps falling
       * back to the run-log message in `persistActionExecutionOutcome`.
       */
      message?: string;
    }
  | { status: 'succeeded' }
  // #4919 — a device maintenance window suppressed the dispatch. Deliberately
  // NOT 'failed': the run stays green, trailing actions still execute (after an
  // offline skip only under "continue", see `offlineSkip`), and no on-failure
  // notification fires. An operator's maintenance window, or an
  // offline device under "When offline: Skip" (#15407), is a policy decision,
  // not an automation defect — the same classification the
  // `maintenance_window` admission-gate skip already carries.
  | { status: 'skipped'; message?: string }
  | { status: 'failed'; message?: string };

type ActionExecutionResult = {
  outcome: ActionExecutionOutcome;
  log: AutomationLogEntry;
  /**
   * #3445 — present when the action queued a command whose send was deferred
   * (`ActionExecutionContext.deferDelivery`). The caller MUST run it after the
   * transaction the action ran in has committed, and use the result it returns
   * in place of this one. `outcome` here is a pre-send placeholder.
   */
  afterCommit?: () => Promise<ActionExecutionResult>;
  /**
   * #15407 — skipped because the device is offline and the action says "When
   * offline: Skip". Unless "On failure" is Continue, the device's later
   * actions are skipped too. A maintenance window skip never sets this.
   */
  offlineSkip?: true;
};

/**
 * #3445 — the post-commit half of a deferred script dispatch.
 *
 * The send runs with no ambient transaction (`deliver()` opens its own short
 * system contexts, so its claim commits before the frame reaches the agent);
 * `settle` then runs in a fresh runtime context because run_script writes the
 * `queued` status for an undelivered command.
 *
 * A throwing `deliver()` is NOT an action failure: the command row is already
 * committed and still `pending` — a claim that fails rolls back on its own, and
 * a send that throws after the claim releases it first (scriptDispatch.ts) — so
 * the heartbeat claim delivers it when the agent next checks in. A failure of
 * the post-send `running` flip does not throw at all. The action is reported
 * queued.
 */
/** The pre-send result a deferred dispatch returns; the loop replaces it. */
function deferredPlaceholder(
  actionType: 'run_script' | 'execute_command',
  dispatch: Extract<DispatchScriptResult, { ok: true }>,
  actionIndex: number,
  context: ActionExecutionContext,
): ActionExecutionResult {
  return {
    outcome: {
      status: 'queued',
      commandId: dispatch.commandId,
      ...(dispatch.executionId ? { scriptExecutionId: dispatch.executionId } : {}),
      message: QUEUED_UNDELIVERED_MESSAGE,
    },
    log: logEntry(`Queued ${actionType} action; delivery deferred until commit`, 'info', {
      actionType,
      actionIndex,
      deviceId: context.device.id,
      commandId: dispatch.commandId,
    }),
  };
}

function deferredDeliveryContinuation(
  dispatch: Extract<DispatchScriptResult, { ok: true }>,
  deliver: () => Promise<DispatchScriptResult>,
  settle: (dispatch: DispatchScriptResult) => Promise<ActionExecutionResult>,
  details: { actionIndex: number; deviceId: string },
): () => Promise<ActionExecutionResult> {
  return async () => {
    let delivered: DispatchScriptResult;
    try {
      delivered = await runOutsideDbContext(deliver);
    } catch (err) {
      console.error('[automationRuntime] deferred script delivery threw; leaving the committed command queued', {
        ...details,
        commandId: dispatch.commandId,
        executionId: dispatch.executionId,
        error: err instanceof Error ? err.message : String(err),
      });
      captureException(err, undefined, {
        actionIndex: String(details.actionIndex),
        deviceId: details.deviceId,
        commandId: dispatch.commandId,
      });
      delivered = { ...dispatch, deliver: undefined, delivered: false, deliveryOutcome: 'send_failed' };
    }
    return withAutomationRuntimeDb(() => settle(delivered));
  };
}

/**
 * Which admission-gate skips are POLICY outcomes (cooldown, filters, kill
 * switch → the automation run stays green and the reason is logged) and which
 * are genuine integrity failures. `ownership_mismatch` and `device_not_in_org`
 * both mean the (org, device) pair we handed the gate does not hold — a data
 * bug or a cross-tenant move mid-flight, never an operator policy choice.
 *
 * Typed as a total Record over AgentRunSkipReason ON PURPOSE: when 3c adds a
 * new skip reason, this table stops compiling until someone classifies it. An
 * unclassified reason must never silently default to "green".
 */
const AI_TRIAGE_SKIP_IS_FAILURE: Readonly<Record<AgentRunSkipReason, boolean>> = Object.freeze({
  kill_switch_off: false,
  no_effective_agent: false,
  agent_disabled: false,
  mode_off: false,
  // Wave 6 PR 2 (#3828): the per-org circuit breaker refusing admission is a
  // deliberate safety gate, same class as kill_switch_off/agent_disabled —
  // not a data-integrity bug.
  circuit_open: false,
  trigger_filter_mismatch: false,
  maintenance_window: false,
  cooldown: false,
  max_concurrent_runs: false,
  max_runs_per_hour: false,
  org_budget_exceeded: false,
  agent_daily_budget_exceeded: false,
  // #12950 — the alert-triage share of the daily budget is used up for
  // today: a spend policy outcome like the total above, not a data bug.
  agent_profile_daily_budget_exceeded: false,
  duplicate: false,
  ownership_mismatch: true,
  device_not_in_org: true,
  // Phase 2 wave P2-1 (alert verdicts) — the verdict-profile equivalents of
  // max_concurrent_runs/max_runs_per_hour above: volume guards on a
  // high-frequency, cheap run shape, not an integrity failure.
  max_concurrent_verdict_runs: false,
  verdict_rate: false,
  // Phase 2 wave P2-2 (scheduled sweeps) — the sweep-profile equivalents,
  // same classification as the verdict pair above.
  max_concurrent_sweep_runs: false,
  sweep_rate: false,
  // Phase 2 wave P2-3 (weekly org narrative) — the narrative-profile
  // equivalents. Same classification again: a scheduled narrative run being
  // declined for volume is a cap doing its job, not a data-integrity bug.
  max_concurrent_narrative_runs: false,
  narrative_rate: false,
  // Phase 2 wave P2-4 (ticket triage) — the triage-profile equivalents. Same
  // classification again: a triage run being declined for volume is a cap
  // doing its job, not a data-integrity bug.
  max_concurrent_triage_runs: false,
  triage_rate: false,
  // Fleet Designer (W01) — the design-profile equivalents. Same
  // classification again: a design run being declined for volume is a cap
  // doing its job, not a data-integrity bug.
  max_concurrent_design_runs: false,
  design_rate: false,
  // AI patch agent (W01) — the patch-profile equivalents, same classification.
  max_concurrent_patch_runs: false,
  patch_rate: false,
  max_concurrent_research_runs: false,
  research_rate: false,
  research_auto_cap: false,
  // Execution plane W04 — every analysis refusal is a policy, volume or spend
  // gate (or a provider outage), never a data-integrity bug. `device_not_in_org`
  // stays classified where it already is.
  analysis_not_available: false,
  external_processing_disabled: false,
  workspace_capability_missing: false,
  analysis_region_unavailable: false,
  max_concurrent_analysis_runs: false,
  analysis_rate: false,
  compute_budget_exceeded: false,
  compute_credits_exhausted: false,
  too_many_input_devices: false,
  // Wisp analysis sessions W02: analysis frame refusals are policy outcomes.
  frame_too_large: false,
  site_not_in_scope: false,
  frame_empty: false,
  // Wisp analysis sessions W03: continuation and chain-bound refusals are
  // policy outcomes (or a lost race), never a data-integrity bug.
  analysis_continuation_not_found: false,
  analysis_chain_too_long: false,
  analysis_chain_budget_exceeded: false,
  workspace_unavailable: false,
  // AI model registry W03: a configuration gate (the agents' model is
  // unavailable), never a data-integrity bug.
  model_unavailable: false,
  // AI Suggested Fixes W3: memory already proves a fix; the proven suggestion
  // is attached instead of a shadow run.
  proven_fix_available: false,
  // Wisp W02: a delegation grant that is no longer usable (or no longer
  // reaches the org) is a policy outcome, not an integrity failure.
  // Unreachable today — automations never pass a grant.
  grant_inactive: false,
  grant_org_out_of_ceiling: false,
  // Wisp W05b: assessment volume guards and the grant precondition — caps and
  // policy outcomes, not integrity failures. Unreachable — automations never
  // admit an assessment.
  max_concurrent_assessment_runs: false,
  assessment_rate: false,
  assessment_requires_grant: false,
  // Wisp delegation W1 (#11084): device_troubleshooting volume guards and its
  // grant precondition. Unreachable — automations never admit that profile.
  max_concurrent_troubleshoot_runs: false,
  troubleshoot_rate: false,
  troubleshoot_requires_grant: false,
  // AI-run helpdesk loop W04 (#4176): ticket_work volume guards, its pairing
  // and the per-ticket checks. Unreachable — automations never admit that
  // profile (ticketWorkLauncher.ts is its only caller).
  max_concurrent_ticket_work_runs: false,
  ticket_work_rate: false,
  ticket_work_requires_ticket_device: false,
  ticket_work_run_active: false,
  ticket_work_ceiling: false,
  ticket_work_device_changed: false,
});

// Exported for direct unit coverage of the script_executions correlation
// (#3162); the run loop still reaches it through executeAction below.
export async function executeRunScriptAction(
  action: RunScriptAction,
  actionIndex: number,
  context: ActionExecutionContext,
): Promise<ActionExecutionResult> {
  const script = context.scriptsById.get(action.scriptId);
  if (!script) {
    return {
      outcome: { status: 'failed', message: 'Script not found' },
      log: logEntry('Script not found for run_script action', 'error', {
        actionType: action.type,
        actionIndex,
        deviceId: context.device.id,
        details: { scriptId: action.scriptId },
      }),
    };
  }

  if (!script.osTypes.includes(context.device.osType)) {
    return {
      outcome: { status: 'failed', message: 'Script OS type does not match target device' },
      log: logEntry('Script OS type does not match target device', 'error', {
        actionType: action.type,
        actionIndex,
        deviceId: context.device.id,
        details: {
          scriptId: script.id,
          deviceOsType: context.device.osType,
          scriptOsTypes: script.osTypes,
        },
      }),
    };
  }

  const parameters = action.parameters ?? {};

  // #3409 PR3 P2: the scope is preloaded ONCE per run by the caller (see
  // loadAutomationRunVariableScope) and threaded in on the context. Do NOT
  // load it here — this function runs once per device per run_script action,
  // inside runWithConcurrency, which is exactly the N-connection trap the
  // hoist removed.
  const variableScope = context.variableScope;

  // #3409 PR0: dispatchScriptToDevice owns the script_executions insert (#3162
  // — a REAL uuid row so handleScriptResult can correlate the agent's result),
  // payload build, sensitive-field encryption, queueCommand, and claim/decrypt/
  // WS-send. On a queueCommand throw it deletes its own pending execution row
  // before rethrowing (the old discardQueuelessExecution catch, now inside the
  // core). #5128 W4: the offline policy now comes from the action's
  // `whenOffline` option — 'skip' reproduces
  // queueCommandForExecution's online gate, in which case offline devices
  // short-circuit before any insert, so there is no orphan row to discard on
  // that path either.
  const dispatch = await dispatchScriptToDevice({
    device: context.device,
    source: { kind: 'saved', script, automationRunId: context.runId },
    parameters,
    triggerType: 'automation',
    trigger: context.remediationTrigger,
    triggeredBy: context.automation.createdBy ?? null,
    createdBy: context.automation.createdBy ?? null,
    // #4888 — `action.runAs` is now narrowed to the `script_run_as` enum by
    // normalizeAutomationActions (anything else becomes undefined), so this no
    // longer forwards unchecked user input and needs no cast. The `??` is the
    // whole contract the automation form's "Script default" option relies on.
    runAs: action.runAs ?? script.runAs,
    offlinePolicy: automationOfflinePolicy(action.whenOffline),
    variableScope,
    deferDelivery: context.deferDelivery,
  });

  const settle = (settled: DispatchScriptResult) =>
    settleRunScriptDispatch(settled, script.id, action, actionIndex, context);
  if (dispatch.ok && dispatch.deliver) {
    // Deliberately writes nothing: a `queued` status written here would defeat
    // the pending-guarded `running` flip that deliver() performs after commit.
    return {
      ...deferredPlaceholder('run_script', dispatch, actionIndex, context),
      afterCommit: deferredDeliveryContinuation(dispatch, dispatch.deliver, settle, {
        actionIndex,
        deviceId: context.device.id,
      }),
    };
  }
  return settle(dispatch);
}

/**
 * A device command refused because the device's organization or partner is
 * not active is not an ordinary action failure: it is thrown, so the claim
 * transaction rolls back and the device loop records the device as "tenant
 * not active" (remaining actions skipped, no on-failure notification). The
 * command queue throws the same error when it refuses on its own.
 */
function throwIfTenantRefusedDispatch(dispatch: DispatchScriptResult, deviceId: string): void {
  if (!dispatch.ok && dispatch.code === 'tenant_inactive') {
    throw new TenantInactiveCommandRefusedError(deviceId, 'script');
  }
}

/**
 * The dispatch refusals that are the operator's own choice, recorded as a skip
 * instead of a failure: a maintenance window that suppresses scripts (#4919),
 * and an offline device when THIS action says "When offline: Skip" (#15407).
 * Only the offline skip leaves the device out of its later actions, and only
 * when "On failure" is Stop or Notify (`offlineSkip`).
 * Returns null for every other refusal, including `device_offline` on an
 * action that asked to queue: that one did not get what the operator asked for.
 */
function operatorChosenSkip(
  refusal: Extract<DispatchScriptResult, { ok: false }>,
  action: RunScriptAction | ExecuteCommandAction,
  actionIndex: number,
  context: ActionExecutionContext,
  details: Record<string, unknown>,
): ActionExecutionResult | null {
  const chosen = refusal.code === 'maintenance_suppressed'
    || (refusal.code === 'device_offline' && asWhenOffline(action.whenOffline) === 'skip');
  if (!chosen) return null;
  return {
    outcome: { status: 'skipped', message: refusal.error },
    log: logEntry(`Skipped ${action.type} action: ${refusal.error}`, 'warning', {
      actionType: action.type,
      actionIndex,
      deviceId: context.device.id,
      details: { reason: refusal.code, ...details },
    }),
    ...(refusal.code === 'device_offline' ? { offlineSkip: true as const } : {}),
  };
}

async function settleRunScriptDispatch(
  dispatch: DispatchScriptResult,
  scriptId: string,
  action: RunScriptAction,
  actionIndex: number,
  context: ActionExecutionContext,
): Promise<ActionExecutionResult> {
  const script = { id: scriptId };
  if (!dispatch.ok) {
    throwIfTenantRefusedDispatch(dispatch, context.device.id);
    const skipped = operatorChosenSkip(dispatch, action, actionIndex, context, { scriptId: script.id });
    if (skipped) return skipped;
    return {
      outcome: { status: 'failed', message: dispatch.error },
      log: logEntry('Failed to queue run_script action command', 'error', {
        actionType: action.type,
        actionIndex,
        deviceId: context.device.id,
        details: { error: dispatch.error, scriptId: script.id },
      }),
    };
  }

  if (!dispatch.delivered && dispatch.executionId) {
    // Undelivered-but-queued: matches the old 'queued' status write; the core
    // only writes 'running' on actual delivery.
    await db
      .update(scriptExecutions)
      .set({ status: 'queued' })
      .where(and(
        eq(scriptExecutions.id, dispatch.executionId),
        eq(scriptExecutions.status, 'pending'),
      ));
  }

  return {
    outcome: {
      status: dispatch.delivered ? 'delivered' : 'queued',
      commandId: dispatch.commandId,
      ...(dispatch.executionId ? { scriptExecutionId: dispatch.executionId } : {}),
      ...(dispatch.delivered ? {} : { message: queuedMessageFor(dispatch.deliveryOutcome) }),
    },
    log: logEntry('Queued run_script action', 'info', {
      actionType: action.type,
      actionIndex,
      deviceId: context.device.id,
      commandId: dispatch.commandId,
      // deliveryOutcome lets an operator reading the run log distinguish
      // "queued, agent offline" (no_agent) from "we had a socket and failed
      // to reach it" (claim_lost/decrypt_failed/send_failed) — see
      // scriptDispatch.ts's DispatchScriptResult for the full enum.
      details: {
        scriptId: script.id,
        executionId: dispatch.executionId,
        deliveryOutcome: dispatch.deliveryOutcome,
        // #3409 PR3 §2.2 — the automation configured a value for a parameter
        // that is BOUND to a source, so the binding won and the configured
        // value was dropped. Automations have no parameter-capture UI, so the
        // run log is the ONLY place this warning can surface for them: an
        // author who set `parameters: {api_key: '...'}` before the script's
        // author flipped that key to a binding otherwise sees a silently
        // different run. Spread conditionally so a run log for the ~all of
        // today's automations is byte-identical to before.
        ...(dispatch.ignoredParameters.length > 0
          ? { ignoredParameterKeys: dispatch.ignoredParameters }
          : {}),
      },
    }),
  };
}

function chooseShellForDevice(deviceOsType: 'windows' | 'macos' | 'linux', requested?: string) {
  if (requested === 'powershell' || requested === 'cmd' || requested === 'bash') {
    return requested;
  }
  if (deviceOsType === 'windows') {
    return 'powershell';
  }
  return 'bash';
}

export async function executeCommandAction(
  action: ExecuteCommandAction,
  actionIndex: number,
  context: ActionExecutionContext,
): Promise<ActionExecutionResult> {
  if (action.kind === 'restart_service' && action.command.trim() === '') {
    // The agent performs the restart locally through auto_restart on the
    // delivered watch. Nothing to dispatch; record why.
    return {
      outcome: { status: 'succeeded' },
      log: logEntry('restart_service handled by the agent watch; no server-side command', 'info', { actionIndex }),
    };
  }
  const shell = chooseShellForDevice(context.device.osType, action.shell);

  // No executionId / execution row: execute_command runs ad-hoc content with
  // no `scripts` row, and `script_executions.script_id` is NOT NULL, so it can
  // never have an execution row to correlate against (the raw source kind
  // creates none — #3162). The agent doesn't need one (the command id keys the
  // execution); only the separate `script_cancel` command type reads an
  // executionId payload field.
  const dispatch = await dispatchScriptToDevice({
    device: context.device,
    source: {
      kind: 'raw',
      content: action.command,
      language: shell === 'cmd' ? 'cmd' : shell,
      provenance: `automation:${context.automation.id}`,
    },
    timeoutSeconds: 300,
    trigger: context.remediationTrigger,
    runAs: 'system',
    createdBy: context.automation.createdBy ?? null,
    offlinePolicy: automationOfflinePolicy(action.whenOffline),
    deferDelivery: context.deferDelivery,
  });

  const settle = async (settled: DispatchScriptResult) =>
    settleExecuteCommandDispatch(settled, shell, action, actionIndex, context);
  if (dispatch.ok && dispatch.deliver) {
    return {
      ...deferredPlaceholder('execute_command', dispatch, actionIndex, context),
      afterCommit: deferredDeliveryContinuation(dispatch, dispatch.deliver, settle, {
        actionIndex,
        deviceId: context.device.id,
      }),
    };
  }
  return settle(dispatch);
}

function settleExecuteCommandDispatch(
  dispatch: DispatchScriptResult,
  shell: ReturnType<typeof chooseShellForDevice>,
  action: ExecuteCommandAction,
  actionIndex: number,
  context: ActionExecutionContext,
): ActionExecutionResult {
  if (!dispatch.ok) {
    throwIfTenantRefusedDispatch(dispatch, context.device.id);
    // #4919 — `execute_command` reaches the device through the same script
    // dispatch seam (a `raw` source), so the same refusals are skips here.
    const skipped = operatorChosenSkip(dispatch, action, actionIndex, context, { shell });
    if (skipped) return skipped;
    return {
      outcome: { status: 'failed', message: dispatch.error },
      log: logEntry('Failed to queue execute_command action', 'error', {
        actionType: action.type,
        actionIndex,
        deviceId: context.device.id,
        details: { error: dispatch.error, shell },
      }),
    };
  }

  return {
    outcome: {
      status: dispatch.delivered ? 'delivered' : 'queued',
      commandId: dispatch.commandId,
      ...(dispatch.delivered ? {} : { message: queuedMessageFor(dispatch.deliveryOutcome) }),
    },
    log: logEntry('Queued execute_command action', 'info', {
      actionType: action.type,
      actionIndex,
      deviceId: context.device.id,
      commandId: dispatch.commandId,
      // See executeRunScriptAction above for why deliveryOutcome is worth
      // surfacing here.
      details: { shell, deliveryOutcome: dispatch.deliveryOutcome },
    }),
  };
}

async function sendChannelNotification(
  channel: NotificationChannelWithConfig,
  payload: {
    title: string;
    message: string;
    severity: AlertSeverity;
    orgId: string;
    alertId: string;
    deviceId: string;
    deviceName: string;
  },
): Promise<{ success: boolean; error?: string }> {
  // Sends run under system scope, so null means the channel's
  // notification_channel_configs row is missing (#6379) — refuse loudly.
  if (channel.config === null || channel.config === undefined) {
    console.error(`[AutomationRuntime] Channel ${channel.id} has no config row (notification_channel_configs) — send refused`);
    return { success: false, error: 'Notification channel has no stored configuration' };
  }
  const channelConfig = parseNotificationChannelConfig(channel.config);

  if (channel.type === 'email') {
    const recipients = getEmailRecipients(channelConfig);
    if (recipients.length === 0) {
      return {
        success: false,
        error: 'No recipients configured on email notification channel',
      };
    }

    return sendEmailNotification({
      to: recipients,
      alertName: payload.title,
      severity: payload.severity,
      summary: payload.message,
      orgName: 'Breeze',
      deviceName: payload.deviceName,
    });
  }

  if (channel.type === 'webhook') {
    const configuredMethod = asString(channelConfig.method);
    const method: 'POST' | 'PUT' = configuredMethod === 'PUT' ? 'PUT' : 'POST';
    return sendWebhookNotification(
      {
        url: asString(channelConfig.url) ?? '',
        method,
        headers: isPlainRecord(channelConfig.headers)
          ? Object.fromEntries(Object.entries(channelConfig.headers).filter(([, value]) => typeof value === 'string')) as Record<string, string>
          : undefined,
        authType: asString(channelConfig.authType) as 'none' | 'basic' | 'bearer' | 'api_key' | undefined,
        authToken: asString(channelConfig.authToken),
        authUsername: asString(channelConfig.authUsername),
        authPassword: asString(channelConfig.authPassword),
        apiKeyHeader: asString(channelConfig.apiKeyHeader),
        apiKeyValue: asString(channelConfig.apiKeyValue),
        payloadTemplate: asString(channelConfig.payloadTemplate),
      },
      {
        alertId: payload.alertId,
        alertName: payload.title,
        severity: payload.severity,
        summary: payload.message,
        orgId: payload.orgId,
        orgName: 'Breeze',
        triggeredAt: new Date().toISOString(),
        ruleId: 'automation-action',
        ruleName: 'Automation Action',
        deviceId: payload.deviceId,
        deviceName: payload.deviceName,
      },
    );
  }

  if ((channel.type === 'slack' || channel.type === 'teams') && asString(channelConfig.webhookUrl)) {
    return sendWebhookNotification(
      {
        url: asString(channelConfig.webhookUrl) ?? '',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      },
      {
        alertId: payload.alertId,
        alertName: payload.title,
        severity: payload.severity,
        summary: payload.message,
        orgId: payload.orgId,
        orgName: 'Breeze',
        triggeredAt: new Date().toISOString(),
        ruleId: 'automation-action',
        ruleName: 'Automation Action',
        deviceId: payload.deviceId,
        deviceName: payload.deviceName,
      },
    );
  }

  return {
    success: false,
    error: `Notification channel type ${channel.type} is not implemented`,
  };
}

async function executeSendNotificationAction(
  action: SendNotificationAction,
  actionIndex: number,
  context: ActionExecutionContext,
): Promise<ActionExecutionResult> {
  const channel = context.channelsById.get(action.notificationChannelId);
  if (!channel) {
    return {
      outcome: { status: 'failed', message: 'Notification channel not found' },
      log: logEntry('Notification channel not found for send_notification action', 'error', {
        actionType: action.type,
        actionIndex,
        deviceId: context.device.id,
        details: { notificationChannelId: action.notificationChannelId },
      }),
    };
  }

  const title = action.title ?? `${context.automation.name} notification`;
  const message = action.message ?? `Automation ${context.automation.name} executed on ${context.device.hostname}`;
  const severity = action.severity ?? 'info';
  const syntheticAlertId = `${context.runId}:${context.device.id}:${actionIndex}`;

  const sendResult = await sendChannelNotification(channel, {
    title,
    message,
    severity,
    // The DEVICE's org — a partner-wide automation's orgId is NULL (#2133).
    orgId: context.device.orgId,
    alertId: syntheticAlertId,
    deviceId: context.device.id,
    deviceName: context.device.displayName ?? context.device.hostname,
  });

  if (!sendResult.success) {
    return {
      outcome: { status: 'failed', message: sendResult.error },
      log: logEntry('send_notification action failed', 'error', {
        actionType: action.type,
        actionIndex,
        deviceId: context.device.id,
        channelId: channel.id,
        details: { error: sendResult.error },
      }),
    };
  }

  return {
    outcome: { status: 'succeeded' },
    log: logEntry('send_notification action completed', 'info', {
      actionType: action.type,
      actionIndex,
      deviceId: context.device.id,
      channelId: channel.id,
    }),
  };
}

async function executeCreateAlertAction(
  action: CreateAlertAction,
  actionIndex: number,
  context: ActionExecutionContext,
): Promise<ActionExecutionResult> {
  // Alert rows (and their backing rule/template) take the DEVICE's org —
  // playbook rule 5: a partner-wide automation (orgId NULL) never owns child
  // rows; each alert lands in the org whose device raised it (#2133).
  const deviceLabel = context.device.displayName || context.device.hostname;
  const templateContext = {
    device: deviceLabel,
    deviceName: deviceLabel,
    hostname: context.device.hostname,
  };
  const title = interpolateAlertTemplate(
    action.alertTitle ?? `${context.automation.name} automation alert`,
    templateContext,
  );
  const message = interpolateAlertTemplate(action.alertMessage, templateContext);

  // Tool Catalog W06 (#5221): the row writer is shared with the flow
  // `create_alert` built-in (services/alertCreation.ts). It stages
  // `alert.triggered`, which the outbox publishes after this action's
  // transaction commits (#11348).
  const createdAlert = await createAutomationStyleAlert({
    orgId: context.device.orgId,
    deviceId: context.device.id,
    severity: action.alertSeverity,
    title,
    message,
    provenance: { kind: 'automation', automationId: context.automation.id, runId: context.runId },
  });

  if (!createdAlert) {
    return {
      outcome: { status: 'failed', message: 'Failed to create alert' },
      log: logEntry('Failed to create alert from create_alert action', 'error', {
        actionType: action.type,
        actionIndex,
        deviceId: context.device.id,
      }),
    };
  }

  return {
    outcome: { status: 'succeeded' },
    log: logEntry('create_alert action created alert successfully', 'info', {
      actionType: action.type,
      actionIndex,
      deviceId: context.device.id,
      alertId: createdAlert.alertId,
    }),
  };
}

/**
 * AI agents wave 3d (#3824). Hands ONE alert to 3c's admission gate
 * (`createAndEnqueueAgentRun`) — the single entry point that resolves the
 * effective policy, applies trigger filters/cooldown/caps/dedupe, inserts the
 * ledger row and enqueues. This action never touches the ai-agent queue
 * directly and never runs an agent inline.
 *
 * The action carries no config: the agent comes from
 * `automation.managedByAgentId` and the device from the event-target binding
 * that `processTriggerEvent` established (`boundDeviceIds: [payload.deviceId]`),
 * so a managed run is one alert → one device → one agent run, never a fan-out
 * across the automation's configured target set.
 *
 * The loop guard — never triage an alert that an automation itself created —
 * lives UPSTREAM in `jobs/automationWorker.processTriggerEvent`
 * (`managed_automation_skips_automation_created_alerts`), because only the raw
 * event payload still carries `automationId`; `AutomationTriggerContext`
 * deliberately does not. Do not re-implement it here.
 *
 * AI patch agent W04 (#5750): this is ALSO the one place alert-driven
 * remediation is routed. A patch-classified alert (`resolveAlertCategory`,
 * fail-closed) is offered to the PATCH agent exclusively — device-less,
 * `triggerRef.focusDeviceId` set — and falls back to the triage admission
 * only when the gate declines it, with the reason recorded on the triage
 * run's `triggerRef.patchWorkFallbackReason` (`patchFallbackFor`). The
 * verdict lane (`alertVerdictSubscriber`) is untouched by all of this.
 */
/**
 * AI patch agent W04 (#5750) — the recorded reason a patch-classified alert
 * fell back to triage. `no_patch_agent`, `patch_agent_off` and
 * `patch_agent_circuit_open` are the three named opt-out shapes; everything
 * else the gate can answer is `patch_agent_skipped` with the raw skip kept
 * beside it, so the trace still says exactly which admission rule declined.
 */
export function patchFallbackFor(skipped: AgentRunSkipReason): Record<string, unknown> {
  switch (skipped) {
    case 'no_effective_agent':
      return { patchWorkFallbackReason: 'no_patch_agent' };
    case 'agent_disabled':
    case 'mode_off':
      return { patchWorkFallbackReason: 'patch_agent_off' };
    case 'circuit_open':
      return { patchWorkFallbackReason: 'patch_agent_circuit_open' };
    default:
      return { patchWorkFallbackReason: 'patch_agent_skipped', patchWorkSkipReason: skipped };
  }
}

async function executeAiTriageAction(
  _action: AiTriageAction,
  actionIndex: number,
  context: ActionExecutionContext,
): Promise<ActionExecutionResult> {
  const agentId = context.automation.managedByAgentId;
  if (!agentId) {
    const message = 'ai_triage action on an unmanaged automation — refusing';
    return {
      outcome: { status: 'failed', message },
      log: logEntry(message, 'error', {
        actionType: 'ai_triage',
        actionIndex,
        deviceId: context.device.id,
      }),
    };
  }

  const trigger = context.trigger;
  // Typed off the frozen 3c input rather than restated structurally, so a
  // change to the gate's alertContext shape surfaces here as a compile error.
  // Built for every triggering event (see below); omitted only for a run
  // with no trigger.
  let alertContext: CreateAgentRunInput['alertContext'];

  // AI patch agent W04 (#5750) — classify BEFORE building the admission so the
  // patch route and the triage fallback share one resolution. Fail-closed:
  // no alert, or nothing resolving, is "not patch work" and triage keeps it.
  const classification = trigger?.alertId
    ? await resolveAlertCategory(trigger.alertId, context.device.orgId)
    : null;

  // A triggering event always carries an admission context. A trigger with no
  // severity (an event type with no alert row behind it) is admitted at the
  // lowest severity with no rule and no category: leaving the context out
  // would skip the agent's trigger filters entirely, so a missing value would
  // admit more than any real alert does. A run with no triggering event at all
  // (a person ran it) carries none, as before.
  if (trigger) {
    const [deviceRow] = await db
      .select({ tags: devices.tags })
      .from(devices)
      .where(eq(devices.id, context.device.id))
      .limit(1);

    alertContext = {
      severity: trigger.severity ?? 'info',
      ruleId: trigger.ruleId,
      siteId: context.device.siteId,
      deviceTags: deviceRow?.tags ?? [],
      category: classification?.category ?? null,
      // #6749 — lifecycle-source exclusion (e.g. warranty_evaluator), same
      // read as `classification` above (see patchWorkClassifier.ts).
      source: classification?.source ?? null,
    };
  }

  const baseTriggerRef = {
    automationId: context.automation.id,
    automationRunId: context.runId,
    alertRuleId: trigger?.ruleId ?? null,
    managedByAgentId: agentId,
  };

  // #7187 — under the dispatch loop (`deferDelivery`) this runs inside the
  // per-device claim transaction, a SYSTEM context the gate's own
  // `inSystemDbContext` joins, so the ledger row is uncommitted when the gate
  // returns. The gate then hands back `enqueue()` instead of enqueueing, and it
  // runs as this action's `afterCommit`. Direct callers keep the immediate path.
  const admit = (admission: CreateAgentRunInput) => (context.deferDelivery
    ? createAndEnqueueAgentRun(admission, { deferEnqueue: true })
    : createAndEnqueueAgentRun(admission));

  let result: Awaited<ReturnType<typeof createAndEnqueueAgentRun>> | null = null;
  // Which lane actually produced `result` — the action type stays `ai_triage`
  // (that is the automation action), but every message and log below names
  // the lane so a technician reading "why did the patch agent not pick this
  // up" is not sent to the triage agent's config.
  let routedTo: 'patch' | 'triage' = 'triage';
  // Why triage got (or kept) the alert. Recorded on the triage run's
  // triggerRef so a technician can see that a patch alert fell back and why.
  let patchWorkFallback: Record<string, unknown> = { patchWorkFallbackReason: 'not_patch_work' };

  if (classification?.isPatchWork && trigger?.alertId) {
    // EXCLUSIVE routing: a patch-classified alert is offered to the PATCH
    // agent first, as a device-less run with a focus hint (rule 8a's mirror
    // refuses `deviceId !== null` on the patch profile — a reactive patch run
    // is org-scoped, not a device run). The gate's own skips are the
    // fallback signals: no agent / disabled / mode off / circuit open each
    // fall through to triage with the reason recorded, so a fallback can
    // never bypass an org opt-out or an open circuit. Any OTHER skip (a
    // trigger filter, the patch caps, a maintenance hold) falls back too —
    // the pre-W04 behaviour for that alert was a triage run, and an alert
    // must never be dropped because neither agent claimed it. `duplicate` is
    // the one exception: the patch agent already owns this alert.
    result = await admit({
      orgId: context.device.orgId,
      kind: 'patch',
      profile: 'patch',
      triggerKind: 'alert',
      deviceId: null,
      alertId: trigger.alertId,
      triggerEventId: trigger.eventId ?? null,
      triggerRef: { ...baseTriggerRef, focusDeviceId: context.device.id, routedFrom: 'triage' },
      ...(alertContext ? { alertContext: { ...alertContext, focusDeviceId: context.device.id } } : {}),
      dedupeKey: `patch-alert:${trigger.alertId}`,
    });
    routedTo = 'patch';

    if (!result.created && result.skipped !== 'duplicate') {
      patchWorkFallback = patchFallbackFor(result.skipped);
      result = null;
      routedTo = 'triage';
    }
  }

  if (result === null) {
    // managedByAgentId is attribution/bookkeeping. The admission gate resolves
    // the effective triage agent for the device org; an org override wins over
    // the managed baseline, while both ids remain traceable through triggerRef.
    const triageAdmission: CreateAgentRunInput = {
      orgId: context.device.orgId,
      kind: 'triage',
      triggerKind: 'alert',
      deviceId: context.device.id,
      alertId: trigger?.alertId ?? null,
      triggerEventId: trigger?.eventId ?? null,
      triggerRef: { ...baseTriggerRef, ...patchWorkFallback },
      ...(alertContext ? { alertContext } : {}),
      dedupeKey: trigger?.alertId
        ? `alert:${trigger.alertId}`
        : `event:${trigger?.eventId ?? context.runId}`,
    };
    // AI Suggested Fixes W3 (Q1 = C) — the triage lane ONLY, never the patch
    // route. Admission asks this after its opt-out gates and only in shadow
    // mode; it runs inside admission's system context and only reads. It
    // answers "would memory attach a fix", not "is a fix proven", so a proven
    // fix that cannot become a runnable row never suppresses the run.
    const memoryAlertId = trigger?.alertId ?? null;
    const memorySource = memoryAlertId
      ? { sourceType: 'alert' as const, sourceId: memoryAlertId, orgId: context.device.orgId }
      : null;
    result = await admit(memorySource
      ? { ...triageAdmission, provenFixProbe: () => hasAttachableProvenFix(memorySource) }
      : triageAdmission);

    if (!result.created && result.skipped === 'proven_fix_available' && memorySource) {
      // Idempotent (W1 Task 17: an upsert for script rows, insert-on-conflict-
      // do-nothing for the rest), so a redelivered alert re-attaches nothing
      // new. Joins the dispatch loop's claim transaction when there is one,
      // else opens one context of its own (never nested). The savepoint keeps
      // a failed attach from aborting that claim transaction; a failure falls
      // through to admitting the run below, like an attach that wrote nothing.
      let attached = 0;
      try {
        ({ attached } = await inSystemDbContext(
          () => withDbTransaction(() => attachProvenFixes(memorySource)),
          'automationRuntime.aiTriage.provenFix',
        ));
      } catch (error) {
        console.error('[automationRuntime] proven-fix attach failed; admitting the triage run', {
          alertId: memoryAlertId, orgId: context.device.orgId, error,
        });
        captureException(error, undefined, { alertId: memorySource.sourceId, orgId: context.device.orgId, stage: 'proven_fix_attach' });
      }
      if (attached > 0) {
        const message = 'ai_triage skipped: proven_fix_available (proven fix attached; shadow triage run not started)';
        return {
          outcome: { status: 'succeeded' },
          log: logEntry(message, 'info', {
            actionType: 'ai_triage', actionIndex, deviceId: context.device.id, details: { routedTo, attached },
          }),
        };
      }
      // The probe saw an attachable fix and the attach then wrote nothing
      // (memory changed in between) or failed. An alert must never be left with neither
      // a suggestion nor a triage run, so admit the run as before the probe.
      console.warn('[automationRuntime] proven fix vanished between probe and attach; admitting the triage run', {
        alertId: memoryAlertId, orgId: context.device.orgId,
      });
      result = await admit(triageAdmission);
    }
  }

  if (result.created && result.enqueue) {
    const { enqueue, run } = result;
    const lane = routedTo;
    return {
      // Pre-enqueue placeholder: stamped (with the agent run correlation) in
      // the claim transaction, then replaced by what `afterCommit` returns.
      ...aiTriageActionResult(result, lane, actionIndex, context.device.id),
      afterCommit: async () => {
        let enqueued: CreateAgentRunResult;
        try {
          enqueued = await runOutsideDbContext(enqueue);
        } catch (err) {
          // Step 10 catches its own failures, so this is unexpected. Whether
          // the job landed is unknown; fail the action loudly rather than
          // report a triage that may never run (the stall reaper closes the
          // row if it was not enqueued).
          console.error('[automationRuntime] deferred ai_triage enqueue threw', {
            actionIndex,
            deviceId: context.device.id,
            agentRunId: run.id,
            error: err instanceof Error ? err.message : String(err),
          });
          captureException(err, undefined, {
            actionIndex: String(actionIndex),
            deviceId: context.device.id,
            agentRunId: run.id,
          });
          enqueued = { created: true, run: { ...run, status: 'failed', errorCode: 'enqueue_failed' } };
        }
        return aiTriageActionResult(enqueued, lane, actionIndex, context.device.id);
      },
    };
  }

  return aiTriageActionResult(result, routedTo, actionIndex, context.device.id);
}

/** Maps the admission gate's answer to the ai_triage action's outcome. */
function aiTriageActionResult(
  result: CreateAgentRunResult,
  routedTo: 'patch' | 'triage',
  actionIndex: number,
  deviceId: string,
): ActionExecutionResult {
  if (result.created) {
    // `created` is NOT "queued". 3c's gate inserts the ledger row first and
    // announces/enqueues afterwards; when the publish or the BullMQ enqueue
    // throws (a Redis blip is enough) it marks the row `failed` /
    // `enqueue_failed` and STILL returns created:true with the failed run
    // (runService step 10). Branching on `created` alone would log
    // "queued agent run" at info, complete the automation run green, and leave
    // NO worker job — while the row now owns (org_id, dedupe_key), so every
    // redelivery of the same alert answers `duplicate` (a non-failure here) and
    // the alert is never triaged. The manual trigger route answers 503 on this
    // exact signal; the automation's equivalent is a failed action.
    if (result.run.status === 'failed' || result.run.errorCode === 'enqueue_failed') {
      const message = routedTo === 'patch'
        ? 'ai_triage: patch agent run was created but could not be enqueued'
        : 'ai_triage agent run was created but could not be enqueued';
      return {
        outcome: { status: 'failed', message },
        log: logEntry(message, 'error', {
          actionType: 'ai_triage',
          actionIndex,
          deviceId,
          details: {
            agentRunId: result.run.id,
            routedTo,
            errorCode: result.run.errorCode ?? 'enqueue_failed',
          },
        }),
      };
    }

    // #5290 — the child agent run completes out-of-band and reports through
    // ai.agent.run.* events. The action result now CARRIES that correlation
    // (automation_action_results.agent_run_id), so the action stays queued and
    // is terminalised by the child's own terminal event. Reporting successful
    // enqueue as `succeeded` used to aggregate the run to `completed` for a
    // response that had not run — which W03 then wrote onto the episode.
    const queuedMessage = routedTo === 'patch' ? 'ai_triage queued patch agent run' : 'ai_triage queued agent run';
    return {
      outcome: { status: 'queued', agentRunId: result.run.id, message: queuedMessage },
      log: logEntry(queuedMessage, 'info', {
        actionType: 'ai_triage',
        actionIndex,
        deviceId,
        details: { agentRunId: result.run.id, routedTo },
      }),
    };
  }

  const hardFailure = AI_TRIAGE_SKIP_IS_FAILURE[result.skipped] ?? true;
  const message = routedTo === 'patch' ? `ai_triage skipped (patch): ${result.skipped}` : `ai_triage skipped: ${result.skipped}`;
  return {
    outcome: hardFailure ? { status: 'failed', message } : { status: 'succeeded' },
    log: logEntry(message, hardFailure ? 'error' : 'info', {
      actionType: 'ai_triage', actionIndex, deviceId, details: { routedTo },
    }),
  };
}

async function executeAction(
  action: AutomationAction,
  actionIndex: number,
  context: ActionExecutionContext,
): Promise<ActionExecutionResult> {
  if (action.type === 'run_script') {
    return executeRunScriptAction(action, actionIndex, context);
  }

  if (action.type === 'execute_command') {
    return executeCommandAction(action, actionIndex, context);
  }

  if (action.type === 'send_notification') {
    return executeSendNotificationAction(action, actionIndex, context);
  }

  if (action.type === 'create_alert') {
    return executeCreateAlertAction(action, actionIndex, context);
  }

  if (action.type === 'ai_triage') {
    return executeAiTriageAction(action, actionIndex, context);
  }

  return {
    outcome: { status: 'failed', message: 'Unsupported action type' },
    log: logEntry(`Unsupported action type ${(action as { type?: string }).type ?? 'unknown'}`, 'error', {
      actionIndex,
      deviceId: context.device.id,
    }),
  };
}

/** The ledger write that describes one action's dispatch outcome. */
function actionDispatchInput(
  runId: string,
  deviceId: string,
  actionIndex: number,
  result: ActionExecutionResult,
): Parameters<typeof stampClaimedAutomationActionOutcome>[0] {
  const { outcome } = result;
  return {
    runId,
    deviceId,
    actionIndex,
    status: outcome.status,
    ...('commandId' in outcome && outcome.commandId ? { commandId: outcome.commandId } : {}),
    ...('scriptExecutionId' in outcome && outcome.scriptExecutionId
      ? { scriptExecutionId: outcome.scriptExecutionId }
      : {}),
    ...('agentRunId' in outcome && outcome.agentRunId ? { agentRunId: outcome.agentRunId } : {}),
    message: 'message' in outcome && outcome.message
      ? outcome.message
      : result.log.message,
  };
}

/** Returns whether the ledger row changed (and was therefore reconciled). */
export async function persistActionExecutionOutcome(
  runId: string,
  deviceId: string,
  actionIndex: number,
  result: ActionExecutionResult,
): Promise<boolean> {
  return recordAutomationRuntimeActionDispatch(actionDispatchInput(runId, deviceId, actionIndex, result));
}

async function skipTrailingAutomationActions(
  runId: string,
  deviceId: string,
  actions: readonly AutomationAction[],
  failedActionIndex: number,
): Promise<void> {
  for (let actionIndex = failedActionIndex + 1; actionIndex < actions.length; actionIndex += 1) {
    await recordAutomationRuntimeActionDispatch({
      runId,
      deviceId,
      actionIndex,
      status: 'skipped',
      message: 'Skipped after an earlier automation action failed',
      // #3189 — a trailing action another attempt of this run already claimed
      // is that attempt's to finish; never skip it out from under it.
      onlyFromPending: true,
    });
  }
}

/**
 * #15407 — stored on a device's later actions after an offline skip under Stop
 * or Notify. A replay recognises the row by it and stops the device there, as
 * the first attempt did.
 */
const SKIPPED_AFTER_OFFLINE_MESSAGE = 'Skipped: the device was offline at an earlier action';

const REPLAYED_ACTION_MESSAGE =
  'Action already dispatched by an earlier attempt of this run; not dispatched again';

type ReplayedAction =
  | { kind: 'terminal_ok' }
  | { kind: 'left_out_offline' }
  | { kind: 'terminal_failed'; message: string }
  | { kind: 'in_flight' };

/**
 * #3189 — classify an action another attempt of this run already claimed.
 * Nothing is sent: a committed-but-undelivered command is still `pending` in
 * device_commands and the heartbeat claim delivers it, and a notification or
 * alert already carries its stamped terminal outcome.
 */
function classifyReplayedAction(state: AutomationActionLedgerState): ReplayedAction {
  switch (state.status) {
    case 'skipped':
      return { kind: state.message === SKIPPED_AFTER_OFFLINE_MESSAGE ? 'left_out_offline' : 'terminal_ok' };
    case 'succeeded':
      return { kind: 'terminal_ok' };
    case 'failed':
    case 'timed_out':
    case 'cancelled':
      return { kind: 'terminal_failed', message: state.error ?? state.message ?? `Action ${state.status}` };
    default:
      return { kind: 'in_flight' };
  }
}

function replayedActionLog(
  state: AutomationActionLedgerState,
  actionIndex: number,
  deviceId: string,
): AutomationLogEntry {
  return logEntry(REPLAYED_ACTION_MESSAGE, 'info', {
    actionIndex,
    deviceId,
    ...(state.commandId ? { commandId: state.commandId } : {}),
    details: {
      status: state.status,
      ...(state.scriptExecutionId ? { executionId: state.scriptExecutionId } : {}),
      ...(state.deploymentResultId ? { deploymentResultId: state.deploymentResultId } : {}),
      ...(state.agentRunId ? { agentRunId: state.agentRunId } : {}),
    },
  });
}

/** A claimed action with nothing to correlate a result by can never finish. */
function hasCorrelation(state: AutomationActionLedgerState): boolean {
  return Boolean(state.commandId || state.scriptExecutionId || state.deploymentResultId || state.agentRunId);
}

/** Use recorded event identity when available; otherwise the configured
 * automation or policy is the known cause. Do not parse triggeredBy text. */
function automationRemediationTrigger(source: {
  automationId?: string;
  configPolicyId?: string;
  triggerContext?: AutomationTriggerContext;
}): RemediationTrigger {
  if (source.configPolicyId) {
    return { kind: 'policy', refId: source.configPolicyId, key: buildTriggerKey(['policy', source.configPolicyId]) };
  }
  if (source.triggerContext?.alertId) {
    return { kind: 'alert', refId: source.triggerContext.alertId, key: alertTriggerKey(null, source.triggerContext.ruleId) };
  }
  return { kind: 'automation', refId: source.automationId ?? null, key: buildTriggerKey(['automation', source.automationId ?? '']) };
}

async function seedDeviceAutomationActions(
  runId: string,
  device: { id: string; orgId: string },
  actions: readonly AutomationAction[],
  trigger: RemediationTrigger,
): Promise<void> {
  const seeded = await withAutomationRuntimeDb(() => seedAutomationActionResults({
    trigger,
    runId,
    device,
    actions: actions.map((action, actionIndex) => ({ actionIndex, actionType: action.type })),
  }));
  // #8104 — the run was cancelled after the pre-seed fence check. Nothing was
  // inserted for this device, and every row seeded before the cancel committed
  // was terminalised by the cancel itself, so stop the run the same way the
  // fence does. Both runners' callers treat RunCancelledError as "stop, quietly".
  if (seeded === 'run_cancelled') throw new RunCancelledError(runId);
  if (seeded === 'run_finished') throw new RunFinishedError(runId, 'finished');
}

/** The outcome a run ended with while a job was about to start it. */
async function outcomeOfFinishedRun(runId: string): Promise<{
  status: AutomationRunOutcomeStatus;
  devicesSucceeded: number;
  devicesFailed: number;
}> {
  const [run] = await withAutomationRuntimeDb(() => db.select().from(automationRuns).where(eq(automationRuns.id, runId)).limit(1));
  return (run && terminalRunOutcome(run)) ?? { status: 'failed', devicesSucceeded: 0, devicesFailed: 0 };
}

async function sendOnFailureNotifications(
  automation: AutomationRow,
  channelsById: Map<string, NotificationChannelWithConfig>,
  notificationTargets: NotificationTargets | undefined,
  details: {
    runId: string;
    deviceId: string;
    /** The failing DEVICE's org — automation.orgId is NULL for partner-wide (#2133). */
    deviceOrgId: string;
    message: string;
  },
): Promise<AutomationLogEntry[]> {
  const logs: AutomationLogEntry[] = [];

  const channelIds = notificationTargets?.channelIds ?? [];
  for (const channelId of channelIds) {
    const channel = channelsById.get(channelId);
    if (!channel) {
      logs.push(logEntry('On-failure notification channel not found', 'warning', {
        channelId,
        deviceId: details.deviceId,
      }));
      continue;
    }

    const sendResult = await sendChannelNotification(channel, {
      title: `${automation.name} action failed`,
      message: details.message,
      severity: 'high',
      orgId: details.deviceOrgId,
      alertId: `${details.runId}:${details.deviceId}:failure`,
      deviceId: details.deviceId,
      deviceName: details.deviceId,
    });

    logs.push(logEntry(
      sendResult.success
        ? 'On-failure notification sent'
        : `On-failure notification failed: ${sendResult.error ?? 'unknown error'}`,
      sendResult.success ? 'info' : 'error',
      {
        channelId,
        deviceId: details.deviceId,
      },
    ));
  }

  return logs;
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  handler: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;

  let current = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (current < items.length) {
      const index = current;
      current += 1;
      const item = items[index];
      if (item !== undefined) {
        await handler(item, index);
      }
    }
  });

  await Promise.all(workers);
}

/**
 * #7187 — the post-commit half of an automation deployment created with
 * `deferDelivery`. Pushes the live agents' software_install commands with no
 * ambient context (each claim opens and commits its own short transaction
 * before its push), then upgrades each pushed device's ledger row from the
 * in-transaction `queued` stamp to `delivered`, which is what the immediate
 * path used to stamp. Never throws: a push that did not happen leaves the
 * committed command queued for the heartbeat claim, and a failed upgrade is
 * bookkeeping — the install's own result still closes the action.
 */
async function deliverCommittedDeployment(
  runId: string,
  actionIndex: number,
  result: Pick<CreateSoftwareDeploymentResult, 'deploymentId' | 'deviceResults'>,
  deliver: () => Promise<SoftwareInstallDeliveryReport>,
): Promise<void> {
  let report: SoftwareInstallDeliveryReport;
  try {
    report = await runOutsideDbContext(deliver);
  } catch (err) {
    console.error('[automationRuntime] deferred software deployment delivery threw; commands stay queued', {
      runId,
      actionIndex,
      deploymentId: result.deploymentId,
      error: err instanceof Error ? err.message : String(err),
    });
    captureException(err, undefined, { runId, actionIndex: String(actionIndex), deploymentId: result.deploymentId });
    return;
  }
  const byDevice = new Map(result.deviceResults.map((deviceResult) => [deviceResult.deviceId, deviceResult]));
  for (const deviceId of report.deliveredDeviceIds) {
    const deviceResult = byDevice.get(deviceId);
    try {
      await recordAutomationRuntimeActionDispatch({
        runId,
        deviceId,
        actionIndex,
        status: 'delivered',
        ...(deviceResult?.deploymentResultId ? { deploymentResultId: deviceResult.deploymentResultId } : {}),
        ...(deviceResult?.deviceCommandId ? { commandId: deviceResult.deviceCommandId } : {}),
      });
    } catch (err) {
      console.error('[automationRuntime] failed to record a delivered software deployment action', {
        runId,
        actionIndex,
        deviceId,
        error: err instanceof Error ? err.message : String(err),
      });
      captureException(err, undefined, { runId, actionIndex: String(actionIndex), deviceId });
    }
  }
}

/**
 * Batched pass for `deploy_software` actions. Called ONCE per automation run
 * after the per-device action loop. Creates one softwareDeployments row per
 * action, filtering out devices whose OS is unsupported or whose installed
 * version is already current.
 */
export async function executeDeploySoftwareActions(args: {
  actions: AutomationAction[];
  /** Restrict a batched pass to these original normalized action indexes. */
  actionIndexes?: ReadonlySet<number>;
  // Devices carry their own orgId: deployments are org-owned child rows, so a
  // partner-wide automation (#2133) creates ONE deployment per device org.
  // For an org-owned automation every device shares its org — one deployment,
  // exactly the previous behavior.
  devices: Array<{ id: string; osType: 'windows' | 'macos' | 'linux'; orgId: string }>;
  createdBy: string | null;
  runId: string;
  resolvedReferences?: ResolvedAutomationReferences;
}): Promise<{
  logs: AutomationLogEntry[];
  deployedDeviceIds: Set<string>;
  failedDeviceIds: Set<string>;
  /**
   * Devices whose install the deployment refused because their organization or
   * partner is not active. Recorded failed with that reason; never in
   * `failedDeviceIds`, so the caller stops them without the failure policy.
   */
  tenantRefusedDeviceIds: Set<string>;
  /**
   * #3189 — devices whose action another attempt of this run already claimed.
   * Nothing was dispatched for them here; the caller continues from `state`.
   */
  replayed: Array<{ deviceId: string; actionIndex: number; state: AutomationActionLedgerState }>;
  failed: boolean;
}> {
  const deployActions = args.actions
    .map((action, actionIndex) => ({ action, actionIndex }))
    .filter((entry): entry is { action: DeploySoftwareAction; actionIndex: number } =>
      entry.action.type === 'deploy_software'
      && (!args.actionIndexes || args.actionIndexes.has(entry.actionIndex)));
  const logs: AutomationLogEntry[] = [];
  const deployedDeviceIds = new Set<string>();
  // Devices whose deployment dispatch FAILED — used to reconcile per-device
  // result rows so a deploy-only run doesn't report those devices as `success`
  // (#2023). deployedDeviceIds and failedDeviceIds are disjoint.
  const failedDeviceIds = new Set<string>();
  const tenantRefusedDeviceIds = new Set<string>();
  const replayed: Array<{ deviceId: string; actionIndex: number; state: AutomationActionLedgerState }> = [];
  let failed = false;
  if (deployActions.length === 0) {
    return { logs, deployedDeviceIds, failedDeviceIds, tenantRefusedDeviceIds, replayed, failed };
  }

  // Lazy imports — avoid pulling the command-queue / relay-facade import graph
  // into partial-mock test suites at module-load time.
  const { createSoftwareDeployment } = await import('./softwareDeployment');
  const {
    isDeviceSoftwareCurrent,
    latestVersionsFromResolvedAutomationReferences,
    resolveLatestVersionsByCatalogId,
  } = await import('./softwareCurrency');

  // Protected runtime paths always pass ownership-resolved rows. The fallback
  // remains for isolated legacy callers of this exported batch helper only.
  const latest = args.resolvedReferences
    ? latestVersionsFromResolvedAutomationReferences(args.resolvedReferences)
    : await withAutomationRuntimeDb(() => resolveLatestVersionsByCatalogId(
      [...new Set(deployActions.map(({ action }) => action.catalogId))],
    ));

  /**
   * #3189 — a deterministic, no-effect outcome (no latest version, unsupported
   * OS, already current) is written pending-only: the CAS from `pending` IS
   * the claim. If another attempt already claimed the action, its state wins
   * and the device is reported as replayed. Returns whether this write landed.
   */
  const recordUnclaimedOutcome = async (
    deviceId: string,
    actionIndex: number,
    status: 'failed' | 'skipped',
    message: string,
  ): Promise<boolean> => {
    const recorded = await recordAutomationRuntimeActionDispatch({
      runId: args.runId,
      deviceId,
      actionIndex,
      status,
      message,
      onlyFromPending: true,
    });
    if (recorded) return true;
    const state = await withAutomationRuntimeDb(() => readAutomationActionState({
      runId: args.runId,
      deviceId,
      actionIndex,
    }));
    if (state && state.status !== 'pending') {
      replayed.push({ deviceId, actionIndex, state });
      return false;
    }
    // No row at all: nothing to deduplicate against, so keep the old
    // behaviour of reporting the outcome this attempt decided.
    return true;
  };

  for (const { actionIndex, action } of deployActions) {
    const info = latest.get(action.catalogId);
    if (!info) {
      let anyRecorded = false;
      for (const device of args.devices) {
        if (await recordUnclaimedOutcome(device.id, actionIndex, 'failed', 'No latest software version is available')) {
          failed = true;
          anyRecorded = true;
          failedDeviceIds.add(device.id);
        }
      }
      if (anyRecorded) {
        logs.push(logEntry('deploy_software has no latest version for catalog', 'error', {
          actionType: action.type,
          actionIndex,
          details: { catalogId: action.catalogId },
        }));
      }
      continue;
    }
    const supportedOs: string[] = Array.isArray(info.version.supportedOs)
      ? (info.version.supportedOs as string[])
      : [];
    // Deployments are org-owned: group eligible devices by their org so a
    // partner-wide automation creates one deployment per member org (#2133).
    const eligibleByOrg = new Map<string, string[]>();
    for (const device of args.devices) {
      if (supportedOs.length > 0 && !supportedOs.includes(device.osType)) {
        if (await recordUnclaimedOutcome(device.id, actionIndex, 'skipped', 'Software is not supported on this device OS')) {
          logs.push(logEntry(`Skipped ${info.catalogName}: unsupported OS`, 'info', {
            actionType: action.type,
            actionIndex,
            deviceId: device.id,
            details: { deviceOsType: device.osType, supportedOs },
          }));
        }
        continue;
      }
      if (await withAutomationRuntimeDb(() =>
        isDeviceSoftwareCurrent(device.id, action.catalogId, info.catalogName, info.version.version))) {
        if (await recordUnclaimedOutcome(device.id, actionIndex, 'skipped', 'Software is already current')) {
          logs.push(logEntry(`Skipped ${info.catalogName}: already current`, 'info', {
            actionType: action.type,
            actionIndex,
            deviceId: device.id,
            details: { version: info.version.version },
          }));
        }
        continue;
      }
      const bucket = eligibleByOrg.get(device.orgId) ?? [];
      bucket.push(device.id);
      eligibleByOrg.set(device.orgId, bucket);
    }
    if (eligibleByOrg.size === 0) continue;

    for (const [orgId, eligible] of eligibleByOrg) {
      // #3189 — claim, create and stamp in ONE transaction. A replay of this
      // run finds the claimed devices past `pending` and reuses their stamped
      // deployment result instead of creating a second deployment.
      const batch = await withAutomationRuntimeDb(async () => {
        const claims = await claimAutomationActionDispatches({
          runId: args.runId,
          actionIndex,
          deviceIds: eligible,
        });
        if (claims.runCancelled) throw new RunCancelledError(args.runId);
        if (claims.claimed.length === 0) return { claims, result: null };
        const result = await createSoftwareDeployment({
          orgId,
          softwareVersionId: info.version.id,
          deploymentType: 'install',
          deviceIds: claims.claimed,
          scheduleType: 'immediate',
          createdBy: args.createdBy,
          name: `Automation: deploy ${info.catalogName}`,
          // #7187: the deployment and its device_commands rows are written in
          // THIS transaction, so the push to a live agent waits for its commit
          // (`result.deliver` below) or a fast agent answers against a command
          // the result path cannot see yet.
          deferDelivery: true,
        });
        const byDevice = new Map((result.deviceResults ?? []).map((deviceResult) => [deviceResult.deviceId, deviceResult]));
        const dispatched = new Set(result.dispatchedDeviceIds);
        // Exactly one stamp per claimed row, or the whole batch rolls back: a
        // committed claim with no outcome could never be closed or redone.
        for (const deviceId of claims.claimed) {
          const deviceResult = byDevice.get(deviceId);
          // An install refused for the tenant is recorded with that reason.
          const message = deviceResult && isTenantRefusedInstall(deviceResult)
            ? AUTOMATION_TENANT_NOT_ACTIVE
            : deviceResult?.message;
          const stampInput = deviceResult
            ? {
              status: deviceResult.status,
              deploymentResultId: deviceResult.deploymentResultId,
              ...(deviceResult.deviceCommandId ? { commandId: deviceResult.deviceCommandId } : {}),
              ...(message ? { message } : {}),
            }
            : result.status === 'failed' || !dispatched.has(deviceId)
              ? { status: 'failed' as const, message: result.message ?? 'Software deployment dispatch failed' }
              : { status: 'queued' as const, message: 'Software deployment dispatched' };
          const stamped = await stampClaimedAutomationActionOutcome({
            runId: args.runId,
            deviceId,
            actionIndex,
            ...stampInput,
          });
          if (!stamped) {
            throw new Error(
              `Automation action claim was not stamped (run=${args.runId} device=${deviceId} action=${actionIndex})`,
            );
          }
        }
        return { claims, result };
      });
      // Committed (the batch ran in its own transaction). Push the live
      // agents' commands now, with no ambient context so each claim commits
      // before its push, and record the ones that went out as delivered.
      if (batch.result?.deliver) {
        await deliverCommittedDeployment(args.runId, actionIndex, batch.result, batch.result.deliver);
      }
      // The stamps did not reconcile inside the transaction; do it now that
      // they are committed.
      if (batch.result) await withAutomationRuntimeDb(() => reconcileAutomationRun(args.runId));

      for (const [deviceId, state] of batch.claims.alreadyClaimed) {
        replayed.push({ deviceId, actionIndex, state });
      }
      const result = batch.result;
      if (!result) continue;

      const claimed = new Set(batch.claims.claimed);
      const exactDeviceResults = (result.deviceResults ?? []).filter((deviceResult) => claimed.has(deviceResult.deviceId));
      const dispatched = new Set(result.dispatchedDeviceIds);
      for (const deviceId of claimed) {
        const deviceResult = exactDeviceResults.find((candidate) => candidate.deviceId === deviceId);
        if (deviceResult && isTenantRefusedInstall(deviceResult)) {
          tenantRefusedDeviceIds.add(deviceId);
          continue;
        }
        const deviceFailed = deviceResult
          ? deviceResult.status === 'failed'
          : result.status === 'failed' || !dispatched.has(deviceId);
        if (deviceFailed) {
          failed = true;
          failedDeviceIds.add(deviceId);
        } else {
          deployedDeviceIds.add(deviceId);
        }
      }
      if (result.status === 'failed') {
        logs.push(logEntry(`deploy_software failed: ${result.message ?? 'unknown error'}`, 'error', {
          actionType: action.type,
          actionIndex,
          details: { catalogId: action.catalogId, deploymentId: result.deploymentId, orgId },
        }));
        continue;
      }
      logs.push(logEntry(
        `Deploying ${info.catalogName} ${info.version.version} to ${claimed.size} device(s)`,
        'info',
        {
          actionType: action.type,
          actionIndex,
          details: { deploymentId: result.deploymentId, deviceIds: [...claimed] },
        },
      ));
    }
  }
  return { logs, deployedDeviceIds, failedDeviceIds, tenantRefusedDeviceIds, replayed, failed };
}

/** A failed install the deployment refused because the device's tenant is not active. */
function isTenantRefusedInstall(deviceResult: { status: string; refusalCode?: string }): boolean {
  return deviceResult.status === 'failed' && deviceResult.refusalCode === 'tenant_inactive';
}

type OrderedAutomationDevice = ActionExecutionContext['device'];

const AUTOMATION_TARGET_AUTHORITY_LOST =
  'Target device no longer belongs to an organization owned by this automation';

/*
 * A run that already exists is not cancelled when its tenant stops being
 * active, but it acts on no device whose organization or partner is not
 * active. Such a device is recorded as failed with one of these reasons, its
 * remaining actions are skipped, and nothing is done for it: no action effect
 * and no on-failure notification.
 */
const AUTOMATION_TENANT_NOT_ACTIVE =
  "The device's organization or partner is not active, so the automation did not act on it";
const AUTOMATION_TENANT_STATUS_UNREAD =
  "The status of the device's organization could not be read, so the automation did not act on it";
const AUTOMATION_RUN_TENANT_NOT_ACTIVE =
  'The organization or partner of this run is not active, so nothing was run';

/**
 * Devices per tenant check while one action is dispatched. The action's own
 * read covers the first chunk; each further chunk is read again immediately
 * before its effects. A tenant that stops being active while an action is
 * dispatched can therefore still get at most one chunk (25 devices) of that
 * action's effects other than device commands; device commands are refused
 * per device by the command path. Reads per action for m devices:
 * 1 + (ceil(m / 25) - 1).
 */
const AUTOMATION_TENANT_RECHECK_CHUNK_SIZE = 25;
/** Devices dispatched at once inside a chunk, as a rolling pool. */
const AUTOMATION_DISPATCH_CONCURRENCY = 5;

/** Failure reasons recorded before an action was attempted; none of them notifies. */
const NOT_ATTEMPTED_FAILURE_MESSAGES: ReadonlySet<string> = new Set([
  AUTOMATION_TARGET_AUTHORITY_LOST,
  AUTOMATION_TENANT_NOT_ACTIVE,
  AUTOMATION_TENANT_STATUS_UNREAD,
]);

/**
 * The devices a run must not act on because their organization or partner is
 * not active, each with the reason to record. One read for the whole set, in
 * its own system transaction; the catch is outside that transaction. A failed
 * read refuses every device (fail closed) and is reported, never thrown, so a
 * worker neither crashes nor retries on it.
 */
async function automationDevicesRefusedForTenant(
  deviceIds: readonly string[],
): Promise<Map<string, string>> {
  if (deviceIds.length === 0) return new Map();
  let inactive: Set<string>;
  try {
    inactive = await withAutomationRuntimeDb(() => automationDevicesOfInactiveTenants(deviceIds));
  } catch (err) {
    captureException(err);
    console.error('[automationRuntime] tenant status read failed; the devices were not acted on', {
      deviceCount: deviceIds.length,
      error: err,
    });
    return new Map(deviceIds.map((id) => [id, AUTOMATION_TENANT_STATUS_UNREAD]));
  }
  return new Map([...inactive].map((id) => [id, AUTOMATION_TENANT_NOT_ACTIVE]));
}

/** Splits loaded target rows into those a run may act on and those refused for their tenant. */
async function splitTenantRefusedDevices<T extends { id: string }>(
  rows: T[],
): Promise<{ admitted: T[]; refused: Array<{ device: T; reason: string }> }> {
  const refusedById = await automationDevicesRefusedForTenant(rows.map((row) => row.id));
  if (refusedById.size === 0) return { admitted: rows, refused: [] };
  const admitted: T[] = [];
  const refused: Array<{ device: T; reason: string }> = [];
  for (const row of rows) {
    const reason = refusedById.get(row.id);
    if (reason) refused.push({ device: row, reason });
    else admitted.push(row);
  }
  return { admitted, refused };
}

/**
 * Config-policy sibling of `AUTOMATION_TARGET_AUTHORITY_LOST`. Deliberately a
 * different string: the boundary that rejected the device is the POLICY's org,
 * not an automation owner set, and an operator reading the run needs to know
 * which one moved.
 */
const CONFIG_POLICY_TARGET_ORG_CHANGED =
  'device_org_changed: target device left the organization this configuration policy run was admitted for';
/** #13622 — the partner-owned policy form; same `device_org_changed` code. */
const CONFIG_POLICY_TARGET_PARTNER_CHANGED =
  'device_org_changed: target device is no longer in an organization of the partner that owns this configuration policy';

/**
 * A target device id that no longer resolves to any device row at all (hard
 * deleted, not moved). `automation_run_device_results` needs a live device_id
 * FK target, so there is nowhere to record this as a per-device result — the
 * run log is the only audit trail. See `AutomationTargetAdmission.movedOut`.
 */
const AUTOMATION_TARGET_DELETED =
  'Target device no longer exists and was dropped from the run';

/**
 * A recorded run was created for the installs its devices had at the time. A
 * device whose install incarnation began after the run was created has been
 * reinstalled since (services/deviceInstallBoundary): the new install is not
 * what the run was created for, so the run sends it nothing. The automation
 * reaches the new install as fresh work on its next firing, the same way a
 * reinstall cancels the old install's open commands.
 */
const AUTOMATION_TARGET_REINSTALLED =
  'device_reinstalled: target device was reinstalled after this run was created; the run sends the new install nothing';

/**
 * True for a device reinstalled after the run was created.
 *
 * The run records each target's install incarnation when it is created
 * (`target_device_incarnations`, parallel to `target_device_ids`); a device
 * whose current incarnation differs is a different install. Integers, so no
 * clock is involved.
 *
 * A run with no recorded incarnation for the device (created before the
 * column existed, or with no stored target list) falls back to comparing
 * `devices.incarnation_started_at` with `automation_runs.created_at`. Those
 * come from two clocks: the install start is written from the application
 * process clock (deviceInstallBoundary's `ctx.at`), the run's creation time
 * by the database (`DEFAULT now()`, a timestamp without time zone read in the
 * session time zone). If the application clock lags the database clock by Δ,
 * a reinstall within Δ after the run was created reads as earlier and the
 * device is served (fails open); if it runs ahead, a run created within Δ
 * after a reinstall refuses the device (fails closed). A device still on its
 * first install (NULL start) never matches the fallback.
 */
function reinstalledSinceRunSql(runId: string | undefined) {
  if (!runId) return sql<boolean>`false`;
  // Each devices column is nested in its own sql`` so it keeps its table
  // qualifier inside the subquery: a single-table select otherwise renders it
  // bare, and "id" would bind to automation_runs.id (#9692).
  const deviceId = sql`${devices.id}`;
  const currentIncarnation = sql`${devices.installIncarnation}`;
  const installStartedAt = sql`${devices.incarnationStartedAt}`;
  return sql<boolean>`COALESCE((
    SELECT CASE
      WHEN ar.target_device_incarnations[array_position(ar.target_device_ids, ${deviceId})] IS NOT NULL
        THEN ${currentIncarnation} <> ar.target_device_incarnations[array_position(ar.target_device_ids, ${deviceId})]
      ELSE ${installStartedAt} > ar.created_at
    END
    FROM automation_runs ar
   WHERE ar.id = ${runId}::uuid
  ), false)`;
}

type AutomationTargetAdmission = {
  admitted: OrderedAutomationDevice[];
  /**
   * Targets that still EXIST but no longer sit in the automation's current
   * owner org set. Kept separately so the caller can record them as FAILED
   * instead of letting them vanish from a run that still counts them in
   * `devicesTargeted`.
   *
   * Devices that no longer exist at all are deliberately absent: an
   * `automation_run_device_results` row needs a live `device_id` FK target, so
   * there is nowhere to record them. They remain a log line only.
   */
  movedOut: OrderedAutomationDevice[];
  /**
   * Targets that still exist in the owner boundary but were reinstalled after
   * the run (`runId`) was created. Never admitted; recorded as failed with
   * `AUTOMATION_TARGET_REINSTALLED`. Empty when no run id is given.
   */
  reinstalled: OrderedAutomationDevice[];
};

/**
 * Resolve the current device rows through the automation's CURRENT owner
 * boundary. A queued device id is only a locator: it is never authority to
 * cross an organization move. Re-reading the full row also prevents later
 * actions in a long run from reusing stale org/site/agent metadata. Also
 * returns the targets the boundary REJECTED so a caller can make that
 * rejection visible.
 */
async function loadAutomationTargetAdmission(
  automation: AutomationRow,
  targetDeviceIds: readonly string[],
  runId?: string,
): Promise<AutomationTargetAdmission> {
  if (targetDeviceIds.length === 0) return { admitted: [], movedOut: [], reinstalled: [] };
  const requested = new Set(targetDeviceIds);

  const rows = await db
    .select({
      id: devices.id,
      orgId: devices.orgId,
      hostname: devices.hostname,
      displayName: devices.displayName,
      osType: devices.osType,
      status: devices.status,
      agentId: devices.agentId,
      siteId: devices.siteId,
      customFields: devices.customFields,
      reinstalledSinceRun: reinstalledSinceRunSql(runId),
    })
    .from(devices)
    .where(inArray(devices.id, [...targetDeviceIds]));

  // The owner-org filter is in process rather than an `inArray(devices.orgId,
  // ownerOrgIds)` SQL predicate precisely because this function must SEE the
  // rejects. Set membership on the exact same id list is no weaker than the
  // predicate was; what it is not is a second, independent check, so nothing
  // below may treat a row as admitted without consulting `allowedOrgs`.
  const ownerOrgIds = await automationOwnerOrgIds(automation);
  const allowedOrgs = new Set(ownerOrgIds);
  const admitted: OrderedAutomationDevice[] = [];
  const movedOut: OrderedAutomationDevice[] = [];
  const reinstalled: OrderedAutomationDevice[] = [];
  for (const { reinstalledSinceRun, ...row } of rows) {
    if (!requested.has(row.id)) continue;
    if (!allowedOrgs.has(row.orgId)) movedOut.push(row);
    else if (reinstalledSinceRun) reinstalled.push(row);
    else admitted.push(row);
  }
  return { admitted, movedOut, reinstalled };
}

/**
 * Lock the organizations this authority check will decide against, `FOR SHARE`,
 * in ascending UUID order, sequentially.
 *
 * This MUST be the first locking statement of the caller's transaction. It is
 * the repo-wide cross-org lock order (#3778): `organizations FOR SHARE
 * (ascending) -> devices -> children`, the same prefix
 * `readOrgStampingDefaultsMany` (services/orgCurrencyCore.ts) gives the device
 * move (routes/devices/moveOrg.ts) and the ticket move
 * (services/ticketService.ts). Taking devices first and organizations second —
 * which this helper used to do for partner-owned automations — is the exact
 * AB-BA that Postgres resolves by killing one side with 40P01, i.e. a dispatch
 * concurrent with a move of one of its own targets would abort at random.
 *
 * Sequential on purpose, for the same reason the currency helper is: a
 * `Promise.all` lets postgres.js interleave the lock requests and loses the
 * ascending order the rule exists to give.
 *
 * `FOR SHARE`, not `FOR NO KEY UPDATE`: two dispatches for the same partner
 * must not serialize against each other, and the move takes these same rows
 * `FOR SHARE` too. What this lock buys is that the org's `partner_id` and
 * `type` cannot be rewritten between this read and the device decision below.
 *
 * TOLERANT of a missing org: the id is simply absent from the returned map, and
 * every device sitting in it then fails closed at the membership re-check.
 */
async function lockOrganizationsForAuthority(
  orgIds: Iterable<string>,
): Promise<Map<string, { partnerId: string | null; type: string }>> {
  const ordered = [...new Set(orgIds)].sort();
  const locked = new Map<string, { partnerId: string | null; type: string }>();
  for (const orgId of ordered) {
    const [org] = await db
      .select({ id: organizations.id, partnerId: organizations.partnerId, type: organizations.type })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1)
      .for('share');
    if (org) locked.set(org.id, { partnerId: org.partnerId, type: org.type });
  }
  return locked;
}

/**
 * Lock the exact current target rows before an action sink. Device ids in a
 * queued run are locators, not authority: the device lock serializes against
 * org moves, and the organization lock taken first means a concurrent partner
 * reassignment cannot widen the worker after admission. Call only inside one
 * transaction that stays open across the corresponding action effect.
 *
 * ORDER: organizations `FOR SHARE` (ascending) -> devices `FOR NO KEY UPDATE`
 * -> membership re-check against the LOCKED organization rows. The first
 * statement is an UNLOCKED locator read whose only job is to discover which
 * organizations this transaction is about to need; it takes no locks and
 * decides nothing.
 *
 * A device that moves into an organization we did not lock in step 2 — because
 * it was not there during step 1 — is rejected rather than admitted. Fail
 * closed: an unlocked org is an org whose ownership we cannot vouch for.
 *
 * `NO KEY UPDATE` on devices is deliberate. It conflicts with ANY concurrent
 * `UPDATE devices SET org_id = ...` (two `NO KEY UPDATE` requests on one row
 * conflict with each other), which is the ownership change this fence exists to
 * serialize against, while still permitting the sink's child-row foreign-key
 * checks to take the compatible `KEY SHARE`. `FOR UPDATE` self-blocks the
 * deploy-software path, because that sink creates its deployment/result rows in
 * the established independent system transaction while this authority
 * transaction is still open.
 */
async function lockCurrentAutomationTargetDevices(
  automation: AutomationRow,
  targetDeviceIds: readonly string[],
  runId?: string,
): Promise<OrderedAutomationDevice[]> {
  return (await lockAutomationTargetPartition(automation, targetDeviceIds, runId)).admitted;
}

/**
 * The partitioning form of `lockCurrentAutomationTargetDevices`: the same
 * locks and owner re-check, with the devices refused only because they were
 * reinstalled after the run was created kept apart, so the caller can record
 * that reason.
 */
async function lockAutomationTargetPartition(
  automation: AutomationRow,
  targetDeviceIds: readonly string[],
  runId?: string,
): Promise<LockedAutomationTargets> {
  const none: LockedAutomationTargets = { admitted: [], reinstalledIds: new Set() };
  if (targetDeviceIds.length === 0) return none;
  const requested = new Set(targetDeviceIds);

  // 1. Unlocked locator read. Discovers the org set only — never authority.
  const candidateOrgRows = await db
    .select({ orgId: devices.orgId })
    .from(devices)
    .where(inArray(devices.id, [...targetDeviceIds]));
  const orgIdsToLock = new Set(candidateOrgRows.map((row) => row.orgId));
  // An org-owned automation can only ever admit its OWN org, so lock that one
  // too even when no candidate currently sits in it: the device may move back.
  if (automation.orgId) orgIdsToLock.add(automation.orgId);
  if (orgIdsToLock.size === 0) return none;

  // 2. organizations FOR SHARE, ascending — the first lock this tx takes.
  const lockedOrgs = await lockOrganizationsForAuthority(orgIdsToLock);

  // 3. devices FOR NO KEY UPDATE, ascending by id.
  const rows = await db
    .select({
      id: devices.id,
      orgId: devices.orgId,
      hostname: devices.hostname,
      displayName: devices.displayName,
      osType: devices.osType,
      status: devices.status,
      agentId: devices.agentId,
      siteId: devices.siteId,
      customFields: devices.customFields,
      reinstalledSinceRun: reinstalledSinceRunSql(runId),
    })
    .from(devices)
    .where(inArray(devices.id, [...targetDeviceIds]))
    .orderBy(devices.id)
    .for('no key update');

  // 4. Membership re-check against the rows locked in step 2, and the install
  // the run was created for (the device lock serializes against a reinstall).
  // A device outside the owner boundary is reported as moved, not reinstalled.
  const admitted: OrderedAutomationDevice[] = [];
  const reinstalledIds = new Set<string>();
  for (const { reinstalledSinceRun, ...row } of rows) {
    if (!requested.has(row.id)) continue;
    const org = lockedOrgs.get(row.orgId);
    if (!org) continue;
    const inOwnerBoundary = automation.orgId
      ? row.orgId === automation.orgId
      : !!automation.partnerId
        && org.partnerId === automation.partnerId
        && org.type !== 'quick_support'
        && !isUnassignedPoolOrgType(org.type);
    if (!inOwnerBoundary) continue;
    if (reinstalledSinceRun) reinstalledIds.add(row.id);
    else admitted.push(row);
  }
  return { admitted, reinstalledIds };
}

type LockedAutomationTargets = {
  /** Locked rows still inside the owner boundary and on the run's install. */
  admitted: OrderedAutomationDevice[];
  /** Inside the owner boundary but reinstalled after the run was created. */
  reinstalledIds: Set<string>;
};

async function executeAutomationActionsInOrder(args: {
  actions: AutomationAction[];
  devices: OrderedAutomationDevice[];
  automation: AutomationRow;
  runId: string;
  scriptsById: ActionExecutionContext['scriptsById'];
  channelsById: ActionExecutionContext['channelsById'];
  variableScope: TenantVariableScope;
  trigger: AutomationTriggerContext | undefined;
  remediationTrigger?: RemediationTrigger;
  onFailure: 'stop' | 'continue' | 'notify';
  notificationTargets?: NotificationTargets;
  createdBy: string | null;
  resolvedReferences: ResolvedAutomationReferences;
  /** Standalone queued runs carry locator-only target ids and must refresh the
   * automation owner boundary before every action. Config-policy runs have a
   * separate assignment/winner authority path and do not use this switch. */
  reauthorizeStandaloneTargets?: boolean;
}): Promise<{
  logs: AutomationLogEntry[];
  devicesSucceeded: number;
  devicesFailed: number;
  hasNonterminalActions: boolean;
  /** True when the run was cancelled part-way and dispatch stopped early. */
  cancelled: boolean;
}> {
  const logs: AutomationLogEntry[] = [];
  const activeDeviceIds = new Set(args.devices.map((device) => device.id));
  const failedDeviceIds = new Set<string>();
  let hasNonterminalActions = false;
  let cancelled = false;

  const handleFailure = async (
    device: OrderedAutomationDevice,
    actionIndex: number,
    message: string,
    options: { notify?: boolean } = {},
  ): Promise<void> => {
    failedDeviceIds.add(device.id);
    if (args.onFailure === 'notify' && options.notify !== false) {
      try {
        // #7188 — whether to send is decided by a CAS on the failed action's
        // failure_notified_at, not by whether this attempt is a replay. A
        // first attempt and a stalled-job replay both go through the claim:
        // the one that wins sends, every other attempt sends nothing. A
        // replay therefore still sends an alert the first attempt recorded
        // the failure for but died before claiming.
        const claimed = await claimAutomationFailureNotification({
          runId: args.runId,
          deviceId: device.id,
          actionIndex,
        });
        if (claimed === 'claimed') {
          logs.push(...await sendOnFailureNotifications(
            args.automation,
            args.channelsById,
            args.notificationTargets,
            {
              runId: args.runId,
              deviceId: device.id,
              deviceOrgId: device.orgId,
              message,
            },
          ));
        } else if (claimed === 'already_claimed') {
          logs.push(logEntry('On-failure notification already claimed by an earlier attempt of this run', 'info', {
            actionIndex,
            deviceId: device.id,
          }));
        } else {
          // Unreachable by construction: every dispatched action is seeded
          // first. Without a row nothing can deduplicate the send, so refuse.
          captureException(new Error('automation on-failure notification has no action result row to claim'), undefined, {
            runId: args.runId,
            deviceId: device.id,
            actionIndex: String(actionIndex),
          });
          logs.push(logEntry('On-failure notification not sent: no action result row to claim', 'error', {
            actionIndex,
            deviceId: device.id,
          }));
        }
      } catch (err) {
        // A best-effort failure notification must not strand later action rows
        // in pending or abort dispatch for unrelated devices.
        captureException(err);
        logs.push(logEntry('On-failure notification threw', 'error', {
          actionIndex,
          deviceId: device.id,
          details: { error: err instanceof Error ? err.message : String(err) },
        }));
      }
    }
    if (args.onFailure === 'stop' || args.onFailure === 'notify') {
      await skipTrailingAutomationActions(args.runId, device.id, args.actions, actionIndex);
      activeDeviceIds.delete(device.id);
    }
  };

  // Also used for a device whose tenant is not active: the same stop, with
  // that reason, and likewise no on-failure notification.
  const handleAuthorityLost = async (
    device: OrderedAutomationDevice,
    actionIndex: number,
    reason: string = AUTOMATION_TARGET_AUTHORITY_LOST,
  ): Promise<void> => {
    failedDeviceIds.add(device.id);
    activeDeviceIds.delete(device.id);
    await recordAutomationRuntimeActionDispatch({
      runId: args.runId,
      deviceId: device.id,
      actionIndex,
      status: 'failed',
      message: reason,
      // #3189 — an action another attempt already dispatched keeps its own
      // outcome; authority loss stops only what has not been dispatched yet.
      onlyFromPending: true,
    });
    await skipTrailingAutomationActions(args.runId, device.id, args.actions, actionIndex);
    logs.push(logEntry(reason, 'error', {
      actionIndex,
      deviceId: device.id,
    }));
  };
  const authorityLostReason = (deviceId: string, reinstalledIds: ReadonlySet<string>) =>
    (reinstalledIds.has(deviceId) ? AUTOMATION_TARGET_REINSTALLED : AUTOMATION_TARGET_AUTHORITY_LOST);

  /**
   * #3189 — continue past an action another attempt of this run already
   * claimed, using what that attempt stored: its outcome, or its correlation
   * ids for a still-running action. Nothing is dispatched again.
   *
   * Ordering is weaker than on a first attempt: if the owner committed the
   * action but has not yet settled its delivery, a later claim-time refusal of
   * that delivery cannot retract actions this replay dispatched after it. The
   * alternative (stopping here until the owner settles) strands the run for
   * good when the owner is dead, which is the case a stalled-job replay exists
   * to recover.
   */
  const applyReplayedAction = async (
    device: OrderedAutomationDevice,
    actionIndex: number,
    state: AutomationActionLedgerState,
  ): Promise<void> => {
    logs.push(replayedActionLog(state, actionIndex, device.id));
    const replayed = classifyReplayedAction(state);
    if (replayed.kind === 'terminal_failed') {
      // #7188 — a replay notifies only for a failure the first attempt would
      // have notified for: one its own dispatch path recorded. An agent-reported
      // failure, a timeout, a cancellation or an authority loss never paged on
      // a first attempt, so it must not start paging because a worker stalled.
      await handleFailure(device, actionIndex, replayed.message, {
        notify: state.status === 'failed'
          && state.terminalSource === 'dispatch'
          && !NOT_ATTEMPTED_FAILURE_MESSAGES.has(state.message ?? ''),
      });
      return;
    }
    if (replayed.kind === 'left_out_offline') {
      activeDeviceIds.delete(device.id);
      return;
    }
    if (replayed.kind === 'in_flight') {
      hasNonterminalActions = true;
      if (!hasCorrelation(state)) {
        // Unreachable by construction: the claim transaction stamps either a
        // correlation id or a terminal status before it commits. If it ever
        // happens, nothing will close this action; make that visible.
        captureException(new Error('automation action claimed without an outcome or correlation id'), undefined, {
          runId: args.runId,
          deviceId: device.id,
          actionIndex: String(actionIndex),
          status: state.status,
        });
      }
    }
  };

  /**
   * #3189 — a non-owner `failed` write that found the row already past
   * `pending` means another attempt (or this one, before it threw) owns the
   * action. Re-read it and continue from its state instead of reporting a
   * failure that did not happen.
   */
  const recordFailureOrReplay = async (
    device: OrderedAutomationDevice,
    actionIndex: number,
    message: string,
  ): Promise<void> => {
    const recorded = await recordAutomationRuntimeActionDispatch({
      runId: args.runId,
      deviceId: device.id,
      actionIndex,
      status: 'failed',
      message,
      onlyFromPending: true,
    });
    if (!recorded) {
      const state = await withAutomationRuntimeDb(() => readAutomationActionState({
        runId: args.runId,
        deviceId: device.id,
        actionIndex,
      }));
      if (state && state.status !== 'pending') {
        await applyReplayedAction(device, actionIndex, state);
        return;
      }
    }
    await handleFailure(device, actionIndex, message);
  };

  // Execute action-major, not device-major. Deployment dispatch is batched
  // across the still-active devices for one normalized action at a time. This
  // preserves both batching and stop/notify ordering: a refusal at action N is
  // known before action N+1 can dispatch on that device.
  for (const [actionIndex, action] of args.actions.entries()) {
    const candidateDevices = args.devices.filter((device) => activeDeviceIds.has(device.id));
    if (candidateDevices.length === 0) break;

    // Fence, once per action: a long run stops between actions, not only
    // between devices. Checked before the deployment batch too, which
    // dispatches for every active device at once.
    try {
      await assertRunNotCancelledInRuntime(args.runId);
    } catch (err) {
      if (!isRunCancelledError(err)) throw err;
      cancelled = true;
      logs.push(logEntry('Automation run cancelled; remaining actions were not dispatched', 'warning', {
        actionIndex,
      }));
      break;
    }

    // A multi-action run can outlive a device move. Refresh the owner boundary
    // immediately before EVERY action, not merely when the run starts. Missing
    // rows include deletion and moves outside an org/partner automation's
    // current owner set; both fail closed before an action-specific sink.
    const refreshed = args.reauthorizeStandaloneTargets
      ? await withAutomationRuntimeDb(() =>
        loadAutomationTargetAdmission(args.automation, candidateDevices.map((device) => device.id), args.runId))
      : null;
    const ownedDevices = refreshed ? refreshed.admitted : candidateDevices;
    const refreshedReinstalledIds = new Set(refreshed?.reinstalled.map((device) => device.id) ?? []);
    const currentIds = new Set(ownedDevices.map((device) => device.id));
    for (const stale of candidateDevices) {
      if (currentIds.has(stale.id)) continue;
      await handleAuthorityLost(stale, actionIndex, authorityLostReason(stale.id, refreshedReinstalledIds));
    }
    // The tenant check, once per action for both runners: one read for the
    // whole device set. A device whose organization or partner is not active
    // is stopped here, before any effect of this action.
    const tenantSplit = await splitTenantRefusedDevices(ownedDevices);
    for (const { device, reason } of tenantSplit.refused) {
      await handleAuthorityLost(device, actionIndex, reason);
    }
    const activeDevices = tenantSplit.admitted;
    if (activeDevices.length === 0) continue;

    if (action.type === 'deploy_software') {
      try {
        const { deployOutcome, lockedDevices, reinstalledIds } = await withAutomationRuntimeDb(async () => {
          const locked = args.reauthorizeStandaloneTargets
            ? await lockAutomationTargetPartition(
              args.automation,
              activeDevices.map((device) => device.id),
              args.runId,
            )
            : { admitted: activeDevices, reinstalledIds: new Set<string>() };
          const lockedDevices = locked.admitted;
          const deployOutcome = lockedDevices.length > 0
            ? await executeDeploySoftwareActions({
              actions: args.actions,
              actionIndexes: new Set([actionIndex]),
              devices: lockedDevices.map((device) => ({
                id: device.id,
                osType: device.osType,
                orgId: device.orgId,
              })),
              createdBy: args.createdBy,
              runId: args.runId,
              resolvedReferences: args.resolvedReferences,
            })
            : {
              logs: [],
              deployedDeviceIds: new Set<string>(),
              failedDeviceIds: new Set<string>(),
              tenantRefusedDeviceIds: new Set<string>(),
              replayed: [],
              failed: false,
            };
          return { deployOutcome, lockedDevices, reinstalledIds: locked.reinstalledIds };
        });
        const lockedIds = new Set(lockedDevices.map((device) => device.id));
        for (const stale of activeDevices) {
          if (!lockedIds.has(stale.id)) {
            await handleAuthorityLost(stale, actionIndex, authorityLostReason(stale.id, reinstalledIds));
          }
        }
        logs.push(...deployOutcome.logs);
        if (deployOutcome.deployedDeviceIds.size > 0) hasNonterminalActions = true;
        const replayedByDevice = new Map(deployOutcome.replayed.map((entry) => [entry.deviceId, entry.state]));
        for (const device of lockedDevices) {
          const replayedState = replayedByDevice.get(device.id);
          if (replayedState) {
            await applyReplayedAction(device, actionIndex, replayedState);
          } else if (deployOutcome.tenantRefusedDeviceIds.has(device.id)) {
            // Refused for its tenant: stopped like any device of a tenant that
            // is not active, never through the failure policy.
            await handleAuthorityLost(device, actionIndex, AUTOMATION_TENANT_NOT_ACTIVE);
          } else if (deployOutcome.failedDeviceIds.has(device.id)) {
            await handleFailure(device, actionIndex, 'Software deployment dispatch failed');
          }
        }
      } catch (err) {
        if (isRunCancelledError(err)) {
          cancelled = true;
          logs.push(logEntry('Automation run cancelled; software deployment was not dispatched', 'warning', {
            actionIndex,
          }));
          break;
        }
        const message = err instanceof Error ? err.message : String(err);
        console.error('[automationRuntime] software action threw during dispatch', {
          actionIndex,
          error: err,
        });
        captureException(err);
        for (const device of activeDevices) {
          await recordFailureOrReplay(device, actionIndex, message);
        }
        logs.push(logEntry(`Automation action threw: ${message}`, 'error', { actionIndex }));
      }
      continue;
    }

    for (let start = 0; start < activeDevices.length; start += AUTOMATION_TENANT_RECHECK_CHUNK_SIZE) {
      const chunk = activeDevices.slice(start, start + AUTOMATION_TENANT_RECHECK_CHUNK_SIZE);
      // The action's read above covers the first chunk. Every further chunk
      // gets the tenant check again, immediately before its effects: one read
      // for the chunk.
      const chunkSplit = start === 0
        ? { admitted: chunk, refused: [] as Array<{ device: OrderedAutomationDevice; reason: string }> }
        : await splitTenantRefusedDevices(chunk);
      for (const { device, reason } of chunkSplit.refused) {
        await handleAuthorityLost(device, actionIndex, reason);
      }
      await runWithConcurrency(chunkSplit.admitted, AUTOMATION_DISPATCH_CONCURRENCY, async (device) => {
        try {
          // Fence, per device: a run cancelled while the previous device was
          // being dispatched must not reach this one.
          await assertRunNotCancelledInRuntime(args.runId);
          const admitted = await withAutomationRuntimeDb(async () => {
            const locked = args.reauthorizeStandaloneTargets
              ? await lockAutomationTargetPartition(args.automation, [device.id], args.runId)
              : { admitted: [device], reinstalledIds: new Set<string>() };
            const [currentDevice] = locked.admitted;
            if (!currentDevice) {
              return { refused: authorityLostReason(device.id, locked.reinstalledIds) } as const;
            }
            // #3189 — claim the action in THIS transaction, before its effect.
            // The claim, the rows executeAction creates, and the outcome stamped
            // below commit or roll back together, so a stalled-job replay of this
            // run finds the action claimed and reuses it instead of sending again.
            const claim = await claimAutomationActionDispatch({
              runId: args.runId,
              deviceId: currentDevice.id,
              actionIndex,
            });
            if (claim.kind === 'run_cancelled') throw new RunCancelledError(args.runId);
            if (claim.kind === 'already_claimed') {
              return { currentDevice, replayed: claim.state } as const;
            }
            const result = await executeAction(action, actionIndex, {
              ...buildActionExecutionContext({
                automation: args.automation,
                runId: args.runId,
                scriptsById: args.scriptsById,
                channelsById: args.channelsById,
                variableScope: args.variableScope,
                trigger: args.trigger,
                remediationTrigger: args.remediationTrigger,
              }, currentDevice),
              // #3445: this transaction holds the device lock and stays open
              // until executeAction returns. The script rows are written in it,
              // so the agent send must wait until it commits (afterCommit below)
              // or a fast agent answers against rows the result path cannot see.
              deferDelivery: true,
            });
            const stamped = await stampClaimedAutomationActionOutcome(
              actionDispatchInput(args.runId, currentDevice.id, actionIndex, result),
            );
            if (!stamped) {
              // A committed claim with no stamped outcome could never be closed
              // or safely redone. Roll the whole dispatch back instead.
              throw new Error(
                `Automation action claim was not stamped (run=${args.runId} device=${currentDevice.id} action=${actionIndex})`,
              );
            }
            if (result.offlineSkip && args.onFailure !== 'continue') {
              // In THIS transaction: a replay after a crash, with the device
              // online again, must not find a later action still pending.
              await skipLaterAutomationActionsInDispatch({
                runId: args.runId,
                deviceId: currentDevice.id,
                afterActionIndex: actionIndex,
                message: SKIPPED_AFTER_OFFLINE_MESSAGE,
              });
            }
            return { currentDevice, result } as const;
          });
          if ('refused' in admitted) {
            await handleAuthorityLost(device, actionIndex, admitted.refused);
            return;
          }
          const { currentDevice } = admitted;
          if (admitted.replayed) {
            await applyReplayedAction(currentDevice, actionIndex, admitted.replayed);
            return;
          }
          // Left out, not failed: no failure policy and no notification.
          if (admitted.result.offlineSkip && args.onFailure !== 'continue') activeDeviceIds.delete(currentDevice.id);
          // Committed: the rows are visible to the agent result path now.
          const result = admitted.result.afterCommit
            ? await admitted.result.afterCommit()
            : admitted.result;
          logs.push(result.log);
          // The stamp inside the claim transaction did not reconcile (it must
          // never publish uncommitted state), so reconcile now if this upgrade
          // did not already.
          const upgraded = await persistActionExecutionOutcome(args.runId, currentDevice.id, actionIndex, result);
          if (!upgraded) await withAutomationRuntimeDb(() => reconcileAutomationRun(args.runId, { changedDeviceId: currentDevice.id }));
          const compensation = await cancelDispatchIfRunCancelled(args.runId, currentDevice.id, result);
          if (compensation !== 'not_needed') {
            cancelled = true;
            const line = DISPATCH_COMPENSATION_LOG[compensation];
            logs.push(logEntry(line.message, line.level, {
              actionIndex,
              deviceId: currentDevice.id,
            }));
            return;
          }
          if (
            result.outcome.status === 'queued'
            || result.outcome.status === 'delivered'
            || result.outcome.status === 'running'
          ) {
            hasNonterminalActions = true;
          }
          if (result.outcome.status === 'failed') {
            await handleFailure(currentDevice, actionIndex, result.log.message);
          }
        } catch (err) {
          if (isRunCancelledError(err)) {
            // Nothing failed — an operator stopped the run. Recording a failure
            // here would report a stop as an automation defect.
            cancelled = true;
            logs.push(logEntry('Automation run cancelled before this device was dispatched', 'warning', {
              actionIndex,
              deviceId: device.id,
            }));
            return;
          }
          if (err instanceof TenantInactiveCommandRefusedError) {
            // The command was refused because the device's tenant is not
            // active: the claim rolled back, nothing was sent. Not an ordinary
            // failure, so no on-failure notification.
            await handleAuthorityLost(device, actionIndex, AUTOMATION_TENANT_NOT_ACTIVE);
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          console.error('[automationRuntime] action threw during device dispatch', {
            deviceId: device.id,
            actionIndex,
            error: err,
          });
          captureException(err);
          logs.push(logEntry(`Automation action threw: ${message}`, 'error', {
            actionIndex,
            deviceId: device.id,
          }));
          // A throw inside the claim transaction rolled the claim back to
          // `pending`, so this records the failure. A throw after it committed
          // (delivery, persist) leaves the stamped row alone: its command or
          // outcome is real and closes on its own evidence.
          await recordFailureOrReplay(device, actionIndex, message);
        }
      });
    }
  }

  return {
    logs,
    devicesSucceeded: args.devices.length - failedDeviceIds.size,
    devicesFailed: failedDeviceIds.size,
    hasNonterminalActions,
    cancelled,
  };
}

/**
 * Why a run that targets no device is recorded as skipped, as a configuration
 * policy's slot is (#14024). `notAdmitted` is set when every target is a
 * reviewed group and none of them has an admitted device.
 */
async function emptyTargetSkip(
  conditions: AutomationRow['conditions'],
): Promise<{ skipReason: AutomationRunSkipReason; notAdmitted: number | null; reason: string }> {
  if (isDeploymentTargetConfig(conditions) && conditions.type === 'groups' && conditions.groupIds?.length) {
    const { groups, refusedGroups } = await readExecutionGroupMembers(conditions.groupIds);
    if (groups.length > 0 && refusedGroups.length === 0
      && groups.every((group) => group.source === 'admissions' && group.deviceIds.length === 0)) {
      return {
        skipReason: 'no_admitted_members',
        notAdmitted: groups.reduce((sum, group) => sum + (group.source === 'admissions' ? group.notAdmitted : 0), 0),
        reason: 'Skipped: the target is a reviewed device group and no device of it is admitted yet; admit devices from the group\'s review list',
      };
    }
  }
  return { skipReason: 'no_target_devices', notAdmitted: null, reason: 'Skipped: the automation targets no devices right now' };
}

export async function createAutomationRunRecord(options: {
  automation: AutomationRow;
  triggeredBy: string;
  details?: Record<string, unknown>;
  /** Event-target binding (#3824): when set, the run targets EXACTLY these
   * devices and resolveAutomationTargetDeviceIds is NOT consulted. */
  boundDeviceIds?: string[];
  /**
   * W03 Task 10 — the caller (subjectResponseOutbox's `admitSubjectResponse`)
   * owns publishing `automation.started` itself, only after ITS OWN outer
   * transaction commits. Skips the publish loop below entirely; the default
   * path (every other caller) is unchanged byte-for-byte.
   */
  deferStartedEvent?: boolean;
  /**
   * #3189 — the trigger occurrence this run is for (`schedule:<slot>`,
   * `event:<eventId>`). When set, a second call for the same automation and
   * occurrence (a replayed trigger job) returns the EXISTING run with
   * `reused: true` instead of minting another one, and neither bumps
   * `runCount` nor re-publishes `automation.started`. Omit for manual runs,
   * which are never deduplicated, and webhook runs (`webhookDelivery`).
   */
  occurrenceKey?: string;
  /**
   * The signed webhook delivery this run is for. A delivery that already
   * started a run of this automation returns that run with `reused: true`.
   */
  webhookDelivery?: AutomationWebhookDelivery;
  /**
   * What the triggering event bound this run to (alert, event, severity,
   * rule). Recorded on the run row; the executor reads it from there, never
   * from the execute job.
   */
  triggerContext?: AutomationTriggerContext;
  /**
   * #8598 — diagnostics from the resolution that produced `boundDeviceIds`
   * (the site-scope check's `targetDiagnostics`). Ignored without
   * `boundDeviceIds`, where this function resolves — and diagnoses — itself.
   * An event-bound run passes the warnings of its own device's target check
   * (`automationTargetIncludesDevice`); it is only created without problems.
   */
  targetDiagnostics?: AutomationTargetDiagnostics;
  /**
   * #5221 B2 — runs inside the run's transaction, after the insert and the
   * `run_count` bump, for a NEWLY minted run only (a reused run's admission
   * already ran it). A throw rolls the run back with whatever the hook wrote
   * (the occurrence claim) and is rethrown to the caller. Omitted by every
   * caller whose automation has no conversion, so their path is unchanged.
   */
  onCreated?: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0], run: AutomationRunRow) => Promise<void>;
}): Promise<{
  run: AutomationRunRow;
  targetDeviceIds: string[];
  reused: boolean;
}> {
  const normalized = normalizeAutomationInput({
    trigger: options.automation.trigger,
    actions: options.automation.actions,
    conditions: options.automation.conditions,
    onFailure: options.automation.onFailure,
    notificationTargets: options.automation.notificationTargets,
  });
  const owner = { orgId: options.automation.orgId, partnerId: options.automation.partnerId };
  // An automation runs only for a tenant that is active: no run record, no
  // action and no event otherwise. Checked before the targets are resolved.
  try {
    await assertAutomationOwnerAcceptsWork(owner);
  } catch (err) {
    const refusedReplay = await refusedOccurrenceReplay(err, options);
    if (refusedReplay) return refusedReplay;
    throw err;
  }
  let targetDeviceIds: string[];
  let diagnostics: AutomationTargetDiagnostics;
  if (options.boundDeviceIds) {
    targetDeviceIds = options.boundDeviceIds;
    diagnostics = options.targetDiagnostics ?? { warnings: [], problems: [] };
  } else {
    const resolution = await resolveAutomationTargetsDetailed(options.automation);
    targetDeviceIds = resolution.deviceIds;
    diagnostics = { warnings: resolution.warnings, problems: resolution.problems };
  }
  // A broken target fails the run at creation, visibly and before anything is
  // queued: the run row is born `failed` with the reasons in its log, targets
  // nothing, and the executor's terminal-run short-circuit makes any enqueue a
  // no-op. Never a quiet zero-device "completed".
  const failedAtCreation = diagnostics.problems.length > 0;
  if (failedAtCreation) {
    targetDeviceIds = [];
  } else {
    // A partner-wide automation runs only for the devices of active
    // organizations; when none is left there is no run.
    try {
      targetDeviceIds = await automationTargetsOfActiveTenants(owner, targetDeviceIds);
    } catch (err) {
      const refusedReplay = await refusedOccurrenceReplay(err, options);
      if (refusedReplay) return refusedReplay;
      throw err;
    }
  }

  // Likewise a run without a device: no action can run, so it is born `skipped`
  // with the reason and never reads as a success (#14024).
  const skipped = !failedAtCreation && targetDeviceIds.length === 0
    ? await emptyTargetSkip(options.automation.conditions)
    : null;

  const delivery = options.webhookDelivery;
  const create = () => db.transaction(async (tx) => {
    await resolveStandaloneAutomationReferencesForAdmission(tx, options.automation, normalized);

    const insert = tx
      .insert(automationRuns)
      .values({
        automationId: options.automation.id,
        triggeredBy: options.triggeredBy,
        status: failedAtCreation ? 'failed' : skipped ? 'skipped' : 'running',
        ...(failedAtCreation || skipped ? { completedAt: new Date() } : {}),
        ...(skipped ? { skipReason: skipped.skipReason, devicesNotAdmitted: skipped.notAdmitted } : {}),
        devicesTargeted: targetDeviceIds.length,
        devicesSucceeded: 0,
        devicesFailed: 0,
        occurrenceKey: options.occurrenceKey ?? null,
        targetDeviceIds,
        targetDeviceIncarnations: targetDeviceIncarnationsSql(targetDeviceIds),
        triggerContext: options.triggerContext ?? null,
        webhookSignatureDigest: delivery?.signatureDigest ?? null,
        webhookEventDigest: delivery?.eventDigest ?? null,
        logs: [
          logEntry('Automation run created', 'info', {
            details: {
              triggeredBy: options.triggeredBy,
              ...options.details,
            },
          }),
          // A reviewed group has members, only none that is admitted: its own reason says so.
          ...diagnostics.warnings
            .filter((warning) => skipped?.skipReason !== 'no_admitted_members' || warning !== NO_MEMBERS_WARNING)
            .map((warning) => logEntry(warning, 'warning', {
              details: { phase: 'target_resolution' },
            })),
          ...diagnostics.problems.map((problem) => logEntry(problem, 'error', {
            details: { phase: 'target_resolution' },
          })),
          ...(skipped ? [logEntry(skipped.reason, 'warning', { details: { phase: 'target_resolution' } })] : []),
        ],
      });
    const [created] = options.occurrenceKey
      ? await insert.onConflictDoNothing({
        target: [automationRuns.automationId, automationRuns.occurrenceKey],
        // Must match the partial unique index predicate exactly for Postgres
        // to infer it as the arbiter (automation_runs_automation_occurrence_uq).
        where: sql.raw('automation_id IS NOT NULL AND occurrence_key IS NOT NULL'),
      }).returning()
      : delivery
        ? await insert.onConflictDoNothing({
          target: [automationRuns.automationId, automationRuns.webhookSignatureDigest],
          // The predicate of automation_runs_webhook_signature_uq, as above.
          where: sql.raw('automation_id IS NOT NULL AND webhook_signature_digest IS NOT NULL'),
        }).returning()
        : await insert.returning();

    if (!created && options.occurrenceKey) {
      const [existing] = await tx
        .select()
        .from(automationRuns)
        .where(and(
          eq(automationRuns.automationId, options.automation.id),
          eq(automationRuns.occurrenceKey, options.occurrenceKey),
        ))
        .limit(1);
      if (!existing) {
        throw new Error(`Automation run for occurrence ${options.occurrenceKey} conflicted but could not be read`);
      }
      return { run: existing, reused: true };
    }

    if (!created && delivery) {
      const existing = await runOfWebhookDelivery(tx, options.automation.id, { ...delivery, eventDigest: null });
      if (!existing) throw new Error('Automation run of a repeated webhook delivery conflicted but could not be read');
      return { run: existing, reused: true };
    }

    if (!created) {
      throw new Error('Failed to create automation run record');
    }

    await tx
      .update(automations)
      .set({
        runCount: sql`${automations.runCount} + 1`,
        lastRunAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(automations.id, options.automation.id));
    if (delivery?.eventDigest) {
      // After the automation row above is locked, so of two deliveries with
      // one event id the second sees the first one's run.
      const earlier = await runOfWebhookDelivery(tx, options.automation.id, delivery, created.id);
      if (earlier) throw new WebhookDeliveryRepeatedError(earlier);
    }
    if (options.onCreated) await options.onCreated(tx, created);
    return { run: created, reused: false };
  });
  let outcome: { run: AutomationRunRow; reused: boolean };
  try {
    outcome = await create();
  } catch (err) {
    // A decision, not a failed statement; the run it had inserted is rolled back.
    if (!(err instanceof WebhookDeliveryRepeatedError)) throw err;
    outcome = { run: err.run, reused: true };
  }
  const { run, reused } = outcome;

  // A reused run already published its `automation.started` when it was minted.
  if (options.deferStartedEvent || reused) return { run, targetDeviceIds, reused };
  // A run born `failed` never started: nothing to announce.
  if (failedAtCreation) {
    console.warn(
      `[AutomationRuntime] automation ${options.automation.id} run ${run.id} failed at creation: ${diagnostics.problems.join('; ')}`,
    );
    return { run, targetDeviceIds, reused };
  }

  // Nor did a run that has no device to run on.
  if (skipped) return { run, targetDeviceIds, reused };

  // Lifecycle events carry an org. An org-owned automation publishes to its
  // own org (unchanged); a partner-wide automation (orgId NULL, #2133) has no
  // org of its own, so publish once per distinct TARGET-device org of the
  // automation's own partner — keeping org-scoped consumers (event-triggered
  // automations, alert bridges) working in every member org the run touches.
  const eventOrgIds = options.automation.orgId
    ? [options.automation.orgId]
    : await partnerDeviceOrgIds(targetDeviceIds, options.automation.partnerId);
  if (eventOrgIds.length === 0) {
    // Partner-wide run with no target device in an organization of its
    // partner: there is no org to publish to, so lifecycle consumers see
    // nothing. Leave a trace for operators.
    console.warn(
      `[AutomationRuntime] partner-wide automation ${options.automation.id} run ${run.id} has no target device in an organization of its partner — no automation.started event published`,
    );
  }
  for (const eventOrgId of eventOrgIds) {
    await publishEvent(
      'automation.started',
      eventOrgId,
      {
        automationId: options.automation.id,
        runId: run.id,
        triggeredBy: options.triggeredBy,
        devicesTargeted: targetDeviceIds.length,
      },
      'automation-runtime',
    );
  }

  return { run, targetDeviceIds, reused };
}

/**
 * For a partner-wide automation: refuses (`AutomationTenantInactiveError`,
 * `no_active_target_organization`) when its targets are all devices of
 * organizations that are not active. Run in system scope, so the targets of
 * organizations a tenant context hides (those not active) are seen. An empty
 * target set, or one with a target problem, is left to run creation, which
 * makes a zero-device or a failed run of it. An organization-owned
 * automation's owner check already covers its only organization.
 */
export async function assertAutomationHasActiveTargetOrganization(
  automation: Pick<AutomationRow, 'orgId' | 'partnerId' | 'conditions' | 'trigger'>,
): Promise<void> {
  if (automation.orgId) return;
  const resolution = await resolveAutomationTargetsDetailed(automation);
  if (resolution.problems.length > 0) return;
  await automationTargetsOfActiveTenants(
    { orgId: automation.orgId, partnerId: automation.partnerId },
    resolution.deviceIds,
  );
}

/**
 * The owner check of the scheduled and event admissions, made right after the
 * automation is loaded and before anything else is read or written. Null when
 * the owner accepts work. When it does not: the occurrence's existing run as
 * a refused replay (see `refusedOccurrenceReplay`), or the refusal is thrown.
 * `createAutomationRunRecord` keeps its own check for every other caller.
 */
export async function automationOwnerRefusalForOccurrence(options: {
  automation: AutomationRow;
  occurrenceKey?: string;
}): Promise<{ run: AutomationRunRow; targetDeviceIds: string[]; reused: true } | null> {
  try {
    await assertAutomationOwnerAcceptsWork({
      orgId: options.automation.orgId,
      partnerId: options.automation.partnerId,
    });
    return null;
  } catch (err) {
    const refusedReplay = await refusedOccurrenceReplay(err, options);
    if (refusedReplay) return refusedReplay;
    throw err;
  }
}

/**
 * A refusal for a tenant that is not active, for an occurrence that already
 * has a run (a replayed trigger job). A run admitted while the tenant was
 * active is not cancelled here, and it never gets the trigger's targets again:
 *  - with recorded devices, those and only those are handed back. A non-empty
 *    list is used as is by the executor, never worked out again, and its
 *    tenant check then refuses each device;
 *  - with none, the run is closed `failed` with the reason here, in the
 *    caller's transaction, and handed back with no device; the executor's
 *    terminal-run short-circuit makes any enqueue of it a no-op.
 * Null for any other error or when the occurrence has no run; the caller
 * rethrows.
 */
async function refusedOccurrenceReplay(
  err: unknown,
  options: { automation: AutomationRow; occurrenceKey?: string },
): Promise<{ run: AutomationRunRow; targetDeviceIds: string[]; reused: true } | null> {
  if (!(err instanceof AutomationTenantInactiveError) || !options.occurrenceKey) return null;
  const [existing] = await db
    .select()
    .from(automationRuns)
    .where(and(
      eq(automationRuns.automationId, options.automation.id),
      eq(automationRuns.occurrenceKey, options.occurrenceKey),
    ))
    .limit(1);
  if (!existing) return null;
  const recorded = await recordedDeviceIdsForRun(existing.id);
  if (recorded.length > 0 || existing.status !== 'running') {
    return { run: existing, targetDeviceIds: recorded, reused: true };
  }
  const closed = await closeRunRefusedForTenant(existing);
  return { run: { ...existing, ...closed }, targetDeviceIds: [], reused: true };
}

/**
 * The devices a run recorded: a row in either of its result tables. The
 * executor seeds every device row first, then the action rows one device at a
 * time, so an attempt can stop with device rows and few or no action rows. A
 * `skipped` row is a device the run left out, and stays out.
 */
async function recordedDeviceIdsForRun(runId: string): Promise<string[]> {
  const deviceRows = await db
    .selectDistinct({ deviceId: automationRunDeviceResults.deviceId })
    .from(automationRunDeviceResults)
    .where(and(eq(automationRunDeviceResults.runId, runId), ne(automationRunDeviceResults.status, 'skipped')));
  return [...new Set([...await ledgerDeviceIdsForRun(runId), ...deviceRows.map((row) => row.deviceId)])];
}

/**
 * Closes a still-running run refused at a replay because its tenant is not
 * active, and in the same transaction (the caller's) every device row of it
 * that is not finished, with the reason.
 */
async function closeRunRefusedForTenant(
  run: Pick<AutomationRunRow, 'id' | 'logs'>,
): Promise<{ status: 'failed'; completedAt: Date; logs: AutomationLogEntry[] }> {
  const completedAt = new Date();
  const logs = [...getExistingLogs(run.logs), logEntry(AUTOMATION_RUN_TENANT_NOT_ACTIVE, 'error')];
  await db
    .update(automationRuns)
    .set({ status: 'failed', completedAt, logs })
    .where(and(eq(automationRuns.id, run.id), eq(automationRuns.status, 'running')));
  await db
    .update(automationRunDeviceResults)
    .set({ status: 'failed', completedAt, error: AUTOMATION_RUN_TENANT_NOT_ACTIVE, updatedAt: completedAt })
    .where(and(
      eq(automationRunDeviceResults.runId, run.id),
      inArray(automationRunDeviceResults.status, ['pending', 'running']),
    ));
  return { status: 'failed', completedAt, logs };
}

/**
 * The distinct organizations of these devices that belong to `partnerId`. A
 * device whose organization belongs to another partner (it moved after the
 * run's targets were resolved) contributes none.
 */
async function partnerDeviceOrgIds(deviceIds: string[], partnerId: string | null): Promise<string[]> {
  if (deviceIds.length === 0 || !partnerId) return [];
  const rows = await db
    .selectDistinct({ orgId: devices.orgId, partnerId: organizations.partnerId })
    .from(devices)
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(inArray(devices.id, deviceIds));
  return rows.filter((row) => row.partnerId === partnerId).map((row) => row.orgId);
}

type DeviceExecutionRow = {
  id: string;
  orgId: string;
  hostname: string | null;
  displayName: string | null;
  osType: 'windows' | 'macos' | 'linux';
  status: string;
};

/**
 * Seed one `automation_run_device_results` row per targeted device in the
 * `pending` state (#2023). Called before the per-device execution loop so a
 * polling UI can show every target device up front. org_id is the DEVICE's org
 * (partner-wide automations have no org of their own). Idempotent per
 * (run_id, device_id) so a re-executed run doesn't duplicate rows.
 */
async function seedAutomationDeviceResults(
  runId: string,
  deviceRows: DeviceExecutionRow[],
): Promise<void> {
  if (deviceRows.length === 0) return;
  // In the insert's transaction: a closed run gets no `pending` row that nothing would end.
  await assertRunNotFinished(db, runId);
  await db
    .insert(automationRunDeviceResults)
    .values(
      deviceRows.map((device) => ({
        runId,
        deviceId: device.id,
        orgId: device.orgId,
        status: 'pending' as const,
      })),
    )
    .onConflictDoNothing({
      target: [automationRunDeviceResults.runId, automationRunDeviceResults.deviceId],
    });
}

/**
 * Record a target that was denied BEFORE the run's first action as a terminal
 * `failed` device result carrying the reason.
 *
 * Without this a pre-run denial is invisible: the device is filtered out of
 * `deviceRows`, never seeded, and the run still reports `devicesTargeted` = N.
 * An operator sees a run that targeted three devices, shows two, and explains
 * nothing about the third — which is indistinguishable from the bug this whole
 * change exists to close.
 *
 * `org_id` is the device's CURRENT org, matching `seedAutomationDeviceResults`
 * and the `automation_run_device_results` denormalization contract (the device
 * move re-stamps this column anyway, so any other choice would be transient).
 */
async function recordPreRunDeniedDeviceResults(
  runId: string,
  deniedDevices: DeviceExecutionRow[],
  reason: string,
): Promise<void> {
  if (deniedDevices.length === 0) return;
  const now = new Date();
  await db
    .insert(automationRunDeviceResults)
    .values(
      deniedDevices.map((device) => ({
        runId,
        deviceId: device.id,
        orgId: device.orgId,
        status: 'failed' as const,
        error: reason,
        completedAt: now,
      })),
    )
    .onConflictDoNothing({
      target: [automationRunDeviceResults.runId, automationRunDeviceResults.deviceId],
    });
}

/**
 * Best-effort recovery when executeAutomationRun throws (#2023): a run left in
 * `running` (and its seeded device rows left `pending`/`running`) would show as
 * a perpetually in-progress run in the history UI and keep the client poller
 * spinning forever. Advance the run and any non-terminal device rows to
 * `failed`. Only touches a still-`running` run, so a throw that happens AFTER
 * the run already reached a terminal state (e.g. inside a completion
 * publishEvent) is left untouched.
 */
async function markAutomationRunFailedAfterError(runId: string, err: unknown): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  await db
    .update(automationRuns)
    .set({ status: 'failed', completedAt: new Date() })
    .where(and(eq(automationRuns.id, runId), eq(automationRuns.status, 'running')));
  await db
    .update(automationRunDeviceResults)
    .set({ status: 'failed', completedAt: new Date(), error: message, updatedAt: new Date() })
    .where(
      and(
        eq(automationRunDeviceResults.runId, runId),
        inArray(automationRunDeviceResults.status, ['pending', 'running']),
      ),
    );
}

/**
 * A run stopped at execution (its automation is disabled or retired) before
 * this attempt dispatched anything. A run no action reached is closed failed.
 * On a resume, work an earlier attempt already dispatched keeps its own
 * outcome: only actions no attempt claimed are closed failed with the reason
 * (pending-only, like `settleDeniedResumedDevices`), only device rows no
 * action reached are failed, and the reconciler finishes the run from those
 * rows (it stays `running` while a dispatched action is still in flight).
 */
async function settleRunStoppedBeforeDispatch(runId: string, reason: string, options: { publish?: boolean } = {}): Promise<{
  status: AutomationRunOutcomeStatus;
  devicesSucceeded: number;
  devicesFailed: number;
}> {
  const actionRows = await withAutomationRuntimeDb(() => db
    .select({
      deviceId: automationActionResults.deviceId,
      actionIndex: automationActionResults.actionIndex,
      status: automationActionResults.status,
    })
    .from(automationActionResults)
    .where(eq(automationActionResults.runId, runId)));
  if (actionRows.length === 0) {
    await withAutomationRuntimeDb(() => markAutomationRunFailedAfterError(runId, new Error(reason)));
    return { status: 'failed', devicesSucceeded: 0, devicesFailed: 0 };
  }

  // Every action still `pending` is closed in one write; the run is
  // reconciled once below, after the unreached devices are failed.
  if (actionRows.some((row) => row.status === 'pending')) {
    await withAutomationRuntimeDb(() => failPendingAutomationActions({ runId, message: reason }));
  }

  const devicesWithActions = new Set(actionRows.map((row) => row.deviceId));
  const openDeviceRows = await withAutomationRuntimeDb(() => db
    .select({ deviceId: automationRunDeviceResults.deviceId, status: automationRunDeviceResults.status })
    .from(automationRunDeviceResults)
    .where(and(
      eq(automationRunDeviceResults.runId, runId),
      inArray(automationRunDeviceResults.status, ['pending', 'running']),
    )));
  const unreachedDeviceIds = openDeviceRows
    .filter((row) => !devicesWithActions.has(row.deviceId))
    .map((row) => row.deviceId);
  if (unreachedDeviceIds.length > 0) {
    const now = new Date();
    await withAutomationRuntimeDb(() => db
      .update(automationRunDeviceResults)
      .set({ status: 'failed', completedAt: now, error: reason, updatedAt: now })
      .where(and(
        eq(automationRunDeviceResults.runId, runId),
        inArray(automationRunDeviceResults.deviceId, unreachedDeviceIds),
        inArray(automationRunDeviceResults.status, ['pending', 'running']),
        sql`NOT EXISTS (
          SELECT 1 FROM automation_action_results aar
          WHERE aar.run_id = ${automationRunDeviceResults.runId}
            AND aar.device_id = ${automationRunDeviceResults.deviceId}
        )`,
      )));
  }
  await withAutomationRuntimeDb(() => (options.publish === false
    ? reconcileAutomationRun(runId, { publish: false })
    : reconcileAutomationRun(runId)));

  const [settled] = await withAutomationRuntimeDb(() => db
    .select()
    .from(automationRuns)
    .where(eq(automationRuns.id, runId))
    .limit(1));
  return (settled && terminalRunOutcome(settled)) ?? { status: 'running', devicesSucceeded: 0, devicesFailed: 0 };
}

/**
 * Finishes a run whose executor is gone (jobs/automationRunSweep.ts): nothing
 * more is sent, unsent actions are closed with `reason`, and the run's outcome
 * follows from what its devices reported.
 */
export async function closeStalledAutomationRun(
  runId: string,
  reason: string,
  options: { publish: boolean },
): Promise<void> {
  await settleRunStoppedBeforeDispatch(runId, reason, options);
}

export async function executeAutomationRun(
  runId: string,
  targetDeviceIdsFromQueue?: string[],
  triggerContext?: AutomationTriggerContext,
): Promise<{
  status: AutomationRunOutcomeStatus;
  devicesSucceeded: number;
  devicesFailed: number;
}> {
  try {
    return await executeAutomationRunInner(runId, targetDeviceIdsFromQueue, triggerContext);
  } catch (err) {
    // #3525 W05 — a cancelled run is NOT an execution error. Falling through
    // would call markAutomationRunFailedAfterError, which flips every seeded
    // device row to `failed`, and would rethrow so BullMQ retries a run an
    // operator deliberately stopped.
    if (isRunCancelledError(err)) {
      return { status: 'cancelled', devicesSucceeded: 0, devicesFailed: 0 };
    }
    // Closed meanwhile as never started: it keeps that outcome.
    if (err instanceof RunFinishedError) return outcomeOfFinishedRun(runId);
    await withAutomationRuntimeDb(() => markAutomationRunFailedAfterError(runId, err)).catch((cleanupErr) => {
      console.error(
        `[AutomationRuntime] failed to mark run ${runId} failed after execution error:`,
        cleanupErr,
      );
    });
    throw err;
  }
}

/**
 * Builds the per-device ActionExecutionContext for one run. Extracted (and
 * exported for tests via __testOnly) so the #3824 event-target binding —
 * `trigger` reaching EVERY action's context — is unit-provable without
 * driving a full mocked run.
 */
function buildActionExecutionContext(base: {
  automation: ActionExecutionContext['automation'];
  runId: string;
  scriptsById: ActionExecutionContext['scriptsById'];
  channelsById: ActionExecutionContext['channelsById'];
  variableScope: ActionExecutionContext['variableScope'];
  /** REQUIRED (explicit `undefined` for unbound runs), not optional: an
   *  optional property would let the call site silently drop the event
   *  binding and still compile — the exact #3824 failure mode. */
  trigger: AutomationTriggerContext | undefined;
  remediationTrigger?: RemediationTrigger;
}, device: ActionExecutionContext['device']): ActionExecutionContext {
  return { ...base, device };
}

/**
 * #3189 — the stored outcome of a run that is already over, or null when it is
 * still `running`. `cancelled` counts as over for dispatch purposes: its
 * children close on their own evidence and nothing new may be sent.
 */
function terminalRunOutcome(run: Pick<AutomationRunRow, 'status' | 'devicesSucceeded' | 'devicesFailed'>): {
  status: AutomationRunOutcomeStatus;
  devicesSucceeded: number;
  devicesFailed: number;
} | null {
  if (run.status === 'running') return null;
  if (run.status === 'cancelled') return { status: 'cancelled', devicesSucceeded: 0, devicesFailed: 0 };
  return { status: run.status, devicesSucceeded: run.devicesSucceeded, devicesFailed: run.devicesFailed };
}

/**
 * #3189 — devices that already have ledger rows for this run. A resumed run
 * re-resolves its targets; without these, a device the first attempt seeded
 * but the new resolution dropped would keep `pending` rows no attempt ever
 * visits, and the run would never finish.
 */
async function ledgerDeviceIdsForRun(runId: string): Promise<string[]> {
  const rows = await db
    .selectDistinct({ deviceId: automationActionResults.deviceId })
    .from(automationActionResults)
    .where(eq(automationActionResults.runId, runId));
  return rows.map((row) => row.deviceId);
}

/**
 * #3189 — a resumed run whose previously-seeded device is now denied (moved
 * out of the owner boundary) must still close that device's unclaimed rows;
 * `recordPreRunDeniedDeviceResults` only inserts, so it cannot. Pending-only:
 * an action another attempt already dispatched keeps its own outcome.
 */
async function settleDeniedResumedDevices(
  runId: string,
  deniedDeviceIds: readonly string[],
  resumedDeviceIds: ReadonlySet<string>,
  actionCount: number,
  reason: string,
): Promise<void> {
  for (const deviceId of deniedDeviceIds) {
    if (!resumedDeviceIds.has(deviceId)) continue;
    for (let actionIndex = 0; actionIndex < actionCount; actionIndex += 1) {
      await recordAutomationRuntimeActionDispatch({
        runId,
        deviceId,
        actionIndex,
        status: 'failed',
        message: reason,
        onlyFromPending: true,
      });
    }
  }
}

/**
 * Records the devices refused before the first action because their tenant is
 * not active: a failed device result with the reason, and for a device an
 * earlier attempt already seeded, its unclaimed actions closed the same way.
 * Grouped by reason (not active, or status unread).
 */
async function recordTenantRefusedDevices(
  runId: string,
  refused: ReadonlyArray<{ device: DeviceExecutionRow; reason: string }>,
  resumedDeviceIds: ReadonlySet<string>,
  actionCount: number,
): Promise<void> {
  const byReason = new Map<string, DeviceExecutionRow[]>();
  for (const { device, reason } of refused) {
    const group = byReason.get(reason);
    if (group) group.push(device);
    else byReason.set(reason, [device]);
  }
  for (const [reason, deviceRows] of byReason) {
    await withAutomationRuntimeDb(() => recordTenantRefusedDeviceResults(runId, deviceRows, reason));
    await settleDeniedResumedDevices(runId, deviceRows.map((device) => device.id), resumedDeviceIds, actionCount, reason);
  }
}

/**
 * A failed device row with the reason for each device refused for its tenant
 * before the first action. A row an earlier attempt already seeded that no
 * action has reached (still `pending`, no action row) is closed the same way;
 * nothing else would close it, since device rows follow their action rows.
 */
async function recordTenantRefusedDeviceResults(
  runId: string,
  refusedDevices: DeviceExecutionRow[],
  reason: string,
): Promise<void> {
  if (refusedDevices.length === 0) return;
  const now = new Date();
  // Bounded statements: a refused set can be a whole partner's devices, and
  // one multi-row insert past the bind-parameter limit would fail the run.
  // Each statement is idempotent per (run, device), so a retry re-applies.
  for (const batch of chunkRows(refusedDevices)) {
    await db
      .insert(automationRunDeviceResults)
      .values(batch.map((device) => ({
        runId,
        deviceId: device.id,
        orgId: device.orgId,
        status: 'failed' as const,
        error: reason,
        completedAt: now,
      })))
      .onConflictDoUpdate({
        target: [automationRunDeviceResults.runId, automationRunDeviceResults.deviceId],
        set: { status: 'failed', error: reason, completedAt: now, updatedAt: now },
        setWhere: sql`${automationRunDeviceResults.status} = 'pending' AND NOT EXISTS (
          SELECT 1 FROM automation_action_results aar
          WHERE aar.run_id = ${automationRunDeviceResults.runId}
            AND aar.device_id = ${automationRunDeviceResults.deviceId}
        )`,
      });
  }
}

function tenantRefusalLogs(
  refused: ReadonlyArray<{ device: { id: string }; reason: string }>,
): AutomationLogEntry[] {
  const byReason = new Map<string, string[]>();
  for (const { device, reason } of refused) {
    const group = byReason.get(reason);
    if (group) group.push(device.id);
    else byReason.set(reason, [device.id]);
  }
  return [...byReason].map(([reason, deviceIds]) => logEntry(reason, 'error', {
    details: { deviceIds, phase: 'pre_run' },
  }));
}

async function executeAutomationRunInner(
  runId: string,
  targetDeviceIdsFromQueue?: string[],
  // Read only for a run row the previous version created (see below); the
  // trigger context is otherwise the one the trigger path recorded on the row.
  triggerContextFromQueue?: AutomationTriggerContext,
): Promise<{
  status: AutomationRunOutcomeStatus;
  devicesSucceeded: number;
  devicesFailed: number;
}> {
  const [run] = await withAutomationRuntimeDb(() => db
    .select()
    .from(automationRuns)
    .where(eq(automationRuns.id, runId))
    .limit(1));

  if (!run) {
    throw new Error('Automation run not found');
  }

  // #3189 — a queued job is not a reason to run again. A replay (BullMQ
  // stalled-job recovery, or a trigger replay that found this run through its
  // occurrence key) of a run that already finished must not seed or dispatch
  // anything. A still-`running` run falls through: its per-action claims make
  // the resume dispatch only what no attempt has claimed yet.
  const finished = terminalRunOutcome(run);
  if (finished) return finished;

  if (!run.automationId) {
    throw new Error('Automation run is not linked to a standalone automation (may be a config policy run)');
  }
  // What the triggering event bound this run to comes from the run row the
  // trigger path wrote. A row without one runs with no trigger context, as a
  // manual run. One release only (remove with the next): a row the previous
  // version created records neither its devices nor its trigger context
  // (both columns NULL; every row this version writes for an execute job
  // records its devices), and the context its queued job carries is used,
  // as that version did.
  const triggerContext: AutomationTriggerContext | undefined = run.triggerContext
    ?? (run.targetDeviceIds === null ? triggerContextFromQueue : undefined);
  const automationId = run.automationId;

  const [automation] = await withAutomationRuntimeDb(() => db
    .select()
    .from(automations)
    .where(eq(automations.id, automationId))
    .limit(1));

  if (!automation) {
    throw new Error('Automation definition not found');
  }

  // A queued job is not authorization. The automation must still be live at
  // execution: enabled and not retired, or a converted row whose legacy
  // occurrences are still owed (the same predicate the trigger paths admit).
  // A run created before the automation was disabled or retired is not
  // dispatched: the reason goes in its log and nothing is sent. Work an
  // earlier attempt of the same run already dispatched keeps its own outcome
  // (the reconciler still records results); only actions and devices not yet
  // dispatched are stopped (see settleRunStoppedBeforeDispatch).
  let live = automation.enabled === true && !automation.retiredAt;
  if (!live && automation.convertedToFlowId && automation.retiredReason === 'converted_to_flow') {
    const [switched] = await withAutomationRuntimeDb(() => db
      .select({ id: automations.id })
      .from(automations)
      .where(and(eq(automations.id, automationId), switchedConvertedAutomationCondition()))
      .limit(1));
    live = Boolean(switched);
  }
  if (!live) {
    const reason = 'Automation is disabled or retired; the run was not dispatched';
    await withAutomationRuntimeDb(async () => {
      const logs = [
        ...getExistingLogs(run.logs),
        logEntry(reason, 'error', { details: { phase: 'execution_admission' } }),
      ];
      await db.update(automationRuns).set({ logs })
        .where(and(eq(automationRuns.id, run.id), eq(automationRuns.status, 'running')));
    });
    return settleRunStoppedBeforeDispatch(run.id, reason);
  }

  const normalized = normalizeAutomationInput({
    trigger: automation.trigger,
    actions: automation.actions,
    conditions: automation.conditions,
    onFailure: automation.onFailure,
    notificationTargets: automation.notificationTargets,
  });

  // A queued job is not authorization. Re-check the active binding snapshot
  // and live resource ownership before any dispatch-side write.
  const resolvedReferences = await withAutomationRuntimeDb(() => db.transaction((tx) =>
    resolveStandaloneAutomationReferencesForAdmission(tx, automation, normalized)));

  // The device list comes from the run row, not the queue job. A run records
  // the devices it was created for (createAutomationRunRecord and the
  // compliance remediation path). A row from before that column existed
  // (NULL) is bounded by the automation's currently configured targets: the
  // job's list can narrow it, never widen it. A recorded list is the run's
  // whole target set, including an empty one: a run whose targets resolved to
  // no device at creation dispatches to none. Only a NULL row re-resolves.
  const recordedTargetIds = run.targetDeviceIds;
  let boundedQueueTargetIds: string[] | null = null;
  if (recordedTargetIds) {
    boundedQueueTargetIds = [...recordedTargetIds];
  } else if (!recordedTargetIds && targetDeviceIdsFromQueue && targetDeviceIdsFromQueue.length > 0) {
    const configured = new Set((await withAutomationRuntimeDb(() => resolveAutomationTargetsDetailed(automation))).deviceIds);
    boundedQueueTargetIds = targetDeviceIdsFromQueue.filter((id) => configured.has(id));
  }

  let resolvedTargetIds: string[];
  if (boundedQueueTargetIds) {
    resolvedTargetIds = boundedQueueTargetIds;
  } else {
    // #8598 — re-resolving here (a row with no recorded list) must not
    // turn a target that broke since run creation into a quiet zero-device
    // completion: fail the run with the reasons instead.
    const resolution = await withAutomationRuntimeDb(() => resolveAutomationTargetsDetailed(automation));
    // A resume (an earlier attempt already seeded devices) is not failed here:
    // it continues from its ledger below, so a half-dispatched run is never
    // torn down by a target that broke mid-flight.
    const isResume = resolution.problems.length > 0
      && (await withAutomationRuntimeDb(() => ledgerDeviceIdsForRun(run.id))).length > 0;
    if (resolution.problems.length > 0 && !isResume) {
      await withAutomationRuntimeDb(async () => {
        const logs = [
          ...getExistingLogs(run.logs),
          ...resolution.problems.map((problem) => logEntry(problem, 'error', {
            details: { phase: 'target_resolution' },
          })),
        ];
        await db.update(automationRuns).set({ logs })
          .where(and(eq(automationRuns.id, run.id), eq(automationRuns.status, 'running')));
        await markAutomationRunFailedAfterError(run.id, new Error(resolution.problems.join('; ')));
      });
      return { status: 'failed', devicesSucceeded: 0, devicesFailed: 0 };
    }
    resolvedTargetIds = resolution.deviceIds;
  }
  // #3189 — on a resume, keep every device an earlier attempt already seeded.
  // Empty on a first attempt, so this is a no-op there.
  const resumedDeviceIds = new Set(await withAutomationRuntimeDb(() => ledgerDeviceIdsForRun(run.id)));
  const targetDeviceIds = [...new Set([...resolvedTargetIds, ...resumedDeviceIds])];

  await withAutomationRuntimeDb(() => db
    .update(automationRuns)
    .set({
      devicesTargeted: targetDeviceIds.length,
    })
    .where(eq(automationRuns.id, run.id)));

  const targetAdmission = await withAutomationRuntimeDb(() =>
    loadAutomationTargetAdmission(automation, targetDeviceIds, run.id));
  // Devices whose organization or partner is not active are refused before
  // the first action, recorded as failed with the reason, and never seeded.
  const tenantSplit = await splitTenantRefusedDevices(targetAdmission.admitted);
  const deviceRows = tenantSplit.admitted;
  const preRunDeniedDevices = targetAdmission.movedOut;
  const reinstalledDevices = targetAdmission.reinstalled;
  const tenantRefusedDevices = tenantSplit.refused;
  const knownDeviceIds = new Set([
    ...deviceRows.map((device) => device.id),
    ...preRunDeniedDevices.map((device) => device.id),
    ...reinstalledDevices.map((device) => device.id),
    ...tenantRefusedDevices.map(({ device }) => device.id),
  ]);
  const deletedTargetIds = targetDeviceIds.filter((id) => !knownDeviceIds.has(id));

  const scriptsById = resolvedReferences.scriptsById;
  const channelsById = resolvedReferences.notificationChannelsById;

  // #3525 W05 — a queued job is not permission to dispatch. The run may have
  // been cancelled between enqueue and pickup, and neither runner checked
  // before this wave: the job ran to completion regardless.
  try {
    await assertRunNotCancelledInRuntime(run.id);
  } catch (err) {
    if (!isRunCancelledError(err)) throw err;
    return { status: 'cancelled', devicesSucceeded: 0, devicesFailed: 0 };
  }

  // Seed a per-device result row (pending) for every targeted device so the
  // execution-history UI can show live progress as each device finishes (#2023).
  await withAutomationRuntimeDb(() => seedAutomationDeviceResults(run.id, deviceRows));
  const remediationTrigger = automationRemediationTrigger({ automationId, triggerContext });
  for (const device of deviceRows) {
    await seedDeviceAutomationActions(run.id, device, normalized.actions, remediationTrigger);
  }
  // Targets the owner boundary rejected BEFORE the first action get a terminal
  // failed row with the reason, not silence (see recordPreRunDeniedDeviceResults).
  await withAutomationRuntimeDb(() => recordPreRunDeniedDeviceResults(
    run.id,
    preRunDeniedDevices,
    AUTOMATION_TARGET_AUTHORITY_LOST,
  ));
  await settleDeniedResumedDevices(
    run.id,
    preRunDeniedDevices.map((device) => device.id),
    resumedDeviceIds,
    normalized.actions.length,
    AUTOMATION_TARGET_AUTHORITY_LOST,
  );
  await recordTenantRefusedDevices(run.id, tenantRefusedDevices, resumedDeviceIds, normalized.actions.length);
  await withAutomationRuntimeDb(() => recordPreRunDeniedDeviceResults(
    run.id,
    reinstalledDevices,
    AUTOMATION_TARGET_REINSTALLED,
  ));
  await settleDeniedResumedDevices(
    run.id,
    reinstalledDevices.map((device) => device.id),
    resumedDeviceIds,
    normalized.actions.length,
    AUTOMATION_TARGET_REINSTALLED,
  );

  const existingLogs = getExistingLogs(run.logs);
  const logs: AutomationLogEntry[] = [...existingLogs];
  // ONE preload for the whole run, over the distinct org set of every device
  // this run targets (#3409 PR3 P2) — never inside the concurrency loop below.
  const variableScope = await loadAutomationRunVariableScope(
    normalized.actions,
    scriptsById,
    deviceRows.map((device) => device.orgId),
  );

  const actionOutcome = await executeAutomationActionsInOrder({
    actions: normalized.actions,
    devices: deviceRows,
    automation,
    createdBy: automation.createdBy ?? null,
    runId: run.id,
    scriptsById,
    channelsById,
    variableScope,
    trigger: triggerContext,
    remediationTrigger,
    onFailure: normalized.onFailure,
    notificationTargets: normalized.notificationTargets,
    resolvedReferences,
    reauthorizeStandaloneTargets: true,
  });
  logs.push(...actionOutcome.logs);
  const { devicesSucceeded, hasNonterminalActions } = actionOutcome;
  // Pre-run denials count as failures. They are real, recorded, terminal device
  // results, and `devicesTargeted` already includes them.
  const devicesFailed = actionOutcome.devicesFailed + preRunDeniedDevices.length + reinstalledDevices.length
    + tenantRefusedDevices.length;
  if (preRunDeniedDevices.length > 0) {
    logs.push(logEntry(AUTOMATION_TARGET_AUTHORITY_LOST, 'error', {
      details: {
        deviceIds: preRunDeniedDevices.map((device) => device.id),
        phase: 'pre_run',
      },
    }));
  }
  logs.push(...tenantRefusalLogs(tenantRefusedDevices));
  if (reinstalledDevices.length > 0) {
    logs.push(logEntry(AUTOMATION_TARGET_REINSTALLED, 'error', {
      details: {
        deviceIds: reinstalledDevices.map((device) => device.id),
        phase: 'pre_run',
      },
    }));
  }
  if (deletedTargetIds.length > 0) {
    logs.push(logEntry(AUTOMATION_TARGET_DELETED, 'warning', {
      details: {
        deviceIds: deletedTargetIds,
        phase: 'pre_run',
      },
    }));
  }

  logs.push(logEntry('Automation dispatch phase finished', devicesFailed > 0 ? 'warning' : 'info', {
    details: {
      devicesSucceeded,
      devicesFailed,
      devicesTargeted: targetDeviceIds.length,
    },
  }));

  await withAutomationRuntimeDb(() => db.update(automationRuns).set({ logs }).where(eq(automationRuns.id, run.id)));
  await withAutomationRuntimeDb(() => reconcileAutomationRun(run.id));
  if (deviceRows.length === 0 || normalized.actions.length === 0) {
    const deniedCount = preRunDeniedDevices.length + reinstalledDevices.length + tenantRefusedDevices.length;
    await withAutomationRuntimeDb(() => db.update(automationRuns).set({
      // A run whose ONLY targets were denied is not a clean no-op completion.
      status: deniedCount > 0 ? 'failed' : 'completed',
      devicesSucceeded: 0,
      devicesFailed: deniedCount,
      completedAt: new Date(),
    }).where(and(eq(automationRuns.id, run.id), eq(automationRuns.status, 'running'))));
  }
  const status: AutomationRunOutcomeStatus = actionOutcome.cancelled
    ? 'cancelled'
    : hasNonterminalActions
      ? 'running'
      : devicesFailed === 0
        ? 'completed'
        : devicesSucceeded === 0
          ? 'failed'
          : 'partial';

  return {
    status,
    devicesSucceeded: hasNonterminalActions ? 0 : devicesSucceeded,
    devicesFailed: hasNonterminalActions ? 0 : devicesFailed,
  };
}

export function formatScheduleTriggerKey(date: Date): string {
  const year = date.getUTCFullYear();
  const month = `${date.getUTCMonth() + 1}`.padStart(2, '0');
  const day = `${date.getUTCDate()}`.padStart(2, '0');
  const hour = `${date.getUTCHours()}`.padStart(2, '0');
  const minute = `${date.getUTCMinutes()}`.padStart(2, '0');
  return `${year}${month}${day}${hour}${minute}`;
}

export { isCronDue, matchesCronField } from './cronDue';

// ============================================
// Config Policy Automation Support
// ============================================

type ConfigPolicyAutomationRow = typeof configPolicyAutomations.$inferSelect;

/**
 * Resolves the owner of a config-policy automation run.
 *
 * #5080: takes the ASSIGNED policy id as well as the feature-link id, and
 * verifies the link is EFFECTIVE for that policy through
 * `config_policy_effective_feature_links`. A feature link that a parent
 * authored belongs to the parent AND every child inheriting it, so resolving
 * "the" policy from a link id alone would attribute a child's run — and its
 * reference resolution, its org clamp, and its `automation_runs` row — to
 * whichever owner the planner returned first. Returning null when the pair does
 * not resolve makes the caller fail the run rather than proceed unclamped.
 */
async function resolveConfigPolicyAutomationContext(
  tx: DbTransaction,
  featureLinkId: string,
  configPolicyId: string,
): Promise<{ configPolicyId: string; orgId: string | null; partnerId: string | null } | null> {
  const [row] = await tx
    .select({
      configPolicyId: configurationPolicies.id,
      orgId: configurationPolicies.orgId,
      partnerId: configurationPolicies.partnerId,
    })
    .from(configPolicyEffectiveFeatureLinks)
    .innerJoin(
      configurationPolicies,
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
    )
    .where(and(
      eq(configPolicyEffectiveFeatureLinks.id, featureLinkId),
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configPolicyId),
    ))
    .limit(1);
  return row ?? null;
}

async function admitConfigPolicyAutomationRun(
  options: {
    automation: ConfigPolicyAutomationRow;
    /** The ASSIGNED policy this run executes under (#5080). */
    configPolicyId: string;
    targetDeviceIds: string[];
    triggeredBy: string;
    details?: Record<string, unknown>;
    /** #3189 — see `createAutomationRunRecord`'s `occurrenceKey`. */
    occurrenceKey?: string;
    /** Stored members of the reviewed groups it targets that no person admitted (#13824); null when it targets none. */
    devicesNotAdmitted?: number | null;
    /** #13838 (C10) — the item's trigger that created the run. */
    trigger?: ConfigPolicyRunTrigger | null;
    /** The id a created row takes (see `recordConfigPolicyAutomationRun`). */
    runId?: string;
  },
  actions: readonly AutomationAction[] | null,
  requireOwner: boolean,
): Promise<{
  run: AutomationRunRow;
  context: { configPolicyId: string; orgId: string | null; partnerId: string | null };
  resolvedReferences: ResolvedAutomationReferences | null;
  /** #3189 — true when the occurrence already had a run and it was returned. */
  reused: boolean;
  /**
   * The owner or every target is not active and the occurrence already had a
   * run: the executor acts only on that run's own recorded devices.
   */
  tenantRefused?: true;
}> {
  return db.transaction(async (tx) => {
    const context = await resolveConfigPolicyAutomationContext(
      tx,
      options.automation.featureLinkId,
      options.configPolicyId,
    );
    if (!context) {
      throw new Error(
        `Could not resolve configurationPolicies.id for config policy automation ${options.automation.id} (featureLinkId=${options.automation.featureLinkId}, configPolicyId=${options.configPolicyId})`,
      );
    }
    // #13622 — a partner-owned policy (org_id NULL, #1724) is a valid owner:
    // its run fans out to the devices of the partner's organizations, the same
    // way a partner-wide standalone automation does. Only a policy with
    // NEITHER owner (which the XOR check makes unreachable) is refused.
    if (requireOwner && !context.orgId && !context.partnerId) {
      throw new Error(`Configuration policy ${context.configPolicyId} has no owner (config policy automation ${options.automation.id})`);
    }

    const resolvedReferences = actions
      ? await resolveAutomationReferencesForOwner(
        tx,
        { orgId: context.orgId, partnerId: context.partnerId },
        actions,
      )
      : null;

    // The same tenant rule as a standalone run: no run record for a policy
    // owner that is not active, and a partner-owned policy acts only on the
    // devices of active organizations. A replayed occurrence that already has
    // a run gets that run back (a run admitted earlier is not cancelled here).
    const owner = { orgId: context.orgId, partnerId: context.partnerId };
    let admittedTargetIds: string[];
    try {
      await assertAutomationOwnerAcceptsWork(owner);
      admittedTargetIds = await automationTargetsOfActiveTenants(owner, options.targetDeviceIds);
    } catch (err) {
      if (err instanceof AutomationTenantInactiveError && options.occurrenceKey) {
        const [existing] = await tx
          .select()
          .from(automationRuns)
          .where(and(
            isNull(automationRuns.automationId),
            eq(automationRuns.configPolicyId, context.configPolicyId),
            eq(automationRuns.occurrenceKey, options.occurrenceKey),
          ))
          .limit(1);
        if (existing) return { run: existing, context, resolvedReferences, reused: true, tenantRefused: true };
      }
      throw err;
    }

    const insert = tx
      .insert(automationRuns)
      .values({
        ...(options.runId ? { id: options.runId } : {}),
        automationId: null,
        configPolicyId: context.configPolicyId,
        configItemName: options.automation.name,
        configItemKey: options.automation.itemKey,
        triggeredBy: options.triggeredBy,
        status: 'running',
        devicesTargeted: admittedTargetIds.length,
        devicesSucceeded: 0,
        devicesFailed: 0,
        devicesNotAdmitted: options.devicesNotAdmitted ?? null,
        triggerKind: options.trigger?.kind ?? null,
        triggerKey: options.trigger?.key ?? null,
        occurrenceKey: options.occurrenceKey ?? null,
        // This process's clock, as the quiet period reads it (itemRunsHolding).
        startedAt: new Date(),
        targetDeviceIds: admittedTargetIds,
        targetDeviceIncarnations: targetDeviceIncarnationsSql(admittedTargetIds),
        logs: [
          logEntry('Config policy automation run created', 'info', {
            details: {
              triggeredBy: options.triggeredBy,
              configPolicyAutomationId: options.automation.id,
              configItemName: options.automation.name,
              ...options.details,
            },
          }),
        ],
      });
    const [run] = options.occurrenceKey
      ? await insert.onConflictDoNothing({
        target: [automationRuns.configPolicyId, automationRuns.occurrenceKey],
        // Must match automation_runs_config_policy_occurrence_uq's predicate.
        where: sql.raw('automation_id IS NULL AND occurrence_key IS NOT NULL'),
      }).returning()
      : await insert.returning();

    if (!run && options.occurrenceKey) {
      const [existing] = await tx
        .select()
        .from(automationRuns)
        .where(and(
          isNull(automationRuns.automationId),
          eq(automationRuns.configPolicyId, context.configPolicyId),
          eq(automationRuns.occurrenceKey, options.occurrenceKey),
        ))
        .limit(1);
      if (!existing) {
        throw new Error(`Config policy run for occurrence ${options.occurrenceKey} conflicted but could not be read`);
      }
      return { run: existing, context, resolvedReferences, reused: true };
    }

    if (!run) throw new Error('Failed to create config policy automation run record');
    return { run, context, resolvedReferences, reused: false };
  });
}

/**
 * #13622 — records a config-policy occurrence that did NOT run as a terminal
 * `automation_runs` row carrying the reason, so a slot that cannot run is a
 * visible record and not only a worker log line.
 *
 * Inserted directly rather than through `admitConfigPolicyAutomationRun`: the
 * reasons recorded here include "the admission itself failed", so this must
 * not depend on the context resolution or reference checks that failed.
 * `configPolicyId` is the ASSIGNED policy id the job carries, which is already
 * a `configuration_policies.id` (#5080).
 *
 * Keyed on `<occurrenceKey>:not-run` (CONFIG_POLICY_NOT_RUN_SUFFIX), NOT the
 * occurrence key an admitted run takes. A replay of the same decision
 * conflicts and writes nothing (null is returned), so the record is never
 * duplicated; and because the key differs from a real run's, a "did not run"
 * row can never be returned as the reused run of a later attempt that does
 * run (a stall replay after a transient refusal), which would otherwise
 * short-circuit it as already finished.
 * A deliberate skip is `skipped` with its `skip_reason`, no failed devices and
 * a warning log (#9900 A1a); an error is `failed` with every targeted device
 * failed, an error log and no skip reason.
 */
export const CONFIG_POLICY_NOT_RUN_SUFFIX = ':not-run';

/** #13838 (C10) — the trigger of a configuration-policy item a run records. */
export interface ConfigPolicyRunTrigger {
  kind: 'schedule' | 'event' | 'webhook' | 'manual';
  key: string;
}

/**
 * The reason text stored on a failed-admission row. `automation_runs.logs` is
 * readable by the policy's tenant, so a database error (whose message carries
 * the SQL text and its parameters) is reduced to a generic sentence; the full
 * error stays in the server log and Sentry. Errors this runtime raises itself
 * are kept verbatim.
 */
function configPolicyAdmissionFailureReason(error: unknown): string {
  if (error instanceof AutomationReferenceAuthorizationError) {
    return 'an action references a script, package or notification channel this policy\'s owner cannot use';
  }
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : '';
  if (name === 'PostgresError' || name === 'DrizzleQueryError' || message.startsWith('Failed query')) {
    return 'a database error (see the server log)';
  }
  return message;
}

export async function recordConfigPolicyAutomationRunNotStarted(options: {
  automation: Pick<ConfigPolicyAutomationRow, 'id' | 'name' | 'itemKey'>;
  configPolicyId: string;
  triggeredBy: string;
  status: 'skipped' | 'failed';
  /** Stored only on a `skipped` row; a `failed` row's `skip_reason` stays NULL. */
  skipReason?: AutomationRunSkipReason;
  reason: string;
  targetDeviceIds?: readonly string[];
  occurrenceKey?: string;
  details?: Record<string, unknown>;
  /** See `admitConfigPolicyAutomationRun`. */
  devicesNotAdmitted?: number | null;
  /** See `admitConfigPolicyAutomationRun`. */
  trigger?: ConfigPolicyRunTrigger | null;
}): Promise<AutomationRunRow | null> {
  const devicesTargeted = options.targetDeviceIds?.length ?? 0;
  const failed = options.status === 'failed';
  return withAutomationRuntimeDb(async () => {
    const insert = db
      .insert(automationRuns)
      .values({
        automationId: null,
        configPolicyId: options.configPolicyId,
        configItemName: options.automation.name,
        configItemKey: options.automation.itemKey,
        triggeredBy: options.triggeredBy,
        status: options.status,
        skipReason: failed ? null : options.skipReason ?? null,
        devicesTargeted,
        devicesSucceeded: 0,
        devicesFailed: failed ? devicesTargeted : 0,
        devicesNotAdmitted: options.devicesNotAdmitted ?? null,
        triggerKind: options.trigger?.kind ?? null,
        triggerKey: options.trigger?.key ?? null,
        occurrenceKey: options.occurrenceKey
          ? `${options.occurrenceKey}${CONFIG_POLICY_NOT_RUN_SUFFIX}`
          : null,
        completedAt: new Date(),
        logs: [
          logEntry(options.reason, failed ? 'error' : 'warning', {
            details: {
              triggeredBy: options.triggeredBy,
              configPolicyAutomationId: options.automation.id,
              configItemName: options.automation.name,
              ...options.details,
            },
          }),
        ],
      });
    const [run] = options.occurrenceKey
      ? await insert.onConflictDoNothing({
        target: [automationRuns.configPolicyId, automationRuns.occurrenceKey],
        // Must match automation_runs_config_policy_occurrence_uq's predicate.
        where: sql.raw('automation_id IS NULL AND occurrence_key IS NOT NULL'),
      }).returning()
      : await insert.returning();
    return run ?? null;
  });
}

/**
 * Admits a config-policy run; when admission throws, records the occurrence as
 * a failed run with the error before rethrowing (#13622). Recording is best
 * effort: if it fails too (the database is the likely cause of both), the
 * ORIGINAL error is what propagates.
 */
async function admitConfigPolicyRunOrRecordFailure(
  options: {
    automation: ConfigPolicyAutomationRow;
    configPolicyId: string;
    targetDeviceIds: string[];
    triggeredBy: string;
    occurrenceKey?: string;
    trigger?: ConfigPolicyRunTrigger | null;
  },
  actions: readonly AutomationAction[] | null,
): Promise<Awaited<ReturnType<typeof admitConfigPolicyAutomationRun>>> {
  try {
    return await withAutomationRuntimeDb(() => admitConfigPolicyAutomationRun(options, actions, true));
  } catch (error) {
    // A tenant that is not active gets no run record: the occurrence is
    // skipped, not failed (the callers catch this error).
    if (error instanceof AutomationTenantInactiveError) throw error;
    try {
      await recordConfigPolicyAutomationRunNotStarted({
        automation: options.automation,
        configPolicyId: options.configPolicyId,
        triggeredBy: options.triggeredBy,
        status: 'failed',
        reason: `Config policy automation run could not start: ${configPolicyAdmissionFailureReason(error)}`,
        targetDeviceIds: options.targetDeviceIds,
        ...(options.occurrenceKey ? { occurrenceKey: options.occurrenceKey } : {}),
        trigger: options.trigger ?? null,
      });
    } catch (recordError) {
      console.error(
        `[AutomationRuntime] Could not record the failed admission of config policy automation ${options.automation.id} (policy ${options.configPolicyId}):`,
        recordError,
      );
      captureException(recordError);
    }
    throw error;
  }
}

/**
 * Creates an automationRuns record for a config policy automation execution.
 * Uses `automationId: null` and fills `configPolicyId` + `configItemName`.
 *
 * `configPolicyId` is resolved to the owning `configurationPolicies.id` (NOT
 * the feature-link id on `automation.featureLinkId`) so the run is readable by
 * org-scoped consumers — see `resolveConfigPolicyId` / issue #1855.
 */
export async function createConfigPolicyAutomationRun(options: {
  automation: ConfigPolicyAutomationRow;
  /** The ASSIGNED policy this run executes under (#5080). */
  configPolicyId: string;
  targetDeviceIds: string[];
  triggeredBy: string;
  details?: Record<string, unknown>;
}): Promise<AutomationRunRow> {
  const actions = normalizeAutomationActions(options.automation.actions);
  const admission = await admitConfigPolicyAutomationRun(options, actions, false);
  return admission.run;
}

/**
 * The trigger stage's half of a config-policy run: write the run row with the
 * devices it was triggered for, the trigger label and its occurrence, and
 * commit it, before the execute job is enqueued. The execute job names only
 * this row (`runId`); `executeConfigPolicyAutomationRun` re-admits the same
 * occurrence, finds this row and dispatches only to its recorded devices.
 * A replayed trigger for the same occurrence returns the existing row.
 * Commits in its own system transaction even beneath an ambient one.
 */
export async function recordConfigPolicyAutomationRun(options: {
  automation: ConfigPolicyAutomationRow;
  /** The ASSIGNED policy this run executes under (#5080). */
  configPolicyId: string;
  targetDeviceIds: string[];
  triggeredBy: string;
  occurrenceKey: string;
  /** See `admitConfigPolicyAutomationRun`. */
  devicesNotAdmitted?: number | null;
  /** See `admitConfigPolicyAutomationRun`. */
  trigger?: ConfigPolicyRunTrigger | null;
  /** Extra details on the run's first log line. */
  details?: Record<string, unknown>;
  /**
   * The id the run row takes when this call creates it (#13838: the quiet
   * period claims devices under it before the row exists). A replay that
   * finds the occurrence's row returns that row whatever its id.
   */
  runId?: string;
}): Promise<{ runId: string; reused: boolean }> {
  const admission = await withAutomationRuntimeDb(() => admitConfigPolicyAutomationRun(options, null, true));
  return { runId: admission.run.id, reused: admission.reused };
}

/**
 * Executes a config policy automation against a list of target devices.
 * Reuses the existing action execution infrastructure (executeAction) under the hood.
 * When the admitted run records its devices (written by the trigger stage),
 * only devices on that record are dispatched: the caller's list can narrow
 * it, never widen it.
 */
export async function executeConfigPolicyAutomationRun(
  automation: ConfigPolicyAutomationRow,
  /** The ASSIGNED policy this run executes under (#5080). */
  configPolicyId: string,
  targetDeviceIds: string[],
  triggeredBy: string,
  options: {
    /**
     * #3189 — the trigger occurrence (`<cpAutomationId>:schedule:<slot>`,
     * `<cpAutomationId>:event:<deviceId>:<eventId>`). A replayed
     * `execute-config-policy-run` job for the same occurrence resumes (or, if
     * finished, returns) the run the first attempt admitted instead of
     * admitting a second one.
     */
    occurrenceKey?: string;
    /** #13838 — the trigger the recorded run names, for a failed-admission record. */
    trigger?: ConfigPolicyRunTrigger | null;
  } = {},
): Promise<{
  runId: string;
  status: AutomationRunOutcomeStatus;
  devicesSucceeded: number;
  devicesFailed: number;
}> {
  const occurrenceKey = options.occurrenceKey;
  let actions: AutomationAction[];
  try {
    actions = normalizeAutomationActions(automation.actions);
  } catch (error) {
    // Legacy/corrupt rows still produce an observable failed run, matching the
    // pre-authorization runtime contract. No action can be dispatched because
    // parsing failed, so this branch deliberately skips reference resolution.
    const admission = await admitConfigPolicyRunOrRecordFailure(
      { automation, configPolicyId, targetDeviceIds, triggeredBy, occurrenceKey, trigger: options.trigger ?? null },
      null,
    );
    // A replay of an occurrence that already finished reports that outcome;
    // it must not relabel it.
    const finished = terminalRunOutcome(admission.run);
    if (finished) return { runId: admission.run.id, ...finished };
    const errorMsg = error instanceof Error ? error.message : 'Unknown error';
    await withAutomationRuntimeDb(() => db
      .update(automationRuns)
      .set({
        status: 'failed',
        completedAt: new Date(),
        logs: [
          ...getExistingLogs(admission.run.logs),
          logEntry(`Failed to parse automation actions: ${errorMsg}`, 'error'),
        ],
      })
      .where(and(eq(automationRuns.id, admission.run.id), eq(automationRuns.status, 'running'))));

    return {
      runId: admission.run.id,
      status: 'failed',
      devicesSucceeded: 0,
      devicesFailed: targetDeviceIds.length,
    };
  }
  const admission = await admitConfigPolicyRunOrRecordFailure(
    { automation, configPolicyId, targetDeviceIds, triggeredBy, occurrenceKey, trigger: options.trigger ?? null },
    actions,
  );
  if (!admission.resolvedReferences) {
    throw new Error('Config policy automation admission did not resolve references');
  }
  // #13622 — the policy's owner: an organization, or (partner-owned policy,
  // org_id NULL) a partner whose organizations the run may reach.
  const owner: AutomationOwnerAxes = {
    orgId: admission.context.orgId,
    partnerId: admission.context.partnerId,
  };
  const run = admission.run;
  // #3189 — same short-circuit as the standalone runner.
  const finished = terminalRunOutcome(run);
  if (finished) return { runId: run.id, ...finished };
  if (run.targetDeviceIds) {
    const recorded = new Set(run.targetDeviceIds);
    targetDeviceIds = targetDeviceIds.filter((id) => recorded.has(id));
  }
  const resumedDeviceIds = admission.reused
    ? new Set(await withAutomationRuntimeDb(() => ledgerDeviceIdsForRun(run.id)))
    : new Set<string>();
  // A replayed occurrence refused for its tenant acts only on the devices its
  // run recorded (a row in either result table), never on the job's
  // frozen-at-enqueue list. With none, the run ends failed with the reason.
  const runTargetIds = admission.tenantRefused
    ? await withAutomationRuntimeDb(() => recordedDeviceIdsForRun(run.id))
    : targetDeviceIds;
  if (admission.tenantRefused && runTargetIds.length === 0) {
    await withAutomationRuntimeDb(() => closeRunRefusedForTenant(run));
    return { runId: run.id, status: 'failed', devicesSucceeded: 0, devicesFailed: 0 };
  }

  const onFailure = automation.onFailure ?? 'stop';

  // Load target devices.
  //
  // Sibling path. `targetDeviceIds` was frozen at ENQUEUE time by
  // automationWorker's `enqueueConfigPolicyRun`, and `admitConfigPolicyAutomationRun`
  // above validates the POLICY owner, not the devices. So this read is the only
  // place the device side of the boundary can be enforced, and without
  // the owner-org predicate a device moved to another tenant between enqueue
  // and dispatch is still actioned by the source org's policy automation.
  //
  // Intersecting against the live org here is the same shape
  // services/softwareDeployment.ts uses for its own queued-target re-check.
  // Config-policy runs keep their separate assignment/effective-winner
  // authority and deliberately do NOT take the standalone per-action
  // `reauthorizeStandaloneTargets` path; this is the admission-time clamp that
  // path's absence would otherwise leave open.
  //
  // #13622 — the owner org set comes from `automationOwnerOrgIds`, the same
  // fan-out a partner-wide standalone automation uses: the policy's own org,
  // or for a partner-owned policy every organization of THAT partner (never a
  // quick-support or holding org). Read at run time, so an organization moved
  // to another partner after the dispatch was queued is not reached (#2286).
  const ownerOrgIds = runTargetIds.length > 0
    ? await withAutomationRuntimeDb(() => automationOwnerOrgIds(owner))
    : [];
  const loadedRows = runTargetIds.length > 0 && ownerOrgIds.length > 0
    ? await withAutomationRuntimeDb(() => db
      .select({
        id: devices.id,
        orgId: devices.orgId,
        hostname: devices.hostname,
        displayName: devices.displayName,
        osType: devices.osType,
        status: devices.status,
        agentId: devices.agentId,
        // #3409 PR3 P3 — mirrors the standalone runner's projection above;
        // both feed the same ActionExecutionContext.device.
        siteId: devices.siteId,
        customFields: devices.customFields,
        reinstalledSinceRun: reinstalledSinceRunSql(run.id),
      })
      .from(devices)
      .where(and(inArray(devices.id, runTargetIds), inArray(devices.orgId, ownerOrgIds))))
    : [];
  const targetLeftOwnerMessage = owner.orgId
    ? CONFIG_POLICY_TARGET_ORG_CHANGED
    : CONFIG_POLICY_TARGET_PARTNER_CHANGED;
  // A target reinstalled after a recorded run was created gets nothing from it
  // (AUTOMATION_TARGET_REINSTALLED); recorded as failed below.
  const reinstalledDevices = loadedRows
    .filter((row) => row.reinstalledSinceRun)
    .map(({ reinstalledSinceRun: _reinstalled, ...device }) => device);
  const loadedDeviceRows = loadedRows
    .filter((row) => !row.reinstalledSinceRun)
    .map(({ reinstalledSinceRun: _reinstalled, ...device }) => device);
  // Targets that still exist but have left the policy's org (or, for a
  // partner-owned policy, its partner's organizations). Recorded as failed
  // rather than dropped, for the reason in recordPreRunDeniedDeviceResults.
  const admittedIds = new Set(loadedRows.map((device) => device.id));
  const deniedDeviceIds = runTargetIds.filter((id) => !admittedIds.has(id));
  // The same tenant check as the standalone runner, on the loaded devices
  // that were not reinstalled since the run was created.
  const tenantSplit = await splitTenantRefusedDevices(loadedDeviceRows);
  const deviceRows = tenantSplit.admitted;
  const tenantRefusedDevices = tenantSplit.refused;
  const deniedDevices = deniedDeviceIds.length > 0
    ? await withAutomationRuntimeDb(() => db
      .select({
        id: devices.id,
        orgId: devices.orgId,
        hostname: devices.hostname,
        displayName: devices.displayName,
        osType: devices.osType,
        status: devices.status,
      })
      .from(devices)
      .where(inArray(devices.id, deniedDeviceIds)))
    : [];
  // #3525 W05 fence — see the standalone runner. The cancel ROUTE does not
  // act on config-policy runs (they have no automation row to authorize a
  // stop against), but the fence is unconditional so a run cancelled through
  // any future door still stops here.
  try {
    await assertRunNotCancelledInRuntime(run.id);
  } catch (err) {
    if (!isRunCancelledError(err)) throw err;
    return { runId: run.id, status: 'cancelled', devicesSucceeded: 0, devicesFailed: 0 };
  }

  const remediationTrigger = automationRemediationTrigger({ configPolicyId });
  try {
    await withAutomationRuntimeDb(() => seedAutomationDeviceResults(run.id, deviceRows));
    for (const device of deviceRows) {
      await seedDeviceAutomationActions(run.id, device, actions, remediationTrigger);
    }
  } catch (err) {
    if (err instanceof RunFinishedError) return { runId: run.id, ...await outcomeOfFinishedRun(run.id) };
    // #8104 — cancelled after the fence check above; this runner has no outer
    // RunCancelledError handler, so return exactly what the fence would.
    if (!isRunCancelledError(err)) throw err;
    return { runId: run.id, status: 'cancelled', devicesSucceeded: 0, devicesFailed: 0 };
  }
  await withAutomationRuntimeDb(() => recordPreRunDeniedDeviceResults(
    run.id,
    deniedDevices,
    targetLeftOwnerMessage,
  ));
  await settleDeniedResumedDevices(
    run.id,
    deniedDeviceIds,
    resumedDeviceIds,
    actions.length,
    targetLeftOwnerMessage,
  );
  await recordTenantRefusedDevices(run.id, tenantRefusedDevices, resumedDeviceIds, actions.length);
  await withAutomationRuntimeDb(() => recordPreRunDeniedDeviceResults(
    run.id,
    reinstalledDevices,
    AUTOMATION_TARGET_REINSTALLED,
  ));
  await settleDeniedResumedDevices(
    run.id,
    reinstalledDevices.map((device) => device.id),
    resumedDeviceIds,
    actions.length,
    AUTOMATION_TARGET_REINSTALLED,
  );

  const notificationChannelIds = new Set<string>();
  for (const action of actions) {
    if (action.type === 'send_notification') {
      notificationChannelIds.add(action.notificationChannelId);
    }
  }

  const scriptsById = admission.resolvedReferences.scriptsById;
  const channelsById = admission.resolvedReferences.notificationChannelsById;

  const syntheticAutomation = {
    id: automation.id,
    // NULL for a partner-owned policy, exactly as on a partner-wide standalone
    // automation: every action sink takes the DEVICE's org (#2133).
    orgId: owner.orgId,
    partnerId: owner.partnerId,
    name: automation.name,
    createdBy: null,
    // Config-policy automations are never agent-managed (#3824): managed rows
    // live in `automations` and are resolved through managed_by_agent_id.
    managedByAgentId: null,
  };

  const existingLogs = getExistingLogs(run.logs);
  const logs: AutomationLogEntry[] = [...existingLogs];
  // ONE preload for the whole run (#3409 PR3 P2) — see the standalone runner.
  const variableScope = await loadAutomationRunVariableScope(
    actions,
    scriptsById,
    deviceRows.map((device) => device.orgId),
  );

  const notifyTargets: NotificationTargets | undefined = notificationChannelIds.size > 0
    ? { channelIds: [...notificationChannelIds] }
    : undefined;
  const actionOutcome = await executeAutomationActionsInOrder({
    actions,
    devices: deviceRows,
    automation: syntheticAutomation as AutomationRow,
    createdBy: null,
    runId: run.id,
    scriptsById,
    channelsById,
    variableScope,
    trigger: undefined,
    remediationTrigger,
    onFailure,
    notificationTargets: notifyTargets,
    resolvedReferences: admission.resolvedReferences,
  });
  logs.push(...actionOutcome.logs);
  const { devicesSucceeded, hasNonterminalActions } = actionOutcome;
  const devicesFailed = actionOutcome.devicesFailed + deniedDeviceIds.length + reinstalledDevices.length
    + tenantRefusedDevices.length;
  if (deniedDeviceIds.length > 0) {
    logs.push(logEntry(targetLeftOwnerMessage, 'error', {
      details: { deviceIds: [...deniedDeviceIds], phase: 'pre_run' },
    }));
  }
  logs.push(...tenantRefusalLogs(tenantRefusedDevices));
  if (reinstalledDevices.length > 0) {
    logs.push(logEntry(AUTOMATION_TARGET_REINSTALLED, 'error', {
      details: { deviceIds: reinstalledDevices.map((device) => device.id), phase: 'pre_run' },
    }));
  }

  logs.push(logEntry('Config policy automation dispatch phase finished', devicesFailed > 0 ? 'warning' : 'info', {
    details: {
      devicesSucceeded,
      devicesFailed,
      devicesTargeted: runTargetIds.length,
    },
  }));

  await withAutomationRuntimeDb(() => db.update(automationRuns).set({ logs }).where(eq(automationRuns.id, run.id)));
  await withAutomationRuntimeDb(() => reconcileAutomationRun(run.id));
  if (deviceRows.length === 0 || actions.length === 0) {
    const deniedCount = deniedDeviceIds.length + reinstalledDevices.length + tenantRefusedDevices.length;
    await withAutomationRuntimeDb(() => db.update(automationRuns).set({
      status: deniedCount > 0 ? 'failed' : 'completed',
      devicesSucceeded: 0,
      devicesFailed: deniedCount,
      completedAt: new Date(),
    }).where(and(eq(automationRuns.id, run.id), eq(automationRuns.status, 'running'))));
  }
  const status: AutomationRunOutcomeStatus = actionOutcome.cancelled
    ? 'cancelled'
    : hasNonterminalActions
      ? 'running'
      : devicesFailed === 0
        ? 'completed'
        : devicesSucceeded === 0
          ? 'failed'
          : 'partial';

  return {
    runId: run.id,
    status,
    devicesSucceeded: hasNonterminalActions ? 0 : devicesSucceeded,
    devicesFailed: hasNonterminalActions ? 0 : devicesFailed,
  };
}

// Exported for unit tests of the #3824 event-target binding. Internal helper,
// not part of the runtime's public surface.
export const __testOnly = {
  automationRemediationTrigger,
  seedDeviceAutomationActions,
  buildActionExecutionContext,
  executeAction,
  executeAiTriageAction,
  // #3525 W05 — the two halves of the dispatch fence. Exported so the
  // compensating path (the ONLY thing standing between a mid-flight cancel and
  // a script that keeps running) is provable without driving a full mocked run.
  cancelDispatchIfRunCancelled,
  executeAutomationActionsInOrder,
  lockCurrentAutomationTargetDevices,
  AUTOMATION_TENANT_NOT_ACTIVE,
};
