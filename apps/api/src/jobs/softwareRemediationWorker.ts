import { Job, Queue, Worker } from 'bullmq';
import { and, eq, gt, gte, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import * as dbModule from '../db';
import { deviceCommands, devices, organizations, softwareComplianceStatus, softwarePolicies, softwareRemediationRequests, type RemediationError, type SoftwarePolicyRulesDefinition, type SoftwarePolicyViolation, type SoftwareRemediationTitle } from '../db/schema';
import { recordSoftwareRemediationDecision } from '../routes/metrics';
import { getBullMQConnection } from '../services/redis';
import { featureWorkerName } from '../services/serverFeatureNames';
import { isReusableState } from '../services/bullmqUtils';
import { CommandTypes, queueCommand } from '../services/commandQueue';
import { defaultOfflinePolicy, deliverByFor, deliveryTtlMs } from '../services/commandOfflinePolicy';
import { getCommandTimeoutMs } from '../services/commandTimeouts';
import {
  evaluateSoftwareInventoryDetailed,
  evaluateSoftwarePolicyArming,
  getSoftwareInventoryByDeviceIds,
  hasArmedRemovalRule,
  isArmedDenial,
  matchesSoftwareRule,
  matchArmedUninstallViolations,
  removalRuleOfFinding,
  withLiveDenialStart,
  normalizeSoftwarePolicyRules,
  recordSoftwarePolicyAudit,
  SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS,
} from '../services/softwarePolicyService';
import { readRemovalGracePeriodHours } from '../services/softwarePolicyRemovalArming';
import { dueForRemoval } from '../services/softwareRemovalWait';
import { isProtectedSoftwareTitle, PROTECTED_SOFTWARE_TITLE_MESSAGE } from '../services/softwareProtectedTitles';
import { resolveSecurityAgentsLinkForDevice, resolveSoftwarePolicyForDevice } from '../services/featureConfigResolver';
import { managedSoftwareOnDevices, nothingManaged, type ManagedCheck } from '../services/softwareManagedTitles';
import { remediationTitleKey } from '../services/softwarePolicyRemediationPreview';
import {
  loadManagedRuleApplicability,
  type ManagedRuleApplicability,
} from '../services/securityAgents/managedRuleApplicability';
import type { ReadinessReason } from '../services/securityAgents/installerReadiness';
import {
  createPolicyOwnedInstallDeployment,
  hasPolicyOwnedInstallSince,
  hasUnfinishedPolicyOwnedInstall,
  resolvePolicyInstallTarget,
  type PolicyInstallSkipReason,
  type PolicyInstallTarget,
} from '../services/softwarePolicyInstallRemediation';
import { captureException } from '../services/sentry';
import { TenantInactiveCommandRefusedError } from '../services/tenantWorkEligibility';
import { attachWorkerObservability } from './workerObservability';
import { notParkedDeviceCondition } from '../services/unassignedPool/selectorPredicate';

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  if (typeof withSystem !== 'function') {
    const msg = '[SoftwareRemediationWorker] withSystemDbAccessContext unavailable — DB operations may bypass RLS';
    console.error(msg);
    captureException(new Error(msg));
  }
  return typeof withSystem === 'function' ? withSystem(fn) : fn();
};

function fireAudit(input: Parameters<typeof recordSoftwarePolicyAudit>[0]): void {
  recordSoftwarePolicyAudit(input).catch((err) => {
    console.error('[SoftwareRemediationWorker] Audit write failed:', err);
  });
}

const SOFTWARE_REMEDIATION_QUEUE = 'software-remediation';
// #3553: how long a minted manual authorization stays valid if its job never
// runs. Generous vs the worker's retry/backoff (attempts=3, ≤30s) but bounded so
// an unconsumed authorization cannot linger indefinitely.
const MANUAL_REQUEST_TTL_MS = 60 * 60 * 1000;
const DEFAULT_REMEDIATION_COOLDOWN_MINUTES = 120;

/**
 * How far back an unfinished `software_uninstall` can still be in flight
 * (#14640 W1): the standard delivery window plus the uninstall's execution
 * timeout. A fixed 24 hours let a command still waiting for an offline device
 * (it waits up to the delivery window) be queued a second time. Read per call,
 * so the delivery-window environment override applies.
 */
function inFlightUninstallLookbackMs(): number {
  return deliveryTtlMs('standard') + getCommandTimeoutMs(CommandTypes.SOFTWARE_UNINSTALL);
}

/**
 * How a remediation job was produced (#3543).
 *
 * - `auto`   — the compliance evaluator queued it because the policy is armed.
 *              The worker re-verifies arming before uninstalling anything.
 * - `manual` — an operator explicitly requested it through the MFA-gated,
 *              permission-gated `POST /software-policies/:id/remediate` route.
 *              `enforceMode`/`autoUninstall` authorise UNATTENDED remediation
 *              ("Enforce (auto-remediate)" in the UI), so they do not gate a
 *              deliberate human action — forcing an admin to arm automatic
 *              fleet-wide remediation just to run one reviewed uninstall would
 *              be strictly more dangerous than the click they asked for.
 *
 * Anything else — including a job enqueued before this field existed — is
 * treated as `auto` and therefore gated. Provenance fails closed.
 */
export type SoftwareRemediationTrigger = 'auto' | 'manual';

type RemediateDeviceJobData = {
  type: 'remediate-device';
  policyId: string;
  deviceId: string;
  /** Absent on jobs enqueued before #3543; read via readTrigger (fails closed). */
  trigger?: SoftwareRemediationTrigger;
  /** User id behind a `manual` trigger, for the audit trail. */
  requestedByUserId?: string | null;
  /**
   * #3553: id of the durable single-use software_remediation_requests row that
   * authorizes this MANUAL job. `trigger:'manual'` is only honored when this id
   * resolves to a matching, unconsumed, unexpired, ownership-coherent row —
   * otherwise the job is downgraded to `auto` and re-checked against the arming
   * gate. Absent on `auto` jobs and on pre-#3553 manual jobs (fail closed).
   */
  manualRequestId?: string;
};

/**
 * Install remediation (feature #5505). A SIBLING type, deliberately not a
 * widened RemediateDeviceJobData:
 *
 *  - The uninstall auto path keys its BullMQ jobId on
 *    `software-remediation-${policyId}-${deviceId}`. A device may legitimately
 *    be queued for BOTH verbs in one compliance pass (spec §2) — removing an
 *    unauthorised app and installing a required one are not in conflict — so a
 *    shared key would silently dedupe one verb into the other.
 *  - processRemediateDevice is uninstall-specific end to end: it consumes a
 *    single-use manual-authorization row (#3553), selects `unauthorized`
 *    violations and writes the remediation_status column. Install traffic must
 *    not travel through that machinery, where a forged trigger:'manual' could
 *    consume an uninstall authorization.
 *
 * W02 (#5507) DEFINES this payload and produces it; W03 (#5508) consumes it and
 * replaces the parking branch in createSoftwareRemediationWorker below.
 */
export type InstallRemediateDeviceJobData = {
  type: 'install-remediate-device';
  policyId: string;
  deviceId: string;
  /**
   * Catalog item ids to install, deduped, in rule order. NEVER empty —
   * scheduleSoftwareInstallRemediation refuses a target that would produce an
   * empty list, because a deployment with no install target cannot satisfy
   * software_deployments_one_target_chk.
   */
  catalogIds: string[];
  /**
   * policy.approval_generation at enqueue time (site-ceiling gate contract §3).
   * W03 re-reads the policy and skips a job whose premise was edited away.
   */
  generation: number;
  /**
   * 1-based consecutive attempt this job represents, for the audit trail.
   * OBSERVABILITY ONLY: software_compliance_status.install_remediation_attempts,
   * incremented in SQL by the compliance worker, is authoritative.
   */
  attempt: number;
  /**
   * When the check that asked for this install read the device (ISO). The job
   * may run before that check has committed its `last_checked`. Absent on jobs
   * queued by an earlier version.
   */
  checkedAt?: string;
};

type SoftwareRemediationJobData = RemediateDeviceJobData | InstallRemediateDeviceJobData;

/**
 * Job data is untrusted input: BullMQ payloads live in Redis and carry no
 * authentication of their own. Only the exact literal 'manual' skips the arming
 * gate, and the worker records a loud audit event when it does, so a forged
 * override is at least always visible in the forensic trail.
 */
function readTrigger(data: RemediateDeviceJobData): SoftwareRemediationTrigger {
  return data.trigger === 'manual' ? 'manual' : 'auto';
}

/** The titles that a person's order covers, and when they gave it (#15436). */
export type RemediationOrder = { titles: SoftwareRemediationTitle[]; orderedAt: Date };

export type ManualAuthorizationResult = {
  authorized: boolean;
  requestedByUserId: string | null;
  /** Null: not authorized, or an order from before orders held titles. That one covers every finding. */
  order: RemediationOrder | null;
  /** Not authorized because an earlier run of the same job used the order. Absent for every other reason. */
  alreadyUsed?: true;
};

/**
 * #3553: verify a job's `trigger:'manual'` claim against its durable
 * authorization row and CONSUME it (single use). A single atomic UPDATE does
 * BOTH the consume and the ownership re-check, reading the CURRENT device + policy
 * ownership INSIDE the statement (not a cached scalar) so there is no TOCTOU: a
 * device that moves orgs concurrently cannot slip an uninstall through. Authorized
 * only when the row is unconsumed, unexpired, bound to the exact (policy, device),
 * AND the device is still governed by the policy's tenancy — org policy: the
 * device's current org is the policy's org; partner-wide policy: the device's
 * current org still belongs to the policy's partner. Any miss returns
 * `authorized:false` and the caller downgrades to `auto` (fail closed), except
 * for an order that was used already (`alreadyUsed`): that job ends. Returns
 * the TRUSTED requester from the row (never job data) for the audit trail. Runs
 * in the worker's system DB context (breeze_has_org_access short-circuits true),
 * so RLS never silently zeroes the UPDATE.
 *
 * Exported for integration tests — this is the security boundary and must be
 * exercised against real Postgres + RLS + the device-move trigger.
 */
