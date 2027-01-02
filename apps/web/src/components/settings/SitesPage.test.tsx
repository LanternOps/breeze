import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import SitesPage from './SitesPage';
import { parseListHash } from '../shared/list/useListHashState';
const decodeFilterFromHash = (hash: string) => parseListHash(hash).filter;
const readDeviceClassFromHash = (hash: string) => parseListHash(hash).cls;
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore, type Organization } from '../../stores/orgStore';

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const granted = vi.hoisted(() => new Set<string>());
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has(`${r}:${a}`) }),
}));

vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel: (s: { user: null }) => unknown) => sel({ user: null }),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));

// A real zustand store with only the two fields the page reads, so a test can
// switch the org mid-flow and the page re-renders like it does in the app.
vi.mock('../../stores/orgStore', async () => {
  const { create } = await import('zustand');
  const useOrgStore = create<{ currentOrgId: string | null; organizations: Array<{ id: string; name: string }> }>(() => ({
    currentOrgId: null,
    organizations: [],
  }));
  return { useOrgStore };
});

const auth = vi.hoisted(() => ({ scope: 'partner' }));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: auth.scope, orgId: null, partnerId: null } }),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const SITE_A = { id: 'aaaaaaaa-0000-4000-8000-000000000001', orgId: ORG_A, orgName: 'Alpha Co', name: 'Alpha HQ', timezone: 'UTC', deviceCount: 3 };
const SITE_B = { id: 'bbbbbbbb-0000-4000-8000-000000000002', orgId: ORG_B, orgName: 'Bravo Ltd', name: 'Bravo Depot', timezone: 'UTC', deviceCount: 5 };
const org = (id: string, name: string): Organization => ({ id, name, partnerId: 'partner-1', status: 'active', createdAt: '2026-01-01T00:00:00Z' });
const ORGS = [org(ORG_A, 'Alpha Co'), org(ORG_B, 'Bravo Ltd')];

const jsonResponse = (payload: unknown, status = 200): Response =>
  ({ ok: status >= 200 && status < 300, status, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

/** Serves the sites list the way the API scopes it: by organizationId when given, else every site. */
function serveSites(all: Array<typeof SITE_A>) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if ((init as RequestInit | undefined)?.method === 'POST') return jsonResponse({ id: 'new' }, 201);
    if (url.startsWith('/orgs/sites')) {
      const org = new URLSearchParams(url.split('?')[1] ?? '').get('organizationId');
      return jsonResponse({ data: org ? all.filter((s) => s.orgId === org) : all });
    }
    return jsonResponse({});
  });
}

const listCalls = () => fetchMock.mock.calls.filter(([u, i]) => String(u).startsWith('/orgs/sites') && !(i as RequestInit | undefined)?.method);

