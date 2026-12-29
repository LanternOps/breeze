import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Fire-and-forget BullMQ, mail and Sentry side effects: counted here, not run.
const { contractEventMock, sendInvoiceEmailMock, captureMock } = vi.hoisted(() => ({
  contractEventMock: vi.fn().mockResolvedValue(undefined),
  sendInvoiceEmailMock: vi.fn().mockResolvedValue(undefined),
  captureMock: vi.fn(),
}));
vi.mock('../../services/contractEvents', () => ({ emitContractEvent: contractEventMock }));
vi.mock('../../services/invoiceEvents', () => ({ emitInvoiceEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../services/invoicePdf', async (original) => ({
  ...(await original<typeof import('../../services/invoicePdf')>()),
  // The three steps of the mail in contractAutoIssue.ts; the send itself is the mock.
  prepareInvoiceEmail: async () => ({ via: 'email', message: {} }), dispatchInvoiceEmail: sendInvoiceEmailMock }));
vi.mock('../../services/sentry', async (original) => ({
  ...(await original<typeof import('../../services/sentry')>()), captureException: captureMock }));
vi.mock('../../jobs/invoiceWorker', () => ({ enqueueInvoicePdfRender: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../jobs/accountingSyncWorker', () => ({
  enqueueAccountingInvoicePush: vi.fn(), enqueueAccountingInvoiceVoid: vi.fn(),
  enqueueAccountingPaymentPush: vi.fn(), enqueueAccountingPaymentDelete: vi.fn(),
}));

import { asc, eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { contractBillingPeriods, contractLines, contractRenewalNotices, contracts, invoices, partnerInvoiceSequences, partners } from '../../db/schema';
import { runBillingSweepJob, runHeldBackBillingJob } from '../../jobs/contractWorker';
import { runOverdueSweep } from '../../services/invoiceService';
import { createOrganization, createPartner } from './db-utils';

const RUN = !!process.env.DATABASE_URL;

async function seed(timezone: string, contract: Partial<typeof contracts.$inferInsert> = {}, line: Partial<typeof contractLines.$inferInsert> = {}) {
  return withSystemDbAccessContext(async () => {
    const partner = await createPartner();
    await db.update(partners).set({ timezone, invoiceTermsDays: 0 }).where(eq(partners.id, partner.id));
    const org = await createOrganization({ partnerId: partner.id });
    const [row] = await db.insert(contracts).values({
      partnerId: partner.id, orgId: org.id, name: `Care ${timezone}`, status: 'active', billingTiming: 'advance',
      intervalMonths: 1, startDate: '2026-07-01', nextBillingAt: '2027-01-01', autoIssue: true, currencyCode: 'USD', ...contract,
    }).returning({ id: contracts.id });
    await db.insert(contractLines).values({ contractId: row!.id, orgId: org.id, lineType: 'flat',
      description: 'Monthly care', unitPrice: '100.00', taxable: false, ...line });
    return { partnerId: partner.id, orgId: org.id, contractId: row!.id };
  });
}
type Fixture = Awaited<ReturnType<typeof seed>>;

/** Only Date is faked: the database driver's timers stay real. */
function at(moment: string): Date {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(moment));
  return new Date(moment);
}
const first = (moment: string) => runBillingSweepJob(at(moment));
const second = (moment: string) => runHeldBackBillingJob(at(moment));

const invoicesOf = (f: Fixture) => withSystemDbAccessContext(() => db.select({
  issueDate: invoices.issueDate, dueDate: invoices.dueDate, invoiceNumber: invoices.invoiceNumber, status: invoices.status,
}).from(invoices).where(eq(invoices.orgId, f.orgId)).orderBy(asc(invoices.invoiceNumber)));
const contractOf = async (f: Fixture) => (await withSystemDbAccessContext(() => db.select().from(contracts).where(eq(contracts.id, f.contractId))))[0]!;
const periodsOf = async (f: Fixture) => (await withSystemDbAccessContext(() => db.select({ start: contractBillingPeriods.periodStart })
  .from(contractBillingPeriods).where(eq(contractBillingPeriods.contractId, f.contractId)).orderBy(asc(contractBillingPeriods.periodStart)))).map((p) => p.start);
/** generated_at comes from the database clock, which is not faked. */
const stampPeriods = (f: Fixture, moment: string) => withSystemDbAccessContext(() => db.update(contractBillingPeriods)
  .set({ generatedAt: new Date(moment) }).where(eq(contractBillingPeriods.contractId, f.contractId)));

