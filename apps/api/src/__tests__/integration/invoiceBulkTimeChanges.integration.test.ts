/**
 * Issuing several drafts at once when a timesheet was corrected meanwhile, over
 * the real routes, real Postgres and the unprivileged app role: the one read for
 * the question names exactly the drafts that differ, and nothing is issued with
 * hours nobody was asked about.
 */
import './setup';
import { describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';

vi.mock('../../services/invoiceEvents', () => ({ emitInvoiceEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../jobs/invoiceWorker', () => ({ enqueueInvoicePdfRender: vi.fn().mockResolvedValue(undefined) }));
const who = vi.hoisted(() => ({ auth: null as unknown, grants: [] as { resource: string; action: string }[] }));
vi.mock('../../middleware/auth', async (original) => ({
  ...await original<object>(),
  requireScope: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requirePermission: () => async (_c: unknown, next: () => Promise<void>) => next(),
}));

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { invoiceLines, invoices, timeEntries } from '../../db/schema';
import { dbAccessContextFromAuth, type AuthContext } from '../../middleware/auth';
import { assembleDraftFromOrg, createManualInvoice, issueInvoice, takeOverTimeHours } from '../../services/invoiceService';
import { invoiceBulkRoutes } from '../../routes/invoices/bulk';
import { seedGateOrg, type GateOrgFixture } from './multiCurrencyWave6GateFixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const sys = <T,>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);
const authOf = (f: GateOrgFixture) => ({
  user: { id: f.userId, email: 't@example.test', name: 'T' }, scope: 'partner', partnerId: f.partnerId, orgId: null,
  accessibleOrgIds: [f.orgId], orgCondition: () => undefined, canAccessOrg: (id: string) => id === f.orgId,
}) as unknown as AuthContext;
const as = <T,>(f: GateOrgFixture, fn: () => Promise<T>) => withDbAccessContext(dbAccessContextFromAuth(authOf(f)), fn);

const app = new Hono();
app.use('*', async (c, next) => {
  c.set('auth' as never, who.auth as never);
  c.set('permissions' as never, { permissions: who.grants } as never);
  await withDbAccessContext(dbAccessContextFromAuth(who.auth as AuthContext), next);
});
app.route('/', invoiceBulkRoutes);
const signIn = (f: GateOrgFixture) => { who.auth = authOf(f); who.grants = [{ resource: '*', action: '*' }]; };
const ask = async (ids: string[]) => (await (await app.request(`/bulk-time-changes?ids=${ids.join(',')}`)).json()) as { data: Array<{ invoiceId: string; lines: Array<{ lineId: string; lineQuantity: string; lineTotal: string; entryQuantity: string; entryTotal: string }> }> };
const issue = async (body: object) => {
  const res = await app.request('/bulk-issue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { data: Record<string, unknown> }).data;
};

/** A draft of its own month with one 90-minute entry at 100.00. */
async function draft(f: GateOrgFixture, month: string) {
  const [entry] = await sys(() => db.insert(timeEntries).values({
    partnerId: f.partnerId, orgId: f.orgId, userId: f.userId,
    startedAt: new Date(`2026-${month}-16T15:00:00Z`), endedAt: new Date(`2026-${month}-16T16:30:00Z`),
    durationMinutes: 90, description: `Work ${month}`, isBillable: true, hourlyRate: '100.00',
    billingStatus: 'not_billed', isApproved: true, currencyCode: 'USD',
  }).returning({ id: timeEntries.id }));
  const made = await as(f, () => assembleDraftFromOrg({ orgId: f.orgId, from: `2026-${month}-01`, to: `2026-${month}-28` }, f.actor));
  return { id: made.invoice.id, entryId: entry!.id };
}
const correct = (entryId: string, minutes: number, month: string, inside?: typeof db) => (inside ? (fn: () => Promise<unknown>) => fn() : sys)(async () => db.update(timeEntries).set({
  durationMinutes: minutes, startedAt: new Date(`2026-${month}-16T15:00:00Z`), endedAt: new Date(Date.parse(`2026-${month}-16T15:00:00Z`) + minutes * 60_000),
}).where(eq(timeEntries.id, entryId)));
const stored = (id: string) => sys(async () => {
  const [row] = await db.select({ status: invoices.status, total: invoices.total }).from(invoices).where(eq(invoices.id, id));
  return row!;
});

describe('issuing drafts at once after a timesheet was corrected', () => {
  runDb('names only the drafts that differ; another tenant gets none of them', async () => {
    const [f, other] = [await seedGateOrg('USD'), await seedGateOrg('USD')];
    const same = await draft(f, '07');
    const changed = await draft(f, '08');
    const hidden = await draft(f, '09');
    const blank = await as(f, () => createManualInvoice({ orgId: f.orgId }, f.actor));
    await correct(changed.entryId, 120, '08');
    await correct(hidden.entryId, 120, '09');
    await sys(() => db.update(invoiceLines).set({ customerVisible: false }).where(eq(invoiceLines.invoiceId, hidden.id)));
    const ids = [same.id, changed.id, hidden.id, blank.id];
    signIn(f);
    expect((await ask(ids)).data).toEqual([{
      invoiceId: changed.id, lines: [expect.objectContaining({ lineQuantity: '1.50', entryQuantity: '2.00', lineTotal: '150.00', entryTotal: '200.00' })],
    }]);
    signIn(other);
    expect((await ask(ids)).data).toEqual([]);
  });

  runDb('issues the others, leaves the unanswered one a draft, and issues it with the answer', async () => {
    const f = await seedGateOrg('USD');
    const same = await draft(f, '07');
    const keep = await draft(f, '08');
    const take = await draft(f, '09');
    await correct(keep.entryId, 120, '08');
    await correct(take.entryId, 180, '09');
    signIn(f);
    const first = await issue({ ids: [same.id, keep.id, take.id] });
    expect(first).toMatchObject({ succeeded: 1, skipped: 2, skippedReasons: { TIME_ENTRY_CHANGED: 2 }, leftOutForHours: [keep.id, take.id] });
    expect(await stored(same.id)).toEqual({ status: 'sent', total: '150.00' });
    expect(await stored(keep.id)).toEqual({ status: 'draft', total: '150.00' });

    const changes = new Map((await ask([keep.id, take.id])).data.map((d) => [d.invoiceId, d.lines]));
    // Corrected once more after it was shown: that answer is for other hours.
    await correct(take.entryId, 240, '09');
    const answers = () => [{ invoiceId: keep.id, keep: changes.get(keep.id) }, { invoiceId: take.id, take: changes.get(take.id) }];
    expect(await issue({ ids: [keep.id, take.id], timeChanges: answers() })).toMatchObject({ succeeded: 1, leftOutForHours: [take.id], notIssued: [take.id] });
    expect(await stored(keep.id)).toEqual({ status: 'sent', total: '150.00' });
    expect(await stored(take.id)).toEqual({ status: 'draft', total: '150.00' });

    changes.set(take.id, (await ask([take.id])).data[0]!.lines);
    expect(await issue({ ids: [take.id], timeChanges: [{ invoiceId: take.id, take: changes.get(take.id) }] })).toMatchObject({ succeeded: 1, leftOutForHours: [] });
    expect(await stored(take.id)).toEqual({ status: 'sent', total: '400.00' });
  });

  /** Corrects an entry on a connection of its own, and commits only once `during` waits for that row. */
  async function correctWhile<T>(entryId: string, minutes: number, month: string, during: () => Promise<T>): Promise<T> {
    let corrected!: () => void;
    const written = new Promise<void>((resolve) => { corrected = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const other = sys(async () => {
      await correct(entryId, minutes, month, db);
      corrected();
      await held;
    });
    await written;
    const result = during();
    try {
      await vi.waitFor(async () => {
        const waiting = await sys(async () => await db.execute(sql`select 1 from pg_locks where not granted`) as unknown as unknown[]);
        expect(waiting.length).toBeGreaterThan(0);
      }, { timeout: 5000, interval: 50 });
    } finally { release(); await other; }
    return result;
  }

  runDb.each([['kept', 'keep'], ['never shown', null]] as const)('a correction between the question and the lock: hours that were %s are not issued', async (_what, answer) => {
    const f = await seedGateOrg('USD');
    const one = await draft(f, '07');
    if (answer) await correct(one.entryId, 120, '07');
    signIn(f);
    const lines = answer ? (await ask([one.id])).data[0]!.lines : [];
    const body = { ids: [one.id], timeChanges: answer ? [{ invoiceId: one.id, keep: lines }] : [] };
    const result = await correctWhile(one.entryId, 180, '07', () => issue(body));
    expect(result).toMatchObject({ succeeded: 0, skipped: 1, leftOutForHours: [one.id], notIssued: [one.id] });
    expect(await stored(one.id)).toEqual({ status: 'draft', total: '150.00' });
    const [entry] = await sys(() => db.select({ status: timeEntries.billingStatus }).from(timeEntries).where(eq(timeEntries.id, one.entryId)));
    expect(entry!.status).toBe('not_billed');
  });

  runDb('a changed price of the line: neither kept nor taken over at an amount nobody saw', async () => {
    const f = await seedGateOrg('USD');
    const one = await draft(f, '07');
    await correct(one.entryId, 120, '07');
    signIn(f);
    const { lines } = (await ask([one.id])).data[0]!;
    await sys(() => db.update(invoiceLines).set({ unitPrice: '110.00', lineTotal: '165.00' }).where(eq(invoiceLines.invoiceId, one.id)));
    for (const answer of [{ keep: lines }, { take: lines }]) {
      expect(await issue({ ids: [one.id], timeChanges: [{ invoiceId: one.id, ...answer }] })).toMatchObject({ succeeded: 0, leftOutForHours: [one.id], hoursTakenNotIssued: [] });
    }
    expect((await stored(one.id)).status).toBe('draft');
    await expect(as(f, () => takeOverTimeHours(one.id, lines, f.actor))).rejects.toMatchObject({ code: 'TIME_ENTRY_CHANGED' });

    // Taken over at the amount of now, and the price of the line changed before the issue.
    const now = (await ask([one.id])).data[0]!.lines;
    await as(f, () => takeOverTimeHours(one.id, now, f.actor));
    await sys(() => db.update(invoiceLines).set({ unitPrice: '120.00', lineTotal: '240.00' }).where(eq(invoiceLines.invoiceId, one.id)));
    await expect(as(f, () => issueInvoice(one.id, f.actor, { timeChanges: { kept: [], taken: now } }))).rejects.toMatchObject({ code: 'TIME_ENTRY_CHANGED' });
    await sys(() => db.update(invoiceLines).set({ unitPrice: '110.00', lineTotal: '220.00' }).where(eq(invoiceLines.invoiceId, one.id)));
    expect((await as(f, () => issueInvoice(one.id, f.actor, { timeChanges: { kept: [], taken: now } }))).status).toBe('sent');
  });

  runDb('a caller that expects nothing issues as before and is told what differs', async () => {
    const f = await seedGateOrg('USD');
    const one = await draft(f, '07');
    await correct(one.entryId, 120, '07');
    const issued = await as(f, () => issueInvoice(one.id, f.actor));
    expect(issued.status).toBe('sent');
    expect(issued.timeEntryChanges).toEqual([expect.objectContaining({ lineQuantity: '1.50', entryQuantity: '2.00' })]);
  });
});
