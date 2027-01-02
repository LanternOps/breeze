/** After an action on several devices the refused ones stay ticked, and the message names them. The real list and dialogs; only the network is replaced. */
import '@/lib/i18n';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListQuery } from '@breeze/shared';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { showToast } from '../shared/Toast';
import { json, serveDeviceList, summary, uuid, type FakeServer } from './list/deviceListTestKit';
import DevicesPage from './DevicesPage';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('@/hooks/useEventStream', () => ({ useEventStream: () => ({ subscribe: vi.fn() }) }));
vi.mock('./DeviceFilterToolbar', () => ({ DeviceFilterToolbar: () => null }));

const ORG = uuid(900);
const LIST = 'devices-list-v2';
const TOTAL = 12;
const SITES = [{ id: uuid(801), name: 'Main', orgId: ORG }, { id: uuid(802), name: 'Lakeside', orgId: ORG }, { id: uuid(803), name: 'Hill', orgId: ORG }];
const all = Array.from({ length: TOTAL }, (_, i) => summary(i + 1, { orgId: ORG, siteId: uuid(801), siteName: 'Main' }));

let server: FakeServer;
/** What the server says to the action. */
let answer: (body: { deviceIds?: string[]; devices?: { id: string; expectedSiteId: string }[] }) => Response | Promise<Response>;
/** Refuses a read of the list. */
let refuseRead: (q: DeviceListQuery) => boolean;

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  sessionStorage.clear();
  localStorage.clear();
  window.history.replaceState(null, '', '/devices#size=10');
  refuseRead = () => false;
  server = serveDeviceList(
    vi.mocked(fetchWithAuth) as never,
    (q) => refuseRead(q) ? json({ error: 'no' }, 500) : { rows: all.slice((q.page - 1) * q.pageSize, q.page * q.pageSize), total: TOTAL },
    (url, body) => {
      if (url === '/devices/query/targets') {
        const b = body as { actions?: string[] };
        return b.actions
          ? json({ counts: Object.fromEntries(b.actions.map((id) => [id, { eligible: TOTAL, overCap: false, blockReason: null }])) })
          : json({ eligibleIds: all.map((d) => d.id), eligibleCount: TOTAL, maxTargets: 500, overCap: false, blockReason: null, skipped: {}, deviceReportedFields: [] });
      }
      if (url === '/devices/bulk/commands' || url === '/devices/bulk/site') return answer(body as never);
      if (url.startsWith('/orgs/sites')) return json({ data: SITES, pagination: { page: 1, limit: 100, total: 3 } });
      return json({ data: [] });
    },
  );
  useOrgStore.setState({ currentOrgId: ORG, allOrgs: false, organizations: [{ id: ORG, name: 'Acme' }], organizationsLoaded: true, error: null } as never);
  useAuthStore.setState({ user: { id: 'user-1', permissions: [{ resource: '*', action: '*' }], canManagePartnerWide: true } } as never);
});

