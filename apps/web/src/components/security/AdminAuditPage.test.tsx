import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: vi.fn().mockResolvedValue({ data: [] }),
  }),
}));

import { i18n, loadLocale } from '@/lib/i18n';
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

describe('AdminAuditPage: a device that never sent its administrators', () => {
  const row = { os: 'windows', adminAccounts: [], totalAdmins: 0, hasIssues: false, issueTypes: [] };
  const serve = () => vi.mocked(fetchWithAuth).mockResolvedValue({
    ok: true, status: 200, statusText: 'OK',
    json: vi.fn().mockResolvedValue({
      data: [{ ...row, reported: false, deviceId: 'd1', deviceName: 'pc-01' }, { ...row, reported: true, deviceId: 'd2', deviceName: 'pc-02' }],
      summary: { totalDevices: 2, devicesWithIssues: 0, notReported: 1, totalAdmins: 0, defaultAccounts: 0, weakPasswords: 0, staleAccounts: 0 },
    }),
  } as unknown as Response);

  it('is Not reported in the row and the tile, never 0 administrators and no issues', async () => {
    serve();
    render(<AdminAuditPage />);
    expect(await screen.findByTestId('admin-audit-admins-d1')).toHaveTextContent('—');
    expect(screen.getByTestId('admin-audit-issues-d1')).toHaveTextContent('Not reported');
    expect(screen.getByTestId('admin-audit-admins-d2')).toHaveTextContent('0');
    expect(screen.getByTestId('admin-audit-issues-d2')).toHaveTextContent('None');
    expect(screen.getByTestId('admin-audit-stat-not-reported')).toHaveTextContent('Not reported1');
    fireEvent.click(screen.getByTestId('admin-audit-admins-d1'));
    expect(screen.getByTestId('admin-audit-details-not-reported-d1')).toBeInTheDocument();
  });

  it('has its own filter', async () => {
    serve();
    render(<AdminAuditPage />);
    await screen.findByTestId('admin-audit-admins-d1');
    fireEvent.change(screen.getByRole('combobox', { name: 'Issue filter' }), { target: { value: 'not_reported' } });
    await waitFor(() => expect(vi.mocked(fetchWithAuth).mock.lastCall?.[0]).toContain('issue=not_reported'));
  });
});

describe('AdminAuditPage words', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });

  const serve = () => vi.mocked(fetchWithAuth).mockResolvedValue({
    ok: true, status: 200, statusText: 'OK',
    json: vi.fn().mockResolvedValue({ data: [{
      deviceId: 'd1', deviceName: 'mac-01', os: 'macos', reported: true, totalAdmins: 2, hasIssues: true, issueTypes: ['default_account'],
      adminAccounts: [
        { username: 'root', isBuiltIn: true, enabled: true, lastLogin: '', passwordAgeDays: 0, issues: ['default_account'] },
        { username: 'ada', isBuiltIn: false, enabled: true, lastLogin: '2026-06-20T12:00:00Z', passwordAgeDays: 3, issues: [] },
      ],
    }] }),
  } as unknown as Response);

  it('writes macOS, names the issue, and says Not reported for a login that never came', async () => {
    serve();
    render(<AdminAuditPage />);
    const os = await screen.findByTestId('admin-audit-os-d1');
    expect(os).toHaveTextContent(/^macOS$/);
    expect(os.className).not.toContain('capitalize');
    fireEvent.click(screen.getByTestId('admin-audit-admins-d1'));
    const account = (await screen.findByText('root')).closest('tr')!;
    // The last login and the password age.
    expect(account).toHaveTextContent(/Not reported.*Not reported/);
    expect(screen.queryByText('default_account')).toBeNull();
    expect(screen.queryByText('-')).toBeNull();
  });

  it('writes the last login as the language of the console does', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    serve();
    render(<AdminAuditPage />);
    fireEvent.click(await screen.findByTestId('admin-audit-admins-d1'));
    expect((await screen.findByText('ada')).closest('tr')).toHaveTextContent(/20\.0?6\.2026/);
  });
});