describe('SitesPage (#9794)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    window.location.hash = '';
    window.localStorage.clear();
    granted.clear();
    granted.add('sites:read');
    useOrgStore.setState({ currentOrgId: null, organizations: ORGS });
  });

  it('fleet view lists sites across orgs with an Organization column, from a request with no organizationId (RF2)', async () => {
    serveSites([SITE_A, SITE_B]);
    render(<SitesPage />);

    expect(await screen.findByTestId(`sites-list-table-row-${SITE_A.id}`)).toBeInTheDocument();
    expect(screen.getByTestId('sites-page')).toBeInTheDocument();
    expect(screen.getByTestId(`sites-list-table-row-${SITE_B.id}`)).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: /Organization/ })).toBeInTheDocument();
    expect(within(screen.getByTestId(`sites-list-table-row-${SITE_B.id}`)).getByText('Bravo Ltd')).toBeInTheDocument();

    // Org-less: no organizationId and no org pinned — the request neither 400s nor blocks.
    const [url, init] = listCalls()[0]!;
    expect(String(url)).not.toContain('organizationId');
    expect((init as { orgIdOverride?: string | null }).orgIdOverride).toBeNull();
  });

  it('the names in a row are links; the organization is one only for a person who can open its record', async () => {
    granted.add('organizations:read');
    serveSites([SITE_A, SITE_B]);
    const { unmount } = render(<SitesPage />);
    const row = within(await screen.findByTestId(`sites-list-table-row-${SITE_B.id}`));
    expect(row.getByRole('link', { name: 'Bravo Depot' })).toHaveAttribute('href', `/sites/${SITE_B.id}`);
    expect(row.getByRole('link', { name: 'Bravo Ltd' })).toHaveAttribute('href', `/organizations/${ORG_B}`);
    unmount();

    auth.scope = 'organization';
    try {
      render(<SitesPage />);
      const again = within(await screen.findByTestId(`sites-list-table-row-${SITE_B.id}`));
      expect(again.getByText('Bravo Ltd')).toBeInTheDocument();
      expect(again.queryByRole('link', { name: 'Bravo Ltd' })).toBeNull();
    } finally {
      auth.scope = 'partner';
    }
  });

  it('without organizations:read the organization is a name, not a link', async () => {
    serveSites([SITE_A, SITE_B]);
    render(<SitesPage />);
    const row = within(await screen.findByTestId(`sites-list-table-row-${SITE_B.id}`));
    expect(row.getByText('Bravo Ltd')).toBeInTheDocument();
    expect(row.queryByRole('link', { name: 'Bravo Ltd' })).toBeNull();
    expect(row.getByRole('link', { name: 'Bravo Depot' })).toBeInTheDocument();
  });

  it('without devices:read the number of removed devices is there, without a link', async () => {
    serveSites([{ ...SITE_A, removedDeviceCount: 2 } as typeof SITE_A]);
    render(<SitesPage />);
    const row = within(await screen.findByTestId(`sites-list-table-row-${SITE_A.id}`));
    expect(row.getByText(/2 removed/)).toBeInTheDocument();
    expect(row.queryByRole('link', { name: /removed/ })).toBeNull();
  });

  it('the number of removed devices opens them in the devices list, in the organization of the site', async () => {
    granted.add('devices:read');
    serveSites([{ ...SITE_A, removedDeviceCount: 2 } as typeof SITE_A]);
    render(<SitesPage />);
    const link = within(await screen.findByTestId(`sites-list-table-row-${SITE_A.id}`)).getByRole('link', { name: /^2 removed/ });
    const [path, hash] = link.getAttribute('href')!.split('#');
    expect(path).toBe('/devices');
    const params = new URLSearchParams(hash);
    expect(params.get('removed')).toBe('1');
    expect(params.get('orgId')).toBe(ORG_A);
    expect(decodeFilterFromHash(`#${hash}`)).toEqual({ operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: SITE_A.id }] });
  });

  it('with an org selected lists that org only and drops the Organization column', async () => {
    useOrgStore.setState({ currentOrgId: ORG_A });
    serveSites([SITE_A, SITE_B]);
    render(<SitesPage />);

    expect(await screen.findByTestId(`sites-list-table-row-${SITE_A.id}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`sites-list-table-row-${SITE_B.id}`)).toBeNull();
    expect(screen.queryByRole('columnheader', { name: /Organization/ })).toBeNull();
    expect(String(listCalls().at(-1)![0])).toContain(`organizationId=${ORG_A}`);
  });

  it('an org-scoped session (one org, nothing selected yet) sees its own sites without an Organization column', async () => {
    useOrgStore.setState({ currentOrgId: null, organizations: [ORGS[0]!] });
    // The server scopes an org user's org-less listing to their org.
    serveSites([SITE_A]);
    render(<SitesPage />);

    expect(await screen.findByTestId(`sites-list-table-row-${SITE_A.id}`)).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: /Organization/ })).toBeNull();
  });

  it('a site-scoped session renders exactly the server-narrowed sites and never widens the request (RF1)', async () => {
    // The API applies allowedSiteIds; the page must show what came back and ask for nothing broader.
    serveSites([SITE_A]);
    render(<SitesPage />);

    expect(await screen.findByTestId(`sites-list-table-row-${SITE_A.id}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`sites-list-table-row-${SITE_B.id}`)).toBeNull();
    expect(listCalls()).toHaveLength(1);
    // Exactly the plain listing — no extra params that could ask for more.
    expect(String(listCalls()[0]![0])).toBe('/orgs/sites?page=1&limit=100');
  });

  it('Edit is a link to the site record on its Details tab and opens no edit modal', async () => {
    granted.add('sites:write');
    serveSites([SITE_A, SITE_B]);
    render(<SitesPage />);
    await screen.findByTestId(`sites-list-table-row-${SITE_B.id}`);

    fireEvent.click(screen.getAllByTestId(`sites-list-menu-${SITE_B.id}`)[0]!);
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveAttribute('href', `/sites/${SITE_B.id}#details`);
    expect(screen.queryByLabelText('Site name')).toBeNull();
    expect(fetchMock.mock.calls.some(([, i]) => (i as RequestInit | undefined)?.method === 'PATCH')).toBe(false);
  });

  it.each([
    ['hides Add site and the menu with Edit and Delete without sites:write', false],
    ['offers Add site, Edit and Delete with sites:write', true],
  ])('%s', async (_name, canWrite) => {
    if (canWrite) granted.add('sites:write');
    serveSites([SITE_A]);
    render(<SitesPage />);
    await screen.findByTestId(`sites-list-table-row-${SITE_A.id}`);

    expect(screen.queryAllByTestId('sites-add-button')).toHaveLength(canWrite ? 1 : 0);
    // Edit and Delete are drawn only while the menu is open, so its button is what tells.
    const menus = screen.queryAllByTestId(`sites-list-menu-${SITE_A.id}`);
    expect(menus.length > 0).toBe(canWrite);
    if (!canWrite) return;
    fireEvent.click(menus[0]!);
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Edit', 'Delete']);
  });

  it('fleet add requires an org pick before it writes, then writes to the picked org', async () => {
    granted.add('sites:write');
    serveSites([SITE_A, SITE_B]);
    render(<SitesPage />);
    await screen.findByTestId(`sites-list-table-row-${SITE_A.id}`);

    fireEvent.click(screen.getByTestId('sites-add-button'));
    const picker = await screen.findByTestId('sites-org-picker');
    expect((picker as HTMLSelectElement).value).toBe('');

    fireEvent.change(screen.getByLabelText('Site name'), { target: { value: 'New Site' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create site' }));
    expect(await screen.findByText('Choose the organization this site belongs to.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, i]) => (i as RequestInit | undefined)?.method === 'POST')).toBe(false);

    fireEvent.change(picker, { target: { value: ORG_B } });
    fireEvent.click(screen.getByRole('button', { name: 'Create site' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, i]) => (i as RequestInit | undefined)?.method === 'POST')).toBe(true));
    const post = fetchMock.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === 'POST')!;
    expect(JSON.parse((post[1] as RequestInit).body as string).orgId).toBe(ORG_B);
  });

  it('with an org selected, add is pre-filled and an org switch mid-add does not retarget the write', async () => {
    granted.add('sites:write');
    useOrgStore.setState({ currentOrgId: ORG_A });
    serveSites([SITE_A, SITE_B]);
    render(<SitesPage />);
    await screen.findByTestId(`sites-list-table-row-${SITE_A.id}`);

    fireEvent.click(screen.getByTestId('sites-add-button'));
    await screen.findByLabelText('Site name');
    expect(screen.queryByTestId('sites-org-picker')).toBeNull();

    act(() => useOrgStore.setState({ currentOrgId: ORG_B }));
    fireEvent.change(screen.getByLabelText('Site name'), { target: { value: 'New Site' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create site' }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([, i]) => (i as RequestInit | undefined)?.method === 'POST')).toBe(true));
    const post = fetchMock.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === 'POST')!;
    expect(JSON.parse((post[1] as RequestInit).body as string).orgId).toBe(ORG_A);
    expect((post[1] as { orgIdOverride?: string }).orgIdOverride).toBe(ORG_A);
  });

  it("links each device count to that site's agents in its own org", async () => {
    serveSites([SITE_A, SITE_B]);
    render(<SitesPage />);

    const link = (await screen.findAllByTestId(`sites-device-count-link-${SITE_B.id}`))[0]!;
    expect(link).toHaveTextContent('5');
    const href = link.getAttribute('href')!;
    expect(href.startsWith(`/devices#orgId=${ORG_B}&filters=`)).toBe(true);
    const hash = href.slice(href.indexOf('#'));
    expect(decodeFilterFromHash(hash)).toEqual({
      operator: 'AND',
      conditions: [{ field: 'siteId', operator: 'equals', value: SITE_B.id }],
    });
    expect(readDeviceClassFromHash(hash)).toBe('agent');
  });

  it('renders a non-uuid site count as plain text, not a link', async () => {
    serveSites([{ ...SITE_A, id: 'legacy-site' }]);
    render(<SitesPage />);

    await screen.findByTestId('sites-list-table-row-legacy-site');
    expect(screen.queryByTestId('sites-device-count-link-legacy-site')).toBeNull();
  });

  it('Open on a row goes to the page of the site', async () => {
    serveSites([SITE_A]);
    render(<SitesPage />);

    const row = await screen.findByTestId(`sites-list-table-row-${SITE_A.id}`);
    expect(within(row).getByRole('link', { name: 'Open' })).toHaveAttribute('href', `/sites/${SITE_A.id}`);
  });

  it('has one title, and a copied address opens the same search', async () => {
    window.location.hash = '#q=bravo';
    serveSites([SITE_A, SITE_B]);
    render(<SitesPage />);

    expect(await screen.findByTestId(`sites-list-table-row-${SITE_B.id}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`sites-list-table-row-${SITE_A.id}`)).toBeNull();
    expect(screen.getByTestId('sites-list-search')).toHaveValue('bravo');
    expect(screen.getAllByRole('heading', { name: 'Sites' })).toHaveLength(1);
  });

  it('shows a retryable error, not an empty list, when the load fails', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'boom' }, 500));
    render(<SitesPage />);

    expect(await screen.findByTestId('sites-load-error')).toBeInTheDocument();
    expect(screen.queryByText('No sites yet. Add a site to an organization to get started.')).toBeNull();
  });

  describe('the list while it is read again, and the focus', () => {
    const SITES = [SITE_A, SITE_B].map((site) => ({ ...site, deviceCount: 0 }));
    const row = (id: string) => screen.queryByTestId(`sites-list-table-row-${id}`);
    const isRead = (url: unknown, init: unknown) => String(url).startsWith('/orgs/sites') && !(init as RequestInit | undefined)?.method;

    /** The second read waits for `answer`; a change is accepted at once. */
    function serve() {
      granted.add('sites:write');
      let reads = 0;
      let answer!: (res: Response) => void;
      const second = new Promise<Response>((resolve) => { answer = resolve; });
      fetchMock.mockImplementation(async (url, init) => {
        if (!isRead(url, init)) return jsonResponse({ success: true });
        reads += 1;
        return reads === 2 ? second : jsonResponse({ data: SITES });
      });
      return { answer: (res: Response) => answer(res), reads: () => reads };
    }

    async function tabTo(user: ReturnType<typeof userEvent.setup>, control: () => HTMLElement) {
      for (let i = 0; i < 40 && document.activeElement !== control(); i += 1) await user.tab();
      expect(control()).toHaveFocus();
    }

    async function deleteFirst(user: ReturnType<typeof userEvent.setup>) {
      await tabTo(user, () => screen.getAllByTestId(`sites-list-menu-${SITE_A.id}`)[0]!);
      await user.keyboard('{Enter}');
      screen.getByRole('menuitem', { name: 'Delete' }).focus();
      await user.keyboard('{Enter}');
      await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
      await tabTo(user, () => screen.getByTestId('site-delete-confirm'));
      await user.keyboard('{Enter}');
    }

    it('keeps the rows after a delete, and the focus goes to the next site', async () => {
      const api = serve();
      const user = userEvent.setup();
      render(<SitesPage />);
      await screen.findByTestId(`sites-list-table-row-${SITE_A.id}`);
      await deleteFirst(user);
      await waitFor(() => expect(api.reads()).toBe(2));
      expect(row(SITE_B.id)).toBeTruthy();
      await act(async () => api.answer(jsonResponse({ data: [SITES[1]] })));
      await waitFor(() => expect(row(SITE_A.id)).toBeNull());
      await waitFor(() => expect(row(SITE_B.id)!.contains(document.activeElement)).toBe(true));
    });

    it('a list that cannot be read again after a delete keeps its rows and says so once; the focus stays on the page, also after Retry', async () => {
      const api = serve();
      const user = userEvent.setup();
      render(<SitesPage />);
      await screen.findByTestId(`sites-list-table-row-${SITE_A.id}`);
      const alert = screen.getByTestId('sites-alert');
      expect(alert).toHaveAttribute('role', 'alert');
      expect(alert).toBeEmptyDOMElement();
      await deleteFirst(user);
      await waitFor(() => expect(api.reads()).toBe(2));
      await act(async () => api.answer(jsonResponse({ error: 'boom' }, 500)));
      expect(screen.getByTestId('sites-stale')).toHaveAttribute('role', 'alert');
      expect(screen.getByTestId('sites-stale')).toHaveTextContent('What is shown may be out of date.');
      expect(alert).toBeEmptyDOMElement();
      expect(row(SITE_A.id)).toBeNull();
      expect(screen.getByTestId('sites-add-button')).toBeInTheDocument();
      await waitFor(() => expect(row(SITE_B.id)!.contains(document.activeElement)).toBe(true));

      screen.getByTestId('sites-stale-retry').focus();
      await user.keyboard('{Enter}');
      await screen.findByTestId(`sites-list-table-row-${SITE_A.id}`);
      expect(screen.queryByTestId('sites-stale')).toBeNull();
      await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
    });

    it('keeps no row of the organization that was in view before', async () => {
      const api = serve();
      useOrgStore.setState({ currentOrgId: ORG_A });
      render(<SitesPage />);
      await screen.findByTestId(`sites-list-table-row-${SITE_A.id}`);
      act(() => useOrgStore.setState({ currentOrgId: null }));
      await act(async () => api.answer(jsonResponse({ error: 'boom' }, 500)));
      expect(await screen.findByTestId('sites-load-error')).toBeInTheDocument();
      expect(row(SITE_A.id)).toBeNull();
      expect(screen.queryByTestId('sites-stale')).toBeNull();
    });

    it('Add site stays while the list is read again, and has the focus after a new site', async () => {
      const api = serve();
      useOrgStore.setState({ currentOrgId: ORG_A });
      const user = userEvent.setup();
      render(<SitesPage />);
      await screen.findByTestId(`sites-list-table-row-${SITE_A.id}`);
      const add = screen.getByTestId('sites-add-button');
      await user.click(add);
      await user.type(await screen.findByLabelText('Site name'), 'New Branch');
      await user.click(screen.getByTestId('site-form-submit'));
      await waitFor(() => expect(api.reads()).toBe(2));
      expect(row(SITE_A.id)).toBeTruthy();
      // The form is gone before the list was read again.
      await waitFor(() => expect(screen.queryByLabelText('Site name')).toBeNull());
      await waitFor(() => expect(add).toHaveFocus());
      await act(async () => api.answer(jsonResponse({ data: SITES })));
      expect(add).toHaveFocus();
    });

    it('never shows the sites of one organization under another', async () => {
      const api = serve();
      useOrgStore.setState({ currentOrgId: ORG_A });
      render(<SitesPage />);
      await screen.findByTestId(`sites-list-table-row-${SITE_A.id}`);
      act(() => useOrgStore.setState({ currentOrgId: ORG_B }));
      expect(row(SITE_A.id)).toBeNull();
      await act(async () => api.answer(jsonResponse({ data: [SITES[1]] })));
      expect(row(SITE_B.id)).toBeTruthy();
    });
  });
});
