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
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { accountingConnections, accountingEntityMappings, invoiceLines, invoices, quotes } from '../../db/schema';
import { createOrganization, createPartner } from './db-utils';
import { FakeBooks } from './accountingFakeBooks';
import { replayMigration } from './replayMigration';
import { upsertConnection } from '../../services/accounting/accountingConnectionService';
import { pushInvoiceToAccounting } from '../../services/accounting/accountingInvoicePush';
import { getAccountingSyncQueue, processAccountingSyncJob, sweepOwedInvoiceWork, type AccountingSyncJobData } from '../../jobs/accountingSyncWorker';
import { issueInvoice, voidInvoice } from '../../services/invoiceService';
import { addManualLine, createQuote } from '../../services/quoteService';
import { sendQuote } from '../../services/quoteLifecycle';
import { acceptQuote } from '../../services/quoteAcceptService';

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
/** Move the row back in time, as if the last try and the debt itself were older. */
const age = (id: string, ms: number) => system(() => db.execute(sql`
  UPDATE accounting_entity_mappings SET updated_at = updated_at - ${ms} * interval '1 millisecond',
    pending_since = pending_since - ${ms} * interval '1 millisecond', claimed_at = claimed_at - ${ms} * interval '1 millisecond'
  WHERE breeze_entity_type = 'invoice' AND breeze_entity_id = ${id}::uuid`));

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
    expect(await mapping(id)).toMatchObject({ pendingOp: 'push', syncStatus: 'pending', remoteEntityId: null, syncAttempts: 0 });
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

  it('finds the invoice by its number when an earlier create landed without an answer, and leaves its content alone', async () => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    const number = await numberOf(id);
    await stopAfterCreate(id);
    // More than a day later the provider no longer recognises the repeated create.
    books.forgetReplays();
    books.invoices[0]!.total = 250; books.invoices[0]!.version++; // the bookkeeper corrected it
    books.invoices[0]!.reference = 'PO 4711';
    await age(id, 26 * HOUR);
    books.creates = 0;

    await sweepOwedInvoiceWork(new Date());
    await runJob('push', id);
    await runJob0(fx, id);
    expect(books.live()).toHaveLength(1);
    expect(books.creates).toBe(0);
    expect(books.updates).toBe(0);
    expect(books.invoices[0]).toMatchObject({ number, total: 250 });
    expect(await mapping(id)).toMatchObject({
      pendingOp: null, remoteEntityId: books.invoices[0]!.id, linkStatus: 'confirmed', syncStatus: 'synced_with_tax_variance',
    });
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
  it.each<Provider>(['quickbooks', 'xero'])('a late automatic push whose first try is unclear asks a person instead of creating (%s)', async (provider) => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    books.enter({ number: await numberOf(id), customer: 'somebody-else', total: 7 });
    books.mode = 'down';
    await runJob('push', id, 5);
    books.mode = 'ok'; books.forgetReplays();
    await age(id, 21 * HOUR);
    await sweepOwedInvoiceWork(new Date());
    await runJob('push', id);
    expect(books.creates).toBe(0);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'error', remoteEntityId: null });
    expect((await mapping(id))!.lastError).toContain(await numberOf(id));
    // The person looked, and pushes it by hand.
    await pushInvoiceToAccounting(id, fx.partnerId, (fn) => withSystemDbAccessContext(fn));
    expect(books.creates).toBe(1);
    expect(await mapping(id)).toMatchObject({ syncStatus: 'synced' });
  });
  it.each<Provider>(['quickbooks', 'xero'])('an invoice that somebody voided in the books meanwhile is not created again (%s)', async (provider) => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    await stopAfterCreate(id);
    books.invoices[0]!.voided = true; books.forgetReplays();
    await age(id, 26 * HOUR);
    await sweepOwedInvoiceWork(new Date());
    await runJob('push', id);
    expect(books.creates).toBe(1);
    expect(await mapping(id)).toMatchObject({ pendingOp: null, syncStatus: 'error' });
    expect((await mapping(id))!.lastError).toContain('was voided there');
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
  it('of an invoice whose create never landed ends without a trace', async () => {
    const fx = await fixture(provider);
    const id = await issue(fx);
    books.mode = 'down';
    await runJob('push', id, 5);
    books.mode = 'ok';
    await doVoid(fx, id);
    await runJob('void', id);
    expect(books.voids).toBe(0);
    expect(await mapping(id)).toBeNull();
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

it('the migration counts an older invoice row without a remote id as tried, queues nothing, and is repeatable', async () => {
  const fx = await fixture();
  const [older, owed, synced] = [await issue(fx), await issue(fx), await issue(fx)];
  await runJob('push', synced);
  const before = await mapping(owed);
  await system(() => db.update(accountingEntityMappings).set({ pendingOp: null, pendingSince: null, syncStatus: 'error', lastError: 'QuickBooks rejected the invoice sync' })
    .where(and(eq(accountingEntityMappings.breezeEntityType, 'invoice'), eq(accountingEntityMappings.breezeEntityId, older))));
  for (let i = 0; i < 2; i++) await replayMigration('2027-03-02-100000-billing-work-recovery.sql');
  expect(await mapping(older)).toMatchObject({ syncAttempts: 1, pendingOp: null, syncStatus: 'error', lastError: 'QuickBooks rejected the invoice sync' });
  expect(await mapping(owed)).toEqual(before);
  expect(await mapping(synced)).toMatchObject({ syncAttempts: 0, pendingOp: null, syncStatus: 'synced' });
});

it('an accepted quote owes the push of the invoice it issues', async () => {
  const fx = await fixture();
  const ctx = { scope: 'partner' as const, orgId: null, accessibleOrgIds: [fx.orgId], accessiblePartnerIds: [fx.partnerId], userId: null };
  const actor = { userId: null, partnerId: fx.partnerId, accessibleOrgIds: null };
  const quote = await withDbAccessContext(ctx, () => createQuote({ orgId: fx.orgId, currencyCode: 'USD' }, actor));
  await withDbAccessContext(ctx, () => addManualLine(quote.id, {
    sourceType: 'manual', description: 'Setup', quantity: 1, unitPrice: 100, taxable: false, customerVisible: true, recurrence: 'one_time', depositEligible: false,
  }, actor));
  await withDbAccessContext(ctx, () => sendQuote(quote.id, actor, { to: ['buyer@example.test'] }));
  const accepted = await system(() => acceptQuote({ quoteId: quote.id, orgId: fx.orgId, signerName: 'A Buyer' } as Parameters<typeof acceptQuote>[0]));
  expect((await system(() => db.select().from(quotes).where(eq(quotes.id, quote.id))))[0]!.status).toBe('converted');
  expect(await mapping(accepted.invoiceId)).toMatchObject({ pendingOp: 'push', syncStatus: 'pending' });
});
