import { and, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { db, hasDbAccessContext, withDbTransaction, withSystemDbAccessContext } from '../db';
import {
  automationPolicies,
  automationPolicyCompliance,
  automationRuns,
  automations,
  configPolicyComplianceRules,
  deviceDisks,
  deviceSoftware,
  devices,
  organizations,
  softwareInventory,
} from '../db/schema';
import { publishEvent } from './eventBus';
import { loadDeviceConfigStateRows, loadDeviceRegistryStateRows } from './devicePolicyState';
import { DEVICE_POLICY_STATE_ROW_LIMIT } from '../routes/agents/policyStateLimits';
import { captureException } from './sentry';
import {
  resolveComplianceRulesForDevice,
  scanDueComplianceChecks,
} from './featureConfigResolver';
import { isManagedAutomation } from './aiAgents/managedAutomation';
import { deviceTenantAcceptsAutomationWork } from './tenantWorkEligibility';
import { isAllowedPolicyConfigProbe, isAllowedPolicyRegistryProbe } from '../routes/agents/policyProbeSafety';
import {
  MAX_POLICY_STATE_PROBES_PER_ORG,
  loadCollectedPolicyStateProbes,
  policyConfigProbeKey,
  policyRegistryProbeKey,
  type CollectedPolicyStateProbes,
} from './policyStateProbes';
import { canReadPartnerWideRows, type PartnerWideReadAuth } from './partnerWideAccess';
import { createExecutionTargetScan, auditRefusedExecutionGroups, type ExecutionTargetScan } from './executionTargetGating';
import { readExecutionGroupMembers } from './executionGroupMembers';
import { writeAuditEvent, requestLikeFromSnapshot } from './auditEvents';
import { sqlTextArray } from '../db/sqlValues';
import { pgErrorCode } from '../utils/pgErrors';
import { notHoldingOrgCondition, notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
import { targetDeviceIncarnationsSql } from './automationRunTargetIncarnations';
import { comparePolicyRegistryValueMatchKey, isSecretPolicyRegistryValue } from '../routes/agents/policyProbeSafety';
import { machineWideSoftware } from './softwareInventoryScope';

// `pending` (#12130): no rule failed, but at least one rule could not be
// assessed because its value is not collected. It raises no violation and runs
// no remediation.
export type EvaluationStatus = 'compliant' | 'non_compliant' | 'pending' | 'error';

type PolicyRow = typeof automationPolicies.$inferSelect;

type TargetDevice = {
  id: string;
  // The device's own org — for an org-owned policy this equals policy.orgId;
  // for a partner-wide policy (#2129) it varies per device and is what child
  // rows, events, and remediation lookups must be scoped to.
  orgId: string;
  hostname: string;
  osType: string;
  osVersion: string;
};

export type PolicyEvaluationResult = {
  deviceId: string;
  hostname: string;
  status: EvaluationStatus;
  previousStatus: string | null;
  remediationRunId?: string | null;
};

export type PolicyEvaluationResponse = {
  message: string;
  policyId: string;
  devicesEvaluated: number;
  results: PolicyEvaluationResult[];
  summary: {
    compliant: number;
    non_compliant: number;
  };
  evaluatedAt: string;
};

type EvaluatePolicyOptions = {
  source?: string;
  requestRemediation?: boolean;
  /**
   * Identity of the requesting caller when evaluatePolicy runs inside a
   * request (POST /policies/:id/evaluate). Partner-wide remediation
   * automations (org_id NULL) are reachable only for system scope or the
   * owning partner's own partner-scoped token; an org token carries a
   * partnerId, and the partner-wide SELECT branch on `automations` makes those
   * rows readable from an org RLS context as well, so the app-layer gate IS
   * the access check (#4952).
   *
   * Omitted on the background/worker path (policyEvaluationWorker), which is
   * genuinely system-scoped.
   */
  auth?: PartnerWideReadAuth | null;
  /**
   * #7347 — record remediation runs instead of enqueueing them; the result then
   * carries an `afterCommit` that enqueues them. For a caller whose transaction
   * stays open after this returns (policyEvaluationWorker): each run row is
   * INSERTed through that transaction and the execute-run worker reads it on
   * its own connection, so the job must not exist until the row commits. The
   * caller runs `afterCommit` once its transaction has committed.
   */
  deferEnqueue?: boolean;
};

/**
 * #7347 — remediation runs whose `execute-run` enqueue waits for the caller's
 * transaction to commit (`deferEnqueue`). Enqueued inside it, a fast worker
 * finds no run and throws `Automation run not found`, and a rollback leaves a
 * job for a run that never existed.
 */
export type DeferredRemediationEnqueues = Array<{ runId: string; deviceId: string }>;

/** What an evaluation hands back under `deferEnqueue`; run it after commit. */
export type RemediationAfterCommit = { afterCommit?: () => Promise<void> };

/**
 * A policy.* event whose publish waits for the caller's transaction to commit
 * (`evaluatePolicy` and `scanAndEvaluateConfigPolicyCompliance` under
 * `deferEnqueue`; the scheduled `scanAndEvaluateConfigPolicyComplianceInBatches`
 * buffers each batch's and hands them on after that batch commits). publishEvent delivers the policy-alert-bridge on its own
 * connection, and the bridge acts on the persisted automation_policy_compliance
 * row. Published inside the evaluation's transaction, it could not see that
 * row: the first failing configuration-policy check logged "no persisted
 * compliance row … not alerting", and every later check (config or automation
 * policy) was judged on the previous evaluation's status, so a compliant →
 * failing transition raised nothing.
 */
export type DeferredPolicyEvent = {
  type: 'policy.evaluated' | 'policy.violation' | 'policy.compliant' | 'policy.remediation.triggered' | 'policy.not_assessed';
  orgId: string;
  payload: Record<string, unknown>;
  source: string;
};

/** Publishes in order. Never rejects: one failed publish is logged and the rest still go out. */
async function publishPolicyEventsInOrder(events: DeferredPolicyEvent[]): Promise<void> {
  for (const event of events) {
    try {
      await publishEvent(event.type, event.orgId, event.payload, event.source);
    } catch (error) {
      console.error(`[PolicyEvaluation] Failed to publish ${event.type} (${event.source}):`, error);
    }
  }
}

/** Enqueue now, or record the run for the caller's `afterCommit` (#7347). */
async function enqueueRemediationRun(
  runId: string,
  deviceId: string,
  deferred?: DeferredRemediationEnqueues,
): Promise<void> {
  if (deferred) {
    deferred.push({ runId, deviceId });
    return;
  }
  // Dynamically imported so this service does not pull the BullMQ worker graph
  // in at module load — same pattern as drExecutionService.ts:300.
  const { enqueueAutomationRun } = await import('../jobs/automationWorker');
  await enqueueAutomationRun(runId, [deviceId]);
}

/**
 * #7347 — the continuation for runs recorded under `deferEnqueue`. MUST run
 * after the caller's transaction commits, with no ambient context. It never
 * rejects: a run whose enqueue fails is already committed `running`, and nothing
 * reaps a run that no job will ever execute, so it is failed on the spot and the
 * remaining runs still go out. Rethrowing instead would fail the evaluation job,
 * and a retry would re-evaluate and mint a second run for every device whose
 * first run was already enqueued.
 */
function remediationAfterCommit(deferred: DeferredRemediationEnqueues): (() => Promise<void>) | undefined {
  if (deferred.length === 0) return undefined;
  return async () => {
    const { enqueueAutomationRun } = await import('../jobs/automationWorker');
    for (const { runId, deviceId } of deferred) {
      try {
        await enqueueAutomationRun(runId, [deviceId]);
      } catch (error) {
        console.error(`[PolicyEvaluation] Failed to enqueue remediation run ${runId} after commit:`, error);
        captureException(error, undefined, { runId, deviceId });
        await withSystemDbAccessContext(() =>
          db
            .update(automationRuns)
            .set({ status: 'failed', completedAt: new Date() })
            .where(and(eq(automationRuns.id, runId), eq(automationRuns.status, 'running'))),
        ).catch((cleanupError: unknown) => {
          console.error(`[PolicyEvaluation] Failed to mark unenqueued remediation run ${runId} failed:`, cleanupError);
        });
      }
    }
  };
}

type TargetConfig = {
  targetType?: string;
  targetIds?: string[];
  deviceIds?: string[];
  siteIds?: string[];
  groupIds?: string[];
  tags?: string[];
};

type ParsedRule = {
  type: string;
  raw: Record<string, unknown>;
};

type ParsedRulesResult = {
  rules: ParsedRule[];
  inputHadArray: boolean;
  inputLength: number;
  invalidCount: number;
};

type InstalledSoftwareRecord = {
  name: string;
  version: string | null;
};

type DiskRecord = {
  mountPoint: string;
  device: string | null;
  freeGb: number;
};

type RegistryStateRecord = {
  registryPath: string;
  valueName: string;
  valueData: string | null;
  valueType: string | null;
  /** valueData is only the start of a longer reported value. */
  valueTruncated?: boolean;
};

type ConfigStateRecord = {
  filePath: string;
  configKey: string;
  configValue: string | null;
  /** configValue is only the start of a longer reported value. */
  valueTruncated?: boolean;
};

type RuleEvaluationDetail = {
  ruleType: string;
  /**
   * `null` = not assessed (#12130): the value the rule checks is not collected
   * from this org's devices, so there is no evidence either way. Readers that
   * list failures match `passed === false` and skip it.
   */
  passed: boolean | null;
  message: string;
  data?: Record<string, unknown>;
};

/** What a registry_check / config_check found (#11976, #12130). */
type StateRuleOutcome = 'matched' | 'mismatched' | 'not_found' | 'not_collected' | 'value_truncated' | 'value_withheld';

/**
 * The device reported a value longer than the server stores
 * (routes/agents/policyStateLimits.ts), so only its start is held and a rule
 * that compares it cannot be decided either way: not assessed.
 */
function truncatedValueDetail(ruleType: string, target: string, data: Record<string, unknown>): RuleEvaluationDetail {
  return {
    ruleType,
    passed: null,
    message: `Not assessed: the value of ${target} is longer than the server stores, so it cannot be compared.`,
    data: { ...data, reason: 'value_truncated' },
  };
}

/**
 * #12130: a rule whose value is not on the org's probe list, so it was never
 * read. `reason` says which case it is: `probe_cap` (the location is
 * collectable but the per-org list is full; it clears when rules are removed)
 * or `not_collectable` (the agent never reads this location: a permanent
 * authoring error to fix in the rule).
 */
function notCollectedDetail(
  ruleType: string,
  target: string,
  collectable: boolean,
  data: Record<string, unknown>,
): RuleEvaluationDetail {
  return {
    ruleType,
    passed: null,
    message: collectable
      ? `Not assessed: ${target} is not collected because this organization's compliance probe list is full `
        + `(${MAX_POLICY_STATE_PROBES_PER_ORG} per kind). Remove unused rules to bring it under the limit.`
      : `Not assessed: ${target} is not a location the agent collects for compliance checks. Change the rule's path or key.`,
    data: { ...data, reason: collectable ? 'probe_cap' : 'not_collectable' },
  };
}

type DeviceEvaluationContext = {
  device: TargetDevice;
  software: InstalledSoftwareRecord[];
  disks: DiskRecord[];
  registryState: RegistryStateRecord[];
  configState: ConfigStateRecord[];
  /**
   * The registry/config probes the device's org is sent (#12130). A
   * registry_check or config_check whose probe is not in it was never read and
   * is not assessed. Absent = treat every rule as collected (debug helper only;
   * both evaluation entry points always set it).
   */
  collectedProbes?: CollectedPolicyStateProbes;
  /**
   * The device holds more registry/config rows than evaluation reads
   * (DEVICE_POLICY_STATE_ROW_LIMIT, newest kept): a value missing from
   * `registryState`/`configState` may still be stored, so it is not assessed.
   */
  registryStateCut?: boolean;
  configStateCut?: boolean;
};

/** A value missing from the rows read of a device whose rows were cut. */
function stateRowsCutDetail(ruleType: string, target: string, data: Record<string, unknown>): RuleEvaluationDetail {
  return {
    ruleType,
    passed: null,
    message: `Not assessed: ${target} was not among the values read for this device, which holds more stored values `
      + `than are read for an evaluation (${DEVICE_POLICY_STATE_ROW_LIMIT}). It is assessed after the device next reports its full set.`,
    data: { ...data, reason: 'state_rows_cut' },
  };
}

type DeviceRuleEvaluation = {
  passed: boolean;
  /** No rule failed, but at least one was not assessed (#12130). */
  notAssessed: boolean;
  details: RuleEvaluationDetail[];
};

type VersionOperator = 'any' | 'exact' | 'minimum' | 'maximum';

// ─── Compliance-row upserts (#4122) ─────────────────────────────────────────
//
// Both compliance shapes used to be written with a non-atomic select-then-
// insert against a table that had no uniqueness at all, so two concurrent
// evaluations of the same policy each saw "no row" and each inserted. The
// duplicates then fed `policyAlertBridge`'s reconcile guard and the next
// evaluation's own read, which picked an arbitrary one of them.
//
// Migration 2026-09-29-100000 adds the two PARTIAL unique indexes these
// builders arbitrate on. Postgres only infers a partial index as an ON CONFLICT
// arbiter when the statement's inference predicate implies the index predicate,
// so each `targetWhere` below must stay byte-for-byte equivalent to its index's
// `WHERE`. Getting it wrong is loud, not silent: `42P10 there is no unique or
// exclusion constraint matching the ON CONFLICT specification`.
//
// `remediationAttempts` is deliberately absent from every SET list — it is a
// counter owned by the remediation path and a re-evaluation must not reset it.
// This matches the UPDATE these upserts replace.
//
// Both builders are exported so `policyEvaluationService.upsertSql.test.ts` can
// assert the COMPILED SQL. A call-shape assertion against a mocked `db` would
// stay green with the wrong conflict target, which is the whole bug class here.

type ComplianceUpsertDetails = Record<string, unknown>;

export function buildPolicyComplianceUpsert(input: {
  policyId: string;
  deviceId: string;
  status: EvaluationStatus;
  details: ComplianceUpsertDetails;
  checkedAt: Date;
}) {
  const mutable = {
    status: input.status,
    details: input.details,
    lastCheckedAt: input.checkedAt,
    updatedAt: input.checkedAt,
  };
  return db
    .insert(automationPolicyCompliance)
    .values({
      policyId: input.policyId,
      deviceId: input.deviceId,
      ...mutable,
    })
    .onConflictDoUpdate({
      // Mirrors `apc_policy_device_uq`.
      target: [automationPolicyCompliance.policyId, automationPolicyCompliance.deviceId],
      targetWhere: isNotNull(automationPolicyCompliance.policyId),
      set: mutable,
    });
}

export function buildConfigPolicyComplianceUpsert(input: {
  configPolicyId: string;
  configItemName: string;
  deviceId: string;
  status: EvaluationStatus;
  details: ComplianceUpsertDetails;
  checkedAt: Date;
}) {
  const mutable = {
    status: input.status,
    details: input.details,
    lastCheckedAt: input.checkedAt,
    updatedAt: input.checkedAt,
  };
  return db
    .insert(automationPolicyCompliance)
    .values({
      // Explicitly NULL: this row lives on the config-policy axis, and a
      // non-null policy_id here would also land it in `apc_policy_device_uq`.
      policyId: null,
      configPolicyId: input.configPolicyId,
      configItemName: input.configItemName,
      deviceId: input.deviceId,
      ...mutable,
    })
    .onConflictDoUpdate({
      // Mirrors `apc_config_policy_item_device_uq`.
      target: [
        automationPolicyCompliance.configPolicyId,
        automationPolicyCompliance.configItemName,
        automationPolicyCompliance.deviceId,
      ],
      targetWhere: and(
        isNotNull(automationPolicyCompliance.configPolicyId),
        isNotNull(automationPolicyCompliance.configItemName),
      ),
      set: mutable,
    });
}

export type RuleEvaluationDebugInput = {
  device: {
    osType: string;
    osVersion: string;
  };
  software?: Array<{
    name: string;
    version: string | null;
  }>;
  disks?: Array<{
    mountPoint: string;
    device: string | null;
    freeGb: number;
  }>;
  registryState?: Array<{
    registryPath: string;
    valueName: string;
    valueData: string | null;
    valueType: string | null;
    valueTruncated?: boolean;
  }>;
  configState?: Array<{
    filePath: string;
    configKey: string;
    configValue: string | null;
    valueTruncated?: boolean;
  }>;
  registryStateCut?: boolean;
  configStateCut?: boolean;
};

export type RuleEvaluationDebugOutput = {
  passed: boolean;
  details: Array<{
    ruleType: string;
    passed: boolean | null;
    message: string;
    data?: Record<string, unknown>;
  }>;
};

function sanitizeUuidList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function normalizeTargetConfig(targets: unknown): TargetConfig {
  if (!targets || typeof targets !== 'object') {
    return {};
  }

  const raw = targets as Record<string, unknown>;
  const targetType = typeof raw.targetType === 'string' ? raw.targetType : undefined;
  const targetIds = sanitizeUuidList(raw.targetIds);
  const deviceIds = sanitizeUuidList(raw.deviceIds);
  const siteIds = sanitizeUuidList(raw.siteIds);
  const groupIds = sanitizeUuidList(raw.groupIds);
  const tags = sanitizeUuidList(raw.tags);

  return {
    targetType,
    targetIds,
    deviceIds: deviceIds.length > 0 ? deviceIds : targetType === 'devices' ? targetIds : [],
    siteIds: siteIds.length > 0 ? siteIds : targetType === 'sites' ? targetIds : [],
    groupIds: groupIds.length > 0 ? groupIds : targetType === 'groups' ? targetIds : [],
    tags: tags.length > 0 ? tags : targetType === 'tags' ? targetIds : [],
  };
}

/**
 * Which branch of resolveTargetDevices picks the devices. The first non-empty
 * list wins, so `{ deviceIds, tags }` targets the devices, not the tags.
 * evaluatePolicy keys the observe-only rule for tag targets off this same
 * function, so the two cannot disagree about what a policy targets.
 */
type TargetKind = 'devices' | 'sites' | 'groups' | 'tags' | 'all';

function targetKindOf(targets: TargetConfig): TargetKind {
  if (targets.deviceIds && targets.deviceIds.length > 0) return 'devices';
  if (targets.siteIds && targets.siteIds.length > 0) return 'sites';
  if (targets.groupIds && targets.groupIds.length > 0) return 'groups';
  if (targets.tags && targets.tags.length > 0) return 'tags';
  return 'all';
}

function parsePolicyRules(rules: unknown): ParsedRulesResult {
  if (!Array.isArray(rules)) {
    return {
      rules: [],
      inputHadArray: false,
      inputLength: 0,
      invalidCount: 0,
    };
  }

  const parsedRules: ParsedRule[] = [];
  let invalidCount = 0;

  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') {
      invalidCount += 1;
      continue;
    }

    const typedRule = rule as Record<string, unknown>;
    const typeValue = typeof typedRule.type === 'string'
      ? typedRule.type
      : typeof typedRule.name === 'string'
        ? typedRule.name
        : null;

    const type = typeValue?.trim();
    if (!type) {
      invalidCount += 1;
      continue;
    }

    parsedRules.push({ type, raw: typedRule });
  }

  return {
    rules: parsedRules,
    inputHadArray: true,
    inputLength: rules.length,
    invalidCount,
  };
}

