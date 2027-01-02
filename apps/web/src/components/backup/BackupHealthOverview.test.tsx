import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import BackupHealthOverview from './BackupHealthOverview';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const res = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const row = (o: Record<string, unknown> = {}) => ({
  key: 'breeze:d1', source: 'breeze', providerKey: null, providerLabel: null,
  orgId: 'org-1', orgName: 'Acme', siteId: 's1', deviceId: 'd1',
  name: 'SRV01', computerName: 'srv01', osType: 'server', accountType: 'endpoint',
  status: 'completed', health: 'healthy', recency: 'under_24h', covered: true, stale: false,
  lastSuccessAt: '2026-09-15T02:00:00.000Z', lastSessionAt: '2026-09-15T02:00:00.000Z',
  selectedBytes: null, usedBytes: 1024, errorsCount: 0, dataSources: [],
  history28d: [{ day: '2026-09-15', status: 'completed' }], agentOnline: true,
  ...o,
});

const summary = (o: Record<string, unknown> = {}) => ({
  endpoints: { total: 10, covered: 6, uncovered: 4 },
  providerOnly: 2, m365Accounts: 1,
  byStatus: { completed: 6, failed: 2, over_quota: 1, no_backups: 1, completed_with_errors: 0, in_progress: 0, interrupted: 0, no_selection: 0, not_started: 0, unknown: 0 },
  byHealth: { healthy: 6, warning: 0, critical: 4, unknown: 0 },
  byRecency: { under_24h: 4, under_48h: 3, over_48h: 2, never: 1 },
  ...o,
});

function respond(body: Record<string, unknown>) {
  fetchMock.mockResolvedValue(res({ data: { rows: [row()], summary: summary(), nextCursor: null, stale: false, unmappedDevices: 0, ...body } }));
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/backup');
  respond({});
});

