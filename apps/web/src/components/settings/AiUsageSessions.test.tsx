import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
const viewer = vi.hoisted(() => ({ user: { id: 'viewer', name: 'Sam Reed', permissions: [] as Array<{ resource: string; action: string }> } }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth,
  useAuthStore: Object.assign((select: (s: typeof viewer) => unknown) => select(viewer), { getState: () => viewer, subscribe: () => () => {} }),
}));

import AiUsageSessions, { type SessionRow } from './AiUsageSessions';

const row = (over: Partial<SessionRow>): SessionRow => ({
  id: 'a', userId: 'viewer', title: 'Printer offline', model: 'claude-x', turnCount: 1, totalCostCents: 1, status: 'closed',
  flaggedAt: null, flaggedBy: null, flagReason: null, createdAt: '2026-12-20T10:00:00Z', ...over,
});

describe('AiUsageSessions', () => {
  beforeEach(() => {
    viewer.user.permissions = [{ resource: 'ai_sessions', action: 'use' }];
    fetchWithAuth.mockReset().mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ session: {}, messages: [{ id: 'm1', role: 'user', content: 'Why is it offline?', createdAt: '2026-12-20T10:00:00Z' }] }),
    });
  });

  it("opens the viewer's own conversation, a flagged and closed one too", async () => {
    render(<AiUsageSessions first={[row({ flaggedAt: '2026-12-21T00:00:00Z' })]} flaggedOnly={false} sort={null} onSorted={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Printer offline' }));
    const drawer = await screen.findByRole('dialog', { name: 'Printer offline' });
    expect(await within(drawer).findByText('Why is it offline?')).toBeInTheDocument();
    expect(String(fetchWithAuth.mock.calls[0]![0])).toBe('/ai/sessions/a');
    fireEvent.click(screen.getByTestId('conversation-drawer-close'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it("offers no opening of another person's conversation, which the server refuses", () => {
    render(<AiUsageSessions first={[row({ userId: 'someone' }), row({ id: 'b', userId: null, title: 'Nobody' })]} flaggedOnly={false} sort={null} onSorted={() => {}} />);
    expect(screen.getByText('Printer offline')).toBeInTheDocument();
    // The headers sort; no title opens anything.
    for (const name of ['Printer offline', 'Nobody']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
  });

  it('offers none without the permission to use Breeze AI', () => {
    viewer.user.permissions = [];
    render(<AiUsageSessions first={[row({})]} flaggedOnly={false} sort={null} onSorted={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Printer offline' })).not.toBeInTheDocument();
  });

  it('says why a conversation is flagged without a pointer', () => {
    render(<AiUsageSessions first={[row({ flaggedAt: '2026-12-21T00:00:00Z', flagReason: 'Wrong device named' })]} flaggedOnly={false} sort={null} onSorted={() => {}} />);
    expect(screen.getByText('Wrong device named')).toBeVisible();
  });
});
