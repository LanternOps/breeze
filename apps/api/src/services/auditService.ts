import { randomUUID } from 'node:crypto';
import { Counter, Gauge } from 'prom-client';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import type { AuditResult, RemediationTrigger } from '@breeze/shared';
import { auditLogs } from '../db/schema';
import { captureException } from './sentry';
import { markRequestAuditWritten, runWithAuditRequestTracking } from './auditRequestTracking';
import { isPgForeignKeyViolationCode, isPgUniqueViolation, pgErrorCode } from '../utils/pgErrors';
import { boundAuditLogFields } from './auditFieldBounds';
import { rememberForCorrection, type FirstAttempt, type StoredAuditEntry } from './auditCorrections';
import { metricsRegistry } from './metricsRegistry';

export { AUDIT_FIELD_MAX_LENGTH, AUDIT_TRUNCATION_MARKER, boundAuditLogFields } from './auditFieldBounds';

export { runWithAuditRequestTracking, markRequestAuditWritten };

export type InitiatedByType = 'manual' | 'ai' | 'automation' | 'policy' | 'schedule' | 'agent' | 'integration';

export interface CreateAuditLogParams {
  trigger?: RemediationTrigger;
  orgId?: string | null;
  /**
   * Partner attribution for a partner-scoped (org_id NULL) row (#7696). Dropped
   * when `orgId` is set — org rows stay on the org axis (DB CHECK
   * audit_logs_partner_only_without_org_chk).
   */
  partnerId?: string | null;
  actorType?: 'user' | 'api_key' | 'agent' | 'system' | 'ai_agent';
  actorId: string;
  actorEmail?: string;
  action: string;
  resourceType: string;
  resourceId?: string;
  resourceName?: string;
  details?: Record<string, unknown>;
  ipAddress?: string;
  userAgent?: string;
  result: AuditResult;
  errorMessage?: string;
  initiatedBy?: InitiatedByType;
}

/**
 * Bounded in-memory retry queue for audit writes that hit a transient DB
 * failure. This is intentionally simple — production-grade durability would
 * use Redis or a persistent queue, but in-process retry + Sentry-capture on
 * exhaustion is enough to prevent the silent-drop class of bugs the original
 * fire-and-forget design allowed (an action happens but the audit row never
 * lands and nobody notices).
 *
 * Each retry attempts an exponential backoff: 5s, 10s, 20s, ... A periodic
 * timer in `apps/api/src/index.ts` drains the queue every 30s, and SIGTERM
 * does a best-effort final drain bounded by a hard timeout.
 */
interface RetryQueueItem {
  entry: StoredAuditEntry;
  attempts: number;
  nextAt: number;
  /** Approximate serialized size, charged against AUDIT_RETRY_QUEUE_MAX_BYTES. */
  bytes: number;
}

const RETRY_QUEUE: RetryQueueItem[] = [];
const MAX_QUEUE = 10_000;
/** The retry queue is bounded by bytes as well as by entries. */
export const AUDIT_RETRY_QUEUE_MAX_BYTES = 16 * 1024 * 1024;
const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 5_000;

const queueStats = {
  bytes: 0,
  /** Writes dropped at once because the failure cannot change on retry. */
  droppedPermanent: 0,
  /** Writes dropped because the queue was full (entries or bytes). */
  droppedFull: 0,
  /** Writes dropped after MAX_ATTEMPTS transient failures. */
  droppedExhausted: 0,
};

/**
 * A failure that a retry cannot change, because the retry inserts the same
 * values in the same system-scope transaction:
 * - class 22 (data exception): a property of the row's values;
 * - class 23 (integrity constraint) except 23503: a not-null, check, unique or
 *   exclusion violation fails again on the same row;
 * - class 42 (syntax or access rule, including a row-level security refusal):
 *   the statement and the scope it runs under do not change between attempts.
 * A foreign-key failure (23503, and 23001, which Postgres 18 reports for a
 * RESTRICT refusal) is retried: the referenced organization or partner row
 * can be committed by another connection after this insert ran. Connection
 * loss, timeouts and lock contention stay retryable too.
 */
function isPermanentAuditWriteError(err: unknown): boolean {
  const code = pgErrorCode(err);
  if (typeof code !== 'string' || isPgForeignKeyViolationCode(code)) return false;
  return /^(22|23|42)[0-9A-Z]{3}$/.test(code);
}

