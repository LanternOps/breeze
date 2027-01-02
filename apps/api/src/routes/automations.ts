import { createHash, randomUUID, timingSafeEqual } from 'crypto';
import { Hono, type Context, type Next } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { scriptParametersSchema } from '@breeze/shared';
import { and, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../db';
import {
  automations,
  automationActionResults,
  automationRuns,
  automationRunDeviceResults,
  devices,
  scriptExecutions,
  scripts,
} from '../db/schema';
import {
  authMiddleware,
  requireMfa,
  requirePermission,
  requireScope,
  withAuthDbAccessContext,
  type AuthContext,
} from '../middleware/auth';
import { classifyAutomation } from '../services/flows/conversion/classify';
import { AutomationTenantInactiveError } from '../services/tenantWorkEligibility';
import { writeAuditEvent, writeRouteAudit } from '../services/auditEvents';
import { getTrustedClientIp } from '../services/clientIp';
import { verifyBreezeHmacSignature, type BreezeHmacFailure } from '../services/webhookSignature';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';
import {
  assertAutomationScriptAuthority,
  assertAutomationSoftwareDeployAuthority,
  codeAuthorityFor,
  ConfigPolicyCodeAuthoringError,
} from '../services/configPolicyCodeAuthoring';
import { withoutWebhookDelivery } from '../services/automationRunResponse';
import {
  AUTOMATION_WEBHOOK_WINDOW_MS,
  runOfWebhookDelivery,
  type AutomationWebhookDelivery,
} from '../services/automationWebhookDelivery';
import { getRedis } from '../services/redis';
import { decryptForColumn, encryptSecret } from '../services/secretCrypto';
import {
  AutomationValidationError,
  assertAutomationHasActiveTargetOrganization,
  checkAutomationTargetsWithinSiteScope,
  createAutomationRunRecord,
  normalizeAutomationActions,
  normalizeAutomationTrigger,
  normalizeNotificationTargets,
  replaceAutomationResourceBindings,
  resolveAutomationReferencesForOwner,
  withWebhookDefaults,
  type AutomationTargetDiagnostics,
  type AutomationTrigger,
  type NotificationTargets,
} from '../services/automationRuntime';
import {
  validateAutomationTargetConditions,
  type AutomationTargetValidationResult,
} from '../services/automationTargetValidation';
import { checkedTargetConfig, InvalidTargetFilterError } from '../services/requestRule';
import { AutomationReferenceAuthorizationError } from '../services/automationReferenceAuthorization';
import { canAccessAutomation } from '../services/automationAccess';
import { deleteAutomation, JOB_FLOW_STILL_ON_MESSAGE } from '../services/automationDelete';
import { checkJobTargetFilter, type JobTargetFilterCheck } from '../services/targetFilterRefusal';
import { refusesScheduleTimeZone, scheduleTimeZoneErrorBody, triggerTimeZoneIsUnknown } from '../services/scheduleTimeZone';
import { enqueueAutomationRun } from '../jobs/automationWorker';
import {
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
} from '../services/partnerWideAccess';
import { cancelAutomationRun } from '../services/automationRunCancellation';
import { MAX_GRACE_SECONDS } from '../services/scriptCancellation';
import {
  AI_TRIAGE_SYSTEM_MANAGED_ERROR_CODE,
  MANAGED_AUTOMATION_ERROR_CODE,
  containsAiTriageAction,
  isManagedAutomation,
  managedAutomationOwnerIsLive,
} from '../services/aiAgents/managedAutomation';
import { UUID_REGEX } from '../utils/uuid';
import { captureException } from '../services/sentry';
import { resolveAutomationWebhookOwnerContext } from '../services/automationWebhookContext';
import { projectAutomationRunsToSites, scanProjectedAutomationRuns, type ProjectedAutomationRun } from '../services/automationReadProjection';
import { projectConfigPolicyRunsForReader, readableConfigPolicy, serializeRunLogs, toRunStatus } from '../services/configPolicyAutomationRuns';
import { managedByMonitorResponse } from '../services/monitors/managedRowGuard';
import { conversionSummariesFor, resetShadowIfChanged } from '../services/flows/conversion/ledger';
import { OccurrenceClaimedError, claimOccurrence, currentConversionForAutomation } from '../services/flows/conversion/claims';
import { legacyWebhookDeliveryIdHeader, webhookOccurrenceInstant, webhookOccurrenceKeys } from '../services/flows/conversion/webhookOccurrence';

export const automationRoutes = new Hono();
export const automationWebhookRoutes = new Hono();
const requireAutomationRead = requirePermission(PERMISSIONS.AUTOMATIONS_READ.resource, PERMISSIONS.AUTOMATIONS_READ.action);
const requireAutomationWrite = requirePermission(PERMISSIONS.AUTOMATIONS_WRITE.resource, PERMISSIONS.AUTOMATIONS_WRITE.action);
const AUTOMATION_WEBHOOK_SIGNATURE_WINDOW_MS = AUTOMATION_WEBHOOK_WINDOW_MS;
const automationWebhookReplayCache = new Map<string, number>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isAutomationReferenceDenial(error: unknown): boolean {
  return error instanceof AutomationReferenceAuthorizationError
    || (typeof error === 'object'
      && error !== null
      && 'code' in error
      && error.code === 'unknown_or_unauthorized_reference');
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isMaskedSecret(value: unknown): boolean {
  if (typeof value === 'string') return /^\*+$/.test(value.trim());
  return isPlainRecord(value) && (value.redacted === true || value.hasSecret === true || value.masked === '********');
}

function encryptAutomationTriggerSecret(trigger: unknown, existing?: unknown): unknown {
  if (!isPlainRecord(trigger) || trigger.type !== 'webhook') return trigger;
  const existingTrigger = isPlainRecord(existing) ? existing : {};
  const output: Record<string, unknown> = { ...trigger };
  const value = output.secret ?? output.webhookSecret;
  if (isMaskedSecret(value)) {
    output.secret = existingTrigger.secret ?? existingTrigger.webhookSecret;
  } else if (typeof value === 'string' && value.length > 0) {
    output.secret = encryptSecret(value);
  }
  delete output.webhookSecret;
  return output;
}

function decryptAutomationTriggerSecret(trigger: unknown): unknown {
  if (!isPlainRecord(trigger) || trigger.type !== 'webhook') return trigger;
  const output: Record<string, unknown> = { ...trigger };
  const value = output.secret ?? output.webhookSecret;
  if (typeof value === 'string') {
    // The secret lives inside automations.trigger (JSON column). AAD is
    // bound at the parent column so the registry walker and this helper
    // produce matching tags.
    output.secret = decryptForColumn('automations', 'trigger', value);
  }
  delete output.webhookSecret;
  return output;
}

function redactAutomationTrigger(trigger: unknown): unknown {
  if (!isPlainRecord(trigger) || trigger.type !== 'webhook') return trigger;
  return {
    ...trigger,
    secret: {
      redacted: true,
      hasSecret: Boolean(trigger.secret ?? trigger.webhookSecret),
      masked: '********',
    },
    webhookSecret: undefined,
  };
}

function envFlag(name: string, defaultValue = false): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return defaultValue;
  return /^(1|true|yes|on)$/i.test(raw);
}

function pruneAutomationWebhookReplayCache(now = Date.now()): void {
  for (const [key, expiresAt] of automationWebhookReplayCache) {
    if (expiresAt <= now) automationWebhookReplayCache.delete(key);
  }
}

function shouldAllowLocalWebhookReplayFallback(): boolean {
  return process.env.NODE_ENV !== 'production'
    || envFlag('AUTOMATION_WEBHOOK_ALLOW_LOCAL_REPLAY_FALLBACK');
}

function checkLocalAutomationWebhookReplay(replayKey: string, now: number): boolean {
  pruneAutomationWebhookReplayCache(now);
  if (automationWebhookReplayCache.has(replayKey)) {
    return false;
  }
  automationWebhookReplayCache.set(replayKey, now + AUTOMATION_WEBHOOK_SIGNATURE_WINDOW_MS);
  return true;
}

/**
 * What a replay key holds. This version stores each delivery on its run, so
 * for a key it wrote the run row decides whether a delivery is a repeat. The
 * previous version stored nothing but the key ('1'): there the key decides.
 */
const REPLAY_KEY_RECORDED_ON_RUN = 'run';

/** `seen`: this key was already taken inside the window. */
async function reserveAutomationWebhookReplayNonce(replayKey: string, now: number): Promise<
  { ok: true; seen: boolean } | { ok: false; error: string; status: 409 | 503 }
> {
  const redis = getRedis();
  if (!redis) {
    if (shouldAllowLocalWebhookReplayFallback()) {
      return { ok: true, seen: !checkLocalAutomationWebhookReplay(replayKey, now) };
    }
    return { ok: false, error: 'Webhook replay protection is temporarily unavailable', status: 503 };
  }

  try {
    const key = `automation-webhook-replay:${replayKey}`;
    const result = await redis.set(key, REPLAY_KEY_RECORDED_ON_RUN, 'PX', AUTOMATION_WEBHOOK_SIGNATURE_WINDOW_MS, 'NX');
    if (result === 'OK') return { ok: true, seen: false };
    if (await redis.get(key) === '1') return { ok: false, error: 'Duplicate webhook delivery', status: 409 };
    return { ok: true, seen: true };
  } catch (error) {
    console.error('[automation-webhook] Redis replay nonce write failed:', error);
    if (shouldAllowLocalWebhookReplayFallback()) {
      return { ok: true, seen: !checkLocalAutomationWebhookReplay(replayKey, now) };
    }
    return { ok: false, error: 'Webhook replay protection is temporarily unavailable', status: 503 };
  }
}


async function verifyAutomationWebhookSignature(input: {
  automationId: string;
  secret: string;
  payload: string;
  signatureHeader?: string | null;
  timestampHeader?: string | null;
  eventIdHeader?: string | null;
}): Promise<
  | { ok: true; delivery: AutomationWebhookDelivery; seen: boolean }
  | { ok: false; unverified: BreezeHmacFailure }
  | { ok: false; unverified?: undefined; error: string; status: 409 | 503 }
> {
  // The shared Breeze HMAC scheme (services/webhookSignature.ts, also used by
  // flow webhooks — Tool Catalog W05 #5220). A failure here is reported as its
  // reason only: the route answers every unverified delivery the same way.
  const now = Date.now();
  const verified = verifyBreezeHmacSignature({
    secret: input.secret,
    timestamp: input.timestampHeader,
    signature: input.signatureHeader,
    payload: input.payload,
    now,
    windowMs: AUTOMATION_WEBHOOK_SIGNATURE_WINDOW_MS,
  });
  if (!verified.ok) return { ok: false, unverified: verified.reason };

  // The replay key is always derived from the verified signature, never from a
  // caller-supplied header alone — an unsigned event-id is not trustworthy as
  // the sole dedup key, since a byte-identical resend can carry a fresh one.
  const signatureNonceHash = verified.signatureDigest;
  const signatureReplayKey = `${input.automationId}:${signatureNonceHash}`;
  const signatureReservation = await reserveAutomationWebhookReplayNonce(signatureReplayKey, now);
  if (!signatureReservation.ok) return signatureReservation;
  let seen = signatureReservation.seen;

  const trimmedEventId = input.eventIdHeader?.trim();
  let eventDigest: string | null = null;
  if (trimmedEventId) {
    eventDigest = createHash('sha256').update(trimmedEventId).digest('hex');
    const eventIdReservation = await reserveAutomationWebhookReplayNonce(`${input.automationId}:${eventDigest}`, now);
    if (!eventIdReservation.ok) return eventIdReservation;
    seen ||= eventIdReservation.seen;
  }

  return { ok: true, delivery: { signatureDigest: verified.signatureDigest, eventDigest }, seen };
}

function getPagination(query: { page?: string; limit?: string }) {
  const page = Math.max(1, Number.parseInt(query.page ?? '1', 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit ?? '50', 10) || 50));
  return { page, limit, offset: (page - 1) * limit };
}

