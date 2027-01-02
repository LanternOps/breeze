import { Job, Queue, Worker } from 'bullmq';
import { and, asc, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import * as dbModule from '../db';
import {
  devices,
  organizations,
  serviceProcessCheckResults,
  softwareCatalog,
  softwareComplianceStatus,
  softwarePolicies,
  softwareVersions,
  type SoftwarePolicyRuleDefinition,
  type SoftwarePolicyViolation,
} from '../db/schema';
import {
  recordSoftwarePolicyEvaluation,
  recordSoftwarePolicyViolation,
  recordSoftwareRemediationDecision,
} from '../routes/metrics';
import { getBullMQConnection } from '../services/redis';
import { featureWorkerName } from '../services/serverFeatureNames';
import {
  evaluateSoftwareInventoryDetailed,
  isArmedDenial,
  evaluateSoftwarePolicyArming,
  matchArmedUninstallViolations,
  getSoftwareInventoryByDeviceIds,
  normalizeSoftwarePolicyRules,
  recordSoftwarePolicyAudit,
  markInactivePoliciesOutOfForce,
  sameFindings,
  settlePolicyForce,
  upsertSoftwareComplianceStatuses,
  SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS,
  SOFTWARE_POLICY_UNINSTALL_AUDIT_ACTIONS,
  withStableViolationTimestamps,
  type SoftwarePolicyComplianceStatus,
  type SoftwarePolicyInstallRemediationStatus,
  type SoftwarePolicyRemediationStatus,
} from '../services/softwarePolicyService';
import { resolveDeviceIdsForSoftwarePolicy } from '../services/featureConfigResolver';
import { readLatestPolicyOwnedInstallByDevice } from '../services/softwarePolicyInstallRemediation';
import { repairManagedSoftwarePolicies } from '../services/securityAgents/managedPolicyGenerator';
import {
  pruneAllForPolicy,
  recordManagedPolicyApplicability,
  type ManagedApplicabilityEntry,
} from '../services/securityAgents/coverageStatusStore';
import {
  loadManagedRuleApplicability,
  type ManagedRuleApplicability,
} from '../services/securityAgents/managedRuleApplicability';
import {
  isSoftwareRemediationQueued,
  scheduleSoftwareInstallRemediation,
  scheduleSoftwareRemediation,
  type InstallRemediationTarget,
} from './softwareRemediationWorker';
import {
  resolveInstallRemediationMaxAttempts,
  resolveInstallRemediationMaxPerPass,
  resolveUninstallRemediationMaxAttempts,
} from '../services/softwareInstallRemediationKnobs';
import { captureException } from '../services/sentry';
import { attachWorkerObservability } from './workerObservability';
import { notParkedDeviceCondition } from '../services/unassignedPool/selectorPredicate';
import { detectionRulesSchema } from '@breeze/shared';
import { findLostUninstalls, lastUninstallSentBeforeStamp, LOST_UNINSTALL_MAX_AGE_HOURS, LOST_UNINSTALL_MESSAGE, lostUninstallIsRecent } from '../services/softwareUninstallRecovery';
import { managedSoftwareOnDevices, type ManagedCheck } from '../services/softwareManagedTitles';
import { policyUninstallsByItself, readRemovalGracePeriodHours } from '../services/softwarePolicyRemovalArming';
import { cameDueSince, dueForRemoval, earliestWaitStart, forceAfterPass } from '../services/softwareRemovalWait';
import { agentSupportsServiceRunningRule } from '../services/softwareInstallAgentSupport';
import {
  applyServiceRules,
  requiredRuleMatched,
  MAX_DERIVED_SERVICE_WATCHES,
  SERVICE_STATE_FRESHNESS_MS,
  serviceNamesForOs,
  serviceObservationKey,
  type ServiceObservation,
} from '../services/softwarePolicyServiceRules';

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  if (typeof withSystem !== 'function') {
    const msg = '[SoftwareComplianceWorker] withSystemDbAccessContext unavailable — DB operations may bypass RLS';
    console.error(msg);
    captureException(new Error(msg));
  }
  return typeof withSystem === 'function' ? withSystem(fn) : fn();
};

function fireAudit(input: Parameters<typeof recordSoftwarePolicyAudit>[0]): void {
  recordSoftwarePolicyAudit(input).catch((err) => {
    console.error('[SoftwareComplianceWorker] Audit write failed:', err);
  });
}

const SOFTWARE_COMPLIANCE_QUEUE = 'software-compliance';
const SCAN_INTERVAL_MS = 15 * 60 * 1000;
const REMEDIATION_COOLDOWN_DEFAULT_MINUTES = 120;
const QUERY_CHUNK_SIZE = 500;
const ON_DEMAND_DEDUPE_WINDOW_MS = 30 * 1000;

function chunkArray<T>(items: T[], size = QUERY_CHUNK_SIZE): T[][] {
  if (items.length === 0) return [];
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

function stableShortHash(value: string): string {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) - hash) + value.charCodeAt(index);
    hash |= 0;
  }
  return Math.abs(hash).toString(36);
}

type ExistingComplianceState = {
  deviceId: string;
  status: SoftwarePolicyComplianceStatus;
  violations: unknown;
  remediationStatus: SoftwarePolicyRemediationStatus | null;
  lastRemediationAttempt: Date | null;
  // Feature #5505 W02: the install verb's parallel axis.
  installRemediationStatus: SoftwarePolicyInstallRemediationStatus | null;
  lastInstallRemediationAttempt: Date | null;
  installRemediationAttempts: number;
  // #14640 W1: the uninstall verb's consecutive counter.
  uninstallRemediationAttempts: number;
  /** It was given up because its uninstall was queued too long ago, not for its attempts. */
  uninstallReportedLost: boolean;
  // #15435: when the policy came into force on the device, and went out of it.
  inForceSince: Date | null;
  outOfForceAt: Date | null;
};

/** The row waits for an uninstall that was queued or sent. */
const isUninstallWaiting = (status: string | null): boolean => status === 'pending' || status === 'in_progress';

function parseComplianceStatus(value: unknown): SoftwarePolicyComplianceStatus {
  if (value === 'compliant' || value === 'violation' || value === 'unknown') {
    return value;
  }
  return 'unknown';
}

function parseRemediationStatus(value: unknown): SoftwarePolicyRemediationStatus | null {
  if (
    value === 'none'
    || value === 'pending'
    || value === 'in_progress'
    || value === 'completed'
    || value === 'failed'
    || value === 'gave_up'
  ) {
    return value;
  }
  return null;
}

/** Superset of parseRemediationStatus: the install axis adds 'skipped'. */
function parseInstallRemediationStatus(value: unknown): SoftwarePolicyInstallRemediationStatus | null {
  if (value === 'skipped') return value;
  return parseRemediationStatus(value);
}

/** A NULL or garbage counter reads as 0 — never NaN into a `>=` comparison. */
function parseAttemptCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

async function readComplianceStateByDevice(
  policyId: string,
  deviceIds: string[]
): Promise<Map<string, ExistingComplianceState>> {
  const normalized = Array.from(
    new Set(deviceIds.filter((id): id is string => typeof id === 'string' && id.length > 0))
  );
  const byDevice = new Map<string, ExistingComplianceState>();
  if (normalized.length === 0) {
    return byDevice;
  }

  for (const chunk of chunkArray(normalized)) {
    const rows = await db
      .select({
        deviceId: softwareComplianceStatus.deviceId,
        status: softwareComplianceStatus.status,
        violations: softwareComplianceStatus.violations,
        remediationStatus: softwareComplianceStatus.remediationStatus,
        lastRemediationAttempt: softwareComplianceStatus.lastRemediationAttempt,
        installRemediationStatus: softwareComplianceStatus.installRemediationStatus,
        lastInstallRemediationAttempt: softwareComplianceStatus.lastInstallRemediationAttempt,
        installRemediationAttempts: softwareComplianceStatus.installRemediationAttempts,
        uninstallRemediationAttempts: softwareComplianceStatus.uninstallRemediationAttempts,
        remediationErrors: softwareComplianceStatus.remediationErrors,
        inForceSince: softwareComplianceStatus.inForceSince,
        outOfForceAt: softwareComplianceStatus.outOfForceAt,
      })
      .from(softwareComplianceStatus)
      .where(and(
        eq(softwareComplianceStatus.policyId, policyId),
        inArray(softwareComplianceStatus.deviceId, chunk),
      ));

    for (const row of rows) {
      byDevice.set(row.deviceId, {
        deviceId: row.deviceId,
        status: parseComplianceStatus(row.status),
        violations: row.violations,
        remediationStatus: parseRemediationStatus(row.remediationStatus),
        lastRemediationAttempt: row.lastRemediationAttempt,
        installRemediationStatus: parseInstallRemediationStatus(row.installRemediationStatus),
        lastInstallRemediationAttempt: row.lastInstallRemediationAttempt,
        installRemediationAttempts: parseAttemptCount(row.installRemediationAttempts),
        uninstallRemediationAttempts: parseAttemptCount(row.uninstallRemediationAttempts),
        uninstallReportedLost: row.remediationStatus === 'gave_up' && Array.isArray(row.remediationErrors)
          && row.remediationErrors.some((entry) => entry?.message === LOST_UNINSTALL_MESSAGE),
        inForceSince: row.inForceSince ?? null,
        outOfForceAt: row.outOfForceAt ?? null,
      });
    }
  }

  return byDevice;
}

