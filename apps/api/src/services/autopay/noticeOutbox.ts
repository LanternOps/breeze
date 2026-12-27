import { validatePaymentActionNotice, validateReceiptNotice } from './paymentNoticeValidation';
import { validateReminder } from './reminderValidation';
import { LIFECYCLE_NOTICE_KINDS, validateLifecycleNotice } from './lifecycleNoticeValidation';
import { and, asc, eq, inArray, isNotNull, isNull, lte, notExists, or, sql, type SQLWrapper } from 'drizzle-orm';
import type { BillingNoticeKind } from '@breeze/shared';
import { db, assertOutsideHeldDbContext, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { billingNoticeOutbox, invoiceAutopaySchedules, invoices, organizations, partners } from '../../db/schema';
import { captureException } from '../sentry';
import { getEmailService } from '../email';
import { heldSendDecision, isEmailSendHeldError, logHeldSendDropped } from '../emailDomains/heldSend';
import { isBillingEnabledForOrg } from '../billingEnabled';
import { isBlockedWhileBillingOff } from './billingNoticePolicy';
import { enqueueAutopayStaffNotifications } from './staffNotifications';
import { NOTICE_DELIVERY_FAILED_REASON } from './types';
import type { Tx, RenderedNotice } from './types';
export type { RenderedNotice } from './types';
export async function enqueueBillingNotice(tx: Tx, input: {
  orgId: string; partnerId: string; invoiceId?: string; enrollmentId?: string;
  kind: BillingNoticeKind; seq: number; dedupeKey: string; toEmail: string; rendered: RenderedNotice;
}): Promise<{ id: string; created: boolean }> {
  const [org] = await tx.select({ partnerId: organizations.partnerId }).from(organizations).where(eq(organizations.id, input.orgId)).limit(1);
  if (!org || org.partnerId !== input.partnerId) throw new Error('Billing notice ownership mismatch');
  const [created] = await tx.insert(billingNoticeOutbox).values({
    orgId: input.orgId, invoiceId: input.invoiceId ?? null, enrollmentId: input.enrollmentId ?? null,
    kind: input.kind, seq: input.seq, dedupeKey: input.dedupeKey, toEmail: input.toEmail,
    rendered: structuredClone(input.rendered), status: 'pending', attempts: 0, nextAttemptAt: new Date(),
  }).onConflictDoNothing({ target: billingNoticeOutbox.dedupeKey }).returning({ id: billingNoticeOutbox.id });
  if (created) return { id: created.id, created: true };
  const [existing] = await tx.select({ id: billingNoticeOutbox.id }).from(billingNoticeOutbox).where(and(
    eq(billingNoticeOutbox.dedupeKey, input.dedupeKey), eq(billingNoticeOutbox.orgId, input.orgId),
  )).limit(1);
  if (!existing) throw new Error('Billing notice dedupe ownership mismatch');
  return { id: existing.id, created: false };
}
export type NoticeSentHandler = (tx: Tx, row: typeof billingNoticeOutbox.$inferSelect) => Promise<void>;
const handlers = new Map<BillingNoticeKind, NoticeSentHandler>();
export function registerNoticeSentHandler(kind: BillingNoticeKind, handler: NoticeSentHandler): void {
  if (handlers.has(kind)) throw new Error(`Billing sent handler already registered: ${kind}`);
  handlers.set(kind, handler);
}
type Row = typeof billingNoticeOutbox.$inferSelect;
/** Return a safe, fixed cancellation reason, or null to allow delivery. */
export type NoticePreSendValidator = (tx: Tx, row: Row) => Promise<string | null>;
const validators = new Map<BillingNoticeKind, NoticePreSendValidator>();
export function registerNoticePreSendValidator(kind: BillingNoticeKind, validator: NoticePreSendValidator): void {
  if (validators.has(kind)) throw new Error(`Billing pre-send validator already registered: ${kind}`);
  validators.set(kind, validator);
}
registerNoticePreSendValidator('payment_failed', validatePaymentActionNotice);
registerNoticePreSendValidator('payment_receipt', validateReceiptNotice);
registerNoticePreSendValidator('payment_reminder', validateReminder);
registerNoticePreSendValidator('payment_overdue', validateReminder);
for (const kind of LIFECYCLE_NOTICE_KINDS) registerNoticePreSendValidator(kind, validateLifecycleNotice);

const scope = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);
const owns = (row: Row) => and(eq(billingNoticeOutbox.id, row.id),
  eq(billingNoticeOutbox.status, 'sending'), eq(billingNoticeOutbox.attempts, row.attempts));