/**
 * The writer makes the id (#14783), so an attempt that landed but whose answer
 * was lost shows up as a violation of the primary key on the next one.
 */
function isAlreadyStored(err: unknown): boolean {
  return isPgUniqueViolation(err, 'audit_logs_pkey');
}

/**
 * What a dropped row's log line carries: enough to attribute it (tenant,
 * actor, action, resource) and say why, never the row's free-text fields
 * (names, email, details, messages, user agent) or the error text, which can
 * quote the row.
 */
function droppedEntryLogFields(
  entry: CreateAuditLogParams,
  err: unknown,
  reason: 'permanent' | 'queue_full' | 'exhausted',
): Record<string, string | null> {
  const code = pgErrorCode(err) ?? null;
  const errorClass = code && /^[0-9A-Z]{5}$/.test(code)
    ? code.slice(0, 2)
    : (err instanceof Error ? err.name : typeof err);
  return {
    reason,
    orgId: entry.orgId ?? null,
    actorId: entry.actorId,
    action: entry.action,
    resourceType: entry.resourceType,
    resourceId: entry.resourceId ?? null,
    errorClass,
    code,
  };
}

function estimateEntryBytes(entry: CreateAuditLogParams): number {
  try {
    return Buffer.byteLength(JSON.stringify(entry), 'utf8');
  } catch {
    // Unserializable details: charge the whole budget so it is never queued.
    return AUDIT_RETRY_QUEUE_MAX_BYTES + 1;
  }
}

function removeQueueItem(index: number): void {
  const [item] = RETRY_QUEUE.splice(index, 1);
  if (item) queueStats.bytes -= item.bytes;
}

/**
 * Persist a single audit log row. Runs OUTSIDE the caller's request
 * transaction (see comment block below) and throws on failure so callers can
 * decide how to react (synchronous `createAuditLog` propagates, async
 * `createAuditLogAsync` queues for retry).
 */
async function persistAuditLog(params: StoredAuditEntry): Promise<void> {
  // Audit writes must run on a connection OUTSIDE the caller's request
  // transaction. Two reasons:
  //   1. System-scope semantics. Audits are written from both pre-auth paths
  //      (no tx yet) and authenticated handlers where the caller's scope
  //      can't insert rows with NULL or cross-org org_id under RLS. The
  //      previous `withSystemDbAccessContext` call was a no-op when already
  //      inside a tx (see `withDbAccessContext`'s short-circuit), leaving
  //      the insert running under the caller's scope and failing the
  //      `audit_logs` insert policy for partner-scope callers with a
  //      NULL-org audit row.
  //   2. Tx isolation. A failed audit insert inside the request tx aborts
  //      the whole transaction in Postgres, silently rolling back the
  //      caller's real work (e.g. password change) even though the route
  //      returned 200 — because `createAuditLogAsync` swallows the error.
  //
  // `runOutsideDbContext` exits the AsyncLocalStorage so the nested
  // `withSystemDbAccessContext` actually opens a fresh system-scope
  // transaction on its own pooled connection.
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(() => insertAuditLogRow(db, params))
  );
}

async function insertAuditLogRow(writer: Pick<typeof db, 'insert'>, params: CreateAuditLogParams): Promise<void> {
  const { actorType = 'user', trigger, partnerId, ...rest } = boundAuditLogFields(params);
  // Audit writes commit independently and async retries can exhaust after
  // three attempts. The feed is a convenience view; reports read typed
  // execution columns. Never rewrite historical checksum-chain rows.
  const details = trigger ? {
    ...rest.details,
    triggerKind: trigger.kind,
    triggerRefId: trigger.refId ?? null,
    triggerKey: trigger.key ?? null,
  } : rest.details;
  await writer.insert(auditLogs).values({
    actorType,
    ...rest,
    partnerId: rest.orgId ? null : (partnerId ?? null),
    ...(trigger ? { details } : {}),
  });
}

/**
 * The exception to the rule above: a row written in the caller's own
 * SYSTEM-scope transaction, so that the action and its record commit together
 * or not at all. For an action that deletes everything else that could tell of
 * it. Throws on failure, which must fail the action. Write it last: the audit
 * chain of the organization is locked from this insert to the commit.
 */
