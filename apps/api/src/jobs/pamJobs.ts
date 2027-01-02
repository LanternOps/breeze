/**
 * PAM lifecycle jobs (#1163). Two reapers cloned from the
 * approvalExpiryReaper pattern (BullMQ repeatable job + worker, CTE-bounded
 * UPDATE, withSystemDbAccessContext, audit + event per transition):
 *
 *   - elevation-expiry-enforcer (every 60s): active elevations
 *     (approved / auto_approved / actuating) whose expires_at has passed →
 *     status='expired'. This is the core time-bound safety guarantee.
 *
 *   - stale-request-expirer (every 5 min): pending requests older than the
 *     TTL → status='expired' (keeps the approval queue signal-only).
 *
 * Agent-side revoke commands for expired tech_jit_admin grants are #1150
 * scope (group-flip undo handler) — until that lands, expiry is a
 * server-side state change, audited and event-emitted.
 */
import { Job, Queue, Worker } from 'bullmq';
import { and, eq, inArray, sql } from 'drizzle-orm';

import * as dbModule from '../db';
import { db } from '../db';
import { aiToolExecutions, elevationAudit, elevationRequests } from '../db/schema';
import { getBullMQConnection } from '../services/redis';
import { captureException } from '../services/sentry';
import { publishEvent } from '../services/eventBus';
import { writeAuditEvent, requestLikeFromSnapshot } from '../services/auditEvents';
import { PamActuationNotFoundError, requestPamCleanup } from '../services/pamActuationLifecycle';
import { PAM_ENDED_WITH_ANOTHER_REASON } from '../services/pamOutcomeCodes';
import {
  PAM_CLEANUP_ENDS_THE_OTHER,
  PAM_CLEANUP_JOINS,
  WITH_PAM_CLEANUPS_STILL_TRIED,
} from '../services/pamCleanupRules';
import { enqueuePamRequestNotify } from '../services/pamRequestNotify';
import { sweepOpenPamActuations } from './pamActuationSweep';
import { pamPendingTtlMinutes } from './pamPendingTtl';
import { attachWorkerObservability } from './workerObservability';

const ENFORCER_QUEUE = 'pam-elevation-expiry-enforcer';
const ENFORCER_INTERVAL_MS = 60 * 1000; // every 60s
const STALE_QUEUE = 'pam-stale-request-expirer';
const STALE_INTERVAL_MS = 5 * 60 * 1000; // every 5 min
const MAX_PER_RUN = 500;


type PamJobData = { type: 'enforce-elevation-expiry' | 'expire-stale-requests'; queuedAt: string };

const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  if (typeof withSystem !== 'function') {
    throw new Error(
      '[PamJobs] withSystemDbAccessContext not available — reapers cannot run without system DB access',
    );
  }
  return withSystem(fn);
};

interface TransitionedRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  device_id: string;
  flow_type: string;
  prior_status: string;
  /** Set on the stale expirer's rows: the linked AI tool execution, if any. */
  execution_id?: string | null;
}

function extractRows(result: unknown): TransitionedRow[] {
  const maybe = result as { rows?: TransitionedRow[] };
  const rows = maybe.rows ?? (result as TransitionedRow[]);
  return Array.isArray(rows) ? rows : [];
}

/** Shared post-commit side effects: event + general audit log. */
async function emitExpiryEffects(rows: TransitionedRow[], cause: 'window' | 'stale'): Promise<void> {
  if (rows.length === 0) return;

  const requestLike = requestLikeFromSnapshot({});
  for (const row of rows) {
    try {
      writeAuditEvent(requestLike, {
        orgId: row.org_id,
        action: 'pam.elevation_request.expired',
        resourceType: 'elevation_request',
        resourceId: row.id,
        actorType: 'system',
        actorId: null,
        result: 'success',
        details: { cause, prior_status: row.prior_status, flow_type: row.flow_type },
      });
    } catch (err) {
      console.error('[PamJobs] audit event write failed:', err);
    }
    try {
      await publishEvent(
        'elevation.expired',
        row.org_id,
        {
          elevationRequestId: row.id,
          deviceId: row.device_id,
          flowType: row.flow_type,
          status: 'expired',
          cause,
        },
        'pam-jobs',
      );
    } catch (err) {
      console.error('[PamJobs] event publish failed:', err);
    }
  }
}