export async function consumeManualRemediationAuthorization(input: {
  manualRequestId?: string;
  policyId: string;
  deviceId: string;
}): Promise<ManualAuthorizationResult> {
  if (!input.manualRequestId) {
    return { authorized: false, requestedByUserId: null, order: null };
  }
  const [row] = await db
    .update(softwareRemediationRequests)
    .set({ consumedAt: new Date() })
    .where(and(
      eq(softwareRemediationRequests.id, input.manualRequestId),
      eq(softwareRemediationRequests.policyId, input.policyId),
      eq(softwareRemediationRequests.deviceId, input.deviceId),
      isNull(softwareRemediationRequests.consumedAt),
      gt(softwareRemediationRequests.expiresAt, new Date()),
      // Ownership coherence, atomic with the consume: read the device's and the
      // policy's CURRENT owners inside the UPDATE so a concurrent device move
      // cannot be raced past a cached org id.
      sql`EXISTS (
        SELECT 1 FROM devices d
        JOIN software_policies p ON p.id = ${softwareRemediationRequests.policyId}
        WHERE d.id = ${softwareRemediationRequests.deviceId}
          AND (
            (p.org_id IS NOT NULL AND d.org_id = p.org_id)
            OR (p.partner_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM organizations o WHERE o.id = d.org_id AND o.partner_id = p.partner_id
            ))
          )
      )`,
    ))
    .returning({
      requestedByUserId: softwareRemediationRequests.requestedByUserId,
      titles: softwareRemediationRequests.titles,
      createdAt: softwareRemediationRequests.createdAt,
    });
  if (!row) {
    // After the UPDATE, so that a run it waited for has committed and is seen here.
    const [used] = await db
      .select({ id: softwareRemediationRequests.id })
      .from(softwareRemediationRequests)
      .where(and(
        eq(softwareRemediationRequests.id, input.manualRequestId),
        eq(softwareRemediationRequests.policyId, input.policyId),
        eq(softwareRemediationRequests.deviceId, input.deviceId),
        isNotNull(softwareRemediationRequests.consumedAt),
      ))
      .limit(1);
    return { authorized: false, requestedByUserId: null, order: null, ...(used ? { alreadyUsed: true as const } : {}) };
  }
  // Only a missing list is an order for everything. One that cannot be read covers nothing.
  const titles = row.titles ?? null;
  return {
    authorized: true,
    requestedByUserId: row.requestedByUserId ?? null,
    order: titles === null ? null : { titles: Array.isArray(titles) ? titles : [], orderedAt: row.createdAt },
  };
}

const TITLE_STAYS = {
  gone: 'Not removed: it is no longer on the device.',
  changed: 'Not removed: another version or publisher of it is on the device now than the one that was confirmed. Start the removal again to include it.',
  not_a_finding: 'Not removed: the policy does not remove it now, or it was denied again after the removal was confirmed.',
  managed: 'Not removed: Breeze manages it. A Security agents setting installs it on this device.',
} as const;
/** The status row names this many titles that stay; the audit entry has the numbers. */
const MAX_STAYING_TITLES_NAMED = 20;

/**
 * What a person's order removes from the device now (#15436): the titles on it
 * (name, vendor and version) that the policy finds in the inventory of now by a
 * denial that is not newer than the order. The stored findings are not enough:
 * after an Approve they are old until the next pass. A denial that came after
 * the order is taken out of the rules first, because a title that was approved
 * and then denied again is a new decision; an older rule that covers the title
 * as well still counts. A strict allowlist finds a title without any denial;
 * one that only a newer denial names stays there too.
 *
 * A title that `isManaged` stays as well: a Security agents setting installs it
 * on the device. Its finding is not touched.
 */
function judgeRemediationOrder(
  policy: Parameters<typeof isArmedDenial>[0] & { mode: typeof softwarePolicies.$inferSelect.mode },
  rules: SoftwarePolicyRulesDefinition,
  order: RemediationOrder,
  inventory: Parameters<typeof evaluateSoftwareInventoryDetailed>[2],
  isManaged: ManagedCheck,
): { removes: SoftwarePolicyViolation[]; stays: Array<{ name: string; why: keyof typeof TITLE_STAYS }> } {
  // A start that cannot be read counts as newer.
  const isKnown = ({ since }: { since?: string }) => since === undefined || Date.parse(since) <= order.orderedAt.getTime();
  const known = (list: SoftwarePolicyRulesDefinition['software'] = []) => list.filter(isKnown);
  const rulesOfThen = policy.mode === 'blocklist' ? { ...rules, software: known(rules.software) }
    : policy.mode === 'allowlist' ? { ...rules, denied: known(rules.denied) } : rules;

  const denied = policy.mode === 'allowlist' ? rules.denied ?? [] : [];
  const deniedLater = (row: (typeof inventory)[number]) => {
    const matching = denied.filter((rule) => matchesSoftwareRule(row, rule));
    return matching.length > 0 && !matching.some(isKnown);
  };

  const ordered = new Set(order.titles.map(remediationTitleKey));
  const found = evaluateSoftwareInventoryDetailed(policy.mode, rulesOfThen, inventory.filter((row) => !deniedLater(row)), { isArmed: isArmedDenial(policy) })
    .violations.filter(({ type, software }) => type === 'unauthorized' && !!software?.name?.trim()
      && !isProtectedSoftwareTitle(software.name) && ordered.has(remediationTitleKey(software)));
  const removes = found.filter(({ software }) => !isManaged(software));

  const managed = new Set(found.filter(({ software }) => isManaged(software)).map(({ software }) => remediationTitleKey(software!)));
  const removed = new Set(removes.map(({ software }) => remediationTitleKey(software!)));
  const nameKey = (name: string) => remediationTitleKey({ name });
  const installed = new Set(inventory.map(remediationTitleKey));
  const installedNames = new Set(inventory.map(({ name }) => nameKey(name)));
  const stays = order.titles.filter((title) => !removed.has(remediationTitleKey(title))).map((title) => ({
    name: title.name,
    why: managed.has(remediationTitleKey(title)) ? 'managed' as const
      : installed.has(remediationTitleKey(title)) ? 'not_a_finding' as const
      : installedNames.has(nameKey(title.name)) ? 'changed' as const : 'gone' as const,
  }));
  return { removes, stays };
}

/** An order for its audit entry: the numbers, and the first titles that stay (the status row loses its notes with the next result). */
function orderCounts(order: RemediationOrder, stays: ReturnType<typeof judgeRemediationOrder>['stays']) {
  const count = (why: keyof typeof TITLE_STAYS) => stays.filter((title) => title.why === why).length;
  return {
    titlesOrdered: order.titles.length,
    titlesStaying: {
      gone: count('gone'), changed: count('changed'), notAFinding: count('not_a_finding'), managed: count('managed'),
      names: stays.slice(0, MAX_STAYING_TITLES_NAMED).map(({ name }) => name),
    },
  };
}

function stayingTitleNotes(stays: ReturnType<typeof judgeRemediationOrder>['stays']): RemediationError[] {
  const more = stays.length - MAX_STAYING_TITLES_NAMED;
  return [
    ...stays.slice(0, MAX_STAYING_TITLES_NAMED).map(({ name, why }) => ({ softwareName: name, message: TITLE_STAYS[why] })),
    ...(more > 0 ? [{ message: `${more} more titles of this order were not removed.` }] : []),
  ];
}

let softwareRemediationQueue: Queue<SoftwareRemediationJobData> | null = null;
let softwareRemediationWorker: Worker<SoftwareRemediationJobData> | null = null;

export function getSoftwareRemediationQueue(): Queue<SoftwareRemediationJobData> {
  if (!softwareRemediationQueue) {
    softwareRemediationQueue = new Queue<SoftwareRemediationJobData>(SOFTWARE_REMEDIATION_QUEUE, {
      connection: getBullMQConnection(),
    });
  }
  return softwareRemediationQueue;
}

const autoRemediationJobId = (policyId: string, deviceId: string) => `software-remediation-${policyId}-${deviceId}`;

/** Whether the automatic uninstall job of this policy for this device is still on its way. */
export async function isSoftwareRemediationQueued(policyId: string, deviceId: string): Promise<boolean> {
  const job = await getSoftwareRemediationQueue().getJob(autoRemediationJobId(policyId, deviceId));
  return job ? isReusableState(await job.getState()) : false;
}

function readCooldownMinutes(raw: unknown): number {
  if (!raw || typeof raw !== 'object') return DEFAULT_REMEDIATION_COOLDOWN_MINUTES;
  const options = raw as Record<string, unknown>;
  if (typeof options.cooldownMinutes !== 'number') return DEFAULT_REMEDIATION_COOLDOWN_MINUTES;
  return Math.max(1, Math.min(24 * 90 * 60, Math.floor(options.cooldownMinutes)));
}

/** One more consecutive uninstall attempt, added in SQL (#14640 W1). */
function uninstallAttemptIncrement() {
  return sql`${softwareComplianceStatus.uninstallRemediationAttempts} + 1`;
}

function normalizeSoftwareKey(name: string, version: string | null | undefined): string {
  return `${name.trim().toLowerCase()}::${(version ?? '').trim().toLowerCase()}`;
}

/**
 * The (name, version) keys of every unfinished `software_uninstall` on the
 * device, from any source (#14640 W1): this policy, another policy, the device
 * page or a removal run. The same uninstall is never sent twice. Each key says
 * whether the command is this policy's own: the one that names this compliance
 * row, whose result, cancel or expiry all settle it. A removal run with keep
 * removing carries the policy but not the row, so its cancel or expiry would
 * settle nothing, and the row must not wait on it (#14841).
 */
async function readInFlightUninstallKeys(
  deviceId: string,
  complianceStatusId: string
): Promise<Map<string, { ownedByPolicy: boolean }>> {
  const cutoff = new Date(Date.now() - inFlightUninstallLookbackMs());
  const rows = await db
    .select({ payload: deviceCommands.payload })
    .from(deviceCommands)
    .where(and(
      eq(deviceCommands.deviceId, deviceId),
      eq(deviceCommands.type, CommandTypes.SOFTWARE_UNINSTALL),
      gte(deviceCommands.createdAt, cutoff),
      sql`${deviceCommands.status} IN ('pending', 'sent')`,
    ));

  const keys = new Map<string, { ownedByPolicy: boolean }>();
  for (const row of rows) {
    if (!row.payload || typeof row.payload !== 'object') continue;
    const payload = row.payload as Record<string, unknown>;
    const name = typeof payload.name === 'string' ? payload.name.trim() : '';
    if (!name) continue;
    const version = typeof payload.version === 'string' ? payload.version : undefined;
    const key = normalizeSoftwareKey(name, version);
    const ownedByPolicy = payload.complianceStatusId === complianceStatusId || keys.get(key)?.ownedByPolicy === true;
    keys.set(key, { ownedByPolicy });
  }

  return keys;
}