function readString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }

  return null;
}

function normalizeComparable(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeRegistryPath(path: string): string {
  return path.trim().replace(/[\\/]+/g, '\\').toLowerCase();
}

function normalizeConfigPath(path: string): string {
  return path.trim().replace(/\/+/g, '/').toLowerCase();
}

function softwareNameMatches(installedName: string, expectedName: string): boolean {
  const installed = normalizeComparable(installedName);
  const expected = normalizeComparable(expectedName);

  return installed === expected || installed.includes(expected) || expected.includes(installed);
}

function compareVersionTokens(left: string, right: string): number {
  const leftIsNumeric = /^\d+$/.test(left);
  const rightIsNumeric = /^\d+$/.test(right);

  if (leftIsNumeric && rightIsNumeric) {
    const leftNumber = Number.parseInt(left, 10);
    const rightNumber = Number.parseInt(right, 10);
    if (leftNumber > rightNumber) return 1;
    if (leftNumber < rightNumber) return -1;
    return 0;
  }

  return left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
}

function compareVersions(leftVersion: string, rightVersion: string): number {
  const leftTokens = leftVersion.split(/[^0-9a-zA-Z]+/).filter((token) => token.length > 0);
  const rightTokens = rightVersion.split(/[^0-9a-zA-Z]+/).filter((token) => token.length > 0);
  const maxLength = Math.max(leftTokens.length, rightTokens.length);

  for (let index = 0; index < maxLength; index += 1) {
    const leftToken = leftTokens[index] ?? '0';
    const rightToken = rightTokens[index] ?? '0';
    const tokenComparison = compareVersionTokens(leftToken, rightToken);

    if (tokenComparison > 0) {
      return 1;
    }
    if (tokenComparison < 0) {
      return -1;
    }
  }

  return 0;
}

function matchesVersionRequirement(
  installedVersion: string | null,
  requiredVersion: string | null,
  operator: VersionOperator
): boolean {
  if (operator === 'any') {
    return true;
  }

  if (!requiredVersion || !installedVersion) {
    return false;
  }

  const comparison = compareVersions(installedVersion, requiredVersion);

  if (operator === 'exact') {
    return comparison === 0;
  }
  if (operator === 'minimum') {
    return comparison >= 0;
  }
  if (operator === 'maximum') {
    return comparison <= 0;
  }
  return false;
}

export function __compareVersions(leftVersion: string, rightVersion: string): number {
  return compareVersions(leftVersion, rightVersion);
}

export function __matchesVersionRequirement(
  installedVersion: string | null,
  requiredVersion: string | null,
  operator: 'any' | 'exact' | 'minimum' | 'maximum'
): boolean {
  return matchesVersionRequirement(installedVersion, requiredVersion, operator);
}

function evaluateRequiredSoftwareRule(
  rule: ParsedRule,
  context: DeviceEvaluationContext
): RuleEvaluationDetail {
  const softwareName = readString(rule.raw.softwareName);
  if (!softwareName) {
    return {
      ruleType: rule.type,
      passed: false,
      message: 'Required software rule is missing softwareName.',
    };
  }

  const matchingSoftware = context.software.filter((entry) =>
    softwareNameMatches(entry.name, softwareName)
  );

  if (matchingSoftware.length === 0) {
    return {
      ruleType: rule.type,
      passed: false,
      message: `Required software "${softwareName}" is not installed.`,
    };
  }

  const operatorValue = readString(rule.raw.versionOperator)?.toLowerCase();
  const versionOperator: VersionOperator = operatorValue === 'exact' || operatorValue === 'eq'
    ? 'exact'
    : operatorValue === 'minimum' || operatorValue === 'gte' || operatorValue === 'gt'
      ? 'minimum'
      : operatorValue === 'maximum' || operatorValue === 'lte'
        ? 'maximum'
        : 'any';

  const requiredVersion = readString(rule.raw.softwareVersion);
  if (versionOperator !== 'any' && !requiredVersion) {
    return {
      ruleType: rule.type,
      passed: false,
      message: `Version operator "${versionOperator}" requires softwareVersion.`,
      data: { softwareName },
    };
  }

  const matchingByVersion = matchingSoftware.filter((entry) =>
    matchesVersionRequirement(entry.version, requiredVersion, versionOperator)
  );

  if (matchingByVersion.length === 0) {
    return {
      ruleType: rule.type,
      passed: false,
      message: `Installed versions for "${softwareName}" do not satisfy ${versionOperator} ${requiredVersion ?? ''}.`,
      data: {
        softwareName,
        installedVersions: matchingSoftware.map((entry) => entry.version ?? 'unknown'),
        requiredVersion,
        versionOperator,
      },
    };
  }

  return {
    ruleType: rule.type,
    passed: true,
    message: `Required software "${softwareName}" is installed.`,
  };
}

function evaluateProhibitedSoftwareRule(
  rule: ParsedRule,
  context: DeviceEvaluationContext
): RuleEvaluationDetail {
  const softwareName = readString(rule.raw.prohibitedName ?? rule.raw.softwareName);
  if (!softwareName) {
    return {
      ruleType: rule.type,
      passed: false,
      message: 'Prohibited software rule is missing prohibitedName.',
    };
  }

  const matchingSoftware = context.software.filter((entry) =>
    softwareNameMatches(entry.name, softwareName)
  );

  if (matchingSoftware.length === 0) {
    return {
      ruleType: rule.type,
      passed: true,
      message: `Prohibited software "${softwareName}" is not installed.`,
    };
  }

  return {
    ruleType: rule.type,
    passed: false,
    message: `Prohibited software "${softwareName}" is installed.`,
    data: {
      installedVersions: matchingSoftware.map((entry) => entry.version ?? 'unknown'),
    },
  };
}

function diskMatchesPath(disk: DiskRecord, path: string): boolean {
  const normalizedPath = normalizeComparable(path);
  const mountPoint = normalizeComparable(disk.mountPoint);
  const devicePath = disk.device ? normalizeComparable(disk.device) : '';

  return mountPoint === normalizedPath
    || mountPoint.includes(normalizedPath)
    || normalizedPath.includes(mountPoint)
    || (devicePath.length > 0 && (
      devicePath === normalizedPath
      || devicePath.includes(normalizedPath)
      || normalizedPath.includes(devicePath)
    ));
}

function evaluateDiskSpaceRule(
  rule: ParsedRule,
  context: DeviceEvaluationContext
): RuleEvaluationDetail {
  const minimumFreeGb = readNumber(rule.raw.minGb ?? rule.raw.diskSpaceGB);
  if (minimumFreeGb === null) {
    return {
      ruleType: rule.type,
      passed: false,
      message: 'Disk space rule is missing minGb.',
    };
  }

  const diskPath = readString(rule.raw.diskPath);
  const candidateDisks = diskPath
    ? context.disks.filter((disk) => diskMatchesPath(disk, diskPath))
    : context.disks;

  if (candidateDisks.length === 0) {
    return {
      ruleType: rule.type,
      passed: false,
      message: diskPath
        ? `No disk metrics found for path "${diskPath}".`
        : 'No disk metrics found for this device.',
    };
  }

  const failingDisks = candidateDisks.filter((disk) => disk.freeGb < minimumFreeGb);
  if (failingDisks.length > 0) {
    return {
      ruleType: rule.type,
      passed: false,
      message: `${failingDisks.length} disk(s) below minimum free space of ${minimumFreeGb}GB.`,
      data: {
        minimumFreeGb,
        failingDisks: failingDisks.map((disk) => ({
          mountPoint: disk.mountPoint,
          freeGb: disk.freeGb,
        })),
      },
    };
  }

  return {
    ruleType: rule.type,
    passed: true,
    message: `Disk free space meets minimum of ${minimumFreeGb}GB.`,
  };
}

function evaluateOsVersionRule(
  rule: ParsedRule,
  context: DeviceEvaluationContext
): RuleEvaluationDetail {
  const requiredOsType = readString(rule.raw.osType)?.toLowerCase() ?? 'any';
  const requiredMinVersion = readString(rule.raw.minOsVersion ?? rule.raw.osMinVersion);
  const currentOsType = context.device.osType.toLowerCase();

  if (requiredOsType !== 'any' && currentOsType !== requiredOsType) {
    return {
      ruleType: rule.type,
      passed: false,
      message: `Device OS type ${context.device.osType} does not match required ${requiredOsType}.`,
    };
  }

  if (requiredMinVersion) {
    const comparison = compareVersions(context.device.osVersion, requiredMinVersion);
    if (comparison < 0) {
      return {
        ruleType: rule.type,
        passed: false,
        message: `Device OS version ${context.device.osVersion} is below required ${requiredMinVersion}.`,
      };
    }
  }

  return {
    ruleType: rule.type,
    passed: true,
    message: 'OS version requirement satisfied.',
  };
}

function evaluateRegistryCheckRule(
  rule: ParsedRule,
  context: DeviceEvaluationContext
): RuleEvaluationDetail {
  const registryPath = readString(rule.raw.registryPath);
  const valueName = readString(rule.raw.registryValueName);
  const expectedValue = readString(rule.raw.registryExpectedValue);

  if (!registryPath || !valueName) {
    return {
      ruleType: rule.type,
      passed: false,
      message: 'Registry rule requires registryPath and registryValueName.',
    };
  }

  if (context.device.osType.toLowerCase() !== 'windows') {
    return {
      ruleType: rule.type,
      passed: true,
      message: 'Registry rule not applicable to non-Windows device.',
    };
  }

  // #11976: the result records the outcome and the value the rule's author
  // wrote, never the value the device reported. These details are stored and
  // returned to devices:read callers, while reading a registry value live
  // needs devices:execute; the stored detail must not widen that.
  // A value known to hold a secret is the exception: next to outcome
  // 'matched', the author's expected value states the device's secret, so its
  // result records the outcome only.
  const secretValue = isSecretPolicyRegistryValue(registryPath, valueName);
  const data = (outcome: StateRuleOutcome) =>
    expectedValue === null || secretValue ? { outcome } : { outcome, expectedValue };

  // #12130: a value nobody asked the agent for was never read. A stored row
  // for it predates the probe leaving the list and is no longer refreshed.
  if (context.collectedProbes
    && !context.collectedProbes.registry.has(policyRegistryProbeKey(registryPath, valueName))) {
    return notCollectedDetail(rule.type, `${registryPath}\\${valueName}`,
      isAllowedPolicyRegistryProbe(registryPath), data('not_collected'));
  }

  const normalizedPath = normalizeRegistryPath(registryPath);
  const normalizedValueName = normalizeComparable(valueName);
  const matched = context.registryState.find((entry) =>
    normalizeRegistryPath(entry.registryPath) === normalizedPath
    && normalizeComparable(entry.valueName) === normalizedValueName
  );

  if (!matched && context.registryStateCut) {
    return stateRowsCutDetail(rule.type, `${registryPath}\\${valueName}`, data('not_collected'));
  }

  if (!matched) {
    return {
      ruleType: rule.type,
      passed: false,
      message: `Registry value not found: ${registryPath}\\${valueName}.`,
      data: data('not_found'),
    };
  }

  // A value known to hold a secret is stored only as its match key; the rule's
  // expected value is compared by its key.
  if (expectedValue !== null && secretValue) {
    const comparison = comparePolicyRegistryValueMatchKey(context.device.orgId, matched.valueData, expectedValue);
    if (comparison === 'withheld') {
      return {
        ruleType: rule.type,
        passed: null,
        message: `Not assessed: the value of ${registryPath}\\${valueName} is not yet stored in a form that can be compared. It is compared after the device next reports it.`,
        data: { ...data('value_withheld'), reason: 'value_withheld' },
      };
    }
    return comparison === 'matched'
      ? { ruleType: rule.type, passed: true, message: `Registry value matches for ${registryPath}\\${valueName}.`, data: data('matched') }
      : { ruleType: rule.type, passed: false, message: `Registry value mismatch for ${registryPath}\\${valueName}.`, data: data('mismatched') };
  }

  if (expectedValue !== null && matched.valueTruncated) {
    return truncatedValueDetail(rule.type, `${registryPath}\\${valueName}`, data('value_truncated'));
  }

  if (expectedValue !== null
    && normalizeComparable(matched.valueData ?? '') !== normalizeComparable(expectedValue)) {
    return {
      ruleType: rule.type,
      passed: false,
      message: `Registry value mismatch for ${registryPath}\\${valueName}.`,
      data: data('mismatched'),
    };
  }

  return {
    ruleType: rule.type,
    passed: true,
    message: `Registry value matches for ${registryPath}\\${valueName}.`,
    data: data('matched'),
  };
}

function evaluateConfigCheckRule(
  rule: ParsedRule,
  context: DeviceEvaluationContext
): RuleEvaluationDetail {
  const filePath = readString(rule.raw.configFilePath);
  const configKey = readString(rule.raw.configKey);
  const expectedValue = readString(rule.raw.configExpectedValue);

  if (!filePath || !configKey) {
    return {
      ruleType: rule.type,
      passed: false,
      message: 'Config rule requires configFilePath and configKey.',
    };
  }

  // #12130: like registry_check (#11976), the result records the outcome and
  // the value the rule's author wrote, never the value the device reported:
  // stored details are readable with devices:read, a live read is not.
  const data = (outcome: StateRuleOutcome) =>
    expectedValue === null ? { outcome } : { outcome, expectedValue };

  if (context.collectedProbes
    && !context.collectedProbes.config.has(policyConfigProbeKey(filePath, configKey))) {
    return notCollectedDetail(rule.type, `${filePath} -> ${configKey}`,
      isAllowedPolicyConfigProbe(filePath, configKey), data('not_collected'));
  }

  const normalizedFilePath = normalizeConfigPath(filePath);
  const normalizedConfigKey = normalizeComparable(configKey);
  const matched = context.configState.find((entry) =>
    normalizeConfigPath(entry.filePath) === normalizedFilePath
    && normalizeComparable(entry.configKey) === normalizedConfigKey
  );

  if (!matched && context.configStateCut) {
    return stateRowsCutDetail(rule.type, `${filePath} -> ${configKey}`, data('not_collected'));
  }

  if (!matched) {
    return {
      ruleType: rule.type,
      passed: false,
      message: `Config key not found: ${filePath} -> ${configKey}.`,
      data: data('not_found'),
    };
  }

  if (expectedValue !== null && matched.valueTruncated) {
    return truncatedValueDetail(rule.type, `${filePath} -> ${configKey}`, data('value_truncated'));
  }

  if (expectedValue !== null
    && normalizeComparable(matched.configValue ?? '') !== normalizeComparable(expectedValue)) {
    return {
      ruleType: rule.type,
      passed: false,
      message: `Config value mismatch for ${filePath} -> ${configKey}.`,
      data: data('mismatched'),
    };
  }

  return {
    ruleType: rule.type,
    passed: true,
    message: `Config value matches for ${filePath} -> ${configKey}.`,
    data: data('matched'),
  };
}

function evaluateUnsupportedRule(
  rule: ParsedRule,
  reason: string
): RuleEvaluationDetail {
  return {
    ruleType: rule.type,
    passed: false,
    message: reason,
  };
}

function evaluateRule(
  rule: ParsedRule,
  context: DeviceEvaluationContext
): RuleEvaluationDetail {
  switch (rule.type) {
    case 'required_software':
      return evaluateRequiredSoftwareRule(rule, context);
    case 'prohibited_software':
      return evaluateProhibitedSoftwareRule(rule, context);
    case 'disk_space_minimum':
      return evaluateDiskSpaceRule(rule, context);
    case 'os_version':
      return evaluateOsVersionRule(rule, context);
    case 'registry_check':
      return evaluateRegistryCheckRule(rule, context);
    case 'config_check':
      return evaluateConfigCheckRule(rule, context);
    default:
      return evaluateUnsupportedRule(
        rule,
        `Unsupported policy rule type "${rule.type}".`
      );
  }
}

function evaluateDeviceRules(
  parsedRules: ParsedRulesResult,
  context: DeviceEvaluationContext
): DeviceRuleEvaluation {
  if (!parsedRules.inputHadArray) {
    return {
      passed: false,
      notAssessed: false,
      details: [{
        ruleType: 'policy_rules',
        passed: false,
        message: 'Policy rules payload is invalid: expected an array.',
      }],
    };
  }

  if (parsedRules.inputLength === 0) {
    return {
      passed: false,
      notAssessed: false,
      details: [{
        ruleType: 'policy_rules',
        passed: false,
        message: 'Policy has no rules to evaluate.',
      }],
    };
  }

  const details = parsedRules.rules.map((rule) => evaluateRule(rule, context));
  if (parsedRules.invalidCount > 0) {
    details.push({
      ruleType: 'policy_rules',
      passed: false,
      message: `Policy contains ${parsedRules.invalidCount} invalid rule(s).`,
      data: {
        invalidRuleCount: parsedRules.invalidCount,
        totalRules: parsedRules.inputLength,
      },
    });
  }

  const passed = parsedRules.invalidCount === 0
    && parsedRules.rules.length > 0
    && details.every((detail) => detail.passed === true);
  const notAssessed = !passed
    && parsedRules.invalidCount === 0
    && parsedRules.rules.length > 0
    && details.every((detail) => detail.passed !== false);

  return { passed, notAssessed, details };
}

/**
 * How many rules were not assessed because the org's probe list is full
 * (`reason: 'probe_cap'`). Strix (PR #12184): such a rule must be announced on
 * its own `policy.not_assessed` event, whatever the rule set's status, so its
 * owner hears about it instead of reading a quiet `pending`. A rule that is not
 * collectable at all (`not_collectable`) is an authoring error its own message
 * names, and is not counted.
 */
function probeCapNotAssessedRules(details: RuleEvaluationDetail[]): number {
  return details.filter((detail) => detail.passed === null && detail.data?.reason === 'probe_cap').length;
}

/** The `policy.not_assessed` payload: the evaluation's payload plus why and how many. */
function notAssessedPayload(payload: Record<string, unknown>, notAssessedRules: number): Record<string, unknown> {
  return { ...payload, reason: 'probe_cap', notAssessedRules };
}

/** A rule set's status from its evaluation (#12130: not assessed -> pending). */
function statusOf(evaluation: DeviceRuleEvaluation): 'compliant' | 'non_compliant' | 'pending' {
  if (evaluation.passed) return 'compliant';
  return evaluation.notAssessed ? 'pending' : 'non_compliant';
}

/**
 * The remediation config of each rule that FAILED (#12130: a rule that was not
 * assessed is not a failure and is never remediated). `details` holds one entry
 * per rule `parsePolicyRules` kept, in order, so entries it skips (null,
 * non-object, no type) do not advance the detail index.
 */
export function __failedRuleRemediations(rules: unknown, details: RuleEvaluationDetail[]): Record<string, unknown>[] {
  const rulesArray = Array.isArray(rules) ? rules as unknown[] : [];
  const remediations: Record<string, unknown>[] = [];
  let detailIdx = 0;
  for (const r of rulesArray) {
    if (!r || typeof r !== 'object') continue;
    const typed = r as Record<string, unknown>;
    const ruleType = typeof typed.type === 'string' ? typed.type : typeof typed.name === 'string' ? typed.name : null;
    if (!ruleType?.trim()) continue;

    const detail = details[detailIdx++];
    const rem = typed.remediation as Record<string, unknown> | undefined;
    if (!rem || rem.type === 'none') continue;
    if (!detail || detail.passed !== false) continue;
    remediations.push(rem);
  }
  return remediations;
}

/**
 * Whether any rule reads agent-collected registry/config state, so the org's
 * probe list is only read when a rule needs it (#12130).
 */
function readsCollectedState(rules: ParsedRule[]): boolean {
  return rules.some((rule) => rule.type === 'registry_check' || rule.type === 'config_check');
}

/** Reads each org's collected probes once per evaluation run (#12130). */
function memoizeCollectedProbes(
  load: (orgId: string) => Promise<CollectedPolicyStateProbes>,
): (orgId: string) => Promise<CollectedPolicyStateProbes> {
  const byOrg = new Map<string, CollectedPolicyStateProbes>();
  return async (orgId) => {
    const cached = byOrg.get(orgId);
    if (cached) return cached;
    const loaded = await load(orgId);
    byOrg.set(orgId, loaded);
    return loaded;
  };
}

export function __evaluateRulesForDevice(
  rules: unknown,
  input: RuleEvaluationDebugInput
): RuleEvaluationDebugOutput {
  const parsedRules = parsePolicyRules(rules);
  const evaluation = evaluateDeviceRules(parsedRules, {
    device: {
      id: 'debug-device',
      orgId: 'debug-org',
      hostname: 'debug-host',
      osType: input.device.osType,
      osVersion: input.device.osVersion,
    },
    software: input.software ?? [],
    disks: input.disks ?? [],
    registryState: input.registryState ?? [],
    configState: input.configState ?? [],
    registryStateCut: input.registryStateCut,
    configStateCut: input.configStateCut,
  });

  return {
    passed: evaluation.passed,
    details: evaluation.details,
  };
}

function dedupeTargetDevices(rows: TargetDevice[]): TargetDevice[] {
  const byId = new Map<string, TargetDevice>();
  for (const row of rows) {
    byId.set(row.id, row);
  }
  return Array.from(byId.values());
}

function buildDiskMap(rows: Array<{
  deviceId: string;
  mountPoint: string;
  device: string | null;
  freeGb: number;
}>): Map<string, DiskRecord[]> {
  const disksByDevice = new Map<string, DiskRecord[]>();
  for (const row of rows) {
    const disks = disksByDevice.get(row.deviceId) ?? [];
    disks.push({
      mountPoint: row.mountPoint,
      device: row.device,
      freeGb: row.freeGb,
    });
    disksByDevice.set(row.deviceId, disks);
  }
  return disksByDevice;
}

function buildSoftwareMap(rows: Array<{
  deviceId: string;
  name: string;
  version: string | null;
}>): Map<string, InstalledSoftwareRecord[]> {
  const softwareByDevice = new Map<string, InstalledSoftwareRecord[]>();
  const softwareKeysByDevice = new Map<string, Set<string>>();

  for (const row of rows) {
    const name = readString(row.name);
    if (!name) {
      continue;
    }

    const version = readString(row.version) ?? null;
    const dedupeKey = `${normalizeComparable(name)}:${normalizeComparable(version ?? 'unknown')}`;
    const existingKeys = softwareKeysByDevice.get(row.deviceId) ?? new Set<string>();
    if (existingKeys.has(dedupeKey)) {
      continue;
    }

    const software = softwareByDevice.get(row.deviceId) ?? [];
    software.push({ name, version });
    softwareByDevice.set(row.deviceId, software);

    existingKeys.add(dedupeKey);
    softwareKeysByDevice.set(row.deviceId, existingKeys);
  }

  return softwareByDevice;
}

/** Devices some of whose rows were not read (`stateRowsCut`, see devicePolicyState). */
function stateRowsCutDevices(rows: ReadonlyArray<{ deviceId: string; stateRowsCut?: boolean | null }>): Set<string> {
  const cut = new Set<string>();
  for (const row of rows) if (row.stateRowsCut === true) cut.add(row.deviceId);
  return cut;
}

function buildRegistryStateMap(rows: Array<{
  deviceId: string;
  registryPath: string;
  valueName: string;
  valueData: string | null;
  valueType: string | null;
  valueTruncated?: boolean;
}>): Map<string, RegistryStateRecord[]> {
  const registryByDevice = new Map<string, RegistryStateRecord[]>();
  for (const row of rows) {
    const state = registryByDevice.get(row.deviceId) ?? [];
    state.push({
      registryPath: row.registryPath,
      valueName: row.valueName,
      valueData: row.valueData,
      valueType: row.valueType,
      valueTruncated: row.valueTruncated,
    });
    registryByDevice.set(row.deviceId, state);
  }
  return registryByDevice;
}

function buildConfigStateMap(rows: Array<{
  deviceId: string;
  filePath: string;
  configKey: string;
  configValue: string | null;
  valueTruncated?: boolean;
}>): Map<string, ConfigStateRecord[]> {
  const configByDevice = new Map<string, ConfigStateRecord[]>();
  for (const row of rows) {
    const state = configByDevice.get(row.deviceId) ?? [];
    state.push({
      filePath: row.filePath,
      configKey: row.configKey,
      configValue: row.configValue,
      valueTruncated: row.valueTruncated,
    });
    configByDevice.set(row.deviceId, state);
  }
  return configByDevice;
}

function extractRemediationAutomationId(rules: unknown): string | null {
  if (!Array.isArray(rules)) {
    return null;
  }

  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') {
      continue;
    }

    const typedRule = rule as Record<string, unknown>;

    if (typeof typedRule.remediationAutomationId === 'string') {
      return typedRule.remediationAutomationId;
    }

    const remediation = typedRule.remediation;
    if (remediation && typeof remediation === 'object') {
      const remediationConfig = remediation as Record<string, unknown>;
      if (typeof remediationConfig.automationId === 'string') {
        return remediationConfig.automationId;
      }
    }
  }

  return null;
}

