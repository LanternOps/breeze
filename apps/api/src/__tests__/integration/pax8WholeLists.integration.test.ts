/**
 * Every Pax8 order and product can be reached: pages with a total, and a search
 * that takes `%` and `_` as they are typed. Real database, as `breeze_app`.
 */
import './setup';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { catalogItems, pax8Integrations, pax8Orders, pax8ProductMappings, quotes } from '../../db/schema';
import {
  getOrderWithLines,
  listPax8Orders,
  listPax8OrdersPage,
  listPax8Products,
  listPax8ProductsPage,
} from '../../services/pax8OrderService';
import { createOrganization, createPartner } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const ORDERS = 130;
const PRODUCTS = 230;

function asPartner<T>(partnerId: string, orgIds: string[], fn: () => Promise<T>): Promise<T> {
  return withDbAccessContext({
    scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [partnerId], userId: null,
  }, fn);
}

async function seedPartner() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [integration] = await db.insert(pax8Integrations).values({
    partnerId: partner.id, name: 'Pax8', clientIdEncrypted: 'enc:id', clientSecretEncrypted: 'enc:secret',
    tokenUrl: 'https://api.pax8.com/v1/token',
  }).returning();
  return { partnerId: partner.id, orgId: org.id, integrationId: integration!.id };
}
type Tenant = Awaited<ReturnType<typeof seedPartner>>;

async function seedOrders(tenant: Tenant, orgId: string, count: number, tag: string) {
  // All at one time: only the id puts them in order.
  const updatedAt = new Date('2026-07-14T00:00:00Z');
  await db.insert(pax8Orders).values(Array.from({ length: count }, (_, n) => ({
    integrationId: tenant.integrationId, partnerId: tenant.partnerId, orgId, status: 'ready' as const,
    source: 'direct' as const, dedupeKey: `${tag}-${n}`, updatedAt,
  })));
}

async function seedProducts(tenant: Tenant, products: { name: string; sku?: string; productName?: string; vendorSkuId?: string }[], tag: string) {
  const items = await db.insert(catalogItems).values(products.map(({ name, sku }) => ({
    partnerId: tenant.partnerId, itemType: 'software' as const, name, sku, costCurrency: 'USD',
  }))).returning({ id: catalogItems.id });
  await db.insert(pax8ProductMappings).values(items.map((item, n) => ({
    integrationId: tenant.integrationId, partnerId: tenant.partnerId, catalogItemId: item.id,
    pax8ProductId: `${tag}-${n}`, productName: products[n]!.productName, vendorSkuId: products[n]!.vendorSkuId,
  })));
}