/**
 * Timing options only. `autoUninstall` used to be read here as
 * `autoUninstallEnabled`, which meant the worker carried its own copy of the
 * arming rule alongside evaluateSoftwarePolicyArming — the duplication that let
 * the two drift (contract D11). Arming now comes exclusively from that helper;
 * this function answers only "how long to wait", never "may we act".
 */
function readRemediationOptions(raw: unknown): {
  gracePeriodHours: number;
  cooldownMinutes: number;
} {
  // Shared with the write check, which judges a shorter grace period.
  const gracePeriodHours = readRemovalGracePeriodHours(raw);
  const options = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const cooldownMinutes = typeof options.cooldownMinutes === 'number'
    ? Math.max(1, Math.min(24 * 90 * 60, Math.floor(options.cooldownMinutes)))
    : REMEDIATION_COOLDOWN_DEFAULT_MINUTES;

  return {
    gracePeriodHours,
    cooldownMinutes,
  };
}

/**
 * Earliest detection timestamp among violations of ONE type (contract D10).
 *
 * This used to be readEarliestUnauthorizedDetection, which hard-filtered
 * `type !== 'unauthorized'`, so a `missing` violation contributed nothing to
 * grace. With two remediation verbs each having their own grace clock, the
 * type is a REQUIRED argument rather than a default: the compiler then has to
 * point at every call site instead of letting one silently keep uninstall
 * semantics. Behaviour for 'unauthorized' is unchanged, byte for byte.
 */
export function readEarliestViolationDetection(
  violations: unknown,
  violationType: SoftwarePolicyViolation['type']
): Date | null {
  if (!Array.isArray(violations)) return null;
  let earliest: Date | null = null;

  for (const violation of violations) {
    if (!violation || typeof violation !== 'object') continue;
    const typed = violation as { type?: unknown; detectedAt?: unknown };
    if (typed.type !== violationType || typeof typed.detectedAt !== 'string') {
      continue;
    }
    const detectedAt = new Date(typed.detectedAt);
    if (Number.isNaN(detectedAt.getTime())) continue;
    if (!earliest || detectedAt.getTime() < earliest.getTime()) {
      earliest = detectedAt;
    }
  }

  return earliest;
}

/**
 * The only reasons this function ever defers. Narrowed from `string` so the
 * install decision can widen it into its own union without a cast.
 */
export type AutoRemediationDeferralReason = 'in_progress' | 'grace_period' | 'cooldown';

export function shouldQueueAutoRemediation(input: {
  violations: unknown;
  /** Which violation type's clock the grace window is measured against (D10). */
  violationType: SoftwarePolicyViolation['type'];
  /**
   * The uninstall verb, where each title waits for itself (#15435): whether the
   * wait of at least one is over (dueForRemoval). Left out, the grace period
   * runs from the earliest violation, as the install verb counts it.
   */
  anyDue?: boolean;
  previousRemediationStatus: string | null;
  lastRemediationAttempt: Date | null;
  now: Date;
  gracePeriodHours: number;
  cooldownMinutes: number;
}): { queue: boolean; reason?: AutoRemediationDeferralReason } {
  if (input.previousRemediationStatus === 'pending' || input.previousRemediationStatus === 'in_progress') {
    return { queue: false, reason: 'in_progress' };
  }

  if (input.anyDue === false) return { queue: false, reason: 'grace_period' };
  const earliestDetectedAt = readEarliestViolationDetection(input.violations, input.violationType);
  if (input.anyDue === undefined && input.gracePeriodHours > 0 && earliestDetectedAt) {
    const graceMs = input.gracePeriodHours * 60 * 60 * 1000;
    if ((input.now.getTime() - earliestDetectedAt.getTime()) < graceMs) {
      return { queue: false, reason: 'grace_period' };
    }
  }

  if (input.lastRemediationAttempt) {
    const cooldownMs = input.cooldownMinutes * 60 * 1000;
    if ((input.now.getTime() - input.lastRemediationAttempt.getTime()) < cooldownMs) {
      return { queue: false, reason: 'cooldown' };
    }
  }

  return { queue: true };
}

/** Why an install was not queued for a device on this pass. */
export type InstallRemediationSkipReason =
  | AutoRemediationDeferralReason
  | 'no_missing_violations'
  | 'no_catalog_id'
  | 'attempts_exhausted'
  | 'pass_cap';

export type InstallRemediationDecision =
  | { queue: true; catalogIds: string[]; attempt: number }
  | { queue: false; reason: InstallRemediationSkipReason };

/**
 * The whole install gate for one device, as a pure function (feature #5505 W02).
 *
 * GATE ORDER IS DELIBERATE and is the part most worth reading twice:
 *
 *  1. `missing` violations at all? A device whose only violations are
 *     `unauthorized` is not an install candidate — the uninstall verb owns it.
 *  2. Any of them carry a catalogId? A rule without one can be DETECTED as
 *     missing but cannot be installed: there is nothing to install. Spec §4
 *     requires the worker to skip it and say so rather than fail silently, so
 *     this maps to a visible 'skipped'. Checked before the timing gates because
 *     it is a policy-authoring defect the technician has to see now, not in two
 *     hours when the cooldown lapses.
 *  3. Consecutive attempts exhausted? Checked BEFORE grace/cooldown so an
 *     exhausted device reports the honest terminal reason ('gave_up') instead
 *     of disappearing behind an incidental cooldown. This is the terminator for
 *     spec Risks §1: a policy whose rule never matches what the installer
 *     registers in Add/Remove Programs would otherwise reinstall forever.
 *  4. Timing (in_progress / grace / cooldown), via the SAME
 *     shouldQueueAutoRemediation the uninstall verb uses, with the grace clock
 *     pointed at the `missing` violations (contract D10).
 *  5. Per-pass cap LAST. The cap must only be consumed by devices that would
 *     genuinely have queued; checking it earlier would let devices sitting in
 *     cooldown eat the budget and starve devices that are actually ready.
 *
 * Pure and total: no I/O, no clock read, no env read. Every input is supplied
 * by the caller so the whole matrix is testable without a database.
 */
export function decideInstallRemediation(input: {
  violations: SoftwarePolicyViolation[];
  previousInstallStatus: string | null;
  lastInstallAttempt: Date | null;
  attempts: number;
  now: Date;
  gracePeriodHours: number;
  cooldownMinutes: number;
  maxAttempts: number;
  capRemaining: number;
}): InstallRemediationDecision {
  const missingViolations = input.violations.filter(
    (violation) => !!violation && violation.type === 'missing'
  );
  if (missingViolations.length === 0) {
    return { queue: false, reason: 'no_missing_violations' };
  }

  const catalogIds: string[] = [];
  for (const violation of missingViolations) {
    const raw = violation.rule?.catalogId;
    if (typeof raw !== 'string') continue;
    const catalogId = raw.trim();
    if (catalogId.length === 0) continue;
    if (!catalogIds.includes(catalogId)) catalogIds.push(catalogId);
  }
  if (catalogIds.length === 0) {
    return { queue: false, reason: 'no_catalog_id' };
  }

  const attempts = Number.isFinite(input.attempts) ? Math.max(0, Math.floor(input.attempts)) : 0;
  if (attempts >= input.maxAttempts) {
    return { queue: false, reason: 'attempts_exhausted' };
  }

  const timing = shouldQueueAutoRemediation({
    violations: input.violations,
    violationType: 'missing',
    previousRemediationStatus: input.previousInstallStatus,
    lastRemediationAttempt: input.lastInstallAttempt,
    now: input.now,
    gracePeriodHours: input.gracePeriodHours,
    cooldownMinutes: input.cooldownMinutes,
  });
  if (!timing.queue && timing.reason) {
    return { queue: false, reason: timing.reason };
  }

  if (input.capRemaining <= 0) {
    return { queue: false, reason: 'pass_cap' };
  }

  return { queue: true, catalogIds, attempt: attempts + 1 };
}

/**
 * Unstick an install-remediation row whose enqueue produced no deployment
 * (#5505 W03, follow-up to W02's review).
 *
 * THE PROBLEM. W02 (#5917) shipped the producer ahead of the processor. Every
 * install job it enqueued hit the parking branch in the remediation worker,
 * completed as a no-op, and left its row at `install_remediation_status =
 * 'pending'` with an attempt stamped and the attempt counter incremented.
 * Installing a processor does NOT drain those rows: shouldQueueAutoRemediation's
 * first branch reads 'pending' as 'in_progress' with no staleness escape, and
 * installStatusForSkip writes nothing for a timing deferral — so the row is
 * stuck forever and the parked job is already gone from Redis.
 *
 * THE RULE. A row qualifies when its status is LIVE ('pending' | 'in_progress')
 * and no policy-owned deployment exists for it at or after the attempt that put
 * it there. It is reset to 'none' so the next gate evaluates it normally.
 *
 * WHY THE TIMESTAMP, NOT MEMBERSHIP. A device whose PREVIOUS cycle installed
 * successfully still has policy-owned deployments; reading mere membership as
 * proof of live work would leave exactly the crash-abandoned rows stuck.
 *
 * WHY DECREMENT BY ONE, NOT RESET TO ZERO. The counter is a loop terminator for
 * real install attempts, and an enqueue that produced no deployment made none —
 * so exactly one increment is unearned, and exactly one is given back. Resetting
 * to zero would also undo genuine attempts and could mask a true install loop;
 * decrementing is self-limiting, because each future enqueue adds one back.
 * A device that had already burned its whole budget while parked therefore gets
 * one honest attempt before 'gave_up', rather than being written off having
 * never installed anything.
 *
 * WHY THE TIMESTAMP IS CLEARED TOO. last_install_remediation_attempt records an
 * attempt that never happened, and shouldQueueAutoRemediation measures the
 * cooldown (2h by default) against it — so leaving it would unstick the row and
 * then immediately defer it again for up to two hours. Nulling it is both the
 * honest value and what makes the drain happen on the pass that reconciles.
 *
 * IDEMPOTENT. The result is a non-live status, so a second pass over the same
 * row returns undefined. Running the sweep every pass is a no-op once drained.
 *
 * SAFE AGAINST A DOUBLE INSTALL. A row reset in error (the job was enqueued but
 * has not run yet, so no deployment exists) costs at most one redundant job:
 * scheduleSoftwareInstallRemediation dedupes on its own jobId, and
 * processRemediateDeviceInstall re-checks hasUnfinishedPolicyOwnedInstall before
 * creating anything. No second deployment can result.
 *
 * Pure and total: no I/O, no clock read. Exported for tests.
 */