type ExpiredRow = TransitionedRow & { cleanup: 'queued' | 'no_actuation' };

/**
 * Flip active elevations whose window has passed to `expired`.
 * Returns the number of rows transitioned. Exported for tests.
 *
 * Per-row isolation: the due set is locked in one transaction, but each
 * row's status flip + device cleanup runs in its OWN savepoint, so a row
 * whose cleanup throws does not roll back the rest of the batch.
 *
 *   - No pam_actuations row (`PamActuationNotFoundError`): nothing was ever
 *     dispatched to the device, so the row still expires; the audit entry
 *     records `cleanup: 'no_actuation'`.
 *   - Any other cleanup failure: that row's savepoint rolls back (it stays
 *     active and is retried next run), it is reported to Sentry, and the rest
 *     of the batch proceeds. It must NOT expire without its cleanup queued,
 *     or the privilege would outlive its window on the device.
 */
export async function enforceElevationExpiry(): Promise<number> {
  const rows = await db.transaction(async (tx) => {
    const due = extractRows(await tx.execute<TransitionedRow>(sql`
      SELECT id
      FROM ${elevationRequests}
      WHERE ${elevationRequests.status} IN ('approved', 'auto_approved', 'actuating')
        AND ${elevationRequests.expiresAt} IS NOT NULL
        AND ${elevationRequests.expiresAt} < now()
      ORDER BY ${elevationRequests.expiresAt} ASC
      LIMIT ${MAX_PER_RUN}
      FOR UPDATE SKIP LOCKED
    `));

    const expired: ExpiredRow[] = [];
    for (const { id } of due) {
      try {
        const row = await tx.transaction(async (sp) => {
          const [transitioned] = extractRows(await sp.execute<TransitionedRow>(sql`
            UPDATE ${elevationRequests} AS e
            SET status = 'expired',
                expired_at = now(),
                updated_at = now()
            WHERE e.id = ${id}
              AND e.status IN ('approved', 'auto_approved', 'actuating')
            RETURNING
              e.id,
              e.org_id,
              e.device_id,
              e.flow_type,
              'active'::text AS prior_status;
          `));
          if (!transitioned) return null;
          try {
            await requestPamCleanup(sp, { elevationRequestId: transitioned.id, cause: 'expired' });
            return { ...transitioned, cleanup: 'queued' as const };
          } catch (err) {
            if (!(err instanceof PamActuationNotFoundError)) throw err;
            console.warn(
              `[PamJobs] elevation ${transitioned.id} expired with no PAM actuation — nothing to clean up on the device`,
            );
            return { ...transitioned, cleanup: 'no_actuation' as const };
          }
        });
        if (row) expired.push(row);
      } catch (err) {
        console.error(`[PamJobs] expiry of elevation ${id} failed; left active for retry:`, err);
        captureException(err);
      }
    }

    if (expired.length > 0) {
      await tx.insert(elevationAudit).values(expired.map((row) => ({
        orgId: row.org_id,
        elevationRequestId: row.id,
        eventType: 'expired' as const,
        actor: 'system' as const,
        details: {
          cause: 'window',
          prior_status: row.prior_status,
          ...(row.cleanup === 'no_actuation' ? { cleanup: 'no_actuation' } : {}),
        },
        occurredAt: new Date(),
      })));
    }
    return expired;
  });
  await emitExpiryEffects(rows, 'window');

  if (rows.length === MAX_PER_RUN) {
    console.warn(`[PamJobs] expiry enforcer hit ${MAX_PER_RUN}-item cap — backlog may be growing`);
  }
  return rows.length;
}

