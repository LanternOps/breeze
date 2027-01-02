import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/lib/i18n';
import { useAuthStore } from '@/stores/auth';
import QuickSupportPage from './QuickSupportPage';
import RemoteAccessPage from './RemoteAccessPage';

const token = (claims: object) => `h.${btoa(JSON.stringify(claims))}.s`;
const PARTNER = { scope: 'partner', partnerId: 'partner-1' };
const ORGANIZATION = { scope: 'organization', orgId: 'org-1', partnerId: 'partner-1' };

/** `grants` like `devices:read`; undefined while the permissions are not known, `claims` null before the token is there. */
function signIn(grants: string[] | undefined, claims: object | null = PARTNER) {
  useAuthStore.setState({
    user: {
      id: 'u1', email: 'user@example.com', name: 'User',
      permissions: grants?.map((grant) => ({ resource: grant.split(':')[0], action: grant.split(':')[1] })),
    },
    tokens: claims && { accessToken: token(claims), expiresInSeconds: 900 },
  } as never);
}

const fetchMock = vi.fn();
beforeEach(async () => {
  await i18n.changeLanguage('en');
  window.location.hash = '';
  fetchMock.mockReset().mockImplementation(async () => new Response(JSON.stringify({ sessions: [] }), { headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  useAuthStore.setState({ user: null, tokens: null } as never);
});

const cards = () => screen.queryAllByRole('link').map((link) => link.getAttribute('href'));
const DEVICE_CARDS = ['/remote/terminal', '/remote/files', '/remote/sessions'];
const QUICK = '/remote/quick-support';
const denied = () => screen.queryByRole('alert');

describe('/remote shows the cards that the person can open', () => {
  it.each<[string, string[] | undefined, object | null, string[], boolean]>([
    ['who may do everything', ['*:*'], PARTNER, [...DEVICE_CARDS, QUICK], false],
    ['who has remote access but no devices', ['remote:access'], PARTNER, [QUICK], false],
    ['of an organization, which has no Quick Support', ['remote:access', 'devices:read'], ORGANIZATION, DEVICE_CARDS, false],
    ['of the platform without a partner', ['*:*'], { scope: 'system' }, DEVICE_CARDS, false],
    ['of the platform in a partner', ['*:*'], { scope: 'system', partnerId: 'partner-1' }, [...DEVICE_CARDS, QUICK], false],
    ['whose scope is not known yet', ['*:*'], null, DEVICE_CARDS, false],
    ['whose permissions are not known yet', undefined, PARTNER, [], false],
    ['without remote access', ['devices:read'], PARTNER, [], true],
    ['of an organization with remote access and no devices: no card is left', ['remote:access'], ORGANIZATION, [], true],
  ])('for a person %s', (_name, grants, claims, expected, refused) => {
    signIn(grants, claims);
    render(<RemoteAccessPage />);
    expect(cards()).toEqual(expected);
    expect(!!denied()).toBe(refused);
    expect(screen.getByRole('heading', { level: 1, name: 'Remote Access' })).toBeInTheDocument();
  });
});

describe('Quick Support for a person who cannot make a code', () => {
  it.each<[string, string[], object]>([
    ['without remote access', ['devices:read'], PARTNER],
    ['of an organization', ['*:*'], ORGANIZATION],
    ['of the platform without a partner', ['*:*'], { scope: 'system' }],
  ])('says "no access" to a person %s, without a button and without a request', async (_name, grants, claims) => {
    signIn(grants, claims);
    render(<QuickSupportPage />);
    expect(denied()).toHaveTextContent(/access/i);
    expect(screen.getByRole('heading', { level: 1, name: 'Quick Support' })).toBeInTheDocument();
    expect(screen.queryByTestId('quick-support-new')).toBeNull();
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each<[string, string[] | undefined, object | null]>([
    ['permissions', undefined, PARTNER],
    ['scope', ['*:*'], null],
  ])('shows neither the button nor "no access" while the %s is not known, then the page', async (_name, grants, claims) => {
    signIn(grants, claims);
    render(<QuickSupportPage />);
    expect(screen.queryByTestId('quick-support-new')).toBeNull();
    expect(denied()).toBeNull();
    // Only the permissions are asked for, when it is they that are not known.
    expect(fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => !url.endsWith('/users/me'))).toEqual([]);
    act(() => signIn(['remote:access']));
    expect(screen.getByTestId('quick-support-new')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/remote/support-sessions'))).toHaveLength(1));
  });
});
