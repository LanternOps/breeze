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

import { showToast } from '../shared/Toast';
import DeploymentWizard from './DeploymentWizard';
import { fetchWithAuth } from '../../stores/auth';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { DEVICE_A, next, openConfigure, ORG, reply, serveWizard } from './DeploymentWizard.trueSteps.testkit';

const fetchMock = vi.mocked(fetchWithAuth);

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(showToast).mockReset();
  h.fleet = { eligible: false, active: false };
  h.scope = { ready: true, status: 'resolved', scope: 'org', orgId: ORG, org: { id: ORG, name: 'Acme' }, error: null };
});

const verdict = (groupId: string, execution: Record<string, unknown>) => ({ groupId, execution: { source: 'members', ...execution } });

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
    await waitFor(() => expect(targets).toHaveTextContent('At least 41 devices right now'));
    expect(targets).toHaveTextContent('Device membership is resolved when the deployment is created.');
  });

  it('gives an upper bound for several groups, whose members can overlap', async () => {
    serveWizard(fetchMock, (url) =>
      url === '/groups/execution-verdicts' ? reply({ data: [verdict('g1', { memberCount: 4 }), verdict('g2', { memberCount: 3 })] }) : undefined);
    const targets = await reviewAdvanced({ type: 'groups', groupIds: ['g1', 'g2'] });
    expect(targets).toHaveTextContent('2 groups');
    await waitFor(() => expect(targets).toHaveTextContent('Up to 7 devices right now'));
  });

  it('counts what the server would run on: nothing of a refused group, the admitted devices of a reviewed one', async () => {
    serveWizard(fetchMock, (url) =>
      url === '/groups/execution-verdicts'
        ? reply({ data: [verdict('g1', { source: 'refused', memberCount: 9 }), verdict('g2', { source: 'admissions', memberCount: 8, admitted: 2 })] })
        : undefined);
    const targets = await reviewAdvanced({ type: 'groups', groupIds: ['g1', 'g2'] });
    await waitFor(() => expect(targets).toHaveTextContent('Up to 2 devices right now'));
  });

  it('gives what a filter matches as an upper bound: the server can still refuse the filter', async () => {
    serveWizard(fetchMock, (url) => (url.startsWith('/filters/preview') ? reply({ data: { totalCount: 5, devices: [] } }) : undefined));
    const targets = await reviewAdvanced({ type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] } });
    await waitFor(() => expect(targets).toHaveTextContent('Up to 5 devices right now'));
  });

  it('says so when the devices could not be counted, and counts again on Retry', async () => {
    let refuse = true;
    serveWizard(fetchMock, (url) => {
      if (url !== '/groups/execution-verdicts') return undefined;
      return refuse ? reply({ error: 'no' }, 500) : reply({ data: [verdict('g1', { memberCount: 1 })] });
    });
    const targets = await reviewAdvanced({ type: 'groups', groupIds: ['g1'] });
    await waitFor(() => expect(targets).toHaveTextContent('The devices could not be counted.'));
    refuse = false;
    fireEvent.click(screen.getByTestId('deployment-device-count-retry'));
    await waitFor(() => expect(targets).toHaveTextContent('About 1 device right now'));
  });

  it.each([
    ['one deployment', { data: { id: 'dep-1' } }, 'Deployment created. It starts at '],
    ['a deployment split per platform', { data: { id: 'dep-1' }, deployments: [{ id: 'dep-1' }, { id: 'dep-2' }] }, '2 deployments created. They start at '],
  ])('a scheduled start is told as created, with its time: %s', async (_name, answer, message) => {
    serveWizard(fetchMock, (url, init) => (url === '/software/deployments' && init?.method === 'POST' ? reply(answer) : undefined));
    await openConfigure();
    fireEvent.click(screen.getByRole('radio', { name: /Schedule/ }));
    fireEvent.change(document.querySelector('input[type="datetime-local"]')!, { target: { value: '2099-05-04T03:00' } });
    next();
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      message: `${message}${formatDateTime(new Date('2099-05-04T03:00'))}.`, type: 'success',
    }));
  });

  it('an immediate deployment is told as started', async () => {
    serveWizard(fetchMock);
    await openConfigure();
    next();
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ message: 'Deployment started', type: 'success' }));
  });
});

describe('words of the wizard', () => {
  it('says organization, not customer, and offers groups only where they can be chosen', async () => {
    serveWizard(fetchMock);
    render(<DeploymentWizard initialCatalogId="cat-a" initialDeviceIds={[DEVICE_A]} />);
    await waitFor(() => expect(screen.getAllByText('Alpha App').length).toBeGreaterThan(1));
    next();
    // The device list of this step has no groups; Advanced has.
    expect(screen.getByText('Select devices for deployment.')).toBeInTheDocument();
    expect(screen.getByText(/to deploy to a group, choose Advanced/i)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/Selecting a group/);
    next();
    next();
    expect(screen.getByTestId('deployment-review-organization')).toHaveTextContent('Acme');
    expect(document.body).toHaveTextContent('All selected targets belong to this organization.');
    expect(document.body).not.toHaveTextContent(/customer/i);
  });

  it('asks for an organization when all of them are in view', async () => {
    h.scope = { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null };
    serveWizard(fetchMock);
    render(<DeploymentWizard />);
    const notice = await screen.findByTestId('deployment-all-orgs-notice');
    expect(notice).toHaveTextContent('Pick an organization');
    expect(notice).not.toHaveTextContent(/customer/i);
  });
});
