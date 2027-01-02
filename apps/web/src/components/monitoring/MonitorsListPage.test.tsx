import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MonitorsListPage from './MonitorsListPage';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';
import { monitorsListAddress } from './monitorsListAddress';
import { replaceUrl } from '../../lib/replaceUrl';

const auth = vi.hoisted(() => ({
  permissions: [] as Array<{ resource: string; action: string }>,
  canManagePartnerWide: true,
}));
const org = vi.hoisted(() => ({ currentOrgId: 'org-1' as string | null }));
const EDITOR = [{ resource: 'alerts', action: 'write' }, { resource: 'devices', action: 'write' }];
vi.mock('../../stores/auth', () => {
  // A saved list setting is written to the account half a second later, which can be during the next test.
  const updateUser = vi.fn();
  const state = () => ({ user: { id: 'u1', permissions: auth.permissions, canManagePartnerWide: auth.canManagePartnerWide }, updateUser });
  const useAuthStore = Object.assign((sel: (s: ReturnType<typeof state>) => unknown) => sel(state()), { getState: state });
  return { fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(), useAuthStore };
});
vi.mock('../../hooks/useMlFeatureFlags', () => ({ useMlFeatureFlags: () => ({ isDisabled: () => false }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
// #7626: own coverage in BuiltInAlertRules.test.tsx; keeps this suite's fetch fixtures unchanged.
vi.mock('./BuiltInAlertRules', () => ({ default: () => <div data-testid="builtin-alert-rules-stub" /> }));
// Own coverage in LifecycleDefaultsCard.test.tsx; keeps this suite's fetch fixtures unchanged.
vi.mock('./LifecycleDefaultsCard', () => ({ default: () => <div data-testid="lifecycle-defaults-card-stub" /> }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../hooks/useOrgScope', () => ({ useOrgScope: () => ({ scope: 'org', orgId: 'org-1' }) }));

const fetchMock = vi.mocked(fetchWithAuth);
const navMock = vi.mocked(navigateTo);
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const listOrg = () => org.currentOrgId;
const isList = (url: unknown) => String(url).split('?')[0] === '/monitor-definitions';

const rows = [
  {
    id: 'm-org',
    name: 'Disk usage',
    kind: 'disk',
    severity: 'high',
    enabled: true,
    orgId: 'org-1',
    partnerId: null,
    attachmentCount: 2,
  },
  {
    id: 'm-partner',
    name: 'Offline device',
    kind: 'offline',
    severity: 'critical',
    enabled: true,
    orgId: null,
    partnerId: 'p-1',
    attachmentCount: 0,
  },
];

describe('MonitorsListPage (#5289)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    window.localStorage.clear();
    auth.permissions = EDITOR;
    auth.canManagePartnerWide = true;
    org.currentOrgId = 'org-1';
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (input.startsWith('/monitor-definitions') && (!init || init.method === undefined)) {
        return json({ data: rows });
      }
      return json({ data: [] });
    });
  });

  it('fetches monitor definitions and renders each row', async () => {
    render(<MonitorsListPage />);
    // Wait for a fetched row, not the page shell: rows render after the async fetch resolves.
    await screen.findByTestId('monitors-list-table-row-m-org');

    expect(fetchMock.mock.calls[0]![0]).toMatch(/^\/monitor-definitions/);
    expect(screen.getByTestId('monitors-list-table-row-m-org')).toBeInTheDocument();
    expect(screen.getByTestId('monitors-list-table-row-m-partner')).toBeInTheDocument();
  });

  it('a long owner does not push the Enabled switch under the menu column', async () => {
    render(<MonitorsListPage />);
    const row = within(await screen.findByTestId('monitors-list-table-row-m-org'));
    // jsdom has no layout: the owner's width is limited, and its badges may go on two lines.
    expect(row.getByTestId('scope-badge').parentElement).toHaveClass('max-w-40', 'flex-wrap', 'xl:max-w-72');
  });

  it('shows whether a monitor is switched on beside its name: on a laptop the end of the row lies under the menu column', async () => {
    render(<MonitorsListPage />);
    const table = (await screen.findByTestId('monitors-list-table-row-m-org')).closest('table')!;
    const heads = within(table).getAllByRole('columnheader');
    expect(heads.map((th) => th.textContent?.trim()).filter(Boolean).slice(0, 6))
      .toEqual(['Name', 'Enabled', 'Kind', 'Severity', 'Deployed to', 'Owner']);
  });

  it('mounts the lifecycle defaults card at the #lifecycle anchor, above the views', async () => {
    render(<MonitorsListPage />);
    await screen.findByTestId('monitors-list-table-row-m-org');

    const anchor = document.getElementById('lifecycle');
    expect(anchor).not.toBeNull();
    expect(within(anchor!).getByTestId('lifecycle-defaults-card-stub')).toBeInTheDocument();
    expect(
      anchor!.compareDocumentPosition(screen.getByTestId('monitors-list-view-all')) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('shows the partner-wide badge only on the partner-owned row', async () => {
    render(<MonitorsListPage />);
    // Wait for a fetched row, not the page shell: rows render after the async fetch resolves.
    await screen.findByTestId('monitors-list-table-row-m-partner');

    expect(
      within(screen.getByTestId('monitors-list-table-row-m-partner')).getByText('Partner-wide'),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId('monitors-list-table-row-m-org')).queryByText('Partner-wide'),
    ).toBeNull();
  });

  it('New monitor is a link', async () => {
    render(<MonitorsListPage />);
    await waitFor(() => expect(screen.getByTestId('monitors-list-page')).toBeInTheDocument());
    expect(screen.getByRole('link', { name: 'New monitor' })).toHaveAttribute('href', '/alerts/monitors/new');
  });

  it('an empty list says what a monitor is for and offers to create one', async () => {
    fetchMock.mockImplementation(async () => json({ data: [] }));
    render(<MonitorsListPage />);
    const empty = await screen.findByTestId('monitors-list-empty');
    expect(empty).toHaveTextContent('Create a monitor to watch a condition');
    expect(within(empty).getByRole('link', { name: 'New monitor' })).toHaveAttribute('href', '/alerts/monitors/new');
  });

  it('the name of a monitor is a link to it', async () => {
    render(<MonitorsListPage />);
    const row = await screen.findByTestId('monitors-list-table-row-m-org');
    expect(within(row).getByRole('link', { name: 'Disk usage' })).toHaveAttribute('href', '/alerts/monitors/m-org');
  });

  it('the count of policies opens those policies, and says how many of them stay out of reach', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input === '/monitor-definitions/m-org') return json({ data: { id: 'm-org', attachments: [{ id: 'a-1', configPolicyId: 'cp-1', policyName: 'Servers' }] } });
      return json({ data: input.startsWith('/monitor-definitions') ? rows : [] });
    });
    render(<MonitorsListPage />);
    const row = await screen.findByTestId('monitors-list-table-row-m-org');
    fireEvent.click(within(row).getByRole('button', { name: '2 configuration policies: Disk usage' }));
    const dialog = await screen.findByTestId('monitor-policies-dialog');
    expect(await within(dialog).findByRole('link', { name: 'Servers' })).toHaveAttribute('href', '/configuration-policies/cp-1#monitors');
    expect(dialog).toHaveTextContent('Not listed here: 1');
    // The policy may also have been detached since the list was read.
    expect(dialog).not.toHaveTextContent('because');
    // Zero opens nothing.
    expect(within(screen.getByTestId('monitors-list-table-row-m-partner')).queryByRole('button', { name: /Not deployed/ })).toBeNull();
  });

  it('attaches one monitor to a configuration policy from its row', async () => {
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json({}, true, 201);
      if (input.startsWith('/configuration-policies')) return json({ data: [{ id: 'cp-1', name: 'Servers', orgId: 'org-1', partnerId: null }] });
      return json({ data: input.startsWith('/monitor-definitions') ? rows : [] });
    });
    render(<MonitorsListPage />);
    fireEvent.click(within(await screen.findByTestId('monitors-list-table-row-m-org')).getByTestId('monitors-list-menu-m-org'));
    fireEvent.click(screen.getByTestId('monitors-list-action-attach-m-org'));
    const dialog = await screen.findByTestId('deploy-monitor-dialog');
    expect(dialog).toHaveTextContent('Disk usage');
    await within(dialog).findByRole('option', { name: 'Servers (Northwind)' });
    fireEvent.change(screen.getByTestId('deploy-monitor-existing-select'), { target: { value: 'cp-1' } });
    const reads = () => fetchMock.mock.calls.filter(([url, init]) => isList(url) && !init).length;
    const before = reads();
    fireEvent.click(screen.getByTestId('deploy-monitor-submit'));
    await waitFor(() => expect(screen.queryByTestId('deploy-monitor-dialog')).toBeNull());
    expect(fetchMock).toHaveBeenCalledWith('/monitor-definitions/m-org/attachments', { method: 'POST', body: JSON.stringify({ configPolicyId: 'cp-1' }) });
    await waitFor(() => expect(reads()).toBe(before + 1));
  });

  it('keeps what was chosen for the recommended monitors while the list is read again', async () => {
    const offline = { ...rows[1]!, builtinKey: 'offline', attachmentCount: 0 };
    let again: () => void = () => {};
    let reads = 0;
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (init?.method) return json({ data: {} });
      if (!/^\/monitor-definitions(\?|$)/.test(input)) return json({ data: [] });
      reads += 1;
      if (reads > 1) await new Promise<void>((resolve) => { again = resolve; });
      return json({ data: [rows[0], offline] });
    });
    render(<MonitorsListPage />);
    await screen.findByTestId('monitors-list-table-row-m-org');
    fireEvent.click(within(screen.getByTestId('monitors-list-table-row-m-org')).getByRole('switch'));
    fireEvent.click(await screen.findByTestId('monitors-list-disable-confirm'));
    fireEvent.click(screen.getByTestId('recommended-open'));
    fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
    await waitFor(() => expect(reads).toBe(2));
    expect(screen.getByTestId('deploy-monitor-mode-new')).toBeChecked();
    await act(async () => again());
    expect(screen.getByTestId('deploy-monitor-mode-new')).toBeChecked();
  });

  it('attaches the ticked monitors to one configuration policy', async () => {
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json({ data: { configPolicyId: 'cp-1' } }, true, 201);
      if (input.endsWith('/features')) return json({ data: [] });
      if (input.startsWith('/configuration-policies')) return json({ data: [{ id: 'cp-1', name: 'Servers', orgId: 'org-1', partnerId: null }] });
      return json({ data: input.startsWith('/monitor-definitions') ? rows : [] });
    });
    render(<MonitorsListPage />);
    await screen.findByTestId('monitors-list-table-row-m-org');
    for (const id of ['m-org', 'm-partner']) fireEvent.click(within(screen.getByTestId(`monitors-list-table-row-${id}`)).getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('monitors-list-bulk-action-attach'));
    expect(await screen.findByTestId('deploy-monitor-dialog')).toHaveTextContent('2 monitors');
    await screen.findByRole('option', { name: 'Servers (Northwind)' });
    fireEvent.change(screen.getByTestId('deploy-monitor-existing-select'), { target: { value: 'cp-1' } });
    fireEvent.click(screen.getByTestId('deploy-monitor-submit'));
    await waitFor(() => expect(screen.queryByTestId('deploy-monitor-dialog')).toBeNull());
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url)).toEqual([
      '/monitor-definitions/m-org/attachments', '/monitor-definitions/m-partner/attachments',
    ]);
  });

  it('deletes a monitor and refetches the list', async () => {
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return json({}, true, 204);
      if (input.startsWith('/monitor-definitions')) return json({ data: rows });
      return json({ data: [] });
    });
    render(<MonitorsListPage />);
    // Wait for a fetched row, not the page shell: rows render after the async fetch resolves.
    await screen.findByTestId('monitors-list-table-row-m-org');

    fireEvent.click(within(screen.getByTestId('monitors-list-table-row-m-org')).getByTestId('monitors-list-menu-m-org'));
    fireEvent.click(screen.getByTestId('monitors-list-action-delete-m-org'));
    fireEvent.click(await screen.findByTestId('monitors-list-delete-confirm'));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/monitor-definitions/m-org', expect.objectContaining({ method: 'DELETE' })),
    );
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Monitor Disk usage deleted' })));
  });

  const switchOf = async (id: string) =>
    within(await screen.findByTestId(`monitors-list-table-row-${id}`)).getByTestId(`monitors-list-enabled-${id}`);
  const patches = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([url, init]) => [url, init?.body]);

  it('a monitor in no policy is switched off at once', async () => {
    render(<MonitorsListPage />);
    fireEvent.click(await switchOf('m-partner'));
    await waitFor(() => expect(patches()).toEqual([['/monitor-definitions/m-partner', '{"enabled":false}']]));
    expect(screen.queryByTestId('monitors-list-disable-dialog')).toBeNull();
  });

  it('switching off a monitor in two policies asks as its own page does, and Cancel sends nothing', async () => {
    render(<MonitorsListPage />);
    fireEvent.click(await switchOf('m-org'));
    expect(await screen.findByTestId('monitors-list-disable-dialog')).toHaveTextContent(
      'Disable monitor Disk usage?A disabled monitor raises no alerts until it is enabled again. It is attached to 2 configuration policies: its alerts stop on the devices of those policies.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('monitors-list-disable-dialog')).toBeNull());
    expect(patches()).toEqual([]);
  });

  it('bulk Disable of monitors in no policy asks nothing', async () => {
    answerBulk({});
    render(<MonitorsListPage />);
    await tick('m-partner');
    fireEvent.click(screen.getByTestId('monitors-list-bulk-action-disable'));
    await waitFor(() => expect(bulkBody()).toEqual({ action: 'disable', ids: ['m-partner'] }));
    expect(screen.queryByTestId('monitors-list-disable-dialog')).toBeNull();
  });

  it('the way back to the list keeps its filter and page, whoever wrote them in the address', async () => {
    window.history.replaceState(null, '', '/alerts/monitors#q=disk');
    render(<MonitorsListPage />);
    await screen.findByTestId('monitors-list-table-row-m-org');
    expect(monitorsListAddress('u1', listOrg())).toMatch(/^\/alerts\/monitors#q=disk/);
    act(() => replaceUrl('#q=disk&sort=name.desc'));
    expect(monitorsListAddress('u1', listOrg())).toBe('/alerts/monitors#q=disk&sort=name.desc');
    // The address of the page that follows is not the list's.
    act(() => replaceUrl('/alerts/monitors/m-org#activity'));
    expect(monitorsListAddress('u1', listOrg())).toBe('/alerts/monitors#q=disk&sort=name.desc');
    window.history.replaceState(null, '', '/');
  });

  it('toggles a monitor enabled/disabled via PATCH', async () => {
    render(<MonitorsListPage />);
    fireEvent.click(await switchOf('m-org'));
    fireEvent.click(await screen.findByTestId('monitors-list-disable-confirm'));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/monitor-definitions/m-org',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ enabled: false }) }),
      ),
    );
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Monitor Disk usage disabled' }));
  });

  it('exposes the enabled toggle as an accessible switch, not colour-only state (paper cut #12)', async () => {
    render(<MonitorsListPage />);
    // Wait for a fetched row, not the page shell: rows render after the async fetch resolves.
    await screen.findByTestId('monitors-list-table-row-m-org');

    const toggle = within(screen.getByTestId('monitors-list-table-row-m-org')).getByTestId(
      'monitors-list-enabled-m-org',
    );
    expect(toggle).toHaveAttribute('role', 'switch');
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(toggle.getAttribute('aria-label')).toMatch(/Disk usage/);
  });

  it('shows the Recommended strip for an undeployed built-in from the actual library response', async () => {
    fetchMock.mockImplementation(async (input: string) =>
      isList(input)
        ? json({ data: [{ ...rows[1], builtinKey: 'shipped-key', attachmentCount: 0 }] })
        : json({ data: [] }),
    );
    render(<MonitorsListPage />);
    expect(await screen.findByTestId('library-recommended')).toBeInTheDocument();
  });

  it.each([
    ['a search', '#q=disk', true],
    ['a filter that cannot be read', '#filters=garbage', true],
    ['a search that finds it', '#q=offline', false],
  ])('the Recommended strip stays under %s and says what is hidden', async (_name, hash, hidden) => {
    window.location.hash = hash;
    fetchMock.mockImplementation(async (input: string) =>
      json({ data: isList(input) ? [rows[0], { ...rows[1], builtinKey: 'shipped-key', attachmentCount: 0 }] : [] }));
    render(<MonitorsListPage />);
    expect(await screen.findByTestId('library-recommended')).toBeInTheDocument();
    if (hidden) expect(screen.getByTestId('recommended-hidden')).toHaveTextContent('Attaches 1 monitor');
    else expect(screen.queryByTestId('recommended-hidden')).toBeNull();
  });

  it('hides the Recommended strip when every built-in is deployed or no row is a built-in', async () => {
    render(<MonitorsListPage />);
    expect((await screen.findAllByText('Disk usage')).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('library-recommended')).toBeNull();
  });

  const tick = async (...ids: string[]) => {
    await screen.findByTestId(`monitors-list-table-row-${ids[0]}`);
    for (const id of ids) fireEvent.click(screen.getByTestId(`monitors-list-table-select-${id}`));
  };
  const bulkBody = () => {
    const call = fetchMock.mock.calls.find(([url]) => url === '/monitor-definitions/bulk');
    return call ? JSON.parse(String(call[1]?.body)) : undefined;
  };
  const answerBulk = (result: Record<string, unknown>) =>
    fetchMock.mockImplementation(async (input: string) => {
      if (input === '/monitor-definitions/bulk') {
        return json({ batchId: 'b', total: 2, succeeded: 2, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {}, results: [], ...result });
      }
      return isList(input) ? json({ data: rows }) : json({ data: [] });
    });

  it('draws the monitors on the shared list from one read, sorted in the browser', async () => {
    render(<MonitorsListPage />);
    await screen.findByTestId('monitors-list-table-row-m-org');
    expect(screen.getByTestId('monitors-list-table')).toBeInTheDocument();
    const order = () =>
      screen.getAllByTestId(/^monitors-list-table-row-/).map((r) => r.getAttribute('data-testid'));
    expect(order()).toEqual(['monitors-list-table-row-m-org', 'monitors-list-table-row-m-partner']);
    const header = screen.getByTestId('monitors-list-table-sort-severity');
    const sortButton = header.querySelector('button') ?? header;
    fireEvent.click(sortButton); // ascending: high before critical
    fireEvent.click(sortButton);
    expect(order()).toEqual(['monitors-list-table-row-m-partner', 'monitors-list-table-row-m-org']);
    expect(fetchMock.mock.calls.filter(([url]) => isList(url))).toHaveLength(1);
  });

  it.each([['enable'], ['disable']])('bulk %s posts the ticked ids once and refetches', async (action) => {
    answerBulk({});
    render(<MonitorsListPage />);
    await tick('m-org', 'm-partner');
    fireEvent.click(screen.getByTestId(`monitors-list-bulk-action-${action}`));
    if (action === 'disable') fireEvent.click(await screen.findByTestId('monitors-list-disable-confirm'));
    await waitFor(() => expect(bulkBody()).toEqual({ action, ids: ['m-org', 'm-partner'] }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.filter(([url]) => isList(url))).toHaveLength(2),
    );
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: action === 'enable' ? '2 enabled' : '2 disabled' });
  });

  it('bulk Delete confirms as destructive before it writes, and names each skip', async () => {
    answerBulk({
      succeeded: 0, skipped: 2, skippedReasons: { OWNERSHIP_FORBIDDEN: 1, MONITOR_HAS_DEPENDENTS: 1 },
      results: [
        { id: 'm-org', outcome: 'skipped', code: 'MONITOR_HAS_DEPENDENTS' },
        { id: 'm-partner', outcome: 'skipped', code: 'OWNERSHIP_FORBIDDEN' },
      ],
    });
    render(<MonitorsListPage />);
    await tick('m-org', 'm-partner');
    fireEvent.click(screen.getByTestId('monitors-list-bulk-action-delete'));
    expect(await screen.findByTestId('monitors-list-delete-confirm')).toHaveClass('bg-destructive');
    expect(screen.getByText(/Delete 2 monitors\?/)).toBeInTheDocument();
    expect(bulkBody()).toBeUndefined();
    fireEvent.click(screen.getByTestId('monitors-list-delete-confirm'));
    await waitFor(() => expect(bulkBody()).toEqual({ action: 'delete', ids: ['m-org', 'm-partner'] }));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'warning',
          message: '0 of 2 deleted',
          detail: expect.stringMatching(/not allowed.*\(Offline device\).*still in use \(Disk usage\)/i),
        }),
      ),
    );
  });

  it('names a skip the route reports as failed validation', async () => {
    answerBulk({ succeeded: 1, skipped: 1, skippedReasons: { VALIDATION_FAILED: 1 } });
    render(<MonitorsListPage />);
    await tick('m-org', 'm-partner');
    fireEvent.click(screen.getByTestId('monitors-list-bulk-action-enable'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.stringMatching(/no longer valid/) })),
    );
  });

  it('bulk Disable asks, naming how many are attached, and a failed request reports an error without refetching', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input === '/monitor-definitions/bulk') return json({ error: 'denied' }, false, 403);
      return isList(input) ? json({ data: rows }) : json({ data: [] });
    });
    render(<MonitorsListPage />);
    await tick('m-org', 'm-partner');
    fireEvent.click(screen.getByTestId('monitors-list-bulk-action-disable'));
    expect(await screen.findByTestId('monitors-list-disable-dialog')).toHaveTextContent(
      'Disable 2 monitors?A disabled monitor raises no alerts until it is enabled again. 1 of them is attached to configuration policies',
    );
    expect(fetchMock.mock.calls.some(([url]) => url === '/monitor-definitions/bulk')).toBe(false);
    fireEvent.click(screen.getByTestId('monitors-list-disable-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.queryByTestId('monitors-list-delete-confirm')).toBeNull();
    expect(fetchMock.mock.calls.filter(([url]) => isList(url))).toHaveLength(1);
  });

  describe('after an attach, until the list was read again', () => {
    const fresh = { ...rows[0]!, id: 'm-new', name: 'New disk', attachmentCount: 0 };
    let answer: (r: Response) => void;
    const attach = async () => {
      let reads = 0;
      fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
        if (init?.method) return json({ data: {} });
        if (input.startsWith('/configuration-policies')) return json({ data: [{ id: 'cp1', name: 'Site policy', orgId: 'org-1' }] });
        if (!isList(input)) return json({ data: [] });
        reads += 1;
        return reads === 1 ? json({ data: [fresh, rows[1]] }) : new Promise<Response>((resolve) => { answer = resolve; });
      });
      render(<MonitorsListPage />);
      const row = await screen.findByTestId('monitors-list-table-row-m-new');
      fireEvent.click(within(row).getByTestId('monitors-list-menu-m-new'));
      fireEvent.click(await screen.findByRole('menuitem', { name: /Attach to configuration policy/ }));
      await screen.findByRole('option', { name: /Site policy/ });
      fireEvent.change(screen.getByTestId('deploy-monitor-existing-select'), { target: { value: 'cp1' } });
      fireEvent.click(screen.getByTestId('deploy-monitor-submit'));
      await waitFor(() => expect(reads).toBe(2));
    };
    const press = (id: string) => fireEvent.click(within(screen.getByTestId(`monitors-list-table-row-${id}`)).getByTestId(`monitors-list-enabled-${id}`));
    const writes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH');
    const unknown = 'It could not be checked how many configuration policies it is attached to';

    it('the switch of that monitor asks, without a number', async () => {
      await attach();
      press('m-new');
      expect(await screen.findByTestId('monitors-list-disable-dialog')).toHaveTextContent(unknown);
      expect(writes()).toEqual([]);
    });

    it('names the number once the list has answered', async () => {
      await attach();
      await act(async () => answer(json({ data: [{ ...fresh, attachmentCount: 1 }] })));
      press('m-new');
      expect(await screen.findByTestId('monitors-list-disable-dialog')).toHaveTextContent('It is attached to 1 configuration policy');
    });

    it('another monitor without a policy is still switched off at once', async () => {
      await attach();
      press('m-partner');
      await waitFor(() => expect(writes()).toHaveLength(1));
      expect(screen.queryByTestId('monitors-list-disable-dialog')).toBeNull();
    });
  });

  it('offers no selection and no delete to a viewer without alerts:write', async () => {
    auth.permissions = [{ resource: 'alerts', action: 'read' }];
    render(<MonitorsListPage />);
    await screen.findByTestId('monitors-list-table-row-m-org');
    expect(screen.queryByTestId('monitors-list-table-select-m-org')).toBeNull();
    expect(screen.queryByTestId('monitors-list-menu-m-org')).toBeNull();
  });

  it('the Delete question says that a monitor is attached to policies', async () => {
    render(<MonitorsListPage />);
    await tick('m-org');
    fireEvent.click(screen.getByTestId('monitors-list-bulk-action-delete'));
    expect(await screen.findByTestId('monitors-list-delete-dialog')).toHaveTextContent(/attached to 2 configuration policies: its alerts stop/);
  });

  it('asks for the monitors of the organization at the top, again on a change, and drops a tick that left the list', async () => {
    const other = { ...rows[0]!, id: 'm-other', name: 'Other org', orgId: 'org-2' };
    fetchMock.mockImplementation(async (input: string) => {
      if (input === '/monitor-definitions?orgId=org-1') return json({ data: rows });
      if (input === '/monitor-definitions?orgId=org-2') return json({ data: [other, rows[1]] });
      return json({ data: [] });
    });
    const view = render(<MonitorsListPage />);
    await tick('m-org');
    expect(screen.getByTestId('monitors-list-bulk-action-delete')).toBeInTheDocument();
    org.currentOrgId = 'org-2';
    view.rerender(<MonitorsListPage />);
    expect(screen.queryByTestId('monitors-list-table-row-m-org')).toBeNull();
    await screen.findByTestId('monitors-list-table-row-m-other');
    expect(screen.queryByTestId('monitors-list-table-row-m-org')).toBeNull();
    await waitFor(() => expect(screen.queryByTestId('monitors-list-bulk-action-delete')).toBeNull());
  });

  it('a late answer for the organization chosen before does not replace the list', async () => {
    let answerFirst = (_: Response) => {};
    fetchMock.mockImplementation(async (input: string) => {
      if (input === '/monitor-definitions?orgId=org-1') return new Promise<Response>((resolve) => { answerFirst = resolve; });
      if (input === '/monitor-definitions?orgId=org-2') return json({ data: [rows[1]] });
      return json({ data: [] });
    });
    const view = render(<MonitorsListPage />);
    org.currentOrgId = 'org-2';
    view.rerender(<MonitorsListPage />);
    await screen.findByTestId('monitors-list-table-row-m-partner');
    await act(async () => { answerFirst(json({ data: rows })); });
    expect(screen.queryByTestId('monitors-list-table-row-m-org')).toBeNull();
  });

  it('with all organizations chosen, asks for all and names the owner', async () => {
    org.currentOrgId = null;
    render(<MonitorsListPage />);
    const row = await screen.findByTestId('monitors-list-table-row-m-org');
    expect(fetchMock.mock.calls.some(([url]) => url === '/monitor-definitions')).toBe(true);
    expect(within(row).getByText('Northwind')).toBeInTheDocument();
  });

  it('a viewer gets no New monitor, no Attach strip and a switch that cannot be used', async () => {
    auth.permissions = [{ resource: 'alerts', action: 'read' }];
    fetchMock.mockImplementation(async (input: string) =>
      json({ data: isList(input) ? [rows[0], { ...rows[1]!, builtinKey: 'offline' }] : [] }));
    render(<MonitorsListPage />);
    const row = within(await screen.findByTestId('monitors-list-table-row-m-org'));
    expect(screen.queryByTestId('monitors-list-new')).toBeNull();
    expect(screen.queryByTestId('library-recommended')).toBeNull();
    expect(row.getByTestId('monitors-list-enabled-m-org')).toBeDisabled();
    expect(row.getByTestId('monitors-list-enabled-m-org')).toHaveAttribute('title', expect.stringMatching(/permission/));
  });

  describe('who sees the recommended monitors', () => {
    const recommend = () => fetchMock.mockImplementation(async (input: string) =>
      json({ data: isList(input) ? [rows[0], { ...rows[1]!, builtinKey: 'offline', attachmentCount: 0 }] : [] }));

    it('nobody without devices:write', async () => {
      auth.permissions = [{ resource: 'alerts', action: 'write' }];
      recommend();
      render(<MonitorsListPage />);
      await screen.findByTestId('monitors-list-table-row-m-org');
      expect(screen.getByTestId('monitors-list-new')).toBeInTheDocument();
      expect(screen.queryByTestId('library-recommended')).toBeNull();
    });

    it('a person with devices:write, who can press Attach when the monitors may be changed too', async () => {
      auth.permissions = [{ resource: 'devices', action: 'write' }];
      recommend();
      const { unmount } = render(<MonitorsListPage />);
      expect(await screen.findByTestId('recommended-open')).toBeDisabled();
      expect(screen.getByTestId('recommended-read-only')).toHaveTextContent('You do not have permission to change monitors.');
      unmount();
      auth.permissions = EDITOR;
      render(<MonitorsListPage />);
      expect(await screen.findByTestId('recommended-open')).toBeEnabled();
      expect(screen.queryByTestId('recommended-read-only')).toBeNull();
    });
  });

  it('closes the dialog of the recommended monitors when another organization is chosen', async () => {
    fetchMock.mockImplementation(async (input: string) => json({ data: isList(input) ? [{ ...rows[1]!, builtinKey: 'offline', attachmentCount: 0 }] : [] }));
    const view = render(<MonitorsListPage />);
    fireEvent.click(await screen.findByTestId('recommended-open'));
    expect(screen.getByTestId('deploy-monitor-dialog')).toBeInTheDocument();
    org.currentOrgId = 'org-2';
    view.rerender(<MonitorsListPage />);
    await waitFor(() => expect(screen.queryByTestId('deploy-monitor-dialog')).toBeNull());
  });

  it('without partner-wide access only the switch of a monitor for all organizations is locked', async () => {
    auth.canManagePartnerWide = false;
    render(<MonitorsListPage />);
    await screen.findByTestId('monitors-list-table-row-m-org');
    const table = within(screen.getByTestId('monitors-list-table'));
    expect(table.getByTestId('monitors-list-enabled-m-org')).toBeEnabled();
    expect(table.getByTestId('monitors-list-enabled-m-partner')).toBeDisabled();
  });

  it('does not recommend anything when the library read fails', async () => {
    fetchMock.mockResolvedValue(json({ error: 'boom' }, false, 500));
    render(<MonitorsListPage />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(await screen.findByTestId('monitors-list-state-error')).toBeInTheDocument();
    expect(screen.queryByTestId('library-recommended')).toBeNull();
  });
});