function extractScriptIdFromAction(action: unknown): string | null {
  if (!action || typeof action !== 'object') {
    return null;
  }

  const typedAction = action as Record<string, unknown>;
  const directScriptId = typedAction.scriptId;
  if (typeof directScriptId === 'string' && directScriptId.length > 0) {
    return directScriptId;
  }

  const snakeScriptId = typedAction.script_id;
  if (typeof snakeScriptId === 'string' && snakeScriptId.length > 0) {
    return snakeScriptId;
  }

  return null;
}

/** The script ids a Job's actions run — the rule both remediation consumers match on. */
export function remediationScriptIdsOf(actions: unknown): string[] {
  if (!Array.isArray(actions)) return [];
  const out: string[] = [];
  for (const action of actions) {
    const id = extractScriptIdFromAction(action);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Tool Catalog W06 (#5221), plan Decision 16 — whether a standalone Job is a
 * compliance-remediation target ("S+R"), and so never converts in W06:
 *
 *  - an automation policy rule names it (`remediationAutomationId` /
 *    `remediation.automationId`, as `extractRemediationAutomationId` reads), or
 *  - it runs a script that is the remediation script of an automation policy
 *    (consumer 1, `resolvePolicyRemediationAutomationIdForOrg`) or of a
 *    config-policy compliance rule (consumer 2, `triggerConfigPolicyRemediation`)
 *    anywhere in the Job's partner — both pick ANY enabled Job that runs the
 *    script, so script match is the rule (`remediationScriptIdsOf`, the same
 *    extraction they use).
 *
 * Conservative by construction: scoped to the partner, not to the exact
 * device org a consumer would resolve for, so a false positive only keeps a
 * Job on the legacy engine. System context; `database` is the caller's.
 */
export async function isComplianceRemediationTarget(
  database: Pick<typeof db, 'execute'>,
  automation: { id: string; orgId: string | null; partnerId: string | null; actions: unknown },
  partnerId: string,
): Promise<boolean> {
  const hit = (rows: unknown) => Array.isArray(rows) && rows.length > 0;
  const explicit = await database.execute(sql`
    SELECT 1 AS hit FROM automation_policies p
    WHERE (p.rules @> ${JSON.stringify([{ remediationAutomationId: automation.id }])}::jsonb
        OR p.rules @> ${JSON.stringify([{ remediation: { automationId: automation.id } }])}::jsonb)
    LIMIT 1`);
  if (hit(explicit)) return true;

  const scriptIds = remediationScriptIdsOf(automation.actions);
  if (scriptIds.length === 0) return false;

  const byPolicy = await database.execute(sql`
    SELECT 1 AS hit FROM automation_policies p
    LEFT JOIN organizations o ON o.id = p.org_id
    WHERE p.remediation_script_id::text = ANY(${sqlTextArray(scriptIds)})
      AND (p.partner_id = ${partnerId}::uuid OR o.partner_id = ${partnerId}::uuid)
    LIMIT 1`);
  if (hit(byPolicy)) return true;

  const byConfigRule = await database.execute(sql`
    SELECT 1 AS hit FROM config_policy_compliance_rules r
    JOIN config_policy_feature_links l ON l.id = r.feature_link_id
    JOIN configuration_policies cp ON cp.id = l.config_policy_id
    LEFT JOIN organizations o ON o.id = cp.org_id
    WHERE r.remediation_script_id::text = ANY(${sqlTextArray(scriptIds)})
      AND (cp.partner_id = ${partnerId}::uuid OR o.partner_id = ${partnerId}::uuid)
    LIMIT 1`);
  return hit(byConfigRule);
}

export async function resolvePolicyRemediationAutomationId(
  policy: PolicyRow,
  auth?: PartnerWideReadAuth | null
): Promise<string | null> {
  return resolvePolicyRemediationAutomationIdForOrg(policy, policy.orgId, auth);
}

/**
 * Automations reachable from a device org (#2133): the org's own automations
 * OR partner-wide automations (org_id NULL) owned by the org's partner. A
 * plain eq(orgId, ...) silently never matches partner-wide rows — evaluation
 * runs under a system DB context, so RLS is not the filter here.
 *
 * The partner-wide arm must therefore carry the CALLER's own visibility when
 * this runs inside a request (POST /policies/:id/evaluate). An org token
 * carries a partnerId, and automations' partner-wide SELECT branch makes those
 * rows readable from an org context too, so nothing below this gate stops an
 * org caller from remediating with another tenant's partner-wide automation
 * (#4952). `auth` absent = the system/worker path, which is genuinely
 * system-scoped.
 */
async function automationOwnershipConditionForOrg(
  orgId: string,
  auth?: PartnerWideReadAuth | null
): Promise<SQL> {
  const [org] = await db
    .select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);

  if (!org?.partnerId || !canReadPartnerWideRows(auth, org.partnerId)) {
    return eq(automations.orgId, orgId);
  }

  return or(
    eq(automations.orgId, orgId),
    and(isNull(automations.orgId), eq(automations.partnerId, org.partnerId))
  ) as SQL;
}

/**
 * Script-based remediation matching is anchored to a specific org: the
 * device's own automations plus partner-wide automations of the org's partner
 * (#2133). For an org-owned policy the anchor is policy.orgId; for a
 * partner-wide policy (#2129) evaluatePolicy resolves per DEVICE org.
 */
export async function resolvePolicyRemediationAutomationIdForOrg(
  policy: PolicyRow,
  orgId: string | null,
  auth?: PartnerWideReadAuth | null
): Promise<string | null> {
  const explicitAutomationId = extractRemediationAutomationId(policy.rules);
  if (explicitAutomationId) {
    return explicitAutomationId;
  }

  if (!policy.remediationScriptId || !orgId) {
    return null;
  }

  const candidates = await db
    .select({
      id: automations.id,
      actions: automations.actions,
      orgId: automations.orgId,
      partnerId: automations.partnerId,
    })
    .from(automations)
    .where(
      and(
        await automationOwnershipConditionForOrg(orgId, auth),
        eq(automations.enabled, true),
        isNull(automations.retiredAt)
      )
    );

  for (const candidate of candidates) {
    // Defense in depth on each loaded row (#4952) — see
    // automationOwnershipConditionForOrg.
    if (candidate.orgId === null && !canReadPartnerWideRows(auth, candidate.partnerId)) {
      continue;
    }
    if (!Array.isArray(candidate.actions)) {
      continue;
    }

    for (const action of candidate.actions) {
      const scriptId = extractScriptIdFromAction(action);
      if (scriptId === policy.remediationScriptId) {
        return candidate.id;
      }
    }
  }

  return null;
}

/**
 * Ownership → device-scope condition. An org-owned policy targets devices in
 * its own org; a partner-wide policy (orgId NULL, #2129) fans out to every
 * device in every org under the owning partner. Returns null when the owner
 * resolves to no orgs — i.e. zero target devices.
 */
async function policyDeviceScopeCondition(policy: PolicyRow): Promise<SQL | null> {
  // Ephemeral Quick Support devices live in the partner's hidden 'quick_support'
  // org, so both the org-owned and the partner-wide fan-out below would otherwise
  // pick them up. Policies must never target a transient support session. Folded
  // in here so every branch of resolveTargetDevices() inherits it.
  // Nor a device parked in its partner's holding org (not managed yet).
  const notEphemeral = and(eq(devices.isEphemeral, false), notParkedDeviceCondition())!;

  if (policy.orgId) {
    return and(eq(devices.orgId, policy.orgId), notEphemeral)!;
  }

  if (!policy.partnerId) {
    // The one-owner CHECK makes this unreachable; guard against bad legacy data.
    return null;
  }

  const orgRows = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.partnerId, policy.partnerId), ne(organizations.type, 'quick_support'), notHoldingOrgCondition()));

  if (orgRows.length === 0) {
    return null;
  }

  return and(inArray(devices.orgId, orgRows.map((row) => row.id)), notEphemeral)!;
}

