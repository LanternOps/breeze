/** Devices chosen in the device list, the question about the organization and the wizard's steps, together and unmocked. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

const fleet = vi.hoisted(() => ({ value: { eligible: false, active: false, pending: false } }));
vi.mock('./fleetDeployment/useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => fleet.value }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  waitForPendingRefresh: async () => {},
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import SoftwareCatalog from './SoftwareCatalog';

const [HERE, THERE] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
const fetchMock = vi.mocked(fetchWithAuth);

beforeEach(() => {
  vi.clearAllMocks();
  useOrgStore.setState({
    currentOrgId: null, allOrgs: true, organizationsLoaded: true, organizationsFailure: null, error: null,
    organizations: [{ id: 'org-1', name: 'Acme Dental' }, { id: 'org-2', name: 'Birch Legal' }],
  } as never);
  fetchMock.mockImplementation(async (url) => {
    const path = String(url);
    const body = path.startsWith('/devices/options?')
      ? {
        data: [{ id: HERE, hostname: 'host-here', displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null }],
        page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
      }
      : /^\/software\/catalog(\?|$)/.test(path)
        ? { data: [{ id: 'cat-9', orgId: null, partnerId: 'p-1', name: 'Chrome', vendor: 'Google', category: 'browser' }], pagination: { total: 1 }, categories: [] }
        : path.endsWith('/versions') ? { data: [{ id: 'ver-1', version: '1.0', isLatest: true }] }
          : path === '/software/deployments' ? { data: { id: 'dep-1' }, deployments: [{ id: 'dep-1' }] }
            : { data: [] };
    return new Response(JSON.stringify(body), { status: 200 });
  });
});

it.each([['without', false], ['with', true]])('a person %s fleet mode deploys to the chosen devices of the chosen organization', async (_name, active) => {
  fleet.value = { eligible: active, active, pending: false };
  window.history.replaceState(null, '', `/software#deploy=${HERE},${THERE}`);
  render(<SoftwareCatalog />);
  const ask = await screen.findByTestId('deployment-needs-org');
  expect(ask).toHaveTextContent('Of the devices you selected');
  fireEvent.change(screen.getByTestId('deployment-needs-org-select'), { target: { value: 'org-1' } });
  fleet.value = { eligible: active, active: false, pending: false };
  fireEvent.click(screen.getByTestId('deployment-needs-org-continue'));

  await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
  expect(useOrgStore.getState().currentOrgId).toBe('org-1');
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  expect(await screen.findByTestId('deployment-preselect-not-found')).toHaveTextContent('1 preselected device was left out');
  expect(screen.getByRole('button', { name: 'Remove host-here' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  fireEvent.click(screen.getByRole('button', { name: 'Create Deployment' }));
  await waitFor(() => {
    const sent = fetchMock.mock.calls.find(([url]) => url === '/software/deployments');
    expect(JSON.parse(String(sent?.[1]?.body)).targetIds).toEqual([HERE]);
  });
});
