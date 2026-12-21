import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { listFindingsMock, getFindingMock, patchFindingMock } = vi.hoisted(() => ({
  listFindingsMock: vi.fn(),
  getFindingMock: vi.fn(),
  patchFindingMock: vi.fn(),
}));

vi.mock('@/services/fleetFindings', () => ({
  listFindings: listFindingsMock,
  getFinding: getFindingMock,
  patchFinding: patchFindingMock,
}));

// The drawer's members list is the shared device list, tested with the drawer
// (FindingDrawer.members.test.tsx); here it is a marker of the finding it lists.
vi.mock('./FindingMembersList', () => ({
  FindingMembersList: ({ findingId }: { findingId: string }) => (
    <div data-testid="finding-members-stub" data-finding={findingId} />
  ),
}));

import FindingsFeed from './FindingsFeed';
import { useOrgStore } from '@/stores/orgStore';
import type { FleetFinding, FleetFindingDetail } from '@/services/fleetFindings';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const FINDING_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FINDING_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function finding(overrides: Partial<FleetFinding> = {}): FleetFinding {
  return {
    id: FINDING_A,
    orgId: ORG_A,
    orgName: 'Acme Corp',
    kind: 'metric_anomaly_pattern',
    semanticKey: 'cpu_saturation',
    status: 'open',
    severity: 'critical',
    title: 'Sustained CPU saturation across 6 devices',
    summary: 'Six devices held >95% CPU for over an hour.',
    evidence: { metric: 'cpu', threshold: 95 },
    deviceCount: 6,
    revision: 1,
    firstSeenAt: '2026-08-06T10:00:00.000Z',
    lastSeenAt: '2026-08-07T10:00:00.000Z',
    acknowledgedAt: null,
    acknowledgedBy: null,
    dismissedAt: null,
    dismissedBy: null,
    dismissNotes: null,
    resolvedAt: null,
    resolutionReason: null,
    ...overrides,
  };
}

function detail(overrides: Partial<FleetFindingDetail> = {}): FleetFindingDetail {
  return {
    ...finding(),
    members: [],
    runs: [],
    ...overrides,
  };
}

/** Puts the header's organization switcher on one org, or on All organizations. */
function setSwitcher(orgId: string | null) {
  act(() => {
    useOrgStore.setState(
      (orgId ? { currentOrgId: orgId, allOrgs: false } : { currentOrgId: null, allOrgs: true }) as never
    );
  });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

beforeEach(() => {
  window.location.hash = '';
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null } as never);
  listFindingsMock.mockReset();
  getFindingMock.mockReset();
  listFindingsMock.mockResolvedValue({ findings: [finding()], total: 1 });
  getFindingMock.mockResolvedValue(detail());
  patchFindingMock.mockImplementation(async (id: string) => finding({ id, status: 'acknowledged' }));
});

