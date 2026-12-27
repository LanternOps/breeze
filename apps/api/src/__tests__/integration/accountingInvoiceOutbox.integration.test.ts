/**
 * #15344: an invoice push or void is owed on the mapping row until it has gone
 * through, and an invoice that the books already hold is not created twice.
 *
 * Real: Postgres, RLS, the issue and void services, the queue in Redis, the
 * worker's job handler and the coordinator. Fake: QuickBooks and Xero, at the
 * fetch boundary (accountingFakeBooks.ts). No BullMQ worker runs; a test takes
 * the job out of the queue and runs it, or loses it.
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { accountingConnections, accountingEntityMappings, invoiceLines, invoices } from '../../db/schema';
import { createOrganization, createPartner } from './db-utils';
import { FakeBooks } from './accountingFakeBooks';
import { replayMigration } from './replayMigration';
import { deleteConnection, resetConnectionForRealmChange, upsertConnection } from '../../services/accounting/accountingConnectionService';
import { pushInvoiceToAccounting } from '../../services/accounting/accountingInvoicePush';
import { getAccountingSyncQueue, processAccountingSyncJob, sweepOwedInvoiceWork, type AccountingSyncJobData } from '../../jobs/accountingSyncWorker';
import { issueInvoice, voidInvoice } from '../../services/invoiceService';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const system = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);
const later = (ms: number) => new Date(Date.now() + ms);
type Provider = 'quickbooks' | 'xero';

let books: FakeBooks;
beforeEach(async () => {
  books = new FakeBooks();
  vi.spyOn(globalThis, 'fetch').mockImplementation(books.fetch as typeof fetch);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await getAccountingSyncQueue().obliterate({ force: true });
});
afterEach(() => { vi.restoreAllMocks(); });

async function fixture(provider: Provider = 'quickbooks', opts: { pushMode?: 'auto' | 'manual'; mapped?: boolean } = {}) {
  return system(async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id, currencyCode: 'USD' });
    const conn = await upsertConnection(db, partner.id, provider, {
      realmId: `realm-${partner.id.slice(0, 8)}`, accessToken: 'live-access-token', refreshToken: 'live-refresh-token',
      accessTokenExpiresAt: later(HOUR), refreshTokenExpiresAt: later(30 * DAY), environment: 'sandbox', homeCurrency: 'USD',
    });
    await db.update(accountingConnections).set({
      pushMode: opts.pushMode ?? 'auto', defaultIncomeAccountRef: '200', defaultExemptTaxCodeRef: 'NONE', defaultTaxCodeRef: 'TAX',
    }).where(eq(accountingConnections.id, conn.id));
    if (opts.mapped !== false) {
      await db.insert(accountingEntityMappings).values({
        integrationId: conn.id, partnerId: partner.id, breezeEntityType: 'org', breezeEntityId: org.id, remoteEntityType: 'Customer',
        remoteEntityId: 'cust-1', remoteSyncToken: '0', remoteCurrencyCode: 'USD', linkStatus: 'confirmed', syncStatus: 'synced',
      });
    }
    return { partnerId: partner.id, orgId: org.id, connectionId: conn.id, actor: { userId: null, partnerId: partner.id, accessibleOrgIds: [org.id] } };
  });
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A draft, then the real issue. Returns the invoice id. */
async function issue(fx: Fixture): Promise<string> {
  const id = await system(async () => {
    const [inv] = await db.insert(invoices).values({ partnerId: fx.partnerId, orgId: fx.orgId, status: 'draft', currencyCode: 'USD' }).returning({ id: invoices.id });
    await db.insert(invoiceLines).values({
      invoiceId: inv!.id, orgId: fx.orgId, sourceType: 'manual', name: 'Managed support', description: 'Managed support',
      quantity: '1.00', unitPrice: '100.00', taxable: false, lineTotal: '100.00', sortOrder: 0,
    });
    return inv!.id;
  });
  await system(() => issueInvoice(id, fx.actor));
  return id;
}
const doVoid = (fx: Fixture, id: string) => system(() => voidInvoice(id, 'Wrong customer', {}, fx.actor));
const numberOf = async (id: string) => (await system(() => db.select().from(invoices).where(eq(invoices.id, id))))[0]!.invoiceNumber!;
async function mapping(id: string) {
  const rows = await system(() => db.select().from(accountingEntityMappings).where(and(
    eq(accountingEntityMappings.breezeEntityType, 'invoice'), eq(accountingEntityMappings.breezeEntityId, id))));
  expect(rows.length).toBeLessThanOrEqual(1);
  return rows[0] ?? null;
}
const jobId = (op: 'push' | 'void', id: string) => `accounting-${op}-${id}`;
/** Run the job as BullMQ would, up to `tries` times, and take it out of the queue. */
async function runJob(op: 'push' | 'void', id: string, tries = 1): Promise<void> {
  const job = await getAccountingSyncQueue().getJob(jobId(op, id));
  expect(job, `${op} job`).toBeTruthy();
  const data = job!.data as AccountingSyncJobData;
  await job!.remove();
  for (let i = 0; i < tries; i++) {
    try { await processAccountingSyncJob(data); return; } catch { /* BullMQ would try again */ }
  }
}
const loseJob = async (op: 'push' | 'void', id: string) => { await (await getAccountingSyncQueue().getJob(jobId(op, id)))?.remove(); };
const queued = async (op: 'push' | 'void', id: string) => !!(await getAccountingSyncQueue().getJob(jobId(op, id)));
/** `ms` later: every time on the row moves back, and the clock of the books moves on. */
async function age(id: string, ms: number) {
  books.pass(ms);
  const back = (column: string) => sql`${sql.identifier(column)} = ${sql.identifier(column)} - ${ms} * interval '1 millisecond'`;
  await system(() => db.execute(sql`UPDATE accounting_entity_mappings SET
    ${sql.join(['created_at', 'updated_at', 'pending_since', 'claimed_at', 'create_unclear_since', 'create_checked_at'].map(back), sql`, `)}
    WHERE breeze_entity_type = 'invoice' AND breeze_entity_id = ${id}::uuid`));
}
/** The next sweep, and the job that it queues. */
async function nextPass(op: 'push' | 'void', id: string) {
  await sweepOwedInvoiceWork(new Date());
  await runJob(op, id);
}
/** What POST /accounting/:provider/invoices/:id/push does. */
const pushByHand = (fx: Fixture, id: string) =>
  pushInvoiceToAccounting(id, fx.partnerId, (fn) => withSystemDbAccessContext(fn), undefined, { person: true });

