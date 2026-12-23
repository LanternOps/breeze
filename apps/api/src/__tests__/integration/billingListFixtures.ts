/**
 * Seeds and page arithmetic shared by the billing list suites: two organizations
 * of one partner, another partner's organization, and a site-limited caller.
 */
import { eq } from 'drizzle-orm';
import { formatMoney } from '@breeze/shared';
import { withDbAccessContext } from '../../db';
import {
  contractLines, contracts, deviceGroupMemberships, deviceGroups, devices, invoices, quotes,
} from '../../db/schema';
import type { listContracts } from '../../services/contractService';
import type { listInvoices } from '../../services/invoiceService';
import type { listQuotes } from '../../services/quoteService';
import type { InvoiceActor } from '../../services/invoiceTypes';
import { assignUserToOrganization, createDevice, createOrganization, createPartner, createRole, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

type InvoiceSeed = Partial<typeof invoices.$inferInsert>;
type QuoteSeed = Partial<typeof quotes.$inferInsert>;
type LineSeed = Partial<typeof contractLines.$inferInsert> & { lineType: typeof contractLines.$inferInsert.lineType };
type ContractSeed = Partial<typeof contracts.$inferInsert>;
const SERVERS = { operator: 'AND' as const, conditions: [{ field: 'deviceRole', operator: 'equals', value: 'server' }] };


export async function seedTenant() {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner!.id, name: 'Alpine Dental' });
  const orgB = await createOrganization({ partnerId: partner!.id, name: 'Borealis Law' });
  const foreignPartner = await createPartner();
  const foreign = await createOrganization({ partnerId: foreignPartner!.id, name: 'Alpine Foreign' });
  const siteIn = await createSite({ orgId: orgA!.id, name: 'In' });
  const siteOut = await createSite({ orgId: orgA!.id, name: 'Out' });
  const orgIds = [orgA!.id, orgB!.id];
  const partnerActor: InvoiceActor = { userId: null, partnerId: partner!.id, accessibleOrgIds: orgIds };
  const siteActor: InvoiceActor = {
    userId: null, partnerId: partner!.id, accessibleOrgIds: [orgA!.id], allowedSiteIds: [siteIn!.id],
  };
  const asPartner = <T>(fn: () => Promise<T>) => withDbAccessContext({
    scope: 'partner', orgId: null, partnerId: partner!.id, userId: null,
    accessibleOrgIds: orgIds, accessiblePartnerIds: [partner!.id], currentPartnerId: partner!.id,
  } as never, fn);
  const asOrgA = <T>(fn: () => Promise<T>) => withDbAccessContext(
    { scope: 'organization', orgId: orgA!.id, accessibleOrgIds: [orgA!.id] }, fn);
  return {
    partnerId: partner!.id, orgA: orgA!.id, orgB: orgB!.id,
    foreignPartnerId: foreignPartner!.id, foreignOrg: foreign!.id,
    siteIn: siteIn!.id, siteOut: siteOut!.id, partnerActor, siteActor, asPartner, asOrgA,
  };
}
export type Tenant = Awaited<ReturnType<typeof seedTenant>>;

export async function seedInvoices(t: Tenant, rows: InvoiceSeed[]) {
  return getTestDb().insert(invoices).values(rows.map((r) => ({
    partnerId: t.partnerId, orgId: t.orgA, currencyCode: 'USD', ...r,
  }))).returning();
}
export async function seedQuotes(t: Tenant, rows: QuoteSeed[]) {
  return getTestDb().insert(quotes).values(rows.map((r) => ({
    partnerId: t.partnerId, orgId: t.orgA, currencyCode: 'USD', ...r,
  }))).returning();
}

/** Follows the cursor until a short page. The cap turns an endless loop into a failure. */
export async function allPages<T extends { id: string }>(page: (cursor?: string) => Promise<T[]>, limit: number): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < 60; i += 1) {
    const rows = await page(out.at(-1)?.id);
    out.push(...rows);
    if (rows.length < limit) return out;
  }
  throw new Error('paging did not end');
}

