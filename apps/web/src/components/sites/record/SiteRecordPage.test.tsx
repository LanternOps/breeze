const setPageContext = vi.hoisted(() => vi.fn());
vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext }) }));
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SiteRecordPage from './SiteRecordPage';
import { fetchWithAuth } from '@/stores/auth';
import { showToast } from '@/components/shared/Toast';

const granted = vi.hoisted(() => new Set<string>());
// A stable array per grant set: a fresh array each render would re-run effects keyed on it.
const permsRef = vi.hoisted(() => ({ current: [] as Array<{ resource: string; action: string }> }));
const grant = (g: string) => {
  granted.add(g);
  permsRef.current = [...granted].map((x) => ({ resource: x.split(':')[0]!, action: x.split(':')[1]! }));
};
vi.mock('@/lib/permissions', async (orig) => ({
  ...(await orig<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({
    permissions: permsRef.current,
    can: (r: string, a: string) => granted.has(`${r}:${a}`),
  }),
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: null } }),
}));
vi.mock('@/stores/auth', async (orig) => ({ ...(await orig<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn() }));
const navigateTo = vi.hoisted(() => vi.fn(async (_href: string) => 'soft'));
vi.mock('@/lib/navigation', async (orig) => ({ ...(await orig<typeof import('@/lib/navigation')>()), navigateTo }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/shared/ContactResponsibilitiesCard', () => ({ default: () => null }));
vi.mock('@/components/endpointMessages/SendMessageDialog', () => ({ default: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const SITE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG_ID = '11111111-2222-4333-8444-555566667777';
const SITE = { id: SITE_ID, orgId: ORG_ID, name: 'Main Office', timezone: 'UTC', deviceCount: 3 };

const res = (status: number, body: unknown = {}): Response =>
  ({ ok: status >= 200 && status < 300, status, json: vi.fn().mockResolvedValue(body) }) as unknown as Response;

describe('SiteRecordPage', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    navigateTo.mockClear();
    vi.mocked(showToast).mockClear();
    setPageContext.mockClear();
    granted.clear();
    permsRef.current = [];
    grant('sites:read');
    window.location.hash = '';
  });

  it('loading renders a skeleton with aria-busy', () => {
    fetchMock.mockReturnValue(new Promise(() => undefined));
    render(<SiteRecordPage siteId={SITE_ID} />);
    expect(screen.getByTestId('site-record-loading')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Site');
  });

  it('opens on Overview and anchors the assistant to the site', async () => {
    fetchMock.mockResolvedValue(res(200, SITE));
    render(<SiteRecordPage siteId={SITE_ID} />);
    expect(await screen.findByTestId('site-overview-facts')).toBeInTheDocument();
    expect(setPageContext).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'record', kind: 'site', id: SITE_ID, orgId: ORG_ID, label: 'Main Office' }),
    );
  });

  it('a hash selects its tab inside an OverflowTabs strip', async () => {
    grant('devices:read');
    window.location.hash = '#details';
    fetchMock.mockResolvedValue(res(200, SITE));
    render(<SiteRecordPage siteId={SITE_ID} />);
    expect(await screen.findByLabelText('Site name')).toHaveValue('Main Office');
    // Order is pinned by siteRecordTabs.test.ts; jsdom has no width, so the strip collapses here.
    expect(screen.getByRole('tablist')).toBeInTheDocument();
    expect(screen.getByRole('tabpanel')).toBeInTheDocument();
  });

  it('a 500 renders an error card whose Retry re-reads', async () => {
    fetchMock.mockResolvedValueOnce(res(500)).mockResolvedValueOnce(res(200, SITE));
    render(<SiteRecordPage siteId={SITE_ID} />);
    fireEvent.click(await screen.findByTestId('site-record-error-action'));
    expect(await screen.findByTestId('site-overview-facts')).toBeInTheDocument();
    // The Overview's counts read (/summary) is a separate request; count the site reads.
    expect(fetchMock.mock.calls.filter(([url]) => url === `/orgs/sites/${SITE_ID}`)).toHaveLength(2);
  });

  it('a thrown network error is the retryable error, not not-found', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    render(<SiteRecordPage siteId={SITE_ID} />);
    expect(await screen.findByTestId('site-record-error')).toBeInTheDocument();
  });

  it('a 403 renders the no-permission card with a link to Sites', async () => {
    fetchMock.mockResolvedValue(res(403, { error: 'Access to this site denied' }));
    render(<SiteRecordPage siteId={SITE_ID} />);
    expect(await screen.findByTestId('site-record-forbidden')).toHaveTextContent('You do not have access to this site');
    expect(screen.getByTestId('site-record-forbidden-action')).toHaveAttribute('href', '/settings/sites');
    expect(screen.queryByTestId('site-record-not-found')).toBeNull();
    fetchMock.mockResolvedValue(res(200, SITE));
    fireEvent.click(screen.getByTestId('site-record-forbidden-retry'));
    expect(await screen.findByTestId('site-overview-facts')).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url]) => url === `/orgs/sites/${SITE_ID}`)).toHaveLength(2);
  });

  it('a 404 renders not-found, and the two are told apart by status, not by message', async () => {
    // Same body as the 403 case: only the status differs.
    fetchMock.mockResolvedValue(res(404, { error: 'Access to this site denied' }));
    render(<SiteRecordPage siteId={SITE_ID} />);
    expect(await screen.findByTestId('site-record-not-found')).toBeInTheDocument();
    expect(screen.queryByTestId('site-record-forbidden')).toBeNull();
  });

  it.each([
    [403, 'site-record-forbidden'],
    [404, 'site-record-not-found'],
    [500, 'site-record-error'],
  ])('a %i has exactly one first-level heading', async (status, testId) => {
    fetchMock.mockResolvedValue(res(status));
    render(<SiteRecordPage siteId={SITE_ID} />);
    await screen.findByTestId(testId);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('a non-uuid id renders not-found without reading anything', async () => {
    render(<SiteRecordPage siteId="nope" />);
    expect(await screen.findByTestId('site-record-not-found')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('an empty allowlist (403) renders no-permission, with no rows', async () => {
    fetchMock.mockResolvedValue(res(403, { error: 'No sites allowed' }));
    render(<SiteRecordPage siteId={SITE_ID} />);
    expect(await screen.findByTestId('site-record-forbidden')).toBeInTheDocument();
    expect(screen.queryByTestId('site-overview-facts')).toBeNull();
  });

  it('a hash for a tab the user cannot see falls back to Overview (no devices:read)', async () => {
    window.location.hash = '#devices';
    fetchMock.mockResolvedValue(res(200, SITE));
    render(<SiteRecordPage siteId={SITE_ID} />);
    expect(await screen.findByTestId('site-overview-facts')).toBeInTheDocument();
    expect(screen.queryByTestId('site-detail-device-count')).toBeNull();
  });

  it('Edit opens the Details tab', async () => {
    grant('sites:write');
    fetchMock.mockResolvedValue(res(200, SITE));
    render(<SiteRecordPage siteId={SITE_ID} />);
    fireEvent.click(await screen.findByTestId('site-record-edit'));
    await waitFor(() => expect(screen.getByLabelText('Site name')).toBeInTheDocument());
    expect(window.location.hash).toBe('#details');
  });

  describe('Delete', () => {
    const openDelete = async () => {
      fireEvent.click(await screen.findByTestId('site-record-more'));
      return screen.getByRole('menuitem', { name: /Delete site/i });
    };
    const deletes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE');

    it('names the site in the question, deletes it once, says so and goes to the list', async () => {
      grant('sites:write');
      fetchMock.mockImplementation(async (_url, init) => res(200, init?.method === 'DELETE' ? { success: true } : { ...SITE, deviceCount: 0 }));
      render(<SiteRecordPage siteId={SITE_ID} />);
      fireEvent.click(await openDelete());
      expect(screen.getByRole('dialog')).toHaveTextContent('Delete Main Office? This removes the site permanently and cannot be undone.');
      expect(deletes()).toHaveLength(0);

      fireEvent.click(screen.getByTestId('site-record-confirm'));
      await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/settings/sites'));
      expect(deletes()).toEqual([[`/orgs/sites/${SITE_ID}`, expect.objectContaining({ method: 'DELETE', orgIdOverride: ORG_ID })]]);
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringContaining('Main Office') }));
    });

    it('does not ask about unsaved changes of a site that is gone', async () => {
      grant('sites:write');
      window.location.hash = '#details';
      fetchMock.mockImplementation(async (_url, init) => res(200, init?.method === 'DELETE' ? { success: true } : { ...SITE, deviceCount: 0 }));
      const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
      navigateTo.mockImplementationOnce(async () => {
        const link = document.body.appendChild(Object.assign(document.createElement('a'), { href: '/settings/sites' }));
        link.addEventListener('click', (event) => event.preventDefault());
        link.click();
        link.remove();
        return 'soft';
      });
      render(<SiteRecordPage siteId={SITE_ID} />);
      fireEvent.change(await screen.findByLabelText('Site name'), { target: { value: 'Draft name' } });
      fireEvent.click(await openDelete());
      fireEvent.click(screen.getByTestId('site-record-confirm'));
      await waitFor(() => expect(navigateTo).toHaveBeenCalled());
      expect(ask).not.toHaveBeenCalled();
      ask.mockRestore();
    });

    it.each([
      ['devices', { deviceCount: 3 }, 'Main Office still has 3 devices. Move them to another site before deleting this one.'],
      ['removed devices', { deviceCount: 0, removedDeviceCount: 2 }, '2 removed devices still belong to this site. Delete them permanently first.'],
    ])('is off for a site with %s, and says why', async (_what, counts, reason) => {
      grant('sites:write');
      fetchMock.mockResolvedValue(res(200, { ...SITE, ...counts }));
      render(<SiteRecordPage siteId={SITE_ID} />);
      const item = await openDelete();
      expect(item).toHaveAttribute('aria-disabled', 'true');
      expect(item).toHaveTextContent(reason);
      fireEvent.click(item);
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('stays on the page when the server refuses, and reads the site again', async () => {
      grant('sites:write');
      let reads = 0;
      fetchMock.mockImplementation(async (url, init) => {
        if (init?.method === 'DELETE') return res(409, { error: 'Site still has devices', code: 'SITE_HAS_DEVICES' });
        if (url === `/orgs/sites/${SITE_ID}`) return res(200, { ...SITE, deviceCount: reads++ === 0 ? 0 : 1 });
        return res(200, {});
      });
      render(<SiteRecordPage siteId={SITE_ID} />);
      fireEvent.click(await openDelete());
      fireEvent.click(screen.getByTestId('site-record-confirm'));
      await waitFor(() => expect(reads).toBe(2));
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
      expect(navigateTo).not.toHaveBeenCalled();
      expect(await openDelete()).toHaveTextContent('Main Office still has 1 device.');
    });

    it('is not offered without sites:write', async () => {
      fetchMock.mockResolvedValue(res(200, { ...SITE, deviceCount: 0 }));
      render(<SiteRecordPage siteId={SITE_ID} />);
      await screen.findByTestId('site-overview-facts');
      expect(screen.queryByTestId('site-record-more')).toBeNull();
    });
  });

  describe('Details draft survives tab switches (ui-coherence rule 14)', () => {
    const goTo = async (hash: string) => {
      window.location.hash = hash;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    };
    const serve = () =>
      fetchMock.mockImplementation(async (_url, init) =>
        init?.method === 'PATCH' ? res(200, { ...SITE, ...JSON.parse(String(init.body)) }) : res(200, SITE),
      );

    it('an edited field is still there after switching to Overview and back', async () => {
      grant('sites:write');
      window.location.hash = '#details';
      serve();
      render(<SiteRecordPage siteId={SITE_ID} />);
      fireEvent.change(await screen.findByLabelText('Site name'), { target: { value: 'Draft name' } });

      await goTo('#overview');
      expect(await screen.findByTestId('site-overview-facts')).toBeInTheDocument();
      await goTo('#details');
      expect(await screen.findByLabelText('Site name')).toHaveValue('Draft name');
    });

    it('shows "Unsaved changes" on every tab while the draft is dirty, and the status opens Details', async () => {
      grant('sites:write');
      window.location.hash = '#details';
      serve();
      render(<SiteRecordPage siteId={SITE_ID} />);
      fireEvent.change(await screen.findByLabelText('Site name'), { target: { value: 'Draft name' } });
      expect(screen.getByTestId('site-record-save-status')).toHaveTextContent('Unsaved changes');
      await goTo('#overview');
      await screen.findByTestId('site-overview-facts');
      const status = screen.getByTestId('site-record-save-status');
      expect(status).toHaveTextContent('Unsaved changes');
      fireEvent.click(status);
      expect(await screen.findByLabelText('Site name')).toHaveValue('Draft name');
      expect(window.location.hash).toBe('#details');
    });

    it('leaving with an unsaved change asks once; a change taken back, or a saved one, does not ask', async () => {
      grant('sites:write');
      window.location.hash = '#details';
      serve();
      const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
      render(<SiteRecordPage siteId={SITE_ID} />);
      const name = await screen.findByLabelText('Site name');
      const leave = () => {
        const link = document.createElement('a');
        link.href = '/devices';
        document.body.append(link);
        // Nothing may navigate in this document, whatever the guard answered.
        link.addEventListener('click', (event) => event.preventDefault());
        fireEvent.click(link);
        link.remove();
      };
      leave();
      expect(ask).not.toHaveBeenCalled();

      fireEvent.change(name, { target: { value: 'Draft name' } });
      leave();
      expect(ask).toHaveBeenCalledTimes(1);
      expect(ask).toHaveBeenCalledWith('You have unsaved changes. Leave this page and discard them?');
      expect(name).toHaveValue('Draft name');

      // A tab of the record is not a way out.
      await goTo('#overview');
      await screen.findByTestId('site-overview-facts');
      await goTo('#details');
      expect(ask).toHaveBeenCalledTimes(1);

      const again = await screen.findByLabelText('Site name');
      fireEvent.change(again, { target: { value: SITE.name } });
      expect(screen.queryByText('Unsaved changes')).toBeNull();
      leave();
      expect(ask).toHaveBeenCalledTimes(1);

      fireEvent.change(again, { target: { value: 'Renamed' } });
      fireEvent.click(screen.getByTestId('site-details-save'));
      await waitFor(() => expect(screen.getByTestId('site-record-save-status')).toHaveTextContent(/Saved at/));
      leave();
      expect(ask).toHaveBeenCalledTimes(1);
      ask.mockRestore();
    });

    it('a successful Save clears the status and keeps the saved value across tabs', async () => {
      grant('sites:write');
      window.location.hash = '#details';
      serve();
      render(<SiteRecordPage siteId={SITE_ID} />);
      fireEvent.change(await screen.findByLabelText('Site name'), { target: { value: 'Renamed' } });
      fireEvent.click(screen.getByTestId('site-details-save'));
      await waitFor(() => expect(screen.getByTestId('site-record-save-status')).toHaveTextContent(/Saved at/));
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Renamed');

      await goTo('#overview');
      await screen.findByTestId('site-overview-facts');
      await goTo('#details');
      expect(await screen.findByLabelText('Site name')).toHaveValue('Renamed');
      expect(screen.getByTestId('site-record-save-status')).toHaveTextContent(/Saved at/);
    });
  });
});