vi.mock('./conversion/ConversionPendingBanner', () => ({
  default: (p: { onReview: () => void; onConverted?: () => void; revision?: number }) => <>
    <button data-testid="banner" onClick={p.onReview} />
    <button data-testid="banner-convert-everything" onClick={() => p.onConverted?.()} />
    <span data-testid="banner-revision">{p.revision}</span>
  </>,
}));
vi.mock('./conversion/PendingPoliciesList', () => ({
  default: (p: { revision?: number }) => <div data-testid="pending-policies">{p.revision}</div>,
}));
vi.mock('./LegacyRulesTable', () => ({
  default: (p: { onConverted?: () => void }) => <button data-testid="legacy-rules-table" onClick={() => p.onConverted?.()} />,
}));
const ORGS = [{ id: 'org-1', name: 'Northwind' }, { id: 'org-2', name: 'Contoso' }];
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (sel: (s: { currentOrgId: string | null; organizations: typeof ORGS; organizationsLoaded: boolean; organizationsFailure: null }) => unknown) =>
    sel({ currentOrgId: org.currentOrgId, organizations: ORGS, organizationsLoaded: true, organizationsFailure: null }),
}));

describe('MonitorsListPage — Needs-conversion view (W05c2)', () => {
  beforeEach(() => { window.location.hash = ''; auth.permissions = EDITOR; org.currentOrgId = 'org-1'; fetchMock.mockResolvedValue(json({ data: rows })); });
  it('shows the monitors table by default and the pending banner above it', async () => {
    render(<MonitorsListPage />);
    expect(await screen.findByTestId('monitors-list-page')).toBeInTheDocument();
    expect(screen.getByTestId('banner')).toBeInTheDocument();
    expect(screen.queryByTestId('pending-policies')).toBeNull();
  });
  it('#needs-conversion swaps the table for the pending policies and the legacy rules', async () => {
    window.location.hash = '#needs-conversion';
    render(<MonitorsListPage />);
    expect(await screen.findByTestId('pending-policies')).toBeInTheDocument();
    expect(screen.getByTestId('legacy-rules-table')).toBeInTheDocument();
    expect(screen.queryByTestId('monitors-list-enabled-m-org')).toBeNull();
  });
  it('the banner Review action and the view toggle both write the hash', async () => {
    render(<MonitorsListPage />);
    fireEvent.click(await screen.findByTestId('banner'));
    // The list's own keys stay beside the view (#14893).
    expect(window.location.hash).toBe('#needs-conversion&size=50');
    fireEvent.click(screen.getByTestId('monitors-list-view-all'));
    expect(window.location.hash).toBe('#size=50');
  });
  it('keeps the Needs-conversion view when the hash also carries list state', async () => {
    window.location.hash = '#needs-conversion&size=50';
    render(<MonitorsListPage />);
    expect(await screen.findByTestId('pending-policies')).toBeInTheDocument();
    expect(screen.queryByTestId('monitors-list-table')).toBeNull();
  });
  it('labels the legacy rules table with a heading', async () => {
    window.location.hash = '#needs-conversion';
    render(<MonitorsListPage />);
    await screen.findByTestId('legacy-rules-table');
    expect(screen.getByRole('heading', { name: 'Legacy alert rules' })).toBeInTheDocument();
  });
  // D3: Convert everything (banner) or Undo (ledger) must not leave the
  // Policies-with-legacy-rules list or the banner's own counts stale.
  it('bumps a shared revision so the pending list and banner refetch after Convert everything', async () => {
    window.location.hash = '#needs-conversion';
    render(<MonitorsListPage />);
    await screen.findByTestId('pending-policies');
    const before = Number(screen.getByTestId('pending-policies').textContent);
    expect(screen.getByTestId('banner-revision').textContent).toBe(String(before));
    fireEvent.click(screen.getByTestId('banner-convert-everything'));
    await waitFor(() => expect(screen.getByTestId('pending-policies').textContent).toBe(String(before + 1)));
    expect(screen.getByTestId('banner-revision').textContent).toBe(String(before + 1));
  });
  it('bumps the shared revision so the pending list and banner refetch after a legacy-rule conversion', async () => {
    window.location.hash = '#needs-conversion';
    render(<MonitorsListPage />);
    await screen.findByTestId('pending-policies');
    const before = Number(screen.getByTestId('pending-policies').textContent);
    fireEvent.click(screen.getByTestId('legacy-rules-table'));
    await waitFor(() => expect(screen.getByTestId('pending-policies').textContent).toBe(String(before + 1)));
    expect(screen.getByTestId('banner-revision').textContent).toBe(String(before + 1));
  });
});
