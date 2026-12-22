import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useOrgStore } from '@/stores/orgStore';

// The page and the real drawer together (#14521): a drawer opened on a site
// view reads that site's devices only.

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('../devices/list/useDeviceListPreview', () => ({
  useDeviceListPreview: () => ({ available: false, settled: true }),
}));

import SoftwareInventory from './SoftwareInventory';

const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG = '11111111-2222-4333-8444-555566667777';
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

describe('SoftwareInventory drawer on one site (#14521)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/orgs/sites/')) return Promise.resolve(json({ id: SITE, name: 'North Office', orgId: ORG }));
      return Promise.resolve(json({ data: [], pagination: { total: 0 } }));
    });
    useOrgStore.setState({
      currentOrgId: ORG,
      allOrgs: false,
      organizations: [{ id: ORG, name: 'Org One' }] as never,
      organizationsLoaded: true,
      error: null,
    });
    window.localStorage.clear();
    window.history.replaceState(null, '', `/software-inventory#inventory&site=${SITE}&app=SiteApp&vendor=Vendor`);
  });

  it('the drawer opened from a site link requests that site only', async () => {
    render(<SoftwareInventory />);
    expect(await screen.findByText('Devices with SiteApp')).toBeInTheDocument();
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith('/software-inventory/SiteApp/devices'))).toBe(true),
    );
    const drawerUrls = fetchMock.mock.calls
      .map(([u]) => String(u))
      .filter((u) => u.startsWith('/software-inventory/SiteApp/devices'));
    for (const url of drawerUrls) expect(new URL(url, 'http://x').searchParams.get('siteId')).toBe(SITE);
  });
});
