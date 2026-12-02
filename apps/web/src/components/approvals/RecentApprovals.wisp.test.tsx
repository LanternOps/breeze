import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args) }));
vi.mock('@/lib/utils', () => ({ formatRelativeTime: () => '2 minutes ago' }));

import RecentApprovals from './RecentApprovals';

// #12956 W03b (plan D11): in the Recent list a row Wisp's policy decided is
// said in words and is never a green check while it is still in progress.
// `wispAttempt` is written against the contract: { phase, reason }.

const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-/;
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

describe('RecentApprovals: rows Wisp handled under policy (W03b)', () => {
  beforeEach(() => fetchWithAuth.mockReset());

  it.each(['authorized', 'sent'])('%s while approved and running: in progress, not a success', async (phase) => {
    const line = await mount(row({ wispAttempt: { phase, reason: null } }));
    expect(line).toHaveTextContent('Handled by Wisp under your policy, in progress.');
    const li = screen.getByTestId('approvals-recent-row-appr-1');
    expect(li.querySelector('[data-outcome]')).toHaveAttribute('data-outcome', 'wisp');
    expect(li.querySelector('.text-green-600')).toBeNull();
    expect(screen.queryByTestId('approvals-recent-status-appr-1')).toBeNull();
  });

  it('completed after a device result: says Wisp did it on its own under the policy', async () => {
    const line = await mount(row({ wispAttempt: { phase: 'sent', reason: null } }, 'completed'));
    expect(line).toHaveTextContent('Wisp did this on its own under your policy: Restart service "Spooler" on KIOSK-01.');
  });

  it('failed after it was sent: says it failed, never that it was done', async () => {
    const line = await mount(row({ wispAttempt: { phase: 'sent', reason: null } }, 'failed'));
    expect(line).toHaveTextContent('Wisp tried this under your policy and it failed');
    expect(line.textContent).not.toMatch(/did this/);
  });

  it('withdrawn: says why in words, with no code', async () => {
    const line = await mount(row({ wispAttempt: { phase: 'withdrawn', reason: 'kill_switch' } }, 'cancelled'));
    expect(line.textContent).toMatch(/^Wisp did not do this: /);
    expect(line.textContent).not.toMatch(/kill_switch|\b[a-z]+_[a-z_]+\b/);
  });

  it('could not confirm: says so, never "did this"', async () => {
    const line = await mount(row({ wispAttempt: { phase: 'unconfirmed', reason: null } }, 'completed'));
    expect(line).toHaveTextContent('Wisp could not confirm whether this ran');
    expect(line.textContent).not.toMatch(/did this/);
  });

  it('never shows an id, operation key or raw key', async () => {
    const line = await mount(row({ wispAttempt: { phase: 'sent', reason: null } }));
    const text = screen.getByTestId('approvals-recent-row-appr-1').textContent ?? '';
    expect(text).not.toMatch(UUID_IN_TEXT);
    expect(text).not.toMatch(/manage_services|wispConcerns\./);
    expect(line).toBeInTheDocument();
  });

  it('an expired row never reads as still in progress: it falls back to the ordinary status line', async () => {
    fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ approvals: [row({ wispAttempt: { phase: 'sent', reason: null } }, 'expired')] }) });
    render(<RecentApprovals />);
    fireEvent.click(screen.getByTestId('approvals-recent-toggle'));
    await waitFor(() => expect(screen.getByTestId('approvals-recent-status-appr-1')).toBeInTheDocument());
    expect(screen.getByTestId('approvals-recent-row-appr-1').textContent).not.toMatch(/in progress/);
  });

  it('a row without wispAttempt is rendered as before', async () => {
    fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ approvals: [row()] }) });
    render(<RecentApprovals />);
    fireEvent.click(screen.getByTestId('approvals-recent-toggle'));
    await waitFor(() => expect(screen.getByTestId('approvals-recent-status-appr-1')).toBeInTheDocument());
    expect(screen.queryByTestId('approvals-recent-wisp-appr-1')).toBeNull();
  });
});
