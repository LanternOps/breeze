import { beforeEach, describe, expect, it, vi } from 'vitest';

// What an answer may name follows the rights of the caller. The suite of the
// other invoice routes injects no permissions, so it cannot see this.
const h = vi.hoisted(() => ({ permissions: undefined as unknown }));
vi.mock('../../middleware/auth', () => ({
  authMiddleware: async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
    c.set('auth', { user: { id: 'u1' }, partnerId: 'p1', orgId: null, scope: 'partner', accessibleOrgIds: null });
    c.set('permissions', h.permissions);
    await next();
  },
  requireScope: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requirePermission: () => async (_c: unknown, next: () => Promise<void>) => next(),
}));
const assembleDraftFromOrg = vi.hoisted(() => vi.fn());
const assembleDraftFromTicket = vi.hoisted(() => vi.fn());
vi.mock('../../services/invoiceService', async (original) => ({
  ...(await original<typeof import('../../services/invoiceService')>()),
  assembleDraftFromOrg, assembleDraftFromTicket,
}));

import { PERMISSIONS } from '../../services/permissions';
import { invoiceAssemblyRoutes } from './assembly';

const ID = '22222222-2222-4222-8222-222222222222';
const READS = [PERMISSIONS.INVOICES_READ, PERMISSIONS.TIME_ENTRIES_READ, PERMISSIONS.TICKETS_READ];
const may = (permissions: ReadonlyArray<{ resource: string; action: string }>) => {
  h.permissions = { permissions, partnerId: 'p1', orgId: null, roleId: 'r1', scope: 'partner' };
};
const json = { method: 'POST', headers: { 'content-type': 'application/json' } };

describe.each([
  ['an organization', () => invoiceAssemblyRoutes.request(`/orgs/${ID}/invoices/assemble`, { ...json, body: JSON.stringify({ from: '2026-06-01', to: '2026-06-14' }) }), assembleDraftFromOrg],
  ['a ticket', () => invoiceAssemblyRoutes.request(`/tickets/${ID}/invoice`, { ...json, body: '{}' }), assembleDraftFromTicket],
])('the caller of an assembly of %s', (_of, press, service) => {
  beforeEach(() => {
    vi.clearAllMocks();
    service.mockResolvedValue({ id: ID });
  });
  const actor = () => service.mock.calls[0]![1];

  it('carries the three reads of a person who has them', async () => {
    may([PERMISSIONS.INVOICES_WRITE, ...READS]);
    expect((await press()).status).toBe(200);
    expect(actor()).toMatchObject({ userId: 'u1', readsInvoices: true, readsTime: true, readsTickets: true });
  });

  it('carries none for a person who may only write invoices', async () => {
    may([PERMISSIONS.INVOICES_WRITE]);
    expect((await press()).status).toBe(200);
    expect(actor()).toMatchObject({ userId: 'u1', readsInvoices: false, readsTime: false, readsTickets: false });
  });

  it.each([
    ['readsInvoices', PERMISSIONS.INVOICES_READ],
    ['readsTime', PERMISSIONS.TIME_ENTRIES_READ],
    ['readsTickets', PERMISSIONS.TICKETS_READ],
  ])('carries %s by itself', async (name, permission) => {
    may([PERMISSIONS.INVOICES_WRITE, permission]);
    await press();
    expect(actor()).toMatchObject({ readsInvoices: false, readsTime: false, readsTickets: false, [name]: true });
  });
});