/** The create lands in the books, then the server stops: no answer, no error on the row, the claim stays. */
async function stopAfterCreate(id: string) {
  books.duringCreate = async () => { books.mode = 'down'; throw new Error('process stopped'); };
  await runJob('push', id);
  books.duringCreate = null; books.mode = 'ok';
  expect(books.live()).toHaveLength(1);
  await system(() => db.update(accountingEntityMappings).set({ syncStatus: 'pending', lastError: null, claimedAt: new Date() })
    .where(and(eq(accountingEntityMappings.breezeEntityType, 'invoice'), eq(accountingEntityMappings.breezeEntityId, id))));
}

describe.each<Provider>(['quickbooks', 'xero'])('an owed push (%s)', (provider) => {
  it('is written with the issue and cleared by the push', async () => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    expect(await mapping(id)).toMatchObject({ pendingOp: 'push', syncStatus: 'pending', remoteEntityId: null, createUnclearSince: null });
    await runJob('push', id);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, claimedAt: null, syncStatus: 'synced', remoteEntityId: books.invoices[0]!.id });
    await sweepOwedInvoiceWork(later(DAY));
    expect(await queued('push', id)).toBe(false);
    expect(books.creates).toBe(1);
  });

  it('is queued again by the sweep when its job is gone, once, and not before the first job had its chance', async () => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    await loseJob('push', id);
    await sweepOwedInvoiceWork(later(30_000));
    expect(await queued('push', id)).toBe(false);
    await sweepOwedInvoiceWork(later(3 * 60_000));
    await sweepOwedInvoiceWork(later(3 * 60_000));
    await runJob('push', id);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'synced' });
    expect(books.live()).toHaveLength(1);
  });

  it('outlasts an outage that is longer than the retries of one job', async () => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    books.mode = 'down';
    await runJob('push', id, 5);
    expect(await mapping(id)).toMatchObject({ pendingOp: 'push', syncStatus: 'error', claimedAt: null });
    books.mode = 'ok';
    await sweepOwedInvoiceWork(later(5 * 60_000));
    expect(await queued('push', id)).toBe(false); // the wait after a failed try
    await sweepOwedInvoiceWork(later(20 * 60_000));
    await runJob('push', id);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'synced', lastError: null });
    expect(books.live()).toHaveLength(1);
  });

  it('links the invoice that an earlier create left in the books, and leaves its content alone', async () => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    const number = await numberOf(id);
    await stopAfterCreate(id);
    books.invoices[0]!.reference = 'PO 4711'; books.invoices[0]!.version++; // somebody worked on it, the money is the same
    // More than a day later the provider no longer recognises the repeated create.
    await age(id, 26 * HOUR);
    books.creates = 0;

    await nextPass('push', id);
    await runJob0(fx, id);
    expect(books.live()).toHaveLength(1);
    expect(books.creates).toBe(0);
    expect(books.updates).toBe(0);
    expect(books.invoices[0]).toMatchObject({ number, reference: 'PO 4711' });
    expect(await mapping(id)).toMatchObject({ pendingOp: null, remoteEntityId: books.invoices[0]!.id, linkStatus: 'confirmed', syncStatus: 'synced' });
  });

  it.each([
    ['another amount', { total: 250 }], ['another currency', { currency: 'CAD' }],
  ] as const)('does not link an invoice with its number but %s: a person compares them', async (_name, edit) => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    await stopAfterCreate(id);
    Object.assign(books.invoices[0]!, edit, { reference: 'PO 4711' });
    await age(id, 26 * HOUR);
    await nextPass('push', id);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'error', remoteEntityId: null });
    expect((await mapping(id))!.lastError).toContain(await numberOf(id));
    expect(books).toMatchObject({ creates: 1, updates: 0 });
    // The person put it right in the books, and pushes again.
    Object.assign(books.invoices[0]!, { total: 100, currency: 'USD' });
    await pushByHand(fx, id);
    expect(await mapping(id)).toMatchObject({ syncStatus: 'synced', remoteEntityId: books.invoices[0]!.id });
    expect(books).toMatchObject({ creates: 1, updates: 0 });
  });

  it('a create that no search shows yet does not become a second invoice', async () => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    books.lateToShow = true;
    await stopAfterCreate(id);
    await age(id, 20 * 60_000); // Xero has forgotten the key by now
    await nextPass('push', id);
    expect(books.creates).toBe(1);
    if (provider === 'xero') {
      expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'error' });
      books.show();
      await pushByHand(fx, id);
    }
    expect(await mapping(id)).toMatchObject({ syncStatus: 'synced', remoteEntityId: books.invoices[0]!.id });
    expect(books.creates).toBe(1);
  });

  it('after 20 hours with an unclear first try and nothing in the books, a person decides', async () => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    books.mode = 'unclear';
    await runJob('push', id, 5);
    books.mode = 'ok';
    expect(await mapping(id)).toMatchObject({ createUnclearSince: expect.any(Date) });
    await age(id, 21 * HOUR);
    await nextPass('push', id);
    expect(books.creates).toBe(0);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'error', remoteEntityId: null });
    expect((await mapping(id))!.lastError).toContain('could not find this invoice');
    await pushByHand(fx, id);
    expect(books.creates).toBe(1);
    expect(await mapping(id)).toMatchObject({ syncStatus: 'synced', createUnclearSince: null });
  });

  it.each(['throttled', 'unauthorized', 'refused'] as const)('a try that sent nothing does not count (%s)', async (mode) => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    books.mode = mode;
    await runJob('push', id);
    books.mode = 'ok';
    expect(await mapping(id)).toMatchObject({ createUnclearSince: null, remoteEntityId: null });
    expect(books.invoices).toHaveLength(0);
    // Two days later it is still an ordinary first push, also when somebody else has the number.
    books.enter({ number: await numberOf(id), customer: 'somebody-else', total: 7 });
    await age(id, 2 * DAY);
    await nextPass('push', id);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'synced' });
    expect(books.creates).toBe(1);
  });

  it('two runs of the job at once make one invoice, and neither leaves an error behind', async () => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    const data = (await getAccountingSyncQueue().getJob(jobId('push', id)))!.data as AccountingSyncJobData;
    await Promise.all([processAccountingSyncJob(data), processAccountingSyncJob(data)]);
    expect(books.live()).toHaveLength(1);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, claimedAt: null, syncStatus: 'synced', lastError: null });
  });

  it('the same job twice makes one invoice and one write', async () => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    const data = (await getAccountingSyncQueue().getJob(jobId('push', id)))!.data as AccountingSyncJobData;
    await processAccountingSyncJob(data);
    await processAccountingSyncJob(data);
    expect(books.creates).toBe(1);
    expect(books.updates).toBe(0);
  });
});
/** The replayed job of a push that has gone through: nothing more happens. */
const runJob0 = (fx: Fixture, id: string) => processAccountingSyncJob({ type: 'push-invoice', invoiceId: id, partnerId: fx.partnerId, connectionId: fx.connectionId });

