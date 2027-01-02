import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

// The saved reports and the recent runs say when they are cut, failed or
// cover more than the header (docs/testing/ui-coherence/dashboard-reports/reports.md).

const fetchWithAuth = vi.fn();
const org = vi.hoisted(() => ({ currentOrgId: null as string | null }));
const claims = vi.hoisted(() => ({ scope: 'partner' }));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: (selector: (s: { user: { canManagePartnerWide: boolean } }) => unknown) =>
    selector({ user: { canManagePartnerWide: false, permissions: [{ resource: '*', action: '*' }] } as never }),
}));
vi.mock('./reportExport', () => ({ exportReport: vi.fn(), downloadBlob: vi.fn(), getBrowserTimezone: () => 'UTC' }));
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: claims.scope, orgId: null, partnerId: 'p-1' } }),
}));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: () => org }));

import ReportsList from './ReportsList';

const report = (n: number, over: Record<string, unknown> = {}) => ({
  id: `rep-${n}`, name: `Report ${n}`, type: 'device_inventory', schedule: 'weekly', format: 'pdf', config: {},
  orgId: 'org-a', partnerId: null, orgName: 'Example Org', portalSelfService: false, lastGeneratedAt: null,
  createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z', ...over,
});
const run = (n: number) => ({
  id: `run-${n}`, reportId: 'rep-1', status: 'completed', startedAt: null, completedAt: null, outputUrl: null,
  errorMessage: null, createdAt: '2026-09-02T00:00:00Z', reportName: `Run ${n}`, orgId: 'org-a', orgName: 'Example Org',
});
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

type Reply = { status?: number; body?: unknown };
let server: { reports: unknown[]; runs: unknown[]; runsStatus: number; reportsStatus: number; onDelete: () => Reply };
const urls = () => fetchWithAuth.mock.calls.map(([url]) => String(url));

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/reports');
  org.currentOrgId = null;
  claims.scope = 'partner';
  server = { reports: [report(1)], runs: [run(1)], runsStatus: 200, reportsStatus: 200, onDelete: () => ({}) };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fetchWithAuth.mockImplementation(async (url: string, init?: { method?: string }) => {
    const reply = ({ status = 200, body = {} }: Reply) => ({ ok: status < 400, status, json: async () => body });
    if (init?.method === 'DELETE') return reply(server.onDelete());
    const params = new URLSearchParams(url.split('?')[1] ?? '');
    const page = (rows: unknown[], size: number) => {
      const at = Number(params.get('page') ?? 1);
      return { data: rows.slice((at - 1) * size, at * size), pagination: { page: at, limit: size, total: rows.length } };
    };
    if (url.startsWith('/reports/runs')) return reply({ status: server.runsStatus, body: page(server.runs, 20) });
    if (url === '/reports' || url.startsWith('/reports?')) return reply({ status: server.reportsStatus, body: page(server.reports, 50) });
    return reply({ status: 404 });
  });
});

const openRuns = async () => {
  render(<ReportsList />);
  fireEvent.click(await screen.findByTestId('reports-tab-runs'));
};

const deleteFirst = async () => {
  fireEvent.click(await screen.findByTestId('report-actions-rep-1'));
  fireEvent.click(screen.getByTestId('report-delete-rep-1'));
  fireEvent.click(await screen.findByTestId('report-delete-confirm'));
};

