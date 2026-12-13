/**
 * Real-DB proof that an operator push request recorded in manual push mode is
 * bound to the company the connection points at, not only to the connection
 * row. A same-provider reconnect to another company updates the partner's row
 * in place (same id), so a request recorded for company A must not push into
 * company B; the request an operator makes after the reconnect does.
 *
 * Real: the connection row and its reconnect (`upsertConnection` +
 * `resetConnectionForRealmChange`), the route's read of the live destination,
 * the request digest, the worker's run-time check and the push coordinator.
 * Mocked: Xero's HTTP API at the fetch boundary, and the queue's `add` (the
 * job the enqueue helper builds is captured and handed to the worker).
 */
import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';

const { added } = vi.hoisted(() => ({ added: [] as Array<Record<string, unknown>> }));
vi.mock('bullmq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('bullmq')>()),
  Queue: class {
    async add(_name: string, data: Record<string, unknown>) { added.push(data); return { id: `job-${added.length}` }; }
    async getJob() { return null; }
    on() { return this; }
  },
}));

import { db, withSystemDbAccessContext } from '../../db';
import { accountingConnections, accountingEntityMappings, invoiceLines, invoices } from '../../db/schema';
import { createOrganization, createPartner } from './db-utils';
import { resetConnectionForRealmChange, upsertConnection } from '../../services/accounting/accountingConnectionService';
import { readOperatorPushDestination } from '../../services/accounting/accountingOperatorPushRequest';
import { enqueueAccountingInvoicePush, processAccountingSyncJob } from '../../jobs/accountingSyncWorker';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const FAR_FUTURE_ACCESS = new Date(Date.now() + 60 * 60 * 1000);
const FAR_FUTURE_REFRESH = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
const OPERATOR_ID = '7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

interface Fixture { partnerId: string; orgId: string; connectionId: string; invoiceId: string }

function connectTo(partnerId: string, tenantId: string) {
  return upsertConnection(db, partnerId, 'xero', {
    realmId: tenantId, accessToken: `access-${tenantId}`, refreshToken: `refresh-${tenantId}`,
    accessTokenExpiresAt: FAR_FUTURE_ACCESS, refreshTokenExpiresAt: FAR_FUTURE_REFRESH,
    environment: 'production', homeCurrency: 'GBP',
  });
}

async function mapCustomer(fx: Pick<Fixture, 'partnerId' | 'orgId' | 'connectionId'>, remoteId: string): Promise<void> {
  await db.insert(accountingEntityMappings).values({
    integrationId: fx.connectionId, partnerId: fx.partnerId, breezeEntityType: 'org', breezeEntityId: fx.orgId,
    remoteEntityType: 'Customer', remoteEntityId: remoteId, remoteSyncToken: null, remoteCurrencyCode: 'GBP',
    linkStatus: 'confirmed', syncStatus: 'synced',
  });
}

async function settle(connectionId: string): Promise<void> {
  await db.update(accountingConnections).set({
    pushMode: 'manual', defaultIncomeAccountRef: '200', defaultTaxCodeRef: 'OUTPUT2', defaultExemptTaxCodeRef: 'EXEMPTOUTPUT',
  }).where(eq(accountingConnections.id, connectionId));
}

/** Xero at the fetch boundary: the two answers a create needs, and nothing ever leaves the machine. */
function fakeXero(invoiceId: string) {
  return vi.spyOn(globalThis, 'fetch')
    .mockImplementation(async () => { throw new Error('unexpected network call in this test'); })
    .mockResolvedValueOnce(json({ Invoices: [] }))
    .mockResolvedValueOnce(json({ Invoices: [remote(invoiceId)] }));
}