describe('FindingsFeed rendering', () => {
  it('renders a finding row with title, org, device count, kind and status', async () => {
    render(<FindingsFeed />);

    await waitFor(() => expect(screen.getByTestId(`finding-row-${FINDING_A}`)).toBeTruthy());
    const row = screen.getByTestId(`finding-row-${FINDING_A}`);
    expect(row.textContent).toContain('Sustained CPU saturation across 6 devices');
    expect(row.textContent).toContain('Acme Corp');
    expect(row.textContent).toContain('6');
    expect(row.textContent?.toLowerCase()).toContain('metric');
    expect(row.textContent?.toLowerCase()).toContain('open');
  });

  it('defaults to the open + acknowledged status filter', async () => {
    render(<FindingsFeed />);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalled());
    expect(listFindingsMock.mock.calls[0][0]).toMatchObject({
      statuses: ['open', 'acknowledged'],
    });
  });

  it('shows the "fleet is clean" empty state when there are no findings and no filters are applied', async () => {
    listFindingsMock.mockResolvedValue({ findings: [], total: 0 });
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId('findings-empty')).toBeTruthy());
    expect(screen.getByTestId('findings-empty').textContent).toMatch(/clean/i);
  });

  it('says this organization has no findings (not "fleet is clean") when one organization is picked and no filter is set', async () => {
    listFindingsMock.mockResolvedValue({ findings: [], total: 0 });
    useOrgStore.setState({
      organizations: [{ id: ORG_A, name: 'Acme Corp' }],
      organizationsLoaded: true,
    } as never);
    setSwitcher(ORG_A);
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId('findings-empty')).toBeTruthy());
    const text = screen.getByTestId('findings-empty').textContent ?? '';
    expect(text).toContain('Acme Corp has no findings');
    expect(text).not.toMatch(/clean/i);
    expect(text).not.toMatch(/these filters/i);
  });

  it('uses a nameless sentence when the picked organization is not in the store', async () => {
    listFindingsMock.mockResolvedValue({ findings: [], total: 0 });
    useOrgStore.setState({ organizations: [], organizationsLoaded: true } as never);
    setSwitcher(ORG_A);
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId('findings-empty')).toBeTruthy());
    expect(screen.getByTestId('findings-empty').textContent).toContain('This organization has no findings');
  });

  it('does not tell the user to look at filters when none is set (all organizations)', async () => {
    listFindingsMock.mockResolvedValue({ findings: [], total: 0 });
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId('findings-empty')).toBeTruthy());
    expect(screen.getByTestId('findings-empty').textContent).not.toMatch(/these filters/i);
  });

  it('shows a neutral "no matches" empty state (not "fleet is clean") when a filter excludes everything', async () => {
    listFindingsMock.mockResolvedValue({ findings: [], total: 0 });
    render(<FindingsFeed />);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByTestId('findings-filter-kind'), {
      target: { value: 'log_correlation' },
    });

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('findings-empty')).toBeTruthy());
    expect(screen.getByTestId('findings-empty').textContent).not.toMatch(/clean/i);
    expect(screen.getByTestId('findings-empty').textContent).toMatch(/these filters/i);
  });

  it('shows an error banner with friendly copy (not the raw error) when the fetch fails, and keeps the filter bar usable', async () => {
    listFindingsMock.mockRejectedValue(new Error('Failed to fetch'));
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId('findings-error')).toBeTruthy());
    expect(screen.getByTestId('findings-filter-kind')).toBeTruthy();
    expect(screen.getByTestId('findings-retry')).toBeTruthy();
    // The raw browser error must not be surfaced as the headline message.
    const banner = screen.getByTestId('findings-error');
    expect(banner.textContent).not.toBe('Failed to fetch');
  });

  it('retries the load when the retry button is clicked after a failure', async () => {
    listFindingsMock.mockRejectedValueOnce(new Error('Failed to fetch'));
    listFindingsMock.mockResolvedValueOnce({ findings: [finding()], total: 1 });
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId('findings-retry')).toBeTruthy());

    fireEvent.click(screen.getByTestId('findings-retry'));

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId(`finding-row-${FINDING_A}`)).toBeTruthy());
    expect(screen.queryByTestId('findings-error')).toBeNull();
  });
});

describe('FindingsFeed pagination', () => {
  function pageOfFindings(count: number, prefix: string): FleetFinding[] {
    return Array.from({ length: count }, (_, i) =>
      finding({ id: `${prefix}-${i}`, title: `Finding ${prefix}-${i}` })
    );
  }

  it('shows a load-more control when more findings exist than the current page, and appends the next page', async () => {
    const page1 = pageOfFindings(50, 'p1');
    const page2 = pageOfFindings(17, 'p2');
    listFindingsMock.mockResolvedValueOnce({ findings: page1, total: 67 });
    listFindingsMock.mockResolvedValueOnce({ findings: page2, total: 67 });

    render(<FindingsFeed />);

    await waitFor(() => expect(screen.getByTestId('findings-load-more')).toBeTruthy());
    expect(screen.getByText('Showing 50 of 67')).toBeTruthy();

    fireEvent.click(screen.getByTestId('findings-load-more'));

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    expect(listFindingsMock.mock.calls[1][0]).toMatchObject({ offset: 50, limit: 50 });

    await waitFor(() => expect(screen.getByText('Showing 67 of 67')).toBeTruthy());
    expect(screen.queryByTestId('findings-load-more')).toBeNull();
    expect(screen.getByTestId(`finding-row-${page2[16].id}`)).toBeTruthy();
  });

  it('does not show a load-more control when every finding is already loaded', async () => {
    listFindingsMock.mockResolvedValue({ findings: [finding()], total: 1 });
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId(`finding-row-${FINDING_A}`)).toBeTruthy());
    expect(screen.queryByTestId('findings-load-more')).toBeNull();
  });

  it('resets accumulated pages when a filter changes', async () => {
    const page1 = pageOfFindings(50, 'p1');
    listFindingsMock.mockResolvedValueOnce({ findings: page1, total: 67 });
    listFindingsMock.mockResolvedValueOnce({ findings: pageOfFindings(17, 'p2'), total: 67 });

    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId('findings-load-more')).toBeTruthy());
    fireEvent.click(screen.getByTestId('findings-load-more'));
    await waitFor(() => expect(screen.getByText('Showing 67 of 67')).toBeTruthy());

    // A filter change fetches from the top again — the accumulated 67 rows
    // must not survive into the new (unrelated) result set.
    listFindingsMock.mockResolvedValueOnce({ findings: [finding()], total: 1 });
    fireEvent.change(screen.getByTestId('findings-filter-severity'), {
      target: { value: 'warning' },
    });

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(3));
    expect(listFindingsMock.mock.calls[2][0]).toMatchObject({ severity: 'warning', offset: 0 });
    await waitFor(() => expect(screen.getByText('Showing 1 of 1')).toBeTruthy());
  });
});

