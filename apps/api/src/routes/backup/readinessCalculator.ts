import { unpromotedPartSql } from '../../services/backupSeedProtection';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db, hasDbAccessContext, runAfterDbContextCommit, withDbTransactionIfHeld, withSystemDbAccessContextIsolated } from '../../db';
import { reportBackupDbFallback } from './dbFallbackReport';
import { backupJobs as backupJobsTable, devices, recoveryReadiness as recoveryReadinessTable, RESTORABLE_BACKUP_JOB_STATUSES } from '../../db/schema';
import { publishEvent } from '../../services/eventBus';
import {
  backupJobs,
  jobOrgById,
  recoveryReadinessOrgById,
  recoveryReadinessRecords,
  upsertRecoveryReadiness
} from './store';
import { resolveAllBackupAssignedDevices, type BackupAssignedDevice } from '../../services/featureConfigResolver';
import { type BackupVerification, type RecoveryReadiness, type RecoveryRiskFactor } from './types';
import { checkpointJobIds } from './verificationScheduled';
import { verificationStuckAfterMs } from './verificationTimeout';
import {
  BACKUP_LOW_READINESS_THRESHOLD,
  BACKUP_MAX_RECENT_VERIFICATIONS,
  BACKUP_READINESS_RECOVERY_THRESHOLD,
  BACKUP_RECENT_COVERAGE_DAYS,
} from './constants';
// NOTE: Circular import with verificationService is intentional and safe.
// listBackupVerifications is only called at function invocation time, not at module evaluation.
// Import values from ./constants: one read from here while this module loads is not set yet.
import { listBackupVerifications } from './verificationService';
import { findCriticalBackupDevices } from './criticality';
import { evaluateLowReadinessInMemory, evaluateLowReadinessInRedis } from './readinessLowState';
import { sharedStateUsesRedis } from '../../services/sharedStateBackend';
import { loadBareMetalEvidence, type BareMetalEvidenceSummary } from '../../services/bareMetalReadinessEvidence';

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MISSING_RESTORE_PROOF_PENALTY = 20;


const BARE_METAL_FAILED_PENALTY = 10;

const BARE_METAL_EVIDENCE_UNAVAILABLE: RecoveryRiskFactor = {
  code: 'bare_metal_evidence_unavailable',
  severity: 'low',
  message: 'Bare-metal rebuild history could not be read; this score reflects verification results only.',
};

/**
 * Evidence is additive: a lookup failure must never block the generic readiness
 * write, but the persisted row says so (`unavailable`) instead of silently
 * dropping a failed-rebuild penalty.
 */
async function loadBareMetalEvidenceSafe(
  orgId: string,
  deviceId: string,
  now: number,
): Promise<{ summary: BareMetalEvidenceSummary | null; unavailable: boolean }> {
  if (!isUuid(orgId) || !isUuid(deviceId)) return { summary: null, unavailable: false };
  try {
    const summary = await withDbTransactionIfHeld(() => loadBareMetalEvidence(orgId, deviceId, now));
    return { summary: summary.hasEvidence ? summary : null, unavailable: false };
  } catch (error) {
    console.warn(
      `[BackupReadiness] Bare-metal evidence lookup failed (org ${orgId}, device ${deviceId}); using verification-only readiness:`,
      error instanceof Error ? (error.stack ?? error.message) : error,
    );
    return { summary: null, unavailable: true };
  }
}

function isUuid(value?: string | null): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function supportsDbOrg(orgId: string): boolean {
  return isUuid(orgId);
}

function toEpoch(value?: string | Date | null): number {
  if (!value) return 0;
  const asDate = value instanceof Date ? value : new Date(value);
  const epoch = asDate.getTime();
  return Number.isNaN(epoch) ? 0 : epoch;
}