function ensureOrgAccess(orgId: string, auth: AuthContext) {
  return auth.canAccessOrg(orgId);
}

function requireUuidParam(name: string, notFoundMessage: string) {
  return async (c: Context, next: Next) => {
    const value = c.req.param(name);
    if (!value || !UUID_REGEX.test(value)) {
      return c.json({ error: notFoundMessage }, 404);
    }
    await next();
  };
}

const requireValidAutomationId = requireUuidParam('id', 'Automation not found');
const requireValidRunId = requireUuidParam('runId', 'Automation run not found');

/**
 * Site-scope gate for automations. Site is an app-layer authz axis RLS does not
 * defend, and the automation runtime resolves targets org-wide (running actions
 * as `system`). Sibling device-acting routes re-check `canAccessSite` per device;
 * automations must do the same — both when a site-restricted user creates/updates
 * an automation (the only gate for unattended schedule/event triggers) and when
 * one is manually triggered (the resolved set may have drifted).
 *
 * Returns `{ denied: <403 JSON response> }` if the caller is site-restricted
 * and the automation's target set escapes their allowlist, otherwise
 * `{ denied: null, targetDeviceIds }` (proceed) — `targetDeviceIds` is the
 * exact target set this check resolved the automation against. A caller that
 * dispatches a run right after this check (manual trigger) should pass that
 * same list through as `boundDeviceIds` rather than letting the dispatch
 * re-resolve independently: group/filter membership (and execution-target
 * field-provenance exclusions) can change between two separate resolutions
 * of the same automation, so two calls are not guaranteed to agree (TOCTOU).
 * Unrestricted callers always pass, with an empty `targetDeviceIds` (the
 * dispatch path resolves its own target set in that case, same as before).
 */
function automationTargetInvalid(
  c: Context,
  result: Extract<AutomationTargetValidationResult, { ok: false }>,
): Response {
  return c.json({
    error: result.error,
    code: result.code,
    ...(result.groupIds ? { groupIds: result.groupIds } : {}),
    ...(result.deviceIds ? { deviceIds: result.deviceIds } : {}),
  }, 400);
}

/** A filter target no run would use (`services/targetFilterRefusal.ts`): 400 with the filter fields at fault. */
function automationTargetFilterRefused(c: Context, check: Extract<JobTargetFilterCheck, { ok: false }>): Response {
  return c.json({ error: check.error, code: check.code, fields: check.fields }, 400);
}

/**
 * A filter target the request-rule check refuses (#14387), in the automation
 * refusal shape: `FILTER_TOO_LARGE` over the filter limits, else
 * `INVALID_TARGET`, with every reason in `details`.
 */
function automationTargetFilterInvalid(c: Context, err: InvalidTargetFilterError): Response {
  return c.json({
    error: `Invalid automation target: filter: ${err.details[0] ?? 'invalid filter conditions'}`,
    code: err.code ?? 'INVALID_TARGET',
    details: err.details,
  }, 400);
}

async function enforceAutomationSiteScope(
  c: Context,
  automation: Parameters<typeof checkAutomationTargetsWithinSiteScope>[0],
): Promise<{
  denied: Response | null;
  targetDeviceIds: string[] | null;
  targetDiagnostics?: AutomationTargetDiagnostics;
}> {
  const perms = c.get('permissions') as UserPermissions | undefined;
  const result = await checkAutomationTargetsWithinSiteScope(automation, perms);
  if (!result.ok) {
    if (result.unbounded) {
      return {
        denied: c.json(
          { error: 'Site-restricted users cannot create or run automations that target all devices in the organization' },
          403,
        ),
        targetDeviceIds: null,
      };
    }
    return { denied: c.json({ error: 'Access to one or more target sites denied' }, 403), targetDeviceIds: null };
  }
  // `restricted` distinguishes "unrestricted caller, no resolution attempted"
  // (targetDeviceIds should stay `null` so a dispatch caller falls back to
  // its own resolution, exactly as before the field-provenance/TOCTOU fix) from "site-restricted
  // caller whose resolved target legitimately came back empty" (`[]`, which
  // must be bound as-is, not treated as "resolve your own").
  return {
    denied: null,
    targetDeviceIds: result.restricted ? result.targetDeviceIds : null,
    // #8598 — travels with the bound set so a broken group target still fails
    // the run visibly instead of running as an empty bound set.
    ...(result.restricted && result.targetDiagnostics ? { targetDiagnostics: result.targetDiagnostics } : {}),
  };
}


/**
 * Tool Catalog W06 (#5221, Decision 9): a switched Job is frozen. Its flow is
 * the one engine for it now; PUT/PATCH/DELETE/trigger/run answer
 * `409 automation_converted { flowId }`. DELETE is refused too: an in-flight
 * legacy run re-reads its source row on resume. Only a switch sets
 * `converted_to_flow_id` and a revert clears it, so a shadow or reverted row
 * is never frozen (editing a shadow row resets the shadow instead).
 */
function convertedAutomationResponse(
  c: Context,
  automation: { convertedToFlowId: string | null },
): Response | null {
  if (!automation.convertedToFlowId) return null;
  return c.json({ error: 'automation_converted', flowId: automation.convertedToFlowId }, 409);
}

/** Rolls back a write the route refuses once it holds the row lock; carries the refusal. */
class AutomationSaveRefused extends Error {
  constructor(readonly response: Response) {
    super('automation save refused');
  }
}

/** A write matched no row: the Job was switched (409, frozen) or deleted (404) since it was read. */
async function convertedSinceReadResponse(c: Context, automationId: string, auth: AuthContext): Promise<Response> {
  const current = await getAutomationWithOrgCheck(automationId, auth);
  return (current && convertedAutomationResponse(c, current)) || c.json({ error: 'Automation not found' }, 404);
}

async function getAutomationWithOrgCheck(automationId: string, auth: AuthContext) {
  const [automation] = await db
    .select()
    .from(automations)
    .where(eq(automations.id, automationId))
    .limit(1);

  if (!automation) {
    return null;
  }

  if (!canAccessAutomation(auth, automation)) {
    return null;
  }

  return automation;
}

function normalizeIncomingTrigger(input: {
  trigger?: unknown;
  triggerType?: 'schedule' | 'event' | 'webhook' | 'manual';
  triggerConfig?: unknown;
}): unknown {
  if (input.trigger !== undefined) {
    return input.trigger;
  }

  if (!input.triggerType) {
    return undefined;
  }

  const triggerConfig = isPlainRecord(input.triggerConfig) ? input.triggerConfig : {};

  if (input.triggerType === 'manual') {
    return { type: 'manual' };
  }

  if (input.triggerType === 'schedule') {
    return {
      type: 'schedule',
      cronExpression: asString(triggerConfig.cronExpression) ?? asString(triggerConfig.cron) ?? '0 9 * * *',
      timezone: asString(triggerConfig.timezone) ?? 'UTC',
    };
  }

  if (input.triggerType === 'event') {
    return {
      type: 'event',
      eventType: asString(triggerConfig.eventType) ?? 'device.offline',
      filter: isPlainRecord(triggerConfig.filter) ? triggerConfig.filter : undefined,
    };
  }

  return {
    type: 'webhook',
    secret: asString(triggerConfig.secret) ?? asString(triggerConfig.webhookSecret),
    webhookUrl: asString(triggerConfig.webhookUrl),
  };
}

/** The fields of a normalized schedule trigger that decide when it runs. */
const TRIGGER_SCHEDULE_KEYS = ['type', 'cronExpression', 'timezone'] as const;

/**
 * The refusal for a schedule trigger with an unknown time zone, on the field
 * the caller sent it in. `stored` is the trigger the automation has now;
 * `turnsOn`: the save switches the automation on.
 */
function triggerTimeZoneRefusal(input: { trigger?: unknown }, next: AutomationTrigger, stored?: unknown, turnsOn = false) {
  if (next.type !== 'schedule') return null;
  let current: AutomationTrigger | undefined;
  try {
    if (stored !== undefined) current = normalizeAutomationTrigger(stored);
  } catch {
    // The stored trigger is malformed: nothing to compare with.
  }
  if (!refusesScheduleTimeZone(TRIGGER_SCHEDULE_KEYS, next, current, turnsOn)) return null;
  return scheduleTimeZoneErrorBody('Invalid automation trigger', [input.trigger !== undefined ? 'trigger' : 'triggerConfig', 'timezone']);
}

function normalizeIncomingNotificationTargets(input: {
  notificationTargets?: unknown;
  notifyOnFailureChannelId?: string;
}): unknown {
  if (input.notificationTargets !== undefined) {
    return input.notificationTargets;
  }

  if (input.notifyOnFailureChannelId) {
    return { channelIds: [input.notifyOnFailureChannelId] };
  }

  return undefined;
}

function shapeAutomationForResponse(automation: typeof automations.$inferSelect) {
  const trigger = isPlainRecord(automation.trigger) ? automation.trigger : {};
  const triggerType = asString(trigger.type) ?? 'manual';

  const triggerConfig = {
    cronExpression: asString(trigger.cronExpression) ?? asString(trigger.cron),
    timezone: asString(trigger.timezone),
    eventType: asString(trigger.eventType),
    webhookUrl: asString(trigger.webhookUrl),
  };

  const notificationTargets = isPlainRecord(automation.notificationTargets)
    ? automation.notificationTargets
    : {};

  const channelIds = Array.isArray(notificationTargets.channelIds)
    ? notificationTargets.channelIds.filter((value): value is string => typeof value === 'string')
    : [];

  return {
    ...automation,
    trigger: redactAutomationTrigger(automation.trigger),
    triggerType,
    triggerConfig,
    notifyOnFailureChannelId: channelIds[0],
  };
}

function shapeRestrictedAutomationForResponse(automation: typeof automations.$inferSelect) {
  const { runCount: _runCount, lastRunAt: _lastRunAt, ...safe } = shapeAutomationForResponse(automation);
  return safe;
}


// This response is re-fetched by the run-history panel on every progress tick
// (4s while a run is live), and `script_executions.stdout` accepts up to 5MB per
// execution. Truncate in SQL so a chatty fleet run can't turn one poll into a
// multi-hundred-megabyte payload; the full text stays available through the
// device's script-execution history (#3162).
const RUN_SCRIPT_STDOUT_PREVIEW_CHARS = 16_384;
const RUN_SCRIPT_STDERR_PREVIEW_CHARS = 8_192;

type RunScriptResult = {
  executionId: string;
  // Nullable since 2026-10-16-100200: a proposal-backed execution has no
  // library script.
  scriptId: string | null;
  scriptName?: string;
  status: string;
  exitCode?: number;
  stdout?: string;
  stdoutTruncated?: boolean;
  stderr?: string;
  stderrTruncated?: boolean;
  error?: string;
};

/** Cut a `left(col, N+1)` preview back to N, reporting whether it overflowed. */
function takePreview(
  value: string | null,
  limit: number,
): { text?: string; truncated?: boolean } {
  if (value == null) return {};
  if (value.length <= limit) return { text: value };
  return { text: value.slice(0, limit), truncated: true };
}

/**
 * Fetch the `script_executions` rows minted by a run's `run_script` actions,
 * grouped by device (#3162). These carry the script's REAL stdout/stderr/exit
 * code. `automation_run_device_results.output` is only a truncated
 * concatenation of every action's output/message, not a per-script record.
 * RLS on script_executions (org_id = device's org) scopes rows to the
 * caller's tenancy, same as fetchRunDeviceResults.
 *
 * `scriptName` is a LEFT JOIN and can legitimately be null: an org-scoped RLS
 * context cannot see a partner-wide script (`scripts.org_id IS NULL`), so the
 * UI falls back to a generic label rather than dropping the output row.
 */
