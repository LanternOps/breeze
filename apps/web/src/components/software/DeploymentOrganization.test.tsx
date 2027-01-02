/** The deployments list and an open deployment say whose deployments they show. */
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const fleet = vi.hoisted(() => ({ active: false }));
vi.mock('./fleetDeployment/useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => ({ eligible: fleet.active, active: fleet.active }) }));
vi.mock('../../lib/api/softwareDeploymentRequests', () => ({
  listFleetRequests: vi.fn(async () => ({ data: [], pagination: { page: 1, limit: 20, total: 0 } })),
}));

import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import DeploymentList from './DeploymentList';
import DeploymentProgress from './DeploymentProgress';

const ACME = { id: 'org-1', name: 'Acme Dental' };
const BIRCH = { id: 'org-2', name: 'Birch Legal' };
const counts = { pending: 0, inProgress: 0, completed: 1, failed: 0, cancelled: 0, total: 1 };
const deployment = { id: 'dep-1', orgId: 'org-2', name: 'Chrome Rollout', scheduleType: 'immediate', createdAt: '2026-07-20T10:00:00Z', status: 'completed', counts };

const inHeader = (currentOrgId: string | null, organizations: unknown[]) =>
  useOrgStore.setState({ currentOrgId, allOrgs: currentOrgId === null, organizations, organizationsLoaded: true, organizationsFailure: null, error: null } as never);

beforeEach(() => {
  fleet.active = false;
  window.history.replaceState(null, '', '/software');
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => {
    const path = String(url);
    const body = path.includes('/results') ? { data: [], total: 0 }
      : path.includes('/dep-1') ? { data: deployment }
        : { data: [], pagination: { page: 1, limit: 20, total: 0 } };
    return new Response(JSON.stringify(body), { status: 200 });
  });
});

describe('The deployments list', () => {
  it('names the organization chosen in the header, and links to it', async () => {
    inHeader('org-1', [ACME, BIRCH]);
    render(<DeploymentList />);
    const link = await screen.findByRole('link', { name: 'Acme Dental' });
    expect(link).toHaveAttribute('href', '/organizations/org-1');
    expect(screen.getByTestId('deployment-organization')).toHaveTextContent('Organization: Acme Dental');
  });

  it('names the only organization when none is chosen', async () => {
    inHeader(null, [ACME]);
    render(<DeploymentList />);
    expect(await screen.findByRole('link', { name: 'Acme Dental' })).toBeInTheDocument();
  });

  it('names no single organization over the requests of all of them', async () => {
    fleet.active = true;
    inHeader(null, [ACME]);
    render(<DeploymentList />);
    await screen.findByTestId('deployment-list-empty');
    expect(screen.queryByTestId('deployment-organization')).toBeNull();
  });
});

describe('An open deployment', () => {
  it('names the organization it belongs to, whatever the header shows', async () => {
    inHeader('org-1', [ACME, BIRCH]);
    render(<DeploymentProgress deploymentId="dep-1" orgId="org-2" />);
    expect(await screen.findByRole('link', { name: 'Birch Legal' })).toHaveAttribute('href', '/organizations/org-2');
  });

  it('takes the name away when the organization is no longer among those the person sees', async () => {
    inHeader('org-1', [ACME, BIRCH]);
    render(<DeploymentProgress deploymentId="dep-1" orgId="org-2" />);
    expect(await screen.findByTestId('deployment-organization')).toHaveTextContent('Birch Legal');
    act(() => inHeader('org-1', [ACME]));
    // The list can change before the page listens to it, so the name goes away a moment later.
    await waitFor(() => expect(screen.queryByTestId('deployment-organization')).toBeNull());
    expect(screen.getByRole('heading', { name: 'Chrome Rollout' })).toBeInTheDocument();
  });
});
