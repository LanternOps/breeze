import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: vi.fn().mockResolvedValue({ data: [], pagination: { total: 0 } }),
  }),
  useAuthStore: (selector: (s: { user: null }) => unknown) => selector({ user: null }),
  registerOrgIdProvider: vi.fn(),
}));

import { fetchWithAuth } from '@/stores/auth';
import CisRemediationsTab from './CisRemediationsTab';

describe('CisRemediationsTab status filter select accessible name (#7156)', () => {
  it('gives the status filter select a real accessible name', async () => {
    render(<CisRemediationsTab refreshKey={0} />);
    expect(await screen.findByRole('combobox', { name: 'Status' })).toBeInTheDocument();
  });
});

describe('CisRemediationsTab device cell (#14760)', () => {
  it('shows the hostname under the display name', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: vi.fn().mockResolvedValue({ pagination: { total: 1 }, data: [{
        id: 'rem-1', deviceId: 'dev-1', deviceHostname: 'fd-01', deviceDisplayName: 'Front desk', checkId: '1.1.1',
        status: 'pending_approval', approvalStatus: 'pending', createdAt: '2026-10-01T00:00:00.000Z',
      }] }),
    } as unknown as Response);
    render(<CisRemediationsTab refreshKey={0} />);
    expect(await screen.findByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/dev-1');
    expect(screen.getByText('fd-01')).toHaveAttribute('title', 'fd-01');
  });
});