async function fetchRunScriptExecutions(runId: string, auth: AuthContext, allowedSiteIds?: string[]) {
  const conditions: SQL[] = [eq(scriptExecutions.automationRunId, runId)];
  const orgCondition = auth.orgCondition?.(scriptExecutions.orgId);
  if (orgCondition) conditions.push(orgCondition);
  if (allowedSiteIds !== undefined) conditions.push(inArray(devices.siteId, allowedSiteIds));

  const rows = await db
    .select({
      executionId: scriptExecutions.id,
      deviceId: scriptExecutions.deviceId,
      scriptId: scriptExecutions.scriptId,
      scriptName: scripts.name,
      status: scriptExecutions.status,
      exitCode: scriptExecutions.exitCode,
      // +1 so the TS side can tell "exactly at the limit" from "overflowed".
      stdout: sql<string | null>`left(${scriptExecutions.stdout}, ${RUN_SCRIPT_STDOUT_PREVIEW_CHARS + 1})`,
      stderr: sql<string | null>`left(${scriptExecutions.stderr}, ${RUN_SCRIPT_STDERR_PREVIEW_CHARS + 1})`,
      errorMessage: scriptExecutions.errorMessage,
      createdAt: scriptExecutions.createdAt,
    })
    .from(scriptExecutions)
    .innerJoin(devices, eq(devices.id, scriptExecutions.deviceId))
    .leftJoin(scripts, eq(scripts.id, scriptExecutions.scriptId))
    .where(and(...conditions))
    .orderBy(scriptExecutions.createdAt);

  const byDevice = new Map<string, RunScriptResult[]>();

  for (const row of rows) {
    const stdout = takePreview(row.stdout, RUN_SCRIPT_STDOUT_PREVIEW_CHARS);
    const stderr = takePreview(row.stderr, RUN_SCRIPT_STDERR_PREVIEW_CHARS);
    const list = byDevice.get(row.deviceId) ?? [];
    list.push({
      executionId: row.executionId,
      scriptId: row.scriptId,
      scriptName: row.scriptName ?? undefined,
      status: row.status,
      exitCode: row.exitCode ?? undefined,
      stdout: stdout.text,
      stdoutTruncated: stdout.truncated,
      stderr: stderr.text,
      stderrTruncated: stderr.truncated,
      error: row.errorMessage ?? undefined,
    });
    byDevice.set(row.deviceId, list);
  }

  return byDevice;
}

const RUN_COMMAND_OUTPUT_PREVIEW_CHARS = 16_384;
const RUN_COMMAND_ERROR_PREVIEW_CHARS = 8_192;

type RunCommandResult = {
  actionIndex: number;
  status: string;
  output?: string;
  outputTruncated?: boolean;
  error?: string;
  errorTruncated?: boolean;
  message?: string;
};

/**
 * Fetch the per-device results of a run's `execute_command` actions (#3188).
 * An ad-hoc command has no `scripts` row, so it can never mint a
 * `script_executions` row; its stdout instead lands on its own
 * `automation_action_results` row, correlated by command id when the agent
 * reports (redacted at ingest). This surfaces it the same way
 * `fetchRunScriptExecutions` surfaces a `run_script` action's stdout. RLS on
 * automation_action_results (org_id = device's org) scopes rows to the
 * caller's tenancy; the explicit org condition and site filter mirror the
 * script-execution query.
 */
async function fetchRunCommandResults(runId: string, auth: AuthContext, allowedSiteIds?: string[]) {
  const conditions: SQL[] = [
    eq(automationActionResults.runId, runId),
    eq(automationActionResults.actionType, 'execute_command'),
  ];
  const orgCondition = auth.orgCondition?.(automationActionResults.orgId);
  if (orgCondition) conditions.push(orgCondition);
  if (allowedSiteIds !== undefined) conditions.push(inArray(devices.siteId, allowedSiteIds));

  const rows = await db
    .select({
      deviceId: automationActionResults.deviceId,
      actionIndex: automationActionResults.actionIndex,
      status: automationActionResults.status,
      // +1 so the TS side can tell "exactly at the limit" from "overflowed".
      output: sql<string | null>`left(${automationActionResults.output}, ${RUN_COMMAND_OUTPUT_PREVIEW_CHARS + 1})`,
      error: sql<string | null>`left(${automationActionResults.error}, ${RUN_COMMAND_ERROR_PREVIEW_CHARS + 1})`,
      message: automationActionResults.message,
    })
    .from(automationActionResults)
    .innerJoin(devices, eq(devices.id, automationActionResults.deviceId))
    .where(and(...conditions))
    .orderBy(automationActionResults.actionIndex);

  const byDevice = new Map<string, RunCommandResult[]>();

  for (const row of rows) {
    const output = takePreview(row.output, RUN_COMMAND_OUTPUT_PREVIEW_CHARS);
    const error = takePreview(row.error, RUN_COMMAND_ERROR_PREVIEW_CHARS);
    const list = byDevice.get(row.deviceId) ?? [];
    list.push({
      actionIndex: row.actionIndex,
      status: row.status,
      ...(output.text !== undefined ? { output: output.text } : {}),
      ...(output.truncated ? { outputTruncated: true } : {}),
      ...(error.text !== undefined ? { error: error.text } : {}),
      ...(error.truncated ? { errorTruncated: true } : {}),
      ...(row.message ? { message: row.message } : {}),
    });
    byDevice.set(row.deviceId, list);
  }

  return byDevice;
}

/**
 * Fetch the consolidated per-device breakdown for one run (#2023), joined to
 * `devices` for a display name. Shaped to the web `DeviceRunResult` contract:
 * status + start/complete timestamps + duration (ms) + output/error, plus the
 * per-device script executions the run queued (#3162) and its execute_command
 * action results (#3188). RLS on
 * automation_run_device_results (org_id = device's org) already scopes rows to
 * the caller's tenancy, so no extra org filter is needed here.
 */
async function fetchRunDeviceResults(runId: string, auth: AuthContext, allowedSiteIds?: string[]) {
  const conditions: SQL[] = [eq(automationRunDeviceResults.runId, runId)];
  if (allowedSiteIds !== undefined) conditions.push(inArray(devices.siteId, allowedSiteIds));
  const [rows, scriptExecutionsByDevice, commandResultsByDevice] = await Promise.all([
    db
      .select({
        deviceId: automationRunDeviceResults.deviceId,
        status: automationRunDeviceResults.status,
        startedAt: automationRunDeviceResults.startedAt,
        completedAt: automationRunDeviceResults.completedAt,
        output: automationRunDeviceResults.output,
        error: automationRunDeviceResults.error,
        hostname: devices.hostname,
        displayName: devices.displayName,
      })
      .from(automationRunDeviceResults)
      .innerJoin(devices, eq(devices.id, automationRunDeviceResults.deviceId))
      .where(and(...conditions))
      .orderBy(desc(automationRunDeviceResults.startedAt)),
    fetchRunScriptExecutions(runId, auth, allowedSiteIds),
    fetchRunCommandResults(runId, auth, allowedSiteIds),
  ]);

  return rows.map((row) => {
    const duration = row.startedAt && row.completedAt
      ? new Date(row.completedAt).getTime() - new Date(row.startedAt).getTime()
      : undefined;
    const scriptResults = scriptExecutionsByDevice.get(row.deviceId);
    const commandResults = commandResultsByDevice.get(row.deviceId);
    return {
      deviceId: row.deviceId,
      deviceName: row.displayName ?? row.hostname ?? row.deviceId,
      status: row.status,
      startedAt: row.startedAt,
      completedAt: row.completedAt,
      duration,
      output: row.output ?? undefined,
      error: row.error ?? undefined,
      scriptResults: scriptResults && scriptResults.length > 0 ? scriptResults : undefined,
      commandResults: commandResults && commandResults.length > 0 ? commandResults : undefined,
    };
  });
}

const listAutomationsSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  orgId: z.string().guid().optional(),
  enabled: z.enum(['true', 'false']).optional(),
});

const triggerTypeSchema = z.enum(['schedule', 'event', 'webhook', 'manual']);

// Validate submitted script actions separately from the tolerant runtime reader,
// which must still accept legacy stored actions. Preserve the script_id alias.
const scriptActionSchema = z.object({
  type: z.literal('run_script'),
  scriptId: z.string().min(1).optional(),
  script_id: z.string().min(1).optional(),
  parameters: scriptParametersSchema.optional(),
  runAs: z.enum(['system', 'user', 'elevated']).nullish(),
  whenOffline: z.enum(['queue', 'skip']).optional(),
}).passthrough().refine((action) => action.scriptId !== undefined || action.script_id !== undefined, {
  message: 'run_script requires scriptId',
});

const automationActionsSchema = z.array(z.union([
  scriptActionSchema,
  z.object({ type: z.string().min(1).refine((type) => type !== 'run_script') }).passthrough(),
])).min(1);

function introducesElevatedAction(actions: z.infer<typeof automationActionsSchema>, stored: unknown = []): boolean {
  // Runtime normalization does not retain action IDs. Preserve elevation only
  // for the same script at the same position, using the runtime's alias precedence.
  const previous = Array.isArray(stored) ? stored : [];
  return actions.some((action, index) => {
    if (action.type !== 'run_script' || action.runAs !== 'elevated') return false;
    const existing = previous[index];
    return !isPlainRecord(existing)
      || existing.type !== 'run_script'
      || existing.runAs !== 'elevated'
      || (asString(existing.scriptId) ?? asString(existing.script_id))
        !== (asString(action.scriptId) ?? asString(action.script_id));
  });
}

function elevatedActionRefused(c: Context) {
  return c.json({
    code: 'elevated_automation_action_refused',
    error: 'A new run_script automation action may set runAs to "system" or "user" only. Elevation is a property of the saved script, not something an automation action may request. Existing elevated actions may be preserved at their stored positions.',
  }, 400);
}

// An automation's install runs under its creator: the software deployment it
// creates carries the creator as requester, re-checked for devices:execute
// when each install is claimed. Saving an automation whose kept actions
// include deploy_software therefore needs the saving user's own
// devices:execute and MFA, judged on what the save keeps: a rename, new
// targets or turning it on count, a save that removes the install action
// needs nothing, and so does a save that only turns it off. The rule is
// shared with the AI/MCP manage_automations tool
// (assertAutomationSoftwareDeployAuthority).
//
// Script and command actions run under the creator too, and an edit keeps the
// creator, so the same save is judged for them on the same terms: the saving
// user's own scripts:execute and access to every script named
// (assertAutomationScriptAuthority). Named scripts are read through
// `executor`, the save's transaction when the row is locked.
async function softwareDeployRefusal(
  c: Context,
  actions: unknown,
  turnsOffOnly = false,
  executor: Parameters<typeof assertAutomationScriptAuthority>[0] = db,
  storedActions?: unknown,
): Promise<Response | null> {
  const authority = () => codeAuthorityFor(c.get('auth'), c.get('permissions') as UserPermissions | undefined);
  try {
    await assertAutomationSoftwareDeployAuthority(authority, { actions, turnsOffOnly });
    await assertAutomationScriptAuthority(executor, authority, { actions, turnsOffOnly, storedActions });
    return null;
  } catch (error) {
    if (error instanceof ConfigPolicyCodeAuthoringError) return c.json(error.body, error.status);
    throw error;
  }
}

const createAutomationSchema = z.object({
  orgId: z.string().guid().optional(),
  // 'partner' creates a partner-wide ("all orgs") automation: orgId NULL,
  // partnerId = caller's partner (#2133). Create-only — ownership never
  // changes after creation (updateAutomationSchema has no ownerScope).
  ownerScope: z.enum(['organization', 'partner']).optional(),
  name: z.string().min(1).max(255),
  description: z.string().optional(),
  enabled: z.boolean().default(true),
  trigger: z.unknown().optional(),
  triggerType: triggerTypeSchema.optional(),
  triggerConfig: z.unknown().optional(),
  conditions: z.unknown().optional(),
  actions: automationActionsSchema.optional(),
  onFailure: z.enum(['stop', 'continue', 'notify']).default('stop'),
  notificationTargets: z.unknown().optional(),
  notifyOnFailureChannelId: z.string().guid().optional(),
});

const updateAutomationSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  description: z.string().optional(),
  enabled: z.boolean().optional(),
  trigger: z.unknown().optional(),
  triggerType: triggerTypeSchema.optional(),
  triggerConfig: z.unknown().optional(),
  conditions: z.unknown().optional(),
  actions: automationActionsSchema.optional(),
  onFailure: z.enum(['stop', 'continue', 'notify']).optional(),
  notificationTargets: z.unknown().optional(),
  notifyOnFailureChannelId: z.string().guid().optional(),
});

const listRunsSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  status: z.enum(['running', 'completed', 'failed', 'partial', 'skipped']).optional(),
});

automationRoutes.use('*', authMiddleware);

// ============================================
// Read-only routes
// ============================================

// Standalone (class S) Jobs not yet switched to a flow. SQL mirror of
// classifyAutomation() === 'S' && !convertedToFlowId in
// services/flows/conversion/classify.ts. The policy-workflow test is NULL-safe
// (IS NOT TRUE) so a trigger with no `filter` key still counts.
const standaloneNotMovedCondition = and(
  isNull(automations.retiredAt),
  isNull(automations.convertedToFlowId),
  isNull(automations.managedByMonitorId),
  isNull(automations.managedByAgentId),
  sql`(jsonb_typeof(${automations.trigger}->'filter') = 'object' AND jsonb_exists(${automations.trigger}->'filter', '_policyWorkflow')) IS NOT TRUE`,
);

/** The list's `jobCounts.notMoved` column; exported for the real-DB test (flowDraftRoutes.integration.test.ts). */
export const notMovedCountColumn = sql<number>`count(*) filter (where ${standaloneNotMovedCondition})`;

automationRoutes.get(
  '/',
  requireScope('organization', 'partner', 'system'),
  requireAutomationRead,
  zValidator('query', listAutomationsSchema),
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const query = c.req.valid('query');
    const { page, limit, offset } = getPagination(query);

    // Retired rows stay out of the list (W05c1), except a Job switched to a
    // flow (#5221): it is listed read-only with its conversion so the Jobs page
    // can link to the flow and offer Revert. `converted_to_flow_id` is set only
    // by a switch and cleared by a revert (its CHECK pins the retired reason).
    const conditions: SQL<unknown>[] = [or(isNull(automations.retiredAt), isNotNull(automations.convertedToFlowId))!];

    if (auth.scope === 'organization') {
      if (!auth.orgId) {
        return c.json({ error: 'Organization context required' }, 403);
      }
      conditions.push(eq(automations.orgId, auth.orgId));
    } else if (auth.scope === 'partner') {
      // Dual-axis (#2133): partner-scope callers also see their own
      // partner-wide automations (orgId NULL). Org tokens never get this
      // branch — they carry a partnerId but never pass partner access.
      const partnerWideCondition = auth.partnerId
        ? and(isNull(automations.orgId), eq(automations.partnerId, auth.partnerId))
        : undefined;
      if (query.orgId) {
        const hasAccess = ensureOrgAccess(query.orgId, auth);
        if (!hasAccess) {
          return c.json({ error: 'Access to this organization denied' }, 403);
        }
        conditions.push(
          partnerWideCondition
            ? (or(eq(automations.orgId, query.orgId), partnerWideCondition) as SQL)
            : eq(automations.orgId, query.orgId),
        );
      } else {
        const orgIds = auth.accessibleOrgIds ?? [];
        if (orgIds.length === 0 && !partnerWideCondition) {
          return c.json({
            data: [],
            pagination: { page, limit, total: 0 },
            jobCounts: { notMoved: 0 },
          });
        }
        const orgCondition = orgIds.length > 0 ? inArray(automations.orgId, orgIds) : undefined;
        const combined = orgCondition && partnerWideCondition
          ? (or(orgCondition, partnerWideCondition) as SQL)
          : orgCondition ?? partnerWideCondition;
        if (combined) conditions.push(combined);
      }
    } else if (auth.scope === 'system' && query.orgId) {
      conditions.push(eq(automations.orgId, query.orgId));
    }

    if (query.enabled !== undefined) {
      conditions.push(eq(automations.enabled, query.enabled === 'true'));
    }

    const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

    let rows: Array<typeof automations.$inferSelect>;
    let total: number;
    let notMoved = 0;
    if (permissions?.allowedSiteIds !== undefined) {
      const scanSize = 100;
      let databaseOffset = 0;
      total = 0;
      rows = [];
      while (true) {
        const candidates = await db
          .select()
          .from(automations)
          .where(whereCondition)
          .orderBy(desc(automations.updatedAt), desc(automations.id))
          .limit(scanSize)
          .offset(databaseOffset);
        if (candidates.length === 0) break;
        // Dynamic/JSON targets require the canonical resolver. Keep resolution
        // sequential and batch-bounded so a large definition catalog cannot
        // fan out an unbounded Promise.all against PostgreSQL.
        for (const automation of candidates) {
          const check = await checkAutomationTargetsWithinSiteScope(automation, permissions);
          if (!check.ok) continue;
          if (classifyAutomation(automation) === 'S' && !automation.convertedToFlowId) notMoved += 1;
          if (total >= offset && rows.length < limit) rows.push(automation);
          total += 1;
        }
        databaseOffset += candidates.length;
        if (candidates.length < scanSize) break;
      }
    } else {
      // W01b (#12435, Decision P6): the Jobs tab count rides the same count query.
      const countResult = await db
        .select({
          count: sql<number>`count(*)`,
          notMoved: notMovedCountColumn,
        })
        .from(automations)
        .where(whereCondition);
      total = Number(countResult[0]?.count ?? 0);
      notMoved = Number(countResult[0]?.notMoved ?? 0);

      rows = await db
        .select()
        .from(automations)
        .where(whereCondition)
        .orderBy(desc(automations.updatedAt), desc(automations.id))
        .limit(limit)
        .offset(offset);
    }

    // W06 (#5221, Decision 9): additive `conversion: { id, state, flowId } | null`.
    const conversions = await conversionSummariesFor(rows.map((automation) => automation.id));
    return c.json({
      data: rows.map((automation) => ({
        ...(permissions?.allowedSiteIds === undefined
          ? shapeAutomationForResponse(automation)
          : shapeRestrictedAutomationForResponse(automation)),
        conversion: conversions.get(automation.id) ?? null,
      })),
      pagination: { page, limit, total },
      jobCounts: { notMoved },
    });
  },
);

automationRoutes.get(
  '/runs/:runId',
  requireScope('organization', 'partner', 'system'),
  requireAutomationRead,
  requireValidRunId,
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const runId = c.req.param('runId')!;

    const [run] = await db
      .select()
      .from(automationRuns)
      .where(eq(automationRuns.id, runId))
      .limit(1);

    if (!run) {
      return c.json({ error: 'Automation run not found' }, 404);
    }

    // A configuration-policy run (automationId null) answers to a caller who
    // may read its policy (the policy's own read predicate, partner-owned
    // policies included; RLS on automation_runs decides which runs exist for
    // the caller). Counts are the recorded ones; devices and per-device log
    // lines pass through the caller's device access and site scope. 404, not
    // 403, so a run id is no existence oracle.
    if (!run.automationId) {
      if (!run.configPolicyId) {
        return c.json({ error: 'Automation run not found' }, 404);
      }
      const reader = { ...auth, allowedSiteIds: permissions?.allowedSiteIds };
      const policy = await readableConfigPolicy(run.configPolicyId, reader);
      if (!policy) {
        return c.json({ error: 'Automation run not found' }, 404);
      }
      const [view] = await projectConfigPolicyRunsForReader([run], reader);
      return c.json({
        ...view,
        deviceResults: await fetchRunDeviceResults(run.id, auth, permissions?.allowedSiteIds),
        automation: null,
      });
    }

    const automation = await getAutomationWithOrgCheck(run.automationId, auth);
    if (!automation) {
      return c.json({ error: 'Automation run not found' }, 404);
    }

    const [visibleRun] = await projectAutomationRunsToSites([run], permissions?.allowedSiteIds);
    if (!visibleRun) return c.json({ error: 'Automation run not found' }, 404);

    return c.json({
      ...visibleRun,
      status: toRunStatus(visibleRun.status),
      logs: serializeRunLogs(visibleRun.logs),
      deviceResults: await fetchRunDeviceResults(run.id, auth, permissions?.allowedSiteIds),
      automation: {
        id: automation.id,
        name: automation.name,
        orgId: automation.orgId,
      },
    });
  },
);

/**
 * POST /runs/:runId/cancel — stop a running automation (#3525 W05).
 *
 * Same guard quartet as every other mutating automation route. This route owns
 * ONLY authorization and the audit row; the fence, the fan-out and the
 * honest reporting live in services/automationRunCancellation so the route, a
 * future AI tool and any worker cannot drift.
 */
const cancelRunBodySchema = z.object({
  graceSeconds: z.number().int().min(0).max(MAX_GRACE_SECONDS).optional(),
}).optional();

automationRoutes.post(
  '/runs/:runId/cancel',
  requireScope('organization', 'partner', 'system'),
  requireAutomationWrite,
  requireMfa(),
  requireValidRunId,
  async (c) => {
    const auth = c.get('auth');
    const runId = c.req.param('runId')!;

    // An absent body is the normal case (the Stop button sends none), so this
    // is hand-parsed rather than zValidator'd, which would 400 on no body at
    // all. An out-of-range value is REJECTED rather than quietly replaced by
    // the default: the agent is only promised 0..30s and silently turning a
    // requested 999 into 5 would misreport what the endpoint is about to do.
    // Mirrors POST /scripts/executions/:id/cancel exactly.
    const rawText = await c.req.text().catch(() => '');
    let rawBody: unknown = {};
    if (rawText.trim() !== '') {
      try {
        rawBody = JSON.parse(rawText);
      } catch {
        return c.json({ error: 'Malformed JSON body' }, 400);
      }
    }
    const parsedBody = cancelRunBodySchema.safeParse(rawBody);
    if (!parsedBody.success) {
      return c.json({
        error: `graceSeconds must be an integer between 0 and ${MAX_GRACE_SECONDS}`,
      }, 400);
    }
    const graceSeconds = parsedBody.data?.graceSeconds;

    const [run] = await db
      .select()
      .from(automationRuns)
      .where(eq(automationRuns.id, runId))
      .limit(1);
    if (!run) {
      return c.json({ error: 'Automation run not found' }, 404);
    }

    // A configuration-policy run has no automation row to authorize a stop
    // against, so it is not stoppable here (404, as in the GET above).
    if (!run.automationId) {
      return c.json({ error: 'Automation run not found' }, 404);
    }

    const automation = await getAutomationWithOrgCheck(run.automationId, auth);
    if (!automation) {
      return c.json({ error: 'Automation run not found' }, 404);
    }

    // OD7-A: an org-scoped operator may cancel individual script executions on
    // THEIR OWN devices (those rows carry the device's org), but must not stop
    // a run that fans out across sibling tenants.
    if (automation.orgId === null && !canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }

    // Site scope on top: a site-restricted user must not stop a run spanning
    // sibling sites.
    const { denied: siteScopeDenied } = await enforceAutomationSiteScope(c, automation);
    if (siteScopeDenied) {
      return siteScopeDenied;
    }

    const outcome = await cancelAutomationRun({
      runId,
      actorId: auth.user.id,
      actorLabel: auth.user.email,
      graceSeconds,
    });

    if (outcome.kind === 'not_found') {
      return c.json({ error: 'Automation run not found' }, 404);
    }
    if (outcome.kind === 'already_terminal') {
      // 409, matching POST /scripts/executions/:id/cancel: relabelling a run
      // that finished on its own would be a lie.
      return c.json({ error: `Cannot cancel a run with status: ${outcome.status}` }, 409);
    }

    writeRouteAudit(c, {
      orgId: automation.orgId,
      action: 'automation.run.cancel',
      resourceType: 'automation_run',
      resourceId: runId,
      resourceName: automation.name,
      details: {
        runId,
        automationId: run.automationId,
        ownerScope: automation.orgId === null ? 'partner' : 'organization',
        // What the REQUEST achieved, never an assumed stop.
        alreadyCancelling: outcome.alreadyCancelling,
        actionsCancelled: outcome.actionsCancelled,
        executionsStopped: outcome.executionsStopped,
        executionsRequested: outcome.executionsRequested,
        executions: outcome.executions,
        uncancellableActions: outcome.uncancellableActions,
        ...(graceSeconds === undefined ? {} : { graceSeconds }),
      },
    });

    return c.json({
      success: true,
      run: { id: runId, status: 'cancelled' as const },
      alreadyCancelling: outcome.alreadyCancelling,
      actionsCancelled: outcome.actionsCancelled,
      // Two numbers, not one: `stopped` is proven, `requested` is only asked.
      executionsStopped: outcome.executionsStopped,
      executionsRequested: outcome.executionsRequested,
      executions: outcome.executions,
      uncancellableActions: outcome.uncancellableActions,
    });
  },
);

