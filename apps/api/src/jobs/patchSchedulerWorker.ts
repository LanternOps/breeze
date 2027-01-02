/**
 * Patch Scheduler Worker
 *
 * Periodic BullMQ worker (every 60s) that scans config policy schedules
 * and creates patch jobs when due.
 */

import * as Sentry from '@sentry/node';
import { Queue, Worker, Job } from 'bullmq';
import * as dbModule from '../db';
import {
  configurationPolicies,
  configPolicyEffectiveFeatureLinks,
  configPolicyAssignments,
  deviceCommands,
  patchJobs,
  devices,
  organizations,
  partners,
  sites,
} from '../db/schema';
import { and, eq, gte, inArray, ne } from 'drizzle-orm';
import { resolveEffectiveTimezone, canonicalizeTimezone } from '@breeze/shared';
import { getBullMQConnection } from '../services/redis';
import { getLocalTimeParts, normalizeTimezone, zonedWallClockToUtc } from '../services/zonedTime';
import { attachWorkerObservability } from './workerObservability';
import { deferUntilDatabaseWritable } from '../db/deferUntilWritable';
import { isReadOnlySqlError } from '../db/readOnlyDatabase';
import {
  maintenanceWindowStatusOf,
  resolvePatchPolicyWinnersForDevices,
  type PatchPolicyWinner,
} from '../services/featureConfigResolver';
import { resolveMaintenanceSettingsForDevices } from '../services/maintenanceWindowBatch';
import {
  enqueuePatchJob,
  selectStaleScheduledJobIds,
  filterOrphanedJobIds,
  type StaleScheduledJob,
} from './patchJobExecutor';
import { recoverPatchRuns } from './patchRunRecovery';
import { givePatchTurns } from './patchRunTurns';
import { captureException } from '../services/sentry';
import { buildPatchesSnapshot } from '../services/patchJobSnapshot';
import { insertScheduledOccurrenceJob } from '../services/patchScheduleOccurrence';
import { finalizePatchJobDevice } from '../services/patchJobFinalizer';
import { terminalPayloadErasureSet } from '../services/sensitiveCommandPayload';
import {
  backfillMissingPatchSettings,
  listAllPatchInventory,
  loadPolicyLocalPatchConfig,
  summarizePatchInventory,
  type PatchInlineSettings,
} from '../services/configPolicyPatching';
import {
  resolveAssignmentDevices,
  type AssignmentToExpand,
} from '../services/configPolicyAssignmentDevices';
import { createExecutionTargetScan, type ExecutionTargetScan } from '../services/executionTargetGating';
import {
  closeScheduleScan,
  isLateSlot,
  openScheduleScan,
} from '../services/scheduleLookback';
import { devicesUnchangedSince, patchPoliciesChangedAt } from '../services/patchRunPolicy';

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  return typeof withSystem === 'function' ? withSystem(fn) : fn();
};

function isRelationNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const cause = (error as { cause?: { code?: string } }).cause;
  // eslint-disable-next-line breeze/no-direct-sqlstate -- Existing guard explicitly reads the Drizzle driver cause.
  return cause?.code === '42P01';
}

let _configPolicyTableWarningLogged = false;

const QUEUE_NAME = 'patch-scheduler';
const IDEMPOTENCY_LOOKBACK_MS = 45 * 24 * 60 * 60 * 1000;

let schedulerQueue: Queue | null = null;
let schedulerWorker: Worker | null = null;

function getSchedulerQueue(): Queue {
  if (!schedulerQueue) {
    schedulerQueue = new Queue(QUEUE_NAME, {
      connection: getBullMQConnection(),
    });
  }
  return schedulerQueue;
}

interface DeviceSchedulingContext {
  deviceId: string;
  orgId: string;
  timezone: string;
}

interface DueGroup {
  orgId: string;
  timezone: string;
  occurrenceKey: string;
  /** The occurrence's own minute; earlier than the scan's when it is caught up. */
  slot: Date;
  deviceIds: string[];
}

function parseOrgTimezone(settings: unknown): string | null {
  if (!settings || typeof settings !== 'object') return null;
  const timezone = (settings as Record<string, unknown>).timezone;
  return typeof timezone === 'string' && timezone.length > 0 ? timezone : null;
}

// Partner tz with the column as source of truth and the legacy
// `settings.timezone` JSONB key as a non-destructive fallback (issue #1318).
// canonicalizeTimezone folds a non-canonical stored 'utc' to the 'UTC' sentinel
// so it is treated as "still at the default" rather than an explicit choice.
function parsePartnerTimezone(column: string | null | undefined, settings: unknown): string | null {
  const canonicalColumn = canonicalizeTimezone(column);
  if (canonicalColumn !== null && canonicalColumn !== 'UTC') return canonicalColumn;
  const fromSettings = parseOrgTimezone(settings);
  if (fromSettings) return fromSettings;
  return canonicalColumn;
}

