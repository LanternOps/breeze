import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_BULK_ACTIONS, type DeviceSummary, type FilterConditionGroup } from '@breeze/shared';

import '../../../lib/i18n';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { encodeListFilter } from '../../shared/list/useListHashState';
import { showToast } from '../../shared/Toast';
import { DeviceListView, type DeviceListViewProps } from './DeviceListView';
import { json, serveDeviceList, summary, uuid } from './deviceListTestKit';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));
vi.mock('../../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('../DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: ({ value }: { value: FilterConditionGroup | null }) => (
    <div data-testid="toolbar-stub" data-filter={JSON.stringify(value)} />
  ),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'devices-list-v2';
const TOTAL = 3214;
const WINDOWS: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };

type TargetsBody = { query: Record<string, unknown>; excluded: string[]; countOnly?: true; actions?: string[]; action?: string };

interface Answers {
  counts?: Record<string, { eligible: number; overCap: boolean; blockReason: 'mixedOrg' | 'belowMin' | null }>;
  resolution?: Record<string, unknown>;
  /** The first page of rows; ten Windows agents by default. */
  page?: DeviceSummary[];
}

function serve(answers: Answers) {
  const page = answers.page ?? Array.from({ length: 10 }, (_, i) => summary(i + 1));
  return serveDeviceList(
    fetchMock,
    () => ({ rows: page, total: TOTAL }),
    (url, body) => {
      if (url !== '/devices/query/targets') return undefined;
      const b = body as TargetsBody;
      if (b.countOnly) {
        const counts: Record<string, unknown> = {};
        for (const id of b.actions ?? []) {
          counts[id] = answers.counts?.[id] ?? { eligible: TOTAL, overCap: true, blockReason: null };
        }
        return json({ counts });
      }
      return json(answers.resolution ?? {});
    },
  );
}

function resolution(overrides: Record<string, unknown> = {}) {
  return {
    eligibleIds: [uuid(1), uuid(2), uuid(500)],
    eligibleCount: 3,
    maxTargets: 500,
    overCap: false,
    blockReason: null,
    skipped: {},
    deviceReportedFields: [],
    ...overrides,
  };
}

const onMatchingTargets = vi.fn();

function renderView(overrides: Partial<DeviceListViewProps> = {}) {
  const handler = vi.fn();
  const props: DeviceListViewProps = {
    context: { scope: 'all' },
    handlers: { reboot: handler, 'run-script': handler, 'move-site': handler, compare: handler, 'link-multiboot': handler },
    onMatchingTargets,
    messagingEnabled: false,
    ...overrides,
  } as DeviceListViewProps;
  return render(<DeviceListView {...props} />);
}

/** Ticks the page, then chooses "select all matching". */
async function selectAllMatching() {
  await screen.findByTestId(`${LIST}-table`);
  fireEvent.click(await screen.findByTestId(`${LIST}-table-select-page`));
  const button = await screen.findByTestId(`${LIST}-select-all-matching`);
  fireEvent.click(button);
}

const targetsCalls = (server: ReturnType<typeof serve>) =>
  server.calls.filter((c) => c.url === '/devices/query/targets').map((c) => c.body as TargetsBody);