describe('Saved Reports says when it is cut (F1)', () => {
  it('shows how many of how many, and loads the rest', async () => {
    server.reports = range(73).map((n) => report(n));
    render(<ReportsList />);
    expect(await screen.findByTestId('reports-list-cut')).toHaveTextContent('Showing 50 of 73');
    fireEvent.click(screen.getByTestId('reports-list-cut-more'));
    expect(await screen.findByTestId('report-row-rep-73')).toBeInTheDocument();
    expect(screen.getAllByTestId(/^report-row-/)).toHaveLength(73);
    expect(screen.queryByTestId('reports-list-cut')).toBeNull();
    expect(urls()).toContain('/reports?page=2');
  });

  it('says that a filter looks only in the rows shown', async () => {
    server.reports = range(60).map((n) => report(n));
    render(<ReportsList />);
    expect(await screen.findByTestId('reports-list-cut')).not.toHaveTextContent('filter');
    fireEvent.click(screen.getByRole('button', { name: 'Multi-org' }));
    expect(screen.getByTestId('reports-list-cut')).toHaveTextContent('look only at the reports shown');
  });

  it('keeps the loaded rows after a delete, and reads again when rows moved between pages', async () => {
    server.reports = range(120).map((n) => report(n));
    render(<ReportsList />);
    fireEvent.click(await screen.findByTestId('reports-list-cut-more'));
    await screen.findByTestId('report-row-rep-100');
    server.onDelete = () => { server.reports = server.reports.slice(1); return {}; };
    await deleteFirst();
    await waitFor(() => expect(screen.queryByTestId('report-row-rep-1')).toBeNull());
    expect(await screen.findByTestId('reports-list-cut')).toHaveTextContent('Showing 100 of 119');
  });

  it('says nothing when every report is shown', async () => {
    render(<ReportsList />);
    await screen.findByTestId('report-row-rep-1');
    expect(screen.queryByTestId('reports-list-cut')).toBeNull();
  });
});

describe('a read of the reports that fails', () => {
  it('refused: says "Access denied", without Retry', async () => {
    server.reportsStatus = 403;
    render(<ReportsList />);
    expect(await screen.findByTestId('reports-error')).toHaveTextContent('Access denied');
    expect(screen.queryByRole('button', { name: /retry|try again/i })).toBeNull();
    expect(screen.queryByText('Failed to fetch reports')).toBeNull();
  });

  it('any other failure has Retry, which reads again', async () => {
    server.reportsStatus = 500;
    render(<ReportsList />);
    expect(await screen.findByTestId('reports-error')).toHaveTextContent('Failed to fetch reports');
    server.reportsStatus = 200;
    fireEvent.click(screen.getByTestId('reports-error-retry'));
    expect(await screen.findByTestId('report-row-rep-1')).toBeInTheDocument();
    expect(screen.queryByTestId('reports-error')).toBeNull();
  });

  it('keeps the rows on screen when loading more fails', async () => {
    server.reports = range(73).map((n) => report(n));
    render(<ReportsList />);
    await screen.findByTestId('reports-list-cut');
    server.reportsStatus = 500;
    fireEvent.click(screen.getByTestId('reports-list-cut-more'));
    expect(await screen.findByTestId('reports-error-retry')).toBeInTheDocument();
    expect(screen.getAllByTestId(/^report-row-/)).toHaveLength(50);
  });
});

