/**
 * What GET /invoices/:id says beside the invoice itself, over the real route,
 * real Postgres and the unprivileged app role.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';

vi.mock('../../services/invoiceEvents', () => ({ emitInvoiceEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../services/contractEvents', () => ({ emitContractEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../jobs/invoiceWorker', () => ({ enqueueInvoicePdfRender: vi.fn().mockResolvedValue(undefined) }));

const who = vi.hoisted(() => ({ auth: null as unknown, failTaxRead: false }));
vi.mock('../../middleware/auth', async (original) => ({
  ...await original<object>(),
  requireScope: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requirePermission: () => async (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('../../services/taxRateResolver', async (original) => {
  const real = await original<typeof import('../../services/taxRateResolver')>();
  return {
    ...real,
    resolveOrgTaxRate: async (input: { orgId: string; partnerId: string }) => {
      // A statement that PostgreSQL refuses: it ends the transaction that it runs in.
      if (who.failTaxRead) await db.execute(sql`select 1 / 0`);
      return real.resolveOrgTaxRate(input);
    },
  };
});

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { accountingConnections, accountingEntityMappings, contractBillingPeriods, contractHourPeriods, contracts, invoices } from '../../db/schema';
import { dbAccessContextFromAuth, type AuthContext } from '../../middleware/auth';
import { invoiceCrudRoutes } from '../../routes/invoices/invoices';
import { runHourBlockCloseOutSweep } from '../../services/contractHourBlockClose';
import { generateDueInvoice } from '../../services/contractService';
import { addManualLine, createManualInvoice, deleteDraftInvoice, issueInvoice, voidInvoice } from '../../services/invoiceService';
import { entryState, seedBlockFixture, seedEntry } from './hourBlockFixtures';
import { seedGateOrg, type GateOrgFixture } from './multiCurrencyWave6GateFixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const sys = <T,>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);
const authOf = (f: GateOrgFixture) => ({
  user: { id: f.userId, email: 't@example.com', name: 'T' }, scope: 'partner', partnerId: f.partnerId, orgId: null,
  accessibleOrgIds: [f.orgId], orgCondition: () => undefined, canAccessOrg: (id: string) => id === f.orgId,
}) as unknown as AuthContext;
const app = new Hono();
app.use('*', async (c, next) => {
  c.set('auth' as never, who.auth as never);
  c.set('permissions' as never, { permissions: [{ resource: '*', action: '*' }] } as never);
  await withDbAccessContext(dbAccessContextFromAuth(who.auth as AuthContext), next);
});
app.route('/', invoiceCrudRoutes);

async function draft() {
  const f = await seedGateOrg('USD');
  who.auth = authOf(f);
  const inv = await sys(() => createManualInvoice({ orgId: f.orgId }, f.actor));
  return { f, id: inv.id };
}

describe('GET /invoices/:id', () => {
  beforeEach(() => { who.failTaxRead = false; });

  runDb('a failed read of the tax rate leaves out the preview, not the invoice', async () => {
    const { id } = await draft();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    who.failTaxRead = true;
    const res = await app.request(`/${id}`);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ invoice: { id }, effectiveTaxRate: null });
    expect(error).toHaveBeenCalledWith('[invoiceService] EFFECTIVE_TAX_RATE_PREVIEW_FAILED', expect.objectContaining({ invoiceId: id }));
    error.mockRestore();
  });

  runDb('says whether the invoice is in a connected accounting', async () => {
    const { f, id } = await draft();
    const [conn] = await sys(() => db.insert(accountingConnections).values({ partnerId: f.partnerId, provider: 'quickbooks', status: 'connected' } as never).returning());
    const [map] = await sys(() => db.insert(accountingEntityMappings).values({
      integrationId: conn!.id, partnerId: f.partnerId, breezeEntityType: 'invoice', breezeEntityId: id, remoteEntityType: 'Invoice', syncStatus: 'pending',
    } as never).returning());
    const inBooks = async () => (await (await app.request(`/${id}`)).json()).data.accountingSync?.inBooks;
    expect(await inBooks()).toBe(false);
    await sys(() => db.update(accountingEntityMappings).set({ remoteEntityId: '77', syncStatus: 'synced', lastSyncedAt: new Date() }).where(eq(accountingEntityMappings.id, map!.id)));
    expect(await inBooks()).toBe(true);
    await sys(() => db.update(accountingConnections).set({ status: 'disconnected' }).where(eq(accountingConnections.id, conn!.id)));
    expect(await inBooks()).toBe(false);
  });

  runDb('says whether the period of a contract is claimed by the invoice, also after a reissue', async () => {
    const { f, id } = await draft();
    const billsPeriod = async (of: string) => (await (await app.request(`/${of}`)).json()).data.source.billsPeriod;
    expect(await billsPeriod(id)).toBe(false);
    const [contract] = await sys(() => db.insert(contracts).values({
      partnerId: f.partnerId, orgId: f.orgId, name: 'Managed services', intervalMonths: 1, startDate: '2026-07-01', currencyCode: 'USD',
    }).returning());
    await sys(() => db.insert(contractBillingPeriods).values({ contractId: contract!.id, orgId: f.orgId, periodStart: '2026-07-01', periodEnd: '2026-08-01', invoiceId: id }));
    expect(await billsPeriod(id)).toBe(true);
    await sys(() => addManualLine(id, { description: 'July', quantity: 1, unitPrice: 100, taxable: false, customerVisible: true } as never, f.actor));
    await sys(() => issueInvoice(id, f.actor));
    const again = (await sys(() => voidInvoice(id, 'x', { reissue: true }, f.actor))).invoice.id;
    expect(await billsPeriod(again)).toBe(true);
  });

  // The block ended: the sweep records its invoice in contract_hour_periods alone.
  describe.each(['USD', 'JPY'])('the overage of a block of hours (%s)', (currency) => {
    const asOf = new Date('2026-08-02T06:00:00Z');
    async function overage() {
      const f = await seedBlockFixture({ timing: 'advance', nextBillingAt: '2026-07-01', endDate: '2026-08-01', currency });
      await sys(() => generateDueInvoice(f.contractId, new Date('2026-07-01T06:00:00Z')));
      const entry = await seedEntry(f, { minutes: 720, endedAt: '2026-07-25T12:00:00Z' }); // 2 h over, at 150.00
      expect(await runHourBlockCloseOutSweep(asOf)).toMatchObject({ closes: 1, errors: 0 });
      const [period] = await sys(() => db.select().from(contractHourPeriods).where(eq(contractHourPeriods.contractId, f.contractId)));
      const id = period!.overageInvoiceId!;
      expect(await sys(() => db.select().from(contractBillingPeriods).where(eq(contractBillingPeriods.invoiceId, id)))).toEqual([]);
      who.auth = authOf(f as never);
      const read = async (of: string) => (await (await app.request(`/${of}`)).json()).data;
      /** Nothing bills the two hours once more: no new invoice, and the entry stays with the block. */
      const neverAgain = async () => {
        const count = async () => (await sys(() => db.select({ id: invoices.id }).from(invoices).where(eq(invoices.orgId, f.orgId)))).length;
        const before = await count();
        expect(await runHourBlockCloseOutSweep(new Date('2026-08-03T06:00:00Z'))).toMatchObject({ closes: 0 });
        expect(await count()).toBe(before);
        expect(await entryState(entry)).toMatchObject({ billingStatus: 'contract' });
      };
      return { f, id, read, neverAgain };
    }

    runDb('its draft claims the period, and deleting it does not release the hours', async () => {
      const { f, id, read, neverAgain } = await overage();
      expect(await read(id)).toMatchObject({ invoice: { status: 'draft', subtotal: '300.00', total: '330.00' }, source: { billsPeriod: true } });
      await sys(() => deleteDraftInvoice(id, f.actor));
      await neverAgain();
    });

    runDb('issued, it claims the period too; a void does not release the hours, a reissue keeps the claim', async () => {
      const { f, id, read, neverAgain } = await overage();
      await sys(() => issueInvoice(id, f.actor));
      expect(await read(id)).toMatchObject({ invoice: { status: 'sent', total: '330.00' }, source: { billsPeriod: true } });
      const again = (await sys(() => voidInvoice(id, 'x', { reissue: true }, f.actor))).invoice.id;
      expect(await read(again)).toMatchObject({ invoice: { total: '330.00' }, source: { billsPeriod: true } });
      await neverAgain();
    });
  });
});
