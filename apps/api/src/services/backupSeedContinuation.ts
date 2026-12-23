import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { db } from '../db';
import {
  backupJobs, backupSeedSeries as seeds, devices, configurationPolicies, configPolicyAssignments,
  configPolicyEffectiveFeatureLinks,
} from '../db/schema';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
import { AUTO_SLICE_ENABLED, progressiveSeedingEnabledForOrg } from './backupProgressiveSeedingFlag';
import { supportsBackupSeed } from './backupHelperProtocols';
import { isWithinBackupWindow, laterSeriesSql, supersedeSeed, type BackupWindow } from './backupSeedBlock';
import { deferredSlice, emptySlice, intentionalSeedStop } from './backupSeedOutcome';

export { deferredSlice };

type Hold = Pick<typeof seeds.$inferSelect, 'hold' | 'holdReason'>;

export function retryFields(failures: number, completed: Date, result?: unknown, previousEmpty = 0) {
  const stopped = (result as {seedStopReason?: unknown} | null)?.seedStopReason === 'stop_requested';
  const deferred = deferredSlice(result) || (emptySlice(result) && (stopped || previousEmpty < 2));
  const minutes = deferred ? 15 : Math.min(360, 15 * 2 ** failures);
  return {
    consecutiveFailures: deferred ? failures : failures + 1,
    nextEligibleAt: new Date(completed.getTime() + minutes * 60_000),
  };
}

// Rollback must not erase an operator pause, a stall or a destination refusal.
export function seedHold({hold, holdReason}: Hold, enabled: boolean, capable: boolean, within: boolean): Hold {
  if (hold === 'stalled' || hold === 'unsupported_destination' ||
      (hold === 'paused' && holdReason !== 'seeding_disabled')) return {hold, holdReason};
  if (!enabled) return {hold: 'paused', holdReason: 'seeding_disabled'};
  if (!capable) return {hold: 'helper_downgraded', holdReason: 'helper_downgraded'};
  if (!within) return {hold: 'waiting_for_window', holdReason: null};
  return {hold: null, holdReason: null};
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Series = typeof seeds.$inferSelect;
type Selection = Pick<Series, 'deviceId' | 'orgId' | 'configId' | 'featureLinkId'> & {backupMode?: Series['backupMode']};
export type CheckAlerts = (series: Series & {siteId?: string | null; laterSeries?: boolean}, now: Date, countWindow: boolean) => Promise<void>;

// The normal resolver excludes inactive policies. Check the same targets
// and filters before treating a missing winner as a removed assignment.
async function inactiveAssignment(tx: Tx, deviceId: string, linkId: string) {
  const {loadDeviceHierarchy, buildTargetConditions, buildRoleOsFilterConditions} = await import('./featureConfigResolver');
  const {policyOwnershipCondition} = await import('./configPolicyOwnership');
  const hierarchy = await loadDeviceHierarchy(deviceId, tx);
  if (!hierarchy) return false;
  const [assigned] = await tx.select({id: configPolicyAssignments.id}).from(configPolicyAssignments)
    .innerJoin(configurationPolicies, eq(configurationPolicies.id, configPolicyAssignments.configPolicyId))
    .innerJoin(configPolicyEffectiveFeatureLinks, eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id))
    .where(and(eq(configPolicyEffectiveFeatureLinks.id, linkId), eq(configurationPolicies.status, 'inactive'),
      policyOwnershipCondition(hierarchy), or(...buildTargetConditions(hierarchy)), ...buildRoleOsFilterConditions(hierarchy)))
    .limit(1);
  return !!assigned;
}

// Before the first checkpoint verifies, a retry needs the same automatic
// decision. Later reconciliations use the ordinary seed protocol.
function isAutoRetry(series: Pick<Series, 'phase' | 'epoch' | 'nextOrdinal' | 'baseSnapshotDbId'>) {
  return series.phase === 'reconciling' && series.epoch === 0 && series.nextOrdinal === 1 && !!series.baseSnapshotDbId;
}

function helperCanContinue(series: Parameters<typeof isAutoRetry>[0], capability: number | null) {
  return isAutoRetry(series) ? capability === 2 : supportsBackupSeed(capability);
}

/** The open series does not answer a start: an ordinary backup runs beside it. */
function startsOrdinary(series: Pick<Series, 'hold' | 'reconcileAttempts'>, laterSeries: boolean, capable: boolean) {
  return !capable || series.hold === 'unsupported_destination' || (laterSeries && (!!series.hold || series.reconcileAttempts >= 3));
}

