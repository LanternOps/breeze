import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MonitorEditor from './MonitorEditor';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const user = vi.hoisted(() => ({ id: 'u1', canManagePartnerWide: true, permissions: [] as Array<{ resource: string; action: string }> }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: unknown) => unknown) => selector({ currentOrgId: 'org-1', organizations: [{ id: 'org-1', name: 'Northwind' }] }),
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
const attachment = (n: number) => ({ id: `a${n}`, configPolicyId: `pol-${n}`, policyName: `Policy ${n}`, enabled: true, overrides: null });
const MONITOR = {
  id: 'm1', name: 'Disk full', description: '', kind: 'disk', enabled: true,
  condition: { operator: 'gt', value: 90, durationMinutes: 5 }, severity: 'high', cooldownMinutes: 5, autoResolve: false,
  responses: [], deliveryMode: 'none', deliveryChannelIds: [], escalationPolicyId: null, recurrenceThreshold: null,
  recurrenceWindowHours: null, recurrenceActions: [], pauseResponsesOnEscalation: true, aiAgentId: null,
  orgId: 'org-1' as string | null, partnerId: null as string | null, attachments: [] as ReturnType<typeof attachment>[],
};
let monitor: typeof MONITOR;
let patch: () => Promise<Response>;

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  user.permissions = [{ resource: 'alerts', action: 'write' }];
  user.canManagePartnerWide = true;
  monitor = { ...MONITOR };
  patch = async () => json({ data: {} });
  request.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') return patch();
    if (url === '/monitor-definitions/m1') return json({ data: monitor });
    return json({ data: [] });
  });
});

const patches = () => request.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(String(init!.body)));
const open = async () => {
  render(<MonitorEditor monitorId="m1" />);
  return screen.findByRole('switch', { name: 'Enabled: Disk full' });
};

describe('the switch on the page of a monitor', () => {
  it.each([[true, 'Enabled'], [false, 'Disabled']])('shows that the monitor is on: %s', async (enabled, word) => {
    monitor.enabled = enabled;
    expect(await open()).toHaveAttribute('aria-checked', String(enabled));
    expect(screen.getByTestId('monitor-editor-enabled-state')).toHaveTextContent(word);
  });

  it('a monitor without a policy is switched off at once, and the page says so', async () => {
    const toggle = await open();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(patches()).toEqual([{ enabled: false }]);
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Monitor Disk full disabled' });
  });

  it('a monitor in two policies: the question says what stops, and Cancel leaves it on', async () => {
    monitor.attachments = [attachment(1), attachment(2)];
    const toggle = await open();
    fireEvent.click(toggle);
    expect(await screen.findByTestId('monitor-editor-disable-dialog')).toHaveTextContent(
      'Disable monitor Disk full?A disabled monitor raises no alerts until it is enabled again. It is attached to 2 configuration policies: its alerts stop on the devices of those policies.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(patches()).toEqual([]);
    fireEvent.click(toggle);
    fireEvent.click(await screen.findByTestId('monitor-editor-disable-confirm'));
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'));
    expect(screen.queryByTestId('monitor-editor-disable-dialog')).toBeNull();
    expect(patches()).toEqual([{ enabled: false }]);
  });

  it('asks without a number while the policies are read again after an attach', async () => {
    const toggle = await open();
    let reads = 0;
    const route = request.getMockImplementation()!;
    request.mockImplementation(async (url, init) => {
      if (init?.method === 'POST') return json({ data: {} }, 201);
      if (url.startsWith('/configuration-policies')) return json({ data: [{ id: 'cp1', name: 'Site policy', orgId: 'org-1' }] });
      if (url === '/monitor-definitions/m1' && !init?.method) { reads += 1; return new Promise<Response>(() => {}); }
      return route(url, init);
    });
    fireEvent.click(screen.getByTestId('monitor-editor-deploy'));
    const select = await screen.findByTestId('deploy-monitor-existing-select');
    await waitFor(() => expect(select).toHaveTextContent('Site policy'));
    fireEvent.change(select, { target: { value: 'cp1' } });
    fireEvent.click(screen.getByTestId('deploy-monitor-submit'));
    await waitFor(() => expect(reads).toBe(1));
    fireEvent.click(toggle);
    expect(await screen.findByTestId('monitor-editor-disable-dialog')).toHaveTextContent('It could not be checked how many configuration policies it is attached to');
    expect(patches()).toEqual([]);
  });

  it('Save waits while the switch is being written, and is free again after it', async () => {
    let answer!: (r: Response) => void;
    patch = () => new Promise((resolve) => { answer = resolve; });
    const toggle = await open();
    const save = screen.getByTestId('monitor-editor-save');
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(toggle);
    await waitFor(() => expect(save).toBeDisabled());
    fireEvent.submit(save.closest('form')!);
    await act(async () => {});
    expect(patches()).toEqual([{ enabled: false }]);
    await act(async () => answer(json({ data: {} })));
    await waitFor(() => expect(save).toBeEnabled());
  });

  it('switching on asks nothing', async () => {
    monitor.enabled = false;
    monitor.attachments = [attachment(1)];
    fireEvent.click(await open());
    await waitFor(() => expect(patches()).toEqual([{ enabled: true }]));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps typed text, and Save does not send the old state again', async () => {
    const toggle = await open();
    fireEvent.change(screen.getByTestId('monitor-editor-name'), { target: { value: 'Typed' } });
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'));
    expect(screen.getByTestId('monitor-editor-name')).toHaveValue('Typed');
    fireEvent.click(screen.getByTestId('monitor-editor-save'));
    await waitFor(() => expect(patches()).toHaveLength(2));
    expect(patches()[1]).toMatchObject({ name: 'Typed' });
    expect(patches()[1]).not.toHaveProperty('enabled');
  });

  it('a refused switch stays where it was, and is locked while the request runs', async () => {
    let answer!: (r: Response) => void;
    patch = () => new Promise((resolve) => { answer = resolve; });
    const toggle = await open();
    toggle.focus();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeDisabled());
    // What a browser does to a focused control that becomes disabled.
    toggle.blur();
    await act(async () => answer(json({ error: 'no' }, 403)));
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('is locked, with the reason, for who may not change the monitor', async () => {
    user.permissions = [{ resource: 'alerts', action: 'read' }];
    const toggle = await open();
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute('title', 'You do not have permission to change monitors.');
  });

  it('is locked for a monitor of all organizations without partner-wide access', async () => {
    monitor.orgId = null;
    monitor.partnerId = 'p-1';
    user.canManagePartnerWide = false;
    const toggle = await open();
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute('title');
  });

  it('a new monitor has no switch yet', () => {
    render(<MonitorEditor />);
    expect(screen.queryByRole('switch', { name: /^Enabled:/ })).toBeNull();
  });
});
