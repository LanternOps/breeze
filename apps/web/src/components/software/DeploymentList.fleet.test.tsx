import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fleet: { eligible: true, active: true }, list: vi.fn() }));

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./fleetDeployment/useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => h.fleet }));
vi.mock('../../lib/api/softwareDeploymentRequests', () => ({
  listFleetRequests: (...args: unknown[]) => h.list(...args),
}));

import DeploymentList from './DeploymentList';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown): Response =>
  ({ ok: true, status: 200, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const counts = { pending: 0, inProgress: 0, completed: 1, failed: 0, cancelled: 0, total: 1 };

beforeEach(() => {
  vi.clearAllMocks();
  h.fleet = { eligible: true, active: false };
});

describe('DeploymentList fleet chip and fleet view', () => {
  it('in an organization, a row with requestId shows a chip linking to the request', async () => {
    fetchMock.mockResolvedValue(
      json({
        data: [
          { id: 'dep-1', orgId: 'o1', name: 'Zoom', scheduleType: 'immediate', createdAt: '2026-07-20T10:00:00Z', status: 'completed', counts, requestId: 'req 1' },
          { id: 'dep-2', orgId: 'o1', name: 'Other', scheduleType: 'immediate', createdAt: '2026-07-20T10:00:00Z', status: 'completed', counts, requestId: null },
        ],
        pagination: { page: 1, limit: 20, total: 2 },
      }),
    );
    const onSelectFleetRequest = vi.fn();
    render(<DeploymentList onSelectFleetRequest={onSelectFleetRequest} />);
    const chip = await screen.findByTestId('deployment-fleet-chip');
    expect(screen.getAllByTestId('deployment-fleet-chip')).toHaveLength(1);
    expect(chip).toHaveAttribute('href', '/software#fleet-request=req%201');
    fireEvent.click(chip);
    expect(onSelectFleetRequest).toHaveBeenCalledWith('req 1');
  });

  it('in the all-organizations view a full-access partner sees one row per fleet request', async () => {
    h.fleet = { eligible: true, active: true };
    h.list.mockResolvedValue({
      data: [{ requestId: 'r1', name: 'Zoom latest', createdAt: '2026-07-20T10:00:00Z', createdBy: null, organizationCount: 3, deviceCount: 42, status: 'in_progress' }],
      pagination: { page: 1, limit: 20, total: 1 },
    });
    const onSelectFleetRequest = vi.fn();
    render(<DeploymentList onSelectFleetRequest={onSelectFleetRequest} />);
    const row = await screen.findByTestId('fleet-request-row-r1');
    expect(row).toHaveTextContent('Zoom latest');
    expect(row).toHaveTextContent('3');
    expect(row).toHaveTextContent('42');
    expect(row).toHaveTextContent('In progress');
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(row);
    expect(onSelectFleetRequest).toHaveBeenCalledWith('r1');
  });

  it('includes the whole of both chosen days for the fleet requests too', async () => {
    h.fleet = { eligible: true, active: true };
    const at = (day: number, hour: number, minute = 0) => new Date(2026, 6, day, hour, minute).toISOString();
    const request = (requestId: string, createdAt: string) => ({ requestId, name: requestId, createdAt, createdBy: null, organizationCount: 1, deviceCount: 1, status: 'completed' });
    h.list.mockResolvedValue({
      data: [request('before', at(19, 23, 59)), request('first', at(20, 0)), request('last', at(20, 23, 59)), request('after', at(21, 0))],
      pagination: { page: 1, limit: 20, total: 4 },
    });
    const { container } = render(<DeploymentList />);
    await screen.findByTestId('fleet-request-row-first');
    for (const input of container.querySelectorAll('input[type="date"]')) fireEvent.change(input, { target: { value: '2026-07-20' } });
    expect(screen.getAllByTestId(/^fleet-request-row-/).map((row) => row.dataset.testid)).toEqual(['fleet-request-row-first', 'fleet-request-row-last']);
  });

  it('a user without full access keeps the existing deployments list in the all-organizations view', async () => {
    h.fleet = { eligible: false, active: false };
    fetchMock.mockResolvedValue(json({ data: [], pagination: { page: 1, limit: 20, total: 0 } }));
    render(<DeploymentList />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/software/deployments?')));
    expect(h.list).not.toHaveBeenCalled();
  });

  it('shows an error with a retry when the fleet request list cannot be read', async () => {
    h.fleet = { eligible: true, active: true };
    h.list.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ data: [], pagination: { page: 1, limit: 20, total: 0 } });
    render(<DeploymentList />);
    fireEvent.click(await screen.findByTestId('deployment-list-retry'));
    expect(await screen.findByTestId('deployment-list-empty')).toHaveTextContent('No fleet requests yet');
  });
});
