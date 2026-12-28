import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import BackupDashboard from './BackupDashboard';
import { fetchWithAuth } from '../../stores/auth';
import { clearUnansweredActions } from '../../lib/unansweredActions';

// The tab strip shows as many tabs as fit; jsdom has no widths of its own.
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 4000 });


const current = vi.hoisted(() => ({ orgId: 'org-1' }));
vi.mock('@/hooks/useOrgScope', () => {
  const scope = () => ({ ready: true, status: 'resolved', scope: 'org', orgId: current.orgId, org: null, error: null });
  return { useOrgScope: scope, getOrgScope: scope };
});
vi.mock('./BackupHealthOverview', () => ({ default: () => null }));
vi.mock('./HypervRestorePanel', () => ({ default: () => null }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) =>
    select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;

// The real Hyper-V page inside the real tabs: leaving the tab takes the page away.
describe('BackupDashboard: Hyper-V actions and the tabs', () => {
  /** The list as a table; the phone's cards say the same once more. */
  const table = async () => within(await screen.findByRole('table', {}, { timeout: 10_000 }));
  const manage = async () => {
    fireEvent.click((await table()).getByRole('button', { name: 'Manage' }));
    await screen.findByTestId('hyperv-vm-details');
  };
  let answerAction!: (r: Response) => void;
  beforeEach(() => {
    vi.clearAllMocks();
    clearUnansweredActions();
    window.location.hash = '#hyperv';
    current.orgId = 'org-1';
    const action = new Promise<Response>((resolve) => { answerAction = resolve; });
    vi.mocked(fetchWithAuth).mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/hyperv/vms') return json({ vms: [{ id: 'vm-a', vmName: 'Alpha', deviceId: 'host-1', state: 'Off', lastDiscoveredAt: '2026-04-01T10:00:00Z' }] });
      if (url === '/backup/hyperv/discovery-targets') return json({ data: [{ id: 'host-1', displayName: 'hv', eligible: true }] });
      if (url.includes('/vm-state/')) return action;
      if (url.includes('/discover/')) return json({ error: 'x', code: 'command_timeout' }, 503);
      return json({ data: {} });
    });
  });

  it('keeps a running action, and one without an answer, when the user goes to another tab and back', async () => {
    render(<BackupDashboard />);
    const start = () => screen.getByRole('button', { name: /^Start$/ });
    const leave = async () => {
      fireEvent.click(screen.getByRole('tab', { name: /^Overview/ }));
      await waitFor(() => expect(screen.queryByText('Alpha')).toBeNull());
    };
    const comeBack = async () => {
      fireEvent.click(screen.getByRole('tab', { name: /^Hyper-V/ }));
      await manage();
    };
    await manage();
    fireEvent.click(start());
    await leave();
    await comeBack();
    expect((await table()).getByTestId('hyperv-action-running')).toBeTruthy();
    expect(start()).toBeDisabled();

    await leave();
    await act(async () => answerAction(json({ error: 'x', code: 'command_timeout' }, 503)));
    await comeBack();
    expect(screen.getByTestId('hyperv-outcome-unknown')).toBeTruthy();
    expect(start()).toBeDisabled();
  }, 20_000);

  it('shows nothing of one organization after a switch to another, and all of it on return', async () => {
    const start = () => screen.getByRole('button', { name: /^Start$/ });
    // The details of the first organization's machine close with the switch.
    const open = async () => {
      if (!screen.queryByTestId('hyperv-vm-details')) await manage();
    };
    const { rerender } = render(<BackupDashboard />);
    const switchTo = async (orgId: string) => {
      current.orgId = orgId;
      rerender(<BackupDashboard />);
      await open();
    };
    await open();
    fireEvent.click(start());
    await switchTo('org-2');
    expect(screen.queryByTestId('hyperv-action-running')).toBeNull();
    expect(start()).toBeEnabled();
    await act(async () => answerAction(json({ error: 'x', code: 'command_timeout' }, 503)));
    expect(screen.queryByTestId('hyperv-outcome-unknown')).toBeNull();
    await switchTo('org-1');
    expect(screen.getByTestId('hyperv-outcome-unknown')).toBeTruthy();
    expect(start()).toBeDisabled();
  }, 20_000);
});
