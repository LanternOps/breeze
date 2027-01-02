import '@/lib/i18n';

import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { Children, isValidElement, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import type { GroupExecutionSummary, ScriptRunGroupPreview } from '@breeze/shared';

import DeviceGroupsPage from './DeviceGroupsPage';
import { useGroupScriptRun } from './GroupScriptRun';
import ScriptPickerModal from './ScriptPickerModal';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import { FLOW_PREFILL_STORAGE_PREFIX, flowPrefillKeyOf, readFlowPrefill } from '@/lib/flowPrefill';
import { useFeaturesStore } from '../../stores/featuresStore';
import { reviewListHref } from './admissions/admissionHash';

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

const PREVIEW_URL = '/scripts/group-target/preview';
const DIGEST = 'a'.repeat(64);
const NEW_DIGEST = 'b'.repeat(64);

const membersOf = (ids: string[]) => ({ data: ids.map((deviceId) => ({ deviceId, osType: 'windows' })), total: ids.length });

type GroupPart = { groupId: string; count: number; refused?: boolean; execution?: GroupExecutionSummary };
/** What the server answers for the two groups, with the parts a test changes. */
function previewOf({ groups, ...rest }: Partial<Omit<ScriptRunGroupPreview, 'groups'>> & { groups?: GroupPart[] } = {}): ScriptRunGroupPreview {
  const count = rest.count ?? 3;
  return {
    count,
    previewDigest: count > 0 && count <= 500 ? DIGEST : null,
    maxTargets: 500,
    organizations: count > 0 && count <= 500 ? [{ orgId: 'org-1', count }] : [],
    osTypes: ['windows'],
    outsideSites: 0,
    ...rest,
    groups: (groups ?? [{ groupId: 'group-1', count: 2 }, { groupId: 'group-2', count: 2 }]).map((group) => ({
      refused: false, execution: { source: 'members', memberCount: group.count }, ...group,
    })),
  };
}

/** The server's preview at this moment. */
let present: ScriptRunGroupPreview;

const previewAnswer = (preview: ScriptRunGroupPreview): Handler => (url) =>
  url.split('?')[0] === PREVIEW_URL ? json({ data: preview }) : undefined;
const executeAnswer = (body: unknown, status = 200): Handler => (url, init) =>
  /\/execute$/.test(url.split('?')[0]) && init?.method === 'POST' ? json(body, status) : undefined;
const changedTo = (preview: ScriptRunGroupPreview) =>
  executeAnswer({ error: 'not the confirmed devices', code: 'GROUP_TARGET_CHANGED', count: preview.count, preview }, 409);

beforeEach(() => {
  vi.clearAllMocks();
  override = () => undefined;
  present = previewOf();
  useAuthStore.setState({ user: { permissions: [{ resource: '*', action: '*' }] } as never });
  useOrgStore.setState({
    currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, error: null,
    organizations: [{ id: 'org-1', partnerId: 'p-1', name: 'Customer One' } as never],
  });
  mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const custom = override(url, init);
    if (custom) return custom;
    const path = url.split('?')[0];
    if (path === PREVIEW_URL) return json({ data: present });
    // The static groups' own member lists on the page.
    if (path === '/device-groups/group-1/devices') return json(membersOf([DEV_A, DEV_B]));
    if (path === '/device-groups/group-2/devices') return json(membersOf([DEV_B, DEV_C]));
    if (path in LIST_RESPONSES) return json(LIST_RESPONSES[path]);
    return json({ error: 'Not Found', path }, 404);
  });
});

const calls = () => mockFetch.mock.calls.map(([url, init]) => ({ url: String(url), init: init as RequestInit | undefined }));
const executeCalls = () => calls().filter((c) => /^\/scripts\/[^/]+\/execute$/.test(c.url));
const memberReads = () => calls().filter((c) => /^\/device-groups\/[^/]+\/devices/.test(c.url));
const listReads = () => calls().filter((c) => c.url.startsWith('/device-groups?')).length;
const previewCalls = () => calls().filter((c) => c.url === PREVIEW_URL);
const bodyOf = (call: { init?: RequestInit }) => JSON.parse(String(call.init?.body)) as Record<string, unknown>;
const errorToasts = () => mockToast.mock.calls.map(([toast]) => toast).filter((toast) => toast.type === 'error');

/** Ticks groups (every group unless named) and presses Run script in the selection bar. */
async function pressRunScript(only?: string) {
  render(<DeviceGroupsPage />);
  await screen.findByText('Servers');
  // First checkbox is "select all groups".
  const boxes = screen.getAllByRole('checkbox');
  fireEvent.click(only ? boxes[['Servers', 'Workstations'].indexOf(only) + 1] : boxes[0]);
  fireEvent.click(await screen.findByTestId('groups-run-script'));
}

/** Holds the answers to `path` until `release` is called. */
function hold(path: RegExp) {
  let open = () => {};
  const gate = new Promise<void>((done) => { open = done; });
  const serve = mockFetch.getMockImplementation()!;
  mockFetch.mockImplementation(async (url, init) => {
    if (path.test(String(url))) await gate;
    return serve(url, init);
  });
  return async () => {
    await act(async () => { open(); await gate; });
    await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  };
}

/** Chooses a script in the shared dialog, up to the question. */
async function chooseScript(scriptId = 'script-1', only?: string) {
  await pressRunScript(only);
  fireEvent.click(await screen.findByTestId(`script-picker-row-${scriptId}`));
  return screen.findByTestId('group-script-confirm');
}

const confirm = () => fireEvent.click(screen.getByTestId('group-script-run'));
const runButtonOff = () => expect(screen.getByTestId('group-script-run')).toHaveAttribute('aria-disabled', 'true');
const runButtonOn = () => waitFor(() => expect(screen.getByTestId('group-script-run')).not.toHaveAttribute('aria-disabled', 'true'), { timeout: 3000 });