// All callers hold the selection advisory lock. Lock the open row too: promotion,
// pause and resume can independently change eligibility while a tick is waiting.
export async function readSeedGate(tx: Tx, key: Selection, now: Date, monitor?: {id: string; alerts: CheckAlerts}) {
  const enabled = progressiveSeedingEnabledForOrg(key.orgId);
  if (!enabled && !monitor) return null;
  const [row] = await tx.select({
    series: seeds, laterSeries: laterSeriesSql(), capability: devices.backupSeedProtocolVersion,
    status: devices.status, siteId: devices.siteId,
  })
    .from(seeds).innerJoin(devices, and(eq(devices.id, seeds.deviceId), eq(devices.orgId, seeds.orgId)))
    .where(and(eq(seeds.orgId, key.orgId), eq(seeds.deviceId, key.deviceId), eq(seeds.configId, key.configId),
      sql`${seeds.featureLinkId} IS NOT DISTINCT FROM ${key.featureLinkId}`,
      sql`${seeds.backupMode} IS NOT DISTINCT FROM ${key.backupMode ?? null}`,
      isNull(seeds.closedAt), notParkedDeviceCondition(),
      monitor ? eq(seeds.id, monitor.id) : undefined)).for('update', {of: seeds});
  if (!row) return null;
  const {series, capability, status} = row;
  const policy = key.featureLinkId
    ? await (await import('./featureConfigResolver')).resolveBackupConfigForDevice(key.deviceId) : null;
  const spec = policy?.selectionSpecs?.find(item => item.backupMode === key.backupMode);
  const applies = !key.featureLinkId || (policy?.featureLinkId === key.featureLinkId && policy.configId === key.configId &&
    !policy.selectionError && (key.backupMode ? !!spec : !policy.selectionSpecs));
  // The monitor owns the selection lock. Let pending verification settle
  // first, and don't mistake a broken profile or destination for reassignment.
  const unresolved = policy?.featureLinkId === key.featureLinkId && (policy?.selectionError || !policy?.configId);
  if (monitor && row.laterSeries && !applies && !unresolved && !series.pendingSnapshotDbId &&
      !(key.featureLinkId && !policy && await inactiveAssignment(tx, key.deviceId, key.featureLinkId))) {
    await supersedeSeed(tx, series.id, series.orgId, series.deviceId, now, 'policy_changed');
    return null;
  }
  const within = isWithinBackupWindow((policy?.settings?.schedule ?? {}) as BackupWindow, now, policy?.resolvedTimezone);
  const autoRetry = isAutoRetry(series);
  const capable = helperCanContinue(series, capability);
  // A monitor tick must not start an ordinary backup every five minutes
  // during rollback. Manual and scheduled jobs still reach ordinary dispatch.
  const monitorPaused = monitor && autoRetry && !AUTO_SLICE_ENABLED;
  const next = seedHold(series, enabled && !monitorPaused, capable, within);
  if (next.hold !== series.hold || next.holdReason !== series.holdReason) {
    await tx.update(seeds).set({...next, updatedAt: now}).where(eq(seeds.id, series.id));
    Object.assign(series, next);
  }
  if (monitor) {
    await monitor.alerts({...series, laterSeries: row.laterSeries, siteId: row.siteId}, now, applies && !series.hold && status === 'online');
    if (!series.hold) {
      const [current] = await tx.select({hold: seeds.hold}).from(seeds).where(eq(seeds.id, series.id)).limit(1);
      if (current?.hold) series.hold = current.hold;
    }
  }
  // A downgraded helper must still run ordinary jobs. An unsupported
  // destination can be probed again at dispatch after a layout change.
  if (!monitor && startsOrdinary(series, row.laterSeries, capable)) return null;
  return {series, laterSeries: row.laterSeries, targets: spec?.targets ?? null, allowed: applies && !series.hold &&
    !(series.reconcileAttempts >= 3) && !series.pendingSnapshotDbId && (!monitor || status === 'online')};
}

/**
 * The selections `readSeedGate` gives a gate for, without its locks and
 * updates: a hold is read as last saved, so a backup window that opened or
 * closed since then is not seen.
 */
