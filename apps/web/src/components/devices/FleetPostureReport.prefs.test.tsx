import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LIST_ID_PATTERN } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary } from './list/deviceListTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { showToast } from '../shared/Toast';

// The drill-down's preference save, unmocked: the request goes out through
// `saveListPreferences` and the fake server validates the list id as the API
// does (`PATCH /users/me/preferences/lists/:listId`).

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import FleetPostureReport from './FleetPostureReport';

const fetchMock = vi.mocked(fetchWithAuth);
const ORG = 'aaaaaaaa-0000-4000-8000-000000000001';
const PREFS_PATH = '/users/me/preferences/lists/';
const totals = {
  totalDevices: 2, neverScanned: 0, stale: 0, scannedNoneDetected: 0, detectedDevices: 2, freshDetectedDevices: 2,
};

function serve() {
  const rows = [summary(1, {
    orgId: ORG, orgName: 'Alpha Org',
    projections: { managementPosture: { detected: true, status: 'active', version: '1.0', scannedAt: null } },
  })];
  return serveDeviceList(fetchMock, () => ({ rows, total: rows.length }), (url, body) => {
    if (url.startsWith(PREFS_PATH)) {
      const listId = decodeURIComponent(url.slice(PREFS_PATH.length));
      return LIST_ID_PATTERN.test(listId) ? json({ data: body }) : json({ error: 'Invalid list id' }, 400);
    }
    if (url.startsWith('/devices/management-posture/summary')) {
      const category = new URLSearchParams(url.split('?')[1]).get('category') ?? 'rmm';
      return json({
        data: {
          category, stalenessDays: 7, totals,
          orgs: [{ orgId: ORG, ...totals, products: [{ product: 'Datto RMM', status: 'active', deviceCount: 2, freshDeviceCount: 2 }] }],
        },
      });
    }
    return json({ data: [] });
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(showToast).mockReset();
  window.history.replaceState(null, '', '/devices/posture');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: ORG, name: 'Alpha Org' }] } as never);
});

describe('FleetPostureReport drill-down preferences', () => {
  it('saves a sort under the lowercase list id, and the server takes it', async () => {
    const server = serve();
    render(<FleetPostureReport />);
    fireEvent.click((await screen.findAllByTestId('posture-product-row'))[0]!);
    const table = await screen.findByTestId('posture-drilldown-list-table');
    const header = within(table).getByRole('columnheader', { name: /^Detected version/ });
    fireEvent.click(within(header).getByRole('button'));

    await waitFor(() => expect(server.calls.some((c) => c.url.startsWith(PREFS_PATH))).toBe(true), { timeout: 3_000 });
    const saves = server.calls.filter((c) => c.url.startsWith(PREFS_PATH));
    expect(saves.map((c) => c.url)).toEqual([`${PREFS_PATH}devices.fleet-posture`]);
    expect(saves[0]!.body).toMatchObject({ sort: { key: 'managementPosture.version', dir: 'asc' } });
    // Control for the server above: the save was not refused.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(vi.mocked(showToast).mock.calls.filter(([arg]) => (arg as { type?: string }).type === 'error')).toEqual([]);
  });
});
