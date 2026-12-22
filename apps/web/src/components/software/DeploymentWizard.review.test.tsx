import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The last step says what the deployment does: when it starts and how many devices it covers.

const h = vi.hoisted(() => ({
  fleet: { eligible: false, active: false },
  scope: {} as Record<string, unknown>,
  target: {} as Record<string, unknown>,
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: { getState: () => ({ tokens: null }) },
}));
vi.mock('./fleetDeployment/useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => h.fleet }));
vi.mock('../../hooks/useOrgScope', () => ({ useOrgScope: () => h.scope }));
vi.mock('../filters/DeviceTargetSelector', () => ({
  DeviceTargetSelector: (props: { onChange: (v: unknown) => void; onCanSubmitChange?: (v: boolean) => void }) => (
    <button type="button" data-testid="pick-target" onClick={() => { props.onCanSubmitChange?.(true); props.onChange(h.target); }}>
      pick
    </button>
  ),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../shared/ScopeBadge', () => ({ ScopeBadge: () => null }));

import DeploymentWizard from './DeploymentWizard';
import { fetchWithAuth } from '../../stores/auth';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { next, openConfigure, ORG, reply, serveWizard } from './DeploymentWizard.trueSteps.testkit';

const fetchMock = vi.mocked(fetchWithAuth);

beforeEach(() => {
  fetchMock.mockReset();
  h.fleet = { eligible: false, active: false };
  h.scope = { ready: true, status: 'resolved', scope: 'org', orgId: ORG, org: { id: ORG, name: 'Acme' }, error: null };
});

async function reviewAdvanced(target: Record<string, unknown>) {
  h.target = target;
  render(<DeploymentWizard initialCatalogId="cat-a" />);
  await waitFor(() => expect(screen.getAllByText('Alpha App').length).toBeGreaterThan(1));
  next();
  fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
  fireEvent.click(screen.getByTestId('pick-target'));
  next();
  next();
  return screen.findByTestId('deployment-review-targets');
}

describe('DeploymentWizard review step', () => {
  it('says that an immediate deployment starts when it is created, and nothing about approvals, notifications or a change window', async () => {
    serveWizard(fetchMock);
    await openConfigure();
    expect(screen.queryByText(/approved/i)).toBeNull();
    next();
    expect(screen.getByTestId('deployment-review-schedule')).toHaveTextContent('Starts as soon as the deployment is created.');
    expect(screen.queryByText(/approval/i)).toBeNull();
    expect(screen.queryByText(/change window/i)).toBeNull();
    expect(screen.queryByText(/notifications enabled/i)).toBeNull();
    expect(screen.getByTestId('deployment-review-targets')).toHaveTextContent('2 devices');
  });

  it('says when a scheduled deployment starts', async () => {
    serveWizard(fetchMock);
    const { container } = await openConfigure();
    fireEvent.click(screen.getByRole('radio', { name: /Schedule for later/ }));
    fireEvent.change(container.querySelector('input[type="datetime-local"]')!, { target: { value: '2027-03-04T21:30' } });
    next();
    expect(screen.getByTestId('deployment-review-schedule')).toHaveTextContent(`Starts at ${formatDateTime(new Date('2027-03-04T21:30'))}.`);
  });

  it('counts all devices of the organization', async () => {
    serveWizard(fetchMock);
    const targets = await reviewAdvanced({ type: 'all' });
    await waitFor(() => expect(targets).toHaveTextContent('About 41 devices right now'));
    expect(targets).toHaveTextContent('Device membership is resolved when the deployment is created.');
  });

  it('gives an upper bound for several groups, whose members can overlap', async () => {
    serveWizard(fetchMock, (url) =>
      url.startsWith('/device-groups') ? reply({ data: [{ id: 'g1', deviceCount: 4 }, { id: 'g2', deviceCount: 3 }, { id: 'g3', deviceCount: 9 }] }) : undefined);
    const targets = await reviewAdvanced({ type: 'groups', groupIds: ['g1', 'g2'] });
    expect(targets).toHaveTextContent('2 groups');
    await waitFor(() => expect(targets).toHaveTextContent('Up to 7 devices right now'));
  });

  it('counts the devices a filter matches', async () => {
    serveWizard(fetchMock, (url) => (url.startsWith('/filters/preview') ? reply({ data: { totalCount: 5, devices: [] } }) : undefined));
    const targets = await reviewAdvanced({ type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] } });
    await waitFor(() => expect(targets).toHaveTextContent('About 5 devices right now'));
  });

  it('says so when the devices could not be counted, and counts again on Retry', async () => {
    let refuse = true;
    serveWizard(fetchMock, (url) => {
      if (!url.startsWith('/device-groups')) return undefined;
      return refuse ? reply({ error: 'no' }, 500) : reply({ data: [{ id: 'g1', deviceCount: 1 }] });
    });
    const targets = await reviewAdvanced({ type: 'groups', groupIds: ['g1'] });
    await waitFor(() => expect(targets).toHaveTextContent('The devices could not be counted.'));
    refuse = false;
    fireEvent.click(screen.getByTestId('deployment-device-count-retry'));
    await waitFor(() => expect(targets).toHaveTextContent('About 1 device right now'));
  });
});
