/**
 * Report builder wave 2: the form offers only choices that change the report,
 * and the preview is the report's own first rows, asked for with the very
 * config that Save stores.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  ReportDeviceScopeField: () => <div data-testid="report-device-scope" />,
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;

type Body = Record<string, unknown> & { config: Record<string, unknown> };
const bodies = (url: string, method: string) =>
  fetchMock.mock.calls
    .filter(([u, init]) => u === url && (init as RequestInit | undefined)?.method === method)
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Body);
const previews = () => bodies('/reports/generate', 'POST');
const lastPreview = () => previews().at(-1)!;
const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ hostname: `pc-${i + 1}`, osType: 'linux' }));

let answer: () => Response;

beforeEach(() => {
  vi.clearAllMocks();
  useOrgStore.setState({ currentOrgId: 'org-1' });
  answer = () => json({ data: { rows: rows(5), rowCount: 37 } });
  fetchMock.mockImplementation(async (url) => (url === '/reports/generate' ? answer() : json({ data: { id: 'r-1' } })));
});
afterEach(() => useOrgStore.setState({ currentOrgId: null }));

const save = () => fireEvent.click(screen.getByTestId('report-builder-submit'));

describe('names of the report types', () => {
  it.each([
    ['device_inventory', 'Devices', 'One row per device: system, agent, hardware and last contact'],
    ['alert_summary', 'Alerts', 'One row per alert in the period, with counts per severity'],
    ['software_inventory', 'Software', 'One row per installed application per device'],
    ['compliance', 'Compliance', 'Which devices were in contact in the last 7 days. No policy is checked.'],
    ['performance', 'Performance', 'Average and highest CPU, memory and disk use per device in the period'],
  ])('%s is called %s', async (type, name, text) => {
    render(<ReportBuilder mode="create" />);
    const tile = await screen.findByTestId(`report-type-${type}`);
    expect(within(tile).getByText(name)).toBeInTheDocument();
    expect(within(tile).getByText(text)).toBeInTheDocument();
  });
});

describe('choices that change nothing are gone', () => {
  it('has no data source, filter rules, columns, grouping, chart or save as template', async () => {
    render(<ReportBuilder mode="create" />);
    await screen.findByTestId('report-builder-submit');
    for (const heading of ['Data source', 'Filters', 'Columns and fields', 'Grouping and aggregation', 'Chart type']) {
      expect(screen.queryByRole('heading', { name: heading })).toBeNull();
    }
    expect(screen.queryByRole('combobox', { name: 'Group by' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /template/i })).toBeNull();
  });

  it('takes one format, not several', async () => {
    render(<ReportBuilder mode="create" defaultValues={{ name: 'Fleet' }} />);
    fireEvent.click(await screen.findByTestId('report-format-csv'));
    expect(screen.getByTestId('report-format-csv')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('report-format-pdf')).toHaveAttribute('aria-pressed', 'false');
    save();
    await waitFor(() => expect(bodies('/reports', 'POST')).toHaveLength(1));
    expect(bodies('/reports', 'POST')[0]!.format).toBe('csv');
  });

  it('Excel says that it is sent by email as CSV when the report is scheduled, and only then', async () => {
    const { unmount } = render(<ReportBuilder mode="create" />);
    const tile = await screen.findByTestId('report-format-excel');
    expect(tile).toHaveTextContent('Sent by email as CSV');
    expect(screen.getByTestId('report-format-csv')).not.toHaveTextContent('Sent by email');
    // It is a fact to read, so it wraps instead of being cut.
    expect(within(tile).getByText('Sent by email as CSV').className).not.toMatch(/truncate/);
    unmount();
    render(<ReportBuilder mode="edit" reportId="r-1" reportOrgId="org-1" baseConfig={{}} defaultValues={{ name: 'R', schedule: 'one_time' }} />);
    expect(await screen.findByTestId('report-format-excel')).toHaveTextContent('Spreadsheet workbook');
    fireEvent.click(screen.getByRole('button', { name: 'Weekly' }));
    expect(screen.getByTestId('report-format-excel')).toHaveTextContent('Sent by email as CSV');
  });

  it('a stored report with several ticked formats opens on its real one', async () => {
    render(<ReportBuilder mode="edit" reportId="r-1" reportOrgId="org-1" baseConfig={{ exportFormats: ['csv', 'pdf'] }} defaultValues={{ name: 'R', format: 'excel' }} />);
    expect(await screen.findByTestId('report-format-excel')).toHaveAttribute('aria-pressed', 'true');
    for (const other of ['csv', 'pdf']) expect(screen.getByTestId(`report-format-${other}`)).toHaveAttribute('aria-pressed', 'false');
    save();
    await waitFor(() => expect(bodies('/reports/r-1', 'PUT')).toHaveLength(1));
    expect(bodies('/reports/r-1', 'PUT')[0]).toMatchObject({ format: 'excel', config: { exportFormats: ['csv', 'pdf'] } });
  });

  it('a new report stores only what the report or its delivery reads', async () => {
    render(<ReportBuilder mode="create" defaultValues={{ name: 'Fleet' }} />);
    await screen.findByTestId('report-builder-submit');
    save();
    await waitFor(() => expect(bodies('/reports', 'POST')).toHaveLength(1));
    expect(bodies('/reports', 'POST')[0]!.config).toEqual({
      schedule: { time: '09:00', day: 'monday', date: '1' },
      emailRecipients: [],
    });
  });
});

describe('period', () => {
  it.each(['alert_summary', 'performance'] as const)('a new %s report starts at 30 days and stores it', async (type) => {
    render(<ReportBuilder mode="create" defaultValues={{ name: 'R', type }} />);
    expect(await screen.findByTestId('report-date-range-preset')).toHaveValue('last_30_days');
    save();
    await waitFor(() => expect(bodies('/reports', 'POST')).toHaveLength(1));
    expect(bodies('/reports', 'POST')[0]!.config.dateRange).toEqual({ preset: 'last_30_days' });
  });

  it.each(['device_inventory', 'software_inventory', 'compliance'] as const)('%s has none', async (type) => {
    render(<ReportBuilder mode="create" defaultValues={{ name: 'R', type }} />);
    await screen.findByTestId('report-builder-submit');
    expect(screen.queryByTestId('report-date-range-preset')).toBeNull();
  });

  it('a stored report without one shows All time and keeps it so', async () => {
    render(<ReportBuilder mode="edit" reportId="r-1" reportOrgId="org-1" baseConfig={{}} defaultValues={{ name: 'R', type: 'alert_summary' }} />);
    const select = await screen.findByTestId('report-date-range-preset');
    expect(select).toHaveValue('all_time');
    expect(within(select).getByRole('option', { name: 'All time' })).toBeInTheDocument();
    save();
    await waitFor(() => expect(bodies('/reports/r-1', 'PUT')).toHaveLength(1));
    expect(bodies('/reports/r-1', 'PUT')[0]!.config).not.toHaveProperty('dateRange');
  });

  it('All time chosen on a report that had a period removes the period', async () => {
    const dateRange = { preset: 'last_7_days' };
    render(<ReportBuilder mode="edit" reportId="r-1" reportOrgId="org-1" baseConfig={{ dateRange }} defaultValues={{ name: 'R', type: 'performance', dateRange }} />);
    fireEvent.change(await screen.findByTestId('report-date-range-preset'), { target: { value: 'all_time' } });
    save();
    await waitFor(() => expect(bodies('/reports/r-1', 'PUT')).toHaveLength(1));
    expect(bodies('/reports/r-1', 'PUT')[0]!.config).not.toHaveProperty('dateRange');
  });

  it('sends stored explicit bounds unchanged, and shows them', async () => {
    const dateRange = { start: '2026-01-05T08:00:00.000Z', end: '2026-01-20T17:00:00.000Z' };
    render(<ReportBuilder mode="edit" reportId="r-1" reportOrgId="org-1" baseConfig={{ dateRange }} defaultValues={{ name: 'R', type: 'alert_summary', dateRange }} />);
    expect(await screen.findByTestId('report-date-range-preset')).toHaveValue('custom');
    expect(screen.getByTestId('report-date-range-start')).toHaveValue('2026-01-05');
    save();
    await waitFor(() => expect(bodies('/reports/r-1', 'PUT')).toHaveLength(1));
    expect(bodies('/reports/r-1', 'PUT')[0]!.config.dateRange).toEqual(dateRange);
  });

  it('custom dates need both ends in order, and the last day counts in full', async () => {
    render(<ReportBuilder mode="create" defaultValues={{ name: 'R', type: 'alert_summary' }} />);
    fireEvent.change(await screen.findByTestId('report-date-range-preset'), { target: { value: 'custom' } });
    expect(screen.getByTestId('report-builder-submit')).toBeDisabled();
    fireEvent.change(screen.getByTestId('report-date-range-start'), { target: { value: '2026-02-10' } });
    fireEvent.change(screen.getByTestId('report-date-range-end'), { target: { value: '2026-02-01' } });
    expect(screen.getByTestId('report-date-range-error')).toHaveTextContent('The start date must not be after the end date.');
    fireEvent.change(screen.getByTestId('report-date-range-end'), { target: { value: '2026-02-28' } });
    expect(screen.queryByTestId('report-date-range-error')).toBeNull();
    save();
    await waitFor(() => expect(bodies('/reports', 'POST')).toHaveLength(1));
    expect(bodies('/reports', 'POST')[0]!.config.dateRange).toEqual({
      preset: 'custom', start: '2026-02-10', end: '2026-02-28T23:59:59.999Z',
    });
  });
});

describe('live preview', () => {
  it("shows the report's own rows and columns, and how many rows the report has", async () => {
    answer = () => json({ data: {
      rows: [{ hostname: 'pc-1', lastSeenAt: '2026-02-09T16:22:00.000Z', cpuModel: null, isHeadless: true }],
      rowCount: 37,
    } });
    render(<ReportBuilder mode="create" />);
    const table = await screen.findByTestId('report-live-preview-table');
    expect(within(table).getAllByRole('columnheader').map((th) => th.textContent)).toEqual([
      'Hostname', 'Last Seen At', 'Cpu Model', 'Is Headless',
    ]);
    expect(within(table).getByText(formatDateTime('2026-02-09T16:22:00.000Z'))).toBeInTheDocument();
    expect(within(table).getByText('Yes')).toBeInTheDocument();
    expect(screen.getByTestId('report-live-preview-count')).toHaveTextContent(/^First 1 of 37 rows\.$/);
    expect(lastPreview().previewRows).toBe(5);
  });

  it('says "First 5 of 37 rows."', async () => {
    render(<ReportBuilder mode="create" />);
    expect(await screen.findByTestId('report-live-preview-count')).toHaveTextContent(/^First 5 of 37 rows\.$/);
  });

  it.each([['with', { rowCount: 37 }], ['without', {}]])('cuts the answer of an older server, which sends every row %s a row count, to 5', async (_name, counts) => {
    answer = () => json({ data: { rows: rows(37), ...counts } });
    render(<ReportBuilder mode="create" />);
    expect(await screen.findByTestId('report-live-preview-count')).toHaveTextContent('First 5 of 37 rows.');
    expect(within(screen.getByTestId('report-live-preview-table')).getAllByRole('row')).toHaveLength(6);
  });

  it.each([
    ['its size', { error: 'This report has too many rows.', code: 'report_too_many_rows' }, 'This report has too many rows.'],
    ['a missing device group', { error: 'report_group_unavailable', message: 'A device group of this report is gone.' }, 'A device group of this report is gone.'],
  ])("shows the server's refusal for %s in words, with Retry", async (_name, body, words) => {
    answer = () => json(body, 409);
    render(<ReportBuilder mode="create" />);
    const refusal = await screen.findByTestId('report-live-preview-error');
    expect(refusal).toHaveTextContent(words);
    expect(refusal).not.toHaveTextContent('report_');
    answer = () => json({ data: { rows: rows(2), rowCount: 2 } });
    fireEvent.click(screen.getByTestId('report-live-preview-error-retry'));
    expect(await screen.findByText('pc-2')).toBeInTheDocument();
  });

  it('never shows a bare error code', async () => {
    answer = () => json({ error: 'stored_artifact_only' }, 409);
    render(<ReportBuilder mode="create" />);
    expect(await screen.findByTestId('report-live-preview-error')).not.toHaveTextContent('stored_artifact_only');
  });

  it('says so when the preview is the whole report', async () => {
    answer = () => json({ data: { rows: rows(3), rowCount: 3 } });
    render(<ReportBuilder mode="create" />);
    expect(await screen.findByTestId('report-live-preview-count')).toHaveTextContent('The report has 3 rows');
  });

  it('sends exactly the config that Save stores, less the recipients', async () => {
    const stored = {
      dateRange: { preset: 'last_7_days' },
      filters: { severity: ['critical'] },
      filterConditions: [{ id: 'f', logic: 'and', field: 'severity', operator: 'is', value: 'low' }],
      schedule: { time: '06:30', day: 'friday', date: '3' },
      emailRecipients: ['a@example.test'],
    };
    render(
      <ReportBuilder
        mode="edit" reportId="r-1" reportOrgId="org-9" baseConfig={stored}
        defaultValues={{
          name: 'R', type: 'alert_summary', dateRange: stored.dateRange, filters: stored.filters, format: 'csv',
          scheduleTime: '06:30', scheduleDay: 'friday', scheduleDate: '3', emailRecipients: stored.emailRecipients,
        }}
      />,
    );
    await waitFor(() => expect(previews()).toHaveLength(1));
    save();
    await waitFor(() => expect(bodies('/reports/r-1', 'PUT')).toHaveLength(1));
    const put = bodies('/reports/r-1', 'PUT')[0]!;
    expect(put.config).toEqual(stored);
    const { emailRecipients: _recipients, ...previewed } = put.config;
    // The organization too: an older server does not know `reportId`.
    expect(lastPreview()).toEqual({ type: put.type, format: put.format, config: previewed, orgId: 'org-9', reportId: 'r-1', previewRows: 5 });
  });

  it('asks again when the period changes, not when the name does', async () => {
    render(<ReportBuilder mode="create" defaultValues={{ type: 'performance' }} />);
    await waitFor(() => expect(previews()).toHaveLength(1));
    fireEvent.change(screen.getByTestId('report-builder-name'), { target: { value: 'Renamed' } });
    await act(() => new Promise((resolve) => setTimeout(resolve, 400)));
    expect(previews()).toHaveLength(1);
    fireEvent.change(screen.getByTestId('report-date-range-preset'), { target: { value: 'last_90_days' } });
    await waitFor(() => expect(previews()).toHaveLength(2));
    expect(lastPreview().config.dateRange).toEqual({ preset: 'last_90_days' });
  });

  it('ignores a late answer to an earlier request', async () => {
    const answers: ((response: Response) => void)[] = [];
    fetchMock.mockImplementation((url) =>
      url === '/reports/generate' ? new Promise((resolve) => { answers.push(resolve); }) : Promise.resolve(json({ data: [] })));
    render(<ReportBuilder mode="create" defaultValues={{ type: 'performance' }} />);
    await waitFor(() => expect(answers).toHaveLength(1));
    fireEvent.change(screen.getByTestId('report-date-range-preset'), { target: { value: 'last_7_days' } });
    await waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => answers[1]!(json({ data: { rows: [{ hostname: 'new' }], rowCount: 1 } })));
    await act(async () => answers[0]!(json({ data: { rows: [{ hostname: 'old' }], rowCount: 1 } })));
    expect(screen.getByText('new')).toBeInTheDocument();
    expect(screen.queryByText('old')).toBeNull();
  });

  it('says when the report has no rows', async () => {
    answer = () => json({ data: { rows: [], rowCount: 0 } });
    render(<ReportBuilder mode="create" />);
    expect(await screen.findByTestId('report-live-preview-empty')).toHaveTextContent('This report has no rows');
  });

  it('shows a failed preview in place, with a retry that asks again', async () => {
    answer = () => json({ error: 'The database is busy' }, 503);
    render(<ReportBuilder mode="create" />);
    expect(await screen.findByTestId('report-live-preview-error')).toHaveTextContent('The database is busy');
    answer = () => json({ data: { rows: rows(2), rowCount: 2 } });
    fireEvent.click(screen.getByTestId('report-live-preview-error-retry'));
    expect(await screen.findByText('pc-2')).toBeInTheDocument();
  });
});

describe('fixed filters', () => {
  it("the Alert Summary template's severity reaches the report, and the form says so", async () => {
    render(
      <ReportBuilder
        mode="create"
        defaultValues={{ name: 'Alert Summary Report', type: 'alert_summary', dateRange: { preset: 'last_7_days' }, filters: { severity: ['critical', 'high'] } }}
      />,
    );
    expect(await screen.findByTestId('report-fixed-filters')).toHaveTextContent('Also limited to: severity critical, high');
    save();
    await waitFor(() => expect(bodies('/reports', 'POST')).toHaveLength(1));
    expect(bodies('/reports', 'POST')[0]!.config).toMatchObject({
      filters: { severity: ['critical', 'high'] }, dateRange: { preset: 'last_7_days' },
    });
  });

  it('are left behind when another report type is chosen', async () => {
    render(<ReportBuilder mode="create" defaultValues={{ name: 'R', type: 'alert_summary', filters: { severity: ['critical'] } }} />);
    fireEvent.click(await screen.findByTestId('report-type-device_inventory'));
    expect(screen.queryByTestId('report-fixed-filters')).toBeNull();
    save();
    await waitFor(() => expect(bodies('/reports', 'POST')).toHaveLength(1));
    expect(bodies('/reports', 'POST')[0]!.config).not.toHaveProperty('filters');
  });

  it('does not show a stored filter that the report type never reads', async () => {
    const filters = { severity: ['critical'], status: ['active'], osTypes: ['windows'] };
    render(<ReportBuilder mode="edit" reportId="r-1" reportOrgId="org-1" baseConfig={{ filters }} defaultValues={{ name: 'R', type: 'device_inventory', filters }} />);
    const line = await screen.findByTestId('report-fixed-filters');
    expect(line).toHaveTextContent('Also limited to: system Windows');
    expect(line).not.toHaveTextContent('critical');
    expect(line).not.toHaveTextContent('active');
  });
});

describe('rules that were never applied', () => {
  const stored = {
    filterConditions: [
      { id: 'a', logic: 'and', field: 'severity', operator: 'is', value: 'critical' },
      { id: 'b', logic: 'or', field: 'device', operator: 'contains', value: 'srv' },
    ],
    legacyFilters: { severity: ['high'] },
    dataSource: { severity: 'all', status: 'open' },
  };
  const renderStored = (config: Record<string, unknown> = stored) =>
    render(<ReportBuilder mode="edit" reportId="r-1" reportOrgId="org-1" baseConfig={config} defaultValues={{ name: 'R', type: 'alert_summary' }} />);

  it('are shown as text with what they did not do', async () => {
    renderStored();
    const notice = await screen.findByTestId('report-unapplied-rules');
    expect(notice).toHaveTextContent("This report's filter was never applied");
    expect(notice).toHaveTextContent('The preview used to show filtered rows, but the report has always contained every row. These rules were saved with it:');
    expect(within(notice).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Severity is critical', 'or Device contains srv', 'and Severity is high',
    ]);
    expect(notice).toHaveTextContent('A filter that works will come in a later version.');
    expect(notice).not.toHaveTextContent('every organization in the series');
  });

  it('are the ones that `unappliedReportRules` names, for every caller the same', async () => {
    // Read as the old preview did: both places of a severity are one list, and the data source of another tile says nothing.
    renderStored({ legacyFilters: { severity: ['critical', 'high'] }, dataSource: { severity: 'low', platform: 'windows' } });
    const items = within(await screen.findByTestId('report-unapplied-rules')).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual(['Severity is critical, high, low']);
  });

  it('show a number, and an operator that nobody knows any more as "is"', async () => {
    renderStored({ filterConditions: [
      { id: 'a', logic: 'and', field: 'severity', operator: 'gt', value: 90 }, { id: 'b', logic: 'and', field: 'device', operator: 'sounds_like', value: 'srv' },
    ] });
    const items = within(await screen.findByTestId('report-unapplied-rules')).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual(['Severity is greater than 90', 'and Device is srv']);
  });

  it('are not shown for a report that has a filter that works', async () => {
    renderStored({ ...stored, selection: { version: 1, filter: { operator: 'AND', conditions: [{ field: 'severity', operator: 'equals', value: 'critical' }] } } });
    await screen.findByTestId('report-builder-submit');
    expect(screen.queryByTestId('report-unapplied-rules')).toBeNull();
  });

  it('stay on the report when it is saved without a decision', async () => {
    renderStored();
    await screen.findByTestId('report-unapplied-rules');
    save();
    await waitFor(() => expect(bodies('/reports/r-1', 'PUT')).toHaveLength(1));
    expect(bodies('/reports/r-1', 'PUT')[0]!.config).toMatchObject(stored);
    expect(bodies('/reports/r-1', 'PUT')[0]!.config).not.toHaveProperty('filters');
  });

  it('go with the next save after Remove these rules', async () => {
    renderStored();
    fireEvent.click(await screen.findByTestId('report-unapplied-rules-remove'));
    expect(screen.getByTestId('report-unapplied-rules')).toHaveTextContent('The report stays as it is: every row.');
    expect(bodies('/reports/r-1', 'PUT')).toHaveLength(0);
    save();
    await waitFor(() => expect(bodies('/reports/r-1', 'PUT')).toHaveLength(1));
    for (const key of ['filterConditions', 'legacyFilters', 'dataSource']) {
      expect(bodies('/reports/r-1', 'PUT')[0]!.config).not.toHaveProperty(key);
    }
  });
});

describe('a report the builder does not make', () => {
  it('an Executive Summary has no preview and no type choice, and saves no builder keys', async () => {
    const stored = {
      builderType: 'activity', dataSource: { source: 'auth' }, columns: ['user'], filterConditions: [], groupBy: '',
      aggregation: { type: 'count' }, chartType: 'table', exportFormats: ['pdf'], saveTemplate: false,
      legacyFilters: {}, dateRange: { preset: 'last_90_days' }, sections: ['fleet'],
    };
    render(
      <ReportBuilder
        mode="edit" reportId="r-1" reportOrgId="org-1" baseConfig={stored}
        defaultValues={{ name: 'Exec', type: 'executive_summary', dateRange: stored.dateRange }}
      />,
    );
    await screen.findByTestId('report-builder-submit');
    expect(screen.queryByTestId('report-builder-live-preview')).toBeNull();
    expect(screen.queryByTestId('report-builder-generic-sections')).toBeNull();
    await act(() => new Promise((resolve) => setTimeout(resolve, 400)));
    expect(previews()).toHaveLength(0);
    save();
    await waitFor(() => expect(bodies('/reports/r-1', 'PUT')).toHaveLength(1));
    const put = bodies('/reports/r-1', 'PUT')[0]!;
    expect(put.type).toBe('executive_summary');
    expect(put.config).toEqual({
      dateRange: { preset: 'last_90_days' }, sections: ['fleet'],
      schedule: { time: '09:00', day: 'monday', date: '1' }, emailRecipients: [],
    });
  });
});

describe('leaving with unsaved edits (SF9)', () => {
  const setup = () => {
    const onCancel = vi.fn();
    render(<ReportBuilder mode="edit" reportId="r-1" reportOrgId="org-1" baseConfig={{}} defaultValues={{ name: 'R', type: 'device_inventory' }} onCancel={onCancel} onSubmit={vi.fn()} />);
    return onCancel;
  };
  const unloadBlocked = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it('Cancel leaves at once when nothing changed', async () => {
    const onCancel = setup();
    fireEvent.click(await screen.findByTestId('report-builder-cancel'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('Cancel asks first after an edit, and leaves only on Discard', async () => {
    const onCancel = setup();
    fireEvent.change(await screen.findByTestId('report-builder-name'), { target: { value: 'Changed' } });
    fireEvent.click(screen.getByTestId('report-builder-cancel'));
    expect(await screen.findByTestId('report-discard-dialog')).toBeInTheDocument();
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('report-discard-confirm'));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(unloadBlocked()).toBe(false);
  });

  it('is not dirty because the organizations, their default or the contacts arrive late', async () => {
    useOrgStore.setState({ currentOrgId: null, organizations: [], organizationsLoaded: false } as never);
    const { rerender } = render(<ReportBuilder mode="create" defaultValues={{ name: 'R' }} />);
    await screen.findByTestId('report-builder-name');
    act(() => useOrgStore.setState({
      organizations: ['a', 'b'].map((id) => ({ id: `org-${id}`, partnerId: 'p-1', name: id, status: 'active', createdAt: '' })),
      organizationsLoaded: true,
    } as never));
    rerender(<ReportBuilder mode="create" defaultOrgId="org-b" defaultValues={{ name: 'R' }} />);
    await waitFor(() => expect(previews()).not.toHaveLength(0));
    expect(lastPreview().orgId).toBe('org-b');
    expect(unloadBlocked()).toBe(false);
    useOrgStore.setState({ organizations: [], organizationsLoaded: true } as never);
  });

  it('closing the page is guarded while there are edits, and not after a save', async () => {
    setup();
    await screen.findByTestId('report-builder-name');
    expect(unloadBlocked()).toBe(false);
    fireEvent.change(screen.getByTestId('report-builder-name'), { target: { value: 'Changed' } });
    expect(unloadBlocked()).toBe(true);
    fireEvent.change(screen.getByTestId('report-builder-name'), { target: { value: 'R' } });
    expect(unloadBlocked()).toBe(false);
    fireEvent.change(screen.getByTestId('report-builder-name'), { target: { value: 'Changed' } });
    save();
    await waitFor(() => expect(unloadBlocked()).toBe(false));
  });
});
