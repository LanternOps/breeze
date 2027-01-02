import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ApprovalsInbox from './ApprovalsInbox';
import { fetchWithAuth } from '../../stores/auth';
import fixture from '../../lib/__fixtures__/wispTrust/approval-wisp-promotion.json';

// #12956 W03b (plan D2/D11, owner ruling on item 11): once Wisp's policy has
// decided a request it is NEVER in Pending; the read-only entry lives in
// Recent (`wispHandled`). Should an API ever send one here anyway, it must not
// be offered for approval. The old guessed `wispAttempt` field is not read.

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

// The filter, the order and the open part of the page stand in the address.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('ApprovalsInbox: requests Wisp handled under policy (W03b)', () => {
  it.each(['in_progress', 'ended'])('a %s row (wispHandled non-null) is never shown with Approve, Deny or Always allow', async (state) => {
    rows = [row('a1', { wispHandled: { state, sentence: 'Wisp is restarting Spooler on KIOSK-01 under your policy.' } }), row('b2')];
    render(<ApprovalsInbox />);
    expect(await screen.findByTestId('approval-approve-b2')).toBeInTheDocument();
    expect(screen.queryByTestId('approval-row-a1')).toBeNull();
    expect(screen.queryByTestId('approval-approve-a1')).toBeNull();
    expect(screen.queryByTestId('approval-deny-a1')).toBeNull();
    expect(screen.queryByTestId('approval-always-allow-a1')).toBeNull();
  });

  it('the wire carries wispHandled: null on an ordinary row (fixture): Approve and Deny are offered', async () => {
    expect(base.wispHandled).toBeNull();
    rows = [row('a1')];
    render(<ApprovalsInbox />);
    expect(await screen.findByTestId('approval-approve-a1')).toBeInTheDocument();
    expect(screen.getByTestId('approval-deny-a1')).toBeInTheDocument();
  });

  it('the old guessed wispAttempt field is not read: the request stays an ordinary one', async () => {
    rows = [row('a1', { wispAttempt: { phase: 'sent', reason: null } })];
    render(<ApprovalsInbox />);
    expect(await screen.findByTestId('approval-approve-a1')).toBeInTheDocument();
    expect(screen.queryByTestId('approval-wisp-handled-a1')).toBeNull();
  });

  it('a malformed wispHandled is ignored, leaving an ordinary request (never hides one a person may need to decide)', async () => {
    rows = [row('a1', { wispHandled: { state: 'teleported', sentence: 'x' } })];
    render(<ApprovalsInbox />);
    expect(await screen.findByTestId('approval-approve-a1')).toBeInTheDocument();
  });
});
