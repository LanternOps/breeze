import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MonitorEditor from './MonitorEditor';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { rememberMonitorsList } from './monitorsListAddress';

const user = vi.hoisted(() => ({ id: 'u1', permissions: [] as Array<{ resource: string; action: string }> }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { currentOrgId: string | null }) => unknown) => selector({ currentOrgId: 'org-1' }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'organization', orgId: 'org-1', partnerId: null } }),
}));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({ isPartnerScope: false, defaultOwnerScope: 'organization' }),
}));

const request = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const MONITOR = {
  id: 'm1', name: 'Disk full', description: '', kind: 'disk', enabled: true,
  condition: { operator: 'gt', value: 90, durationMinutes: 5 }, severity: 'high', cooldownMinutes: 5, autoResolve: false,
  responses: [], deliveryMode: 'none', deliveryChannelIds: [], escalationPolicyId: null, recurrenceThreshold: null,
  recurrenceWindowHours: null, recurrenceActions: [], pauseResponsesOnEscalation: true, aiAgentId: null,
  orgId: 'org-1', partnerId: null, attachments: [{ id: 'a1', configPolicyId: 'pol-1', policyName: 'Servers', enabled: true, overrides: null }],
};

const confirm = vi.fn();
const back = () => !document.dispatchEvent(new Event('astro:before-preparation', { cancelable: true }));

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
  window.location.hash = '';
  user.permissions = [{ resource: 'alerts', action: 'write' }];
  confirm.mockReset().mockReturnValue(false);
  vi.stubGlobal('confirm', confirm);
  request.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return json({ data: { id: 'm-new' } }, 201);
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    if (url === '/monitor-definitions/m1') return json({ data: MONITOR });
    return json({ data: [] });
  });
});
afterEach(() => vi.unstubAllGlobals());

const rename = (value: string) => fireEvent.change(screen.getByTestId('monitor-editor-name'), { target: { value } });

