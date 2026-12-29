import { unpromotedPartSql } from '../services/backupSeedProtection';
/**
 * Backup SLA Worker
 *
 * BullMQ worker that monitors backup SLA compliance:
 * - check-compliance: Evaluates each active SLA config against device backup history
 * - resolve-events: Auto-resolves breach events when conditions are met
 */

import { Worker, Queue, Job } from 'bullmq';
import * as dbModule from '../db';
import {
  backupSlaConfigs,
  backupSlaEvents,
  backupJobs,
  recoveryReadiness,
  deviceGroupMemberships,
  deviceGroups,
  devices,
  RESTORABLE_BACKUP_JOB_STATUSES,
} from '../db/schema';
import { eq, and, sql, isNotNull, isNull, inArray, notInArray, type Column } from 'drizzle-orm';
import { getBullMQConnection } from '../services/redis';
import { attachWorkerObservability } from './workerObservability';
import { captureException } from '../services/sentry';
import { getEventBus } from '../services/eventBus';
import { backupTargetableDeviceCondition, resolveAllBackupAssignedDevices } from '../services/featureConfigResolver';
import type { BackupHealthRow } from '@breeze/shared';
import { openSeedSql } from '../services/backupHealthReadModel';
import { raisePendingSlaAlerts, resolveClearedSlaAlerts } from '../services/backupSlaAlerts';

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  return typeof withSystem === 'function' ? withSystem(fn) : fn();
};
const inSavepoint = <T>(fn: () => Promise<T>): Promise<T> => dbModule.withDbTransactionIfHeld(fn);

const SLA_QUEUE = 'backup-sla';

type SlaJobData =
  | { type: 'check-compliance' }
  | { type: 'resolve-events' };

// ── Queue ────────────────────────────────────────────────────────────────────

let slaQueue: Queue | null = null;

function getSlaQueue(): Queue {
  if (!slaQueue) {
    slaQueue = new Queue(SLA_QUEUE, { connection: getBullMQConnection() });
  }
  return slaQueue;
}

// ── Worker ───────────────────────────────────────────────────────────────────

function createSlaWorker(): Worker<SlaJobData> {
  return new Worker<SlaJobData>(
    SLA_QUEUE,
    async (job: Job<SlaJobData>) => {
      // The alerts come after the pass has committed, each in its own transaction.
      switch (job.data.type) {
        case 'check-compliance': {
          const result = await runWithSystemDbAccess(checkCompliance);
          return { ...result, alerts: await raisePendingSlaAlerts() };
        }
        case 'resolve-events': {
          const untargeted = await runWithSystemDbAccess(resolveUntargetedEvents);
          const result = await runWithSystemDbAccess(resolveEvents);
          return { resolved: untargeted + result.resolved, alertsResolved: await resolveClearedSlaAlerts() };
        }
        default:
          throw new Error(`Unknown SLA job type: ${(job.data as { type: string }).type}`);
      }
    },
    {
      connection: getBullMQConnection(),
      concurrency: 2,
      lockDuration: 120_000,
    }
  );
}

// ── check-compliance ─────────────────────────────────────────────────────────

/**
 * #3182 — every candidate is clamped to the config's own org here, and the
 * clamp is this function's job alone: this worker runs under
 * `withSystemDbAccessContext`, so RLS is bypassed and nothing downstream will
 * catch a foreign device. `createBreachEvent` stamps events with
 * `config.orgId`, so a device that leaks through is written into the config
 * org's SLA history as though it belonged there.
 *
 * Both target arrays are plain jsonb id lists with no FK behind them, so
 * neither is trustworthy on its own:
 *  - `targetGroups` — a group id is dereferenced through
 *    device_group_memberships, whose rows named a foreign org's group for
 *    free until #3182's composite FK landed (a cross-org device move produced
 *    exactly that shape). The group's OWN org is checked too, not just the
 *    membership's, so a stale row cannot launder a foreign group through a
 *    correctly-stamped membership.
 *  - `targetDevices` — written straight through by POST/PATCH
 *    /backup/sla without an ownership check, so the ids are whatever the
 *    request body said.
 *
 * Only devices that the backup scheduler backs up: a decommissioned one gets no
 * backup any more, so its breach would never end (#13895).
 */