/** The first finding of each name and version. */
function uniqueTitles<V extends { software?: { name?: string; version?: string | null } }>(violations: V[]): V[] {
  const seen = new Set<string>();
  return violations.filter(({ software }) => {
    const key = normalizeSoftwareKey(software?.name?.trim() ?? '', software?.version ?? undefined);
    return seen.has(key) ? false : Boolean(seen.add(key));
  });
}

/** Exported for tests — the arming gate (#3543) is the last hop before an
 *  uninstall reaches a real machine and must be directly exercisable. */
export async function processRemediateDevice(data: RemediateDeviceJobData): Promise<{
  policyId: string;
  deviceId: string;
  commandsQueued: number;
  errors: number;
}> {
  // #15435: the policy, then (below) the compliance row are read under a lock
  // that lasts until the commands are written, so a save or a mark lands before
  // this job decides or after its commands exist. The order is that of the
  // saves, the passes and the cancel: policy, commands, compliance rows. First
  // of all, so that nothing else is held while a save is awaited.
  const [policy] = await db
    .select({
      id: softwarePolicies.id,
      orgId: softwarePolicies.orgId,
      partnerId: softwarePolicies.partnerId,
      name: softwarePolicies.name,
      isActive: softwarePolicies.isActive,
      mode: softwarePolicies.mode,
      enforceMode: softwarePolicies.enforceMode,
      remediationOptions: softwarePolicies.remediationOptions,
      rules: softwarePolicies.rules,
    })
    .from(softwarePolicies)
    .where(eq(softwarePolicies.id, data.policyId))
    .limit(1)
    .for('share');

  if (!policy || !policy.isActive) {
    console.warn('[SoftwareRemediationWorker] Policy not found or inactive, skipping remediation', {
      policyId: data.policyId,
      deviceId: data.deviceId,
    });
    return {
      policyId: data.policyId,
      deviceId: data.deviceId,
      commandsQueued: 0,
      errors: 0,
    };
  }

  // Dual-owner audit rows (#2126): per-device events under a partner-wide
  // policy (policy.orgId NULL) must carry the DEVICE's org so the org admin
  // can see them, alongside the policy's partnerId.
  //
  // #3553: FOR UPDATE locks this device row for the worker's (single) system
  // transaction, so a concurrent device org-move blocks until we commit. Without
  // it, Read Committed lets a move commit between the manual consume's ownership
  // EXISTS and command creation (the subquery reads a statement snapshot), which
  // would let an old-tenant authorization act on a just-moved device. The lock
  // makes the ownership check and the uninstall atomic w.r.t. device retenanting.
  const [deviceRow] = await db
    .select({
      orgId: devices.orgId,
      isEphemeral: devices.isEphemeral,
      parked: sql<boolean>`NOT (${notParkedDeviceCondition()})`,
    })
    .from(devices)
    .where(eq(devices.id, data.deviceId))
    .limit(1)
    .for('update');

  // Quick Support exclusion (defense in depth): ephemeral devices live in the
  // hidden per-partner 'quick_support' org and are a stranger's personal machine
  // borrowed for one ~20-minute session. The compliance evaluator already keeps
  // them out of the remediation queue, but this worker installs and uninstalls
  // software, so a stale or hand-enqueued job must not slip through either.
  // Same for a device parked in its partner's holding org.
  if (deviceRow?.isEphemeral || deviceRow?.parked === true) {
    return {
      policyId: data.policyId,
      deviceId: data.deviceId,
      commandsQueued: 0,
      errors: 0,
    };
  }

  const auditOrgId = policy.orgId ?? deviceRow?.orgId ?? null;

  const [compliance] = await db
    .select()
    .from(softwareComplianceStatus)
    .where(and(
      eq(softwareComplianceStatus.policyId, data.policyId),
      eq(softwareComplianceStatus.deviceId, data.deviceId),
    ))
    .limit(1)
    .for('update');

  if (!compliance) {
    console.warn('[SoftwareRemediationWorker] Compliance record not found', {
      policyId: data.policyId,
      deviceId: data.deviceId,
    });
    return {
      policyId: data.policyId,
      deviceId: data.deviceId,
      commandsQueued: 0,
      errors: 0,
    };
  }

  // Both automatic jobs and unverified manual jobs must still belong to the
  // policy owner. The device lock above keeps this check valid through enqueue.
  let ownsDevice = Boolean(deviceRow && policy.orgId && deviceRow.orgId === policy.orgId);
  if (deviceRow && !policy.orgId && policy.partnerId) {
    const [organization] = await db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, deviceRow.orgId))
      .limit(1);
    ownsDevice = organization?.partnerId === policy.partnerId;
  }
  if (!deviceRow || !ownsDevice) {
    const reason = 'device_org_changed';
    console.warn('[SoftwareRemediationWorker] Device no longer belongs to policy owner', {
      policyId: policy.id, deviceId: data.deviceId, reason,
    });
    await db.update(softwareComplianceStatus).set({
      remediationStatus: 'failed',
      remediationErrors: [{ message: reason }],
    }).where(eq(softwareComplianceStatus.id, compliance.id));
    fireAudit({
      orgId: policy.orgId,
      partnerId: policy.partnerId,
      policyId: policy.id,
      deviceId: data.deviceId,
      action: 'remediation_failed',
      actor: 'system',
      details: { policyName: policy.name, reason },
    });
    recordSoftwareRemediationDecision(reason);
    return { policyId: data.policyId, deviceId: data.deviceId, commandsQueued: 0, errors: 1 };
  }

  // Arming re-check (#3543, incident #3381). This worker is the last hop before
  // `software_uninstall` commands reach real machines, and until now it
  // uninstalled whatever it was handed — the gate existed only in the compliance
  // evaluator that produces `auto` jobs. Re-checking here means a policy
  // disarmed AFTER a job was enqueued (or a stale/replayed/hand-enqueued job)
  // can no longer uninstall anything. It sits after the compliance READ so a
  // refusal can be reflected on the row, but ahead of every mutation and of
  // queueCommand.
  //
  // Note on the BullMQ jobId (`software-remediation-<policy>-<device>`): an auto
  // and a manual job for the same pair share a key and can dedupe into each
  // other. That cannot produce a wrong gate outcome — auto jobs are only ever
  // produced for armed policies, so on an unarmed policy every job is manual,
  // and on an armed policy both triggers pass the gate anyway.
  // #3553: `trigger:'manual'` is authorization state living in forgeable BullMQ
  // job data. Verify+consume its durable single-use record; a claim that does
  // not resolve to a matching, unconsumed, unexpired, ownership-coherent row is
  // downgraded to 'auto' so the arming gate applies (fail closed); one whose
  // record was used already ends below. Placed after
  // the policy/device/compliance early-returns so an ineligible job never burns
  // the one-time authorization.
  const claimedTrigger = readTrigger(data);
  const manualAuth: ManualAuthorizationResult = claimedTrigger === 'manual'
    ? await consumeManualRemediationAuthorization({
        manualRequestId: data.manualRequestId,
        policyId: data.policyId,
        deviceId: data.deviceId,
      })
    : { authorized: false, requestedByUserId: null, order: null };
  // #15436: the job was delivered twice. The run that used the order wrote the
  // result; as an automatic job this one would overwrite it, or remove titles
  // that nobody confirmed. A run that failed gave its order back.
  if (manualAuth.alreadyUsed) {
    console.warn('[SoftwareRemediationWorker] Order was used already, skipping the repeated job', {
      policyId: data.policyId, deviceId: data.deviceId, manualRequestId: data.manualRequestId,
    });
    recordSoftwareRemediationDecision('order_already_used');
    return { policyId: data.policyId, deviceId: data.deviceId, commandsQueued: 0, errors: 0 };
  }
  const trigger: SoftwareRemediationTrigger = manualAuth.authorized ? 'manual' : 'auto';
  const { order } = manualAuth;
  /** For an order that queues nothing: an uninstall of an earlier one may still be on its way, and the row waits for it. */
  const statusWithoutCommand = async () => {
    const waiting = await readInFlightUninstallKeys(data.deviceId, compliance.id);
    return [...waiting.values()].some(({ ownedByPolicy }) => ownedByPolicy) ? 'pending' : 'none';
  };

  // #15436: another policy decides the device by now, or none does. The order
  // is used up and removes nothing; it is not turned into an automatic job.
  if (order && await resolveSoftwarePolicyForDevice(data.deviceId) !== policy.id) {
    await db
      .update(softwareComplianceStatus)
      .set({
        remediationStatus: await statusWithoutCommand(),
        remediationErrors: [{ message: 'Nothing was removed: this policy no longer applies to the device.' }],
      })
      .where(eq(softwareComplianceStatus.id, compliance.id));
    fireAudit({
      orgId: auditOrgId,
      partnerId: policy.partnerId,
      policyId: policy.id,
      deviceId: data.deviceId,
      action: 'remediation_order_ended',
      actor: 'system',
      details: { policyName: policy.name, reason: 'policy_not_deciding', titlesOrdered: order.titles.length },
    });
    recordSoftwareRemediationDecision('policy_not_deciding');
    return { policyId: data.policyId, deviceId: data.deviceId, commandsQueued: 0, errors: 0 };
  }

  const arming = evaluateSoftwarePolicyArming(policy, 'uninstall');
  // #8959 W4a: with the policy's automatic uninstall off, an automatic job
  // still runs when a rule is armed by `autoRemove` ("keep removing"), and then
  // removes only the titles such a rule matches (below). Re-read from the LIVE
  // rules: a flag removed after the job was queued arms nothing.
  const policyRules = normalizeSoftwarePolicyRules(policy.rules);
  const armedByRule = trigger === 'auto'
    && !arming.armed
    && arming.reason === 'auto_uninstall_off'
    && hasArmedRemovalRule(policy, policyRules);
  // A verified manual action overrides `enforce_mode_off` / `auto_uninstall_off`
  // ONLY — NEVER `audit_mode` (#3553). A policy flipped to audit mode after the
  // operator authorized must not be bypassed; audit_mode falls through to the
  // refusal branch below.
  if (trigger === 'manual' && !arming.armed && arming.reason !== 'audit_mode') {
    // Explicit, verified human action on an enforce/auto-uninstall-off policy:
    // allowed, but never silent. Actor is the TRUSTED requester from the consumed
    // authorization row (#3553), never the forgeable job-data field.
    fireAudit({
      orgId: auditOrgId,
      partnerId: policy.partnerId,
      policyId: policy.id,
      deviceId: data.deviceId,
      action: 'remediation_manual_override',
      actor: 'user',
      actorId: manualAuth.requestedByUserId,
      details: {
        policyName: policy.name,
        reason: arming.reason,
        mode: policy.mode,
        enforceMode: policy.enforceMode,
      },
    });
    recordSoftwareRemediationDecision('manual_override');
  } else if (!arming.armed && !armedByRule) {
    console.warn('[SoftwareRemediationWorker] Policy is not armed for uninstall, skipping remediation', {
      policyId: policy.id,
      deviceId: data.deviceId,
      reason: arming.reason,
    });
    fireAudit({
      orgId: auditOrgId,
      partnerId: policy.partnerId,
      policyId: policy.id,
      deviceId: data.deviceId,
      action: 'remediation_skipped_unarmed',
      actor: 'system',
      details: {
        policyName: policy.name,
        reason: arming.reason,
        mode: policy.mode,
        enforceMode: policy.enforceMode,
        trigger,
      },
    });
    recordSoftwareRemediationDecision('policy_not_armed');

    // The row must not be left at the enqueue-time 'pending': softwareComplianceWorker
    // rewrites any non-terminal remediationStatus to 'completed' once the device
    // next scans compliant, which would claim Breeze's uninstall succeeded when it
    // was refused and never ran. Record the refusal and its reason instead.
    await db
      .update(softwareComplianceStatus)
      .set({
        remediationStatus: 'failed',
        remediationErrors: [{
          message: `Remediation skipped: policy is not armed for uninstall (${arming.reason}).`,
        }],
      })
      .where(eq(softwareComplianceStatus.id, compliance.id))
      .catch((err: unknown) => {
        console.error('[SoftwareRemediationWorker] Failed to record refused remediation status:', err);
        captureException(err);
      });

    return {
      policyId: data.policyId,
      deviceId: data.deviceId,
      commandsQueued: 0,
      errors: 0,
    };
  }

  const now = new Date();
  const cooldownMinutes = readCooldownMinutes(policy.remediationOptions);
  // #3553: the cooldown is an AUTO-remediation rate limit. A verified manual
  // action is a deliberate operator override (it already bypasses arming), so it
  // bypasses the cooldown too. This is also correctness-critical: the remediate
  // route writes lastRemediationAttempt=now in its own request transaction, so a
  // manual job that consumed its single-use token and then hit the cooldown would
  // burn the authorization and skip with zero commands (no retry). Bypassing it
  // for verified manual keeps the token and the operator's intent whole.
  // Tradeoff (intended, confirmed in #3614): an authenticated, MFA-gated
  // operator can re-trigger manual remediation without a cooldown wait.
  // Concurrent double-clicks still dedupe on the in-flight uninstall-command
  // check below; there is deliberately no separate manual throttle — a manual
  // run is an explicit human decision.
  //
  // The cooldown exists to stop the UNATTENDED worker from retrying a failing
  // policy every scheduling tick. A human who has just passed MFA and burned a
  // single-use authorization row (#3585) has already cleared a stricter gate
  // than the cooldown, and making them wait would strand exactly the operator
  // trying to correct a bad remediation. Do not "fix" this into a throttle
  // without replacing the token semantics too: consume-then-cooldown-skip
  // would burn the row for zero queued commands and leave no way to retry.
  if (trigger !== 'manual' && compliance.lastRemediationAttempt) {
    const nextEligibleAt = new Date(compliance.lastRemediationAttempt.getTime() + (cooldownMinutes * 60 * 1000));
    if (nextEligibleAt.getTime() > now.getTime()) {
      const deferredMessage = `Remediation cooldown active until ${nextEligibleAt.toISOString()}`;
      // #14640 W1: not `pending`. Nothing was queued, and the compliance pass
      // reads `pending` as in progress, so a `pending` here was never queued
      // again (bug #14672). `none` lets the next pass decide after the cooldown.
      await db
        .update(softwareComplianceStatus)
        .set({
          remediationStatus: 'none',
          remediationErrors: [{ message: deferredMessage }],
        })
        .where(eq(softwareComplianceStatus.id, compliance.id));

      fireAudit({
        orgId: auditOrgId,
        partnerId: policy.partnerId,
        policyId: policy.id,
        deviceId: data.deviceId,
        action: 'remediation_deferred',
        actor: 'system',
        details: {
          policyName: policy.name,
          cooldownMinutes,
          nextEligibleAt: nextEligibleAt.toISOString(),
        },
      });
      recordSoftwareRemediationDecision('cooldown');

      return {
        policyId: data.policyId,
        deviceId: data.deviceId,
        commandsQueued: 0,
        errors: 0,
      };
    }
  }

  // #14640 W1: no cooldown stamp yet; it is written below, once a command has
  // actually been dispatched (or its dispatch refused).
  await db
    .update(softwareComplianceStatus)
    .set({
      remediationStatus: 'in_progress',
      remediationErrors: null,
    })
    .where(eq(softwareComplianceStatus.id, compliance.id));

  try {
    const rawViolations = Array.isArray(compliance.violations) ? compliance.violations : [];
    const unauthorizedViolations = rawViolations.filter((violation) =>
      !!violation && violation.type === 'unauthorized' && !!violation.software?.name?.trim());

    // An order with a list is judged on the inventory of now, below: a pass that
    // failed or that followed an Approve stores no findings.
    if (!order && unauthorizedViolations.length === 0) {
      await db
        .update(softwareComplianceStatus)
        .set({
          remediationStatus: 'completed',
        })
        .where(eq(softwareComplianceStatus.id, compliance.id));
      recordSoftwareRemediationDecision('no_violations');

      return {
        policyId: data.policyId,
        deviceId: data.deviceId,
        commandsQueued: 0,
        errors: 0,
      };
    }

    // #15436: a person's order removes the titles that they saw and that are
    // still findings now. Null: an automatic job, or an order without a list.
    // Either way, what a Security agents setting installs on the device stays.
    const inventory = order ? (await getSoftwareInventoryByDeviceIds([data.deviceId])).get(data.deviceId) ?? [] : [];
    const isManaged = (await managedSoftwareOnDevices([{
      deviceId: data.deviceId, rows: order ? inventory : unauthorizedViolations.map((violation) => violation.software!),
    }])).get(data.deviceId) ?? nothingManaged;
    const judged = order && judgeRemediationOrder(policy, policyRules, order, inventory, isManaged);

    // #8959 W4a: what this job may uninstall. An automatic job acts on the
    // findings whose own rule is still live and armed; a verified manual job
    // on its order, or without a list on every finding. Neither ever
    // targets the Breeze agent or Breeze Assist: the command queue refuses
    // those, so queueing one would only fail and use up the attempt budget.
    // One uninstall per name and version, chosen after the arming: of two
    // vendors of one title, the one whose rule is armed counts.
    // #15435: an automatic job removes only the titles whose own wait is over,
    // judged on the policy, the finding and the times as they are now: any of
    // them may have changed since the job was queued. An order by a person does
    // not wait.
    const removable = judged ? judged.removes : trigger === 'manual'
      ? unauthorizedViolations.filter((violation) => !isProtectedSoftwareTitle(violation.software?.name ?? ''))
      : withLiveDenialStart(policy, policyRules, matchArmedUninstallViolations(policy, policyRules, unauthorizedViolations));
    const armedViolations = removable.filter((violation) => !isManaged(violation.software));
    const stayingNotes = stayingTitleNotes(judged ? judged.stays : uniqueTitles(removable.filter((violation) => isManaged(violation.software)))
      .map((violation) => ({ name: violation.software!.name, why: 'managed' as const })));
    const outOfForce = trigger === 'auto' && Boolean(compliance.outOfForceAt);
    const dueViolations = trigger === 'manual' ? armedViolations : outOfForce ? [] : dueForRemoval(armedViolations, {
      gracePeriodHours: readRemovalGracePeriodHours(policy.remediationOptions),
      inForceSince: compliance.inForceSince ?? null,
    }, new Date());
    if (armedViolations.length > 0 && dueViolations.length === 0) {
      // Nothing was tried: no attempt, no cooldown. The next pass decides again.
      await db
        .update(softwareComplianceStatus)
        .set({ remediationStatus: 'none', remediationErrors: stayingNotes.length > 0 ? stayingNotes : null })
        .where(eq(softwareComplianceStatus.id, compliance.id));
      recordSoftwareRemediationDecision(outOfForce ? 'out_of_force' : 'grace_period');
      return {
        policyId: data.policyId,
        deviceId: data.deviceId,
        commandsQueued: 0,
        errors: 0,
      };
    }
    const actionableViolations = uniqueTitles(dueViolations);
    if (judged && actionableViolations.length === 0) {
      await db
        .update(softwareComplianceStatus)
        .set({ remediationStatus: await statusWithoutCommand(), remediationErrors: stayingNotes.length > 0 ? stayingNotes : null })
        .where(eq(softwareComplianceStatus.id, compliance.id));
      fireAudit({
        orgId: auditOrgId,
        partnerId: policy.partnerId,
        policyId: policy.id,
        deviceId: data.deviceId,
        action: 'remediation_order_ended',
        actor: 'system',
        details: { policyName: policy.name, reason: 'nothing_to_remove', ...orderCounts(order, judged.stays) },
      });
      recordSoftwareRemediationDecision('order_nothing_to_remove');
      return { policyId: data.policyId, deviceId: data.deviceId, commandsQueued: 0, errors: 0 };
    }
    if (actionableViolations.length === 0) {
      const protectedNames = unauthorizedViolations
        .map((violation) => violation.software?.name?.trim() ?? '')
        .filter((name) => name && isProtectedSoftwareTitle(name));
      // Not completed (the titles are still there) and not failed (nothing was
      // tried): `none`, with the reason when a managed or a protected title is why.
      await db
        .update(softwareComplianceStatus)
        .set({
          remediationStatus: 'none',
          remediationErrors: protectedNames.length + stayingNotes.length > 0
            ? [...stayingNotes, ...protectedNames.map((softwareName) => ({ softwareName, message: PROTECTED_SOFTWARE_TITLE_MESSAGE }))]
            : null,
          // Only managed titles are left to find, so nothing is left to remove: the
          // attempts start again, as the pass does where no finding is armed.
          ...(trigger === 'auto' && stayingNotes.length > 0 ? { uninstallRemediationAttempts: 0 } : {}),
        })
        .where(eq(softwareComplianceStatus.id, compliance.id));
      recordSoftwareRemediationDecision(stayingNotes.length > 0 ? 'managed_title' : protectedNames.length > 0 ? 'protected_title' : 'no_armed_violations');
      return {
        policyId: data.policyId,
        deviceId: data.deviceId,
        commandsQueued: 0,
        errors: 0,
      };
    }

    const remediationErrors: RemediationError[] = [];
    const inFlightKeys = await readInFlightUninstallKeys(data.deviceId, compliance.id);
    let skippedInFlight = 0;
    // Deduped against another source's command: its result never settles this
    // row, so the row must not wait on it as `pending`.
    let skippedForeign = 0;
    const foreignNotes: RemediationError[] = [];
    let commandsQueued = 0;
    let tenantInactive = false;
    // #14640 W1: the standard offline delivery window, the one a device-tab
    // uninstall gets. Without an explicit deadline the row fell back to the
    // legacy execution clock (about 30 minutes for an uninstall), so a laptop
    // that was off for the afternoon never received it.
    const deliverBy = deliverByFor(defaultOfflinePolicy(CommandTypes.SOFTWARE_UNINSTALL), now);
    // The cooldown stamp is written when a dispatch was attempted, or when the
    // row waits on another source's uninstall (see the final write below).
    let dispatchAttempted = false;

    for (const violation of actionableViolations) {
      const softwareName = violation.software?.name?.trim();
      if (!softwareName) {
        remediationErrors.push({ message: 'Unauthorized violation missing software name' });
        continue;
      }

      const softwareVersion = violation.software?.version ?? undefined;
      const key = normalizeSoftwareKey(softwareName, softwareVersion);
      const inFlight = inFlightKeys.get(key);
      if (inFlight) {
        skippedInFlight += 1;
        if (!inFlight.ownedByPolicy) {
          skippedForeign += 1;
          foreignNotes.push({
            softwareName,
            message: 'An uninstall of this title is already queued from another source; waiting for it to finish.',
          });
        }
        recordSoftwareRemediationDecision('command_deduped');
        continue;
      }

      dispatchAttempted = true;
      // What the claim judges the uninstall by when its device is ready
      // (softwareUninstallRevalidation.ts). The agent reads name and version.
      const rule = removalRuleOfFinding(violation);
      try {
        await queueCommand(
          data.deviceId,
          CommandTypes.SOFTWARE_UNINSTALL,
          {
            name: softwareName,
            version: softwareVersion,
            vendor: violation.software?.vendor ?? null,
            catalogId: violation.software?.catalogId ?? null,
            ...(rule === undefined ? {} : { rule }),
            policyId: policy.id,
            complianceStatusId: compliance.id,
            source: 'software_policy',
          },
          // A verified manual uninstall is the requester's action: the row
          // carries them (from the consumed authorization record, never the
          // job data) so the claim checks they are still active. An automatic
          // uninstall has no requester.
          trigger === 'manual' ? manualAuth.requestedByUserId ?? undefined : undefined,
          { submittedOrgId: deviceRow.orgId, deliverBy },
        );
        commandsQueued += 1;
        inFlightKeys.set(key, { ownedByPolicy: true });
        recordSoftwareRemediationDecision('command_queued');
      } catch (error) {
        // The organization or partner is not active: every other uninstall for
        // this device would be refused the same way. An expected skip on each
        // evaluation, not a failed remediation to audit.
        if (error instanceof TenantInactiveCommandRefusedError) {
          tenantInactive = true;
          break;
        }
        remediationErrors.push({
          softwareName,
          message: error instanceof Error ? error.message : 'Failed to queue uninstall command',
        });
        recordSoftwareRemediationDecision('command_failed');
      }
    }

    if (tenantInactive) {
      console.debug(`[SoftwareRemediationWorker] skipped device ${data.deviceId}: organization or partner not active`);
      recordSoftwareRemediationDecision('tenant_inactive');
    }
    // A policy-owned uninstall still in flight keeps the row pending (below),
    // as without the refusal; the refusal itself is never recorded as an error.
    if (tenantInactive && commandsQueued === 0 && skippedInFlight === 0 && remediationErrors.length === 0) {
      // Not left at 'in_progress', and not 'completed': nothing ran.
      await db
        .update(softwareComplianceStatus)
        .set({
          remediationStatus: 'failed',
          lastRemediationAttempt: now,
          remediationErrors: [{ message: 'Remediation skipped: organization or partner is not active.' }],
        })
        .where(eq(softwareComplianceStatus.id, compliance.id));
      return {
        policyId: data.policyId,
        deviceId: data.deviceId,
        commandsQueued: 0,
        errors: 0,
      };
    }

    // `pending` only while this row waits on a command of its own (queued now,
    // or this row's earlier one still in flight): only those results and
    // their cancel or expiry settle the row (#14640 W1).
    const waitingOnOwnCommand = commandsQueued > 0 || skippedInFlight > skippedForeign;
    const remediationStatus = (() => {
      if (waitingOnOwnCommand) return 'pending';
      if (remediationErrors.length > 0) return 'failed';
      if (skippedForeign > 0) return 'none';
      return 'completed';
    })();
    // The page shows the last one of a failed row, so a failure comes after the titles that stay.
    const notes = [...stayingNotes, ...remediationErrors, ...(waitingOnOwnCommand ? [] : foreignNotes)];

    await db
      .update(softwareComplianceStatus)
      .set({
        remediationStatus,
        // The cooldown runs from a dispatch, or from a wait on another source's
        // uninstall (so the pass does not re-queue this device every 15 minutes
        // while that command waits for an offline device).
        ...(dispatchAttempted || skippedForeign > 0 ? { lastRemediationAttempt: now } : {}),
        remediationErrors: notes.length > 0 ? notes : null,
        // #14640 W1 (spec OD-7, 5 attempts then gave_up): an automatic dispatch,
        // queued or failed to queue, is one consecutive attempt, counted in SQL
        // so a concurrent pass cannot lose it; a verified manual retry that
        // queued starts the budget again. A job that dispatched nothing (all
        // deduped) is not an attempt.
        ...(trigger === 'manual'
          ? (commandsQueued > 0 ? { uninstallRemediationAttempts: 0 } : {})
          : (dispatchAttempted ? { uninstallRemediationAttempts: uninstallAttemptIncrement() } : {})),
      })
      .where(eq(softwareComplianceStatus.id, compliance.id));

    const action = remediationErrors.length > 0
      ? (commandsQueued > 0 ? 'remediation_partial' : 'remediation_failed')
      : (skippedInFlight > 0 && commandsQueued === 0 ? 'remediation_deferred' : 'remediation_queued');
    fireAudit({
      orgId: auditOrgId,
      partnerId: policy.partnerId,
      policyId: policy.id,
      deviceId: data.deviceId,
      action,
      actor: 'system',
      details: {
        policyName: policy.name,
        unauthorizedViolations: uniqueTitles(unauthorizedViolations).length,
        commandsQueued,
        skippedInFlight,
        errors: remediationErrors,
        ...(order && judged ? orderCounts(order, judged.stays) : {}),
      },
    });

    return {
      policyId: data.policyId,
      deviceId: data.deviceId,
      commandsQueued,
      errors: remediationErrors.length,
    };
  } catch (error) {
    console.error(`[SoftwareRemediationWorker] Unhandled error for device ${data.deviceId}, policy ${data.policyId}:`, error);
    await db
      .update(softwareComplianceStatus)
      .set({
        remediationStatus: 'failed',
        remediationErrors: [{ message: error instanceof Error ? error.message : 'Internal remediation error' }],
        // #14640 W1: the stamp keeps the cooldown as a rate limit on a job that
        // keeps throwing, and an automatic one counts toward the limit.
        lastRemediationAttempt: now,
        ...(trigger === 'auto' ? { uninstallRemediationAttempts: uninstallAttemptIncrement() } : {}),
      })
      .where(eq(softwareComplianceStatus.id, compliance.id))
      .catch((resetErr: unknown) => {
        console.error('[SoftwareRemediationWorker] Failed to reset remediationStatus to failed:', resetErr);
      });
    throw error;
  }
}