describe('Pax8 lists beyond their first page (breeze_app)', () => {
  runDb('reaches every order of the organization once, and counts no other', async () => {
    const { tenant, otherOrgId, foreign } = await withSystemDbAccessContext(async () => {
      const tenant = await seedPartner();
      const otherOrg = await createOrganization({ partnerId: tenant.partnerId });
      const foreign = await seedPartner();
      await seedOrders(tenant, tenant.orgId, ORDERS, 'own');
      await seedOrders(tenant, otherOrg.id, 5, 'other');
      await seedOrders(foreign, foreign.orgId, 7, 'foreign');
      return { tenant, otherOrgId: otherOrg.id, foreign };
    });
    const read = <T,>(fn: () => Promise<T>) => asPartner(tenant.partnerId, [tenant.orgId], fn);

    const pages = await read(async () => {
      const all = [];
      for (const page of [1, 2, 3, 4]) {
        all.push(await listPax8OrdersPage({ partnerId: tenant.partnerId, orgId: tenant.orgId, page, limit: 50 }));
      }
      return all;
    });
    expect(pages.map((page) => page.rows.length)).toEqual([50, 50, 30, 0]);
    expect(pages.map((page) => page.total)).toEqual([ORDERS, ORDERS, ORDERS, ORDERS]);
    expect(new Set(pages.flatMap((page) => page.rows.map((row) => row.id))).size).toBe(ORDERS);

    const allowed = await read(() => listPax8OrdersPage({ partnerId: tenant.partnerId, accessibleOrgIds: [tenant.orgId], page: 1, limit: 100 }));
    expect(allowed.total).toBe(ORDERS);
    expect(allowed.rows.every((row) => row.orgId === tenant.orgId)).toBe(true);
    const both = await asPartner(tenant.partnerId, [tenant.orgId, otherOrgId], () =>
      listPax8OrdersPage({ partnerId: tenant.partnerId, accessibleOrgIds: [tenant.orgId, otherOrgId], page: 1, limit: 1 }));
    expect(both.total).toBe(ORDERS + 5);
    const foreignRead = await read(() => listPax8OrdersPage({ partnerId: foreign.partnerId, orgId: foreign.orgId, page: 1, limit: 50 }));
    expect(foreignRead).toEqual({ rows: [], total: 0 });

    // Without a page the answer is what it was.
    expect(await read(() => listPax8Orders({ partnerId: tenant.partnerId, orgId: tenant.orgId }))).toHaveLength(100);
  });

  runDb('an order names the quote it came from: in the lists and by itself', async () => {
    const { tenant, quoteId } = await withSystemDbAccessContext(async () => {
      const tenant = await seedPartner();
      const [quote] = await db.insert(quotes).values({
        partnerId: tenant.partnerId, orgId: tenant.orgId, quoteNumber: 'Q-2026-0042', currencyCode: 'USD',
      }).returning({ id: quotes.id });
      const order = { integrationId: tenant.integrationId, partnerId: tenant.partnerId, orgId: tenant.orgId, status: 'ready' as const };
      await db.insert(pax8Orders).values([
        { ...order, source: 'quote', sourceQuoteId: quote!.id, dedupeKey: 'from-quote' },
        { ...order, source: 'direct', dedupeKey: 'direct' },
      ]);
      return { tenant, quoteId: quote!.id };
    });
    const read = <T,>(fn: () => Promise<T>) => asPartner(tenant.partnerId, [tenant.orgId], fn);
    const input = { partnerId: tenant.partnerId, orgId: tenant.orgId };
    const plain = await read(() => listPax8Orders(input));
    const { rows, total } = await read(() => listPax8OrdersPage({ ...input, page: 1, limit: 10 }));
    expect(total).toBe(2);
    for (const list of [plain, rows]) {
      expect(list.find((row) => row.source === 'quote')).toMatchObject({ sourceQuoteId: quoteId, sourceQuoteNumber: 'Q-2026-0042' });
      expect(list.find((row) => row.source === 'direct')).toMatchObject({ sourceQuoteId: null, sourceQuoteNumber: null });
    }
    const orderId = rows.find((row) => row.source === 'quote')!.id;
    expect((await read(() => getOrderWithLines({ partnerId: tenant.partnerId, orderId }))).order)
      .toMatchObject({ id: orderId, sourceQuoteNumber: 'Q-2026-0042' });
  });

  runDb('an order whose quote is of another organization of the same partner does not name it', async () => {
    // The foreign key of source_quote_id is on the id alone, so the table takes such a row.
    const { tenant, otherOrg, orderId, quoteId } = await withSystemDbAccessContext(async () => {
      const tenant = await seedPartner();
      const otherOrg = await createOrganization({ partnerId: tenant.partnerId });
      const [quote] = await db.insert(quotes).values({
        partnerId: tenant.partnerId, orgId: otherOrg.id, quoteNumber: 'Q-2026-0077', currencyCode: 'USD',
      }).returning({ id: quotes.id });
      const [order] = await db.insert(pax8Orders).values({
        integrationId: tenant.integrationId, partnerId: tenant.partnerId, orgId: tenant.orgId, status: 'ready',
        source: 'quote', sourceQuoteId: quote!.id, dedupeKey: 'quote-of-another',
      }).returning({ id: pax8Orders.id });
      return { tenant, otherOrg, orderId: order!.id, quoteId: quote!.id };
    });
    // The caller may see both organizations: it is the join that leaves the number out.
    const read = <T,>(fn: () => Promise<T>) => asPartner(tenant.partnerId, [tenant.orgId, otherOrg.id], fn);
    const input = { partnerId: tenant.partnerId, orgId: tenant.orgId };
    expect(await read(() => db.select({ number: quotes.quoteNumber }).from(quotes).where(eq(quotes.id, quoteId)))).toEqual([{ number: 'Q-2026-0077' }]);
    const expected = { id: orderId, sourceQuoteId: quoteId, sourceQuoteNumber: null };
    expect(await read(() => listPax8Orders(input))).toMatchObject([expected]);
    expect(await read(() => listPax8OrdersPage({ ...input, page: 1, limit: 10 }))).toMatchObject({ rows: [expected], total: 1 });
    expect((await read(() => getOrderWithLines({ partnerId: tenant.partnerId, orderId }))).order).toMatchObject(expected);
  });

  runDb('reaches and finds every product, with % and _ taken as typed', async () => {
    const tenant = await withSystemDbAccessContext(async () => {
      const tenant = await seedPartner();
      const foreign = await seedPartner();
      // Many share a name: only the ids put them in order.
      await seedProducts(tenant, Array.from({ length: PRODUCTS - 4 }, (_, n) => ({ name: `Product ${n % 3}` })), 'p');
      await seedProducts(tenant, [
        { name: 'Zeta 50% off' }, { name: 'Zeta plain', sku: 'AB_1' },
        { name: 'Zeta other', sku: 'ABX1', productName: 'Vendor Name' }, { name: 'Zeta last', vendorSkuId: 'VS-77' },
      ], 'z');
      await seedProducts(foreign, [{ name: 'Zeta foreign' }], 'f');
      return tenant;
    });
    const page = (input: { search?: string; productIds?: string[]; page?: number; limit?: number }) =>
      asPartner(tenant.partnerId, [tenant.orgId], () =>
        listPax8ProductsPage({ partnerId: tenant.partnerId, page: 1, limit: 100, ...input }));
    const names = async (search: string) => (await page({ search })).rows.map((row) => row.catalogName);

    const pages = [await page({}), await page({ page: 2 }), await page({ page: 3 })];
    expect(pages.map((read) => [read.rows.length, read.total])).toEqual([[100, PRODUCTS], [100, PRODUCTS], [30, PRODUCTS]]);
    expect(new Set(pages.flatMap((read) => read.rows.map((row) => row.pax8ProductId))).size).toBe(PRODUCTS);

    expect(await names('zeta')).toEqual(['Zeta 50% off', 'Zeta last', 'Zeta other', 'Zeta plain']);
    expect(await names('%')).toEqual(['Zeta 50% off']);
    expect(await names('b_1')).toEqual(['Zeta plain']);
    expect(await names('vendor name')).toEqual(['Zeta other']);
    expect(await names('vs-77')).toEqual(['Zeta last']);
    expect(await page({ search: 'zeta', limit: 1, page: 2 })).toMatchObject({ rows: [{ catalogName: 'Zeta last' }], total: 4 });
    expect((await page({ productIds: ['z-3', 'f-0'] })).rows.map((row) => row.catalogName)).toEqual(['Zeta last']);

    expect(await asPartner(tenant.partnerId, [tenant.orgId], () => listPax8Products({ partnerId: tenant.partnerId }))).toHaveLength(200);
  });
});