export async function resolveTargetDeviceIds(config: typeof backupSlaConfigs.$inferSelect): Promise<string[]> {
  const directDeviceIds = Array.isArray(config.targetDevices)
    ? config.targetDevices.filter((value): value is string => typeof value === 'string')
    : [];
  const groupIds = Array.isArray(config.targetGroups)
    ? config.targetGroups.filter((value): value is string => typeof value === 'string')
    : [];

  const ownedDirectDeviceIds = directDeviceIds.length === 0
    ? []
    : (await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(inArray(devices.id, directDeviceIds), eq(devices.orgId, config.orgId), backupTargetableDeviceCondition()))
      ).map((row) => row.id);

  if (groupIds.length === 0) {
    return [...new Set(ownedDirectDeviceIds)];
  }

  const memberships = await db
    .select({ deviceId: deviceGroupMemberships.deviceId })
    .from(deviceGroupMemberships)
    .innerJoin(deviceGroups, eq(deviceGroupMemberships.groupId, deviceGroups.id))
    .innerJoin(devices, eq(deviceGroupMemberships.deviceId, devices.id))
    .where(
      and(
        inArray(deviceGroupMemberships.groupId, groupIds),
        eq(deviceGroupMemberships.orgId, config.orgId),
        eq(deviceGroups.orgId, config.orgId),
        eq(devices.orgId, config.orgId),
        backupTargetableDeviceCondition(),
      ),
    );

  return [...new Set([...ownedDirectDeviceIds, ...memberships.map((row) => row.deviceId)])];
}

async function loadScheduledBackupCoverageByOrg(orgId: string): Promise<Set<string>> {
  const assigned = await resolveAllBackupAssignedDevices(orgId);
  return new Set(
    assigned
      .filter((entry) => {
        const schedule = entry.settings?.schedule as Record<string, unknown> | null | undefined;
        return !!entry.configId
          && schedule
          && typeof schedule.frequency === 'string'
          && typeof schedule.time === 'string';
      })
      .map((entry) => entry.deviceId)
  );
}

/**
 * `column` still holds `value`. jsonb equality; a null read back stands for
 * either a SQL NULL or a JSON `null`, so it matches both.
 */
function sameJsonb(column: Column, value: unknown) {
  return value == null
    ? sql`(${column} IS NULL OR ${column} = 'null'::jsonb)`
    : sql`${column} = ${JSON.stringify(value)}::jsonb`;
}

/**
 * Mark configs evaluated so the dashboard can tell "checked, no breach" from
 * "never checked" (#13573). One UPDATE per config, after all checks, so the row
 * locks are held only until the pass commits, not for the whole pass.
 *
 * Each UPDATE matches only while the targets are still the ones the pass read:
 * a PATCH that changed them mid-pass cleared the stamp, and the new scope has
 * not been checked. The pass runs in one transaction, so each UPDATE runs in a
 * savepoint: a failed stamp is logged and skipped instead of aborting the
 * transaction and losing the breach events already written.
 */
async function stampEvaluated(configs: Array<typeof backupSlaConfigs.$inferSelect>): Promise<void> {
  const now = new Date();
  for (const config of configs) {
    try {
      await inSavepoint(() =>
        db
          .update(backupSlaConfigs)
          .set({ lastEvaluatedAt: now })
          .where(
            and(
              eq(backupSlaConfigs.id, config.id),
              sameJsonb(backupSlaConfigs.targetDevices, config.targetDevices),
              sameJsonb(backupSlaConfigs.targetGroups, config.targetGroups),
            ),
          ),
      );
    } catch (err) {
      console.error(
        `[SlaWorker] Failed to stamp last_evaluated_at for SLA ${config.id}:`,
        err instanceof Error ? err.message : err
      );
    }
  }
}

// Both checks in a compliance pass must use the same completion, even if a backup finishes mid-pass.
export async function latestSuccess(orgId: string, deviceId: string) {
  const [row] = await db
    .select({completedAt: backupJobs.completedAt})
    .from(backupJobs)
    .where(and(eq(backupJobs.orgId, orgId), eq(backupJobs.deviceId, deviceId),
      sql`not ${unpromotedPartSql()}`,
      inArray(backupJobs.status, RESTORABLE_BACKUP_JOB_STATUSES)))
    .orderBy(sql`${backupJobs.completedAt} desc nulls last`)
    .limit(1);
  return row;
}

