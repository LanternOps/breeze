import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/lib/i18n';

const fetchWithAuth = vi.fn();
const viewer = vi.hoisted(() => {
  const claims = btoa(JSON.stringify({ scope: 'partner' }));
  return { user: { permissions: [{ resource: '*', action: '*' }] }, tokens: { accessToken: `x.${claims}.x` } };
});
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select(viewer),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));

import RecentApprovals from './RecentApprovals';

const row = (n: number, over: Record<string, unknown> = {}) => ({
  id: `appr-${n}`,
  actionLabel: `Action ${n}`,
  actionToolName: 'manage_services',
  orgId: 'org-1',
  orgName: 'Acme Dental',
  targetDevice: { id: 'dev-1', hostname: 'KIOSK-01' },
  ticket: { id: 'tick-1', number: 'T-2026-0042' },
  decidedAt: '2026-12-02T10:00:00.000Z',
  createdAt: '2026-12-02T09:59:00.000Z',
  intentOutcome: { status: 'completed', errorCode: null, reason: null, executedAt: null },
  ...over,
});
async function open(rows: unknown[]) {
  fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ approvals: rows }) });
  render(<RecentApprovals />);
  fireEvent.click(screen.getByTestId('approvals-recent-toggle'));
  await screen.findByTestId('approvals-recent-row-appr-0');
}

// The filter, the order and the open part of the page stand in the address.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('Recent approvals', () => {
  beforeEach(() => fetchWithAuth.mockReset());

  it('opens the device, the ticket and the organization that an action was about', async () => {
    await open([row(0), row(1, { wispHandled: { state: 'ended', sentence: 'Wisp restarted it under your policy.' } })]);
    for (const id of ['appr-0', 'appr-1']) {
      const line = within(screen.getByTestId(`approvals-recent-row-${id}`));
      expect(line.getByRole('link', { name: 'KIOSK-01' })).toHaveAttribute('href', '/devices/dev-1');
      expect(line.getByRole('link', { name: /T-2026-0042/ })).toHaveAttribute('href', '/tickets/tick-1');
      expect(line.getByRole('link', { name: 'Acme Dental' })).toHaveAttribute('href', '/organizations/org-1');
    }
  });

  it('names them as text for a person who may open none of them', async () => {
    const all = viewer.user.permissions;
    viewer.user.permissions = [{ resource: 'approvals', action: 'decide' }];
    try {
      await open([row(0)]);
      const line = screen.getByTestId('approvals-recent-row-appr-0');
      expect(line).toHaveTextContent(/Acme Dental.*KIOSK-01.*T-2026-0042/);
      expect(within(line).queryByRole('link')).toBeNull();
    } finally {
      viewer.user.permissions = all;
    }
  });

  it('is open again when the person comes back from a record', async () => {
    await open([row(0)]);
    cleanup();
    render(<RecentApprovals />);
    expect(await screen.findByTestId('approvals-recent-row-appr-0')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('approvals-recent-toggle'));
    expect(window.location.hash).toBe('');
  });

  it('a request about neither has no link to one', async () => {
    await open([row(0, { targetDevice: null, ticket: null, orgId: null, orgName: null })]);
    expect(within(screen.getByTestId('approvals-recent-row-appr-0')).queryByRole('link')).toBeNull();
  });

  it('says that only the newest are listed, once there can be more', async () => {
    await open(Array.from({ length: 20 }, (_, n) => row(n)));
    expect(screen.getByTestId('approvals-recent-newest')).toHaveTextContent('Only the newest 20 are listed.');
  });

  it('says nothing of the kind for a shorter list', async () => {
    await open([row(0)]);
    expect(screen.queryByTestId('approvals-recent-newest')).toBeNull();
  });
});