describe('BackupHealthOverview', () => {
  it('requests the org-scoped feed with the Cove-email default filter', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toContain('/backup/health/devices');
    expect(url).toContain('orgId=org-1');
    expect(url).toContain('withBackup=true');
  });

  it('omits orgId entirely in all-organizations mode', async () => {
    render(<BackupHealthOverview orgId={null} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(String(fetchMock.mock.calls[0]![0])).not.toContain('orgId=');
  });

  it('renders the status bars with counts and percentages', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    const completed = await screen.findByTestId('backup-health-status-completed');
    expect(completed.textContent).toContain('6');
    expect(completed.textContent).toContain('60');
    const unsuccessful = screen.getByTestId('backup-health-status-unsuccessful');
    expect(unsuccessful.textContent).toContain('3');
  });

  it('counts overdue devices under "No recent backup", not "Completed" (#12025)', async () => {
    respond({
      summary: summary({
        byStatus: { completed: 9, failed: 0, over_quota: 0, no_backups: 0, completed_with_errors: 0, in_progress: 0, interrupted: 0, no_selection: 0, not_started: 0, unknown: 0, paused: 0 },
        byStatusBucket: { no_backups: 0, completed: 6, overdue: 3, completed_with_errors: 0, in_progress: 0, unsuccessful: 0, other: 0 },
      }),
    });
    render(<BackupHealthOverview orgId="org-1" />);
    const completed = await screen.findByTestId('backup-health-status-completed');
    expect(completed.textContent).toContain('6');
    const overdue = screen.getByTestId('backup-health-status-overdue');
    expect(overdue.textContent).toContain('3');
    expect(overdue.textContent).toContain('No recent backup');
  });

  it('renders the four last-successful-backup bars', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    for (const id of ['never', 'over_48h', 'under_48h', 'under_24h']) {
      expect(await screen.findByTestId(`backup-health-recency-${id}`)).toBeInTheDocument();
    }
  });

  it('shows the coverage line with the endpoint denominators', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    const coverage = await screen.findByTestId('backup-health-coverage');
    expect(coverage.textContent).toContain('6');
    expect(coverage.textContent).toContain('10');
  });

  it('labels the SaaS count for Microsoft 365 and Google Workspace', async () => {
    respond({ summary: summary({ m365Accounts: 7 }) });
    render(<BackupHealthOverview orgId="org-1" />);
    expect(await screen.findByTestId('backup-health-m365')).toHaveTextContent('7 SaaS accounts');
    expect(screen.getByTestId('backup-health-saas-subtitle')).toHaveTextContent('Microsoft 365 / Google Workspace');
  });

  it('labels provider sources from their keys and keeps the provider filter contract', async () => {
    respond({ rows: [row({ source: 'provider', providerKey: 'dropsuite', providerLabel: 'Managed cloud backup' })] });
    render(<BackupHealthOverview orgId="org-1" />);
    await screen.findByTestId('backup-health-coverage');
    const source = screen.getByTestId('backup-health-filter-source');
    expect(source).toHaveTextContent('NinjaOne SaaS Backup (Dropsuite)');
    expect(source).not.toHaveTextContent('Cove Data Protection');
    fireEvent.change(source, { target: { value: 'provider' } });
    await waitFor(() => expect(String(fetchMock.mock.calls.at(-1)![0])).toContain('source=provider'));
  });

  it('includes both provider names when the results contain both providers', async () => {
    respond({ rows: [
      row({ key: 'provider:cove', source: 'provider', providerKey: 'cove' }),
      row({ key: 'provider:dropsuite', source: 'provider', providerKey: 'dropsuite' }),
    ] });
    render(<BackupHealthOverview orgId="org-1" />);
    await screen.findByTestId('backup-health-coverage');
    expect(screen.getByTestId('backup-health-filter-source')).toHaveTextContent('Cove Data Protection');
    expect(screen.getByTestId('backup-health-filter-source')).toHaveTextContent('NinjaOne SaaS Backup (Dropsuite)');
  });

  it('explains "recent backup" versus a failed latest run (#9626)', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    const note = await screen.findByTestId('backup-health-definition');
    expect(note.textContent).toContain('48 hours');
    expect(note.textContent).toContain('latest run');
  });

  it('shows the stale banner only when the API says the data is stale', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    await screen.findByTestId('backup-health-coverage');
    expect(screen.queryByTestId('backup-health-stale')).toBeNull();

    respond({ stale: true });
    render(<BackupHealthOverview orgId="org-2" />);
    expect(await screen.findByTestId('backup-health-stale')).toBeInTheDocument();
  });

  it('shows the unmapped-devices notice only when there are unmapped devices', async () => {
    respond({ unmappedDevices: 18 });
    render(<BackupHealthOverview orgId="org-1" />);
    const notice = await screen.findByTestId('backup-health-unmapped');
    expect(notice.textContent).toContain('18');
  });

  it('refetches with the health filter and resets the cursor', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    await screen.findByTestId('backup-health-coverage');
    fireEvent.change(screen.getByTestId('backup-health-filter-health'), { target: { value: 'critical' } });
    await waitFor(() => expect(String(fetchMock.mock.calls.at(-1)![0])).toContain('health=critical'));
    expect(String(fetchMock.mock.calls.at(-1)![0])).not.toContain('cursor=');
  });

  it('refetches with the source filter', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    await screen.findByTestId('backup-health-coverage');
    fireEvent.change(screen.getByTestId('backup-health-filter-source'), { target: { value: 'provider' } });
    await waitFor(() => expect(String(fetchMock.mock.calls.at(-1)![0])).toContain('source=provider'));
  });

  it('flips withBackup when the include-without-backup toggle is used', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    await screen.findByTestId('backup-health-coverage');
    fireEvent.click(screen.getByTestId('backup-health-filter-without-backup'));
    await waitFor(() => expect(String(fetchMock.mock.calls.at(-1)![0])).toContain('withBackup=false'));
  });

  it('appends the next page and hides Load more once the cursor runs out', async () => {
    fetchMock
      .mockResolvedValueOnce(res({ data: { rows: [row()], summary: summary(), nextCursor: 'c1', stale: false, unmappedDevices: 0 } }))
      .mockResolvedValueOnce(res({ data: { rows: [row({ key: 'provider:p1', deviceId: null, source: 'provider', providerLabel: 'Cove Data Protection', name: 'ACME-WS09' })], summary: summary(), nextCursor: null, stale: false, unmappedDevices: 0 } }));

    render(<BackupHealthOverview orgId="org-1" />);
    fireEvent.click(await screen.findByTestId('backup-health-load-more'));

    expect(await screen.findByTestId('backup-health-table-row-provider:p1')).toBeInTheDocument();
    expect(screen.getByTestId('backup-health-table-row-breeze:d1')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('backup-health-load-more')).toBeNull());
    expect(String(fetchMock.mock.calls.at(-1)![0])).toContain('cursor=c1');
  });

  // D10: the device table must not leak raw enum values (status, data
  // sources) to the reader.
  it('translates the row status and data sources instead of showing raw enum values', async () => {
    respond({ rows: [row({ status: 'failed', dataSources: ['files', 'system_state'] })] });
    render(<BackupHealthOverview orgId="org-1" />);
    const rowEl = await screen.findByTestId('backup-health-table-row-breeze:d1');
    expect(rowEl.textContent).toContain('Failed');
    expect(rowEl.textContent).toContain('Files & folders, System state');
  });

  it('surfaces a load failure rather than an empty, all-clear table', async () => {
    fetchMock.mockResolvedValue(res({ error: 'nope' }, false, 500));
    render(<BackupHealthOverview orgId="org-1" />);
    expect(await screen.findByTestId('backup-health-error')).toBeInTheDocument();
    expect(screen.queryByTestId('backup-health-empty')).toBeNull();
  });

  it('reads again for another readAgain, with the filter that is chosen, and keeps the rows when that fails', async () => {
    const { rerender } = render(<BackupHealthOverview orgId="org-1" readAgain={1} />);
    await screen.findAllByText('SRV01');
    const reads = fetchMock.mock.calls.length;
    fetchMock.mockResolvedValue(res({}, false));
    rerender(<BackupHealthOverview orgId="org-1" readAgain={2} />);
    expect(await screen.findByTestId('backup-health-error')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(reads + 1);
    expect(screen.getAllByText('SRV01').length).toBeGreaterThan(0);
  });

  it('never shows the answer of an earlier read', async () => {
    const { rerender } = render(<BackupHealthOverview orgId="org-1" readAgain={1} />);
    await screen.findAllByText('SRV01');
    let late!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { late = resolve; }));
    rerender(<BackupHealthOverview orgId="org-1" readAgain={2} />);
    respond({ rows: [row({ name: 'NEWER' })] });
    rerender(<BackupHealthOverview orgId="org-1" readAgain={3} />);
    await screen.findAllByText('NEWER');
    late(res({ data: { rows: [row({ name: 'OLDER' })], summary: summary() } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText('OLDER')).toBeNull();
  });

  const page = (names: string[], nextCursor: string | null) =>
    res({ data: { rows: names.map((name) => row({ key: name, name })), summary: summary(), nextCursor } });

  it('keeps the rows that "Load more" added when it reads again', async () => {
    fetchMock.mockImplementation(async (url) => (String(url).includes('cursor=c1') ? page(['SRV02'], 'c2') : page(['SRV01'], 'c1')));
    const { rerender } = render(<BackupHealthOverview orgId="org-1" readAgain={1} />);
    fireEvent.click(await screen.findByTestId('backup-health-load-more'));
    await screen.findAllByText('SRV02');
    fetchMock.mockImplementation(async (url) => (String(url).includes('cursor=c1') ? page(['NEW02'], 'c2') : page(['NEW01'], 'c1')));
    rerender(<BackupHealthOverview orgId="org-1" readAgain={2} />);
    await screen.findAllByText('NEW01');
    expect(screen.getAllByText('NEW02').length).toBeGreaterThan(0);
    expect(screen.queryByText('SRV02')).toBeNull();
    // Other filters begin at their first page again.
    fetchMock.mockClear();
    rerender(<BackupHealthOverview orgId="org-2" readAgain={2} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText('NEW02')).toBeNull());
  });

  it('shows no row of the organization before when the read of the next one fails', async () => {
    respond({ nextCursor: 'c1', stale: true, unmappedDevices: 12 });
    const { rerender } = render(<BackupHealthOverview orgId="org-1" />);
    await screen.findAllByText('SRV01');
    fetchMock.mockResolvedValue(res({}, false));
    rerender(<BackupHealthOverview orgId="org-2" />);
    await screen.findByTestId('backup-health-error');
    expect(screen.queryByText('SRV01')).toBeNull();
    expect(screen.queryByTestId('backup-health-load-more')).toBeNull();
    expect(screen.queryByTestId('backup-health-stale')).toBeNull();
    expect(screen.queryByText(/12/)).toBeNull();
  });

  it('shows nothing of the organization before while the next one is read', async () => {
    const { rerender } = render(<BackupHealthOverview orgId="org-1" />);
    await screen.findAllByText('SRV01');
    let answer!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    rerender(<BackupHealthOverview orgId="org-2" />);
    expect(screen.queryByText('SRV01')).toBeNull();
    expect(screen.queryByTestId('backup-health-coverage')).toBeNull();
    answer(page(['OTHER'], null));
    await screen.findAllByText('OTHER');
  });

  it('does not say that nothing matches before the first answer', async () => {
    fetchMock.mockReturnValue(new Promise(() => {}));
    render(<BackupHealthOverview orgId="org-1" />);
    expect(await screen.findByTestId('backup-health-state-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('backup-health-empty')).toBeNull();
  });

  it('reads again on Retry after a failure, with the filters still in place', async () => {
    fetchMock.mockResolvedValue(res({}, false));
    render(<BackupHealthOverview orgId="org-1" />);
    fireEvent.change(await screen.findByTestId('backup-health-filter-health'), { target: { value: 'critical' } });
    const failed = await screen.findByTestId('backup-health-error');
    respond({});
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    await screen.findAllByText('SRV01');
    expect(screen.queryByTestId('backup-health-error')).toBeNull();
    expect(screen.getByTestId('backup-health-filter-health')).toHaveValue('critical');
    expect(String(fetchMock.mock.calls.at(-1)![0])).toContain('health=critical');
  });

  it('asks for the same page again when "Load more" failed', async () => {
    fetchMock.mockResolvedValueOnce(page(['SRV01'], 'c1')).mockResolvedValueOnce(res({}, false));
    render(<BackupHealthOverview orgId="org-1" />);
    fireEvent.click(await screen.findByTestId('backup-health-load-more'));
    const failed = await screen.findByTestId('backup-health-error');
    expect(screen.getAllByText('SRV01').length).toBeGreaterThan(0);
    fetchMock.mockResolvedValueOnce(page(['SRV02'], null));
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    await screen.findAllByText('SRV02');
    expect(screen.getAllByText('SRV01').length).toBeGreaterThan(0);
    expect(String(fetchMock.mock.calls.at(-1)![0])).toContain('cursor=c1');
  });

  it('offers sorting once all rows are loaded, and says so', async () => {
    fetchMock.mockImplementation(async (url) => (String(url).includes('cursor=c1') ? page(['SRV02'], null) : page(['SRV01'], 'c1')));
    render(<BackupHealthOverview orgId="org-1" />);
    const cut = await screen.findByTestId('backup-health-cut');
    expect(cut).toHaveTextContent('Not everything is loaded yet (rows so far: 1). The rows can be sorted once all are loaded.');
    expect(screen.queryByTestId('backup-health-table-sort-status')).toBeNull();
    expect(screen.getByTestId('backup-health-table-sort-disabled-status')).toHaveAttribute('title', 'Load all rows to sort them.');
    expect(String(fetchMock.mock.calls[0]![0])).toContain('limit=200');
    fireEvent.click(within(cut).getByRole('button', { name: 'Load more' }));
    await screen.findAllByText('SRV02');
    expect(screen.queryByTestId('backup-health-cut')).toBeNull();
    expect(screen.getByTestId('backup-health-table-sort-status')).toBeInTheDocument();
  });

  const hash = () => decodeURIComponent(window.location.hash);
  const pending = () => { let answer!: (r: Response) => void; fetchMock.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; })); return (r: Response) => act(async () => answer(r)); };

  it('shows nothing of the filter before until the answer for the chosen one is there', async () => {
    respond({
      rows: [row({ source: 'provider', providerKey: 'dropsuite', providerLabel: 'Managed cloud backup' })],
      nextCursor: 'c1', stale: true, unmappedDevices: 12,
    });
    render(<BackupHealthOverview orgId="org-1" />);
    await screen.findAllByText('SRV01');
    const provider = () => screen.getByTestId('backup-health-filter-source').querySelector('option[value="provider"]');
    const named = provider()!.textContent;
    const answer = pending();
    fireEvent.change(screen.getByTestId('backup-health-filter-health'), { target: { value: 'critical' } });
    expect(screen.queryByText('SRV01')).toBeNull();
    expect(await screen.findByTestId('backup-health-state-loading')).toBeInTheDocument();
    for (const id of ['coverage', 'status-completed', 'cut', 'stale', 'unmapped']) expect(screen.queryByTestId(`backup-health-${id}`)).toBeNull();
    expect(provider()!.textContent).not.toBe(named);
    await answer(page(['CRIT01'], null));
    expect(screen.getAllByText('CRIT01').length).toBeGreaterThan(0);
    // A blank after the search asks for the same list: nothing is read and the rows stay.
    const reads = fetchMock.mock.calls.length;
    fireEvent.change(screen.getByTestId('backup-health-filter-search'), { target: { value: ' ' } });
    expect(screen.getAllByText('CRIT01').length).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledTimes(reads);
  });

  it('keeps the notice about old data while any page on screen is stale', async () => {
    fetchMock.mockImplementation(async (url) => {
      const more = String(url).includes('cursor=c1');
      return res({ data: { rows: [row({ key: more ? 'b' : 'a', name: more ? 'SRV02' : 'SRV01' })], summary: summary(), nextCursor: more ? null : 'c1', stale: !more } });
    });
    const { rerender } = render(<BackupHealthOverview orgId="org-1" readAgain={1} />);
    fireEvent.click(await screen.findByTestId('backup-health-load-more'));
    await screen.findAllByText('SRV02');
    expect(screen.getByTestId('backup-health-stale')).toBeInTheDocument();
    // Read again as a whole, both pages count too.
    const reads = fetchMock.mock.calls.length;
    rerender(<BackupHealthOverview orgId="org-1" readAgain={2} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(reads + 2));
    await act(async () => {});
    expect(screen.getByTestId('backup-health-stale')).toBeInTheDocument();
  });

  it('shows a row that two pages bring once, with the newer values', async () => {
    fetchMock.mockImplementation(async (url) => (String(url).includes('cursor=c1')
      ? res({ data: { rows: [row({ status: 'failed' }), row({ key: 'b', name: 'SRV02' })], summary: summary(), nextCursor: null } })
      : res({ data: { rows: [row()], summary: summary(), nextCursor: 'c1' } })));
    render(<BackupHealthOverview orgId="org-1" />);
    fireEvent.click(await screen.findByTestId('backup-health-load-more'));
    await screen.findAllByText('SRV02');
    const rows = screen.getAllByTestId('backup-health-table-row-breeze:d1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('Failed');
    expect(screen.getByTestId('backup-health-pager-range')).toHaveTextContent('of 2');
  });

  const names = () => screen.getAllByTestId(/^backup-health-table-row-/).map((el) => el.getAttribute('data-testid')!.replace('backup-health-table-row-', ''));

  it('says that the kept order applies when the last page arrives', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [], preferences: { lists: { 'backup-health': { v: 1, columns: [], pageSize: 50, sort: { key: 'device', dir: 'desc' } } } } } as never });
    try {
      fetchMock.mockImplementation(async (url) => (String(url).includes('cursor=c1') ? page(['SRV02'], null) : page(['SRV01'], 'c1')));
      render(<BackupHealthOverview orgId="org-1" />);
      fireEvent.click(await screen.findByTestId('backup-health-load-more'));
      expect(await screen.findByTestId('backup-health-order-applied')).toHaveTextContent('All rows are loaded and now in the order you last chose: Device.');
      expect(names()).toEqual(['SRV02', 'SRV01']);
      // Another order chosen by hand needs no explanation.
      fireEvent.click(screen.getByTestId('backup-health-table-sort-status'));
      expect(screen.queryByTestId('backup-health-order-applied')).toBeNull();
    } finally {
      useAuthStore.setState({ user: null });
    }
  });

  it('says nothing about the order when none is kept', async () => {
    fetchMock.mockImplementation(async (url) => (String(url).includes('cursor=c1') ? page(['SRV02'], null) : page(['SRV01'], 'c1')));
    render(<BackupHealthOverview orgId="org-1" />);
    fireEvent.click(await screen.findByTestId('backup-health-load-more'));
    await screen.findAllByText('SRV02');
    expect(names()).toEqual(['SRV01', 'SRV02']);
    expect(screen.queryByTestId('backup-health-order-applied')).toBeNull();
  });

  it('keeps the filters in the address, beside the keys of the lists', async () => {
    window.history.replaceState(null, '', '/backup#overview&class=failed');
    render(<BackupHealthOverview orgId="org-1" />);
    await screen.findAllByText('SRV01');
    fireEvent.change(screen.getByTestId('backup-health-filter-health'), { target: { value: 'critical' } });
    fireEvent.change(screen.getByTestId('backup-health-filter-source'), { target: { value: 'provider' } });
    fireEvent.change(screen.getByTestId('backup-health-filter-search'), { target: { value: 'front desk, 2' } });
    fireEvent.click(screen.getByTestId('backup-health-filter-without-backup'));
    expect(window.location.hash).toMatch(/^#overview&class=failed&/);
    for (const part of ['health.state=critical', 'health.source=provider', 'health.search=front desk, 2', 'health.all=1']) expect(hash()).toContain(part);
    fireEvent.change(screen.getByTestId('backup-health-filter-health'), { target: { value: 'all' } });
    expect(hash()).not.toContain('health.state');
    await screen.findAllByText('SRV01');
  });

  it('opens with the filters of the address, in one read', async () => {
    window.history.replaceState(null, '', '/backup#health.state=critical&health.source=provider&health.search=front%20desk%2C%202&health.all=1');
    render(<BackupHealthOverview orgId="org-1" />);
    await screen.findAllByText('SRV01');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const asked = new URLSearchParams(String(fetchMock.mock.calls[0]![0]).split('?')[1]);
    expect(Object.fromEntries(asked)).toMatchObject({ health: 'critical', source: 'provider', search: 'front desk, 2', withBackup: 'false' });
    expect(screen.getByTestId('backup-health-filter-health')).toHaveValue('critical');
    expect(screen.getByTestId('backup-health-filter-search')).toHaveValue('front desk, 2');
    expect(screen.getByTestId('backup-health-filter-without-backup')).toBeChecked();
  });

  describe('the parts of the bars open the devices they count', () => {
    type Device = { key: string; name: string; status: string; recency: string; health: string };
    const device = (name: string, status: string, recency: string, health = 'critical'): Device => ({ key: `breeze:${name}`, name, status, recency, health });
    const fleet = [
      device('ok-1', 'completed', 'under_24h', 'healthy'), device('ok-2', 'completed', 'under_48h', 'warning'),
      device('old-1', 'completed', 'over_48h'), device('old-2', 'completed', 'never'), device('old-3', 'completed', 'over_48h'),
      device('bad-1', 'failed', 'over_48h'), device('bad-2', 'over_quota', 'under_24h'), device('bad-3', 'interrupted', 'never', 'warning'),
      device('odd-1', 'paused', 'never', 'unknown'),
    ];
    const BAD = ['failed', 'over_quota', 'no_selection', 'interrupted'];
    const bucketOf = ({ status, recency }: Device) => (status === 'completed'
      ? (['over_48h', 'never'].includes(recency) ? 'overdue' : 'completed')
      : BAD.includes(status) ? 'unsuccessful' : 'other');
    const countBy = (rows: Device[], of: (row: Device) => string) => rows.reduce<Record<string, number>>((n, row) => ({ ...n, [of(row)]: (n[of(row)] ?? 0) + 1 }), {});
    const asked = () => new URLSearchParams(String(fetchMock.mock.calls.at(-1)![0]).split('?')[1]);

    /** A server that knows the filters: the summary is of the rows that it lists. */
    const serveFleet = (older = false) => fetchMock.mockImplementation(async (url) => {
      const query = new URLSearchParams(String(url).split('?')[1]);
      const allows = (key: string, value: string) => !query.has(key) || query.get(key)!.split(',').includes(value);
      const rows = fleet.filter((d) => allows('health', d.health) && (older || (allows('lastStatus', d.status) && allows('recency', d.recency))));
      return res({ data: {
        rows: rows.map((d) => row({ ...d, deviceId: d.name })), nextCursor: null, stale: false, unmappedDevices: 0, ...(!older && { barFilters: true }),
        summary: summary({ byStatus: countBy(rows, (d) => d.status), byRecency: countBy(rows, (d) => d.recency), byStatusBucket: countBy(rows, bucketOf) }),
      } });
    });
    const names = () => [...new Set(screen.queryAllByText(/^(ok|old|bad|odd)-\d$/).map((el) => el.textContent))].sort();
    const part = (id: string) => within(screen.getByTestId(`backup-health-${id}`)).getByRole('link');

    it.each([
      ['status-completed', ['ok-1', 'ok-2'], { lastStatus: 'completed', recency: 'under_48h,under_24h' }],
      ['status-overdue', ['old-1', 'old-2', 'old-3'], { lastStatus: 'completed', recency: 'never,over_48h' }],
      ['status-unsuccessful', ['bad-1', 'bad-2', 'bad-3'], { lastStatus: 'failed,over_quota,no_selection,interrupted' }],
      ['status-other', ['odd-1'], { lastStatus: 'not_started,unknown,paused' }],
      ['recency-never', ['bad-3', 'odd-1', 'old-2'], { recency: 'never' }],
      ['recency-over_48h', ['bad-1', 'old-1', 'old-3'], { recency: 'over_48h' }],
    ])('%s: as many rows as it says', async (id, wanted, query) => {
      serveFleet();
      const { unmount } = render(<BackupHealthOverview orgId="org-1" />);
      await waitFor(() => expect(names()).toHaveLength(fleet.length));
      expect(part(id)).toHaveAccessibleName(new RegExp(`\\(${wanted.length}\\)`));
      fireEvent.click(part(id));
      await waitFor(() => expect(names()).toEqual(wanted));
      expect(Object.fromEntries([...asked()].filter(([key]) => key === 'lastStatus' || key === 'recency'))).toEqual(query);
      unmount();
      // The address survives a reload.
      render(<BackupHealthOverview orgId="org-1" />);
      await waitFor(() => expect(names()).toEqual(wanted));
    });

    it('keeps the other filters, and narrows a part that is open already', async () => {
      serveFleet();
      window.history.replaceState(null, '', '/backup#overview&class=failed&health.state=critical&health.page=3');
      render(<BackupHealthOverview orgId="org-1" />);
      await waitFor(() => expect(names()).toEqual(['bad-1', 'bad-2', 'old-1', 'old-2', 'old-3']));
      fireEvent.click(part('status-overdue'));
      await waitFor(() => expect(names()).toEqual(['old-1', 'old-2', 'old-3']));
      expect(window.location.hash).toMatch(/^#overview&class=failed&/);
      expect(window.location.hash).not.toContain('health.page');
      expect(asked().get('health')).toBe('critical');
      // All that is left is overdue: that part opens nothing else. One with fewer does.
      expect(within(screen.getByTestId('backup-health-status-overdue')).queryByRole('link')).toBeNull();
      fireEvent.click(part('recency-never'));
      await waitFor(() => expect(names()).toEqual(['old-2']));
      expect(asked().get('lastStatus')).toBe('completed');
    });

    it('says "at least" for the numbers of a list that was cut off, and keeps the links', async () => {
      const cut = { rows: [row()], nextCursor: 'c1', barFilters: true };
      respond({ ...cut, summary: { ...summary(), incomplete: true } });
      const { unmount } = render(<BackupHealthOverview orgId="org-1" />);
      const failed = await screen.findByTestId('backup-health-status-unsuccessful');
      expect(failed).toHaveTextContent('at least 3');
      // A share of a part of the rows says nothing about all of them.
      expect(failed).not.toHaveTextContent('%');
      expect(part('status-unsuccessful')).toHaveAccessibleName('Status: Unsuccessful (at least 3). Show in the list');
      expect(screen.getByTestId('backup-health-recency-never')).toHaveTextContent('at least 1');
      // None was among the rows that were counted, and there can be some behind them.
      expect(part('status-in_progress')).toHaveAttribute('href', expect.stringContaining('health.lastStatus=in_progress'));
      expect(screen.getByTestId('backup-health-at-least')).toHaveTextContent('Not all backups could be counted. Each number here is a lower limit.');
      unmount();

      respond({ ...cut, nextCursor: null });
      render(<BackupHealthOverview orgId="org-1" />);
      expect(await screen.findByTestId('backup-health-status-unsuccessful')).not.toHaveTextContent('at least');
      expect(screen.queryByTestId('backup-health-at-least')).toBeNull();
    });

    it('shows the filter as chips, each of which can be removed', async () => {
      serveFleet();
      render(<BackupHealthOverview orgId="org-1" />);
      await waitFor(() => expect(names()).toHaveLength(fleet.length));
      expect(screen.queryByTestId('backup-health-chips')).toBeNull();
      fireEvent.click(part('status-overdue'));
      await waitFor(() => expect(names()).toHaveLength(3));
      // The words of the part that was opened, although it is made of two filters.
      const chip = () => screen.queryByTestId('backup-health-chips')?.textContent;
      expect(chip()).toBe('Status: No recent backup');
      fireEvent.click(part('recency-never'));
      await waitFor(() => expect(names()).toEqual(['old-2']));
      // "Completed" would be said of a device that was never backed up.
      expect(chip()).toBe('Status: No recent backupLast successful backup: Never');
      fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Last successful backup: Never' }));
      await waitFor(() => expect(names()).toEqual(['old-1', 'old-2', 'old-3']));
      expect(chip()).toBe('Status: No recent backup');
      fireEvent.click(part('recency-never'));
      await waitFor(() => expect(names()).toEqual(['old-2']));
      fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Status: No recent backup' }));
      await waitFor(() => expect(names()).toEqual(['bad-3', 'odd-1', 'old-2']));
      fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Last successful backup: Never' }));
      await waitFor(() => expect(names()).toHaveLength(fleet.length));
      fireEvent.click(part('status-overdue'));
      await waitFor(() => expect(names()).toHaveLength(3));
      fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Status: No recent backup' }));
      await waitFor(() => expect(names()).toHaveLength(fleet.length));
      expect(screen.queryByTestId('backup-health-chips')).toBeNull();
      expect(window.location.hash).not.toMatch(/lastStatus|recency/);
      expect(asked().has('lastStatus') || asked().has('recency')).toBe(false);
      expect(screen.getByTestId('backup-health-filter-health')).toHaveFocus();
    });

    it('names a part that is opened within the devices without a backup by its own words', async () => {
      serveFleet();
      window.history.replaceState(null, '', '/backup#health.recency=never');
      render(<BackupHealthOverview orgId="org-1" />);
      await waitFor(() => expect(names()).toEqual(['bad-3', 'odd-1', 'old-2']));
      fireEvent.click(part('status-overdue'));
      await waitFor(() => expect(names()).toEqual(['old-2']));
      expect(screen.getByTestId('backup-health-chips')).toHaveTextContent('Status: No recent backup');
      expect(screen.getByTestId('backup-health-chips')).not.toHaveTextContent('Completed');
    });

    it('opens no part that cannot have a device within the chosen filters, also when the numbers are lower limits', async () => {
      respond({ rows: [], barFilters: true, summary: { ...summary({
        byStatusBucket: { completed: 0, overdue: 1 }, byRecency: { under_24h: 0, under_48h: 0, over_48h: 0, never: 1 },
      }), incomplete: true } });
      window.history.replaceState(null, '', '/backup#health.recency=never');
      render(<BackupHealthOverview orgId="org-1" />);
      await screen.findByTestId('backup-health-at-least');
      for (const id of ['status-completed', 'recency-under_24h']) {
        expect(within(screen.getByTestId(`backup-health-${id}`)).queryByRole('link')).toBeNull();
      }
      expect(part('status-overdue')).toBeInTheDocument();
    });

    it('names the ages as the ranges they are', async () => {
      render(<BackupHealthOverview orgId="org-1" />);
      const label = async (id: string) => (await screen.findByTestId(`backup-health-recency-${id}`)).textContent;
      expect(await label('under_24h')).toMatch(/^Less than 24 hours/);
      expect(await label('under_48h')).toMatch(/^24 to 48 hours/);
      expect(await label('over_48h')).toMatch(/^More than 48 hours/);
    });

    it('is a step that Back takes back', async () => {
      serveFleet();
      render(<BackupHealthOverview orgId="org-1" />);
      await waitFor(() => expect(names()).toHaveLength(fleet.length));
      const before = window.history.length;
      fireEvent.click(part('recency-never'));
      await waitFor(() => expect(names()).toHaveLength(3));
      expect(window.history.length).toBe(before + 1);
      // The link is gone while the list is read: the focus waits at the filters above the list.
      expect(screen.getByTestId('backup-health-filters')).toHaveFocus();
      act(() => window.history.back());
      await waitFor(() => expect(names()).toHaveLength(fleet.length));
      expect(screen.queryByTestId('backup-health-chips')).toBeNull();
    });

    it('links no part without a device, and none of a server that is too old to know the filters', async () => {
      serveFleet();
      const { unmount } = render(<BackupHealthOverview orgId="org-1" />);
      await waitFor(() => expect(names()).toHaveLength(fleet.length));
      expect(within(screen.getByTestId('backup-health-status-no_backups')).queryByRole('link')).toBeNull();
      unmount();
      serveFleet(true);
      render(<BackupHealthOverview orgId="org-1" />);
      await waitFor(() => expect(names()).toHaveLength(fleet.length));
      for (const id of ['status-unsuccessful', 'recency-never']) {
        expect(within(screen.getByTestId(`backup-health-${id}`)).queryByRole('link')).toBeNull();
      }
    });

    it('shows no device under a filter that the server left out', async () => {
      serveFleet(true);
      window.history.replaceState(null, '', '/backup#health.recency=never');
      render(<BackupHealthOverview orgId="org-1" />);
      expect(await screen.findByText(/Could not load backup health/i)).toBeInTheDocument();
      expect(names()).toEqual([]);
      fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Last successful backup: Never' }));
      await waitFor(() => expect(names()).toHaveLength(fleet.length));
    });

    it('takes from the address only values that it knows', async () => {
      serveFleet();
      window.history.replaceState(null, '', '/backup#health.lastStatus=purple,failed&health.recency=someday');
      render(<BackupHealthOverview orgId="org-1" />);
      await waitFor(() => expect(names()).toEqual(['bad-1']));
      expect(asked().get('lastStatus')).toBe('failed');
      expect(asked().has('recency')).toBe(false);
    });
  });

  it('ignores a filter in the address that it does not know', async () => {
    window.history.replaceState(null, '', '/backup#health.state=purple&health.source=moon');
    render(<BackupHealthOverview orgId="org-1" />);
    await screen.findAllByText('SRV01');
    expect(String(fetchMock.mock.calls[0]![0])).not.toMatch(/health=|source=/);
  });

  /** A server with `total` rows that gives 200 at a time. */
  const serve = (total: number) => fetchMock.mockImplementation(async (url) => {
    const from = Number(new URLSearchParams(String(url).split('?')[1]).get('cursor') ?? 0);
    const to = Math.min(total, from + 200);
    return page(Array.from({ length: to - from }, (_, i) => `N${from + i + 1}`), to < total ? String(to) : null);
  });

  it('reads as many pages as the page in the address needs', async () => {
    serve(700);
    window.history.replaceState(null, '', '/backup#health.state=critical&health.page=9&health.size=50');
    render(<BackupHealthOverview orgId="org-1" />);
    await screen.findByTestId('backup-health-table-row-N401');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(hash()).toContain('health.page=9');
    // The next filter begins at its first page, with one read.
    fetchMock.mockClear();
    fireEvent.change(screen.getByTestId('backup-health-filter-health'), { target: { value: 'warning' } });
    await screen.findByTestId('backup-health-table-row-N1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reads ten pages at most and then shows the last one', async () => {
    serve(5000);
    window.history.replaceState(null, '', '/backup#health.page=90&health.size=50');
    render(<BackupHealthOverview orgId="org-1" />);
    await screen.findByTestId('backup-health-table-row-N2000');
    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect(hash()).toContain('health.page=40');
    expect(screen.queryByTestId('backup-health-empty')).toBeNull();
    expect(screen.queryByTestId('backup-health-error')).toBeNull();
  });

  describe('when the server refuses the list', () => {
    const refuse = () => fetchMock.mockResolvedValue(res({ error: 'Permission denied' }, false, 403));

    it('says that access is missing, and offers neither Retry nor filters', async () => {
      refuse();
      render(<BackupHealthOverview orgId="org-1" />);
      expect(await screen.findByTestId('backup-health-denied')).toBeInTheDocument();
      expect(screen.queryByTestId('backup-health-error')).toBeNull();
      expect(screen.queryByRole('combobox')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    });

    it('takes away the rows of a person whose access ended', async () => {
      respond({ nextCursor: 'c1' });
      render(<BackupHealthOverview orgId="org-1" />);
      expect(await screen.findAllByText('SRV01')).not.toHaveLength(0);
      refuse();
      fireEvent.click(screen.getByTestId('backup-health-load-more'));
      expect(await screen.findByTestId('backup-health-denied')).toBeInTheDocument();
      expect(screen.queryByText('SRV01')).toBeNull();
    });

    it('also when the page reads again by itself', async () => {
      respond({});
      const { rerender } = render(<BackupHealthOverview orgId="org-1" readAgain={1} />);
      expect(await screen.findAllByText('SRV01')).not.toHaveLength(0);
      refuse();
      rerender(<BackupHealthOverview orgId="org-1" readAgain={2} />);
      expect(await screen.findByTestId('backup-health-denied')).toBeInTheDocument();
      expect(screen.queryByText('SRV01')).toBeNull();
    });

    it('reads again for another organization', async () => {
      refuse();
      const { rerender } = render(<BackupHealthOverview orgId="org-1" />);
      await screen.findByTestId('backup-health-denied');
      respond({});
      rerender(<BackupHealthOverview orgId="org-2" />);
      expect(await screen.findAllByText('SRV01')).not.toHaveLength(0);
      expect(screen.queryByTestId('backup-health-denied')).toBeNull();
    });

    it('still says that the list could not be read after another failure', async () => {
      fetchMock.mockResolvedValue(res({}, false, 500));
      render(<BackupHealthOverview orgId="org-1" />);
      expect(await screen.findByTestId('backup-health-error')).toBeInTheDocument();
      expect(screen.queryByTestId('backup-health-denied')).toBeNull();
    });
  });
});