export async function checkCompliance(): Promise<{ checked: number; breaches: number }> {
  const configs = await db
    .select()
    .from(backupSlaConfigs)
    .where(eq(backupSlaConfigs.isActive, true));

  let checked = 0;
  let breaches = 0;
  const scheduledCoverageByOrg = new Map<string, Set<string>>();
  const evaluatedConfigs: Array<typeof backupSlaConfigs.$inferSelect> = [];

  for (const config of configs) {
    const targetDeviceIds = await resolveTargetDeviceIds(config);
    if (targetDeviceIds.length === 0) continue;

    let scheduledCoverage = scheduledCoverageByOrg.get(config.orgId);
    if (!scheduledCoverage) {
      try {
        scheduledCoverage = await loadScheduledBackupCoverageByOrg(config.orgId);
      } catch (err) {
        console.error(
          `[SlaWorker] Failed to resolve scheduled backup coverage for org ${config.orgId}:`,
          err instanceof Error ? err.message : err
        );
        continue;
      }
      scheduledCoverageByOrg.set(config.orgId, scheduledCoverage);
    }

    let evaluatedDevices = 0;
    for (const deviceId of targetDeviceIds) {
      checked++;

      try {
        // RPO check: time since last successful backup
        const lastSuccess = await latestSuccess(config.orgId, deviceId);

        if (lastSuccess?.completedAt) {
          const minutesSinceBackup = (Date.now() - lastSuccess.completedAt.getTime()) / 60_000;
          if (minutesSinceBackup > config.rpoTargetMinutes) {
            await createBreachEvent(config, deviceId, 'rpo_breach', {
              rpoTargetMinutes: config.rpoTargetMinutes,
              actualMinutes: Math.round(minutesSinceBackup),
              lastBackupAt: lastSuccess.completedAt.toISOString(),
            });
            breaches++;
          }
        } else {
          // No successful backup at all = RPO breach
          await createBreachEvent(config, deviceId, 'rpo_breach', {
            rpoTargetMinutes: config.rpoTargetMinutes,
            actualMinutes: null,
            lastBackupAt: null,
          }, !lastSuccess);
          breaches++;
        }

        // RTO check: compare estimated_rto_minutes from recovery_readiness
        const [readiness] = await db
          .select({ estimatedRtoMinutes: recoveryReadiness.estimatedRtoMinutes })
          .from(recoveryReadiness)
          .where(
            and(
              eq(recoveryReadiness.orgId, config.orgId),
              eq(recoveryReadiness.deviceId, deviceId)
            )
          )
          .limit(1);

        if (readiness?.estimatedRtoMinutes != null) {
          if (readiness.estimatedRtoMinutes > config.rtoTargetMinutes) {
            await createBreachEvent(config, deviceId, 'rto_breach', {
              rtoTargetMinutes: config.rtoTargetMinutes,
              estimatedRtoMinutes: readiness.estimatedRtoMinutes,
            });
            breaches++;
          }
        }

        if (scheduledCoverage.has(deviceId)) {
          // Missed backup check: no successful scheduled backup completed in the last RPO window
          const windowStart = new Date(Date.now() - config.rpoTargetMinutes * 60_000);
          if (!lastSuccess?.completedAt || lastSuccess.completedAt < windowStart) {
            await createBreachEvent(config, deviceId, 'missed_backup', {
              rpoTargetMinutes: config.rpoTargetMinutes,
              windowStart: windowStart.toISOString(),
            });
            breaches++;
          }
        }
        evaluatedDevices++;
      } catch (err) {
        console.error(
          `[SlaWorker] Error checking device ${deviceId} for SLA ${config.id}:`,
          err instanceof Error ? err.message : err
        );
      }
    }

    if (evaluatedDevices > 0) evaluatedConfigs.push(config);
  }

  await stampEvaluated(evaluatedConfigs);

  if (breaches > 0) {
    console.log(`[SlaWorker] Compliance check: ${checked} devices, ${breaches} breaches`);
  }

  return { checked, breaches };
}

// ── createBreachEvent (deduplicates against open events) ─────────────────────