const ACK_PENDING = 'Delivery acknowledgement pending';
const UNCONFIRMED = 'Delivery could not be confirmed';
/**
 * How long after its lease ended a notice may still be taken over from a worker
 * that stopped while sending it. Past this age it is not mailed any more: a
 * payment that waits for it goes on hold for staff, and any other notice becomes
 * `failed`.
 */
export const STOPPED_NOTICE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const oldStoppedNotice = (now: Date) => sql`(${billingNoticeOutbox.status} = 'sending' AND ${billingNoticeOutbox.sentAt} IS NULL
  AND ${billingNoticeOutbox.lastError} IS NOT DISTINCT FROM ${ACK_PENDING}
  AND ${billingNoticeOutbox.nextAttemptAt} <= ${new Date(now.getTime() - STOPPED_NOTICE_MAX_AGE_MS).toISOString()}::timestamptz)`;
const stoppedTooLongAgo = (row: Row, now: Date) => row.status === 'sending' && !row.sentAt && row.lastError === ACK_PENDING
  && row.nextAttemptAt.getTime() <= now.getTime() - STOPPED_NOTICE_MAX_AGE_MS;
const HELD_ERROR = 'EmailSendHeldError';
/**
 * How long a held notice keeps being retried (#12249), measured from its FIRST
 * hold: one UTC day plus the retry spread. Past it the notice is parked
 * `failed`. From the first hold rather than creation because the outbox has
 * no creation timestamp (#12283).
 */
const BILLING_NOTICE_HELD_MAX_AGE_MS = 26 * 60 * 60 * 1000;

/** The first-hold time a previous hold wrote into last_error, or null. */
function parseHeldSince(lastError: string | null): Date | null {
  const prefix = `${HELD_ERROR} since=`;
  if (!lastError?.startsWith(prefix)) return null;
  const at = new Date(lastError.slice(prefix.length));
  return Number.isFinite(at.getTime()) ? at : null;
}
function reportFailure(row: Row, phase: string, _error: unknown): void {
  // Transport/handler messages may contain bearer URLs. Keep only safe identity
  // and a bounded phase; never persist or capture the raw exception message.
  const tags = { service: 'billingNoticeOutbox', billing_notice_id: row.id, billing_notice_kind: row.kind, org_id: row.orgId, autopay_phase: phase };
  console.error('[billingNoticeOutbox] dispatch failure', tags);
  captureException(new Error(`Billing notice ${phase} failed`), undefined, tags);
}

/** An automatic payment that waits for this notice. */
const waitsForNotice = (noticeId: SQLWrapper | string) => and(
  eq(invoiceAutopaySchedules.noticeOutboxId, noticeId), eq(invoiceAutopaySchedules.state, 'awaiting_notice'));

/**
 * Settle one notice whose worker stopped more than STOPPED_NOTICE_MAX_AGE_MS
 * ago. This old payment must not start by itself, so a payment that waits for
 * the notice goes on hold and staff are told.
 *
 * The notice of a payment on hold stays as it is, `sending` with its marker, on
 * purpose. The orphan pass (scheduler.ts) plans a payment again when its notice
 * is neither pending nor sending, and an API version from before the hold does
 * not know the reason: with a `failed` notice it would mail and charge this
 * payment. No version sends a row with the marker after this age. The row is
 * closed once the payment no longer waits for it.
 */
