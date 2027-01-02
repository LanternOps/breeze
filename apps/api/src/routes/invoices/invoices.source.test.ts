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
  getInvoice: vi.fn(async () => ({ invoice: { id: INV, orgId: 'o1' }, lines: [] })),
}));
vi.mock('../../services/quoteBranding', () => ({ resolveInvoiceBranding: vi.fn(async () => null) }));
vi.mock('../../services/customerDocument', () => ({ assembleCustomerInvoiceDocument: vi.fn() }));
vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));

import { invoiceCrudRoutes } from './invoices';

const INV = '11111111-1111-4111-8111-111111111111';
const CONTRACTS = { resource: 'contracts', action: 'read' };
const QUOTES = { resource: 'quotes', action: 'read' };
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
});

describe('GET /invoices/:id source', () => {
  it('names the contracts and the quote, inside the organization of the invoice', async () => {
    h.queued = [[{ id: 'c1', name: 'Managed IT' }], [{ id: 'q1', quoteNumber: 'Q-0007' }]];
    expect(await source()).toEqual({ contracts: [{ id: 'c1', name: 'Managed IT' }], quote: { id: 'q1', quoteNumber: 'Q-0007' } });
    const ofContracts = sqlOf(h.wheres.find((w) => sqlOf(w).sql.includes('"contracts"."org_id"')));
    expect(ofContracts.params).toContain('o1');
    const ofQuote = sqlOf(h.wheres.find((w) => sqlOf(w).sql.includes('"quotes"."converted_invoice_id"')));
    expect(ofQuote.sql).toContain('"quotes"."org_id"');
    expect(ofQuote.params).toEqual([INV, 'o1']);
  });

  it('is empty for an invoice that came from neither', async () => {
    expect(await source()).toEqual({ contracts: [], quote: null });
  });

  it('leaves out a kind of record the caller may not read, and does not look for it', async () => {
    h.permissions = [QUOTES];
    h.queued = [[{ id: 'q1', quoteNumber: 'Q-0007' }]];
    expect(await source()).toEqual({ contracts: [], quote: { id: 'q1', quoteNumber: 'Q-0007' } });
    h.permissions = [CONTRACTS];
    h.queued = [[{ id: 'c1', name: 'Managed IT' }]];
    expect(await source()).toEqual({ contracts: [{ id: 'c1', name: 'Managed IT' }], quote: null });
    h.permissions = [];
    h.wheres = [];
    expect(await source()).toEqual({ contracts: [], quote: null });
    expect(h.wheres).toHaveLength(0);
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