/**
 * #5505 W03 — turn one enqueued install-remediation job into policy-owned
 * software_deployments rows, replacing W02's parking branch.
 *
 * Deliberately a SEPARATE function from processRemediateDevice rather than a
 * branch inside it: the uninstall path carries the #3553 manual-authorization
 * machinery (single-use token consume, ownership TOCTOU lock, manual override
 * of the arming gate) and none of it applies to install remediation, which has
 * no manual route in this feature. Every install job is therefore `auto` and
 * unconditionally gated — there is no override to reach.
 *
 * The arming re-check here is the same defence-in-depth as #3543 for uninstall
 * (incident #3381, 259 devices mass-uninstalled by a stale job): this worker is
 * the last hop before real software lands on a customer machine, so a policy
 * disarmed AFTER its job was enqueued, or a replayed/hand-enqueued job, must
 * not install anything.
 *
 * ON THE PAYLOAD'S catalogIds. W02 resolves and dedupes them from the device's
 * `missing` violations at enqueue time, and they are the right ORDERING and the
 * right intent — but they are not trusted as the authority. BullMQ payloads
 * live in Redis and carry no authentication of their own (see readTrigger),
 * and resolvePolicyInstallTarget's tenancy predicate cannot help here: a forged
 * job may name a catalog item that IS perfectly reachable from the device's own
 * org and that the policy simply never asked for. So the processor intersects
 * the payload with what the compliance row says is STILL missing. That single
 * step closes the forgery gap AND makes a stale job install only what the
 * policy currently still wants.
 *
 * W03 never writes installRemediationAttempts: that counter and the 'gave_up'
 * transition are the compliance worker's (W02), and double-incrementing it
 * would halve the effective attempt budget.
 *
 * #7347 — owns its system transaction. The deployments, their result rows and
 * their `device_commands` rows commit together, and only then are the live
 * agents' commands pushed (each deployment's deferred `deliver()`, which never
 * rejects). A push made inside the transaction let a fast agent answer a row
 * it could not see yet, and its result was dropped as an orphan. A transaction
 * that throws — including a failed commit — propagates before anything is
 * pushed, so a BullMQ retry re-runs the whole admission and pushes nothing
 * twice. Call it with NO ambient context (the processor does): nested inside
 * another transaction it would join that one and push before it commits.
 *
 * Exported for tests and for the BullMQ processor switch.
 */
