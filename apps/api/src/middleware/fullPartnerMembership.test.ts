import { describe, expect, it, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const { hasFullPartnerMembershipMock } = vi.hoisted(() => ({ hasFullPartnerMembershipMock: vi.fn() }));

vi.mock('../db', () => ({ db: {} }));
vi.mock('../services/userDirectory', () => ({
  FULL_PARTNER_ACCESS_REQUIRED: 'Full partner organization access required',
  hasFullPartnerMembership: hasFullPartnerMembershipMock,
}));

import {
  FullPartnerCallerChangedError,
  lockFullPartnerCaller,
  requireFullPartnerMembership,
} from './fullPartnerMembership';

function appWith(auth: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', auth as never);
    await next();
  });
  app.get('/t', requireFullPartnerMembership(), (c) => c.json({ ok: true }));
  return app;
}

const partnerAuth = { scope: 'partner', partnerId: 'p1', user: { id: 'u1' }, accessibleOrgIds: null };

beforeEach(() => hasFullPartnerMembershipMock.mockReset());

describe('requireFullPartnerMembership (#12683 D1)', () => {
  it('admits a full-access partner member', async () => {
    hasFullPartnerMembershipMock.mockResolvedValue(true);
    const res = await appWith(partnerAuth).request('/t');
    expect(res.status).toBe(200);
  });

  it('refuses a selected or none member, even with no org allowlist on the token', async () => {
    hasFullPartnerMembershipMock.mockResolvedValue(false);
    const res = await appWith(partnerAuth).request('/t');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Full partner organization access required' });
  });

  it.each([
    ['no auth', undefined],
    ['an organization token', { scope: 'organization', partnerId: null, orgId: 'o1', user: { id: 'u1' } }],
    ['a partner token without a partner', { scope: 'partner', partnerId: null, user: { id: 'u1' } }],
  ])('refuses %s without reading the membership', async (_name, auth) => {
    const res = await appWith(auth).request('/t');
    expect(res.status).toBe(403);
    expect(hasFullPartnerMembershipMock).not.toHaveBeenCalled();
  });
});

describe('lockFullPartnerCaller', () => {
  const caller = { userId: 'u1', partnerId: 'p1', roleId: 'r1' };
  function txReturning(rows: unknown[]) {
    const forLock = vi.fn().mockResolvedValue(rows);
    const tx = { select: vi.fn(() => ({ from: () => ({ where: () => ({ limit: () => ({ for: forLock }) }) }) })) };
    return { tx, forLock };
  }

  it('passes when the membership is still full access on the same role, under FOR SHARE', async () => {
    const { tx, forLock } = txReturning([{ orgAccess: 'all', roleId: 'r1' }]);
    await expect(lockFullPartnerCaller(tx as never, caller)).resolves.toBeUndefined();
    expect(forLock).toHaveBeenCalledWith('share');
  });

  it.each([
    ['removed', []],
    ['downgraded to selected', [{ orgAccess: 'selected', roleId: 'r1' }]],
    ['downgraded to none', [{ orgAccess: 'none', roleId: 'r1' }]],
    ['moved to another role', [{ orgAccess: 'all', roleId: 'r2' }]],
  ])('throws when the membership was %s', async (_name, rows) => {
    const { tx } = txReturning(rows);
    await expect(lockFullPartnerCaller(tx as never, caller)).rejects.toBeInstanceOf(FullPartnerCallerChangedError);
  });
});