automationRoutes.get(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requireAutomationRead,
  requireValidAutomationId,
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const automationId = c.req.param('id')!;

    if (automationId === 'runs') {
      return c.notFound();
    }

    const automation = await getAutomationWithOrgCheck(automationId, auth);
    if (!automation) {
      return c.json({ error: 'Automation not found' }, 404);
    }

    if (permissions?.allowedSiteIds !== undefined) {
      const siteCheck = await checkAutomationTargetsWithinSiteScope(automation, permissions);
      if (!siteCheck.ok) return c.json({ error: 'Automation not found' }, 404);
    }

    // W06 (#5221, Decision 9): additive `conversion: { id, state, flowId } | null`.
    const conversion = (await conversionSummariesFor([automationId])).get(automationId) ?? null;

    if (permissions?.allowedSiteIds !== undefined) {
      const scan = await scanProjectedAutomationRuns({
        automationId,
        allowedSiteIds: permissions.allowedSiteIds,
        limit: 10,
      });
      const stats = {
        totalRuns: scan.total,
        completedRuns: scan.statusCounts.completed,
        failedRuns: scan.statusCounts.failed,
        partialRuns: scan.statusCounts.partial,
      };
      return c.json({
        ...shapeAutomationForResponse(automation),
        conversion,
        runCount: scan.total,
        lastRunAt: scan.rows[0]?.startedAt ?? null,
        recentRuns: scan.rows.map((run) => ({
          ...run,
          status: toRunStatus(run.status),
          logs: serializeRunLogs(run.logs),
        })),
        statistics: stats,
      });
    }

    const recentRuns = await db
      .select()
      .from(automationRuns)
      .where(eq(automationRuns.automationId, automationId))
      .orderBy(desc(automationRuns.startedAt))
      .limit(10);

    const runStats = await db
      .select({
        totalRuns: sql<number>`count(*)`,
        completedRuns: sql<number>`count(*) filter (where ${automationRuns.status} = 'completed')`,
        failedRuns: sql<number>`count(*) filter (where ${automationRuns.status} = 'failed')`,
        partialRuns: sql<number>`count(*) filter (where ${automationRuns.status} = 'partial')`,
      })
      .from(automationRuns)
      .where(eq(automationRuns.automationId, automationId));

    return c.json({
      ...shapeAutomationForResponse(automation),
      conversion,
      recentRuns: recentRuns.map((run) => ({
        ...withoutWebhookDelivery(run),
        status: toRunStatus(run.status),
        logs: serializeRunLogs(run.logs),
      })),
      statistics: {
        totalRuns: Number(runStats[0]?.totalRuns ?? 0),
        completedRuns: Number(runStats[0]?.completedRuns ?? 0),
        failedRuns: Number(runStats[0]?.failedRuns ?? 0),
        partialRuns: Number(runStats[0]?.partialRuns ?? 0),
      },
    });
  },
);

automationRoutes.get(
  '/:id/runs',
  requireScope('organization', 'partner', 'system'),
  requireAutomationRead,
  requireValidAutomationId,
  zValidator('query', listRunsSchema),
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const automationId = c.req.param('id')!;
    const query = c.req.valid('query');
    const { page, limit, offset } = getPagination(query);

    const automation = await getAutomationWithOrgCheck(automationId, auth);
    if (!automation) {
      return c.json({ error: 'Automation not found' }, 404);
    }

    if (permissions?.allowedSiteIds !== undefined) {
      const siteCheck = await checkAutomationTargetsWithinSiteScope(automation, permissions);
      if (!siteCheck.ok) return c.json({ error: 'Automation not found' }, 404);
    }

    const conditions: SQL<unknown>[] = [eq(automationRuns.automationId, automationId)];

    // Restricted callers' status is recomputed from visible child rows below;
    // filtering on the stored org-wide status would both leak a hidden-device
    // outcome and return rows under a contradictory status filter.
    if (query.status && permissions?.allowedSiteIds === undefined) {
      conditions.push(eq(automationRuns.status, query.status));
    }

    const whereCondition = and(...conditions);

    let rows: ProjectedAutomationRun[];
    let total: number;
    if (permissions?.allowedSiteIds !== undefined) {
      const scan = await scanProjectedAutomationRuns({
        automationId,
        allowedSiteIds: permissions.allowedSiteIds,
        offset,
        limit,
        status: query.status,
      });
      total = scan.total;
      rows = scan.rows;
    } else {
      const countResult = await db
        .select({ count: sql<number>`count(*)` })
        .from(automationRuns)
        .where(whereCondition);
      total = Number(countResult[0]?.count ?? 0);

      rows = (await db
        .select()
        .from(automationRuns)
        .where(whereCondition)
        .orderBy(desc(automationRuns.startedAt), desc(automationRuns.id))
        .limit(limit)
        .offset(offset)).map(withoutWebhookDelivery);
    }

    return c.json({
      data: rows.map((run) => ({
        ...run,
        status: toRunStatus(run.status),
        logs: serializeRunLogs(run.logs),
      })),
      pagination: { page, limit, total },
    });
  },
);

// ============================================
// DEPRECATED: Automations are now managed via Configuration Policies.
// These mutation routes remain for legacy compatibility.
// ============================================

// #12310: W06 R1 (#5221, plan Decision 8) refused this route with 410
// `automations_moved_to_flows` while Flows was on. A flow can only be drafted in
// AI chat or moved from an existing Job, so the refusal left a tenant without
// AI unable to create any automation. Creation stays open whatever
// FLOWS_ENABLED says; the refusal returns with the manual flow editor (#10336).

// DEPRECATED: Automations are now managed via Configuration Policies. These routes remain for legacy compatibility.
automationRoutes.post(
  '/',
  requireScope('organization', 'partner', 'system'),
  requireAutomationWrite,
  requireMfa(),
  zValidator('json', createAutomationSchema),
  async (c) => {
    const auth = c.get('auth');
    const data = c.req.valid('json');

    // Resolve the ownership axis (#2133): partner-wide creation requires the
    // partner-wide capability; the default path stays org-owned.
    let owner: { orgId: string | null; partnerId: string | null };
    if (data.ownerScope === 'partner') {
      if (!canManagePartnerWidePolicies(auth) || !auth.partnerId) {
        return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
      }
      owner = { orgId: null, partnerId: auth.partnerId };
    } else {
      let orgId = data.orgId;

      if (auth.scope === 'organization') {
        if (!auth.orgId) {
          return c.json({ error: 'Organization context required' }, 403);
        }
        orgId = auth.orgId;
      } else if (auth.scope === 'partner') {
        if (!orgId) {
          const singleOrg = auth.accessibleOrgIds?.[0];
          if (auth.accessibleOrgIds?.length === 1 && singleOrg) {
            orgId = singleOrg;
          } else {
            return c.json({ error: 'orgId is required when partner has multiple organizations' }, 400);
          }
        }
        const hasAccess = ensureOrgAccess(orgId, auth);
        if (!hasAccess) {
          return c.json({ error: 'Access to this organization denied' }, 403);
        }
      } else if (auth.scope === 'system' && !orgId) {
        return c.json({ error: 'orgId is required' }, 400);
      }
      owner = { orgId: orgId!, partnerId: null };
    }

    const triggerInput = normalizeIncomingTrigger(data);
    if (triggerInput === undefined) {
      return c.json({ error: 'trigger or triggerType is required' }, 400);
    }

    // Require a secret for webhook-type automations
    if (isPlainRecord(triggerInput) && triggerInput.type === 'webhook' && !asNonEmptyString(triggerInput.secret)) {
      return c.json({ error: 'Webhook automations require a secret' }, 400);
    }

    if (data.actions === undefined) {
      return c.json({ error: 'actions are required' }, 400);
    }

    if (introducesElevatedAction(data.actions)) {
      return elevatedActionRefused(c);
    }

    const createDeployRefusal = await softwareDeployRefusal(c, data.actions);
    if (createDeployRefusal) return createDeployRefusal;

    // ai_triage wiring is seeded per AI agent (services/aiAgents/managedAutomation.ts)
    // and resolved through automations.managed_by_agent_id. A user-authored copy would
    // be an unmanaged automation whose action has no owning agent, and — worse — would
    // carry the automation's whole configured target set into the agent gate.
    if (containsAiTriageAction(data.actions)) {
      return c.json({ error: AI_TRIAGE_SYSTEM_MANAGED_ERROR_CODE }, 400);
    }

    // A filter target is checked as sent and stored in the form the check
    // returns (#14387).
    let conditions: unknown;
    try {
      conditions = checkedTargetConfig(data.conditions);
    } catch (err) {
      if (err instanceof InvalidTargetFilterError) return automationTargetFilterInvalid(c, err);
      throw err;
    }

    // #8598 — the target shape and every group/device id it names, checked
    // against the resolved owner before anything is written.
    const targetCheck = await validateAutomationTargetConditions({ owner, conditions, caller: auth });
    if (!targetCheck.ok) {
      return automationTargetInvalid(c, targetCheck);
    }
    const filterCheck = checkJobTargetFilter({ sent: conditions, stored: undefined, turnsOn: data.enabled });
    if (!filterCheck.ok) return automationTargetFilterRefused(c, filterCheck);

    try {
      const automationId = randomUUID();
      const normalizedTrigger = normalizeAutomationTrigger(triggerInput);
      const timeZoneRefusal = triggerTimeZoneRefusal(data, normalizedTrigger);
      if (timeZoneRefusal) return c.json(timeZoneRefusal, 400);
      const trigger = withWebhookDefaults(normalizedTrigger, automationId, c.req.url);
      const storedTrigger = encryptAutomationTriggerSecret(trigger);
      const actions = normalizeAutomationActions(data.actions);
      const notificationTargets = normalizeNotificationTargets(
        normalizeIncomingNotificationTargets(data),
      );

      // Site-scope gate: a site-restricted creator must not own an automation
      // whose resolvable target set escapes their allowlist. This is the only
      // gate for unattended schedule/event triggers (no caller context later).
      const { denied: siteScopeDenied } = await enforceAutomationSiteScope(c, {
        orgId: owner.orgId,
        partnerId: owner.partnerId,
        conditions,
        trigger: storedTrigger,
      } as Parameters<typeof checkAutomationTargetsWithinSiteScope>[0]);
      if (siteScopeDenied) {
        return siteScopeDenied;
      }

      const automation = await db.transaction(async (tx) => {
        const resolved = await resolveAutomationReferencesForOwner(
          tx,
          owner,
          actions,
          notificationTargets,
        );
        const [created] = await tx
          .insert(automations)
          .values({
            id: automationId,
            orgId: owner.orgId,
            partnerId: owner.partnerId,
            name: data.name,
            description: data.description,
            enabled: data.enabled,
            trigger: storedTrigger,
            conditions,
            actions,
            onFailure: data.onFailure,
            notificationTargets,
            createdBy: auth.user.id,
          })
          .returning();
        if (!created) return null;
        await replaceAutomationResourceBindings(tx, created.id, owner, resolved);
        return created;
      });

      if (!automation) {
        return c.json({ error: 'Failed to create automation' }, 500);
      }

      writeRouteAudit(c, {
        orgId: automation.orgId,
        action: 'automation.create',
        resourceType: 'automation',
        resourceId: automation.id,
        resourceName: automation.name,
        details: { enabled: automation.enabled },
      });

      // Same shape as the software deployment saves: present only when a target group runs on no device.
      return c.json({ ...shapeAutomationForResponse(automation), ...(targetCheck.warnings?.length ? { warnings: targetCheck.warnings } : {}) }, 201);
    } catch (error) {
      if (error instanceof AutomationValidationError) {
        return c.json({ error: error.message }, 400);
      }
      if (isAutomationReferenceDenial(error)) {
        return c.json({ error: 'Unknown or unauthorized automation reference' }, 400);
      }
      throw error;
    }
  },
);