/**
 * Ends elevations that keep the end of another one on the same device from
 * being confirmed (services/pamCleanupRules.ts): all of a device share one
 * account. Only those the device had when it said so, and only after the wait
 * for them is over. They are ended properly instead of losing the account
 * under a program that keeps running, and their request says why
 * (`PAM_ENDED_WITH_ANOTHER_REASON`). Returns how many. Exported for tests.
 */
export async function endElevationsBlockingCleanup(): Promise<number> {
  const blocking = extractRows(await runWithSystemDbAccess(() => db.execute<TransitionedRow>(sql`
    ${WITH_PAM_CLEANUPS_STILL_TRIED}
    SELECT DISTINCT ro.id
    FROM a ${PAM_CLEANUP_JOINS}
    JOIN pam_actuations o ON o.device_id = a.device_id
    LEFT JOIN device_commands oc ON oc.id = o.current_command_id
    JOIN elevation_requests ro ON ro.id = o.elevation_request_id AND ro.status IN ('approved', 'auto_approved', 'actuating')
    WHERE ${PAM_CLEANUP_ENDS_THE_OTHER}
    LIMIT ${MAX_PER_RUN}
  `)));
  const ended: TransitionedRow[] = [];
  for (const { id } of blocking) {
    try {
      const row = await runWithSystemDbAccess(() => db.transaction(async (tx) => {
        const [transitioned] = extractRows(await tx.execute<TransitionedRow>(sql`
          UPDATE elevation_requests AS e
          SET status = 'revoked', revoked_at = now(), revoked_reason = ${PAM_ENDED_WITH_ANOTHER_REASON}, updated_at = now()
          WHERE e.id = ${id} AND e.status IN ('approved', 'auto_approved', 'actuating')
          RETURNING e.id, e.org_id, e.device_id, e.flow_type, 'active'::text AS prior_status
        `));
        if (!transitioned) return null;
        await requestPamCleanup(tx, { elevationRequestId: id, cause: 'revoked' });
        await tx.insert(elevationAudit).values({
          orgId: transitioned.org_id,
          elevationRequestId: id,
          eventType: 'revoked',
          actor: 'system',
          details: { cause: 'shared_account_cleanup', prior_status: transitioned.prior_status },
          occurredAt: new Date(),
        });
        return transitioned;
      }));
      if (row) ended.push(row);
    } catch (err) {
      console.error(`[PamJobs] could not end elevation ${id}, which keeps another one open; retried next run:`, err);
      captureException(err);
    }
  }
  for (const row of ended) {
    try {
      writeAuditEvent(requestLikeFromSnapshot({}), {
        orgId: row.org_id,
        action: 'pam.elevation_request.revoke',
        resourceType: 'elevation_request',
        resourceId: row.id,
        actorType: 'system',
        actorId: null,
        result: 'success',
        details: { reason: PAM_ENDED_WITH_ANOTHER_REASON },
      });
    } catch (err) {
      console.error('[PamJobs] audit event write failed:', err);
    }
    try {
      await publishEvent('elevation.revoked', row.org_id, {
        elevationRequestId: row.id, deviceId: row.device_id, flowType: row.flow_type, status: 'revoked', revokedByUserId: null,
      }, 'pam-jobs');
    } catch (err) {
      console.error('[PamJobs] event publish failed:', err);
    }
  }
  return ended.length;
}

/**
 * Expire pending requests older than the TTL. Returns rows transitioned.
 * Exported for tests.
 */
