import { and, desc, ne, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { BackupMode } from '@breeze/shared';
import { db } from '../db';
import { backupJobs, devices } from '../db/schema';
import { progressiveSeedingEnabledForOrg } from './backupProgressiveSeedingFlag';
import type { CheckAlerts } from './backupSeedContinuation';
import { backupHelperSupportsQueue } from './backupHelperCapabilities';

export const ACTIVE_BACKUP_JOB_STATUSES = ['pending', 'running'] as const;

type Row = typeof backupJobs.$inferSelect;
/** Drizzle transaction handle — extracted from db.transaction callback parameter. */
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Single source of truth for the mode union (mirrors backup_mode_enum).
type BackupModeValue = BackupMode;

type CreateManualBackupJobInput = {
  orgId: string;
  configId: string;
  featureLinkId: string | null;
  deviceId: string;
  createdAt?: Date;
  /** Profile fan-out: the selection this job executes. Omitted = legacy
   *  (dispatch reads the feature link's settings row). */
  backupMode?: BackupModeValue;
  modeTargets?: Record<string, unknown>;
  /** Pre-resolved deviceHelperQueues(); pass it when fanning out several
   *  selections for one device so the lookup runs once, not per selection. */
  helperQueues?: boolean;
};

type CreateScheduledBackupJobInput = {
  orgId: string;
  configId: string;
  featureLinkId: string | null;
  deviceId: string;
  occurrenceKey: string;
  createdAt?: Date;
  dedupeWindowMinutes?: number;
  backupMode?: BackupModeValue;
  modeTargets?: Record<string, unknown>;
  helperQueues?: boolean;
};

/**
 * Whether the device's installed breeze-backup helper serializes workloads
 * itself (#4923). A missing device row or unknown version reads as NOT
 * capable so the caller keeps the pre-queue server-side dedupe.
 */
export async function deviceHelperQueues(deviceId: string): Promise<boolean> {
  const [device] = await db
    .select({ backupVersion: devices.backupVersion })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1);
  return backupHelperSupportsQueue(device?.backupVersion);
}

