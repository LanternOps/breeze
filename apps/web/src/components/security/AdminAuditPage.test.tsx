import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: vi.fn().mockResolvedValue({ data: [] }),
  }),
}));

import { fetchWithAuth } from '@/stores/auth';
import AdminAuditPage from './AdminAuditPage';

describe('AdminAuditPage filter selects accessible name (#7156)', () => {
  it('gives the issue and OS filter selects a real accessible name', async () => {
    render(<AdminAuditPage />);
    expect(await screen.findByRole('combobox', { name: 'Issue filter' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Operating system' })).toBeInTheDocument();
  });
});

describe('AdminAuditPage device name (#14760)', () => {
  it('shows the display name with the hostname under it, or the hostname alone', async () => {
    const row = { os: 'windows', adminAccounts: [], totalAdmins: 0, hasIssues: false, issueTypes: [] };
    vi.mocked(fetchWithAuth).mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: vi.fn().mockResolvedValue({ data: [
        { ...row, deviceId: 'd1', deviceName: 'pc-01', deviceDisplayName: 'Front desk' },
        { ...row, deviceId: 'd2', deviceName: 'pc-02', deviceDisplayName: null },
      ] }),
    } as unknown as Response);
    render(<AdminAuditPage />);
    expect(await screen.findByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/d1');
    expect(screen.getByText('pc-01')).toHaveAttribute('title', 'pc-01');
    expect(screen.getByRole('link', { name: 'pc-02' })).toHaveAttribute('href', '/devices/d2');
    expect(screen.getAllByText('pc-02')).toHaveLength(1);
  });
});