export function reconcileOrphanedInstallRemediation(input: {
  installRemediationStatus: SoftwarePolicyInstallRemediationStatus | null;
  lastInstallRemediationAttempt: Date | null;
  installRemediationAttempts: number;
  latestPolicyOwnedDeploymentAt: Date | null;
}):
  | {
      installRemediationStatus: 'none';
      installRemediationAttempts: number;
      lastInstallRemediationAttempt: null;
    }
  | undefined {
  const isLive =
    input.installRemediationStatus === 'pending' || input.installRemediationStatus === 'in_progress';
  if (!isLive) return undefined;

  const deployedAt = input.latestPolicyOwnedDeploymentAt;
  if (deployedAt) {
    const attemptedAt = input.lastInstallRemediationAttempt;
    // No attempt timestamp at all means nothing can vouch for this live status,
    // so any deployment is necessarily from an earlier cycle.
    if (attemptedAt && deployedAt.getTime() >= attemptedAt.getTime()) {
      return undefined;
    }
  }

  const attempts = Number.isFinite(input.installRemediationAttempts)
    ? Math.max(0, Math.floor(input.installRemediationAttempts))
    : 0;
  return {
    installRemediationStatus: 'none',
    installRemediationAttempts: Math.max(0, attempts - 1),
    lastInstallRemediationAttempt: null,
  };
}

/**
 * What (if anything) a skip should write to install_remediation_status.
 *
 * Timing deferrals write NOTHING, mirroring the uninstall path: a device inside
 * grace or cooldown has no new status to report, and overwriting a live
 * 'pending' with 'skipped' would tell a technician Breeze abandoned an install
 * that is in fact still in flight.
 */
export function installStatusForSkip(
  reason: InstallRemediationSkipReason
): SoftwarePolicyInstallRemediationStatus | undefined {
  if (reason === 'attempts_exhausted') return 'gave_up';
  if (reason === 'no_catalog_id' || reason === 'pass_cap') return 'skipped';
  return undefined;
}

type ScanPoliciesJobData = {
  type: 'scan-policies';
};

type CheckPolicyJobData = {
  type: 'check-policy';
  policyId: string;
  deviceIds?: string[];
  /**
   * Site-ceiling gate contract §3: the policy's approval_generation at
   * enqueue time. Compared against the freshly-reloaded row at dispatch —
   * a mismatch means the policy was edited after this job was queued, so
   * the job is skipped rather than enforcing a policy shape that no longer
   * applies. A job without one is skipped too: every producer stamps it.
   */
  generation?: number;
};

type SoftwareComplianceJobData = ScanPoliciesJobData | CheckPolicyJobData;

let softwareComplianceQueue: Queue<SoftwareComplianceJobData> | null = null;
let softwareComplianceWorker: Worker<SoftwareComplianceJobData> | null = null;

export function getSoftwareComplianceQueue(): Queue<SoftwareComplianceJobData> {
  if (!softwareComplianceQueue) {
    softwareComplianceQueue = new Queue<SoftwareComplianceJobData>(SOFTWARE_COMPLIANCE_QUEUE, {
      connection: getBullMQConnection(),
    });
  }
  return softwareComplianceQueue;
}

/** Exported for tests and for the BullMQ processor switch. */
export async function processScanPolicies(): Promise<{ queued: number }> {
  // #6960: re-derive every security_agents link's generated software policy
  // first, so drift is repaired and a policy activated by the repair is in this
  // scan. Best effort: the scan of every other policy must not depend on it.
  try {
    const repair = await repairManagedSoftwarePolicies();
    if (repair.failed > 0) {
      console.error('[SoftwareComplianceWorker] Generated software policy repair failed for some links', repair);
    }
  } catch (error) {
    console.error('[SoftwareComplianceWorker] Generated software policy repair sweep failed', error);
    captureException(error);
  }

  // #15435: a policy that is off is in force nowhere. The saves mark that
  // themselves; this covers the repair above and any other writer.
  // Best effort as well: the next scan marks what this one could not.
  try {
    await dbModule.withDbTransactionIfHeld(() => markInactivePoliciesOutOfForce());
  } catch (error) {
    console.error('[SoftwareComplianceWorker] Marking the software policies that are off failed', error);
    captureException(error);
  }

  const activePolicies = await db
    .select({ id: softwarePolicies.id, approvalGeneration: softwarePolicies.approvalGeneration })
    .from(softwarePolicies)
    .where(eq(softwarePolicies.isActive, true));

  if (activePolicies.length === 0) {
    return { queued: 0 };
  }

  const queue = getSoftwareComplianceQueue();
  const slot = Math.floor(Date.now() / SCAN_INTERVAL_MS);

  await queue.addBulk(
    activePolicies.map((policy) => ({
      name: 'check-policy',
      data: {
        type: 'check-policy' as const,
        policyId: policy.id,
        // The check refuses a job whose generation is not the policy's
        // current one, so a job queued before an edit is not enforced.
        generation: policy.approvalGeneration,
      },
      opts: {
        jobId: `software-compliance-${policy.id}-${slot}`,
        removeOnComplete: { count: 200 },
        removeOnFail: { count: 300 },
        attempts: 3,
        backoff: { type: 'exponential' as const, delay: 5000 },
      },
    }))
  );

  return { queued: activePolicies.length };
}

// ---- #6958 PR E: service_running compliance bridge (inputs) ----------------

/** A latest catalog version, once per device org that can reach its catalog item. */
type ServiceBridgeVersion = { catalogId: string; supportedOs: unknown; detectionRules: unknown; orgId: string };

/**
 * The latest catalog version of every catalog item an ALLOWLIST rule points at
 * (one read per chunk of catalog ids; system context, as the whole pass runs).
 * Null — and no read at all — when the policy is not an allowlist or no rule
 * carries a catalogId: such a policy can derive no service names.
 *
 * Reachability is the install path's (softwarePolicyInstallRemediation.ts
 * readReachableCatalogItem): the item is not deleted/archived and is owned by
 * the device's org, or is partner-wide and owned by that org's partner. A rule
 * naming another tenant's catalog id therefore derives nothing — the system
 * context must not turn a foreign catalog's detection rules into watches. One
 * row comes back per (version, reachable device org).
 */
export async function loadServiceBridgeVersions(
  mode: string,
  rules: SoftwarePolicyRuleDefinition[],
  deviceOrgIds: string[],
): Promise<ServiceBridgeVersion[] | null> {
  if (mode !== 'allowlist') return null;
  const catalogIds = Array.from(new Set(
    rules.map((rule) => rule.catalogId).filter((id): id is string => typeof id === 'string' && id.length > 0),
  ));
  if (catalogIds.length === 0 || deviceOrgIds.length === 0) return null;
  const versions: ServiceBridgeVersion[] = [];
  for (const chunk of chunkArray(catalogIds)) {
    const rows = await db
      .select({
        catalogId: softwareVersions.catalogId,
        supportedOs: softwareVersions.supportedOs,
        detectionRules: softwareVersions.detectionRules,
        orgId: organizations.id,
      })
      .from(softwareVersions)
      .innerJoin(softwareCatalog, eq(softwareCatalog.id, softwareVersions.catalogId))
      .innerJoin(organizations, and(
        inArray(organizations.id, deviceOrgIds),
        or(
          eq(softwareCatalog.orgId, organizations.id),
          and(isNull(softwareCatalog.orgId), eq(softwareCatalog.partnerId, organizations.partnerId)),
        ),
      ))
      .where(and(
        inArray(softwareVersions.catalogId, chunk),
        eq(softwareVersions.isLatest, true),
        isNull(softwareCatalog.deletedAt),
      ));
    versions.push(...rows);
  }
  return versions;
}

/** Service names per reachable catalog id for one (device org, OS), memoised for the pass. */
function serviceNamesByCatalogFor(
  versions: ServiceBridgeVersion[],
  orgId: string,
  osType: string,
  memo: Map<string, Map<string, string[]>>,
): Map<string, string[]> {
  const key = `${orgId}|${osType.toLowerCase()}`;
  const cached = memo.get(key);
  if (cached) return cached;
  const byCatalog = new Map<string, string[]>();
  for (const version of versions) {
    if (version.orgId !== orgId) continue;
    const names = serviceNamesForOs(version.detectionRules, version.supportedOs, osType);
    if (names.length > 0) byCatalog.set(version.catalogId, names);
  }
  memo.set(key, byCatalog);
  return byCatalog;
}

/**
 * serviceNamesForOs reads stored detection rules that no longer parse as
 * "no service clauses". Writes are validated, so this means stored-data drift
 * (a hand edit, or a schema tightened later) — make it visible, once per
 * catalog item per pass, instead of letting the bridge silently go dark.
 */
