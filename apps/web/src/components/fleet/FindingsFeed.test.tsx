import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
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

const { navigateToMock } = vi.hoisted(() => ({ navigateToMock: vi.fn() }));
vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  navigateTo: navigateToMock,
}));

import Feed from './FindingsFeed';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { orgSwitchKeptHash } from '@/lib/orgSwitch';
import { ActionError } from '@/lib/runAction';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import type { FleetFinding, FleetFindingDetail } from '@/services/fleetFindings';

/** As on the page, whose Refresh reads the findings too. */
function FindingsFeed() {
  const [refreshes, setRefreshes] = useState(0);
  return (
    <>
      <button type="button" data-testid="findings-refresh" onClick={() => setRefreshes((n) => n + 1)}>Refresh</button>
      <Feed refreshes={refreshes} />
    </>
  );
}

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

/** Adds a condition with the filter bar, as a person does: a field of fixed values starts with its first one. */
function addFilter(field: string) {
  fireEvent.click(screen.getByTestId('findings-filter-bar-add'));
  fireEvent.click(screen.getByTestId(`findings-filter-bar-field-${field}`));
}

const linkTo = (...conditions: Array<[string, unknown, string?]>) =>
  `filters=${encodeListFilter({ operator: 'AND', conditions: conditions.map(([field, value, operator = 'equals']) => ({ field, operator, value })) } as never)}`;

/** Another link of this page is opened while it is on screen. */
function follow(hash: string) {
  act(() => {
    window.history.replaceState(null, '', hash === '' ? window.location.pathname : hash);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

beforeEach(() => {
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.com', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
  window.location.hash = '';
  useOrgStore.setState({
    currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true,
    organizations: [{ id: ORG_A, name: 'Acme Corp' }, { id: ORG_B, name: 'Globex' }],
  } as never);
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
    // What opens the finding is named by all that its row says.
    const row = screen.getByTestId(`finding-row-${FINDING_A}`);
    expect(row).toHaveAccessibleName(/Sustained CPU saturation across 6 devices.*Metric.*Acme Corp.*6 devices.*Open/i);
  });

  it('names the organization of a finding with a link to its record, beside what opens the finding', async () => {
    render(<FindingsFeed />);
    const open = await screen.findByTestId(`finding-row-${FINDING_A}`);
    const link = screen.getByRole('link', { name: 'Acme Corp' });
    expect(link).toHaveAttribute('href', `/organizations/${ORG_A}`);
    // No link inside a button: each is pressed for itself.
    expect(open).not.toContainElement(link);
    fireEvent.click(link);
    expect(navigateToMock).toHaveBeenCalledWith(`/organizations/${ORG_A}`);
    expect(screen.queryByTestId('finding-drawer')).toBeNull();
    fireEvent.click(open);
    expect(await screen.findByTestId('finding-drawer')).toBeInTheDocument();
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

    addFilter('kind');

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    const noMatch = await screen.findByTestId('findings-no-match');
    expect(noMatch.textContent).toMatch(/no findings match/i);
    expect(screen.queryByTestId('findings-empty')).toBeNull();

    fireEvent.click(screen.getByTestId('findings-no-match-clear-filters'));
    expect(await screen.findByTestId('findings-empty')).toHaveTextContent(/clean/i);
    expect(window.location.hash).toBe('');
  });

  it('shows an error banner with friendly copy (not the raw error) when the fetch fails, and keeps the filter bar usable', async () => {
    listFindingsMock.mockRejectedValue(new Error('Failed to fetch'));
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId('findings-error')).toBeTruthy());
    expect(screen.getByTestId('findings-filter-bar-add')).toBeTruthy();
    expect(screen.getByTestId('findings-error-retry')).toBeTruthy();
    // The raw browser error must not be surfaced as the headline message.
    const banner = screen.getByTestId('findings-error');
    expect(banner.textContent).not.toContain('Failed to fetch');
  });

  it('retries the load when the retry button is clicked after a failure', async () => {
    listFindingsMock.mockRejectedValueOnce(new Error('Failed to fetch'));
    listFindingsMock.mockResolvedValueOnce({ findings: [finding()], total: 1 });
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId('findings-error-retry')).toBeTruthy());

    fireEvent.click(screen.getByTestId('findings-error-retry'));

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
    addFilter('severity');

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(3));
    expect(listFindingsMock.mock.calls[2][0]).toMatchObject({ severity: 'critical', offset: 0, limit: 50 });
    await waitFor(() => expect(screen.getByText('Showing 1 of 1')).toBeTruthy());
  });
});

