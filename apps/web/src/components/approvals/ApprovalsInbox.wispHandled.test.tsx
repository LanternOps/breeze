import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ApprovalsInbox from './ApprovalsInbox';
import { fetchWithAuth } from '../../stores/auth';
import fixture from '../../lib/__fixtures__/wispTrust/approval-wisp-promotion.json';

// #12956 W03b (plan D11): a request Wisp's policy decided is read-only in the
// pending list: said in words, never offered for approval, never in a batch.
// The row's `wispAttempt` field is written against the contract (no route body
// exists yet): { phase, reason } as the concern wire carries it.

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: { user: null }) => unknown) => select({ user: null }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/hooks/useEventStream', () => ({
  useEventStream: () => ({ connected: true, subscribe: vi.fn(), unsubscribe: vi.fn() }),
}));
vi.mock('../../stores/featuresStore', () => ({
  useAiAgentsPolicyDecideGate: () => ({ enabled: true, loaded: true }),
}));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const response = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, json: vi.fn().mockResolvedValue(payload), clone() { return this; } }) as unknown as Response;

const base = fixture.body.approvals[0]!;
const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const row = (id: string, extra: Record<string, unknown> = {}) => ({
  ...base, id, actionLabel: 'Restart service "Spooler" on KIOSK-01', actionToolName: 'manage_services', ...extra,
});
let rows: unknown[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  rows = [];
  fetchMock.mockImplementation((async (url: string) => {
    if (String(url).startsWith('/ai/agents/graduation')) return response({ error: 'not_found' }, false, 404);
    if (String(url).startsWith('/approvals/pending/count')) return response({ count: rows.length });
    return response({ ...fixture.body, approvals: rows });
  }) as unknown as typeof fetchWithAuth);
});

describe('ApprovalsInbox: requests Wisp handled under policy (W03b)', () => {
  it.each(['authorized', 'sent'])('%s: says it is handled by Wisp under the policy, in progress, with no Approve, Deny or Always allow', async (phase) => {
    rows = [row('a1', { wispAttempt: { phase, reason: null } })];
    render(<ApprovalsInbox />);
    const handled = await screen.findByTestId('approval-wisp-handled-a1');
    expect(handled).toHaveTextContent('Handled by Wisp under your policy, in progress.');
    expect(handled).toHaveAttribute('data-attempt', phase);
    expect(screen.queryByTestId('approval-approve-a1')).toBeNull();
    expect(screen.queryByTestId('approval-deny-a1')).toBeNull();
    expect(screen.queryByTestId('approval-always-allow-a1')).toBeNull();
    const text = handled.textContent ?? '';
    expect(text).not.toMatch(UUID_IN_TEXT);
    expect(text).not.toMatch(/manage_services|\b[a-z]+_[a-z_]+\b/);
  });

  it('could not confirm: says so, offers no second restart', async () => {
    rows = [row('a1', { wispAttempt: { phase: 'unconfirmed', reason: null } })];
    render(<ApprovalsInbox />);
    const handled = await screen.findByTestId('approval-wisp-handled-a1');
    expect(handled).toHaveTextContent('Wisp could not confirm whether this ran');
    expect(screen.queryByTestId('approval-approve-a1')).toBeNull();
  });

  it('a normal request beside it keeps its Approve and Deny', async () => {
    rows = [row('a1', { wispAttempt: { phase: 'sent', reason: null } }), row('b2')];
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-wisp-handled-a1');
    expect(screen.getByTestId('approval-approve-b2')).toBeInTheDocument();
    expect(screen.getByTestId('approval-deny-b2')).toBeInTheDocument();
    expect(screen.queryByTestId('approval-wisp-handled-b2')).toBeNull();
  });

  it('an older API sends no wispAttempt: the request is an ordinary one', async () => {
    rows = [row('a1')];
    render(<ApprovalsInbox />);
    expect(await screen.findByTestId('approval-approve-a1')).toBeInTheDocument();
    expect(screen.queryByTestId('approval-wisp-handled-a1')).toBeNull();
  });

  it('a malformed wispAttempt is ignored, leaving an ordinary request (never hides one a person may need to decide)', async () => {
    rows = [row('a1', { wispAttempt: { phase: 'teleported' } })];
    render(<ApprovalsInbox />);
    expect(await screen.findByTestId('approval-approve-a1')).toBeInTheDocument();
  });
});
