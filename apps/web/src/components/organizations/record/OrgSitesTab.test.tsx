import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import OrgSitesTab from './OrgSitesTab';
import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { siteDevicesHref } from '@/components/contracts/deviceCoverageLinks';

vi.mock('@/stores/auth', async () => {
  const actual = await vi.importActual<typeof import('@/stores/auth')>('@/stores/auth');
  return { ...actual, fetchWithAuth: vi.fn(), handleSessionExpired: vi.fn() };
});


const granted = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has(`${r}:${a}`) }),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const RECORD_ORG = 'org-record-1';
const OTHER_ORG = 'org-other-2';
const SITE = {
  id: 'site-1',
  name: 'Downtown Office',
  timezone: 'UTC',
  deviceCount: 5,
  address: { line1: '1 Pier', city: 'Halifax', state: 'NS' },
};

const jsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

describe('OrgSitesTab', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    window.location.hash = '';
    window.localStorage.clear();
    granted.clear();
    granted.add('sites:write');
    // The switcher points at a DIFFERENT org than the record — every request
    // this tab issues must still carry the record's own org.
    useOrgStore.setState({ currentOrgId: OTHER_ORG, allOrgs: false } as never);
  });

  it('loads and renders the record org sites, pinned via orgIdOverride while the store points elsewhere', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [SITE] }));
    render(<OrgSitesTab orgId={RECORD_ORG} orgName="Acme Dental" />);

    // SiteList renders the name in both its desktop and mobile layouts.
    await waitFor(() => expect(screen.getAllByText('Downtown Office').length).toBeGreaterThan(0));
    // The row passes through the tab untouched, so SiteList's Address cell fills in.
    expect(screen.getAllByText('1 Pier · Halifax, NS').length).toBeGreaterThan(0);

    const [url, init] = fetchMock.mock.calls[0];
    // `fetchAllSites` (#6412) pages to exhaustion, so the request carries
    // explicit page/limit rather than riding the server default of 50.
    expect(String(url)).toBe(`/orgs/sites?organizationId=${RECORD_ORG}&page=1&limit=100`);
    expect((init as { orgIdOverride?: string })?.orgIdOverride).toBe(RECORD_ORG);
  });

  it('says that a site still has removed devices, links them, and offers no Delete for it', async () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    const id = 'aaaaaaaa-0000-4000-8000-000000000001';
    granted.add('devices:read');
    fetchMock.mockResolvedValue(jsonResponse({ data: [{ ...SITE, id, orgId, removedDeviceCount: 1 }] }));
    const user = userEvent.setup();
    render(<OrgSitesTab orgId={orgId} orgName="Acme Dental" />);
    const link = (await screen.findAllByRole('link', { name: /^1 removed/ }))[0]!;
    expect(link.getAttribute('href')).toMatch(/^\/devices#.*removed=1/);
    await user.click(screen.getAllByTestId(`sites-list-menu-${id}`)[0]!);
    expect(screen.getByTestId(`sites-list-action-delete-${id}`)).toHaveAttribute('aria-disabled', 'true');
  });

  it('the device number of a site opens the devices of this site, for who may read devices', async () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    const id = 'aaaaaaaa-0000-4000-8000-000000000001';
    fetchMock.mockResolvedValue(jsonResponse({ data: [{ ...SITE, id, orgId }] }));
    const { unmount } = render(<OrgSitesTab orgId={orgId} orgName="Acme Dental" />);
    await screen.findAllByText('Downtown Office');
    const links = () => screen.queryAllByRole('link').map((a) => a.getAttribute('href')).filter((href) => href?.startsWith('/devices#'));
    expect(links()).toEqual([]);
    unmount();

    granted.add('devices:read');
    render(<OrgSitesTab orgId={orgId} orgName="Acme Dental" />);
    await screen.findAllByText('Downtown Office');
    expect(links().length).toBeGreaterThan(0);
    expect(new Set(links())).toEqual(new Set([siteDevicesHref(orgId, id)]));
  });

  it('the add flow POSTs a site scoped to the record org, then refreshes the list', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u === '/orgs/sites' && init?.method === 'POST') return jsonResponse({ id: 'new-site' });
      if (u.startsWith('/orgs/sites?organizationId=')) return jsonResponse({ data: [SITE] });
      return jsonResponse({ data: [] });
    });
    const user = userEvent.setup();
    const onSitesChanged = vi.fn();
    render(<OrgSitesTab orgId={RECORD_ORG} orgName="Acme Dental" onSitesChanged={onSitesChanged} />);

    await waitFor(() => expect(screen.getAllByText('Downtown Office').length).toBeGreaterThan(0));
    await user.click(screen.getByRole('button', { name: /add site/i }));

    const nameInput = await screen.findByLabelText(/site name/i);
    await user.type(nameInput, 'New Branch');
    await user.click(screen.getByRole('button', { name: /create site/i }));

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(
        ([url, init]) => String(url) === '/orgs/sites' && (init as RequestInit)?.method === 'POST',
      );
      expect(postCall).toBeTruthy();
      const body = JSON.parse((postCall![1] as RequestInit).body as string);
      expect(body.orgId).toBe(RECORD_ORG);
    });
    // #12294: the record header's site count is re-read after the create.
    await waitFor(() => expect(onSitesChanged).toHaveBeenCalledTimes(1));
  });

  it('Edit is a link to the site record on its Details tab and opens no edit modal', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [SITE] }));
    const user = userEvent.setup();
    render(<OrgSitesTab orgId={RECORD_ORG} orgName="Acme Dental" />);

    await waitFor(() => expect(screen.getByTestId('sites-list-table-row-site-1')).toBeTruthy());
    await user.click(screen.getAllByTestId('sites-list-menu-site-1')[0]!);
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveAttribute('href', '/sites/site-1#details');
    expect(screen.queryByLabelText(/site name/i)).toBeNull();
  });

  it('offers Edit and Delete only with sites:write, and no empty menu without it (#14565)', async () => {
    granted.clear();
    fetchMock.mockResolvedValue(jsonResponse({ data: [SITE] }));
    render(<OrgSitesTab orgId={RECORD_ORG} orgName="Acme Dental" />);

    await waitFor(() => expect(screen.getByTestId('sites-list-table-row-site-1')).toBeTruthy());
    expect(screen.queryByTestId('sites-list-menu-site-1')).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull();
  });

  it('tells the record page after a site delete (#12294)', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      init?.method === 'DELETE' ? jsonResponse({ success: true }) : jsonResponse({ data: [{ ...SITE, deviceCount: 0 }] }));
    const user = userEvent.setup();
    const onSitesChanged = vi.fn();
    render(<OrgSitesTab orgId={RECORD_ORG} orgName="Acme Dental" onSitesChanged={onSitesChanged} />);

    await waitFor(() => expect(screen.getByTestId('sites-list-table-row-site-1')).toBeTruthy());
    await user.click(screen.getAllByTestId('sites-list-menu-site-1')[0]!);
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
    await user.click(await screen.findByTestId('site-delete-confirm'));
    await waitFor(() => expect(onSitesChanged).toHaveBeenCalledTimes(1));
  });

  it('the row\'s "Open" opens the site page (#9022)', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [SITE] }));
    render(<OrgSitesTab orgId={RECORD_ORG} orgName="Acme Dental" />);

    await waitFor(() => expect(screen.getByTestId('sites-list-table-row-site-1')).toBeTruthy());
    expect(screen.getAllByTestId('sites-list-inline-open-site-1')[0]).toHaveAttribute('href', '/sites/site-1');
  });

  it('shows a real error state on a failed load, not "no sites" (#5075 W02 review)', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'boom' }, false, 500));
    render(<OrgSitesTab orgId={RECORD_ORG} orgName="Acme Dental" />);

    await waitFor(() => expect(screen.getByTestId('org-sites-load-error')).toBeTruthy());
    expect(screen.queryByText(/no sites/i)).toBeNull();
  });

  it('shows the error state on a malformed 200 body too, and retry re-issues the request', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: null }));
    render(<OrgSitesTab orgId={RECORD_ORG} orgName="Acme Dental" />);

    await waitFor(() => expect(screen.getByTestId('org-sites-load-error')).toBeTruthy());

    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [SITE] }));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /try again/i }));

    await waitFor(() => expect(screen.getAllByText('Downtown Office').length).toBeGreaterThan(0));
    expect(screen.queryByTestId('org-sites-load-error')).toBeNull();
  });

  describe('the list while it is read again, and the focus', () => {
    const SITES = [{ ...SITE, deviceCount: 0 }, { ...SITE, id: 'site-2', name: 'Harbour', deviceCount: 0 }];
    const row = (id: string) => screen.queryByTestId(`sites-list-table-row-${id}`);
    const isList = (url: unknown) => String(url).startsWith('/orgs/sites?organizationId=');

    /** The second read waits for `answer`; a change is accepted at once. */
    function serve() {
      let reads = 0;
      let answer!: (res: Response) => void;
      const second = new Promise<Response>((resolve) => { answer = resolve; });
      fetchMock.mockImplementation(async (url: string) => {
        if (!isList(url)) return jsonResponse({ success: true });
        reads += 1;
        return reads === 1 ? jsonResponse({ data: SITES }) : reads === 2 ? second : jsonResponse({ data: SITES });
      });
      return { answer: (res: Response) => answer(res), reads: () => reads };
    }

    async function tabTo(user: ReturnType<typeof userEvent.setup>, control: () => HTMLElement) {
      for (let i = 0; i < 40 && document.activeElement !== control(); i += 1) await user.tab();
      expect(control()).toHaveFocus();
    }

    async function deleteFirst(user: ReturnType<typeof userEvent.setup>) {
      await tabTo(user, () => screen.getAllByTestId('sites-list-menu-site-1')[0]!);
      await user.keyboard('{Enter}');
      screen.getByRole('menuitem', { name: 'Delete' }).focus();
      await user.keyboard('{Enter}');
      await tabTo(user, () => screen.getByTestId('site-delete-confirm'));
      await user.keyboard('{Enter}');
    }

    it('keeps the rows after a delete, and the focus goes to the next site', async () => {
      const api = serve();
      const user = userEvent.setup();
      render(<OrgSitesTab orgId={RECORD_ORG} orgName="Acme Dental" />);
      await screen.findByTestId('sites-list-table-row-site-1');
      await deleteFirst(user);

      await waitFor(() => expect(api.reads()).toBe(2));
      expect(row('site-2')).toBeTruthy();
      api.answer(jsonResponse({ data: [SITES[1]] }));
      await waitFor(() => expect(row('site-1')).toBeNull());
      await waitFor(() => expect(row('site-2')!.contains(document.activeElement)).toBe(true));
    });

    it('a list that cannot be read again after a delete keeps its rows and says so once, and Retry keeps the focus in the tab', async () => {
      const api = serve();
      const user = userEvent.setup();
      render(<OrgSitesTab orgId={RECORD_ORG} orgName="Acme Dental" />);
      await screen.findByTestId('sites-list-table-row-site-1');
      const alert = within(screen.getByTestId('org-sites-tab')).getByTestId('org-sites-alert');
      expect(alert).toHaveAttribute('role', 'alert');
      expect(alert).toBeEmptyDOMElement();
      await deleteFirst(user);
      await waitFor(() => expect(api.reads()).toBe(2));
      api.answer(jsonResponse({ error: 'boom' }, false, 500));

      expect(await screen.findByTestId('org-sites-stale')).toHaveAttribute('role', 'alert');
      expect(screen.getByTestId('org-sites-stale')).toHaveTextContent('What is shown may be out of date.');
      expect(alert).toBeEmptyDOMElement();
      expect(row('site-1')).toBeNull();
      expect(row('site-2')).toBeTruthy();
      const inTab = () => document.activeElement !== document.body && screen.getByTestId('org-sites-tab').contains(document.activeElement);
      await waitFor(() => expect(inTab()).toBe(true));
      (await screen.findByTestId('org-sites-stale-retry')).focus();
      await user.keyboard('{Enter}');
      await screen.findByTestId('sites-list-table-row-site-1');
      expect(screen.queryByTestId('org-sites-stale')).toBeNull();
      await waitFor(() => expect(inTab()).toBe(true));
    });

    it('keeps no row after a refusal', async () => {
      const api = serve();
      const user = userEvent.setup();
      render(<OrgSitesTab orgId={RECORD_ORG} orgName="Acme Dental" />);
      await screen.findByTestId('sites-list-table-row-site-1');
      await deleteFirst(user);
      await waitFor(() => expect(api.reads()).toBe(2));
      api.answer(jsonResponse({ error: 'no' }, false, 403));
      expect(await screen.findByTestId('org-sites-load-error')).toBeTruthy();
      expect(row('site-2')).toBeNull();
      expect(screen.queryByTestId('org-sites-stale')).toBeNull();
    });

    it('after a new site the focus is on Add site again', async () => {
      const api = serve();
      const user = userEvent.setup();
      render(<OrgSitesTab orgId={RECORD_ORG} orgName="Acme Dental" />);
      await screen.findByTestId('sites-list-table-row-site-1');
      const add = screen.getByRole('button', { name: /add site/i });
      await tabTo(user, () => add);
      await user.keyboard('{Enter}');
      await user.type(await screen.findByLabelText(/site name/i), 'New Branch');
      await user.click(screen.getByRole('button', { name: /create site/i }));
      await waitFor(() => expect(api.reads()).toBe(2));
      expect(row('site-1')).toBeTruthy();
      api.answer(jsonResponse({ data: SITES }));
      await waitFor(() => expect(add).toHaveFocus());
    });

    it('the form stays until its save has ended, so a late answer closes no other one', async () => {
      let saved!: (res: Response) => void;
      fetchMock.mockImplementation(async (url: string) => (isList(url)
        ? jsonResponse({ data: SITES })
        : new Promise<Response>((resolve) => { saved = resolve; })));
      const user = userEvent.setup();
      render(<OrgSitesTab orgId={RECORD_ORG} orgName="Acme Dental" />);
      await screen.findByTestId('sites-list-table-row-site-1');
      await user.click(screen.getByRole('button', { name: /add site/i }));
      await user.type(await screen.findByLabelText(/site name/i), 'New Branch');
      await user.click(screen.getByRole('button', { name: /create site/i }));
      await user.click(screen.getByRole('button', { name: /cancel/i }));
      expect(screen.getByLabelText(/site name/i)).toHaveValue('New Branch');
      saved(jsonResponse({ success: true }));
      await waitFor(() => expect(screen.queryByLabelText(/site name/i)).toBeNull());
    });

    it('never shows the sites of one organization under another', async () => {
      const api = serve();
      const { rerender } = render(<OrgSitesTab orgId={RECORD_ORG} orgName="Acme Dental" />);
      await screen.findByTestId('sites-list-table-row-site-1');
      rerender(<OrgSitesTab orgId={OTHER_ORG} orgName="Other" />);
      await waitFor(() => expect(api.reads()).toBe(2));
      expect(row('site-1')).toBeNull();
    });
  });
});
