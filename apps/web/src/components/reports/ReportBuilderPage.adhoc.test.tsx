import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { showToast } from '../shared/Toast';
import ReportBuilderPage from './ReportBuilderPage';
import ReportBuilder from './ReportBuilder';
import { fetchWithAuth } from '../../stores/auth';
import { exportReport } from './reportExport';
import { navigateTo } from '@/lib/navigation';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) => selector({}),
    { getState: () => ({}) },
  ),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./reportExport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./reportExport')>()),
  exportReport: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = 200) =>
  ({ ok, status, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const generateCalls = () => fetchMock.mock.calls.filter(([url]) => url === '/reports/generate');
const savedReportWrites = () =>
  fetchMock.mock.calls.filter(
    ([url, init]) => url === '/reports' && (init as RequestInit | undefined)?.method === 'POST',
  );

const generated = {
  type: 'device_inventory',
  format: 'pdf',
  generatedAt: '2026-12-05T00:00:00Z',
  data: { rows: [{ hostname: 'adhoc-host-1' }] },
};

beforeEach(() => {
  vi.clearAllMocks();
  useOrgStore.setState({ currentOrgId: 'org-a', organizations: [], organizationsLoaded: true, error: null });
  fetchMock.mockResolvedValue(json(generated));
});

// #11618: the Ad-hoc Report entry point must produce a one-off report, not a
// saved weekly schedule.
describe('ad-hoc report (#11618)', () => {
  it('the way back to the reports has a name', () => {
    render(<ReportBuilderPage />);
    expect(screen.getByRole('link', { name: 'Back to Reports' })).toHaveAttribute('href', '/reports');
  });

  it('ReportBuilder adhoc submit generates once for the org, writes no saved report, and hands the result to onSubmit', async () => {
    const onSubmit = vi.fn();
    render(<ReportBuilder mode="adhoc" onSubmit={onSubmit} />);

    fireEvent.click(await screen.findByTestId('report-builder-submit'));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(generateCalls()).toHaveLength(1);
    expect(JSON.parse(String((generateCalls()[0]![1] as RequestInit).body))).toMatchObject({ orgId: 'org-a' });
    expect(savedReportWrites()).toHaveLength(0);
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({ data: { rows: [{ hostname: 'adhoc-host-1' }] } });
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('ReportBuilderPage shows the generated rows from a single request and offers no schedule or Save', async () => {
    render(<ReportBuilderPage />);

    expect(screen.queryByRole('button', { name: /save report/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /weekly/i })).toBeNull();

    fireEvent.click(await screen.findByTestId('report-builder-submit'));

    expect(await screen.findByText('adhoc-host-1')).toBeInTheDocument();
    expect(generateCalls()).toHaveLength(1);
    expect(savedReportWrites()).toHaveLength(0);
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('ReportBuilderPage gives the builder the full page width, not half of a two-column split (#13685)', () => {
    // jsdom has no layout: assert the markup.
    render(<ReportBuilderPage />);
    const builderCard = screen.getByTestId('report-builder-submit').closest('form')!.closest('.rounded-lg.border');
    expect(builderCard).not.toBeNull();
    expect(builderCard?.parentElement?.className ?? '').not.toMatch(/\bgrid-cols-2\b/);
  });

  it('a wide preview table cannot push the form past the edge of a phone', async () => {
    // jsdom has no layout: assert the markup. `grid-cols-1` is minmax(0, 1fr); a bare `grid` grows to its widest card.
    fetchMock.mockImplementation(async () => json({ type: 'device_inventory', format: 'csv', generatedAt: '2026-01-05T08:00:00Z', data: { rows: [{ hostname: 'pc-1' }], rowCount: 1 } }));
    render(<ReportBuilderPage />);
    const builderCard = screen.getByTestId('report-builder-submit').closest('form')!.closest('.rounded-lg.border');
    expect(builderCard?.parentElement).toHaveClass('grid-cols-1');
    fireEvent.click(screen.getByTestId('report-builder-preview'));
    const exportButton = await screen.findByRole('button', { name: /^csv$/i });
    expect(exportButton.closest('.justify-between')).toHaveClass('flex-wrap');
  });

  it('ReportBuilderPage keeps the page column at the page width when the result table is wider (#13796)', async () => {
    // jsdom has no layout: assert the markup. An implicit grid column grows to
    // its widest item, so a wide result table stretched the builder card too.
    // `grid-cols-1` is `minmax(0, 1fr)`: the table scrolls inside its own card.
    render(<ReportBuilderPage />);
    fireEvent.click(await screen.findByTestId('report-builder-submit'));

    const table = (await screen.findByText('adhoc-host-1')).closest('table');
    expect(table?.parentElement).toHaveClass('overflow-x-auto');

    const builderCard = screen.getByTestId('report-builder-submit').closest('form')!.closest('.rounded-lg.border');
    const pageGrid = builderCard?.parentElement;
    expect(pageGrid).toContainElement(table);
    expect(pageGrid).toHaveClass('grid', 'grid-cols-1');
  });

  it('ReportBuilderPage surfaces a failed generate as an error, not a silent no-op', async () => {
    fetchMock.mockResolvedValue(json({ error: 'boom' }, false, 500));
    render(<ReportBuilderPage />);

    fireEvent.click(await screen.findByTestId('report-builder-submit'));

    await waitFor(() => expect(generateCalls()).toHaveLength(1));
    expect(screen.queryByText('adhoc-host-1')).toBeNull();
  });
});

describe('ad-hoc Preview, Refresh and Generate ask for one and the same report', () => {
  const bodies = () =>
    generateCalls().map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
  const manyRows = (n: number) =>
    json({ type: 'device_inventory', format: 'pdf', generatedAt: '2026-10-05T00:00:00Z', data: { rows: Array.from({ length: n }, (_, i) => ({ hostname: `h-${i}` })), rowCount: 120 } });

  it('sends the same config and org three times; Preview only asks for fewer rows', async () => {
    fetchMock.mockImplementation(async (url, init) =>
      url === '/reports/generate'
        ? manyRows(JSON.parse(String((init as RequestInit).body)).previewRows ?? 120)
        : json({ data: [] }));
    render(<ReportBuilderPage />);
    fireEvent.click(await screen.findByTestId('report-type-performance'));
    fireEvent.change(screen.getByTestId('report-date-range-preset'), { target: { value: 'last_7_days' } });
    expect(screen.queryByTestId('report-builder-live-preview')).toBeNull();

    fireEvent.click(screen.getByTestId('report-builder-preview'));
    expect(await screen.findByTestId('report-preview-partial')).toHaveTextContent('First 50 of 120 rows.');
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(bodies()).toHaveLength(2));
    await screen.findByTestId('report-preview-partial');
    fireEvent.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(bodies()).toHaveLength(3));
    await waitFor(() => expect(screen.queryByTestId('report-preview-partial')).toBeNull());

    const generate = { type: 'performance', config: { dateRange: { preset: 'last_7_days' } }, format: 'pdf', orgId: 'org-a' };
    expect(bodies()).toEqual([{ ...generate, previewRows: 50 }, { ...generate, previewRows: 50 }, generate]);

    // Refresh after Generate brings the whole report again.
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(bodies()).toHaveLength(4));
    expect(bodies()[3]).toEqual(generate);
  });

  it('asks for no name: the page saves nothing', async () => {
    render(<ReportBuilderPage />);
    await screen.findByTestId('report-builder-submit');
    expect(screen.queryByTestId('report-builder-name')).toBeNull();
  });

  it('a slow preview does not replace the full report generated after it', async () => {
    let answerPreview: (response: Response) => void = () => {};
    fetchMock.mockImplementation((url, init) => {
      if (url !== '/reports/generate') return Promise.resolve(json({ data: [] }));
      return JSON.parse(String((init as RequestInit).body)).previewRows
        ? new Promise((resolve) => { answerPreview = resolve; })
        : Promise.resolve(manyRows(120));
    });
    render(<ReportBuilderPage />);
    fireEvent.click(await screen.findByTestId('report-builder-preview'));
    fireEvent.click(screen.getByTestId('report-builder-submit'));
    expect(await screen.findByText('h-0')).toBeInTheDocument();
    answerPreview(manyRows(50));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId('report-preview-partial')).toBeNull();
    expect(screen.getByText('h-0')).toBeInTheDocument();
  });

  it('a partner with several organizations previews the one that is chosen', async () => {
    useOrgStore.setState({
      currentOrgId: null,
      organizations: [
        { id: 'org-a', partnerId: 'p-1', name: 'Alpha', status: 'active', createdAt: '' },
        { id: 'org-b', partnerId: 'p-1', name: 'Beta', status: 'active', createdAt: '' },
      ],
    } as never);
    render(<ReportBuilderPage />);
    fireEvent.click(await screen.findByTestId('report-builder-preview'));
    expect(await screen.findByText('Choose an organization to see a live preview.')).toBeInTheDocument();
    expect(bodies()).toHaveLength(0);

    const picker = screen.getByTestId('report-org-picker');
    fireEvent.change(picker.matches('select') ? picker : picker.querySelector('select')!, { target: { value: 'org-b' } });
    fireEvent.click(screen.getByTestId('report-builder-preview'));
    await waitFor(() => expect(bodies()).toHaveLength(1));
    expect(bodies()[0]).toMatchObject({ orgId: 'org-b', previewRows: 50 });
  });
});

describe('an ad-hoc result belongs to the choices on the page', () => {
  const twoOrgs = () => useOrgStore.setState({
    currentOrgId: null,
    organizations: [
      { id: 'org-a', partnerId: 'p-1', name: 'Alpha', status: 'active', createdAt: '' },
      { id: 'org-b', partnerId: 'p-1', name: 'Beta', status: 'active', createdAt: '' },
    ],
  } as never);
  const choose = (orgId: string) => {
    const picker = screen.getByTestId('report-org-picker');
    fireEvent.change(picker.matches('select') ? picker : picker.querySelector('select')!, { target: { value: orgId } });
  };
  const requests = () => generateCalls().map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { orgId: string; previewRows?: number });
  const rowsOf = (orgId: string) => json({ ...generated, data: { rows: [{ hostname: `pc-of-${orgId}` }], rowCount: 1 } });
  const byOrg = () => fetchMock.mockImplementation(async (url, init) =>
    url === '/reports/generate' ? rowsOf(JSON.parse(String((init as RequestInit).body)).orgId) : json({ data: [] }));

  it('goes when another organization is chosen; the next one is of that organization', async () => {
    twoOrgs();
    byOrg();
    render(<ReportBuilderPage />);
    await screen.findByTestId('report-org-picker');
    choose('org-a');
    fireEvent.click(screen.getByTestId('report-builder-preview'));
    expect(await screen.findByText('pc-of-org-a')).toBeInTheDocument();

    choose('org-b');
    expect(screen.queryByText('pc-of-org-a')).toBeNull();
    fireEvent.click(screen.getByTestId('report-builder-preview'));
    expect(await screen.findByText('pc-of-org-b')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(requests()).toHaveLength(3));
    expect(requests()[2]).toMatchObject({ orgId: 'org-b', previewRows: 50 });
  });

  it('a retry after a failure asks for the organization that is chosen now', async () => {
    twoOrgs();
    fetchMock.mockImplementation(async (url) => (url === '/reports/generate' ? json({}, false, 500) : json({ data: [] })));
    render(<ReportBuilderPage />);
    await screen.findByTestId('report-org-picker');
    choose('org-a');
    fireEvent.click(screen.getByTestId('report-builder-preview'));
    await screen.findByRole('button', { name: /try again/i });
    choose('org-b');
    // The failure was of the other organization.
    expect(screen.queryByRole('button', { name: /try again/i })).toBeNull();
  });

  it('a late answer for the organization chosen before is dropped, and its request cancelled', async () => {
    twoOrgs();
    const answers: (() => void)[] = [];
    fetchMock.mockImplementation((url, init) => (url === '/reports/generate'
      ? new Promise((resolve) => { answers.push(() => resolve(rowsOf(JSON.parse(String((init as RequestInit).body)).orgId))); })
      : Promise.resolve(json({ data: [] }))));
    render(<ReportBuilderPage />);
    await screen.findByTestId('report-org-picker');
    choose('org-a');
    fireEvent.click(screen.getByTestId('report-builder-preview'));
    await waitFor(() => expect(answers).toHaveLength(1));
    // Generate, whose request the form itself sends.
    fireEvent.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(answers).toHaveLength(2));
    expect((generateCalls()[0]![1] as RequestInit).signal!.aborted).toBe(true);
    choose('org-b');
    answers.forEach((answer) => answer());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText('pc-of-org-a')).toBeNull();
  });

  it('goes when the type or the period changes, and stays when only the format does', async () => {
    byOrg();
    render(<ReportBuilderPage />);
    fireEvent.click(await screen.findByTestId('report-type-performance'));
    fireEvent.click(screen.getByTestId('report-builder-preview'));
    await screen.findByText('pc-of-org-a');
    const format = screen.queryByTestId('report-format-csv');
    if (format) fireEvent.click(format);
    expect(screen.getByText('pc-of-org-a')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('report-date-range-preset'), { target: { value: 'last_7_days' } });
    expect(screen.queryByText('pc-of-org-a')).toBeNull();
  });
});

