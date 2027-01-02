import './setup';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Side effects behind the invoice, not what is under test here.
vi.mock('../../services/invoiceEvents', () => ({ emitInvoiceEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../jobs/invoiceWorker', () => ({ enqueueInvoicePdfRender: vi.fn().mockResolvedValue(undefined) }));

import { eq } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  contractBillingPeriods, contracts, invoiceLines, invoices, organizations, partners, tickets, timeEntries, users,
} from '../../db/schema';
import * as svc from '../../services/invoiceService';
import * as review from '../../services/invoiceAssemblyReview';
import type { InvoiceActor } from '../../services/invoiceTypes';

const RUN = !!process.env.DATABASE_URL;
const DAY = 86_400_000;
const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY);

interface Fixture { partnerId: string; orgId: string; userId: string; otherUserId: string; ticketId: string; currency: string; rate: string }

async function seed(currency: string, rate: string): Promise<Fixture> {
  const s = Math.random().toString(36).slice(2, 10);
  return withSystemDbAccessContext(async () => {
    const [p] = await db.insert(partners).values({ name: `P ${s}`, slug: `p-${s}`, type: 'msp', plan: 'pro', status: 'active', currencyCode: 'USD' }).returning({ id: partners.id });
    const [o] = await db.insert(organizations).values({ partnerId: p!.id, name: `O ${s}`, slug: `o-${s}`, currencyCode: currency }).returning({ id: organizations.id });
    const people = await db.insert(users).values(['a', 'b'].map((n) => ({
      partnerId: p!.id, email: `${n}-${s}@example.com`, name: `Tech ${n}`, status: 'active' as const,
    }))).returning({ id: users.id });
    const [t] = await db.insert(tickets).values({ orgId: o!.id, partnerId: p!.id, ticketNumber: `R-${s}`, subject: `R ${s}`, source: 'manual' }).returning({ id: tickets.id });
    return { partnerId: p!.id, orgId: o!.id, userId: people[0]!.id, otherUserId: people[1]!.id, ticketId: t!.id, currency, rate };
  });
}

type EntryPatch = Partial<typeof timeEntries.$inferInsert>;
async function entry(f: Fixture, patch: EntryPatch = {}): Promise<string> {
  const startedAt = patch.startedAt ?? at(1);
  return withSystemDbAccessContext(async () => {
    const [row] = await db.insert(timeEntries).values({
      partnerId: f.partnerId, orgId: f.orgId, userId: f.userId, ticketId: f.ticketId, startedAt,
      endedAt: new Date(startedAt.getTime() + 3_600_000), durationMinutes: 60, description: 'Work', isBillable: true,
      hourlyRate: f.rate, billingStatus: 'not_billed', isApproved: true, currencyCode: f.currency, ...patch,
    }).returning({ id: timeEntries.id });
    return row!.id;
  });
}
const ctx = (f: Fixture): DbAccessContext => ({ scope: 'partner', orgId: null, accessibleOrgIds: [f.orgId], accessiblePartnerIds: [f.partnerId], userId: f.userId });
const admin = (f: Fixture): InvoiceActor => ({
  userId: f.userId, partnerId: f.partnerId, accessibleOrgIds: [f.orgId], seesAllTime: true,
});
const fromTicket = (f: Fixture) => withDbAccessContext(ctx(f), () => svc.assembleDraftFromTicket(f.ticketId, admin(f)));

describe.runIf(RUN).each([['EUR', '100.00'], ['JPY', '9000.00']])('an invoice takes the right work, in %s', (currency, rate) => {
  let f: Fixture;
  beforeEach(async () => { f = await seed(currency, rate); });

  it('knows the draft that replaces a voided invoice of a contract, or bills hours over a block: its lines are of the contract', async () => {
    await entry(f);
    const plain = (await fromTicket(f)).invoice.id;
    const reissued = (await fromTicket(f)).invoice.id;
    // Neither kind has a billing period that points at it.
    await withSystemDbAccessContext(() => db.update(invoiceLines).set({ sourceType: 'contract', sourceId: null }).where(eq(invoiceLines.invoiceId, reissued)));
    expect(await withDbAccessContext(ctx(f), () => review.draftsOfContracts([plain, reissued], admin(f)))).toEqual([reissued]);
  });

  it('knows which of the chosen drafts hold the billing period of a contract', async () => {
    await entry(f);
    const plain = (await fromTicket(f)).invoice.id;
    const ofContract = (await fromTicket(f)).invoice.id;
    await withSystemDbAccessContext(async () => {
      const [c] = await db.insert(contracts).values({
        partnerId: f.partnerId, orgId: f.orgId, name: 'Care', status: 'active', billingTiming: 'advance', intervalMonths: 1, startDate: '2026-07-01', currencyCode: currency,
      } as never).returning({ id: contracts.id });
      await db.insert(contractBillingPeriods).values({ contractId: c!.id, orgId: f.orgId, periodStart: '2026-07-01', periodEnd: '2026-08-01', invoiceId: ofContract });
    });
    const ask = (actor: InvoiceActor) => withDbAccessContext(ctx(f), () => review.draftsOfContracts([plain, ofContract], actor));
    expect(await ask(admin(f))).toEqual([ofContract]);
    expect(await ask({ ...admin(f), accessibleOrgIds: [] })).toEqual([]);
    expect(await withSystemDbAccessContext(() => db.select({ id: invoiceLines.id }).from(invoiceLines).where(eq(invoiceLines.orgId, f.orgId)))).toHaveLength(2);
  });
});