function warnUnparseableDetectionRules(policyId: string, versions: ServiceBridgeVersion[]): void {
  const warned = new Set<string>();
  for (const version of versions) {
    if (warned.has(version.catalogId)) continue;
    const rules = version.detectionRules;
    if (rules === null || rules === undefined || (Array.isArray(rules) && rules.length === 0)) continue;
    if (detectionRulesSchema.safeParse(rules).success) continue;
    warned.add(version.catalogId);
    console.warn('[SoftwareComplianceWorker] latest catalog version has unparseable detection rules; its service_running clauses are ignored (#6958)', {
      policyId,
      catalogId: version.catalogId,
    });
  }
}

/**
 * The device's service names per catalog id, narrowed to the rules that apply
 * to it (#10126). A generated (security agents) policy's rule that is not
 * applicable to the device — org not mapped, tenant variable missing, platform
 * unsupported, … — derives no watch for it and takes no part in the bridge, so
 * the heartbeat never asks that device to monitor the vendor's service. An
 * authored policy (no applicability) keeps every reachable, OS-matched name.
 */
function applicableServiceNamesByCatalog(
  namesByCatalog: Map<string, string[]>,
  deviceId: string,
  applicability: ManagedRuleApplicability | null,
): Map<string, string[]> {
  if (!applicability || namesByCatalog.size === 0) return namesByCatalog;
  const applicable = new Map<string, string[]>();
  for (const [catalogId, names] of namesByCatalog) {
    if (applicability.isRuleApplicable(deviceId, catalogId)) applicable.set(catalogId, names);
  }
  return applicable;
}

/**
 * The watch list stored for one (policy, device): every derived name, deduped
 * case-insensitively, sorted case-insensitively, then capped. Null when the
 * policy derives nothing for this device, which clears a stale list.
 */
function derivedServiceWatches(
  rules: SoftwarePolicyRuleDefinition[],
  namesByCatalog: Map<string, string[]>,
): Array<{ name: string }> | null {
  const byKey = new Map<string, string>();
  for (const rule of rules) {
    if (!rule.catalogId) continue;
    for (const name of namesByCatalog.get(rule.catalogId) ?? []) {
      const key = name.toLowerCase();
      if (!byKey.has(key)) byKey.set(key, name);
    }
  }
  if (byKey.size === 0) return null;
  if (byKey.size > MAX_DERIVED_SERVICE_WATCHES) {
    console.warn('[SoftwareComplianceWorker] derived service watches truncated; the dropped services stay service_unverified (#6958)', {
      derived: byKey.size,
      cap: MAX_DERIVED_SERVICE_WATCHES,
    });
  }
  return Array.from(byKey.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_DERIVED_SERVICE_WATCHES)
    .map(([, name]) => ({ name }));
}

/**
 * The newest fresh `service` check result per (device, lower(name)), one
 * DISTINCT ON read per chunk of devices. Keyed per device by
 * serviceObservationKey(name) (= watchKey('service', name)).
 */
async function loadServiceObservations(
  deviceIds: string[],
  lowerNames: string[],
  agentVersionByDevice: Map<string, string>,
  now: Date,
): Promise<Map<string, Map<string, ServiceObservation>>> {
  const byDevice = new Map<string, Map<string, ServiceObservation>>();
  if (deviceIds.length === 0 || lowerNames.length === 0) return byDevice;
  const lowerName = sql<string>`lower(${serviceProcessCheckResults.name})`;
  const since = new Date(now.getTime() - SERVICE_STATE_FRESHNESS_MS);
  for (const chunk of chunkArray(deviceIds)) {
    const rows = await db
      .selectDistinctOn([serviceProcessCheckResults.deviceId, lowerName], {
        deviceId: serviceProcessCheckResults.deviceId,
        name: serviceProcessCheckResults.name,
        status: serviceProcessCheckResults.status,
        timestamp: serviceProcessCheckResults.timestamp,
      })
      .from(serviceProcessCheckResults)
      .where(and(
        inArray(serviceProcessCheckResults.deviceId, chunk),
        eq(serviceProcessCheckResults.watchType, 'service'),
        inArray(lowerName, lowerNames),
        gte(serviceProcessCheckResults.timestamp, since),
      ))
      .orderBy(asc(serviceProcessCheckResults.deviceId), asc(lowerName), desc(serviceProcessCheckResults.timestamp));
    for (const row of rows) {
      let observations = byDevice.get(row.deviceId);
      if (!observations) {
        observations = new Map();
        byDevice.set(row.deviceId, observations);
      }
      observations.set(serviceObservationKey(row.name), {
        status: row.status,
        observedAt: row.timestamp,
        agentSupportsAbsence: agentSupportsServiceRunningRule(agentVersionByDevice.get(row.deviceId)),
      });
    }
  }
  return byDevice;
}

/**
 * What a Security agents setting installs on each device of the pass, asked
 * once for all of them (#15438). Null when it cannot be read: the pass then
 * removes nothing. A savepoint, so that the pass still stores its findings.
 */
async function readManagedSoftware(
  policy: Parameters<typeof policyUninstallsByItself>[0] & { id: string },
  installed: Parameters<typeof managedSoftwareOnDevices>[0],
): Promise<Map<string, ManagedCheck> | null> {
  if (!policyUninstallsByItself(policy)) return new Map();
  try {
    return await dbModule.withDbTransactionIfHeld(() => managedSoftwareOnDevices(installed));
  } catch (error) {
    console.error('[SoftwareComplianceWorker] Could not read which software Breeze manages; removing nothing in this pass (#15438)', {
      policyId: policy.id,
      error,
    });
    captureException(error);
    return null;
  }
}