beforeEach(() => {
  fetchMock.mockReset();
  onMatchingTargets.mockReset();
  vi.mocked(showToast).mockReset();
  window.history.replaceState(null, '', '/devices');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

describe('DeviceListView: select all matching', () => {
  it('after a full page, offers "select all matching" with the count in its name', async () => {
    serve({});
    renderView();
    await screen.findByTestId(`${LIST}-table`);
    fireEvent.click(await screen.findByTestId(`${LIST}-table-select-page`));
    const button = await screen.findByTestId(`${LIST}-select-all-matching`);
    expect(button.tagName).toBe('BUTTON');
    expect(button).toHaveAccessibleName(expect.stringContaining('3,214'));
  });

  it('the preflight carries the effective query (preset ANDed with the user filter) and the bulk-bar actions', async () => {
    const server = serve({});
    renderView({ preset: { filter: WINDOWS, label: 'Windows' } });
    await selectAllMatching();
    await waitFor(() => expect(targetsCalls(server).length).toBeGreaterThan(0));
    const preflight = targetsCalls(server)[0]!;
    expect(preflight.countOnly).toBe(true);
    expect(preflight.query).toEqual(server.queries.at(-1));
    expect(preflight.query.filter).toEqual(WINDOWS);
    expect(preflight.excluded).toEqual([]);
    expect(new Set(preflight.actions)).toEqual(new Set(['reboot', 'run-script', 'move-site']));
  });

  const PLAIN = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] } as const;
  const follow = (hash: string) =>
    act(() => {
      window.history.replaceState(null, '', `/devices${hash}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });

  it('after Back to a link that cannot be read, a new filter offers nothing with the old query', async () => {
    let hold = false;
    const server = serve({});
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => (hold && url === '/devices/query' ? new Promise(() => {}) : answer(url, init)));
    renderView();
    await selectAllMatching();
    await screen.findByTestId(`${LIST}-bulk`);
    follow('#filters=broken');
    expect(screen.getByTestId(`${LIST}-state-unreadable`)).toBeInTheDocument();
    hold = true;
    const asked = server.queries.length;
    follow(`#filters=${encodeListFilter(PLAIN as never)}`);
    // The new filter's answer is still out; the rows on screen are the old filter's.
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/devices/query').length).toBeGreaterThan(asked));
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    expect(screen.queryByTestId(`${LIST}-select-all-matching`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-export`)).toBeNull();
  });

  it.each([['the answer is out', false], ['the confirmation is open', true]])('a filter changed while %s drops the action', async (_name, open) => {
    let release = () => {};
    serve({ counts: { reboot: { eligible: 3, overCap: false, blockReason: null } }, resolution: resolution() });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (!open && url === '/devices/query/targets' && JSON.parse(String(init?.body)).action === 'reboot') await new Promise<void>((r) => (release = r));
      return answer(url, init);
    });
    renderView();
    await selectAllMatching();
    const reboot = await screen.findByTestId(`${LIST}-bulk-action-reboot`);
    await waitFor(() => expect(reboot).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(reboot);
    if (open) await screen.findByTestId(`${LIST}-matching-confirm`);
    follow(`#filters=${encodeListFilter(PLAIN as never)}`);
    await act(async () => {
      release();
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(screen.queryByTestId(`${LIST}-matching-confirm`)).toBeNull();
  });

  describe('rows ticked or unticked while the devices are being resolved', () => {
    const [A, B] = [`agent:${uuid(4)}`, `agent:${uuid(5)}`];
    const box = (id: string) => within(screen.getByTestId(`${LIST}-table`)).getByTestId(`${LIST}-table-select-${id}`);
    const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    /** All matching except A, Run script pressed, and its answer still out. */
    async function start() {
      const released: Array<() => void> = [];
      const server = serve({ counts: { 'run-script': { eligible: 3, overCap: false, blockReason: null } } });
      const answer = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as TargetsBody) : null;
        if (url !== '/devices/query/targets' || body?.action !== 'run-script') return answer(url, init);
        await answer(url, init);
        await new Promise<void>((r) => released.push(r));
        // The devices the server gives for those exclusions.
        return json(resolution({ eligibleIds: [4, 5, 6].map(uuid).filter((id) => !body.excluded.includes(`agent:${id}`)) }));
      });
      renderView();
      await selectAllMatching();
      fireEvent.click(box(A));
      const run = await screen.findByTestId(`${LIST}-bulk-action-run-script`);
      await waitFor(() => expect(run).not.toHaveAttribute('aria-disabled'));
      fireEvent.click(run);
      await waitFor(() => expect(released).toHaveLength(1));
      return { released, asked: () => targetsCalls(server).filter((c) => c.action === 'run-script').map((c) => c.excluded) };
    }

    it('are resolved again: the action never goes to a device unticked meanwhile', async () => {
      const { released, asked } = await start();
      fireEvent.click(box(A));
      fireEvent.click(box(B));
      await act(async () => released[0]!());
      await waitFor(() => expect(released).toHaveLength(2));
      expect(screen.queryByTestId(`${LIST}-matching-confirm`)).toBeNull();
      await act(async () => released[1]!());
      await screen.findByTestId(`${LIST}-matching-confirm`);
      expect(asked()).toEqual([[A], [B]]);
      fireEvent.click(screen.getByTestId(`${LIST}-matching-confirm-button`));
      await waitFor(() => expect(onMatchingTargets).toHaveBeenCalledTimes(1));
      expect(onMatchingTargets.mock.calls[0]![1].deviceIds).toEqual([uuid(4), uuid(6)]);
    });

    it('ticked back as they were, the answer still counts', async () => {
      const { released, asked } = await start();
      fireEvent.click(box(B));
      fireEvent.click(box(B));
      await act(async () => released[0]!());
      await screen.findByTestId(`${LIST}-matching-confirm`);
      expect(asked()).toEqual([[A]]);
    });

    it('open nothing once the selection is cleared', async () => {
      const { released, asked } = await start();
      fireEvent.click(screen.getByTestId(`${LIST}-bulk-clear`));
      await act(async () => released[0]!());
      await settle();
      expect(screen.queryByTestId(`${LIST}-matching-confirm`)).toBeNull();
      expect(asked()).toHaveLength(1);
    });
  });

  it('compare and link actions are absent in matching mode', async () => {
    serve({});
    renderView();
    await selectAllMatching();
    await screen.findByTestId(`${LIST}-bulk`);
    expect(screen.queryByTestId(`${LIST}-bulk-action-compare`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-bulk-action-link-multiboot`)).toBeNull();
  });

  it('Start chat is a row action only: never on a page selection or an "all matching" one', async () => {
    const server = serve({});
    renderView();
    const table = within(await screen.findByTestId(`${LIST}-table`));
    // Control: the row menu offers it, so its absence below is the surface, not a missing handler.
    fireEvent.click(await table.findByTestId(`${LIST}-menu-agent:${uuid(1)}`));
    expect(screen.getByTestId(`${LIST}-action-start-chat-agent:${uuid(1)}`)).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

    fireEvent.click(await screen.findByTestId(`${LIST}-table-select-page`));
    await screen.findByTestId(`${LIST}-bulk`);
    expect(screen.getByTestId(`${LIST}-bulk-action-run-script`)).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-bulk-action-start-chat`)).toBeNull();

    fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
    await waitFor(() => expect(targetsCalls(server).length).toBeGreaterThan(0));
    expect(screen.getByTestId(`${LIST}-bulk-action-run-script`)).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-bulk-action-start-chat`)).toBeNull();
    for (const call of targetsCalls(server)) expect(call.actions ?? []).not.toContain('start-chat');
  });

  it('an action over its cap is disabled with its reason before the click', async () => {
    serve({
      counts: {
        reboot: { eligible: 3, overCap: false, blockReason: null },
        'run-script': { eligible: 600, overCap: true, blockReason: null },
        'move-site': { eligible: 40, overCap: false, blockReason: 'mixedOrg' },
      },
    });
    renderView();
    await selectAllMatching();
    const runScript = await screen.findByTestId(`${LIST}-bulk-action-run-script`);
    await waitFor(() => expect(runScript).toHaveAttribute('aria-disabled', 'true'));
    expect(runScript.getAttribute('title')).toMatch(/500/);
    expect(runScript.getAttribute('title')).toMatch(/600/);
    expect(screen.getByTestId(`${LIST}-bulk-action-move-site`)).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId(`${LIST}-bulk-action-reboot`)).not.toHaveAttribute('aria-disabled');
  });

  it('confirming resolves the selection, shows eligible and skipped counts, and hands the page the ids', async () => {
    const server = serve({
      counts: { reboot: { eligible: 3, overCap: false, blockReason: null } },
      resolution: resolution({ skipped: { excluded: 1, decommissioned: 2, notAgent: 4 } }),
    });
    renderView();
    await selectAllMatching();
    // Untick one row of the page: it travels as an exclusion.
    fireEvent.click(within(screen.getByTestId(`${LIST}-table`)).getByTestId(`${LIST}-table-select-agent:${uuid(4)}`));
    const reboot = await screen.findByTestId(`${LIST}-bulk-action-reboot`);
    await waitFor(() => expect(reboot).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(reboot);

    const dialog = await screen.findByTestId(`${LIST}-matching-confirm`);
    const resolve = targetsCalls(server).find((c) => c.action === 'reboot')!;
    expect(resolve.excluded).toEqual([`agent:${uuid(4)}`]);
    expect(resolve.query).toEqual(server.queries.at(-1));
    expect(within(dialog).getByTestId(`${LIST}-matching-eligible`)).toHaveTextContent('3');
    const skipped = within(dialog).getByTestId(`${LIST}-matching-skipped`);
    expect(within(skipped).getByTestId(`${LIST}-matching-skipped-excluded`)).toHaveTextContent('1');
    expect(within(skipped).getByTestId(`${LIST}-matching-skipped-decommissioned`)).toHaveTextContent('2');
    expect(within(skipped).getByTestId(`${LIST}-matching-skipped-notAgent`)).toHaveTextContent('4');
    expect(within(dialog).queryByTestId(`${LIST}-matching-device-reported`)).toBeNull();
    expect(onMatchingTargets).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId(`${LIST}-matching-confirm-button`));
    await waitFor(() => expect(onMatchingTargets).toHaveBeenCalledTimes(1));
    const [id, targets] = onMatchingTargets.mock.calls[0]!;
    expect(id).toBe('reboot');
    expect(targets.deviceIds).toEqual([uuid(1), uuid(2), uuid(500)]);
    // Rows the list has read come along; an id on a page never shown has none.
    expect(targets.knownRows.map((r: { id: string }) => r.id)).toEqual([uuid(1), uuid(2)]);
  });

  it('names the device-reported fields that chose the set', async () => {
    serve({
      counts: { reboot: { eligible: 3, overCap: false, blockReason: null } },
      resolution: resolution({ deviceReportedFields: ['software.installed', 'hostname'] }),
    });
    renderView();
    await selectAllMatching();
    const reboot = await screen.findByTestId(`${LIST}-bulk-action-reboot`);
    await waitFor(() => expect(reboot).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(reboot);
    const note = await screen.findByTestId(`${LIST}-matching-device-reported`);
    expect(note).toHaveTextContent('Selected by Software installed, Hostname, which devices report about themselves.');
  });

  it('a group whose rule the user cannot read gives the generic note', async () => {
    serve({
      counts: { reboot: { eligible: 3, overCap: false, blockReason: null } },
      resolution: resolution({ deviceReportedFields: ['group:hidden'] }),
    });
    renderView();
    await selectAllMatching();
    const reboot = await screen.findByTestId(`${LIST}-bulk-action-reboot`);
    await waitFor(() => expect(reboot).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(reboot);
    const note = await screen.findByTestId(`${LIST}-matching-device-reported`);
    expect(note).toHaveTextContent('Selected by a device group whose rule may use values devices report about themselves.');
  });

  it('when the set crossed the cap by confirm time, the dialog says so and nothing runs', async () => {
    serve({
      counts: { reboot: { eligible: 480, overCap: false, blockReason: null } },
      resolution: resolution({ eligibleIds: [], eligibleCount: 612, overCap: true }),
    });
    renderView();
    await selectAllMatching();
    const reboot = await screen.findByTestId(`${LIST}-bulk-action-reboot`);
    await waitFor(() => expect(reboot).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(reboot);
    const dialog = await screen.findByTestId(`${LIST}-matching-confirm`);
    expect(within(dialog).getByTestId(`${LIST}-matching-blocked`)).toHaveTextContent(/500/);
    expect(screen.getByTestId(`${LIST}-matching-confirm-button`)).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByTestId(`${LIST}-matching-confirm-button`));
    expect(onMatchingTargets).not.toHaveBeenCalled();
  });

  it('move-site hands the page the per-device sites from the resolution', async () => {
    const moveFacts = [{ id: uuid(1), siteId: 'site-1' }, { id: uuid(700), siteId: 'site-9' }];
    serve({
      counts: { 'move-site': { eligible: 2, overCap: false, blockReason: null } },
      resolution: resolution({ eligibleIds: [uuid(1), uuid(700)], eligibleCount: 2, maxTargets: 100, moveFacts }),
    });
    renderView();
    await selectAllMatching();
    const move = await screen.findByTestId(`${LIST}-bulk-action-move-site`);
    await waitFor(() => expect(move).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(move);
    fireEvent.click(await screen.findByTestId(`${LIST}-matching-confirm-button`));
    await waitFor(() => expect(onMatchingTargets).toHaveBeenCalledTimes(1));
    expect(onMatchingTargets.mock.calls[0]![1].moveFacts).toEqual(moveFacts);
  });

  it('a failed resolution says so and runs nothing', async () => {
    fetchMock.mockReset();
    serveDeviceList(
      fetchMock,
      () => ({ rows: Array.from({ length: 10 }, (_, i) => summary(i + 1)), total: TOTAL }),
      (url, body) => {
        if (url !== '/devices/query/targets') return undefined;
        if ((body as TargetsBody).countOnly) return json({ counts: { reboot: { eligible: 3, overCap: false, blockReason: null } } });
        return json({ error: 'The list query took too long', code: 'LIST_QUERY_TIMEOUT' }, 503);
      },
    );
    renderView();
    await selectAllMatching();
    const reboot = await screen.findByTestId(`${LIST}-bulk-action-reboot`);
    await waitFor(() => expect(reboot).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(reboot);
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'The list query took too long' })),
    );
    expect(screen.queryByTestId(`${LIST}-matching-confirm`)).toBeNull();
    expect(onMatchingTargets).not.toHaveBeenCalled();
  });

  it('unticking a row after the count asks the server to count again without it', async () => {
    const server = serve({ counts: { reboot: { eligible: 3, overCap: false, blockReason: null } } });
    renderView();
    await selectAllMatching();
    await waitFor(() => expect(targetsCalls(server).some((c) => c.countOnly)).toBe(true));
    fireEvent.click(within(screen.getByTestId(`${LIST}-table`)).getByTestId(`${LIST}-table-select-agent:${uuid(4)}`));
    await waitFor(() =>
      expect(targetsCalls(server).some((c) => c.countOnly && c.excluded.includes(`agent:${uuid(4)}`))).toBe(true),
    );
  });

  it('the dialog and the page use the resolution, not the earlier count', async () => {
    serve({
      counts: { reboot: { eligible: 480, overCap: false, blockReason: null } },
      resolution: resolution({ eligibleIds: [uuid(1), uuid(2)], eligibleCount: 2 }),
    });
    renderView();
    await selectAllMatching();
    const reboot = await screen.findByTestId(`${LIST}-bulk-action-reboot`);
    await waitFor(() => expect(reboot).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(reboot);
    expect(await screen.findByTestId(`${LIST}-matching-eligible`)).toHaveTextContent('Included: 2');
    fireEvent.click(screen.getByTestId(`${LIST}-matching-confirm-button`));
    await waitFor(() => expect(onMatchingTargets).toHaveBeenCalledTimes(1));
    expect(onMatchingTargets.mock.calls[0]![1].deviceIds).toEqual([uuid(1), uuid(2)]);
  });

  it.each([
    ['mixedOrg', { blockReason: 'mixedOrg', eligibleIds: [] }],
    ['belowMin', { blockReason: 'belowMin', eligibleIds: [], eligibleCount: 0 }],
    ['nothing eligible', { eligibleIds: [], eligibleCount: 0 }],
  ])('a set that became blocked (%s) by confirm time is refused in the dialog', async (_name, block) => {
    serve({
      counts: { reboot: { eligible: 3, overCap: false, blockReason: null } },
      resolution: resolution(block as Record<string, unknown>),
    });
    renderView();
    await selectAllMatching();
    const reboot = await screen.findByTestId(`${LIST}-bulk-action-reboot`);
    await waitFor(() => expect(reboot).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(reboot);
    expect(await screen.findByTestId(`${LIST}-matching-blocked`)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId(`${LIST}-matching-confirm-button`));
    expect(onMatchingTargets).not.toHaveBeenCalled();
  });

  it('cancel runs nothing', async () => {
    serve({ counts: { reboot: { eligible: 3, overCap: false, blockReason: null } }, resolution: resolution() });
    renderView();
    await selectAllMatching();
    const reboot = await screen.findByTestId(`${LIST}-bulk-action-reboot`);
    await waitFor(() => expect(reboot).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(reboot);
    const dialog = await screen.findByTestId(`${LIST}-matching-confirm`);
    fireEvent.click(within(dialog.parentElement!.parentElement!).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId(`${LIST}-matching-confirm`)).toBeNull());
    expect(onMatchingTargets).not.toHaveBeenCalled();
  });
});

// #13204: the matching confirm of a restart carries the "Don't suspend
// BitLocker this time" box when the set can reach a Windows device: a row the
// list read as Windows, or an id on a page it never showed (OS not known).
describe('DeviceListView: "Don\'t suspend BitLocker this time" on an "all matching" restart (#13204)', () => {
  const box = () => screen.queryByTestId('restart-bitlocker-none') as HTMLInputElement | null;

  async function openMatching(action: 'reboot' | 'run-script') {
    await selectAllMatching();
    const button = await screen.findByTestId(`${LIST}-bulk-action-${action}`);
    await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(button);
    return screen.findByTestId(`${LIST}-matching-confirm`);
  }

  const nonWindowsPage = () => Array.from({ length: 10 }, (_, i) => summary(i + 1, { os: i % 2 ? 'linux' : 'macos' }));

  it('shows unticked when the set has devices the list never read; ticked, the page gets bitLockerChoice none', async () => {
    // Every row the list read is macOS or Linux; only the never-read uuid(500)
    // (OS not known) can make the restart reach Windows.
    serve({
      page: nonWindowsPage(),
      counts: { reboot: { eligible: 3, overCap: false, blockReason: null } },
      resolution: resolution(),
    });
    renderView();
    await openMatching('reboot');
    expect(box()!.checked).toBe(false);
    fireEvent.click(box()!);
    fireEvent.click(screen.getByTestId(`${LIST}-matching-confirm-button`));
    await waitFor(() => expect(onMatchingTargets).toHaveBeenCalledTimes(1));
    const [id, targets] = onMatchingTargets.mock.calls[0]!;
    expect(id).toBe('reboot');
    expect(targets.bitLockerChoice).toBe('none');
  });

  it('unticked, the page gets no choice at all', async () => {
    serve({ counts: { reboot: { eligible: 3, overCap: false, blockReason: null } }, resolution: resolution() });
    renderView();
    await openMatching('reboot');
    fireEvent.click(screen.getByTestId(`${LIST}-matching-confirm-button`));
    await waitFor(() => expect(onMatchingTargets).toHaveBeenCalledTimes(1));
    expect('bitLockerChoice' in onMatchingTargets.mock.calls[0]![1]).toBe(false);
  });

  it('hides the box when every device in the set was read as macOS or Linux', async () => {
    serve({
      page: nonWindowsPage(),
      counts: { reboot: { eligible: 2, overCap: false, blockReason: null } },
      resolution: resolution({ eligibleIds: [uuid(1), uuid(2)], eligibleCount: 2 }),
    });
    renderView();
    await openMatching('reboot');
    expect(box()).toBeNull();
  });

  it('a non-restart action has no box', async () => {
    serve({ counts: { 'run-script': { eligible: 3, overCap: false, blockReason: null } }, resolution: resolution() });
    renderView();
    await openMatching('run-script');
    expect(box()).toBeNull();
  });

  it('a ticked box that was cancelled is unticked when the dialog opens again', async () => {
    serve({ counts: { reboot: { eligible: 3, overCap: false, blockReason: null } }, resolution: resolution() });
    renderView();
    const dialog = await openMatching('reboot');
    fireEvent.click(box()!);
    fireEvent.click(within(dialog.parentElement!.parentElement!).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId(`${LIST}-matching-confirm`)).toBeNull());

    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-reboot`));
    await screen.findByTestId(`${LIST}-matching-confirm`);
    expect(box()!.checked).toBe(false);
  });
});

