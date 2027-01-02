import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/lib/i18n';
import { json, serveDeviceList, summary } from './list/deviceListTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

// #13852: the Devices page's hash-opened dialogs (add manual asset, add network
// asset, RMM import) belong to the Devices page. On a hosted list (a security
// page) or a pinned list (an organization's Devices tab) such a hash opens
// nothing and is left as it is.

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import EncryptionPage from '../security/EncryptionPage';
import OrgDevicesTab from '../organizations/record/OrgDevicesTab';

const fetchMock = vi.mocked(fetchWithAuth);
const ORG_A = 'org-a';

function serve() {
  const rows = [summary(1, { orgId: ORG_A, orgName: 'Alpha Org' })];
  return serveDeviceList(fetchMock, () => ({ rows, total: rows.length }), (url) => {
    if (url === '/devices/query/counts') return json({ counts: {}, evaluatedAt: new Date(0).toISOString() });
    return json({ data: [] });
  });
}

const HOSTS = [
  // `sizeKey`: the list's own page-size key, which every shared list writes to the hash on mount.
  { name: 'a hosted list (Encryption)', path: '/security/encryption', sizeKey: 'size', mount: () => render(<EncryptionPage />) },
  {
    name: 'a pinned list (organization Devices tab)',
    path: '/organizations/org-a',
    sizeKey: 'devices.size',
    mount: () => render(<OrgDevicesTab orgId={ORG_A} orgName="Alpha Org" />),
  },
];

beforeEach(() => {
  fetchMock.mockReset();
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({
    currentOrgId: null,
    allOrgs: true,
    error: null,
    organizationsLoaded: true,
    organizations: [{ id: ORG_A, name: 'Alpha Org' }],
  } as never);
});

describe.each(HOSTS)('$name', (host) => {
  it.each(['add-network-asset', 'add-manual-asset', 'import-definitions', 'import-values'])(
    '#%s opens no dialog and stays in the URL as it was',
    async (token) => {
      const hash = `#${token}`;
      window.history.replaceState(null, '', `${host.path}${hash}`);
      serve();
      host.mount();
      expect((await screen.findAllByText('host-1')).length).toBeGreaterThan(0);
      // Let every layout and passive effect (and any hash adoption) run.
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByTestId('rmm-import-wizard')).toBeNull();
      // The token is kept where it was; the only addition is the list's own page size.
      expect(window.location.hash).toBe(`${hash}&${host.sizeKey}=50`);
    },
  );
});