// ---- the arithmetic of the pages before the totals moved to the server ----
export const num = (s: string | null | undefined) => { const n = Number(s); return Number.isFinite(n) ? n : 0; };
export function sumByCurrency(entries: { amount: number; currencyCode: string }[]) {
  const totals = new Map<string, number>();
  for (const e of entries) totals.set(e.currencyCode, (totals.get(e.currencyCode) ?? 0) + e.amount);
  return [...totals].map(([code, amount]) => ({ code, amount }));
}
export const show = (rows: { code: string; amount: number }[]) => rows.map((r) => formatMoney(r.amount, r.code, 'en-US'));
export const showTotals = (rows: { currencyCode: string; amount: string }[]) =>
  rows.map((r) => formatMoney(r.amount, r.currencyCode, 'en-US'));

export function pageInvoiceSummary(rows: Awaited<ReturnType<typeof listInvoices>>) {
  const open = rows.filter((i) => i.status !== 'void' && i.status !== 'refunded' && i.status !== 'draft' && num(i.balance) > 0);
  return {
    total: rows.length, open: open.length,
    overdue: rows.filter((i) => i.status === 'overdue').length,
    drafts: rows.filter((i) => i.status === 'draft').length,
    outstanding: show(sumByCurrency(open.map((i) => ({ amount: num(i.balance), currencyCode: i.currencyCode })))),
  };
}
export function pageQuoteSummary(rows: Awaited<ReturnType<typeof listQuotes>>) {
  const awaiting = rows.filter((q) => q.status === 'sent' || q.status === 'viewed');
  return {
    total: rows.length, awaiting: awaiting.length,
    drafts: rows.filter((q) => q.status === 'draft').length,
    outForSignature: show(sumByCurrency(awaiting.map((q) => ({ amount: num(q.total), currencyCode: q.currencyCode })))),
  };
}

export const INVOICE_STATUSES = ['draft', 'sent', 'partially_paid', 'overdue', 'paid', 'void', 'refunded'] as const;
export const QUOTE_STATUSES = ['draft', 'sent', 'viewed', 'accepted', 'declined', 'expired', 'converted'] as const;
export const CURRENCIES = ['USD', 'EUR', 'JPY'] as const;
export const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, i));

/** Every status, three currencies, both organizations, every site case, plus another partner's rows. */
export function invoiceBook(t: Tenant, count: number): InvoiceSeed[] {
  return Array.from({ length: count }, (_, i) => {
    const inB = i % 4 === 3;
    const currencyCode = CURRENCIES[i % 3]!;
    const cents = 1000 + i * 37;
    const amount = currencyCode === 'JPY' ? `${cents}.00` : (cents / 100).toFixed(2);
    return {
      orgId: inB ? t.orgB : t.orgA,
      siteId: inB ? null : [t.siteIn, t.siteOut, null][i % 5 % 3]!,
      status: INVOICE_STATUSES[i % 7]!, currencyCode, total: amount,
      balance: i % 11 === 0 || i % 7 === 6 ? '0.00' : amount, createdAt: at(i),
      invoiceNumber: i % 7 === 0 ? null : `INV-${String(i).padStart(4, '0')}`,
    };
  });
}

export const quoteBook = (t: Tenant, count: number): QuoteSeed[] => invoiceBook(t, count).map((r, i) => ({
  orgId: r.orgId, siteId: r.siteId, currencyCode: r.currencyCode, total: r.total, createdAt: r.createdAt,
  status: QUOTE_STATUSES[i % 7]!, quoteNumber: r.invoiceNumber?.replace('INV', 'Q') ?? null, title: `Proposal ${i}`,
}));

export async function addContract(t: Tenant, seed: ContractSeed, lines: LineSeed[] = []) {
  const [c] = await getTestDb().insert(contracts).values({
    partnerId: t.partnerId, orgId: t.orgA, name: 'C', status: 'active', intervalMonths: 1,
    startDate: '2026-01-01', currencyCode: 'USD', ...seed,
  }).returning();
  if (lines.length > 0) {
    await getTestDb().insert(contractLines).values(lines.map((l, i) => ({
      contractId: c!.id, orgId: c!.orgId, description: `line ${i}`, unitPrice: '10.00', sortOrder: i, ...l,
    })));
  }
  return c!;
}

