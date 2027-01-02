import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const viewer = vi.hoisted(() => ({ user: { id: 'viewer', permissions: [{ resource: 'ai_sessions', action: 'use' }, { resource: 'ai_sessions', action: 'read_all' }, { resource: 'organizations', action: 'read' }] } }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: fetchWithAuthMock,
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((select: (s: typeof viewer) => unknown) => select(viewer), { getState: () => viewer, subscribe: () => () => {} }),
}));
vi.mock('../shared/OrgRequiredState', () => ({ OrgRequiredState: ({ testId }: { testId: string }) => <div data-testid={testId} /> }));

import AiRiskDashboard from './AiRiskDashboard';

// The tab strip shows as many tabs as fit; jsdom has no widths of its own.
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 4000 });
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
      expect(row).toHaveTextContent('Restore a snapshot');
      expect(within(row).getByRole('link')).toHaveAttribute('href', '/approvals#intent-r1');
      const text = document.body.textContent!;
      expect(text.indexOf('Run a script')).toBeLessThan(text.indexOf('Title of r1'));
      expect(text.indexOf('Title of r1')).toBeLessThan(text.indexOf('Manage services'));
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
    fireEvent.click(screen.getByRole('tab', { name: 'Denials' }));
    expect(orgSwitchKeptHash()).toBe('denials');
    unmount();
    expect(orgSwitchKeptHash()).toBeNull();
  });

  describe('the conversation behind an action', () => {
    const conversations = [
      { id: 'own-0001-aaaa', userId: 'viewer', title: 'Printer offline' },
      { id: 'other-001-bbbb', userId: 'someone', title: 'Disk full' },
    ];
    const answer = (rows: object[], events: object[] = [], sessions: () => Response = () => res(200, { data: conversations })) =>
      fetchWithAuthMock.mockImplementation(async (url: string) =>
        url.startsWith('/ai/admin/sessions') ? sessions()
        : url.startsWith('/ai/sessions/') ? res(200, { session: {}, messages: [{ id: 'm1', role: 'user', content: 'Why is it offline?', createdAt: '2026-12-20T10:00:00Z' }] })
        : url.includes('security-events') ? res(200, { data: events })
        : url.includes('action-requests') ? res(200, { data: [] })
        : res(200, executions(rows)));

    it('is named in the denials, and the viewer\'s own opens read-only', async () => {
      window.location.hash = '#denials';
      answer([
        execution({ id: 'a', sessionId: 'own-0001-aaaa', status: 'failed' }),
        execution({ id: 'b', sessionId: 'other-001-bbbb', status: 'failed' }),
        execution({ id: 'c', sessionId: 'unknown-id-cccc', status: 'failed' }),
      ]);
      render(<AiRiskDashboard />);
      const own = await screen.findByRole('button', { name: 'Printer offline' });
      expect(screen.getByText('Disk full')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Disk full' })).not.toBeInTheDocument();
      expect(screen.getByTestId('ai-risk-conversation-c')).toHaveTextContent('unknown-');
      fireEvent.click(own);
      const drawer = await screen.findByRole('dialog', { name: 'Printer offline' });
      expect(await within(drawer).findByText('Why is it offline?')).toBeInTheDocument();
      expect(calls()).toContain('/ai/sessions/own-0001-aaaa');
    });

    it('is named in the approvals', async () => {
      window.location.hash = '#approvals';
      answer([execution({ id: 'a', sessionId: 'own-0001-aaaa' })]);
      render(<AiRiskDashboard />);
      fireEvent.click(await screen.findByText(/run a script/i));
      expect(await screen.findByRole('button', { name: 'Session: Printer offline' })).toBeInTheDocument();
    });

    it('keeps the id when the names cannot be read', async () => {
      window.location.hash = '#denials';
      answer([execution({ id: 'a', sessionId: 'own-0001-aaaa', status: 'failed' })], [], () => res(500, {}));
      render(<AiRiskDashboard />);
      expect(await screen.findByTestId('ai-risk-conversation-a')).toHaveTextContent('own-0001');
    });

    it('shows no conversation for an event that names something else', async () => {
      window.location.hash = '#denials';
      const event = (over: object) => ({ id: 'v', timestamp: new Date().toISOString(), actorType: 'user', actorEmail: null, action: 'ai.tool.run_script', result: 'denied', errorMessage: null, details: null, ...over });
      answer([], [
        event({ id: 'v1', resourceType: 'ai_session', resourceId: 'own-0001-aaaa' }),
        event({ id: 'v2', resourceType: 'ai_tool_execution', resourceId: 'exec-999-zzzz' }),
      ]);
      render(<AiRiskDashboard />);
      expect(await screen.findByRole('button', { name: 'Printer offline' })).toBeInTheDocument();
      expect(screen.queryByText(/exec-999/)).not.toBeInTheDocument();
    });

    const page = (n: number) => Array.from({ length: 100 }, (_, i) => ({ id: `filler-${n}-${i}`, userId: 'someone', title: 'x' }));
    const twoPages = (second: () => Response) =>
      fetchWithAuthMock.mockImplementation(async (url: string) =>
        url.startsWith('/ai/admin/sessions') ? (url.includes('offset=100') ? second() : res(200, { data: [conversations[0], ...page(1).slice(1)] }))
        : url.includes('security-events') || url.includes('action-requests') ? res(200, { data: [] })
        : res(200, executions([
          execution({ id: 'a', sessionId: 'own-0001-aaaa', status: 'failed' }),
          execution({ id: 'b', sessionId: 'other-001-bbbb', status: 'failed' }),
        ])));

    it('keeps the titles of the first page when the second cannot be read, says so, and Retry reads the rest', async () => {
      window.location.hash = '#denials';
      twoPages(() => res(500, {}));
      render(<AiRiskDashboard />);
      expect(await screen.findByRole('button', { name: 'Printer offline' })).toBeInTheDocument();
      expect(screen.getByTestId('ai-risk-titles-failed')).toHaveTextContent('Some conversation titles could not be loaded');

      // A title that was not read may be the one searched for.
      fireEvent.change(screen.getByTestId('ai-risk-denials-search'), { target: { value: 'disk' } });
      expect(screen.queryByText(EMPTY_TEXT)).not.toBeInTheDocument();
      expect(screen.getByTestId('ai-risk-denials-no-match')).toHaveTextContent('Not every conversation title is known');

      twoPages(() => res(200, { data: [conversations[1]] }));
      fireEvent.click(screen.getByTestId('ai-risk-titles-retry'));
      expect(await screen.findByText('Disk full')).toBeInTheDocument();
      expect(screen.queryByTestId('ai-risk-titles-failed')).not.toBeInTheDocument();
      fireEvent.change(screen.getByTestId('ai-risk-denials-search'), { target: { value: 'nothing like it' } });
      expect(screen.getByTestId('ai-risk-denials-no-match')).not.toHaveTextContent('Not every conversation title');
    });

    it('keeps the titles it has when Retry fails too', async () => {
      window.location.hash = '#denials';
      twoPages(() => res(500, {}));
      render(<AiRiskDashboard />);
      const retry = await screen.findByTestId('ai-risk-titles-retry');
      const before = calls().length;
      answer([], [], () => res(500, {}));
      fireEvent.click(retry);
      await waitFor(() => expect(calls().length).toBeGreaterThan(before));
      await waitFor(() => expect(screen.getByTestId('ai-risk-titles-retry')).not.toHaveAttribute('aria-disabled'));
      expect(screen.getByRole('button', { name: 'Printer offline' })).toBeInTheDocument();
    });

    it('is in the address while it is open, and Back closes it on the same tab', async () => {
      window.location.hash = '#denials';
      answer([execution({ id: 'a', sessionId: 'own-0001-aaaa', status: 'failed' })]);
      render(<AiRiskDashboard />);
      fireEvent.click(await screen.findByRole('button', { name: 'Printer offline' }));
      await screen.findByRole('dialog', { name: 'Printer offline' });
      expect(window.location.hash).toBe('#denials&conversation=own-0001-aaaa');
      act(() => window.history.back());
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(window.location.hash).toBe('#denials');
      expect(screen.getByTestId('ai-risk-conversation-a')).toBeInTheDocument();
    });

    it('takes its history entry back when it is closed', async () => {
      window.location.hash = '#denials';
      answer([execution({ id: 'a', sessionId: 'own-0001-aaaa', status: 'failed' })]);
      render(<AiRiskDashboard />);
      fireEvent.click(await screen.findByRole('button', { name: 'Printer offline' }));
      const entries = window.history.length;
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /close/i }));
      await waitFor(() => expect(window.location.hash).toBe('#denials'));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(window.history.length).toBe(entries);
    });

    it('opens from a link when it is the viewer\'s own, and not when it is another person\'s', async () => {
      window.location.hash = '#denials&conversation=own-0001-aaaa';
      answer([]);
      const view = render(<AiRiskDashboard />);
      expect(await screen.findByRole('dialog', { name: 'Printer offline' })).toBeInTheDocument();
      view.unmount();

      fetchWithAuthMock.mockClear();
      window.location.hash = '#denials&conversation=other-001-bbbb';
      answer([execution({ id: 'b', sessionId: 'other-001-bbbb', status: 'failed' })]);
      render(<AiRiskDashboard />);
      expect(await screen.findByText('Disk full')).toBeInTheDocument();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(calls().filter((u) => u.startsWith('/ai/sessions/'))).toEqual([]);
    });
  });
});
