import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: (selector: (s: { user: unknown }) => unknown) => selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: () => ({ currentOrgId: null }) }));
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'unresolved' }) }));

import ReportsList from './ReportsList';

const REPORT = '6f1c1b1e-3b8a-4c52-9a47-0c1d2e3f4a5b';
const RUN = '7f1c1b1e-3b8a-4c52-9a47-0c1d2e3f4a5b';
const OTHER_RUN = '8f1c1b1e-3b8a-4c52-9a47-0c1d2e3f4a5b';
const run = (id: string, reportId: string, reportName: string) => ({
  id, reportId, reportName, reportType: 'ai_org_narrative', status: 'completed',
  startedAt: null, completedAt: null, outputUrl: null, errorMessage: null, createdAt: '2026-08-24T06:00:00Z',
});

beforeEach(() => {
  fetchWithAuth.mockReset().mockImplementation((url: string) => Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      data: !url.startsWith('/reports/runs?') ? []
        : url.includes(`reportId=${REPORT}`) ? [run(RUN, REPORT, 'Weekly narrative')]
          : [run(OTHER_RUN, 'x', 'Other report')],
    }),
  }));
});
afterEach(() => window.history.pushState({}, '', '/'));

describe('ReportsList opened at one run', () => {
  it('shows the runs of that report with the run marked, and all runs again on request', async () => {
    window.history.pushState({}, '', `/reports#run/${REPORT}/${RUN}`);
    render(<ReportsList />);
    expect(await screen.findByTestId(`report-run-row-${RUN}`)).toHaveAttribute('aria-current', 'true');
    expect(screen.queryByTestId(`report-run-row-${OTHER_RUN}`)).not.toBeInTheDocument();
    expect(screen.getByTestId('reports-runs-one-report')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('reports-runs-show-all'));
    await waitFor(() => expect(screen.getByTestId(`report-run-row-${OTHER_RUN}`)).toBeInTheDocument());
    expect(screen.queryByTestId('reports-runs-one-report')).not.toBeInTheDocument();
    expect(window.location.hash).toBe('#runs');
  });

  it('says so when the run is not among the runs read so far', async () => {
    window.history.pushState({}, '', `/reports#run/${REPORT}/${OTHER_RUN}`);
    render(<ReportsList />);
    await screen.findByTestId(`report-run-row-${RUN}`);
    expect(screen.getByTestId('reports-runs-one-report')).toHaveTextContent('The run you opened is not among the runs shown.');
  });

  it('opens on the saved reports without such a link', async () => {
    window.history.pushState({}, '', '/reports');
    render(<ReportsList />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    expect(screen.queryByTestId('reports-runs-one-report')).not.toBeInTheDocument();
    expect(screen.queryByTestId(`report-run-row-${OTHER_RUN}`)).not.toBeInTheDocument();
  });
});
