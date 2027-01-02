import '@/lib/i18n';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MonitorEditor from './MonitorEditor';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: [{ resource: 'alerts', action: 'write' }] } }),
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
  orgId: 'org-1', partnerId: null, attachments: [],
};
let read: () => Promise<Response>;
let answer: (response: Response) => void;
const held = () => new Promise<Response>((resolve) => { answer = resolve; });
const settle = (response: Response) => act(async () => answer(response));
const writes = () => request.mock.calls.filter(([, init]) => init?.method === 'PATCH');

beforeEach(() => {
  vi.mocked(navigateTo).mockReset();
  window.location.hash = '';
  read = async () => json({ data: MONITOR });
  request.mockReset().mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH' || init?.method === 'POST') return held();
    if (url === '/monitor-definitions/m1') return read();
    if (url === '/devices') return Promise.resolve(json({ devices: [{ id: 'dev-1', hostname: 'HOST-1' }] }));
    return Promise.resolve(json({ data: [] }));
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const save = () => screen.getByTestId('monitor-editor-save');
async function open() {
  render(<MonitorEditor monitorId="m1" />);
  await screen.findByTestId('monitor-editor-name');
  return userEvent.setup();
}

describe('MonitorEditor: the place while it saves', () => {
  it('Save keeps the focus, and a second press sends nothing', async () => {
    const user = await open();
    save().focus();
    await user.keyboard('{Enter}{Enter}');
    await waitFor(() => expect(writes()).toHaveLength(1));
    await waitFor(() => expect(save()).toHaveAttribute('aria-disabled', 'true'));
    // `:disabled` also matches a button inside a disabled fieldset, which has no focus in a browser.
    expect(save().matches(':disabled')).toBe(false);
    expect(save()).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(writes()).toHaveLength(1);
    await settle(json({ data: { id: 'm1' } }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(save()).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(writes()).toHaveLength(1);
  });

  it('Enter in a field: the focus goes to Save, and after a refusal it is still there, with what was typed', async () => {
    const user = await open();
    await user.type(screen.getByTestId('monitor-editor-name'), ' now{Enter}');
    await waitFor(() => expect(writes()).toHaveLength(1));
    await waitFor(() => expect(save()).toHaveFocus());
    await settle(json({ error: 'no' }, 400));
    await screen.findByTestId('monitor-editor-error');
    expect(save()).toHaveFocus();
    expect(save()).not.toHaveAttribute('aria-disabled');
    expect(screen.getByTestId('monitor-editor-name')).toHaveValue('Disk full now');
  });
});

describe('MonitorEditor: the result of a test', () => {
  const run = () => screen.getByTestId('monitor-editor-test-run');
  async function openTest() {
    const user = await open();
    await user.click(screen.getByTestId('monitor-editor-test-open'));
    await screen.findByRole('option', { name: 'HOST-1' });
    await user.selectOptions(screen.getByTestId('monitor-editor-test-device'), 'dev-1');
    return user;
  }

  it.each([
    ['a result', () => json({ data: { triggered: true } })],
    ['a failure', () => json({ error: 'The device is offline' }, 400)],
  ])('%s comes into a status region that was there before, and the focus stays on Run', async (_name, response) => {
    const user = await openTest();
    const region = screen.getByTestId('monitor-editor-test-live');
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toBeEmptyDOMElement();
    run().focus();
    await user.keyboard('{Enter}');
    expect(run()).toHaveFocus();
    expect(run()).toHaveAttribute('aria-disabled', 'true');
    expect(run().matches(':disabled')).toBe(false);
    await user.keyboard('{Enter}');
    await settle(response());
    await waitFor(() => expect(region).toContainElement(screen.getByTestId('monitor-editor-test-result')));
    expect(run()).toHaveFocus();
    expect(request.mock.calls.filter(([url]) => url === '/monitor-definitions/m1/test')).toHaveLength(1);
  });
});

describe('MonitorEditor: while the monitor is read', () => {
  it('Retry of a list inside the form does not take the person to the top of the page', async () => {
    const route = request.getMockImplementation()!;
    request.mockImplementation((url, init) => (url.startsWith('/scripts') ? Promise.resolve(json({}, 500)) : route(url, init)));
    read = async () => json({ data: { ...MONITOR, responses: [{ type: 'run_script', scriptId: 's1' }] } });
    const user = await open();
    (await screen.findByTestId('monitor-editor-scripts-retry')).focus();
    await user.keyboard('{Enter}');
    await act(() => new Promise((resolve) => setTimeout(resolve, 80)));
    expect(screen.getByRole('heading', { level: 1 })).not.toHaveFocus();
  });

  it('says so to a screen reader', async () => {
    read = held;
    render(<MonitorEditor monitorId="m1" />);
    expect(await screen.findByRole('status', { name: 'Edit monitor' })).toBeInTheDocument();
  });

  it('Retry keeps the focus on the page, and the monitor that was read takes it', async () => {
    read = async () => json({}, 500);
    render(<MonitorEditor monitorId="m1" />);
    const user = userEvent.setup();
    (await screen.findByTestId('monitor-editor-load-retry')).focus();
    read = held;
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByTestId('monitor-editor-load-retry')).toBeNull());
    expect(document.body).not.toHaveFocus();
    await settle(json({ data: MONITOR }));
    await screen.findByTestId('monitor-editor-name');
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
  });
});