export async function processRemediateDeviceInstall(
  data: InstallRemediateDeviceJobData
): Promise<InstallRemediationResult> {
  const { afterCommit, ...result } = await runWithSystemDbAccess(() => admitRemediateDeviceInstall(data));
  if (afterCommit) await afterCommit();
  return result;
}

type InstallRemediationResult = {
  policyId: string;
  deviceId: string;
  deploymentsCreated: number;
  skipped: number;
  errors: number;
};

/** The admission half of processRemediateDeviceInstall; runs inside its transaction. */
async function admitRemediateDeviceInstall(
  data: InstallRemediateDeviceJobData
): Promise<InstallRemediationResult & { afterCommit?: () => Promise<void> }> {
  const nothing = {
    policyId: data.policyId,
    deviceId: data.deviceId,
    deploymentsCreated: 0,
    skipped: 0,
    errors: 0,
  };

  // The list before the device, in the order of a removal run that turns "keep
  // removing" on: that run holds the list FOR UPDATE and then waits for its
  // devices, and the deployment below refers to the list. Held to the end, and
  // a save of the policy does not wait for it.
  const [policy] = await db
    .select({
      id: softwarePolicies.id,
      orgId: softwarePolicies.orgId,
      partnerId: softwarePolicies.partnerId,
      name: softwarePolicies.name,
      isActive: softwarePolicies.isActive,
      mode: softwarePolicies.mode,
      enforceMode: softwarePolicies.enforceMode,
      remediationOptions: softwarePolicies.remediationOptions,
      approvalGeneration: softwarePolicies.approvalGeneration,
      rules: softwarePolicies.rules,
      managedByLinkId: softwarePolicies.managedByLinkId,
    })
    .from(softwarePolicies)
    .where(eq(softwarePolicies.id, data.policyId))
    .limit(1)
    .for('key share');

  if (!policy || !policy.isActive) {
    console.warn(
      '[SoftwareRemediationWorker] Policy not found or inactive, skipping install remediation',
      { policyId: data.policyId, deviceId: data.deviceId }
    );
    // Metric, not just a log line: this return does not throw, so it never
    // reaches attachWorkerObservability's Sentry hook either. Without the
    // counter a policy deleted mid-pass drops every one of its install jobs
    // with no signal anywhere.
    recordSoftwareRemediationDecision('install_policy_not_found');
    return nothing;
  }

  // Site-ceiling gate contract §3, the obligation W02's payload docstring
  // assigns to this wave: the policy was edited after this job was queued, so
  // its premise no longer holds. Refuse rather than enforce a shape the
  // operator has already replaced. Mirrors softwareComplianceWorker.ts:487.
  // Every producer stamps the generation, so a job without a numeric one cannot
  // show its premise still holds and is refused the same way.
  if (typeof data.generation !== 'number' || policy.approvalGeneration !== data.generation) {
    console.warn(
      `[SoftwareRemediationWorker] Policy ${data.policyId} generation mismatch (job=${data.generation}, current=${policy.approvalGeneration}) — skipping superseded install job`
    );
    recordSoftwareRemediationDecision('install_generation_mismatch');
    // The counter is fleet-wide; a per-device investigation reads
    // software_policy_audit, so the superseded job has to leave a row there
    // too or it is invisible exactly where someone would look for it.
    fireAudit({
      orgId: policy.orgId,
      partnerId: policy.partnerId,
      policyId: policy.id,
      deviceId: data.deviceId,
      action: SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS.skipped,
      actor: 'system',
      details: {
        policyName: policy.name,
        reason: 'generation_mismatch',
        jobGeneration: data.generation,
        currentGeneration: policy.approvalGeneration,
      },
    });
    return nothing;
  }

  // FOR UPDATE mirrors the uninstall path: it pins this device row for the
  // worker's system transaction so a concurrent org move cannot land between
  // reading the device's org and creating a deployment under it (#3553).
  const [deviceRow] = await db
    .select({
      orgId: devices.orgId,
      osType: devices.osType,
      isEphemeral: devices.isEphemeral,
      parked: sql<boolean>`NOT (${notParkedDeviceCondition()})`,
    })
    .from(devices)
    .where(eq(devices.id, data.deviceId))
    .limit(1)
    .for('update');

  // Quick Support exclusion: an ephemeral device is a stranger's personal
  // machine borrowed for one ~20-minute session. Installing software on it
  // would be strictly worse than the uninstall this same guard already blocks.
  if (!deviceRow || deviceRow.isEphemeral || deviceRow.parked === true) {
    // This guard is defence-in-depth — the compliance evaluator already
    // excludes ephemeral devices — which makes a hit here a signal that the
    // upstream filter regressed. Silent absorption would hide that forever.
    console.warn(
      '[SoftwareRemediationWorker] Skipping install remediation for a missing or ephemeral device',
      { policyId: data.policyId, deviceId: data.deviceId, missing: !deviceRow }
    );
    recordSoftwareRemediationDecision(
      deviceRow ? 'install_ephemeral_device' : 'install_device_not_found'
    );
    return nothing;
  }

  // Dual-owner audit (#2126): a per-device event under a partner-wide policy
  // (policy.orgId NULL) must carry the DEVICE's org so the org admin sees it.
  const auditOrgId = policy.orgId ?? deviceRow.orgId ?? null;

  const [compliance] = await db
    .select()
    .from(softwareComplianceStatus)
    .where(
      and(
        eq(softwareComplianceStatus.policyId, data.policyId),
        eq(softwareComplianceStatus.deviceId, data.deviceId)
      )
    )
    .limit(1);

  if (!compliance) {
    console.warn(
      '[SoftwareRemediationWorker] Compliance record not found for install remediation',
      { policyId: data.policyId, deviceId: data.deviceId }
    );
    // The row W02 wrote when it enqueued this job is gone. That is an anomaly,
    // not an expected skip, and it deserves a counter someone can alert on.
    recordSoftwareRemediationDecision('install_compliance_row_missing');
    return nothing;
  }

  // The device lock keeps ownership stable through deployment creation, but
  // the device may already have moved since this policy's job was queued.
  let ownsDevice = Boolean(policy.orgId && deviceRow.orgId === policy.orgId);
  if (!policy.orgId && policy.partnerId) {
    const [organization] = await db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, deviceRow.orgId))
      .limit(1);
    ownsDevice = organization?.partnerId === policy.partnerId;
  }
  if (!ownsDevice) {
    const reason = 'device_org_changed';
    console.warn('[SoftwareRemediationWorker] Device no longer belongs to install policy owner', {
      policyId: policy.id, deviceId: data.deviceId, reason,
    });
    await db.update(softwareComplianceStatus)
      .set({ installRemediationStatus: 'failed' })
      .where(eq(softwareComplianceStatus.id, compliance.id));
    fireAudit({
      orgId: policy.orgId,
      partnerId: policy.partnerId,
      policyId: policy.id,
      deviceId: data.deviceId,
      action: SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS.failed,
      actor: 'system',
      details: { policyName: policy.name, reason },
    });
    recordSoftwareRemediationDecision(reason);
    return { ...nothing, errors: 1 };
  }

  const arming = evaluateSoftwarePolicyArming(policy, 'install');
  if (!arming.armed) {
    console.warn(
      '[SoftwareRemediationWorker] Policy is not armed for install, skipping remediation',
      { policyId: policy.id, deviceId: data.deviceId, reason: arming.reason }
    );
    fireAudit({
      orgId: auditOrgId,
      partnerId: policy.partnerId,
      policyId: policy.id,
      deviceId: data.deviceId,
      action: 'remediation_skipped_unarmed',
      actor: 'system',
      details: {
        policyName: policy.name,
        verb: 'install',
        reason: arming.reason,
        mode: policy.mode,
        enforceMode: policy.enforceMode,
      },
    });
    recordSoftwareRemediationDecision('policy_not_armed');
    // The INSTALL column only. Writing remediationStatus here would make a
    // refused install indistinguishable from a refused uninstall — the exact
    // ambiguity the separate columns exist to prevent.
    await db
      .update(softwareComplianceStatus)
      .set({ installRemediationStatus: 'failed' })
      .where(eq(softwareComplianceStatus.id, compliance.id))
      .catch((err: unknown) => {
        console.error('[SoftwareRemediationWorker] Failed to record refused install status:', err);
        captureException(err);
      });
    return nothing;
  }

  const now = new Date();

  // #6960: a policy generated from a security_agents link is re-resolved
  // immediately before dispatch. Its device set is "the link's assignments,
  // where that link wins the security_agents walk"; an assignment removed, or a
  // closer link (an opt-out with no agents, or another vendor set) added since
  // the job was queued, means this device is no longer the policy's to install
  // on. Vendor removal within the same link is caught earlier, by the
  // generation gate (the generator bumps approval_generation).
  let managedApplicability: ManagedRuleApplicability | null = null;
  if (policy.managedByLinkId) {
    const winner = await resolveSecurityAgentsLinkForDevice(data.deviceId);
    if (winner?.linkId !== policy.managedByLinkId) {
      console.warn('[SoftwareRemediationWorker] Device no longer resolves to the managed policy link, skipping install', {
        policyId: policy.id, deviceId: data.deviceId, winningLinkId: winner?.linkId ?? null,
      });
      recordSoftwareRemediationDecision('install_no_longer_targeted');
      await db
        .update(softwareComplianceStatus)
        .set({ installRemediationStatus: 'skipped', lastInstallRemediationAttempt: now })
        .where(eq(softwareComplianceStatus.id, compliance.id));
      fireAudit({
        orgId: auditOrgId,
        partnerId: policy.partnerId,
        policyId: policy.id,
        deviceId: data.deviceId,
        action: SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS.skipped,
        actor: 'system',
        details: {
          policyName: policy.name,
          reason: 'no_longer_targeted',
          managedByLinkId: policy.managedByLinkId,
          winningLinkId: winner?.linkId ?? null,
        },
      });
      return nothing;
    }
    // Second line of the installer-readiness preflight (the compliance pass is
    // the first): readiness can change between enqueue and now.
    managedApplicability = await loadManagedRuleApplicability(
      { id: policy.id, managedByLinkId: policy.managedByLinkId, rules: normalizeSoftwarePolicyRules(policy.rules) },
      [{ deviceId: data.deviceId, orgId: deviceRow.orgId, osType: deviceRow.osType }],
    );
  }

  // Dedup gate, evaluated ONCE per job: unfinished policy-owned work for this
  // (policy, device) means queue nothing at all this pass. Checked before the
  // in_progress write so a deduped pass does not churn the status column, and
  // 'pending' is re-stamped so the compliance worker keeps reading the device
  // as in-flight rather than re-queueing it behind this same deployment.
  if (await hasUnfinishedPolicyOwnedInstall(policy.id, data.deviceId)) {
    recordSoftwareRemediationDecision('command_deduped');
    await db
      .update(softwareComplianceStatus)
      .set({ installRemediationStatus: 'pending', lastInstallRemediationAttempt: now })
      .where(eq(softwareComplianceStatus.id, compliance.id));
    return nothing;
  }

  // The violations below are those of the last check. An install created since
  // then already served them, however it ended: only the next check can say that
  // something is still missing. This is a job that was delivered again.
  const askedAt = Date.parse(data.checkedAt ?? '') || 0;
  const checkedAt = new Date(Math.max(compliance.lastChecked.getTime(), askedAt));
  if (await hasPolicyOwnedInstallSince(policy.id, data.deviceId, checkedAt)) {
    recordSoftwareRemediationDecision('install_already_served');
    return nothing;
  }

  await db
    .update(softwareComplianceStatus)
    .set({ installRemediationStatus: 'in_progress', lastInstallRemediationAttempt: now })
    .where(eq(softwareComplianceStatus.id, compliance.id));

  try {
    // What the compliance row says is STILL missing, in payload order, deduped.
    // Two rules may name the same catalog item; installing it twice is never
    // right. A rule with no catalogId is detectable but not installable — it is
    // counted so the audit can name it, never dropped silently.
    const rawViolations = Array.isArray(compliance.violations) ? compliance.violations : [];
    const missingByCatalogId = new Map<string, string>();
    let missingWithoutCatalogId = 0;
    for (const violation of rawViolations) {
      if (!violation || typeof violation !== 'object') continue;
      const typed = violation as { type?: string; rule?: { name?: string; catalogId?: string } };
      if (typed.type !== 'missing') continue;
      const rawCatalogId = typed.rule?.catalogId;
      const catalogId = typeof rawCatalogId === 'string' ? rawCatalogId.trim() : '';
      if (catalogId.length === 0) {
        missingWithoutCatalogId += 1;
        continue;
      }
      if (!missingByCatalogId.has(catalogId)) {
        missingByCatalogId.set(catalogId, typed.rule?.name ?? '(unnamed rule)');
      }
    }

    const requested: Array<{ catalogId: string; ruleName: string }> = [];
    const droppedByIntersection: string[] = [];
    const seenRequested = new Set<string>();
    for (const raw of Array.isArray(data.catalogIds) ? data.catalogIds : []) {
      if (typeof raw !== 'string') continue;
      const catalogId = raw.trim();
      // Deduped: the producer already dedupes, but the payload is untrusted.
      if (catalogId.length === 0 || seenRequested.has(catalogId)) continue;
      seenRequested.add(catalogId);
      const ruleName = missingByCatalogId.get(catalogId);
      // The intersection. A payload id the compliance row no longer reports
      // missing produces no deployment — either the job is stale, or it was
      // forged. RECORDED, never dropped silently: an implicit gap between
      // requestedCatalogIds and resolvedCatalogIds is not something a
      // technician can be expected to set-diff by eye, and it carries no
      // reason. This is the same promise the no-catalogId branch above keeps.
      if (ruleName === undefined) {
        droppedByIntersection.push(catalogId);
        continue;
      }
      requested.push({ catalogId, ruleName });
    }

    if (requested.length === 0 && missingWithoutCatalogId === 0 && missingByCatalogId.size === 0) {
      // Nothing is missing any more — the device converged between enqueue and
      // now. Settle the status so the next pass is not read against a stale
      // in_progress.
      await db
        .update(softwareComplianceStatus)
        .set({ installRemediationStatus: 'completed', lastInstallRemediationAttempt: now })
        .where(eq(softwareComplianceStatus.id, compliance.id));
      recordSoftwareRemediationDecision('no_violations');
      return nothing;
    }

    const skips: Array<{ rule: string; catalogId?: string; reason: PolicyInstallSkipReason; readiness?: ReadinessReason }> = [];
    const targets: Array<{ rule: string; target: PolicyInstallTarget }> = [];

    // A missing rule that names nothing to install can never produce a
    // deployment. Surfaced as an explicit skip so a technician can read WHY.
    for (let i = 0; i < missingWithoutCatalogId; i += 1) {
      skips.push({ rule: '(rule without catalogId)', reason: 'no_catalog_id' });
    }
    for (const catalogId of droppedByIntersection) {
      skips.push({ rule: '(not in current violations)', catalogId, reason: 'not_currently_missing' });
    }

    for (const entry of requested) {
      if (managedApplicability) {
        const { notApplicable } = managedApplicability.filterViolations(data.deviceId, [{
          type: 'missing',
          rule: { name: entry.ruleName, catalogId: entry.catalogId },
          severity: 'high',
          detectedAt: now.toISOString(),
        }]);
        if (notApplicable.length > 0) {
          skips.push({
            rule: entry.ruleName,
            catalogId: entry.catalogId,
            reason: 'installer_not_ready',
            readiness: notApplicable[0]!.reason,
          });
          continue;
        }
      }
      const resolution = await resolvePolicyInstallTarget({
        catalogId: entry.catalogId,
        deviceOrgId: deviceRow.orgId,
        deviceOsType: deviceRow.osType,
      });
      if (resolution.ok) {
        targets.push({ rule: entry.ruleName, target: resolution.target });
      } else {
        skips.push({ rule: entry.ruleName, catalogId: entry.catalogId, reason: resolution.reason });
      }
    }

    const errors: Array<{ rule: string; message: string }> = [];
    const deploymentIds: string[] = [];
    // #7347 — pushed only after this transaction commits (see the wrapper).
    const pendingDeliveries: Array<() => Promise<unknown>> = [];
    for (const entry of targets) {
      try {
        const created = await createPolicyOwnedInstallDeployment({
          policyId: policy.id,
          policyName: policy.name,
          // The DEVICE's org, never the policy's — a partner-wide policy has none.
          orgId: deviceRow.orgId,
          deviceId: data.deviceId,
          target: entry.target,
        });
        deploymentIds.push(created.deploymentId);
        if (created.deliver) pendingDeliveries.push(created.deliver);
        recordSoftwareRemediationDecision('command_queued');
      } catch (error) {
        errors.push({
          rule: entry.rule,
          message: error instanceof Error ? error.message : 'Failed to create install deployment',
        });
        recordSoftwareRemediationDecision('command_failed');
      }
    }

    const installRemediationStatus = (() => {
      if (deploymentIds.length > 0) return 'pending';
      if (errors.length > 0) return 'failed';
      return 'skipped';
    })();

    await db
      .update(softwareComplianceStatus)
      .set({ installRemediationStatus, lastInstallRemediationAttempt: now })
      .where(eq(softwareComplianceStatus.id, compliance.id));

    fireAudit({
      orgId: auditOrgId,
      partnerId: policy.partnerId,
      policyId: policy.id,
      deviceId: data.deviceId,
      // Three outcomes, three actions. Collapsing the created-nothing case
      // onto `queued` put "an install was queued for this device" in the
      // durable trail for a pass that queued nothing — `action` is what a
      // technician filters on, so that read as a false positive.
      action:
        deploymentIds.length > 0
          ? SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS.queued
          : errors.length > 0
            ? SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS.failed
            : SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS.skipped,
      actor: 'system',
      details: {
        policyName: policy.name,
        attempt: data.attempt,
        requestedCatalogIds: data.catalogIds,
        resolvedCatalogIds: requested.map((entry) => entry.catalogId),
        deploymentsCreated: deploymentIds.length,
        deploymentIds,
        // "Skip it and say so": there is no install-errors jsonb column (W02
        // ships only status/timestamp/attempts), so the audit row is the only
        // durable place a technician can read WHY a rule was skipped.
        skipped: skips,
        errors,
      },
    });

    return {
      policyId: data.policyId,
      deviceId: data.deviceId,
      deploymentsCreated: deploymentIds.length,
      skipped: skips.length,
      errors: errors.length,
      ...(pendingDeliveries.length > 0
        ? {
          afterCommit: async () => {
            for (const deliver of pendingDeliveries) await deliver();
          },
        }
        : {}),
    };
  } catch (error) {
    console.error(
      `[SoftwareRemediationWorker] Unhandled install-remediation error for device ${data.deviceId}, policy ${data.policyId}:`,
      error
    );
    await db
      .update(softwareComplianceStatus)
      .set({ installRemediationStatus: 'failed' })
      .where(eq(softwareComplianceStatus.id, compliance.id))
      .catch((resetErr: unknown) => {
        console.error(
          '[SoftwareRemediationWorker] Failed to reset installRemediationStatus to failed:',
          resetErr
        );
      });
    throw error;
  }
}