function getDueOccurrenceKey(settings: PatchInlineSettings, timezone: string, now: Date): string | null {
  const parts = getLocalTimeParts(now, timezone);
  const [targetHourRaw, targetMinuteRaw] = (settings.scheduleTime || '02:00').split(':');
  const targetHour = Number.parseInt(targetHourRaw ?? '2', 10);
  const targetMinute = Number.parseInt(targetMinuteRaw ?? '0', 10);

  if (parts.hour !== targetHour || parts.minute !== targetMinute) {
    return null;
  }

  switch (settings.scheduleFrequency) {
    case 'daily':
      break;
    case 'weekly':
      if (parts.weekday !== (settings.scheduleDayOfWeek ?? 'sun')) {
        return null;
      }
      break;
    case 'monthly':
      if (parts.day !== (settings.scheduleDayOfMonth ?? 1)) {
        return null;
      }
      break;
    default:
      return null;
  }

  const yyyy = String(parts.year).padStart(4, '0');
  const mm = String(parts.month).padStart(2, '0');
  const dd = String(parts.day).padStart(2, '0');
  const hh = String(targetHour).padStart(2, '0');
  const min = String(targetMinute).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T${hh}:${min}`;
}

/** The newest occurrence in the minutes the scan answers for. */
function findDueOccurrence(
  settings: PatchInlineSettings,
  timezone: string,
  minutes: readonly Date[],
): { occurrenceKey: string; slot: Date } | null {
  for (const slot of minutes) {
    const occurrenceKey = getDueOccurrenceKey(settings, timezone, slot);
    if (occurrenceKey) return { occurrenceKey, slot };
  }
  return null;
}

const WEEKDAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
type WeekdayKey = (typeof WEEKDAY_KEYS)[number];

/**
 * The next occurrence of a patch schedule, strictly after `now`, as a UTC
 * instant (#5128 §F.4).
 *
 * This is what bounds a queued install's delivery deadline: an install queued
 * for an offline device must expire no later than the next scheduled run, so a
 * device that reconnects at (or after) that run installs ONCE, from the fresh
 * approved set, instead of twice.
 *
 * Returns null for a schedule frequency `getDueOccurrenceKey` would never fire
 * on — those jobs simply fall back to the standard TTL.
 */
export function getNextOccurrenceAt(
  settings: PatchInlineSettings,
  timezone: string,
  now: Date,
): Date | null {
  const [targetHourRaw, targetMinuteRaw] = (settings.scheduleTime || '02:00').split(':');
  const targetHour = Number.parseInt(targetHourRaw ?? '2', 10);
  const targetMinute = Number.parseInt(targetMinuteRaw ?? '0', 10);
  if (!Number.isFinite(targetHour) || !Number.isFinite(targetMinute)) return null;

  const frequency = settings.scheduleFrequency;
  if (frequency !== 'daily' && frequency !== 'weekly' && frequency !== 'monthly') return null;

  // Enough days to clear a full month even from the 1st, plus slack.
  const horizonDays = frequency === 'daily' ? 2 : frequency === 'weekly' ? 8 : 70;
  const today = getLocalTimeParts(now, timezone);

  for (let offset = 0; offset <= horizonDays; offset += 1) {
    // Calendar arithmetic on the LOCAL date, done in a fictitious UTC so month
    // and year rollover come for free. The weekday of a calendar date does not
    // depend on the zone, so it can be read straight off this value.
    const candidate = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
    const year = candidate.getUTCFullYear();
    const month = candidate.getUTCMonth() + 1;
    const day = candidate.getUTCDate();

    if (frequency === 'weekly') {
      const weekday: WeekdayKey = WEEKDAY_KEYS[candidate.getUTCDay()]!;
      if (weekday !== (settings.scheduleDayOfWeek ?? 'sun')) continue;
    } else if (frequency === 'monthly') {
      if (day !== (settings.scheduleDayOfMonth ?? 1)) continue;
    }

    const instant = zonedWallClockToUtc(
      { year, month, day, hour: targetHour, minute: targetMinute },
      timezone,
    );
    // Strictly after `now`: the occurrence being created RIGHT NOW must not be
    // returned as the next one, or every queued install would get a deadline of
    // roughly zero.
    if (instant.getTime() > now.getTime()) return instant;
  }

  return null;
}

/**
 * Cancel the still-undelivered installs from the PREVIOUS occurrence of this
 * policy for the devices the new occurrence just targeted (#5128 §F.4).
 *
 * Without this a device that stayed offline across two occurrences would come
 * back to two queued `install_patches` commands and install twice — the second
 * from a stale approved set. Only `pending` rows are taken: a row already `sent`
 * is running on the machine and must be left alone. The CAS is what makes that
 * safe against a claim racing this sweep.
 */
async function supersedePreviousOccurrenceInstalls(params: {
  configPolicyId: string;
  orgId: string;
  newJobId: string;
  deviceIds: string[];
  now: Date;
}): Promise<number> {
  const { configPolicyId, orgId, newJobId, deviceIds, now } = params;
  if (deviceIds.length === 0) return 0;

  const previousJobs = await runWithSystemDbAccess(() =>
    db
      .select({ id: patchJobs.id })
      .from(patchJobs)
      .where(
        and(
          eq(patchJobs.configPolicyId, configPolicyId),
          eq(patchJobs.orgId, orgId),
          ne(patchJobs.id, newJobId),
          inArray(patchJobs.status, ['scheduled', 'running']),
        ),
      ),
  );
  if (previousJobs.length === 0) return 0;
  const previousJobIds = new Set(previousJobs.map((j) => j.id));

  const candidates = await runWithSystemDbAccess(() =>
    db
      .select({
        id: deviceCommands.id,
        deviceId: deviceCommands.deviceId,
        payload: deviceCommands.payload,
      })
      .from(deviceCommands)
      .where(
        and(
          inArray(deviceCommands.deviceId, deviceIds),
          eq(deviceCommands.type, 'install_patches'),
          eq(deviceCommands.status, 'pending'),
        ),
      ),
  );

  let superseded = 0;
  for (const row of candidates) {
    const payload =
      row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
        ? (row.payload as Record<string, unknown>)
        : null;
    const priorJobId = typeof payload?.patchJobId === 'string' ? payload.patchJobId : null;
    if (!priorJobId || !previousJobIds.has(priorJobId)) continue;

    // Per-candidate, so one device's failure does not silently strip the
    // remaining devices of their supersession — and so the log names the rows
    // that were actually left half-cancelled, which the caller's outer catch
    // cannot.
    try {
      const [updated] = await runWithSystemDbAccess(() =>
        db
          .update(deviceCommands)
          .set({
            status: 'cancelled',
            completedAt: now,
            result: {
              status: 'cancelled',
              reason: 'superseded_by_next_occurrence',
              cancelledBy: 'patch_scheduler',
            },
            ...terminalPayloadErasureSet(),
          })
          // CAS on `pending`: a row claimed between the SELECT and here is
          // already on its way to the device and must not be cancelled out from
          // under it.
          .where(and(eq(deviceCommands.id, row.id), eq(deviceCommands.status, 'pending')))
          .returning({ id: deviceCommands.id }),
      );
      if (!updated) continue;

      await runWithSystemDbAccess(() =>
        finalizePatchJobDevice({
          patchJobId: priorJobId,
          deviceId: row.deviceId,
          commandId: row.id,
          commandPayload: row.payload,
          terminal: { kind: 'superseded', byJobId: newJobId },
          completedAt: now,
          source: { kind: 'deferred' },
        }),
      );
      superseded += 1;
    } catch (err) {
      const message =
        `[PatchScheduler] failed to supersede install ${row.id} (device ${row.deviceId}, ` +
        `prior job ${priorJobId}); its command may be cancelled with the patch result still queued`;
      console.error(`${message}:`, err instanceof Error ? err.message : err);
      captureException(err instanceof Error ? err : new Error(message));
    }
  }

  return superseded;
}

/**
 * The devices one assignment schedules, after its role / OS filter (#8442).
 * The expansion itself lives in services/configPolicyAssignmentDevices.ts,
 * shared with the update-ring count so the two cannot drift. Patch scheduling
 * is protective, so a device_group refused for agent-reported rule fields is
 * still resolved (only audited) — see AssignmentExpansionOptions.
 */
async function resolveDeviceIdsForAssignment(
  assignment: AssignmentToExpand,
  // null for partner-owned library policies (#1724, #2280).
  policyOrgId: string | null,
  // Re-clamps subset levels when policyOrgId is null (#2280 TOCTOU).
  policyPartnerId: string | null,
  // Shared by every assignment of one scheduler pass, so each group is judged once.
  scan: ExecutionTargetScan = createExecutionTargetScan(),
): Promise<string[]> {
  const { deviceIds } = await resolveAssignmentDevices(
    assignment,
    { policyOrgId, policyPartnerId },
    { refusedGroups: 'resolve', auditAction: 'patch_schedule.execution_target_refused_agent_reported_fields', scan }
  );
  return deviceIds;
}

/** Per-tick #9632 lookups shared by every policy the scan visits. */
interface ClosestWinsCache {
  /** Device id -> its winning patch policy (null: no policy wins it). */
  winners: Map<string, PatchPolicyWinner | null>;
  /** Config policy id -> whether the scheduler can run it (it loads and its ring is valid). */
  schedulable: Map<string, boolean>;
  /**
   * Set once a lookup has exhausted its retries this tick. Later lookups then
   * try once without waiting, so a persistent failure cannot stall the scan by
   * ~2 s per due group past the 60 s tick.
   */
  retriesExhausted: boolean;
  /** Errors that were reported here, so the per-policy catch does not report them again. */
  reported: WeakSet<object>;
}

/** Waits between winner-lookup attempts. A policy that still fails is asked again by the next scans. */
const CLOSEST_WINS_RETRY_DELAYS_MS = [500, 1500];

async function withClosestWinsRetry<T>(
  configPolicyId: string,
  cache: ClosestWinsCache,
  fn: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      const delay = cache.retriesExhausted ? undefined : CLOSEST_WINS_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) {
        cache.retriesExhausted = true;
        // The caller's per-policy catch only logs to the console, and only the
        // next scans of the look-back try again: this must reach Sentry.
        const message = `[PatchScheduler] Failed to resolve winning patch policies for config policy ${configPolicyId}`;
        console.error(`${message}:`, err instanceof Error ? err.message : err);
        captureException(err instanceof Error ? err : new Error(message), undefined, {
          patch_scheduler_stage: 'closest_wins_resolve_failed',
        }, { fingerprint: ['patch-scheduler', 'closest-wins-resolve-failed'] });
        if (err instanceof Error) cache.reported.add(err);
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/**
 * #9632: the devices of `deviceIds` this config policy should schedule: those
 * whose winning patch policy (resolvePatchPolicyWinnersForDevices, the batched
 * resolvePatchConfigPolicyForDevice) is this one.
 *
 *  - A device with NO winner is kept. The per-device resolver needs a
 *    normalized patch settings row, so a policy still on the inline fallback
 *    would otherwise patch nothing.
 *  - A device a DIFFERENT policy wins is dropped; that policy schedules it.
 *  - If that winner cannot be scheduled (its ring reference is invalid, e.g. a
 *    disabled ring, #8678), the device is still dropped: falling back to this
 *    broader policy would apply the ring and reboot policy the override exists
 *    to replace, and #8678 already fails a broken ring closed for the devices
 *    it governs (their Patches tab denies every candidate). It is reported to
 *    Sentry so the unpatched devices are not silent.
 *
 * A lookup that still fails after retries throws, so the policy is skipped for
 * this tick: a later patch beats a reboot outside the window.
 */
async function keepDevicesThisPolicyWins(
  configPolicyId: string,
  orgId: string,
  deviceIds: string[],
  cache: ClosestWinsCache,
): Promise<{ kept: string[]; skippedByWinner: Map<string, number> }> {
  await withClosestWinsRetry(configPolicyId, cache, async () => {
    const missing = deviceIds.filter((id) => !cache.winners.has(id));
    if (missing.length > 0) {
      const resolved = await runWithSystemDbAccess(() => resolvePatchPolicyWinnersForDevices(missing));
      for (const id of missing) cache.winners.set(id, resolved.get(id) ?? null);
    }
    for (const id of deviceIds) {
      const winnerId = cache.winners.get(id)?.configPolicyId;
      if (!winnerId || winnerId === configPolicyId || cache.schedulable.has(winnerId)) continue;
      const local = await runWithSystemDbAccess(() => loadPolicyLocalPatchConfig(winnerId));
      cache.schedulable.set(winnerId, !!local && local.ring.valid);
    }
  });

  const kept: string[] = [];
  const skippedByWinner = new Map<string, number>();
  const unschedulableWinners = new Map<string, number>();
  for (const id of deviceIds) {
    const winner = cache.winners.get(id) ?? null;
    if (!winner || winner.configPolicyId === configPolicyId) {
      kept.push(id);
      continue;
    }
    skippedByWinner.set(winner.configPolicyId, (skippedByWinner.get(winner.configPolicyId) ?? 0) + 1);
    if (cache.schedulable.get(winner.configPolicyId) === false) {
      unschedulableWinners.set(winner.configPolicyId, (unschedulableWinners.get(winner.configPolicyId) ?? 0) + 1);
    }
  }

  for (const [winnerId, count] of unschedulableWinners) {
    const message =
      `[PatchScheduler] ${count} device(s) in org ${orgId} are not patched: their closest patch policy ${winnerId} ` +
      `cannot be scheduled (invalid ring reference), so the broader policy ${configPolicyId} leaves them out`;
    console.error(message);
    captureException(new Error(message), undefined, {
      patch_scheduler_stage: 'closest_wins_winner_unschedulable',
    }, { fingerprint: ['patch-scheduler', 'closest-wins-winner-unschedulable'] });
  }

  return { kept, skippedByWinner };
}

/** Devices per maintenance read: one batch of resolveMaintenanceSettingsForDevices, so a context stays short. */
const MAINTENANCE_READ_CHUNK = 500;

/**
 * The devices no maintenance window holds back from patching now, nor at
 * `lateSlot` when given. Each chunk is read in its OWN short context, so no
 * pooled connection is held across the whole device set (#1105/#1896). A failed
 * read throws: only a device the read leaves out counts as having no window.
 */
async function keepDevicesFreeToPatch(deviceIds: string[], lateSlot: Date | null): Promise<string[]> {
  const free: string[] = [];
  for (let i = 0; i < deviceIds.length; i += MAINTENANCE_READ_CHUNK) {
    const chunk = deviceIds.slice(i, i + MAINTENANCE_READ_CHUNK);
    const settings = await runWithSystemDbAccess(() => resolveMaintenanceSettingsForDevices(chunk));
    const instants = [new Date(), ...(lateSlot ? [lateSlot] : [])];
    free.push(...chunk.filter((id) => !instants.some((at) => {
      const window = maintenanceWindowStatusOf(settings.get(id) ?? null, at);
      return window.active && window.suppressPatching;
    })));
  }
  return free;
}

async function loadDeviceSchedulingContexts(deviceIds: string[]): Promise<DeviceSchedulingContext[]> {
  if (deviceIds.length === 0) return [];

  const rows = await db
    .select({
      deviceId: devices.id,
      orgId: devices.orgId,
      siteTimezone: sites.timezone,
      orgSettings: organizations.settings,
      partnerTimezone: partners.timezone,
      partnerSettings: partners.settings,
    })
    .from(devices)
    .innerJoin(organizations, eq(devices.orgId, organizations.id))
    // leftJoin (not inner) on partners: the partners SELECT RLS policy is
    // breeze_has_partner_access(id), which is FALSE for an org-scoped request,
    // so an inner join would drop the entire device row when the partner row is
    // RLS-invisible. This worker runs under system scope (partners visible), but
    // a left join is the correct, defensive shape: if the partner row is ever
    // invisible the device still gets a context, with partnerTimezone null so
    // resolveEffectiveTimezone falls through site -> org -> UTC (#1318).
    .leftJoin(partners, eq(organizations.partnerId, partners.id))
    .leftJoin(sites, eq(devices.siteId, sites.id))
    .where(inArray(devices.id, deviceIds));

  return rows.map((row) => ({
    deviceId: row.deviceId,
    orgId: row.orgId,
    // explicit (n/a) -> site -> org -> partner -> UTC (issue #1318). The
    // resolver IANA-validates each candidate, so normalizeTimezone here just
    // guards the (already-valid) result for the older call shape.
    //
    // BEHAVIORAL CHANGE (intended): adding the `partner` branch means an
    // existing device under a partner that has set a non-UTC tz now has its
    // patch window evaluated in partner-LOCAL time instead of UTC — so its
    // scheduled patch occurrence effectively shifts on upgrade. This is the
    // explicit intent of #1318 (partner tz is the default), not a regression.
    // Partners left at the 'UTC' default are unaffected.
    timezone: normalizeTimezone(
      resolveEffectiveTimezone({
        siteTz: row.siteTimezone,
        orgTz: parseOrgTimezone(row.orgSettings),
        partnerTz: parsePartnerTimezone(row.partnerTimezone, row.partnerSettings),
      }),
    ),
  }));
}

async function hasExistingOccurrenceJob(
  configPolicyId: string,
  orgId: string,
  timezone: string,
  occurrenceKey: string,
  now: Date
): Promise<boolean> {
  const jobs = await db
    .select({
      id: patchJobs.id,
      targets: patchJobs.targets,
    })
    .from(patchJobs)
    .where(
      and(
        eq(patchJobs.configPolicyId, configPolicyId),
        eq(patchJobs.orgId, orgId),
        gte(patchJobs.createdAt, new Date(now.getTime() - IDEMPOTENCY_LOOKBACK_MS))
      )
    );

  return jobs.some((job) => {
    const targets = (job.targets ?? {}) as Record<string, unknown>;
    return (
      targets.scheduleOccurrenceKey === occurrenceKey &&
      // A job from before the zone was translated holds its former name.
      canonicalizeTimezone(targets.resolvedTimezone) === timezone
    );
  });
}

async function scanAndCreateJobs(): Promise<{
  created: number;
  scanned: number;
  enqueueJobIds: string[];
  staleScheduledJobs: StaleScheduledJob[];
  /**
   * False when the orphan-recovery read did not produce a complete answer, so
   * `staleScheduledJobs` is empty for want of data rather than because nothing
   * is orphaned. Required (not optional-defaulting-to-true) so a new caller has
   * to state which it is: the two are indistinguishable downstream, and getting
   * it wrong silently disables the BREEZE-1A stall escalation.
   */
  staleScheduledJobsComplete: boolean;
}> {
  const now = new Date();
  // More than the scan's own minute after a restart or a slow scan: an
  // occurrence that no scan saw is created late, for up to 15 minutes.
  const minutes = await openScheduleScan(QUEUE_NAME, now);
  const failedPolicyIds: string[] = [];
  /** Organization id -> the newest change to a patch policy that reaches it. Read for late occurrences only. */
  const policiesChangedAt = new Map<string, Date>();
  let created = 0;
  // Job ids to enqueue to Redis AFTER the scan completes. Each DB op below runs
  // in its OWN short system context (#1896) so no single transaction spans the
  // scan; the BullMQ/Redis enqueue then happens entirely outside any context
  // (see enqueueScanResults in the worker processor) — enqueuing inside a held
  // context pinned the pooled connection idle-in-transaction across Redis
  // round-trips, a contributor to the #1105 pool-poisoning pattern.
  const enqueueJobIds: string[] = [];
  // #9632: each device's winning patch policy, resolved once per tick and
  // shared by every policy that reaches the device.
  const closestWins: ClosestWinsCache = {
    winners: new Map(), schedulable: new Map(), retriesExhausted: false, reported: new WeakSet(),
  };
  // Each device group's execution-target verdict, read once per pass. Every
  // read runs under system context and the rows do not depend on the org; the
  // org checks stay with each assignment's expansion.
  const executionTargets = createExecutionTargetScan();

  const patchPoliciesWithSchedules = await runWithSystemDbAccess(() =>
    db
    .select({
      configPolicyId: configurationPolicies.id,
      policyName: configurationPolicies.name,
      policyOrgId: configurationPolicies.orgId,
      policyPartnerId: configurationPolicies.partnerId,
      featureLinkId: configPolicyEffectiveFeatureLinks.id,
    })
    .from(configPolicyEffectiveFeatureLinks)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active')
      )
    )
    .where(eq(configPolicyEffectiveFeatureLinks.featureType, 'patch'))
  );

  for (const row of patchPoliciesWithSchedules) {
    try {
      // Partner-wide policies (org_id NULL, #1724) DO carry patch feature links —
      // rings are partner-axis and the scheduler groups jobs by each device's own
      // org, so a partner-wide policy schedules across every org under the partner.
      // policyOrgId is null for those; resolveDeviceIdsForAssignment resolves the
      // partner-level assignment across all the partner's devices.
      const policyOrgId = row.policyOrgId;
      const policyPartnerId = row.policyPartnerId;

      const policyLocal = await runWithSystemDbAccess(() => loadPolicyLocalPatchConfig(row.configPolicyId));
      closestWins.schedulable.set(row.configPolicyId, !!policyLocal && policyLocal.ring.valid);
      if (!policyLocal) continue;

      if (!policyLocal.ring.valid) {
        // Repeats every tick until the link is repointed (or, for a deleted
        // ring, the ring re-enabled, #8678); name the ring so it is actionable.
        console.error(
          `[PatchScheduler] Skipping config policy ${row.configPolicyId}: invalid ring reference ` +
            `${policyLocal.featurePolicyId ?? '(none)'} (${policyLocal.ring.classification})`
        );
        continue;
      }

      const assignments = await runWithSystemDbAccess(() =>
        db
        .select({
          level: configPolicyAssignments.level,
          targetId: configPolicyAssignments.targetId,
          // #8442: the assignment's role / OS filter scopes which of the
          // target's devices this policy patches.
          roleFilter: configPolicyAssignments.roleFilter,
          osFilter: configPolicyAssignments.osFilter,
        })
        .from(configPolicyAssignments)
        .where(eq(configPolicyAssignments.configPolicyId, row.configPolicyId))
      );

      if (assignments.length === 0) continue;

      const allDeviceIds = new Set<string>();
      for (const assignment of assignments) {
        const ids = await runWithSystemDbAccess(() =>
          resolveDeviceIdsForAssignment(assignment, policyOrgId, policyPartnerId, executionTargets)
        );
        for (const id of ids) allDeviceIds.add(id);
      }

      if (allDeviceIds.size === 0) continue;

      const schedulingContexts = await runWithSystemDbAccess(() =>
        loadDeviceSchedulingContexts(Array.from(allDeviceIds))
      );
      const groupedContexts = new Map<string, { orgId: string; timezone: string; deviceIds: string[] }>();

      for (const context of schedulingContexts) {
        const key = `${context.orgId}:${context.timezone}`;
        const group = groupedContexts.get(key) ?? {
          orgId: context.orgId,
          timezone: context.timezone,
          deviceIds: [],
        };
        group.deviceIds.push(context.deviceId);
        groupedContexts.set(key, group);
      }

      const dueGroups: DueGroup[] = [];
      for (const group of groupedContexts.values()) {
        const due = findDueOccurrence(policyLocal.settings, group.timezone, minutes(row.configPolicyId));
        if (!due) continue;
        let { deviceIds } = group;
        if (isLateSlot(due.slot, now)) {
          // Any policy of the organization or its partner: a closer one that was
          // switched off or removed since would have had these devices at that minute.
          const changedAt = policiesChangedAt.get(group.orgId)
            ?? await runWithSystemDbAccess(() => patchPoliciesChangedAt(group.orgId));
          if (!changedAt || changedAt > due.slot) continue;
          policiesChangedAt.set(group.orgId, changedAt);
          const unchanged = await runWithSystemDbAccess(() => devicesUnchangedSince(group.deviceIds, due.slot));
          deviceIds = group.deviceIds.filter((id) => unchanged.has(id));
          if (deviceIds.length === 0) continue;
        }
        dueGroups.push({ orgId: group.orgId, timezone: group.timezone, ...due, deviceIds });
      }

      for (const group of dueGroups) {
        const occurrenceExists = await runWithSystemDbAccess(() =>
          hasExistingOccurrenceJob(row.configPolicyId, group.orgId, group.timezone, group.occurrenceKey, now)
        );
        if (occurrenceExists) {
          continue;
        }

        // #9632: closest level wins. A device reached by several patch policies
        // belongs to the one its effective configuration shows. Without this
        // each policy scheduled its own job for it, so a broader policy's ring
        // and reboot policy (e.g. "If required") applied to a device a closer
        // override had moved to a maintenance-window reboot.
        const { kept: closestDeviceIds, skippedByWinner } = await keepDevicesThisPolicyWins(
          row.configPolicyId,
          group.orgId,
          group.deviceIds,
          closestWins,
        );
        if (skippedByWinner.size > 0) {
          const winners = Array.from(skippedByWinner, ([policyId, count]) => `${policyId} (${count})`).join(', ');
          console.log(
            `[PatchScheduler] Config policy ${row.configPolicyId}: skipped ${group.deviceIds.length - closestDeviceIds.length} ` +
              `device(s) in ${group.orgId} whose patch settings come from a closer policy: ${winners}`
          );
        }
        if (closestDeviceIds.length === 0) {
          continue;
        }

        // A late occurrence also needs its own minute to have been free: a
        // window that held patching back then is not made up for afterwards.
        const late = isLateSlot(group.slot, now);
        const eligibleDeviceIds = await keepDevicesFreeToPatch(closestDeviceIds, late ? group.slot : null);

        if (eligibleDeviceIds.length === 0) {
          continue;
        }

        // #5128 W3: bounds the delivery deadline of any install this job queues
        // for an offline device — never past the next scheduled run, which will
        // supersede it anyway.
        const nextOccurrenceAt = getNextOccurrenceAt(policyLocal.settings, group.timezone, now);

        // The occurrence key is unique in the database
        // (patch_jobs_schedule_occurrence_unique, over rows the insert marks):
        // the existence read above is a plain read in its own transaction, so
        // a scan in another process can pass it too. The insert that loses
        // does nothing and returns no row.
        const job = await runWithSystemDbAccess(() =>
          insertScheduledOccurrenceJob({
            orgId: group.orgId,
            configPolicyId: row.configPolicyId,
            ringId: policyLocal.ring.ringId,
            name: `Scheduled Patch Job - ${row.policyName}`,
            patches: buildPatchesSnapshot(policyLocal),
            targets: {
              deviceIds: eligibleDeviceIds,
              configPolicyId: row.configPolicyId,
              configPolicyName: row.policyName,
              deployment: policyLocal.settings,
              resolvedTimezone: group.timezone,
              scheduleOccurrenceKey: group.occurrenceKey,
              scheduleNextOccurrenceAt: nextOccurrenceAt ? nextOccurrenceAt.toISOString() : null,
            },
            scheduledAt: late ? group.slot : now,
            deviceCount: eligibleDeviceIds.length,
          })
        );

        if (!job) {
          console.log(
            `[PatchScheduler] Config policy ${row.configPolicyId} occurrence ${group.occurrenceKey} (${group.timezone}) in ${group.orgId} was already created by another scan`
          );
        }

        if (job) {
          enqueueJobIds.push(job.id);
          created += 1;
          console.log(
            `[PatchScheduler] Created job ${job.id} for config policy ${row.configPolicyId} (${eligibleDeviceIds.length} devices, ${group.timezone}, ${group.occurrenceKey})`
          );

          // A failure here must not lose the job that was just created — the
          // worst case is a device that installs twice, which is recoverable;
          // an aborted occurrence is not.
          try {
            const superseded = await supersedePreviousOccurrenceInstalls({
              configPolicyId: row.configPolicyId,
              orgId: group.orgId,
              newJobId: job.id,
              deviceIds: eligibleDeviceIds,
              now,
            });
            if (superseded > 0) {
              console.log(
                `[PatchScheduler] Superseded ${superseded} queued install(s) from a previous occurrence of config policy ${row.configPolicyId}`
              );
            }
          } catch (err) {
            const message = `[PatchScheduler] Failed to supersede queued installs for config policy ${row.configPolicyId}`;
            console.error(`${message}:`, err instanceof Error ? err.message : err);
            captureException(err instanceof Error ? err : new Error(message));
          }
        }
      }
    } catch (err) {
      // The next scans ask for this policy's occurrence again, for 15 minutes.
      failedPolicyIds.push(row.configPolicyId);
      console.error(
        `[PatchScheduler] Error processing config policy ${row.configPolicyId}:`,
        err instanceof Error ? err.message : err
      );
      if (err instanceof Error && closestWins.reported.has(err)) continue;
      captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
        ...(row.policyOrgId ? { org_id: row.policyOrgId } : {}),
        ...(row.policyPartnerId ? { partner_id: row.policyPartnerId } : {}),
      }, { fingerprint: ['patch-scheduler', 'policy-failed'] });
    }
  }
  await closeScheduleScan(QUEUE_NAME, now, minutes, failedPolicyIds);

  // Orphan-recovery read (#1733): collect `scheduled` patch_jobs rows whose
  // intended run time has passed (plus grace) so the worker can re-enqueue any
  // whose Redis job was lost in the create->enqueue gap. This is a DB-only read;
  // the queue-state check + re-enqueue happen outside this DB access context
  // (see the worker). A failure here silently disables the backstop, so surface
  // it to Sentry, not just the console (#1379 worker-observability convention).
  let staleScheduledJobs: StaleScheduledJob[] = [];
  let staleScheduledJobsComplete = true;
  try {
    staleScheduledJobs = await runWithSystemDbAccess(() => selectStaleScheduledJobIds(now));
  } catch (err) {
    // Reporting the failure is NOT enough on its own. An empty list is
    // indistinguishable from "nothing is orphaned", and the downstream sweep
    // would treat it as a completed sweep and clear every streak — so under the
    // pool pressure this repo already alerts on, one failed read every <=4
    // minutes resets the counter before it reaches
    // PATCH_RECONCILE_STALL_SWEEPS and the error-level stall escalation becomes
    // unreachable, while the warning-level "new orphan" notice re-fires each
    // time. That is a severity DOWNGRADE on a genuinely stranded run, i.e. the
    // exact opposite of what BREEZE-1A asked for. The flag is what makes the
    // sweep say "I don't know" instead of "all clear".
    staleScheduledJobsComplete = false;
    const message = '[PatchScheduler] Failed to read stale scheduled jobs for reconcile';
    console.error(`${message}:`, err instanceof Error ? err.message : err);
    captureException(err instanceof Error ? err : new Error(message), undefined, {
      patch_reconcile_stage: 'stale_read_failed',
    });
  }

  return {
    created,
    scanned: patchPoliciesWithSchedules.length,
    enqueueJobIds,
    staleScheduledJobs,
    staleScheduledJobsComplete,
  };
}

/**
 * A #1733 orphan was found and re-enqueued. Not a fault — the backstop worked —
 * but the RATE matters, so it is reported at warning level. Named so it stays
 * readable in production, where `scrubEvent` deletes the message and only the
 * exception type survives.
 */
class PatchOrphanRecoveredNotice extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PatchOrphanRecoveredNotice';
  }
}

/**
 * The same patch job has been "recovered" on this many consecutive sweeps. The
 * re-enqueue is therefore NOT taking effect (a recovered row leaves
 * `status='scheduled'` as soon as processExecutePatchJob claims it, so a healthy
 * recovery is visible for exactly one sweep). This is the real defect BREEZE-1A
 * was hiding: 342 identical error events, every one of them reporting the
 * backstop "succeeding", with nothing in the payload to say it was the same row
 * over and over.
 */
class PatchReconcileStalledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PatchReconcileStalledError';
  }
}

// A healthy recovery is visible for ONE sweep. Allow a little slack for a slow
// execute worker before calling the loop stalled.
const PATCH_RECONCILE_STALL_SWEEPS = 5;

/** Consecutive sweeps that have re-enqueued each patch job id. */
const reconcileSweepStreaks = new Map<string, number>();
/** Ids already reported as stalled, so the escalation fires once per episode. */
const reportedStalledJobIds = new Set<string>();

/**
 * Bucketed streak length for the `patch_reconcile_repeat` tag. Bucketed rather
 * than exact so the tag stays low-cardinality.
 */
function reconcileRepeatBucket(sweeps: number): string {
  if (sweeps <= 1) return '1';
  if (sweeps < PATCH_RECONCILE_STALL_SWEEPS) return '2-4';
  if (sweeps < 10) return '5-9';
  return '10+';
}

/**
 * Decide what a completed reconcile sweep should report (BREEZE-1A).
 *
 * The old code captured an error-level exception whenever `recovered > 0`. In a
 * stalled loop that is one identical, contentless event per scheduler tick —
 * 342 of them across 19 days, none of which said which job, how many times, or
 * that it was the SAME job every tick. Two distinct signals replace it:
 *
 *   - a NEW orphan (first sweep that recovered this id): warning level, so the
 *     #1733 rate stays observable without paging;
 *   - the same id recovered on PATCH_RECONCILE_STALL_SWEEPS consecutive sweeps:
 *     error level, once, because the backstop is looping without effect.
 *
 * Repeat sweeps below the threshold report nothing new — they are the same fact
 * as the notice already sent for that id, not a swallowed failure.
 *
 * Only called for a sweep that actually ENUMERATED the orphan set. A sweep that
 * threw, and equally one whose stale-jobs read failed (which yields the same
 * empty list as a clean sweep), knows nothing about which ids are still
 * orphaned — clearing streaks from it would hold the counter below
 * PATCH_RECONCILE_STALL_SWEEPS forever and make the escalation unreachable.
 */
function reportReconcileOutcome(recoveredIds: string[]): void {
  const recovered = new Set(recoveredIds);
  for (const trackedId of [...reconcileSweepStreaks.keys()]) {
    if (!recovered.has(trackedId)) {
      reconcileSweepStreaks.delete(trackedId);
      reportedStalledJobIds.delete(trackedId);
    }
  }

  let freshOrphans = 0;
  for (const jobId of recovered) {
    const sweeps = (reconcileSweepStreaks.get(jobId) ?? 0) + 1;
    reconcileSweepStreaks.set(jobId, sweeps);

    if (sweeps === 1) {
      freshOrphans += 1;
      continue;
    }
    if (sweeps < PATCH_RECONCILE_STALL_SWEEPS || reportedStalledJobIds.has(jobId)) {
      continue;
    }
    reportedStalledJobIds.add(jobId);
    const message =
      `[PatchScheduler] Patch job ${jobId} re-enqueued on ${sweeps} consecutive `
      + 'reconcile sweeps — the #1733 recovery is not taking effect (row stays scheduled)';
    console.error(message);
    captureException(new PatchReconcileStalledError(message), undefined, {
      patch_reconcile_stage: 'stalled',
      patch_reconcile_repeat: reconcileRepeatBucket(sweeps),
    });
  }

  if (freshOrphans === 0) return;

  // Warning, not error: the backstop did its job. `captureException` has no
  // level parameter, and services/sentry is owned elsewhere, so the level is set
  // on the enclosing scope — its own inner withScope inherits it.
  const message =
    `[PatchScheduler] Recovered ${freshOrphans} newly orphaned scheduled patch job(s) — #1733 race active`;
  Sentry.withScope((scope) => {
    scope.setLevel('warning');
    captureException(new PatchOrphanRecoveredNotice(message), undefined, {
      patch_reconcile_stage: 'recovered',
      patch_reconcile_repeat: reconcileRepeatBucket(1),
    });
  });
}

