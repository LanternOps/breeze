import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MonitorEditor from './MonitorEditor';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';

const user = vi.hoisted(() => ({ permissions: [] as Array<{ resource: string; action: string }> }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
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
    expect(screen.getByText(/It is attached to 1 policy/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('monitor-editor-delete-confirm'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/alerts/monitors'));
    expect(confirm).not.toHaveBeenCalled();
  });
});

it('a viewer can read the monitor, and is offered no change', async () => {
  user.permissions = [{ resource: 'alerts', action: 'read' }];
  render(<MonitorEditor monitorId="m1" />);
  await screen.findByTestId('monitor-editor-name');
  expect(screen.getByTestId('monitor-editor-save')).toBeDisabled();
  for (const id of ['deploy', 'delete', 'detach-a1']) expect(screen.queryByTestId(`monitor-editor-${id}`)).toBeNull();
});