describe('FindingsFeed filtering', () => {
  it('refetches with the selected kind', async () => {
    render(<FindingsFeed />);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByTestId('findings-filter-kind'), {
      target: { value: 'log_correlation' },
    });

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    expect(listFindingsMock.mock.calls[1][0]).toMatchObject({ kind: 'log_correlation' });
  });

  it('refetches with the selected severity', async () => {
    render(<FindingsFeed />);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByTestId('findings-filter-severity'), {
      target: { value: 'warning' },
    });

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    expect(listFindingsMock.mock.calls[1][0]).toMatchObject({ severity: 'warning' });
  });

  it('switches the status group to dismissed', async () => {
    render(<FindingsFeed />);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId('findings-status-dismissed'));

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    expect(listFindingsMock.mock.calls[1][0]).toMatchObject({ statuses: ['dismissed'] });
  });

  it('offers org options derived from the loaded findings and filters by org', async () => {
    listFindingsMock.mockResolvedValue({
      findings: [finding(), finding({ id: FINDING_B, orgId: ORG_B, orgName: 'Globex' })],
      total: 2,
    });
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId(`finding-row-${FINDING_B}`)).toBeTruthy());

    fireEvent.change(screen.getByTestId('findings-filter-org'), { target: { value: ORG_B } });

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    expect(listFindingsMock.mock.calls[1][0]).toMatchObject({ orgId: ORG_B });
  });
});

describe('FindingsFeed drawer wiring', () => {
  it('opens the drawer for the finding named in the hash', async () => {
    window.location.hash = `#${FINDING_A}`;
    render(<FindingsFeed />);

    await waitFor(() => expect(screen.getByTestId('finding-drawer')).toBeTruthy());
    expect(getFindingMock).toHaveBeenCalledWith(FINDING_A);
  });

  it("opens the finding named first in a hash that also carries its members list's keys", async () => {
    window.location.hash = `#${FINDING_A}&members.sort=fleetFinding.sourceKind.asc&members.page=2`;
    render(<FindingsFeed />);

    await waitFor(() => expect(screen.getByTestId('finding-members-stub').getAttribute('data-finding')).toBe(FINDING_A));
    expect(getFindingMock).toHaveBeenCalledWith(FINDING_A);
    expect(getFindingMock).not.toHaveBeenCalledWith(expect.stringContaining('&'));
  });

  it('writes the finding id into the hash when a row is clicked', async () => {
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId(`finding-row-${FINDING_A}`)).toBeTruthy());

    fireEvent.click(screen.getByTestId(`finding-row-${FINDING_A}`));

    await waitFor(() => expect(window.location.hash).toBe(`#${FINDING_A}`));
    await waitFor(() => expect(screen.getByTestId('finding-drawer')).toBeTruthy());
  });

  it('clears the hash and closes the drawer on close', async () => {
    window.location.hash = `#${FINDING_A}`;
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId('finding-drawer')).toBeTruthy());

    fireEvent.click(screen.getByTestId('finding-drawer-close'));

    await waitFor(() => expect(screen.queryByTestId('finding-drawer')).toBeNull());
    expect(window.location.hash).toBe('');
  });

  it('reflects a lifecycle change from the drawer back into the row when the new status still matches the active filter', async () => {
    window.location.hash = `#${FINDING_A}`;
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId('finding-ack')).toBeTruthy());

    fireEvent.click(screen.getByTestId('finding-ack'));

    await waitFor(() =>
      expect(screen.getByTestId(`finding-row-${FINDING_A}`).textContent?.toLowerCase()).toContain(
        'acknowledged'
      )
    );
    // Acknowledging stays within the "active" (open+acknowledged) filter, so
    // this is an in-place patch, not a refetch.
    expect(listFindingsMock).toHaveBeenCalledTimes(1);
  });

  it('drops a row from the list (via refetch) once a lifecycle change moves it outside the active filter, without breaking the still-open drawer', async () => {
    window.location.hash = `#${FINDING_A}`;
    patchFindingMock.mockImplementation(async (id: string) =>
      finding({ id, status: 'dismissed', dismissedAt: '2026-08-08T00:00:00.000Z' })
    );
    // Initial load, then the refetch triggered by the dismiss no longer
    // matching the "active" status group.
    listFindingsMock
      .mockResolvedValueOnce({ findings: [finding()], total: 1 })
      .mockResolvedValueOnce({ findings: [], total: 0 });

    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId('finding-dismiss')).toBeTruthy());

    fireEvent.click(screen.getByTestId('finding-dismiss'));
    fireEvent.change(screen.getByTestId('finding-dismiss-notes'), {
      target: { value: 'No longer relevant' },
    });
    fireEvent.click(screen.getByTestId('finding-dismiss-confirm'));

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId(`finding-row-${FINDING_A}`)).toBeNull());
    // The drawer keeps rendering (and reflecting the new status) throughout.
    expect(screen.getByTestId('finding-drawer')).toBeTruthy();
    expect(screen.getByTestId('finding-drawer').textContent?.toLowerCase()).toContain('dismissed');
  });
});