describe('FindingsFeed filtering', () => {
  it.each([
    ['kind', { kind: 'metric_anomaly_pattern', statuses: ['open', 'acknowledged'] }],
    ['severity', { severity: 'critical', statuses: ['open', 'acknowledged'] }],
    ['status', { statuses: ['open'] }],
  ])('a condition on %s is added in the bar, sent and kept in the link', async (field, query) => {
    render(<FindingsFeed />);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(1));

    addFilter(field);

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    expect(listFindingsMock.mock.calls[1][0]).toMatchObject(query);
    expect(window.location.hash).toMatch(/^#filters=/);
  });

  it.each(['dismissed', 'resolved'])('the %s quick filter shows those findings, and the active ones again when it goes', async (status) => {
    render(<FindingsFeed />);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(1));
    // The default view is no filter that has to be cleared.
    expect(screen.queryByTestId('findings-filter-bar-clear')).toBeNull();

    fireEvent.click(screen.getByTestId(`findings-filter-bar-quick-${status}`));
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    expect(listFindingsMock.mock.calls[1][0]).toMatchObject({ statuses: [status] });

    fireEvent.click(screen.getByTestId(`findings-filter-bar-quick-${status}`));
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(3));
    expect(listFindingsMock.mock.calls[2][0]).toMatchObject({ statuses: ['open', 'acknowledged'] });
  });

  it('opens a link with a filter with one request, for that filter', async () => {
    window.location.hash = `#${linkTo(['severity', 'warning'], ['status', ['open', 'dismissed'], 'in'])}`;
    render(<FindingsFeed />);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(1));
    expect(listFindingsMock.mock.calls[0][0]).toMatchObject({ severity: 'warning', statuses: ['open', 'dismissed'] });
    expect(screen.getByTestId('findings-filter-bar-chip-severity')).toHaveTextContent('Severity is Warning');
  });

  it.each([
    ['cannot be read', 'filters=broken'],
    ['names a value nobody knows', linkTo(['kind', 'nope'])],
    ['names a field the list does not have', linkTo(['title', 'cpu'])],
  ])('a link whose filter %s loads nothing, says so and lets it go', async (_name, link) => {
    window.location.hash = `#${link}`;
    render(<FindingsFeed />);
    expect(await screen.findByTestId('findings-held')).toBeTruthy();
    expect(listFindingsMock).not.toHaveBeenCalled();
    expect(screen.queryByText(/^Showing/)).toBeNull();

    fireEvent.click(screen.getByTestId('findings-held-clear'));
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId(`finding-row-${FINDING_A}`)).toBeTruthy();
  });

  it('holds a link to resolved findings together with others, and says why', async () => {
    window.location.hash = `#${linkTo(['status', ['resolved', 'dismissed'], 'in'])}`;
    render(<FindingsFeed />);
    expect(await screen.findByTestId('findings-held')).toBeTruthy();
    expect(screen.getByTestId('findings-filter-bar-reasons')).toHaveTextContent('Resolved findings can only be listed on their own');
    expect(listFindingsMock).not.toHaveBeenCalled();
  });

  it('the bar offers resolved alone, never beside another status', async () => {
    window.location.hash = `#${linkTo(['status', ['open'], 'in'])}`;
    render(<FindingsFeed />);
    fireEvent.click(await screen.findByTestId('findings-filter-bar-chip-status'));
    const editor = await screen.findByTestId('findings-filter-bar-chip-status-editor');
    expect(editor).toHaveTextContent('Dismissed');
    expect(editor).not.toHaveTextContent('Resolved');
  });

  it.each([
    ['resolved', 500, true],
    ['resolved', 499, false],
    ['dismissed', 500, false],
  ])('%s with %i findings says that only the newest are shown: %s', async (status, total, said) => {
    listFindingsMock.mockResolvedValue({ findings: [finding({ status: status as FleetFinding['status'] })], total });
    window.location.hash = `#${linkTo(['status', status])}`;
    render(<FindingsFeed />);
    await screen.findByText(`Showing 1 of ${total}`);
    const note = screen.queryByTestId('findings-newest-only');
    if (said) expect(note).toHaveTextContent('Only the newest 500 resolved findings are shown');
    else expect(note).toBeNull();
  });

  it('never shows the rows or the count of the filter before', async () => {
    render(<FindingsFeed />);
    await screen.findByText('Showing 1 of 1');
    const next = deferred<{ findings: FleetFinding[]; total: number }>();
    listFindingsMock.mockImplementationOnce(() => next.promise);

    addFilter('kind');
    expect(screen.queryByText(/^Showing/)).toBeNull();
    expect(screen.queryByTestId(`finding-row-${FINDING_A}`)).toBeNull();
    expect(await screen.findByTestId('findings-loading')).toBeTruthy();
    await act(async () => { next.resolve({ findings: [finding({ id: FINDING_B })], total: 1 }); });
    expect(await screen.findByTestId(`finding-row-${FINDING_B}`)).toBeTruthy();
  });

  it('drops a late next page after the filter changed', async () => {
    const page = deferred<{ findings: FleetFinding[]; total: number }>();
    listFindingsMock
      .mockResolvedValueOnce({ findings: [finding()], total: 2 })
      .mockImplementationOnce(() => page.promise)
      .mockResolvedValueOnce({ findings: [finding({ id: FINDING_B })], total: 1 });
    render(<FindingsFeed />);
    fireEvent.click(await screen.findByTestId('findings-load-more'));
    addFilter('kind');
    expect(await screen.findByTestId(`finding-row-${FINDING_B}`)).toBeTruthy();
    await act(async () => { page.resolve({ findings: [finding({ id: 'late' })], total: 2 }); });
    expect(screen.queryByTestId('finding-row-late')).toBeNull();
    expect(screen.getByText('Showing 1 of 1')).toBeTruthy();
  });

  it('offers every organization of the person by name, also one without a finding on screen', async () => {
    // As in a session: the header reads the organizations, after this page is drawn.
    useOrgStore.setState({ organizations: [], organizationsLoaded: false } as never);
    render(<FindingsFeed />);
    await screen.findByTestId(`finding-row-${FINDING_A}`);
    fireEvent.click(screen.getByTestId('findings-filter-bar-add'));
    expect(screen.queryByTestId('findings-filter-bar-field-organization')).toBeNull();
    act(() => useOrgStore.setState({
      organizations: [{ id: ORG_A, name: 'Acme Corp' }, { id: ORG_B, name: 'Globex' }], organizationsLoaded: true,
    } as never));

    fireEvent.click(screen.getByTestId('findings-filter-bar-field-organization'));
    const select = screen.getByTestId('findings-filter-organization') as HTMLSelectElement;
    expect([...select.options].filter((o) => !o.disabled).map((o) => o.text)).toEqual(['Acme Corp', 'Globex']);
    // Drawing the editor chose nothing.
    expect(window.location.hash).toBe('');
    expect(listFindingsMock).toHaveBeenCalledTimes(1);

    fireEvent.change(select, { target: { value: ORG_B } });
    fireEvent.click(screen.getByTestId('findings-filter-bar-chip-organization-apply'));
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    expect(listFindingsMock.mock.calls[1][0]).toMatchObject({ orgId: ORG_B });
    expect(screen.getByTestId('findings-filter-bar-chip-organization')).toHaveTextContent('Organization is Globex');
  });

  it('says that the name of an organization is not known, never its id', async () => {
    window.location.hash = `#${linkTo(['organization', '99999999-9999-4999-8999-999999999999'])}`;
    render(<FindingsFeed />);
    const chip = await screen.findByTestId('findings-filter-bar-chip-organization');
    expect(chip).toHaveTextContent('Organization: name not known');
  });
});

