/**
 * #3792: a full refund puts the invoice in a terminal `refunded` state.
 *
 * Real PostgreSQL: the terminal guarantees are database triggers as well as
 * application checks, and the double-settle races only exist under real row
 * locks. Stripe itself is never contacted; provider events are synthetic.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import {
  invoicePayments, invoiceRefunds, invoices, invoiceStripePayments, organizations, partners,
  stripeConnectAccounts, users,
} from '../../db/schema';

vi.mock('../../services/invoiceEvents', () => ({ emitInvoiceEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../services/auditEvents', () => ({
  writeAuditEventAsync: vi.fn().mockResolvedValue(undefined),
  requestLikeFromSnapshot: () => ({ req: { header: () => undefined } }),
}));
vi.mock('../../jobs/invoiceWorker', () => ({ enqueueInvoicePdfRender: vi.fn().mockResolvedValue(undefined) }));

import * as invoiceService from '../../services/invoiceService';
import { recordStripePayment } from '../../services/stripeReconcile';
import { ingestStripeFinancialEvent } from '../../services/stripeReversalState';
import type { InvoiceActor } from '../../services/invoiceTypes';
import { replayMigration } from './replayMigration';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

async function seed(invoiceAmount = 100) {
  const fixture = await withSystemDbAccessContext(async () => {
    const suffix = Math.random().toString(36).slice(2, 9);
    const [partner] = await db.insert(partners).values({
      name: `Refund terminal ${suffix}`, slug: `refund-terminal-${suffix}`,
      type: 'msp', plan: 'pro', status: 'active',
    }).returning({ id: partners.id });
    const [org] = await db.insert(organizations).values({
      partnerId: partner!.id, name: `Org ${suffix}`, slug: `org-${suffix}`, currencyCode: 'USD',
    }).returning({ id: organizations.id });
    const [user] = await db.insert(users).values({
      partnerId: partner!.id, orgId: org!.id, email: `refund-${suffix}@example.test`,
      name: 'Refund tester', status: 'active',
    }).returning({ id: users.id });
    await db.insert(stripeConnectAccounts).values({
      partnerId: partner!.id, stripeAccountId: `acct_${suffix}`,
      apiKey: 'enc:synthetic', keyLast4: 'test', livemode: false,
    });
    return { partnerId: partner!.id, orgId: org!.id, userId: user!.id, accountId: `acct_${suffix}` };
  });
  const actor: InvoiceActor = { userId: fixture.userId, partnerId: fixture.partnerId, accessibleOrgIds: [fixture.orgId] };
  const draft = await withSystemDbAccessContext(() => invoiceService.createManualInvoice({ orgId: fixture.orgId }, actor));
  await withSystemDbAccessContext(() => invoiceService.addManualLine(draft.id, {
    description: 'Synthetic service', quantity: 1, unitPrice: invoiceAmount, taxable: false,
  }, actor));
  const invoice = await withSystemDbAccessContext(() => invoiceService.issueInvoice(draft.id, actor));
  return { ...fixture, actor, invoiceId: invoice.id };
}

type Fixture = Awaited<ReturnType<typeof seed>>;

/** A pending Checkout mapping for `amount` on the fixture's invoice. */
async function addSession(f: Fixture, key: string, amount = '100.00') {
  await withSystemDbAccessContext(() => db.insert(invoiceStripePayments).values({
    orgId: f.orgId, invoiceId: f.invoiceId, stripeAccountId: f.accountId,
    stripeObjectType: 'checkout_session', stripeObjectId: `cs_${key}_${f.invoiceId}`,
    stripePaymentIntentId: `pi_${key}_${f.invoiceId}`, amount, currency: 'USD', status: 'pending',
  }));
  return { sessionId: `cs_${key}_${f.invoiceId}`, paymentIntentId: `pi_${key}_${f.invoiceId}` };
}