export async function processCheckPolicy(data: CheckPolicyJobData): Promise<{
  policyId: string;
  devicesEvaluated: number;
  violations: number;
  remediationQueued: number;
  installRemediationQueued: number;
  /**
   * #6960, generated (security agents) policies only: devices with at least one
   * rule that is not applicable to them (org not mapped, platform unsupported,
   * …), and the (device, rule) pairs per reason. W03 persists the per-(device,
   * vendor) reasons in `security_agent_device_status`; these counts remain for
   * the pass log.
   */
  notApplicable?: number;
  notApplicableByReason?: Record<string, number>;
}> {
  const [policy] = await db
    .select()
    .from(softwarePolicies)
    .where(and(
      eq(softwarePolicies.id, data.policyId),
      eq(softwarePolicies.isActive, true),
    ))
    .limit(1);

  if (!policy) {
    console.warn(
      `[SoftwareComplianceWorker] Policy ${data.policyId} not found or inactive — job may be stale (queued after deletion)`
    );
    return {
      policyId: data.policyId,
      devicesEvaluated: 0,
      violations: 0,
      remediationQueued: 0,
      installRemediationQueued: 0,
    };
  }

  // Site-ceiling gate contract §3: a queued job carries a generation
  // snapshot from enqueue time. If the policy was edited since, this job's
  // premise (enforce THAT config shape) no longer holds — skip rather than
  // enforce a superseded policy. Every producer stamps the generation (the
  // slot sweep above and scheduleSoftwareComplianceCheck), so a job without a
  // numeric one cannot show its premise still holds and is skipped the same
  // way; the next slot sweep queues the policy again with its generation.
  if (typeof data.generation !== 'number' || policy.approvalGeneration !== data.generation) {
    console.warn(
      typeof data.generation !== 'number'
        // A job queued by an earlier version (or malformed) is not superseded;
        // it simply cannot show which policy shape it was queued for.
        ? `[SoftwareComplianceWorker] Policy ${data.policyId} check job carries no approval generation — skipped without evaluating any device; the next policy sweep (every ${SCAN_INTERVAL_MS / 60000} minutes) queues the policy again with its current generation`
        : `[SoftwareComplianceWorker] Policy ${data.policyId} generation mismatch (job=${data.generation}, current=${policy.approvalGeneration}) — skipping superseded job`
    );
    return {
      policyId: data.policyId,
      devicesEvaluated: 0,
      violations: 0,
      remediationQueued: 0,
      installRemediationQueued: 0,
    };
  }

  // Resolve devices via config policy hierarchy ("closest wins")
  const decidedAt = new Date();
  const resolvedDeviceIds = await resolveDeviceIdsForSoftwarePolicy(policy.id);
  let deviceIds = resolvedDeviceIds;
  if (Array.isArray(data.deviceIds) && data.deviceIds.length > 0) {
    const requested = new Set(data.deviceIds);
    deviceIds = resolvedDeviceIds.filter((id) => requested.has(id));
  }

  // Device→org map for the dual-owner audit rows (#2126): a per-device event
  // under a partner-wide policy (policy.orgId NULL) must carry the DEVICE's
  // org so the org admin can see it, alongside the policy's partnerId.
  //
  // Quick Support exclusion: ephemeral devices (`devices.isEphemeral`) live in
  // the hidden per-partner 'quick_support' org and are a stranger's personal
  // machine borrowed for one ~20-minute session. That org stays inside
  // technicians' accessibleOrgIds for RLS reasons, so a partner-wide policy
  // resolves them like any other device. Filtering them out of this lookup and
  // then narrowing deviceIds to what it returned keeps them out of compliance
  // evaluation AND out of the remediation (software install/uninstall) queue.
  const orgByDevice = new Map<string, string>();
  const osTypeByDevice = new Map<string, string>();
  // #6958 PR E: gates whether a `not_found` service result means "absent".
  const agentVersionByDevice = new Map<string, string>();
  for (const chunk of chunkArray(deviceIds)) {
    const rows = await db
      .select({ id: devices.id, orgId: devices.orgId, osType: devices.osType, agentVersion: devices.agentVersion })
      .from(devices)
      .where(and(inArray(devices.id, chunk), eq(devices.isEphemeral, false), notParkedDeviceCondition()));
    for (const row of rows) {
      orgByDevice.set(row.id, row.orgId);
      osTypeByDevice.set(row.id, row.osType);
      agentVersionByDevice.set(row.id, row.agentVersion);
    }
  }
  deviceIds = deviceIds.filter((id) => orgByDevice.has(id));
  const isFullPass = !(Array.isArray(data.deviceIds) && data.deviceIds.length > 0);

  if (deviceIds.length === 0) {
    if (isFullPass) await settlePolicyForce({ policyId: policy.id, decidedDeviceIds: [], decidedAt, markOthers: true });
    // #6960 W03: a generated policy that reaches nobody any more owns no
    // coverage rows either.
    if (policy.managedByLinkId && isFullPass) {
      await reportCoverageFailure(policy.id, () => pruneAllForPolicy(policy.id));
    }
    return {
      policyId: policy.id,
      devicesEvaluated: 0,
      violations: 0,
      remediationQueued: 0,
      installRemediationQueued: 0,
    };
  }

  const normalizedRules = normalizeSoftwarePolicyRules(policy.rules);
  const remediationOptions = readRemediationOptions(policy.remediationOptions);
  // #6960: a policy generated from a security_agents link installs a vendor's
  // agent with per-org keys. A (device, rule) the vendor cannot serve (org not
  // mapped, platform unsupported, …) is NOT APPLICABLE: its `missing` violation
  // is dropped before anything below reads it, so the device is not reported
  // non-compliant, nothing is queued for it, and it never consumes the
  // (policy, device) attempt budget or cooldown another vendor relies on.
  const managedApplicability: ManagedRuleApplicability | null = policy.managedByLinkId
    ? await loadManagedRuleApplicability(
      { id: policy.id, managedByLinkId: policy.managedByLinkId, rules: normalizedRules },
      deviceIds.map((deviceId) => ({
        deviceId,
        orgId: orgByDevice.get(deviceId)!,
        osType: osTypeByDevice.get(deviceId) ?? '',
      })),
    )
    : null;
  const notApplicableByReason: Record<string, number> = {};
  const notApplicableSample: Array<{ deviceId: string; reasons: string[] }> = [];
  let notApplicableDevices = 0;
  // #9247: rule catalog ids each device was found MISSING this pass (before the
  // applicability filter). Coverage reads `installer_missing` only for those: a
  // missing uploaded installer blocks an install, not a device already covered.
  const missingCatalogIdsByDevice = new Map<string, Set<string>>();
  // Contract D11: ONE arming truth, shared with softwareRemediationWorker.ts and
  // the AI compliance tool. Evaluated once per pass — the policy row cannot
  // change mid-loop, and the generation gate above already refused a job whose
  // policy was edited after enqueue. The uninstall verb is armed per rule
  // (matchArmedUninstallViolations, in the device loop, #8959 W4a).
  const installArming = evaluateSoftwarePolicyArming(policy, 'install');
  const existingByDevice = await readComplianceStateByDevice(policy.id, deviceIds);

  // ---- #5505 W03: orphaned-install reconcile sweep, part 1 of 2 ------------
  // Prefetch only. The DECISION happens per device inside the loop below, in
  // the branch where a stuck status actually blocks progress — a device with
  // nothing missing any more is converging normally and W02's own
  // 'pending' -> 'completed' transition must be left to handle it.
  // See reconcileOrphanedInstallRemediation for why these rows exist at all.
  const reconcileCandidateIds = Array.from(existingByDevice.values())
    .filter(
      (state) =>
        state.installRemediationStatus === 'pending'
        || state.installRemediationStatus === 'in_progress'
    )
    .map((state) => state.deviceId);
  const latestPolicyOwnedInstallByDevice = reconcileCandidateIds.length > 0
    ? await readLatestPolicyOwnedInstallByDevice(policy.id, reconcileCandidateIds)
    : new Map<string, Date>();
  // ---- end reconcile sweep, part 1 ----------------------------------------
  // The same question for the uninstall verb, decided per device below.
  const lostUninstalls = await findLostUninstalls(
    policy.id,
    Array.from(existingByDevice.values()).filter((state) => isUninstallWaiting(state.remediationStatus)).map((state) => state.deviceId),
    (deviceId) => isSoftwareRemediationQueued(policy.id, deviceId),
  );
  const reportedLostUninstalls: string[] = [];
  // #15435: which rows carry the time of a result or a click, not of the
  // attempt, for the devices whose attempt counter may start again below.
  const countedDeviceIds = remediationOptions.gracePeriodHours === 0 ? [] : Array.from(existingByDevice.values())
    .filter((state) => state.uninstallRemediationAttempts > 0 && state.lastRemediationAttempt
      && (!isUninstallWaiting(state.remediationStatus) || lostUninstalls.has(state.deviceId)))
    .map((state) => state.deviceId);
  const sentBeforeStamp = await lastUninstallSentBeforeStamp(policy.id, countedDeviceIds);
  const inventoryByDevice = await getSoftwareInventoryByDeviceIds(deviceIds);
  const managedByDevice = await readManagedSoftware(policy, deviceIds.map((deviceId) => ({ deviceId, rows: inventoryByDevice.get(deviceId) ?? [] })));
  const now = new Date();

  // ---- #6958 PR E: service_running bridge inputs --------------------------
  // Allowlist rules whose catalog item's latest version declares a
  // `service_running` clause for the device's OS: those names become the
  // device's derived service watches, and their fresh check results stand in
  // for (or qualify) inventory evidence in applyServiceRules. Two reads per
  // pass at most (versions, then observations), and none for a policy that
  // cannot derive a name. #10126: on a generated policy only the rules
  // applicable to the device derive names (applicableServiceNamesByCatalog).
  //
  // A failed bridge read must not fail the pass: inventory compliance and the
  // uninstall verb predate the bridge and still run. The pass then says
  // nothing about service_watches (undefined: the stored list and its
  // last_checked-driven delivery survive), applies no service rules, and
  // HOLDS the install verb — without the bridge a zip-installed client reads
  // `missing`, and reinstalling a running client on a read error is worse
  // than waiting one cycle.
  let bridgeVersions: ServiceBridgeVersion[] | null = null;
  const namesByOrgOsMemo = new Map<string, Map<string, string[]>>();
  const serviceNamesByDevice = new Map<string, Map<string, string[]>>();
  const serviceWatchesByDevice = new Map<string, Array<{ name: string }> | null>();
  let observationsByDevice = new Map<string, Map<string, ServiceObservation>>();
  let bridgeUnavailable = false;
  try {
    bridgeVersions = await loadServiceBridgeVersions(
      policy.mode,
      normalizedRules.software ?? [],
      Array.from(new Set(deviceIds.map((id) => orgByDevice.get(id)!))),
    );
    if (bridgeVersions) warnUnparseableDetectionRules(policy.id, bridgeVersions);
    const derivedLowerNames = new Set<string>();
    const devicesWithWatches: string[] = [];
    for (const deviceId of deviceIds) {
      let watches: Array<{ name: string }> | null = null;
      if (bridgeVersions) {
        const names = applicableServiceNamesByCatalog(
          serviceNamesByCatalogFor(bridgeVersions, orgByDevice.get(deviceId)!, osTypeByDevice.get(deviceId) ?? '', namesByOrgOsMemo),
          deviceId,
          managedApplicability,
        );
        serviceNamesByDevice.set(deviceId, names);
        watches = derivedServiceWatches(normalizedRules.software ?? [], names);
      }
      serviceWatchesByDevice.set(deviceId, watches);
      if (watches) {
        devicesWithWatches.push(deviceId);
        for (const watch of watches) derivedLowerNames.add(watch.name.toLowerCase());
      }
    }
    observationsByDevice = await loadServiceObservations(
      devicesWithWatches,
      Array.from(derivedLowerNames),
      agentVersionByDevice,
      now,
    );
  } catch (error) {
    bridgeUnavailable = true;
    serviceWatchesByDevice.clear();
    serviceNamesByDevice.clear();
    console.error('[SoftwareComplianceWorker] service_running bridge inputs failed; evaluating inventory only and holding installs this pass (#6958)', {
      policyId: policy.id,
      error,
    });
    captureException(error);
  }
  // ---- end bridge inputs ----------------------------------------------------

  let violations = 0;
  const remediationTargets = new Set<string>();
  // Feature #5505 W02. Knobs are read ONCE PER PASS — per call, never module
  // load (contract D5); the cap is per policy per pass by definition.
  const installMaxPerPass = resolveInstallRemediationMaxPerPass();
  const installMaxAttempts = resolveInstallRemediationMaxAttempts();
  // #14640 W1: the uninstall attempt limit, read per pass like the knobs above
  // (it is a per-device limit, not a per-pass cap).
  const uninstallMaxAttempts = resolveUninstallRemediationMaxAttempts();
  const installTargets: InstallRemediationTarget[] = [];
  const complianceUpserts: Parameters<typeof upsertSoftwareComplianceStatuses>[0] = [];

  const isArmed = isArmedDenial(policy);
  for (const deviceId of deviceIds) {
    const startedAt = Date.now();
    try {
      const existing = existingByDevice.get(deviceId);
      const inventory = inventoryByDevice.get(deviceId) ?? [];
      const evaluated = evaluateSoftwareInventoryDetailed(policy.mode, normalizedRules, inventory, { isArmed });
      let evaluatedViolations = evaluated.violations;
      // #6958 PR E: the bridge sees only the names of rules applicable to this
      // device (#10126), so a not-applicable rule's `missing` passes through it
      // untouched — never converted to `service_unverified` — and is dropped
      // by the filter below.
      const serviceWatches = serviceWatchesByDevice.get(deviceId) ?? null;
      if (serviceWatches) {
        evaluatedViolations = applyServiceRules({
          mode: policy.mode,
          violations: evaluatedViolations,
          rules: normalizedRules.software ?? [],
          inventoryMatchedRules: evaluated.matchedRules,
          serviceNamesByCatalogId: serviceNamesByDevice.get(deviceId) ?? new Map(),
          observations: observationsByDevice.get(deviceId) ?? new Map(),
          now,
        });
      }
      // #6960 / #10126: the managed-applicability filter runs AFTER the bridge,
      // over everything the pass will store. The bridge ADDS a not_running /
      // service_unverified for an inventory-matched rule (no `missing` to
      // drop); filtering before it let those through unfiltered. With the
      // names narrowed above the bridge cannot produce one for a
      // not-applicable rule any more; this ordering keeps that true if the
      // narrowing ever regresses.
      if (managedApplicability) {
        const missingHere = new Set<string>();
        for (const violation of evaluatedViolations) {
          const catalogId = violation.type === 'missing' ? violation.rule?.catalogId : undefined;
          if (catalogId) missingHere.add(catalogId);
        }
        missingCatalogIdsByDevice.set(deviceId, missingHere);
        const filtered = managedApplicability.filterViolations(deviceId, evaluatedViolations);
        evaluatedViolations = filtered.violations;
        if (filtered.notApplicable.length > 0) {
          notApplicableDevices += 1;
          if (notApplicableSample.length < 10) {
            notApplicableSample.push({ deviceId, reasons: filtered.notApplicable.map((entry) => entry.reason) });
          }
          for (const entry of filtered.notApplicable) {
            notApplicableByReason[entry.reason] = (notApplicableByReason[entry.reason] ?? 0) + 1;
          }
        }
      }
      const violationsWithStableTimestamps = withStableViolationTimestamps(
        evaluatedViolations,
        existing?.violations ?? null
      );
      const status = violationsWithStableTimestamps.length > 0 ? 'violation' : 'compliant';

      let remediationStatus: SoftwarePolicyRemediationStatus | undefined;
      if (status === 'compliant') {
        if (
          existing?.remediationStatus
          && existing.remediationStatus !== 'none'
          && existing.remediationStatus !== 'completed'
        ) {
          remediationStatus = 'completed';
        }
      } else if (existing?.remediationStatus === 'completed') {
        remediationStatus = 'none';
      }

      // ---- Feature #5505 W02: the install verb -------------------------------
      // Keyed on "does this device have a `missing` violation", NOT on the
      // overall compliance status: a device can be in `violation` purely
      // because of unauthorized software while having nothing missing, and the
      // two verbs must not read each other's condition.
      const hasMissingViolation = violationsWithStableTimestamps.some((v) => v.type === 'missing');
      // #6958 PR E: a no-inventory rule whose `missing` became
      // `service_unverified` is a telemetry gap, not "desired state reached".
      // Settling/resetting here would let a rule that alternates missing ↔
      // unverified reset the #5505 consecutive-attempt loop guard forever, so
      // the install axis is HELD (neither settled nor reset) until the
      // service is observed. An inventory-matched rule's unverified does not
      // hold: inventory already proves the install. A permitted rule of the
      // same name proves nothing about the required one, so an Approve never
      // resets the counter.
      const installAxisHeld = bridgeUnavailable || violationsWithStableTimestamps.some((v) =>
        v.type === 'service_unverified'
        && !requiredRuleMatched(normalizedRules.software ?? [], evaluated.matchedRules, v.rule));

      let installRemediationStatus: SoftwarePolicyInstallRemediationStatus | undefined;
      let installRemediationAttempts: number | undefined;
      if (!hasMissingViolation && !installAxisHeld) {
        // Desired state reached. Mirrors the uninstall transition above: a
        // working status settles to 'completed', and the CONSECUTIVE counter
        // resets so a future recurrence starts with a full attempt budget.
        // 'gave_up' also settles to 'completed' — the software is present now,
        // however it got there, and leaving a permanent tombstone on a healthy
        // device would be a lie.
        if (
          existing?.installRemediationStatus
          && existing.installRemediationStatus !== 'none'
          && existing.installRemediationStatus !== 'completed'
        ) {
          installRemediationStatus = 'completed';
        }
        if ((existing?.installRemediationAttempts ?? 0) > 0) {
          installRemediationAttempts = 0;
        }
      } else if (hasMissingViolation && !bridgeUnavailable && existing?.installRemediationStatus === 'completed') {
        // It came back. Clear the stale success so the next decision is not read
        // against a status describing a previous cycle.
        installRemediationStatus = 'none';
      }

      if (hasMissingViolation && installArming.armed && !bridgeUnavailable) {
        // #5505 W03 reconcile sweep, part 2 of 2. This device still wants
        // software AND the policy is armed, so a live-but-orphaned status here
        // is exactly the stuck state: shouldQueueAutoRemediation would read it
        // as in_progress forever. Reconciling in place feeds the corrected
        // values straight into the gate, so the SAME pass that unsticks the row
        // also queues it — and the corrected values ride out on the upsert
        // below rather than needing their own UPDATE statement.
        const reconciled = reconcileOrphanedInstallRemediation({
          installRemediationStatus: existing?.installRemediationStatus ?? null,
          lastInstallRemediationAttempt: existing?.lastInstallRemediationAttempt ?? null,
          installRemediationAttempts: existing?.installRemediationAttempts ?? 0,
          latestPolicyOwnedDeploymentAt: latestPolicyOwnedInstallByDevice.get(deviceId) ?? null,
        });
        if (reconciled) {
          console.warn(
            `[SoftwareComplianceWorker] Reconciled orphaned install-remediation row for policy ${policy.id} device ${deviceId} (#5505 W03)`
          );
          installRemediationStatus = reconciled.installRemediationStatus;
          installRemediationAttempts = reconciled.installRemediationAttempts;
        }

        const installDecision = decideInstallRemediation({
          violations: violationsWithStableTimestamps,
          previousInstallStatus:
            reconciled?.installRemediationStatus ?? existing?.installRemediationStatus ?? null,
          lastInstallAttempt:
            reconciled ? reconciled.lastInstallRemediationAttempt : (existing?.lastInstallRemediationAttempt ?? null),
          attempts: reconciled?.installRemediationAttempts ?? existing?.installRemediationAttempts ?? 0,
          now,
          gracePeriodHours: remediationOptions.gracePeriodHours,
          cooldownMinutes: remediationOptions.cooldownMinutes,
          maxAttempts: installMaxAttempts,
          // Cap is measured against what THIS pass has already committed to.
          capRemaining: installMaxPerPass - installTargets.length,
        });

        if (installDecision.queue) {
          installTargets.push({
            deviceId,
            catalogIds: installDecision.catalogIds,
            attempt: installDecision.attempt,
          });
          recordSoftwareRemediationDecision('install_queued');
        } else {
          recordSoftwareRemediationDecision(`install_${installDecision.reason}`);
          const skipStatus = installStatusForSkip(installDecision.reason);
          if (skipStatus) {
            installRemediationStatus = skipStatus;
          }
          // Audit the give-up ONCE, on the transition. Firing it every pass
          // would put one row per device per 15 minutes into
          // software_policy_audit for as long as the policy stays armed.
          if (skipStatus === 'gave_up' && existing?.installRemediationStatus !== 'gave_up') {
            fireAudit({
              orgId: policy.orgId ?? orgByDevice.get(deviceId) ?? null,
              partnerId: policy.partnerId,
              policyId: policy.id,
              deviceId,
              action: SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS.gaveUp,
              actor: 'system',
              details: {
                policyName: policy.name,
                attempts: existing?.installRemediationAttempts ?? 0,
                maxAttempts: installMaxAttempts,
              },
            });
          }
        }
      }
      // ---- end install verb -------------------------------------------------

      // ---- The uninstall verb -------------------------------------------------
      // Two INDEPENDENT gates over the same violation set (spec §2). A policy
      // may arm both, one, or neither, and a device may be queued for both
      // verbs in one pass: removing an unauthorised app and installing a
      // required one are not in conflict.
      //
      // #14640 W1 (spec OD-7: 5 attempts, then gave_up): a consecutive-attempt limit, as the install verb has.
      // The counter is added to by the remediation worker on each automatic
      // dispatch; this pass resets it and decides the give-up.
      // #8959 W4a: armed per rule. With automatic uninstall off on the policy,
      // only the titles of its armed `autoRemove` rules count (a finding names
      // the armed one of the rules that match); a protected
      // title (the Breeze agent, Breeze Assist) never does, so it is never
      // queued and never uses up the attempt budget.
      // #15438: nor does what a Security agents setting installs on the device.
      // Its finding stays, and is nothing to remove here or below.
      const armedFindings = matchArmedUninstallViolations(policy, normalizedRules, violationsWithStableTimestamps);
      const managedHere = managedByDevice?.get(deviceId);
      const armedUnauthorized = managedHere ? armedFindings.filter((violation) => !managedHere(violation.software)) : armedFindings;
      const uninstallAxisArmed = armedUnauthorized.length > 0;
      // #15435: each title waits for itself, and nothing is removed for a policy
      // that went out of force on the device while this pass ran.
      const force = forceAfterPass(existing, decidedAt);
      const wait = { gracePeriodHours: remediationOptions.gracePeriodHours, inForceSince: force.since };
      const due = force.inForce ? dueForRemoval(armedUnauthorized, wait, now) : [];
      let uninstallRemediationAttempts: number | undefined;
      if (uninstallAxisArmed && managedByDevice === null) {
        // Which titles are managed is unknown, so this pass removes nothing and
        // leaves the state of the uninstalls, the counter included, as it is.
        recordSoftwareRemediationDecision('managed_software_unknown');
      } else if (!uninstallAxisArmed) {
        // Nothing armed to remove any more (removed, or the policy disarmed):
        // a recurrence starts with a full budget, and a give-up is over. A
        // compliant device already settled 'gave_up' to 'completed' above.
        if ((existing?.uninstallRemediationAttempts ?? 0) > 0) {
          uninstallRemediationAttempts = 0;
        }
        if (existing?.remediationStatus === 'gave_up' && remediationStatus === undefined) {
          remediationStatus = 'none';
        }
        // Asked for by a person (the policy orders no removal), and not sent in time.
        if (status === 'violation' && lostUninstalls.has(deviceId)) {
          remediationStatus = 'failed';
          reportedLostUninstalls.push(deviceId);
          recordSoftwareRemediationDecision('uninstall_lost');
        }
      } else {
        const lost = lostUninstalls.has(deviceId);
        const lostTooLongAgo = lost && !lostUninstallIsRecent({
          earliestDetectedAt: earliestWaitStart(armedUnauthorized, force.since, now),
          lastAttemptAt: existing?.lastRemediationAttempt ?? null,
          policySavedAt: policy.updatedAt,
          now,
          ...remediationOptions,
        });
        if (lost) {
          remediationStatus = 'none';
          recordSoftwareRemediationDecision('uninstall_lost');
        }
        // A budget that is used up is what keeps a given-up row given up.
        if (lostTooLongAgo) {
          uninstallRemediationAttempts = uninstallMaxAttempts;
          reportedLostUninstalls.push(deviceId);
        }
        let attempts = lostTooLongAgo ? uninstallMaxAttempts : existing?.uninstallRemediationAttempts ?? 0;
        const previous = lost ? 'none' : existing?.remediationStatus ?? null;
        // An attempt still in flight is waited for first, so the give-up
        // carries the last attempt's result and a late result cannot undo it.
        const inFlight = isUninstallWaiting(previous);
        // #15435: the counter is one for the device, and its titles come due one
        // after another. One that came due after the last attempt was sent starts
        // it again, or it would never be tried once another title used the budget.
        // A device reported as lost has no such moment, and what it lost stays
        // unsent: there only a title that came due within that same limit counts.
        const lastSentAt = existing?.uninstallReportedLost
          ? new Date(Math.max(existing.lastRemediationAttempt?.getTime() ?? 0, now.getTime() - LOST_UNINSTALL_MAX_AGE_HOURS * 3_600_000))
          : sentBeforeStamp.get(deviceId) ?? existing?.lastRemediationAttempt ?? null;
        if (attempts > 0 && !inFlight && !lostTooLongAgo && cameDueSince(due, wait, lastSentAt, now)) {
          attempts = 0;
          uninstallRemediationAttempts = 0;
          if (previous === 'gave_up') remediationStatus = 'none';
        }
        if (!inFlight && attempts >= uninstallMaxAttempts) {
          remediationStatus = 'gave_up';
          recordSoftwareRemediationDecision('attempts_exhausted');
          // Audit the give-up ONCE, on the transition (as the install verb does).
          if (previous !== 'gave_up') {
            fireAudit({
              orgId: policy.orgId ?? orgByDevice.get(deviceId) ?? null,
              partnerId: policy.partnerId,
              policyId: policy.id,
              deviceId,
              action: SOFTWARE_POLICY_UNINSTALL_AUDIT_ACTIONS.gaveUp,
              actor: 'system',
              details: {
                policyName: policy.name,
                ...(lostTooLongAgo ? { reason: 'not_sent_in_time' } : { attempts }),
                maxAttempts: uninstallMaxAttempts,
              },
            });
          }
        } else {
          const remediationDecision = shouldQueueAutoRemediation({
            violations: armedUnauthorized,
            violationType: 'unauthorized',
            anyDue: due.length > 0,
            previousRemediationStatus: previous,
            lastRemediationAttempt: existing?.lastRemediationAttempt ?? null,
            now,
            gracePeriodHours: remediationOptions.gracePeriodHours,
            cooldownMinutes: remediationOptions.cooldownMinutes,
          });

          if (remediationDecision.queue) {
            remediationTargets.add(deviceId);
            recordSoftwareRemediationDecision('queued');
          } else {
            recordSoftwareRemediationDecision(remediationDecision.reason ?? 'skipped');
          }
        }
      }
      // ---- end uninstall verb -----------------------------------------------

      complianceUpserts.push({
        deviceId,
        policyId: policy.id,
        status,
        violations: violationsWithStableTimestamps,
        checkedAt: now,
        decidedAt,
        remediationStatus,
        installRemediationStatus,
        installRemediationAttempts,
        uninstallRemediationAttempts,
        // undefined when the bridge failed: leave the stored list alone.
        serviceWatches: bridgeUnavailable ? undefined : serviceWatches,
      });
      recordSoftwarePolicyEvaluation(policy.mode, status, Date.now() - startedAt, 'evaluated');

      if (status === 'violation') {
        violations += 1;
        recordSoftwarePolicyViolation(policy.mode, violationsWithStableTimestamps.length);

        // Changes only: the same findings on the next pass write nothing.
        if (existing?.status !== 'violation' || existing.outOfForceAt || !sameFindings(existing.violations, violationsWithStableTimestamps)) {
          fireAudit({
            orgId: policy.orgId ?? orgByDevice.get(deviceId) ?? null,
            partnerId: policy.partnerId,
            policyId: policy.id,
            deviceId,
            action: 'violation_detected',
            actor: 'system',
            details: {
              mode: policy.mode,
              violationCount: violationsWithStableTimestamps.length,
            },
          });
        }
      } else if (existing?.status === 'violation') {
        fireAudit({
          orgId: policy.orgId ?? orgByDevice.get(deviceId) ?? null,
          partnerId: policy.partnerId,
          policyId: policy.id,
          deviceId,
          action: 'violation_cleared',
          actor: 'system',
          details: { mode: policy.mode },
        });
      }
    } catch (error) {
      console.error('[SoftwareComplianceWorker] Device compliance evaluation failed', {
        policyId: policy.id,
        deviceId,
        error,
      });
      captureException(error);
      complianceUpserts.push({
        deviceId,
        policyId: policy.id,
        status: 'unknown',
        violations: [],
        checkedAt: now,
        decidedAt,
      });
      recordSoftwarePolicyEvaluation(policy.mode, 'unknown', Date.now() - startedAt, 'error');

      fireAudit({
        orgId: policy.orgId ?? orgByDevice.get(deviceId) ?? null,
        partnerId: policy.partnerId,
        policyId: policy.id,
        deviceId,
        action: 'compliance_check_failed',
        actor: 'system',
        details: {
          mode: policy.mode,
          error: error instanceof Error ? error.message : 'Unknown compliance evaluation error',
        },
      });
    }
  }

  if (complianceUpserts.length > 0) {
    await settlePolicyForce({ policyId: policy.id, decidedDeviceIds: deviceIds, decidedAt, markOthers: isFullPass });
    await upsertSoftwareComplianceStatuses(complianceUpserts);
  }
  for (const chunk of chunkArray(reportedLostUninstalls)) {
    await db
      .update(softwareComplianceStatus)
      .set({ remediationErrors: [{ message: LOST_UNINSTALL_MESSAGE }] })
      .where(and(eq(softwareComplianceStatus.policyId, policy.id), inArray(softwareComplianceStatus.deviceId, chunk)));
  }

  let remediationQueued = 0;
  const remediationTargetIds = Array.from(remediationTargets);
  if (remediationTargetIds.length > 0) {
    remediationQueued = await scheduleSoftwareRemediation(policy.id, remediationTargetIds);

    if (remediationQueued > 0) {
      // #14640 W1: `pending` only. The cooldown stamp (last_remediation_attempt)
      // is written by the remediation worker when it dispatches a command. A
      // stamp written here, at enqueue, could be read by the very job this pass
      // enqueued, which then deferred itself for the whole cooldown and queued
      // nothing (bug #14672).
      for (const chunk of chunkArray(remediationTargetIds)) {
        await db
          .update(softwareComplianceStatus)
          .set({
            remediationStatus: 'pending',
          })
          .where(and(
            eq(softwareComplianceStatus.policyId, policy.id),
            inArray(softwareComplianceStatus.deviceId, chunk),
          ));
      }
    }

    fireAudit({
      orgId: policy.orgId,
      partnerId: policy.partnerId,
      policyId: policy.id,
      action: 'remediation_scheduled',
      actor: 'system',
      details: {
        targetCount: remediationTargetIds.length,
        queuedCount: remediationQueued,
        deferredCount: Math.max(0, remediationTargetIds.length - remediationQueued),
        ruleCount: normalizedRules.software.length,
      },
    });

    recordSoftwareRemediationDecision('scheduled', remediationQueued);
  }

  let installRemediationQueued = 0;
  if (installTargets.length > 0) {
    // Placed AFTER the upsertSoftwareComplianceStatuses flush above, so every
    // row this block is about to UPDATE is guaranteed to exist.
    const enqueuedDeviceIds = await scheduleSoftwareInstallRemediation(
      policy.id,
      installTargets,
      policy.approvalGeneration,
      now,
    );
    installRemediationQueued = enqueuedDeviceIds.length;

    if (enqueuedDeviceIds.length > 0) {
      const attemptedAt = new Date();
      for (const chunk of chunkArray(enqueuedDeviceIds)) {
        await db
          .update(softwareComplianceStatus)
          .set({
            installRemediationStatus: 'pending',
            lastInstallRemediationAttempt: attemptedAt,
            // Incremented in SQL, not from the value read at the top of the
            // pass: this is the authoritative counter, and doing the arithmetic
            // in the statement keeps it correct even if a concurrent pass or the
            // W03 processor touched the row in between.
            installRemediationAttempts: sql`${softwareComplianceStatus.installRemediationAttempts} + 1`,
          })
          .where(and(
            eq(softwareComplianceStatus.policyId, policy.id),
            inArray(softwareComplianceStatus.deviceId, chunk),
          ));
      }
    }

    fireAudit({
      orgId: policy.orgId,
      partnerId: policy.partnerId,
      policyId: policy.id,
      action: SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS.queued,
      actor: 'system',
      details: {
        targetCount: installTargets.length,
        queuedCount: installRemediationQueued,
        deferredCount: Math.max(0, installTargets.length - installRemediationQueued),
        maxPerPass: installMaxPerPass,
        maxAttempts: installMaxAttempts,
      },
    });

    recordSoftwareRemediationDecision('install_scheduled', installRemediationQueued);
  }

  if (managedApplicability) {
    // #6960 W03: durable per-(device, vendor) applicability, keyed on the
    // DEVICE's org (orgByDevice), never the policy owner's.
    const applicability = managedApplicability;
    await reportCoverageFailure(policy.id, () => {
      const entries: ManagedApplicabilityEntry[] = [];
      for (const deviceId of deviceIds) {
        const missingCatalogIds = missingCatalogIdsByDevice.get(deviceId);
        for (const readiness of applicability.evaluateDevice(deviceId, missingCatalogIds ? { missingCatalogIds } : undefined)) {
          entries.push({
            deviceId,
            orgId: orgByDevice.get(deviceId)!,
            vendor: readiness.vendor,
            notApplicableReason: readiness.result.ok ? null : readiness.result.reason,
          });
        }
      }
      return recordManagedPolicyApplicability({
        policyId: policy.id,
        entries,
        prune: isFullPass ? { deviceIds, vendors: applicability.vendors() } : null,
      });
    });
  }

  if (managedApplicability && notApplicableDevices > 0) {
    console.info('[SoftwareComplianceWorker] Managed security-agent rules not applicable to some devices', {
      policyId: policy.id,
      managedByLinkId: policy.managedByLinkId,
      devices: notApplicableDevices,
      byReason: notApplicableByReason,
      sample: notApplicableSample,
    });
  }

  return {
    policyId: policy.id,
    devicesEvaluated: deviceIds.length,
    violations,
    remediationQueued,
    installRemediationQueued,
    ...(managedApplicability ? { notApplicable: notApplicableDevices, notApplicableByReason } : {}),
  };
}

