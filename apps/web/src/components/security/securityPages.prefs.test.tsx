import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LIST_ID_PATTERN } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary } from '../devices/list/deviceListTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { showToast } from '../shared/Toast';
import { securityStatusFixture } from './securityTestFixtures';

// Each security page's preference save, unmocked: the request goes out through
// `saveListPreferences` and the fake server validates the list id as the API
// does (`PATCH /users/me/preferences/lists/:listId`).

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import AdminAuditPage from './AdminAuditPage';
import AntivirusPage from './AntivirusPage';
import EncryptionPage from './EncryptionPage';
import FirewallPage from './FirewallPage';
import PasswordPolicyPage from './PasswordPolicyPage';

const fetchMock = vi.mocked(fetchWithAuth);
const PREFS_PATH = '/users/me/preferences/lists/';

function serve() {
  const rows = [summary(1, { projections: { securityStatus: securityStatusFixture() } })];
  return serveDeviceList(fetchMock, () => ({ rows, total: rows.length }), (url, body) => {
    if (url.startsWith(PREFS_PATH)) {
      const listId = decodeURIComponent(url.slice(PREFS_PATH.length));
      return LIST_ID_PATTERN.test(listId) ? json({ data: body }) : json({ error: 'Invalid list id' }, 400);
    }
    return json({ data: [] });
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(showToast).mockReset();
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [] } as never);
});

const PAGES: Array<[string, () => ReactElement, string, string, string, string]> = [
  ['Encryption', () => <EncryptionPage />, '/security/encryption', 'encryption-list', 'Encryption(?! method)', 'securityStatus.encryptionStatus'],
  ['Firewall', () => <FirewallPage />, '/security/firewall', 'firewall-list', 'Firewall', 'securityStatus.firewallEnabled'],
  ['Password policy', () => <PasswordPolicyPage />, '/security/password-policy', 'password-policy-list', 'Password policy', 'securityStatus.passwordPolicyCompliant'],
  ['Antivirus', () => <AntivirusPage />, '/security/antivirus', 'antivirus-list', 'Antivirus(?! status)', 'securityStatus.provider'],
  ['Admin audit', () => <AdminAuditPage />, '/security/admin-audit', 'admin-audit-list', 'Admin accounts', 'securityStatus.adminAccounts'],
];

describe('security pages save list preferences under their list id', () => {
  it.each(PAGES)('%s: a sort is saved under its id, and the server takes it', async (_name, page, path, testId, column, key) => {
    window.history.replaceState(null, '', path);
    const server = serve();
    render(page());
    const table = await screen.findByTestId(`${testId}-table`);
    const header = within(table).getByRole('columnheader', { name: new RegExp(`^${column}`) });
    fireEvent.click(within(header).getByRole('button'));

    await waitFor(() => expect(server.calls.some((c) => c.url.startsWith(PREFS_PATH))).toBe(true), { timeout: 3_000 });
    const saves = server.calls.filter((c) => c.url.startsWith(PREFS_PATH));
    const listId = `security.${path.split('/').pop()}`;
    expect(saves.map((c) => c.url)).toEqual([`${PREFS_PATH}${listId}`]);
    expect(saves[0]!.body).toMatchObject({ sort: { key, dir: 'asc' } });
    // Control for the server above: the save was not refused.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(vi.mocked(showToast).mock.calls.filter(([arg]) => (arg as { type?: string }).type === 'error')).toEqual([]);
  });
});
