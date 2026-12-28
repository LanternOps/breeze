/**
 * The agent's BitLocker restart events (#12321): each suspension, switch-back
 * and refusal the agent's restart step reports on the heartbeat
 * (`restartBitLockerEvents`). The agent keeps an event until the server
 * acknowledges it (`acknowledgedRestartBitLockerEventIds`).
 *
 * One receipt per (device, event id) makes the acknowledgement idempotent: a
 * resent event finds its receipt and is acknowledged again with no second audit
 * row. The receipt and the audit row are written in the same transaction, and
 * the caller runs each event in its own transaction so one failure does not
 * lose the others. A malformed event whose id is readable gets a receipt with
 * a rejection reason and is acknowledged, so it cannot block the agent's queue.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db, withDbAccessContext, withDbTransaction, type DbAccessContext } from '../db';
import { safeErrorMessage } from './aiModels/safeDbError';
import { captureException } from './sentry';
import { auditLogs, restartBitLockerEventReceipts } from '../db/schema';
import { buildAuditLogParams, type RequestLike } from './auditEvents';
import { markRequestAuditWritten } from './auditRequestTracking';
import { holdPatchRestartForFailedSuspend } from './patchRestartHold';

/** The outcomes the agent reports (agent/internal/restartsuspend/guard.go). */
export const RESTART_BITLOCKER_OUTCOMES = [
  'suspended',
  'not_protected',
  'not_needed',
  'unavailable',
  'already_suspended',
  'failed',
  'resumed_after_restart',
  'resumed_by_windows',
  'resumed_no_restart',
  'resumed_deadline',
  'released',
  'resume_failed',
] as const;

/** At most this many events ride one heartbeat (the agent sends up to 20). */
export const MAX_RESTART_BITLOCKER_EVENTS_PER_HEARTBEAT = 20;

const AUDIT_ACTIONS: Record<string, string> = {
  suspended: 'device.reboot.bitlocker_suspended',
  not_needed: 'device.reboot.bitlocker_not_needed',
  not_protected: 'device.reboot.bitlocker_not_needed',
  unavailable: 'device.reboot.bitlocker_not_needed',
  already_suspended: 'device.reboot.bitlocker_not_needed',
  failed: 'device.reboot.bitlocker_suspend_failed',
  resumed_after_restart: 'device.reboot.bitlocker_resumed',
  resumed_by_windows: 'device.reboot.bitlocker_resumed',
  resumed_no_restart: 'device.reboot.bitlocker_resumed',
  resumed_deadline: 'device.reboot.bitlocker_resumed',
  released: 'device.reboot.bitlocker_released',
  resume_failed: 'device.reboot.bitlocker_resume_failed',
};

/** The audit action for an outcome; an outcome this server does not know is `…_other`. */
export function restartBitLockerAuditAction(outcome: string): string {
  return AUDIT_ACTIONS[outcome] ?? 'device.reboot.bitlocker_other';
}

export function restartBitLockerAuditResult(outcome: string): 'success' | 'failure' {
  return outcome === 'failed' || outcome === 'resume_failed' ? 'failure' : 'success';
}

const eventIdSchema = z.string().regex(/^[a-f0-9]{32}$/);

const eventSchema = z.object({
  id: eventIdSchema,
  operation: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  outcome: z.string().regex(/^[a-z_]{1,32}$/),
  atUnixMs: z.number().int().nonnegative(),
  source: z.string().regex(/^[a-z0-9_]{1,32}$/).optional(),
  owner: z.string().max(64).optional(),
  error: z.string().max(500).optional(),
}).strip();

export type RestartBitLockerEvent = z.infer<typeof eventSchema>;

export type ParsedRestartBitLockerEvent =
  | { kind: 'valid'; event: RestartBitLockerEvent }
  /** The id is readable, so the event can be acknowledged with a rejection receipt. */
  | { kind: 'rejected'; id: string; reason: string }
  /** Nothing to acknowledge: the agent keeps it. Agent ids are always readable. */
  | { kind: 'unreadable' };

export function parseRestartBitLockerEvent(raw: unknown): ParsedRestartBitLockerEvent {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'unreadable' };
  const id = eventIdSchema.safeParse((raw as Record<string, unknown>).id);
  if (!id.success) return { kind: 'unreadable' };
  const parsed = eventSchema.safeParse(raw);
  if (parsed.success) return { kind: 'valid', event: parsed.data };
  const issue = parsed.error.issues[0];
  const reason = `invalid ${issue?.path.join('.') || 'event'}`.slice(0, 64);
  return { kind: 'rejected', id: id.data, reason };
}

export interface RestartBitLockerIngestContext {
  deviceId: string;
  orgId: string;
  agentId: string;
  c: RequestLike;
}

/**
 * Records one event. Call it inside `withDbTransaction` (one per event), with
 * the catch outside. Returns the id to acknowledge (null when there is nothing
 * to acknowledge: an unreadable event) and whether it wrote an audit row. It
 * does not mark the request audited: the row is not committed yet, so the
 * caller does that once its transaction has committed.
 *
 * A new `failed` event whose owner is a patch job's restart also records the
 * hold on the job (services/patchRestartHold.ts), in a savepoint of its own
 * inside the event's transaction: a failed hold does not lose the event.
 */