// Post-scan Redis work, run OUTSIDE the system DB access context (#1105): all
// DB writes committed when scanAndCreateJobs returned, so doing the BullMQ
// round-trips here keeps the pooled connection from sitting idle-in-transaction.
// Two phases:
//   1. Enqueue the just-created jobs.
//   2. Orphan-recovery sweep (#1733). The create->enqueue gap is not atomic: a
//      process restart or Redis-connection drop between the DB commit and
//      enqueuePatchJob leaves the patch_jobs row status='scheduled' with no
//      queue job, and the occurrence-idempotency guard stops the next scan from
//      ever re-creating it. We re-enqueue any `scheduled` row whose run time has
//      passed (past the grace window) that has no active queue job, preserving
//      the remaining delay so a future-scheduled job recovered early still waits
//      for its window. Just-created ids are also in this list, but they were
//      enqueued moments ago so the filter normally sees their active job and
//      skips them; in the rare case a just-created job already completed, the
//      status re-check in processExecutePatchJob makes the redundant enqueue a
//      no-op. enqueuePatchJob is idempotent on the stable jobId.
//
// Observability (#1379/BREEZE-1A): failing to recover an orphan, or the #1733
// race actually firing in prod, is surfaced to Sentry — console-only logging is
// not observable in this stack. See reportReconcileOutcome for WHICH sweeps
// report and at what severity.
async function enqueueScanResults(
  result: {
    enqueueJobIds: string[];
    staleScheduledJobs: StaleScheduledJob[];
    staleScheduledJobsComplete: boolean;
  },
  now: Date = new Date()
): Promise<{ enqueued: number; recovered: number }> {
  let enqueued = 0;
  for (const jobId of result.enqueueJobIds) {
    try {
      await enqueuePatchJob(jobId);
      enqueued += 1;
    } catch (err) {
      const message = `[PatchScheduler] Failed to enqueue patch job ${jobId}`;
      console.error(`${message}:`, err instanceof Error ? err.message : err);
      // Console-only was defensible when the only escape here was a raw Redis
      // `add` rejection. It is not now that enqueuePatchJob can throw
      // StaleQueueJobRemovalError, which is a PROOF the job was not queued: the
      // stable id is occupied by something that could not be cleared, so
      // re-adding it is a silent no-op. The reconcile sweep deliberately skips
      // that same wedged id (filterOrphanedJobIds), so there is no backstop —
      // without this capture the run is lost with no Sentry event at all. The
      // orphan-recovery loop below already reports the identical failure.
      captureException(err instanceof Error ? err : new Error(message), undefined, {
        patch_reconcile_stage: 'scheduled_enqueue_failed',
      });
    }
  }

  const recoveredIds: string[] = [];
  // A sweep may only clear streaks if it actually enumerated the orphan set.
  // Two things can make it incomplete, and BOTH have to be honoured here: the
  // DB read that produces staleScheduledJobs may have failed (empty list, not
  // an empty answer — see scanAndCreateJobs), or the queue-state pass below may
  // have thrown. The first is the one that bit us: filterOrphanedJobIds([])
  // early-returns without throwing, so the try/catch alone reported a clean
  // sweep on a read that never happened.
  let sweepCompleted = false;
  try {
    const orphaned = await filterOrphanedJobIds(result.staleScheduledJobs);
    for (const job of orphaned) {
      try {
        // Preserve any remaining delay: a future-scheduled orphan (POST route)
        // recovered before its window must still wait, not fire immediately.
        const delayMs = job.scheduledAt
          ? Math.max(0, job.scheduledAt.getTime() - now.getTime())
          : 0;
        await enqueuePatchJob(job.id, delayMs || undefined);
        recoveredIds.push(job.id);
        console.warn(`[PatchScheduler] Re-enqueued orphaned scheduled patch job ${job.id} (#1733 recovery)`);
      } catch (err) {
        const message = `[PatchScheduler] Failed to re-enqueue orphaned patch job ${job.id} (#1733 recovery)`;
        console.error(`${message}:`, err instanceof Error ? err.message : err);
        // A recovery enqueue that fails means a silently-lost run stays lost —
        // page-worthy, surface it.
        captureException(err instanceof Error ? err : new Error(message), undefined, {
          patch_reconcile_stage: 'enqueue_failed',
        });
      }
    }
    sweepCompleted = true;
  } catch (err) {
    const message = '[PatchScheduler] Orphan-reconcile sweep failed';
    console.error(`${message}:`, err instanceof Error ? err.message : err);
    captureException(err instanceof Error ? err : new Error(message), undefined, {
      patch_reconcile_stage: 'sweep_failed',
    });
  }

  // Both conditions, not just the try/catch: an incomplete sweep must leave the
  // streak map exactly as it found it.
  if (sweepCompleted && result.staleScheduledJobsComplete) {
    reportReconcileOutcome(recoveredIds);
  }

  return { enqueued, recovered: recoveredIds.length };
}

