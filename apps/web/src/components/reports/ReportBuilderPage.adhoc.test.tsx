import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import ReportBuilderPage from './ReportBuilderPage';
import ReportBuilder from './ReportBuilder';
import { fetchWithAuth } from '../../stores/auth';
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
  it('ReportBuilder adhoc submit generates once for the org, writes no saved report, and hands the result to onSubmit', async () => {
    const onSubmit = vi.fn();
    render(<ReportBuilder mode="adhoc" onSubmit={onSubmit} />);

    fireEvent.click(await screen.findByTestId('report-builder-submit'));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(generateCalls()).toHaveLength(1);
    expect(JSON.parse(String((generateCalls()[0]![1] as RequestInit).body))).toMatchObject({ orgId: 'org-a' });
    expect(savedReportWrites()).toHaveLength(0);
    expect(onSubmit.mock.calls[0]![1]).toMatchObject({ data: { rows: [{ hostname: 'adhoc-host-1' }] } });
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
    // jsdom has no layout: assert the markup. The builder already splits
    // itself into form + 420px live preview at `lg`; halving its card too
    // left the form a 62px column at 1440px.
    render(<ReportBuilderPage />);
    const builderCard = screen.getByTestId('report-builder-live-preview').closest('.rounded-lg.border');
    expect(builderCard?.parentElement?.className ?? '').not.toMatch(/\bgrid-cols-2\b/);
  });

  it('ReportBuilderPage keeps the page column at the page width when the result table is wider (#13796)', async () => {
    // jsdom has no layout: assert the markup. An implicit grid column grows to
    // its widest item, so a wide result table stretched the builder card too.
    // `grid-cols-1` is `minmax(0, 1fr)`: the table scrolls inside its own card.
    render(<ReportBuilderPage />);
    fireEvent.click(await screen.findByTestId('report-builder-submit'));

    const table = (await screen.findByText('adhoc-host-1')).closest('table');
    expect(table?.parentElement).toHaveClass('overflow-x-auto');

    const builderCard = screen.getByTestId('report-builder-live-preview').closest('.rounded-lg.border');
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
