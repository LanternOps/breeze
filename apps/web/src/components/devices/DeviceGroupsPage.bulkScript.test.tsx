import '@/lib/i18n';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import DeviceGroupsPage from './DeviceGroupsPage';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/navigation')>(),
  navigateTo: vi.fn(async () => 'soft'),
}));

vi.mock('../shared/Toast', () => ({
  showToast: vi.fn(),
}));

vi.mock('../../hooks/useFilterPreview', () => ({
  useFilterPreview: () => ({ preview: null, loading: false, error: undefined, refresh: vi.fn() }),
}));

const mockFetch = vi.mocked(fetchWithAuth);
const mockToast = vi.mocked(showToast);

const json = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

const DEV_A = '11111111-1111-4111-8111-111111111111';
const DEV_B = '22222222-2222-4222-8222-222222222222';
const DEV_C = '33333333-3333-4333-8333-333333333333';

const LIST_RESPONSES: Record<string, unknown> = {
  '/device-groups': {
    data: [
      { id: 'group-1', name: 'Servers', type: 'static', deviceCount: 2, deviceIds: [DEV_A, DEV_B] },
      { id: 'group-2', name: 'Workstations', type: 'static', deviceCount: 2, deviceIds: [DEV_B, DEV_C] },
    ],
    total: 2,
  },
  '/devices': { data: [], pagination: { page: 1, limit: 50, total: 0 } },
  '/orgs/sites': { data: [], pagination: { page: 1, limit: 50, total: 0 } },
  '/policies': { data: [], pagination: { page: 1, limit: 50, total: 0 } },
  '/configuration-policies': { data: [], pagination: { page: 1, limit: 50, total: 0 } },
  '/scripts': {
    data: [
      { id: 'script-1', name: 'Restart service', language: 'powershell', osTypes: ['windows'], runAs: 'user' },
      {
        id: 'script-2', name: 'Rename host', language: 'powershell', osTypes: ['windows'], runAs: 'system',
        parameters: [{ name: 'suffix', type: 'string', required: true, defaultValue: 'lab' }],
      },
      { id: 'script-3', name: 'Mac only', language: 'bash', osTypes: ['macos'] },
    ],
    pagination: { page: 1, limit: 100, total: 3 },
  },
};

type Handler = (url: string, init?: RequestInit) => Response | undefined;
let override: Handler = () => undefined;

const membersOf = (ids: string[]) => ({ data: ids.map((deviceId) => ({ deviceId, osType: 'windows' })), total: ids.length });

beforeEach(() => {
  vi.clearAllMocks();
  override = () => undefined;
  useAuthStore.setState({ user: { permissions: [{ resource: '*', action: '*' }] } as never });
  useOrgStore.setState({
    currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, error: null,
    organizations: [{ id: 'org-1', partnerId: 'p-1', name: 'Customer One' } as never],
  });
  mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const custom = override(url, init);
    if (custom) return custom;
    const path = url.split('?')[0];
    if (path === '/device-groups/group-1/devices') return json(membersOf([DEV_A, DEV_B]));
    if (path === '/device-groups/group-2/devices') return json(membersOf([DEV_B, DEV_C]));
    if (path in LIST_RESPONSES) return json(LIST_RESPONSES[path]);
    return json({ error: 'Not Found', path }, 404);
  });
});

const calls = () => mockFetch.mock.calls.map(([url, init]) => ({ url: String(url), init: init as RequestInit | undefined }));
const executeCalls = () => calls().filter((c) => /^\/scripts\/[^/]+\/execute$/.test(c.url));
const memberReads = () => calls().filter((c) => /^\/device-groups\/[^/]+\/devices$/.test(c.url));

/** Ticks every group and presses Run script in the selection bar. */
async function pressRunScript() {
  render(<DeviceGroupsPage />);
  await screen.findByText('Servers');
  // First checkbox is "select all groups".
  fireEvent.click(screen.getAllByRole('checkbox')[0]);
  fireEvent.click(await screen.findByTestId('groups-run-script'));
}

/** Chooses a script in the shared dialog, up to the question. */
async function chooseScript(scriptId = 'script-1') {
  await pressRunScript();
  fireEvent.click(await screen.findByTestId(`script-picker-row-${scriptId}`));
  return screen.findByTestId('group-script-confirm');
}

const confirm = () => fireEvent.click(screen.getByTestId('group-script-run'));

const admitAll = (url: string, init?: RequestInit) => {
  if (!/\/execute$/.test(url) || init?.method !== 'POST') return undefined;
  const { deviceIds } = JSON.parse(String(init.body)) as { deviceIds: string[] };
  return json({
    requestId: 'r1',
    status: 'queued',
    targets: deviceIds.map((id) => ({ requestedDeviceId: id, admission: 'admitted' })),
  }, 201);
};