const TARGET_DEVICE_COLUMNS = {
  id: devices.id,
  orgId: devices.orgId,
  hostname: devices.hostname,
  osType: devices.osType,
  osVersion: devices.osVersion,
};

type ResolveTargetDevicesOptions = {
  /** Only these devices are considered (a membership check rather than a fan-out). */
  deviceIds?: string[];
  /**
   * Audit groups refused for agent-reported filter fields. Off for a read that
   * only asks whether a device is still targeted, so it does not audit the
   * same refusal on every run.
   */
  auditRefusedGroups?: boolean;
};

async function resolveTargetDevices(policy: PolicyRow, options: ResolveTargetDevicesOptions = {}): Promise<TargetDevice[]> {
  const targets = normalizeTargetConfig(policy.targets);
  const ownerScope = await policyDeviceScopeCondition(policy);

  if (!ownerScope) {
    return [];
  }
  if (options.deviceIds && options.deviceIds.length === 0) {
    return [];
  }
  const scopeCondition = options.deviceIds ? and(ownerScope, inArray(devices.id, options.deviceIds))! : ownerScope;
  const kind = targetKindOf(targets);

  if (kind === 'devices' && targets.deviceIds) {
    return db
      .select(TARGET_DEVICE_COLUMNS)
      .from(devices)
      .where(
        and(
          scopeCondition,
          inArray(devices.id, targets.deviceIds)
        )
      );
  }

  if (kind === 'sites' && targets.siteIds) {
    return db
      .select(TARGET_DEVICE_COLUMNS)
      .from(devices)
      .where(
        and(
          scopeCondition,
          inArray(devices.siteId, targets.siteIds)
        )
      );
  }

  if (kind === 'groups' && targets.groupIds) {
    // Field-provenance tiering — this resolver feeds
    // `triggerRemediationAutomation` (dispatches an automation run for every
    // non-compliant device in the target set), always execution-bearing. A
    // device that self-selected into a group via an agent-reported filter
    // field must not be able to steer itself into (or out of) automatic
    // remediation, so refused groups are dropped before membership is
    // resolved — same gate as the deployment-target resolver, update-ring
    // expansion, patch scheduling and automation scheduling.
    //
    // The shared execution member reader judges the groups and reads their
    // members in one call (#13824). Remediation grants a capability, so it
    // runs on the devices of the groups the reader returns. Those devices are
    // then selected by id, each once, in one array parameter (a group can
    // hold tens of thousands of members), under the policy owner's scope.
    // A membership check (`options.deviceIds`) reads only those devices' rows.
    const { groups, refusedGroups } = options.deviceIds
      ? await readExecutionGroupMembers(targets.groupIds, { deviceIds: options.deviceIds })
      : await readExecutionGroupMembers(targets.groupIds);
    if (refusedGroups.length > 0 && options.auditRefusedGroups !== false) {
      auditRefusedExecutionGroups(policy.orgId, 'policy_evaluation.execution_target_refused_agent_reported_fields', refusedGroups, { partnerId: policy.partnerId });
    }
    const memberIds = new Set(groups.flatMap((group) => group.deviceIds));
    if (memberIds.size === 0) {
      return [];
    }
    return db
      .select(TARGET_DEVICE_COLUMNS)
      .from(devices)
      .where(
        and(
          scopeCondition,
          sql`${devices.id} = ANY(${sql.param([...memberIds])}::uuid[])`
        )
      );
  }

  if (kind === 'tags' && targets.tags) {
    // A bare `${targets.tags}` rendered as `&& ($1)` / `&& ($1, $2)`, which
    // Postgres rejects ("malformed array literal" / "operator does not exist:
    // text[] && record"), so every tag-targeted policy threw (#8857). The
    // results this branch feeds are observe-only — see evaluatePolicy.
    return db
      .select(TARGET_DEVICE_COLUMNS)
      .from(devices)
      .where(
        and(
          scopeCondition,
          sql<boolean>`${devices.tags} && ${sqlTextArray(targets.tags)}`
        )
      );
  }

  return db
    .select(TARGET_DEVICE_COLUMNS)
    .from(devices)
    .where(scopeCondition);
}

/**
 * Which of `deviceIds` the automation policy targets now, by the same rules
 * evaluatePolicy uses to pick the devices it evaluates. The compliance-alert
 * reconcile uses it: a device the policy no longer targets is never evaluated
 * again, so nothing else would close the alert it raised there.
 */
