import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useAuthStore } from '../stores/auth';
import { useFullPartnerAccess } from './fullPartnerAccess';

const seed = (scope: string | null, canManagePartnerWide?: boolean) =>
  useAuthStore.setState({
    tokens: scope && { accessToken: `h.${btoa(JSON.stringify({ scope, partnerId: 'p1' }))}.s`, expiresAt: Date.now() + 60_000 },
    user: { id: 'u1', email: 'u@example.com', canManagePartnerWide },
  } as never);
const read = () => renderHook(() => useFullPartnerAccess()).result.current;

afterEach(() => useAuthStore.setState({ tokens: null, user: null } as never));

describe('useFullPartnerAccess', () => {
  it.each([
    ['a partner member with every organization', 'partner', true, true],
    ['a partner member with selected organizations', 'partner', false, false],
    ['a partner member before /users/me answered', 'partner', undefined, undefined],
    ['an organization user', 'organization', false, false],
    ['a platform administrator on a system token, whose flag is true too', 'system', true, false],
    ['no token yet', null, true, undefined],
  ])('%s', (_who, scope, flag, expected) => {
    seed(scope, flag);
    expect(read()).toBe(expected);
  });
});