function toIso(value?: string | Date | null): string | null {
  if (!value) return null;
  if (typeof value === 'string') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  return Number.isNaN(value.getTime()) ? null : value.toISOString();
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function average(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function createNoHistoryReadiness(orgId: string, deviceId: string): RecoveryReadiness {
  return {
    id: `synthetic-readiness:${orgId}:${deviceId}`,
    orgId,
    deviceId,
    readinessScore: 0,
    estimatedRtoMinutes: null,
    estimatedRpoMinutes: null,
    riskFactors: [
      {
        code: 'no_verification_history',
        severity: 'high',
        message: 'No verification history is available for this device.'
      }
    ],
    calculatedAt: new Date().toISOString()
  };
}

async function addMissingAssignedDevicesToReadiness(
  orgId: string,
  rows: RecoveryReadiness[],
  allowedSiteIds?: readonly string[],
  onDbReadFailure?: () => void,
): Promise<RecoveryReadiness[]> {
  let assignedDevices: BackupAssignedDevice[] = [];

  try {
    assignedDevices = await withDbTransactionIfHeld(() => resolveAllBackupAssignedDevices(orgId));
  } catch (error) {
    reportBackupDbFallback('[BackupReadiness] Failed to resolve assigned devices for readiness listing', error);
    onDbReadFailure?.();
    return rows;
  }

  if (assignedDevices.length === 0) {
    return rows;
  }

  if (allowedSiteIds) {
    if (allowedSiteIds.length === 0) return [];
    try {
      const visible = await withSystemDbAccessContextIsolated(() => db
        .select({ id: devices.id })
        .from(devices)
        .where(and(
          eq(devices.orgId, orgId),
          inArray(devices.siteId, [...allowedSiteIds]),
          inArray(devices.id, assignedDevices.map((device) => device.deviceId)),
        )));
      const visibleIds = new Set(visible.map((row) => row.id));
      assignedDevices = assignedDevices.filter((device) => visibleIds.has(device.deviceId));
    } catch (error) {
      // `rows` is already site-scoped by listRecoveryReadinessFromDb. Returning
      // it unaugmented drops the synthetic assigned-device rows rather than
      // adding ones we could not confirm are visible — no unscoped row escapes.
      reportBackupDbFallback('[backupVerification] Site-scoped assigned-device lookup failed; skipping synthetic readiness rows', error);
      onDbReadFailure?.();
      return rows;
    }
  }

  const existingDeviceIds = new Set(rows.map((row) => row.deviceId));
  const syntheticRows = assignedDevices
    .filter((device) => !existingDeviceIds.has(device.deviceId))
    .map((device) => createNoHistoryReadiness(orgId, device.deviceId));

  if (syntheticRows.length === 0) {
    return rows;
  }

  return [...rows, ...syntheticRows].sort((a, b) => {
    const scoreDiff = a.readinessScore - b.readinessScore;
    if (scoreDiff !== 0) return scoreDiff;
    return a.deviceId.localeCompare(b.deviceId);
  });
}

// ---- Low readiness state tracking ----

const LOW_READINESS_THRESHOLDS = {
  low: BACKUP_LOW_READINESS_THRESHOLD,
  recovery: BACKUP_READINESS_RECOVERY_THRESHOLD,
};

/** In-memory decision (no Redis configured). */
export function shouldEmitLowReadiness(
  orgId: string,
  deviceId: string,
  previousScore: number | null,
  nextScore: number
): boolean {
  return evaluateLowReadinessInMemory(orgId, deviceId, previousScore, nextScore, LOW_READINESS_THRESHOLDS);
}

// ---- DB helpers ----

function normalizeDbReadinessRow(row: {
  id: string;
  orgId: string;
  deviceId: string;
  readinessScore: number;
  estimatedRtoMinutes: number | null;
  estimatedRpoMinutes: number | null;
  riskFactors: unknown;
  calculatedAt: Date;
}): RecoveryReadiness {
  return {
    id: row.id,
    orgId: row.orgId,
    deviceId: row.deviceId,
    readinessScore: row.readinessScore,
    estimatedRtoMinutes: row.estimatedRtoMinutes,
    estimatedRpoMinutes: row.estimatedRpoMinutes,
    riskFactors: Array.isArray(row.riskFactors) ? row.riskFactors as RecoveryRiskFactor[] : [],
    calculatedAt: toIso(row.calculatedAt) ?? new Date().toISOString()
  };
}

function listRecoveryReadinessFromMemory(orgId: string): RecoveryReadiness[] {
  return recoveryReadinessRecords
    .filter((item) => recoveryReadinessOrgById.get(item.id) === orgId)
    .sort((a, b) => a.readinessScore - b.readinessScore);
}

export async function getLatestCompletedBackup(
  orgId: string,
  deviceId: string
): Promise<{ completedAt: Date | string | null } | null> {
  if (supportsDbOrg(orgId) && isUuid(deviceId)) {
    try {
      const [row] = await withSystemDbAccessContextIsolated(() => db
        .select({ completedAt: backupJobsTable.completedAt })
        .from(backupJobsTable)
        .where(and(
          eq(backupJobsTable.orgId, orgId),
          eq(backupJobsTable.deviceId, deviceId),
          sql`not ${unpromotedPartSql()}`,
          inArray(backupJobsTable.status, RESTORABLE_BACKUP_JOB_STATUSES),
        ))
        .orderBy(desc(backupJobsTable.completedAt))
        .limit(1));
      if (row) return row;
    } catch (error) {
      reportBackupDbFallback('[backupVerification] DB latest backup lookup failed; falling back to memory', error);
    }
  }

  const latestBackup = backupJobs
    .filter((job) => jobOrgById.get(job.id) === orgId)
    .filter((job) => String(job.status) !== 'checkpointed')
    .filter((job) => job.deviceId === deviceId && Boolean(job.completedAt))
    .sort((a, b) => toEpoch(b.completedAt) - toEpoch(a.completedAt))[0];

  return latestBackup ? { completedAt: latestBackup.completedAt ?? null } : null;
}

async function listRecoveryReadinessFromDb(
  orgId: string,
  allowedSiteIds?: readonly string[],
  onDbReadFailure?: () => void,
): Promise<RecoveryReadiness[] | null> {
  if (!supportsDbOrg(orgId)) return null;
  if (allowedSiteIds?.length === 0) return [];

  try {
    const rows = await withSystemDbAccessContextIsolated(() => db
      .select()
      .from(recoveryReadinessTable)
      .where(and(
        eq(recoveryReadinessTable.orgId, orgId),
        allowedSiteIds ? sql`exists (
          select 1 from ${devices}
          where ${devices.id} = ${recoveryReadinessTable.deviceId}
            and ${devices.orgId} = ${recoveryReadinessTable.orgId}
            and ${inArray(devices.siteId, [...allowedSiteIds])}
        )` : undefined,
      ))
      .orderBy(recoveryReadinessTable.readinessScore));

    return rows.map((row) => normalizeDbReadinessRow({
      ...row,
      riskFactors: row.riskFactors as unknown,
    }));
  } catch (error) {
    reportBackupDbFallback('[backupVerification] DB readiness read failed; falling back to memory', error);
    onDbReadFailure?.();
    if (allowedSiteIds) return [];
    return null;
  }
}

export async function getRecoveryReadinessForDevice(
  orgId: string,
  deviceId: string
): Promise<RecoveryReadiness | null> {
  if (supportsDbOrg(orgId) && isUuid(deviceId)) {
    try {
      const [row] = await withSystemDbAccessContextIsolated(() => db
        .select()
        .from(recoveryReadinessTable)
        .where(and(
          eq(recoveryReadinessTable.orgId, orgId),
          eq(recoveryReadinessTable.deviceId, deviceId)
        ))
        .limit(1));
      if (row) {
        return normalizeDbReadinessRow({
          ...row,
          riskFactors: row.riskFactors as unknown
        });
      }
    } catch (error) {
      reportBackupDbFallback('[backupVerification] DB readiness lookup failed; falling back to memory', error);
    }
  }

  return listRecoveryReadinessFromMemory(orgId).find((item) => item.deviceId === deviceId) ?? null;
}

export async function persistRecoveryReadinessToDb(row: RecoveryReadiness): Promise<void> {
  if (!isUuid(row.orgId) || !isUuid(row.deviceId)) return;

  try {
    await withSystemDbAccessContextIsolated(() => db.insert(recoveryReadinessTable).values({
      id: row.id,
      orgId: row.orgId,
      deviceId: row.deviceId,
      readinessScore: row.readinessScore,
      estimatedRtoMinutes: row.estimatedRtoMinutes ?? null,
      estimatedRpoMinutes: row.estimatedRpoMinutes ?? null,
      riskFactors: row.riskFactors,
      calculatedAt: new Date(row.calculatedAt)
    }).onConflictDoUpdate({
      target: [recoveryReadinessTable.orgId, recoveryReadinessTable.deviceId],
      set: {
        readinessScore: row.readinessScore,
        estimatedRtoMinutes: row.estimatedRtoMinutes ?? null,
        estimatedRpoMinutes: row.estimatedRpoMinutes ?? null,
        riskFactors: row.riskFactors,
        calculatedAt: new Date(row.calculatedAt)
      }
    }));
  } catch (error) {
    reportBackupDbFallback('[backupVerification] DB readiness write failed; keeping memory record only', error);
  }
}

async function writeRecoveryReadiness(
  row: Omit<RecoveryReadiness, 'id'> & { id?: string },
  orgId: string
): Promise<RecoveryReadiness> {
  const saved = upsertRecoveryReadiness(row, orgId);
  await persistRecoveryReadinessToDb(saved);
  return saved;
}

async function safePublish(
  type: 'backup.recovery_readiness_low',
  orgId: string,
  payload: Record<string, unknown>,
  source: string
): Promise<void> {
  try {
    await publishEvent(type, orgId, payload, source);
  } catch (error) {
    console.warn(`[backupVerification] Failed to emit ${type}:`, error);
  }
}

/**
 * Decide whether `readiness` is a not-low -> low transition and publish
 * `backup.recovery_readiness_low` if so.
 *
 * Without Redis the decision is in this process's memory and inline, as it
 * always was. With Redis it is one atomic Redis step, and Redis must not be
 * awaited while a DB transaction is held: when a context is held the whole
 * evaluate-then-publish step runs after the outermost transaction commits
 * (dropped on rollback, since the score it announces was rolled back too) and
 * the recompute does not wait for it; with no context it is awaited, so the
 * event is published when the recompute resolves.
 */
async function emitLowReadinessIfNeeded(
  orgId: string,
  deviceId: string,
  previousScore: number | null,
  previousAtMs: number | null,
  readiness: RecoveryReadiness,
): Promise<void> {
  const times = { previousAtMs, nextAtMs: toEpoch(readiness.calculatedAt) };
  const publish = () => safePublish(
    'backup.recovery_readiness_low',
    orgId,
    {
      deviceId,
      readinessScore: readiness.readinessScore,
      estimatedRtoMinutes: readiness.estimatedRtoMinutes,
      estimatedRpoMinutes: readiness.estimatedRpoMinutes,
      // The fields that the event always had: its number fields are for the page only.
      riskFactors: readiness.riskFactors.map(({ code, severity, message }) => ({ code, severity, message }))
    },
    'readiness-score-calculator'
  );

  if (!sharedStateUsesRedis()) {
    if (shouldEmitLowReadiness(orgId, deviceId, previousScore, readiness.readinessScore)) await publish();
    return;
  }

  const step = async (): Promise<void> => {
    const emit = await evaluateLowReadinessInRedis(
      orgId, deviceId, previousScore, readiness.readinessScore, LOW_READINESS_THRESHOLDS, times,
    );
    if (emit) await publish();
  };
  if (hasDbAccessContext()) {
    runAfterDbContextCommit('backup-readiness-low-event', step);
    return;
  }
  await step();
}

// ---- Public readiness listing ----

export async function listRecoveryReadiness(
  orgId: string,
  allowedSiteIds?: readonly string[],
  onDbReadFailure?: () => void,
): Promise<RecoveryReadiness[]> {
  if (allowedSiteIds?.length === 0) return [];
  const dbRows = await listRecoveryReadinessFromDb(orgId, allowedSiteIds, onDbReadFailure);
  const rows = dbRows ?? (allowedSiteIds ? [] : listRecoveryReadinessFromMemory(orgId));
  return addMissingAssignedDevicesToReadiness(orgId, rows, allowedSiteIds, onDbReadFailure);
}

async function withoutCheckpoints(orgId: string, rows: BackupVerification[]) {
  const checkpoints = await checkpointJobIds(orgId, rows.map(row => row.backupJobId));
  return rows.filter(row => !checkpoints.has(row.backupJobId));
}

// ---- Main readiness computation ----

export async function recomputeRecoveryReadinessForDevice(
  orgId: string,
  deviceId: string
): Promise<RecoveryReadiness> {
  // In sequence: each read is its own savepoint when a context is held, and
  // savepoints beside each other on one connection fail together (#11203).
  const history = await listBackupVerifications(orgId, {
    deviceId, limit: BACKUP_MAX_RECENT_VERIFICATIONS, excludeSimulated: true,
  });
  const listed = await withoutCheckpoints(orgId, history);
  const previous = await getRecoveryReadinessForDevice(orgId, deviceId);
  // Copied before the write below: without a database it updates this same record.
  const previousScore = previous?.readinessScore ?? null;
  const previousAtMs = previous ? toEpoch(previous.calculatedAt) : null;
  const now = Date.now();
  // #7495: a verification that has not finished yet (pending/running) is
  // neutral — it is excluded from the score instead of counting as a failure.
  // One stuck past its deadline is a real failure (the timeout job will mark it
  // failed; count it here too so a lagging reaper can't hide it). This view has
  // no executed_at, so it uses the safe upper bound (undelivered limit + the
  // row's scaled budget + grace) and never flags a healthy run.
  const recent = listed.map((row): BackupVerification => {
    if (row.status !== 'pending' && row.status !== 'running') return row;
    const stuck = (now - toEpoch(row.startedAt)) > verificationStuckAfterMs(row.verificationType, row.details);
    return stuck ? { ...row, status: 'failed' } : row;
  }).filter((row) => row.status !== 'pending' && row.status !== 'running');

  if (recent.length === 0) {
    const readiness = await writeRecoveryReadiness({
      orgId,
      deviceId,
      readinessScore: 0,
      estimatedRtoMinutes: null,
      estimatedRpoMinutes: null,
      riskFactors: [
        {
          code: 'no_verification_history',
          severity: 'high',
          message: 'No verification history is available for this device.'
        }
      ],
      calculatedAt: new Date().toISOString()
    }, orgId);

    await emitLowReadinessIfNeeded(orgId, deviceId, previousScore, previousAtMs, readiness);
    return readiness;
  }

  const hasRecentRestoreTest = recent.some((row) => (
    row.verificationType === 'test_restore'
    && (now - toEpoch(row.completedAt ?? row.startedAt)) <= (30 * DAY_MS)
  ));
  const weightedRows = recent.map((row) => ({
    row,
    weight: row.verificationType === 'integrity' ? 0.5 : 1,
  }));
  const maxUnits = weightedRows.reduce((sum, entry) => sum + entry.weight, 0);
  const passUnits = weightedRows.reduce((sum, entry) => {
    if (entry.row.status === 'passed') return sum + entry.weight;
    if (entry.row.status === 'partial') return sum + (entry.weight * 0.5);
    return sum;
  }, 0);
  const passRate = maxUnits > 0 ? passUnits / maxUnits : 0;

  const restoreSamples = recent
    .filter((row) => row.verificationType === 'test_restore')
    .map((row) => row.restoreTimeSeconds ?? null)
    .filter((value): value is number => typeof value === 'number' && value > 0);
  const avgRestoreSeconds = average(restoreSamples);
  // No restore-test evidence at all: treat this band as neutral (full credit)
  // rather than zeroing it out. MISSING_RESTORE_PROOF_PENALTY already charges
  // for the lack of restore proof below — zeroing this band too would charge
  // the same missing evidence twice (see #3970).
  const restoreQuality = avgRestoreSeconds === null ? 1 : clamp(1 - ((avgRestoreSeconds - 180) / 3600), 0, 1);

  const lastRunAt = toEpoch(recent[0]?.completedAt ?? recent[0]?.startedAt);
  const ageDays = Math.max(0, (now - lastRunAt) / DAY_MS);
  const recencyQuality = ageDays <= 7 ? 1 : ageDays <= 14 ? 0.65 : ageDays <= 30 ? 0.35 : 0.1;

  const failureCount = recent.filter((row) => row.status === 'failed').length;
  const baseScore = Math.round((passRate * 55) + (restoreQuality * 30) + (recencyQuality * 15));
  const readinessScore = clamp(baseScore - (failureCount * 6) - (hasRecentRestoreTest ? 0 : MISSING_RESTORE_PROOF_PENALTY), 0, 100);

  // The number of a sentence also stands beside it, for the page that says it in another language.
  const riskFactors: RecoveryRiskFactor[] = [];
  if (failureCount > 0) {
    riskFactors.push({
      code: 'recent_verification_failure',
      severity: 'high',
      message: `${failureCount} recent verification run(s) failed.`,
      count: failureCount
    });
  }
  if (ageDays > 14) {
    const days = Math.floor(ageDays);
    riskFactors.push({
      code: 'stale_verification',
      severity: ageDays > 30 ? 'high' : 'medium',
      message: `Last verification is ${days} day(s) old.`,
      days
    });
  }
  if (avgRestoreSeconds !== null && avgRestoreSeconds > 20 * 60) {
    const minutes = Math.ceil(avgRestoreSeconds / 60);
    riskFactors.push({
      code: 'rto_above_target',
      severity: avgRestoreSeconds > 45 * 60 ? 'high' : 'medium',
      message: `Average restore duration is ${minutes} minute(s).`,
      minutes
    });
  }

  if (!hasRecentRestoreTest) {
    riskFactors.push({
      code: 'restore_test_missing',
      severity: 'medium',
      message: 'No restore test has run in the last 30 days.'
    });
  }

  const latestBackup = await getLatestCompletedBackup(orgId, deviceId);

  const estimatedRpoMinutes = latestBackup?.completedAt
    ? Math.max(0, Math.round((now - toEpoch(latestBackup.completedAt)) / MINUTE_MS))
    : null;

  // W08: real bare-metal rebuild outcomes. A measured full rebuild is stronger
  // RTO evidence than a file-level test restore, so take the slower of the two;
  // a failed latest rebuild is a recovery-proof failure and costs 10 points.
  const { summary: bareMetal, unavailable: bareMetalUnavailable } = await loadBareMetalEvidenceSafe(orgId, deviceId, now);
  if (bareMetalUnavailable) riskFactors.push(BARE_METAL_EVIDENCE_UNAVAILABLE);
  const verificationRtoMinutes = avgRestoreSeconds ? Math.ceil(avgRestoreSeconds / 60) : null;
  const measuredRto = bareMetal?.measuredRtoMinutes ?? null;
  const estimatedRtoMinutes = verificationRtoMinutes !== null && measuredRto !== null
    ? Math.max(verificationRtoMinutes, measuredRto)
    : (measuredRto ?? verificationRtoMinutes);
  if (bareMetal) riskFactors.push(...bareMetal.riskFactors);
  const finalScore = bareMetal?.latestFailed ? clamp(readinessScore - BARE_METAL_FAILED_PENALTY, 0, 100) : readinessScore;

  const readiness = await writeRecoveryReadiness({
    orgId,
    deviceId,
    readinessScore: finalScore,
    estimatedRtoMinutes,
    estimatedRpoMinutes,
    riskFactors,
    calculatedAt: new Date().toISOString()
  }, orgId);

  await emitLowReadinessIfNeeded(orgId, deviceId, previousScore, previousAtMs, readiness);

  return readiness;
}

// ---- Health summary ----

export async function getBackupHealthSummary(orgId: string, allowedSiteIds?: readonly string[]): Promise<{
  /** A database read failed, so the figures below may understate the real state. */
  readFailed: boolean;
  verification: {
    total: number;
    passedLast24h: number;
    failedLast24h: number;
    partialLast24h: number;
    coveragePercent: number;
  };
  readiness: {
    averageScore: number;
    lowReadinessCount: number;
    criticalDevicesAtRisk: number;
  };
  escalations: {
    verificationFailures: number;
    criticalVerificationFailures: number;
  };
}> {
  // In sequence: each read is its own savepoint when a context is held, and
  // savepoints beside each other on one connection fail together (#11203).
  // Every read below can fall back to an empty list or "not critical", which
  // would otherwise read as a healthy fleet. The flag lets the verdict say it
  // does not know, so any fallback that feeds the summary must set it.
  let readFailed = false;
  const onDbReadFailure = () => { readFailed = true; };
  const history = await listBackupVerifications(orgId, { excludeSimulated: true, allowedSiteIds, onDbReadFailure });
  // checkpointJobIds isolates its query in withSystemDbAccessContextIsolated.
  const rows = await withoutCheckpoints(orgId, history).catch((err) => {
    reportBackupDbFallback('[BackupReadiness] Failed to classify checkpoint jobs', err);
    onDbReadFailure();
    return [];
  });
  const readiness = await listRecoveryReadiness(orgId, allowedSiteIds, onDbReadFailure);
  const assignedResult = await withDbTransactionIfHeld(() => resolveAllBackupAssignedDevices(orgId))
    .then((assigned) => ({ assigned, failed: false as const }))
    .catch((err) => {
      reportBackupDbFallback('[BackupReadiness] Failed to resolve assigned devices', err);
      onDbReadFailure();
      return { assigned: [] as BackupAssignedDevice[], failed: true as const };
    });
  const now = Date.now();
  const dayAgo = now - DAY_MS;

  const last24h = rows.filter((row) => toEpoch(row.completedAt ?? row.startedAt) >= dayAgo);
  let assigned = assignedResult.assigned;
  if (allowedSiteIds) {
    if (allowedSiteIds.length === 0) assigned = [];
    else {
      try {
        const visible = await withSystemDbAccessContextIsolated(() => db
          .select({ id: devices.id })
          .from(devices)
          .where(and(
            eq(devices.orgId, orgId),
            inArray(devices.siteId, [...allowedSiteIds]),
            inArray(devices.id, assigned.map((device) => device.deviceId)),
          )));
        const visibleIds = new Set(visible.map((row) => row.id));
        assigned = assigned.filter((device) => visibleIds.has(device.deviceId));
      } catch (error) {
        reportBackupDbFallback('[BackupReadiness] Site-scoped assigned-device lookup failed closed', error);
        onDbReadFailure();
        assigned = [];
      }
    }
  }
  const protectedDeviceIds = assigned.map((a) => a.deviceId);
  const protectedDevices = new Set(protectedDeviceIds);
  const coveredRecently = new Set(
    rows
      .filter((row) => row.status === 'passed')
      .filter((row) => (now - toEpoch(row.completedAt ?? row.startedAt)) <= (BACKUP_RECENT_COVERAGE_DAYS * DAY_MS))
      .filter((row) => protectedDevices.has(row.deviceId))
      .map((row) => row.deviceId)
  );
  const failedLast24h = last24h.filter((row) => row.status === 'failed');
  const lowReadiness = readiness.filter((row) => row.readinessScore < BACKUP_LOW_READINESS_THRESHOLD);
  // The whole org's list, not `assigned`: the rows are already limited to the caller's
  // sites, and a failed site lookup empties `assigned`.
  const criticalDevices = await findCriticalBackupDevices(
    orgId,
    [...failedLast24h, ...lowReadiness].map((row) => row.deviceId),
    assignedResult.assigned,
    onDbReadFailure,
  );
  const criticalFailures = failedLast24h.filter((row) => criticalDevices.has(row.deviceId));
  const criticalReadinessRisk = lowReadiness.filter((row) => criticalDevices.has(row.deviceId));

  const averageScore = readiness.length > 0
    ? Math.round((readiness.reduce((sum, row) => sum + row.readinessScore, 0) / readiness.length) * 10) / 10
    : 0;
  const coveragePercent = assignedResult.failed
    ? 0
    : protectedDevices.size > 0
    ? Math.round((coveredRecently.size / protectedDevices.size) * 100)
    : 100;

  return {
    readFailed,
    verification: {
      total: rows.length,
      passedLast24h: last24h.filter((row) => row.status === 'passed').length,
      failedLast24h: failedLast24h.length,
      partialLast24h: last24h.filter((row) => row.status === 'partial').length,
      coveragePercent
    },
    readiness: {
      averageScore,
      lowReadinessCount: lowReadiness.length,
      criticalDevicesAtRisk: criticalReadinessRisk.length
    },
    escalations: {
      verificationFailures: failedLast24h.length,
      criticalVerificationFailures: criticalFailures.length
    }
  };
}