/**
 * Tag-targeted automation policies are observe-only (#8857): their evaluation
 * dispatches no remediation and publishes no policy.* event — see evaluatePolicy.
 * The compliance-alert reconcile uses it too: such a policy publishes no
 * policy.compliant, so an alert raised before it was retargeted to tags would
 * otherwise never close.
 */
export function automationPolicyIsObserveOnly(policy: Pick<PolicyRow, 'targets'>): boolean {
  return targetKindOf(normalizeTargetConfig(policy.targets)) === 'tags';
}

export async function automationPolicyTargetedDeviceIds(policy: PolicyRow, deviceIds: string[]): Promise<Set<string>> {
  const targeted = await resolveTargetDevices(policy, { deviceIds, auditRefusedGroups: false });
  return new Set(targeted.map((device) => device.id));
}

async function triggerRemediationAutomation(
  policy: PolicyRow,
  device: TargetDevice,
  status: EvaluationStatus,
  remediationAutomationId: string | null,
  auth?: PartnerWideReadAuth | null,
  deferred?: DeferredRemediationEnqueues
): Promise<string | null> {
  if (status !== 'non_compliant' || !remediationAutomationId) {
    return null;
  }

  // Anchor the lookup to the DEVICE's org (plus its partner's partner-wide
  // automations, #2133). For an org-owned policy that equals policy.orgId
  // (resolveTargetDevices filters by it); for a partner-wide policy it is the
  // only org that makes sense.
  const [automation] = await db
    .select()
    .from(automations)
    .where(
      and(
        eq(automations.id, remediationAutomationId),
        isNull(automations.retiredAt),
        await automationOwnershipConditionForOrg(device.orgId, auth)
      )
    )
    .limit(1);

  // Both policy-remediation paths run per evaluated device, so a policy pointed
  // at the managed row would create one agent run per device in the fleet.
  if (!automation || !automation.enabled || isManagedAutomation(automation)) return null;

  // Defense in depth on the loaded row (#4952): re-assert the caller's
  // partner-wide visibility even though the ownership condition above already
  // dropped the partner-wide arm for callers that lack it.
  if (automation.orgId === null && !canReadPartnerWideRows(auth, automation.partnerId)) return null;

  // An automation runs only for a tenant that is active: no run record for a
  // device whose organization or partner is not. A failed read propagates
  // like the other reads here (no run; this evaluation job fails once).
  if (!(await deviceTenantAcceptsAutomationWork(device.id))) return null;

  const [run] = await db
    .insert(automationRuns)
    .values({
      automationId: automation.id,
      triggeredBy: `policy:${policy.id}`,
      status: 'running',
      devicesTargeted: 1,
      devicesSucceeded: 0,
      devicesFailed: 0,
      targetDeviceIds: [device.id],
      targetDeviceIncarnations: targetDeviceIncarnationsSql([device.id]),
      logs: [
        {
          timestamp: new Date().toISOString(),
          level: 'info',
          message: `Triggered by policy ${policy.name} for device ${device.hostname}`,
          policyId: policy.id,
          deviceId: device.id,
        },
      ],
    })
    .returning();

  if (!run) {
    return null;
  }

  await db
    .update(automations)
    .set({
      runCount: sql`${automations.runCount} + 1`,
      lastRunAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(automations.id, automation.id));

  // Dispatch through the real automation runtime, the same shape
  // `automationWorker` uses after inserting a run (:448, :490).
  // `executeAutomationRun` READS this row rather than creating one, so the
  // insert above is exactly what it wants and no row shape changes.
  //
  // Queued rather than awaited: policy evaluation runs inside a fleet sweep,
  // and blocking it on script execution would make the sweep's duration a
  // function of remediation work. `enqueueAutomationRun` falls back to inline
  // execution when Redis is absent, and its stable `automation-run-<id>` job
  // id stops a re-entrant sweep double-dispatching the same run.
  // #7347 — under `deferred` the enqueue waits for the caller's commit.
  await enqueueRemediationRun(run.id, device.id, deferred);

  return run.id;
}

/**
 * The policy.* events for one device's evaluation, in publish order. Under
 * `deferEnqueue` they wait for the caller's commit (`DeferredPolicyEvent`).
 */
function policyEventsFor(
  policy: PolicyRow,
  device: TargetDevice,
  status: EvaluationStatus,
  previousStatus: string | null,
  remediationRunId: string | null,
  source: string,
  checkedAt: Date,
  notAssessedRules: number,
): DeferredPolicyEvent[] {
  const events = statusEventsFor(policy, device, status, previousStatus, remediationRunId, source, checkedAt);
  if (notAssessedRules > 0) {
    const { payload } = events[0]!;
    events.push({ type: 'policy.not_assessed', orgId: device.orgId, payload: notAssessedPayload(payload, notAssessedRules), source });
  }
  return events;
}

function statusEventsFor(
  policy: PolicyRow,
  device: TargetDevice,
  status: EvaluationStatus,
  previousStatus: string | null,
  remediationRunId: string | null,
  source: string,
  checkedAt: Date,
): DeferredPolicyEvent[] {
  const payload = {
    policyId: policy.id,
    policyName: policy.name,
    deviceId: device.id,
    hostname: device.hostname,
    status,
    previousStatus,
    enforcement: policy.enforcement,
    remediationRunId,
    evaluatedAt: checkedAt.toISOString(),
  };
  // Events are per-device, so they carry the DEVICE's org — identical to
  // policy.orgId for org-owned policies, and the only correct org for
  // partner-wide ones (policy.orgId is NULL there, #2129). Downstream
  // consumers (policyAlertBridge) create org-scoped rows from this.
  const event = (type: DeferredPolicyEvent['type']): DeferredPolicyEvent => ({ type, orgId: device.orgId, payload, source });

  // #12130: a rule set that could not be assessed is neither a violation nor a
  // recovery; only that it was evaluated is published.
  if (status === 'pending') return [event('policy.evaluated')];
  if (status !== 'non_compliant') return [event('policy.evaluated'), event('policy.compliant')];
  return remediationRunId
    ? [event('policy.evaluated'), event('policy.violation'), event('policy.remediation.triggered')]
    : [event('policy.evaluated'), event('policy.violation')];
}

export async function evaluatePolicy(
  policy: PolicyRow,
  options: EvaluatePolicyOptions = {}
): Promise<PolicyEvaluationResponse & RemediationAfterCommit> {
  const source = options.source ?? 'policy-evaluation-service';
  const deferred: DeferredRemediationEnqueues | undefined = options.deferEnqueue ? [] : undefined;
  const deferredEvents: DeferredPolicyEvent[] | undefined = options.deferEnqueue ? [] : undefined;
  // Tag-targeted results are observe-only (#8857). Tags are writable by
  // `devices:write` API keys, which a script on the device can hold, so a
  // device can tag itself into the target set — the reason tags are refused as
  // execution-target group rules (executionTargetGating.ts). The evaluation
  // still runs and its compliance rows are written, but no remediation is
  // dispatched and no policy.* event is published: an event-triggered
  // automation runs on the event's device, and the alert the policy alert
  // bridge raises from policy.violation can trigger automations and AI agents.
  const observeOnly = automationPolicyIsObserveOnly(policy);
  const requestRemediation = !observeOnly && (options.requestRemediation ?? true);
  const wantsRemediation = requestRemediation && policy.enforcement === 'enforce';

  // Remediation automations are anchored per DEVICE org (org-owned rows plus
  // the org's partner's partner-wide rows, #2133), so a partner-wide policy
  // resolves them per DEVICE org (memoized); an org-owned policy hits the
  // cache with a single key — its own org — preserving resolve-once behavior.
  const remediationIdByOrg = new Map<string, string | null>();
  const remediationAutomationIdForOrg = async (deviceOrgId: string): Promise<string | null> => {
    if (!wantsRemediation) {
      return null;
    }
    if (!remediationIdByOrg.has(deviceOrgId)) {
      remediationIdByOrg.set(
        deviceOrgId,
        await resolvePolicyRemediationAutomationIdForOrg(policy, deviceOrgId, options.auth)
      );
    }
    return remediationIdByOrg.get(deviceOrgId) ?? null;
  };

  const targetDevices = dedupeTargetDevices(await resolveTargetDevices(policy));
  const targetDeviceIds = targetDevices.map((device) => device.id);
  const parsedRules = parsePolicyRules(policy.rules);
  // #12130: what each device org's agents collect, read once per org.
  const collectedProbesForOrg = memoizeCollectedProbes(loadCollectedPolicyStateProbes);
  const ruleKeys = parsedRules.rules.map((rule) => rule.type);

  let existingComplianceRows: Array<typeof automationPolicyCompliance.$inferSelect> = [];
  let diskRows: Array<{
    deviceId: string;
    mountPoint: string;
    device: string | null;
    freeGb: number;
  }> = [];
  let softwareRows: Array<{
    deviceId: string;
    name: string;
    version: string | null;
  }> = [];
  let registryRows: Array<{
    deviceId: string;
    registryPath: string;
    valueName: string;
    valueData: string | null;
    valueType: string | null;
    valueTruncated?: boolean;
    stateRowsCut?: boolean | null;
  }> = [];
  let configRows: Array<{
    deviceId: string;
    filePath: string;
    configKey: string;
    configValue: string | null;
    valueTruncated?: boolean;
    stateRowsCut?: boolean | null;
  }> = [];

  if (targetDeviceIds.length > 0) {
    const [
      existingRows,
      disks,
      installedSoftwareRows,
      inventoryRows,
      registryStateRows,
      configStateRows
    ] = await Promise.all([
      db
        .select()
        .from(automationPolicyCompliance)
        .where(
          and(
            eq(automationPolicyCompliance.policyId, policy.id),
            inArray(automationPolicyCompliance.deviceId, targetDeviceIds)
          )
        ),
      db
        .select({
          deviceId: deviceDisks.deviceId,
          mountPoint: deviceDisks.mountPoint,
          device: deviceDisks.device,
          freeGb: deviceDisks.freeGb,
        })
        .from(deviceDisks)
        .where(inArray(deviceDisks.deviceId, targetDeviceIds)),
      db
        .select({
          deviceId: deviceSoftware.deviceId,
          name: deviceSoftware.name,
          version: deviceSoftware.version,
        })
        .from(deviceSoftware)
        .where(inArray(deviceSoftware.deviceId, targetDeviceIds)),
      db
        .select({
          deviceId: softwareInventory.deviceId,
          name: softwareInventory.name,
          version: softwareInventory.version,
        })
        .from(softwareInventory)
        .where(and(inArray(softwareInventory.deviceId, targetDeviceIds), machineWideSoftware())),
      // At most DEVICE_POLICY_STATE_ROW_LIMIT rows per device (newest first).
      loadDeviceRegistryStateRows(targetDeviceIds),
      loadDeviceConfigStateRows(targetDeviceIds),
    ]);

    existingComplianceRows = existingRows;
    diskRows = disks;
    softwareRows = [...installedSoftwareRows, ...inventoryRows];
    registryRows = registryStateRows;
    configRows = configStateRows;
  }

  const evaluationResults: PolicyEvaluationResult[] = [];
  const existingByDeviceId = new Map<string, typeof automationPolicyCompliance.$inferSelect>();
  for (const row of existingComplianceRows) {
    existingByDeviceId.set(row.deviceId, row);
  }

  const disksByDevice = buildDiskMap(diskRows);
  const softwareByDevice = buildSoftwareMap(softwareRows);
  const registryStateByDevice = buildRegistryStateMap(registryRows);
  const configStateByDevice = buildConfigStateMap(configRows);
  const registryCutDevices = stateRowsCutDevices(registryRows);
  const configCutDevices = stateRowsCutDevices(configRows);

  for (const device of targetDevices) {
    const existing = existingByDeviceId.get(device.id);
    const evaluation = evaluateDeviceRules(parsedRules, {
      device,
      software: softwareByDevice.get(device.id) ?? [],
      disks: disksByDevice.get(device.id) ?? [],
      registryState: registryStateByDevice.get(device.id) ?? [],
      configState: configStateByDevice.get(device.id) ?? [],
      registryStateCut: registryCutDevices.has(device.id),
      configStateCut: configCutDevices.has(device.id),
      collectedProbes: readsCollectedState(parsedRules.rules) ? await collectedProbesForOrg(device.orgId) : undefined,
    });
    const checkedAt = new Date();
    const status: EvaluationStatus = statusOf(evaluation);
    const details = {
      evaluatedAt: checkedAt.toISOString(),
      rules: ruleKeys,
      passed: evaluation.passed,
      ruleResults: evaluation.details,
      source,
    };

    // The `existing` read above still supplies `previousStatus` for the event
    // payloads below, but it no longer decides insert-vs-update: a concurrent
    // evaluation may have inserted the row between that SELECT and here, and
    // only the ON CONFLICT arbiter closes that window (#4122).
    await buildPolicyComplianceUpsert({
      policyId: policy.id,
      deviceId: device.id,
      status,
      details,
      checkedAt,
    });

    const remediationRunId = requestRemediation
      ? await triggerRemediationAutomation(
          policy,
          device,
          status,
          await remediationAutomationIdForOrg(device.orgId),
          options.auth,
          deferred
        )
      : null;

    evaluationResults.push({
      deviceId: device.id,
      hostname: device.hostname,
      status,
      previousStatus: existing?.status ?? null,
      remediationRunId,
    });

    if (observeOnly) {
      continue;
    }
    const events = policyEventsFor(policy, device, status, existing?.status ?? null, remediationRunId, source, checkedAt,
      probeCapNotAssessedRules(evaluation.details));
    if (deferredEvents) {
      deferredEvents.push(...events);
    } else {
      await publishPolicyEventsInOrder(events);
    }
  }

  const nonCompliantDevices = evaluationResults.filter((result) => result.status === 'non_compliant').length;
  if (observeOnly && nonCompliantDevices > 0) {
    // Same action string as the group gate, so one audit query finds every
    // execution refused for a device-writable target field.
    writeAuditEvent(requestLikeFromSnapshot({}), {
      orgId: policy.orgId,
      // A partner-wide policy (orgId NULL) audits to its partner; with no
      // request auth to derive it from, the row would otherwise be platform-wide.
      partnerId: policy.orgId ? undefined : (policy.partnerId ?? null),
      action: 'policy_evaluation.execution_target_refused_agent_reported_fields',
      resourceType: 'automation_policy',
      resourceId: policy.id,
      resourceName: policy.name,
      result: 'success',
      actorType: 'system',
      details: {
        refusedFields: ['tags'],
        nonCompliantDevices,
        suppressed: ['remediation', 'policy_events'],
      },
    });
  }

  await db
    .update(automationPolicies)
    .set({
      lastEvaluatedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(automationPolicies.id, policy.id));

  return {
    message: 'Policy evaluation completed',
    policyId: policy.id,
    devicesEvaluated: targetDevices.length,
    results: evaluationResults,
    summary: {
      compliant: evaluationResults.filter((result) => result.status === 'compliant').length,
      non_compliant: nonCompliantDevices,
    },
    evaluatedAt: new Date().toISOString(),
    ...afterCommitOf(deferred, deferredEvents),
  };
}

// ============================================
// Config Policy Compliance Evaluation
// ============================================

export type ConfigPolicyEvaluationResult = {
  deviceId: string;
  complianceRuleId: string;
  complianceRuleName: string;
  status: EvaluationStatus;
  enforcementLevel: string;
  remediationTriggered: boolean;
};

type EvaluateConfigPolicyComplianceOptions = {
  ruleIds?: string[];
  /** #7347 — collects remediation runs for the caller's `afterCommit` (see `EvaluatePolicyOptions.deferEnqueue`). */
  deferred?: DeferredRemediationEnqueues;
  /** Collects the policy.* events for the caller's `afterCommit` instead of publishing them (see `DeferredPolicyEvent`). */
  deferredEvents?: DeferredPolicyEvent[];
  /**
   * #10401 — when set, each rule set runs in its own savepoint: a rule set that
   * throws rolls back alone, is reported here, and the device's other rule
   * sets still commit. Without it a rule-set error propagates to the caller.
   */
  onRuleSetError?: (
    complianceRule: typeof configPolicyComplianceRules.$inferSelect,
    error: unknown,
  ) => void;
  /**
   * #12130 — the probes the device's org is sent. The scan passes one loader
   * for all its devices so each org's list is read once; defaults to a fresh
   * read.
   */
  collectedProbesForOrg?: (orgId: string) => Promise<CollectedPolicyStateProbes>;
};

export function __isComplianceCheckDue(
  lastCheckedAt: Date | null | undefined,
  checkIntervalMinutes: number,
  nowMs = Date.now()
): boolean {
  if (!lastCheckedAt) {
    return true;
  }

  const lastCheckedAtMs = lastCheckedAt.getTime();
  if (Number.isNaN(lastCheckedAtMs)) {
    return true;
  }

  const safeIntervalMinutes = Number.isFinite(checkIntervalMinutes)
    ? Math.max(1, Math.floor(checkIntervalMinutes))
    : 60;
  const intervalMs = safeIntervalMinutes * 60 * 1000;

  return nowMs - lastCheckedAtMs >= intervalMs;
}

/**
 * Evaluates a single config policy compliance rule against a device's telemetry context.
 * Parses the `rules` JSONB field (same structure as automationPolicies.rules)
 * and delegates to the existing rule evaluators.
 *
 * Returns a compliance status of 'compliant', 'non_compliant', 'pending' (a
 * rule's value is not collected, #12130) or 'error'.
 */
export function evaluateConfigPolicyComplianceRule(
  complianceRule: typeof configPolicyComplianceRules.$inferSelect,
  _deviceId: string,
  context: DeviceEvaluationContext
): { status: EvaluationStatus; details: RuleEvaluationDetail[] } {
  try {
    const parsedRules = parsePolicyRules(complianceRule.rules);
    const evaluation = evaluateDeviceRules(parsedRules, context);
    return { status: statusOf(evaluation), details: evaluation.details };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown evaluation error';
    return {
      status: 'error',
      details: [{
        ruleType: 'evaluation_error',
        passed: false,
        message: `Failed to evaluate compliance rule "${complianceRule.name}": ${message}`,
      }],
    };
  }
}

/**
 * Evaluates all winning configuration-policy compliance rules for a single device.
 * Calls resolveComplianceRulesForDevice to get applicable rules, evaluates each via
 * evaluateConfigPolicyComplianceRule, and upserts results into automationPolicyCompliance
 * with policyId: null, configPolicyId: rule.featureLinkId, configItemName: rule.name.
 *
 * If enforcement is 'enforce' and non-compliant, queues remediation if remediationScriptId is set.
 */
export async function evaluateDeviceComplianceFromConfigPolicy(
  deviceId: string,
  options: EvaluateConfigPolicyComplianceOptions = {}
): Promise<ConfigPolicyEvaluationResult[]> {
  const resolvedRules = await resolveComplianceRulesForDevice(deviceId);
  if (resolvedRules.length === 0) {
    return [];
  }

  const selectedRuleIds = Array.isArray(options.ruleIds) && options.ruleIds.length > 0
    ? new Set(options.ruleIds)
    : null;
  const complianceRules = selectedRuleIds
    ? resolvedRules.filter((rule) => selectedRuleIds.has(rule.id))
    : resolvedRules;

  if (complianceRules.length === 0) {
    return [];
  }

  // Load the device (with orgId for event publishing)
  const [device] = await db
    .select({
      id: devices.id,
      hostname: devices.hostname,
      osType: devices.osType,
      osVersion: devices.osVersion,
      orgId: devices.orgId,
    })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1);

  if (!device) {
    return [];
  }

  const deviceOrgId = device.orgId;

  // Load device context data
  const [
    diskRows,
    installedSoftwareRows,
    inventoryRows,
    registryStateRows,
    configStateRows,
  ] = await Promise.all([
    db
      .select({
        deviceId: deviceDisks.deviceId,
        mountPoint: deviceDisks.mountPoint,
        device: deviceDisks.device,
        freeGb: deviceDisks.freeGb,
      })
      .from(deviceDisks)
      .where(eq(deviceDisks.deviceId, deviceId)),
    db
      .select({
        deviceId: deviceSoftware.deviceId,
        name: deviceSoftware.name,
        version: deviceSoftware.version,
      })
      .from(deviceSoftware)
      .where(eq(deviceSoftware.deviceId, deviceId)),
    db
      .select({
        deviceId: softwareInventory.deviceId,
        name: softwareInventory.name,
        version: softwareInventory.version,
      })
      .from(softwareInventory)
      .where(and(eq(softwareInventory.deviceId, deviceId), machineWideSoftware())),
    // At most DEVICE_POLICY_STATE_ROW_LIMIT rows (newest first).
    loadDeviceRegistryStateRows([deviceId]),
    loadDeviceConfigStateRows([deviceId]),
  ]);

  const softwareRows = [...installedSoftwareRows, ...inventoryRows];

  const targetDevice: TargetDevice = {
    id: device.id,
    orgId: device.orgId,
    hostname: device.hostname,
    osType: device.osType,
    osVersion: device.osVersion,
  };

  const context: DeviceEvaluationContext = {
    device: targetDevice,
    software: buildSoftwareMap(softwareRows).get(deviceId) ?? [],
    disks: buildDiskMap(diskRows).get(deviceId) ?? [],
    registryState: buildRegistryStateMap(registryStateRows).get(deviceId) ?? [],
    configState: buildConfigStateMap(configStateRows).get(deviceId) ?? [],
    registryStateCut: stateRowsCutDevices(registryStateRows).has(deviceId),
    configStateCut: stateRowsCutDevices(configStateRows).has(deviceId),
    collectedProbes: complianceRules.some((rule) => readsCollectedState(parsePolicyRules(rule.rules).rules))
      ? await (options.collectedProbesForOrg ?? loadCollectedPolicyStateProbes)(device.orgId)
      : undefined,
  };

  const results: ConfigPolicyEvaluationResult[] = [];

  // One rule set: its upsert, its remediation and its policy.* events. A
  // closure rather than a helper so the remediation reader stays inside this
  // entry point (retiredSourceReaders.contract.test.ts).
  const evaluateRuleSet = async (
    complianceRule: (typeof complianceRules)[number],
    deferred: DeferredRemediationEnqueues | undefined,
    deferredEvents: DeferredPolicyEvent[] | undefined,
  ): Promise<ConfigPolicyEvaluationResult> => {
    const { status, details: ruleDetails } = evaluateConfigPolicyComplianceRule(
      complianceRule,
      deviceId,
      context
    );

    const ruleKeys = parsePolicyRules(complianceRule.rules).rules.map((rule) => rule.type);

    const checkedAt = new Date();
    const evaluationDetails = {
      evaluatedAt: checkedAt.toISOString(),
      rules: ruleKeys,
      passed: status === 'compliant',
      ruleResults: ruleDetails,
      source: 'config-policy-compliance',
      enforcementLevel: complianceRule.enforcementLevel,
    };

    // Atomic upsert keyed by (configPolicyId=featureLinkId, configItemName,
    // deviceId). This replaced a select-then-insert whose read/write gap let
    // two concurrent evaluations both insert for the same key (#4122).
    await buildConfigPolicyComplianceUpsert({
      configPolicyId: complianceRule.featureLinkId,
      configItemName: complianceRule.name,
      deviceId,
      status,
      details: evaluationDetails,
      checkedAt,
    });

    // Trigger remediation if enforcement is 'enforce'
    let remediationTriggered = false;
    if (status === 'non_compliant' && complianceRule.enforcementLevel === 'enforce') {
      // Per-rule remediation, only for rules that actually FAILED: a rule that
      // was not assessed (#12130) never remediates a value nobody read.
      for (const rem of __failedRuleRemediations(complianceRule.rules, ruleDetails)) {
        if (rem.type === 'script' && typeof rem.scriptId === 'string') {
          // Bridge: pass scriptId via legacy field until triggerConfigPolicyRemediation is refactored
          const tempRule = { ...complianceRule, remediationScriptId: rem.scriptId };
          const triggered = await triggerConfigPolicyRemediation(tempRule, targetDevice, deferred);
          if (triggered) remediationTriggered = true;
        } else if (rem.type === 'software_deploy' && typeof rem.catalogId === 'string') {
          console.warn(`[ConfigPolicyCompliance] Software deploy remediation for rule="${complianceRule.name}" catalogId=${rem.catalogId} on device=${targetDevice.id} — not yet implemented`);
        }
      }

      // Fallback: check legacy remediationScriptId on the rule set
      if (!remediationTriggered && complianceRule.remediationScriptId) {
        remediationTriggered = await triggerConfigPolicyRemediation(complianceRule, targetDevice, deferred);
      }
    }

    const eventPayload = {
      configPolicyComplianceRuleId: complianceRule.id,
      configPolicyComplianceRuleName: complianceRule.name,
      configPolicyId: complianceRule.featureLinkId,
      deviceId: device.id,
      hostname: device.hostname,
      status,
      enforcementLevel: complianceRule.enforcementLevel,
      evaluatedAt: checkedAt.toISOString(),
    };
    const source = 'config-policy-compliance';
    const events: DeferredPolicyEvent[] = [
      { type: 'policy.evaluated', orgId: deviceOrgId, payload: eventPayload, source },
    ];
    // #12130: a rule set that could not be assessed is neither a violation nor
    // a recovery, so it publishes only that it was evaluated.
    if (status !== 'pending') {
      events.push({
        type: status === 'non_compliant' ? 'policy.violation' : 'policy.compliant',
        orgId: deviceOrgId,
        payload: eventPayload,
        source,
      });
    }
    const notAssessedRules = probeCapNotAssessedRules(ruleDetails);
    if (notAssessedRules > 0) {
      events.push({
        type: 'policy.not_assessed',
        orgId: deviceOrgId,
        payload: notAssessedPayload(eventPayload, notAssessedRules),
        source,
      });
    }
    if (deferredEvents) {
      deferredEvents.push(...events);
    } else {
      await publishPolicyEventsInOrder(events);
    }

    return {
      deviceId,
      complianceRuleId: complianceRule.id,
      complianceRuleName: complianceRule.name,
      status,
      enforcementLevel: complianceRule.enforcementLevel,
      remediationTriggered,
    };
  };

  const { onRuleSetError } = options;
  for (const complianceRule of complianceRules) {
    if (!onRuleSetError) {
      results.push(await evaluateRuleSet(complianceRule, options.deferred, options.deferredEvents));
      continue;
    }

    // #10401 — isolated: the rule set runs in its own savepoint and keeps its
    // remediation runs and events in its own buffers until the savepoint is
    // released, so a rule set that fails rolls back alone and hands on nothing.
    const ruleDeferred: DeferredRemediationEnqueues = [];
    const ruleEvents: DeferredPolicyEvent[] = [];
    let result: ConfigPolicyEvaluationResult;
    try {
      result = await inSavepoint(() => evaluateRuleSet(complianceRule, ruleDeferred, ruleEvents));
    } catch (error) {
      onRuleSetError(complianceRule, error);
      continue;
    }
    results.push(result);
    if (options.deferred) {
      options.deferred.push(...ruleDeferred);
    } else {
      for (const run of ruleDeferred) await enqueueRemediationRun(run.runId, run.deviceId);
    }
    if (options.deferredEvents) {
      options.deferredEvents.push(...ruleEvents);
    } else {
      await publishPolicyEventsInOrder(ruleEvents);
    }
  }

  return results;
}

/**
 * Triggers a remediation automation for a config policy compliance rule.
 * Finds an enabled automation whose actions reference the compliance rule's remediationScriptId.
 */
async function triggerConfigPolicyRemediation(
  complianceRule: typeof configPolicyComplianceRules.$inferSelect,
  device: TargetDevice,
  deferred?: DeferredRemediationEnqueues
): Promise<boolean> {
  if (!complianceRule.remediationScriptId) {
    return false;
  }

  // Find the device's orgId so we can search for automations in the correct org
  const [deviceRow] = await db
    .select({ orgId: devices.orgId })
    .from(devices)
    .where(eq(devices.id, device.id))
    .limit(1);

  if (!deviceRow) {
    return false;
  }

  // Find an automation that uses the remediation script — the device org's
  // own automations plus its partner's partner-wide ones (#2133). No `auth`
  // argument: this path is only reachable from the background compliance scan
  // (evaluateDueComplianceDevices), which is genuinely system-scoped. If a request
  // route ever calls it, thread the caller's auth through (#4952).
  const deviceOrgAutomationCondition = await automationOwnershipConditionForOrg(deviceRow.orgId);
  const candidates = await db
    .select({ id: automations.id, actions: automations.actions })
    .from(automations)
    .where(
      and(
        deviceOrgAutomationCondition,
        eq(automations.enabled, true),
        isNull(automations.retiredAt)
      )
    );

  let automationId: string | null = null;
  for (const candidate of candidates) {
    if (!Array.isArray(candidate.actions)) {
      continue;
    }
    for (const action of candidate.actions) {
      if (!action || typeof action !== 'object') continue;
      const typedAction = action as Record<string, unknown>;
      const scriptId = typeof typedAction.scriptId === 'string'
        ? typedAction.scriptId
        : typeof typedAction.script_id === 'string'
          ? typedAction.script_id
          : null;
      if (scriptId === complianceRule.remediationScriptId) {
        automationId = candidate.id;
        break;
      }
    }
    if (automationId) break;
  }

  if (!automationId) {
    return false;
  }

  const [automation] = await db
    .select()
    .from(automations)
    .where(
      and(
        eq(automations.id, automationId),
        isNull(automations.retiredAt),
        deviceOrgAutomationCondition
      )
    )
    .limit(1);

  if (!automation || !automation.enabled || isManagedAutomation(automation)) return false;

  // Same tenant rule as triggerRemediationAutomation.
  if (!(await deviceTenantAcceptsAutomationWork(device.id))) return false;

  const [run] = await db
    .insert(automationRuns)
    .values({
      automationId: automation.id,
      configPolicyId: complianceRule.featureLinkId,
      configItemName: complianceRule.name,
      triggeredBy: `config-policy-compliance:${complianceRule.id}`,
      status: 'running',
      devicesTargeted: 1,
      devicesSucceeded: 0,
      devicesFailed: 0,
      targetDeviceIds: [device.id],
      targetDeviceIncarnations: targetDeviceIncarnationsSql([device.id]),
      logs: [
        {
          timestamp: new Date().toISOString(),
          level: 'info',
          message: `Triggered by config policy compliance rule "${complianceRule.name}" for device ${device.hostname}`,
          complianceRuleId: complianceRule.id,
          deviceId: device.id,
        },
      ],
    })
    .returning();

  if (!run) {
    return false;
  }

  await db
    .update(automations)
    .set({
      runCount: sql`${automations.runCount} + 1`,
      lastRunAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(automations.id, automation.id));

  // Dispatch for real — see the note in triggerRemediationAutomation. The
  // returned boolean means DISPATCHED, not finished; the run row carries the
  // outcome once the runtime has executed it. #7347 — under `deferred` the
  // enqueue waits for the caller's commit.
  await enqueueRemediationRun(run.id, device.id, deferred);

  return true;
}

/**
 * Resolves assignment targets to actual device IDs.
 * Maps level + targetId to an array of device IDs.
 */
async function resolveDevicesForAssignmentTarget(
  level: string,
  targetId: string,
  // The policy's owner, so a refused group's audit row lands where it can read it.
  owner: { orgId: string | null; partnerId: string | null },
  // Shared by every due check of one scan, so each group's member check runs once.
  scan: ExecutionTargetScan = createExecutionTargetScan(),
): Promise<string[]> {
  switch (level) {
    case 'device': {
      return [targetId];
    }
    case 'device_group': {
      // Field-provenance tiering — this resolver feeds
      // the compliance scan (`planConfigPolicyComplianceScan`), which triggers the same
      // remediation-automation dispatch on a non-compliant match. Gate
      // before resolving membership, same as the auto-remediation policy
      // groupIds branch above and the sibling execution paths elsewhere.
      // The shared execution member reader judges the group and reads its
      // members in one call (#13824); remediation grants a capability, so it
      // runs on the devices the reader returns for the group.
      const { groups, refusedGroups } = await readExecutionGroupMembers([targetId], { scan });
      if (refusedGroups.length > 0) {
        auditRefusedExecutionGroups(owner.orgId, 'policy_evaluation.execution_target_refused_agent_reported_fields', refusedGroups, { partnerId: owner.partnerId });
      }
      return groups.flatMap((group) => group.deviceIds);
    }
    // Every fan-out below excludes ephemeral Quick Support devices — they live in
    // the partner's hidden 'quick_support' org and must never receive assignments.
    case 'site': {
      const rows = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.siteId, targetId), eq(devices.isEphemeral, false)));
      return rows.map((r) => r.id);
    }
    case 'organization': {
      const rows = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.orgId, targetId), eq(devices.isEphemeral, false)));
      return rows.map((r) => r.id);
    }
    case 'partner': {
      // Find all orgs under this partner, then all devices in those orgs
      const orgRows = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(and(eq(organizations.partnerId, targetId), ne(organizations.type, 'quick_support'), notHoldingOrgCondition()));
      const orgIds = orgRows.map((r) => r.id);
      if (orgIds.length === 0) return [];

      const deviceRows = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(inArray(devices.orgId, orgIds), eq(devices.isEphemeral, false)));
      return deviceRows.map((r) => r.id);
    }
    default: {
      console.warn(`[PolicyEvaluation] Unknown assignment level: ${level}`);
      return [];
    }
  }
}