async function settleOldStoppedNotice(id: string, now: Date): Promise<boolean> {
  try {
    const row = await scope(() => db.transaction(async tx => {
      const [current] = await tx.select().from(billingNoticeOutbox).where(eq(billingNoticeOutbox.id, id)).limit(1).for('update');
      if (!current || !stoppedTooLongAgo(current, now)) return null;
      const [invoice] = current.invoiceId ? await tx.select({ id: invoices.id, partnerId: invoices.partnerId }).from(invoices)
        .where(and(eq(invoices.id, current.invoiceId), eq(invoices.orgId, current.orgId))).limit(1).for('update') : [];
      const [waiting] = invoice ? await tx.select({ id: invoiceAutopaySchedules.id, reason: invoiceAutopaySchedules.stateReason })
        .from(invoiceAutopaySchedules).where(and(eq(invoiceAutopaySchedules.invoiceId, invoice.id), waitsForNotice(id))).limit(1).for('update') : [];
      if (!invoice || !waiting) {
        // Staff started the payment again with a new notice, or it is over: nobody misses this one.
        const superseded = current.kind === 'invoice_autopay';
        await tx.update(billingNoticeOutbox).set({ status: superseded ? 'cancelled' : 'failed', lastError: UNCONFIRMED }).where(eq(billingNoticeOutbox.id, id));
        return superseded ? null : current;
      }
      if (waiting.reason) return null; // on hold, or staff are changing it
      await tx.update(invoiceAutopaySchedules).set({ stateReason: NOTICE_DELIVERY_FAILED_REASON }).where(eq(invoiceAutopaySchedules.id, waiting.id));
      await enqueueAutopayStaffNotifications(tx as Tx, { orgId: current.orgId, partnerId: invoice.partnerId, invoiceId: invoice.id,
        event: 'autopay.needs_attention', dedupeKey: `autopay:${waiting.id}:notice_unconfirmed:${id}`,
        message: 'Breeze could not confirm that the automatic payment notice was delivered, so this payment is on hold. '
          + 'To send a new notice, exclude the invoice from automatic payment and then include it again.' });
      return current;
    }));
    if (!row) return false;
    reportFailure(row, 'unconfirmed_past_max_age', undefined);
    return true;
  } catch {
    // One row must not hold up the others or this tick; the next tick tries it
    // again. The raw message stays out, as in reportFailure.
    const tags = { service: 'billingNoticeOutbox', billing_notice_id: id, autopay_phase: 'close_unconfirmed' };
    console.error('[billingNoticeOutbox] closing an old notice failed', tags);
    captureException(new Error('Billing notice close_unconfirmed failed'), undefined, tags);
    return false;
  }
}

async function settleOldStoppedNotices(now: Date): Promise<number> {
  const old = await scope(() => db.select({ id: billingNoticeOutbox.id }).from(billingNoticeOutbox).where(and(
    oldStoppedNotice(now),
    // Already on hold: nothing to do until staff decide.
    notExists(db.select({ one: sql`1` }).from(invoiceAutopaySchedules)
      .where(and(waitsForNotice(billingNoticeOutbox.id), isNotNull(invoiceAutopaySchedules.stateReason)))),
  )).orderBy(asc(billingNoticeOutbox.nextAttemptAt), asc(billingNoticeOutbox.id)).limit(50));
  let settled = 0;
  for (const { id } of old) if (await settleOldStoppedNotice(id, now)) settled++;
  return settled;
}

