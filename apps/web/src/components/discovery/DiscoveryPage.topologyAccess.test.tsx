/** The map of Discovery reads with topology:read; the other tabs with devices:read. */
import '@/lib/i18n';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DiscoveryPage from './DiscoveryPage';
import { useAuthStore } from '@/stores/auth';

const fetchMock = vi.hoisted(() => vi.fn());
const readAccount = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
  fetchAndApplyPreferences: readAccount,
}));
vi.mock('../topology/TopologyEntry', () => ({ default: () => <div data-testid="stub-map" /> }));
const org = vi.hoisted(() => ({
  currentOrgId: 'org-1' as string | null, sites: [{ id: '11111111-1111-4111-8111-111111111111', name: 'HQ' }],
  organizations: [{ id: 'org-1', name: 'Contoso' }], organizationsLoaded: true, error: null, allOrgs: false,
  fetchSites: () => undefined, selectOrganization: () => undefined,
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector?: (s: typeof org) => unknown) => (selector ? selector(org) : org),
}));

const signIn = (permissions: readonly string[] | undefined) => useAuthStore.setState({
  user: { id: 'u-1', permissions: permissions?.map((key) => ({ resource: key.split(':')[0], action: key.split(':')[1] })) } as never,
});
const open = async (hash: string) => {
  window.history.replaceState(null, '', `/discovery${hash}`);
  render(<DiscoveryPage />);
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};
const tab = (id: string) => screen.queryByTestId(`discovery-tab-${id}`);

beforeEach(() => {
  // jsdom measures every width as 0, and the tab strip would fold its tabs away.
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
  Object.assign(org, { currentOrgId: 'org-1', allOrgs: false });
  readAccount.mockReset().mockImplementation(() => new Promise(() => {}));
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: [], pagination: { total: 0 } }), { status: 200 }));
});

describe('the Topology tab of Discovery', () => {
  it('is listed and opens for a person with topology:read', async () => {
    signIn(['devices:read', 'topology:read']);
    await open('#topology');
    expect(tab('topology')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('stub-map')).toBeInTheDocument();
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', tab('topology')!.id);
  });

  it('is not listed without it; the other tabs are', async () => {
    signIn(['devices:read']);
    await open('#profiles');
    expect(tab('topology')).toBeNull();
    expect(tab('profiles')).toHaveAttribute('aria-selected', 'true');
    expect(tab('changes')).toBeInTheDocument();
  });

  it.each([
    ['one organization', { currentOrgId: 'org-1', allOrgs: false }],
    ['all organizations', { currentOrgId: null, allOrgs: true }],
  ])('a link to it says "no access" with %s, and the other tabs stay within reach', async (_scope, scope) => {
    Object.assign(org, scope);
    signIn(['devices:read']);
    await open('#topology');
    expect(screen.getByTestId('access-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('stub-map')).toBeNull();
    // No panel of a tab that is not there.
    expect(screen.queryByRole('tabpanel')).toBeNull();
    expect(tab('assets')).toHaveAttribute('tabindex', '0');
  });

  it('while the permissions are on their way a link says neither "no access" nor shows a map', async () => {
    signIn(undefined);
    await open('#topology');
    expect(screen.queryByTestId('access-denied')).toBeNull();
    expect(screen.queryByTestId('stub-map')).toBeNull();
    expect(screen.getByTestId('discovery-topology-loading')).toBeInTheDocument();
    act(() => signIn(['devices:read', 'topology:read']));
    expect(screen.getByTestId('stub-map')).toBeInTheDocument();
  });

  it('when the permissions cannot be read, the link says so and can read them again', async () => {
    signIn(undefined);
    readAccount.mockResolvedValueOnce(undefined);
    await open('#topology');
    expect(screen.queryByTestId('access-denied')).toBeNull();
    expect(screen.getByTestId('discovery-topology-permissions-error')).toBeInTheDocument();
    readAccount.mockImplementationOnce(async () => signIn(['devices:read', 'topology:read']));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /try again|retry/i })); });
    expect(screen.getByTestId('stub-map')).toBeInTheDocument();
    expect(readAccount).toHaveBeenCalledTimes(2);
  });
});
