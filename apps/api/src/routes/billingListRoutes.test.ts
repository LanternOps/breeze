import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  granted: new Set<string>(),
  listInvoices: vi.fn(), countInvoices: vi.fn(),
  listQuotes: vi.fn(), countQuotes: vi.fn(),
  listContracts: vi.fn(), countContracts: vi.fn(),
}));

vi.mock('../services/invoiceService', async (original) => ({ ...await original<object>(), listInvoices: h.listInvoices }));
vi.mock('../services/quoteService', async (original) => ({ ...await original<object>(), listQuotes: h.listQuotes }));
vi.mock('../services/contractService', async (original) => ({ ...await original<object>(), listContracts: h.listContracts }));
vi.mock('../services/invoiceListQuery', async (original) => ({ ...await original<object>(), countInvoices: h.countInvoices }));
vi.mock('../services/quoteListQuery', async (original) => ({ ...await original<object>(), countQuotes: h.countQuotes }));
vi.mock('../services/contractListQuery', async (original) => ({ ...await original<object>(), countContracts: h.countContracts }));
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
  { name: 'invoices', routes: invoiceCrudRoutes, list: h.listInvoices, count: h.countInvoices, sort: 'balance', otherSort: 'estimate' },
  { name: 'quotes', routes: quoteCrudRoutes, list: h.listQuotes, count: h.countQuotes, sort: 'created', otherSort: 'balance' },
  { name: 'contracts', routes: contractCrudRoutes, list: h.listContracts, count: h.countContracts, sort: 'estimate', otherSort: 'balance' },
])('GET /$name', ({ name, routes, list, count, sort, otherSort }) => {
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
});