async function createBreachEvent(
  config: typeof backupSlaConfigs.$inferSelect,
  deviceId: string,
  eventType: string,
  details: Record<string, unknown>,
  neverRestorable = false,
): Promise<void> {
  // Check for existing unresolved event of same type
  const [existing] = await db
    .select({ id: backupSlaEvents.id })
    .from(backupSlaEvents)
    .where(
      and(
        eq(backupSlaEvents.slaConfigId, config.id),
        eq(backupSlaEvents.deviceId, deviceId),
        eq(backupSlaEvents.eventType, eventType),
        isNull(backupSlaEvents.resolvedAt)
      )
    )
    .limit(1);

  if (existing) return; // Already open

  // Only an RPO breach before the first restore point can wait. A restorable row with a
  // missing completedAt is still prior protection. Never defer RTO or missed jobs.
  let notificationHeld = false;
  if (neverRestorable && eventType === 'rpo_breach') {
    try {
      const seed = openSeedSql(sql`${config.orgId}::uuid`, sql`${deviceId}::uuid`, new Date());
      const [row] = await inSavepoint(() => db.execute<{ seed: BackupHealthRow['seed'] }>(sql`select ${seed} as seed`));
      notificationHeld = row?.seed?.stalled === false && row.seed.overdue === false;
    } catch (err) {
      // Without evidence for a hold, keep the normal breach and notification.
      console.error('[SlaWorker] Seed lookup failed for device', deviceId, err);
    }
  }

  await db.insert(backupSlaEvents).values({
    orgId: config.orgId,
    slaConfigId: config.id,
    deviceId,
    eventType,
    // raisePendingSlaAlerts turns the mark into an alert (#13895).
    details: config.alertOnBreach ? { ...details, alertPending: true } : details,
    notificationHeld,
    detectedAt: new Date(),
  });

  // Publish event if alerting is enabled
  if (config.alertOnBreach && !notificationHeld) {
    try {
      const eventBus = getEventBus();
      await eventBus.publish(
        'backup.sla_breach',
        config.orgId,
        {
          slaConfigId: config.id,
          slaConfigName: config.name,
          deviceId,
          eventType,
          details,
        },
        'backup-sla-worker',
        { priority: 'high' }
      );
    } catch (err) {
      console.error(
        `[SlaWorker] Failed to publish SLA breach event for device ${deviceId}:`,
        err instanceof Error ? err.message : err
      );
    }
  }
}

// Same targeting as openSeedSql, evaluated for the monitor's particular
// series. Device-wide health may instead have picked an older or stalled one.
export async function seedGraceDays(orgId: string, deviceId: string): Promise<number> {
  const [row] = await db.execute<{ days: number | null }>(sql`
    select min(c.seed_overdue_grace_days) as days
    from backup_sla_configs c
    where c.org_id = ${orgId}::uuid and c.is_active and (
      c.target_devices @> jsonb_build_array(${deviceId}::uuid) or exists (
        select 1 from device_group_memberships m
        join device_groups g on g.id = m.group_id and g.org_id = c.org_id
        where m.org_id = c.org_id and m.device_id = ${deviceId}::uuid
          and c.target_groups @> jsonb_build_array(g.id)
      )
    )
  `);
  return row?.days ?? 30;
}

// A concurrent compliance pass can still see the open series after the close
// swept held events. Reconcile that unmarked insert on the next monitor pass.
// Holds are device-wide. Leave restarts to the successor and successful backups
// to resolveEvents. Recheck in UPDATE RETURNING so only one retry can claim it.
// Only the event is locked, never a selection, snapshot or series.
function pendingClosedSeedRelease() {
  return sql`(e.details @> '{"seedReleasePending":true}'::jsonb or (
    e.notification_held
    and exists (
      select 1 from backup_seed_series s
      where s.org_id = e.org_id and s.device_id = e.device_id
        and s.closed_at is not null and s.close_reason in ('base_lost', 'layout_changed', 'policy_changed')
    )
    and not exists (
      select 1 from backup_seed_series s
      where s.org_id = e.org_id and s.device_id = e.device_id and s.closed_at is null
    )
    and not exists (
      select 1 from backup_jobs j
      where j.org_id = e.org_id and j.device_id = e.device_id and j.status in ${RESTORABLE_BACKUP_JOB_STATUSES}
    )
  ))`;
}

