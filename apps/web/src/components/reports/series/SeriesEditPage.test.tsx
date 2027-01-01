import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) => selector({ user: { canManagePartnerWide: true } }),
    { getState: () => ({}) },
  ),
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', partnerId: 'p-1', orgId: null } }),
}));
const showToast = vi.fn();
vi.mock('../../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));
const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...a: unknown[]) => navigateTo(...a) }));

import SeriesEditPage from './SeriesEditPage';
import { useOrgStore } from '../../../stores/orgStore';

const DETAIL = {
  series: {
    id: 's-1', name: 'Monthly health', type: 'device_inventory', format: 'pdf', schedule: 'monthly',
    config: { schedule: { time: '07:30', day: 'monday', date: '1' } }, targetMode: 'all',
    recipientRule: { primaryContact: true, roles: [] }, internalCc: [], revision: 3, enabled: true,
    ownerUserId: 'u-1', createdAt: '', updatedAt: '',
  },
  targets: [],
  orgs: [],
};
const res = (payload: unknown, status = 200) =>
  Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(payload) });
const callsTo = (url: string, method: string) =>
  fetchWithAuth.mock.calls.filter(([u, i]) => u === url && (i as { method?: string } | undefined)?.method === method);

function routes(overrides: Record<string, () => Promise<unknown>> = {}) {
  fetchWithAuth.mockImplementation((url: string, init?: { method?: string }) => {
    const key = `${init?.method ?? 'GET'} ${url}`;
    if (overrides[key]) return overrides[key]!();
    if (key === 'GET /reports/series/s-1') return res(DETAIL);
    if (key === 'PATCH /reports/series/s-1') return res(DETAIL);
    if (key === 'PUT /reports/series/s-1/targets') return res(DETAIL);
    if (url === '/reports/series/recipients/preview') return res({ totalCustomerRecipients: 0, orgCount: 0, orgsWithoutCustomerRecipient: [] });
    return res({ data: { rows: [] } });
  });
}