function capture(f: Fixture, s: { sessionId: string; paymentIntentId: string }, amount = '100.00') {
  return recordStripePayment({
    stripeObjectId: s.sessionId, stripePaymentIntentId: s.paymentIntentId,
    stripeAccountId: f.accountId, amount, currency: 'USD', receivedAt: '2026-12-01',
  });
}

function refund(f: Fixture, s: { paymentIntentId: string }, refundedAmountMinor: number, overrides: Record<string, unknown> = {}) {
  return ingestStripeFinancialEvent({
    partnerId: f.partnerId, stripeAccountId: f.accountId,
    stripeEventId: `evt_${Math.random().toString(36).slice(2, 10)}`,
    eventType: 'charge.refunded', livemode: false, providerCreated: 1_790_000_000,
    paymentIntentId: s.paymentIntentId, chargeId: `ch_${s.paymentIntentId}`,
    currency: 'USD', chargeAmountMinor: 10_000, refundedAmountMinor,
    ...overrides,
  });
}

const readInvoice = (id: string) => withSystemDbAccessContext(async () =>
  (await db.select().from(invoices).where(eq(invoices.id, id)))[0]!);
const readPayments = (id: string) => withSystemDbAccessContext(() =>
  db.select().from(invoicePayments).where(eq(invoicePayments.invoiceId, id)));
const readRefunds = (id: string) => withSystemDbAccessContext(() =>
  db.select().from(invoiceRefunds).where(eq(invoiceRefunds.invoiceId, id)));

/** Postgres error code of a rejected promise (drizzle wraps the driver error in `cause`). */
async function pgCode(p: Promise<unknown>): Promise<string | undefined> {
  try { await p; return undefined; } catch (err) {
    const e = err as { code?: string; cause?: { code?: string } };
    return e.cause?.code ?? e.code;
  }
}