describe('AdminAuditPage: the fleet and its filters', () => {
  const row = { os: 'windows', adminAccounts: [], totalAdmins: 1, hasIssues: false, issueTypes: [], reported: true };
  const summary = (totalDevices: number) => ({ totalDevices, devicesWithIssues: 1, notReported: 2, totalAdmins: 9, defaultAccounts: 1, weakPasswords: 0, staleAccounts: 1 });
  const reads = () => vi.mocked(fetchWithAuth).mock.calls.map(([url]) => String(url)).filter((url) => url.includes('limit=50'));
  beforeEach(() => {
    window.history.replaceState(null, '', '/security/admin-audit');
    vi.mocked(fetchWithAuth).mockReset().mockImplementation(async (url) => {
      const filtered = /issue=|search=|os=/.test(String(url));
      return {
        ok: true, status: 200, statusText: 'OK',
        // As the server does: the summary is of the filtered devices.
        json: async () => ({
          data: [{ ...row, deviceId: 'd1', deviceName: 'pc-01' }], summary: summary(filtered ? 1 : 40),
          pagination: { page: 1, limit: 50, total: filtered ? 1 : 40, totalPages: 1 },
        }),
      } as unknown as Response;
    });
  });

  it('counts the whole fleet in the tiles, whatever the list is filtered by', async () => {
    window.history.replaceState(null, '', '/security/admin-audit#issue=default_account');
    render(<AdminAuditPage />);
    await waitFor(() => expect(reads().at(-1)).toContain('issue=default_account'));
    await waitFor(() => expect(screen.getByTestId('admin-audit-stat-total')).toHaveTextContent('Total Devices40'));
  });

  it('says that the age of a password is not reported, never that no password is old', async () => {
    render(<AdminAuditPage />);
    await waitFor(() => expect(screen.getByTestId('admin-audit-stat-old-passwords')).toHaveTextContent('Passwords older than 180 daysNot reported'));
  });

  it('keeps the search and the filters in the address, and starts them at page 1', async () => {
    window.history.replaceState(null, '', '/security/admin-audit#os=linux&page=1');
    render(<AdminAuditPage />);
    await waitFor(() => expect(reads().at(-1)).toContain('os=linux'));
    fireEvent.change(screen.getByTestId('admin-audit-search'), { target: { value: 'pc-0' } });
    await waitFor(() => expect(reads().at(-1)).toMatch(/search=pc-0&os=linux/));
    expect(window.location.hash).toBe('#os=linux&q=pc-0');
  });

  it('says that the counts could not be read, and Retry reads them again', async () => {
    const served = vi.mocked(fetchWithAuth).getMockImplementation()!;
    vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => (
      String(url).endsWith('limit=1') ? { ok: false, status: 500, statusText: 'ERROR', json: async () => ({}) } as unknown as Response : served(url, init)
    ));
    render(<AdminAuditPage />);
    const notice = await screen.findByTestId('admin-audit-counts-error');
    vi.mocked(fetchWithAuth).mockImplementation(served);
    fireEvent.click(within(notice).getByRole('button'));
    await waitFor(() => expect(screen.getByTestId('admin-audit-stat-total')).toHaveTextContent('40'));
    expect(screen.queryByTestId('admin-audit-counts-error')).toBeNull();
  });

  it('leaves out filters of the address that it does not have', async () => {
    window.history.replaceState(null, '', '/security/admin-audit#issue=nope&os=beos');
    render(<AdminAuditPage />);
    await waitFor(() => expect(reads()).toEqual(['/security/admin-audit?page=1&limit=50']));
    expect(await screen.findByText('pc-01')).toBeInTheDocument();
  });

  it('Not reported opens those devices', async () => {
    window.history.replaceState(null, '', '/security/admin-audit#os=linux');
    render(<AdminAuditPage />);
    await waitFor(() => expect(screen.getByTestId('admin-audit-stat-not-reported')).toHaveTextContent('2'));
    fireEvent.click(screen.getByTestId('admin-audit-stat-not-reported').closest('a')!);
    await waitFor(() => expect(reads().at(-1)).toBe('/security/admin-audit?page=1&limit=50&issue=not_reported'));
  });
});