export async function expireStaleRequests(): Promise<number> {
  // Pending requests older than this are expired (PAM_PENDING_REQUEST_TTL_MINUTES).
  // The ingest 201's pendingExpiresAt is computed from the same function.
  const ttlMinutes = pamPendingTtlMinutes();
  const rows = await db.transaction(async (tx) => {
    const transitioned = await tx.execute<TransitionedRow>(sql`
    WITH due AS (
      SELECT id
      FROM ${elevationRequests}
      WHERE ${elevationRequests.status} = 'pending'
        AND ${elevationRequests.requestedAt} < now() - (${ttlMinutes} * interval '1 minute')
      ORDER BY ${elevationRequests.requestedAt} ASC
      LIMIT ${MAX_PER_RUN}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE ${elevationRequests} AS e
    SET status = 'expired',
        expired_at = now(),
        updated_at = now()
    FROM due
    WHERE e.id = due.id
      AND e.status = 'pending'
    RETURNING
      e.id,
      e.org_id,
      e.device_id,
      e.flow_type,
      e.execution_id,
      'pending'::text AS prior_status;
    `);
    const expired = extractRows(transitioned);
    // #12084 review: a Breeze Helper AI tool action's execution row is closed
    // by its approval wait, but when every close-out write failed it stays
    // pending, and nothing else reaps it. Expire it with its request, in this
    // transaction (request first, then execution: the PAM decide's order), so
    // the row does not stay pending forever. Guarded on 'pending': a closed
    // or decided row is left as it is. In a savepoint, caught outside it (the
    // enqueuePamRequestNotify pattern): a failure here leaves those rows as
    // they were and must not undo, or keep re-blocking, the expiry of every
    // request in this batch.
    const executionIds = expired
      .filter((row) => row.flow_type === 'ai_tool_action' && typeof row.execution_id === 'string')
      .map((row) => row.execution_id as string);
    if (executionIds.length > 0) {
      try {
        await tx.transaction(async (sp) => {
          await sp
            .update(aiToolExecutions)
            // AI_APPROVAL_REQUEST_EXPIRED_MESSAGE (services/aiAgent.ts): read as
            // "expired" by the chat card and a late click's 409.
            .set({ status: 'rejected', errorMessage: 'Approval request expired', completedAt: new Date() })
            .where(and(inArray(aiToolExecutions.id, executionIds), eq(aiToolExecutions.status, 'pending')));
        });
      } catch (err) {
        console.error('[PamJobs] Failed to expire linked AI tool executions:', executionIds, err);
        captureException(err instanceof Error ? err : new Error(String(err)));
      }
    }
    if (expired.length > 0) {
      await tx.insert(elevationAudit).values(expired.map((row) => ({
        orgId: row.org_id,
        elevationRequestId: row.id,
        eventType: 'expired' as const,
        actor: 'system' as const,
        details: { cause: 'stale', prior_status: row.prior_status },
        occurredAt: new Date(),
      })));
      // #8928: tell each end user still waiting on IT that the request
      // expired. Only uac_intercept rows have a user on the device; each
      // enqueue is savepointed and best-effort, so it never undoes the expiry.
      for (const row of expired) {
        if (row.flow_type !== 'uac_intercept') continue;
        await enqueuePamRequestNotify(tx, { id: row.id, deviceId: row.device_id }, 'expired');
      }
    }
    return expired;
  });
  await emitExpiryEffects(rows, 'stale');

  if (rows.length === MAX_PER_RUN) {
    console.warn(`[PamJobs] stale expirer hit ${MAX_PER_RUN}-item cap — backlog may be growing`);
  }
  return rows.length;
}

// ============================================================
// BullMQ wiring (mirrors approvalExpiryReaper)
// ============================================================

let enforcerQueue: Queue<PamJobData> | null = null;
let enforcerWorker: Worker<PamJobData> | null = null;
let staleQueue: Queue<PamJobData> | null = null;
let staleWorker: Worker<PamJobData> | null = null;

async function scheduleRepeatable(
  queue: Queue<PamJobData>,
  type: PamJobData['type'],
  everyMs: number,
): Promise<void> {
  await queue.add(
    type,
    { type, queuedAt: new Date().toISOString() },
    {
      jobId: `${type}-repeat`,
      repeat: { every: everyMs },
      removeOnComplete: { count: 20 },
      removeOnFail: { count: 200 },
    },
  );
}

