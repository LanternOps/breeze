import './setup';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Side effects behind the invoice, not what is under test here.
vi.mock('../../services/invoiceEvents', () => ({ emitInvoiceEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../jobs/invoiceWorker', () => ({ enqueueInvoicePdfRender: vi.fn().mockResolvedValue(undefined) }));

import { asc, eq } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  contractBillingPeriods, contracts, invoiceLines, invoices, organizations, partners, ticketParts, tickets, timeEntries, users,
} from '../../db/schema';
import * as svc from '../../services/invoiceService';
import * as review from '../../services/invoiceAssemblyReview';

const RUN = !!process.env.DATABASE_URL;
const DAY = 86_400_000;
const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY);
const iso = (d: Date) => d.toISOString().slice(0, 10);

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
const admin = (f: Fixture): review.AssemblyActor => ({
  userId: f.userId, partnerId: f.partnerId, accessibleOrgIds: [f.orgId], seesAllTime: true, readsInvoices: true,
});
const month = (f: Fixture) => ({ orgId: f.orgId, from: iso(at(30)), to: iso(at(-1)) });
const fromTicket = (f: Fixture, draftsSeen?: string, actor = admin(f)) =>
  withDbAccessContext(ctx(f), () => svc.assembleDraftFromTicket(f.ticketId, actor, { draftsSeen }));
const fromOrg = (f: Fixture, draftsSeen?: string, actor = admin(f)) =>
  withDbAccessContext(ctx(f), () => svc.assembleDraftFromOrg({ ...month(f), draftsSeen }, actor));
// A refusal is ANSWERED by the route, so its transaction commits: the catch stands inside it here too.
const refused = (f: Fixture, run: () => Promise<unknown>) => withDbAccessContext(ctx(f), () => run().then(() => null, (e: unknown) => e)) as Promise<any>;

const invoicesOf = (f: Fixture) => withSystemDbAccessContext(() => db
  .select({ id: invoices.id, total: invoices.total, subtotal: invoices.subtotal, currencyCode: invoices.currencyCode, status: invoices.status })
  .from(invoices).where(eq(invoices.orgId, f.orgId)).orderBy(asc(invoices.createdAt), asc(invoices.id)));
const statuses = (f: Fixture) => withSystemDbAccessContext(() => db
  .select({ id: timeEntries.id, s: timeEntries.billingStatus }).from(timeEntries).where(eq(timeEntries.orgId, f.orgId)));

describe.runIf(RUN).each([['EUR', '100.00', '100.00'], ['JPY', '9000.00', '9000.00']])('an invoice takes the right work, in %s', (currency, rate, total) => {
  let f: Fixture;
  beforeEach(async () => { f = await seed(currency, rate); });

  describe('work that is on a draft already', () => {
    it.each([['the ticket', fromTicket], ['unbilled work', fromOrg]] as const)('%s: asks before it makes a second draft, and the first keeps its amount', async (_name, make) => {
      await entry(f);
      const first = await make(f, 'none');
      expect(first.invoice.total).toBe(total);

      const err = await refused(f, () => make === fromTicket
        ? svc.assembleDraftFromTicket(f.ticketId, admin(f), { draftsSeen: 'none' })
        : svc.assembleDraftFromOrg({ ...month(f), draftsSeen: 'none' }, admin(f)));
      expect(err).toMatchObject({ status: 409, code: 'WORK_ON_DRAFT' });
      expect(err.details.onDrafts).toEqual({
        drafts: [{ id: first.invoice.id, createdAt: first.invoice.createdAt, currencyCode: currency, total }], hidden: 0, shared: 1, of: 1, seen: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      // Nothing was made, and the first draft is as it was.
      expect(await invoicesOf(f)).toEqual([{ id: first.invoice.id, total, subtotal: total, currencyCode: currency, status: 'draft' }]);

      const second = await make(f, err.details.onDrafts.seen);
      expect(second.invoice.total).toBe(total);
      expect(await invoicesOf(f)).toHaveLength(2);
      expect((await statuses(f)).map((r) => r.s)).toEqual(['not_billed']);
    });

    it('a page that does not know the question makes the draft as before', async () => {
      await entry(f);
      await fromTicket(f);
      expect((await fromTicket(f)).invoice.total).toBe(total);
      expect((await fromOrg(f)).invoice.total).toBe(total);
      expect(await invoicesOf(f)).toHaveLength(3);
    });

    it('asks again when somebody made one more draft after the question', async () => {
      await entry(f);
      await fromTicket(f);
      const first = await refused(f, () => svc.assembleDraftFromTicket(f.ticketId, admin(f), { draftsSeen: 'none' }));
      await fromOrg(f); // the colleague
      const again = await refused(f, () => svc.assembleDraftFromTicket(f.ticketId, admin(f), { draftsSeen: first.details.onDrafts.seen }));
      expect(again.code).toBe('WORK_ON_DRAFT');
      expect(again.details.onDrafts.drafts).toHaveLength(2);
      expect(await invoicesOf(f)).toHaveLength(2);
    });

    it('two people who press at the same time do not get two drafts without a question', async () => {
      await entry(f);
      const press = () => refused(f, () => svc.assembleDraftFromTicket(f.ticketId, admin(f), { draftsSeen: 'none' }));
      const [a, b] = await Promise.all([press(), press()]);
      expect([a, b].filter((r) => r === null)).toHaveLength(1);
      expect([a, b].find((r) => r !== null)).toMatchObject({ code: 'WORK_ON_DRAFT' });
      expect(await invoicesOf(f)).toHaveLength(1);
    });

    it('does not ask for a draft with other work, nor for parts that are on none; asks for a part that is on one', async () => {
      await entry(f);
      await fromTicket(f);
      await withSystemDbAccessContext(() => db.update(timeEntries).set({ billingStatus: 'no_charge' }).where(eq(timeEntries.orgId, f.orgId)));
      await withSystemDbAccessContext(() => db.insert(ticketParts).values({
        ticketId: f.ticketId, orgId: f.orgId, description: 'SSD', quantity: '1.00', unitPrice: '80.00', currencyCode: currency, isBillable: true, billingStatus: 'not_billed', addedBy: f.userId,
      }));
      expect((await fromTicket(f, 'none')).invoice.total).toBe('80.00');
      expect(await refused(f, () => svc.assembleDraftFromTicket(f.ticketId, admin(f), { draftsSeen: 'none' }))).toMatchObject({ code: 'WORK_ON_DRAFT' });
    });

    it('says how much of the work is on the draft, and asks again when more of it is by then', async () => {
      const first = await entry(f);
      const draft = await fromTicket(f);
      await entry(f); await entry(f);
      const err = await refused(f, () => svc.assembleDraftFromTicket(f.ticketId, admin(f), { draftsSeen: 'none' }));
      expect(err.details.onDrafts).toMatchObject({ shared: 1, of: 3 });
      // Somebody takes the other entries on the same draft meanwhile.
      const rest = (await statuses(f)).map((r) => r.id).filter((id) => id !== first);
      await withSystemDbAccessContext(async () => {
        const [line] = await db.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, draft.invoice.id));
        const { id: _id, ...copy } = line!;
        await db.insert(invoiceLines).values(rest.map((sourceId) => ({ ...copy, sourceId })));
      });
      const again = await refused(f, () => svc.assembleDraftFromTicket(f.ticketId, admin(f), { draftsSeen: err.details.onDrafts.seen }));
      expect(again.details.onDrafts).toMatchObject({ shared: 3, of: 3 });
    });

    it('counts a draft, and does not name it, for a person who may not read invoices', async () => {
      await entry(f);
      await fromTicket(f);
      const err = await refused(f, () => svc.assembleDraftFromTicket(f.ticketId, { ...admin(f), readsInvoices: false }, { draftsSeen: 'none' }));
      expect(err.details.onDrafts).toEqual({ drafts: [], hidden: 1, shared: 1, of: 1, seen: expect.any(String) });
    });

    it('the ticket names its drafts and invoices, without a voided one and without those of another ticket', async () => {
      await entry(f);
      const draft = await fromTicket(f);
      const voided = await fromTicket(f);
      await withSystemDbAccessContext(() => db.update(invoices).set({ status: 'void' }).where(eq(invoices.id, voided.invoice.id)));
      const other = await seed(currency, rate);
      await entry(other);
      await fromTicket(other);
      const named = await withDbAccessContext(ctx(f), () => review.listTicketInvoices(f.ticketId, admin(f)));
      expect(named).toEqual([{ id: draft.invoice.id, invoiceNumber: null, status: 'draft', sentAt: null, createdAt: draft.invoice.createdAt, issueDate: null }]);
      await expect(withDbAccessContext(ctx(f), () => review.listTicketInvoices(other.ticketId, admin(f)))).rejects.toMatchObject({ status: 404 });
    });
  });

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
    const ask = (actor: review.AssemblyActor) => withDbAccessContext(ctx(f), () => review.draftsOfContracts([plain, ofContract], actor));
    expect(await ask(admin(f))).toEqual([ofContract]);
    expect(await ask({ ...admin(f), accessibleOrgIds: [] })).toEqual([]);
    expect(await withSystemDbAccessContext(() => db.select({ id: invoiceLines.id }).from(invoiceLines).where(eq(invoiceLines.orgId, f.orgId)))).toHaveLength(2);
  });
});