// DEPRECATED: Automations are now managed via Configuration Policies. These routes remain for legacy compatibility.
async function handleUpdateAutomation(c: Context) {
  const auth = c.get('auth');
  const automationId = c.req.param('id')!;
  const rawPayload = await c.req.json().catch(() => ({}));
  const parsedPayload = updateAutomationSchema.safeParse(rawPayload);
  if (!parsedPayload.success) {
    return c.json({ error: parsedPayload.error.issues[0]?.message ?? 'Invalid update payload' }, 400);
  }
  const data = parsedPayload.data;

  if (Object.keys(data).length === 0) {
    return c.json({ error: 'No updates provided' }, 400);
  }

  const automation = await getAutomationWithOrgCheck(automationId, auth);
  if (!automation) {
    return c.json({ error: 'Automation not found' }, 404);
  }
  const frozen = convertedAutomationResponse(c, automation);
  if (frozen) return frozen;

  // #5289 — a row compiled from a monitor definition must be edited only by
  // the compiler; a side edit here would silently drift from the definition
  // until the next compile pass overwrote it.
  if (automation.managedByMonitorId) {
    return managedByMonitorResponse(c, 'automations', automation.managedByMonitorId);
  }

  // Even a plain enabled toggle goes through the agent so there is one switch
  // for both the agent policy and its system-managed trigger wiring.
  if (isManagedAutomation(automation)) {
    return c.json({ error: MANAGED_AUTOMATION_ERROR_CODE, agentId: automation.managedByAgentId }, 409);
  }

  // Partner-wide automations mutate behavior across every org under the
  // partner — administrable only with the partner-wide capability (#2133).
  if (automation.orgId === null && !canManagePartnerWidePolicies(auth)) {
    return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
  }

  // A filter target is checked as sent and stored in the form the check
  // returns; one sent back unchanged against the stored target is stored as
  // sent (#14387).
  let conditions: unknown;
  try {
    conditions = checkedTargetConfig(data.conditions, { stored: automation.conditions });
  } catch (err) {
    if (err instanceof InvalidTargetFilterError) return automationTargetFilterInvalid(c, err);
    throw err;
  }

  // #8598 — only when the update replaces the target; ownership never changes
  // on update, so the stored owner is the one to check against.
  const targetCheck = conditions !== undefined
    ? await validateAutomationTargetConditions({
      owner: { orgId: automation.orgId, partnerId: automation.partnerId },
      conditions,
      caller: auth,
    })
    : { ok: true as const };
  if (!targetCheck.ok) {
    return automationTargetInvalid(c, targetCheck);
  }
  // A filter no run would use: not newly saved, and not turned on. A Job that
  // already has one can be edited otherwise; the answer then carries a warning.
  const turnsOn = data.enabled === true && !automation.enabled;
  const filterCheck = checkJobTargetFilter({ sent: conditions, stored: automation.conditions, turnsOn });
  if (!filterCheck.ok) return automationTargetFilterRefused(c, filterCheck);
  const saveWarnings = [...(targetCheck.warnings ?? []), ...(filterCheck.warnings ?? [])];

  try {
    const updates: Record<string, unknown> = { updatedAt: new Date() };

    if (data.name !== undefined) updates.name = data.name;
    if (data.description !== undefined) updates.description = data.description;
    if (data.enabled !== undefined) updates.enabled = data.enabled;
    if (conditions !== undefined) updates.conditions = conditions;
    if (data.onFailure !== undefined) updates.onFailure = data.onFailure;

    const triggerProvided = data.trigger !== undefined
      || data.triggerType !== undefined
      || data.triggerConfig !== undefined;
    if (turnsOn && !triggerProvided && triggerTimeZoneIsUnknown(automation.trigger)) {
      return c.json(scheduleTimeZoneErrorBody('Invalid automation trigger', ['trigger', 'timezone']), 400);
    }

    if (triggerProvided) {
      const triggerInput = normalizeIncomingTrigger(data);
      if (triggerInput === undefined) {
        return c.json({ error: 'trigger update is invalid' }, 400);
      }

      let nextTrigger = normalizeAutomationTrigger(triggerInput);
      const timeZoneRefusal = triggerTimeZoneRefusal(data, nextTrigger, automation.trigger, turnsOn);
      if (timeZoneRefusal) return c.json(timeZoneRefusal, 400);
      if (nextTrigger.type === 'webhook' && !nextTrigger.secret) {
        const currentTrigger = isPlainRecord(automation.trigger)
          ? decryptAutomationTriggerSecret(automation.trigger) as Record<string, unknown>
          : {};
        const currentSecret = asNonEmptyString(currentTrigger.secret) ?? asNonEmptyString(currentTrigger.webhookSecret);
        if (currentSecret) {
          nextTrigger = {
            ...nextTrigger,
            secret: currentSecret,
          };
        }
      }

      // Require a secret for webhook-type automations (new or updated)
      if (nextTrigger.type === 'webhook' && !nextTrigger.secret) {
        return c.json({ error: 'Webhook automations require a secret' }, 400);
      }

      updates.trigger = encryptAutomationTriggerSecret(
        withWebhookDefaults(
          nextTrigger,
          automation.id,
          c.req.url,
        ),
        automation.trigger,
      );
    }

    if (data.actions !== undefined) {
      if (introducesElevatedAction(data.actions, automation.actions)) {
        return elevatedActionRefused(c);
      }
      // Same rejection as the create route. Without it the create gate is
      // trivially bypassed: POST an ordinary automation, then PATCH the
      // ai_triage action onto it. The row is unmanaged, so the action has no
      // owning agent to resolve and executeAiTriageAction refuses it once per
      // configured device — a failing run rather than a 400, for no reason.
      if (containsAiTriageAction(data.actions)) {
        return c.json({ error: AI_TRIAGE_SYSTEM_MANAGED_ERROR_CODE }, 400);
      }
      updates.actions = normalizeAutomationActions(data.actions);
    }

    const notificationTargetsProvided = data.notificationTargets !== undefined
      || data.notifyOnFailureChannelId !== undefined;

    if (notificationTargetsProvided) {
      // An empty value clears the stored targets. It normalizes to `undefined`,
      // which the update would skip, so it is written as null.
      updates.notificationTargets = normalizeNotificationTargets(
        normalizeIncomingNotificationTargets(data),
      ) ?? null;
    }

    const effectiveActions = data.actions !== undefined
      ? updates.actions as ReturnType<typeof normalizeAutomationActions>
      : normalizeAutomationActions(automation.actions);
    const effectiveNotificationTargets = notificationTargetsProvided
      ? (updates.notificationTargets as NotificationTargets | null) ?? undefined
      : normalizeNotificationTargets(automation.notificationTargets);

    // Judged on the actions this save keeps (see softwareDeployRefusal). A
    // save whose only change is turning the automation off starts nothing.
    const turnsOffOnly = data.enabled === false
      && Object.entries(data).every(([key, value]) => key === 'enabled' || value === undefined);
    const updateDeployRefusal = await softwareDeployRefusal(
      c, effectiveActions, turnsOffOnly, db, data.actions === undefined ? effectiveActions : automation.actions,
    );
    if (updateDeployRefusal) return updateDeployRefusal;

    // Site-scope gate: re-validate the post-update target set against the
    // caller's allowlist. Covers conditions/trigger changes that would widen
    // the target set beyond a site-restricted editor's sites.
    const { denied: siteScopeDenied } = await enforceAutomationSiteScope(c, {
      ...automation,
      conditions: conditions !== undefined ? conditions : automation.conditions,
      trigger: updates.trigger !== undefined ? updates.trigger : automation.trigger,
    } as Parameters<typeof checkAutomationTargetsWithinSiteScope>[0]);
    if (siteScopeDenied) {
      return siteScopeDenied;
    }

    const updated = await db.transaction(async (tx) => {
      const axes = { orgId: automation.orgId, partnerId: automation.partnerId };
      const resolved = await resolveAutomationReferencesForOwner(
        tx,
        axes,
        effectiveActions,
        effectiveNotificationTargets,
      );
      // `converted_to_flow_id IS NULL` is re-evaluated after any lock wait: a switch
      // that committed after the frozen check above leaves nothing to update (#10685).
      const [row] = await tx
        .update(automations)
        .set(updates)
        .where(and(eq(automations.id, automationId), isNull(automations.convertedToFlowId)))
        .returning();
      if (!row) return null;
      // The UPDATE holds the row lock and returns the actions stored now. A save
      // that keeps the stored actions is judged again on them when another
      // editor changed them after this request read the row; a refusal rolls
      // the write back.
      let finalResolved = resolved;
      if (data.actions === undefined) {
        const lockedActions = normalizeAutomationActions(row.actions);
        if (JSON.stringify(lockedActions) !== JSON.stringify(effectiveActions)) {
          const lockedDeployRefusal = await softwareDeployRefusal(c, lockedActions, turnsOffOnly, tx, lockedActions);
          if (lockedDeployRefusal) throw new AutomationSaveRefused(lockedDeployRefusal);
          finalResolved = await resolveAutomationReferencesForOwner(
            tx,
            axes,
            lockedActions,
            effectiveNotificationTargets,
          );
        }
      }
      await replaceAutomationResourceBindings(tx, automationId, axes, finalResolved);
      // W06 (#5221, Decision 3): a source edit restarts a shadow conversion's counters.
      await resetShadowIfChanged(tx, { automationId, previous: automation });
      return row;
    });

    if (!updated) {
      return convertedSinceReadResponse(c, automationId, auth);
    }

    writeRouteAudit(c, {
      orgId: automation.orgId,
      action: 'automation.update',
      resourceType: 'automation',
      resourceId: updated.id,
      resourceName: updated.name,
      details: { changedFields: Object.keys(data) },
    });

    return c.json({
      ...shapeAutomationForResponse(updated),
      ...(saveWarnings.length > 0 ? { warnings: saveWarnings } : {}),
      // The page words this warning itself, from the fields.
      ...(filterCheck.fields ? { refusedFilterFields: filterCheck.fields } : {}),
    });
  } catch (error) {
    if (error instanceof AutomationSaveRefused) return error.response;
    if (error instanceof AutomationValidationError) {
      return c.json({ error: error.message }, 400);
    }
    if (isAutomationReferenceDenial(error)) {
      return c.json({ error: 'Unknown or unauthorized automation reference' }, 400);
    }
    throw error;
  }
}

// DEPRECATED: Automations are now managed via Configuration Policies. These routes remain for legacy compatibility.
automationRoutes.put(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requireAutomationWrite,
  requireMfa(),
  requireValidAutomationId,
  zValidator('json', updateAutomationSchema),
  handleUpdateAutomation,
);

// DEPRECATED: Automations are now managed via Configuration Policies. These routes remain for legacy compatibility.
automationRoutes.patch(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requireAutomationWrite,
  requireMfa(),
  requireValidAutomationId,
  zValidator('json', updateAutomationSchema),
  handleUpdateAutomation,
);