export function createSoftwareRemediationWorker(): Worker<SoftwareRemediationJobData> {
  return new Worker<SoftwareRemediationJobData>(
    SOFTWARE_REMEDIATION_QUEUE,
    async (job: Job<SoftwareRemediationJobData>) => {
      // #5505 W03: the two verbs are separate processors, replacing W02's
      // parking branch. Discriminating on job.data.type keeps the uninstall
      // path (and its #3553 manual-authorization machinery) byte-identical:
      // processRemediateDevice is uninstall-specific end to end and would
      // misread an install payload.
      //
      // #7347 — the install processor owns its transaction and pushes after it
      // commits, so it runs with NO ambient context here: wrapped in this
      // processor's transaction, its own would join it and push before commit.
      const { data } = job;
      if (data.type === 'install-remediate-device') {
        return processRemediateDeviceInstall(data);
      }
      return runWithSystemDbAccess(() => processRemediateDevice(data));
    },
    {
      connection: getBullMQConnection(),
      name: featureWorkerName(),
      concurrency: 5,
      lockDuration: 300_000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
      settings: {
        backoffStrategy: (attemptsMade: number) => Math.min(attemptsMade * 5000, 30000),
      },
    }
  );
}

export async function initializeSoftwareRemediationWorker(): Promise<void> {
  softwareRemediationWorker = createSoftwareRemediationWorker();
  attachWorkerObservability(softwareRemediationWorker, 'softwareRemediationWorker');

  softwareRemediationWorker.on('error', (error) => {
    console.error('[SoftwareRemediationWorker] Worker error', { error });
    captureException(error);
  });

  softwareRemediationWorker.on('failed', (job, error) => {
    console.error('[SoftwareRemediationWorker] Job failed', {
      jobId: job?.id,
      policyId: (job?.data as RemediateDeviceJobData | undefined)?.policyId,
      deviceId: (job?.data as RemediateDeviceJobData | undefined)?.deviceId,
      error,
    });
    captureException(error);
  });

  console.log('[SoftwareRemediationWorker] Initialized');
}

