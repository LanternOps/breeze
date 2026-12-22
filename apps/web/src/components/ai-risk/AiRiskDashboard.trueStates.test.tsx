import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth: fetchWithAuthMock }));
vi.mock('../shared/OrgRequiredState', () => ({ OrgRequiredState: ({ testId }: { testId: string }) => <div data-testid={testId} /> }));

import AiRiskDashboard from './AiRiskDashboard';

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
    expect(calls()[0]).toContain('needsApproval=true');

    fireEvent.click(screen.getByRole('button', { name: 'Approved' }));
    await waitFor(() => expect(calls().at(-1)).toContain('status=approved,completed'));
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
    await waitFor(() => expect(calls().at(-1)).toMatch(/status=failed$/));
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
});