const admitAll = executeAnswer({
  requestId: 'r1',
  status: 'queued',
  targets: [DEV_A, DEV_B, DEV_C].map((id) => ({ requestedDeviceId: id, admission: 'admitted' })),
}, 201);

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

  it('asks the server for the number of devices of the chosen groups', async () => {
    await chooseScript();
    expect(previewCalls()).toHaveLength(1);
    expect(previewCalls()[0].init?.method).toBe('POST');
    expect(bodyOf(previewCalls()[0])).toEqual({ target: { type: 'groups', groupIds: ['group-1', 'group-2'] } });
  });

  it('sends the groups once, with the confirmed number and the run context the picker chose', async () => {
    override = admitAll;
    await chooseScript();
    const reads = memberReads().length;
    confirm();

    await waitFor(() => expect(executeCalls()).toHaveLength(1));
    expect(memberReads()).toHaveLength(reads);
    expect(executeCalls()[0].url).toBe('/scripts/script-1/execute');
    expect(bodyOf(executeCalls()[0])).toEqual({
      target: { type: 'groups', groupIds: ['group-1', 'group-2'] },
      confirmedCount: 3,
      previewDigest: DIGEST,
      runAs: 'user', // the script's saved context, as on the device list
    });

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    await waitFor(() => expect(screen.queryByTestId('group-script-confirm')).not.toBeInTheDocument());
    // The selection is done with.
    expect(screen.queryByTestId('groups-run-script')).not.toBeInTheDocument();
  });

  it('sends one group the same way', async () => {
    present = previewOf({ count: 2, groups: [{ groupId: 'group-2', count: 2 }] });
    override = admitAll;
    const question = await chooseScript('script-1', 'Workstations');
    expect(question).not.toHaveTextContent(/counted once/i);
    confirm();

    await waitFor(() => expect(executeCalls()).toHaveLength(1));
    expect(bodyOf(previewCalls()[0])).toEqual({ target: { type: 'groups', groupIds: ['group-2'] } });
    expect(bodyOf(executeCalls()[0])).toEqual({
      target: { type: 'groups', groupIds: ['group-2'] }, confirmedCount: 2, previewDigest: DIGEST, runAs: 'user',
    });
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
    expect(bodyOf(executeCalls()[0])).toMatchObject({ parameters: { suffix: 'prod' }, runAs: 'system' });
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

  it('keeps the chosen groups when the list is read again behind the question', async () => {
    override = admitAll;
    await chooseScript();
    // The filter hides the groups in the list; the question and the run keep them.
    act(() => { window.location.hash = '#review=needs'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(screen.getByTestId('group-script-group-group-2')).toHaveTextContent('Workstations');
    confirm();
    await waitFor(() => expect(executeCalls()).toHaveLength(1));
    expect(bodyOf(executeCalls()[0]).target).toEqual({ type: 'groups', groupIds: ['group-1', 'group-2'] });
    act(() => { window.history.replaceState(null, '', window.location.pathname); });
  });

  it('closes the question when the organization at the top changes', async () => {
    await chooseScript();
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' }));
    await waitFor(() => expect(screen.queryByTestId('group-script-confirm')).not.toBeInTheDocument());
    expect(screen.queryByTestId('groups-run-script')).not.toBeInTheDocument();
    expect(executeCalls()).toHaveLength(0);
  });

  it.each([
    ['the number', undefined],
    ['a refusal', () => json({ error: 'server text', code: 'GROUP_NOT_FOUND', groupIds: ['group-2'] }, 404)],
  ])('opens nothing and says nothing when the organization changes before %s arrives', async (_what, answer) => {
    if (answer) override = (url) => (url === PREVIEW_URL ? answer() : undefined);
    const release = hold(/group-target\/preview$/);
    await pressRunScript();
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' }));
    await release();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockToast).not.toHaveBeenCalled();
  });

  it.each([
    ['is cleared', () => fireEvent.click(screen.getByRole('button', { name: /clear selection/i }))],
    ['loses a group', () => fireEvent.click(screen.getAllByRole('checkbox')[2])],
  ])('opens nothing when the selection %s while the number is read', async (_what, change) => {
    const release = hold(/group-target\/preview$/);
    await pressRunScript();
    expect(previewCalls()).toHaveLength(1);
    change();
    await release();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockToast).not.toHaveBeenCalled();
  });

  it('takes a new press for the changed selection at once, and runs on that selection', async () => {
    const release = hold(/group-target\/preview$/);
    await pressRunScript();
    expect(screen.getByTestId('groups-run-script')).toBeDisabled();
    fireEvent.click(screen.getAllByRole('checkbox')[2]);
    expect(screen.getByTestId('groups-run-script')).toBeEnabled();
    present = previewOf({ count: 2, groups: [{ groupId: 'group-1', count: 2 }] });
    fireEvent.click(screen.getByTestId('groups-run-script'));
    await release();
    fireEvent.click(await screen.findByTestId('script-picker-row-script-1'));
    const question = await screen.findByTestId('group-script-confirm');
    expect(question).toHaveTextContent('will run on 2 devices');
    expect(within(question).queryByTestId('group-script-group-group-2')).not.toBeInTheDocument();
    expect(previewCalls().map((call) => bodyOf(call).target)).toEqual([
      { type: 'groups', groupIds: ['group-1', 'group-2'] }, { type: 'groups', groupIds: ['group-1'] },
    ]);
  });

  it('goes on when the list was read again and the same groups are ticked', async () => {
    const release = hold(/group-target\/preview$/);
    const props = (ids: string[]) => ({ selectedGroupIds: new Set(ids), organizationName: () => undefined, onRan: vi.fn(), onStale: vi.fn() });
    const { result, rerender } = renderHook(useGroupScriptRun, { initialProps: props(['group-1', 'group-2']) });
    act(() => void result.current.start([{ id: 'group-1', name: 'Servers' }, { id: 'group-2', name: 'Workstations' }]));
    rerender(props(['group-2', 'group-1']));
    expect(result.current.starting).toBe(true);
    await release();
    expect(result.current.starting).toBe(false);
    expect(result.current.dialogs).toBeTruthy();
  });

  it('stays open, on Escape too, until the answer to the run is there', async () => {
    override = admitAll;
    const release = hold(/\/execute$/);
    await chooseScript();
    confirm();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByTestId('group-script-confirm')).toBeInTheDocument();
    await release();
    await waitFor(() => expect(screen.queryByTestId('group-script-confirm')).not.toBeInTheDocument());
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('does not offer the action to a person who may not run scripts', async () => {
    useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'read' }, { resource: 'scripts', action: 'read' }] } as never });
    render(<DeviceGroupsPage />);
    await screen.findByText('Servers');
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    await screen.findByText('2 groups selected');
    expect(screen.queryByTestId('groups-run-script')).not.toBeInTheDocument();
  });

  it('says which targets the server did not admit instead of reporting success', async () => {
    override = executeAnswer({
      requestId: 'r2',
      status: 'partially_queued',
      targets: [
        { requestedDeviceId: DEV_A, admission: 'admitted' },
        { requestedDeviceId: DEV_B, admission: 'excluded', reasonCode: 'os_incompatible' },
        { requestedDeviceId: DEV_C, admission: 'denied', reasonCode: 'site_access_denied' },
      ],
    }, 201);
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

  it('keeps the question open with the reason, and without a Run button to press, when no target was admitted', async () => {
    override = executeAnswer({
      requestId: 'r3',
      status: 'rejected',
      targets: [DEV_A, DEV_B, DEV_C].map((id) => ({ requestedDeviceId: id, admission: 'denied', reasonCode: 'script_org_mismatch' })),
    }, 201);
    await chooseScript();
    confirm();
    expect(await screen.findByText(/not queued on any device \(This script belongs to a different organization than the device\)/)).toBeInTheDocument();
    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(screen.getByTestId('group-script-confirm')).toBeInTheDocument();
    runButtonOff();
  });

  it("shows the server's message for a refused run, takes no second press and keeps the selection", async () => {
    override = executeAnswer({ error: 'Script is archived' }, 409);
    await chooseScript();
    confirm();
    expect(await screen.findByRole('alert')).toHaveTextContent('Script is archived');
    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(screen.getByTestId('groups-run-script')).toBeInTheDocument();
    runButtonOff();
    confirm();
    expect(executeCalls()).toHaveLength(1);
  });

  it('lets the person press again when the server only asked to wait', async () => {
    override = executeAnswer({ error: 'Too many requests' }, 429);
    await chooseScript();
    confirm();
    await screen.findByRole('alert');
    await runButtonOn();
  });

  it('says the result is not known when no answer came, reads again and does not send twice', async () => {
    const serve = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation(async (url, init) => {
      if (/\/execute$/.test(String(url))) throw new TypeError('Failed to fetch');
      return serve(url, init);
    });
    await chooseScript();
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

  it.each([
    ['a plain error', { error: 'Internal Server Error' }, 500],
    ['an error with a code', { error: 'Queue is down', code: 'QUEUE_UNAVAILABLE' }, 503],
  ])('a server error with a body (%s) is not known, closes the question and points to the runs', async (_what, body, status) => {
    override = executeAnswer(body, status);
    await chooseScript();
    confirm();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning', message: expect.stringMatching(/not known/), action: expect.objectContaining({ label: 'View runs' }),
    })));
    expect(mockToast).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('group-script-run')).not.toBeInTheDocument();
    expect(executeCalls()).toHaveLength(1);
  });

  it('names the organizations a group reaches, with the devices of each', async () => {
    useOrgStore.setState({
      currentOrgId: null, allOrgs: true,
      organizations: [['org-1', 'Customer One'], ['org-2', 'Customer Two']].map(([id, name]) => ({ id, partnerId: 'p-1', name }) as never),
    });
    present = previewOf({ organizations: [{ orgId: 'org-2', count: 2 }, { orgId: 'org-1', count: 1 }] });
    const question = await chooseScript();
    const list = within(question).getByTestId('group-script-orgs');
    expect(list).toHaveTextContent('In 2 organizations');
    expect(within(list).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Customer One1 device', 'Customer Two2 devices']);
  });

  it('counts the organizations whose name the page does not have', async () => {
    present = previewOf({ organizations: [{ orgId: 'org-1', count: 1 }, { orgId: 'org-8', count: 1 }, { orgId: 'org-9', count: 1 }] });
    const list = within(await chooseScript()).getByTestId('group-script-orgs');
    expect(within(list).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Customer One1 device', '2 organizations without a known name2 devices']);
  });
});

