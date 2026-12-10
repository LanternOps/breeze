/**
 * What an elevation approval for a high-risk remediation suggestion covers.
 *
 * A high-risk suggestion runs only with an approved elevation request. The
 * request records, when approval is asked for, a digest of everything that
 * decides what runs: the suggestion, its target device, its target type, its
 * risk tier (which decides the approval level), the script (body, language,
 * run-as account, timeout, parameter definitions and the identity and version
 * of every tenant variable it reads) or built-in action, and its parameters.
 * It also records what the approver is shown (`approvalRecord`), taken from
 * the same observation as the digest.
 *
 * Before running, the digest is recomputed and the run is refused when it
 * differs. For a script it is recomputed inside `executeScriptOnDevices`
 * (its `beforeDispatch` check), from the very script row and variable scope
 * that dispatch then uses, so nothing is read again after the check. A
 * built-in action is checked in the /execute gate from the row it dispatches.
 * The unattended act-mode resolver goes through the same
 * `validateRemediationExecutionApproval`.
 *
 * A variable's VALUE never enters the digest or the record: a variable is
 * pinned by id, version, secret flag and owner, and its version changes
 * whenever its value does.
 *
 * The digest and the record also carry the value of every parameter the
 * script will receive, whatever its source (the suggestion's own values,
 * definition defaults, tenant variables, device custom fields, built-in
 * device facts), resolved the way dispatch resolves them. A value that comes
 * from a tenant variable (secret or not) is withheld: it is bound by a keyed
 * digest and shown as a placeholder, as dispatch never stores such a value
 * either. A request whose parameters cannot be resolved for the device is
 * refused.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { canonicalizeScriptParameterDefinitions } from '@breeze/shared';
import { canonicalizeArguments, computeArgumentDigest } from '@breeze/shared/canonicalize';
import { db } from '../db';
import { devices, elevationAudit, elevationRequests, remediationSuggestions, scripts } from '../db/schema';
import { pinVariableReferences, type PinnedVariableReference } from './actionIntents/runScriptSnapshot';
import { PamActuationNotFoundError, requestPamCleanup } from './pamActuationLifecycle';
import { hmacFingerprint } from './secretCrypto';
import { sha256Content } from './scriptVersions';
import { loadBuiltinNameContext } from './sourcedParameterNames';
import {
  builtinNameContextNeeds,
  hasTenantVariableBoundParameters,
  resolveSourcedParameters,
  scriptNeedsVariableScope,
  type SourcedParameterDevice,
  type SourcedParameterNameContext,
} from './sourcedParameters';
import {
  loadTenantVariableScope,
  resolveForOrg,
  unreadableForOrg,
  type TenantVariableScope,
} from './tenantVariableResolution';

export type RemediationApprovalSubject = {
  id: string;
  targetType: string;
  scriptId: string | null;
  builtinAction?: string | null;
  riskTier?: string | null;
  parameters: unknown;
};

export type RemediationApprovalMatch = 'matches' | 'changed' | 'other_suggestion' | 'not_recorded';

const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/** The script fields that decide what runs. */
export type RemediationScriptMaterial = {
  contentDigest: string;
  language: string | null;
  runAs: string | null;
  timeoutSeconds: number | null;
  /** `scripts.parameters` through the shared canonical serializer (defaults and variable bindings included). */
  parameterDefinitions: string;
  /** Identity and version of each tenant variable the script reads, for the device's org. Never a value. */
  variables: PinnedVariableReference[];
  /** The value of every parameter the script will receive on this device (a keyed digest when withheld). */
  parameterValues: RemediationParameterValues;
};

/**
 * One parameter the script receives: its value, or, when the value comes
 * from a tenant variable (secret or not), a keyed digest of it.
 */
export type RemediationResolvedParameter =
  | { name: string; source: string; withheld: false; value: unknown }
  | { name: string; source: string; withheld: true; digest: string };

/** Sources whose values are never stored or shown, only bound by a keyed digest. */
const WITHHELD_SOURCES: ReadonlySet<string> = new Set(['tenantVariable', 'tenantSecret']);

const keyedDigest = (name: string, value: unknown): string =>
  hmacFingerprint(`remediation-approval-parameter\u0000${name}\u0000${JSON.stringify(value)}`);

/** The parameters the script receives, or why they cannot be resolved (keys only, never values). */
export type RemediationParameterValues =
  | { ok: true; values: RemediationResolvedParameter[] }
  | { ok: false; error: string };

/** Everything besides the script and variables that decides the parameter values on one device. */
export type RemediationParameterContext = {
  device: SourcedParameterDevice;
  names: SourcedParameterNameContext;
  /** The suggestion's parameters, as /execute hands them to dispatch. */
  callerParameters: Record<string, unknown>;
};

