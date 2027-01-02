import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: (selector: (s: { user: unknown }) => unknown) => selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
// ReportsList reads the focused org and the JWT scope for the all-organizations hint.
vi.mock('../../stores/orgStore', () => ({ useOrgStore: () => ({ currentOrgId: null }) }));
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'unresolved' }) }));

const exportReport = vi.fn();
const downloadBlob = vi.fn();
vi.mock('./reportExport', () => ({
  exportReport: (...a: unknown[]) => exportReport(...a),
  downloadBlob: (...a: unknown[]) => downloadBlob(...a),
  getBrowserTimezone: () => 'UTC',
}));

import ReportsList from './ReportsList';

const completedRun = {
  id: 'run-1',
  reportId: 'rep-1',
  status: 'completed',
  startedAt: '2026-06-28T00:00:00Z',
  completedAt: '2026-06-28T00:01:00Z',
  outputUrl: '/api/reports/runs/run-1/download',
  errorMessage: null,
  createdAt: '2026-06-28T00:00:00Z',
  orgName: 'Acme Corp',
  reportName: 'Inventory',
  reportType: 'device_inventory',
};

/** Mount with the saved-reports + recent-runs list responses; per-test cases add the download response. */
function mountWith(downloadResponse: (url: string) => Promise<unknown> | undefined) {
  fetchWithAuth.mockImplementation((url: string) => {
    if (url === '/reports') return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: [] }) });
    if (url.startsWith('/reports/runs?')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: [completedRun] }) });
    }
    const handled = downloadResponse(url);
    if (handled) return handled;
    return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
  });
}

describe('ReportsList download', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('exposes stable testids on the tabs and each recent-run row, status and download button', async () => {
    mountWith(() => undefined);

    render(<ReportsList />);
    expect(await screen.findByTestId('reports-tab-saved')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('reports-tab-runs'));

    const row = await screen.findByTestId('report-run-row-run-1');
    expect(row).toContainElement(screen.getByTestId('report-run-status-run-1'));
    expect(screen.getByTestId('report-run-status-run-1')).toHaveAttribute('data-status', 'completed');
    expect(row).toContainElement(screen.getByTestId('report-run-download-run-1'));
  });

  it('saves the returned CSV blob without regenerating', async () => {
    const blob = new Blob(['hostname\n"pc-1"'], { type: 'text/csv' });
    mountWith((url) => {
      if (url === '/reports/runs/run-1/download') {
        return Promise.resolve({
          ok: true,
          headers: new Headers({
            'content-type': 'text/csv',
            'content-disposition': 'attachment; filename="device_inventory-report-2026-06-28.csv"',
          }),
          blob: () => Promise.resolve(blob),
        });
      }
      return undefined;
    });

    render(<ReportsList />);
    await userEvent.click(await screen.findByText('Recent Runs'));
    await userEvent.click(await screen.findByText('Download'));

    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(downloadBlob).toHaveBeenCalledWith(blob, 'device_inventory-report-2026-06-28.csv');
    expect(exportReport).not.toHaveBeenCalled();
    // Never re-queries the live generate endpoint.
    expect(fetchWithAuth).not.toHaveBeenCalledWith('/reports/generate', expect.anything());
  });

  it('says in the page that a run too large for a PDF was saved as CSV, until the next download', async () => {
    const response = (headers: Record<string, string>) => Promise.resolve({
      ok: true, headers: new Headers({ 'content-type': 'text/csv', ...headers }), blob: () => Promise.resolve(new Blob(['a'])),
    });
    let note: Record<string, string> = { 'x-breeze-report-note': 'pdf_too_large' };
    mountWith((url) => (url === '/reports/runs/run-1/download' ? response(note) : undefined));

    render(<ReportsList />);
    await userEvent.click(await screen.findByText('Recent Runs'));
    expect(screen.queryByTestId('report-download-note')).not.toBeInTheDocument();
    await userEvent.click(await screen.findByTestId('report-run-download-run-1'));

    expect(await screen.findByTestId('report-download-note')).toHaveTextContent('saved as CSV: it is too large for a PDF');
    expect(downloadBlob).toHaveBeenCalledTimes(1);

    note = {};
    await userEvent.click(screen.getByTestId('report-run-download-run-1'));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('report-download-note')).not.toBeInTheDocument();
  });

  it('hands the device groups the run was limited to on to the PDF', async () => {
    const deviceGroups = [{ name: 'Servers', evaluationState: 'current', evaluatedAt: null, static: true }];
    mountWith((url) => (url === '/reports/runs/run-1/download'
      ? Promise.resolve({
        ok: true,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: () => Promise.resolve({ type: 'device_inventory', format: 'pdf', data: { rows: [{ hostname: 'pc-1' }], deviceGroups } }),
      })
      : undefined));

    render(<ReportsList />);
    await userEvent.click(await screen.findByText('Recent Runs'));
    await userEvent.click(await screen.findByText('Download'));
    await waitFor(() => expect(exportReport).toHaveBeenCalledWith([{ hostname: 'pc-1' }], expect.objectContaining({ deviceGroups })));
  });

  it('renders PDF client-side from the JSON snapshot', async () => {
    mountWith((url) => {
      if (url === '/reports/runs/run-1/download') {
        return Promise.resolve({
          ok: true,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: () => Promise.resolve({ type: 'device_inventory', format: 'pdf', data: { rows: [{ hostname: 'pc-1' }] } }),
        });
      }
      return undefined;
    });

    render(<ReportsList />);
    await userEvent.click(await screen.findByText('Recent Runs'));
    await userEvent.click(await screen.findByText('Download'));

    await waitFor(() => expect(exportReport).toHaveBeenCalledTimes(1));
    expect(exportReport).toHaveBeenCalledWith(
      [{ hostname: 'pc-1' }],
      // The day of the run as the list shows it, not the day of the download.
      expect.objectContaining({ format: 'pdf', reportType: 'device_inventory', generatedAt: '2026-06-28T00:01:00Z', orgName: 'Acme Corp' }),
    );
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it("hands the run download's branding to exportReport as serverBranding (#12048)", async () => {
    const branding = { name: 'Example MSP', logoDataUrl: null, logoAspect: null, pageSize: 'letter' };
    mountWith((url) => {
      if (url === '/reports/runs/run-1/download') {
        return Promise.resolve({
          ok: true,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: () => Promise.resolve({ type: 'device_inventory', format: 'pdf', data: { rows: [{ hostname: 'pc-1' }] }, branding }),
        });
      }
      return undefined;
    });

    render(<ReportsList />);
    await userEvent.click(await screen.findByText('Recent Runs'));
    await userEvent.click(await screen.findByText('Download'));

    await waitFor(() => expect(exportReport).toHaveBeenCalledTimes(1));
    expect(exportReport).toHaveBeenCalledWith(
      [{ hostname: 'pc-1' }],
      expect.objectContaining({ serverBranding: branding }),
    );
  });

  it('surfaces a server error message', async () => {
    mountWith((url) => {
      if (url === '/reports/runs/run-1/download') {
        return Promise.resolve({
          ok: false,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: () => Promise.resolve({ error: 'Report run has no tabular data to download' }),
        });
      }
      return undefined;
    });

    render(<ReportsList />);
    await userEvent.click(await screen.findByText('Recent Runs'));
    await userEvent.click(await screen.findByText('Download'));

    expect(await screen.findByText('Report run has no tabular data to download')).toBeInTheDocument();
    expect(downloadBlob).not.toHaveBeenCalled();
    expect(exportReport).not.toHaveBeenCalled();
  });
});
