/**
 * The names a contract answer gives beside its ids, against real Postgres: which
 * reader learns the number of an invoice, and which does not. The site rule lives
 * in the app only, and the organization rule in both, so both are read here.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { contractBillingPeriods, contracts, invoiceLines, invoices } from '../../db/schema';
import { createPartner, createOrganization, createSite } from './db-utils';
import { describeCurrencyBlockers, withContractRecordNames, type RecordNameReader } from '../../services/contractRecordNames';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const ctxFor = (orgId: string, partnerId: string): DbAccessContext =>
  ({ scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [partnerId], userId: null });
const reader = (over: Partial<RecordNameReader> = {}): RecordNameReader =>
  ({ actor: {}, canReadInvoices: true, canReadOrganizations: true, ...over });

async function seed() {
  return withSystemDbAccessContext(async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const other = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const [contract] = await db.insert(contracts).values({
      partnerId: partner.id, orgId: org.id, name: 'MSA', status: 'active', billingTiming: 'advance',
      intervalMonths: 1, startDate: '2026-06-01', currencyCode: 'USD',
    }).returning();
    const makeInvoice = async (orgId: string, siteId: string | null, invoiceNumber: string) => {
      const [row] = await db.insert(invoices).values({
        partnerId: partner.id, orgId, siteId, invoiceNumber, status: 'sent', currencyCode: 'USD',
      }).returning();
      return row!;
    };
    const onSite = await makeInvoice(org.id, site.id, 'NAME-1');
    const noSite = await makeInvoice(org.id, null, 'NAME-2');
    const foreign = await makeInvoice(other.id, null, 'NAME-3');
    await db.insert(contractBillingPeriods).values([
      { contractId: contract!.id, orgId: org.id, periodStart: '2026-06-01', periodEnd: '2026-07-01', invoiceId: onSite.id },
      { contractId: contract!.id, orgId: org.id, periodStart: '2026-07-01', periodEnd: '2026-08-01', invoiceId: noSite.id },
    ]);
    const [line] = await db.insert(invoiceLines).values({
      invoiceId: noSite.id, orgId: org.id, sourceType: 'contract', description: 'Backup',
      quantity: '1', unitPrice: '10.00', lineTotal: '10.00',
    }).returning();
    return { partner, org, other, site, contract: contract!, onSite, noSite, foreign, line: line! };
  });
}

describe('contract record names', () => {
  runDb('names the organization and every invoice for an unrestricted reader', async () => {
    const s = await seed();
    const out = await withDbAccessContext(ctxFor(s.org.id, s.partner.id), () => withContractRecordNames(
      { contract: s.contract, periods: [{ invoiceId: s.onSite.id }, { invoiceId: s.noSite.id }] }, reader()));
    expect(out.organization).toMatchObject({ id: s.org.id, name: s.org.name });
    expect(out.periods!.map((p) => p.invoiceNumber)).toEqual(['NAME-1', 'NAME-2']);
  });

  runDb('gives a site-restricted reader only the number of an invoice of their site', async () => {
    const s = await seed();
    const out = await withDbAccessContext(ctxFor(s.org.id, s.partner.id), () => withContractRecordNames(
      { contract: s.contract, periods: [{ invoiceId: s.onSite.id }, { invoiceId: s.noSite.id }] },
      reader({ actor: { allowedSiteIds: [s.site.id] } })));
    expect(out.periods!.map((p) => p.invoiceNumber)).toEqual(['NAME-1', null]);
  });

  runDb('never names an invoice of another organization, even to a reader who sees both', async () => {
    const s = await seed();
    const both: DbAccessContext = { scope: 'partner', orgId: null, accessibleOrgIds: [s.org.id, s.other.id], accessiblePartnerIds: [s.partner.id], userId: null };
    const out = await withDbAccessContext(both, () => withContractRecordNames(
      { contract: s.contract, periods: [{ invoiceId: s.foreign.id }] }, reader()));
    expect(out.periods![0]!.invoiceNumber).toBeNull();
    const rows = await withDbAccessContext(both, () =>
      describeCurrencyBlockers(s.contract.id, { invoiceIds: [s.foreign.id] }, reader()));
    expect(rows).toEqual([]);
  });

  runDb('names nothing in a context of another organization', async () => {
    const s = await seed();
    const out = await withDbAccessContext(ctxFor(s.other.id, s.partner.id), () => withContractRecordNames(
      { contract: s.contract, periods: [{ invoiceId: s.onSite.id }] }, reader()));
    expect(out.organization).toBeNull();
    expect(out.periods![0]!.invoiceNumber).toBeNull();
  });

  runDb('describes blocking invoices and lines, within the site of the reader', async () => {
    const s = await seed();
    const ctx = ctxFor(s.org.id, s.partner.id);
    const details = { draftInvoiceIds: [s.onSite.id, s.noSite.id] };
    const rows = await withDbAccessContext(ctx, () => describeCurrencyBlockers(s.contract.id, details, reader()));
    expect(rows.map((r) => [r.invoiceNumber, r.periodStart])).toEqual([['NAME-1', '2026-06-01'], ['NAME-2', '2026-07-01']]);
    const lines = await withDbAccessContext(ctx, () => describeCurrencyBlockers(s.contract.id, { lineIds: [s.line.id] }, reader()));
    expect(lines[0]).toMatchObject({ id: s.line.id, invoiceId: s.noSite.id, description: 'Backup' });
    const restricted = reader({ actor: { allowedSiteIds: [s.site.id] } });
    expect((await withDbAccessContext(ctx, () => describeCurrencyBlockers(s.contract.id, details, restricted))).map((r) => r.id))
      .toEqual([s.onSite.id]);
    expect(await withDbAccessContext(ctx, () => describeCurrencyBlockers(s.contract.id, { lineIds: [s.line.id] }, restricted))).toEqual([]);
  });
});
