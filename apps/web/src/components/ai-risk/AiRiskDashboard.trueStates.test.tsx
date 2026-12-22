import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth: fetchWithAuthMock, registerOrgIdProvider: vi.fn() }));
vi.mock('../shared/OrgRequiredState', () => ({ OrgRequiredState: ({ testId }: { testId: string }) => <div data-testid={testId} /> }));

import AiRiskDashboard from './AiRiskDashboard';
import { orgSwitchKeptHash } from '../../lib/orgSwitch';

const res = (status: number, body: unknown = {}) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;
const execution = (over: object) => ({
  id: 'e1', sessionId: 's1', toolName: 'run_script', status: 'completed', toolInput: {}, approvedBy: null, approvedAt: null,
  durationMs: null, errorMessage: null, createdAt: new Date().toISOString(), completedAt: null, intentId: null, tempPasswordState: null, ...over,
});
const executions = (rows: object[], over: object = {}) =>
  ({ summary: { total: rows.length, byStatus: {}, byTool: [] }, timeSeries: [], executions: rows, truncated: false, ...over });
const calls = () => fetchWithAuthMock.mock.calls.map(([url]) => String(url));

const EMPTY_TEXT = /no tool executions|no actions that need approval|no denied, blocked or failed|no script proposals/i;

describe('AiRiskDashboard says what was read', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['analytics', 'approvals', 'denials', 'proposals'])('%s asks for an organization when none is chosen', async (tab) => {
    window.location.hash = `#${tab}`;
    fetchWithAuthMock.mockResolvedValue(res(200, { ...executions([]), data: [], scriptProposals: { perDay: [] }, organizationRequired: true }));
    render(<AiRiskDashboard />);
    expect(await screen.findByTestId('ai-risk-org-required')).toBeInTheDocument();
    expect(screen.queryByText(EMPTY_TEXT)).not.toBeInTheDocument();
  });

  it.each([
    ['analytics', 'ai-risk-analytics-error'],
    ['approvals', 'ai-risk-approvals-error'],
    ['denials', 'ai-risk-denials-executions-error'],
    ['proposals', 'ai-risk-proposals-error'],
  ])('%s shows a failed read as an error with Retry, not as nothing', async (tab, testId) => {
    window.location.hash = `#${tab}`;
    fetchWithAuthMock.mockResolvedValue(res(500, { error: 'boom' }));
    render(<AiRiskDashboard />);
    expect(await screen.findByTestId(testId)).toBeInTheDocument();
    expect(screen.queryByText(EMPTY_TEXT)).not.toBeInTheDocument();

    fetchWithAuthMock.mockResolvedValue(
      res(200, { ...executions([]), data: [], scriptProposals: { perDay: [], reviewerDisagreements: { humanRejectedAfterApprove: 0, humanApprovedAfterReject: 0 } } }),
    );
    fireEvent.click(screen.getByTestId(`${testId}-retry`));
    await waitFor(() => expect(screen.queryByTestId(testId)).not.toBeInTheDocument());
  });

  it('says that the script proposals are off, not that there were none', async () => {
    window.location.hash = '#proposals';
    fetchWithAuthMock.mockResolvedValue(res(404, { error: 'feature_disabled' }));
    render(<AiRiskDashboard />);
    expect(await screen.findByText(/switched off on this server/i)).toBeInTheDocument();
  });

  it('asks the server for the actions that need approval, and for the chosen status', async () => {
    window.location.hash = '#approvals';
    fetchWithAuthMock.mockResolvedValue(res(200, executions([execution({ toolName: 'manage_software_deployments' })], { truncated: true })));
    render(<AiRiskDashboard />);
    expect(await screen.findByText(/manage software deployments/i)).toBeInTheDocument();
    expect(screen.getByTestId('ai-risk-approvals-truncated')).toBeInTheDocument();
    expect(calls().some((u) => u.includes('needsApproval=true'))).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Approved' }));
    await waitFor(() => expect(calls().filter((u) => u.includes('status=approved,executing,completed'))).toHaveLength(2));
  });

  it('asks the server for denials only, and keeps what was read when the other part failed', async () => {
    window.location.hash = '#denials';
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      url.includes('security-events') ? res(500, {}) : res(200, executions([execution({ status: 'rejected', errorMessage: 'Denied by approver' })])));
    render(<AiRiskDashboard />);
    expect(await screen.findByText('Denied by approver')).toBeInTheDocument();
    expect(await screen.findByTestId('ai-risk-denials-events-error')).toBeInTheDocument();
    expect(calls().some((u) => u.includes('status=failed,rejected,refused'))).toBe(true);
    expect(calls().some((u) => u.includes('security-events') && u.includes('denied=true'))).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Failed' }));
    await waitFor(() => expect(calls().filter((u) => /status=failed$/.test(u))).toHaveLength(2));
    expect(screen.queryByTestId('ai-risk-denials-events-error')).not.toBeInTheDocument();
  });

  it('ends the merged denials where the first cut source ends, instead of showing quiet days', async () => {
    window.location.hash = '#denials';
    const at = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();
    const event = (id: string, day: number) => ({ id, timestamp: at(day), action: 'ai.tool.blocked', result: 'denied', errorMessage: `event ${day}`, resourceId: null });
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      url.includes('security-events')
        ? res(200, { data: [event('v1', 30), event('v2', 29)], truncated: true })
        : res(200, executions([
          execution({ id: 'x1', status: 'rejected', errorMessage: 'execution 30', createdAt: at(30) }),
          execution({ id: 'x2', status: 'rejected', errorMessage: 'execution 3', createdAt: at(3) }),
        ])));
    render(<AiRiskDashboard />);
    expect(await screen.findByText('execution 30')).toBeInTheDocument();
    expect(await screen.findByText('event 29')).toBeInTheDocument();
    expect(screen.queryByText('execution 3')).toBeNull();
    expect(screen.getByTestId('ai-risk-denials-truncated')).toHaveTextContent('newest 3');
  });

  describe('action requests, the second source', () => {
    const at = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();
    const request = (id: string, day: number, over: object = {}) => ({
      id, toolName: 'restore_snapshot', status: 'pending', source: 'mcp_api', actionLabel: `Title of ${id}`, errorMessage: null, createdAt: at(day), decidedAt: null, ...over,
    });
    const serve = (parts: { executions?: Response; requests?: Response; events?: Response }) =>
      fetchWithAuthMock.mockImplementation(async (url: string) =>
        url.includes('action-requests') ? (parts.requests ?? res(200, { data: [], truncated: false, completeSince: null }))
        : url.includes('security-events') ? (parts.events ?? res(200, { data: [], truncated: false }))
        : (parts.executions ?? res(200, executions([]))));

    it('Approvals lists a waiting request that never ran, among the tool calls and with a link', async () => {
      window.location.hash = '#approvals';
      serve({
        executions: res(200, executions([execution({ id: 'x1', toolName: 'run_script', createdAt: at(20) }), execution({ id: 'x2', toolName: 'manage_services', createdAt: at(10) })])),
        requests: res(200, { data: [request('r1', 15)], truncated: false, completeSince: null }),
      });
      render(<AiRiskDashboard />);
      const row = await screen.findByTestId('ai-risk-request-r1');
      expect(row).toHaveTextContent('Pending');
      // The title Approvals shows, and under it the tool.
      expect(within(row).getByTestId('ai-risk-request-title')).toHaveTextContent(/^Title of r1$/);
      expect(row).toHaveTextContent('Restore Snapshot');
      expect(within(row).getByRole('link')).toHaveAttribute('href', '/approvals#intent-r1');
      const text = document.body.textContent!;
      expect(text.indexOf('Run Script')).toBeLessThan(text.indexOf('Title of r1'));
      expect(text.indexOf('Title of r1')).toBeLessThan(text.indexOf('Manage Services'));
    });

    it('Denials lists a denied request with its reason, and asks only for what the filter shows', async () => {
      window.location.hash = '#denials';
      serve({ requests: res(200, { data: [request('r2', 15, { status: 'rejected', errorMessage: 'the approval was denied, so it did not run' })], truncated: false, completeSince: null }) });
      render(<AiRiskDashboard />);
      expect(await screen.findByText('the approval was denied, so it did not run')).toBeInTheDocument();
      expect(screen.getByTestId('ai-risk-request-r2')).toHaveAttribute('href', '/approvals#intent-r2');
      expect(calls().some((u) => u.includes('action-requests') && u.includes('status=failed,rejected'))).toBe(true);
      // A request is never "stopped" before it was made.
      fetchWithAuthMock.mockClear();
      fireEvent.click(screen.getByRole('button', { name: 'Stopped' }));
      await waitFor(() => expect(calls()).toHaveLength(1));
      expect(calls()[0]).toContain('tool-executions');
    });

    it.each(['approvals', 'denials'])('%s: requests that could not be read are an error, not "none"', async (tab) => {
      window.location.hash = `#${tab}`;
      serve({ requests: res(500, { error: 'boom' }) });
      render(<AiRiskDashboard />);
      expect(await screen.findByTestId(`ai-risk-${tab}-requests-error`)).toBeInTheDocument();
      expect(screen.queryByText(EMPTY_TEXT)).not.toBeInTheDocument();
      serve({});
      fireEvent.click(screen.getByTestId(`ai-risk-${tab}-requests-error-retry`));
      expect(await screen.findByText(EMPTY_TEXT)).toBeInTheDocument();
    });

    it.each(['approvals', 'denials'])('%s says which requests it holds, and links to Approvals', async (tab) => {
      window.location.hash = `#${tab}`;
      serve({});
      render(<AiRiskDashboard />);
      const scope = await screen.findByTestId('ai-risk-requests-scope');
      expect(scope).toHaveTextContent(/requests that only other people can see are not in this list/i);
      expect(within(scope).getByRole('link')).toHaveAttribute('href', '/approvals');
    });

    it('Approvals ends where the first cut source ends, also when the cut rows are not shown', async () => {
      window.location.hash = '#approvals';
      serve({
        executions: res(200, executions([execution({ id: 'x1', toolName: 'run_script', createdAt: at(20) }), execution({ id: 'x2', toolName: 'manage_services', createdAt: at(3) })])),
        requests: res(200, { data: [request('r1', 15)], truncated: true, completeSince: at(12) }),
      });
      render(<AiRiskDashboard />);
      expect(await screen.findByTestId('ai-risk-request-r1')).toBeInTheDocument();
      expect(screen.queryByText('Manage Services')).toBeNull();
      expect(screen.getByTestId('ai-risk-approvals-truncated')).toHaveTextContent('newest 2');
    });
  });

  it('keeps the open tab when an organization is chosen', async () => {
    window.location.hash = '#approvals';
    fetchWithAuthMock.mockResolvedValue(res(200, { ...executions([]), data: [] }));
    const { unmount } = render(<AiRiskDashboard />);
    expect(orgSwitchKeptHash()).toBe('approvals');
    fireEvent.click(screen.getByRole('button', { name: 'Denials' }));
    expect(orgSwitchKeptHash()).toBe('denials');
    unmount();
    expect(orgSwitchKeptHash()).toBeNull();
  });
});