describe('the devices are others than the ones the person confirmed', () => {
  const four = previewOf({ count: 4, previewDigest: NEW_DIGEST, groups: [{ groupId: 'group-1', count: 2 }, { groupId: 'group-2', count: 3 }] });

  it('asks again with the new number, and sends that number when it is confirmed', async () => {
    await chooseScript();
    override = changedTo(four);
    confirm();

    expect(await screen.findByTestId('group-script-changed')).toHaveTextContent(/Nothing ran\. There are now 4 devices/);
    expect(screen.getByTestId('group-script-confirm')).toHaveTextContent('will run on 4 devices');
    expect(screen.getByTestId('group-script-group-group-2')).toHaveTextContent('3 devices');
    // The dialog says it; a message on top would say it twice.
    expect(mockToast).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    override = admitAll;
    await runButtonOn();
    expect(executeCalls()).toHaveLength(1);
    confirm();
    await waitFor(() => expect(executeCalls()).toHaveLength(2));
    expect(bodyOf(executeCalls()[1])).toMatchObject({
      target: { type: 'groups', groupIds: ['group-1', 'group-2'] }, confirmedCount: 4, previewDigest: NEW_DIGEST,
    });
  });

  it('asks again when another device took the place of one, although the number is the same', async () => {
    await chooseScript();
    override = changedTo(previewOf({ previewDigest: NEW_DIGEST }));
    confirm();
    expect(await screen.findByTestId('group-script-changed')).toHaveTextContent('There are now 3 devices');
    expect(executeCalls()).toHaveLength(1);
  });

  it('takes no press on the question that came back for about a second, and announces the new number', async () => {
    await chooseScript();
    // The region is there before its text is, so that the text is read out.
    const region = screen.getByTestId('group-script-status');
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toBeEmptyDOMElement();
    override = changedTo(four);
    confirm();
    await screen.findByTestId('group-script-changed');
    expect(screen.getByTestId('group-script-status')).toBe(region);
    expect(region).toHaveTextContent('There are now 4 devices');

    confirm();
    await act(async () => { await new Promise((done) => setTimeout(done, 300)); });
    confirm();
    await act(async () => { await new Promise((done) => setTimeout(done, 50)); });
    expect(executeCalls()).toHaveLength(1);

    await runButtonOn();
    confirm();
    await waitFor(() => expect(executeCalls()).toHaveLength(2));
  });

  it('says why and offers no Run when no device is left', async () => {
    await chooseScript();
    override = changedTo(previewOf({
      count: 0,
      groups: [
        { groupId: 'group-1', count: 0 },
        { groupId: 'group-2', count: 0, refused: true, execution: { source: 'refused', reason: 'unexplained_members', memberCount: 2 } },
      ],
    }));
    confirm();
    expect(await screen.findByTestId('group-script-changed')).toHaveTextContent(/Nothing ran/);
    expect(screen.getByTestId('group-script-confirm')).toHaveTextContent('have no devices you can run a script on');
    expect(screen.getByTestId('group-script-confirm')).not.toHaveTextContent('will run on');
    await act(async () => { await new Promise((done) => setTimeout(done, 1100)); });
    runButtonOff();
  });

  it('says why and offers no Run when there are more devices than a run takes', async () => {
    await chooseScript();
    override = changedTo(previewOf({ count: 512 }));
    confirm();
    await screen.findByTestId('group-script-changed');
    expect(screen.getByTestId('group-script-confirm')).toHaveTextContent('contain 512 devices; a script can run on at most 500');
    runButtonOff();
  });

  it('says that nothing ran and offers no Run when the answer holds no number', async () => {
    await chooseScript();
    override = executeAnswer({ error: 'changed', code: 'GROUP_TARGET_CHANGED' }, 409);
    confirm();
    expect(await screen.findByRole('alert')).toHaveTextContent(/changed after you were asked\. Nothing ran/);
    runButtonOff();
  });

  it('says that nothing ran when the organization at the top changed before the answer', async () => {
    await chooseScript();
    let release = () => {};
    const held = new Promise<void>((done) => { release = done; });
    const serve = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation(async (url, init) => {
      if (/\/execute$/.test(String(url))) { await held; return changedTo(four)(String(url), init as RequestInit)!; }
      return serve(url, init);
    });
    confirm();
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' }));
    await act(async () => { release(); await held; });
    await waitFor(() => expect(errorToasts().map((toast) => toast.message)).toEqual([expect.stringMatching(/Nothing ran/)]));
    expect(screen.queryByTestId('group-script-confirm')).not.toBeInTheDocument();
  });
});

