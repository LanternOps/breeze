import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const viewer = vi.hoisted(() => ({ user: { id: 'viewer', permissions: [{ resource: 'ai_sessions', action: 'use' }, { resource: 'ai_sessions', action: 'read_all' }] } }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: fetchWithAuthMock,
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((select: (s: typeof viewer) => unknown) => select(viewer), { getState: () => viewer, subscribe: () => () => {} }),
}));
vi.mock('../shared/OrgRequiredState', () => ({ OrgRequiredState: ({ testId }: { testId: string }) => <div data-testid={testId} /> }));

import AiRiskDashboard from './AiRiskDashboard';
import { approvalEntryHref } from './approvalEntryLink';
import { orgSwitchKeptHash } from '../../lib/orgSwitch';

// "Reveal" on a task's account opens the entry of the request that created it.

const execution = (id: string, over: object = {}) => ({
  id, sessionId: 's1', toolName: `create_account_${id}`, status: 'completed', toolInput: { entry: id }, approvedBy: null, approvedAt: null,
  durationMs: null, errorMessage: null, createdAt: new Date().toISOString(), completedAt: null, intentId: `intent-${id}`, tempPasswordState: 'available', ...over,
});
let answer: object;
const serve = (rows: object[], over: object = {}) => {
  answer = { summary: { total: rows.length, byStatus: {}, byTool: [] }, timeSeries: [], executions: rows, data: [], truncated: false, ...over };
};
const open = (intentId: string) => { window.location.hash = approvalEntryHref(intentId).split('#')[1]!; };
const calls = () => fetchWithAuthMock.mock.calls.map(([url]) => String(url));

beforeEach(() => {
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockImplementation(async () => ({ ok: true, status: 200, json: async () => answer }) as Response);
  serve([execution('a'), execution('b')]);
});

describe('a link to one entry of the approval history', () => {
  it('opens that entry, and no other', async () => {
    open('intent-b');
    render(<AiRiskDashboard />);
    expect(await screen.findByText(/"entry": "b"/)).toBeInTheDocument();
    expect(screen.queryByText(/"entry": "a"/)).toBeNull();
    expect(screen.getAllByRole('button', { name: /reveal/i })).toHaveLength(1);
  });

  it('looks at the longest period, so that an account of last week is in it', async () => {
    open('intent-b');
    render(<AiRiskDashboard />);
    await screen.findByText(/"entry": "b"/);
    const since = new URL(calls().filter((u) => u.includes('tool-executions')).at(-1)!, 'http://local').searchParams.get('since')!;
    expect(Date.now() - Date.parse(since)).toBeGreaterThan(29 * 86_400_000);
  });

  it('the person can close it, and a refresh does not open it again', async () => {
    open('intent-b');
    render(<AiRiskDashboard />);
    await screen.findByText(/"entry": "b"/);
    fireEvent.click(screen.getByRole('button', { name: /create account b/i }));
    const before = calls().length;
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(calls().length).toBeGreaterThan(before));
    await act(async () => undefined);
    expect(screen.queryByText(/"entry": "b"/)).toBeNull();
  });

  it('says so when the entry is not in the list', async () => {
    open('intent-gone');
    render(<AiRiskDashboard />);
    expect(await screen.findByTestId('ai-risk-linked-missing')).toHaveTextContent('The entry you opened is not in this list. It may be older than the entries shown, or belong to another organization.');
    // Choosing that organization finds it.
    expect(orgSwitchKeptHash()).toBe('approvals&intent=intent-gone');
  });

  it('does not say so when the list could not be read', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      (String(url).includes('tool-executions')
        ? { ok: false, status: 500, json: async () => ({ error: 'down' }) }
        : { ok: true, status: 200, json: async () => answer }) as Response);
    open('intent-b');
    render(<AiRiskDashboard />);
    expect(await screen.findByTestId('ai-risk-approvals-error')).toBeInTheDocument();
    await act(async () => undefined);
    expect(screen.queryByTestId('ai-risk-linked-missing')).toBeNull();
  });

  it('is kept while an organization has to be chosen first, and left behind by a switch', async () => {
    serve([], { organizationRequired: true });
    open('intent-b');
    const { unmount } = render(<AiRiskDashboard />);
    await screen.findByTestId('ai-risk-org-required');
    expect(screen.queryByTestId('ai-risk-linked-missing')).toBeNull();
    expect(orgSwitchKeptHash()).toBe('approvals&intent=intent-b');
    unmount();

    serve([execution('b')]);
    render(<AiRiskDashboard />);
    await screen.findByText(/"entry": "b"/);
    expect(orgSwitchKeptHash()).toBe('approvals');
  });
});
