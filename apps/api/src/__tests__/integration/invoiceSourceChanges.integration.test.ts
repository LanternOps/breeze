/**
 * Work that was written off, priced anew or deleted after the draft was made,
 * over the real routes, real Postgres and the unprivileged app role: the
 * question before the issue names it, the answer is checked again under the
 * locks, and nothing is issued at an amount the person was not shown.
 */
import './setup';
import { describe, expect, it, vi } from 'vitest';
import { asc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';

vi.mock('../../services/invoiceEvents', () => ({ emitInvoiceEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../jobs/invoiceWorker', () => ({ enqueueInvoicePdfRender: vi.fn().mockResolvedValue(undefined) }));
const who = vi.hoisted(() => ({ auth: null as unknown, grants: [] as { resource: string; action: string }[] }));
vi.mock('../../middleware/auth', async (original) => ({
  ...await original<object>(),
  requireScope: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requirePermission: () => async (_c: unknown, next: () => Promise<void>) => next(),
}));

import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { invoiceLines, invoices, ticketParts, tickets, timeEntries } from '../../db/schema';
import { dbAccessContextFromAuth, type AuthContext } from '../../middleware/auth';
import { assembleDraftFromOrg, assembleDraftFromTicket, issueInvoice } from '../../services/invoiceService';
import { invoiceBulkRoutes } from '../../routes/invoices/bulk';
import { invoiceCrudRoutes } from '../../routes/invoices/invoices';
import { invoiceLifecycleRoutes } from '../../routes/invoices/lifecycle';
import { registerBillingTools } from '../../services/aiToolsBilling';
import type { AiTool } from '../../services/aiTools';
import { createOrganization } from './db-utils';
import { seedGateOrg, type GateOrgFixture } from './multiCurrencyWave6GateFixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const sys = <T,>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);
const authOf = (f: GateOrgFixture) => ({
  user: { id: f.userId, email: 't@example.com', name: 'T' }, scope: 'partner', partnerId: f.partnerId, orgId: null,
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
app.route('/', invoiceCrudRoutes);
app.route('/', invoiceLifecycleRoutes);
const signIn = (f: GateOrgFixture) => { who.auth = authOf(f); who.grants = [{ resource: '*', action: '*' }]; };

interface Change {
  lineId: string; kind: string; keepable: boolean; description: string | null;
  lineQuantity: string; lineUnitPrice: string; lineTotal: string;
  sourceQuantity: string | null; sourceUnitPrice: string | null; sourceTotal: string | null;
}
const call = async (path: string, body?: object) => {
  const res = await app.request(path, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as { data: never; code?: string; error?: string; details?: { lineIds?: string[] } } };
};
const ask = async (id: string) => (await call(`/${id}/time-changes`)).body.data as { lines: unknown[]; changes: Change[] };
const take = (id: string, changes: Change[]) => call(`/${id}/time-changes`, { changes });
const issue = (id: string, kept: Change[] = [], taken: Change[] = []) => call(`/${id}/issue`, { sourceChanges: { kept, taken } });

const stored = (id: string) => sys(async () => {
  const [row] = await db.select({ status: invoices.status, total: invoices.total }).from(invoices).where(eq(invoices.id, id));
  const lines = await db.select({ quantity: invoiceLines.quantity, unitPrice: invoiceLines.unitPrice, lineTotal: invoiceLines.lineTotal })
    .from(invoiceLines).where(eq(invoiceLines.invoiceId, id)).orderBy(asc(invoiceLines.sortOrder));
  return { ...row!, lines };
});

/** A draft from a ticket with one hour and one part, both at `price`. */
async function draft(currency: string, price: string) {
  const f = await seedGateOrg(currency);
  const [ticket] = await sys(() => db.insert(tickets).values({
    partnerId: f.partnerId, orgId: f.orgId, ticketNumber: `SC-${f.orgId.slice(0, 8)}`, subject: 'Printer', source: 'manual',
  } as never).returning({ id: tickets.id }));
  const [entry] = await sys(() => db.insert(timeEntries).values({
    partnerId: f.partnerId, orgId: f.orgId, userId: f.userId, ticketId: ticket!.id,
    startedAt: new Date('2026-09-16T15:00:00Z'), endedAt: new Date('2026-09-16T16:00:00Z'), durationMinutes: 60,
    description: 'Replaced toner', isBillable: true, hourlyRate: price, billingStatus: 'not_billed', isApproved: true, currencyCode: currency,
  }).returning({ id: timeEntries.id }));
  const [part] = await sys(() => db.insert(ticketParts).values({
    orgId: f.orgId, ticketId: ticket!.id, description: 'Toner', quantity: '1', unitPrice: price, costBasis: '10.00',
    isBillable: true, billingStatus: 'not_billed', currencyCode: currency, addedBy: f.userId,
  } as never).returning({ id: ticketParts.id }));
  const made = await as(f, () => assembleDraftFromTicket(ticket!.id, f.actor));
  signIn(f);
  return { f, id: made.invoice.id, entryId: entry!.id, partId: part!.id, ticketId: ticket!.id };
}
const editEntry = (id: string, set: object) => sys(() => db.update(timeEntries).set(set).where(eq(timeEntries.id, id)));
const editPart = (id: string, set: object) => sys(() => db.update(ticketParts).set(set).where(eq(ticketParts.id, id)));
const writeOff = { isBillable: false, hourlyRate: null, coverage: 'non_billable' } as const;

describe.each([
  { currency: 'USD', price: '100.00', half: '50.00', both: '200.00', sixty: '60.00', thirty: '30.00' },
  { currency: 'JPY', price: '10000.00', half: '5000.00', both: '20000.00', sixty: '6000.00', thirty: '3000.00' },
])('what changed after the draft ($currency)', ({ currency, price, half, both, sixty, thirty }) => {
  runDb('an hour set to not billable is named, and comes off only when the person takes it', async () => {
    const d = await draft(currency, price);
    await editEntry(d.entryId, writeOff);
    const { changes } = await ask(d.id);
    expect(changes).toEqual([expect.objectContaining({
      kind: 'not_billable', keepable: true, description: 'Replaced toner', lineTotal: price, sourceQuantity: null, sourceUnitPrice: null, sourceTotal: null,
    })]);
    // Nobody was asked: not issued at the old amount.
    expect((await issue(d.id)).body.code).toBe('TIME_ENTRY_CHANGED');
    expect(await stored(d.id)).toMatchObject({ status: 'draft', total: both });
    expect((await take(d.id, changes)).status).toBe(200);
    expect(await stored(d.id)).toMatchObject({ status: 'draft', total: price, lines: [{ lineTotal: price }] });
    expect((await issue(d.id, [], changes)).status).toBe(200);
    expect(await stored(d.id)).toMatchObject({ status: 'sent', total: price });
  });

  runDb('an hour that is not billable any more can be kept: issued at the old amount, and marked as billed', async () => {
    const d = await draft(currency, price);
    await editEntry(d.entryId, writeOff);
    const { changes } = await ask(d.id);
    expect((await issue(d.id, changes)).status).toBe(200);
    expect(await stored(d.id)).toMatchObject({ status: 'sent', total: both, lines: [{ lineTotal: price }, { lineTotal: price }] });
    const [entry] = await sys(() => db.select({ billingStatus: timeEntries.billingStatus }).from(timeEntries).where(eq(timeEntries.id, d.entryId)));
    expect(entry!.billingStatus).toBe('billed');
  });

  runDb('a lower rate: both prices are shown, kept or taken', async () => {
    const [keeps, takes] = [await draft(currency, price), await draft(currency, price)];
    for (const d of [keeps, takes]) await editEntry(d.entryId, { hourlyRate: half });
    signIn(keeps.f);
    const kept = (await ask(keeps.id)).changes;
    expect(kept).toEqual([expect.objectContaining({
      kind: 'changed', lineQuantity: '1.00', lineUnitPrice: price, lineTotal: price, sourceQuantity: '1.00', sourceUnitPrice: half, sourceTotal: half,
    })]);
    expect((await issue(keeps.id, kept)).status).toBe(200);
    expect(await stored(keeps.id)).toMatchObject({ status: 'sent', total: both });
    signIn(takes.f);
    const taken = (await ask(takes.id)).changes;
    expect((await take(takes.id, taken)).status).toBe(200);
    expect((await issue(takes.id, [], taken)).status).toBe(200);
    const after = await stored(takes.id);
    expect(after.status).toBe('sent');
    expect(after.lines).toEqual(expect.arrayContaining([{ quantity: '1.00', unitPrice: half, lineTotal: half }]));
  });

  runDb('a part with another quantity and price, and one that was deleted', async () => {
    const d = await draft(currency, price);
    await editPart(d.partId, { quantity: '2', unitPrice: thirty });
    const { changes } = await ask(d.id);
    expect(changes).toEqual([expect.objectContaining({
      kind: 'changed', keepable: true, description: 'Toner', lineQuantity: '1.00', lineTotal: price, sourceQuantity: '2.00', sourceUnitPrice: thirty, sourceTotal: sixty,
    })]);
    expect((await take(d.id, changes)).status).toBe(200);
    expect((await stored(d.id)).lines).toEqual(expect.arrayContaining([{ quantity: '2.00', unitPrice: thirty, lineTotal: sixty }]));

    await sys(() => db.delete(ticketParts).where(eq(ticketParts.id, d.partId)));
    const gone = (await ask(d.id)).changes;
    expect(gone).toEqual([expect.objectContaining({ kind: 'gone', keepable: false, lineTotal: sixty, sourceTotal: null })]);
    // It cannot be kept: there is nothing left to mark as billed.
    expect(await issue(d.id, gone)).toMatchObject({ status: 409, body: { code: 'SOURCE_NOT_FOUND' } });
    expect((await take(d.id, gone)).status).toBe(200);
    expect((await issue(d.id, [], gone)).status).toBe(200);
    expect(await stored(d.id)).toMatchObject({ status: 'sent', total: price });
  });
});

describe('the answer is checked again', () => {
  runDb('a price that moved after the question is neither kept nor taken', async () => {
    const d = await draft('USD', '100.00');
    await editEntry(d.entryId, { hourlyRate: '50.00' });
    const { changes } = await ask(d.id);
    await editEntry(d.entryId, { hourlyRate: '40.00' });
    expect(await take(d.id, changes)).toMatchObject({ status: 409, body: { code: 'TIME_ENTRY_CHANGED' } });
    expect(await issue(d.id, changes)).toMatchObject({ status: 409, body: { code: 'TIME_ENTRY_CHANGED' } });
    expect(await stored(d.id)).toMatchObject({ status: 'draft', total: '200.00' });
    const now = (await ask(d.id)).changes;
    expect((await take(d.id, now)).status).toBe(200);
    // Somebody typed another price into the line after it was taken over.
    await sys(() => db.update(invoiceLines).set({ unitPrice: '45.00', lineTotal: '45.00' }).where(eq(invoiceLines.id, now[0]!.lineId)));
    expect((await issue(d.id, [], now)).body.code).toBe('TIME_ENTRY_CHANGED');
    expect((await stored(d.id)).status).toBe('draft');
  });

  // The other connection holds the hour while the answer arrives: the answer waits for it and is compared with what it wrote.
  runDb.each([['take', '40.00'], ['issue', '40.00'], ['take', '50.00'], ['issue', '50.00']] as const)('%s while another connection changes the hour to %s', async (how, rate) => {
    const d = await draft('USD', '100.00');
    await editEntry(d.entryId, { hourlyRate: '50.00' });
    const { changes } = await ask(d.id);
    let commit!: () => void;
    const held = new Promise<void>((resolve) => { commit = resolve; });
    let wrote!: () => void;
    const written = new Promise<void>((resolve) => { wrote = resolve; });
    const other = runOutsideDbContext(() => sys(async () => {
      await db.update(timeEntries).set({ hourlyRate: rate }).where(eq(timeEntries.id, d.entryId));
      wrote();
      await held;
    }));
    await written;
    const answer = how === 'take' ? take(d.id, changes) : issue(d.id, changes);
    const waits = () => sys(async () => ((await db.execute(sql`
      SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)) as unknown as unknown[]).length);
    try {
      await vi.waitFor(async () => expect(await waits()).toBe(1), { timeout: 5000, interval: 20 });
    } finally {
      commit();
      await other;
    }
    if (rate === '50.00') {
      // It wrote what was shown: the answer still fits.
      expect((await answer).status).toBe(200);
      expect(await stored(d.id)).toMatchObject(how === 'take' ? { status: 'draft', total: '150.00' } : { status: 'sent', total: '200.00' });
      return;
    }
    expect(await answer).toMatchObject({ status: 409, body: { code: 'TIME_ENTRY_CHANGED' } });
    expect(await stored(d.id)).toMatchObject({ status: 'draft', total: '200.00' });
  });

  runDb('a part deleted after the question is named in a new question, not refused with an id', async () => {
    const d = await draft('USD', '100.00');
    expect((await ask(d.id)).changes).toEqual([]);
    await sys(() => db.delete(ticketParts).where(eq(ticketParts.id, d.partId)));
    expect(await issue(d.id)).toMatchObject({ status: 409, body: { code: 'TIME_ENTRY_CHANGED' } });
  });

  runDb('an invoice with nothing left on it is not made', async () => {
    const d = await draft('USD', '100.00');
    await editEntry(d.entryId, writeOff);
    await sys(() => db.delete(ticketParts).where(eq(ticketParts.id, d.partId)));
    const { changes } = await ask(d.id);
    expect(changes).toHaveLength(2);
    expect(await take(d.id, changes)).toMatchObject({ status: 409, body: { code: 'NO_VISIBLE_LINES' } });
    expect(await stored(d.id)).toMatchObject({ status: 'draft', total: '200.00' });
  });

  runDb('work that a contract covers now, or that moved to another customer, can only come off; a hidden line too', async () => {
    const d = await draft('USD', '100.00');
    await editEntry(d.entryId, { billingStatus: 'contract', coverage: 'included', hourlyRate: null });
    await sys(() => db.update(invoiceLines).set({ customerVisible: false }).where(eq(invoiceLines.sourceId, d.entryId)));
    const { lines, changes } = await ask(d.id);
    expect(lines).toEqual([]);
    expect(changes).toEqual([expect.objectContaining({ kind: 'not_billable', keepable: false, sourceTotal: null })]);
    // A hidden line that only costs something else is no question: the customer does not pay it.
    await editEntry(d.entryId, { billingStatus: 'not_billed', coverage: 'billable', hourlyRate: '70.00' });
    expect((await ask(d.id)).changes).toEqual([]);
    const other = await sys(() => createOrganization({ partnerId: d.f.partnerId, currencyCode: 'USD' }));
    await sys(() => db.update(timeEntries).set({ orgId: other.id, ticketId: null }).where(eq(timeEntries.id, d.entryId)));
    expect((await ask(d.id)).changes).toEqual([expect.objectContaining({ kind: 'gone', keepable: false })]);
  });
});

describe('a caller that does not know the new answer', () => {
  runDb('issues as before, with and without a body, and reads the hours as before', async () => {
    const d = await draft('USD', '100.00');
    await editEntry(d.entryId, { hourlyRate: '50.00' });
    expect((await ask(d.id)).lines).toEqual([]);
    const res = await app.request(`/${d.id}/issue`, { method: 'POST', headers: { 'content-type': 'application/json' } });
    expect(res.status).toBe(200);
    expect(await stored(d.id)).toMatchObject({ status: 'sent', total: '200.00' });
  });

  runDb('the refusals name the line, never an id', async () => {
    const d = await draft('USD', '100.00');
    await editPart(d.partId, { billingStatus: 'billed' });
    const billed = await call(`/${d.id}/issue`, {});
    expect(billed).toMatchObject({ status: 409, body: { code: 'SOURCE_ALREADY_BILLED' } });
    await sys(() => db.delete(ticketParts).where(eq(ticketParts.id, d.partId)));
    const gone = await call(`/${d.id}/issue`, {});
    expect(gone).toMatchObject({ status: 409, body: { code: 'SOURCE_NOT_FOUND' } });
    const [line] = await sys(() => db.select({ id: invoiceLines.id }).from(invoiceLines).where(eq(invoiceLines.sourceId, d.partId)));
    for (const { body } of [billed, gone]) {
      expect(body.error).toContain('Toner');
      expect(body.error).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
      expect(body.details?.lineIds).toEqual([line!.id]);
    }
  });
});

describe('several drafts at once', () => {
  /** A draft of its own month with one hour. */
  async function monthDraft(f: GateOrgFixture, month: string) {
    const [entry] = await sys(() => db.insert(timeEntries).values({
      partnerId: f.partnerId, orgId: f.orgId, userId: f.userId,
      startedAt: new Date(`2026-${month}-16T15:00:00Z`), endedAt: new Date(`2026-${month}-16T16:00:00Z`), durationMinutes: 60,
      description: `Work ${month}`, isBillable: true, hourlyRate: '100.00', billingStatus: 'not_billed', isApproved: true, currencyCode: 'USD',
    }).returning({ id: timeEntries.id }));
    const made = await as(f, () => assembleDraftFromOrg({ orgId: f.orgId, from: `2026-${month}-01`, to: `2026-${month}-28` }, f.actor));
    return { id: made.invoice.id, entryId: entry!.id };
  }
  const read = async (ids: string[]) => (await call(`/bulk-time-changes?ids=${ids.join(',')}`)).body as unknown as { data: unknown[]; changes: Array<{ invoiceId: string; changes: Change[] }> };
  const bulk = async (ids: string[], timeChanges: object[]) => (await call('/bulk-issue', { ids, timeChanges })).body.data as { succeeded: number; leftOutForHours: string[]; notIssued: string[] };

  runDb('names each draft that differs, and leaves out what changed after the question', async () => {
    const f = await seedGateOrg('USD');
    const [same, lower, late] = [await monthDraft(f, '07'), await monthDraft(f, '08'), await monthDraft(f, '09')];
    await editEntry(lower.entryId, { hourlyRate: '50.00' });
    signIn(f);
    const ids = [same.id, lower.id, late.id];
    const first = await read(ids);
    expect(first.data).toEqual([]);
    expect(first.changes).toEqual([{ invoiceId: lower.id, changes: [expect.objectContaining({ kind: 'changed', lineTotal: '100.00', sourceTotal: '50.00' })] }]);
    await editEntry(late.entryId, { hourlyRate: '10.00' });
    const none = (invoiceId: string) => ({ invoiceId, changes: { take: [], keep: [] } });
    const result = await bulk(ids, [none(same.id), none(late.id), { invoiceId: lower.id, changes: { take: first.changes[0]!.changes, keep: [] } }]);
    expect(result).toMatchObject({ succeeded: 2, leftOutForHours: [late.id], notIssued: [late.id] });
    expect(await stored(lower.id)).toMatchObject({ status: 'sent', total: '50.00' });
    expect(await stored(late.id)).toMatchObject({ status: 'draft', total: '100.00' });
    // Kept: issued as it is.
    const now = (await read([late.id])).changes[0]!.changes;
    expect(await bulk([late.id], [{ invoiceId: late.id, changes: { take: [], keep: now } }])).toMatchObject({ succeeded: 1 });
    expect(await stored(late.id)).toMatchObject({ status: 'sent', total: '100.00' });
  });

  runDb('another tenant is told nothing', async () => {
    const [f, other] = [await seedGateOrg('USD'), await seedGateOrg('USD')];
    const one = await monthDraft(f, '07');
    await editEntry(one.entryId, { hourlyRate: '50.00' });
    signIn(other);
    expect((await read([one.id])).changes).toEqual([]);
    expect((await call(`/${one.id}/time-changes`)).status).toBe(404);
    await expect(as(other, () => issueInvoice(one.id, other.actor))).rejects.toMatchObject({ status: 404 });
  });
});

describe('the AI tools', () => {
  const tools = new Map<string, AiTool>();
  registerBillingTools(tools);
  const run = async (d: { f: GateOrgFixture }, tool: string, input: object) =>
    JSON.parse(await as(d.f, () => tools.get(tool)!.handler(input as never, authOf(d.f)) as Promise<string>));

  runDb.each([['USD', '100.00', '50.00', '200.00', '150.00'], ['JPY', '10000.00', '5000.00', '20000.00', '15000.00']])('name what changed before the issue, and issue with the answer (%s)', async (currency, price, half, both, lower) => {
    const [keeps, takes] = [await draft(currency, price), await draft(currency, price)];
    for (const d of [keeps, takes]) await editEntry(d.entryId, { hourlyRate: half });
    const refused = await run(keeps, 'manage_invoices', { action: 'issue', invoiceId: keeps.id });
    expect(refused).toMatchObject({ code: 'TIME_ENTRY_CHANGED', changes: [{ kind: 'changed', lineTotal: price, sourceTotal: half }] });
    expect(await stored(keeps.id)).toMatchObject({ status: 'draft', total: both });
    await run(keeps, 'manage_invoices', { action: 'issue', invoiceId: keeps.id, sourceChanges: { kept: refused.changes, taken: [] } });
    expect(await stored(keeps.id)).toMatchObject({ status: 'sent', total: both });

    // Taken over: the tool writes the line with its own action first.
    const { sourceChanges } = await run(takes, 'get_invoice', { invoiceId: takes.id });
    expect(sourceChanges).toMatchObject([{ sourceQuantity: '1.00', sourceUnitPrice: half }]);
    await run(takes, 'manage_invoices', { action: 'update_line', invoiceId: takes.id, lineId: sourceChanges[0].lineId, patch: { quantity: 1, unitPrice: Number(half) } });
    await run(takes, 'manage_invoices', { action: 'issue', invoiceId: takes.id, sourceChanges: { kept: [], taken: sourceChanges } });
    expect(await stored(takes.id)).toMatchObject({ status: 'sent', total: lower });
  });
});
