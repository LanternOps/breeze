/**
 * GET /pax8/subscriptions on real rows: the order over pages, where a row
 * without a value stands, and the subscriptions of companies that are mapped to
 * no organization, which the list leaves out and counts.
 */
import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { pax8CompanyMappings, pax8Integrations, pax8SubscriptionSnapshots } from '../../db/schema';
import { pax8Routes } from '../../routes/pax8';
import { createIntegrationTestClient, createPartner, type IntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
/** One moment for every row, so that only the chosen column and the id decide. */
const AT = new Date('2026-10-01T10:00:00.000Z');

let admin: IntegrationTestClient;
let integrationId: string;
let count = 0;

async function connect(partnerId: string) {
  const [row] = await getTestDb().insert(pax8Integrations).values({
    partnerId, name: 'Pax8', clientIdEncrypted: 'enc:id', clientSecretEncrypted: 'enc:secret',
    tokenUrl: 'https://api.pax8.com/v1/token',
  }).returning({ id: pax8Integrations.id });
  return row!.id;
}

beforeEach(async () => {
  admin = await createIntegrationTestClient(new Hono().route('/pax8', pax8Routes), { scope: 'partner', sessionWithSecondFactor: true });
  integrationId = await connect(admin.env.partner.id);
});

type Snapshot = Partial<typeof pax8SubscriptionSnapshots.$inferInsert>;
async function subscription(extra: Snapshot = {}) {
  count += 1;
  const [row] = await getTestDb().insert(pax8SubscriptionSnapshots).values({
    integrationId, partnerId: admin.env.partner.id, orgId: admin.env.organization.id, pax8CompanyId: 'c-1',
    pax8SubscriptionId: `sub-${count}`, productName: 'Same', lastSeenAt: AT, ...extra,
  }).returning({ id: pax8SubscriptionSnapshots.id });
  return row!.id;
}

interface Answer { data: Array<{ id: string }>; pagination: { total: number }; unmappedTotal?: number; sort?: string; order?: string }
async function read(query: string): Promise<Answer> {
  const res = await admin.get(`/pax8/subscriptions?${query}`);
  expect(res.status, query).toBe(200);
  return await res.json() as Answer;
}
/** Ids of every page of two, in the order they came. */
async function walk(query: string): Promise<string[]> {
  const ids: string[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const { data } = await read(`${query}&limit=2&page=${page}`);
    ids.push(...data.map((row) => row.id));
    if (data.length < 2) return ids;
  }
  throw new Error('the pages do not end');
}
const down = (ids: string[]) => [...ids].sort((a, b) => (a < b ? 1 : -1));

describe('the order of GET /pax8/subscriptions', () => {
  runDb('pages through equal and empty values in both directions without a row twice or missing', async () => {
    const values: Array<[string, Snapshot, Snapshot, Snapshot]> = [
      ['status', { status: 'Active' }, { status: 'cancelled' }, { status: null }],
      // A zero that Pax8 did not report is no quantity.
      ['quantity', { quantity: '9', quantityKnown: true }, { quantity: '10', quantityKnown: true }, { quantity: '0', quantityKnown: false }],
      ['lastSeen', { lastSeenAt: new Date('2026-09-01T00:00:00Z') }, { lastSeenAt: AT }, { lastSeenAt: null }],
    ];
    for (const [sort, low, high, none] of values) {
      await getTestDb().delete(pax8SubscriptionSnapshots);
      const first = await subscription(low);
      const same = down([await subscription(high), await subscription(high), await subscription(high)]);
      const empty = down([await subscription(none), await subscription(none), await subscription(none)]);
      expect(await walk(`sort=${sort}&order=asc`), `${sort} asc`).toEqual([first, ...same, ...empty]);
      expect(await walk(`sort=${sort}&order=desc`), `${sort} desc`).toEqual([...same, first, ...empty]);
    }
  });

  runDb('orders products and companies by what the table shows for them, without regard to case', async () => {
    const mapping = (pax8CompanyId: string, pax8CompanyName: string | null) => getTestDb().insert(pax8CompanyMappings).values({
      integrationId, partnerId: admin.env.partner.id, pax8CompanyId, pax8CompanyName: pax8CompanyName as string, orgId: admin.env.organization.id,
    });
    await mapping('c-a', 'alpha');
    await mapping('c-b', 'Beta');
    const a = await subscription({ productName: 'apple', pax8CompanyId: 'c-b' });
    const b = await subscription({ productName: 'Banana', pax8CompanyId: 'c-a' });
    // No name: the table shows the id of the product, and of the company.
    const c = await subscription({ productName: null, productId: 'az-product', pax8CompanyId: 'az-company' });
    expect(await walk('sort=product&order=asc')).toEqual([a, c, b]);
    expect(await walk('sort=product&order=desc')).toEqual([b, c, a]);
    expect(await walk('sort=company&order=asc')).toEqual([b, c, a]);
    expect(await walk('sort=company&order=desc')).toEqual([a, c, b]);
  });

  runDb('says which order it used, and without one is as it was: last seen first, then by id', async () => {
    const same = [await subscription(), await subscription()];
    const newest = await subscription({ lastSeenAt: new Date('2026-10-02T00:00:00Z') });
    const plain = await read('limit=50');
    expect(plain.data.map((row) => row.id)).toEqual([newest, ...down(same)]);
    expect(plain).not.toHaveProperty('sort');
    expect(await read('sort=status')).toMatchObject({ sort: 'status', order: 'asc' });
  });

  runDb('refuses a name or a direction it does not know', async () => {
    for (const query of ['sort=unitCost', 'sort=name', 'sort=status&order=up']) {
      expect((await admin.get(`/pax8/subscriptions?${query}`)).status, query).toBe(400);
    }
  });
});

describe('the subscriptions of companies without an organization', () => {
  runDb('are counted beside the list, and the filter shows exactly those', async () => {
    const mine = await subscription({ productName: 'Mail' });
    const loose = [await subscription({ orgId: null, productName: 'Mail' }), await subscription({ orgId: null, productName: 'Backup' })];
    // Another partner's: in neither number.
    const other = await createPartner();
    await getTestDb().insert(pax8SubscriptionSnapshots).values({
      integrationId: await connect(other.id), partnerId: other.id, orgId: null, pax8CompanyId: 'x', pax8SubscriptionId: 'foreign',
    });

    const list = await read('limit=50');
    expect(list.data.map((row) => row.id)).toEqual([mine]);
    expect(list).toMatchObject({ pagination: { total: 1 }, unmappedTotal: 2 });

    const unmapped = await read('unmappedOnly=true');
    expect(unmapped.data.map((row) => row.id).sort()).toEqual([...loose].sort());
    expect(unmapped.pagination.total).toBe(2);
    expect(unmapped).not.toHaveProperty('unmappedTotal');

    // The search narrows both alike.
    expect((await read('search=mail')).unmappedTotal).toBe(1);
    expect((await read('search=mail&unmappedOnly=true')).pagination.total).toBe(1);
    // Also on a page past the end.
    expect((await read('page=9')).unmappedTotal).toBe(2);
  });

  runDb('are not mentioned where one organization was asked for', async () => {
    await subscription({ orgId: null });
    expect(await read(`orgId=${admin.env.organization.id}`)).not.toHaveProperty('unmappedTotal');
  });
});