describe('DeviceListView: a page action named by a page-only bulk action id', () => {
  const pageAction = (id: string, run = vi.fn(async () => {})) => ({
    id,
    label: id === 'patch-install' ? 'Install patches' : 'Page thing',
    appliesTo: () => true as const,
    surfaces: ['bulk' as const],
    run,
  });

  it('is counted in the preflight and resolves "all matching" through the server, then hands the page the ids', async () => {
    const run = vi.fn(async () => {});
    const server = serve({
      counts: { 'patch-install': { eligible: 3, overCap: false, blockReason: null } },
      resolution: resolution({ skipped: { decommissioned: 1 } }),
    });
    renderView({ handlers: { reboot: vi.fn() }, pageActions: [pageAction('patch-install', run)] });
    await selectAllMatching();
    await waitFor(() => expect(targetsCalls(server).some((c) => c.countOnly && c.actions?.includes('patch-install'))).toBe(true));
    const install = await screen.findByTestId(`${LIST}-bulk-action-patch-install`);
    await waitFor(() => expect(install).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(install);
    const dialog = await screen.findByTestId(`${LIST}-matching-confirm`);
    expect(targetsCalls(server).find((c) => c.action === 'patch-install')).toBeDefined();
    expect(within(dialog).getByTestId(`${LIST}-matching-eligible`)).toHaveTextContent('3');
    fireEvent.click(screen.getByTestId(`${LIST}-matching-confirm-button`));
    await waitFor(() => expect(onMatchingTargets).toHaveBeenCalledTimes(1));
    expect(onMatchingTargets.mock.calls[0]![0]).toBe('patch-install');
    expect(onMatchingTargets.mock.calls[0]![1].deviceIds).toEqual([uuid(1), uuid(2), uuid(500)]);
    // The page's own run is for ticked rows only.
    expect(run).not.toHaveBeenCalled();
  });

  it('takes its cap from the shared registry, whatever the page passed', async () => {
    serve({ counts: { 'patch-install': { eligible: 600, overCap: true, blockReason: null } } });
    renderView({ handlers: { reboot: vi.fn() }, pageActions: [{ ...pageAction('patch-install'), maxTargets: 10_000, matching: false }] });
    await selectAllMatching();
    const install = await screen.findByTestId(`${LIST}-bulk-action-patch-install`);
    await waitFor(() => expect(install).toHaveAttribute('aria-disabled', 'true'));
    expect(install.getAttribute('title')).toContain(`up to ${DEVICE_BULK_ACTIONS['patch-install'].maxTargets}`);
  });

  it('on ticked rows, runs the page action with the ids', async () => {
    const run = vi.fn(async () => {});
    serve({});
    renderView({ handlers: { reboot: vi.fn() }, pageActions: [pageAction('patch-scan', run)] });
    await screen.findByTestId(`${LIST}-table`);
    fireEvent.click(await screen.findByTestId(`${LIST}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-scan`));
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect((run.mock.calls[0] as unknown as [{ mode: string; ids: string[] }])[0]).toMatchObject({ mode: 'ids' });
  });

  it('any other page action id says "all matching" is not available', async () => {
    const run = vi.fn(async () => {});
    const server = serve({});
    renderView({ handlers: { reboot: vi.fn() }, pageActions: [pageAction('page-thing', run)] });
    await selectAllMatching();
    await waitFor(() => expect(targetsCalls(server).some((c) => c.countOnly)).toBe(true));
    for (const call of targetsCalls(server)) expect(call.actions ?? []).not.toContain('page-thing');
    expect(screen.queryByTestId(`${LIST}-bulk-action-page-thing`)).not.toBeNull();
  });
});
