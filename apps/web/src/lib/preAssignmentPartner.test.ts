import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

const { jwt, org } = vi.hoisted(() => ({
  jwt: { current: { status: 'unresolved' } as { status: string; claims?: { scope: string | null } } },
  org: {
    current: {
      organizations: [] as Array<{ id: string; partnerId: string }>,
      currentOrgId: null as string | null,
      currentPartnerId: null as string | null,
      organizationsLoaded: false,
    },
  },
}));

vi.mock('./authScope', () => ({ useJwtClaims: () => jwt.current }));
vi.mock('../stores/orgStore', () => ({
  useOrgStore: (select: (s: typeof org.current) => unknown) => select(org.current),
}));

import { usePreAssignmentPartner } from './preAssignmentPartner';
import { preAssignmentPath } from './preAssignmentPath';

const PARTNER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PARTNER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

beforeEach(() => {
  jwt.current = { status: 'unresolved' };
  org.current = { organizations: [], currentOrgId: null, currentPartnerId: null, organizationsLoaded: false };
});

describe('usePreAssignmentPartner', () => {
  it('waits for the token', () => {
    expect(renderHook(() => usePreAssignmentPartner()).result.current).toEqual({ status: 'pending' });
  });

  it('partner scope names no partner: the token does', () => {
    jwt.current = { status: 'resolved', claims: { scope: 'partner' } };
    org.current.currentPartnerId = PARTNER_B;
    expect(renderHook(() => usePreAssignmentPartner()).result.current).toEqual({ status: 'ready', partnerId: null });
  });

  it('system scope takes the selected organization\'s partner first, then the current partner', () => {
    jwt.current = { status: 'resolved', claims: { scope: 'system' } };
    org.current = {
      organizations: [{ id: 'o1', partnerId: PARTNER_A }],
      currentOrgId: 'o1',
      currentPartnerId: PARTNER_B,
      organizationsLoaded: true,
    };
    expect(renderHook(() => usePreAssignmentPartner()).result.current).toEqual({ status: 'ready', partnerId: PARTNER_A });
    org.current = { ...org.current, currentOrgId: null };
    expect(renderHook(() => usePreAssignmentPartner()).result.current).toEqual({ status: 'ready', partnerId: PARTNER_B });
  });

  it('system scope with no partner in context asks for an organization once the list has loaded', () => {
    jwt.current = { status: 'resolved', claims: { scope: 'system' } };
    expect(renderHook(() => usePreAssignmentPartner()).result.current).toEqual({ status: 'pending' });
    org.current.organizationsLoaded = true;
    expect(renderHook(() => usePreAssignmentPartner()).result.current).toEqual({ status: 'needsOrg' });
  });
});

describe('preAssignmentPath', () => {
  it('appends the partner only when one is named', () => {
    expect(preAssignmentPath('/pre-assignment/devices', null)).toBe('/pre-assignment/devices');
    expect(preAssignmentPath('/pre-assignment/devices', PARTNER_A)).toBe(`/pre-assignment/devices?partnerId=${PARTNER_A}`);
    expect(preAssignmentPath('/pre-assignment/devices?x=1', PARTNER_A)).toBe(`/pre-assignment/devices?x=1&partnerId=${PARTNER_A}`);
  });
});
