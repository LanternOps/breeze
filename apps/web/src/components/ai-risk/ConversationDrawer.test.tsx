import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth,
  useAuthStore: Object.assign((select: (s: unknown) => unknown) => select({ user: null }), { getState: () => ({ user: null }), subscribe: () => () => {} }),
}));

import ConversationDrawer from './ConversationDrawer';

const res = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body }) as Response;
const message = (id: string, role: string, content: string) => ({ id, role, content, createdAt: '2026-12-20T10:00:00Z' });
const show = (title: string | null = 'Printer offline') => {
  const onClose = vi.fn();
  render(<ConversationDrawer conversation={{ id: 'c1', title }} onClose={onClose} />);
  return onClose;
};

describe('ConversationDrawer', () => {
  beforeEach(() => fetchWithAuth.mockReset());

  it('shows what was said, read-only, and closes', async () => {
    fetchWithAuth.mockResolvedValue(res(200, {
      session: { id: 'c1', transcriptPurgedAt: null },
      messages: [message('m1', 'user', 'Why is it offline?'), message('m2', 'assistant', 'The spooler stopped.')],
    }));
    const onClose = show();
    expect(await screen.findByText('The spooler stopped.')).toBeInTheDocument();
    expect(screen.getByText('Why is it offline?')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Printer offline' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    expect(String(fetchWithAuth.mock.calls[0]![0])).toBe('/ai/sessions/c1');
    // Read by its id: the organization in the switcher must not narrow it.
    expect(fetchWithAuth.mock.calls[0]![1]).toMatchObject({ skipOrgIdInjection: true });
    fireEvent.click(screen.getByTestId('conversation-drawer-close'));
    expect(onClose).toHaveBeenCalled();
  });

  it('says that a failed read failed, and reads again on Retry', async () => {
    fetchWithAuth.mockResolvedValueOnce(res(500, {}));
    show();
    expect(await screen.findByTestId('conversation-drawer-error')).toBeInTheDocument();
    fetchWithAuth.mockResolvedValue(res(200, { session: {}, messages: [message('m1', 'user', 'Hello there')] }));
    fireEvent.click(screen.getByTestId('conversation-drawer-error-retry'));
    expect(await screen.findByText('Hello there')).toBeInTheDocument();
  });

  it('says so when the conversation is gone, without a Retry that cannot help', async () => {
    fetchWithAuth.mockResolvedValue(res(404, { error: 'Session not found' }));
    show(null);
    expect(await screen.findByText('This conversation is no longer available to you.')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Untitled conversation' })).toBeInTheDocument();
    expect(screen.queryByTestId('conversation-drawer-error-retry')).not.toBeInTheDocument();
  });

  it('says that a transcript was removed by retention, not that nothing was said', async () => {
    fetchWithAuth.mockResolvedValue(res(200, { session: { transcriptPurgedAt: '2026-12-01T00:00:00Z' }, messages: [] }));
    show();
    expect(await screen.findByTestId('conversation-drawer-purged')).toBeInTheDocument();
    expect(screen.queryByText('This conversation has no messages.')).not.toBeInTheDocument();
  });

  it('says that a conversation without messages is empty', async () => {
    fetchWithAuth.mockResolvedValue(res(200, { session: {}, messages: [] }));
    show();
    await waitFor(() => expect(screen.getByText('This conversation has no messages.')).toBeInTheDocument());
  });
});
