/** The buttons that lead to connecting SentinelOne and Huntress, for who can connect them. */
import '@/lib/i18n';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import EdrListEmpty from '@/components/security/EdrListEmpty';
import BuiltinPackagesPanel from '@/components/software/BuiltinPackagesPanel';
import { useAuthStore } from '@/stores/auth';

function signIn(grants: string[] | undefined, { scope = 'partner', canManagePartnerWide = true }: { scope?: string; canManagePartnerWide?: boolean } = {}) {
  useAuthStore.setState({
    user: {
      id: 'u1', email: 'user@example.com', name: 'User', canManagePartnerWide: grants && canManagePartnerWide,
      permissions: grants?.map((grant) => ({ resource: grant.split(':')[0], action: grant.split(':')[1] })),
    },
    tokens: { accessToken: `h.${btoa(JSON.stringify({ scope, partnerId: 'partner-1' }))}.s`, expiresInSeconds: 900 },
  } as never);
}

const PLACES = [
  {
    name: 'the empty EDR list', button: 'huntress-connect', stays: 'huntress-not-connected', text: 'Huntress is not connected',
    place: <EdrListEmpty id="huntress" provider="Huntress" statusUrl="/huntress/status" integrationHref="/integrations#huntress" object="incidents" noneText="None" filtered={false} onClearFilters={() => {}} />,
  },
  {
    name: 'the built-in packages', button: 'builtin-package-connect-huntress', stays: 'builtin-package-row-huntress', text: 'Huntress',
    place: <BuiltinPackagesPanel providersInCatalog={[]} />,
  },
];

beforeEach(() => {
  fetchWithAuth.mockReset().mockImplementation(async (url: string) =>
    new Response(JSON.stringify(url === '/huntress/status' ? { integration: null } : { data: [] })));
});
afterEach(() => useAuthStore.setState({ user: null, tokens: null } as never));

describe.each(PLACES)('Connect on $name', ({ button, stays, text, place }) => {
  it.each<[string, string[] | undefined, Parameters<typeof signIn>[1], boolean]>([
    ['a partner administrator', ['*:*'], {}, true],
    ['who may edit organizations', ['devices:read', 'organizations:write'], {}, true],
    ['who only reads organizations', ['devices:read', 'organizations:read'], {}, false],
    ['with selected organizations', ['*:*'], { canManagePartnerWide: false }, false],
    ['of an organization', ['*:*'], { scope: 'organization' }, false],
    ['whose permissions are not known yet', undefined, {}, false],
  ])('for a person: %s', async (_name, grants, more, offered) => {
    signIn(grants, more);
    render(place);
    expect(await screen.findByTestId(stays)).toHaveTextContent(text);
    expect(!!screen.queryByTestId(button)).toBe(offered);
    if (offered) expect(screen.getByTestId(button)).toHaveAttribute('href', '/integrations#huntress');
    // Nobody is told to do what they cannot do.
    else expect(screen.getByTestId(stays)).not.toHaveTextContent('under Integrations');
  });

  it('comes once the permissions are known', async () => {
    signIn(undefined);
    render(place);
    await screen.findByTestId(stays);
    act(() => signIn(['organizations:write']));
    expect(screen.getByTestId(button)).toBeInTheDocument();
  });
});