export async function insertAuditLogInTransaction(
  tx: Pick<typeof db, 'insert'>,
  params: CreateAuditLogParams,
): Promise<void> {
  await insertAuditLogRow(tx, params);
  markRequestAuditWritten();
}

/**
 * Synchronous-await variant: rejects on DB failure. Used by paths that need
 * to know the audit row landed (e.g. critical security events the caller
 * wants to surface).
 */
export async function createAuditLog(params: CreateAuditLogParams): Promise<void> {
  const entry = { ...params, id: randomUUID() };
  const recordedAt = new Date();
  await persistAuditLog(entry);
  markRequestAuditWritten();
  remember(entry, Promise.resolve('stored'), recordedAt);
}

/** The entry is written either way, so a failure to remember it must not reach the caller. */
function remember(entry: StoredAuditEntry, first: Promise<FirstAttempt>, recordedAt?: Date): void {
  try {
    rememberForCorrection(entry, first, storeOrQueue, recordedAt);
  } catch {
    // Ids only: an error text can quote the entry.
    console.error('[audit] an entry could not be remembered; it gets no correcting entry if its request fails:', { id: entry.id });
  }
}

/** One attempt, then the retry queue. Never rejects; says what became of the entry. */
export async function storeOrQueue(entry: StoredAuditEntry, queueShare: 'full' | 'half' = 'full'): Promise<FirstAttempt> {
  try {
    await persistAuditLog(entry);
    return 'stored';
  } catch (err) {
    return isAlreadyStored(err) ? 'stored' : enqueueForRetry(entry, err, queueShare);
  }
}

/**
 * Fire-and-forget variant. Caller does not need to `await` (existing
 * call sites don't). On failure, the entry is pushed to a bounded in-memory
 * retry queue and a background drain re-attempts with exponential backoff.
 * After MAX_ATTEMPTS exhausted, the failure is reported to Sentry and
 * dropped.
 *
 * Returning Promise<void> lets tests `await` to deterministically observe
 * the first-attempt outcome — but the return is intentionally never a
 * rejection: this function never throws back to its caller.
 */
export async function createAuditLogAsync(params: CreateAuditLogParams): Promise<void> {
  // Claim the request synchronously: fire-and-forget writes may still be
  // pending when the route returns. Failed writes are owned by the retry queue.
  markRequestAuditWritten();
  const entry = { ...params, id: randomUUID() };
  const first = storeOrQueue(entry);
  // If the open transaction does not save its changes, a second entry says so (#14783).
  remember(entry, first);
  await first;
}

function enqueueForRetry(entry: StoredAuditEntry, err: unknown, queueShare: 'full' | 'half'): 'queued' | 'dropped' {
  if (isPermanentAuditWriteError(err)) {
    // The same row would fail the same way on every attempt: drop it now
    // instead of holding it for three attempts.
    queueStats.droppedPermanent++;
    captureException(err);
    if (process.env.NODE_ENV !== 'test') {
      console.error(
        '[audit] write failed with a non-retryable error, dropping entry:',
        droppedEntryLogFields(entry, err, 'permanent'),
      );
    }
    return 'dropped';
  }

  // Queue the bounded form, which is also what every retry will insert.
  const queued = boundAuditLogFields(entry);
  const bytes = estimateEntryBytes(queued);
  const share = queueShare === 'half' ? 0.5 : 1;
  if (RETRY_QUEUE.length >= MAX_QUEUE * share || queueStats.bytes + bytes > AUDIT_RETRY_QUEUE_MAX_BYTES * share) {
    // Queue full (entries or bytes) — drop now and Sentry-capture so the
    // failure is visible. We don't await retries inline because that would
    // let a backpressured DB stall every caller.
    queueStats.droppedFull++;
    captureException(err);
    if (process.env.NODE_ENV !== 'test') {
      console.error(
        '[audit] retry queue full, dropping entry:',
        droppedEntryLogFields(entry, err, 'queue_full'),
      );
    }
    return 'dropped';
  }

  queueStats.bytes += bytes;
  RETRY_QUEUE.push({
    entry: queued,
    attempts: 1,
    nextAt: Date.now() + BASE_BACKOFF_MS,
    bytes,
  });
  if (process.env.NODE_ENV !== 'test') {
    console.error('[audit] write failed, queued for retry:', err);
  }
  return 'queued';
}

