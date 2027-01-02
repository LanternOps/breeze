import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

const mocks = vi.hoisted(() => ({
  caller: { value: null as null | Record<string, unknown> },
  listAll: vi.fn(),
  page: vi.fn(),
}));

vi.mock('../../middleware/auth', () => ({
  requireMfa: () => async (_c: any, next: any) => next(),
  authMiddleware: async (c: any, next: any) => {
    if (!mocks.caller.value) throw new HTTPException(401, { message: 'Unauthorized' });
    c.set('auth', mocks.caller.value);
    return next();
  },
}));
vi.mock('../../services/auditService', () => ({ createAuditLogAsync: vi.fn() }));
vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../../services/emailDomains/sendingDomainService', () => ({
  SendingDomainServiceError: class extends Error {},
  listAllSendingDomainsWithMetrics: mocks.listAll,
  pageAllSendingDomainsWithMetrics: mocks.page,
  suspendSendingDomain: vi.fn(),
  unsuspendSendingDomain: vi.fn(),
  forceReleaseSendingDomain: vi.fn(),
}));

import { platformAdminMiddleware } from '../../middleware/platformAdmin';
import { adminSendingDomainsRoutes } from './sendingDomains';

const ROW = { id: '33333333-3333-4333-8333-333333333333', domain: 'mail.acme.test', partnerName: 'Acme MSP' };
const platformAdmin = { scope: 'system', partnerId: null, user: { id: 'u1', email: 'a@example.test', isPlatformAdmin: true } };
const get = (query = '') => {
  const app = new Hono();
  // As the hub of the admin routes does it.
  app.use('/admin/*', platformAdminMiddleware);
  app.route('/admin/sending-domains', adminSendingDomainsRoutes);
  return app.request(`/admin/sending-domains${query}`);
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.caller.value = platformAdmin;
  mocks.listAll.mockResolvedValue([ROW]);
  mocks.page.mockResolvedValue({ data: [ROW], total: 73 });
});

describe('who may read the sending domains', () => {
  const CALLERS: Array<[string, null | Record<string, unknown>, number]> = [
    ['nobody signed in', null, 401],
    ['a user of an organization', { scope: 'organization', orgId: 'o1', user: { id: 'u2', isPlatformAdmin: false } }, 403],
    ['an administrator of a partner', { scope: 'partner', partnerId: 'p1', user: { id: 'u3', isPlatformAdmin: false } }, 403],
    ['a system session that is no platform admin', { scope: 'system', user: { id: 'u4' } }, 403],
    ['a platform admin', platformAdmin, 200],
  ];
  it.each(CALLERS.flatMap(([who, caller, status]) => ['', '?offset=0&limit=50&search=acme&sort=partner'].map((query) => [who, query, caller, status] as const)))(
    '%s, asking "%s"',
    async (_who, query, caller, status) => {
      mocks.caller.value = caller;
      expect((await get(query)).status).toBe(status);
      expect(mocks.listAll.mock.calls.length + mocks.page.mock.calls.length).toBe(status === 200 ? 1 : 0);
    },
  );
});

describe('the list of the sending domains', () => {
  it.each([['', 50], ['?limit=20', 20], ['?limit=900', 200]])('without a new parameter (%s) answers as before', async (query, limit) => {
    const res = await get(query);
    expect(await res.json()).toEqual({ data: [ROW] });
    expect(mocks.listAll).toHaveBeenCalledWith({ limit });
    expect(mocks.page).not.toHaveBeenCalled();
  });

  it('with an offset gives that page and how many there are', async () => {
    const res = await get('?limit=25&offset=50');
    expect(await res.json()).toEqual({ data: [ROW], total: 73, limit: 25, offset: 50 });
    expect(mocks.page).toHaveBeenCalledWith({ limit: 25, offset: 50 });
  });

  it('hands the search and the order to the read, and starts at the first domain', async () => {
    await get('?search=%20acme%20&sort=domain&order=desc');
    expect(mocks.page).toHaveBeenCalledWith({ limit: 50, offset: 0, search: 'acme', sort: 'domain', order: 'desc' });
  });

  it('an empty search is none', async () => {
    await get('?offset=0&search=%20');
    expect(mocks.page.mock.calls[0]![0].search ?? '').toBe('');
  });

  it.each(['?sort=bounceRate', '?sort=domain&order=up', '?offset=-1', '?offset=x'])('refuses %s', async (query) => {
    expect((await get(query)).status).toBe(400);
    expect(mocks.page).not.toHaveBeenCalled();
  });
});
