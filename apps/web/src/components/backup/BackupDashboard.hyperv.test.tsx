import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import BackupDashboard from './BackupDashboard';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('@/hooks/useOrgScope', () => {
  const scope = { ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null };
  return { useOrgScope: () => scope, getOrgScope: () => scope };
});
vi.mock('./BackupHealthOverview', () => ({ default: () => null }));
vi.mock('./HypervRestorePanel', () => ({ default: () => null }));
vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;

// The real Hyper-V page inside the real tabs: leaving the tab takes the page away.
describe('BackupDashboard: Hyper-V actions and the tabs', () => {
  let answerAction!: (r: Response) => void;
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '#hyperv';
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
      fireEvent.click(screen.getByRole('button', { name: /^Overview/ }));
      await waitFor(() => expect(screen.queryByText('Alpha')).toBeNull());
    };
    const comeBack = async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Hyper-V/ }));
      fireEvent.click(await screen.findByRole('button', { name: /Manage/ }));
    };
    fireEvent.click(await screen.findByRole('button', { name: /Manage/ }, { timeout: 10_000 }));
    fireEvent.click(start());
    await leave();
    await comeBack();
    expect(screen.getByTestId('hyperv-action-running')).toBeTruthy();
    expect(start()).toBeDisabled();

    await leave();
    await act(async () => answerAction(json({ error: 'x', code: 'command_timeout' }, 503)));
    await comeBack();
    expect(screen.getByTestId('hyperv-outcome-unknown')).toBeTruthy();
    expect(start()).toBeDisabled();
  }, 20_000);
});