/** What the compliance scan found due: one entry per device, in the order found. */
type ConfigPolicyComplianceScanPlan = {
  /** Due (check × assignment) rows the scan read; 0 when nothing is configured to check. */
  rulesScanned: number;
  /** The clock every due decision of this scan is made against. */
  nowMs: number;
  /** Device → its due rule sets (compliance rule id → the keys of its stored row). */
  dueChecksByDeviceId: Map<string, Map<string, PlannedComplianceCheck>>;
};

/** A due rule set, with what its re-check needs (`claimDueComplianceDevices`). */
type PlannedComplianceCheck = {
  featureLinkId: string;
  name: string;
  checkIntervalMinutes: number;
};

/** Failures and results gathered while evaluating devices. */
type ComplianceScanTally = {
  results: ConfigPolicyEvaluationResult[];
  failures: unknown[];
  devicesFailed: number;
  ruleSetsFailed: number;
};

function emptyComplianceScanTally(): ComplianceScanTally {
  return { results: [], failures: [], devicesFailed: 0, ruleSetsFailed: 0 };
}

/**
 * Reads which (device, rule set) pairs are due: every active check's target
 * devices whose stored row is older than the rule set's interval, or missing.
 * Reads only; runs in whatever context the caller holds.
 */
async function planConfigPolicyComplianceScan(): Promise<ConfigPolicyComplianceScanPlan> {
  const dueChecksByDeviceId = new Map<string, Map<string, PlannedComplianceCheck>>();
  const dueChecks = await scanDueComplianceChecks();
  // Read once the due checks are in, so a check that came due while that
  // query ran is due in this scan. Every batch's re-check reuses it.
  const nowMs = Date.now();
  if (dueChecks.length === 0) {
    return { rulesScanned: 0, nowMs, dueChecksByDeviceId };
  }

  const scan = createExecutionTargetScan();
  for (const check of dueChecks) {
    const deviceIds = await resolveDevicesForAssignmentTarget(
      check.assignmentLevel,
      check.assignmentTargetId,
      { orgId: check.policyOrgId, partnerId: check.policyPartnerId },
      scan,
    );
    if (deviceIds.length === 0) {
      continue;
    }

    const existingRows = await db
      .select({
        deviceId: automationPolicyCompliance.deviceId,
        lastCheckedAt: automationPolicyCompliance.lastCheckedAt,
      })
      .from(automationPolicyCompliance)
      .where(
        and(
          isNull(automationPolicyCompliance.policyId),
          eq(automationPolicyCompliance.configPolicyId, check.complianceRule.featureLinkId),
          eq(automationPolicyCompliance.configItemName, check.complianceRule.name),
          inArray(automationPolicyCompliance.deviceId, deviceIds)
        )
      );

    const lastCheckedByDeviceId = new Map<string, Date | null>();
    for (const row of existingRows) {
      lastCheckedByDeviceId.set(row.deviceId, row.lastCheckedAt ?? null);
    }

    for (const deviceId of deviceIds) {
      const isDue = __isComplianceCheckDue(
        lastCheckedByDeviceId.get(deviceId),
        check.complianceRule.checkIntervalMinutes,
        nowMs
      );
      if (!isDue) {
        continue;
      }

      const deviceChecks = dueChecksByDeviceId.get(deviceId) ?? new Map<string, PlannedComplianceCheck>();
      deviceChecks.set(check.complianceRule.id, {
        featureLinkId: check.complianceRule.featureLinkId,
        name: check.complianceRule.name,
        checkIntervalMinutes: check.complianceRule.checkIntervalMinutes,
      });
      dueChecksByDeviceId.set(deviceId, deviceChecks);
    }
  }

  return { rulesScanned: dueChecks.length, nowMs, dueChecksByDeviceId };
}

