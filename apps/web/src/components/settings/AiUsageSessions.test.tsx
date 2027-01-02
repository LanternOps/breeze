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

/** The table; each session is also a card for a phone. */
let table: ReturnType<typeof within>;
async function show(rows: SessionRow[]) {
  const other = fetchWithAuth.getMockImplementation()!;
  fetchWithAuth.mockImplementation(async (url: string) =>
    (url.startsWith('/ai/admin/sessions') ? { ok: true, status: 200, json: async () => ({ data: rows }) } : other(url)));
  render(<AiUsageSessions scope="org-1" />);
  table = within(await screen.findByTestId('ai-usage-sessions-table'));
  fetchWithAuth.mockClear();
}

describe('AiUsageSessions', () => {
  beforeEach(() => {
    viewer.user.permissions = [{ resource: 'ai_sessions', action: 'use' }];
    fetchWithAuth.mockReset().mockImplementation(async () => ({
      ok: true, status: 200,
      json: async () => ({ session: {}, messages: [{ id: 'm1', role: 'user', content: 'Why is it offline?', createdAt: '2026-12-20T10:00:00Z' }] }),
    }));
  });

  it("opens the viewer's own conversation, a flagged and closed one too", async () => {
    await show([row({ flaggedAt: '2026-12-21T00:00:00Z' })]);
    fireEvent.click(table.getByRole('button', { name: 'Printer offline' }));
    const drawer = await screen.findByRole('dialog', { name: 'Printer offline' });
    expect(await within(drawer).findByText('Why is it offline?')).toBeInTheDocument();
    expect(String(fetchWithAuth.mock.calls[0]![0])).toBe('/ai/sessions/a');
    fireEvent.click(screen.getByTestId('conversation-drawer-close'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it("offers no opening of another person's conversation, which the server refuses", async () => {
    await show([row({ userId: 'someone' }), row({ id: 'b', userId: null, title: 'Nobody' })]);
    expect(table.getByText('Printer offline')).toBeInTheDocument();
    // The headers sort; no title opens anything.
    for (const name of ['Printer offline', 'Nobody']) expect(table.queryByRole('button', { name })).not.toBeInTheDocument();
  });

  it('offers none without the permission to use Breeze AI', async () => {
    viewer.user.permissions = [];
    await show([row({})]);
    expect(table.queryByRole('button', { name: 'Printer offline' })).not.toBeInTheDocument();
  });

  it('names the whole model, so that two versions of it do not look the same', async () => {
    await show([row({ model: 'claude-example-4-5-20260101' }), row({ id: 'b', model: 'claude-example-4-6' })]);
    expect(table.getByText('claude-example-4-5-20260101')).toBeInTheDocument();
    expect(table.getByText('claude-example-4-6')).toBeInTheDocument();
  });

  it('says why a conversation is flagged without a pointer', async () => {
    await show([row({ flaggedAt: '2026-12-21T00:00:00Z', flagReason: 'Wrong device named' })]);
    expect(table.getByText('Wrong device named')).toBeVisible();
  });
});
