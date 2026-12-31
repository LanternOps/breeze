import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// "Maintenance window": the user chooses the window, and its id is sent.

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
import { DEVICE_A, DEVICE_B, next, openConfigure, ORG, reply, sentDeployment, serveWizard } from './DeploymentWizard.trueSteps.testkit';

const fetchMock = vi.mocked(fetchWithAuth);
const HOUR = 3_600_000;
const at = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
const win = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, name, orgId: ORG, partnerId: null, status: 'scheduled', startTime: at(24), endTime: at(26), ...over,
});
const SOON = win('w-soon', 'Tuesday night');
const LATER = win('w-later', 'Sunday night', { startTime: at(72), endTime: at(75) });
const windowsUrl = `/maintenance/windows?orgId=${ORG}&status=scheduled`;
const serveWindows = (answer: () => Response | Promise<Response>) =>
  serveWizard(fetchMock, (url) => (url.startsWith('/maintenance/windows') ? answer() : undefined));

const option = () => screen.getByRole('radio', { name: /maintenance window/i });
const reason = () => screen.getByTestId('deployment-window-status');
const picker = () => screen.findByTestId('deployment-window-select') as Promise<HTMLSelectElement>;

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(showToast).mockReset();
  h.fleet = { eligible: false, active: false };
  h.scope = { ready: true, status: 'resolved', scope: 'org', orgId: ORG, org: { id: ORG, name: 'Acme' }, error: null };
});

