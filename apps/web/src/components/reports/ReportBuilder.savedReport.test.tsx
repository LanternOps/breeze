/**
 * Editing a saved report: what a save and a preview send for the stored shapes
 * that other writers (the assistant, scripts) leave behind, and what the form
 * says about them.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ReportBuilder from './ReportBuilder';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { formatDateTime } from '@/lib/dateTimeFormat';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) => selector({}),
    { getState: () => ({}) },
  ),
}));
vi.mock('./ReportDeviceScopeField', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./ReportDeviceScopeField')>()),
  ReportDeviceScopeField: () => null,
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
type Body = Record<string, unknown> & { config: Record<string, unknown> };
const calls = (url: string) => fetchMock.mock.calls.filter(([u]) => u === url);
const bodies = (url: string) => calls(url).map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Body);
const puts = () => bodies('/reports/r-1');
const previews = () => bodies('/reports/generate');

let preview: Record<string, unknown>;
beforeEach(() => {
  vi.clearAllMocks();
  useOrgStore.setState({ currentOrgId: 'org-1' });
  preview = { data: { rows: [{ hostname: 'pc-1' }], rowCount: 1 } };
  fetchMock.mockImplementation(async (url) => (url === '/reports/generate' ? json(preview) : json({ data: [] })));
});
afterEach(() => useOrgStore.setState({ currentOrgId: null }));

function edit(type: string, config: Record<string, unknown>) {
  return render(
    <ReportBuilder
      mode="edit" reportId="r-1" reportOrgId="org-1" baseConfig={config}
      defaultValues={{ name: 'R', type: type as never, schedule: 'one_time', dateRange: config.dateRange as never, filters: config.filters as never }}
    />,
  );
}
const save = () => fireEvent.click(screen.getByTestId('report-builder-submit'));
const addRecipient = (address: string) => {
  const input = screen.getByPlaceholderText(/@/);
  fireEvent.change(input, { target: { value: address } });
  fireEvent.keyDown(input, { key: 'Enter' });
};

describe('a stored period that means all time', () => {
  it.each([
    ['null', null], ['all_time', { preset: 'all_time' }], ['custom without dates', { preset: 'custom' }], ['an unknown preset', { preset: 'last_year' }],
  ])('%s is left out of the save and of the preview when only a recipient changes', async (_name, dateRange) => {
    edit('alert_summary', { dateRange });
    expect(await screen.findByTestId('report-date-range-preset')).toHaveValue('all_time');
    addRecipient('ops@example.com');
    save();
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]!.config).toMatchObject({ emailRecipients: ['ops@example.com'] });
    expect(puts()[0]!.config).not.toHaveProperty('dateRange');
    await waitFor(() => expect(previews().length).toBeGreaterThan(0));
    for (const body of previews()) expect(body.config).not.toHaveProperty('dateRange');
  });

  it('keeps the date of a period that names one end, without the part the API refuses', async () => {
    edit('alert_summary', { dateRange: { preset: 'all_time', start: '2026-01-05', end: null } });
    await screen.findByTestId('report-date-range-preset');
    save();
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]!.config.dateRange).toEqual({ start: '2026-01-05' });
  });

  it('a performance report without a period says which days it covers', async () => {
    edit('performance', {});
    expect(await screen.findByTestId('report-date-range-default-days')).toHaveTextContent('30 days');
  });
});

describe('the preview of a saved report', () => {
  it('names the report, so that the stored sites apply', async () => {
    edit('device_inventory', {});
    await waitFor(() => expect(previews()).toHaveLength(1));
    expect(previews()[0]).toMatchObject({ reportId: 'r-1', previewRows: 5 });
    await screen.findByTestId('report-live-preview-table');
    expect(screen.queryByTestId('report-live-preview-scope')).toBeNull();
  });

  it('says in one sentence when the stored sites are not those of the viewer, also without rows', async () => {
    preview = { storedScopeDiffers: true, data: { rows: [], rowCount: 0 } };
    edit('device_inventory', {});
    expect(await screen.findByTestId('report-live-preview-scope')).toHaveTextContent(
      'This report was saved with its own set of sites, which is not the same as the sites you can see; the preview uses the saved sites.',
    );
  });

  it('a new report names none', async () => {
    render(<ReportBuilder mode="create" />);
    await waitFor(() => expect(previews()).toHaveLength(1));
    expect(previews()[0]).not.toHaveProperty('reportId');
  });

  it('a request that a newer one replaces is cancelled, and so is the last one on leaving', async () => {
    fetchMock.mockImplementation((url) => (url === '/reports/generate' ? new Promise(() => {}) : Promise.resolve(json({ data: [] }))));
    const { unmount } = edit('alert_summary', {});
    await waitFor(() => expect(previews()).toHaveLength(1));
    const signal = (n: number) => (calls('/reports/generate')[n]![1] as RequestInit).signal!;
    expect(signal(0).aborted).toBe(false);
    fireEvent.change(screen.getByTestId('report-date-range-preset'), { target: { value: 'last_7_days' } });
    await waitFor(() => expect(previews()).toHaveLength(2));
    expect(signal(0).aborted).toBe(true);
    expect(signal(1).aborted).toBe(false);
    unmount();
    expect(signal(1).aborted).toBe(true);
  });
});

describe('hand-entered assets left out of a device report', () => {
  it('stay left out after a save, and the form says so', async () => {
    edit('device_inventory', { filters: { includeManualAssets: false, osTypes: null } });
    expect(await screen.findByTestId('report-fixed-filters')).toHaveTextContent('Also limited to: devices with the agent, without assets entered by hand');
    save();
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]!.config.filters).toEqual({ includeManualAssets: false });
  });

  it('are not named when nothing is left out or the type has none', async () => {
    const { unmount } = edit('device_inventory', { filters: { includeManualAssets: true } });
    await screen.findByTestId('report-builder-submit');
    expect(screen.queryByTestId('report-fixed-filters')).toBeNull();
    unmount();
    edit('compliance', { filters: { includeManualAssets: false } });
    await screen.findByTestId('report-builder-submit');
    expect(screen.queryByTestId('report-fixed-filters')).toBeNull();
  });

  it('a copy of such a report leaves them out too', async () => {
    render(<ReportBuilder mode="create" defaultValues={{ name: 'Copy', type: 'device_inventory', filters: { includeManualAssets: false } }} />);
    await screen.findByTestId('report-fixed-filters');
    save();
    await waitFor(() => expect(bodies('/reports')).toHaveLength(1));
    expect(bodies('/reports')[0]!.config.filters).toEqual({ includeManualAssets: false });
  });
});

describe('a site filter of a software report', () => {
  it('is named, and a copy keeps it', async () => {
    const filters = { siteIds: ['11111111-1111-4111-8111-111111111111'] };
    render(<ReportBuilder mode="create" defaultValues={{ name: 'Copy', type: 'software_inventory', filters }} />);
    expect(await screen.findByTestId('report-fixed-filters')).toHaveTextContent('Also limited to: 1 chosen site');
    save();
    await waitFor(() => expect(bodies('/reports')).toHaveLength(1));
    expect(bodies('/reports')[0]!.config.filters).toEqual(filters);
  });
});

describe('what the form says about custom dates', () => {
  const note = () => screen.getByTestId('report-date-range-zone');

  it('dates chosen here are whole days in UTC', async () => {
    edit('alert_summary', {});
    fireEvent.change(await screen.findByTestId('report-date-range-preset'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByTestId('report-date-range-start'), { target: { value: '2026-02-01' } });
    fireEvent.change(screen.getByTestId('report-date-range-end'), { target: { value: '2026-02-28' } });
    expect(note()).toHaveTextContent('Dates are whole days in UTC.');
  });

  it.each([
    ['a last day that ends as it starts', { start: '2026-01-05', end: '2026-01-20' }, '2026-01-05T00:00:00Z', '2026-01-20T00:00:00Z'],
    ['hours', { start: '2026-01-05T08:00:00.000Z', end: '2026-01-20T17:00:00.000Z' }, '2026-01-05T08:00:00Z', '2026-01-20T17:00:00Z'],
    ['another time zone', { start: '2026-01-05T00:00:00+02:00', end: '2026-01-20T23:59:59.999Z' }, '2026-01-04T22:00:00Z', '2026-01-20T23:59:59Z'],
  ])('stored bounds with %s are named exactly', async (_name, dateRange, start, end) => {
    edit('alert_summary', { dateRange });
    await screen.findByTestId('report-date-range-start');
    expect(note()).toHaveTextContent(formatDateTime(start, { timeZone: 'UTC' }));
    expect(note()).toHaveTextContent(formatDateTime(end, { timeZone: 'UTC' }));
    expect(note()).not.toHaveTextContent('whole days');
    expect(screen.getByTestId('report-date-range-start')).toHaveValue(start.slice(0, 10));
  });

  it('is not shown for a rolling period', async () => {
    edit('alert_summary', { dateRange: { preset: 'last_7_days' } });
    await screen.findByTestId('report-date-range-preset');
    expect(screen.queryByTestId('report-date-range-zone')).toBeNull();
    await act(async () => {});
  });
});