describe('Export and the reason of a refusal', () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ hostname: `h-${i}` }));
  const REASON = 'This report has too many rows: narrow it with a device group. The limit is 300,000 rows.';
  const tooMany = () => json({ error: REASON, code: 'report_too_many_rows' }, false, 409);
  const bodies = () => generateCalls().map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
  /** `whole` answers a request for the whole report, of `total` rows. */
  const answer = (total: number, whole: () => Response | Promise<Response> = () => json({ ...generated, data: { rows: rows(total), rowCount: total } })) =>
    fetchMock.mockImplementation(async (url, init) => {
      if (url !== '/reports/generate') return json({ data: [] });
      const { previewRows } = JSON.parse(String((init as RequestInit).body)) as { previewRows?: number };
      return previewRows ? json({ ...generated, data: { rows: rows(Math.min(previewRows, total)), rowCount: total } }) : whole();
    });
  const preview = async () => {
    render(<ReportBuilderPage />);
    fireEvent.click(await screen.findByTestId('report-builder-preview'));
    await screen.findByText('h-0');
  };
  const exportAs = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));

  beforeEach(() => vi.mocked(exportReport).mockResolvedValue('csv'));

  it('after a preview, Export saves the whole report and not the rows of the preview', async () => {
    answer(120);
    await preview();
    exportAs(/^csv$/i);
    await waitFor(() => expect(exportReport).toHaveBeenCalledTimes(1));
    expect(vi.mocked(exportReport).mock.calls[0]![0]).toHaveLength(120);
    const { previewRows, ...previewed } = bodies()[0]!;
    expect(previewRows).toBe(50);
    expect(bodies()).toHaveLength(2);
    expect(bodies()[1]).toEqual({ ...previewed, format: 'csv' });

    // The page has the whole report now: another format asks for nothing.
    exportAs(/^excel$/i);
    await waitFor(() => expect(exportReport).toHaveBeenCalledTimes(2));
    expect(vi.mocked(exportReport).mock.calls[1]![0]).toHaveLength(120);
    expect(bodies()).toHaveLength(2);
  });

  it('names the device groups of the whole report in the file', async () => {
    const deviceGroups = [{ id: 'g-1', name: 'Servers' }];
    answer(120, () => json({ ...generated, data: { rows: rows(120), rowCount: 120, deviceGroups } }));
    await preview();
    exportAs(/^csv$/i);
    await waitFor(() => expect(exportReport).toHaveBeenCalledTimes(1));
    expect(vi.mocked(exportReport).mock.calls[0]![1]).toMatchObject({ format: 'csv', deviceGroups });
  });

  it('a preview that holds every row is exported as it is', async () => {
    answer(3);
    await preview();
    exportAs(/^csv$/i);
    await waitFor(() => expect(exportReport).toHaveBeenCalledTimes(1));
    expect(vi.mocked(exportReport).mock.calls[0]![0]).toHaveLength(3);
    expect(bodies()).toHaveLength(1);
  });

  it('Generate shows why the server refuses, not its code', async () => {
    fetchMock.mockImplementation(async (url) => (url === '/reports/generate'
      ? json({ error: 'report_group_unavailable', message: 'A device group of this report is gone.' }, false, 409) : json({ data: [] })));
    render(<ReportBuilderPage />);
    fireEvent.click(await screen.findByTestId('report-builder-submit'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'A device group of this report is gone.' })));
    expect(JSON.stringify(vi.mocked(showToast).mock.calls)).not.toContain('report_group_unavailable');
  });

  it('a report that is refused for its size is refused in the preview too, with the same words', async () => {
    fetchMock.mockImplementation(async (url) => (url === '/reports/generate' ? tooMany() : json({ data: [] })));
    render(<ReportBuilderPage />);
    fireEvent.click(await screen.findByTestId('report-builder-preview'));
    expect(await screen.findByText(REASON)).toBeInTheDocument();
    expect(screen.queryByTestId('report-preview-partial')).toBeNull();
  });

  it('Export shows why a report that grew since its preview is refused, saves nothing, and the preview can be opened again', async () => {
    answer(120, tooMany);
    await preview();
    exportAs(/^csv$/i);
    expect(await screen.findByText(REASON)).toBeInTheDocument();
    expect(exportReport).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(await screen.findByTestId('report-preview-partial')).toHaveTextContent('First 50 of 120 rows.');
  });

  it('Refresh of a whole report shows why it is refused', async () => {
    let refuse = false;
    answer(3, () => (refuse ? tooMany() : json({ ...generated, data: { rows: rows(3), rowCount: 3 } })));
    render(<ReportBuilderPage />);
    fireEvent.click(await screen.findByTestId('report-builder-submit'));
    await screen.findByText('h-0');
    refuse = true;
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    expect(await screen.findByText(REASON)).toBeInTheDocument();
  });

  it('shows no server text for another failure', async () => {
    answer(120, () => json({ error: 'boom' }, false, 500));
    await preview();
    exportAs(/^csv$/i);
    await screen.findByRole('button', { name: /try again/i });
    expect(screen.queryByText('boom')).toBeNull();
  });

  it('saves nothing when the choices change while the whole report is made', async () => {
    let finish: (response: Response) => void = () => {};
    answer(120, () => new Promise<Response>((resolve) => { finish = resolve; }));
    await preview();
    exportAs(/^csv$/i);
    await waitFor(() => expect(bodies()).toHaveLength(2));
    fireEvent.click(screen.getByTestId('report-type-performance'));
    finish(json({ ...generated, data: { rows: rows(120), rowCount: 120 } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(exportReport).not.toHaveBeenCalled();
  });
});

describe('ad-hoc route wiring (#11618)', () => {
  const webSrc = resolve(__dirname, '../..');

  it('mounts ReportBuilderPage at /reports/adhoc', () => {
    const page = resolve(webSrc, 'pages/reports/adhoc.astro');
    expect(existsSync(page)).toBe(true);
    const src = readFileSync(page, 'utf8');
    expect(src).toMatch(/import ReportBuilderPage from '..\/..\/components\/reports\/ReportBuilderPage'/);
    expect(src).toMatch(/<ReportBuilderPage client:load/);
  });

  it('ReportsList points the Ad-hoc Report button at /reports/adhoc', () => {
    const src = readFileSync(resolve(webSrc, 'components/reports/ReportsList.tsx'), 'utf8');
    const idx = src.indexOf("t('reports.reportsList.adhocReport')");
    expect(idx).toBeGreaterThan(0);
    const anchor = src.slice(Math.max(0, idx - 400), idx);
    expect(anchor).toContain('href="/reports/adhoc"');
    expect(anchor).not.toContain('href="/reports/builder"');
  });

  it('every locale carries the adhoc page title and breadcrumb keys', () => {
    for (const loc of ['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR']) {
      const pages = JSON.parse(readFileSync(resolve(webSrc, `locales/${loc}/pages.json`), 'utf8'));
      expect(pages.titles?.reportsAdhoc, `${loc} titles.reportsAdhoc`).toBeTruthy();
      expect(pages.reportsAdhocPage?.breadcrumbReports, `${loc} breadcrumbReports`).toBeTruthy();
      expect(pages.reportsAdhocPage?.breadcrumbAdhoc, `${loc} breadcrumbAdhoc`).toBeTruthy();
    }
  });
});