/**
 * Coverage state is observability for the security-agents feature, not part of
 * compliance enforcement: a failed write is reported (and retried by the next
 * pass) but never fails the compliance pass that already queued installs.
 * The store runs in its own transaction, so it cannot poison this one.
 */
async function reportCoverageFailure(policyId: string, write: () => Promise<unknown>): Promise<void> {
  try {
    await write();
  } catch (error) {
    console.error('[SoftwareComplianceWorker] Failed to persist security-agent coverage applicability', { policyId, error });
    captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
      service: 'securityAgentCoverage',
      operation: 'recordManagedPolicyApplicability',
      policyId,
    });
  }
}

export function createSoftwareComplianceWorker(): Worker<SoftwareComplianceJobData> {
  return new Worker<SoftwareComplianceJobData>(
    SOFTWARE_COMPLIANCE_QUEUE,
    async (job: Job<SoftwareComplianceJobData>) => {
      return runWithSystemDbAccess(async () => {
        if (job.data.type === 'scan-policies') {
          return processScanPolicies();
        }
        return processCheckPolicy(job.data);
      });
    },
    {
      connection: getBullMQConnection(),
      name: featureWorkerName(),
      concurrency: 4,
      lockDuration: 300_000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
      settings: {
        backoffStrategy: (attemptsMade: number) => Math.min(attemptsMade * 5000, 30000),
      },
    }
  );
}

