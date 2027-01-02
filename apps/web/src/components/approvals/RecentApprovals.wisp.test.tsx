import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));
vi.mock('@/lib/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils')>()),
  formatRelativeTime: () => '2 minutes ago',
}));

import RecentApprovals from './RecentApprovals';

// #12956 W03b (plan D11): in the Recent list a row Wisp's policy decided is
// said in words and is never a green check while it is still in progress.
// The wire is `wispHandled: { state: 'in_progress' | 'ended'; sentence } | null`
// (the sentence is composed by the API); owner ruling: Pending is empty once
// policy has won, so this list holds the only read-only entry.

const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-/;
const handled = (state: string, sentence: string) => ({ wispHandled: { state, sentence } });
const row = (extra: Record<string, unknown> = {}, status = 'approved') => ({
  id: 'appr-1',
  actionLabel: 'Restart service "Spooler" on KIOSK-01',
  actionToolName: 'manage_services',
  orgName: 'Acme Dental',
  decidedAt: '2026-12-02T10:00:00.000Z',
  createdAt: '2026-12-02T09:59:00.000Z',
  intentOutcome: { status, errorCode: null, reason: null, executedAt: null },
  ...extra,
});
const mount = async (r: unknown) => {
  fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ approvals: [r] }) });
  render(<RecentApprovals />);
  fireEvent.click(screen.getByTestId('approvals-recent-toggle'));
  return screen.findByTestId('approvals-recent-wisp-appr-1');
};

// The filter, the order and the open part of the page stand in the address.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('RecentApprovals: rows Wisp handled under policy (W03b)', () => {
  beforeEach(() => fetchWithAuth.mockReset());

  it('in progress: says the API sentence, with no Approve or Decline and no green check', async () => {
    const line = await mount(row(handled('in_progress', 'Wisp is restarting the Spooler service on KIOSK-01 under your policy.')));
    expect(line).toHaveTextContent('Wisp is restarting the Spooler service on KIOSK-01 under your policy.');
    expect(line).toHaveAttribute('data-wisp-state', 'in_progress');
    const li = screen.getByTestId('approvals-recent-row-appr-1');
    expect(li.querySelector('[data-outcome]')).toHaveAttribute('data-outcome', 'wisp');
    expect(li.querySelector('.text-success-ink')).toBeNull();
    expect(screen.queryByTestId('approvals-recent-status-appr-1')).toBeNull();
    expect(li.querySelector('button')).toBeNull();
  });

  it('ended: says the API sentence, never a success check even when completed', async () => {
    const line = await mount(row(handled('ended', 'Wisp restarted the Spooler service on KIOSK-01 and it stayed running.'), 'completed'));
    expect(line).toHaveTextContent('Wisp restarted the Spooler service on KIOSK-01 and it stayed running.');
    expect(line).toHaveAttribute('data-wisp-state', 'ended');
    expect(screen.getByTestId('approvals-recent-row-appr-1').querySelector('.text-success-ink')).toBeNull();
  });

  it('shows the sentence as sent, with no code or id of our own added', async () => {
    await mount(row(handled('ended', 'Wisp did not restart a service: a check before sending did not pass.'), 'cancelled'));
    const text = screen.getByTestId('approvals-recent-row-appr-1').textContent ?? '';
    expect(text).not.toMatch(UUID_IN_TEXT);
    expect(text).not.toMatch(/manage_services|wispConcerns\./);
  });

  it('the old guessed wispAttempt field is not read: the row is an ordinary one', async () => {
    fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ approvals: [row({ wispAttempt: { phase: 'sent', reason: null } })] }) });
    render(<RecentApprovals />);
    fireEvent.click(screen.getByTestId('approvals-recent-toggle'));
    await waitFor(() => expect(screen.getByTestId('approvals-recent-status-appr-1')).toBeInTheDocument());
    expect(screen.queryByTestId('approvals-recent-wisp-appr-1')).toBeNull();
  });

  it('a malformed wispHandled is ignored: the ordinary status line', async () => {
    fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ approvals: [row({ wispHandled: { state: 'in_progress', sentence: '' } })] }) });
    render(<RecentApprovals />);
    fireEvent.click(screen.getByTestId('approvals-recent-toggle'));
    await waitFor(() => expect(screen.getByTestId('approvals-recent-status-appr-1')).toBeInTheDocument());
  });

  it('a row with wispHandled: null is rendered as before', async () => {
    fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ approvals: [row({ wispHandled: null })] }) });
    render(<RecentApprovals />);
    fireEvent.click(screen.getByTestId('approvals-recent-toggle'));
    await waitFor(() => expect(screen.getByTestId('approvals-recent-status-appr-1')).toBeInTheDocument());
    expect(screen.queryByTestId('approvals-recent-wisp-appr-1')).toBeNull();
  });
});