// DEPRECATED: Automations are now managed via Configuration Policies. These routes remain for legacy compatibility.
automationRoutes.delete(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requireAutomationWrite,
  requireMfa(),
  requireValidAutomationId,
  async (c) => {
    const auth = c.get('auth');
    const automationId = c.req.param('id')!;

    const automation = await getAutomationWithOrgCheck(automationId, auth);
    if (!automation) {
      return c.json({ error: 'Automation not found' }, 404);
    }
    // As GET /:id answers: a Job whose targets are outside the caller's sites is not theirs to see or delete.
    const permissions = c.get('permissions') as UserPermissions | undefined;
    if (permissions?.allowedSiteIds !== undefined) {
      const siteCheck = await checkAutomationTargetsWithinSiteScope(automation, permissions);
      if (!siteCheck.ok) return c.json({ error: 'Automation not found' }, 404);
    }
    const frozen = convertedAutomationResponse(c, automation);
    if (frozen) return frozen;

    // #5289 — see the guard in handleUpdateAutomation. Unlike the agent-managed
    // case below, there is no soft-disable escape hatch for a monitor-managed
    // row: it is removed by disabling/removing its monitor, which the
    // compiler then reconciles.
    if (automation.managedByMonitorId) {
      return managedByMonitorResponse(c, 'automations', automation.managedByMonitorId);
    }

    // Deletion is the ONE managed-row operation a user may reach, and only
    // once the owning agent is soft-disabled. disableAgent flips this row to
    // enabled:false but leaves managed_by_agent_id set, and a disabled agent
    // can never be re-enabled — so without this branch every disable strands a
    // row nothing in the product can remove, and each disable+recreate cycle
    // strands another. Editing/triggering a managed row stays refused either
    // way; the liveness probe fails closed.
    if (isManagedAutomation(automation)
      && await managedAutomationOwnerIsLive(automation.managedByAgentId as string)) {
      return c.json({ error: MANAGED_AUTOMATION_ERROR_CODE, agentId: automation.managedByAgentId }, 409);
    }

    // Deleting a partner-wide automation affects every org under the partner.
    if (automation.orgId === null && !canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }

    const runningRuns = await db
      .select({ count: sql<number>`count(*)` })
      .from(automationRuns)
      .where(and(eq(automationRuns.automationId, automationId), eq(automationRuns.status, 'running')));

    const runningCount = Number(runningRuns[0]?.count ?? 0);
    if (runningCount > 0) {
      return c.json({
        error: 'Cannot delete automation with running executions',
        runningExecutions: runningCount,
      }, 409);
    }

    // The Job, its run history and what would still run of it, in one transaction.
    // A move to Flows that committed after the frozen check above deletes nothing (#10685).
    const deletion = await deleteAutomation(auth, automationId);
    if (!deletion.deleted) {
      if (deletion.refused) return c.json({ error: JOB_FLOW_STILL_ON_MESSAGE }, 403);
      return convertedSinceReadResponse(c, automationId, auth);
    }

    writeRouteAudit(c, {
      orgId: automation.orgId,
      action: 'automation.delete',
      resourceType: 'automation',
      resourceId: automation.id,
      resourceName: automation.name,
      ...(deletion.disabledFlows.length > 0 ? { details: { disabledFlowIds: deletion.disabledFlows.map((flow) => flow.id) } } : {}),
    });

    return c.json({ success: true, disabledFlows: deletion.disabledFlows });
  },
);

// ============================================
// Manual trigger routes (kept for standalone automations)
// ============================================

/**
 * #7347 — `POST /:id/trigger` and `POST /:id/run` are registered in
 * middleware/selfManagedDbContextRoutes.ts: they run with NO ambient request
 * transaction. The run row is created and COMMITTED in one short
 * withAuthDbAccessContext block, and only then is `execute-run` enqueued. The
 * execute-run worker loads the run on its own connection, so under the request
 * transaction a fast worker found no run and threw `Automation run not found`.
 */
async function triggerAutomationRun(
  c: Context,
  automationId: string,
  triggeredBy: string,
  details?: Record<string, unknown>,
) {
  const auth = c.get('auth');

  const admitted = await withAuthDbAccessContext(auth, () =>
    admitManualAutomationRun(c, automationId, triggeredBy, details),
  );
  if (admitted instanceof Response) return admitted;
  const { automation, run, targetDeviceIds } = admitted;

  try {
    await enqueueAutomationRun(run.id, targetDeviceIds);
  } catch (error) {
    // The run has already committed `running`. The caller is told that it did
    // not start, so it is failed here and not left open until the run sweep.
    console.error(`[automations] Failed to enqueue manually triggered run ${run.id}:`, error);
    captureException(error, undefined, { runId: run.id, automationId: automation.id });
    await withAuthDbAccessContext(auth, () =>
      db
        .update(automationRuns)
        .set({ status: 'failed', completedAt: new Date() })
        .where(and(eq(automationRuns.id, run.id), eq(automationRuns.status, 'running'))),
    ).catch((cleanupError: unknown) => {
      console.error(`[automations] Failed to mark unenqueued run ${run.id} failed:`, cleanupError);
    });
    writeRouteAudit(c, {
      orgId: automation.orgId,
      action: 'automation.trigger',
      resourceType: 'automation',
      resourceId: automation.id,
      resourceName: automation.name,
      details: { runId: run.id, devicesTargeted: targetDeviceIds.length, triggeredBy },
      result: 'failure',
    });
    return c.json({ error: 'Failed to queue the automation run', runId: run.id }, 500);
  }

  writeRouteAudit(c, {
    orgId: automation.orgId,
    action: 'automation.trigger',
    resourceType: 'automation',
    resourceId: automation.id,
    resourceName: automation.name,
    details: {
      runId: run.id,
      devicesTargeted: targetDeviceIds.length,
      triggeredBy,
    },
  });

  return c.json({
    message: 'Automation triggered',
    run: {
      id: run.id,
      status: toRunStatus(run.status),
      devicesTargeted: run.devicesTargeted,
      startedAt: run.startedAt,
    },
  });
}

/** The admission half of triggerAutomationRun; runs inside its own committed context. */
async function admitManualAutomationRun(
  c: Context,
  automationId: string,
  triggeredBy: string,
  details?: Record<string, unknown>,
) {
  const auth = c.get('auth');

  const automation = await getAutomationWithOrgCheck(automationId, auth);
  if (!automation) {
    return c.json({ error: 'Automation not found' }, 404);
  }
  const frozen = convertedAutomationResponse(c, automation);
  if (frozen) return frozen;

  // #5289 — see the guard in handleUpdateAutomation.
  if (automation.managedByMonitorId) {
    return managedByMonitorResponse(c, 'automations', automation.managedByMonitorId);
  }

  // A managed trigger is alert.triggered, so a manual run has no event to bind
  // to. createAutomationRunRecord would instead resolve the automation's whole
  // configured target set: one button press, one agent run per device — the
  // exact fleet fan-out this PR closes, reached through a different door.
  if (isManagedAutomation(automation)) {
    return c.json({ error: MANAGED_AUTOMATION_ERROR_CODE, agentId: automation.managedByAgentId }, 409);
  }

  // Manually triggering a partner-wide automation fans actions out to devices
  // in EVERY org under the partner — gate it like the mutators (#2133,
  // matching the policy-evaluate precedent from the #2149 review).
  if (automation.orgId === null && !canManagePartnerWidePolicies(auth)) {
    return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
  }

  if (!automation.enabled) {
    return c.json({ error: 'Cannot trigger disabled automation' }, 400);
  }

  // Site-scope gate: re-validate the *current* resolved target set. Protects
  // against a target set that drifted (new devices/sites) since creation, and
  // against an automation created before the user's sites were restricted.
  const {
    denied: siteScopeDenied,
    targetDeviceIds: siteScopedTargetDeviceIds,
    targetDiagnostics: siteScopedTargetDiagnostics,
  } = await enforceAutomationSiteScope(c, automation);
  if (siteScopeDenied) {
    return siteScopeDenied;
  }

  // An automation of an organization or partner that is not active is refused
  // here, after access to it was established: 409 TENANT_INACTIVE, no run
  // record. The refusal is a decision, not a failed statement, and it comes
  // before any write, so catching it leaves this context healthy. Any other
  // error (a failed read included) is rethrown.
  let created: Awaited<ReturnType<typeof createAutomationRunRecord>>;
  try {
    // A partner-wide automation whose targets all belong to organizations that
    // are not active: a partner caller's context hides those organizations, so
    // run creation under it would see no target at all and record an empty run
    // that then fails. The targets are worked out in system scope instead, on
    // their own connection, as the webhook does; only a read, before any write.
    if (automation.orgId === null) {
      await runOutsideDbContext(() => withSystemDbAccessContext(
        () => assertAutomationHasActiveTargetOrganization(automation),
        'automations.trigger.targets',
      ));
    }

    created = await createAutomationRunRecord({
      automation,
      triggeredBy,
      details,
    // Reuse the target set the site-scope check above already resolved
    // instead of letting createAutomationRunRecord re-resolve independently
    // (TOCTOU — see enforceAutomationSiteScope's doc comment). `null` means
    // the caller was unrestricted and no resolution happened above, so
    // createAutomationRunRecord falls back to its own resolution as before;
    // an empty array is a real (possibly zero-device) resolved result and is
    // bound as-is.
      ...(siteScopedTargetDeviceIds !== null ? { boundDeviceIds: siteScopedTargetDeviceIds } : {}),
      ...(siteScopedTargetDeviceIds !== null && siteScopedTargetDiagnostics
        ? { targetDiagnostics: siteScopedTargetDiagnostics }
        : {}),
    });
  } catch (err) {
    if (!(err instanceof AutomationTenantInactiveError)) throw err;
    writeRouteAudit(c, {
      orgId: automation.orgId,
      action: 'automation.trigger',
      resourceType: 'automation',
      resourceId: automation.id,
      resourceName: automation.name,
      details: { triggeredBy, reason: err.reason },
      result: 'denied',
    });
    return err.getResponse();
  }
  const { run, targetDeviceIds } = created;

  return { automation, run, targetDeviceIds };
}

automationRoutes.post(
  '/:id/trigger',
  requireScope('organization', 'partner', 'system'),
  requireAutomationWrite,
  requireMfa(),
  requireValidAutomationId,
  async (c) => {
    const auth = c.get('auth');
    const automationId = c.req.param('id')!;
    return triggerAutomationRun(c, automationId, `manual:${auth.user.id}`);
  },
);

automationRoutes.post(
  '/:id/run',
  requireScope('organization', 'partner', 'system'),
  requireAutomationWrite,
  requireMfa(),
  requireValidAutomationId,
  async (c) => {
    const auth = c.get('auth');
    const automationId = c.req.param('id')!;
    return triggerAutomationRun(c, automationId, `manual:${auth.user.id}`);
  },
);

// ============================================
// Webhook trigger route
// ============================================

/**
 * The webhook route has no caller auth, so every entry of a partner-wide
 * automation names its partner explicitly; otherwise it would be a
 * platform-level row the partner's audit trail never shows.
 */
function webhookAuditPartner(automation: { orgId: string | null; partnerId: string | null }): { partnerId?: string | null } {
  return automation.orgId ? {} : { partnerId: automation.partnerId };
}

/**
 * The webhook's refusal for a tenant that is not active: one denied entry,
 * and the owner refusal's answer, so the sender learns nothing about which
 * organizations the automation targets.
 */
function refuseWebhookForTenant(
  c: Context,
  automation: { id: string; name: string; orgId: string | null; partnerId: string | null },
  reason: string,
): Response {
  console.warn(`[automations] Webhook ${automation.id} refused: ${reason}`);
  writeAuditEvent(c, {
    orgId: automation.orgId,
    ...webhookAuditPartner(automation),
    action: 'automation.trigger.webhook',
    resourceType: 'automation',
    resourceId: automation.id,
    resourceName: automation.name,
    actorType: 'system',
    details: { triggeredBy: 'webhook', reason },
    result: 'denied',
  });
  return c.json({ error: 'Automation owner is not active' }, 403);
}

// Every refusal before the delivery's signature (or legacy secret) verifies
// answers the same 401 with the same body, so a caller holding only the URL
// learns nothing about the automation behind it: not whether it exists, is
// enabled, is a webhook Job or has a secret. The body and the headers are the
// ones flow ingest answers with (through `forwardLegacyWebhook`, which sets
// Cache-Control: no-store), which this URL reaches for a Job switched to a flow.
// The reason is logged for the operator, never the secret or the signature.
const WEBHOOK_UNAUTHORIZED = { error: 'Unauthorized' } as const;

