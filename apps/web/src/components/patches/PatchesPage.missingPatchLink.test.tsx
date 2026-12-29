import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// The number of devices behind a patch leads to the narrowed Compliance list on a plain click, with the
// router that takes over anchor clicks in the app (#4229).

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }), hasPermission: () => true }));
vi.mock('../../components/shared/Toast', () => ({ showToast: vi.fn() }));
// What the list asks for under the address: PatchComplianceDeviceList.missingPatch.test.tsx.
vi.mock('../devices/DevicesPage', () => ({ HostedDeviceList: () => null }));
vi.mock('../devices/list/DeviceListScopeGate', () => ({
  DeviceListScopeGate: ({ children }: { children: (c: unknown) => unknown }) => <>{children({ scope: 'all' })}</>,
}));
vi.mock('../../stores/auth', () => {
  const state = { user: null };
  return { fetchWithAuth: vi.fn(), useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(state), { getState: () => state }) };
});
const org = vi.hoisted(() => ({ currentOrgId: null as string | null, organizations: [{ id: 'org-1', name: 'Alpha' }] }));
vi.mock('../../stores/orgStore', () => {
  const state = org;
  const useOrgStore = (sel?: (s: unknown) => unknown) => (sel ? sel(state) : state);
  return { useOrgStore: Object.assign(useOrgStore, { getState: () => state }) };
});
vi.mock('../../lib/authScope', () => {
  const claims = () => ({ scope: 'partner', partnerId: 'p1', orgId: null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved' as const, claims: claims() }) };
});

import PatchesPage from './PatchesPage';
import { withCatalog } from './patchCatalogTestKit';
import { fetchWithAuth } from '../../stores/auth';
import { installAstroClientRouterStandIn, type ClientRouterStandIn } from '../../__tests__/astroClientRouterStandIn';

const PATCH = '33333333-3333-4333-8333-333333333333';
const json = (payload: unknown) => ({ ok: true, status: 200, statusText: 'OK', json: async () => payload }) as unknown as Response;
let router: ClientRouterStandIn;

beforeEach(() => {
  org.currentOrgId = null;
  router = installAstroClientRouterStandIn();
  withCatalog(vi.mocked(fetchWithAuth)).mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/config') return json({ features: {} });
    if (url === `/patches/${PATCH}`) return json({ id: PATCH, title: 'Edge 131' });
    if (url.startsWith(`/patches/${PATCH}/`)) {
      return json({ data: [{ deviceId: 'd1', hostname: 'host-1', status: 'online', lastCheckedAt: null }], pagination: { page: 1, limit: 50, total: 1 } });
    }
    if (url.startsWith('/patches?')) {
      return json({ data: [{ id: PATCH, title: 'Edge 131', source: 'microsoft', severity: 'critical', os: 'windows', approvalStatus: 'approved', outstandingDeviceCount: 1 }], pagination: { page: 1, limit: 200, total: 1 } });
    }
    return json({ data: [] });
  });
});
afterEach(() => router.uninstall());

describe('PatchesPage: the devices behind a patch', () => {
  it('a plain click opens the narrowed list and goes on from its heading', async () => {
    window.history.replaceState({}, '', '/patches#patches');
    render(<PatchesPage />);
    fireEvent.click((await screen.findAllByTestId(`patch-row-${PATCH}-devices`))[0]!);
    fireEvent.click(await screen.findByTestId('patch-devices-open-list'));
    const heading = await screen.findByRole('heading', { name: 'Devices missing Edge 131' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(window.location.hash).toContain(`#compliance&patch=${PATCH}`);
    expect(router.intercepted).toEqual([]);
  });

  it('reads the numbers again once the header has its organization, so they match the list they open', async () => {
    window.history.replaceState({}, '', '/patches#patches');
    const view = render(<PatchesPage />);
    await screen.findAllByTestId(`patch-row-${PATCH}-devices`);
    const reads = () => vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => String(url).startsWith('/patches?')).length;
    expect(reads()).toBe(1);
    org.currentOrgId = 'org-1';
    view.rerender(<PatchesPage />);
    await waitFor(() => expect(reads()).toBe(2));
  });

  it('opening the address itself leaves the focus where the page puts it', async () => {
    window.history.replaceState({}, '', `/patches#compliance&patch=${PATCH}`);
    render(<PatchesPage />);
    const heading = await screen.findByRole('heading', { name: 'Devices missing Edge 131' });
    expect(heading).not.toHaveFocus();
  });
});