/**
 * One tick: the scan and what it found, then the runs no queue job will finish,
 * then the devices that wait for their turn, also when the scan has failed.
 */
async function runSchedulerTick(): Promise<{ created: number; scanned: number; recovered: number }> {
  try {
    return await scanAndEnqueue();
  } finally {
    // Neither throws: they report what they could not do.
    await recoverPatchRuns();
    await givePatchTurns();
  }
}

async function scanAndEnqueue(): Promise<{ created: number; scanned: number; recovered: number }> {
  // scanAndCreateJobs manages its OWN short system contexts per DB op so no
  // single transaction spans the full multi-policy/device scan (#1105/#1896
  // conn-hold). The relation-not-found guard now wraps the call itself.
  let result: Awaited<ReturnType<typeof scanAndCreateJobs>>;
  try {
    result = await scanAndCreateJobs();
  } catch (error: unknown) {
    if (isRelationNotFoundError(error)) {
      if (!_configPolicyTableWarningLogged) {
        _configPolicyTableWarningLogged = true;
        console.warn('[PatchScheduler] Config policy tables not found — run "pnpm db:migrate" to create them. Skipping patch schedule scan.');
      }
      // No scan ran, so the orphan set was never enumerated — not "all
      // clear". Streaks must survive a missing-tables cycle.
      result = {
        created: 0,
        scanned: 0,
        enqueueJobIds: [],
        staleScheduledJobs: [],
        staleScheduledJobsComplete: false,
      };
    } else {
      throw error;
    }
  }

  const { recovered } = await enqueueScanResults(result);
  return { created: result.created, scanned: result.scanned, recovered };
}