export async function ingestRestartBitLockerEvent(
  ctx: RestartBitLockerIngestContext,
  parsed: ParsedRestartBitLockerEvent,
): Promise<{ ack: string | null; audited: boolean }> {
  if (parsed.kind === 'unreadable') return { ack: null, audited: false };

  const eventId = parsed.kind === 'valid' ? parsed.event.id : parsed.id;
  const outcome = parsed.kind === 'valid' ? parsed.event.outcome : 'rejected';
  const inserted = await db.insert(restartBitLockerEventReceipts)
    .values({
      orgId: ctx.orgId,
      deviceId: ctx.deviceId,
      eventId,
      outcome,
      rejectedReason: parsed.kind === 'rejected' ? parsed.reason : null,
    })
    .onConflictDoNothing({
      target: [restartBitLockerEventReceipts.deviceId, restartBitLockerEventReceipts.eventId],
    })
    .returning({ id: restartBitLockerEventReceipts.id });

  // A duplicate (no row inserted) or a rejected event writes no audit row.
  let audited = false;
  if (inserted.length > 0 && parsed.kind === 'valid') {
    const ev = parsed.event;
    const { trigger: _trigger, partnerId: _partnerId, ...row } = buildAuditLogParams(ctx.c, {
      orgId: ctx.orgId,
      actorType: 'agent',
      actorId: ctx.agentId,
      action: restartBitLockerAuditAction(ev.outcome),
      resourceType: 'device',
      resourceId: ctx.deviceId,
      result: restartBitLockerAuditResult(ev.outcome),
      ...(ev.error && restartBitLockerAuditResult(ev.outcome) === 'failure' ? { errorMessage: ev.error } : {}),
      details: {
        outcome: ev.outcome,
        eventId: ev.id,
        atUnixMs: ev.atUnixMs,
        ...(ev.operation ? { operation: ev.operation } : {}),
        ...(ev.source ? { source: ev.source } : {}),
        ...(ev.owner ? { commandId: ev.owner } : {}),
        ...(ev.error ? { note: ev.error } : {}),
      },
    });
    await db.insert(auditLogs).values({ ...row, actorType: row.actorType ?? 'agent' });
    audited = true;

    if (ev.outcome === 'failed' && ev.owner) {
      await recordPatchRestartHold(ctx, ev.owner);
    }
  }
  return { ack: eventId, audited };
}

/**
 * The patch job's hold, in its own savepoint with the catch OUTSIDE it: a
 * failing hold (advisory lock timeout, RLS, a constraint on patch_job_results)
 * rolls back only itself. The event's receipt and audit row stay, and the
 * event is still acknowledged; otherwise the agent would resend it forever.
 * The event's audit row already records the failed suspend, so the hold is
 * the one thing lost, and it is reported once here.
 */
async function recordPatchRestartHold(ctx: RestartBitLockerIngestContext, commandId: string): Promise<void> {
  try {
    await withDbTransaction(() => holdPatchRestartForFailedSuspend({ deviceId: ctx.deviceId, orgId: ctx.orgId }, commandId));
  } catch (err) {
    console.error(
      `[restart-bitlocker] patch restart hold not recorded for agentId=${ctx.agentId} command=${commandId}: ${safeErrorMessage(err)}`,
    );
    captureException(err);
  }
}

/**
 * The heartbeat entry point: records a beat's events in one short org context,
 * each in its own savepoint with the catch outside it, and returns the ids to
 * acknowledge only once that context has committed. An event acknowledged
 * before the commit could be lost: the agent deletes what the server
 * acknowledges, and a failure at COMMIT (the audit chain seal, a dropped
 * connection) rolls back every receipt of the beat. On any such failure
 * nothing is acknowledged and the agent sends the events again. For the same
 * reason the request is marked audited (markRequestAuditWritten) only then,
 * once, when any event wrote an audit row.
 */
export async function recordRestartBitLockerEvents(
  access: DbAccessContext,
  ctx: RestartBitLockerIngestContext,
  raws: readonly unknown[],
): Promise<string[]> {
  const parsed = raws.map(parseRestartBitLockerEvent);
  const unreadable = parsed.filter((p) => p.kind === 'unreadable').length;
  if (unreadable > 0) {
    console.warn(`[restart-bitlocker] ${unreadable} unreadable event(s) from agentId=${ctx.agentId}; not acknowledged`);
  }
  if (parsed.every((p) => p.kind === 'unreadable')) return [];

  const pending: string[] = [];
  let audited = false;
  try {
    await withDbAccessContext(access, async () => {
      // The device FK is DEFERRABLE INITIALLY DEFERRED for the device-move
      // restamp. Checked at COMMIT, one event with a broken device link would
      // roll back the whole beat; immediate, it fails in its own savepoint.
      // Every event of a beat shares one device link today, so this is
      // defence in depth: it keeps an event whose write breaks the FK from
      // taking the beat's other events with it.
      // Transaction-local: nothing else in this context writes the table.
      // Pinned by the integration test "a broken device link fails each event
      // in its own savepoint, not the beat at commit".
      await db.execute(sql`SET CONSTRAINTS public.restart_bitlocker_event_receipts_device_org_fk IMMEDIATE`);
      for (const item of parsed) {
        if (item.kind === 'unreadable') continue;
        try {
          const result = await withDbTransaction(() => ingestRestartBitLockerEvent(ctx, item));
          if (result.ack) pending.push(result.ack);
          if (result.audited) audited = true;
        } catch (err) {
          console.error(`[restart-bitlocker] event not recorded for agentId=${ctx.agentId}: ${safeErrorMessage(err)}`);
          captureException(err);
        }
      }
    });
  } catch (err) {
    console.error(`[restart-bitlocker] events not recorded for agentId=${ctx.agentId}: ${safeErrorMessage(err)}`);
    captureException(err);
    return [];
  }
  if (audited) markRequestAuditWritten();
  return pending;
}
