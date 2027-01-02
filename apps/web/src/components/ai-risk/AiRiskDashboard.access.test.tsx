import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// #6498 (G4-7): /ai/admin/tool-executions, /security-events and
// /script-proposals-metrics all require organizations:read. A role without it
// used to get empty tables plus a misleading "denial data may be incomplete"
// banner — a 403 is not a transient load failure, so the dashboard must say so.

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const viewer = vi.hoisted(() => ({ user: { id: 'viewer', permissions: [{ resource: '*', action: '*' }] } }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: fetchWithAuthMock, registerOrgIdProvider: vi.fn(), useAuthStore: (select: (s: typeof viewer) => unknown) => select(viewer) }));
vi.mock('../shared/OrgRequiredState', () => ({ OrgRequiredState: () => null }));
vi.mock('./TierOverviewMatrix', () => ({ TierOverviewMatrix: () => <div data-testid="tier-matrix" /> }));
vi.mock('./RateLimitStatus', () => ({ RateLimitStatus: () => <div data-testid="rate-limits" /> }));
vi.mock('./ToolExecutionAnalytics', () => ({ ToolExecutionAnalytics: () => <div data-testid="analytics-panel" /> }));
vi.mock('./ApprovalHistoryFeed', () => ({ ApprovalHistoryHeader: () => null, ApprovalHistoryFeed: () => <div data-testid="approvals-panel" /> }));
vi.mock('./RejectionDenialLog', () => ({ RejectionDenialLog: () => <div data-testid="denials-panel" /> }));
vi.mock('./ScriptProposalsPanel', () => ({ ScriptProposalsPanel: () => <div data-testid="proposals-panel" /> }));

import AiRiskDashboard from './AiRiskDashboard';

// The tab strip shows as many tabs as fit; jsdom has no widths of its own.
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 4000 });

const res = (status: number, body: unknown = {}) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

describe('AiRiskDashboard - 403 access state (#6498)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The selected tab lives in the URL hash (#12421 W04); start every test on the default tab.
    window.location.hash = '';
  });

  it('renders the access-denied state instead of empty tables when the admin reads 403', async () => {
    fetchWithAuthMock.mockResolvedValue(res(403, { error: 'Forbidden' }));
    render(<AiRiskDashboard />);

    fireEvent.click(screen.getByRole('tab', { name: /analytics/i }));

    await waitFor(() => expect(screen.getByTestId('ai-risk-analytics-denied')).toBeInTheDocument());
    expect(screen.queryByTestId('analytics-panel')).not.toBeInTheDocument();
    expect(screen.queryByText(/denial data may be incomplete/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/failed to load/i)).not.toBeInTheDocument();
  });

  it('keeps the permission-free guardrails tab usable under a 403', async () => {
    fetchWithAuthMock.mockResolvedValue(res(403, { error: 'Forbidden' }));
    render(<AiRiskDashboard />);

    await waitFor(() => expect(screen.getByTestId('tier-matrix')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-risk-analytics-denied')).not.toBeInTheDocument();
  });

  it('does NOT claim access-denied for a server error', async () => {
    fetchWithAuthMock.mockResolvedValue(res(500, { error: 'boom' }));
    render(<AiRiskDashboard />);

    fireEvent.click(screen.getByRole('tab', { name: /analytics/i }));

    await waitFor(() => expect(screen.getByText(/failed to load tool executions/i)).toBeInTheDocument());
    expect(screen.queryByTestId('ai-risk-analytics-denied')).not.toBeInTheDocument();
  });

  it('on Denials, claims access-denied only when every read was refused', async () => {
    window.location.hash = '#denials';
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      url.includes('security-events') ? res(403) : res(500, { error: 'boom' }));
    const { unmount } = render(<AiRiskDashboard />);
    expect(await screen.findByTestId('ai-risk-denials-executions-error')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-risk-denials-denied')).not.toBeInTheDocument();
    unmount();

    fetchWithAuthMock.mockResolvedValue(res(403));
    render(<AiRiskDashboard />);
    expect(await screen.findByTestId('ai-risk-denials-denied')).toBeInTheDocument();
  });

  it('still renders the data panels when the reads succeed', async () => {
    fetchWithAuthMock.mockResolvedValue(
      res(200, { summary: { total: 0, byStatus: {}, byTool: [] }, timeSeries: [], executions: [], data: [] }),
    );
    render(<AiRiskDashboard />);

    fireEvent.click(screen.getByRole('tab', { name: /analytics/i }));

    await waitFor(() => expect(screen.getByTestId('analytics-panel')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-risk-analytics-denied')).not.toBeInTheDocument();
  });
});