const box = (n: number) => screen.findByTestId(`${LIST}-table-select-agent:${uuid(n)}`);
const tick = async (n: number) => { fireEvent.click(await box(n)); };
const count = () => screen.queryByTestId(`${LIST}-bulk-count`)?.textContent ?? null;
const toPage = (n: number) => fireEvent.click(screen.getByTestId(`${LIST}-pager-page-${n}`));
const action = async (id: string) => {
  const inBar = screen.queryByTestId(`${LIST}-bulk-action-${id}`);
  if (!inBar) fireEvent.click(screen.getByTestId(`${LIST}-bulk-more`));
  await act(async () => { fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-${id}`)); });
};
const press = async (testId: string) => {
  const button = await screen.findByTestId(testId);
  await act(async () => { fireEvent.click(button); });
};
const said = () => String(vi.mocked(showToast).mock.calls.at(-1)?.[0].message);
const answered = () => waitFor(() => expect(showToast).toHaveBeenCalled());
const failing = (ns: number[], code = 'DECOMMISSIONED') => (body: { deviceIds?: string[] }) => json({ data: {
  commands: body.deviceIds!.filter((id) => !ns.some((n) => uuid(n) === id)).map((deviceId) => ({ id: `c-${deviceId}`, deviceId, type: 'reboot', status: 'pending' })),
  failed: ns.map((n) => ({ deviceId: uuid(n), code, message: '' })),
} });

/** Six devices, one of them on page 2, and a reboot of them. */
async function rebootSix() {
  render(<DevicesPage />);
  for (const n of [1, 2, 3, 4, 5]) await tick(n);
  toPage(2);
  await tick(11);
  await action('reboot');
  await press('confirm-bulk-command');
}

describe('a command that some devices refused', () => {
  it('leaves exactly the refused ones ticked, names them, and the next action takes those', async () => {
    answer = failing([2, 3, 4, 11]);
    render(<DevicesPage />);
    for (const n of [1, 2, 3, 4, 5]) await tick(n);
    toPage(2);
    await tick(11);
    const drawn = (await box(11)).closest('tr');
    await action('reboot');
    await press('confirm-bulk-command');
    await answered();
    expect(said()).toBe('Reboot sent to 2 devices; 4 failed: host-2, host-3, host-4 and 1 more (removed). The 4 that failed are still selected.');
    await waitFor(() => expect(count()).toBe('4 selected'));
    expect(await box(11)).toBeChecked();
    // In place: the row is not drawn anew.
    expect((await box(11)).closest('tr')).toBe(drawn);
    toPage(1);
    await waitFor(async () => expect(await box(2)).toBeChecked());
    expect(await box(1)).not.toBeChecked();

    answer = failing([]);
    await action('reboot');
    await press('confirm-bulk-command');
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(2));
    expect((server.calls.filter((c) => c.url === '/devices/bulk/commands')[1]!.body as { deviceIds: string[] }).deviceIds.sort()).toEqual([2, 3, 4, 11].map(uuid));
  });

  it('changes nothing when none was refused', async () => {
    answer = failing([]);
    await rebootSix();
    await answered();
    expect(said()).not.toContain('selected');
    expect(count()).toBe('6 selected');
  });

  it('a device ticked while the command ran stays ticked as well, and one unticked stays so', async () => {
    let send!: () => void;
    answer = (body) => new Promise((resolve) => { send = () => resolve(failing([2, 11])(body)); });
    await rebootSix();
    await tick(12);
    await tick(11);
    await act(async () => send());
    await answered();
    expect(said()).toContain('1 of the 2 that failed is still selected.');
    await waitFor(() => expect(count()).toBe('2 selected'));
    expect(await box(12)).toBeChecked();
    expect(await box(11)).not.toBeChecked();
  });

  async function rebootAllMatching() {
    render(<DevicesPage />);
    await box(1);
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    await press(`${LIST}-select-all-matching`);
    await waitFor(() => expect(count()).toContain('12'));
    await waitFor(() => expect(server.calls.some((c) => c.url === '/devices/query/targets')).toBe(true));
    await act(async () => {});
    await action('reboot');
    await press(`${LIST}-matching-confirm-button`);
  }

  it('"all matching" becomes the refused ones, also of pages the list never showed', async () => {
    answer = failing([2, 11]);
    await rebootAllMatching();
    await answered();
    expect(said()).toContain('2 failed: host-2, host-11 (removed). The 2 that failed are still selected.');
    await waitFor(() => expect(count()).toBe('2 selected'));
    toPage(2);
    await waitFor(async () => expect(await box(11)).toBeChecked());
    expect(await box(12)).not.toBeChecked();
  });

  it('"all matching" stays, and nothing is said of it, when the refused devices cannot be read', async () => {
    answer = failing([2, 11]);
    refuseRead = (q) => q.pageSize === 200;
    await rebootAllMatching();
    await answered();
    expect(said()).toContain('2 removed');
    expect(said()).not.toContain('selected');
    expect(said()).not.toContain(uuid(11));
    expect(count()).toContain('12');
  });
});

describe('a move to another site that some devices refused', () => {
  const moving = (outcomes: Record<number, object>) => (body: { devices?: { id: string }[] }) => json({
    results: body.devices!.map(({ id }) => ({ id, outcome: 'moved', ...outcomes[Number(id.slice(-4))] })),
    summary: { moved: body.devices!.length - Object.keys(outcomes).length, total: body.devices!.length },
  });
  async function moveTo(site: string) {
    await action('move-site');
    const select = await screen.findByTestId('change-site-bulk-select');
    await waitFor(() => expect(select.querySelector(`option[value="${site}"]`)).not.toBeNull());
    fireEvent.change(select, { target: { value: site } });
    await press('change-site-submit');
  }

  it('leaves the refused ones ticked, and a second move starts from the site the server named', async () => {
    answer = moving({ 2: { outcome: 'conflict', currentSiteId: uuid(803) }, 3: { outcome: 'forbidden' } });
    render(<DevicesPage />);
    for (const n of [1, 2, 3]) await tick(n);
    toPage(2);
    await box(11);
    await moveTo(uuid(802));
    await answered();
    expect(said()).toContain('Moved 1 of 3 devices to Lakeside. Not moved: host-2 (');
    expect(said()).toMatch(/\)\. The 2 that failed are still selected\.$/);
    await waitFor(() => expect(count()).toBe('2 selected'));

    answer = moving({});
    await moveTo(uuid(802));
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(2));
    expect((server.calls.filter((c) => c.url === '/devices/bulk/site')[1]!.body as { devices: unknown[] }).devices)
      .toEqual([{ id: uuid(2), expectedSiteId: uuid(803) }, { id: uuid(3), expectedSiteId: uuid(801) }]);
    await waitFor(() => expect(count()).toBeNull());
  });
});
