/**
 * The invoice, quote and contract lists reach every record: server search,
 * server sort and the cursor. Real Postgres, as the unprivileged breeze_app role.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { withSystemDbAccessContext } from '../../db';
import { contracts } from '../../db/schema';
import { listContracts } from '../../services/contractService';
import { countInvoices } from '../../services/invoiceListQuery';
import { listInvoices } from '../../services/invoiceService';
import { listQuotes } from '../../services/quoteService';
import {
  addContract, allPages, at, invoiceBook, num, seedEveryLineType, seedInvoices, seedQuotes, seedTenant, type Tenant,
} from './billingListFixtures';
import { getTestDb } from './setup';

describe('invoice list: all records', () => {
  it('pages through every invoice once, also when many share one creation instant', async () => {
    const t = await seedTenant();
    // One statement = one created_at, with microseconds a JS Date cannot hold.
    const seeded = await seedInvoices(t, Array.from({ length: 23 }, (_, i) => ({ invoiceNumber: `S-${i}` })));
    const rows = await t.asPartner(() => allPages((cursor) => listInvoices({ limit: 5, cursor }, t.partnerActor), 5));
    expect(rows).toHaveLength(23);
    expect(new Set(rows.map((r) => r.id))).toEqual(new Set(seeded.map((r) => r.id)));
  });

  it('finds an old invoice by number or customer, and takes % _ and \\ literally', async () => {
    const t = await seedTenant();
    await seedInvoices(t, [
      { invoiceNumber: 'OLD-1', orgId: t.orgB, createdAt: new Date('2020-01-01T00:00:00Z') },
      { invoiceNumber: '50%-OFF', createdAt: new Date('2020-01-02T00:00:00Z') },
      { invoiceNumber: 'A_B', createdAt: new Date('2020-01-03T00:00:00Z') },
      { invoiceNumber: 'C\\D', createdAt: new Date('2020-01-04T00:00:00Z') },
      ...Array.from({ length: 55 }, (_, i) => ({ invoiceNumber: `NEW-${i}`, createdAt: at(i) })),
    ]);
    const find = async (search: string, actor = t.partnerActor) =>
      (await t.asPartner(() => listInvoices({ limit: 100, search }, actor))).map((i) => i.invoiceNumber);
    expect(await find('old-1')).toEqual(['OLD-1']);
    expect(await find('  borealis ')).toEqual(['OLD-1']);
    expect(await find('%')).toEqual(['50%-OFF']);
    expect(await find('_')).toEqual(['A_B']);
    expect(await find('\\')).toEqual(['C\\D']);
    expect(await find('nothing like this')).toEqual([]);
  });

  it.each([
    ['issued', 'asc'], ['issued', 'desc'], ['due', 'asc'], ['due', 'desc'],
    ['total', 'asc'], ['total', 'desc'], ['balance', 'asc'], ['balance', 'desc'],
  ] as const)('sorts by %s %s over all records, empty dates last, with no row lost between pages', async (sort, dir) => {
    const t = await seedTenant();
    await seedInvoices(t, Array.from({ length: 24 }, (_, i) => ({
      invoiceNumber: `N-${i}`, createdAt: at(i), total: `${(i * 7) % 5}.50`, balance: `${(i * 5) % 7}.25`,
      issueDate: i % 6 === 0 ? null : `2026-01-${String(1 + ((i * 7) % 9)).padStart(2, '0')}`,
      dueDate: i % 8 === 0 ? null : `2026-02-${String(1 + ((i * 5) % 9)).padStart(2, '0')}`,
    })));
    const rows = await t.asPartner(() => allPages((cursor) => listInvoices({ limit: 5, cursor, sort, dir }, t.partnerActor), 5));
    expect(new Set(rows.map((r) => r.id)).size).toBe(24);
    // The page's own comparator, over the default order (its sort was stable).
    const value = (r: (typeof rows)[number]) => {
      if (sort === 'total' || sort === 'balance') return num(r[sort]);
      const d = sort === 'issued' ? r.issueDate : r.dueDate;
      return d === null ? null : Date.parse(d);
    };
    const newestFirst = await t.asPartner(() => listInvoices({ limit: 100 }, t.partnerActor));
    const expected = [...newestFirst].sort((a, b) => {
      const [x, y] = [value(a), value(b)];
      if (x === null && y === null) return 0;
      if (x === null) return 1;
      if (y === null) return -1;
      return (x - y) * (dir === 'asc' ? 1 : -1);
    });
    expect(rows.map((r) => r.invoiceNumber)).toEqual(expected.map((r) => r.invoiceNumber));
  });

  it('count follows the filters of the list; an unknown cursor gives no position', async () => {
    const t = await seedTenant();
    await seedInvoices(t, invoiceBook(t, 60));
    const query = { status: 'overdue', search: 'inv-00' };
    const [rows, count] = await t.asPartner(async () => [
      await listInvoices({ ...query, limit: 100 }, t.partnerActor), await countInvoices(query, t.partnerActor),
    ] as const);
    expect(rows.length).toBeGreaterThan(0);
    expect(count).toBe(rows.length);
    const [first, viaUnknown] = await t.asPartner(async () => [
      await listInvoices({ limit: 3 }, t.partnerActor),
      await listInvoices({ limit: 3, cursor: randomUUID() }, t.partnerActor),
    ] as const);
    expect(viaUnknown.map((r) => r.id)).toEqual(first.map((r) => r.id));
  });
});

describe('quote list: all records', () => {
  it('finds an old quote by number, title or customer, and takes wildcards literally', async () => {
    const t = await seedTenant();
    await seedQuotes(t, [
      { quoteNumber: 'OLD-Q', title: '100% uptime', orgId: t.orgB, createdAt: new Date('2020-01-01T00:00:00Z') },
      ...Array.from({ length: 55 }, (_, i) => ({ quoteNumber: `NEW-${i}`, title: `Plan ${i}`, createdAt: at(i) })),
    ]);
    const find = async (search: string) =>
      (await t.asPartner(() => listQuotes({ limit: 100, search }, t.partnerActor))).map((q) => q.quoteNumber);
    expect(await find('old-q')).toEqual(['OLD-Q']);
    expect(await find('UPTIME')).toEqual(['OLD-Q']);
    expect(await find('borealis')).toEqual(['OLD-Q']);
    expect(await find('%')).toEqual(['OLD-Q']);
    expect(await find('_')).toEqual([]);
  });

  it.each([['total', 'asc'], ['total', 'desc'], ['created', 'asc'], ['created', 'desc']] as const)(
    'sorts by %s %s over all records and pages without loss', async (sort, dir) => {
      const t = await seedTenant();
      await seedQuotes(t, Array.from({ length: 17 }, (_, i) => ({ quoteNumber: `Q-${i}`, createdAt: at(i), total: `${(i * 7) % 5}.00` })));
      const rows = await t.asPartner(() => allPages((cursor) => listQuotes({ limit: 4, cursor, sort, dir }, t.partnerActor), 4));
      expect(new Set(rows.map((r) => r.id)).size).toBe(17);
      const values = rows.map((r) => (sort === 'total' ? num(r.total) : r.createdAt.getTime()));
      expect(values).toEqual([...values].sort((a, b) => (a - b) * (dir === 'asc' ? 1 : -1)));
    });
});

describe('contract list: all records', () => {
  it('pages through every contract once with the cursor', async () => {
    const t = await seedTenant();
    const rows = Array.from({ length: 23 }, (_, i) => ({
      partnerId: t.partnerId, orgId: t.orgA, name: `C${i}`, intervalMonths: 1, startDate: '2026-01-01', currencyCode: 'USD',
    }));
    await getTestDb().insert(contracts).values(rows);
    const got = await t.asPartner(() => allPages((cursor) => listContracts({ limit: 5, cursor }, t.partnerActor), 5));
    expect(got).toHaveLength(23);
    expect(new Set(got.map((c) => c.id)).size).toBe(23);
  });

  it('finds an old contract by name or customer and takes wildcards literally', async () => {
    const t = await seedTenant();
    await addContract(t, { name: '100% cover', orgId: t.orgB, createdAt: new Date('2020-01-01T00:00:00Z') });
    await getTestDb().insert(contracts).values(Array.from({ length: 55 }, (_, i) => ({
      partnerId: t.partnerId, orgId: t.orgA, name: `Plan ${i}`, intervalMonths: 1, startDate: '2026-01-01', currencyCode: 'USD',
    })));
    const find = async (search: string) => (await t.asPartner(() => listContracts({ limit: 100, search }, t.partnerActor))).map((c) => c.name);
    expect(await find('COVER')).toEqual(['100% cover']);
    expect(await find('borealis')).toEqual(['100% cover']);
    expect(await find('%')).toEqual(['100% cover']);
    expect(await find('_')).toEqual([]);
  });

  it.each(['asc', 'desc'] as const)('sorts by every column %s over all records', async (dir) => {
    const t = await seedTenant();
    await seedEveryLineType(t);
    const sign = dir === 'asc' ? 1 : -1;
    const orgName = (id: string) => (id === t.orgA ? 'Alpine Dental' : 'Borealis Law');
    const keys = {
      name: (c: { name: string }) => c.name,
      org: (c: { orgId: string }) => orgName(c.orgId),
      status: (c: { status: string }) => c.status,
      start: (c: { startDate: string }) => c.startDate,
      estimate: (c: { estimatedPeriodValue: string | null }) => Number(c.estimatedPeriodValue ?? 0),
    };
    const base = await t.asPartner(() => listContracts({ limit: 100 }, t.partnerActor));
    for (const [sort, key] of Object.entries(keys)) {
      const rows = await t.asPartner(() => allPages(
        (cursor) => listContracts({ limit: 6, cursor, sort: sort as never, dir }, t.partnerActor), 6));
      const expected = [...base].sort((a, b) => {
        const [x, y] = [key(a as never), key(b as never)];
        return (x < y ? -1 : x > y ? 1 : 0) * sign;
      });
      expect(rows.map((c) => c.name), sort).toEqual(expected.map((c) => c.name));
    }
  });
});

describe('a cursor row the caller cannot list gives no position', () => {
  /** Six rows the site-limited caller lists, with the hidden rows among them. */
  const plan = (t: Tenant) => [
    ...[1, 2, 3, 7, 8, 9].map((i) => ({ orgId: t.orgA, siteId: t.siteIn, partnerId: t.partnerId, createdAt: at(i) })),
    { orgId: t.orgA, siteId: t.siteOut, partnerId: t.partnerId, createdAt: at(4) },
    { orgId: t.orgB, siteId: null, partnerId: t.partnerId, createdAt: at(5) },
    { orgId: t.foreignOrg, siteId: null, partnerId: t.foreignPartnerId, createdAt: at(6) },
  ];
  const lists = {
    invoices: {
      seed: async (t: Tenant) => (await seedInvoices(t, plan(t))).map((r) => r.id),
      list: (q: { limit: number; cursor?: string }, actor: Tenant['siteActor']) => listInvoices(q, actor),
    },
    quotes: {
      seed: async (t: Tenant) => (await seedQuotes(t, plan(t))).map((r) => r.id),
      list: (q: { limit: number; cursor?: string }, actor: Tenant['siteActor']) => listQuotes(q, actor),
    },
    contracts: {
      seed: async (t: Tenant) => {
        const ids: string[] = [];
        for (const { siteId, ...header } of plan(t)) {
          ids.push((await addContract(t, header, siteId ? [{ lineType: 'per_device', siteId, siteName: 'S' }] : [{ lineType: 'flat' }])).id);
        }
        return ids;
      },
      list: (q: { limit: number; cursor?: string }, actor: Tenant['siteActor']) => listContracts(q, actor),
    },
  };

  it.each(['invoices', 'quotes', 'contracts'] as const)('%s: a row of another site, another organization, another partner', async (name) => {
    const t = await seedTenant();
    const { seed, list } = lists[name];
    const ids = await seed(t);
    const [otherSite, otherOrg, foreign] = ids.slice(6) as [string, string, string];
    const read = async (actor: Tenant['siteActor'], cursor?: string) => (await list({ limit: 2, cursor }, actor)).map((r) => r.id);
    // In the widest database context, so the conditions of the list alone decide.
    await withSystemDbAccessContext(async () => {
      const top = await read(t.siteActor);
      expect(top).toEqual([ids[5], ids[4]]);
      expect(await read(t.siteActor, ids[4])).toEqual([ids[3], ids[2]]);
      for (const hidden of [otherSite, otherOrg, foreign]) expect(await read(t.siteActor, hidden)).toEqual(top);
      expect(await read(t.partnerActor, otherOrg)).toEqual([otherSite, ids[2]]);
      expect(await read(t.partnerActor, foreign)).toEqual(top);
    });
  });
});