describe('an invoice number that the books use for something else', () => {
  it.each<Provider>(['quickbooks', 'xero'])('a first push still goes through under another number (%s)', async (provider) => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    books.enter({ number: await numberOf(id), customer: 'somebody-else', total: 7 });
    await runJob('push', id);
    expect(books.live()).toHaveLength(2);
    expect(await mapping(id)).toMatchObject({ syncStatus: 'synced', pendingOp: null });
    expect((await mapping(id))!.remoteDocNumber).toBeTruthy();
  });
  it.each<Provider>(['quickbooks', 'xero'])('an automatic push whose first try is unclear asks a person instead of creating (%s)', async (provider) => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    books.enter({ number: await numberOf(id), customer: 'somebody-else', total: 7 });
    books.mode = 'unclear';
    await runJob('push', id, 5); // the second try finds the number
    books.mode = 'ok';
    expect(books.creates).toBe(0);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'error', remoteEntityId: null });
    expect((await mapping(id))!.lastError).toContain(await numberOf(id));
    // The person looked, and pushes it by hand.
    await pushByHand(fx, id);
    expect(books.creates).toBe(1);
    expect(await mapping(id)).toMatchObject({ syncStatus: 'synced' });
  });
  it.each<Provider>(['quickbooks', 'xero'])('two refusals in one push, of our number and of the invoice without it, count as nothing sent (%s)', async (provider) => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    books.enter({ number: await numberOf(id), customer: 'somebody-else', total: 7 });
    books.refuseWithoutNumber = true;
    await runJob('push', id);
    expect(books.creates).toBe(0);
    expect(await mapping(id)).toMatchObject({ syncStatus: 'error', createUnclearSince: null });
  });
  it('Xero: the number on the invoice of another Breeze invoice is not ours, whatever else matches', async () => {
    const fx = await fixture('xero');
    const id = await issue(fx);
    books.mode = 'unclear';
    await runJob('push', id, 5);
    books.mode = 'ok';
    const other = books.enter({ number: await numberOf(id), total: 100, reference: 'breeze:11111111-1111-4111-8111-111111111111' });
    await age(id, HOUR);
    await nextPass('push', id);
    expect(await mapping(id)).toMatchObject({ syncStatus: 'error', remoteEntityId: null });
    await doVoid(fx, id);
    await age(id, 2 * HOUR);
    await nextPass('void', id);
    expect(other.voided).toBe(false);
  });
  it.each<Provider>(['quickbooks', 'xero'])('an old row without an id: a push by hand does not link by number and customer alone (%s)', async (provider) => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    await loseJob('push', id);
    // What the version before this one left behind.
    await system(() => db.update(accountingEntityMappings).set({ pendingOp: null, pendingSince: null, createCheckedAt: null, syncStatus: 'error', lastError: 'QuickBooks rejected the invoice sync' })
      .where(and(eq(accountingEntityMappings.breezeEntityType, 'invoice'), eq(accountingEntityMappings.breezeEntityId, id))));
    books.enter({ number: await numberOf(id), total: 640 });
    await expect(pushByHand(fx, id)).rejects.toMatchObject({ code: 'remote_ambiguous' });
    expect(books).toMatchObject({ creates: 0, updates: 0 });
    expect(await mapping(id)).toMatchObject({ syncStatus: 'error', remoteEntityId: null });
    // It says what to compare; pushing again is the person's answer.
    await pushByHand(fx, id);
    expect(books.creates).toBe(1);
    expect(await mapping(id)).toMatchObject({ syncStatus: 'synced', remoteEntityId: books.invoices[1]!.id });
  });
  it('a push of many invoices never answers for the person', async () => {
    const fx = await fixture();
    const id = await issue(fx);
    books.mode = 'unclear';
    await runJob('push', id, 5);
    books.mode = 'ok';
    books.enter({ number: await numberOf(id), total: 640 });
    const push = () => pushInvoiceToAccounting(id, fx.partnerId, (fn) => withSystemDbAccessContext(fn));
    await expect(push()).rejects.toMatchObject({ code: 'remote_ambiguous' });
    await expect(push()).rejects.toMatchObject({ code: 'remote_ambiguous' });
    expect(books.creates).toBe(0);
  });
  it.each<Provider>(['quickbooks', 'xero'])('an invoice that somebody voided in the books meanwhile is not created again (%s)', async (provider) => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    await stopAfterCreate(id);
    books.invoices[0]!.voided = true;
    await age(id, 26 * HOUR);
    await sweepOwedInvoiceWork(new Date());
    await runJob('push', id);
    expect(books.creates).toBe(1);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'error' });
    expect((await mapping(id))!.lastError).toContain('was voided there');
    // The message says that pushing again does not help, so it does nothing.
    await expect(pushByHand(fx, id)).rejects.toMatchObject({ code: 'remote_missing' });
    expect(books.creates).toBe(1);
  });
});

