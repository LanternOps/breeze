import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LIST_ID_PATTERN } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary } from '../devices/list/deviceListTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { showToast } from '../shared/Toast';

// The Vendor updates list's preference save, unmocked: the request goes out
// through `saveListPreferences` and the fake server validates the list id as
// the API does (`PATCH /users/me/preferences/lists/:listId`).

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import VendorUpdatesView from './VendorUpdatesView';

const fetchMock = vi.mocked(fetchWithAuth);
const PREFS_PATH = '/users/me/preferences/lists/';
const COUNTS = { up_to_date: 1, overdue: 0, failing: 0, not_supported: 0, not_managed: 0, waiting_for_reboot: 0, reboot_overdue: 0 };

function serve() {
  const rows = [summary(1, {
    projections: {
      oemUpdate: {
        state: 'up_to_date', lane: 'dell', lastOutcome: 'success', lastAttemptAt: null, lastSuccessAt: null,
        rebootPendingSince: null, scheduleNotHandedBack: false, pendingRefresh: false,
      },
    },
  })];
  return serveDeviceList(fetchMock, () => ({ rows, total: rows.length }), (url, body) => {
    if (url.startsWith(PREFS_PATH)) {
      const listId = decodeURIComponent(url.slice(PREFS_PATH.length));
      return LIST_ID_PATTERN.test(listId) ? json({ data: body }) : json({ error: 'Invalid list id' }, 400);
    }
    if (url.startsWith('/oem-updates/fleet')) return json({ counts: COUNTS, total: 1, devices: [] });
    return json({ data: [] });
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(showToast).mockReset();
  window.history.replaceState(null, '', '/patches#vendor-updates');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [] } as never);
});

describe('VendorUpdatesView preferences', () => {
  it('saves a sort under the list id patches.vendor-updates, and the server takes it', async () => {
    const server = serve();
    render(<VendorUpdatesView />);
    const table = await screen.findByTestId('vendor-updates-list-table');
    const header = within(table).getByRole('columnheader', { name: /^Last run/ });
    fireEvent.click(within(header).getByRole('button'));

    await waitFor(() => expect(server.calls.some((c) => c.url.startsWith(PREFS_PATH))).toBe(true), { timeout: 3_000 });
    const saves = server.calls.filter((c) => c.url.startsWith(PREFS_PATH));
    expect(saves.map((c) => c.url)).toEqual([`${PREFS_PATH}patches.vendor-updates`]);
    expect(saves[0]!.body).toMatchObject({ sort: { key: 'oemUpdate.lastAttemptAt' } });
    // Control for the server above: the save was not refused.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(vi.mocked(showToast).mock.calls.filter(([arg]) => (arg as { type?: string }).type === 'error')).toEqual([]);
  });
});