export async function addDevice(t: Tenant, role: string, over: Partial<typeof devices.$inferInsert> = {}) {
  const siteId = over.siteId ?? t.siteIn;
  const { id } = await createDevice({ orgId: over.orgId ?? t.orgA, siteId });
  await getTestDb().update(devices).set({ deviceRole: role, ...over } as never).where(eq(devices.id, id));
  return id;
}

export async function addGroup(t: Tenant, over: Partial<typeof deviceGroups.$inferInsert>) {
  const [g] = await getTestDb().insert(deviceGroups).values({
    orgId: t.orgA, name: `G ${Math.random().toString(36).slice(2, 8)}`, type: 'static', ...over,
  }).returning();
  return g!;
}

/** Every line type, allowance shape and unresolved case the estimate knows. */
export async function seedEveryLineType(t: Tenant) {
  const servers = [await addDevice(t, 'server'), await addDevice(t, 'server', { siteId: t.siteOut }), await addDevice(t, 'server')];
  const workstation = await addDevice(t, 'workstation');
  await addDevice(t, 'server', { status: 'decommissioned' });
  await addDevice(t, 'server', { isEphemeral: true });
  const role = await createRole({ scope: 'organization', orgId: t.orgA, partnerId: t.partnerId });
  for (let i = 0; i < 3; i += 1) {
    const user = await createUser({ partnerId: t.partnerId, orgId: t.orgA } as never);
    await assignUserToOrganization(user!.id, t.orgA, role!.id);
  }

  const staticGroup = await addGroup(t, {});
  const liveGroup = await addGroup(t, { type: 'dynamic', filterConditions: SERVERS });
  const siteGroup = await addGroup(t, { type: 'dynamic', siteId: t.siteIn, filterConditions: SERVERS });
  const pinnedOnly = await addGroup(t, { type: 'dynamic', filterConditions: null });
  // The rule has the right shape but no such field: it fails only when it is compiled or run.
  const unknownField = await addGroup(t, { type: 'dynamic', filterConditions: { operator: 'AND', conditions: [{ field: 'no.such.field', operator: 'equals', value: 'x' }] } });
  // Compiles, and fails in the database together with every rule of its statement.
  const badPattern = await addGroup(t, { type: 'dynamic', filterConditions: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'matches', value: '(' }] } });
  const broken = await addGroup(t, { type: 'dynamic', filterConditions: { broken: true } });
  await getTestDb().insert(deviceGroupMemberships).values([
    { groupId: staticGroup.id, deviceId: servers[0]!, orgId: t.orgA },
    { groupId: staticGroup.id, deviceId: workstation, orgId: t.orgA },
    { groupId: liveGroup.id, deviceId: workstation, orgId: t.orgA, isPinned: true },
    { groupId: pinnedOnly.id, deviceId: workstation, orgId: t.orgA, isPinned: true },
    { groupId: pinnedOnly.id, deviceId: servers[0]!, orgId: t.orgA, isPinned: false },
  ]);
  const group = (g: { id: string; name: string }, over: Partial<LineSeed> = {}): LineSeed =>
    ({ lineType: 'per_device_group', deviceGroupId: g.id, deviceGroupName: g.name, ...over });
  const cases: Array<[string, ContractSeed, LineSeed[]]> = [
    ['no lines', {}, []],
    ['flat', { intervalMonths: 3 }, [{ lineType: 'flat', unitPrice: '100.01' }]],
    ['manual fraction', { intervalMonths: 12 }, [{ lineType: 'manual', manualQuantity: '0.02', unitPrice: '7.25' }]],
    ['all devices', {}, [{ lineType: 'per_device', unitPrice: '12.34' }]],
    ['site devices', {}, [{ lineType: 'per_device', siteId: t.siteOut, siteName: 'Out' }]],
    ['deleted site', {}, [{ lineType: 'per_device', siteId: null, siteName: 'Gone' }, { lineType: 'flat' }]],
    ['roles', {}, [{ lineType: 'per_device_role', deviceRoles: ['server', 'printer'], unitPrice: '3.33' }]],
    ['role at site', {}, [{ lineType: 'per_device_role', deviceRoles: ['server'], siteId: t.siteIn, siteName: 'In' }]],
    ['deleted role site', {}, [{ lineType: 'per_device_role', deviceRoles: ['server'], siteId: null, siteName: 'Gone' }]],
    ['seats', {}, [{ lineType: 'per_seat', unitPrice: '9.99' }]],
    ['allowance billed', {}, [{ lineType: 'per_device', includedQuantity: '1', overageMode: 'bill', overageUnitPrice: '1.11' }]],
    ['allowance flagged', {}, [{ lineType: 'per_device', includedQuantity: '1', overageMode: 'flag' }]],
    ['allowance not reached', {}, [{ lineType: 'per_seat', includedQuantity: '50', overageMode: 'bill', overageUnitPrice: '5.00' }]],
    ['static group', {}, [group(staticGroup)]],
    ['live group', {}, [group(liveGroup, { unitPrice: '1.01' })]],
    ['site group', {}, [group(siteGroup)]],
    ['pinned only', {}, [group(pinnedOnly)]],
    ['broken group', {}, [group(broken), { lineType: 'flat' }]],
    ['unknown field', {}, [group(unknownField)]],
    ['bad pattern', {}, [group(badPattern)]],
    ['deleted group', { status: 'cancelled' }, [{ lineType: 'per_device_group', deviceGroupId: null, deviceGroupName: 'Gone' }]],
    ['yen', { currencyCode: 'JPY', intervalMonths: 7 }, [{ lineType: 'manual', manualQuantity: '1.50', unitPrice: '333.00' }]],
    ['yen overage', { currencyCode: 'JPY' }, [{ lineType: 'per_device', unitPrice: '333.00', includedQuantity: '1', overageMode: 'bill', overageUnitPrice: '111.00' }]],
    ['retired block hours', {}, [{
      lineType: 'hour_block', unitPrice: '500.00', includedQuantity: '10', overageMode: 'bill', overageUnitPrice: '90.00',
      rolloverPolicy: 'none', hourBlockFirstPeriodStart: '2026-01-01', hourBlockRetiredAt: new Date('2026-02-01T00:00:00Z'),
    }, { lineType: 'flat' }]],
    ['block hours', { orgId: t.orgB, currencyCode: 'EUR' }, [{
      lineType: 'hour_block', unitPrice: '500.00', includedQuantity: '10', overageMode: 'bill', overageUnitPrice: '90.00',
      rolloverPolicy: 'none', hourBlockFirstPeriodStart: '2026-01-01',
    }]],
  ];
  let second = 0;
  for (const [name, seed, lines] of cases) {
    await addContract(t, { name, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second++)), ...seed }, lines);
  }
  return new Set(cases.flatMap(([, , lines]) => lines.map((l) => l.lineType)));
}

/** The page's roll-up before it moved to the server (ContractsList `mrr`, monthlyValue, sumByCurrency). */
export function pageContractSummary(rows: Awaited<ReturnType<typeof listContracts>>) {
  const active = rows.filter((c) => c.status === 'active');
  const estimated = active.filter((c) => c.estimatedPeriodValue != null && !c.estimateError);
  const sums = new Map<string, number>();
  for (const c of estimated) sums.set(c.currencyCode, (sums.get(c.currencyCode) ?? 0) + Number(c.estimatedPeriodValue) / c.intervalMonths);
  return {
    totalCount: rows.length, activeCount: active.length, excludedCount: active.length - estimated.length,
    monthly: [...sums].map(([code, amount]) => formatMoney(amount, code, 'en-US')),
    currency: estimated[0]?.currencyCode || active[0]?.currencyCode || rows[0]?.currencyCode || null,
  };
}