describe('leaving the monitor editor', () => {
  it('asks before unsaved changes are dropped, and staying keeps them', async () => {
    render(<MonitorEditor monitorId="m1" />);
    await screen.findByTestId('monitor-editor-name');
    expect(back()).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    rename('Renamed');
    await waitFor(() => expect(back()).toBe(true));
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/unsaved changes/i));
    expect(screen.getByTestId('monitor-editor-name')).toHaveValue('Renamed');
  });

  it('a created monitor leaves without a question', async () => {
    vi.mocked(navigateTo).mockImplementation(async () => { back(); return 'soft'; });
    render(<MonitorEditor />);
    rename('New one');
    fireEvent.click(screen.getByTestId('monitor-editor-save'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/alerts/monitors/m-new'));
    expect(confirm).not.toHaveBeenCalled();
  });

  it('a monitor deleted with unsaved changes leaves without a question, and the Delete question named its policy', async () => {
    vi.mocked(navigateTo).mockImplementation(async () => { back(); return 'soft'; });
    render(<MonitorEditor monitorId="m1" />);
    await screen.findByTestId('monitor-editor-name');
    rename('Renamed');
    fireEvent.click(screen.getByTestId('monitor-editor-delete'));
    expect(screen.getByText(/It is attached to 1 configuration policy/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('monitor-editor-delete-confirm'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/alerts/monitors'));
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe('back to the monitors list as it was', () => {
  const LIST = '/alerts/monitors#q=disk&page=2';
  beforeEach(() => rememberMonitorsList('u1', 'org-1', '#q=disk&page=2'));
  const breadcrumb = () => screen.getByRole('link', { name: 'Monitors' });

  it('the breadcrumb and Cancel open it', async () => {
    render(<MonitorEditor monitorId="m1" />);
    expect(await screen.findByTestId('monitor-editor-cancel')).toHaveAttribute('href', LIST);
    expect(breadcrumb()).toHaveAttribute('href', LIST);
  });

  it('a new monitor: Cancel and the breadcrumb open it too', () => {
    render(<MonitorEditor />);
    expect(screen.getByTestId('monitor-editor-cancel')).toHaveAttribute('href', LIST);
    expect(breadcrumb()).toHaveAttribute('href', LIST);
  });

  it('a monitor that could not be read: the breadcrumb opens it', async () => {
    request.mockImplementation(async () => json({}, 404));
    render(<MonitorEditor monitorId="m1" />);
    await screen.findByTestId('monitor-editor-not-found');
    expect(breadcrumb()).toHaveAttribute('href', LIST);
  });

  it('Save opens it, without a question', async () => {
    vi.mocked(navigateTo).mockImplementation(async () => { back(); return 'soft'; });
    render(<MonitorEditor monitorId="m1" />);
    await screen.findByTestId('monitor-editor-name');
    rename('Renamed');
    fireEvent.click(screen.getByTestId('monitor-editor-save'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(LIST));
    expect(confirm).not.toHaveBeenCalled();
  });

  it('a refused Save stays, with what was typed', async () => {
    const route = request.getMockImplementation()!;
    request.mockImplementation((url, init) => (init?.method === 'PATCH' ? Promise.resolve(json({ error: 'no' }, 400)) : route(url, init)));
    render(<MonitorEditor monitorId="m1" />);
    await screen.findByTestId('monitor-editor-name');
    rename('Renamed');
    fireEvent.click(screen.getByTestId('monitor-editor-save'));
    await screen.findByTestId('monitor-editor-error');
    expect(navigateTo).not.toHaveBeenCalled();
    expect(screen.getByTestId('monitor-editor-name')).toHaveValue('Renamed');
  });

  it('Delete opens it', async () => {
    render(<MonitorEditor monitorId="m1" />);
    fireEvent.click(await screen.findByTestId('monitor-editor-delete'));
    fireEvent.click(screen.getByTestId('monitor-editor-delete-confirm'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(LIST));
  });
});

describe('leaving a new monitor that opened with values filled in', () => {
  const ASSET = '11111111-1111-4111-8111-111111111111';
  const asset = { id: ASSET, orgId: 'org-1', label: 'Core switch', hostname: null, ipAddress: '192.0.2.7' };
  const open = (hash: string) => { window.location.hash = hash; render(<MonitorEditor />); };
  const answerAsset = (answer: () => Promise<Response>) => {
    const route = request.getMockImplementation()!;
    request.mockImplementation((url, init) => (url === `/discovery/assets/${ASSET}` ? answer() : route(url, init)));
  };
  const name = () => screen.getByTestId('monitor-editor-name');

  it('a check for a network device: no question until something is changed', async () => {
    answerAsset(async () => json({ data: asset }));
    open(`#kind=network_check&assetId=${ASSET}`);
    await waitFor(() => expect(name()).toHaveValue('Ping Core switch'));
    expect(screen.getByTestId('monitor-editor-kind')).toHaveValue('network_check');
    expect(screen.getByTestId('condition-field-target')).toHaveValue('192.0.2.7');
    expect(back()).toBe(false);
    expect(confirm).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('condition-field-target'), { target: { value: '192.0.2.8' } });
    await waitFor(() => expect(back()).toBe(true));
    fireEvent.change(screen.getByTestId('condition-field-target'), { target: { value: '192.0.2.7' } });
    await waitFor(() => expect(back()).toBe(false));
  });

  it('a service to watch: no question until something is changed', async () => {
    open('#kind=service&serviceName=Spooler');
    await waitFor(() => expect(name()).toHaveValue('Service stopped Spooler'));
    expect(back()).toBe(false);
    rename('Print queue');
    await waitFor(() => expect(back()).toBe(true));
  });

  it('a device that could not be read: no question', async () => {
    answerAsset(async () => json({}, 500));
    open(`#kind=network_check&assetId=${ASSET}`);
    await waitFor(() => expect(screen.getByTestId('monitor-editor-kind')).toHaveValue('network_check'));
    await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
    expect(back()).toBe(false);
  });

  it('another part of the check changed before the device was read stays, and is asked about', async () => {
    let answer: (response: Response) => void = () => {};
    answerAsset(() => new Promise((resolve) => { answer = resolve; }));
    open(`#kind=network_check&assetId=${ASSET}`);
    const timeout = await screen.findByTestId('condition-field-timeoutSeconds');
    fireEvent.change(timeout, { target: { value: '9' } });
    answer(json({ data: asset }));
    await waitFor(() => expect(screen.getByTestId('condition-field-target')).toHaveValue('192.0.2.7'));
    expect(screen.getByTestId('condition-field-timeoutSeconds')).toHaveValue(9);
    expect(back()).toBe(true);
  });

  it('what was typed before the device was read stays, and is asked about', async () => {
    let answer: (response: Response) => void = () => {};
    answerAsset(() => new Promise((resolve) => { answer = resolve; }));
    open(`#kind=network_check&assetId=${ASSET}`);
    await waitFor(() => expect(screen.getByTestId('monitor-editor-kind')).toHaveValue('network_check'));
    rename('My own name');
    answer(json({ data: asset }));
    await waitFor(() => expect(screen.getByTestId('condition-field-target')).toHaveValue('192.0.2.7'));
    expect(name()).toHaveValue('My own name');
    expect(back()).toBe(true);
    fireEvent.click(screen.getByTestId('monitor-editor-save'));
    await waitFor(() => expect(request.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    const post = request.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(JSON.parse(String(post[1]!.body))).toMatchObject({
      name: 'My own name', kind: 'network_check', condition: { assetId: ASSET, target: '192.0.2.7' },
    });
  });
});

it('a viewer can read the monitor, and is offered no change', async () => {
  user.permissions = [{ resource: 'alerts', action: 'read' }];
  render(<MonitorEditor monitorId="m1" />);
  await screen.findByTestId('monitor-editor-name');
  expect(screen.getByTestId('monitor-editor-save')).toBeDisabled();
  for (const id of ['deploy', 'delete', 'detach-a1']) expect(screen.queryByTestId(`monitor-editor-${id}`)).toBeNull();
});