describe.each<Provider>(['quickbooks', 'xero'])('an owed void (%s)', (provider) => {
  const pushed = async (fx: Fixture) => { const id = await issue(fx); await runJob('push', id); return id; };

  it('is written with the void and finished by the sweep when its job is gone', async () => {
    const fx = await fixture(provider);
    const id = await pushed(fx);
    await doVoid(fx, id);
    expect(await mapping(id)).toMatchObject({ pendingOp: 'void' });
    await loseJob('void', id);
    await sweepOwedInvoiceWork(later(30 * 60_000));
    await runJob('void', id);
    expect(books.live()).toHaveLength(0);
    expect(books.voids).toBe(1);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'synced', lastError: null });
    await sweepOwedInvoiceWork(later(DAY));
    expect(await queued('void', id)).toBe(false);
  });
  it('runs twice and voids once, without an error on the row', async () => {
    const fx = await fixture(provider);
    const id = await pushed(fx);
    await doVoid(fx, id);
    const data = (await getAccountingSyncQueue().getJob(jobId('void', id)))!.data as AccountingSyncJobData;
    await processAccountingSyncJob(data);
    await processAccountingSyncJob(data);
    expect(books.voids).toBe(1);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'synced', lastError: null });
  });
  it('that landed without an answer is recognised, not sent again', async () => {
    const fx = await fixture(provider);
    const id = await pushed(fx);
    await doVoid(fx, id);
    books.mode = 'lost';
    await runJob('void', id);
    expect(await mapping(id)).toMatchObject({ pendingOp: 'void', syncStatus: 'error' });
    await sweepOwedInvoiceWork(later(30 * 60_000));
    await runJob('void', id);
    expect(books.voids).toBe(1);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'synced', lastError: null });
  });
  it('of an invoice whose create never landed ends without a trace, but only when that is certain', async () => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    books.mode = 'unclear';
    await runJob('push', id, 5);
    books.mode = 'ok';
    await doVoid(fx, id);
    await runJob('void', id);
    expect(await mapping(id)).toMatchObject({ pendingOp: 'void', remoteEntityId: null });
    await age(id, 50 * 60_000);
    await nextPass('void', id);
    expect(await mapping(id)).toMatchObject({ pendingOp: 'void' });
    await age(id, 30 * 60_000);
    await nextPass('void', id);
    expect(books.voids).toBe(0);
    expect(await mapping(id)).toBeNull();
  });
  it('right after a create that no search shows yet is not dropped', async () => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    books.lateToShow = true; books.loseNextCreate = true;
    await runJob('push', id);
    books.mode = 'ok';
    await doVoid(fx, id);
    await runJob('void', id);
    expect(await mapping(id)).toMatchObject({ pendingOp: 'void', remoteEntityId: null });
    books.show();
    await age(id, 20 * 60_000);
    await nextPass('void', id);
    expect(books.live()).toHaveLength(0);
    expect(books.creates).toBe(1);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'synced', lastError: null });
  });
  it('after a try that sent nothing has nothing to look for', async () => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    books.mode = 'refused';
    await runJob('push', id);
    books.mode = 'ok';
    books.calls = [];
    await doVoid(fx, id);
    await runJob('void', id);
    expect(books.calls).toHaveLength(0);
    expect(await mapping(id)).toBeNull();
  });
  it('of an invoice that is gone from the books is done', async () => {
    const fx = await fixture(provider);
    const id = await pushed(fx);
    books.invoices = [];
    await doVoid(fx, id);
    await runJob('void', id);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'synced', lastError: null });
  });
  it('outlasts an outage and then shows no error any more', async () => {
    const fx = await fixture(provider);
    const id = await pushed(fx);
    await doVoid(fx, id);
    books.mode = 'down';
    await runJob('void', id, 5);
    expect(await mapping(id)).toMatchObject({ pendingOp: 'void', syncStatus: 'error' });
    books.mode = 'ok';
    await sweepOwedInvoiceWork(later(30 * 60_000));
    await runJob('void', id);
    expect(books.live()).toHaveLength(0);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'synced', lastError: null });
  });
  it('reaches an invoice whose create landed without an answer', async () => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    await stopAfterCreate(id);
    await doVoid(fx, id);
    await age(id, HOUR);
    await sweepOwedInvoiceWork(new Date());
    await runJob('void', id);
    expect(books.live()).toHaveLength(0);
    expect(await mapping(id)).toMatchObject({ pendingOp: null });
  });
  it('of an invoice that was never sent leaves nothing behind, and a late push sends nothing', async () => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    await doVoid(fx, id);
    expect(await mapping(id)).toBeNull();
    await runJob('push', id);
    await runJob('void', id);
    expect(books.invoices).toHaveLength(0);
    expect(await mapping(id)).toBeNull();
  });
  it('that lands while the push is on the wire is still carried out', async () => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    books.duringCreate = async () => { books.duringCreate = null; await doVoid(fx, id); };
    await runJob('push', id);
    expect(await mapping(id)).toMatchObject({ pendingOp: 'void', remoteEntityId: books.invoices[0]!.id });
    await loseJob('void', id);
    await sweepOwedInvoiceWork(later(30 * 60_000));
    await runJob('void', id);
    expect(books.live()).toHaveLength(0);
  });
});