async function scheduleComplianceScan(): Promise<void> {
  const queue = getSoftwareComplianceQueue();
  const existing = await queue.getRepeatableJobs();
  for (const job of existing) {
    if (job.name === 'scan-policies') {
      await queue.removeRepeatableByKey(job.key);
    }
  }

  await queue.add(
    'scan-policies',
    { type: 'scan-policies' },
    {
      repeat: { every: SCAN_INTERVAL_MS },
      removeOnComplete: { count: 20 },
      removeOnFail: { count: 50 },
    }
  );
}

export async function initializeSoftwareComplianceWorker(): Promise<void> {
  softwareComplianceWorker = createSoftwareComplianceWorker();
  attachWorkerObservability(softwareComplianceWorker, 'softwareComplianceWorker');

  softwareComplianceWorker.on('error', (error) => {
    console.error('[SoftwareComplianceWorker] Worker error', { error });
    captureException(error);
  });

  softwareComplianceWorker.on('failed', (job, error) => {
    const data = job?.data as { type?: string; policyId?: string } | undefined;
    console.error('[SoftwareComplianceWorker] Job failed', {
      jobId: job?.id,
      jobType: data?.type,
      policyId: data?.policyId,
      error,
    });
    captureException(error);
  });

  try {
    await scheduleComplianceScan();
    console.log('[SoftwareComplianceWorker] Initialized');
  } catch (error) {
    console.error('[SoftwareComplianceWorker] Failed to schedule compliance scan — scans will not run:', error);
    captureException(error);
  }
}