export async function deliverClosedSeedBreaches() {
  const pending = await runWithSystemDbAccess(async () => {
    // Probe in primary-key order even after rollout is disabled.
    const [closed] = await db.execute(sql`
      select id from backup_seed_series where closed_at is not null order by id limit 1
    `);
    if (!closed) return [];
    return db.execute<{id: string; orgId: string; deviceId: string}>(sql`
      select id, org_id as "orgId", device_id as "deviceId" from backup_sla_events e
      where resolved_at is null and device_id is not null and event_type = 'rpo_breach'
        and ${pendingClosedSeedRelease()}
    `);
  });
  for (const row of pending) {
    try {
      await runWithSystemDbAccess(() => dbModule.withDbTransaction(() =>
        releaseHeldSeedBreaches(row.orgId, row.deviceId, row.id)));
    } catch (error) {
      captureException(error, undefined, {eventId: row.id});
    }
  }
}

// The first stalled or overdue selection releases the device's held RPO
// events. UPDATE RETURNING serializes concurrent selections. Let a failed
// publish abort the monitor transaction so the next pass can retry by id.
export async function releaseHeldSeedBreaches(orgId: string, deviceId: string, closedEventId?: string): Promise<void> {
  const claimed = await db.execute<{
    id: string; slaConfigId: string; slaConfigName: string; eventType: string;
    details: unknown; alertOnBreach: boolean;
  }>(sql`
    update backup_sla_events e set notification_held = false,
      details = ${closedEventId ? sql`e.details - 'seedReleasePending'` : sql`e.details`}
    from backup_sla_configs c
    where c.id = e.sla_config_id and c.org_id = e.org_id
      and e.org_id = ${orgId}::uuid and e.device_id = ${deviceId}::uuid
      and ${closedEventId ? sql`e.id = ${closedEventId}::uuid and ${pendingClosedSeedRelease()}` : sql`e.notification_held`}
      and e.resolved_at is null and e.event_type = 'rpo_breach'
    returning e.id, e.sla_config_id as "slaConfigId", c.name as "slaConfigName",
      e.event_type as "eventType", e.details - 'alertPending' as details, c.alert_on_breach as "alertOnBreach"
  `);
  for (const row of claimed) {
    if (!row.alertOnBreach) continue;
    await getEventBus().publish('backup.sla_breach', orgId, {
      slaConfigId: row.slaConfigId, slaConfigName: row.slaConfigName, deviceId,
      eventType: row.eventType, details: row.details,
    }, 'backup-sla-worker', { priority: 'high', eventId: row.id });
  }
}

// ── resolve-events ───────────────────────────────────────────────────────────

/**
 * Ends the open breaches that no backup can end any more: the policy is switched
 * off, or the device is no longer one of its targets.
 */
export async function resolveUntargetedEvents(): Promise<number> {
  const configs = await db
    .select()
    .from(backupSlaConfigs)
    .where(sql`EXISTS (
      SELECT 1 FROM ${backupSlaEvents}
      WHERE ${backupSlaEvents.slaConfigId} = ${backupSlaConfigs.id}
        AND ${backupSlaEvents.deviceId} IS NOT NULL
        AND ${backupSlaEvents.resolvedAt} IS NULL
    )`);

  let resolved = 0;
  for (const config of configs) {
    try {
      resolved += await inSavepoint(async () => {
        const targets = config.isActive ? await resolveTargetDeviceIds(config) : [];
        const rows = await db
          .update(backupSlaEvents)
          .set({ resolvedAt: new Date() })
          .where(and(
            eq(backupSlaEvents.slaConfigId, config.id),
            isNotNull(backupSlaEvents.deviceId),
            isNull(backupSlaEvents.resolvedAt),
            targets.length > 0 ? notInArray(backupSlaEvents.deviceId, targets) : undefined,
          ))
          .returning({ id: backupSlaEvents.id });
        return rows.length;
      });
    } catch (err) {
      console.error(
        `[SlaWorker] Error resolving breaches of devices outside SLA ${config.id}:`,
        err instanceof Error ? err.message : err
      );
    }
  }
  return resolved;
}

