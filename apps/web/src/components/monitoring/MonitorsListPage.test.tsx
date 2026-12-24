import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MonitorsListPage from './MonitorsListPage';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';

const auth = vi.hoisted(() => ({
  permissions: [{ resource: 'alerts', action: 'write' }] as Array<{ resource: string; action: string }>,
}));
vi.mock('../../stores/auth', () => {
  const state = () => ({ user: { permissions: auth.permissions } });
  const useAuthStore = Object.assign((sel: (s: ReturnType<typeof state>) => unknown) => sel(state()), { getState: state });
  return { fetchWithAuth: vi.fn(), useAuthStore };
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
    auth.permissions = [{ resource: 'alerts', action: 'write' }];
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

  it('navigates to the new-monitor page', async () => {
    render(<MonitorsListPage />);
    await waitFor(() => expect(screen.getByTestId('monitors-list-page')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('monitors-list-new'));
    expect(navMock).toHaveBeenCalledWith('/alerts/monitors/new');
  });

  it('an empty list says what a monitor is for and offers to create one', async () => {
    fetchMock.mockImplementation(async () => json({ data: [] }));
    render(<MonitorsListPage />);
    const empty = await screen.findByTestId('monitors-list-empty');
    expect(empty).toHaveTextContent('Create a monitor to watch a condition');
    fireEvent.click(within(empty).getByRole('button', { name: 'New monitor' }));
    expect(navMock).toHaveBeenCalledWith('/alerts/monitors/new');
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
  });

  it('toggles a monitor enabled/disabled via PATCH', async () => {
    render(<MonitorsListPage />);
    // Wait for a fetched row, not the page shell: rows render after the async fetch resolves.
    await screen.findByTestId('monitors-list-table-row-m-org');

    fireEvent.click(within(screen.getByTestId('monitors-list-table-row-m-org')).getByTestId('monitors-list-enabled-m-org'));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/monitor-definitions/m-org',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ enabled: false }) }),
      ),
    );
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
      input === '/monitor-definitions'
        ? json({ data: [{ ...rows[1], builtinKey: 'shipped-key', attachmentCount: 0 }] })
        : json({ data: [] }),
    );
    render(<MonitorsListPage />);
    expect(await screen.findByTestId('library-recommended')).toBeInTheDocument();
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
      return input === '/monitor-definitions' ? json({ data: rows }) : json({ data: [] });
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
    expect(fetchMock.mock.calls.filter(([url]) => url === '/monitor-definitions')).toHaveLength(1);
  });

  it.each([['enable'], ['disable']])('bulk %s posts the ticked ids once and refetches', async (action) => {
    answerBulk({});
    render(<MonitorsListPage />);
    await tick('m-org', 'm-partner');
    fireEvent.click(screen.getByTestId(`monitors-list-bulk-action-${action}`));
    await waitFor(() => expect(bulkBody()).toEqual({ action, ids: ['m-org', 'm-partner'] }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.filter(([url]) => url === '/monitor-definitions')).toHaveLength(2),
    );
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('bulk Delete confirms as destructive before it writes, and names each skip', async () => {
    answerBulk({ succeeded: 0, skipped: 2, skippedReasons: { OWNERSHIP_FORBIDDEN: 1, MONITOR_HAS_DEPENDENTS: 1 } });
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
        expect.objectContaining({ type: 'warning', detail: expect.stringMatching(/not allowed.*still in use/i) }),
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

  it('bulk Disable does not confirm, and a failed request reports an error without refetching', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input === '/monitor-definitions/bulk') return json({ error: 'denied' }, false, 403);
      return input === '/monitor-definitions' ? json({ data: rows }) : json({ data: [] });
    });
    render(<MonitorsListPage />);
    await tick('m-org', 'm-partner');
    fireEvent.click(screen.getByTestId('monitors-list-bulk-action-disable'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.queryByTestId('monitors-list-delete-confirm')).toBeNull();
    expect(fetchMock.mock.calls.filter(([url]) => url === '/monitor-definitions')).toHaveLength(1);
  });

  it('offers no selection and no delete to a viewer without alerts:write', async () => {
    auth.permissions = [{ resource: 'alerts', action: 'read' }];
    render(<MonitorsListPage />);
    await screen.findByTestId('monitors-list-table-row-m-org');
    expect(screen.queryByTestId('monitors-list-table-select-m-org')).toBeNull();
    expect(screen.queryByTestId('monitors-list-menu-m-org')).toBeNull();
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
vi.mock('../../stores/orgStore', () => ({ useOrgStore: (sel: (s: { currentOrgId: string | null }) => unknown) => sel({ currentOrgId: 'org-1' }) }));

describe('MonitorsListPage — Needs-conversion view (W05c2)', () => {
  beforeEach(() => { window.location.hash = ''; fetchMock.mockResolvedValue(json({ data: rows })); });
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
    expect(window.location.hash).toBe('#needs-conversion');
    fireEvent.click(screen.getByTestId('monitors-list-view-all'));
    expect(window.location.hash).toBe('');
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