describe('DeploymentWizard maintenance window', () => {
  it('sends the chosen window with the deployment', async () => {
    serveWindows(() => reply({ data: [LATER, SOON] }));
    await openConfigure();
    await waitFor(() => expect(option()).toBeEnabled());
    expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/maintenance'))).toEqual([[windowsUrl]]);
    fireEvent.click(option());
    const select = await picker();
    // Soonest first, nothing chosen for the user, and Next waits for the choice.
    expect([...select.options].map((o) => o.value)).toEqual(['', 'w-soon', 'w-later']);
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    fireEvent.change(select, { target: { value: 'w-later' } });
    next();
    const schedule = screen.getByTestId('deployment-review-schedule');
    expect(schedule).toHaveTextContent('Sunday night');
    expect(schedule).toHaveTextContent(formatDateTime(LATER.startTime as string));
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    await waitFor(() => expect(sentDeployment(fetchMock)).not.toBeNull());
    expect(sentDeployment(fetchMock)).toEqual({
      name: 'Alpha App 1.0',
      softwareVersionId: 'v-a',
      deploymentType: 'install',
      targetType: 'devices',
      targetIds: [DEVICE_A, DEVICE_B],
      scheduleType: 'maintenance',
      maintenanceWindowId: 'w-later',
    });
  });

  it('sends the window for an advanced target too', async () => {
    h.target = { type: 'all' };
    serveWindows(() => reply({ data: [SOON] }));
    render(<DeploymentWizard initialCatalogId="cat-a" />);
    await waitFor(() => expect(screen.getAllByText('Alpha App').length).toBeGreaterThan(1));
    next();
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    fireEvent.click(screen.getByTestId('pick-target'));
    next();
    await waitFor(() => expect(option()).toBeEnabled());
    fireEvent.click(option());
    fireEvent.change(await picker(), { target: { value: 'w-soon' } });
    next();
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    await waitFor(() => expect(sentDeployment(fetchMock)).toMatchObject({ targetType: 'all', scheduleType: 'maintenance', maintenanceWindowId: 'w-soon' }));
  });

  it('sends no window once another schedule is chosen', async () => {
    serveWindows(() => reply({ data: [SOON] }));
    await openConfigure();
    await waitFor(() => expect(option()).toBeEnabled());
    fireEvent.click(option());
    fireEvent.change(await picker(), { target: { value: 'w-soon' } });
    fireEvent.click(screen.getByRole('radio', { name: /Deploy immediately/ }));
    next();
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    await waitFor(() => expect(sentDeployment(fetchMock)).not.toBeNull());
    expect(sentDeployment(fetchMock)).toMatchObject({ scheduleType: 'immediate' });
    expect(sentDeployment(fetchMock)).not.toHaveProperty('maintenanceWindowId');
  });

  it('leaves out windows the deployment can not run in', async () => {
    serveWindows(() => reply({
      data: [
        win('w-over', 'Over', { startTime: at(-5), endTime: at(-1) }),
        win('w-cancelled', 'Cancelled', { status: 'cancelled' }),
        win('w-partner', 'Partner-wide', { orgId: null, partnerId: 'p1' }),
        win('w-open', 'Open now', { startTime: at(-1), endTime: at(1) }),
      ],
    }));
    await openConfigure();
    await waitFor(() => expect(option()).toBeEnabled());
    fireEvent.click(option());
    expect([...(await picker()).options].map((o) => o.value)).toEqual(['', 'w-open']);
  });

  it('is disabled with the reason while loading and when there is no window', async () => {
    let answer!: (r: Response) => void;
    serveWindows(() => new Promise<Response>((resolve) => { answer = resolve; }));
    await openConfigure();
    expect(option()).toBeDisabled();
    expect(reason()).toHaveTextContent('Loading maintenance windows');
    answer(reply({ data: [] }));
    await waitFor(() => expect(reason()).toHaveTextContent('no maintenance window that a deployment can use'));
    expect(option()).toBeDisabled();
  });

  it('shows a failed read, and loads again on Retry', async () => {
    let refuse = true;
    serveWindows(() => (refuse ? reply({ error: 'no' }, 500) : reply({ data: [SOON] })));
    await openConfigure();
    await waitFor(() => expect(reason()).toHaveTextContent('The maintenance windows could not be loaded.'));
    expect(option()).toBeDisabled();
    refuse = false;
    fireEvent.click(screen.getByTestId('deployment-window-retry'));
    await waitFor(() => expect(option()).toBeEnabled());
  });

  it('a 200 without a list is a failed read, not an organization without windows', async () => {
    serveWindows(() => reply({}));
    await openConfigure();
    await waitFor(() => expect(reason()).toHaveTextContent('could not be loaded'));
  });

  it('sends nothing for a window that ended meanwhile, and asks for another one', async () => {
    serveWindows(() => reply({ data: [SOON, LATER] }));
    await openConfigure();
    await waitFor(() => expect(option()).toBeEnabled());
    fireEvent.click(option());
    fireEvent.change(await picker(), { target: { value: 'w-soon' } });
    next();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(SOON.endTime as string) + 1);
    try {
      fireEvent.click(screen.getByTestId('deployment-create-button'));
      expect(await screen.findByText('This maintenance window has ended or is about to end. Choose another one.')).toBeInTheDocument();
      expect([...(await picker()).options].map((o) => o.value)).toEqual(['', 'w-later']);
      expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
      expect(sentDeployment(fetchMock)).toBeNull();
    } finally {
      now.mockRestore();
    }
  });

  it('is disabled while no organization is known: a window belongs to one', async () => {
    h.scope = { ready: false, status: 'loading', scope: null, orgId: null, org: null, error: null };
    serveWindows(() => reply({ data: [SOON] }));
    await openConfigure();
    expect(option()).toBeDisabled();
    expect(reason()).toHaveTextContent('A maintenance window belongs to one organization.');
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/maintenance'))).toBe(false);
  });

  it('goes back to the schedule, never to an immediate start, when the organization changes on the last step', async () => {
    serveWindows(() => reply({ data: [SOON] }));
    const { rerender } = await openConfigure();
    await waitFor(() => expect(option()).toBeEnabled());
    fireEvent.click(option());
    fireEvent.change(await picker(), { target: { value: 'w-soon' } });
    next();
    expect(screen.getByTestId('deployment-create-button')).toBeInTheDocument();
    h.scope = { ...h.scope, orgId: 'other-org', org: { id: 'other-org', name: 'Other' } };
    rerender(<DeploymentWizard initialCatalogId="cat-a" initialDeviceIds={[DEVICE_A, DEVICE_B]} />);
    await waitFor(() => expect(screen.queryByTestId('deployment-create-button')).toBeNull());
    expect(screen.getByRole('radio', { name: /Deploy immediately/ })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });

  const chooseWindow = async (id: string) => {
    await waitFor(() => expect(option()).toBeEnabled());
    fireEvent.click(option());
    fireEvent.change(await picker(), { target: { value: id } });
  };
  const create = () => fireEvent.click(screen.getByTestId('deployment-create-button'));
  const ENDED = /has ended or is about to end/;

  it('says that the deployment was created and names its window, not that it started', async () => {
    serveWindows(() => reply({ data: [SOON] }));
    await openConfigure();
    await chooseWindow('w-soon');
    next();
    create();
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    const { message } = vi.mocked(showToast).mock.calls[0]![0];
    expect(message).toMatch(/^Deployment created\./);
    expect(message).toContain('Tuesday night');
    expect(message).toContain(formatDateTime(SOON.startTime as string));
    expect(message).not.toMatch(/started/i);
  });

  it.each([
    ['another window is chosen', async () => { fireEvent.change(await picker(), { target: { value: 'w-later' } }); }],
    ['another schedule is chosen', async () => { fireEvent.click(screen.getByRole('radio', { name: /Deploy immediately/ })); }],
  ])('drops the message about an ended window when %s', async (_name, choose) => {
    serveWindows(() => reply({ data: [SOON, LATER] }));
    await openConfigure();
    await chooseWindow('w-soon');
    next();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(SOON.endTime as string) + 1);
    try {
      create();
      expect(await screen.findByText(ENDED)).toBeInTheDocument();
      await waitFor(() => expect(option()).toBeEnabled());
      await choose();
      expect(screen.queryByText(ENDED)).toBeNull();
      next();
      expect(screen.getByTestId('deployment-create-button')).toBeInTheDocument();
      expect(screen.queryByText(ENDED)).toBeNull();
    } finally {
      now.mockRestore();
    }
  });

  const refuseCreate = (windows: () => unknown[]) =>
    serveWizard(fetchMock, (url, init) => {
      if (url.startsWith('/maintenance/windows')) return reply({ data: windows() });
      if (url === '/software/deployments' && init?.method === 'POST') return reply({ error: 'Refused by the server' }, 400);
      return undefined;
    });

  it('reads the windows again when the server refuses the chosen one, and no longer offers it', async () => {
    let reads = 0;
    refuseCreate(() => (++reads === 1 ? [SOON, LATER] : [LATER]));
    await openConfigure();
    await chooseWindow('w-soon');
    next();
    create();
    await waitFor(() => expect(screen.queryByTestId('deployment-create-button')).toBeNull());
    expect([...(await picker()).options].map((o) => o.value)).toEqual(['', 'w-later']);
    expect(screen.getByText('Refused by the server')).toBeInTheDocument();
  });

  it('stays on the last step when the refusal was about something else', async () => {
    let reads = 0;
    refuseCreate(() => { reads += 1; return [SOON]; });
    await openConfigure();
    await chooseWindow('w-soon');
    next();
    create();
    await waitFor(() => expect(reads).toBe(2));
    await screen.findByText('Refused by the server');
    expect(screen.getByTestId('deployment-create-button')).toBeInTheDocument();
  });

  it('leaves out a window that ends within 2 minutes', async () => {
    const minutes = (n: number) => at(n / 60);
    serveWindows(() => reply({
      data: [win('w-ending', 'Ending', { startTime: at(-1), endTime: minutes(1.5) }), win('w-long', 'Long enough', { startTime: at(-1), endTime: minutes(4) })],
    }));
    await openConfigure();
    await waitFor(() => expect(option()).toBeEnabled());
    fireEvent.click(option());
    expect([...(await picker()).options].map((o) => o.value)).toEqual(['', 'w-long']);
  });

  it('sends nothing for a window that ends within 2 minutes of Create', async () => {
    serveWindows(() => reply({ data: [SOON, LATER] }));
    await openConfigure();
    await chooseWindow('w-soon');
    next();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(SOON.endTime as string) - 90_000);
    try {
      create();
      expect(await screen.findByText(ENDED)).toBeInTheDocument();
      expect(sentDeployment(fetchMock)).toBeNull();
    } finally {
      now.mockRestore();
    }
  });

  it('names the time zone and what each window was made for', async () => {
    serveWindows(() => reply({
      data: [
        win('w-all', 'A', { startTime: at(1), targetType: 'all' }),
        win('w-site', 'B', { startTime: at(2), targetType: 'site', siteIds: ['s1'] }),
        win('w-group', 'C', { startTime: at(3), targetType: 'group', groupIds: ['g1', 'g2'] }),
        win('w-device', 'D', { startTime: at(4), targetType: 'device', deviceIds: ['d1', 'd2', 'd3'] }),
        win('w-uncounted', 'E', { startTime: at(5), targetType: 'site', siteIds: null }),
        win('w-unknown', 'F', { startTime: at(6), targetType: 'something' }),
      ],
    }));
    await openConfigure();
    await waitFor(() => expect(option()).toBeEnabled());
    fireEvent.click(option());
    const select = await picker();
    const covers = [...select.options].slice(1).map((o) => o.textContent!.split(' · ')[1]);
    expect(covers).toEqual(['for all devices', 'for 1 site', 'for 2 groups', 'for 3 devices', 'for selected sites', undefined]);
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(select).toHaveAccessibleDescription(expect.stringContaining(zone));
    // A window for one site does not narrow the deployment down to that site.
    expect(select).toHaveAccessibleDescription(expect.stringContaining(
      'The deployment goes to the devices chosen in this wizard; only the times of the window are used.',
    ));
  });

  it('keeps Retry out of the name of the option', async () => {
    serveWindows(() => reply({ error: 'no' }, 500));
    await openConfigure();
    const retry = await screen.findByTestId('deployment-window-retry');
    expect(retry.closest('label')).toBeNull();
    expect(option()).not.toHaveAccessibleName(/try again|retry/i);
    expect(option()).toHaveAccessibleDescription(/could not be loaded/);
  });

  it.each([
    ['the server fails', () => Promise.resolve(reply({ error: 'Broken' }, 500))],
    ['the network fails', () => Promise.reject(new Error('offline'))],
  ])('keeps the chosen window on the last step when %s: that is no refusal', async (_name, answer) => {
    let reads = 0;
    let sent = 0;
    serveWizard(fetchMock, (url, init) => {
      if (url.startsWith('/maintenance/windows')) return ++reads === 1 ? reply({ data: [SOON] }) : reply({}, 500);
      if (url === '/software/deployments' && init?.method === 'POST') { sent += 1; return answer(); }
      return undefined;
    });
    await openConfigure();
    await chooseWindow('w-soon');
    next();
    create();
    await waitFor(() => expect(sent).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId('deployment-create-button')).toBeEnabled();
    expect(reads).toBe(1);
  });

  it('tells a split deployment for a window as created, with the window', async () => {
    serveWizard(fetchMock, (url, init) => {
      if (url.startsWith('/maintenance/windows')) return reply({ data: [SOON] });
      if (url === '/software/deployments' && init?.method === 'POST') {
        return reply({ data: { id: 'd1' }, deployments: [{ id: 'd1' }, { id: 'd2' }] });
      }
      return undefined;
    });
    await openConfigure();
    await chooseWindow('w-soon');
    next();
    create();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      message: expect.stringMatching(/^2 deployments created\. They run in the maintenance window Tuesday night/), type: 'success',
    }));
  });
});
