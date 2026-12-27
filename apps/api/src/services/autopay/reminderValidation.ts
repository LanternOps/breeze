import { and, eq, gt, inArray, sql } from 'drizzle-orm';
import { ACTIVE_COLLECTION_ATTEMPT_STATES } from '@breeze/shared';
import { invoices, invoiceCollectionAttempts, invoiceAutopaySchedules } from '../../db/schema';
import { sqlOpenAr } from '../../db/schema/invoices';
import { buildPublicLinkLiveOrgPredicate } from '../publicLinkOrgGate';
import { toMinorUnits } from '../stripeMoney';
import type { NoticePreSendValidator } from './noticeOutbox';
import { NOTICE_DELIVERY_FAILED_REASON, type RenderedNotice } from './types';

/** Fixed cancellation reason for a reminder whose frozen amount or due date went
 * stale. The sweep treats only this reason as "not sent" and replaces the step. */
export const STALE_REMINDER_REASON = 'Reminder amount or due date changed';
/** G1/G2: an invoice with one of these schedules will still be charged automatically, so it is
 * never reminded (sweep) and a reminder queued before it was (re)planned is cancelled (send).
 * A deferral that outlasts the grace ends the schedule (collectionEngine), and reminders resume.
 * A payment on hold for staff will not be charged until they start it again, so it covers nothing. */
export const reminderCoveringSchedule = () => and(
  inArray(invoiceAutopaySchedules.state, ['awaiting_notice', 'scheduled', 'collecting', 'retry_scheduled']),
  sql`${invoiceAutopaySchedules.stateReason} IS DISTINCT FROM ${NOTICE_DELIVERY_FAILED_REASON}`,
);

function sameAmount(frozen: unknown, current: string, currency: string): boolean {
  if (typeof frozen !== 'string' || !frozen.trim() || !Number.isFinite(Number(frozen))) return false;
  return toMinorUnits(frozen, currency) === toMinorUnits(current, currency);
}

/** Reminders state a balance and due date frozen at enqueue. Transport retries can
 * delay one past a partial payment, a due-date edit or the start of a collection. */
export const validateReminder: NoticePreSendValidator = async (tx, row) => {
  if (!row.invoiceId) return 'Reminder invoice missing';
  const [invoice] = await tx.select({ id: invoices.id, balance: invoices.balance, currencyCode: invoices.currencyCode,
    dueDate: invoices.dueDate }).from(invoices).where(and(
    eq(invoices.id, row.invoiceId), eq(invoices.orgId, row.orgId),
    sqlOpenAr(invoices), gt(invoices.balance, '0'), buildPublicLinkLiveOrgPredicate(invoices.orgId),
  )).limit(1);
  if (!invoice) return 'Reminder invoice or tenant no longer eligible';
  // Same in-flight set as the sweep. A requires_action attempt is not suppressed: the
  // client must confirm it with their bank, and the invoice page offers that action.
  const [inFlight] = await tx.select({ id: invoiceCollectionAttempts.id }).from(invoiceCollectionAttempts).where(and(
    eq(invoiceCollectionAttempts.invoiceId, invoice.id),
    inArray(invoiceCollectionAttempts.state, [...ACTIVE_COLLECTION_ATTEMPT_STATES]),
  )).limit(1);
  if (inFlight) return 'Payment in progress';
  const [scheduled] = await tx.select({ id: invoiceAutopaySchedules.id }).from(invoiceAutopaySchedules).where(and(
    eq(invoiceAutopaySchedules.invoiceId, invoice.id), eq(invoiceAutopaySchedules.orgId, row.orgId),
    reminderCoveringSchedule(),
  )).limit(1);
  if (scheduled) return 'Automatic payment scheduled';
  const frozen = (row.rendered as RenderedNotice).frozen;
  if (frozen?.currency !== invoice.currencyCode || frozen.dueDate !== invoice.dueDate
    || !sameAmount(frozen.amount, invoice.balance, invoice.currencyCode)) return STALE_REMINDER_REASON;
  return null;
};