export async function shutdownSoftwareRemediationWorker(): Promise<void> {
  if (softwareRemediationWorker) {
    await softwareRemediationWorker.close();
    softwareRemediationWorker = null;
  }

  if (softwareRemediationQueue) {
    await softwareRemediationQueue.close();
    softwareRemediationQueue = null;
  }
}

/**
 * #3553: mint one durable single-use authorization row per device for a MANUAL
 * run and COMMIT it before the caller enqueues, in a fresh system-context
 * transaction OUTSIDE the request's long-lived transaction. That ordering
 * closes the consume-before-commit race: the remediate route runs inside one
 * request-long transaction (withDbAccessContext), so a row inserted there would
 * be invisible to a fast worker that grabbed the Redis job first, and a
 * legitimate unarmed manual remediation would be wrongly downgraded to `auto`
 * and refused. Returns the minted (id, deviceId) pairs.
 */
async function createManualRemediationAuthorizations(
  policyId: string,
  deviceIds: string[],
  requestedByUserId: string | null,
  titles: ReadonlyMap<string, SoftwareRemediationTitle[]>,
): Promise<Array<{ id: string; deviceId: string }>> {
  return dbModule.runOutsideDbContext(() =>
    runWithSystemDbAccess(async () => {
      const [policy] = await db
        .select({ orgId: softwarePolicies.orgId, partnerId: softwarePolicies.partnerId })
        .from(softwarePolicies)
        .where(eq(softwarePolicies.id, policyId))
        .limit(1);
      if (!policy) {
        return [];
      }
      const deviceRows = await db
        .select({ id: devices.id, orgId: devices.orgId })
        .from(devices)
        .where(inArray(devices.id, deviceIds));
      const orgByDevice = new Map(deviceRows.map((d) => [d.id, d.orgId]));

      const expiresAt = new Date(Date.now() + MANUAL_REQUEST_TTL_MS);
      const values = deviceIds
        .filter((deviceId) => orgByDevice.has(deviceId))
        .map((deviceId) => ({
          // Dual-owner (mirrors the audit rows): org axis is the policy's org
          // for an org policy, else the device's org for a partner-wide policy;
          // partner axis is the policy's partner. At least one is always set.
          orgId: policy.orgId ?? orgByDevice.get(deviceId) ?? null,
          partnerId: policy.partnerId ?? null,
          policyId,
          deviceId,
          requestedByUserId,
          expiresAt,
          // Compared with the start of a denial, which comes from this clock too.
          createdAt: new Date(),
          // Never NULL: that is an order for everything. A device without a list gets an empty one.
          titles: titles.get(deviceId) ?? [],
        }));
      if (values.length === 0) {
        return [];
      }
      return db
        .insert(softwareRemediationRequests)
        .values(values)
        .returning({ id: softwareRemediationRequests.id, deviceId: softwareRemediationRequests.deviceId });
    }),
  );
}

