/**
 * The totals above the invoice, quote and contract lists cover the whole book of
 * the caller. Real Postgres, as breeze_app: every total must equal the sum of the
 * rows that same caller can list, and below 50 rows the arithmetic the pages did.
 * The SQL estimate behind the contract totals must agree with the estimate each
 * row shows (resolveLineQty / lineCents) for EVERY line type.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { and, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { contracts, invoices } from '../../db/schema';
import { contractLineTypeEnum } from '../../db/schema/contracts';
import { contractEstimateJoin } from '../../services/contractEstimateSql';
import { contractAccessConditions, countContracts, getContractTotals } from '../../services/contractListQuery';
import { listContracts } from '../../services/contractService';
import { countInvoices, getInvoiceTotals } from '../../services/invoiceListQuery';
import { listInvoices } from '../../services/invoiceService';
import { countQuotes, getQuoteTotals } from '../../services/quoteListQuery';
import { listQuotes } from '../../services/quoteService';
import {
  addContract, addDevice, allPages, invoiceBook, pageContractSummary, pageInvoiceSummary, pageQuoteSummary, quoteBook,
  seedEveryLineType, seedInvoices, seedQuotes, seedTenant, showTotals,
} from './billingListFixtures';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

describe('invoice totals', () => {
  it('equal the arithmetic of the page on a book below 50', async () => {
    const t = await seedTenant();
    await seedInvoices(t, invoiceBook(t, 42));
    const [rows, totals] = await t.asPartner(async () => [
      await listInvoices({ limit: 100 }, t.partnerActor), await getInvoiceTotals({}, t.partnerActor),
    ] as const);
    const page = pageInvoiceSummary(rows);
    expect(page.outstanding).toHaveLength(3);
    expect(showTotals(totals.outstanding)).toEqual(page.outstanding);
    expect(totals).toMatchObject({
      totalCount: page.total, openCount: page.open, overdueCount: page.overdue, draftCount: page.drafts,
      fallbackCurrencyCode: rows[0]!.currencyCode,
    });
  });

  it('equal the rows each caller can list: partner, one organization, and a site-limited caller', async () => {
    const t = await seedTenant();
    await seedInvoices(t, invoiceBook(t, 130));
    await getTestDb().insert(invoices).values({
      partnerId: t.foreignPartnerId, orgId: t.foreignOrg, currencyCode: 'USD', status: 'overdue', balance: '99999.00',
    });
    const cases = [
      { run: t.asPartner, actor: t.partnerActor, query: {}, expected: 130 },
      { run: t.asPartner, actor: t.partnerActor, query: { orgId: t.orgB }, expected: 32 },
      { run: t.asOrgA, actor: t.siteActor, query: {}, expected: null },
      { run: t.asOrgA, actor: { ...t.siteActor, allowedSiteIds: [] }, query: {}, expected: 0 },
    ];
    for (const c of cases) {
      const [rows, totals, count] = await c.run(async () => [
        await allPages((cursor) => listInvoices({ ...c.query, limit: 100, cursor }, c.actor), 100),
        await getInvoiceTotals(c.query, c.actor), await countInvoices(c.query, c.actor),
      ] as const);
      if (c.expected !== null) expect(rows).toHaveLength(c.expected);
      const page = pageInvoiceSummary(rows);
      expect(count).toBe(rows.length);
      expect(totals).toMatchObject({
        totalCount: page.total, openCount: page.open, overdueCount: page.overdue, draftCount: page.drafts,
      });
      expect([...showTotals(totals.outstanding)].sort()).toEqual([...page.outstanding].sort());
      if (c.actor.allowedSiteIds?.length) {
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((r) => r.siteId === t.siteIn)).toBe(true);
      }
    }
  });

  it('open exactly the rows they count: outstanding, overdue and drafts, for every caller', async () => {
    const t = await seedTenant();
    await seedInvoices(t, invoiceBook(t, 130));
    for (const c of [
      { run: t.asPartner, actor: t.partnerActor, query: {} },
      { run: t.asPartner, actor: t.partnerActor, query: { orgId: t.orgB } },
      { run: t.asOrgA, actor: t.siteActor, query: {} },
    ]) {
      await c.run(async () => {
        const totals = await getInvoiceTotals(c.query, c.actor);
        const everything = await allPages((cursor) => listInvoices({ ...c.query, limit: 100, cursor }, c.actor), 100);
        for (const [status, figure] of [['open', totals.openCount], ['overdue', totals.overdueCount], ['draft', totals.draftCount]] as const) {
          const rows = await allPages((cursor) => listInvoices({ ...c.query, status, limit: 25, cursor }, c.actor), 25);
          expect(figure, status).toBeGreaterThan(0);
          expect(rows, status).toHaveLength(figure);
          expect(await countInvoices({ ...c.query, status }, c.actor), status).toBe(figure);
        }
        const open = await allPages((cursor) => listInvoices({ ...c.query, status: 'open', limit: 100, cursor }, c.actor), 100);
        expect([...pageInvoiceSummary(open).outstanding].sort()).toEqual([...showTotals(totals.outstanding)].sort());
        expect(open.map((r) => r.id).sort()).toEqual(everything.filter((r) => !['draft', 'void', 'refunded'].includes(r.status) && Number(r.balance) > 0).map((r) => r.id).sort());
      });
    }
  });

  it('issued invoices are told apart by whether they were emailed', async () => {
    const t = await seedTenant();
    const [issued, emailed] = await seedInvoices(t, [
      { status: 'sent', balance: '1.00' }, { status: 'sent', balance: '1.00', sentAt: new Date('2026-02-01T00:00:00Z') },
      { status: 'overdue', balance: '1.00' }, { status: 'draft' },
    ]);
    await t.asPartner(async () => {
      for (const [status, ids] of [['issued_not_emailed', [issued!.id]], ['issued_emailed', [emailed!.id]], ['sent', [issued!.id, emailed!.id]]] as const) {
        const rows = await listInvoices({ status, limit: 100 }, t.partnerActor);
        expect(rows.map((r) => r.id).sort(), status).toEqual([...ids].sort());
        expect(await countInvoices({ status }, t.partnerActor)).toBe(ids.length);
      }
    });
  });

  it('refuse an organization the caller cannot reach, like the list', async () => {
    const t = await seedTenant();
    await expect(t.asPartner(() => getInvoiceTotals({ orgId: t.foreignOrg }, t.partnerActor)))
      .rejects.toMatchObject({ code: 'ORG_DENIED', status: 403 });
  });
});

describe('quote totals', () => {
  it('totals equal the page arithmetic below 50, and the listed rows for every caller above it', async () => {
    for (const size of [40, 120]) {
      const t = await seedTenant();
      await seedQuotes(t, quoteBook(t, size));
      for (const c of [
        { run: t.asPartner, actor: t.partnerActor, query: {} },
        { run: t.asPartner, actor: t.partnerActor, query: { orgId: t.orgB } },
        { run: t.asOrgA, actor: t.siteActor, query: {} },
      ]) {
        const [rows, totals, count] = await c.run(async () => [
          await allPages((cursor) => listQuotes({ ...c.query, limit: 100, cursor }, c.actor), 100),
          await getQuoteTotals(c.query, c.actor), await countQuotes(c.query, c.actor),
        ] as const);
        const page = pageQuoteSummary(rows);
        expect(rows.length).toBeGreaterThan(0);
        expect(count).toBe(rows.length);
        expect(totals).toMatchObject({ totalCount: page.total, awaitingCount: page.awaiting, draftCount: page.drafts });
        expect(showTotals(totals.outForSignature)).toEqual(page.outForSignature);
      }
    }
  });

  it('open exactly the quotes they count: awaiting and drafts, for every caller', async () => {
    const t = await seedTenant();
    await seedQuotes(t, quoteBook(t, 120));
    for (const c of [
      { run: t.asPartner, actor: t.partnerActor, query: {} },
      { run: t.asPartner, actor: t.partnerActor, query: { orgId: t.orgB } },
      { run: t.asOrgA, actor: t.siteActor, query: {} },
    ]) {
      await c.run(async () => {
        const totals = await getQuoteTotals(c.query, c.actor);
        for (const [status, figure] of [['awaiting', totals.awaitingCount], ['draft', totals.draftCount]] as const) {
          const rows = await allPages((cursor) => listQuotes({ ...c.query, status, limit: 25, cursor }, c.actor), 25);
          expect(figure, status).toBeGreaterThan(0);
          expect(rows, status).toHaveLength(figure);
          expect(await countQuotes({ ...c.query, status }, c.actor), status).toBe(figure);
          if (status === 'awaiting') {
            expect(new Set(rows.map((r) => r.status))).toEqual(new Set(['sent', 'viewed']));
            expect([...pageQuoteSummary(rows).outForSignature].sort()).toEqual([...showTotals(totals.outForSignature)].sort());
          }
        }
      });
    }
  });

  it('refuse an organization the caller cannot reach', async () => {
    const t = await seedTenant();
    await expect(t.asPartner(() => getQuoteTotals({ orgId: t.foreignOrg }, t.partnerActor)))
      .rejects.toMatchObject({ code: 'ORG_DENIED', status: 403 });
  });
});

describe('contract totals', () => {
  it('equal the page arithmetic below 50, for every line type', async () => {
    const t = await seedTenant();
    const covered = await seedEveryLineType(t);
    // A new line type must be added to the SQL estimate and to this seed.
    expect([...covered].sort()).toEqual([...contractLineTypeEnum.enumValues].sort());
    const [rows, totals, count] = await t.asPartner(async () => [
      await listContracts({ limit: 100 }, t.partnerActor),
      await getContractTotals({}, t.partnerActor), await countContracts({}, t.partnerActor),
    ] as const);
    const page = pageContractSummary(rows);
    expect(page.monthly).toHaveLength(3);
    // Guard the guard: the devices, seats and groups were really counted.
    const value = (name: string) => rows.find((r) => r.name === name)!.estimatedPeriodValue;
    expect(value('all devices')).toBe('49.36');
    expect(value('seats')).toBe('29.97');
    expect(value('live group')).toBe('4.04');
    expect(value('site group')).toBe('20.00');
    expect(value('allowance billed')).toBe('13.33');
    expect(value('broken group')).toBeNull();
    expect(value('retired block hours')).toBe('10.00');
    expect(value('bad pattern')).toBeNull();
    // Contract by contract: equal sums could hide two errors, and an order cannot tell none from 0.
    for (const [run, actor] of [[t.asPartner, t.partnerActor], [t.asOrgA, t.siteActor]] as const) {
      const [shown, sqlValues] = await run(async () => [
        await listContracts({ limit: 100 }, actor),
        await db.select({ id: contracts.id, value: sql<string | null>`contract_estimate.value::text` }).from(contracts)
          .leftJoin(...await contractEstimateJoin(and(...contractAccessConditions({}, actor)) ?? sql`true`, actor))
          .where(and(...contractAccessConditions({}, actor))),
      ] as const);
      const names = new Map(rows.map((r) => [r.id, r.name]));
      const byName = (list: Array<{ id: string; value: string | null }>) => Object.fromEntries(list.map((r) => [names.get(r.id), r.value]).sort());
      expect(shown.length).toBeGreaterThan(0);
      expect(byName(sqlValues)).toEqual(byName(shown.map((r) => ({ id: r.id, value: r.estimatedPeriodValue }))));
    }
    expect([...showTotals(totals.monthlyRecurring)].sort()).toEqual([...page.monthly].sort());
    expect(totals).toMatchObject({
      totalCount: page.totalCount, activeCount: page.activeCount, excludedCount: page.excludedCount,
      fallbackCurrencyCode: page.currency,
    });
    expect(count).toBe(rows.length);
  });

  it('cover more than one page and follow the access of each caller', async () => {
    const t = await seedTenant();
    await addDevice(t, 'server');
    await addDevice(t, 'server', { siteId: t.siteOut });
    const inSite = { lineType: 'per_device' as const, siteId: t.siteIn, siteName: 'In' };
    for (let i = 0; i < 64; i += 1) {
      await addContract(t, {
        name: `C${i}`, orgId: i % 4 === 3 ? t.orgB : t.orgA, intervalMonths: [1, 3, 12][i % 3]!,
        status: (['active', 'active', 'paused', 'draft'] as const)[i % 8 % 4]!, currencyCode: i % 5 === 0 ? 'EUR' : 'USD',
      }, i % 4 === 3 ? [{ lineType: 'flat', unitPrice: `${i}.10` }]
        : i % 4 === 0 ? [{ ...inSite, unitPrice: `${i}.55` }]
          : i % 4 === 1 ? [{ ...inSite }, { lineType: 'flat' }] : [{ lineType: 'flat', unitPrice: '1.05' }]);
    }
    const cases = [
      { run: t.asPartner, actor: t.partnerActor, query: {}, size: 64 },
      { run: t.asPartner, actor: t.partnerActor, query: { orgId: t.orgB }, size: 16 },
      { run: t.asOrgA, actor: t.siteActor, query: {}, size: 32 },
      { run: t.asOrgA, actor: { ...t.siteActor, allowedSiteIds: [] }, query: {}, size: 0 },
    ];
    for (const c of cases) {
      const [rows, totals, count] = await c.run(async () => [
        await allPages((cursor) => listContracts({ ...c.query, limit: 25, cursor }, c.actor), 25),
        await getContractTotals(c.query, c.actor), await countContracts(c.query, c.actor),
      ] as const);
      const page = pageContractSummary(rows);
      expect(rows).toHaveLength(c.size);
      expect(count).toBe(c.size);
      expect([...showTotals(totals.monthlyRecurring)].sort()).toEqual([...page.monthly].sort());
      expect(totals).toMatchObject({ totalCount: page.totalCount, activeCount: page.activeCount, excludedCount: page.excludedCount });
    }
  });

  it('refuse an organization the caller cannot reach', async () => {
    const t = await seedTenant();
    const foreign = await createOrganization({ partnerId: (await createPartner())!.id });
    await expect(t.asPartner(() => getContractTotals({ orgId: foreign!.id }, t.partnerActor)))
      .rejects.toMatchObject({ code: 'ORG_DENIED', status: 403 });
  });
});

it('every list, count and total names the organizations of the caller itself', async () => {
  const t = await seedTenant();
  const foreign = { partnerId: t.foreignPartnerId, orgId: t.foreignOrg };
  await seedInvoices(t, [{ status: 'sent', balance: '1.00' }, { ...foreign, status: 'sent', balance: '500.00' }]);
  await seedQuotes(t, [{ status: 'sent', total: '1.00' }, { ...foreign, status: 'sent', total: '500.00' }]);
  await addContract(t, {}, [{ lineType: 'flat', unitPrice: '1.00' }]);
  await addContract(t, foreign, [{ lineType: 'flat', unitPrice: '500.00' }]);
  const actor = t.partnerActor;
  const one = [{ currencyCode: 'USD', amount: '1.00' }];
  // In the widest database context, so the conditions of the list alone decide.
  await withSystemDbAccessContext(async () => {
    expect((await listInvoices({ limit: 100 }, actor)).map((r) => r.orgId)).toEqual([t.orgA]);
    expect(await countInvoices({}, actor)).toBe(1);
    expect(await getInvoiceTotals({}, actor)).toMatchObject({ totalCount: 1, outstanding: one });
    expect((await listQuotes({ limit: 100 }, actor)).map((r) => r.orgId)).toEqual([t.orgA]);
    expect(await countQuotes({}, actor)).toBe(1);
    expect(await getQuoteTotals({}, actor)).toMatchObject({ totalCount: 1, outForSignature: one });
    expect((await listContracts({ limit: 100 }, actor)).map((r) => r.orgId)).toEqual([t.orgA]);
    expect(await countContracts({}, actor)).toBe(1);
    expect(await getContractTotals({}, actor)).toMatchObject({ totalCount: 1, monthlyRecurring: one });
    // No organization at all, and no limit on organizations (a system caller).
    expect(await countInvoices({}, { ...actor, accessibleOrgIds: [] })).toBe(0);
    expect(await countQuotes({}, { ...actor, accessibleOrgIds: [] })).toBe(0);
    expect(await countInvoices({}, { ...actor, accessibleOrgIds: null })).toBe(2);
    expect(await countQuotes({}, { ...actor, accessibleOrgIds: null })).toBe(2);
  });
});
