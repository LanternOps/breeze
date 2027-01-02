import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ getFleetRequest: vi.fn() }));
vi.mock('../../../lib/api/softwareDeploymentRequests', () => api);
vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: { getState: () => ({ tokens: null }) },
}));
vi.mock('./useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => ({ eligible: false, active: false }) }));
vi.mock('../../shared/EntityLink', () => ({
  EntityLink: ({ name }: { name: string }) => <a data-testid="org-record-link">{name}</a>,
}));

import FleetRequestView from './FleetRequestView';

const DETAIL = {
  requestId: 'r1',
  name: 'Zoom latest',
  organizations: [
    { orgId: 'o1', orgName: 'Acme', deployments: [{ id: 'd1', name: 'Zoom latest', status: 'completed' }, { id: 'd2', name: 'Zoom latest', status: 'failed' }] },
    { orgId: 'o2', orgName: 'Globex', deployments: [{ id: 'd3', name: 'Zoom latest', status: 'in_progress' }] },
  ],
};

describe('FleetRequestView', () => {
  beforeEach(() => vi.clearAllMocks());

  it('renders per-organization sections with a link and each deployment status', async () => {
    api.getFleetRequest.mockResolvedValue(DETAIL);
    const onSelect = vi.fn();
    render(<FleetRequestView requestId="r1" onBack={() => undefined} onSelectDeployment={onSelect} />);
    expect(await screen.findByTestId('fleet-request-org-o1')).toBeInTheDocument();
    expect(screen.getAllByTestId('org-record-link')).toHaveLength(2);
    expect(screen.getByTestId('fleet-request-deployment-d1')).toHaveTextContent('Completed');
    expect(screen.getByTestId('fleet-request-deployment-d2')).toHaveTextContent('Failed');
    expect(screen.getByTestId('fleet-request-deployment-d3')).toHaveTextContent('In progress');
    fireEvent.click(screen.getByTestId('fleet-request-deployment-d3'));
    // With its organization: the deployment can only be read in it.
    expect(onSelect).toHaveBeenCalledWith('d3', 'o2');
  });

  it('says so when the request is not found, and offers a retry on a failed read', async () => {
    api.getFleetRequest.mockResolvedValueOnce(null);
    const { unmount } = render(<FleetRequestView requestId="r1" onBack={() => undefined} />);
    expect(await screen.findByTestId('fleet-request-missing')).toBeInTheDocument();
    unmount();
    api.getFleetRequest.mockRejectedValueOnce(new Error('x')).mockResolvedValueOnce(DETAIL);
    render(<FleetRequestView requestId="r1" onBack={() => undefined} />);
    fireEvent.click(await screen.findByTestId('fleet-request-retry'));
    await waitFor(() => expect(screen.getByTestId('fleet-request-org-o1')).toBeInTheDocument());
  });
});