/**
 * Evaluates each device's due rule sets, in order, in the caller's context.
 *
 * #10401 — a statement error in one evaluation aborts the transaction it runs
 * in, and postgres.js re-throws it at COMMIT even though a catch swallowed it:
 * nothing the transaction wrote persists and no policy.* event goes out. Each
 * device runs in its own savepoint, and each of its rule sets in a savepoint
 * nested inside that one (`onRuleSetError`). A failed rule set rolls back alone
 * and the device's other rule sets commit; a failure outside any rule set
 * (loading the device or its telemetry) rolls back the device alone. Each level
 * keeps its remediation runs and events in its own buffers until its savepoint
 * is released, so a failure hands on nothing. The device buffers exist even
 * without `deferred`: a later rule set's failure can still roll back the
 * device, so nothing goes out before the device's savepoint is released.
 *
 * With `deferred` + `deferredEvents` the surviving runs and events are added
 * to them for the caller to hand on after its commit; without, each device's
 * go out as soon as its savepoint is released.
 */
async function evaluateDueComplianceDevices(
  dueRuleIdsByDeviceId: ReadonlyMap<string, readonly string[]>,
  tally: ComplianceScanTally,
  collectedProbesForOrg: (orgId: string) => Promise<CollectedPolicyStateProbes>,
  deferred: DeferredRemediationEnqueues | undefined,
  deferredEvents: DeferredPolicyEvent[] | undefined,
): Promise<void> {
  for (const [deviceId, dueRuleIds] of dueRuleIdsByDeviceId) {
    const deviceDeferred: DeferredRemediationEnqueues = [];
    const deviceEvents: DeferredPolicyEvent[] = [];
    let deviceRuleSetFailures = 0;
    let handOnNow: (() => Promise<void>) | undefined;
    try {
      const deviceResults = await inSavepoint(() => evaluateDeviceComplianceFromConfigPolicy(
        deviceId,
        {
          ruleIds: [...dueRuleIds],
          deferred: deviceDeferred,
          deferredEvents: deviceEvents,
          collectedProbesForOrg,
          onRuleSetError: (complianceRule, error) => {
            deviceRuleSetFailures++;
            tally.failures.push(error);
            console.error(
              `[ConfigPolicyCompliance] Failed to evaluate rule set ${complianceRule.id} on device ${deviceId}:`,
              error,
            );
            reportScanFailure(error, 'rule_set');
          },
        },
      ));
      tally.results.push(...deviceResults);
      if (deferred && deferredEvents) {
        deferred.push(...deviceDeferred);
        deferredEvents.push(...deviceEvents);
      } else {
        handOnNow = policyEvaluationAfterCommit(deviceDeferred, deviceEvents);
      }
      tally.ruleSetsFailed += deviceRuleSetFailures;
      // Every rule set it attempted failed: nothing about this device moved.
      if (deviceRuleSetFailures > 0 && deviceResults.length === 0) tally.devicesFailed++;
    } catch (error) {
      // The device's savepoint rolled back, rule sets that succeeded inside it
      // included; any rule-set failures it recorded are still failures.
      tally.ruleSetsFailed += deviceRuleSetFailures;
      tally.devicesFailed++;
      tally.failures.push(error);
      console.error(`[ConfigPolicyCompliance] Failed to evaluate device ${deviceId}:`, error);
      reportScanFailure(error, 'device');
    }
    // Without `deferred`: the device's savepoint has been released, so its
    // runs and events go out now. Outside the try, and it never rejects, so a
    // failed enqueue cannot mark a device whose writes stand as failed.
    if (handOnNow) await handOnNow();
  }
}

/**
 * Logs a summary when anything failed, and throws only when every attempted
 * device failed (skipped devices are not attempted). Every evaluation failing
 * is not one bad device or rule set: it is a fault the whole scan shares
 * (schema drift, a broken query). Fail the job instead of finishing an empty
 * scan that looks healthy. A device counts as failed when it threw outright,
 * every rule set it attempted failed, or its batch failed.
 */
function throwIfEveryComplianceEvaluationFailed(tally: ComplianceScanTally, devicesAttempted: number): void {
  if (tally.failures.length === 0) return;
  console.error(
    `[ConfigPolicyCompliance] ${tally.devicesFailed} of ${devicesAttempted} device(s) and ${tally.ruleSetsFailed} rule set(s) failed this scan`,
  );
  if (devicesAttempted > 0 && tally.devicesFailed === devicesAttempted) {
    throw new AggregateError(
      tally.failures,
      `[ConfigPolicyCompliance] every compliance evaluation failed (${tally.devicesFailed} device(s), ${tally.ruleSetsFailed} rule set(s))`,
    );
  }
}

function dueRuleIdsOf(plan: ConfigPolicyComplianceScanPlan): Map<string, string[]> {
  return new Map([...plan.dueChecksByDeviceId].map(([deviceId, checks]) => [deviceId, [...checks.keys()]]));
}

/**
 * Scans all due config-policy compliance checks and evaluates them for their
 * target devices, all in the caller's context. The scheduled scan does not use
 * this: it runs `scanAndEvaluateConfigPolicyComplianceInBatches`, which does
 * not hold one transaction for the whole due fleet (#13957). Do not run this
 * over a whole fleet in one transaction from a worker; that is the shape
 * #13957 removed.
 *
 * `deferEnqueue` is for a caller that holds the transaction open after this
 * returns. It defers everything that another connection reads: the
 * remediation enqueues (#7347, see `EvaluatePolicyOptions.deferEnqueue`) and
 * the policy.* events (`DeferredPolicyEvent`). The result's `afterCommit`
 * sends them, and the caller runs it once the transaction has committed.
 */
