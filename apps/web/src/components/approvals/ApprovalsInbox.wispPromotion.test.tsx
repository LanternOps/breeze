import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ApprovalsInbox from './ApprovalsInbox';
import { fetchWithAuth } from '../../stores/auth';
// The approver's `GET /approvals/pending` body for a Wisp promotion, captured
// by the API's wispPromotionCarriers.integration.test.ts (regenerate it there).
import fixture from '../../lib/__fixtures__/wispTrust/approval-wisp-promotion.json';

// #12956 W03a (review B-3): the approval card for a Wisp promotion says, in
// words, what is approved, that nothing changes today and what it will mean
// once unattended action is switched on. The text is the server's (the stored
// action label and risk summary); the inbox renders it as it does for every
// approval, and nothing else on the card names an internal key.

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
// The always-allow prefetch is open, so the card is rendered exactly as an
// approver with every affordance would see it.
vi.mock('../../stores/featuresStore', () => ({
  useAiAgentsPolicyDecideGate: () => ({ enabled: true, loaded: true }),
}));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const response = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    json: vi.fn().mockResolvedValue(payload),
    clone() {
      return this;
    },
  }) as unknown as Response;

const INTERNAL_TERMS = ['manage_services', 'manage_ai_agents', 'authorize_supervised_key', ':restart', 'opKey', 'lane'];
const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

beforeEach(() => {
  vi.clearAllMocks();
  // A graduation read answers "no active agent" (404), as for an org whose
  // ordinary lane offers nothing; everything else is the captured body.
  fetchMock.mockImplementation((async (url: string) => {
    if (String(url).startsWith('/ai/agents/graduation')) return response({ error: 'not_found' }, false, 404);
    if (String(url).startsWith('/approvals/pending/count')) return response({ count: 1 });
    return response(fixture.body);
  }) as unknown as typeof fetchWithAuth);
});

// The filter, the order and the open part of the page stand in the address.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('ApprovalsInbox — a Wisp promotion request', () => {
  it('says what is approved, that nothing changes today and what it will mean later, with no internal key', async () => {
    const approval = fixture.body.approvals[0]!;
    render(<ApprovalsInbox />);
    const row = await screen.findByTestId(`approval-row-${approval.id}`);
    const text = row.textContent ?? '';

    expect(text).toMatch(/Wisp: it has earned the right to restart services without asking in this organization/);
    expect(text).toMatch(/Nothing changes today: unattended action is off/);
    expect(text).toMatch(/still needs a person to approve it/);
    expect(text).toMatch(/Once unattended action is switched on, Wisp may restart services in this organization without asking/);
    for (const term of INTERNAL_TERMS) expect(text).not.toContain(term);
    expect(text).not.toMatch(UUID_IN_TEXT);
    expect(text).not.toMatch(/without an approval|policy override/);
  });
});
