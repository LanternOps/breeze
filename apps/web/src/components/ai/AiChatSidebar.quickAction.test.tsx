import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #14155. Real sidebar + real store: the prompt was lost between the store
// opening the pane and the sidebar's own restore of the kept conversation.
vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('./AiChatMessages', () => ({ default: () => null }));
vi.mock('./AiChatInput', () => ({ default: () => null }));
vi.mock('./AiContextBadge', () => ({ default: () => null }));
vi.mock('./AiCostIndicator', () => ({ default: () => null }));

import AiChatSidebar from './AiChatSidebar';
import { useAiStore } from '@/stores/aiStore';
import { fetchWithAuth } from '@/stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const PROMPT = 'List all active deployments and their progress';

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
/** An SSE response that stays open: the assistant is still answering. */
const openStream = (): Response =>
  ({ ok: true, status: 200, body: { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {} }) } }) as unknown as Response;

const urls = (url: string) => fetchMock.mock.calls.filter(([u]) => u === url);
const posts = () => urls('/ai/sessions/s-old/messages');

function serve(session: () => Response) {
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/ai/sessions/s-old') return session();
    if (url === '/ai/sessions/s-old/stream' || url === '/ai/sessions/s-old/messages') return openStream();
    return json({ data: [] });
  });
}
const kept = (over: Record<string, unknown> = {}) => json({
  session: { status: 'active', orgId: 'org-1', type: 'general', ...over },
  messages: [{ id: 'm1', role: 'user', content: 'hello', createdAt: '2026-09-01T00:00:00.000Z' }],
});

/** A page load with a closed pane: only the id of the conversation is kept. */
async function firstClick(times = 1) {
  render(<AiChatSidebar />);
  await act(async () => {
    for (let i = 0; i < times; i++) void useAiStore.getState().askOnPickedTab(PROMPT);
    await new Promise((r) => setTimeout(r, 20));
  });
}

describe('a quick action while the side panel is closed (#14155)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useAiStore.setState({ ...useAiStore.getInitialState(), sessionId: 's-old' }, true);
  });
  afterEach(() => act(() => useAiStore.setState(useAiStore.getInitialState(), true)));

  it('the first click sends the prompt to the conversation kept from an earlier page', async () => {
    serve(() => kept());
    await firstClick();
    await waitFor(() => expect(posts()).toHaveLength(1));
    const s = useAiStore.getState();
    expect(s.isOpen).toBe(true);
    expect(s.messages.map((m) => m.content)).toEqual(['hello', PROMPT]);
    expect(s.composerDraft).toBe('');
    // The panel's own restore does not read it a second time.
    expect(urls('/ai/sessions/s-old')).toHaveLength(1);
  });

  it('a second click at once does not send it twice', async () => {
    serve(() => kept());
    await firstClick(2);
    expect(posts()).toHaveLength(1);
    expect(useAiStore.getState().composerDraft).toBe('');
  });

  it('waits in the composer when the conversation cannot be read', async () => {
    serve(() => json({ error: 'x' }, 500));
    await firstClick();
    expect(posts()).toHaveLength(0);
    expect(useAiStore.getState().composerDraft).toBe(PROMPT);
  });

  it('waits in the composer when the kept conversation is a Wisp one', async () => {
    serve(() => kept({ wispGrantId: 'grant-1' }));
    await firstClick();
    expect(posts()).toHaveLength(0);
    expect(useAiStore.getState().composerDraft).toBe(PROMPT);
  });

  it('waits in the composer while a reply is running', async () => {
    serve(() => kept());
    useAiStore.setState({ hydratedSessionId: 's-old', isStreaming: true });
    await firstClick();
    expect(posts()).toHaveLength(0);
    expect(useAiStore.getState().composerDraft).toBe(PROMPT);
  });
});