async function seed(): Promise<Fixture> {
  return withSystemDbAccessContext(async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id, currencyCode: 'GBP' });
    const conn = await connectTo(partner.id, 'ten-A');
    await settle(conn.id);
    await mapCustomer({ partnerId: partner.id, orgId: org.id, connectionId: conn.id }, 'xc-A');
    const [inv] = await db.insert(invoices).values({
      partnerId: partner.id, orgId: org.id, invoiceNumber: 'INV-2026-0001', status: 'sent', currencyCode: 'GBP',
      issueDate: '2026-09-01', dueDate: '2026-10-01', subtotal: '100.00', taxTotal: '20.00', total: '120.00',
    }).returning({ id: invoices.id });
    await db.insert(invoiceLines).values({
      invoiceId: inv!.id, orgId: org.id, sourceType: 'manual', name: 'Managed support', description: 'Managed support',
      quantity: '1.00', unitPrice: '100.00', taxable: true, lineTotal: '100.00', sortOrder: 0,
    });
    return { partnerId: partner.id, orgId: org.id, connectionId: conn.id, invoiceId: inv!.id };
  });
}

/** What the bulk push route does for one invoice: read the live destination, record the request, enqueue. */
async function operatorRequests(fx: Fixture): Promise<Record<string, unknown>> {
  const destination = await withSystemDbAccessContext(() => readOperatorPushDestination(db, fx.partnerId));
  expect(destination).not.toBeNull();
  expect(destination!.connectionId).toBe(fx.connectionId);
  const { connectionId, ...recorded } = destination!;
  await expect(enqueueAccountingInvoicePush(fx.invoiceId, fx.partnerId, connectionId, {
    requestedBy: 'operator', requestedByUserId: OPERATOR_ID, destination: recorded,
  })).resolves.toBe(true);
  return added.at(-1)!;
}

/** A same-provider reconnect to another company: the row is updated in place and its mappings reset. */
async function reconnectInPlaceTo(fx: Fixture, tenantId: string): Promise<void> {
  await withSystemDbAccessContext(async () => {
    const conn = await connectTo(fx.partnerId, tenantId);
    expect(conn.id).toBe(fx.connectionId);
    await resetConnectionForRealmChange(db, fx.connectionId, fx.partnerId);
    // The operator sets the new company up again (push settings, customer
    // mapping): normal setup after a reconnect.
    await settle(fx.connectionId);
    await mapCustomer(fx, 'xc-B');
  });
}

async function invoiceMappings(fx: Fixture) {
  return withSystemDbAccessContext(() => db.select().from(accountingEntityMappings).where(and(
    eq(accountingEntityMappings.integrationId, fx.connectionId),
    eq(accountingEntityMappings.breezeEntityType, 'invoice'),
    eq(accountingEntityMappings.breezeEntityId, fx.invoiceId),
  )));
}

const remote = (invoiceId: string) => ({
  InvoiceID: 'xi-B', Type: 'ACCREC', InvoiceNumber: 'INV-2026-0001', Reference: `breeze:${invoiceId}`, Status: 'AUTHORISED',
  Contact: { ContactID: 'xc-B' }, CurrencyCode: 'GBP', SubTotal: 100, TotalTax: 20, Total: 120, AmountPaid: 0, AmountCredited: 0,
  UpdatedDateUTC: '/Date(1790000000000+0000)/',
});

describe('operator push request in manual mode — bound to the company (real Postgres)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    added.length = 0;
  });

  runDb('a request recorded for company A pushes nothing after the connection is reconnected in place to company B', async () => {
    const fx = await seed();
    const replay = await operatorRequests(fx);
    expect(JSON.stringify(replay)).not.toContain('ten-A');
    await reconnectInPlaceTo(fx, 'ten-B');
    const fetchMock = fakeXero(fx.invoiceId);

    await expect(processAccountingSyncJob(replay as never)).resolves.toBeUndefined();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await invoiceMappings(fx)).toEqual([]);
  });

  runDb('the request an operator makes after the reconnect pushes the invoice to company B', async () => {
    const fx = await seed();
    await reconnectInPlaceTo(fx, 'ten-B');
    const honest = await operatorRequests(fx);
    const fetchMock = fakeXero(fx.invoiceId);

    await processAccountingSyncJob(honest as never);

    expect(fetchMock.mock.calls.map(([, init]) => (init as RequestInit).method)).toEqual(['GET', 'PUT']);
    for (const [, init] of fetchMock.mock.calls) {
      expect((init as RequestInit).headers).toMatchObject({ 'xero-tenant-id': 'ten-B' });
    }
    expect(await invoiceMappings(fx)).toEqual([expect.objectContaining({ remoteEntityId: 'xi-B', syncStatus: 'synced' })]);
  });
});