describe('Recent Runs', () => {
  it('a refused read says "Access denied", without Retry', async () => {
    server.runsStatus = 403;
    await openRuns();
    expect(await screen.findByTestId('reports-runs-error')).toHaveTextContent('Access denied');
    expect(screen.queryByTestId('reports-runs-error-retry')).toBeNull();
    expect(screen.queryByText('No recent runs')).toBeNull();
  });

  it('a failed read is an error with Retry, not "No recent runs" (F2)', async () => {
    server.runsStatus = 500;
    await openRuns();
    expect(await screen.findByTestId('reports-runs-error')).toHaveTextContent('The recent runs could not be loaded');
    expect(screen.queryByText('No recent runs')).toBeNull();
    server.runsStatus = 200;
    fireEvent.click(screen.getByTestId('reports-runs-error-retry'));
    expect(await screen.findByTestId('report-run-row-run-1')).toBeInTheDocument();
    expect(screen.queryByTestId('reports-runs-error')).toBeNull();
  });

  it('no run at all is still "No recent runs"', async () => {
    server.runs = [];
    await openRuns();
    expect(await screen.findByText('No recent runs')).toBeInTheDocument();
  });

  it('shows how many of how many, and loads older ones (F7)', async () => {
    server.runs = range(45).map(run);
    await openRuns();
    expect(await screen.findByTestId('reports-runs-cut')).toHaveTextContent('Showing 20 of 45');
    fireEvent.click(screen.getByTestId('reports-runs-cut-more'));
    await screen.findByTestId('report-run-row-run-40');
    fireEvent.click(screen.getByTestId('reports-runs-cut-more'));
    await screen.findByTestId('report-run-row-run-45');
    expect(screen.queryByTestId('reports-runs-cut')).toBeNull();
  });

  it('a refresh that starts while older runs are still read does not drop them', async () => {
    server.runs = range(45).map(run);
    const answer = fetchWithAuth.getMockImplementation()!;
    let release: (() => void) | undefined;
    fetchWithAuth.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url.includes('/reports/runs') && url.includes('page=2') && !release) {
        await new Promise<void>((resolve) => { release = resolve; });
      }
      if (url.endsWith('/generate')) return { ok: true, status: 200, json: async () => ({}) };
      return answer(url, init);
    });
    render(<ReportsList />);
    fireEvent.click(await screen.findByTestId(/^report-actions-/));
    fireEvent.click(screen.getByTestId(/^report-generate-/));
    fireEvent.click(await screen.findByTestId('reports-tab-runs'));
    fireEvent.click(await screen.findByTestId('reports-runs-cut-more'));
    await waitFor(() => expect(release).toBeDefined());
    // The refresh after Generate comes 1.5 s later and takes the place of that read.
    await screen.findByTestId('report-run-row-run-40', undefined, { timeout: 4_000 });
    release!();
  });

  it('keeps the rows on screen when loading more fails', async () => {
    server.runs = range(45).map(run);
    await openRuns();
    await screen.findByTestId('reports-runs-cut');
    server.runsStatus = 500;
    fireEvent.click(screen.getByTestId('reports-runs-cut-more'));
    expect(await screen.findByTestId('reports-runs-error')).toBeInTheDocument();
    expect(screen.getAllByTestId(/^report-run-row-/)).toHaveLength(20);
  });

  it('says that it covers every organization while one is selected in the header (F9)', async () => {
    org.currentOrgId = 'org-a';
    await openRuns();
    expect(await screen.findByTestId('reports-runs-all-orgs')).toHaveTextContent('not only of the one selected at the top');
  });

  it.each([['partner', null], ['organization', 'org-a']])('says nothing about it for scope %s with organization %s', async (scope, orgId) => {
    claims.scope = scope;
    org.currentOrgId = orgId;
    await openRuns();
    await screen.findByTestId('report-run-row-run-1');
    expect(screen.queryByTestId('reports-runs-all-orgs')).toBeNull();
  });
});

describe('the last email in the row (F4)', () => {
  it('a failed and a partial delivery show as what they are', async () => {
    server.reports = [
      report(1, { lastDeliveryStatus: 'failed' }), report(2, { lastDeliveryStatus: 'partial' }),
      report(3, { lastDeliveryStatus: 'no_recipients' }), report(4, { lastDeliveryStatus: 'sent' }), report(5, { lastDeliveryStatus: null }),
    ];
    render(<ReportsList />);
    expect(await screen.findByTestId('report-delivery-rep-1')).toHaveTextContent('Email not sent');
    expect(screen.getByTestId('report-delivery-rep-1')).toHaveAttribute('title', expect.stringContaining('last scheduled run'));
    expect(screen.getByTestId('report-delivery-rep-2')).toHaveTextContent('Partly delivered');
    expect(screen.getByTestId('report-delivery-rep-3')).toHaveTextContent('No recipients');
    expect(screen.queryByTestId('report-delivery-rep-4')).toBeNull();
    expect(screen.queryByTestId('report-delivery-rep-5')).toBeNull();
  });
});

describe('delete says what happened (F5)', () => {
  it('a deleted report is confirmed by name', async () => {
    render(<ReportsList />);
    await deleteFirst();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Report "Report 1" deleted.' })));
  });

  it('a refusal gives the reason of the server', async () => {
    server.onDelete = () => ({ status: 409, body: { error: 'This report is in use' } });
    render(<ReportsList />);
    await deleteFirst();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('This report is in use') })));
    expect(screen.getByTestId('report-row-rep-1')).toBeInTheDocument();
  });
});
