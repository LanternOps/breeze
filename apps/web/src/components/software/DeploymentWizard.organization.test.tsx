/** With every organization in view and no fleet mode, the wizard asks for the organization before anything else. */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fleet = vi.hoisted(() => ({ value: { eligible: false, active: false, pending: false } }));
vi.mock('./fleetDeployment/useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => fleet.value }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  waitForPendingRefresh: vi.fn(async () => {}),
}));
vi.mock('../filters/DeviceTargetSelector', () => ({ DeviceTargetSelector: () => null }));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
const navigateTo = vi.hoisted(() => vi.fn(async () => 'soft'));
vi.mock('../../lib/navigation', () => ({ navigateTo }));

import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import DeploymentWizard from './DeploymentWizard';

const ORGS = Array.from({ length: 9 }, (_, i) => ({ id: `org-${i + 1}`, name: `Org ${i + 1}` }));
const fetchMock = vi.mocked(fetchWithAuth);
const reads = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url === '/software/catalog');

const store = (change: Partial<Omit<ReturnType<typeof useOrgStore.getState>, 'organizations'>> & { organizations?: { id: string; name: string }[] }) => useOrgStore.setState({
  currentOrgId: null, allOrgs: true, organizations: ORGS, organizationsLoaded: true, organizationsFailure: null, error: null, ...change,
} as never);

beforeEach(() => {
  vi.clearAllMocks();
  fleet.value = { eligible: false, active: false, pending: false };
  window.history.replaceState(null, '', '/software');
  store({});
  fetchMock.mockImplementation(async (url) => {
    const path = String(url);
    const body = path === '/software/catalog' ? { data: [{ id: 'cat-9', name: 'Chrome', vendor: 'Google', category: 'browser' }] }
      : path === '/software/catalog/cat-9/versions' ? { data: [{ id: 'ver-1', version: '1.0', isLatest: true }] }
        : { data: [] };
    return new Response(JSON.stringify(body), { status: 200 });
  });
});

describe('Deploying with all organizations in view', () => {
  it('asks for the organization in place of the steps', async () => {
    render(<DeploymentWizard initialCatalogId="cat-9" />);
    const ask = await screen.findByTestId('deployment-needs-org');
    expect(ask).toHaveTextContent('A deployment goes to one organization.');
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
    expect(reads()).toEqual([]);
    // Every organization is there, not only the first ones.
    expect(within(ask).getByRole('option', { name: 'Org 9' })).toBeInTheDocument();
    expect(within(ask).getByRole('button', { name: 'Continue' })).toBeDisabled();
  });

  it('goes on in place with the chosen organization, and keeps the package it was opened for', async () => {
    const onOrganizationChosen = vi.fn();
    render(<DeploymentWizard initialCatalogId="cat-9" onOrganizationChosen={onOrganizationChosen} />);
    fireEvent.change(await screen.findByLabelText('Organization'), { target: { value: 'org-9' } });
    expect(useOrgStore.getState().currentOrgId).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    await waitFor(() => expect(screen.getAllByText('Chrome').length).toBeGreaterThan(0));
    expect(useOrgStore.getState().currentOrgId).toBe('org-9');
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
    expect(navigateTo).not.toHaveBeenCalled();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Switched to Org 9' }));
    expect(onOrganizationChosen).toHaveBeenCalledTimes(1);
  });

  it('does not ask in fleet mode, with one organization, or before it knows the mode', async () => {
    fleet.value = { eligible: true, active: true, pending: false };
    const first = render(<DeploymentWizard />);
    await screen.findByRole('button', { name: 'Next' });
    expect(screen.queryByTestId('deployment-needs-org')).toBeNull();
    first.unmount();

    fleet.value = { eligible: false, active: false, pending: true };
    const second = render(<DeploymentWizard />);
    expect(screen.queryByTestId('deployment-needs-org')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
    second.unmount();

    fleet.value = { eligible: false, active: false, pending: false };
    store({ organizations: ORGS.slice(0, 1) });
    render(<DeploymentWizard />);
    await screen.findByRole('button', { name: 'Next' });
    expect(screen.queryByTestId('deployment-needs-org')).toBeNull();
  });

  it('says so when the organizations could not be read', async () => {
    store({ organizations: [], organizationsLoaded: false, organizationsFailure: 'failed', error: 'Failed to fetch organizations' });
    render(<DeploymentWizard />);
    expect(await screen.findByTestId('org-load-failed-state')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
  });

  it('says before and after the choice that devices of other organizations are left out', async () => {
    const [HERE, THERE] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      if (!String(url).startsWith('/devices/options?')) return answer(url, init);
      // The server names only the ids of the asked organization.
      const data = [{ id: HERE, hostname: 'host-here', displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null }];
      return new Response(JSON.stringify({ data, page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } }), { status: 200 });
    });
    render(<DeploymentWizard initialCatalogId="cat-9" initialDeviceIds={[HERE, THERE]} />);
    expect(await screen.findByTestId('deployment-needs-org')).toHaveTextContent('Of the devices you selected, only those of this organization stay selected.');
    fireEvent.change(screen.getByLabelText('Organization'), { target: { value: 'org-9' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByTestId('deployment-preselect-not-found')).toHaveTextContent(
      /^1 preselected device was left out: it was not found in this organization\.$/,
    );
    expect(screen.getByRole('button', { name: 'Remove host-here' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create Deployment' }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => url === '/software/deployments');
      expect(JSON.parse(String(call?.[1]?.body)).targetIds).toEqual([HERE]);
    });
  });

  it('says that there is no organization to choose', async () => {
    store({ organizations: [] });
    render(<DeploymentWizard />);
    expect(await screen.findByTestId('deployment-needs-org')).toHaveTextContent('No organizations available');
    expect(screen.queryByText(/Choose it before/)).toBeNull();
  });

  it('asks a person with fleet mode too when devices were chosen, so that they are not lost', async () => {
    fleet.value = { eligible: true, active: true, pending: false };
    render(<DeploymentWizard initialDeviceIds={['11111111-1111-4111-8111-111111111111']} />);
    expect(await screen.findByTestId('deployment-needs-org')).toHaveTextContent('Of the devices you selected');
  });

  it('keeps the chosen devices of a person with fleet mode and one organization', async () => {
    fleet.value = { eligible: true, active: true, pending: false };
    store({ organizations: ORGS.slice(0, 1) });
    render(<DeploymentWizard initialCatalogId="cat-9" initialDeviceIds={['11111111-1111-4111-8111-111111111111']} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('includeIds=11111111-1111-4111-8111-111111111111'))).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    // The step with devices, not the one with partner-wide groups.
    expect(screen.getByTestId('deployment-chosen-devices')).toHaveTextContent('1 device');
  });

  it('offers only the owner of a package that belongs to one organization, and says why', async () => {
    render(<DeploymentWizard initialCatalogId="cat-9" initialCatalogName="Chrome" initialCatalogOrgId="org-3" />);
    const ask = await screen.findByTestId('deployment-needs-org');
    expect(ask).toHaveTextContent('Chrome belongs to Org 3, so it can be deployed only there.');
    expect(within(ask).getByLabelText('Organization')).toHaveValue('org-3');
    expect(within(ask).queryByRole('option', { name: 'Org 1' })).toBeNull();
    fireEvent.click(within(ask).getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(useOrgStore.getState().currentOrgId).toBe('org-3'));
  });
});
