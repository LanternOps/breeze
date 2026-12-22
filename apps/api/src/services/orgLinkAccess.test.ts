import { beforeEach, describe, expect, it, vi } from 'vitest';

const { orgRowsMock, whereMock } = vi.hoisted(() => ({
  orgRowsMock: vi.fn(async () => [] as Array<{ id: string }>),
  whereMock: vi.fn(),
}));

vi.mock('../db', () => ({
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn((cond: unknown) => {
          whereMock(cond);
          return orgRowsMock();
        }),
      })),
    })),
  },
}));

import { orgIdsOutsideCallerAccess } from './orgLinkAccess';

describe('orgIdsOutsideCallerAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    orgRowsMock.mockResolvedValue([]);
  });

  it('system scope is never cut off and reads nothing', async () => {
    const out = await orgIdsOutsideCallerAccess(
      { scope: 'system', partnerId: null, accessibleOrgIds: null, partnerOrgAccess: null },
      ['o1'],
    );
    expect(out.size).toBe(0);
    expect(whereMock).not.toHaveBeenCalled();
  });

  it('orgs in the caller list are never cut off and need no read', async () => {
    const out = await orgIdsOutsideCallerAccess(
      { scope: 'partner', partnerId: 'p1', accessibleOrgIds: ['o1', 'o2'], partnerOrgAccess: 'selected' },
      ['o1', 'o2', 'o1'],
    );
    expect(out.size).toBe(0);
    expect(whereMock).not.toHaveBeenCalled();
  });

  it('a selected-organization member is cut off from every org outside its selection, active or not', async () => {
    const out = await orgIdsOutsideCallerAccess(
      { scope: 'partner', partnerId: 'p1', accessibleOrgIds: ['o1'], partnerOrgAccess: 'selected' },
      ['o1', 'o2', 'o3'],
    );
    expect([...out].sort()).toEqual(['o2', 'o3']);
    expect(whereMock).not.toHaveBeenCalled();
  });

  it('an org-scope caller is cut off from every other org', async () => {
    const out = await orgIdsOutsideCallerAccess(
      { scope: 'organization', partnerId: 'p1', accessibleOrgIds: ['o1'], partnerOrgAccess: null },
      ['o2'],
    );
    expect([...out]).toEqual(['o2']);
  });

  it('an all-organization caller is cut off only from orgs that are active yet missing from its list', async () => {
    // o2: active but left out (an organization that blocked the client).
    // o3: suspended or soft-deleted, so the read does not return it.
    orgRowsMock.mockResolvedValueOnce([{ id: 'o2' }]);
    const out = await orgIdsOutsideCallerAccess(
      { scope: 'partner', partnerId: 'p1', accessibleOrgIds: ['o1'], partnerOrgAccess: 'all' },
      ['o1', 'o2', 'o3'],
    );
    expect([...out]).toEqual(['o2']);
    expect(whereMock).toHaveBeenCalledTimes(1);
  });
});
