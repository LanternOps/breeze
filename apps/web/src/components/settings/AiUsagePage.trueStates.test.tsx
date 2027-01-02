import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
const viewer = vi.hoisted(() => ({ user: { id: 'viewer', name: 'Sam Reed', permissions: [{ resource: 'users', action: 'read' }] } }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: Object.assign((select: (s: typeof viewer) => unknown) => select(viewer), { getState: () => viewer, subscribe: () => () => {} }),
}));
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: null, organizations: [] as unknown[] };
  return { useOrgStore: Object.assign((select?: (s: typeof state) => unknown) => (select ? select(state) : state), { getState: () => state, subscribe: () => () => {} }) };
});
vi.mock('../shared/OrgRequiredState', () => ({ OrgRequiredState: ({ testId }: { testId: string }) => <div data-testid={testId} /> }));
// Each session is also a card for a phone: aiUsageSessions.shared.test.tsx.
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));
vi.mock('./aiModels/AiUsageBreakdown', () => ({ default: () => null }));

import AiUsagePage from './AiUsagePage';

const res = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body }) as Response;
const period = { inputTokens: 10, outputTokens: 20, totalCostCents: 500, messageCount: 7 };
const USAGE = { daily: period, monthly: period, budget: null };
const session = (title: string) => ({
  id: title, userId: 'u', title, model: 'm-1', turnCount: 1, totalCostCents: 1, status: 'closed',
  flaggedAt: null, flaggedBy: null, flagReason: null, createdAt: '2026-12-01T00:00:00Z',
});
let answers: { usage: () => Response; sessions: (url: string) => Response };

describe('AiUsagePage says what was read', () => {
  beforeEach(() => {
    answers = { usage: () => res(200, USAGE), sessions: () => res(200, { data: [session('First')] }) };
    fetchWithAuth.mockReset().mockImplementation(async (url: string) =>
      url.startsWith('/ai/usage') ? answers.usage() : answers.sessions(url));
  });

  it('shows no figures after a failed read, and reads them again on Retry', async () => {
    answers.usage = () => res(500, { error: 'boom' });
    render(<AiUsagePage />);
    expect(await screen.findByTestId('ai-usage-figures-error')).toBeInTheDocument();
    expect(screen.queryByText('$0.00')).not.toBeInTheDocument();
    expect(await screen.findByText('First')).toBeInTheDocument();
    answers.usage = () => res(200, USAGE);
    fireEvent.click(screen.getByTestId('ai-usage-figures-error-retry'));
    expect(await screen.findAllByText('$5.00')).toHaveLength(2);
  });

  it('asks for an organization when the server read no sessions for want of one', async () => {
    answers.sessions = () => res(200, { data: [], organizationRequired: true });
    render(<AiUsagePage />);
    expect(await screen.findByTestId('ai-usage-sessions-org-required')).toBeInTheDocument();
    expect(screen.queryByText(/no ai sessions/i)).not.toBeInTheDocument();
  });

  it('after a filter change that cannot be read, shows an error and not the earlier sessions', async () => {
    answers.sessions = (url) => (url.includes('flagged=true') ? res(500, {}) : res(200, { data: [session('First')] }));
    render(<AiUsagePage />);
    expect(await screen.findByText('First')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(await screen.findByTestId('ai-usage-sessions-state-error')).toBeInTheDocument();
    expect(screen.queryByText('First')).not.toBeInTheDocument();
    expect(screen.queryByText(/no .*ai sessions/i)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByText('$5.00')).toHaveLength(2));
  });
});