it('a QuickBooks invoice that went in under another number is not forgotten: staff are asked to void it', async () => {
  const fx = await fixture();
  const id = await issue(fx);
  books.enter({ number: await numberOf(id), customer: 'somebody-else', total: 7 });
  books.loseNextCreate = true; // our number is refused, the create without it lands, its answer is lost
  await runJob('push', id);
  books.mode = 'ok';
  expect(books.live()).toHaveLength(2);
  await doVoid(fx, id);
  await age(id, HOUR);
  await sweepOwedInvoiceWork(new Date());
  await runJob('void', id);
  expect(books.voids).toBe(0);
  expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'error' });
  expect((await mapping(id))!.lastError).toContain(await numberOf(id));
});

describe('QuickBooks numbers the invoices itself', () => {
  const landedUnderAnotherNumber = async () => {
    books.customNumbers = false; books.loseNextCreate = true;
    const fx = await fixture();
    const id = await issue(fx);
    await runJob('push', id);
    books.mode = 'ok';
    expect(books.live()).toHaveLength(1);
    expect(books.invoices[0]!.number).not.toBe(await numberOf(id));
    return { fx, id };
  };
  it('a push within a day gets the first answer again', async () => {
    const { id } = await landedUnderAnotherNumber();
    await age(id, HOUR);
    await nextPass('push', id);
    expect(books.creates).toBe(1);
    expect(await mapping(id)).toMatchObject({ syncStatus: 'synced', remoteEntityId: books.invoices[0]!.id, remoteDocNumber: books.invoices[0]!.number });
  });
  it('after that a push by hand asks first', async () => {
    const { fx, id } = await landedUnderAnotherNumber();
    await age(id, 26 * HOUR);
    await expect(pushByHand(fx, id)).rejects.toMatchObject({ code: 'remote_ambiguous' });
    expect(books.creates).toBe(1);
  });
  it('a void does not forget it: staff are asked to void it', async () => {
    const { fx, id } = await landedUnderAnotherNumber();
    await doVoid(fx, id);
    await age(id, 2 * HOUR);
    await nextPass('void', id);
    expect(books.voids).toBe(0);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'error' });
  });
  it('an invoice that belongs to another Breeze invoice is not mistaken for it', async () => {
    books.customNumbers = false;
    const fx = await fixture();
    const [first, second] = [await issue(fx), await issue(fx)];
    await runJob('push', first);
    books.mode = 'unclear';
    await runJob('push', second, 5);
    books.mode = 'ok';
    await doVoid(fx, second);
    await age(second, 2 * HOUR);
    await nextPass('void', second);
    expect(books.live()).toHaveLength(1);
    expect(await mapping(second)).toBeNull();
    expect(await mapping(first)).toMatchObject({ syncStatus: 'synced' });
  });
});