/**
 * Drains the retry queue. Items whose `nextAt` is in the future are skipped
 * (backoff still in effect). Items that exhaust MAX_ATTEMPTS are removed
 * from the queue and reported to Sentry — at that point the audit row is
 * permanently lost and we want operator visibility.
 *
 * The `nowMs` opt is for tests so they can force-drain without juggling
 * fake timers.
 */
export async function drainAuditRetryQueue(
  opts: { nowMs?: number } = {}
): Promise<{ attempted: number; successful: number; dropped: number }> {
  const now = opts.nowMs ?? Date.now();
  const stats = { attempted: 0, successful: 0, dropped: 0 };

  // Walk backwards so splice() in-place doesn't break the index.
  for (let i = RETRY_QUEUE.length - 1; i >= 0; i--) {
    const item = RETRY_QUEUE[i];
    if (!item || item.nextAt > now) continue;

    stats.attempted++;
    try {
      await persistAuditLog(item.entry);
      removeQueueItem(i);
      stats.successful++;
    } catch (err) {
      if (isAlreadyStored(err)) {
        removeQueueItem(i);
        stats.successful++;
        continue;
      }
      item.attempts++;
      if (isPermanentAuditWriteError(err)) {
        removeQueueItem(i);
        stats.dropped++;
        queueStats.droppedPermanent++;
        captureException(err);
        if (process.env.NODE_ENV !== 'test') {
          console.error(
            '[audit] retry failed with a non-retryable error, dropping entry:',
            droppedEntryLogFields(item.entry, err, 'permanent'),
          );
        }
      } else if (item.attempts >= MAX_ATTEMPTS) {
        removeQueueItem(i);
        stats.dropped++;
        queueStats.droppedExhausted++;
        captureException(err);
        if (process.env.NODE_ENV !== 'test') {
          console.error(
            '[audit] retry exhausted, dropping entry:',
            droppedEntryLogFields(item.entry, err, 'exhausted'),
          );
        }
      } else {
        item.nextAt = now + BASE_BACKOFF_MS * 2 ** item.attempts;
      }
    }
  }

  return stats;
}

/** Test-only: clear the retry queue between tests. */
export function _resetRetryQueueForTest(): void {
  RETRY_QUEUE.length = 0;
  queueStats.bytes = 0;
  queueStats.droppedPermanent = 0;
  queueStats.droppedFull = 0;
  queueStats.droppedExhausted = 0;
}

/** Health-check / metrics view of the retry queue and of what it dropped. */
export function getAuditRetryQueueStats(): {
  depth: number;
  bytes: number;
  droppedPermanent: number;
  droppedFull: number;
  droppedExhausted: number;
} {
  return { depth: RETRY_QUEUE.length, ...queueStats };
}

/** Test-only / health-check: current queue depth. */
export function getAuditRetryQueueDepth(): number {
  return RETRY_QUEUE.length;
}

// Published on the shared registry the /metrics scrapes render, in every role
// that writes audit rows. Read at scrape time; nothing here runs on a write.
if (!metricsRegistry.getSingleMetric('breeze_audit_writes_dropped_total')) {
  new Counter({
    name: 'breeze_audit_writes_dropped_total',
    help: 'Audit rows this process could not write and dropped, by reason (permanent, queue_full, exhausted); monotonic',
    labelNames: ['reason'] as const,
    registers: [metricsRegistry],
    collect() {
      this.reset();
      this.inc({ reason: 'permanent' }, queueStats.droppedPermanent);
      this.inc({ reason: 'queue_full' }, queueStats.droppedFull);
      this.inc({ reason: 'exhausted' }, queueStats.droppedExhausted);
    },
  });
  new Gauge({
    name: 'breeze_audit_retry_queue_depth',
    help: 'Audit rows waiting in this process\'s retry queue',
    registers: [metricsRegistry],
    collect() {
      this.set(RETRY_QUEUE.length);
    },
  });
  new Gauge({
    name: 'breeze_audit_retry_queue_bytes',
    help: 'Approximate serialized bytes held by this process\'s audit retry queue',
    registers: [metricsRegistry],
    collect() {
      this.set(queueStats.bytes);
    },
  });
}