export async function shutdownSoftwareComplianceWorker(): Promise<void> {
  if (softwareComplianceWorker) {
    await softwareComplianceWorker.close();
    softwareComplianceWorker = null;
  }

  if (softwareComplianceQueue) {
    await softwareComplianceQueue.close();
    softwareComplianceQueue = null;
  }
}

/**
 * Queue a compliance check of one policy (or, without `policyId`, a scan of
 * all of them). Returns the job id.
 *
 * Called inside a DB context, the check is queued once that context's
 * transaction has committed, and not at all if it rolls back (#14839): the
 * worker reads the policy on its own connection and skips a job whose
 * generation is not the committed one, so a check queued by the write that
 * bumped the generation was skipped whenever the worker was free. The caller
 * then has its answer before the queue does, and a failure to queue is reported
 * here; the next policy sweep makes the check. `waitForQueue` is for a caller
 * that wrote nothing and must answer with that failure.
 */
export async function scheduleSoftwareComplianceCheck(
  policyId?: string,
  deviceIds?: string[],
  generation?: number,
  options: { waitForQueue?: boolean } = {},
): Promise<string> {
  const queue = getSoftwareComplianceQueue();
  const uniqueDeviceIds = Array.isArray(deviceIds)
    ? Array.from(new Set(deviceIds.filter((id) => typeof id === 'string' && id.length > 0)))
    : undefined;

  // Site-ceiling gate contract §3: most callers (create, /check,
  // agents/helpers.ts, aiToolsCompliance.ts) don't have a fresh row in hand
  // to pass a generation with — only the PATCH route does. Backfill from the
  // current row here so the worker's mismatch comparison is armed for every
  // enqueue path, not just PATCH. If the row can't be found, leave it
  // undefined — existing (opt-out) behavior.
  let resolvedGeneration = generation;
  if (resolvedGeneration === undefined && policyId) {
    const [current] = await db
      .select({ approvalGeneration: softwarePolicies.approvalGeneration })
      .from(softwarePolicies)
      .where(eq(softwarePolicies.id, policyId))
      .limit(1);
    resolvedGeneration = current?.approvalGeneration;
  }

  // '-' separator (not ':') — BullMQ rejects custom jobIds whose colon-split
  // length !== 3, and this 5-part id would throw. See #1101. The generation is
  // part of it (#14839): a save within the window of an earlier check is
  // another check, and the earlier job, still waiting, would be skipped as
  // superseded.
  const jobId = policyId
    ? [
      'software-compliance',
      policyId,
      stableShortHash(JSON.stringify(uniqueDeviceIds ?? [])),
      resolvedGeneration ?? 'none',
      Math.floor(Date.now() / ON_DEMAND_DEDUPE_WINDOW_MS).toString(36),
    ].join('-')
    : undefined;

  const enqueue = async (): Promise<string> => {
    const job = await queue.add(
      policyId ? 'check-policy' : 'scan-policies',
      policyId
        ? {
          type: 'check-policy',
          policyId,
          deviceIds: uniqueDeviceIds,
          generation: resolvedGeneration,
        }
        : {
          type: 'scan-policies',
        },
      {
        jobId,
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 200 },
        attempts: 3,
        backoff: { type: 'exponential' as const, delay: 5000 },
      }
    );
    return String(job.id);
  };

  if (!jobId || options.waitForQueue || !dbModule.hasDbAccessContext()) return enqueue();

  dbModule.runAfterDbContextCommit('softwareCompliance.check', async () => {
    try {
      await enqueue();
    } catch (error) {
      console.error(`[SoftwareComplianceWorker] Could not queue the compliance check of policy ${policyId}; the next policy sweep checks it:`, error);
      captureException(error, undefined, { area: 'softwareCompliance.queueCheck' });
    }
  });
  return jobId;
}