describe('FindingsFeed follows the organization switcher (#13852)', () => {
  it("requests the switcher's organization and hides the page's own organization dropdown", async () => {
    setSwitcher(ORG_A);
    render(<FindingsFeed />);

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(1));
    expect(listFindingsMock.mock.calls[0][0]).toMatchObject({ orgId: ORG_A, statuses: ['open', 'acknowledged'] });
    expect(screen.queryByTestId('findings-filter-org')).toBeNull();
    // The other filters stay.
    expect(screen.getByTestId('findings-filter-kind')).toBeTruthy();
  });

  it('keeps the organization on every later request (filters and load more)', async () => {
    setSwitcher(ORG_A);
    listFindingsMock.mockResolvedValue({ findings: [finding()], total: 2 });
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId('findings-load-more')).toBeTruthy());

    fireEvent.click(screen.getByTestId('findings-load-more'));
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    expect(listFindingsMock.mock.calls[1][0]).toMatchObject({ orgId: ORG_A, offset: 1 });

    fireEvent.change(screen.getByTestId('findings-filter-kind'), { target: { value: 'log_correlation' } });
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(3));
    expect(listFindingsMock.mock.calls[2][0]).toMatchObject({ orgId: ORG_A, kind: 'log_correlation' });
  });

  it('on "All organizations" asks for every organization and keeps the page dropdown as today', async () => {
    setSwitcher(null);
    render(<FindingsFeed />);

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(1));
    expect(listFindingsMock.mock.calls[0][0].orgId).toBeUndefined();
    const select = screen.getByTestId('findings-filter-org') as HTMLSelectElement;
    expect(select.value).toBe('');
  });

  it('reloads the list when the switcher moves to another organization', async () => {
    setSwitcher(ORG_A);
    render(<FindingsFeed />);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(1));

    setSwitcher(ORG_B);

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    expect(listFindingsMock.mock.calls[1][0]).toMatchObject({ orgId: ORG_B, offset: 0 });
  });

  it('waits for the switcher to resolve before asking for anything', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, error: null, organizationsLoaded: false } as never);
    render(<FindingsFeed />);
    expect(screen.getByTestId('findings-loading')).toBeTruthy();
    expect(listFindingsMock).not.toHaveBeenCalled();

    setSwitcher(ORG_A);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(1));
    expect(listFindingsMock.mock.calls[0][0]).toMatchObject({ orgId: ORG_A });
  });

  it.each([
    ['the organization list failed to load', { error: 'Failed to fetch organizations', organizationsLoaded: false, organizations: [] }],
    ['the partner has no organizations', { error: null, organizationsLoaded: true, organizations: [] }],
  ])('still loads (naming no organization) when %s', async (_label, state) => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, ...state } as never);
    render(<FindingsFeed />);

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(1));
    expect(listFindingsMock.mock.calls[0][0].orgId).toBeUndefined();
    expect(screen.getByTestId('findings-filter-org')).toBeTruthy();
  });

  it('drops a late answer for the previous organization', async () => {
    const forA = deferred<{ findings: FleetFinding[]; total: number }>();
    listFindingsMock
      .mockImplementationOnce(() => forA.promise)
      .mockResolvedValueOnce({ findings: [finding({ id: FINDING_B, orgId: ORG_B, orgName: 'Globex' })], total: 1 });
    setSwitcher(ORG_A);
    render(<FindingsFeed />);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(1));

    setSwitcher(ORG_B);
    await waitFor(() => expect(screen.getByTestId(`finding-row-${FINDING_B}`)).toBeTruthy());

    // Organization A's answer lands after B's: it must not replace B's list.
    await act(async () => { forA.resolve({ findings: [finding()], total: 1 }); await forA.promise; });

    expect(screen.queryByTestId(`finding-row-${FINDING_A}`)).toBeNull();
    expect(screen.getByTestId(`finding-row-${FINDING_B}`)).toBeTruthy();
  });

  it('drops a late load-more page for the previous organization', async () => {
    const pageTwoForA = deferred<{ findings: FleetFinding[]; total: number }>();
    listFindingsMock
      .mockResolvedValueOnce({ findings: [finding()], total: 2 })
      .mockImplementationOnce(() => pageTwoForA.promise)
      .mockResolvedValueOnce({ findings: [finding({ id: FINDING_B, orgId: ORG_B, orgName: 'Globex' })], total: 1 });
    setSwitcher(ORG_A);
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId('findings-load-more')).toBeTruthy());
    fireEvent.click(screen.getByTestId('findings-load-more'));
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));

    setSwitcher(ORG_B);
    await waitFor(() => expect(screen.getByTestId(`finding-row-${FINDING_B}`)).toBeTruthy());
    const late = finding({ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' });
    await act(async () => { pageTwoForA.resolve({ findings: [late], total: 2 }); await pageTwoForA.promise; });

    expect(screen.queryByTestId(`finding-row-${late.id}`)).toBeNull();
  });

  it("ignores the page dropdown's earlier choice once the switcher names an organization, and resets it on return to All", async () => {
    listFindingsMock.mockResolvedValue({
      findings: [finding(), finding({ id: FINDING_B, orgId: ORG_B, orgName: 'Globex' })],
      total: 2,
    });
    setSwitcher(null);
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId(`finding-row-${FINDING_B}`)).toBeTruthy());
    fireEvent.change(screen.getByTestId('findings-filter-org'), { target: { value: ORG_B } });
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));

    setSwitcher(ORG_A);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(3));
    expect(listFindingsMock.mock.calls[2][0]).toMatchObject({ orgId: ORG_A });

    setSwitcher(null);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(4));
    expect(listFindingsMock.mock.calls[3][0].orgId).toBeUndefined();
    expect((screen.getByTestId('findings-filter-org') as HTMLSelectElement).value).toBe('');
  });

  it('closes an open drawer when the switcher moves to another organization', async () => {
    setSwitcher(null);
    window.location.hash = `#${FINDING_A}`;
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId('finding-ack')).toBeTruthy());

    setSwitcher(ORG_B);

    await waitFor(() => expect(screen.queryByTestId('finding-drawer')).toBeNull());
    expect(window.location.hash).toBe('');
  });

  it("keeps the drawer open when the switcher moves to the finding's own organization", async () => {
    setSwitcher(null);
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId(`finding-row-${FINDING_A}`)).toBeTruthy());
    fireEvent.click(screen.getByTestId(`finding-row-${FINDING_A}`));
    await waitFor(() => expect(screen.getByTestId('finding-drawer')).toBeTruthy());

    setSwitcher(ORG_A);

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('finding-drawer')).toBeTruthy();
    expect(window.location.hash).toBe(`#${FINDING_A}`);
  });

  it("closes the drawer when a detail that was still loading turns out to be another organization's", async () => {
    const pending = deferred<FleetFindingDetail>();
    getFindingMock.mockImplementationOnce(() => pending.promise);
    setSwitcher(null);
    window.location.hash = `#${FINDING_A}`;
    render(<FindingsFeed />);
    await waitFor(() => expect(getFindingMock).toHaveBeenCalledWith(FINDING_A));

    setSwitcher(ORG_B);
    await act(async () => { pending.resolve(detail()); await pending.promise; });

    await waitFor(() => expect(screen.queryByTestId('finding-drawer')).toBeNull());
  });
});
