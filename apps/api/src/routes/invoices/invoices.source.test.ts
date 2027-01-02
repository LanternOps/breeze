import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// GET /invoices/:id names the contract and the quote behind the invoice, each only
// for a caller who may open that record.
const h = vi.hoisted(() => ({
  permissions: [] as { resource: string; action: string }[],
  allowedSiteIds: undefined as string[] | undefined,
  queued: [] as unknown[][],
  wheres: [] as unknown[],
  invoice: null as object | null,
}));

vi.mock('../../db', () => {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'selectDistinct', 'from', 'limit', 'orderBy']) chain[m] = vi.fn(() => chain);
  chain.where = vi.fn((w: unknown) => { h.wheres.push(w); return chain; });
  chain.then = (resolve: (v: unknown) => unknown) => resolve(h.queued.shift() ?? []);
  return { db: chain };
});
vi.mock('../../middleware/auth', () => ({
  requireScope: () => async (c: any, next: any) => {
    c.set('auth', { user: { id: 'u1' }, partnerId: 'p1', orgId: null, scope: 'partner', accessibleOrgIds: ['o1'], allowedSiteIds: h.allowedSiteIds });
    c.set('permissions', { permissions: h.permissions });
    await next();
  },
  requirePermission: () => async (_c: any, next: any) => next(),
}));
vi.mock('../../services/invoiceService', () => ({
  getInvoice: vi.fn(async () => ({ invoice: h.invoice ?? { id: INV, orgId: 'o1' }, lines: [] })),
}));
vi.mock('../../services/quoteBranding', () => ({ resolveInvoiceBranding: vi.fn(async () => null) }));
vi.mock('../../services/customerDocument', () => ({ assembleCustomerInvoiceDocument: vi.fn() }));
vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));

import { invoiceCrudRoutes } from './invoices';

const INV = '11111111-1111-4111-8111-111111111111';
const CONTRACTS = { resource: 'contracts', action: 'read' };
const QUOTES = { resource: 'quotes', action: 'read' };
const NOT_REISSUED = { billsPeriod: false, replaces: null, replacedBy: null };
const sqlOf = (w: unknown) => new PgDialect().sqlToQuery(w as SQL);
async function source() {
  const res = await invoiceCrudRoutes.request(`/${INV}`);
  expect(res.status).toBe(200);
  return (await res.json()).data.source;
}

beforeEach(() => {
  h.permissions = [CONTRACTS, QUOTES];
  h.allowedSiteIds = undefined;
  h.queued = [];
  h.wheres = [];
  h.invoice = null;
});

describe('GET /invoices/:id source', () => {
  it('names the contracts and the quote, inside the organization of the invoice', async () => {
    h.queued = [[{ id: 'c1', name: 'Managed IT' }], [{ id: 'q1', quoteNumber: 'Q-0007' }]];
    expect(await source()).toEqual({ contracts: [{ id: 'c1', name: 'Managed IT' }], quote: { id: 'q1', quoteNumber: 'Q-0007' }, fromQuote: true, ...NOT_REISSUED });
    const ofContracts = sqlOf(h.wheres.find((w) => sqlOf(w).sql.includes('"contracts"."org_id"')));
    expect(ofContracts.params).toContain('o1');
    const ofQuote = sqlOf(h.wheres.find((w) => sqlOf(w).sql.includes('"quotes"."converted_invoice_id"')));
    expect(ofQuote.sql).toContain('"quotes"."org_id"');
    expect(ofQuote.params).toEqual([INV, 'o1']);
  });

  it('is empty for an invoice that came from neither', async () => {
    expect(await source()).toEqual({ contracts: [], quote: null, fromQuote: false, ...NOT_REISSUED });
  });

  it('leaves out a kind of record the caller may not read, and does not look for it', async () => {
    h.permissions = [QUOTES];
    h.queued = [[{ id: 'q1', quoteNumber: 'Q-0007' }]];
    expect(await source()).toEqual({ contracts: [], quote: { id: 'q1', quoteNumber: 'Q-0007' }, fromQuote: true, ...NOT_REISSUED });
    h.permissions = [CONTRACTS];
    h.queued = [[{ id: 'c1', name: 'Managed IT' }]];
    expect(await source()).toEqual({ contracts: [{ id: 'c1', name: 'Managed IT' }], quote: null, fromQuote: false, ...NOT_REISSUED });
    h.permissions = [];
    h.wheres = [];
    expect(await source()).toEqual({ contracts: [], quote: null, fromQuote: false, ...NOT_REISSUED });
    // Only whether there is a quote or a billed period (of the contract or of its block of hours) at all: the questions before voiding and deleting need that to say what voiding releases.
    expect(h.wheres).toHaveLength(3);
    h.queued = [[{ id: 'period' }], [{ id: 'q1' }]];
    expect(await source()).toEqual({ contracts: [], quote: null, fromQuote: true, ...NOT_REISSUED, billsPeriod: true });
  });

  it('links the two invoices of a reissue, and finds the quote through the void one', async () => {
    h.permissions = [QUOTES];
    h.invoice = { id: INV, orgId: 'o1', replacesInvoiceId: 'old', replacedByInvoiceId: 'new' };
    h.queued = [[{ id: 'old', replacesInvoiceId: null }], [{ id: 'new', invoiceNumber: null }, { id: 'old', invoiceNumber: 'INV-1' }], [{ id: 'q1', quoteNumber: 'Q-0007' }]];
    expect(await source()).toEqual({
      contracts: [], quote: { id: 'q1', quoteNumber: 'Q-0007' }, fromQuote: true, billsPeriod: false,
      replaces: { id: 'old', invoiceNumber: 'INV-1' }, replacedBy: { id: 'new', invoiceNumber: null },
    });
    const ofQuote = sqlOf(h.wheres.find((w) => sqlOf(w).sql.includes('"quotes"."converted_invoice_id"')));
    expect(ofQuote.params).toEqual([INV, 'old', 'o1']);
    h.wheres = [];
    h.allowedSiteIds = ['s1'];
    await source();
    expect(h.wheres.some((w) => sqlOf(w).sql.includes('"invoices"."site_id" in') && sqlOf(w).params.includes('s1'))).toBe(true);
  });

  it('keeps a site-restricted caller to the records of their sites', async () => {
    h.allowedSiteIds = ['s1'];
    await source();
    expect(h.wheres.some((w) => /contract_lines/.test(sqlOf(w).sql) && sqlOf(w).params.includes('s1'))).toBe(true);
    expect(h.wheres.some((w) => sqlOf(w).sql.includes('"quotes"."site_id" in') && sqlOf(w).params.includes('s1'))).toBe(true);
    h.allowedSiteIds = [];
    h.queued = [[{ id: 'c1', name: 'x' }], [{ id: 'q1', quoteNumber: 'x' }]];
    expect((await source()).quote).toBeNull();
  });
});
