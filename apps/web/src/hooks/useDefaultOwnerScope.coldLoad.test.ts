import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { useAuthStore } from '../stores/auth';
import { useOrgStore } from '../stores/orgStore';
import { useDefaultOwnerScope } from './useDefaultOwnerScope';

// Neither the auth store nor authScope is mocked: a directly opened page has no
// token at first paint, and nothing else may redraw the page when it arrives.
const token = (claims: Record<string, unknown>) => `h.${btoa(JSON.stringify(claims))}.s`;

beforeEach(() => {
  useAuthStore.setState({ tokens: null });
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [], error: null });
});
afterEach(() => useAuthStore.setState({ tokens: null }));

it('offers the partner scope when the token arrives after the first paint', () => {
  const { result } = renderHook(() => useDefaultOwnerScope());
  expect(result.current).toEqual({ isPartnerScope: false, defaultOwnerScope: 'organization' });
  act(() => useAuthStore.setState({
    tokens: { accessToken: token({ scope: 'partner', partnerId: 'p-1' }), expiresInSeconds: 900 },
  }));
  expect(result.current).toEqual({ isPartnerScope: true, defaultOwnerScope: 'partner' });
});
