import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The last step says what the deployment does: when it starts and how many devices it covers.

const h = vi.hoisted(() => ({
  fleet: { eligible: false, active: false },
  scope: {} as Record<string, unknown>,
  target: {} as Record<string, unknown>,
}));
// The device list has its own suite: DeploymentWizard.deviceList.test.tsx.
vi.mock('../devices/list/DeviceListView', () => ({ DeviceListView: () => null }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: { getState: () => ({ tokens: null }) },
}));
vi.mock('./fleetDeployment/useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => h.fleet }));
vi.mock('../../hooks/useOrgScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/useOrgScope')>()),
  useOrgScope: () => h.scope,
}));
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
import { DEVICE_A, next, openConfigure, ORG, reply, sentDeployment, serveWizard } from './DeploymentWizard.trueSteps.testkit';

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

  // #16058: the refusal is recorded as a Failed deployment, so the wizard must not go on as if nothing was created.
  it('shows a deployment that was recorded as failed, with a link to it', async () => {
    const unfinished = vi.fn();
    const view = vi.fn();
    const why = 'No target device runs a new enough agent. Update the agent to 0.125.0 or newer.';
    serveWizard(fetchMock, (url, init) =>
      url === '/software/deployments' && init?.method === 'POST'
        ? reply({ data: { id: 'dep-failed', status: 'failed', message: why } })
        : undefined);
    render(<DeploymentWizard initialCatalogId="cat-a" initialDeviceIds={[DEVICE_A]} onUnfinishedChange={unfinished} onViewDeployment={view} />);
    await waitFor(() => expect(screen.getAllByText('Alpha App').length).toBeGreaterThan(1));
    next();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
    next();
    next();
    fireEvent.click(screen.getByRole('button', { name: 'Create Deployment' }));

    expect(await screen.findByTestId('deployment-failure-reason')).toHaveTextContent(why);
    expect(screen.getByRole('heading', { name: 'Deployment failed' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Deployment Created' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create Deployment' })).toBeNull();
    // Closing no longer asks whether to discard something that "has not been created".
    expect(unfinished).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByTestId('view-deployment-button'));
    expect(view).toHaveBeenCalledWith('dep-failed');
    expect(showToast).toHaveBeenCalledWith({ message: why, type: 'error' });
  });

  it('stays on the review when the failure recorded no deployment', async () => {
    serveWizard(fetchMock, (url, init) =>
      url === '/software/deployments' && init?.method === 'POST' ? reply({ data: { status: 'failed', message: 'Not now' } }) : undefined);
    await openConfigure();
    next();
    fireEvent.click(screen.getByRole('button', { name: 'Create Deployment' }));
    expect(await screen.findByText('Not now')).toBeInTheDocument();
    expect(screen.queryByTestId('deployment-failure-reason')).toBeNull();
    expect(screen.getByRole('button', { name: 'Create Deployment' })).toBeEnabled();
  });

  it('says when a scheduled deployment starts', async () => {
    serveWizard(fetchMock);
    const { container } = await openConfigure();
    fireEvent.click(screen.getByRole('radio', { name: /Schedule for later/ }));
    fireEvent.change(container.querySelector('input[type="datetime-local"]')!, { target: { value: '2099-03-04T21:30' } });
    next();
    expect(screen.getByTestId('deployment-review-schedule')).toHaveTextContent(`Starts at ${formatDateTime(new Date('2099-03-04T21:30'))}.`);
  });

  it('shows the forced reinstall when it is on, and does not keep it for the next deployment', async () => {
    serveWizard(fetchMock);
    await openConfigure();
    next();
    expect(screen.queryByTestId('deployment-review-force-reinstall')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Reinstall even if already present/ }));
    next();
    expect(screen.getByTestId('deployment-review-force-reinstall')).toHaveTextContent('Reinstall even if already present');
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    fireEvent.click(await screen.findByRole('button', { name: 'Start New Deployment' }));
    expect(sentDeployment(fetchMock)).toMatchObject({ options: { forceReinstall: true } });

    fetchMock.mockClear();
    next();
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    h.target = { type: 'all' };
    fireEvent.click(screen.getByTestId('pick-target'));
    next();
    expect(screen.getByRole('checkbox', { name: /Reinstall even if already present/ })).not.toBeChecked();
    next();
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    await waitFor(() => expect(sentDeployment(fetchMock)).not.toBeNull());
    expect(sentDeployment(fetchMock)).not.toHaveProperty('options');
  });

  it('names the devices that were chosen', async () => {
    serveWizard(fetchMock);
    await openConfigure();
    next();
    expect(within(screen.getByTestId('deployment-review-chosen')).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['pc-a', 'pc-b']);
  });

  it('names devices chosen in advanced targeting, and leaves out those that are gone', async () => {
    serveWizard(fetchMock);
    const targets = await reviewAdvanced({ type: 'devices', deviceIds: [DEVICE_A, 'gone'] });
    expect(await screen.findByText('1 chosen device was left out: it was not found in this organization.')).toBeInTheDocument();
    await waitFor(() => expect(targets).toHaveTextContent('1 device'));
    expect(within(targets).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['pc-a']);
  });

  it('names the groups that were chosen, also after a read that failed at first', async () => {
    let refuse = true;
    serveWizard(fetchMock, (url) => {
      if (url === '/groups/execution-verdicts') return reply({ data: [] });
      if (url !== `/device-groups?orgId=${ORG}`) return undefined;
      return refuse ? reply({}, 500) : reply({ data: [{ id: 'g2', name: 'Servers' }, { id: 'g1', name: 'Laptops' }, { id: 'g3', name: 'Other' }] });
    });
    const targets = await reviewAdvanced({ type: 'groups', groupIds: ['g1', 'g2'] });
    refuse = false;
    fireEvent.click(await within(targets).findByTestId('deployment-review-chosen-retry'));
    await waitFor(() => expect(within(targets).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Laptops', 'Servers']));
  });

  it('writes out the conditions of a filter, with the names of sites', async () => {
    serveWizard(fetchMock, (url) => {
      if (url.startsWith('/filters/preview')) return reply({ data: { totalCount: 5, devices: [] } });
      if (url.startsWith('/orgs/sites?')) return reply({ data: [{ id: 's1', name: 'Main Office' }], pagination: { page: 1, limit: 100, total: 1 } });
      return undefined;
    });
    const targets = await reviewAdvanced({ type: 'filter', filter: { operator: 'AND', conditions: [
      { field: 'hostname', operator: 'contains', value: 'lab' }, { field: 'siteId', operator: 'equals', value: 's1' },
      { field: 'orgId', operator: 'equals', value: ORG },
    ] } });
    await waitFor(() => expect(within(targets).getAllByRole('listitem')).toHaveLength(3));
    const [host, site, org] = within(targets).getAllByRole('listitem');
    expect(host).toHaveTextContent(/hostname contains lab/i);
    expect(site).toHaveTextContent(/site .*Main Office/i);
    expect(org).toHaveTextContent(/organization .*Acme/i);
    expect(targets).toHaveTextContent('All of these must apply:');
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

  it.each([
    ['a field that the device reports itself', ['hostname'], /reaches no devices when it runs: hostname is reported by the device itself/i],
    ['a device group that cannot be a target', [], /uses a device group that cannot be the target of a run/],
  ])('says that Create refuses the filter, and does not offer it: %s', async (_name, fields, message) => {
    serveWizard(fetchMock, (url) => (url.startsWith('/filters/preview')
      ? reply({ data: { totalCount: 0, devices: [], evaluatedAt: '', runRefused: { fields } } }) : undefined));
    const filter = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'lab' }] };
    const targets = await reviewAdvanced({ type: 'filter', filter });
    expect(await within(targets).findByRole('alert')).toHaveTextContent(message);
    expect(targets).not.toHaveTextContent(/right now/);
    expect(screen.getByTestId('deployment-create-button')).toBeDisabled();
    const [, init] = fetchMock.mock.calls.find(([url]) => String(url).startsWith('/filters/preview'))!;
    expect(JSON.parse(String(init!.body))).toEqual({ conditions: filter, limit: 1, forRun: true });
  });

  it('offers Create again once the refused filter was changed', async () => {
    serveWizard(fetchMock, (url, init) => (url.startsWith('/filters/preview')
      ? reply({ data: { totalCount: 5, devices: [], evaluatedAt: '', ...(String(init?.body).includes('hostname') ? { runRefused: { fields: ['hostname'] } } : {}) } })
      : undefined));
    await reviewAdvanced({ type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'lab' }] } });
    await waitFor(() => expect(screen.getByTestId('deployment-create-button')).toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    h.target = { type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] } };
    fireEvent.click(screen.getByTestId('pick-target'));
    next();
    next();
    await waitFor(() => expect(screen.getByTestId('deployment-review-targets')).toHaveTextContent('Up to 5 devices right now'));
    expect(screen.getByTestId('deployment-create-button')).toBeEnabled();
  });

  it('gives what a filter matches as an upper bound: the devices are chosen when the deployment is created', async () => {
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
    expect(screen.getByTestId('deployment-chosen-devices')).toHaveTextContent('1 device');
    expect(screen.getByText(/to deploy to a group, choose Advanced/i)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/Selecting a group/);
    next();
    next();
    expect(screen.getByTestId('deployment-review-organization')).toHaveTextContent('Acme');
    expect(document.body).toHaveTextContent('All selected targets belong to this organization.');
    expect(document.body).not.toHaveTextContent(/customer/i);
  });
});