export async function scanAndEvaluateConfigPolicyCompliance(
  options: { deferEnqueue?: boolean } = {}
): Promise<{
  rulesScanned: number;
  /** Devices the scan attempted, including any in `devicesFailed`. */
  devicesEvaluated: number;
  /**
   * Devices that produced no result because of a failure: the device's own
   * evaluation threw and rolled back, or every rule set it attempted failed
   * (#10401).
   */
  devicesFailed: number;
  /** Rule sets whose evaluation failed and rolled back alone (#10401). */
  ruleSetsFailed: number;
  results: ConfigPolicyEvaluationResult[];
} & RemediationAfterCommit> {
  const deferred: DeferredRemediationEnqueues | undefined = options.deferEnqueue ? [] : undefined;
  const deferredEvents: DeferredPolicyEvent[] | undefined = options.deferEnqueue ? [] : undefined;
  const plan = await planConfigPolicyComplianceScan();
  if (plan.rulesScanned === 0) {
    return { rulesScanned: 0, devicesEvaluated: 0, devicesFailed: 0, ruleSetsFailed: 0, results: [] };
  }

  const tally = emptyComplianceScanTally();
  // #12130: each device org's collected probes, read once for the whole scan.
  const collectedProbesForOrg = memoizeCollectedProbes(loadCollectedPolicyStateProbes);
  await evaluateDueComplianceDevices(dueRuleIdsOf(plan), tally, collectedProbesForOrg, deferred, deferredEvents);
  throwIfEveryComplianceEvaluationFailed(tally, plan.dueChecksByDeviceId.size);

  return {
    rulesScanned: plan.rulesScanned,
    devicesEvaluated: plan.dueChecksByDeviceId.size,
    devicesFailed: tally.devicesFailed,
    ruleSetsFailed: tally.ruleSetsFailed,
    results: tally.results,
    ...afterCommitOf(deferred, deferredEvents),
  };
}

/**
 * Devices the scheduled compliance scan evaluates per transaction (#13957).
 * The scan used to evaluate the whole due fleet in one transaction, so the
 * time it held a pooled connection, and every row lock it took, grew with the
 * fleet. A batch bounds that by this many devices, and keeps the transaction
 * count low: one to read the due set plus one per this many due devices.
 */
export const CONFIG_COMPLIANCE_SCAN_BATCH_SIZE = 25;

/** Namespace of the per-device advisory lock a compliance batch holds while it evaluates. */
const COMPLIANCE_SCAN_DEVICE_LOCK = 'config-policy-compliance-scan:';

/**
 * Takes the batch's devices for this scan and re-reads what is still due.
 * Runs inside the batch's transaction.
 *
 * Each device is claimed with a transaction-scoped advisory try-lock, so two
 * scans that overlap (a run longer than the schedule interval, or a second API
 * instance) never evaluate one device at the same time; a device another scan
 * holds is left to it. The due set was read before earlier batches ran, so
 * each claimed device's rows are re-read: a rule set another scan has checked
 * since then is no longer due and is not evaluated again. Due is judged
 * against the plan's clock, so with nothing written in between the answer is
 * the plan's own.
 *
 * Returns the claimed devices that still have a due rule set, in plan order.
 */
async function claimDueComplianceDevices(
  deviceIds: string[],
  plan: ConfigPolicyComplianceScanPlan,
): Promise<Map<string, string[]>> {
  const lockRows = await db.execute<{ device_id: string; locked: boolean }>(sql`
    SELECT d.id::text AS device_id,
           pg_try_advisory_xact_lock(hashtextextended(${COMPLIANCE_SCAN_DEVICE_LOCK}::text || d.id::text, 0)) AS locked
      FROM unnest(${sql.param(deviceIds)}::uuid[]) AS d(id)
  `);
  const claimed = new Set(Array.from(lockRows).filter((row) => row.locked).map((row) => row.device_id));
  const due = new Map<string, string[]>();
  if (claimed.size === 0) return due;

  const claimedIds = deviceIds.filter((id) => claimed.has(id));
  const featureLinkIds = new Set<string>();
  for (const id of claimedIds) {
    for (const check of plan.dueChecksByDeviceId.get(id)?.values() ?? []) featureLinkIds.add(check.featureLinkId);
  }
  const rows = await db
    .select({
      deviceId: automationPolicyCompliance.deviceId,
      configPolicyId: automationPolicyCompliance.configPolicyId,
      configItemName: automationPolicyCompliance.configItemName,
      lastCheckedAt: automationPolicyCompliance.lastCheckedAt,
    })
    .from(automationPolicyCompliance)
    .where(
      and(
        isNull(automationPolicyCompliance.policyId),
        inArray(automationPolicyCompliance.deviceId, claimedIds),
        inArray(automationPolicyCompliance.configPolicyId, [...featureLinkIds]),
      )
    );
  const lastCheckedAt = new Map<string, Date | null>();
  for (const row of rows) {
    lastCheckedAt.set(`${row.deviceId}\u0000${row.configPolicyId}\u0000${row.configItemName}`, row.lastCheckedAt ?? null);
  }

  for (const deviceId of claimedIds) {
    const ruleIds: string[] = [];
    for (const [ruleId, check] of plan.dueChecksByDeviceId.get(deviceId) ?? []) {
      const stored = lastCheckedAt.get(`${deviceId}\u0000${check.featureLinkId}\u0000${check.name}`);
      if (__isComplianceCheckDue(stored, check.checkIntervalMinutes, plan.nowMs)) ruleIds.push(ruleId);
    }
    if (ruleIds.length > 0) due.set(deviceId, ruleIds);
  }
  return due;
}

/**
 * The scheduled compliance scan (#13957). Reads the due set in one short
 * system transaction, then evaluates the due devices in batches of
 * `batchSize`, each batch in its own system transaction. Once a batch has
 * committed, its remediation runs are enqueued and its policy.* events
 * published (#7347: the execute-run worker and the policy-alert-bridge read
 * the committed rows on their own connections), and only then does the next
 * batch begin. No transaction grows with the fleet: the longest holds one
 * batch.
 *
 * Inside a batch, devices and rule sets keep their own savepoints (#10401). A
 * batch whose transaction fails (a failed COMMIT, a lost connection) rolls back
 * alone: its devices count as failed, the failure is logged and reported, it
 * hands nothing on, and the batches after it still run. Only every device
 * failing fails the scan.
 *
 * Every due device is attempted exactly once per run, except a device that
 * another scan holds or has already re-checked since this one read the due set
 * (`claimDueComplianceDevices`): that one is skipped and counted in
 * `devicesSkipped`, because the other scan evaluates it. A device that becomes
 * due after the read waits for the next run, as before.
 *
 * Must run with no database context held: inside one, each batch would join
 * that transaction and hand its work on before it commits.
 */
export async function scanAndEvaluateConfigPolicyComplianceInBatches(
  options: { batchSize?: number } = {}
): Promise<{
  rulesScanned: number;
  /** Devices the scan attempted, including any in `devicesFailed`. */
  devicesEvaluated: number;
  /** Devices that produced no result: their evaluation, every rule set, or their batch failed. */
  devicesFailed: number;
  /** Rule sets whose evaluation failed and rolled back alone (#10401). */
  ruleSetsFailed: number;
  /** Due devices left to another scan that holds or has already re-checked them. */
  devicesSkipped: number;
  results: ConfigPolicyEvaluationResult[];
}> {
  if (hasDbAccessContext()) {
    throw new Error(
      '[ConfigPolicyCompliance] scanAndEvaluateConfigPolicyComplianceInBatches must run with no database context held: '
      + 'each batch commits its own transaction before handing on its remediation runs and events',
    );
  }
  const requested = options.batchSize ?? CONFIG_COMPLIANCE_SCAN_BATCH_SIZE;
  const batchSize = Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : CONFIG_COMPLIANCE_SCAN_BATCH_SIZE;

  const plan = await withSystemDbAccessContext(planConfigPolicyComplianceScan, 'config-policy-compliance-scan:plan');
  const deviceIds = [...plan.dueChecksByDeviceId.keys()];
  const tally = emptyComplianceScanTally();
  // #12130: each device org's collected probes, read once for the whole scan.
  const collectedProbesForOrg = memoizeCollectedProbes(loadCollectedPolicyStateProbes);
  let devicesEvaluated = 0;
  let devicesSkipped = 0;

  for (let start = 0; start < deviceIds.length; start += batchSize) {
    const batch = deviceIds.slice(start, start + batchSize);
    const batchTally = emptyComplianceScanTally();
    const deferred: DeferredRemediationEnqueues = [];
    const deferredEvents: DeferredPolicyEvent[] = [];
    // Set once the batch has claimed its devices; a failure before then counts the whole batch.
    const progress: { claimed: number | null } = { claimed: null };
    try {
      await withSystemDbAccessContext(async () => {
        const due = await claimDueComplianceDevices(batch, plan);
        progress.claimed = due.size;
        await evaluateDueComplianceDevices(due, batchTally, collectedProbesForOrg, deferred, deferredEvents);
      }, 'config-policy-compliance-scan:batch');
    } catch (error) {
      const attempted = progress.claimed ?? batch.length;
      devicesEvaluated += attempted;
      devicesSkipped += batch.length - attempted;
      tally.devicesFailed += attempted;
      tally.ruleSetsFailed += batchTally.ruleSetsFailed;
      tally.failures.push(...batchTally.failures, error);
      // A failed COMMIT normally means the batch rolled back. If the connection
      // was lost mid-COMMIT the outcome is unknown; either way nothing of the
      // batch is handed on, as with the one-transaction scan before #13957.
      console.error(
        `[ConfigPolicyCompliance] A batch of ${attempted} device(s) failed; none of its results were handed on:`,
        error,
      );
      reportScanFailure(error, progress.claimed === null ? 'claim' : 'batch');
      continue;
    }

    const claimed = progress.claimed ?? 0;
    devicesEvaluated += claimed;
    devicesSkipped += batch.length - claimed;
    tally.results.push(...batchTally.results);
    tally.failures.push(...batchTally.failures);
    tally.devicesFailed += batchTally.devicesFailed;
    tally.ruleSetsFailed += batchTally.ruleSetsFailed;
    // Committed: hand the batch on before the next one begins. Never rejects.
    const handOn = policyEvaluationAfterCommit(deferred, deferredEvents);
    if (handOn) await handOn();
  }

  if (devicesSkipped > 0) {
    // Expected while scans overlap. A device skipped on every run means another
    // scan keeps holding its lock.
    console.warn(
      `[ConfigPolicyCompliance] ${devicesSkipped} due device(s) skipped this scan: another scan held or had already re-checked them`,
    );
  }

  throwIfEveryComplianceEvaluationFailed(tally, devicesEvaluated);

  return {
    rulesScanned: plan.rulesScanned,
    devicesEvaluated,
    devicesFailed: tally.devicesFailed,
    ruleSetsFailed: tally.ruleSetsFailed,
    devicesSkipped,
    results: tally.results,
  };
}

/**
 * A failed evaluation is retried on every scan, so its Sentry events group
 * under a bounded fingerprint (SQLSTATE, never an id) rather than one per
 * device or rule set. `stage` is a tag, not part of the fingerprint.
 */
function reportScanFailure(error: unknown, stage: 'device' | 'rule_set' | 'batch' | 'claim'): void {
  captureException(error, undefined, { job: 'config-policy-compliance-scan', stage }, {
    fingerprint: ['config-policy-compliance-device', pgErrorCode(error) ?? 'unknown'],
  });
}

/**
 * Runs `fn` in a driver-owned savepoint when a transaction is open (the
 * compliance scan nests one per device and one per rule set inside it). With
 * no DB context each statement autocommits on its own, so a failure cannot
 * reach any other evaluation and there is nothing to isolate.
 */
function inSavepoint<T>(fn: () => Promise<T>): Promise<T> {
  return hasDbAccessContext() ? withDbTransaction(fn) : fn();
}

/** `{ afterCommit }` for an evaluation run under `deferEnqueue`, or `{}`. */
function afterCommitOf(
  deferred: DeferredRemediationEnqueues | undefined,
  deferredEvents: DeferredPolicyEvent[] | undefined,
): RemediationAfterCommit {
  const afterCommit = deferred && deferredEvents ? policyEvaluationAfterCommit(deferred, deferredEvents) : undefined;
  return afterCommit ? { afterCommit } : {};
}

/**
 * An evaluation's continuation: remediation enqueues first, then the policy.*
 * events in evaluation order. Like `remediationAfterCommit` it never rejects,
 * so a failure cannot fail the job and make a retry re-evaluate work that has
 * already committed.
 */
function policyEvaluationAfterCommit(
  deferred: DeferredRemediationEnqueues,
  deferredEvents: DeferredPolicyEvent[],
): (() => Promise<void>) | undefined {
  const enqueueRemediation = remediationAfterCommit(deferred);
  if (!enqueueRemediation && deferredEvents.length === 0) return undefined;
  return async () => {
    if (enqueueRemediation) {
      // remediationAfterCommit guards each run, but not its module load. A
      // throw there must not cost the events their only chance to publish:
      // the scan has committed, so no retry would re-evaluate these checks.
      try {
        await enqueueRemediation();
      } catch (error) {
        console.error('[PolicyEvaluation] Remediation enqueue failed after commit:', error);
        captureException(error);
      }
    }
    await publishPolicyEventsInOrder(deferredEvents);
  };
}

// Test-only aliases for the remediation dispatch paths (#3413). Exported
// rather than renamed so the internal call sites stay untouched; same
// convention as __evaluateRulesForDevice above.
export const __triggerRemediationAutomation = triggerRemediationAutomation;
export const __triggerConfigPolicyRemediation = triggerConfigPolicyRemediation;
export const __remediationAfterCommit = remediationAfterCommit;
export const __policyEvaluationAfterCommit = policyEvaluationAfterCommit;
export const __resolveTargetDevices = resolveTargetDevices;
export const __resolveDevicesForAssignmentTarget = resolveDevicesForAssignmentTarget;