export async function scheduleSoftwareRemediation(
  policyId: string,
  deviceIds: string[],
  // Defaults to the gated path: a caller that says nothing gets `auto`, so a
  // new producer cannot accidentally inherit the manual override (#3543).
  options: { trigger?: 'auto'; requestedByUserId?: string | null } | {
    trigger: 'manual';
    requestedByUserId: string | null;
    /** What the order covers, for each device (#15436). A device that is missing here loses nothing. */
    titles: ReadonlyMap<string, SoftwareRemediationTitle[]>;
  } = {}
): Promise<number> {
  const trigger: SoftwareRemediationTrigger = options.trigger === 'manual' ? 'manual' : 'auto';
  const uniqueDeviceIds = Array.from(new Set(deviceIds.filter((id) => typeof id === 'string' && id.length > 0)));
  if (uniqueDeviceIds.length === 0) {
    return 0;
  }

  // #3553: commit the manual authorizations BEFORE enqueuing (see helper).
  const manualRequestIdByDevice = new Map<string, string>();
  if (options.trigger === 'manual') {
    const minted = await createManualRemediationAuthorizations(
      policyId,
      uniqueDeviceIds,
      options.requestedByUserId ?? null,
      options.titles,
    );
    for (const row of minted) {
      manualRequestIdByDevice.set(row.deviceId, row.id);
    }
  }

  const queue = getSoftwareRemediationQueue();
  let queued = 0;
  for (const deviceId of uniqueDeviceIds) {
    const manualRequestId = trigger === 'manual' ? manualRequestIdByDevice.get(deviceId) : undefined;
    // A manual device with no minted authorization is skipped, never enqueued
    // unauthorized. This covers a device absent at mint time (filtered out of the
    // batch) or a whole-batch mint failure (e.g. the policy vanished → empty
    // result); both fail closed. (A device deleted in the tiny window between the
    // mint SELECT and its INSERT would instead throw an FK error and abort the
    // whole manual request — the operator simply retries; nothing is enqueued.)
    if (trigger === 'manual' && !manualRequestId) {
      continue;
    }

    // Separate identity domains (#3553): manual jobs key on their unique
    // authorization id, so a manual request can never dedupe into (and lose its
    // authorization to) an older auto job sharing the (policy, device) key.
    const jobId = trigger === 'manual'
      ? `software-remediation-manual-${manualRequestId}`
      : autoRemediationJobId(policyId, deviceId);
    const existing = await queue.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (isReusableState(state)) {
        recordSoftwareRemediationDecision('job_deduped');
        continue;
      }
      await existing.remove().catch((err) => {
        console.warn('[SoftwareRemediationWorker] Failed to remove stale job (non-fatal):', { jobId, error: err });
      });
    }

    await queue.add(
      'remediate-device',
      {
        type: 'remediate-device',
        policyId,
        deviceId,
        trigger,
        requestedByUserId: trigger === 'manual' ? (options.requestedByUserId ?? null) : null,
        manualRequestId,
      },
      {
        jobId,
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 200 },
        attempts: 3,
        backoff: { type: 'exponential' as const, delay: 5000 },
      }
    );
    queued += 1;
  }

  return queued;
}

export type InstallRemediationTarget = {
  deviceId: string;
  catalogIds: string[];
  attempt: number;
};

/**
 * Enqueue install remediation for a batch of devices under one policy.
 *
 * Returns THE DEVICE IDS ACTUALLY ENQUEUED, not a count. The uninstall sibling
 * returns a count, and its caller (softwareComplianceWorker) then stamps
 * remediationStatus:'pending' on every target whenever that count is > 0 —
 * including devices that deduped and got no job. That inaccuracy predates this
 * feature and is out of scope to fix here, but it must not be replicated: an
 * install row wrongly left at 'pending' blocks its own next pass (pending reads
 * as in_progress) and would strand the device.
 */
export async function scheduleSoftwareInstallRemediation(
  policyId: string,
  targets: InstallRemediationTarget[],
  generation: number,
  checkedAt: Date
): Promise<string[]> {
  const queue = getSoftwareRemediationQueue();
  const enqueued: string[] = [];
  const seenDeviceIds = new Set<string>();

  for (const target of targets) {
    if (typeof target.deviceId !== 'string' || target.deviceId.length === 0) continue;
    if (seenDeviceIds.has(target.deviceId)) continue;
    seenDeviceIds.add(target.deviceId);

    const catalogIds: string[] = [];
    for (const raw of target.catalogIds ?? []) {
      if (typeof raw !== 'string') continue;
      const catalogId = raw.trim();
      if (catalogId.length === 0) continue;
      if (!catalogIds.includes(catalogId)) catalogIds.push(catalogId);
    }
    // A target with nothing to install is a caller bug, not a queueable job:
    // W03 would try to create a deployment with neither software_version_id nor
    // install_method_id and abort on software_deployments_one_target_chk.
    // Refuse it here rather than shipping an empty payload into Redis.
    if (catalogIds.length === 0) {
      console.warn('[SoftwareRemediationWorker] Install target has no usable catalogIds, skipping', {
        policyId,
        deviceId: target.deviceId,
      });
      recordSoftwareRemediationDecision('install_no_catalog_id');
      continue;
    }

    // Its OWN jobId namespace — see InstallRemediateDeviceJobData's docstring.
    const jobId = `software-install-remediation-${policyId}-${target.deviceId}`;
    const existing = await queue.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (isReusableState(state)) {
        recordSoftwareRemediationDecision('install_job_deduped');
        continue;
      }
      await existing.remove().catch((err) => {
        console.warn('[SoftwareRemediationWorker] Failed to remove stale install job (non-fatal):', { jobId, error: err });
      });
    }

    await queue.add(
      'install-remediate-device',
      {
        type: 'install-remediate-device' as const,
        policyId,
        deviceId: target.deviceId,
        catalogIds,
        generation,
        attempt: target.attempt,
        checkedAt: checkedAt.toISOString(),
      },
      {
        jobId,
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 200 },
        attempts: 3,
        backoff: { type: 'exponential' as const, delay: 5000 },
      }
    );
    enqueued.push(target.deviceId);
  }

  return enqueued;
}
