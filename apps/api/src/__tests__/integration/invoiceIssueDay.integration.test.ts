import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Fire-and-forget BullMQ side effects, not under test (see invoiceService.issue.integration.test.ts).
const { emitInvoiceEventMock } = vi.hoisted(() => ({ emitInvoiceEventMock: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../services/invoiceEvents', () => ({ emitInvoiceEvent: emitInvoiceEventMock }));
vi.mock('../../jobs/invoiceWorker', () => ({ enqueueInvoicePdfRender: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../jobs/accountingSyncWorker', () => ({
  enqueueAccountingInvoicePush: vi.fn(), enqueueAccountingInvoiceVoid: vi.fn(),
  enqueueAccountingPaymentPush: vi.fn(), enqueueAccountingPaymentDelete: vi.fn(),
}));

import { and, asc, eq } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { invoicePayments, invoices, invoiceStripePayments, partnerInvoiceSequences, partners } from '../../db/schema';
import { acceptQuote } from '../../services/quoteAcceptService';
import { addManualLine as addQuoteLine, createQuote } from '../../services/quoteService';
import { sendQuote } from '../../services/quoteLifecycle';
import { loadAccountReadiness } from '../../services/orgAccountReadiness';
import { buildOrgSummary } from '../../services/orgSummary';
import { recordStripePayment } from '../../services/stripeReconcile';
import * as svc from '../../services/invoiceService';
import { createOrganization, createPartner } from './db-utils';

const RUN = !!process.env.DATABASE_URL;

async function seed(timezone: string, invoiceTermsDays = 30) {
  return withSystemDbAccessContext(async () => {
    const partner = await createPartner();
    await db.update(partners).set({ timezone, invoiceTermsDays }).where(eq(partners.id, partner.id));
    const org = await createOrganization({ partnerId: partner.id });
    const ctx: DbAccessContext = { scope: 'partner', orgId: null, accessibleOrgIds: [org.id], accessiblePartnerIds: [partner.id], userId: null };
    return { partnerId: partner.id, orgId: org.id, ctx, actor: { userId: null, partnerId: partner.id, accessibleOrgIds: [org.id] } };
  });
}
type Fixture = Awaited<ReturnType<typeof seed>>;

/** Only Date is faked: the database driver's timers stay real. */
function at(moment: string) { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(moment)); }

async function issueAt(f: Fixture, moment: string) {
  at(moment);
  const draft = await withDbAccessContext(f.ctx, () => svc.createManualInvoice({ orgId: f.orgId }, f.actor));
  await withDbAccessContext(f.ctx, () => svc.addManualLine(draft.id, { description: 'Work', quantity: 1, unitPrice: 100, taxable: false }, f.actor));
  return withDbAccessContext(f.ctx, () => svc.issueInvoice(draft.id, f.actor));
}

const counters = (f: Fixture) => withSystemDbAccessContext(() => db
  .select({ year: partnerInvoiceSequences.year, counter: partnerInvoiceSequences.counter })
  .from(partnerInvoiceSequences).where(eq(partnerInvoiceSequences.partnerId, f.partnerId)).orderBy(asc(partnerInvoiceSequences.year)));

const statusOf = async (id: string) => (await withSystemDbAccessContext(() => db
  .select({ status: invoices.status }).from(invoices).where(eq(invoices.id, id))))[0]!.status;

describe.runIf(RUN)("invoice issue day in the partner's time zone", () => {
  afterEach(() => { vi.useRealTimers(); emitInvoiceEventMock.mockClear(); });

  it('behind UTC: New Year in UTC is still 31 December, number and counter included', async () => {
    const f = await seed('America/New_York');
    expect(await issueAt(f, '2027-01-01T03:00:00Z')).toMatchObject({
      issueDate: '2026-12-31', dueDate: '2027-01-30', invoiceNumber: 'INV-2026-0001' });
    expect(await counters(f)).toEqual([{ year: 2026, counter: 1 }]);
    expect(await issueAt(f, '2027-01-01T05:00:00Z')).toMatchObject({
      issueDate: '2027-01-01', dueDate: '2027-01-31', invoiceNumber: 'INV-2027-0001' });
    expect(await counters(f)).toEqual([{ year: 2026, counter: 1 }, { year: 2027, counter: 1 }]);
  });

  it('ahead of UTC: the new year starts before it does in UTC', async () => {
    const f = await seed('Pacific/Auckland');
    expect(await issueAt(f, '2026-12-31T10:00:00Z')).toMatchObject({ issueDate: '2026-12-31', invoiceNumber: 'INV-2026-0001' });
    expect(await issueAt(f, '2026-12-31T20:00:00Z')).toMatchObject({
      issueDate: '2027-01-01', dueDate: '2027-01-31', invoiceNumber: 'INV-2027-0001' });
    expect(await counters(f)).toEqual([{ year: 2026, counter: 1 }, { year: 2027, counter: 1 }]);
  });

  it('an invalid stored zone issues on the UTC day', async () => {
    const f = await seed('Mars/Olympus');
    expect(await issueAt(f, '2027-01-01T03:00:00Z')).toMatchObject({ issueDate: '2027-01-01', invoiceNumber: 'INV-2027-0001' });
  });

  it('an accepted quote issues its invoice on the same day and from the same counter', async () => {
    const f = await seed('America/New_York');
    await issueAt(f, '2027-01-01T02:00:00Z');
    at('2027-01-01T03:00:00Z');
    const quote = await withDbAccessContext(f.ctx, () => createQuote({ orgId: f.orgId, currencyCode: 'USD' }, f.actor));
    await withDbAccessContext(f.ctx, () => addQuoteLine(quote.id, { sourceType: 'manual', description: 'Onboarding', quantity: 1, unitPrice: 250, taxable: false, customerVisible: true, recurrence: 'one_time' } as never, f.actor));
    await withDbAccessContext(f.ctx, () => sendQuote(quote.id, f.actor));
    const accepted = await withDbAccessContext(f.ctx, () => acceptQuote({ quoteId: quote.id, signerName: 'Jane Buyer' }));
    const [invoice] = await withSystemDbAccessContext(() => db.select().from(invoices)
      .where(and(eq(invoices.id, accepted.invoiceId), eq(invoices.partnerId, f.partnerId))));
    expect(invoice).toMatchObject({ issueDate: '2026-12-31', dueDate: '2027-01-30', invoiceNumber: 'INV-2026-0002' });
    expect(await counters(f)).toEqual([{ year: 2026, counter: 2 }]);
  });

  it('an invoice due on receipt, issued in the evening, is not overdue before the partner day ends', async () => {
    const f = await seed('America/Los_Angeles', 0);
    const invoice = await issueAt(f, '2026-12-16T03:00:00Z');
    expect(invoice).toMatchObject({ issueDate: '2026-12-15', dueDate: '2026-12-15', status: 'sent' });

    await svc.runOverdueSweep(new Date('2026-12-16T06:08:00Z')); // 22:08 on the due day
    expect(await statusOf(invoice.id)).toBe('sent');

    await withDbAccessContext(f.ctx, () => svc.recordPayment(invoice.id, { amount: 40, method: 'check', receivedAt: '2026-12-15' }, f.actor));
    expect(await statusOf(invoice.id)).toBe('partially_paid');

    await svc.runOverdueSweep(new Date('2026-12-17T06:08:00Z'));
    expect(await statusOf(invoice.id)).toBe('overdue');
    expect(emitInvoiceEventMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'invoice.overdue', invoiceId: invoice.id }));
  });

  it('the sweep keeps the UTC day for partners at or ahead of UTC', async () => {
    for (const zone of ['UTC', 'Australia/Sydney', 'Mars/Olympus']) {
      const f = await seed(zone, 0);
      const invoice = await issueAt(f, '2026-12-15T12:00:00Z');
      expect(invoice.dueDate).toBe('2026-12-15');
      await svc.runOverdueSweep(new Date('2026-12-16T06:08:00Z'));
      expect(await statusOf(invoice.id), zone).toBe('overdue');
    }
  });

  it('ahead of UTC: an online payment right after the issue is not dated before the invoice', async () => {
    const f = await seed('Pacific/Auckland');
    const invoice = await issueAt(f, '2026-12-31T20:00:00Z');
    await withSystemDbAccessContext(() => db.insert(invoiceStripePayments).values({
      orgId: f.orgId, invoiceId: invoice.id, stripeAccountId: 'acct_day', stripeObjectType: 'checkout_session',
      stripeObjectId: 'cs_day', stripePaymentIntentId: 'pi_day', amount: '100.00', currency: invoice.currencyCode, status: 'pending' }));
    at('2026-12-31T20:05:00Z');
    await recordStripePayment({ stripeObjectId: 'cs_day', stripePaymentIntentId: 'pi_day', stripeAccountId: 'acct_day',
      amount: '100.00', currency: invoice.currencyCode });
    const [payment] = await withSystemDbAccessContext(() => db.select({ receivedAt: invoicePayments.receivedAt })
      .from(invoicePayments).where(eq(invoicePayments.invoiceId, invoice.id)));
    expect(invoice.issueDate).toBe('2027-01-01');
    expect(payment!.receivedAt).toBe('2027-01-01');
    expect(await statusOf(invoice.id)).toBe('paid');
  });

  it('the overview and the readiness chip count an invoice as overdue when its status says so, not by the UTC date', async () => {
    const f = await seed('America/Los_Angeles', 0);
    const invoice = await issueAt(f, '2026-12-16T03:00:00Z');
    vi.useRealTimers(); // the database's own date is well past the due date
    const counts = () => withSystemDbAccessContext(async () => [
      (await buildOrgSummary(f.orgId, () => true))!.invoices!.overdueCount,
      (await loadAccountReadiness({ orgIds: [f.orgId], partnerId: f.partnerId, sections: {
        sites: false, devices: false, portalUsers: false, invoices: true, tickets: false } })).get(f.orgId)!.overdueInvoices,
    ]);
    expect(await statusOf(invoice.id)).toBe('sent');
    expect(await counts()).toEqual([0, 0]);
    await svc.runOverdueSweep(new Date('2026-12-17T06:08:00Z'));
    expect(await counts()).toEqual([1, 1]);
  });
});