function createSchedulerWorker(): Worker {
  return new Worker(
    QUEUE_NAME,
    async (_job: Job) => runSchedulerTick(),
    {
      connection: getBullMQConnection(),
      concurrency: 1,
      lockDuration: 300_000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
    }
  );
}

async function repairPatchSettings(): Promise<void> {
  await runWithSystemDbAccess(async () => {
    try {
      const repair = await backfillMissingPatchSettings();
      const inventory = await listAllPatchInventory();
      const summary = summarizePatchInventory(inventory);

      console.log(
        `[PatchScheduler] Patch config repair: repaired=${repair.repaired}, fromInline=${repair.repairedFromInline}, defaults=${repair.repairedWithDefaults}`
      );
      console.log(
        `[PatchScheduler] Patch inventory: total=${summary.total}, ok=${summary.ok}, needsRepair=${summary.needsRepair}, invalidReference=${summary.invalidReference}`
      );
    } catch (error) {
      if (!isRelationNotFoundError(error)) {
        throw error;
      }
    }
  });
}

export async function initializePatchSchedulerWorker(): Promise<void> {
  try {
    await repairPatchSettings();
  } catch (error) {
    // #11741: the repair writes only when a feature link lacks its settings
    // row. On a read-only database, repair once writes are accepted instead
    // of failing the scheduler for the life of the process.
    if (!isReadOnlySqlError(error)) throw error;
    deferUntilDatabaseWritable('PatchScheduler settings repair', repairPatchSettings);
  }

  schedulerWorker = createSchedulerWorker();
  attachWorkerObservability(schedulerWorker, 'patchSchedulerWorker');

  schedulerWorker.on('error', (error) => {
    console.error('[PatchScheduler] Worker error:', error);
  });

  const queue = getSchedulerQueue();

  const existingJobs = await queue.getRepeatableJobs();
  for (const job of existingJobs) {
    await queue.removeRepeatableByKey(job.key);
  }

  await queue.add(
    'scan-schedules',
    {},
    {
      repeat: {
        every: 60 * 1000,
      },
      removeOnComplete: { count: 5 },
      removeOnFail: { count: 10 },
    }
  );

  console.log('[PatchScheduler] Scheduler worker initialized (60s interval)');
}

export async function shutdownPatchSchedulerWorker(): Promise<void> {
  if (schedulerWorker) {
    await schedulerWorker.close();
    schedulerWorker = null;
  }
  if (schedulerQueue) {
    await schedulerQueue.close();
    schedulerQueue = null;
  }
}

// Exported for unit tests of the partner-tz scheduling-context resolution
// (#1318). Internal helper, not part of the worker's public surface.
export const __testOnly = {
  runSchedulerTick,
  loadDeviceSchedulingContexts,
  enqueueScanResults,
  PATCH_RECONCILE_STALL_SWEEPS,
  /**
   * Clear the cross-sweep reconcile streak state. Module-level by design (the
   * scheduler is a singleton), so a suite that exercises consecutive sweeps must
   * reset between cases.
   */
  resetReconcileTracking: () => {
    reconcileSweepStreaks.clear();
    reportedStalledJobIds.clear();
  },
  scanAndCreateJobs,
  resolveDeviceIdsForAssignment,
  supersedePreviousOccurrenceInstalls,
};
