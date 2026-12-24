import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fleet: { eligible: true, active: true }, list: vi.fn() }));

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./fleetDeployment/useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => h.fleet }));
vi.mock('../../lib/api/softwareDeploymentRequests', () => ({
  listFleetRequests: (...args: unknown[]) => h.list(...args),
}));

import { useOrgStore } from '../../stores/orgStore';
import DeploymentList from './DeploymentList';
import { fetchWithAuth } from '../../stores/auth';

// These read for one organization, which is known.
beforeEach(() => useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false } as never));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown): Response =>
  ({ ok: true, status: 200, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const counts = { pending: 0, inProgress: 0, completed: 1, failed: 0, cancelled: 0, total: 1 };

beforeEach(() => {
  vi.clearAllMocks();
  h.fleet = { eligible: true, active: false };
  window.history.replaceState(null, '', '/software');
});

const runnerZone = process.env.TZ;
afterEach(() => {
  if (runnerZone === undefined) delete process.env.TZ;
  else process.env.TZ = runnerZone;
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
    const link = screen.getByRole('link', { name: 'Zoom latest' });
    expect(link).toHaveAttribute('href', '/software#fleet-request=r1');
    fireEvent.click(link);
    expect(onSelectFleetRequest).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['America/Los_Angeles', '2026-07-20T07:00:00.000Z', '2026-07-21T07:00:00.000Z'],
    ['Asia/Tokyo', '2026-07-19T15:00:00.000Z', '2026-07-20T15:00:00.000Z'],
  ])('filters the fleet requests on the server too, with the whole chosen day: %s', async (zone, createdFrom, createdBefore) => {
    process.env.TZ = zone;
    h.fleet = { eligible: true, active: true };
    const row = (id: string) => ({ requestId: id, name: id, createdAt: '2026-07-20T10:00:00Z', createdBy: null, organizationCount: 1, deviceCount: 1, status: 'failed' });
    h.list.mockImplementation(async (_page: number, _limit: number, filters: Record<string, string>) =>
      filters.status
        ? { data: [row('found')], pagination: { page: 1, limit: 20, total: 7 } }
        : { data: [row('any')], pagination: { page: 1, limit: 20, total: 90 } });
    const { container } = render(<DeploymentList />);
    await screen.findByTestId('fleet-request-row-any');
    expect(h.list).toHaveBeenLastCalledWith(1, 20, {});
    for (const input of container.querySelectorAll('input[type="date"]')) fireEvent.change(input, { target: { value: '2026-07-20' } });
    fireEvent.change(screen.getByTestId('deployment-status-filter'), { target: { value: 'failed' } });
    await screen.findByTestId('fleet-request-row-found');
    expect(h.list).toHaveBeenLastCalledWith(1, 20, { status: 'failed', createdFrom, createdBefore });
    expect(screen.getByTestId('deployment-list-count')).toHaveTextContent('7 fleet requests found');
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
    fireEvent.click(await screen.findByTestId('deployment-list-error-retry'));
    expect(await screen.findByTestId('deployment-list-empty')).toHaveTextContent('No fleet requests yet');
  });
});