function wireWorkerLogging(worker: Worker<PamJobData>, label: string): void {
  worker.on('error', (error) => {
    console.error(`[PamJobs] ${label} worker error:`, error);
    captureException(error);
  });
  worker.on('failed', (_job, error) => {
    console.error(`[PamJobs] ${label} job failed:`, error);
    captureException(error);
  });
}

/**
 * The 60-second tick: end what is over, end what keeps another elevation
 * open, then keep every open cleanup going (jobs/pamActuationSweep.ts). No
 * part may keep another from running: the first error is thrown at the end.
 */
export async function runElevationEndTick(): Promise<{ expired: number; queued: number; closed: number }> {
  const enforced = await settle(() => runWithSystemDbAccess(enforceElevationExpiry));
  const unblocked = await settle(endElevationsBlockingCleanup);
  const swept = await settle(sweepOpenPamActuations);
  const [first, ...others] = [enforced.error, unblocked.error, swept.error].filter((error) => error !== undefined);
  for (const error of others) {
    console.error('[PamJobs] another part of the elevation tick failed too:', error);
    captureException(error);
  }
  if (first) throw first;
  if (unblocked.value) console.warn(`[PamJobs] Ended ${unblocked.value} elevation(s) that kept another one open`);
  const expired = enforced.value ?? 0;
  const { queued, closed } = swept.value ?? { queued: 0, closed: 0 };
  if (expired > 0) console.log(`[PamJobs] Expired ${expired} elevation window(s)`);
  if (queued > 0) console.log(`[PamJobs] Queued ${queued} open elevation change(s) again`);
  return { expired, queued, closed };
}

async function settle<T>(fn: () => Promise<T>): Promise<{ value?: T; error?: Error }> {
  try {
    return { value: await fn() };
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }
}

export async function initializePamJobs(): Promise<void> {
  if (enforcerWorker || staleWorker) return;

  enforcerWorker = new Worker<PamJobData>(
    ENFORCER_QUEUE,
    async (_job: Job<PamJobData>) => {
      return runElevationEndTick();
    },
    { connection: getBullMQConnection(), concurrency: 1 },
  );
  attachWorkerObservability(enforcerWorker, 'pamExpiryEnforcerWorker');
  wireWorkerLogging(enforcerWorker, 'expiry-enforcer');

  staleWorker = new Worker<PamJobData>(
    STALE_QUEUE,
    async (_job: Job<PamJobData>) => {
      const expired = await runWithSystemDbAccess(expireStaleRequests);
      if (expired > 0) {
        console.log(`[PamJobs] Expired ${expired} stale pending request(s)`);
      }
      return { expired };
    },
    { connection: getBullMQConnection(), concurrency: 1 },
  );
  attachWorkerObservability(staleWorker, 'pamStaleRequestWorker');
  wireWorkerLogging(staleWorker, 'stale-expirer');

  try {
    enforcerQueue = new Queue<PamJobData>(ENFORCER_QUEUE, { connection: getBullMQConnection() });
    staleQueue = new Queue<PamJobData>(STALE_QUEUE, { connection: getBullMQConnection() });
    await scheduleRepeatable(enforcerQueue, 'enforce-elevation-expiry', ENFORCER_INTERVAL_MS);
    await scheduleRepeatable(staleQueue, 'expire-stale-requests', STALE_INTERVAL_MS);
  } catch (err) {
    await shutdownPamJobs();
    throw err;
  }

  console.log('[PamJobs] Initialized (expiry enforcer 60s, stale expirer 5m)');
}

export async function shutdownPamJobs(): Promise<void> {
  const closers = [enforcerWorker, staleWorker, enforcerQueue, staleQueue];
  enforcerWorker = null;
  staleWorker = null;
  enforcerQueue = null;
  staleQueue = null;
  for (const closable of closers) {
    if (closable) {
      try {
        await closable.close();
      } catch (err) {
        console.error('[PamJobs] close failed:', err);
      }
    }
  }
}
