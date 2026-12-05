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
});
