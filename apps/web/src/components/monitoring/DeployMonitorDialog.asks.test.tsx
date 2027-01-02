import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { expectAsks, expectClosesFreely, expectStays, pageAsks } from '@/lib/__tests__/windowAsks';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(),
  useAuthStore: (pick: (s: unknown) => unknown) => pick({ user: { canManagePartnerWide: true } }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (pick: (s: unknown) => unknown) => pick({ currentOrgId: 'org-1', organizations: [{ id: 'org-1', name: 'Acme' }] }),
}));
import DeployMonitorDialog from './DeployMonitorDialog';
import { fetchWithAuth } from '../../stores/auth';

const res = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const onClose = vi.fn();
const onDeployed = vi.fn();
const win = { named: 'Attach to configuration policy', onClose, cancel: () => screen.getByRole('button', { name: 'Cancel' }) };
const name = () => screen.getByTestId('deploy-monitor-policy-name');
let post: () => Promise<Response>;
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchWithAuth).mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return post();
    if (url.startsWith('/configuration-policies')) return Promise.resolve(res({ data: [{ id: 'cp1', name: 'Site policy', orgId: 'org-1' }] }));
    if (url.startsWith('/orgs/sites')) return Promise.resolve(res({ data: [{ id: 'site-1', name: 'HQ' }] }));
    return Promise.resolve(res({ data: [] }));
  });
});

it('asks before a typed name is lost, not for the one it proposed', async () => {
  const show = (open: boolean) => <DeployMonitorDialog monitorId="m1" orgId="org-1" open={open} onClose={onClose} onDeployed={onDeployed} />;
  const view = render(show(true));
  fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
  fireEvent.change(screen.getByTestId('deploy-monitor-level-select'), { target: { value: 'site' } });
  await screen.findByRole('option', { name: 'HQ' });
  fireEvent.change(screen.getByTestId('deploy-monitor-target-select'), { target: { value: 'site-1' } });
  await waitFor(() => expect(name()).not.toHaveValue(''));
  expectClosesFreely(win);
  fireEvent.change(name(), { target: { value: 'Servers at HQ' } });
  // It is still there when somebody goes back to "new".
  fireEvent.click(screen.getByTestId('deploy-monitor-mode-existing'));
  await expectAsks(win);
  view.rerender(show(false));
  expect(pageAsks()).toBe(false);
});

it('stays while it attaches, and keeps the name after a refusal', async () => {
  let answer!: (r: Response) => void;
  post = () => new Promise((r) => { answer = r; });
  render(<DeployMonitorDialog monitorId="m1" orgId="org-1" open onClose={onClose} onDeployed={onDeployed} />);
  fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
  fireEvent.change(name(), { target: { value: 'Servers' } });
  fireEvent.click(screen.getByTestId('deploy-monitor-submit'));
  expectStays(win);
  await act(async () => answer(res({ error: 'no' }, 500)));
  expect(name()).toHaveValue('Servers');
  await expectAsks(win);
});

it('Cancel stops a run over several without a question, and the page is held meanwhile', async () => {
  let answer!: (r: Response) => void;
  post = () => new Promise((r) => { answer = r; });
  render(<DeployMonitorDialog monitors={[{ id: 'm1', name: 'A', orgId: 'org-1' }, { id: 'm2', name: 'B', orgId: 'org-1' }]} open onClose={onClose} onDeployed={onDeployed} />);
  fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
  fireEvent.change(name(), { target: { value: 'Servers' } });
  await act(async () => { fireEvent.click(screen.getByTestId('deploy-monitor-submit')); });
  expect(pageAsks()).toBe(true);
  fireEvent.click(win.cancel());
  expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  expect(screen.getByRole('button', { name: 'Stopping…' })).toBeDisabled();
  await act(async () => answer(res({ error: 'no' }, 500)));
  await waitFor(() => expect(onClose.mock.calls.length + onDeployed.mock.calls.length).toBe(1));
});