it.each<Provider>(['quickbooks', 'xero'])('an invoice whose amount no longer matches is not voided by its number alone (%s)', async (provider) => {
  const fx = await fixture(provider);
  const id = await issue(fx);
  await stopAfterCreate(id);
  books.invoices[0]!.total = 999; books.invoices[0]!.reference = 'edited';
  await doVoid(fx, id);
  await age(id, HOUR);
  await sweepOwedInvoiceWork(new Date());
  await runJob('void', id);
  expect(books.voids).toBe(0);
  expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'error' });
});

describe('when Breeze stops', () => {
  it('manual mode owes nothing', async () => {
    const fx = await fixture('quickbooks', { pushMode: 'manual' });
    const id = await issue(fx);
    expect(await mapping(id)).toBeNull();
  });
  it('an unmapped customer is shown and not tried again', async () => {
    const fx = await fixture('quickbooks', { mapped: false });
    const id = await issue(fx);
    await runJob('push', id);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'error' });
    expect((await mapping(id))!.lastError).toContain('not mapped to a QuickBooks customer');
    await sweepOwedInvoiceWork(later(DAY));
    expect(await queued('push', id)).toBe(false);
    expect(books.calls).toHaveLength(0);
  });
  it('a connection that needs a new sign-in keeps the push, and it goes out after the reconnect', async () => {
    const fx = await fixture();
    const id = await issue(fx);
    await system(() => db.update(accountingConnections).set({ status: 'reauth_required' }).where(eq(accountingConnections.id, fx.connectionId)));
    await runJob('push', id);
    expect(await mapping(id)).toMatchObject({ pendingOp: 'push', syncStatus: 'error', lastError: 'QuickBooks is not connected' });
    await sweepOwedInvoiceWork(later(DAY));
    expect(await queued('push', id)).toBe(false);
    await system(() => db.update(accountingConnections).set({ status: 'connected' }).where(eq(accountingConnections.id, fx.connectionId)));
    await sweepOwedInvoiceWork(later(DAY));
    await runJob('push', id);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'synced', lastError: null });
  });
  it.each(['push', 'void'] as const)('after seven days a %s is shown as failed and nothing is sent', async (op) => {
    const fx = await fixture();
    const id = await issue(fx);
    if (op === 'void') { await runJob('push', id); await doVoid(fx, id); }
    await loseJob(op, id);
    books.calls = [];
    await age(id, 7 * DAY + HOUR);
    await sweepOwedInvoiceWork(new Date());
    expect(await queued(op, id)).toBe(false);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'error' });
    expect((await mapping(id))!.lastError).toContain('7 days');
    expect(books.calls).toHaveLength(0);
  });
  it('one pass queues 25 at most for a connection, and still serves the others', async () => {
    const [busy, quiet] = [await fixture(), await fixture()];
    const seed = (fx: Fixture, n: number, owedFor: number) => system(async () => {
      const rows = await db.insert(invoices).values(Array.from({ length: n }, () => ({
        partnerId: fx.partnerId, orgId: fx.orgId, status: 'sent' as const, currencyCode: 'USD',
      }))).returning({ id: invoices.id });
      await db.insert(accountingEntityMappings).values(rows.map(({ id }) => ({
        integrationId: fx.connectionId, partnerId: fx.partnerId, breezeEntityType: 'invoice', breezeEntityId: id, remoteEntityType: 'Invoice',
        linkStatus: 'create_new', syncStatus: 'error', pendingOp: 'push' as const, pendingSince: later(-owedFor), updatedAt: later(-7 * HOUR),
      })));
    });
    // The busy one has waited longest, so without a limit it would come first with everything.
    await seed(busy, 40, 2 * DAY); await seed(quiet, 2, DAY);
    expect(await sweepOwedInvoiceWork(new Date())).toMatchObject({ enqueued: 27 });
    const jobs = await getAccountingSyncQueue().getJobs(['waiting', 'delayed', 'prioritized']);
    const of = (fx: Fixture) => jobs.filter((j) => (j.data as { connectionId?: string }).connectionId === fx.connectionId).length;
    expect([of(busy), of(quiet)]).toEqual([25, 2]);
  });
  it('a try by the version before this one counts as unclear, because that version does not say what it sent', async () => {
    const fx = await fixture();
    const id = await issue(fx);
    await loseJob('push', id);
    expect(await mapping(id)).toMatchObject({ createUnclearSince: null });
    // Its claim and its error write: neither knows the new columns.
    await system(() => db.execute(sql`UPDATE accounting_entity_mappings SET sync_status = 'error', last_error = 'QuickBooks rejected the invoice sync (HTTP 503)',
      updated_at = now() + interval '1 second' WHERE breeze_entity_type = 'invoice' AND breeze_entity_id = ${id}::uuid`));
    await doVoid(fx, id);
    expect(await mapping(id)).toMatchObject({ pendingOp: 'void', createUnclearSince: expect.any(Date) });
  });
  it('rows from before this change are left as they are', async () => {
    const fx = await fixture();
    const id = await issue(fx);
    await loseJob('push', id);
    for (const syncStatus of ['pending', 'error'] as const) {
      await system(() => db.update(accountingEntityMappings).set({ pendingOp: null, pendingSince: null, syncStatus, updatedAt: later(-3 * DAY) })
        .where(and(eq(accountingEntityMappings.breezeEntityType, 'invoice'), eq(accountingEntityMappings.breezeEntityId, id))));
      await sweepOwedInvoiceWork(new Date());
      expect(await queued('push', id)).toBe(false);
      expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus });
    }
  });
});