export async function resolveEvents(): Promise<{ resolved: number }> {
  const openEvents = await db
    .select()
    .from(backupSlaEvents)
    .where(isNull(backupSlaEvents.resolvedAt))
    .limit(500);

  let resolved = 0;

  for (const event of openEvents) {
    if (!event.deviceId) continue;

    try {
      let shouldResolve = false;

      if (event.eventType === 'rpo_breach' || event.eventType === 'missed_backup') {
        // Resolve if a successful backup now exists within the RPO window
        const [config] = await db
          .select({ rpoTargetMinutes: backupSlaConfigs.rpoTargetMinutes })
          .from(backupSlaConfigs)
          .where(eq(backupSlaConfigs.id, event.slaConfigId))
          .limit(1);

        if (config) {
          const windowStart = new Date(Date.now() - config.rpoTargetMinutes * 60_000);
          const success = await latestSuccess(event.orgId, event.deviceId);
          shouldResolve = !!success?.completedAt && success.completedAt >= windowStart;
        }
      } else if (event.eventType === 'rto_breach') {
        // Resolve if estimated RTO is now within target
        const [config] = await db
          .select({ rtoTargetMinutes: backupSlaConfigs.rtoTargetMinutes })
          .from(backupSlaConfigs)
          .where(eq(backupSlaConfigs.id, event.slaConfigId))
          .limit(1);

        if (config) {
          const [readiness] = await db
            .select({ estimatedRtoMinutes: recoveryReadiness.estimatedRtoMinutes })
            .from(recoveryReadiness)
            .where(
              and(
                eq(recoveryReadiness.orgId, event.orgId),
                eq(recoveryReadiness.deviceId, event.deviceId)
              )
            )
            .limit(1);

          shouldResolve = readiness != null &&
            readiness.estimatedRtoMinutes != null &&
            readiness.estimatedRtoMinutes <= config.rtoTargetMinutes;
        }
      }

      if (shouldResolve) {
        await db
          .update(backupSlaEvents)
          .set({ resolvedAt: new Date() })
          .where(eq(backupSlaEvents.id, event.id));
        resolved++;
      }
    } catch (err) {
      console.error(
        `[SlaWorker] Error resolving event ${event.id}:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  if (resolved > 0) {
    console.log(`[SlaWorker] Resolved ${resolved} breach event(s)`);
  }

  return { resolved };
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

let slaWorkerInstance: Worker<SlaJobData> | null = null;

export async function initializeBackupSlaWorker(): Promise<void> {
  try {
    slaWorkerInstance = createSlaWorker();
    attachWorkerObservability(slaWorkerInstance, 'backupSlaWorker');

    slaWorkerInstance.on('error', (error) => {
      console.error('[SlaWorker] Worker error:', error);
    });

    slaWorkerInstance.on('failed', (job, error) => {
      console.error(`[SlaWorker] Job ${job?.id} failed:`, error);
    });

    const queue = getSlaQueue();

    // Schedule check-compliance (every 5 min)
    const complianceJob = await queue.add(
      'check-compliance',
      { type: 'check-compliance' as const },
      {
        repeat: { every: 5 * 60_000 },
        removeOnComplete: { count: 10 },
        removeOnFail: { count: 20 },
      }
    );

    // Schedule resolve-events (every 10 min)
    const resolveJob = await queue.add(
      'resolve-events',
      { type: 'resolve-events' as const },
      {
        repeat: { every: 10 * 60_000 },
        removeOnComplete: { count: 10 },
        removeOnFail: { count: 20 },
      }
    );

    // Clean up stale repeatable jobs
    const repeatable = await queue.getRepeatableJobs();
    for (const job of repeatable) {
      if (
        (job.name === 'check-compliance' && job.key !== complianceJob.repeatJobKey) ||
        (job.name === 'resolve-events' && job.key !== resolveJob.repeatJobKey)
      ) {
        await queue.removeRepeatableByKey(job.key);
      }
    }

    console.log('[SlaWorker] Backup SLA worker initialized');
  } catch (error) {
    console.error('[SlaWorker] Failed to initialize:', error);
    throw error;
  }
}

export async function shutdownBackupSlaWorker(): Promise<void> {
  if (slaWorkerInstance) {
    await slaWorkerInstance.close();
    slaWorkerInstance = null;
  }

  if (slaQueue) {
    await slaQueue.close();
    slaQueue = null;
  }

  console.log('[SlaWorker] Backup SLA worker shut down');
}