async function withBackupJobLock<T>(lockKey: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext('backup-job'), hashtext(${lockKey}))`
    );
    return fn(tx);
  });
}

type SelectionIdentity = {
  orgId: string;
  deviceId: string;
  configId: string;
  featureLinkId: string | null;
  backupMode?: BackupModeValue | null;
};

/**
 * Advisory-lock key of one backup selection: every path that decides whether
 * the selection already has an active job holds it while it decides and
 * inserts, so a manual request and a scheduled tick cannot both see the
 * selection idle (#13538). Its scope is the active-job scope below.
 */
export function selectionLockKey(input: SelectionIdentity, helperQueues: boolean): string {
  return helperQueues
    ? `selection:${input.orgId}:${input.deviceId}:${input.configId}:${input.featureLinkId ?? 'legacy'}:${input.backupMode ?? 'legacy'}`
    : `selection:${input.orgId}:${input.deviceId}:${input.backupMode ?? 'legacy'}`;
}

/** A backup of one database or machine started by hand (ON_DEMAND_BACKUP_TARGETS). */
const isOnDemandTarget = () => sql<boolean>`(${backupJobs.modeTargets} -> 'onDemand' IS NOT NULL)`;

/**
 * The rows that count as this selection's active job.
 *
 * Serialization lives in the helper's device-wide execution queue, so with a
 * queue-capable helper the scope is the profile selection itself, and
 * different profiles retain their own work even for the same mode. That
 * relaxation is only safe when the device's helper actually has the queue: an
 * older helper runs every dispatched job concurrently, so for it the
 * pre-queue scope stays — one active job per device+mode.
 *
 * One database or virtual machine backed up by hand is not a run of the
 * selection, so it does not stand in for one. The older helper still counts
 * it: there the two would run side by side.
 */
function activeSelectionScope(input: SelectionIdentity, helperQueues: boolean) {
  return [
    eq(backupJobs.orgId, input.orgId),
    eq(backupJobs.deviceId, input.deviceId),
    ...(helperQueues
      ? [
          eq(backupJobs.configId, input.configId),
          input.featureLinkId
            ? eq(backupJobs.featureLinkId, input.featureLinkId)
            : sql`${backupJobs.featureLinkId} IS NULL`,
          sql`NOT ${isOnDemandTarget()}`,
        ]
      : []),
    input.backupMode
      ? eq(backupJobs.backupMode, input.backupMode)
      : sql`${backupJobs.backupMode} IS NULL`,
    inArray(backupJobs.status, ACTIVE_BACKUP_JOB_STATUSES),
  ];
}

/**
 * For a preview of a manual run: whether each selection already has an active
 * job, by the rules `createManualBackupJobIfIdle` decides with. It only reads;
 * the run decides again under the lock.
 */
export async function loadActiveBackupSelections(
  orgId: string,
): Promise<(selection: Omit<SelectionIdentity, 'orgId'>, helperQueues: boolean) => boolean> {
  const active = await db
    .select({
      deviceId: backupJobs.deviceId,
      configId: backupJobs.configId,
      featureLinkId: backupJobs.featureLinkId,
      backupMode: backupJobs.backupMode,
      catchUpUntil: backupJobs.catchUpUntil,
      onDemand: isOnDemandTarget(),
    })
    .from(backupJobs)
    .where(and(eq(backupJobs.orgId, orgId), inArray(backupJobs.status, ACTIVE_BACKUP_JOB_STATUSES)));
  // A job that waits for its device counts while a first backup in parts is open.
  const gates = active.some((job) => job.catchUpUntil) && progressiveSeedingEnabledForOrg(orgId)
    ? await (await import('./backupSeedContinuation')).readOpenSeedSelections(db, orgId)
    : [];
  type Key = Omit<SelectionIdentity, 'orgId'>;
  const sameMode = (a: Key, b: Key) => a.deviceId === b.deviceId && (a.backupMode ?? null) === (b.backupMode ?? null);
  const same = (a: Key, b: Key) => sameMode(a, b)
    && a.configId === b.configId && (a.featureLinkId ?? null) === (b.featureLinkId ?? null);
  return (selection, helperQueues) => {
    const waitingCounts = !helperQueues || gates.some((gate) => same(gate, selection));
    return active.some((job) => (helperQueues ? !job.onDemand && same(job, selection) : sameMode(job, selection))
      && (waitingCounts || !job.catchUpUntil));
  };
}

/**
 * Why a scheduled occurrence was not run (#13538), recorded on the terminal
 * row that marks it. A job still queued on the device has no start time yet.
 */
export function scheduledBackupSkipReason(active: Pick<Row, 'startedAt'>): string {
  const state = active.startedAt
    ? `still running (started ${active.startedAt.toISOString()})`
    : 'still queued';
  return `Skipped: the previous backup of this selection was ${state} when this one was scheduled. `
    + 'It keeps running, and the next scheduled backup runs as usual.';
}

type ManualJobResult = { job: Row; created: boolean } | null;
type SeedNotDue = { job: null; created: false; reason: 'seed_not_due' };

// Only callers that can report a per-selection conflict opt into this result.
export function createManualBackupJobIfIdle(
  input: CreateManualBackupJobInput & { reportSeedNotDue?: false }
): Promise<ManualJobResult>;
export function createManualBackupJobIfIdle(
  input: CreateManualBackupJobInput & { reportSeedNotDue?: boolean }
): Promise<ManualJobResult | SeedNotDue>;
export async function createManualBackupJobIfIdle(
  input: CreateManualBackupJobInput & { reportSeedNotDue?: boolean }
): Promise<ManualJobResult | SeedNotDue> {
  const createdAt = input.createdAt ?? new Date();

  // The server only deduplicates repeated requests for the same selection (see
  // activeSelectionScope for what that is, by helper capability).
  const helperQueues = input.helperQueues ?? await deviceHelperQueues(input.deviceId);

  return withBackupJobLock(
    selectionLockKey(input, helperQueues),
    async (tx) => {
    const gate = await selectionGate(tx, input, createdAt);
    const [existing] = await tx
      .select()
      .from(backupJobs)
      .where(
        and(
          ...activeSelectionScope(input, helperQueues),
          // #11013: a scheduled job waiting for its device to come back is not
          // work in progress, so it does not answer a manual run, which would
          // otherwise leave the request with nothing dispatched. Only when the
          // helper queues: an older helper would run the manual job and the
          // catch-up side by side, the very overlap this guard exists to stop,
          // so for it the waiting job still counts and runs on the next connect.
          ...(helperQueues && !gate ? [isNull(backupJobs.catchUpUntil)] : [])
        )
      )
      .limit(1);

    if (existing) {
      return { job: existing, created: false };
    }

    // A waiting later series keeps its own schedule and pending pointer.
    // A manual run can still produce an ordinary complete restore point.
    const waiting = gate && !await gate.due();
    if (waiting && gate && !gate.laterSeries) {
      if (input.reportSeedNotDue) return {job: null, created: false, reason: 'seed_not_due'} as const;
      // Preserve the existing no-new-job response for legacy callers.
      const [previous] = await tx.select().from(backupJobs).where(and(
        eq(backupJobs.orgId, input.orgId), eq(backupJobs.deviceId, input.deviceId),
        eq(backupJobs.seedSeriesId, gate.id),
      )).orderBy(desc(backupJobs.createdAt)).limit(1);
      return previous ? {job: previous, created: false} : null;
    }
    const [row] = await tx
      .insert(backupJobs)
      .values({
        orgId: input.orgId,
        configId: input.configId,
        featureLinkId: input.featureLinkId,
        deviceId: input.deviceId,
        status: 'pending',
        type: 'manual',
        ...(gate && !waiting ? {seedSeriesId: gate.id} : {}),
        backupMode: input.backupMode ?? null,
        modeTargets: input.modeTargets ?? null,
        createdAt,
        updatedAt: createdAt,
      })
      .returning();

    if (!row) return null;

    return { job: row, created: true };
  });
}

/**
 * Create the job of one scheduled occurrence, unless this occurrence already
 * has one, or the selection's previous job is still queued or running
 * (#13538). In that case the occurrence is skipped: a second job would only
 * queue behind the first on the device, and the write session minted at its
 * dispatch would spend its fixed deadline while it waited. The skip is
 * recorded as a terminal `cancelled` row with the reason, returned with
 * `created: false` and `skippedFor` (the active job), and the occurrence
 * dedupe then answers later ticks of the same occurrence with that row.
 *
 * A catch-up still waiting for its device does not count as active: the
 * caller expires it in favour of this occurrence (expireSupersededBackupCatchUps).
 *
 * Returns null when nothing could be decided this tick: the insert returned no
 * row, or another transaction holds the selection lock (a manual request being
 * created right now). The scheduler's next tick, inside the occurrence's
 * lookback window, decides again.
 */
export async function createScheduledBackupJobIfAbsent(
  input: CreateScheduledBackupJobInput
): Promise<{ job: Row; created: boolean; skippedFor?: Row } | null> {
  const createdAt = input.createdAt ?? new Date();
  const dedupeWindowMinutes = Math.max(1, input.dedupeWindowMinutes ?? 1);
  const minuteStart = new Date(createdAt.getTime() - (dedupeWindowMinutes * 60_000));
  minuteStart.setSeconds(0, 0);
  const searchEnd = new Date(createdAt.getTime() + 60_000);

  // Profile fan-out creates one job per selection per occurrence — the mode
  // participates in both the advisory-lock key and the dedupe window so a
  // Server profile's file/system_image/mssql jobs don't dedupe each other.
  // Same-config, same-mode selections from different profiles are kept apart
  // only when the device's helper queues them (see createManualBackupJobIfIdle).
  const helperQueues = input.helperQueues ?? await deviceHelperQueues(input.deviceId);
  return withBackupJobLock(
    `scheduled:${input.orgId}:${input.deviceId}:${input.featureLinkId ?? input.configId}:${input.occurrenceKey}:${input.backupMode ?? 'legacy'}`,
    async (tx) => {
      const [existing] = await tx
        .select()
        .from(backupJobs)
        .where(
          and(
            eq(backupJobs.orgId, input.orgId),
            eq(backupJobs.deviceId, input.deviceId),
            eq(backupJobs.configId, input.configId),
            eq(backupJobs.type, 'scheduled'),
            ...(helperQueues
              ? [input.featureLinkId
                  ? eq(backupJobs.featureLinkId, input.featureLinkId)
                  : sql`${backupJobs.featureLinkId} IS NULL`]
              : []),
            input.backupMode
              ? eq(backupJobs.backupMode, input.backupMode)
              : sql`${backupJobs.backupMode} IS NULL`,
            sql`${backupJobs.createdAt} >= ${minuteStart.toISOString()}::timestamptz`,
            sql`${backupJobs.createdAt} < ${searchEnd.toISOString()}::timestamptz`
          )
        )
        .limit(1);

      if (existing) {
        return { job: existing, created: false };
      }

      // The selection lock serializes this decision with a manual request
      // for the same selection. Try, never wait: the scheduler holds its
      // locks until the whole org pass commits, and the run-all route takes
      // several selection locks in one request, so a blocking wait here
      // could deadlock with it. A held lock means a manual job for this
      // selection is being created right now; the next tick decides again.
      const [selectionLock] = await tx.execute<{ acquired: boolean }>(
        sql`select pg_try_advisory_xact_lock(hashtext('backup-job'), hashtext(${selectionLockKey(input, helperQueues)})) as acquired`
      );
      if (typeof selectionLock?.acquired !== 'boolean') {
        // Proceed (scheduling must not stop on a driver change), but loudly:
        // without the lock a manual request and this tick can both create.
        console.error('[BackupJobCreation] Selection try-lock returned an unexpected result; scheduling without it', selectionLock);
      } else if (!selectionLock.acquired) {
        console.warn(
          `[BackupJobCreation] Scheduled backup for device ${input.deviceId} (config ${input.configId}) deferred to the next tick: another request is creating a job for the same selection`
        );
        return null;
      }

      const gate = await selectionGate(tx, input, createdAt);
      const [active] = await tx
        .select()
        .from(backupJobs)
        .where(and(...activeSelectionScope(input, helperQueues), gate ? undefined : isNull(backupJobs.catchUpUntil)))
        .limit(1);

      if (gate && active?.catchUpUntil) return {job: active, created: false};
      if (active) {
        const [skipped] = await tx
          .insert(backupJobs)
          .values({
            orgId: input.orgId,
            configId: input.configId,
            featureLinkId: input.featureLinkId,
            deviceId: input.deviceId,
            status: 'cancelled',
            type: 'scheduled',
            backupMode: input.backupMode ?? null,
            modeTargets: input.modeTargets ?? null,
            errorLog: scheduledBackupSkipReason(active),
            completedAt: createdAt,
            createdAt,
            updatedAt: createdAt,
          })
          .returning();
        if (!skipped) return null;
        return { job: skipped, created: false, skippedFor: active };
      }

      if (gate && !await gate.due()) return null;
      const [row] = await tx
        .insert(backupJobs)
        .values({
          orgId: input.orgId,
          configId: input.configId,
          featureLinkId: input.featureLinkId,
          deviceId: input.deviceId,
          status: 'pending',
          type: 'scheduled',
          ...(gate ? {seedSeriesId: gate.id} : {}),
          backupMode: input.backupMode ?? null,
          modeTargets: input.modeTargets ?? null,
          createdAt,
          updatedAt: createdAt,
        })
        .returning();

      if (!row) return null;

      return { job: row, created: true };
    }
  );
}

async function selectionGate(tx: Tx, key: SelectionIdentity, now: Date) {
  if (!progressiveSeedingEnabledForOrg(key.orgId)) return null;
  const { readSeedGate, seedDue } = await import('./backupSeedContinuation');
  const gate = await readSeedGate(tx, key, now);
  return gate && {id: gate.series.id, laterSeries: gate.laterSeries, due: () => seedDue(tx, gate, now)};
}

export async function createSeedContinuation(
  input: SelectionIdentity & {id: string; backupVersion: string | null},
  now: Date, alerts: CheckAlerts,
) {
  const queues = backupHelperSupportsQueue(input.backupVersion);
  return withBackupJobLock(selectionLockKey(input, queues), async tx => {
    const { readSeedGate, seedDue } = await import('./backupSeedContinuation');
    const gate = await readSeedGate(tx, input, now, {id: input.id, alerts});
    if (!gate) return null;
    const [active] = await tx.select().from(backupJobs)
      .where(and(...activeSelectionScope(input, queues))).limit(1);
    if (active) {
      // A pending monitor job with no stamp has not reached dispatch. Retry
      // its deterministic queue id, never a manual, catch-up or admitted job.
      return gate.allowed && active.type === 'incremental' && active.status === 'pending' &&
        active.seedSeriesId === input.id && active.seedOrdinal == null && !active.startedAt &&
        !active.catchUpUntil ? active : null;
    }
    if (!await seedDue(tx, gate, now)) return null;
    const [job] = await tx.insert(backupJobs).values({
      orgId: input.orgId, deviceId: input.deviceId, configId: input.configId,
      featureLinkId: input.featureLinkId, backupMode: input.backupMode, modeTargets: gate.targets,
      type: 'incremental', status: 'pending', seedSeriesId: input.id, createdAt: now, updatedAt: now,
    }).returning();
    return job ?? null;
  });
}

// Called in the dispatch transaction before claiming the waiting row. Exclude
// only that row from the in-flight test, keeping the lock through the claim.
export async function seedCatchUpDue(data: {jobId: string; orgId: string; configId: string; deviceId: string}) {
  const [job] = await db.select().from(backupJobs).where(and(
    eq(backupJobs.id, data.jobId), eq(backupJobs.orgId, data.orgId), eq(backupJobs.configId, data.configId),
    eq(backupJobs.deviceId, data.deviceId),
  )).limit(1);
  if (!job) return false;
  const queues = await deviceHelperQueues(job.deviceId);
  return withBackupJobLock(selectionLockKey(job, queues), async tx => {
    const gate = await selectionGate(tx, job, new Date());
    if (!gate) return true;
    const [other] = await tx.select().from(backupJobs)
      .where(and(...activeSelectionScope(job, queues), ne(backupJobs.id, data.jobId))).limit(1);
    return !other && (!job.seedSeriesId || job.seedSeriesId === gate.id) && await gate.due();
  });
}
