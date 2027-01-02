import './setup';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Side effects behind the invoice, not what is under test here.
vi.mock('../../services/invoiceEvents', () => ({ emitInvoiceEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../jobs/invoiceWorker', () => ({ enqueueInvoicePdfRender: vi.fn().mockResolvedValue(undefined) }));

import { asc, eq } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  contractBillingPeriods, contractHourPeriods, contractLines, contracts, invoiceLines, invoices, organizations, partners, ticketParts, tickets, timeEntries, users,
} from '../../db/schema';
import * as svc from '../../services/invoiceService';
import * as review from '../../services/invoiceAssemblyReview';
import { readInvoiceSource } from '../../services/invoiceSource';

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
const running = (f: Fixture, patch: EntryPatch = {}) => entry(f, { endedAt: null, durationMinutes: null, startedAt: at(0), description: 'Running', ...patch });

const ctx = (f: Fixture): DbAccessContext => ({ scope: 'partner', orgId: null, accessibleOrgIds: [f.orgId], accessiblePartnerIds: [f.partnerId], userId: f.userId });
const admin = (f: Fixture): review.AssemblyActor => ({
  userId: f.userId, partnerId: f.partnerId, accessibleOrgIds: [f.orgId], seesAllTime: true, readsInvoices: true, readsTime: true, readsTickets: true,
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

  describe('work that is left out', () => {
    it('counts and names older, waiting and running entries, and bills none of them', async () => {
      const billed = await entry(f);
      const older = await entry(f, { startedAt: at(49), description: 'Seven weeks ago' });
      const waiting = await entry(f, { billingStatus: 'awaiting_approval', description: 'Waits' });
      const timer = await running(f);
      // Not left out: written off, covered, not billable.
      await entry(f, { billingStatus: 'no_charge', startedAt: at(49) });
      await entry(f, { billingStatus: 'contract', startedAt: at(49) });
      await entry(f, { isBillable: false, startedAt: at(49) });

      const out = await fromOrg(f, 'none');
      expect(out.invoice.total).toBe(total);
      expect(out.lines.map((l) => l.sourceId)).toEqual([billed]);
      expect(out.leftOut).toEqual({
        older: { count: 1, entries: [{ timeEntryId: older, ticketId: f.ticketId, description: 'Seven weeks ago', day: iso(at(49)), hours: '1.00', technicianId: f.userId, technicianName: 'Tech a' }] },
        waiting: { count: 1, entries: [expect.objectContaining({ timeEntryId: waiting, hours: '1.00' })] },
        running: { count: 1, entries: [expect.objectContaining({ timeEntryId: timer })] },
      });
      expect(out.leftOut.running.entries[0]).not.toHaveProperty('hours');
      const now = Object.fromEntries((await statuses(f)).map((r) => [r.id, r.s]));
      expect([now[older], now[waiting], now[timer]]).toEqual(['not_billed', 'awaiting_approval', 'not_billed']);
    });

    it('the ticket has no period: older work is on the draft, waiting and running work is named', async () => {
      await entry(f, { startedAt: at(49) });
      await entry(f, { billingStatus: 'awaiting_approval' });
      await running(f);
      const out = await fromTicket(f, 'none');
      expect(out.invoice.total).toBe(total);
      expect([out.leftOut.older.count, out.leftOut.waiting.count, out.leftOut.running.count]).toEqual([0, 1, 1]);
    });

    it('says it also when there is nothing to invoice', async () => {
      await running(f);
      const err = await refused(f, () => svc.assembleDraftFromTicket(f.ticketId, admin(f)));
      expect(err).toMatchObject({ code: 'NOTHING_TO_INVOICE', details: { leftOut: { running: { count: 1 } } } });
      expect(await invoicesOf(f)).toEqual([]);
    });

    it('older work that is on a draft already is not called left out', async () => {
      await entry(f, { startedAt: at(49) });
      await fromTicket(f);
      await entry(f);
      expect((await fromOrg(f)).leftOut.older).toEqual({ count: 0, entries: [] });
    });

    it('in the evening west of UTC a timer of today is counted, and for a period that is over it is not', async () => {
      const asOf = new Date('2026-07-16T00:30:00Z'); // 15 July, 17:30 in Los Angeles
      await running(f, { startedAt: new Date('2026-07-16T00:05:00Z') });
      await entry(f, { startedAt: new Date('2026-07-15T23:10:00Z'), billingStatus: 'awaiting_approval' });
      const ask = (from: string, to: string) => withDbAccessContext(ctx(f), () => review.leftOutOfOrg(f.orgId, { from, to, timeZone: 'America/Los_Angeles' }, admin(f), asOf));
      const today = await ask('2026-07-01', '2026-07-15');
      expect([today.waiting.count, today.running.count]).toEqual([1, 1]);
      const before = await ask('2026-06-01', '2026-06-30');
      expect([before.waiting.count, before.running.count]).toEqual([0, 0]);
    });

    it('names fifty of a group, the oldest first, and counts all', async () => {
      await withSystemDbAccessContext(() => db.insert(timeEntries).values(Array.from({ length: 53 }, (_, i) => ({
        partnerId: f.partnerId, orgId: f.orgId, userId: f.userId, ticketId: f.ticketId, startedAt: at(100 - i), endedAt: new Date(at(100 - i).getTime() + 3_600_000),
        durationMinutes: 60, description: `Old ${i}`, isBillable: true, hourlyRate: rate, billingStatus: 'not_billed' as const, isApproved: true, currencyCode: currency,
      }))));
      const { older } = (await refused(f, () => svc.assembleDraftFromOrg(month(f), admin(f)))).details.leftOut;
      expect(older.count).toBe(53);
      expect(older.entries.map((e: review.LeftOutEntry) => e.description)).toEqual(Array.from({ length: 50 }, (_, i) => `Old ${i}`));
    });

    it('names only entries that the person may open; the others are counted', async () => {
      const waits = (patch: EntryPatch) => entry(f, { billingStatus: 'awaiting_approval', ...patch });
      const mine = await waits({});
      const theirs = await waits({ userId: f.otherUserId });
      await waits({ userId: f.otherUserId, ticketId: null });
      await entry(f);
      const technician = { ...admin(f), seesAllTime: false };
      const some = (await fromOrg(f, undefined, technician)).leftOut.waiting;
      expect(some.count).toBe(3);
      // One's own on the timesheet; a colleague's on the ticket, where its time is listed, without the person.
      expect(some.entries.map((e) => [e.timeEntryId, e.technicianId]).sort()).toEqual([[mine, f.userId], [theirs, undefined]].sort());
      expect(some.entries.every((e) => e.technicianName === undefined)).toBe(true);
      expect((await fromOrg(f, undefined, { ...technician, readsTickets: false })).leftOut.waiting.entries.map((e) => e.timeEntryId)).toEqual([mine]);
      expect((await fromOrg(f, undefined, { ...technician, readsTime: false })).leftOut.waiting).toEqual({ count: 3, entries: [] });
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

  it('knows the draft of hours over a block after its contract line was removed by hand', async () => {
    await entry(f);
    const plain = (await fromTicket(f)).invoice.id;
    const overage = (await fromTicket(f)).invoice.id;
    const neighbour = await seed(currency, rate);
    await entry(neighbour);
    const foreign = (await fromTicket(neighbour)).invoice.id;
    // No line of the contract and no billing period is left: only the closed hours name the draft.
    await withSystemDbAccessContext(async () => {
      for (const [g, invoiceId] of [[f, overage], [neighbour, foreign]] as const) {
        const [c] = await db.insert(contracts).values({
          partnerId: g.partnerId, orgId: g.orgId, name: 'Hours', status: 'active', billingTiming: 'arrears', intervalMonths: 1, startDate: '2026-07-01', currencyCode: currency,
        } as never).returning({ id: contracts.id });
        const [line] = await db.insert(contractLines).values({
          contractId: c!.id, orgId: g.orgId, lineType: 'hour_block', description: 'Support hours', unitPrice: '1000.00', taxable: true,
          includedQuantity: '10.00', overageMode: 'bill', overageUnitPrice: '150.00', rolloverPolicy: 'none', hourBlockFirstPeriodStart: '2026-07-01',
        }).returning({ id: contractLines.id });
        await db.insert(contractHourPeriods).values({
          contractLineId: line!.id, contractId: c!.id, orgId: g.orgId, periodStart: '2026-07-01', periodEnd: '2026-08-01',
          includedHours: '10.00', carriedInHours: '0.00', consumedHours: '12.00', overageHours: '2.00', carriedOutHours: '0.00',
          entryCount: 1, overageUnitPrice: '150.00', currencyCode: currency, overageInvoiceId: invoiceId, closeSource: 'close_out',
        });
      }
    });
    const ask = (actor: review.AssemblyActor) => withDbAccessContext(ctx(f), () => review.draftsOfContracts([plain, overage, foreign], actor));
    expect(await ask(admin(f))).toEqual([overage]);
    expect(await ask({ ...admin(f), accessibleOrgIds: [] })).toEqual([]);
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

  describe.each(['billing period', 'closed hours'] as const)('a reissued draft without its contract line, for the %s', (kind) => {
    /** `hops` void invoices, the oldest one recorded with the period, and the draft that was reissued last. */
    async function reissued(g: Fixture, hops = 1, claimedBy = g): Promise<string> {
      return withSystemDbAccessContext(async () => {
        const [c] = await db.insert(contracts).values({
          partnerId: claimedBy.partnerId, orgId: claimedBy.orgId, name: 'Care', status: 'active', billingTiming: 'advance', intervalMonths: 1, startDate: '2026-07-01', currencyCode: currency,
        } as never).returning({ id: contracts.id });
        let last: { id: string } | undefined;
        for (let n = 0; n <= hops; n++) {
          const of = n === 0 ? claimedBy : g;
          [last] = await db.insert(invoices).values({
            partnerId: of.partnerId, orgId: of.orgId, currencyCode: currency, status: n === hops ? 'draft' : 'void', replacesInvoiceId: last?.id ?? null,
          }).returning({ id: invoices.id });
          if (n > 0) continue;
          if (kind === 'billing period') {
            await db.insert(contractBillingPeriods).values({ contractId: c!.id, orgId: of.orgId, periodStart: '2026-07-01', periodEnd: '2026-08-01', invoiceId: last!.id });
            continue;
          }
          const [line] = await db.insert(contractLines).values({
            contractId: c!.id, orgId: of.orgId, lineType: 'hour_block', description: 'Support hours', unitPrice: '1000.00', taxable: true,
            includedQuantity: '10.00', overageMode: 'bill', overageUnitPrice: '150.00', rolloverPolicy: 'none', hourBlockFirstPeriodStart: '2026-07-01',
            // Retired: an organization has one live block at most.
            hourBlockRetiredAt: new Date(),
          }).returning({ id: contractLines.id });
          await db.insert(contractHourPeriods).values({
            contractLineId: line!.id, contractId: c!.id, orgId: of.orgId, periodStart: '2026-07-01', periodEnd: '2026-08-01',
            includedHours: '10.00', carriedInHours: '0.00', consumedHours: '12.00', overageHours: '2.00', carriedOutHours: '0.00',
            entryCount: 1, overageUnitPrice: '150.00', currencyCode: currency, overageInvoiceId: last!.id, closeSource: 'close_out',
          });
        }
        return last!.id;
      });
    }
    /** What the question of a single delete says of these drafts. */
    const single = (c: DbAccessContext, ids: string[]) => withDbAccessContext(c, async () => {
      const known: string[] = [];
      for (const id of ids) {
        const [row] = await db.select().from(invoices).where(eq(invoices.id, id));
        if (row && (await readInvoiceSource(row, { canReadQuotes: false })).billsPeriod) known.push(id);
      }
      return known.sort();
    });

    it('is known, and the draft of a neighbour is not named', async () => {
      await entry(f);
      const plain = (await fromTicket(f)).invoice.id;
      const draft = await reissued(f);
      const foreign = await reissued(await seed(currency, rate));
      const ids = [plain, draft, foreign];
      const ask = (actor: review.AssemblyActor) => withDbAccessContext(ctx(f), () => review.draftsOfContracts(ids, actor));
      expect(await ask(admin(f))).toEqual([draft]);
      expect(await single(ctx(f), ids)).toEqual([draft]);
      expect(await ask({ ...admin(f), accessibleOrgIds: [] })).toEqual([]);
    });

    it('is followed ten steps back and only inside its organization, as for a single delete', async () => {
      const neighbour = await seed(currency, rate);
      const ten = await reissued(f, 10);
      const ids = [ten, await reissued(f, 11), await reissued(f, 1, neighbour)];
      // Somebody who may open both organizations, so that the chain alone decides.
      const both = { ...ctx(f), accessibleOrgIds: [f.orgId, neighbour.orgId], accessiblePartnerIds: [f.partnerId, neighbour.partnerId] };
      const actor = { ...admin(f), accessibleOrgIds: [f.orgId, neighbour.orgId] };
      expect(await withDbAccessContext(both, () => review.draftsOfContracts(ids, actor))).toEqual([ten]);
      expect(await single(both, ids)).toEqual([ten]);
    });
  });
});
