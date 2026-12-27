const setPageContext = vi.hoisted(() => vi.fn());
vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext }) }));
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SiteRecordPage from './SiteRecordPage';
import { fetchWithAuth } from '@/stores/auth';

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