describe('FindingsFeed failures', () => {
  const failure = (status: number) => new ActionError('The server says no', status, undefined, { error: 'The server says no' });

  it('a refusal hides the rows, never the bar, and offers no Retry', async () => {
    render(<FindingsFeed />);
    await screen.findByTestId(`finding-row-${FINDING_A}`);
    listFindingsMock.mockRejectedValueOnce(failure(403));
    fireEvent.click(screen.getByTestId('findings-refresh'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/access|permission/i);
    expect(screen.queryByTestId(`finding-row-${FINDING_A}`)).toBeNull();
    expect(screen.queryByTestId('findings-error-retry')).toBeNull();
    expect(screen.getByTestId('findings-filter-bar')).toBeTruthy();
  });

  it('a request the server cannot read offers no Retry', async () => {
    listFindingsMock.mockRejectedValue(failure(400));
    render(<FindingsFeed />);
    expect(await screen.findByTestId('findings-error')).toHaveTextContent('The server says no');
    expect(screen.queryByTestId('findings-error-retry')).toBeNull();
  });

  it('the failure of a filter goes when that filter is read again', async () => {
    render(<FindingsFeed />);
    await screen.findByTestId(`finding-row-${FINDING_A}`);
    listFindingsMock.mockRejectedValueOnce(failure(500));
    fireEvent.click(screen.getByTestId('findings-filter-bar-quick-dismissed'));
    expect(await screen.findByTestId('findings-error')).toBeTruthy();
    fireEvent.click(screen.getByTestId('findings-filter-bar-quick-dismissed'));
    expect(await screen.findByTestId(`finding-row-${FINDING_A}`)).toBeTruthy();

    const again = deferred<{ findings: FleetFinding[]; total: number }>();
    listFindingsMock.mockImplementationOnce(() => again.promise);
    fireEvent.click(screen.getByTestId('findings-filter-bar-quick-dismissed'));
    expect(screen.queryByTestId('findings-error')).toBeNull();
    await act(async () => { again.resolve({ findings: [finding({ status: 'dismissed' })], total: 1 }); });
    expect(await screen.findByTestId(`finding-row-${FINDING_A}`)).toBeTruthy();
  });

  it('a refresh that fails keeps the rows and says that they may be old', async () => {
    render(<FindingsFeed />);
    await screen.findByTestId(`finding-row-${FINDING_A}`);
    listFindingsMock.mockRejectedValueOnce(failure(500));
    fireEvent.click(screen.getByTestId('findings-refresh'));
    expect(await screen.findByTestId('findings-refresh-failed')).toBeTruthy();
    expect(screen.getByTestId(`finding-row-${FINDING_A}`)).toBeTruthy();
    fireEvent.click(screen.getByTestId('findings-refresh-failed-retry'));
    await waitFor(() => expect(screen.queryByTestId('findings-refresh-failed')).toBeNull());
  });
});

describe('FindingsFeed when a request ends late or fails', () => {
  const failure = (status: number) => new ActionError('The server says no', status, undefined, { error: 'The server says no' });
  const openAndDismiss = async () => {
    fireEvent.click(await screen.findByTestId(`finding-row-${FINDING_A}`));
    fireEvent.click(await screen.findByTestId('finding-dismiss'));
    fireEvent.change(screen.getByTestId('finding-dismiss-notes'), { target: { value: 'known' } });
    fireEvent.click(screen.getByTestId('finding-dismiss-confirm'));
  };

  it('a refresh that the server refuses as invalid keeps the rows and offers no Retry', async () => {
    render(<FindingsFeed />);
    await screen.findByTestId(`finding-row-${FINDING_A}`);
    listFindingsMock.mockRejectedValueOnce(failure(400));
    fireEvent.click(screen.getByTestId('findings-refresh'));
    expect(await screen.findByTestId('findings-refresh-failed')).toHaveTextContent('The server says no');
    expect(screen.queryByTestId('findings-refresh-failed-retry')).toBeNull();
    expect(screen.getByTestId(`finding-row-${FINDING_A}`)).toBeTruthy();
  });

  it('the drawer waits for the answer to a dismissal, also at Back, and the list hears of it', async () => {
    const answer = deferred<FleetFinding>();
    patchFindingMock.mockImplementationOnce(() => answer.promise);
    render(<FindingsFeed />);
    await openAndDismiss();
    const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    fireEvent.click(screen.getByTestId('finding-drawer-close'));
    expect(screen.getByTestId('finding-drawer')).toBeTruthy();
    act(() => { window.location.hash = ''; });
    await settle();
    expect(screen.getByTestId('finding-drawer')).toBeTruthy();
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    listFindingsMock.mockResolvedValue({ findings: [], total: 0 });
    await act(async () => { answer.resolve(finding({ status: 'dismissed' })); });
    await waitFor(() => expect(screen.queryByTestId(`finding-row-${FINDING_A}`)).toBeNull());
    // Nothing is left to lose.
    act(() => { window.location.hash = ''; });
    await waitFor(() => expect(screen.queryByTestId('finding-drawer')).toBeNull());
  });

  it.each(['refresh', 'load more'])('a %s from before a dismissal never brings the finding back', async (which) => {
    listFindingsMock.mockResolvedValue({ findings: [finding()], total: 2 });
    render(<FindingsFeed />);
    await screen.findByTestId(`finding-row-${FINDING_A}`);
    const old = deferred<{ findings: FleetFinding[]; total: number }>();
    listFindingsMock.mockImplementationOnce(() => old.promise);
    fireEvent.click(screen.getByTestId(which === 'refresh' ? 'findings-refresh' : 'findings-load-more'));
    patchFindingMock.mockResolvedValue(finding({ status: 'dismissed' }));
    listFindingsMock.mockResolvedValue({ findings: [finding({ id: FINDING_B })], total: 1 });
    await openAndDismiss();
    await screen.findByText('Showing 1 of 1');
    await act(async () => { old.resolve({ findings: [finding(), finding({ id: 'old' })], total: 2 }); });
    expect(screen.queryByTestId(`finding-row-${FINDING_A}`)).toBeNull();
    expect(screen.queryByTestId('finding-row-old')).toBeNull();
    expect(screen.getByTestId(`finding-row-${FINDING_B}`)).toBeTruthy();
  });

  it('a next page that fails keeps the rows, says so and can be asked for again', async () => {
    listFindingsMock.mockResolvedValue({ findings: [finding()], total: 2 });
    render(<FindingsFeed />);
    fireEvent.click(await screen.findByTestId('findings-load-more').then((el) => {
      listFindingsMock.mockRejectedValueOnce(failure(500));
      return el;
    }));
    expect(await screen.findByTestId('findings-load-more-error')).toHaveTextContent('The server says no');
    expect(screen.getByTestId(`finding-row-${FINDING_A}`)).toBeTruthy();
    listFindingsMock.mockResolvedValueOnce({ findings: [finding({ id: FINDING_B })], total: 2 });
    fireEvent.click(screen.getByTestId('findings-load-more'));
    await screen.findByText('Showing 2 of 2');
    expect(screen.queryByTestId('findings-load-more-error')).toBeNull();
  });

  it('a refresh after a next page that failed asks only for what is on screen', async () => {
    listFindingsMock.mockResolvedValue({ findings: [finding()], total: 90 });
    render(<FindingsFeed />);
    const more = await screen.findByTestId('findings-load-more');
    listFindingsMock.mockRejectedValueOnce(failure(500));
    fireEvent.click(more);
    await screen.findByTestId('findings-load-more-error');
    fireEvent.click(screen.getByTestId('findings-refresh'));
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(3));
    expect(listFindingsMock.mock.calls[2][0]).toMatchObject({ offset: 0, limit: 50 });
  });

  it.each(['first read', 'load more'])('an ended session on the %s goes to the login page and says nothing else', async (which) => {
    navigateToMock.mockClear();
    if (which === 'load more') listFindingsMock.mockResolvedValueOnce({ findings: [finding()], total: 90 });
    listFindingsMock.mockRejectedValueOnce(failure(401));
    render(<FindingsFeed />);
    if (which === 'load more') fireEvent.click(await screen.findByTestId('findings-load-more'));
    await waitFor(() => expect(navigateToMock).toHaveBeenCalledWith('/login', { replace: true }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a next page that the person may no longer read takes the rows away', async () => {
    listFindingsMock.mockResolvedValueOnce({ findings: [finding()], total: 2 }).mockRejectedValueOnce(failure(403));
    render(<FindingsFeed />);
    fireEvent.click(await screen.findByTestId('findings-load-more'));
    await waitFor(() => expect(screen.queryByTestId(`finding-row-${FINDING_A}`)).toBeNull());
    expect(screen.queryByTestId('findings-error-retry')).toBeNull();
    expect(screen.getByTestId('findings-filter-bar')).toBeTruthy();
  });
});

describe('FindingsFeed when the list changes under "load more"', () => {
  const ids = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => finding({ id: `f${from + i}`, title: `F${from + i}` }));
  const shownIds = () => screen.getAllByTestId(/^finding-row-/).map((el) => el.getAttribute('data-testid')!.slice('finding-row-'.length));

  /** The server's list, which the requests page through. */
  function serve(server: { rows: FleetFinding[] }) {
    listFindingsMock.mockImplementation(async ({ offset, limit }: { offset: number; limit: number }) => ({
      findings: server.rows.slice(offset, offset + limit), total: server.rows.length,
    }));
  }

  it('skips and repeats no finding after one left the list', async () => {
    const server = { rows: ids(0, 120) };
    serve(server);
    getFindingMock.mockResolvedValue(detail({ id: 'f3' }));
    patchFindingMock.mockImplementation(async (id: string) => {
      server.rows = server.rows.filter((f) => f.id !== id);
      return finding({ id, status: 'dismissed' });
    });
    render(<FindingsFeed />);
    fireEvent.click(await screen.findByTestId('finding-row-f3'));
    fireEvent.click(await screen.findByTestId('finding-dismiss'));
    fireEvent.change(screen.getByTestId('finding-dismiss-notes'), { target: { value: 'known' } });
    fireEvent.click(screen.getByTestId('finding-dismiss-confirm'));
    await waitFor(() => expect(screen.queryByTestId('finding-row-f3')).toBeNull());
    await screen.findByText('Showing 50 of 119');

    fireEvent.click(screen.getByTestId('findings-load-more'));
    await screen.findByText('Showing 100 of 119');
    expect(shownIds()).toEqual(server.rows.slice(0, 100).map((f) => f.id));
  });

  it.each([
    ['left it for someone else', (rows: FleetFinding[]) => rows.slice(1)],
    ['came in at the top', (rows: FleetFinding[]) => [finding({ id: 'new' }), ...rows]],
    ['moved to the top while another left', (rows: FleetFinding[]) => [rows[90]!, finding({ id: 'new' }), ...rows.filter((_, i) => i !== 90 && i !== 0)]],
  ])('reads the list again from the top when a finding %s meanwhile', async (_name, change) => {
    const server = { rows: ids(0, 120) };
    serve(server);
    render(<FindingsFeed />);
    await screen.findByText('Showing 50 of 120');
    server.rows = change(server.rows);

    fireEvent.click(screen.getByTestId('findings-load-more'));
    await screen.findByText(`Showing 100 of ${server.rows.length}`);
    expect(shownIds()).toEqual(server.rows.slice(0, 100).map((f) => f.id));
  });

  it('a refresh keeps as many findings on screen as were loaded', async () => {
    const server = { rows: ids(0, 160) };
    serve(server);
    render(<FindingsFeed />);
    fireEvent.click(await screen.findByTestId('findings-load-more'));
    await screen.findByText('Showing 100 of 160');
    fireEvent.click(screen.getByTestId('findings-load-more'));
    await screen.findByText('Showing 150 of 160');
    server.rows = server.rows.slice(10);
    fireEvent.click(screen.getByTestId('findings-refresh'));
    await screen.findByText('Showing 150 of 150');
    expect(shownIds()).toEqual(server.rows.map((f) => f.id));
  });

  it('a change made while the filter was changed never brings the filter before back', async () => {
    const patched = deferred<FleetFinding>();
    patchFindingMock.mockImplementationOnce(() => patched.promise);
    window.location.hash = `#${FINDING_A}`;
    render(<FindingsFeed />);
    fireEvent.click(await screen.findByTestId('finding-ack'));
    listFindingsMock.mockResolvedValue({ findings: [finding({ id: FINDING_B, status: 'resolved' })], total: 1 });
    follow(`#${FINDING_A}&${linkTo(['status', 'resolved'])}`);
    expect(await screen.findByTestId(`finding-row-${FINDING_B}`)).toBeTruthy();
    await act(async () => { patched.resolve(finding({ status: 'acknowledged' })); });
    expect(await screen.findByTestId(`finding-row-${FINDING_B}`)).toBeTruthy();
    for (const [query] of listFindingsMock.mock.calls.slice(1)) expect(query).toMatchObject({ statuses: ['resolved'] });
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

  it('opening and closing a finding keeps the filter, and reads the list once', async () => {
    const link = linkTo(['severity', 'critical']);
    window.location.hash = `#${link}`;
    render(<FindingsFeed />);
    fireEvent.click(await screen.findByTestId(`finding-row-${FINDING_A}`));
    await waitFor(() => expect(window.location.hash).toBe(`#${FINDING_A}&${link}`));
    fireEvent.click(await screen.findByTestId('finding-drawer-close'));
    await waitFor(() => expect(screen.queryByTestId('finding-drawer')).toBeNull());
    expect(window.location.hash).toBe(`#${link}`);
    expect(screen.getByTestId('findings-filter-bar-chip-severity')).toBeTruthy();
    expect(listFindingsMock).toHaveBeenCalledTimes(1);
  });

  it("closing drops the device list's keys and keeps the filter", async () => {
    const link = linkTo(['severity', 'critical']);
    window.location.hash = `#${FINDING_A}&${link}&members.page=2`;
    render(<FindingsFeed />);
    fireEvent.click(await screen.findByTestId('finding-drawer-close'));
    await waitFor(() => expect(window.location.hash).toBe(`#${link}`));
  });

  it.each([
    ['another finding', FINDING_B],
    ['the same finding', FINDING_A],
  ])('a link to %s over an open one keeps the filter', async (_name, id) => {
    const link = linkTo(['severity', 'critical']);
    window.location.hash = `#${FINDING_A}&${link}`;
    render(<FindingsFeed />);
    await screen.findByTestId('finding-ack');
    follow(`#${id}&${link}`);
    await waitFor(() => expect(getFindingMock).toHaveBeenLastCalledWith(id));
    expect(screen.getByTestId('findings-filter-bar-chip-severity')).toBeTruthy();
    expect(window.location.hash).toBe(`#${id}&${link}`);
    expect(listFindingsMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['leaves it out', linkTo(['status', 'resolved'])],
    ['cannot be read', 'filters=broken'],
  ])('shows the finding of a link also when the filter %s', async (_name, link) => {
    listFindingsMock.mockResolvedValue({ findings: [], total: 0 });
    window.location.hash = `#${FINDING_A}&${link}`;
    render(<FindingsFeed />);
    expect(await screen.findByTestId('finding-ack')).toBeTruthy();
    expect(screen.queryByTestId(`finding-row-${FINDING_A}`)).toBeNull();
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
      expect(screen.getByTestId(`finding-row-${FINDING_A}`)).toHaveAccessibleName(/acknowledged/i)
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
    fireEvent.click(screen.getByTestId('findings-filter-bar-add'));
    expect(screen.queryByTestId('findings-filter-bar-field-organization')).toBeNull();
    // The other filters stay.
    expect(screen.getByTestId('findings-filter-bar-field-kind')).toBeTruthy();
  });

  it('keeps the organization on every later request (filters and load more)', async () => {
    setSwitcher(ORG_A);
    listFindingsMock
      .mockResolvedValueOnce({ findings: [finding()], total: 3 })
      .mockResolvedValueOnce({ findings: [finding({ id: FINDING_B })], total: 3 });
    render(<FindingsFeed />);
    await waitFor(() => expect(screen.getByTestId('findings-load-more')).toBeTruthy());

    fireEvent.click(screen.getByTestId('findings-load-more'));
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    expect(listFindingsMock.mock.calls[1][0]).toMatchObject({ orgId: ORG_A, offset: 1 });

    addFilter('kind');
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(3));
    expect(listFindingsMock.mock.calls[2][0]).toMatchObject({ orgId: ORG_A, kind: 'metric_anomaly_pattern' });
  });

  it('on "All organizations" asks for every organization and offers the filter on one', async () => {
    setSwitcher(null);
    render(<FindingsFeed />);

    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(1));
    expect(listFindingsMock.mock.calls[0][0].orgId).toBeUndefined();
    fireEvent.click(screen.getByTestId('findings-filter-bar-add'));
    expect(screen.getByTestId('findings-filter-bar-field-organization')).toBeTruthy();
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
    expect(await screen.findByTestId('findings-loading')).toBeTruthy();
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

  it("lets the filter's organization go when the switcher names one, and keeps the other conditions", async () => {
    window.location.hash = `#${linkTo(['organization', ORG_B], ['severity', 'warning'])}`;
    render(<FindingsFeed />);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(1));
    expect(listFindingsMock.mock.calls[0][0]).toMatchObject({ orgId: ORG_B, severity: 'warning' });

    setSwitcher(ORG_A);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    expect(listFindingsMock.mock.calls[1][0]).toMatchObject({ orgId: ORG_A, severity: 'warning' });
    expect(window.location.hash).toBe(`#${linkTo(['severity', 'warning'])}`);

    setSwitcher(null);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(3));
    expect(listFindingsMock.mock.calls[2][0].orgId).toBeUndefined();
  });

  it('holds a link to one organization while the switcher names one, and says why', async () => {
    setSwitcher(ORG_A);
    window.location.hash = `#${linkTo(['organization', ORG_B])}`;
    render(<FindingsFeed />);
    expect(await screen.findByTestId('findings-held')).toBeTruthy();
    expect(screen.getByTestId('findings-filter-bar-reasons')).toHaveTextContent(/All organizations/);
    expect(listFindingsMock).not.toHaveBeenCalled();
  });

  it('gives the switch of the organization the part of the filter that means the same there', async () => {
    window.location.hash = `#${FINDING_A}&${linkTo(['organization', ORG_B], ['severity', 'warning'])}`;
    const { unmount } = render(<FindingsFeed />);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalled());
    expect(orgSwitchKeptHash()).toBe(linkTo(['severity', 'warning']));
    unmount();
    expect(orgSwitchKeptHash()).toBeNull();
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

describe('FindingsFeed: the keyboard focus', () => {
  const press = async (user: ReturnType<typeof userEvent.setup>, el: HTMLElement) => {
    el.focus();
    await user.keyboard('{Enter}');
  };

  it('goes to the first new finding when Load more brought the last page', async () => {
    const user = userEvent.setup();
    const page = (from: number, n: number) => Array.from({ length: n }, (_, i) => finding({ id: `f-${from + i}`, title: `Finding ${from + i}` }));
    listFindingsMock
      .mockResolvedValueOnce({ findings: page(0, 50), total: 53 })
      .mockResolvedValueOnce({ findings: page(50, 3), total: 53 });
    render(<FindingsFeed />);
    await press(user, await screen.findByTestId('findings-load-more'));
    await waitFor(() => expect(screen.queryByTestId('findings-load-more')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('finding-row-f-50')).toHaveFocus());
  });

  it.each([
    ['the next finding', [finding({ id: FINDING_B, title: 'Low disk space' })], () => screen.getByTestId(`finding-row-${FINDING_B}`)],
    ['the heading when none is left', [], () => screen.getByRole('heading', { level: 2 })],
  ])('goes to %s when the one that was open has left the list', async (_case, left, target) => {
    const user = userEvent.setup();
    patchFindingMock.mockImplementation(async (id: string) => finding({ id, status: 'dismissed', dismissedAt: '2026-08-08T00:00:00.000Z' }));
    listFindingsMock
      .mockResolvedValueOnce({ findings: [finding(), ...left], total: 1 + left.length })
      .mockResolvedValue({ findings: left, total: left.length });
    render(<FindingsFeed />);
    await press(user, await screen.findByTestId(`finding-row-${FINDING_A}`));
    await press(user, await screen.findByTestId('finding-dismiss'));
    await user.click(screen.getByTestId('finding-dismiss-notes'));
    await user.keyboard('Not relevant');
    await press(user, screen.getByTestId('finding-dismiss-confirm'));
    await waitFor(() => expect(screen.queryByTestId(`finding-row-${FINDING_A}`)).toBeNull());
    expect(screen.getByTestId('finding-drawer')).toContainElement(document.activeElement as HTMLElement);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('finding-drawer')).toBeNull());
    await waitFor(() => expect(target()).toHaveFocus());
  });
});
