import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MonitorEditor from './MonitorEditor';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: [{ resource: 'alerts', action: 'write' }] } }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { currentOrgId: string | null; organizations: { id: string; name: string }[] }) => unknown) => selector({ currentOrgId: 'org-1', organizations: [{ id: 'org-1', name: 'Northwind' }] }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'organization', orgId: 'org-1', partnerId: null } }),
}));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({ isPartnerScope: false, defaultOwnerScope: 'organization' }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const MONITOR = {
  id: 'm1', name: 'Disk full', description: '', kind: 'disk', enabled: true,
  condition: { operator: 'gt', value: 90, durationMinutes: 5 }, severity: 'high',
  cooldownMinutes: 5, autoResolve: false, responses: [], deliveryMode: 'inherit', deliveryChannelIds: [],
  escalationPolicyId: null, recurrenceThreshold: null, recurrenceWindowHours: null, recurrenceActions: [],
  pauseResponsesOnEscalation: true, aiAgentId: null, orgId: 'org-1', partnerId: null, attachments: [] as unknown[],
};

/** Answers each read of the monitor in turn; the last answer repeats. */
function install(reads: Array<() => Response | Promise<Response>>) {
  let read = 0;
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    if (input === '/monitor-definitions/m1' && init?.method === 'PATCH') return json({ data: { id: 'm1' } });
    if (input === '/monitor-definitions/m1/attachments' && init?.method === 'POST') return json({ data: {} }, 201);
    if (input === '/monitor-definitions/m1') return reads[Math.min(read++, reads.length - 1)]();
    if (input.startsWith('/configuration-policies')) return json({ data: [{ id: 'cp1', name: 'Site policy', orgId: 'org-1' }] });
    return json({ data: [] });
  });
}
const ok = (over: Record<string, unknown> = {}) => () => json({ data: { ...MONITOR, ...over } });
const writes = () => fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');
const nameField = () => screen.findByTestId('monitor-editor-name');

beforeEach(() => {
  fetchMock.mockReset();
});

describe('MonitorEditor: no form until the monitor was read (#14908)', () => {
  it.each([
    ['a server error', () => json({ error: 'boom' }, 500)],
    ['a network failure', () => Promise.reject(new TypeError('offline'))],
    ['an answer without a monitor', () => json({ data: null })],
  ])('%s shows an error with Retry and no form that could save', async (_label, answer) => {
    install([answer, ok()]);
    render(<MonitorEditor monitorId="m1" />);

    expect(await screen.findByTestId('monitor-editor-load-failed')).toHaveTextContent('Failed to load monitor');
    expect(screen.queryByTestId('monitor-editor-name')).toBeNull();
    expect(screen.queryByTestId('monitor-editor-save')).toBeNull();
    expect(screen.queryByTestId('monitor-editor-delete')).toBeNull();
    expect(writes()).toEqual([]);

    fireEvent.click(screen.getByTestId('monitor-editor-load-retry'));
    expect(await nameField()).toHaveValue('Disk full');
    expect(screen.queryByTestId('monitor-editor-load-failed')).toBeNull();
  });

  it('says that a missing monitor was not found', async () => {
    install([() => json({ error: 'Monitor not found' }, 404)]);
    render(<MonitorEditor monitorId="m1" />);
    expect(await screen.findByTestId('monitor-editor-not-found')).toHaveTextContent('This monitor was not found.');
    expect(screen.queryByTestId('monitor-editor-save')).toBeNull();
    expect(screen.queryByTestId('monitor-editor-load-retry')).toBeNull();
  });

  it('says that there is no access to a refused monitor', async () => {
    install([() => json({ error: 'Permission denied' }, 403)]);
    render(<MonitorEditor monitorId="m1" />);
    expect(await screen.findByTestId('monitor-editor-no-access')).toHaveTextContent('You do not have access to this monitor.');
    expect(screen.queryByTestId('monitor-editor-save')).toBeNull();
  });
});