export async function readOpenSeedSelections(reader: Pick<typeof db, 'select'>, orgId: string) {
  const rows = await reader.select({deviceId: seeds.deviceId, configId: seeds.configId, featureLinkId: seeds.featureLinkId, backupMode: seeds.backupMode,
    phase: seeds.phase, epoch: seeds.epoch, nextOrdinal: seeds.nextOrdinal, baseSnapshotDbId: seeds.baseSnapshotDbId,
    hold: seeds.hold, reconcileAttempts: seeds.reconcileAttempts, laterSeries: laterSeriesSql(), capability: devices.backupSeedProtocolVersion})
    .from(seeds).innerJoin(devices, and(eq(devices.id, seeds.deviceId), eq(devices.orgId, seeds.orgId)))
    .where(and(eq(seeds.orgId, orgId), isNull(seeds.closedAt), notParkedDeviceCondition()));
  return rows.filter(row => !startsOrdinary(row, row.laterSeries, helperCanContinue(row, row.capability)));
}

// The normal failure paths (including the stale-job reaper) all finish the job.
// Consume that outcome under the lock before every start. The new deadline is
// strictly after completion, so polling cannot count the same failure twice.
export async function seedDue(tx: Tx, gate: NonNullable<Awaited<ReturnType<typeof readSeedGate>>>, now: Date) {
  const {series} = gate;
  if (series.pendingSnapshotDbId) return false;
  const [last] = await tx.select({
    id: backupJobs.id, completedAt: backupJobs.completedAt, status: backupJobs.status,
    result: backupJobs.seedResult, intentional: intentionalSeedStop(),
  })
    .from(backupJobs).where(and(
      eq(backupJobs.seedSeriesId, series.id), eq(backupJobs.orgId, series.orgId), eq(backupJobs.deviceId, series.deviceId),
      inArray(backupJobs.status, ['failed', 'cancelled']), isNotNull(backupJobs.completedAt),
      series.nextEligibleAt ? sql`${backupJobs.completedAt} >= ${series.nextEligibleAt.toISOString()}::timestamptz` : undefined,
    )).orderBy(desc(backupJobs.completedAt)).limit(1);
  // A rejected result can still carry the agent's original deferral reason.
  const result = last?.intentional ? last.result : null;
  if (last?.completedAt && (last.status === 'failed' || deferredSlice(result))) {
    // The eligibility deadline consumes a job once, but the streak spans
    // deadlines. Promotion changes the ordinal and epoch, resetting it.
    // Graceful service stops and updates can report the same text. They
    // skip backoff only if startup reconciliation marked the job and the
    // same progress and streak limits apply.
    const frame = last.result as {agentRestarted?: boolean; seedBytesCovered?: number; seedFilesCovered?: number} | null;
    const interruptedWithProgress = last.status === 'failed' && frame?.agentRestarted === true &&
      ((frame.seedBytesCovered ?? 0) > (series.bytesCovered ?? 0) ||
       (frame.seedFilesCovered ?? 0) > (series.filesCovered ?? 0));
    let prompt = false;
    let previousEmpty = 0;
    if (emptySlice(result) || interruptedWithProgress) {
      const previous = await tx.select({result: backupJobs.seedResult}).from(backupJobs).where(and(
        eq(backupJobs.seedSeriesId, series.id), eq(backupJobs.orgId, series.orgId),
        eq(backupJobs.deviceId, series.deviceId), eq(backupJobs.seedBaseEpoch, series.epoch),
        eq(backupJobs.seedOrdinal, series.nextOrdinal), isNotNull(backupJobs.completedAt),
        sql`${backupJobs.id} <> ${last.id}`,
        interruptedWithProgress ? undefined : sql`coalesce(${backupJobs.seedResult}->>'seedStopReason', '') NOT IN
          ('stop_requested', 'deferred_for_update', 'deferred_for_reboot')`,
      )).orderBy(desc(backupJobs.completedAt), desc(backupJobs.id)).limit(2);
      if (interruptedWithProgress) {
        prompt = previous.length < 2 || previous.some(job =>
          (job.result as {agentRestarted?: boolean} | null)?.agentRestarted !== true);
      } else {
        previousEmpty = previous.filter(job => emptySlice(job.result)).length;
      }
    }
    const retry = prompt
      ? {consecutiveFailures: series.consecutiveFailures, nextEligibleAt: new Date(+last.completedAt + 1)}
      : retryFields(series.consecutiveFailures, last.completedAt, result, previousEmpty);
    await tx.update(seeds).set({...retry, updatedAt: now}).where(eq(seeds.id, series.id));
    Object.assign(series, retry);
  }
  return gate.allowed && (!series.nextEligibleAt || series.nextEligibleAt <= now);
}
