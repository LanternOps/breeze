import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// #12421 W04: the Tool discovery tab, and URL-hash tab state for the whole
// dashboard (CLAUDE.md: transient tab state lives in window.location.hash).

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const viewer = vi.hoisted(() => ({ user: { id: 'viewer', permissions: [{ resource: '*', action: '*' }] } }));
const discoveryPanel = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth: fetchWithAuthMock, registerOrgIdProvider: vi.fn(), useAuthStore: (select: (s: typeof viewer) => unknown) => select(viewer) }));
vi.mock('../shared/OrgRequiredState', () => ({ OrgRequiredState: () => null }));
vi.mock('./TierOverviewMatrix', () => ({ TierOverviewMatrix: () => <div data-testid="tier-matrix" /> }));
vi.mock('./RateLimitStatus', () => ({ RateLimitStatus: () => <div data-testid="rate-limits" /> }));
vi.mock('./ToolExecutionAnalytics', () => ({ ToolExecutionAnalytics: () => <div data-testid="analytics-panel" /> }));
vi.mock('./ApprovalHistoryFeed', () => ({ ApprovalHistoryHeader: () => null, ApprovalHistoryFeed: () => <div data-testid="approvals-panel" /> }));
vi.mock('./RejectionDenialLog', () => ({ RejectionDenialLog: () => <div data-testid="denials-panel" /> }));
vi.mock('./ScriptProposalsPanel', () => ({ ScriptProposalsPanel: () => <div data-testid="proposals-panel" /> }));
vi.mock('./ToolDiscoveryPanel', () => ({
  ToolDiscoveryPanel: (props: { since: string }) => {
    discoveryPanel(props);
    return <div data-testid="discovery-panel" data-since={props.since} />;
  },
}));

import AiRiskDashboard from './AiRiskDashboard';

// The tab strip shows as many tabs as fit; jsdom has no widths of its own.
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 4000 });

const res = (status: number, body: unknown = {}) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;
const OK_BODY = { summary: { total: 0, byStatus: {}, byTool: [] }, timeSeries: [], executions: [], data: [] };

describe('AiRiskDashboard - Tool discovery tab and hash tab state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    fetchWithAuthMock.mockResolvedValue(res(200, OK_BODY));
  });

  it('registers the Tool discovery tab', () => {
    render(<AiRiskDashboard />);
    expect(screen.getByRole('tab', { name: /tool discovery/i })).toBeInTheDocument();
  });

  it('selects the discovery tab from #discovery on load', async () => {
    window.location.hash = '#discovery';
    render(<AiRiskDashboard />);

    expect(await screen.findByTestId('discovery-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('tier-matrix')).not.toBeInTheDocument();
  });

  it.each(['', '#bogus'])('keeps the guardrails default for hash %j', async (hash) => {
    window.location.hash = hash;
    render(<AiRiskDashboard />);

    expect(await screen.findByTestId('tier-matrix')).toBeInTheDocument();
    expect(screen.queryByTestId('discovery-panel')).not.toBeInTheDocument();
  });

  it('writes the selected tab to the hash, for every tab', async () => {
    render(<AiRiskDashboard />);

    fireEvent.click(screen.getByRole('tab', { name: /tool discovery/i }));
    expect(window.location.hash).toBe('#discovery');
    expect(await screen.findByTestId('discovery-panel')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /analytics/i }));
    expect(window.location.hash).toBe('#analytics');
    expect(await screen.findByTestId('analytics-panel')).toBeInTheDocument();
  });

  it('follows a hash change after load (back/forward)', async () => {
    render(<AiRiskDashboard />);
    await screen.findByTestId('tier-matrix');

    act(() => {
      window.location.hash = '#discovery';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByTestId('discovery-panel')).toBeInTheDocument();
  });

  it('passes the window to the panel and moves it on Refresh', async () => {
    window.location.hash = '#discovery';
    render(<AiRiskDashboard />);
    const panel = await screen.findByTestId('discovery-panel');
    const first = panel.getAttribute('data-since')!;
    expect(Date.now() - Date.parse(first)).toBeGreaterThanOrEqual(7 * 86_400_000 - 5_000);

    await new Promise((r) => setTimeout(r, 5));
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(screen.getByTestId('discovery-panel').getAttribute('data-since')).not.toBe(first));
  });

  it('reads only what the open tab shows, and Refresh reads that again', async () => {
    window.location.hash = '#discovery';
    render(<AiRiskDashboard />);
    await screen.findByTestId('discovery-panel');
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(screen.queryByText(/updated/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /analytics/i }));
    await screen.findByTestId('analytics-panel');
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/updated/i)).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 5));
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(2));
  });

  it('does not put the other tabs\' load error over the discovery tab', async () => {
    fetchWithAuthMock.mockResolvedValue(res(500, { error: 'boom' }));
    window.location.hash = '#discovery';
    render(<AiRiskDashboard />);

    expect(await screen.findByTestId('discovery-panel')).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText(/failed to load tool executions/i)).not.toBeInTheDocument();
  });
});