describe('MonitorEditor: a failed reload keeps the form (#14908)', () => {
  it.each([500, 404, 403])('keeps the form after a %i, and Retry keeps text typed since', async (status) => {
    install([ok(), () => json({ error: 'x' }, status), ok({ name: 'Name on the server' })]);
    render(<MonitorEditor monitorId="m1" />);
    fireEvent.change(await nameField(), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByTestId('monitor-editor-save'));

    expect(await screen.findByTestId('monitor-editor-reload-failed')).toBeInTheDocument();
    expect(await nameField()).toHaveValue('Renamed');
    expect(screen.getByTestId('monitor-editor-save')).toBeEnabled();

    fireEvent.change(screen.getByTestId('monitor-editor-name'), { target: { value: 'Typed after' } });
    fireEvent.click(screen.getByTestId('monitor-editor-reload-retry'));
    await waitFor(() => expect(screen.queryByTestId('monitor-editor-reload-failed')).toBeNull());
    expect(await nameField()).toHaveValue('Typed after');
  });

  it('takes no input while a save runs, so nothing typed then can be lost', async () => {
    let finish!: (response: Response) => void;
    install([ok()]);
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => (init?.method === 'PATCH'
      ? new Promise<Response>((resolve) => { finish = resolve; })
      : answer(input, init)));
    render(<MonitorEditor monitorId="m1" />);
    fireEvent.change(await nameField(), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByTestId('monitor-editor-save'));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(screen.getByTestId('monitor-editor-description')).toBeDisabled();
    finish(json({ error: 'refused' }, 400));
    await waitFor(() => expect(screen.getByTestId('monitor-editor-description')).toBeEnabled());
    expect(screen.getByTestId('monitor-editor-name')).toHaveValue('Renamed');
  });

  it('Retry shows the stored monitor when nothing was typed since the save', async () => {
    install([ok(), () => json({}, 500), ok({ name: 'Name on the server' })]);
    render(<MonitorEditor monitorId="m1" />);
    fireEvent.change(await nameField(), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByTestId('monitor-editor-save'));
    fireEvent.click(await screen.findByTestId('monitor-editor-reload-retry'));
    await waitFor(() => expect(screen.getByTestId('monitor-editor-name')).toHaveValue('Name on the server'));
  });
});

describe('MonitorEditor: attaching reloads only the attachments (#14905)', () => {
  const attach = async () => {
    fireEvent.click(screen.getByTestId('monitor-editor-deploy'));
    const select = await screen.findByTestId('deploy-monitor-existing-select');
    await waitFor(() => expect(select).toHaveTextContent('Site policy'));
    fireEvent.change(select, { target: { value: 'cp1' } });
    fireEvent.click(screen.getByTestId('deploy-monitor-submit'));
  };
  const attached = ok({ attachments: [{ id: 'a1', configPolicyId: 'cp1', policyName: 'Site policy', enabled: true, overrides: null }] });

  it('keeps unsaved text and lists the new policy', async () => {
    install([ok(), attached]);
    render(<MonitorEditor monitorId="m1" />);
    fireEvent.change(await nameField(), { target: { value: 'Unsaved name' } });
    await attach();
    expect(await screen.findByTestId('monitor-editor-attachment-a1')).toBeInTheDocument();
    expect(screen.getByTestId('monitor-editor-name')).toHaveValue('Unsaved name');
  });

  it('reads the affected devices again', async () => {
    install([ok(), attached]);
    render(<MonitorEditor monitorId="m1" />);
    await nameField();
    const deviceReads = () => fetchMock.mock.calls.filter(([url]) => url === '/monitor-definitions/m1/devices').length;
    await waitFor(() => expect(deviceReads()).toBe(1));
    await attach();
    await waitFor(() => expect(deviceReads()).toBe(2));
  });

  it('says so with Retry when the attachments cannot be read again', async () => {
    install([ok(), () => json({}, 500), attached]);
    render(<MonitorEditor monitorId="m1" />);
    fireEvent.change(await nameField(), { target: { value: 'Unsaved name' } });
    await attach();
    fireEvent.click(await screen.findByTestId('monitor-editor-attachments-retry'));
    expect(await screen.findByTestId('monitor-editor-attachment-a1')).toBeInTheDocument();
    expect(screen.queryByTestId('monitor-editor-attachments-retry')).toBeNull();
    expect(screen.getByTestId('monitor-editor-name')).toHaveValue('Unsaved name');
  });
});
