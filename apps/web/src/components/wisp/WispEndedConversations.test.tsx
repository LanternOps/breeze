import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth,
  useAuthStore: Object.assign((select: (s: unknown) => unknown) => select({ user: null }), { getState: () => ({ user: null }), subscribe: () => () => {} }),
}));
vi.mock('@/stores/orgStore', () => ({
  useOrgStore: (select: (s: unknown) => unknown) => select({ organizations: [{ id: 'org-a', name: 'Greenwood' }] }),
}));

import WispHomeThread from './WispHomeThread';

const wisp = { grantId: 'g1', threadId: 't1', scopeOrgId: null, focusOrgId: null, focusOrgName: null, status: 'revoked', expiresAt: '', summary: '', budgetCentsPerDay: 0, floorTickMinutes: 30, spentTodayCents: 0, budgetResetsAt: null } as never;
const res = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body }) as Response;
const held = (sessionId: string, title: string | null) => ({ sessionId, orgId: 'org-a', attachedAt: '2026-12-01T10:00:00Z', title, status: 'closed' });
const calls = () => fetchWithAuth.mock.calls.map(([url]) => String(url));
let list: (url: string) => Response;
const show = (over: object = {}) => render(
  <WispHomeThread wisp={{ ...(wisp as object), ...over } as never} lastSessionId="s1" scopeLabel="" links={null} onLinksChange={() => {}} leading={<p>The summary</p>} />);

describe('A thread whose delegation has ended', () => {
  beforeEach(() => {
    list = () => res(200, { data: [held('s1', 'Backup of the file server')], nextCursor: null });
    fetchWithAuth.mockReset().mockImplementation(async (url: string) =>
      url.startsWith('/ai/sessions/')
        ? res(200, { session: {}, messages: [{ id: 'm1', role: 'assistant', content: 'The backup ran last night.', createdAt: '2026-12-01T10:00:00Z' }] })
        : list(url));
  });

  it('lists the conversations held under it, and each shows what Wisp said', async () => {
    show();
    const open = await screen.findByRole('button', { name: /Backup of the file server/ });
    expect(screen.getByText('The summary')).toBeInTheDocument();
    expect(screen.getByTestId('wisp-home-thread-inactive')).toHaveTextContent('This delegation has ended.');
    expect(screen.getByTestId('wisp-ended-conversations')).toHaveTextContent('Greenwood');
    fireEvent.click(open);
    const drawer = await screen.findByRole('dialog', { name: 'Backup of the file server' });
    expect(await within(drawer).findByText('The backup ran last night.')).toBeInTheDocument();
    // What the server refuses for an ended delegation is not asked for.
    expect(calls().some((url) => /timeline|activity/.test(url))).toBe(false);
  });

  it('reads older conversations on request, and keeps the list when that fails', async () => {
    list = (url) => (url.includes('cursor=') ? res(500, {}) : res(200, { data: [held('s1', 'Newest')], nextCursor: 'c-1' }));
    show();
    fireEvent.click(await screen.findByTestId('wisp-ended-conversations-older'));
    const failed = await screen.findByTestId('wisp-ended-conversations-older-failed');
    expect(screen.getByText('Newest')).toBeInTheDocument();
    list = () => res(200, { data: [held('s0', 'Oldest')], nextCursor: null });
    fireEvent.click(within(failed).getByRole('button'));
    expect(await screen.findByText('Oldest')).toBeInTheDocument();
    expect(calls().at(-1)).toContain('cursor=c-1');
    await waitFor(() => expect(screen.queryByTestId('wisp-ended-conversations-older')).not.toBeInTheDocument());
  });

  it('says that there was none, and never calls a failed read none', async () => {
    list = () => res(500, {});
    show();
    expect(await screen.findByTestId('wisp-ended-conversations-error')).toBeInTheDocument();
    expect(screen.queryByText(/had no conversation/)).not.toBeInTheDocument();
    list = () => res(200, { data: [], nextCursor: null });
    fireEvent.click(screen.getByTestId('wisp-ended-conversations-error-retry'));
    expect(await screen.findByText(/had no conversation/)).toBeInTheDocument();
  });
});