describe('DeviceGroupsPage runs a script on groups with the shared dialog (#3429)', () => {
  it('names the script, the groups and the number of devices before anything is sent', async () => {
    const question = await chooseScript();

    expect(question).toHaveTextContent('Restart service');
    expect(question).toHaveTextContent('3 devices');
    expect(within(question).getByTestId('group-script-group-group-1')).toHaveTextContent('Servers');
    expect(within(question).getByTestId('group-script-group-group-1')).toHaveTextContent('2 devices');
    expect(within(question).getByTestId('group-script-group-group-2')).toHaveTextContent('Workstations');
    expect(question).toHaveTextContent(/counted once/i);
    expect(executeCalls()).toHaveLength(0);
  });

  it('sends the de-duplicated devices once, with the run context the picker chose', async () => {
    override = admitAll;
    await chooseScript();
    confirm();

    await waitFor(() => expect(executeCalls()).toHaveLength(1));
    const body = JSON.parse(String(executeCalls()[0].init?.body));
    expect({ ...body, deviceIds: [...body.deviceIds].sort() }).toEqual({
      deviceIds: [DEV_A, DEV_B, DEV_C],
      runAs: 'user', // the script's saved context, as on the device list
    });
    expect(executeCalls()[0].url).toBe('/scripts/script-1/execute');

    // Membership came from the per-group, access-checked endpoint.
    expect(calls().map((c) => c.url)).not.toContain('/device-groups/bulk');
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    await waitFor(() => expect(screen.queryByTestId('group-script-confirm')).not.toBeInTheDocument());
    // The selection is done with.
    expect(screen.queryByTestId('groups-run-script')).not.toBeInTheDocument();
  });

  it('sends the parameters the person filled in', async () => {
    override = admitAll;
    await pressRunScript();
    fireEvent.click(await screen.findByTestId('script-picker-row-script-2'));
    fireEvent.change(await screen.findByDisplayValue('lab'), { target: { value: 'prod' } });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /run script/i }));
    await screen.findByTestId('group-script-confirm');
    confirm();

    await waitFor(() => expect(executeCalls()).toHaveLength(1));
    expect(executeCalls()[0].url).toBe('/scripts/script-2/execute');
    expect(JSON.parse(String(executeCalls()[0].init?.body))).toMatchObject({ parameters: { suffix: 'prod' }, runAs: 'system' });
  });

  it('offers only scripts for the operating systems in the groups', async () => {
    await pressRunScript();
    await screen.findByTestId('script-picker-row-script-1');
    expect(screen.queryByTestId('script-picker-row-script-3')).not.toBeInTheDocument();
  });

  it('links the message to the runs of the script', async () => {
    override = admitAll;
    await chooseScript();
    confirm();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    const toast = mockToast.mock.calls.map(([t]) => t).find((t) => t.type === 'success')!;
    expect(toast.action?.label).toBe('View runs');
    toast.action?.onClick();
    expect(navigateTo).toHaveBeenCalledWith('/scripts/script-1/executions');
  });

  it('sends one request for two quick presses', async () => {
    override = admitAll;
    await chooseScript();
    confirm();
    confirm();
    await waitFor(() => expect(mockToast).toHaveBeenCalled());
    expect(executeCalls()).toHaveLength(1);
  });

  it('asks again with the new number when the groups changed after the question', async () => {
    const DEV_D = '44444444-4444-4444-8444-444444444444';
    await chooseScript();
    override = (url, init) =>
      url === '/device-groups/group-2/devices' ? json(membersOf([DEV_B, DEV_C, DEV_D])) : admitAll(url, init);
    confirm();

    const changed = await screen.findByTestId('group-script-changed');
    expect(changed).toBeInTheDocument();
    expect(screen.getByTestId('group-script-confirm')).toHaveTextContent('4 devices');
    expect(executeCalls()).toHaveLength(0);

    await waitFor(() => expect(screen.getByTestId('group-script-run')).not.toHaveAttribute('aria-disabled', 'true'), { timeout: 3000 });
    confirm();
    await waitFor(() => expect(executeCalls()).toHaveLength(1));
    expect(JSON.parse(String(executeCalls()[0].init?.body)).deviceIds).toHaveLength(4);
  });

  it('asks again when another device took the place of one, although the number is the same', async () => {
    const DEV_D = '44444444-4444-4444-8444-444444444444';
    await chooseScript();
    override = (url, init) =>
      url === '/device-groups/group-2/devices' ? json(membersOf([DEV_B, DEV_D])) : admitAll(url, init);
    confirm();
    await screen.findByTestId('group-script-changed');
    expect(executeCalls()).toHaveLength(0);
  });

  it('runs nothing when a group cannot be read again after the question', async () => {
    await chooseScript();
    override = (url, init) =>
      url === '/device-groups/group-2/devices' ? json({ error: 'Group not found' }, 404) : admitAll(url, init);
    confirm();
    expect(await screen.findByRole('alert')).toHaveTextContent(/Workstations: Group not found/);
    expect(executeCalls()).toHaveLength(0);
  });

  it('keeps the chosen groups when the list is read again behind the question', async () => {
    override = admitAll;
    await chooseScript();
    // The list no longer has Workstations; the question still names it, and it is still what is read.
    act(() => { window.location.hash = '#review=needs'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(screen.getByTestId('group-script-group-group-2')).toHaveTextContent('Workstations');
    confirm();
    await waitFor(() => expect(executeCalls()).toHaveLength(1));
    expect(JSON.parse(String(executeCalls()[0].init?.body)).deviceIds).toHaveLength(3);
    act(() => { window.history.replaceState(null, '', window.location.pathname); });
  });

  it('closes the question when the organization at the top changes', async () => {
    await chooseScript();
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' }));
    await waitFor(() => expect(screen.queryByTestId('group-script-confirm')).not.toBeInTheDocument());
    expect(screen.queryByTestId('groups-run-script')).not.toBeInTheDocument();
    expect(executeCalls()).toHaveLength(0);
  });

  it('sends nothing when the organization changes while the groups are read again', async () => {
    await chooseScript();
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const serve = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation(async (url, init) => {
      if (String(url) === '/device-groups/group-2/devices') await held;
      return admitAll(String(url), init as RequestInit) ?? serve(url, init);
    });
    confirm();
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' }));
    await act(async () => { release(); await held; });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(executeCalls()).toHaveLength(0);
  });

  it('does not offer the action to a person who may not run scripts', async () => {
    useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'read' }, { resource: 'scripts', action: 'read' }] } as never });
    render(<DeviceGroupsPage />);
    await screen.findByText('Servers');
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    await screen.findByText('2 groups selected');
    expect(screen.queryByTestId('groups-run-script')).not.toBeInTheDocument();
  });

  it('opens nothing when a group membership read fails', async () => {
    override = (url) =>
      url === '/device-groups/group-2/devices' ? json({ error: 'Access to this site denied' }, 403) : undefined;
    await pressRunScript();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: expect.stringMatching(/Workstations: Access to this site denied/),
    })));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(executeCalls()).toHaveLength(0);
  });

  it('opens nothing when the selected groups have no devices', async () => {
    override = (url) => /^\/device-groups\/group-[12]\/devices/.test(url) ? json(membersOf([])) : undefined;
    await pressRunScript();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: expect.stringMatching(/have no devices you can run a script on/),
    })));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('treats a membership body without a data array as a failure, not an empty group', async () => {
    override = (url) => url === '/device-groups/group-1/devices' ? json({ unexpected: true }) : undefined;
    await pressRunScript();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: expect.stringMatching(/Could not load the devices in group Servers/),
    })));
    expect(memberReads().length).toBeGreaterThan(0);
  });

  it('refuses a selection above the 500-device execute cap before a script is chosen', async () => {
    const many = Array.from({ length: 501 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    override = (url) => {
      if (url === '/device-groups/group-1/devices') return json(membersOf(many.slice(0, 300)));
      if (url === '/device-groups/group-2/devices') return json(membersOf(many.slice(250)));
      return undefined;
    };
    await pressRunScript();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringMatching(/contain 501 devices; a script can run on at most 500/),
    })));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('says which targets the server did not admit instead of reporting success', async () => {
    override = (url, init) =>
      url === '/scripts/script-1/execute' && init?.method === 'POST'
        ? json({
            requestId: 'r2',
            status: 'partially_queued',
            targets: [
              { requestedDeviceId: DEV_A, admission: 'admitted' },
              { requestedDeviceId: DEV_B, admission: 'excluded', reasonCode: 'os_incompatible' },
              { requestedDeviceId: DEV_C, admission: 'denied', reasonCode: 'site_access_denied' },
            ],
          }, 201)
        : undefined;
    await chooseScript();
    confirm();
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'warning',
          message: expect.stringMatching(/1 of 3.*not compatible with this device's operating system.*access to this device's site/),
          action: expect.objectContaining({ label: 'View runs' }),
        }),
      ),
    );
    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('keeps the question open with the reason when no target was admitted', async () => {
    override = (url, init) =>
      url === '/scripts/script-1/execute' && init?.method === 'POST'
        ? json({
            requestId: 'r3',
            status: 'rejected',
            targets: [DEV_A, DEV_B, DEV_C].map((id) => ({
              requestedDeviceId: id, admission: 'denied', reasonCode: 'script_org_mismatch',
            })),
          }, 201)
        : undefined;
    await chooseScript();
    confirm();
    expect(await screen.findByText(/not queued on any device \(This script belongs to a different organization than the device\)/)).toBeInTheDocument();
    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(screen.getByTestId('group-script-confirm')).toBeInTheDocument();
  });

  it("shows the server's message for a refused run and keeps the selection", async () => {
    override = (url, init) => /\/execute$/.test(url) && init?.method === 'POST' ? json({ error: 'Script is archived' }, 409) : undefined;
    await chooseScript();
    confirm();
    expect(await screen.findByRole('alert')).toHaveTextContent('Script is archived');
    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(screen.getByTestId('groups-run-script')).toBeInTheDocument();
  });

  it('says the result is not known when no answer came, reads again and does not send twice', async () => {
    const serve = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation(async (url, init) => {
      if (/\/execute$/.test(String(url))) throw new TypeError('Failed to fetch');
      return serve(url, init);
    });
    await chooseScript();
    const listReads = () => calls().filter((c) => c.url.startsWith('/device-groups?')).length;
    const before = listReads();
    confirm();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning',
      message: expect.stringMatching(/not known/),
      action: expect.objectContaining({ label: 'View runs' }),
    })));
    expect(mockToast).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(listReads()).toBeGreaterThan(before));
    expect(executeCalls()).toHaveLength(1);
    expect(screen.queryByTestId('group-script-confirm')).not.toBeInTheDocument();
  });

  it('takes no press on the question that came back for about a second, and announces the new number', async () => {
    const DEV_D = '44444444-4444-4444-8444-444444444444';
    await chooseScript();
    // The region is there before its text is, so that the text is read out.
    const region = screen.getByTestId('group-script-status');
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toBeEmptyDOMElement();
    override = (url, init) =>
      url === '/device-groups/group-2/devices' ? json(membersOf([DEV_B, DEV_C, DEV_D])) : admitAll(url, init);
    confirm();
    await screen.findByTestId('group-script-changed');
    expect(screen.getByTestId('group-script-status')).toBe(region);
    expect(region).toHaveTextContent('There are now 4 devices');

    confirm();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    confirm();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(executeCalls()).toHaveLength(0);

    await waitFor(() => expect(screen.getByTestId('group-script-run')).not.toHaveAttribute('aria-disabled', 'true'), { timeout: 3000 });
    confirm();
    await waitFor(() => expect(executeCalls()).toHaveLength(1));
  });

  it.each([
    ['a plain error', { error: 'Internal Server Error' }, 500],
    ['an error with a code', { error: 'Queue is down', code: 'QUEUE_UNAVAILABLE' }, 503],
  ])('a server error with a body (%s) is not known, closes the question and points to the runs', async (_what, body, status) => {
    override = (url, init) => /\/execute$/.test(url) && init?.method === 'POST' ? json(body, status) : undefined;
    await chooseScript();
    confirm();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning', message: expect.stringMatching(/not known/), action: expect.objectContaining({ label: 'View runs' }),
    })));
    expect(mockToast).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('group-script-run')).not.toBeInTheDocument();
    expect(executeCalls()).toHaveLength(1);
  });

  it('names the organizations a group reaches, with the devices of each, once per device', async () => {
    useOrgStore.setState({
      currentOrgId: null, allOrgs: true,
      organizations: [['org-1', 'Customer One'], ['org-2', 'Customer Two']].map(([id, name]) => ({ id, partnerId: 'p-1', name }) as never),
    });
    override = (url) => url === '/device-groups/group-1/devices'
      ? json({ data: [[DEV_A, 'org-1'], [DEV_B, 'org-2'], [DEV_C, 'org-2']].map(([deviceId, orgId]) => ({ deviceId, orgId, osType: 'windows' })), total: 3 })
      : url === '/device-groups/group-2/devices' ? json({ data: [{ deviceId: DEV_C, orgId: 'org-2', osType: 'windows' }], total: 1 }) : undefined;
    const question = await chooseScript();
    const list = within(question).getByTestId('group-script-orgs');
    expect(list).toHaveTextContent('In 2 organizations');
    expect(within(list).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Customer One1 device', 'Customer Two2 devices']);
  });

  it('counts the organizations whose name the page does not have', async () => {
    override = (url) => /^\/device-groups\/group-[12]\/devices$/.test(url)
      ? json({ data: [[DEV_A, 'org-1'], [DEV_B, 'org-8'], [DEV_C, 'org-9']].map(([deviceId, orgId]) => ({ deviceId, orgId, osType: 'windows' })), total: 3 })
      : undefined;
    const list = within(await chooseScript()).getByTestId('group-script-orgs');
    expect(within(list).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Customer One1 device', '2 organizations without a known name2 devices']);
  });
});