describe('#3792 refunded is a terminal invoice state (real PostgreSQL)', () => {
  beforeEach(() => vi.clearAllMocks());

  runDb('a full refund makes the invoice refunded, records the refund, and leaves nothing payable', async () => {
    const f = await seed();
    const s = await addSession(f, 'a');
    await capture(f, s);
    expect((await readInvoice(f.invoiceId)).status).toBe('paid');

    await refund(f, s, 10_000, { stripeEventId: `evt_full_${f.invoiceId}`, refundId: 're_full_1', refundReason: 'requested_by_customer', refundAmountMinor: 10_000 });

    const inv = await readInvoice(f.invoiceId);
    expect(inv).toMatchObject({ status: 'refunded', amountPaid: '0.00', balance: '0.00', paidAt: null });
    expect(await readPayments(f.invoiceId)).toHaveLength(0);
    const refunds = await readRefunds(f.invoiceId);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({
      orgId: f.orgId, amount: '100.00', currencyCode: 'USD',
      stripeEventId: `evt_full_${f.invoiceId}`, stripeRefundId: 're_full_1', reason: 'requested_by_customer',
    });
  });

  runDb('a partial refund keeps today\'s behaviour: reduced payment, partially paid, refund recorded', async () => {
    const f = await seed();
    const s = await addSession(f, 'a');
    await capture(f, s);
    await refund(f, s, 4_000);
    expect(await readInvoice(f.invoiceId)).toMatchObject({ status: 'partially_paid', amountPaid: '60.00', balance: '40.00' });
    const refunds = await readRefunds(f.invoiceId);
    expect(refunds.map((r) => r.amount)).toEqual(['40.00']);

    // The remainder refunded later completes the full refund.
    await refund(f, s, 10_000);
    expect(await readInvoice(f.invoiceId)).toMatchObject({ status: 'refunded', balance: '0.00' });
    expect((await readRefunds(f.invoiceId)).map((r) => r.amount).sort()).toEqual(['40.00', '60.00']);
  });

  runDb('a redelivered refund event records the refund once', async () => {
    const f = await seed();
    const s = await addSession(f, 'a');
    await capture(f, s);
    const event = { stripeEventId: `evt_dup_${f.invoiceId}` };
    await refund(f, s, 10_000, event);
    await refund(f, s, 10_000, event);
    expect(await readRefunds(f.invoiceId)).toHaveLength(1);
  });

  runDb('settle replay after the refund records nothing and the invoice stays refunded', async () => {
    const f = await seed();
    const s = await addSession(f, 'a');
    await capture(f, s);
    await refund(f, s, 10_000);
    await capture(f, s);
    expect(await readPayments(f.invoiceId)).toHaveLength(0);
    expect((await readInvoice(f.invoiceId)).status).toBe('refunded');
  });

  runDb('a second Checkout session captured after the refund is refused, not applied', async () => {
    const f = await seed();
    const first = await addSession(f, 'a');
    const second = await addSession(f, 'b');
    await capture(f, first);
    await refund(f, first, 10_000);
    await capture(f, second);
    expect(await readPayments(f.invoiceId)).toHaveLength(0);
    expect((await readInvoice(f.invoiceId)).status).toBe('refunded');
    const [mapping] = await withSystemDbAccessContext(() => db.select().from(invoiceStripePayments)
      .where(eq(invoiceStripePayments.stripeObjectId, second.sessionId)));
    expect(mapping).toMatchObject({ status: 'failed', invoicePaymentId: null });
  });

  runDb('manual payment, void and recompute cannot move a refunded invoice', async () => {
    const f = await seed();
    const s = await addSession(f, 'a');
    await capture(f, s);
    await refund(f, s, 10_000);

    await expect(withSystemDbAccessContext(() => invoiceService.recordPayment(f.invoiceId, {
      amount: 100, method: 'other', receivedAt: '2026-12-02', reference: 'after-refund',
    }, f.actor))).rejects.toMatchObject({ status: 409, code: 'INVOICE_REFUNDED' });
    await expect(withSystemDbAccessContext(() => invoiceService.voidInvoice(f.invoiceId, 'after refund', {}, f.actor)))
      .rejects.toMatchObject({ status: 409, code: 'INVOICE_REFUNDED' });
    await withSystemDbAccessContext(() => invoiceService.recomputeInvoiceStatus(f.invoiceId));
    expect(await readInvoice(f.invoiceId)).toMatchObject({ status: 'refunded', balance: '0.00' });
  });

  runDb('concurrent duplicate deliveries of one capture settle exactly once', async () => {
    const f = await seed();
    const s = await addSession(f, 'a');
    await Promise.all([capture(f, s), capture(f, s), capture(f, s)]);
    const payments = await readPayments(f.invoiceId);
    expect(payments).toHaveLength(1);
    expect(await readInvoice(f.invoiceId)).toMatchObject({ status: 'paid', amountPaid: '100.00', balance: '0.00' });
  });

  runDb('a full refund racing a second session capture never leaves the refunded invoice settled again', async () => {
    const f = await seed();
    const first = await addSession(f, 'a');
    const second = await addSession(f, 'b');
    await capture(f, first);
    // Either order is legal. Second-first: the second capture is an overpayment of
    // a paid invoice and is refused. Refund-first: the invoice is refunded and the
    // capture is refused. No interleaving may record the second payment.
    await Promise.allSettled([refund(f, first, 10_000), capture(f, second), capture(f, second)]);
    expect(await readPayments(f.invoiceId)).toHaveLength(0);
    expect(await readInvoice(f.invoiceId)).toMatchObject({ status: 'refunded', amountPaid: '0.00', balance: '0.00' });
  });

  runDb('database guards reject leaving refunded, paying a refunded invoice, and re-settling a refunded mapping', async () => {
    const f = await seed();
    const s = await addSession(f, 'a');
    await capture(f, s);
    await refund(f, s, 10_000);

    expect(await pgCode(withSystemDbAccessContext(() => db.execute(sql`
      UPDATE invoices SET status = 'sent' WHERE id = ${f.invoiceId}`)))).toBe('23514');
    expect(await pgCode(withSystemDbAccessContext(() => db.execute(sql`
      INSERT INTO invoice_payments (invoice_id, org_id, amount, method, received_at)
      VALUES (${f.invoiceId}, ${f.orgId}, 10.00, 'other', '2026-12-03')`)))).toBe('23514');
    expect(await pgCode(withSystemDbAccessContext(() => db.execute(sql`
      UPDATE invoice_stripe_payments SET status = 'succeeded'
      WHERE stripe_object_id = ${s.sessionId}`)))).toBe('23514');

    // Untouched by the rejected writes.
    expect(await readInvoice(f.invoiceId)).toMatchObject({ status: 'refunded' });
    expect(await readPayments(f.invoiceId)).toHaveLength(0);
  });

  runDb('a refunded invoice can still be erased with its org (the guards do not block deletion)', async () => {
    const f = await seed();
    const s = await addSession(f, 'a');
    await capture(f, s);
    await refund(f, s, 10_000);
    await withSystemDbAccessContext(() => db.delete(invoices).where(eq(invoices.id, f.invoiceId)));
    expect(await readRefunds(f.invoiceId)).toHaveLength(0);
  });

  runDb('the backfill marks a pre-release fully refunded invoice refunded and is idempotent; a disputed one stays payable', async () => {
    // Pre-#3792 state: the full refund deleted the payment and the invoice fell
    // back to `sent` with no refund record. Rebuild it from a real capture.
    const asBefore = async () => {
      const f = await seed();
      const s = await addSession(f, 'a');
      await capture(f, s);
      await withSystemDbAccessContext(async () => {
        await db.update(invoiceStripePayments).set({ status: 'refunded', invoicePaymentId: null, refundedAmountMinor: '10000' })
          .where(eq(invoiceStripePayments.stripeObjectId, s.sessionId));
        await db.delete(invoicePayments).where(eq(invoicePayments.invoiceId, f.invoiceId));
        await db.update(invoices).set({ status: 'sent', amountPaid: '0.00', balance: '100.00', paidAt: null })
          .where(eq(invoices.id, f.invoiceId));
      });
      return f;
    };
    const refundedBefore = await asBefore();
    const disputedSibling = await asBefore();
    // A refunded $30 deposit on the $100 invoice: refunds do not cover the total.
    const depositOnly = await seed();
    const dep = await addSession(depositOnly, 'd', '30.00');
    await capture(depositOnly, dep, '30.00');
    await withSystemDbAccessContext(async () => {
      await db.update(invoiceStripePayments).set({ status: 'refunded', invoicePaymentId: null, refundedAmountMinor: '3000' })
        .where(eq(invoiceStripePayments.stripeObjectId, dep.sessionId));
      await db.delete(invoicePayments).where(eq(invoicePayments.invoiceId, depositOnly.invoiceId));
      await db.update(invoices).set({ status: 'sent', amountPaid: '0.00', balance: '100.00', paidAt: null })
        .where(eq(invoices.id, depositOnly.invoiceId));
    });
    await addSession(disputedSibling, 'b');
    await withSystemDbAccessContext(() => db.update(invoiceStripePayments).set({ status: 'disputed' })
      .where(eq(invoiceStripePayments.stripeObjectId, `cs_b_${disputedSibling.invoiceId}`)));

    await replayMigration('2027-02-10-100510-invoice-refunds-terminal-guards.sql');
    await replayMigration('2027-02-10-100510-invoice-refunds-terminal-guards.sql');

    expect(await readInvoice(refundedBefore.invoiceId)).toMatchObject({ status: 'refunded', balance: '0.00', amountPaid: '0.00' });
    const history = await readRefunds(refundedBefore.invoiceId);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ amount: '100.00', grossAmountMinor: '10000', currencyCode: 'USD', stripeEventId: null });
    // A dispute on the invoice could still be won and restored: not terminal.
    expect(await readInvoice(disputedSibling.invoiceId)).toMatchObject({ status: 'sent', balance: '100.00' });
    expect(await readRefunds(disputedSibling.invoiceId)).toHaveLength(1);
    expect(await readInvoice(depositOnly.invoiceId)).toMatchObject({ status: 'sent', balance: '100.00' });
    expect(await readRefunds(depositOnly.invoiceId)).toHaveLength(1);
  });

  runDb('a payment insert racing an uncommitted refund waits on the invoice and is then refused (FOR SHARE guard)', async () => {
    const f = await seed();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const holding = new Promise<void>((r) => { locked = r; });
    // The refund transaction: invoice moved to refunded, not yet committed.
    const holder = getTestDb().transaction(async (tx) => {
      await tx.execute(sql`UPDATE invoices SET status = 'refunded', amount_paid = 0, balance = 0, paid_at = NULL
                           WHERE id = ${f.invoiceId}`);
      locked();
      await gate;
    });
    await holding;
    // A writer that did not lock the invoice first (the trigger is the only guard here).
    let done = false;
    const insert = pgCode(withSystemDbAccessContext(() => db.execute(sql`
      INSERT INTO invoice_payments (invoice_id, org_id, amount, method, received_at)
      VALUES (${f.invoiceId}, ${f.orgId}, 10.00, 'other', '2026-12-03')`))).finally(() => { done = true; });
    await new Promise((r) => setTimeout(r, 500));
    expect(done).toBe(false); // blocked behind the refund's row lock, not reading the old status
    release();
    await holder;
    expect(await insert).toBe('23514');
    expect(await readPayments(f.invoiceId)).toHaveLength(0);
  });

  runDb('a full Stripe refund with a manual payment left keeps the invoice partially paid (decision: partial)', async () => {
    const f = await seed();
    await withSystemDbAccessContext(() => invoiceService.recordPayment(f.invoiceId, {
      amount: 50, method: 'other', receivedAt: '2026-12-01', reference: 'manual-half',
    }, f.actor));
    const s = await addSession(f, 'a', '50.00');
    await capture(f, s, '50.00');
    expect((await readInvoice(f.invoiceId)).status).toBe('paid');
    await refund(f, s, 5_000, { chargeAmountMinor: 5_000 });
    expect(await readInvoice(f.invoiceId)).toMatchObject({ status: 'partially_paid', amountPaid: '50.00', balance: '50.00' });
    expect((await readRefunds(f.invoiceId)).map((r) => r.amount)).toEqual(['50.00']);
  });

  runDb('a full refund while another Stripe payment on the invoice is disputed does not go terminal', async () => {
    const f = await seed();
    const a = await addSession(f, 'a', '50.00');
    const b = await addSession(f, 'b', '50.00');
    await capture(f, a, '50.00');
    await capture(f, b, '50.00');
    await refund(f, b, 5_000, { chargeAmountMinor: 5_000, eventType: 'charge.dispute.funds_withdrawn',
      refundedAmountMinor: null, disputeId: 'dp_b', disputeAmountMinor: 5_000, disputeFundsWithdrawn: true });
    await refund(f, a, 5_000, { chargeAmountMinor: 5_000 });
    const inv = await readInvoice(f.invoiceId);
    expect(inv.status).not.toBe('refunded');
    expect(inv.balance).toBe('100.00');
  });

  runDb('going refunded stamps revocation intent on a Checkout session still open on the invoice', async () => {
    const f = await seed();
    const paid = await addSession(f, 'a');
    await capture(f, paid);
    const open = await addSession(f, 'b');
    // The capture revoked siblings that existed then; this one was minted after.
    await withSystemDbAccessContext(() => db.update(invoiceStripePayments).set({ revocationState: 'active' })
      .where(eq(invoiceStripePayments.stripeObjectId, open.sessionId)));
    await refund(f, paid, 10_000);
    const [row] = await withSystemDbAccessContext(() => db.select().from(invoiceStripePayments)
      .where(eq(invoiceStripePayments.stripeObjectId, open.sessionId)));
    expect(row!.revocationState).toBe('revocation_requested');
  });

  runDb('refund records split a fee-bearing charge by principal, and only an exact delta carries the Stripe refund id', async () => {
    const f = await seed();
    const s = await addSession(f, 'a');
    await withSystemDbAccessContext(() => db.update(invoiceStripePayments).set({ feeAmount: '3.00' })
      .where(eq(invoiceStripePayments.stripeObjectId, s.sessionId)));
    await capture(f, s, '103.00');
    // 1800 minor of 10300 gross; the lookup saw a different refund amount -> not attributed.
    await refund(f, s, 1_800, { chargeAmountMinor: 10_300, refundId: 're_other', refundReason: 'duplicate', refundAmountMinor: 999 });
    await refund(f, s, 10_300, { chargeAmountMinor: 10_300, refundId: 're_rest', refundReason: 'requested_by_customer', refundAmountMinor: 8_500 });
    const rows = (await readRefunds(f.invoiceId)).sort((x, y) => Number(x.grossAmountMinor) - Number(y.grossAmountMinor));
    expect(rows.map((r) => r.grossAmountMinor)).toEqual(['1800', '8500']);
    expect(rows.reduce((sum, r) => sum + Math.round(Number(r.amount) * 100), 0)).toBe(10_000);
    expect(rows[0]).toMatchObject({ stripeRefundId: null, reason: null });
    expect(rows[1]).toMatchObject({ stripeRefundId: 're_rest', reason: 'requested_by_customer' });
    expect((await readInvoice(f.invoiceId)).status).toBe('refunded');
  });

  runDb('a fully refunded deposit reopens the balance instead of stranding the rest of the invoice (refunds < total)', async () => {
    const f = await seed();
    const deposit = await addSession(f, 'a', '30.00');
    await capture(f, deposit, '30.00');
    expect((await readInvoice(f.invoiceId)).status).toBe('partially_paid');
    await refund(f, deposit, 3_000, { chargeAmountMinor: 3_000 });
    expect(await readInvoice(f.invoiceId)).toMatchObject({ status: 'sent', amountPaid: '0.00', balance: '100.00' });
    expect((await readRefunds(f.invoiceId)).map((r) => r.amount)).toEqual(['30.00']);
    // Still collectable: the rest of the receivable is not dead-ended.
    const rest = await addSession(f, 'b');
    await capture(f, rest);
    expect((await readInvoice(f.invoiceId)).status).toBe('paid');
  });

  runDb('an invoice paid by two captures goes refunded only when both are refunded in full', async () => {
    const f = await seed();
    const a = await addSession(f, 'a', '50.00');
    const b = await addSession(f, 'b', '50.00');
    await capture(f, a, '50.00');
    await capture(f, b, '50.00');
    await refund(f, a, 5_000, { chargeAmountMinor: 5_000 });
    expect(await readInvoice(f.invoiceId)).toMatchObject({ status: 'partially_paid', balance: '50.00' });
    await refund(f, b, 5_000, { chargeAmountMinor: 5_000 });
    expect(await readInvoice(f.invoiceId)).toMatchObject({ status: 'refunded', balance: '0.00' });
    expect(await readRefunds(f.invoiceId)).toHaveLength(2);
  });

  runDb('a Stripe refund id already on record is never attributed to a second refund', async () => {
    const f = await seed();
    const s = await addSession(f, 'a');
    await capture(f, s);
    await refund(f, s, 1_000, { refundId: 're_same', refundAmountMinor: 1_000 });
    await refund(f, s, 2_000, { refundId: 're_same', refundAmountMinor: 1_000 });
    const rows = (await readRefunds(f.invoiceId)).sort((x, y) => Number(x.amount) - Number(y.amount));
    expect(rows.map((r) => r.stripeRefundId)).toEqual(['re_same', null]);
  });
});
