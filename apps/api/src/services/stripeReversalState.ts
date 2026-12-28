import { allocateReversal } from './autopay/refundAllocation';
import { reportCollectionError } from './autopay/collectionErrors';
import { enqueueAutopayStaffNotifications, sendAutopayStaffEmail, type AutopayStaffNotice } from './autopay/staffNotifications';
import { applyAttemptOutcome } from './autopay/collectionEngine';
import { invoiceCollectionAttempts, invoiceAutopaySchedules, orgPaymentMethods } from '../db/schema';
import { enqueueAttemptNotice, enqueueRefundNotice, notifyPaymentAttention } from './autopay/paymentNotices';
import { classifyCollectionFailure } from './autopay/failureClassifier';
import { markPaymentMethodUnusable } from './autopay/paymentMethods';
import { getPartnerStripeClient, PartnerStripeError } from './partnerStripe';
import { findLatestArchivedCredentialForAccount } from './stripeCredentialArchive';
import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, isNotNull, isNull, like, or, sql } from 'drizzle-orm';
import { db, assertOutsideHeldDbContext, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { invoices, invoicePayments } from '../db/schema/invoices';
import { invoiceRefunds } from '../db/schema/invoiceRefunds';
import { accountingEntityMappings } from '../db/schema/accounting';
import { invoiceStripePayments, stripeConnectAccounts, stripeFinancialEvents } from '../db/schema/stripePayments';
import { markInvoiceRefunded, recomputeInvoiceStatus } from './invoiceService';
import { markSiblingRevocationIntentInTx } from './stripeSessionRevocation';
import { emitInvoiceEvent } from './invoiceEvents';
import { onlinePaymentDay } from './partnerCalendarDay';
import { fromMinorUnits, toMinorUnits } from './stripeMoney';
import {
  partialRefundDivergenceMessage,
  requestPaymentDelete,
  requestPaymentPush,
} from './accounting/accountingPaymentPush';
import {
  enqueueAccountingPaymentDelete,
  enqueueAccountingPaymentPush,
} from '../jobs/accountingSyncWorker';
import { resolveActiveConnectionRef } from './accounting/accountingConnectionService';
import { accountingProviderDisplayName } from './accounting/providerRegistry';
import { requestLikeFromSnapshot, writeAuditEventAsync } from './auditEvents';

export type NormalizedStripeFinancialEvent = {
  partnerId: string;
  stripeAccountId: string;
  stripeEventId: string;
  eventType: string;
  livemode: boolean;
  providerCreated: number;
  /** Null only for a quarantined event: a legacy charge with no PaymentIntent. */
  paymentIntentId: string | null;
  /** Set iff paymentIntentId is null — why the event cannot be bound. */
  quarantineReason?: string | null;
  chargeId?: string | null;
  disputeId?: string | null;
  currency: string;
  chargeAmountMinor?: number | null;
  refundedAmountMinor?: number | null;
  disputeAmountMinor?: number | null;
  disputeFundsWithdrawn?: boolean | null;
  /** #3792: newest Stripe refund on the charge (charge.refunded only, best-effort). Not digested. */
  refundId?: string | null;
  refundReason?: string | null;
  refundAmountMinor?: number | null;
};

type ApplyResult =
  | { state: 'pending' | 'ignored' | 'blocked' | 'already_processed' }
  | {
      state: 'applied'; invoiceId: string; orgId: string; partnerId: string; paymentId?: string;
      change: 'reduced' | 'restored' | 'unchanged';
      returnAttention?: { partnerId: string; orgId: string; invoiceId: string; attemptId: string;
        returnIdentity: string; event: 'payment.ach_returned' };
      disputeAttention?: AutopayStaffNotice;
      accountingDeleteMappingId?: string | null;
      accountingPushMappingId?: string | null;
      audit?: {
        paymentId: string; amount: string; method: string; recordedBy: string | null;
        reason: string;
      };
    };

const MAX_PENDING_ATTEMPTS = 50;

function pendingRetryUpdate(event: typeof stripeFinancialEvents.$inferSelect, reason: string) {
  const now = new Date();
  const attemptCount = event.attemptCount + 1;
  const exhausted = attemptCount >= MAX_PENDING_ATTEMPTS;
  const delayMinutes = Math.min(360, 5 * (2 ** Math.min(attemptCount - 1, 6)));
  return {
    status: exhausted ? 'blocked' as const : 'pending' as const,
    attemptCount,
    lastError: exhausted ? `${reason}_retry_exhausted` : reason,
    lastAttemptAt: now,
    nextAttemptAt: exhausted ? null : new Date(now.getTime() + delayMinutes * 60_000),
    processedAt: exhausted ? now : null,
    updatedAt: now,
  };
}

function digestEvent(event: NormalizedStripeFinancialEvent): string {
  return createHash('sha256').update(JSON.stringify({
    account: event.stripeAccountId,
    livemode: event.livemode,
    created: event.providerCreated,
    type: event.eventType,
    paymentIntent: event.paymentIntentId,
    charge: event.chargeId ?? null,
    dispute: event.disputeId ?? null,
    currency: event.currency.toUpperCase(),
    chargeAmount: event.chargeAmountMinor ?? null,
    refundedAmount: event.refundedAmountMinor ?? null,
    disputeAmount: event.disputeAmountMinor ?? null,
    withdrawn: event.disputeFundsWithdrawn ?? null,
  })).digest('hex');
}

function exactNonNegativeInteger(value: number | null | undefined, field: string): number | null {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid Stripe ${field}`);
  return value;
}

/** Persist before processing. A caller may acknowledge once this insert commits. */
export async function ingestStripeFinancialEvent(event: NormalizedStripeFinancialEvent): Promise<ApplyResult> {
  if (!event.stripeEventId || !event.stripeAccountId) {
    throw new Error('Stripe financial event is missing a durable identity or account binding');
  }
  if (!event.paymentIntentId && !event.quarantineReason) {
    throw new Error('Stripe financial event has no PaymentIntent binding and no quarantine reason');
  }
  if (!Number.isSafeInteger(event.providerCreated) || event.providerCreated < 0) {
    throw new Error('Stripe financial event has an invalid provider timestamp');
  }
  const currency = event.currency.toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('Stripe financial event has an invalid currency');
  const payloadDigest = digestEvent(event);

  const [connection] = await withSystemDbAccessContext(() => db.select({
    id: stripeConnectAccounts.id,
    partnerId: stripeConnectAccounts.partnerId,
    stripeAccountId: stripeConnectAccounts.stripeAccountId,
    livemode: stripeConnectAccounts.livemode,
  }).from(stripeConnectAccounts).where(and(
    eq(stripeConnectAccounts.partnerId, event.partnerId),
    eq(stripeConnectAccounts.stripeAccountId, event.stripeAccountId),
  )).limit(1));
  if (!connection || connection.livemode !== event.livemode) {
    throw new Error('Stripe financial event failed connection/livemode binding');
  }

  await withSystemDbAccessContext(() => db.insert(stripeFinancialEvents).values({
    partnerId: event.partnerId,
    stripeConnectionId: connection.id,
    stripeAccountId: event.stripeAccountId,
    stripeEventId: event.stripeEventId,
    eventType: event.eventType,
    livemode: event.livemode,
    providerCreated: event.providerCreated,
    paymentIntentId: event.paymentIntentId,
    chargeId: event.chargeId ?? null,
    disputeId: event.disputeId ?? null,
    currency,
    chargeAmountMinor: exactNonNegativeInteger(event.chargeAmountMinor, 'charge amount')?.toString() ?? null,
    refundedAmountMinor: exactNonNegativeInteger(event.refundedAmountMinor, 'refunded amount')?.toString() ?? null,
    disputeAmountMinor: exactNonNegativeInteger(event.disputeAmountMinor, 'dispute amount')?.toString() ?? null,
    disputeFundsWithdrawn: event.disputeFundsWithdrawn ?? null,
    refundId: event.refundId ?? null,
    refundReason: event.refundReason ?? null,
    refundAmountMinor: event.refundAmountMinor == null || !Number.isSafeInteger(event.refundAmountMinor) || event.refundAmountMinor <= 0
      ? null : event.refundAmountMinor.toString(),
    payloadDigest,
    ...(event.paymentIntentId ? {} : {
      status: 'blocked' as const,
      lastError: event.quarantineReason,
      attemptCount: 1,
      lastAttemptAt: new Date(),
      nextAttemptAt: null,
      processedAt: new Date(),
    }),
  }).onConflictDoNothing({ target: stripeFinancialEvents.stripeEventId }));

  const [durable] = await withSystemDbAccessContext(() => db.select({
    partnerId: stripeFinancialEvents.partnerId,
    stripeAccountId: stripeFinancialEvents.stripeAccountId,
    payloadDigest: stripeFinancialEvents.payloadDigest,
  }).from(stripeFinancialEvents).where(eq(stripeFinancialEvents.stripeEventId, event.stripeEventId)).limit(1));
  if (!durable || durable.partnerId !== event.partnerId || durable.stripeAccountId !== event.stripeAccountId || durable.payloadDigest !== payloadDigest) {
    throw new Error('Stripe event identity was reused with different financial data');
  }

  if (!event.paymentIntentId) {
    // Durable, visible to operators, and permanently out of the retry loop:
    // there is no PaymentIntent to bind an invoice payment to.
    console.warn('[stripeFinancialEvents] quarantined event', {
      partnerId: event.partnerId, stripeEventId: event.stripeEventId,
      eventType: event.eventType, reason: event.quarantineReason,
    });
    return { state: 'blocked' };
  }

  return applyStripeFinancialEvent(event.stripeEventId);
}

function disputeEventIsNewer(mapping: typeof invoiceStripePayments.$inferSelect, event: typeof stripeFinancialEvents.$inferSelect): boolean {
  if (event.disputeFundsWithdrawn == null) return false;
  if (mapping.lastDisputeEventCreated == null) return true;
  if (event.providerCreated !== mapping.lastDisputeEventCreated) return event.providerCreated > mapping.lastDisputeEventCreated;
  if (event.stripeEventId === mapping.lastDisputeEventId) return false;
  // Stripe timestamps have one-second precision and delivery order is not
  // guaranteed. At an equal timestamp, prefer reinstatement (funds present)
  // over withdrawal so a closed/won dispute cannot be reopened by a delayed
  // same-second delivery.
  return event.disputeFundsWithdrawn === false && mapping.disputeFundsWithdrawn;
}

/** Provider return details are fetched before acquiring any ledger locks. A failed
 * lookup leaves the durable inbox pending; unknown bank codes classify hard. */
async function retrieveBankReturn(stripeEventId: string) {
  const snapshot = await withSystemDbAccessContext(async () => {
    const [event] = await db.select().from(stripeFinancialEvents)
      .where(eq(stripeFinancialEvents.stripeEventId, stripeEventId)).limit(1);
    if (!event || (event.status === 'applied' || event.status === 'ignored') || event.disputeFundsWithdrawn !== true || !event.paymentIntentId) return null;
    const [mapping] = await db.select().from(invoiceStripePayments).where(and(
      eq(invoiceStripePayments.stripeAccountId, event.stripeAccountId),
      eq(invoiceStripePayments.stripePaymentIntentId, event.paymentIntentId),
      eq(invoiceStripePayments.source, 'autopay'), eq(invoiceStripePayments.paymentMethodType, 'us_bank_account'),
    )).limit(1);
    if (!mapping) return null;
    const [invoice] = await db.select().from(invoices).where(eq(invoices.id, mapping.invoiceId)).limit(1);
    if (!invoice || invoice.partnerId !== event.partnerId || mapping.currency.toUpperCase() !== event.currency.toUpperCase()) return null;
    return { mapping, event };
  });
  if (!snapshot) return null;
  const { mapping, event } = snapshot;
  const archived = (credentialId: string) => withSystemDbAccessContext(() => getPartnerStripeClient(event.partnerId,
    { archivedCredentialId: credentialId, invoiceStripePaymentId: mapping.id }));
  let client: Awaited<ReturnType<typeof getPartnerStripeClient>> | null = null;
  if (mapping.revocationCredentialId) client = await archived(mapping.revocationCredentialId);
  else {
    try { client = await withSystemDbAccessContext(() => getPartnerStripeClient(event.partnerId)); }
    catch (error) { if (!(error instanceof PartnerStripeError) || error.code !== 'NO_STRIPE_KEY') throw error; }
    if (!client || client.stripeAccountId !== mapping.stripeAccountId) {
      const credential = await withSystemDbAccessContext(() => findLatestArchivedCredentialForAccount(event.partnerId, mapping.stripeAccountId));
      if (!credential) throw new Error('No credential remains for returned payment account');
      client = await archived(credential.id);
    }
  }
  if (client.stripeAccountId !== mapping.stripeAccountId) throw new Error('Returned payment account binding changed');
  const objectId = (value: string | { id: string } | null) => typeof value === 'string' ? value : value?.id;
  let code: string | null;
  if (event.disputeId) {
    const dispute = await runOutsideDbContext(() => client!.stripe.disputes.retrieve(event.disputeId!));
    if (dispute.id !== event.disputeId || objectId(dispute.payment_intent) !== event.paymentIntentId
      || (event.chargeId && objectId(dispute.charge) !== event.chargeId) || dispute.livemode !== event.livemode
      || dispute.currency.toUpperCase() !== event.currency.toUpperCase()
      || dispute.amount !== Number(event.disputeAmountMinor)) throw new Error('Returned dispute binding mismatch');
    code = dispute.network_reason_code ?? null;
  } else {
    if (!event.chargeId) throw new Error('Returned payment has no provider object');
    const charge = await runOutsideDbContext(() => client!.stripe.charges.retrieve(event.chargeId!));
    if (charge.id !== event.chargeId || objectId(charge.payment_intent) !== event.paymentIntentId
      || charge.livemode !== event.livemode || charge.currency.toUpperCase() !== event.currency.toUpperCase()
      || charge.amount !== Number(event.chargeAmountMinor)) throw new Error('Returned charge binding mismatch');
    code = charge.failure_code;
  }
  return { mappingId: mapping.id, code, failureClass: classifyCollectionFailure({
    methodType: 'us_bank_account', code: null, declineCode: null, achReturnCode: code, piStatus: 'succeeded',
  }) };
}

export async function applyStripeFinancialEvent(stripeEventId: string): Promise<ApplyResult> {
  assertOutsideHeldDbContext('applyStripeFinancialEvent');
  const intentResult = await applyPaymentIntentInboxEvent(stripeEventId);
  if (intentResult) return intentResult;
  const bankReturn = await retrieveBankReturn(stripeEventId);
  const outcome = await withSystemDbAccessContext(async (): Promise<ApplyResult> => {
    const [preEvent] = await db.select().from(stripeFinancialEvents)
      .where(eq(stripeFinancialEvents.stripeEventId, stripeEventId)).limit(1);
    if (!preEvent) throw new Error(`Stripe financial event ${stripeEventId} is not durable`);
    if (preEvent.status === 'applied' || preEvent.status === 'ignored') return { state: 'already_processed' };
    if (preEvent.refundedAmountMinor == null && preEvent.disputeFundsWithdrawn == null) {
      await db.update(stripeFinancialEvents).set({
        status: 'ignored', attemptCount: preEvent.attemptCount + 1,
        lastError: null, lastAttemptAt: new Date(), nextAttemptAt: null,
        processedAt: new Date(), updatedAt: new Date(),
      }).where(eq(stripeFinancialEvents.id, preEvent.id));
      return { state: 'ignored' };
    }

    if (preEvent.paymentIntentId == null) {
      // A quarantined row that somehow re-entered the apply path (e.g. an
      // operator reset its status). It can never bind to a payment mapping.
      await db.update(stripeFinancialEvents).set({
        status: 'blocked', attemptCount: preEvent.attemptCount + 1,
        lastError: 'Event has no PaymentIntent binding', lastAttemptAt: new Date(), nextAttemptAt: null,
        processedAt: new Date(), updatedAt: new Date(),
      }).where(eq(stripeFinancialEvents.id, preEvent.id));
      return { state: 'blocked' };
    }

    const mappings = await db.select().from(invoiceStripePayments).where(and(
      eq(invoiceStripePayments.stripeAccountId, preEvent.stripeAccountId),
      eq(invoiceStripePayments.stripePaymentIntentId, preEvent.paymentIntentId),
    )).limit(2);
    if (mappings.length === 0) {
      await db.update(stripeFinancialEvents).set(pendingRetryUpdate(preEvent, 'payment_mapping_not_ready'))
        .where(eq(stripeFinancialEvents.id, preEvent.id));
      return { state: 'pending' };
    }
    if (mappings.length !== 1) {
      await db.update(stripeFinancialEvents).set({
        status: 'blocked', attemptCount: preEvent.attemptCount + 1,
        lastError: 'ambiguous_payment_mapping', lastAttemptAt: new Date(), nextAttemptAt: null,
        processedAt: new Date(), updatedAt: new Date(),
      }).where(eq(stripeFinancialEvents.id, preEvent.id));
      return { state: 'blocked' };
    }

    const discovery = mappings[0]!;
    const [invoice] = await db.select().from(invoices)
      .where(eq(invoices.id, discovery.invoiceId)).limit(1).for('update');
    if (!invoice) throw new Error(`Invoice ${discovery.invoiceId} not found`);
    const [mapping] = await db.select().from(invoiceStripePayments)
      .where(eq(invoiceStripePayments.id, discovery.id)).limit(1).for('update');
    const [event] = await db.select().from(stripeFinancialEvents)
      .where(eq(stripeFinancialEvents.id, preEvent.id)).limit(1).for('update');
    if (!mapping || !event) throw new Error('Stripe reconciliation state disappeared under lock');
    if (event.status === 'applied' || event.status === 'ignored') return { state: 'already_processed' };

    const [currentConnection] = await db.select({ id: stripeConnectAccounts.id })
      .from(stripeConnectAccounts).where(and(
        eq(stripeConnectAccounts.id, event.stripeConnectionId),
        eq(stripeConnectAccounts.partnerId, event.partnerId),
        eq(stripeConnectAccounts.stripeAccountId, event.stripeAccountId),
        eq(stripeConnectAccounts.livemode, event.livemode),
      )).limit(1);
    if (!currentConnection) {
      await db.update(stripeFinancialEvents).set({
        status: 'blocked', attemptCount: event.attemptCount + 1,
        lastError: 'connection_binding_stale', lastAttemptAt: new Date(), nextAttemptAt: null,
        processedAt: new Date(), updatedAt: new Date(),
      }).where(eq(stripeFinancialEvents.id, event.id));
      return { state: 'blocked' };
    }

    if (invoice.partnerId !== event.partnerId || mapping.stripeAccountId !== event.stripeAccountId) {
      await db.update(stripeFinancialEvents).set({
        status: 'blocked', attemptCount: event.attemptCount + 1,
        lastError: 'partner_or_account_binding_mismatch', lastAttemptAt: new Date(), nextAttemptAt: null,
        processedAt: new Date(), updatedAt: new Date(),
      }).where(eq(stripeFinancialEvents.id, event.id));
      return { state: 'blocked' };
    }
    if (mapping.currency.toUpperCase() !== event.currency.toUpperCase()) {
      await db.update(stripeFinancialEvents).set({
        status: 'blocked', attemptCount: event.attemptCount + 1,
        lastError: 'currency_mismatch', lastAttemptAt: new Date(), nextAttemptAt: null,
        processedAt: new Date(), updatedAt: new Date(),
      }).where(eq(stripeFinancialEvents.id, event.id));
      return { state: 'blocked' };
    }

    const principalMinor = toMinorUnits(mapping.amount, mapping.currency);
    const feeMinor = toMinorUnits(mapping.feeAmount ?? '0.00', mapping.currency);
    const originalMinor = principalMinor + feeMinor;
    const eventChargeMinor = event.chargeAmountMinor == null ? null : Number(event.chargeAmountMinor);
    if (eventChargeMinor != null && eventChargeMinor !== originalMinor) {
      await db.update(stripeFinancialEvents).set({
        status: 'blocked', attemptCount: event.attemptCount + 1,
        lastError: 'charge_amount_mismatch', lastAttemptAt: new Date(), nextAttemptAt: null,
        processedAt: new Date(), updatedAt: new Date(),
      }).where(eq(stripeFinancialEvents.id, event.id));
      return { state: 'blocked' };
    }

    if(mapping.source==='autopay' && !mapping.invoicePaymentId && !mapping.paymentReceivedAt){
      const [attempt]=await db.select().from(invoiceCollectionAttempts)
        .where(eq(invoiceCollectionAttempts.invoiceStripePaymentId,mapping.id)).limit(1).for('update');
      const refunded=event.refundedAmountMinor===null?null:Number(event.refundedAmountMinor);
      if(attempt?.state==='unapplied' && refunded===originalMinor && event.eventType==='charge.refunded'){
        await db.update(invoiceCollectionAttempts).set({state:'canceled',failureCode:'unapplied_refunded',updatedAt:new Date()})
          .where(eq(invoiceCollectionAttempts.id,attempt.id));
        await db.update(invoiceStripePayments).set({status:'refunded',refundedAmountMinor:String(originalMinor),feeReversedAmount:mapping.feeAmount,updatedAt:new Date()})
          .where(eq(invoiceStripePayments.id,mapping.id));
        // The client was charged and is now refunded, with no receipt ever sent: tell them (F5).
        await enqueueRefundNotice(db,mapping.id,{priorRefundedMinor:Number(mapping.refundedAmountMinor ?? 0),refundedMinor:originalMinor,unapplied:true});
        await db.update(stripeFinancialEvents).set({status:'applied',processedAt:new Date(),lastError:null,updatedAt:new Date()})
          .where(eq(stripeFinancialEvents.id,event.id));
        return {state:'applied',invoiceId:invoice.id,orgId:invoice.orgId,partnerId:invoice.partnerId,change:'unchanged'};
      }
    }

    if (!mapping.invoicePaymentId && (mapping.status === 'pending' || mapping.status === 'failed')) {
      await db.update(stripeFinancialEvents).set(pendingRetryUpdate(event, 'payment_capture_not_linked'))
        .where(eq(stripeFinancialEvents.id, event.id));
      return { state: 'pending' };
    }

    const priorRefunded = Number(mapping.refundedAmountMinor);
    const observedRefunded = event.refundedAmountMinor == null ? priorRefunded : Number(event.refundedAmountMinor);
    if (!Number.isSafeInteger(observedRefunded) || observedRefunded < 0 || observedRefunded > originalMinor) {
      await db.update(stripeFinancialEvents).set({
        status: 'blocked', attemptCount: event.attemptCount + 1,
        lastError: 'refund_amount_out_of_bounds', lastAttemptAt: new Date(), nextAttemptAt: null,
        processedAt: new Date(), updatedAt: new Date(),
      }).where(eq(stripeFinancialEvents.id, event.id));
      return { state: 'blocked' };
    }
    const refunded = Math.max(priorRefunded, observedRefunded);

    let disputeWithdrawn = mapping.disputeFundsWithdrawn;
    let disputeAmount = Number(mapping.disputeAmountMinor);
    let disputeCreated = mapping.lastDisputeEventCreated;
    let disputeEventId = mapping.lastDisputeEventId;
    if (disputeEventIsNewer(mapping, event)) {
      const observedDispute = Number(event.disputeAmountMinor ?? 0);
      if (!Number.isSafeInteger(observedDispute) || observedDispute < 0 || observedDispute > originalMinor) {
        await db.update(stripeFinancialEvents).set({
          status: 'blocked', attemptCount: event.attemptCount + 1,
          lastError: 'dispute_amount_out_of_bounds', lastAttemptAt: new Date(), nextAttemptAt: null,
          processedAt: new Date(), updatedAt: new Date(),
        }).where(eq(stripeFinancialEvents.id, event.id));
        return { state: 'blocked' };
      }
      disputeWithdrawn = Boolean(event.disputeFundsWithdrawn);
      disputeAmount = observedDispute;
      disputeCreated = event.providerCreated;
      disputeEventId = event.stripeEventId;
    }

    const reversedGrossMinor = Math.min(originalMinor, refunded + (disputeWithdrawn ? disputeAmount : 0));
    const allocation = allocateReversal({
      principal: mapping.amount, fee: mapping.feeAmount,
      cumulativeReversedGross: fromMinorUnits(reversedGrossMinor, mapping.currency),
    });
    const targetMinor = principalMinor - toMinorUnits(allocation.principalReversed, mapping.currency);
    const nextStatus = refunded >= originalMinor
      ? 'refunded' as const
      : disputeWithdrawn
        ? (targetMinor === 0 ? 'disputed' as const : 'partially_disputed' as const)
        : refunded > 0
          ? 'partially_refunded' as const
          : 'succeeded' as const;

    let paymentId = mapping.invoicePaymentId ?? undefined;
    let accountingDeleteMappingId: string | null = null;
    let accountingPushMappingId: string | null = null;
    let previousMinor = 0;
    let audit: Extract<ApplyResult, { state: 'applied' }>['audit'];
    if (mapping.invoicePaymentId) {
      const [payment] = await db.select().from(invoicePayments)
        .where(eq(invoicePayments.id, mapping.invoicePaymentId)).limit(1).for('update');
      if (!payment) throw new Error('Linked Stripe invoice payment is missing');
      previousMinor = toMinorUnits(payment.amount, mapping.currency);
      if (targetMinor === 0) {
        // Move off succeeded and clear the FK before delete; ON DELETE SET NULL
        // would otherwise violate the non-deferrable succeeded-has-payment CHECK.
        await db.update(invoiceStripePayments).set({
          status: nextStatus, invoicePaymentId: null,
          feeReversedAmount: allocation.feeReversed,
          refundedAmountMinor: refunded.toString(), disputeAmountMinor: disputeAmount.toString(),
          disputeFundsWithdrawn: disputeWithdrawn, lastDisputeEventCreated: disputeCreated,
          lastDisputeEventId: disputeEventId, lastEventAt: new Date(event.providerCreated * 1000), updatedAt: new Date(),
        }).where(eq(invoiceStripePayments.id, mapping.id));
        accountingDeleteMappingId = await requestPaymentDelete(db, payment.id);
        await db.delete(invoicePayments).where(eq(invoicePayments.id, payment.id));
        audit = {
          paymentId: payment.id, amount: payment.amount, method: payment.method,
          recordedBy: payment.recordedBy ?? null, reason: event.eventType,
        };
      } else {
        await db.update(invoicePayments).set({ amount: fromMinorUnits(targetMinor, mapping.currency) })
          .where(eq(invoicePayments.id, payment.id));
        if (targetMinor < previousMinor) {
          // Xero W01 hardening: scope the flag to the partner's ACTIVE
          // connection's mapping. One connection per partner and ON DELETE
          // CASCADE already make a cross-connection match impossible; this
          // makes it impossible by predicate too, instead of by schema
          // accident. Fix round 1: use the non-decrypting id+provider lookup
          // — this runs inside the money transaction, and a rotated/retired
          // encryption key must never abort a Stripe refund reconcile. The
          // provider labels the instruction (Xero W01 Task 9).
          const activeConn = await resolveActiveConnectionRef(db, invoice.partnerId);
          if (activeConn) {
            await db.update(accountingEntityMappings).set({
              syncStatus: 'error',
              lastError: partialRefundDivergenceMessage(
                fromMinorUnits(principalMinor - targetMinor, mapping.currency),
                accountingProviderDisplayName(activeConn.provider),
              ),
              updatedAt: new Date(),
            }).where(and(
              eq(accountingEntityMappings.integrationId, activeConn.id),
              eq(accountingEntityMappings.partnerId, invoice.partnerId),
              eq(accountingEntityMappings.breezeEntityType, 'payment'),
              eq(accountingEntityMappings.breezeEntityId, payment.id),
              eq(accountingEntityMappings.breezeOrigin, true),
              isNotNull(accountingEntityMappings.remoteEntityId),
            ));
          }
        }
      }
    } else if (targetMinor > 0) {
      const [payment] = await db.insert(invoicePayments).values({
        invoiceId: mapping.invoiceId, orgId: mapping.orgId,
        amount: fromMinorUnits(targetMinor, mapping.currency), method: mapping.paymentMethodType === 'us_bank_account' ? 'ach_debit' : 'card',
        reference: mapping.stripePaymentIntentId,
        receivedAt: onlinePaymentDay(mapping.paymentReceivedAt ?? mapping.createdAt.toISOString().slice(0, 10), invoice.issueDate),
        recordedBy: null, note: 'Restored after Stripe dispute resolution',
      }).returning();
      if (!payment) throw new Error('Failed to restore Stripe invoice payment');
      paymentId = payment.id;
      accountingPushMappingId = await requestPaymentPush(db, {
        invoicePaymentId: payment.id,
        invoiceId: mapping.invoiceId,
        partnerId: invoice.partnerId,
      });
    }

    if (!(mapping.invoicePaymentId && targetMinor === 0)) {
      await db.update(invoiceStripePayments).set({
        status: nextStatus, invoicePaymentId: paymentId ?? null,
        feeReversedAmount: allocation.feeReversed,
        refundedAmountMinor: refunded.toString(), disputeAmountMinor: disputeAmount.toString(),
        disputeFundsWithdrawn: disputeWithdrawn, lastDisputeEventCreated: disputeCreated,
        lastDisputeEventId: disputeEventId, lastEventAt: new Date(event.providerCreated * 1000), updatedAt: new Date(),
      }).where(eq(invoiceStripePayments.id, mapping.id));
    }

    await recomputeInvoiceStatus(mapping.invoiceId);
    // #3792: a refund is its own record, not only a smaller or deleted payment.
    // One row per applied event that raised the refunded high-water mark of a
    // capture that had been applied to the invoice (the autopay "unapplied"
    // refund returned above and never credited it). The principal is the
    // refund-only allocation, so a dispute on the same charge never counts as
    // refunded money.
    if (refunded > priorRefunded && (mapping.paymentCapturedAt !== null || mapping.paymentReceivedAt !== null)) {
      const refundPrincipal = (grossMinor: number) => toMinorUnits(allocateReversal({
        principal: mapping.amount, fee: mapping.feeAmount,
        cumulativeReversedGross: fromMinorUnits(Math.min(originalMinor, grossMinor), mapping.currency),
      }).principalReversed, mapping.currency);
      const deltaGross = refunded - priorRefunded;
      // The event's refund lookup is attributed only when it is exactly this
      // delta — a cumulative jump can cover several refunds.
      let attributed = event.refundId != null && event.refundAmountMinor != null
        && Number(event.refundAmountMinor) === deltaGross;
      if (attributed) {
        // Two equal refunds in the same second can both look "newest" to the
        // lookup; an id already on record is never attributed twice.
        const [taken] = await db.select({ id: invoiceRefunds.id }).from(invoiceRefunds)
          .where(eq(invoiceRefunds.stripeRefundId, event.refundId!)).limit(1);
        if (taken) attributed = false;
      }
      await db.insert(invoiceRefunds).values({
        orgId: mapping.orgId, invoiceId: mapping.invoiceId, invoiceStripePaymentId: mapping.id,
        amount: fromMinorUnits(Math.max(0, refundPrincipal(refunded) - refundPrincipal(priorRefunded)), mapping.currency),
        grossAmountMinor: deltaGross.toString(), currencyCode: mapping.currency.toUpperCase(),
        reason: attributed ? event.refundReason : null, stripeRefundId: attributed ? event.refundId : null,
        stripeChargeId: event.chargeId, stripeEventId: event.stripeEventId,
      }).onConflictDoNothing();
    }
    // #3792 decision (2026-12-04): a FULL refund puts the invoice in the
    // terminal `refunded` state — never payable again; nothing reopens it.
    // markInvoiceRefunded judges "full" on the whole invoice (no payment left,
    // refunded captures cover the total, no dispute that could be restored).
    // Anything less falls through to recomputeInvoiceStatus above: reduced
    // payment, partially paid or reopened — today's partial-refund behaviour.
    if (nextStatus === 'refunded' && invoice.status !== 'refunded' && await markInvoiceRefunded(mapping.invoiceId)) {
      // Any Checkout session still open on the invoice is a charge waiting to
      // happen against a closed invoice. Same transaction-bound intent the
      // capture path stamps; the sweep makes the provider call.
      await markSiblingRevocationIntentInTx(mapping.invoiceId, mapping.stripeObjectId, db);
    }
    // A won dispute (or reinstated funds) leaves nothing reversed: the schedule must stop
    // reporting payment_reversed for this payment (#7897).
    if (mapping.source === 'autopay' && nextStatus === 'succeeded' && mapping.status !== 'succeeded') {
      const [attempt] = await db.select({ scheduleId: invoiceCollectionAttempts.scheduleId }).from(invoiceCollectionAttempts)
        .where(eq(invoiceCollectionAttempts.invoiceStripePaymentId, mapping.id)).limit(1);
      if (attempt?.scheduleId) await db.update(invoiceAutopaySchedules).set({ stateReason: null })
        .where(and(eq(invoiceAutopaySchedules.id, attempt.scheduleId), eq(invoiceAutopaySchedules.stateReason, 'payment_reversed')));
    }
    // D-20: tell the client about money sent back to them, with the balance this left.
    if (refunded > priorRefunded) await enqueueRefundNotice(db, mapping.id, { priorRefundedMinor: priorRefunded, refundedMinor: refunded });
    let returnAttention: Extract<ApplyResult,{state:'applied'}>['returnAttention'];
    let disputeAttention: AutopayStaffNotice | undefined;
    const achAutopayReturn = mapping.source === 'autopay' && mapping.paymentMethodType === 'us_bank_account';
    if (achAutopayReturn && event.disputeFundsWithdrawn === true && targetMinor < previousMinor) {
      if (bankReturn?.mappingId !== mapping.id) throw new Error('Returned payment details missing');
      const [attempt] = await db.select().from(invoiceCollectionAttempts)
        .where(eq(invoiceCollectionAttempts.invoiceStripePaymentId,mapping.id)).limit(1).for('update');
      if (!attempt) throw new Error('Returned autopay mapping has no attempt');
      // Merges clear paymentMethodId. Never reacquire collection authority from history.
      if (attempt.paymentMethodId && bankReturn?.mappingId === mapping.id
        && (bankReturn.failureClass === 'hard' || bankReturn.failureClass === 'revoked')) {
        const [method] = await db.select().from(orgPaymentMethods)
          .where(and(eq(orgPaymentMethods.id, attempt.paymentMethodId), eq(orgPaymentMethods.orgId, invoice.orgId))).limit(1);
        if (method) await markPaymentMethodUnusable(db, method.id, bankReturn.code ?? 'bank_return_unknown');
      }
      const returnIdentity = `${mapping.id}:${event.disputeId ?? event.stripeEventId}`;
      await enqueueAttemptNotice(db,attempt.id,'returned',returnIdentity);
      if (attempt.scheduleId) await db.update(invoiceAutopaySchedules).set({stateReason:'payment_reversed',nextAttemptAt:null})
        .where(eq(invoiceAutopaySchedules.id,attempt.scheduleId));
      returnAttention = {partnerId:invoice.partnerId,orgId:invoice.orgId,invoiceId:invoice.id,
        attemptId:attempt.id,returnIdentity,event:'payment.ach_returned'};
      await enqueueAutopayStaffNotifications(db,{...returnAttention,dedupeKey:`autopay:${attempt.id}:payment.ach_returned:${returnIdentity}`,
        message:'A bank payment was returned. The invoice balance has reopened.'});
    } else if (event.disputeFundsWithdrawn === true && targetMinor < previousMinor) {
      // #7897: a card (or pay-link) dispute withdrew funds and reopened the invoice. Staff hear
      // it, as they do an ACH return. The client opened the dispute with their bank, so no client email.
      disputeAttention = { partnerId: invoice.partnerId, orgId: invoice.orgId, invoiceId: invoice.id, event: 'payment.disputed',
        dedupeKey: `payment:${mapping.id}:disputed:${event.disputeId ?? event.stripeEventId}`,
        // The staff renderer names the invoice by number (P-17); no ids in the message.
        message: `A payment was disputed. Stripe withdrew ${mapping.currency} ${fromMinorUnits(disputeAmount, mapping.currency)} and the invoice balance has reopened. Respond to the dispute in Stripe.` };
      await enqueueAutopayStaffNotifications(db, disputeAttention);
    }
    await db.update(stripeFinancialEvents).set({
      status: 'applied', attemptCount: event.attemptCount + 1, lastError: null,
      lastAttemptAt: new Date(), nextAttemptAt: null, processedAt: new Date(), updatedAt: new Date(),
    }).where(eq(stripeFinancialEvents.id, event.id));
    return {
      state: 'applied', invoiceId: mapping.invoiceId, orgId: mapping.orgId,
      partnerId: invoice.partnerId, paymentId,
      change: targetMinor < previousMinor ? 'reduced' : targetMinor > previousMinor ? 'restored' : 'unchanged',
      returnAttention,
      disputeAttention,
      accountingDeleteMappingId,
      accountingPushMappingId,
      audit,
    };
  });

  if (outcome.state === 'applied') {
    if (outcome.returnAttention) {
      try { await notifyPaymentAttention(outcome.returnAttention); }
      catch (error) {
        reportCollectionError(error,{invoice_id:outcome.invoiceId,org_id:outcome.returnAttention.orgId,
          attempt_id:outcome.returnAttention.attemptId,return_identity:outcome.returnAttention.returnIdentity,autopay_phase:'return_staff_email'});
      }
    }
    if (outcome.disputeAttention) {
      try { await sendAutopayStaffEmail(outcome.disputeAttention); }
      catch (error) {
        reportCollectionError(error,{invoice_id:outcome.invoiceId,org_id:outcome.orgId,autopay_phase:'dispute_staff_email'});
      }
    }
    if (outcome.accountingDeleteMappingId) {
      try {
        await enqueueAccountingPaymentDelete(outcome.accountingDeleteMappingId, outcome.partnerId);
      } catch (err) {
        console.error('[stripeReversalState] payment delete enqueue failed after commit', err);
      }
    }
    if (outcome.accountingPushMappingId) {
      try {
        await enqueueAccountingPaymentPush(outcome.accountingPushMappingId, outcome.partnerId);
      } catch (err) {
        console.error('[stripeReversalState] payment push enqueue failed after commit', err);
      }
    }
    if (outcome.audit) {
      try {
        await writeAuditEventAsync(requestLikeFromSnapshot({}), {
          orgId: outcome.orgId, action: 'invoice.payment.voided', resourceType: 'invoice_payment',
          resourceId: outcome.audit.paymentId, actorType: 'system', actorId: null, result: 'success',
          details: {
            amount: outcome.audit.amount, method: outcome.audit.method,
            recordedBy: outcome.audit.recordedBy, invoiceId: outcome.invoiceId,
            reason: outcome.audit.reason,
          },
        });
      } catch (err) {
        console.error('[stripeReversalState] failed to write payment reversal audit', err);
      }
    }
    if (outcome.paymentId && outcome.change !== 'unchanged') {
      await emitInvoiceEvent({
        type: outcome.change === 'reduced' ? 'payment.voided' : 'payment.recorded',
        invoiceId: outcome.invoiceId, orgId: outcome.orgId, partnerId: outcome.partnerId,
        paymentId: outcome.paymentId,
      });
    }
  }
  return outcome;
}

/** Retry pre-link/transient inbox rows in provider order. */
export async function processPendingStripeFinancialEvents(limit = 200): Promise<number> {
  const pending = await withSystemDbAccessContext(() => db.select({ id: stripeFinancialEvents.stripeEventId })
    .from(stripeFinancialEvents)
    .where(and(
      inArray(stripeFinancialEvents.status, ['pending']),
      or(like(stripeFinancialEvents.eventType, 'charge.%'), like(stripeFinancialEvents.eventType, 'payment_intent.%')),
      // Fresh next_attempt_at values come from PostgreSQL's DEFAULT NOW(). Use
      // that same clock for eligibility: an application host a few milliseconds
      // behind the database must not hide a newly durable reversal until the
      // next ten-minute sweep. Later retry deadlines remain absolute instants.
      or(isNull(stripeFinancialEvents.nextAttemptAt), sql`${stripeFinancialEvents.nextAttemptAt} <= NOW()`),
    ))
    .orderBy(asc(stripeFinancialEvents.nextAttemptAt), asc(stripeFinancialEvents.providerCreated), asc(stripeFinancialEvents.createdAt))
    .limit(limit));
  let applied = 0;
  for (const row of pending) {
    try {
      const result = await applyStripeFinancialEvent(row.id);
      if (result.state === 'applied') applied += 1;
    } catch (err) {
      console.error('[stripeReversalState] pending event apply failed', {
        eventId: row.id, message: err instanceof Error ? err.message : String(err),
      });
      await withSystemDbAccessContext(async () => {
        const [event] = await db.select().from(stripeFinancialEvents)
          .where(and(eq(stripeFinancialEvents.stripeEventId, row.id), eq(stripeFinancialEvents.status, 'pending')))
          .limit(1).for('update');
        if (event) {
          await db.update(stripeFinancialEvents)
            .set(pendingRetryUpdate(event, 'apply_error'))
            .where(eq(stripeFinancialEvents.id, event.id));
        }
      });
    }
  }
  return applied;
}

export async function processPendingStripeFinancialEventsForPayment(
  stripeAccountId: string,
  paymentIntentId: string,
): Promise<number> {
  const pending = await withSystemDbAccessContext(() => db.select({ id: stripeFinancialEvents.stripeEventId })
    .from(stripeFinancialEvents).where(and(
      eq(stripeFinancialEvents.status, 'pending'),
      like(stripeFinancialEvents.eventType, 'charge.%'),
      eq(stripeFinancialEvents.stripeAccountId, stripeAccountId),
      eq(stripeFinancialEvents.paymentIntentId, paymentIntentId),
    )).orderBy(asc(stripeFinancialEvents.providerCreated), asc(stripeFinancialEvents.createdAt)));
  let applied = 0;
  for (const row of pending) {
    const result = await applyStripeFinancialEvent(row.id);
    if (result.state === 'applied') applied += 1;
  }
  return applied;
}

async function applyPaymentIntentInboxEvent(stripeEventId:string):Promise<ApplyResult|null> {
  const admission = await withSystemDbAccessContext(async()=>{
    const [event]=await db.select().from(stripeFinancialEvents)
      .where(eq(stripeFinancialEvents.stripeEventId,stripeEventId)).limit(1);
    if (!event || !event.eventType.startsWith('payment_intent.')) return null;
    if (event.status === 'applied' || event.status === 'ignored') return {done:true as const};
    if (event.status !== 'pending') return {blocked:true as const};
    const rows=await db.select({attempt:invoiceCollectionAttempts,mapping:invoiceStripePayments,invoice:invoices})
      .from(invoiceStripePayments).innerJoin(invoiceCollectionAttempts,
        eq(invoiceCollectionAttempts.invoiceStripePaymentId,invoiceStripePayments.id))
      .innerJoin(invoices,eq(invoices.id,invoiceStripePayments.invoiceId)).where(and(
        eq(invoiceStripePayments.stripeAccountId,event.stripeAccountId),
        eq(invoiceStripePayments.stripeObjectType,'payment_intent'),
        eq(invoiceStripePayments.stripeObjectId,event.paymentIntentId!),
      )).limit(2);
    if (!rows.length) {
      await db.update(stripeFinancialEvents).set(pendingRetryUpdate(event,'payment_mapping_not_ready'))
        .where(and(eq(stripeFinancialEvents.id,event.id),eq(stripeFinancialEvents.status,'pending')));
      return {pending:true as const};
    }
    const row=rows[0]!;
    if (rows.length !== 1 || row.invoice.partnerId !== event.partnerId
      || row.attempt.invoiceId !== row.invoice.id || row.attempt.orgId !== row.invoice.orgId
      || row.mapping.orgId !== row.invoice.orgId || row.mapping.currency !== event.currency
      || row.attempt.stripePaymentIntentId !== event.paymentIntentId) throw new Error('PI inbox binding mismatch');
    return {event,row};
  });
  if (!admission) return null;
  if ('done' in admission) return {state:'already_processed'};
  if ('blocked' in admission) return {state:'blocked'};
  if ('pending' in admission) return {state:'pending'};
  await applyAttemptOutcome(admission.event.partnerId,admission.row.attempt.id);
  await withSystemDbAccessContext(()=>db.update(stripeFinancialEvents).set({status:'applied',
    processedAt:new Date(),nextAttemptAt:null,lastError:null,updatedAt:new Date()})
    .where(and(eq(stripeFinancialEvents.id,admission.event.id),eq(stripeFinancialEvents.status,'pending'))));
  return {state:'applied',invoiceId:admission.row.invoice.id,orgId:admission.row.invoice.orgId,
    partnerId:admission.event.partnerId,change:'unchanged'};
}