automationWebhookRoutes.post('/:id', async (c) => {
  const automationId = c.req.param('id')!;
  const refuse = (reason: string) => {
    console.warn(`[automation-webhook] delivery refused before verification ${JSON.stringify({ automationId, reason })}`);
    c.header('Cache-Control', 'no-store');
    return c.json(WEBHOOK_UNAUTHORIZED, 401);
  };

  if (!UUID_REGEX.test(automationId)) {
    return refuse('malformed_id');
  }

  // #7363 — this route is unauthenticated (mounted without authMiddleware), so
  // nothing has opened a DB context and a bare query runs as `breeze_app` with
  // scope 'none': RLS hides every automation. System scope is used ONLY for
  // two read-only lookups: this one (the automation row, before the secret
  // check) and the owner's tenant context (after it). Every write runs as the
  // automation's owner, never as system.
  const lookup = () => runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const [row] = await db
      .select()
      .from(automations)
      .where(eq(automations.id, automationId))
      .limit(1);
    return row ?? null;
  }, 'automations.webhook.lookup'));
  let automation = await lookup();

  // #5221 B6 — a Job switched to a flow keeps its URL: the delivery goes to the
  // flow's ingest (its verification, replay protection and claims), before any
  // legacy verification or Redis write. Only a row the switch retired can be
  // switched (`converted_to_flow_id`, cleared again by a revert), so every
  // other row skips this (and the module) entirely. Null ⇒ legacy continues.
  if (automation?.convertedToFlowId) {
    const { forwardLegacyWebhook } = await import('../services/flows/conversion/legacyWebhookForward');
    const forwarded = await forwardLegacyWebhook(c, automationId);
    if (forwarded) return forwarded;
    // A revert committed since the lookup: legacy takes the delivery, with the row as it is now.
    automation = await lookup();
  }

  if (!automation) {
    return refuse('not_found');
  }
  if (!automation.enabled) {
    return refuse('disabled');
  }

  // Managed rows cannot become webhooks: their event trigger is seeded and the update route rejects changes.
  let trigger;
  try {
    trigger = normalizeAutomationTrigger(decryptAutomationTriggerSecret(automation.trigger));
  } catch {
    return refuse('trigger_unreadable');
  }

  if (trigger.type !== 'webhook') {
    return refuse('not_a_webhook_trigger');
  }

  if (!trigger.secret) {
    return refuse('secret_absent');
  }

  const rawBody = await c.req.text();
  const signatureHeader = c.req.header('x-breeze-signature');
  const timestampHeader = c.req.header('x-breeze-timestamp');
  const eventIdHeader = legacyWebhookDeliveryIdHeader((name) => c.req.header(name));
  const headerSecret = c.req.header('x-automation-secret')
    ?? c.req.header('x-webhook-secret');

  // `?secret=` query-string authentication has been removed unconditionally.
  // The value would end up in every proxy/load-balancer/CDN access log on the
  // request path and remain replayable forever. There is no flag to re-enable it.
  if (c.req.query('secret')) {
    return refuse('query_string_secret');
  }

  let delivery: AutomationWebhookDelivery | null = null;
  if (signatureHeader || timestampHeader) {
    const signatureCheck = await verifyAutomationWebhookSignature({
      automationId,
      secret: trigger.secret,
      payload: rawBody,
      signatureHeader,
      timestampHeader,
      eventIdHeader,
    });
    if (!signatureCheck.ok) {
      if (signatureCheck.unverified) return refuse(signatureCheck.unverified);
      // Verified, then refused: a repeat the previous version took (409), or no replay protection (503).
      return c.json({ error: signatureCheck.error }, signatureCheck.status);
    }
    delivery = signatureCheck.delivery;
    // Seen before is a repeat only when it started a run. After a server error
    // it did not, and the sender's retry of it must be taken: the run row,
    // which stores the delivery, decides here and again when a run is created.
    if (signatureCheck.seen) {
      const seen = signatureCheck.delivery;
      const earlier = await runOutsideDbContext(() => withSystemDbAccessContext(
        () => runOfWebhookDelivery(db, automationId, seen), 'automations.webhook.repeated'));
      if (earlier) return c.json({ error: 'Duplicate webhook delivery' }, 409);
    }
  } else {
    if (!headerSecret) {
      return refuse('no_verification');
    }
    // Default is HMAC-only. Operators may set AUTOMATION_WEBHOOK_ALLOW_LEGACY_SECRET=true
    // as a short-term emergency rollback while migrating legacy senders to HMAC, but the
    // plain x-webhook-secret in transit is replayable forever. This flag will be removed
    // in a future release.
    if (!envFlag('AUTOMATION_WEBHOOK_ALLOW_LEGACY_SECRET', false)) {
      return refuse('header_secret_disabled');
    }
    console.warn(
      `[automations] Webhook ${automationId} accepted via legacy header secret. ` +
      'AUTOMATION_WEBHOOK_ALLOW_LEGACY_SECRET is enabled — migrate sender to HMAC (x-breeze-signature + x-breeze-timestamp) and unset the flag.'
    );

    const expected = Buffer.from(trigger.secret, 'utf8');
    const provided = Buffer.from(headerSecret, 'utf8');
    if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
      return refuse('header_secret_mismatch');
    }
  }

  let payload: unknown = {};
  try {
    payload = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return c.json({ error: 'Invalid JSON payload' }, 400);
  }

  // Resolved only now, so an unverified caller neither learns the tenant's
  // status nor makes the server read organizations/partners for it.
  const ownerContext = await runOutsideDbContext(() => withSystemDbAccessContext(
    () => resolveAutomationWebhookOwnerContext(automation),
    'automations.webhook.owner',
  ));
  if (!ownerContext) {
    // Verified sender, but the owning org/partner is not active. Leave a trace
    // for the tenant: their integration silently stopping is otherwise invisible.
    return refuseWebhookForTenant(c, automation, 'owner_inactive');
  }

  // A partner-wide automation whose targets all belong to organizations that
  // are not active is refused the same way. Its owner context hides those
  // organizations, so run creation under it would see no target at all; the
  // targets are worked out here in system scope instead. A decision, thrown
  // before any write, and caught outside this read's transaction.
  if (!automation.orgId) {
    const targetRefusal = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      try {
        await assertAutomationHasActiveTargetOrganization(automation);
        return null;
      } catch (err) {
        if (err instanceof AutomationTenantInactiveError) return err.reason;
        throw err;
      }
    }, 'automations.webhook.targets'));
    if (targetRefusal) return refuseWebhookForTenant(c, automation, targetRefusal);
  }

  // Write phase, as the automation's owner — the context a user of that owner
  // triggering the automation by hand would have. The automation is re-read
  // under it so a row disabled, deleted, re-owned or re-keyed (trigger/secret
  // changed) since the lookup is refused rather than run.
  const admitted = await runOutsideDbContext(() => withDbAccessContext(ownerContext, async () => {
    const [current] = await db
      .select()
      .from(automations)
      .where(eq(automations.id, automationId))
      .limit(1);
    // A switch committed since the lookup: the delivery is the flow's (forwarded below).
    if (current?.convertedToFlowId) return 'switched' as const;
    if (
      !current
      || !current.enabled
      || current.orgId !== automation.orgId
      || current.partnerId !== automation.partnerId
      || JSON.stringify(current.trigger) !== JSON.stringify(automation.trigger)
    ) {
      return null;
    }
    // #5221 B2 (Decision 6) — a row with a conversion in any state claims the
    // delivery (both aliases) in the run's own transaction. The row is enabled
    // here, so its generation is shadow or reverted and legacy is the
    // preferred engine (a switched row is disabled and never gets this far).
    // A row with no conversion keeps today's path: no lock, no hook.
    const conversion = await currentConversionForAutomation(db, current.id);
    const claimKeys = conversion ? webhookOccurrenceKeys(delivery?.signatureDigest ?? null, eventIdHeader) : [];
    try {
      return await createAutomationRunRecord({
        automation: current,
        triggeredBy: 'webhook',
        ...(delivery ? { webhookDelivery: delivery } : {}),
        details: {
          sourceIp: getTrustedClientIp(c, 'unknown'),
          userAgent: c.req.header('user-agent') ?? 'unknown',
          payload,
        },
        ...(conversion && claimKeys.length > 0
          ? {
              onCreated: async (tx, run) => {
                const claim = await claimOccurrence(tx, {
                  automationId: current.id,
                  owner: { orgId: current.orgId, partnerId: current.partnerId },
                  keys: claimKeys,
                  engine: 'legacy',
                  conversionId: conversion.id,
                  legacyRunId: run.id,
                  occurrenceAt: webhookOccurrenceInstant(timestampHeader),
                });
                if (!claim.ok) throw new OccurrenceClaimedError(claim.existing);
              },
            }
          : {}),
      });
    } catch (err) {
      if (err instanceof OccurrenceClaimedError) return 'claimed' as const;
      // No active target organization for a partner-wide automation (the
      // owner itself was checked above). A decision before any write, not a
      // failed statement, so the context stays healthy.
      if (err instanceof AutomationTenantInactiveError) return { tenantRefused: err.reason } as const;
      throw err;
    }
  }));

  if (admitted && typeof admitted === 'object' && 'tenantRefused' in admitted) {
    return refuseWebhookForTenant(c, automation, admitted.tenantRefused);
  }

  if (admitted === 'switched') {
    const { forwardLegacyWebhook } = await import('../services/flows/conversion/legacyWebhookForward');
    return (await forwardLegacyWebhook(c, automationId)) ?? c.json({ error: 'Automation not found' }, 404);
  }
  if (!admitted) {
    return c.json({ error: 'Automation not found' }, 404);
  }
  if (admitted === 'claimed' || admitted.reused) {
    // This delivery already started a run, here or on the flow side.
    return c.json({ error: 'Duplicate webhook delivery' }, 409);
  }
  const { run, targetDeviceIds } = admitted;

  // Enqueued only after the run committed: the worker reads it on another connection.
  try {
    await enqueueAutomationRun(run.id, targetDeviceIds);
  } catch (error) {
    // Same as the manual trigger: the sender is told that it did not start.
    console.error(`[automations] Failed to enqueue webhook-triggered run ${run.id}:`, error);
    captureException(error, undefined, { runId: run.id, automationId: automation.id });
    await runOutsideDbContext(() => withDbAccessContext(ownerContext, () =>
      db
        .update(automationRuns)
        .set({ status: 'failed', completedAt: new Date() })
        .where(and(eq(automationRuns.id, run.id), eq(automationRuns.status, 'running'))),
    )).catch((cleanupError: unknown) => {
      console.error(`[automations] Failed to mark unenqueued run ${run.id} failed:`, cleanupError);
      captureException(cleanupError, undefined, { runId: run.id, automationId: automation.id, stage: 'enqueue-cleanup' });
    });
    writeAuditEvent(c, {
      orgId: automation.orgId,
      ...webhookAuditPartner(automation),
      action: 'automation.trigger.webhook',
      resourceType: 'automation',
      resourceId: automation.id,
      resourceName: automation.name,
      actorType: 'system',
      details: { runId: run.id, devicesTargeted: targetDeviceIds.length, triggeredBy: 'webhook' },
      result: 'failure',
    });
    return c.json({ error: 'Failed to queue the automation run', runId: run.id }, 500);
  }

  // Webhook callers are anonymous (no auth user / no JWT), so writeRouteAudit's
  // auth-derived actor doesn't apply. Use writeAuditEvent directly with a
  // system actor: it records a non-user actor without touching auth context.
  writeAuditEvent(c, {
    orgId: automation.orgId,
    ...webhookAuditPartner(automation),
    action: 'automation.trigger.webhook',
    resourceType: 'automation',
    resourceId: automation.id,
    resourceName: automation.name,
    actorType: 'system',
    details: {
      runId: run.id,
      devicesTargeted: targetDeviceIds.length,
      triggeredBy: 'webhook',
    },
  });

  return c.json({
    accepted: true,
    run: {
      id: run.id,
      status: toRunStatus(run.status),
      devicesTargeted: run.devicesTargeted,
      startedAt: run.startedAt,
    },
  }, 202);
});