/** The suggestion's parameters as /execute hands them to dispatch. */
export function remediationCallerParameters(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

/** The script columns the material and the approver's record are built from. */
export type RemediationScriptRow = Pick<
  typeof scripts.$inferSelect,
  'id' | 'name' | 'orgId' | 'content' | 'language' | 'runAs' | 'timeoutSeconds' | 'parameters'
>;

/** One observation of what a script suggestion would run on one device. */
export type RemediationScriptObservation = {
  script: typeof scripts.$inferSelect;
  scope: TenantVariableScope;
  context: RemediationParameterContext;
};

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * The value of every parameter `script` receives on the device, resolved
 * exactly as `scriptDispatch` resolves them (same resolver, same inputs). A
 * value from a tenant variable is replaced by a keyed digest; it is never
 * returned.
 */
export function remediationParameterValues(
  script: RemediationScriptRow,
  scope: TenantVariableScope,
  context: RemediationParameterContext,
): RemediationParameterValues {
  const definitions = script.parameters;
  if (!Array.isArray(definitions) || definitions.length === 0) {
    // Dispatch sends the suggestion's parameters as they are.
    return {
      ok: true,
      values: Object.entries(context.callerParameters)
        .map(([name, value]) => ({ name, source: 'runtime', withheld: false as const, value }))
        .sort(byName),
    };
  }
  const bound = hasTenantVariableBoundParameters(definitions);
  const resolution = resolveSourcedParameters({
    definitions,
    callerParameters: context.callerParameters,
    device: context.device,
    names: context.names,
    variables: bound ? resolveForOrg(scope, context.device.orgId) : undefined,
    unreadableVariableKeys: bound ? unreadableForOrg(scope, context.device.orgId) : undefined,
    scriptOwnerScope: script.orgId === null ? 'partner' : 'organization',
  });
  if (!resolution.ok) return { ok: false, error: resolution.error };
  const sourceOf = new Map(resolution.bindings.map((binding) => [binding.key, binding.source as string]));
  const values: RemediationResolvedParameter[] = [
    ...Object.entries(resolution.parameters).map(([name, value]): RemediationResolvedParameter => {
      const source = sourceOf.get(name) ?? 'runtime';
      return WITHHELD_SOURCES.has(source)
        ? { name, source, withheld: true, digest: keyedDigest(name, value) }
        : { name, source, withheld: false, value };
    }),
    ...Object.entries(resolution.secretEnv).map(([name, value]): RemediationResolvedParameter => ({
      name, source: 'tenantSecret', withheld: true, digest: keyedDigest(name, value),
    })),
  ];
  return { ok: true, values: values.sort(byName) };
}

/** The material of `script` as it would run on the device, given the loaded variable scope. */
export function remediationScriptMaterial(
  script: RemediationScriptRow,
  scope: TenantVariableScope,
  context: RemediationParameterContext,
): RemediationScriptMaterial {
  const deviceOrgId = context.device.orgId;
  return {
    contentDigest: sha256Content(script.content),
    language: script.language ?? null,
    runAs: script.runAs ?? null,
    timeoutSeconds: script.timeoutSeconds ?? null,
    // An unparseable list is still pinned, by its raw form (same rule as the run-script snapshot).
    parameterDefinitions: canonicalizeScriptParameterDefinitions(script.parameters)
      ?? `unparseable:${JSON.stringify(script.parameters ?? null)}`,
    variables: pinVariableReferences(scope, [deviceOrgId], script.content, script.parameters),
    parameterValues: remediationParameterValues(script, scope, context),
  };
}

/** Whether any parameter of the script reads the device row or its org/site names. */
function readsDeviceFacts(definitions: unknown): boolean {
  return Array.isArray(definitions) && definitions.some((definition) => {
    const source = definition && typeof definition === 'object' ? (definition as { source?: unknown }).source : undefined;
    return source === 'deviceCustomField' || source === 'builtin';
  });
}

/**
 * Reads the script (not deleted) in the current DB context, loads the tenant
 * variables it reads for the device's org and the org/site names its
 * parameters read. The variable load opens its own short system context, so
 * call this where no long transaction is held when you can.
 */
export async function observeRemediationScript(
  scriptId: string | null,
  device: SourcedParameterDevice,
  callerParameters: Record<string, unknown>,
): Promise<RemediationScriptObservation | null> {
  if (!scriptId) return null;
  const [script] = await db
    .select()
    .from(scripts)
    .where(and(eq(scripts.id, scriptId), isNull(scripts.deletedAt)))
    .limit(1);
  if (!script) return null;
  const scope = await loadTenantVariableScope(scriptNeedsVariableScope(script) ? [device.orgId] : []);
  const needs = builtinNameContextNeeds(script.parameters);
  const names = needs.orgName || needs.siteName ? await loadBuiltinNameContext(script.parameters, device) : {};
  return { script, scope, context: { device, names, callerParameters } };
}

/** Digest of what running `suggestion` on `deviceId` with `script` would do. */
export function remediationApprovalDigest(
  suggestion: RemediationApprovalSubject,
  deviceId: string,
  script: RemediationScriptMaterial | null,
): string {
  return computeArgumentDigest(canonicalizeArguments({
    v: 3,
    suggestionId: suggestion.id,
    deviceId,
    targetType: suggestion.targetType,
    riskTier: suggestion.riskTier ?? null,
    scriptId: suggestion.scriptId ?? null,
    script: suggestion.targetType === 'script' ? script : null,
    builtinAction: suggestion.builtinAction ?? null,
    parameters: suggestion.parameters ?? {},
  }));
}

/** The digest from one observation (null observation: no script, or it is gone). */
export function remediationApprovalDigestFor(
  suggestion: RemediationApprovalSubject,
  deviceId: string,
  observation: RemediationScriptObservation | null,
): string {
  const material = observation
    ? remediationScriptMaterial(observation.script, observation.scope, observation.context)
    : null;
  return remediationApprovalDigest(suggestion, deviceId, material);
}

/**
 * Digest of what running this suggestion on this device would do, as of now.
 * The device row is read only when a parameter reads it; otherwise its
 * fields cannot change any value and the digest does not depend on them.
 */
export async function currentRemediationApprovalDigest(
  suggestion: RemediationApprovalSubject,
  deviceId: string,
  deviceOrgId: string,
): Promise<string> {
  if (suggestion.targetType !== 'script' || !suggestion.scriptId) {
    return remediationApprovalDigest(suggestion, deviceId, null);
  }
  const callerParameters = remediationCallerParameters(suggestion.parameters);
  const [script] = await db
    .select()
    .from(scripts)
    .where(and(eq(scripts.id, suggestion.scriptId), isNull(scripts.deletedAt)))
    .limit(1);
  if (!script) return remediationApprovalDigest(suggestion, deviceId, null);
  let device: SourcedParameterDevice = { id: deviceId, orgId: deviceOrgId, hostname: null, siteId: null, customFields: null };
  if (readsDeviceFacts(script.parameters)) {
    const [row] = await db
      .select({ id: devices.id, orgId: devices.orgId, hostname: devices.hostname, siteId: devices.siteId, customFields: devices.customFields })
      .from(devices)
      .where(and(eq(devices.id, deviceId), eq(devices.orgId, deviceOrgId)))
      .limit(1);
    if (!row) return remediationApprovalDigest(suggestion, deviceId, null);
    device = row;
  }
  const scope = await loadTenantVariableScope(scriptNeedsVariableScope(script) ? [deviceOrgId] : []);
  const needs = builtinNameContextNeeds(script.parameters);
  const names = needs.orgName || needs.siteName ? await loadBuiltinNameContext(script.parameters, device) : {};
  return remediationApprovalDigestFor(suggestion, deviceId, { script, scope, context: { device, names, callerParameters } });
}

/** Whether two parameter sets differ once key order is ignored. */
export function remediationParametersChanged(before: unknown, after: unknown): boolean {
  return canonicalizeArguments({ parameters: before ?? {} }) !== canonicalizeArguments({ parameters: after ?? {} });
}

/** Compares the digest an elevation request recorded with the current one. */
export function remediationApprovalMatch(
  elevationMetadata: unknown,
  suggestionId: string,
  currentDigest: string,
): RemediationApprovalMatch {
  if (!elevationMetadata || typeof elevationMetadata !== 'object' || Array.isArray(elevationMetadata)) {
    return 'not_recorded';
  }
  const metadata = elevationMetadata as Record<string, unknown>;
  if (metadata.remediationSuggestionId !== suggestionId) return 'other_suggestion';
  const recorded = metadata.remediationApprovalDigest;
  if (typeof recorded !== 'string' || !DIGEST_PATTERN.test(recorded)) return 'not_recorded';
  return recorded === currentDigest ? 'matches' : 'changed';
}

/** The refusal text for each non-matching state, or null when the approval covers the run. */
export function remediationApprovalError(match: RemediationApprovalMatch): string | null {
  switch (match) {
    case 'matches':
      return null;
    case 'changed':
      return 'The suggestion, its script or a variable the script reads changed after approval was requested; request approval again';
    case 'other_suggestion':
      return 'The elevation request was made for a different suggestion; request approval again';
    case 'not_recorded':
      return 'The elevation request does not record what it approves; request approval again';
  }
}

// ---------------------------------------------------------------------------
// What the approver is shown
// ---------------------------------------------------------------------------

/** One variable as the approver sees it: which one, and which version. Never a value. */
export type RemediationApprovalVariable = {
  key: string;
  state: PinnedVariableReference['state'];
  version: number | null;
  isSecret: boolean | null;
};

/** What the approval covers, as recorded when approval was requested (`metadata.approvalRecord`). */
export type RemediationApprovalRecord = {
  deviceId: string;
  deviceHostname: string | null;
  targetType: string;
  scriptId: string | null;
  scriptName: string | null;
  scriptLanguage: string | null;
  runAs: string | null;
  timeoutSeconds: number | null;
  builtinAction: string | null;
  riskTier: string | null;
  parameters: unknown;
  variables: RemediationApprovalVariable[];
  /** Every parameter the script receives, with its source; a withheld one shows no value. */
  parameterValues: RemediationApprovalParameterValue[];
};

/** One parameter value as the approver sees it. `value` is null when withheld (it comes from a tenant variable). */
export type RemediationApprovalParameterValue = {
  name: string;
  source: string;
  withheld: boolean;
  value: unknown;
};

/** Builds the record from the same observation the digest was taken from. */
export function remediationApprovalRecord(
  suggestion: RemediationApprovalSubject,
  device: { deviceId: string; deviceHostname: string | null },
  script: RemediationScriptRow | null,
  material: RemediationScriptMaterial | null,
): RemediationApprovalRecord {
  const isScript = suggestion.targetType === 'script';
  return {
    deviceId: device.deviceId,
    deviceHostname: device.deviceHostname,
    targetType: suggestion.targetType,
    scriptId: suggestion.scriptId ?? null,
    scriptName: isScript ? script?.name ?? null : null,
    scriptLanguage: isScript ? material?.language ?? null : null,
    runAs: isScript ? material?.runAs ?? null : null,
    timeoutSeconds: isScript ? material?.timeoutSeconds ?? null : null,
    builtinAction: suggestion.builtinAction ?? null,
    riskTier: suggestion.riskTier ?? null,
    parameters: suggestion.parameters ?? {},
    variables: (isScript ? material?.variables ?? [] : []).map((reference) => ({
      key: reference.key,
      state: reference.state,
      version: reference.version ?? null,
      isSecret: reference.isSecret ?? null,
    })),
    parameterValues: isScript && material?.parameterValues.ok
      ? material.parameterValues.values.map((parameter) => ({
        name: parameter.name,
        source: parameter.source,
        withheld: parameter.withheld,
        value: parameter.withheld ? null : parameter.value,
      }))
      : [],
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const numberOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** Reads the approver's record back from elevation metadata; null for any other elevation. */
export function remediationApprovalDisplay(metadata: unknown): RemediationApprovalRecord | null {
  if (!isPlainObject(metadata) || metadata.triggerSource !== 'remediation_suggestion') return null;
  const record = metadata.approvalRecord;
  if (!isPlainObject(record) || typeof record.deviceId !== 'string' || typeof record.targetType !== 'string') return null;
  const variables = Array.isArray(record.variables) ? record.variables : [];
  return {
    deviceId: record.deviceId,
    deviceHostname: stringOrNull(record.deviceHostname),
    targetType: record.targetType,
    scriptId: stringOrNull(record.scriptId),
    scriptName: stringOrNull(record.scriptName),
    scriptLanguage: stringOrNull(record.scriptLanguage),
    runAs: stringOrNull(record.runAs),
    timeoutSeconds: numberOrNull(record.timeoutSeconds),
    builtinAction: stringOrNull(record.builtinAction),
    riskTier: stringOrNull(record.riskTier),
    parameters: isPlainObject(record.parameters) ? record.parameters : {},
    variables: variables.filter(isPlainObject).flatMap((variable) => {
      if (typeof variable.key !== 'string') return [];
      const state = variable.state === 'present' || variable.state === 'absent' || variable.state === 'unreadable'
        ? variable.state
        : 'absent';
      return [{
        key: variable.key,
        state,
        version: numberOrNull(variable.version),
        isSecret: typeof variable.isSecret === 'boolean' ? variable.isSecret : null,
      }];
    }),
    parameterValues: (Array.isArray(record.parameterValues) ? record.parameterValues : [])
      .filter(isPlainObject)
      .flatMap((parameter) => {
        if (typeof parameter.name !== 'string' || typeof parameter.source !== 'string') return [];
        const withheld = parameter.withheld === true || WITHHELD_SOURCES.has(parameter.source);
        return [{ name: parameter.name, source: parameter.source, withheld, value: withheld ? null : parameter.value ?? null }];
      }),
  };
}

/**
 * Whether a recorded remediation request still covers what would run now
 * (the suggestion, its script, the variables and parameter values), so the
 * approver can see a request that no longer matches before deciding. Null for
 * an elevation that is not a recorded remediation request. Reads in the
 * caller's DB context; execution still re-checks at dispatch.
 */
export async function remediationApprovalLiveMatch(metadata: unknown, orgId: string): Promise<boolean | null> {
  const record = remediationApprovalDisplay(metadata);
  if (!record || !isPlainObject(metadata) || typeof metadata.remediationSuggestionId !== 'string') return null;
  const [suggestion] = await db
    .select()
    .from(remediationSuggestions)
    .where(and(eq(remediationSuggestions.id, metadata.remediationSuggestionId), eq(remediationSuggestions.orgId, orgId)))
    .limit(1);
  if (!suggestion) return false;
  const digest = await currentRemediationApprovalDigest(suggestion, record.deviceId, suggestion.orgId);
  return remediationApprovalMatch(metadata, suggestion.id, digest) === 'matches';
}

// ---------------------------------------------------------------------------
// Cancelling an elevation that no longer covers its suggestion
// ---------------------------------------------------------------------------

/** Statuses a stale remediation elevation is cancelled from. `actuating` is left to PAM's own revoke. */
const CANCELLABLE_STATUSES = ['pending', 'approved', 'auto_approved'] as const;

export type CancelStaleRemediationElevationInput = {
  elevationRequestId: string;
  orgId: string;
  suggestionId: string;
  reason: 'suggestion_changed' | 'superseded' | 'no_longer_matches';
  /** The user whose action caused the cancellation; null only when no user did. */
  actorUserId: string | null;
};

const CANCEL_REASON_TEXT: Record<CancelStaleRemediationElevationInput['reason'], string> = {
  suggestion_changed: 'The remediation suggestion was edited after approval was requested',
  superseded: 'A new approval request for the remediation suggestion replaced this one',
  no_longer_matches: 'The remediation suggestion, its script or a variable it reads changed after approval was requested',
};

/**
 * Cancels (status `revoked`) an elevation that was requested for this
 * remediation suggestion and no longer covers it, so it cannot be approved
 * or consumed later. Only an elevation whose metadata names this suggestion
 * is touched, and only while it is pending or approved and not yet acting on
 * the device. Returns whether a row was cancelled.
 */
export async function cancelStaleRemediationElevation(input: CancelStaleRemediationElevationInput): Promise<boolean> {
  const now = new Date();
  const reasonText = CANCEL_REASON_TEXT[input.reason];
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: elevationRequests.id, status: elevationRequests.status })
      .from(elevationRequests)
      .where(and(
        eq(elevationRequests.id, input.elevationRequestId),
        eq(elevationRequests.orgId, input.orgId),
        sql`${elevationRequests.metadata}->>'remediationSuggestionId' = ${input.suggestionId}`,
      ))
      .limit(1)
      .for('update');
    if (!row || !(CANCELLABLE_STATUSES as readonly string[]).includes(row.status)) return false;

    const updated = await tx
      .update(elevationRequests)
      .set({ status: 'revoked', revokedAt: now, revokedReason: reasonText, revokedByUserId: input.actorUserId, updatedAt: now })
      .where(and(
        eq(elevationRequests.id, row.id),
        inArray(elevationRequests.status, [...CANCELLABLE_STATUSES]),
      ))
      .returning({ id: elevationRequests.id });
    if (updated.length === 0) return false;

    await tx.insert(elevationAudit).values({
      orgId: input.orgId,
      elevationRequestId: row.id,
      eventType: 'revoked',
      actor: input.actorUserId ? 'technician' : 'system',
      actorUserId: input.actorUserId,
      details: { reason: input.reason, remediationSuggestionId: input.suggestionId },
      occurredAt: now,
    });

    // An approved request has an actuation intent; move it to cleanup, as PAM's revoke does.
    if (row.status !== 'pending') {
      try {
        await requestPamCleanup(tx, { elevationRequestId: row.id, cause: 'revoked' });
      } catch (err) {
        if (!(err instanceof PamActuationNotFoundError)) throw err;
      }
    }
    return true;
  });
}