describe('what the server leaves out or refuses is said on the page', () => {
  const refusedGroup: GroupPart = {
    groupId: 'group-2', count: 0, refused: true, execution: { source: 'refused', reason: 'unexplained_members', memberCount: 5 },
  };

  it('a group that may not be used as a target: no device of it, how many are left out and why', async () => {
    present = previewOf({ count: 2, groups: [{ groupId: 'group-1', count: 2 }, refusedGroup] });
    const row = within(await chooseScript()).getByTestId('group-script-group-group-2');
    expect(row).toHaveTextContent('0 devices');
    expect(row).toHaveTextContent('will skip this group');
    expect(row).toHaveTextContent('holds members its definition does not explain');
    expect(row).toHaveTextContent('5 devices of this group are left out.');
    expect(within(screen.getByTestId('group-script-group-group-1')).queryByTestId('group-execution-notice-group-1')).not.toBeInTheDocument();
  });

  it('a reviewed group: how many devices are admitted, how many are not, and where to review them', async () => {
    present = previewOf({
      count: 3,
      groups: [{ groupId: 'group-1', count: 2 }, { groupId: 'group-2', count: 1, execution: { source: 'admissions', memberCount: 5, admitted: 1, proposed: 4, removalProposed: 0 } }],
    });
    const row = within(await chooseScript()).getByTestId('group-script-group-group-2');
    expect(row).toHaveTextContent('1 device');
    expect(row).toHaveTextContent('Runs on 1 admitted device. 4 proposals are not admitted.');
    expect(within(row).getByTestId('group-execution-review-link')).toHaveAttribute('href', reviewListHref('group-2', 'proposed'));
  });

  it.each([
    ['a person of the partner: where to review them', 'partner'],
    ['a person of one organization: no link', 'organization'],
  ] as const)('a partner-wide reviewed group for %s', async (_label, scope) => {
    useAuthStore.setState({ tokens: { accessToken: `x.${btoa(JSON.stringify({ scope }))}.y` } as never });
    override = (url) => (url.split('?')[0] === '/device-groups' ? json({
      data: [
        { id: 'group-1', name: 'Servers', type: 'static', deviceCount: 2, deviceIds: [DEV_A, DEV_B] },
        { id: 'group-2', name: 'All tagged devices', type: 'dynamic', ownerScope: 'partner', partnerId: 'p-1', orgId: null, deviceCount: 5 },
      ],
      total: 2,
    }) : undefined);
    present = previewOf({
      groups: [{ groupId: 'group-1', count: 2 }, { groupId: 'group-2', count: 1, execution: { source: 'admissions', memberCount: 5, admitted: 1, proposed: 4, removalProposed: 0 } }],
    });
    const row = within(await chooseScript()).getByTestId('group-script-group-group-2');
    expect(row).toHaveTextContent('Runs on 1 admitted device. 4 proposals are not admitted.');
    expect(within(row).queryAllByTestId('group-execution-review-link')).toHaveLength(scope === 'partner' ? 1 : 0);
  });

  it('devices at sites the person has no access to', async () => {
    present = previewOf({ outsideSites: 2 });
    expect(await chooseScript()).toHaveTextContent('2 devices in these groups are at sites you have no access to. They are left out.');
  });

  it('opens a list of the reasons, with no script to choose, when every device is left out', async () => {
    present = previewOf({
      count: 0,
      groups: [refusedGroup, { groupId: 'group-1', count: 0, execution: { source: 'admissions', memberCount: 3, admitted: 0, proposed: 3, removalProposed: 0 } }],
    });
    await pressRunScript();
    const reasons = await screen.findByTestId('group-script-none');
    expect(reasons).toHaveTextContent('have no devices you can run a script on');
    expect(within(reasons).getByTestId('group-script-group-group-2')).toHaveTextContent('will skip this group');
    expect(within(reasons).getByTestId('group-script-group-group-1')).toHaveTextContent('Runs on 0 devices until members are admitted.');
    expect(screen.queryByTestId('script-picker-row-script-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('group-script-run')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('group-script-none-close'));
    expect(screen.queryByTestId('group-script-none')).not.toBeInTheDocument();
  });

  it.each([
    ['is at other sites', { outsideSites: 2, groups: [{ groupId: 'group-1', count: 0 }, { groupId: 'group-2', count: 0 }] },
      '2 devices in these groups are at sites you have no access to. They are left out.'],
    ['waits for a person to admit it', { groups: [{ groupId: 'group-1', count: 0, execution: { source: 'admissions' as const, memberCount: 3, admitted: 0, proposed: 3, removalProposed: 0 } }, { groupId: 'group-2', count: 0 }] },
      'Runs on 0 devices until members are admitted.'],
  ])('opens the list of reasons when every device %s', async (_why, part, reason) => {
    present = previewOf({ count: 0, ...part });
    await pressRunScript();
    expect(await screen.findByTestId('group-script-none')).toHaveTextContent(reason);
    expect(mockToast).not.toHaveBeenCalled();
  });

  it('opens nothing when the selected groups are empty', async () => {
    present = previewOf({ count: 0, groups: [{ groupId: 'group-1', count: 0 }, { groupId: 'group-2', count: 0 }] });
    await pressRunScript();
    await waitFor(() => expect(errorToasts()).toEqual([expect.objectContaining({ message: expect.stringMatching(/have no devices you can run a script on/) })]));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('refuses more devices than a run takes before a script is chosen', async () => {
    present = previewOf({ count: 501 });
    await pressRunScript();
    await waitFor(() => expect(errorToasts()).toEqual([
      expect.objectContaining({ message: expect.stringMatching(/contain 501 devices; a script can run on at most 500/) }),
    ]));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('refuses more groups than a run takes without asking the server', async () => {
    const many = Array.from({ length: 501 }, (_, i) => ({ id: `group-${i}`, name: i === 0 ? 'Servers' : `Group ${i}`, type: 'static', deviceCount: 1, deviceIds: [DEV_A] }));
    override = (url) => (url.split('?')[0] === '/device-groups' ? json({ data: many, total: many.length }) : undefined);
    // The box ticks one page, and the ticks stay over the pages.
    window.history.replaceState(null, '', '/devices/groups#size=200');
    render(<DeviceGroupsPage />);
    await screen.findByText('Servers');
    fireEvent.click(screen.getByLabelText('Select all on this page'));
    for (const page of [2, 3]) {
      fireEvent.click(screen.getByTestId(`device-groups-pager-page-${page}`));
      fireEvent.click(screen.getByLabelText('Select all on this page'));
    }
    fireEvent.click(screen.getByTestId('groups-run-script'));
    await waitFor(() => expect(errorToasts()).toEqual([expect.objectContaining({ message: 'A run can target at most 500 groups.' })]));
    expect(previewCalls()).toHaveLength(0);
  }, 30_000);

  const partnerRefusal = { error: 'server text', code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: ['group-2'] };
  it.each([
    ['a person without access to all organizations', partnerRefusal, 403, "Workstations: Running a script on a partner-wide device group requires access to all of the partner's organizations."],
    ['a person of one organization', partnerRefusal, 400, 'Workstations: Partner-wide device groups cannot be used for this run.'],
    ['a group that is gone', { error: 'server text', code: 'GROUP_NOT_FOUND', groupIds: ['group-2'] }, 404, 'This group no longer exists, or you have no access to it: Workstations. Nothing ran.'],
  ])('names the group and the reason for %s, before a script is chosen and after the question', async (_who, body, status, message) => {
    // A deleted group leaves the list as well: the page reads it again.
    const readsAgain = status === 404 ? 1 : 0;
    override = (url) => (url === PREVIEW_URL ? json(body, status) : undefined);
    await pressRunScript();
    await waitFor(() => expect(errorToasts().map((toast) => toast.message)).toEqual([message]));
    await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
    expect(listReads()).toBe(1 + readsAgain);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    override = executeAnswer(body, status);
    fireEvent.click(await screen.findByTestId('groups-run-script'));
    fireEvent.click(await screen.findByTestId('script-picker-row-script-1'));
    await screen.findByTestId('group-script-confirm');
    confirm();
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    runButtonOff();
    // Said once, beside the button.
    expect(errorToasts()).toHaveLength(1);
    await waitFor(() => expect(listReads()).toBe(1 + 2 * readsAgain));
  });

  it('tells two groups with the same name apart by their owner', async () => {
    useOrgStore.setState({
      currentOrgId: null, allOrgs: true,
      organizations: [{ id: 'org-1', partnerId: 'p-1', name: 'Customer One' } as never, { id: 'org-2', partnerId: 'p-1', name: 'Customer Two' } as never],
    });
    const listed = LIST_RESPONSES['/device-groups'] as { data: Record<string, unknown>[] };
    override = (url) => {
      const path = url.split('?')[0];
      if (path === '/device-groups') return json({ ...listed, data: listed.data.map((group, i) => ({ ...group, name: 'Servers', orgId: `org-${i + 1}` })) });
      if (path === PREVIEW_URL) return json({ error: 'server text', code: 'GROUP_NOT_FOUND', groupIds: ['group-1', 'group-2'] }, 404);
      return undefined;
    };
    render(<DeviceGroupsPage />);
    await waitFor(() => expect(screen.getAllByText('Servers')).toHaveLength(2));
    // First checkbox is "select all groups".
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    fireEvent.click(await screen.findByTestId('groups-run-script'));
    await waitFor(() => expect(errorToasts().map((toast) => toast.message)).toEqual([
      expect.stringMatching(/Servers · Customer One, Servers · Customer Two/),
    ]));
  });

  it.each([
    ['the request fails', () => json({ error: 'Something else' }, 500), /Something else/],
    ['the answer holds no preview', () => json({ data: { count: 3 } }), /Could not read the devices of the selected groups/],
    ['the person has to sign in with MFA', () => json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403), /MFA|multi-factor/i],
  ])('opens nothing and says so when %s', async (_what, answer, message) => {
    override = (url) => (url === PREVIEW_URL ? answer() : undefined);
    await pressRunScript();
    await waitFor(() => expect(errorToasts()).toEqual([expect.objectContaining({ message: expect.stringMatching(message) })]));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(executeCalls()).toHaveLength(0);
  });
});

describe('Schedule… in the script dialog of the Groups page (#15673)', () => {
  const RIGHTS = ['devices', 'scripts', 'automations', 'organizations'].flatMap((resource) =>
    ['read', 'write', 'execute'].map((action) => ({ resource, action })));
  const person = (change: Record<string, unknown> = {}) =>
    useAuthStore.setState({ user: { id: 'user-1', permissions: RIGHTS, canManagePartnerWide: true, ...change } as never });
  const flows = (enabled: boolean, loaded = true) =>
    useFeaturesStore.setState((s) => ({ features: { ...s.features, flows: enabled }, loaded, load: async () => {} }));
  const withoutScheduling = () => person({ permissions: RIGHTS.filter((right) => right.resource !== 'automations') });

  const withoutReadingScripts = () =>
    person({ permissions: RIGHTS.filter((right) => !(right.resource === 'scripts' && right.action === 'read')) });
  const OTHER_SITES = '2 devices in these groups are at sites you have no access to. They are left out.';
  const LIMIT = 'The limit of 500 counts for each organization when it runs.';

  type Owner = { orgId?: string | null; ownerScope?: 'partner' | 'organization' };
  const ofOrg = (orgId: string): Owner => ({ orgId, ownerScope: 'organization' });
  const partnerWide: Owner = { orgId: null, ownerScope: 'partner' };
  /** Whose the groups Servers and Workstations are. */
  const owners = (servers: Owner, workstations: Owner = servers) => {
    override = (url) => (url.split('?')[0] === '/device-groups'
      ? json({
          data: [
            { id: 'group-1', name: 'Servers', type: 'static', deviceCount: 2, deviceIds: [DEV_A, DEV_B], ...servers },
            { id: 'group-2', name: 'Workstations', type: 'static', deviceCount: 2, deviceIds: [DEV_B, DEV_C], ...workstations },
          ],
          total: 2,
        })
      : url.split('?')[0] === '/scripts'
        ? json({
            data: [
              { id: 'script-1', name: 'Restart service', language: 'powershell', osTypes: ['windows'], runAs: 'user', orgId: null },
              { ...(LIST_RESPONSES['/scripts'] as { data: object[] }).data[1], orgId: null },
              { id: 'script-one', name: 'Of customer one', language: 'powershell', osTypes: ['windows'], runAs: 'system', orgId: 'org-1' },
              { id: 'script-up', name: 'Elevated', language: 'powershell', osTypes: ['windows'], runAs: 'elevated', orgId: null },
            ],
            pagination: { page: 1, limit: 100, total: 4 },
          })
        : undefined);
  };

  const scheduleButton = (scriptId = 'script-1') => screen.findByTestId(`script-picker-schedule-${scriptId}`);
  const entries = () => Object.keys(sessionStorage).filter((slot) => slot.startsWith(FLOW_PREFILL_STORAGE_PREFIX));
  const editorOpened = () => waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
  const stored = () => readFlowPrefill(flowPrefillKeyOf(vi.mocked(navigateTo).mock.calls[0]![0].split('#')[1]!)!, 'user-1')!.prefill;
  const nothingHappened = () => {
    expect(entries()).toEqual([]);
    expect(navigateTo).not.toHaveBeenCalled();
    expect(executeCalls()).toHaveLength(0);
  };
  /** Above the limit the server names neither the organizations nor the operating systems. */
  const tooMany = (count = 1200) => previewOf({ count, osTypes: count > 500 ? [] : ['windows'] });

  beforeEach(() => {
    sessionStorage.clear();
    window.history.replaceState(null, '', '/devices/groups#review=all');
    vi.mocked(navigateTo).mockResolvedValue('soft');
    person();
    flows(true);
    owners(ofOrg('org-1'));
  });
  afterEach(() => {
    window.history.replaceState(null, '', '/');
    flows(false, false);
  });

  it('stores the group, not its devices, and opens the editor; no script is sent', async () => {
    await pressRunScript('Servers');
    const before = calls().length;
    fireEvent.click(await scheduleButton());
    await editorOpened();

    expect(vi.mocked(navigateTo).mock.calls[0]![0]).toMatch(/^\/flows\/new#from=@[0-9a-f]{32}$/);
    expect(stored()).toEqual({
      owner: { scope: 'organization', orgId: 'org-1' },
      script: { id: 'script-1', name: 'Restart service' },
      target: { type: 'groups', items: [{ id: 'group-1', name: 'Servers' }] },
      flowName: 'Restart service on Servers',
      from: '/devices/groups#review=all',
    });
    expect(sessionStorage.getItem(entries()[0]!)).not.toMatch(new RegExp([DEV_A, DEV_B].join('|')));
    // Scripts are read; nothing is sent.
    expect(calls().slice(before).filter((c) => c.init?.method && c.init.method !== 'GET')).toEqual([]);
    expect(executeCalls()).toHaveLength(0);
    expect(screen.queryByTestId('group-script-confirm')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('stores two groups of one organization, the parameters and the identity', async () => {
    await pressRunScript();
    fireEvent.click(await scheduleButton('script-2'));
    fireEvent.change(await screen.findByDisplayValue('lab'), { target: { value: 'prod' } });
    fireEvent.change(screen.getByTestId('script-param-run-as'), { target: { value: 'user' } });
    fireEvent.click(screen.getByTestId('script-picker-schedule'));
    await editorOpened();
    expect(stored()).toMatchObject({
      owner: { scope: 'organization', orgId: 'org-1' },
      parameters: { suffix: 'prod' },
      runAs: 'user',
      target: { type: 'groups', items: [{ id: 'group-1', name: 'Servers' }, { id: 'group-2', name: 'Workstations' }] },
      flowName: 'Rename host on 2 device groups',
    });
  });

  it('takes the organization of the group, not the one at the top', async () => {
    owners(ofOrg('org-9'));
    await pressRunScript('Servers');
    fireEvent.click(await scheduleButton());
    await editorOpened();
    expect(stored().owner).toEqual({ scope: 'organization', orgId: 'org-9' });
  });

  it('opens nothing and says so when the organization of a group is not known', async () => {
    owners({}, ofOrg('org-1'));
    await pressRunScript();
    fireEvent.click(await scheduleButton());
    expect(await screen.findByText('The organization of the devices could not be read. Try again.')).toBeInTheDocument();
    nothingHappened();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('a partner-wide group makes a partner-wide flow', async () => {
    owners(partnerWide);
    await pressRunScript('Servers');
    fireEvent.click(await scheduleButton());
    await editorOpened();
    expect(stored()).toMatchObject({ owner: { scope: 'partner' }, target: { type: 'groups', items: [{ id: 'group-1', name: 'Servers' }] } });
  });

  const blocked = async (reason: string, scriptId = 'script-1') => {
    const button = await scheduleButton(scriptId);
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(reason);
    fireEvent.click(button);
    nothingHappened();
    // The run of today is not touched by it.
    expect(screen.getByTestId(`script-picker-row-${scriptId}`)).toBeEnabled();
  };

  it('a partner-wide group without that right: disabled, with the reason', async () => {
    person({ canManagePartnerWide: false });
    owners(partnerWide);
    await pressRunScript('Servers');
    await blocked('Only people who manage partner-wide items can schedule on this group.');
  });

  it('a partner-wide group with a script of one organization: disabled in that row alone', async () => {
    owners(partnerWide);
    await pressRunScript('Servers');
    await blocked('A partner-wide schedule takes only partner-wide and built-in scripts.', 'script-one');
    expect(await scheduleButton()).toBeEnabled();
  });

  it.each([
    ['a partner-wide group beside an organization\'s group', partnerWide, ofOrg('org-1')],
    ['groups of two organizations', ofOrg('org-1'), ofOrg('org-2')],
  ])('%s: disabled, with the reason', async (_what, servers, workstations) => {
    owners(servers, workstations);
    await pressRunScript();
    await blocked('A schedule belongs to one organization. Choose devices of one organization, or a partner-wide device group.');
  });

  it('a script of another organization than the group: disabled, with the reason', async () => {
    owners(ofOrg('org-2'));
    await pressRunScript('Servers');
    await blocked('This script belongs to another organization than the chosen devices or groups.', 'script-one');
  });

  it('an elevated script for a person who cannot choose an identity: disabled, with the reason', async () => {
    person({ permissions: RIGHTS.filter((right) => !(right.resource === 'scripts' && right.action === 'write')) });
    await pressRunScript('Servers');
    await blocked('A schedule cannot run a script elevated. Choose another identity.', 'script-up');
  });

  it('without the right to change automations: disabled, with the reason, and the script still runs', async () => {
    withoutScheduling();
    await pressRunScript('Servers');
    await blocked('Scheduling needs the permission to change automations.');
    fireEvent.click(screen.getByTestId('script-picker-row-script-1'));
    expect(await screen.findByTestId('group-script-confirm')).toHaveTextContent('Restart service');
  });

  it('without flows there is no button', async () => {
    flows(false);
    await pressRunScript('Servers');
    await screen.findByTestId('script-picker-row-script-1');
    expect(screen.queryByTestId('script-picker-schedule-script-1')).not.toBeInTheDocument();
  });

  const stayFirst = async () => {
    vi.mocked(navigateTo).mockResolvedValueOnce('stayed');
    fireEvent.click(await scheduleButton());
    await waitFor(() => expect(entries()).toEqual([]));
    await waitFor(() => expect(screen.getByTestId('script-picker-row-script-1')).toBeEnabled());
    vi.mocked(navigateTo).mockClear();
  };
  it.each<[string, () => void, (() => Promise<void>)?]>([
    ['beside Schedule…', () => {}],
    ['without flows', () => flows(false)],
    ['without the right to schedule', withoutScheduling],
    ['after a press on Schedule… that did not leave the page', () => {}, stayFirst],
  ])('a click on the script asks, and the confirmed run sends the same one request: %s', async (_when, arrange, first) => {
    arrange();
    const lists = override;
    override = (url, init) => admitAll(url, init) ?? lists(url, init);
    await pressRunScript();
    await first?.();
    fireEvent.click(await screen.findByTestId('script-picker-row-script-1'));
    await screen.findByTestId('group-script-confirm');
    expect(executeCalls()).toHaveLength(0);
    confirm();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    expect(executeCalls()).toHaveLength(1);
    expect(executeCalls()[0].url).toBe('/scripts/script-1/execute');
    expect(executeCalls()[0].init?.method).toBe('POST');
    expect(bodyOf(executeCalls()[0])).toEqual({
      target: { type: 'groups', groupIds: ['group-1', 'group-2'] }, confirmedCount: 3, previewDigest: DIGEST, runAs: 'user',
    });
    expect(entries()).toEqual([]);
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('two quick presses open the editor once', async () => {
    await pressRunScript('Servers');
    const button = await scheduleButton();
    fireEvent.click(button);
    fireEvent.click(button);
    await editorOpened();
    await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
    expect(navigateTo).toHaveBeenCalledTimes(1);
    expect(entries()).toHaveLength(1);
  });

  it.each<[string, () => void]>([
    ['Cancel', () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /^cancel$/i }))],
    ['another organization at the top', () => act(() => useOrgStore.setState({ currentOrgId: 'org-2' }))],
  ])('after %s the late end of a press does not close the next dialog, which takes its own press', async (_what, leave) => {
    let arrive!: (mode: 'soft') => void;
    vi.mocked(navigateTo).mockReturnValueOnce(new Promise((done) => { arrive = done; }));
    await pressRunScript('Servers');
    fireEvent.click(await scheduleButton());
    await editorOpened();
    leave();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    if (!screen.queryByTestId('groups-run-script')) fireEvent.click(screen.getAllByRole('checkbox')[1]!);
    fireEvent.click(await screen.findByTestId('groups-run-script'));
    await scheduleButton();
    await act(async () => { arrive('soft'); });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(await scheduleButton());
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(2));
  });

  it('a page that is not left keeps the dialog and no choice', async () => {
    vi.mocked(navigateTo).mockResolvedValue('stayed');
    await pressRunScript('Servers');
    fireEvent.click(await scheduleButton());
    await editorOpened();
    await waitFor(() => expect(entries()).toEqual([]));
    expect(screen.getByTestId('script-picker-row-script-1')).toBeEnabled();
    expect(screen.getByText('1 group selected')).toBeInTheDocument();
  });

  it('a browser that stores nothing keeps the dialog open and says so', async () => {
    const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    try {
      await pressRunScript('Servers');
      fireEvent.click(await scheduleButton());
      expect(await screen.findByText('The browser did not store the choice, so the editor cannot open with it.')).toBeInTheDocument();
      expect(navigateTo).not.toHaveBeenCalled();
      expect(screen.getByTestId('script-picker-row-script-1')).toBeEnabled();
    } finally {
      refuse.mockRestore();
    }
  });

  it('an identity the person may no longer choose is not stored: the dialog says so', async () => {
    await pressRunScript('Servers');
    fireEvent.click(await scheduleButton('script-2'));
    await screen.findByDisplayValue('lab');
    fireEvent.change(screen.getByTestId('script-param-run-as'), { target: { value: 'user' } });
    act(() => person({ permissions: RIGHTS.filter((right) => !(right.resource === 'scripts' && right.action === 'write')) }));
    fireEvent.click(screen.getByTestId('script-picker-schedule'));
    expect(await screen.findByText("You can no longer choose the identity. Take the script's own.")).toBeInTheDocument();
    nothingHappened();
  });

  it.each([
    ['up to the limit', 3, OTHER_SITES],
    ['above it, with the line about the limit', 1200, `${LIMIT} ${OTHER_SITES}`],
  ])('says in both steps that devices at other sites are left out: %s', async (_what, count, text) => {
    present = previewOf({ count, outsideSites: 2 });
    await pressRunScript('Servers');
    const button = await scheduleButton('script-2');
    expect(within(screen.getByTestId('script-picker-notices')).getByText(text)).toBeVisible();
    fireEvent.click(button);
    await screen.findByDisplayValue('lab');
    expect(within(screen.getByTestId('script-picker-notices')).getByText(text)).toBeVisible();
  });

  describe('more devices than one run takes', () => {
    it('the right to read scripts counts as it is when the number arrives', async () => {
      const release = hold(/group-target\/preview$/);
      await pressRunScript();
      act(() => withoutReadingScripts());
      await release();
      expect(errorToasts()).toHaveLength(1);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    beforeEach(() => { present = tooMany(); });

    it('1,200 devices: the picker opens, running is disabled with the number, Schedule… says that the limit counts per organization', async () => {
      await pressRunScript('Servers');
      const row = await screen.findByTestId('script-picker-row-script-1');
      expect(row).toBeDisabled();
      expect(row).toHaveAccessibleDescription(/contain 1,?200 devices; a script can run on at most 500/);
      expect(screen.getByTestId('script-picker-notices')).toHaveTextContent('The limit of 500 counts for each organization when it runs.');
      expect(errorToasts()).toEqual([]);
      fireEvent.click(row);
      expect(screen.queryByTestId('group-script-confirm')).not.toBeInTheDocument();

      fireEvent.click(await scheduleButton());
      await editorOpened();
      expect(stored().target).toEqual({ type: 'groups', items: [{ id: 'group-1', name: 'Servers' }] });
      expect(executeCalls()).toHaveLength(0);
    });

    it('the parameter step cannot run either', async () => {
      await pressRunScript('Servers');
      fireEvent.click(await scheduleButton('script-2'));
      await screen.findByDisplayValue('lab');
      expect(within(screen.getByRole('dialog')).getByRole('button', { name: /run script/i })).toBeDisabled();
      expect(screen.getByTestId('script-picker-schedule')).toBeEnabled();
    });

    it('up to the limit there is no word about it', async () => {
      present = tooMany(500);
      await pressRunScript('Servers');
      expect(await screen.findByTestId('script-picker-row-script-1')).toBeEnabled();
      expect(screen.getByTestId('script-picker-notices')).toHaveTextContent('');
    });

    it.each<[string, () => void]>([
      ['without flows', () => flows(false)],
      ['while it is not known whether flows are on', () => flows(true, false)],
      ['without the right to schedule', withoutScheduling],
      ['without the right to read scripts', withoutReadingScripts],
      ['for a group whose organization is not known', () => owners({}, ofOrg('org-1'))],
      ['for groups of two owners', () => owners(partnerWide, ofOrg('org-1'))],
      ['for a partner-wide group without that right', () => { person({ canManagePartnerWide: false }); owners(partnerWide); }],
    ])('%s: the message of today, no picker', async (_what, arrange) => {
      arrange();
      await pressRunScript();
      await waitFor(() => expect(errorToasts()).toEqual([
        expect.objectContaining({ message: expect.stringMatching(/contain 1,?200 devices; a script can run on at most 500/) }),
      ]));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('a click that still arrives at the run path is stopped', async () => {
      const { result } = renderHook(useGroupScriptRun, {
        initialProps: { selectedGroupIds: new Set(['group-1']), organizationName: () => undefined, onRan: vi.fn(), onStale: vi.fn() },
      });
      await act(() => result.current.start([{ id: 'group-1', name: 'Servers', orgId: 'org-1' }]));
      type PickerProps = ComponentProps<typeof ScriptPickerModal>;
      const picker = () => Children.toArray((result.current.dialogs as ReactElement<{ children: ReactNode }>).props.children)
        .find((child): child is ReactElement<PickerProps> => isValidElement(child) && child.type === ScriptPickerModal)!.props;
      expect(picker().isOpen).toBe(true);
      let taken: unknown;
      act(() => { taken = picker().onSelect({ id: 'script-1', name: 'Restart service' } as never, 'system'); });
      expect(taken).toBe(false);
      expect(picker().isOpen).toBe(true);
    });

    it('the rights count that the person has when the number arrives', async () => {
      const release = hold(/group-target\/preview$/);
      await pressRunScript();
      act(() => withoutScheduling());
      await release();
      expect(errorToasts()).toHaveLength(1);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
  });

  it('no device in the groups: as today, no picker', async () => {
    present = previewOf({ count: 0, groups: [{ groupId: 'group-1', count: 0 }, { groupId: 'group-2', count: 0 }] });
    await pressRunScript();
    await waitFor(() => expect(errorToasts()).toHaveLength(1));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('the script run of the Groups page', () => {
  const src = resolve(__dirname, '../..');
  const isFile = (path: string) => existsSync(path) && statSync(path).isFile();
  const resolveImport = (from: string, spec: string) => {
    const base = spec.startsWith('@/') ? join(src, spec.slice(2)) : spec.startsWith('.') ? resolve(dirname(from), spec) : null;
    return base === null ? undefined : [base, `${base}.tsx`, `${base}.ts`, join(base, 'index.ts'), join(base, 'index.tsx')].find(isFile);
  };
  const source = (path: string) => readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  /** Every module the page loads, with its source. */
  function loadedModules() {
    const modules = new Map<string, string>();
    const queue = [join(src, 'components/devices/DeviceGroupsPage.tsx')];
    while (queue.length > 0) {
      const path = queue.shift()!;
      if (modules.has(path)) continue;
      const text = source(path);
      modules.set(path, text);
      for (const [, spec] of text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
        const target = resolveImport(path, spec);
        if (target && /\.tsx?$/.test(target)) queue.push(target);
      }
    }
    return modules;
  }

  it('is posted by one module of the page, with the chosen groups', () => {
    const modules = loadedModules();
    const name = (path: string) => relative(src, path);
    const page = [...modules].filter(([path]) => /^components\/devices\/[^/]*Group[^/]*\.tsx?$/.test(name(path)));
    expect(page.length).toBeGreaterThan(3);

    const posting = page.filter(([, text]) => /\/execute[`"']/.test(text));
    expect(posting.map(([path]) => name(path))).toEqual(['components/devices/GroupScriptRun.tsx']);
    expect(posting[0]![1]).not.toMatch(/deviceIds|\/device-groups\//);

    // The page's other modules hand it the groups.
    for (const [path, text] of page) {
      expect(text, name(path)).not.toMatch(/\b(executeScript|postScriptExecute|useScriptRun)\s*\(/);
    }
  });
});