describe.runIf(RUN)("automatic contract billing waits for the partner's billing day", () => {
  afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

  it('Chicago: held back on the evening before, billed by the second run on the day itself, not overdue that day', async () => {
    const f = await seed('America/Chicago');

    expect(await first('2027-01-01T05:08:00Z')).toEqual({ billed: 0, failed: 0, deferred: 0 });
    expect(await invoicesOf(f)).toEqual([]);
    expect(await runOverdueSweep(at('2027-01-01T06:08:00Z'))).toBe(0);

    expect(await second('2027-01-01T12:13:00Z')).toEqual({ billed: 1, failed: 0, deferred: 0 });
    const billed = { issueDate: '2027-01-01', dueDate: '2027-01-01', invoiceNumber: 'INV-2027-0001' };
    expect(await invoicesOf(f)).toEqual([{ ...billed, status: 'sent' }]);
    expect(sendInvoiceEmailMock).toHaveBeenCalledTimes(1);
    expect(await withSystemDbAccessContext(() => db.select({ year: partnerInvoiceSequences.year, counter: partnerInvoiceSequences.counter })
      .from(partnerInvoiceSequences).where(eq(partnerInvoiceSequences.partnerId, f.partnerId)))).toEqual([{ year: 2027, counter: 1 }]);

    await runOverdueSweep(at('2027-01-02T05:59:00Z')); // 23:59 on the due day
    expect(await invoicesOf(f)).toEqual([{ ...billed, status: 'sent' }]);
    await runOverdueSweep(at('2027-01-02T06:08:00Z'));
    expect(await invoicesOf(f)).toEqual([{ ...billed, status: 'overdue' }]);
  });

  it.each(['UTC', 'Pacific/Auckland', 'America/New_York', 'Mars/Olympus'])('%s: billed by the first run as before, the second run does nothing', async (zone) => {
    const f = await seed(zone);
    expect(await first('2027-01-01T05:08:00Z')).toEqual({ billed: 1, failed: 0, deferred: 0 });
    const billed = [{ issueDate: '2027-01-01', dueDate: '2027-01-01', invoiceNumber: 'INV-2027-0001', status: 'sent' }];
    expect(await invoicesOf(f)).toEqual(billed);
    expect(await second('2027-01-01T12:13:00Z')).toEqual({ billed: 0, failed: 0, deferred: 0 });
    expect(await invoicesOf(f)).toEqual(billed);
    expect(sendInvoiceEmailMock).toHaveBeenCalledTimes(1);
  });

  it('a late first run bills everyone whose day has begun, on the real day, and leaves nothing for the second run', async () => {
    const chicago = await seed('America/Chicago');
    const utc = await seed('UTC');
    expect(await first('2027-01-01T14:00:00Z')).toMatchObject({ billed: 2, failed: 0 });
    expect(await second('2027-01-01T14:01:00Z')).toMatchObject({ billed: 0, failed: 0 });
    for (const f of [chicago, utc]) expect(await invoicesOf(f)).toMatchObject([{ issueDate: '2027-01-01' }]);
  });

  it('after an outage of two days the invoice carries the real day', async () => {
    const f = await seed('America/Chicago');
    expect(await first('2027-01-03T05:08:00Z')).toMatchObject({ billed: 1 });
    expect(await invoicesOf(f)).toMatchObject([{ issueDate: '2027-01-02', dueDate: '2027-01-02' }]); // 23:08 on the 2nd
    expect(await second('2027-01-03T12:13:00Z')).toMatchObject({ billed: 0 });
  });

  it('a contract behind by one period bills one period a day, not one per run', async () => {
    const f = await seed('America/Chicago', { nextBillingAt: '2026-12-01' });
    expect(await first('2027-01-01T05:08:00Z')).toMatchObject({ billed: 1 });
    await stampPeriods(f, '2027-01-01T05:08:00Z');
    expect(await second('2027-01-01T12:13:00Z')).toMatchObject({ billed: 0 });
    expect(await periodsOf(f)).toEqual(['2026-12-01']);
    expect(await first('2027-01-02T05:08:00Z')).toMatchObject({ billed: 1 });
    expect(await periodsOf(f)).toEqual(['2026-12-01', '2027-01-01']);
  });

  it.each(['UTC', 'America/Chicago'])('%s: a contract that cannot be billed is reported once a day', async (zone) => {
    const f = await seed(zone, {}, { lineType: 'per_device', siteId: null, siteName: 'Closed branch' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const runs = [await first('2027-01-01T05:08:00Z'), await second('2027-01-01T12:13:00Z')];
      expect(runs.reduce((n, r) => n + r.failed, 0)).toBe(1);
      expect(captureMock).toHaveBeenCalledTimes(1);
      // The day after it is overdue for billing everywhere: the first run reports it, the second does not.
      captureMock.mockClear();
      expect((await first('2027-01-02T05:08:00Z')).failed).toBe(1);
      expect((await second('2027-01-02T12:13:00Z')).failed).toBe(0);
      expect(captureMock).toHaveBeenCalledTimes(1);
      expect(await invoicesOf(f)).toEqual([]);
    } finally { error.mockRestore(); }
  });

  it('auto-renew on the billing day: renewed once and noticed once over both runs, then billed by the second', async () => {
    const f = await seed('America/Chicago', { startDate: '2026-01-01', endDate: '2027-01-01', autoRenew: true, renewalTermMonths: 12, renewalNoticeDays: 30 });
    expect(await first('2027-01-01T05:08:00Z')).toEqual({ billed: 0, failed: 0, deferred: 0 });
    expect(await second('2027-01-01T12:13:00Z')).toEqual({ billed: 1, failed: 0, deferred: 0 });
    expect(await contractOf(f)).toMatchObject({ status: 'active', endDate: '2028-01-01', nextBillingAt: '2027-02-01' });
    expect(contractEventMock.mock.calls.filter(([e]) => e.type === 'contract.auto_renewed')).toHaveLength(1);
    const notices = await withSystemDbAccessContext(() => db.select({ kind: contractRenewalNotices.kind, endDate: contractRenewalNotices.endDate })
      .from(contractRenewalNotices).where(eq(contractRenewalNotices.contractId, f.contractId)));
    expect(notices.filter((n) => n.kind === 'renewed')).toEqual([{ kind: 'renewed', endDate: '2028-01-01' }]);
    expect(new Set(notices.map((n) => n.kind)).size).toBe(notices.length);
    expect(captureMock).not.toHaveBeenCalled();
  });

  it('the second run renews before it bills when the first run never ran', async () => {
    const f = await seed('America/Chicago', { startDate: '2026-01-01', endDate: '2027-01-01', autoRenew: true, renewalTermMonths: 12 });
    expect(await second('2027-01-01T12:13:00Z')).toEqual({ billed: 1, failed: 0, deferred: 0 });
    expect(await contractOf(f)).toMatchObject({ status: 'active', endDate: '2028-01-01' });
  });
});