describe('SeriesEditPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useOrgStore.setState({
      currentOrgId: null,
      organizations: [
        { id: 'o-1', partnerId: 'p-1', name: 'Acme', status: 'active', createdAt: '' },
        { id: 'o-2', partnerId: 'p-1', name: 'Birch', status: 'active', createdAt: '' },
      ],
    });
  });

  it('keeps a missing period, an unlisted group and the old rules through a save, and previews the same config', async () => {
    const config = {
      schedule: { time: '07:30', day: 'monday', date: '1' },
      filters: { groupIds: ['11111111-1111-4111-8111-111111111111'] },
      filterConditions: [{ id: 'f', logic: 'and', field: 'os', operator: 'is', value: 'Windows' }],
      legacyFilters: { severity: ['high'] },
    };
    routes({ 'GET /reports/series/s-1': () => res({ ...DETAIL, series: { ...DETAIL.series, config } }) });
    const user = userEvent.setup();
    render(<SeriesEditPage seriesId="s-1" />);
    expect(await screen.findByTestId('report-unapplied-rules')).toHaveTextContent('This applies to every organization in the series.');
    await waitFor(() => expect(callsTo('/reports/generate', 'POST')).not.toHaveLength(0));
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(callsTo('/reports/series/s-1', 'PATCH')).toHaveLength(1));
    const bodyOf = (call: unknown[]) => JSON.parse((call[1] as { body: string }).body) as { config: Record<string, unknown> };
    expect(bodyOf(callsTo('/reports/series/s-1', 'PATCH')[0]!).config).toEqual(config);
    expect(bodyOf(callsTo('/reports/generate', 'POST').at(-1)!).config).toEqual(config);
  });

  it.each([
    { preset: 'last_90_days' }, { preset: 'custom', start: '2026-01-05', end: '2026-01-20T23:59:59.999Z' }, { start: '2026-01-05T08:00:00.000Z' },
  ])('keeps the stored period %j of an alert series', async (dateRange) => {
    const config = { ...DETAIL.series.config, dateRange, columns: ['severity'], groupBy: 'status', filters: { severity: ['critical'] } };
    routes({ 'GET /reports/series/s-1': () => res({ ...DETAIL, series: { ...DETAIL.series, type: 'alert_summary', config } }) });
    render(<SeriesEditPage seriesId="s-1" />);
    await userEvent.setup().click(await screen.findByTestId('report-builder-submit'));
    await waitFor(() => expect(callsTo('/reports/series/s-1', 'PATCH')).toHaveLength(1));
    expect(JSON.parse((callsTo('/reports/series/s-1', 'PATCH')[0]![1] as { body: string }).body).config).toEqual(config);
  });

  it('refuses a series whose period ends before it starts', async () => {
    const config = { ...DETAIL.series.config };
    routes({ 'GET /reports/series/s-1': () => res({ ...DETAIL, series: { ...DETAIL.series, type: 'alert_summary', config } }) });
    render(<SeriesEditPage seriesId="s-1" />);
    fireEvent.change(await screen.findByTestId('report-date-range-preset'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByTestId('report-date-range-start'), { target: { value: '2026-02-10' } });
    fireEvent.change(screen.getByTestId('report-date-range-end'), { target: { value: '2026-02-01' } });
    expect(screen.getByTestId('report-date-range-error')).toBeInTheDocument();
    expect(screen.getByTestId('report-builder-submit')).toBeDisabled();
  });

  it('keeps an alert series without a period at all time', async () => {
    routes({ 'GET /reports/series/s-1': () => res({ ...DETAIL, series: { ...DETAIL.series, type: 'alert_summary' } }) });
    const user = userEvent.setup();
    render(<SeriesEditPage seriesId="s-1" />);
    expect(await screen.findByTestId('report-date-range-preset')).toHaveValue('all_time');
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(callsTo('/reports/series/s-1', 'PATCH')).toHaveLength(1));
    const body = JSON.parse((callsTo('/reports/series/s-1', 'PATCH')[0]![1] as { body: string }).body);
    expect(body.config).not.toHaveProperty('dateRange');
  });

  it('saves shared fields with PATCH only when the targets did not change', async () => {
    routes();
    const user = userEvent.setup();
    render(<SeriesEditPage seriesId="s-1" />);
    expect(await screen.findByDisplayValue('Monthly health')).toBeInTheDocument();
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(callsTo('/reports/series/s-1', 'PATCH')).toHaveLength(1));
    const body = JSON.parse((callsTo('/reports/series/s-1', 'PATCH')[0]![1] as { body: string }).body);
    expect(body).toMatchObject({ name: 'Monthly health', format: 'pdf', schedule: 'monthly' });
    expect(body).not.toHaveProperty('type');
    expect(body.config.schedule).toMatchObject({ time: '07:30' });
    expect(callsTo('/reports/series/s-1/targets', 'PUT')).toHaveLength(0);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/reports#series/s-1'));
  });

  it('replaces the targets after the PATCH when an org is excluded', async () => {
    routes();
    const user = userEvent.setup();
    render(<SeriesEditPage seriesId="s-1" />);
    await user.click(await screen.findByTestId('series-target-org-o-2'));
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(callsTo('/reports/series/s-1/targets', 'PUT')).toHaveLength(1));
    expect(JSON.parse((callsTo('/reports/series/s-1/targets', 'PUT')[0]![1] as { body: string }).body))
      .toEqual({ targetMode: 'all', orgIds: ['o-2'] });
  });

  // Review Focus 4.
  it('stays on the page when the targets update fails after the settings saved', async () => {
    routes({ 'PUT /reports/series/s-1/targets': () => res({ error: 'boom' }, 500) });
    const user = userEvent.setup();
    render(<SeriesEditPage seriesId="s-1" />);
    await user.click(await screen.findByTestId('series-target-org-o-2'));
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(navigateTo).not.toHaveBeenCalled();
    expect(screen.getByTestId('report-builder-submit')).not.toBeDisabled();
  });

  it('sends the organizations again after a lost answer, also when the choice is back to what was loaded', async () => {
    let lost = true;
    routes({ 'PUT /reports/series/s-1/targets': () => (lost ? Promise.reject(new TypeError('Failed to fetch')) : res(DETAIL)) });
    const user = userEvent.setup();
    render(<SeriesEditPage seriesId="s-1" />);
    await user.click(await screen.findByTestId('series-target-org-o-2'));
    await user.click(screen.getByTestId('report-builder-submit'));
    await screen.findByTestId('report-builder-error');
    lost = false;
    await user.click(screen.getByTestId('series-target-org-o-2'));
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/reports#series/s-1'));
    const puts = callsTo('/reports/series/s-1/targets', 'PUT');
    expect(puts).toHaveLength(2);
    expect(JSON.parse((puts[1]![1] as { body: string }).body)).toEqual({ targetMode: 'all', orgIds: [] });
  });

  it('shows a stored day that is a number, and keeps it', async () => {
    const config = { schedule: { time: '07:30', date: 31 } };
    routes({ 'GET /reports/series/s-1': () => res({ ...DETAIL, series: { ...DETAIL.series, config } }) });
    render(<SeriesEditPage seriesId="s-1" />);
    expect(await screen.findByLabelText('Day of month')).toHaveDisplayValue('Last day of the month');
  });

  it('says saved only once the organizations are saved too', async () => {
    let answerTargets: (value: unknown) => void = () => {};
    routes({ 'PUT /reports/series/s-1/targets': () => new Promise((resolve) => { answerTargets = resolve; }) });
    const user = userEvent.setup();
    render(<SeriesEditPage seriesId="s-1" />);
    await user.click(await screen.findByTestId('series-target-org-o-2'));
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(callsTo('/reports/series/s-1/targets', 'PUT')).toHaveLength(1));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    answerTargets(await res(DETAIL));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    expect(showToast.mock.calls.filter(([toast]) => toast.type === 'success')).toHaveLength(1);
  });

  it('names the organizations as the part that failed, and saves only them on the next try', async () => {
    let fail = true;
    routes({ 'PUT /reports/series/s-1/targets': () => (fail ? res({ error: 'boom' }, 500) : res(DETAIL)) });
    const user = userEvent.setup();
    render(<SeriesEditPage seriesId="s-1" />);
    await user.click(await screen.findByTestId('series-target-org-o-2'));
    await user.click(screen.getByTestId('report-builder-submit'));
    expect(await screen.findByText(/The settings were saved, but the organizations covered were not updated/)).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/reports#series/s-1'));
    expect(callsTo('/reports/series/s-1', 'PATCH')).toHaveLength(1);
    expect(callsTo('/reports/series/s-1/targets', 'PUT')).toHaveLength(2);
  });

  it('saves the settings again when they changed after the organizations failed', async () => {
    let fail = true;
    routes({ 'PUT /reports/series/s-1/targets': () => (fail ? res({ error: 'boom' }, 500) : res(DETAIL)) });
    const user = userEvent.setup();
    render(<SeriesEditPage seriesId="s-1" />);
    await user.click(await screen.findByTestId('series-target-org-o-2'));
    await user.click(screen.getByTestId('report-builder-submit'));
    await screen.findByText(/The settings were saved, but/);
    fail = false;
    await user.type(screen.getByTestId('report-builder-name'), ' 2');
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    expect(callsTo('/reports/series/s-1', 'PATCH')).toHaveLength(2);
  });

  const ORG = {
    orgId: 'o-1', orgName: 'Acme', state: 'active', childReportId: 'r-1',
    lastRun: { id: 'run-1', status: 'completed', completedAt: '2026-03-01T09:00:00Z', deliveryStatus: 'sent', recipientCount: 2 },
  };

  it('shows each organization with its state, a way to it, and Run now', async () => {
    routes({
      'GET /reports/series/s-1': () => res({ ...DETAIL, orgs: [ORG, { orgId: 'o-2', orgName: 'Birch', state: 'blocked_no_recipients', childReportId: 'r-2', lastRun: null }] }),
      'POST /reports/r-1/generate': () => res({ id: 'run-2' }),
    });
    const user = userEvent.setup();
    render(<SeriesEditPage seriesId="s-1" />);
    const row = await screen.findByTestId('series-org-row-o-1');
    expect(within(row).getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/o-1');
    expect(screen.getByTestId('series-org-row-o-2')).toHaveTextContent('No customer recipient');
    // The form below chooses the organizations, so the table does not change them too.
    expect(screen.queryByTestId('series-org-exclude-o-1')).toBeNull();
    expect(screen.queryByTestId('series-org-detach-o-1')).toBeNull();
    await user.type(screen.getByTestId('report-builder-name'), ' draft');
    await user.click(within(row).getByTestId('series-org-run-o-1'));
    await waitFor(() => expect(callsTo('/reports/r-1/generate', 'POST')).toHaveLength(1));
    await waitFor(() => expect(callsTo('/reports/series/s-1', 'PATCH')).toHaveLength(0));
    // The table is read again; the typed name stays.
    await waitFor(() => expect(fetchWithAuth.mock.calls.filter(([url]) => url === '/reports/series/s-1')).toHaveLength(2));
    expect(screen.getByTestId('report-builder-name')).toHaveValue('Monthly health draft');
  });

  it('shows not-found for a deleted series', async () => {
    routes({ 'GET /reports/series/s-1': () => res({ error: 'series_not_found' }, 404) });
    render(<SeriesEditPage seriesId="s-1" />);
    expect(await screen.findByTestId('series-edit-not-found')).toBeInTheDocument();
  });
});