it('the migration changes no row and is repeatable', async () => {
  const fx = await fixture();
  const [older, owed, synced] = [await issue(fx), await issue(fx), await issue(fx)];
  await runJob('push', synced);
  await system(() => db.update(accountingEntityMappings).set({ pendingOp: null, pendingSince: null, createCheckedAt: null, syncStatus: 'error', lastError: 'QuickBooks rejected the invoice sync' })
    .where(and(eq(accountingEntityMappings.breezeEntityType, 'invoice'), eq(accountingEntityMappings.breezeEntityId, older))));
  const before = [await mapping(older), await mapping(owed), await mapping(synced)];
  for (let i = 0; i < 2; i++) await replayMigration('2027-03-02-100000-billing-work-recovery.sql');
  expect([await mapping(older), await mapping(owed), await mapping(synced)]).toEqual(before);
});

describe('the connection goes away while a void is still owed', () => {
  const owedVoid = async () => {
    const fx = await fixture();
    const id = await issue(fx);
    await runJob('push', id);
    await doVoid(fx, id);
    await loseJob('void', id);
    return { fx, id, remoteId: books.invoices[0]!.id };
  };
  it('a disconnect counts and reports it', async () => {
    const { fx, id, remoteId } = await owedVoid();
    const { owedInvoiceVoids } = await system(() => deleteConnection(db, fx.partnerId, 'quickbooks'));
    expect(owedInvoiceVoids).toEqual({ count: 1, remoteEntityIds: [remoteId], invoiceIds: [id] });
  });
  it('so does a reconnect to another company', async () => {
    const { fx, id, remoteId } = await owedVoid();
    const { owedInvoiceVoids } = await system(() => resetConnectionForRealmChange(db, fx.connectionId, fx.partnerId));
    expect(owedInvoiceVoids).toEqual({ count: 1, remoteEntityIds: [remoteId], invoiceIds: [id] });
  });
});
