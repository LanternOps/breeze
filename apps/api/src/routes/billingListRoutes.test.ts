import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  granted: new Set<string>(),
  listInvoices: vi.fn(), countInvoices: vi.fn(), getInvoiceTotals: vi.fn(),
  listQuotes: vi.fn(), countQuotes: vi.fn(), getQuoteTotals: vi.fn(),
  listContracts: vi.fn(), countContracts: vi.fn(), getContractTotals: vi.fn(),
}));

vi.mock('../services/invoiceService', async (original) => ({ ...await original<object>(), listInvoices: h.listInvoices }));
vi.mock('../services/quoteService', async (original) => ({ ...await original<object>(), listQuotes: h.listQuotes }));
vi.mock('../services/contractService', async (original) => ({ ...await original<object>(), listContracts: h.listContracts }));
vi.mock('../services/invoiceListQuery', async (original) => ({ ...await original<object>(), countInvoices: h.countInvoices, getInvoiceTotals: h.getInvoiceTotals }));
vi.mock('../services/quoteListQuery', async (original) => ({ ...await original<object>(), countQuotes: h.countQuotes, getQuoteTotals: h.getQuoteTotals }));
vi.mock('../services/contractListQuery', async (original) => ({ ...await original<object>(), countContracts: h.countContracts, getContractTotals: h.getContractTotals }));
vi.mock('../middleware/auth', async (original) => ({
  ...await original<object>(),
  requireScope: () => async (c: any, next: any) => {
    c.set('auth', { user: { id: 'u1' }, partnerId: 'p1', orgId: null, scope: 'partner', accessibleOrgIds: ['o1'], allowedSiteIds: ['s1'] });
    await next();
  },
  requirePermission: (resource: string, action: string) => async (c: any, next: any) =>
    h.granted.has(`${resource}:${action}`) ? next() : c.json({ error: 'denied' }, 403),
}));

import { invoiceCrudRoutes } from './invoices/invoices';
import { quoteCrudRoutes } from './quotes/quotes';
import { contractCrudRoutes } from './contracts/contracts';

const ACTOR = expect.objectContaining({ partnerId: 'p1', accessibleOrgIds: ['o1'], allowedSiteIds: ['s1'] });

describe.each([
  { name: 'invoices', routes: invoiceCrudRoutes, list: h.listInvoices, count: h.countInvoices, totals: h.getInvoiceTotals, sort: 'balance', otherSort: 'estimate' },
  { name: 'quotes', routes: quoteCrudRoutes, list: h.listQuotes, count: h.countQuotes, totals: h.getQuoteTotals, sort: 'created', otherSort: 'balance' },
  { name: 'contracts', routes: contractCrudRoutes, list: h.listContracts, count: h.countContracts, totals: h.getContractTotals, sort: 'estimate', otherSort: 'balance' },
])('GET /$name', ({ name, routes, list, count, totals, sort, otherSort }) => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.granted = new Set([`${name}:read`]);
    list.mockResolvedValue([{ id: 'r1' }]);
    count.mockResolvedValue(73);
  });

  it('keeps its answer without the new parameters, and counts nothing', async () => {
    const res = await routes.request('/');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [{ id: 'r1' }] });
    expect(list).toHaveBeenCalledWith({ limit: 50 }, ACTOR);
    expect(count).not.toHaveBeenCalled();
  });

  it('hands search and sort to the list, and the same filters to the count', async () => {
    const res = await routes.request(`/?search=%20acme%20&sort=${sort}&dir=asc&includeTotal=true&limit=10`);
    expect(await res.json()).toEqual({ data: [{ id: 'r1' }], total: 73 });
    const query = { search: 'acme', sort, dir: 'asc', limit: 10 };
    expect(list).toHaveBeenCalledWith(query, ACTOR);
    expect(count).toHaveBeenCalledWith(query, ACTOR);
  });

  it('reads includeTotal=false as false, and refuses an unknown sort', async () => {
    expect(await (await routes.request('/?includeTotal=false')).json()).toEqual({ data: [{ id: 'r1' }] });
    expect((await routes.request(`/?sort=${otherSort}`)).status).toBe(400);
  });

  it('GET /totals takes the organization in view and nothing else, for the same reader', async () => {
    totals.mockResolvedValue({ totalCount: 73 });
    const orgId = '22222222-2222-4222-8222-222222222222';
    const res = await routes.request(`/totals?orgId=${orgId}&status=draft&search=x`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { totalCount: 73 } });
    expect(totals).toHaveBeenCalledWith({ orgId }, ACTOR);
  });

  it('GET /totals needs the read permission of the list', async () => {
    h.granted = new Set();
    expect((await routes.request('/totals')).status).toBe(403);
    expect((await routes.request('/')).status).toBe(403);
    expect(totals).not.toHaveBeenCalled();
  });

  it('GET /totals passes a failure on, never a zero', async () => {
    totals.mockRejectedValue(new Error('db down'));
    expect((await routes.request('/totals')).status).toBe(500);
  });
});

describe('the list values that stand for more than one stored status', () => {
  beforeEach(() => { vi.clearAllMocks(); h.granted = new Set(['invoices:read', 'quotes:read']); h.listInvoices.mockResolvedValue([]); h.listQuotes.mockResolvedValue([]); });
  it.each([
    ['open', invoiceCrudRoutes, h.listInvoices], ['issued_not_emailed', invoiceCrudRoutes, h.listInvoices],
    ['issued_emailed', invoiceCrudRoutes, h.listInvoices], ['awaiting', quoteCrudRoutes, h.listQuotes],
  ])('status=%s reaches the list', async (status, routes, list) => {
    expect((await routes.request(`/?status=${status}`)).status).toBe(200);
    expect(list).toHaveBeenCalledWith({ status, limit: 50 }, ACTOR);
  });
  it.each([['awaiting', invoiceCrudRoutes, h.listInvoices], ['open', quoteCrudRoutes, h.listQuotes]])('an unknown value %s answers 400', async (status, routes, list) => {
    expect((await routes.request(`/?status=${status}`)).status).toBe(400);
    expect(list).not.toHaveBeenCalled();
  });
});