export async function dispatchPendingBillingNotices(now = new Date()): Promise<{ sent: number; failed: number }> {
  assertOutsideHeldDbContext('dispatchPendingBillingNotices');
  return runOutsideDbContext(async () => {
    const counts = { sent: 0, failed: 0 };
    const claimed = await scope(() => db.transaction(async tx => {
      const due = await tx.select().from(billingNoticeOutbox).where(and(
        inArray(billingNoticeOutbox.status, ['pending', 'sending']),
        // Settled below, after the sends, so that they never take a place here.
        sql`NOT ${oldStoppedNotice(now)}`,
        or(isNull(billingNoticeOutbox.nextAttemptAt), lte(billingNoticeOutbox.nextAttemptAt, now)),
      )).orderBy(asc(billingNoticeOutbox.nextAttemptAt), asc(billingNoticeOutbox.id)).limit(50).for('update', { skipLocked: true });
      const rows: Row[] = [];
      for (const row of due) {
        // A worker that stopped while sending is replaced once its lease has
        // ended. Its mail may have gone out, so this can be a second notice.
        if (row.attempts >= 8) {
          const status = row.sentAt ? 'handler_failed' : 'failed';
          await tx.update(billingNoticeOutbox).set({ status, lastError: 'Attempts exhausted' }).where(eq(billingNoticeOutbox.id, row.id));
          reportFailure(row, status, undefined);
          counts.failed++;
          continue;
        }
        const [claim] = await tx.update(billingNoticeOutbox).set({ status: 'sending', attempts: row.attempts + 1,
          nextAttemptAt: new Date(now.getTime() + 15 * 60000) }).where(eq(billingNoticeOutbox.id, row.id)).returning();
        rows.push(claim!);
      }
      return rows;
    }));
    for (let row of claimed) {
      // Read before the renewal below overwrites last_error (#12249).
      const heldSince = parseHeldSince(row.lastError);
      try {
        if (!row.sentAt) {
          const validate = validators.get(row.kind);
          const billingGated = isBlockedWhileBillingOff(row.kind);
          if (validate || billingGated) {
            const allowed = await scope(() => db.transaction(async tx => {
              const [current] = await tx.select().from(billingNoticeOutbox).where(owns(row)).for('update');
              if (!current) return false;
              // BRZ-8807: with billing off, new money-movement notices are cancelled
              // (even already-queued ones); obligation-visibility kinds still send.
              // Only for unsent rows: this branch never sees a row with sentAt set.
              // card_expiring has a permanent dedupe key (card-expiring:<method id>),
              // so a cancelled row counts as sent and is not re-sent after re-enable (accepted).
              const reason = billingGated && !(await isBillingEnabledForOrg(current.orgId))
                ? 'Billing is disabled'
                : validate ? await validate(tx, current) : null;
              if (!reason) return true;
              await tx.update(billingNoticeOutbox).set({ status: 'cancelled', lastError: reason }).where(owns(current));
              // Validator reasons are fixed strings. Never log the recipient or the rendered body.
              console.info('[billingNoticeOutbox] cancelled before send', { billing_notice_id: current.id,
                billing_notice_kind: current.kind, org_id: current.orgId, reason });
              return false;
            }));
            if (!allowed) continue;
          }
          const [sender] = await scope(() => db.select({ id: partners.id, name: partners.name, billingEmail: partners.billingEmail })
            .from(organizations).innerJoin(partners, eq(partners.id, organizations.partnerId)).where(eq(organizations.id, row.orgId)).limit(1));
          if (!sender) throw new Error('Billing notice organization missing');
          const email = getEmailService();
          if (!email) throw new Error('Email transport is not configured');
          const rendered = row.rendered as RenderedNotice;
          // Earlier sends may outlive this row's batch lease. Recheck its fence
          // and renew immediately before sending; cancellation/reclaim wins.
          const [renewed] = await scope(() => db.update(billingNoticeOutbox).set({
            lastError: ACK_PENDING,
            nextAttemptAt: new Date(Math.max(now.getTime(), Date.now()) + 15 * 60000),
          }).where(owns(row)).returning());
          if (!renewed) continue;
          row = renewed;
          // No transaction/context remains held while the provider is contacted.
          await email.sendEmail({ purpose: 'billing.notice', trigger: 'internal', partnerId: sender.id, partnerName: sender.name,
            replyTo: sender.billingEmail ?? undefined, to: row.toEmail,
            subject: rendered.subject, html: rendered.html, text: rendered.text });
          // Acceptance is external to our transaction. Retry ONLY the ack here.
          // If every ack write fails, or this process stops, the row keeps the
          // marker set above, and the next dispatcher takes it over when the
          // lease ends. Delivery is therefore at least once: the transport has
          // no idempotency key or receipt lookup, and a second notice is better
          // than a payment that never starts. The charge does not depend on how
          // many notices went out: collection needs the one schedule that
          // invoiceAutopayNoticeSent moves on, and `owns` fences a late worker.
          let ack: Row | undefined;
          let ackError: unknown;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              [ack] = await scope(() => db.update(billingNoticeOutbox).set({ sentAt: new Date(), providerMessageId: null, lastError: null })
                .where(owns(row)).returning());
              ackError = undefined;
              break;
            } catch (error) { ackError = error; }
          }
          if (ackError) {
            reportFailure(row, 'acknowledgement', ackError);
            counts.failed++;
            continue;
          }
          if (!ack) continue; // cancelled or fenced: never resurrect authority
          row = ack;
        }
        const completed = await scope(() => db.transaction(async tx => {
          const [current] = await tx.select().from(billingNoticeOutbox).where(owns(row)).for('update');
          if (!current?.sentAt) return false;
          const handler = handlers.get(current.kind);
          if (handler) await handler(tx as Tx, current);
          await tx.update(billingNoticeOutbox).set({ status: 'sent', lastError: null, nextAttemptAt: now }).where(owns(row));
          return true;
        }));
        if (completed) counts.sent++;
      } catch (error) {
        if (isEmailSendHeldError(error)) {
          // #12249: held, not failed. Nothing went out on either lane. Retry at
          // the held error's retryAt, not the transport backoff, give back the
          // attempt the claim took, and do not report each hold to Sentry. The
          // row has no creation time (#12283), so the maximum age runs from the
          // first hold, carried in last_error across holds.
          const since = heldSince ?? new Date();
          const decision = heldSendDecision(error, { firstAttemptAt: since, maxAgeMs: BILLING_NOTICE_HELD_MAX_AGE_MS });
          if (decision.action === 'drop') {
            logHeldSendDropped('billingNoticeOutbox', error, {
              billing_notice_id: row.id, billing_notice_kind: row.kind, org_id: row.orgId, held_since: since.toISOString(),
            });
            reportFailure(row, 'held_past_max_age', undefined);
          }
          try { await scope(() => db.update(billingNoticeOutbox).set(decision.action === 'reschedule'
            ? { status: 'pending', nextAttemptAt: decision.at, attempts: Math.max(0, row.attempts - 1), lastError: `${HELD_ERROR} since=${since.toISOString()}` }
            : { status: 'failed', lastError: HELD_ERROR }).where(owns(row))); }
          catch (persistError) { reportFailure(row, 'retry_persistence', persistError); }
          counts.failed++;
          continue;
        }
        const delay = Math.min(60 * 2 ** Math.min(row.attempts - 1, 6), 3600) * 1000;
        reportFailure(row, row.attempts >= 8 ? (row.sentAt ? 'handler_failed' : 'failed') : (row.sentAt ? 'handler' : 'send'), error);
        try { await scope(() => db.update(billingNoticeOutbox).set({
          status: row.attempts >= 8 ? (row.sentAt ? 'handler_failed' : 'failed') : 'pending',
          nextAttemptAt: new Date(Math.max(now.getTime(), Date.now()) + delay),
          lastError: error instanceof Error ? error.name : 'BillingNoticeError',
        }).where(owns(row))); }
        catch (persistError) { reportFailure(row, 'retry_persistence', persistError); }
        // Do not persist raw transport exceptions: they may contain bearer URLs.
        counts.failed++;
      }
    }
    counts.failed += await settleOldStoppedNotices(now);
    return counts;
  });
}
