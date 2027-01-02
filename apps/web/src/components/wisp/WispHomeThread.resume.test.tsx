/**
 * What the buttons under a read-only Wisp history do, on the real chat store:
 * "Continue it here" and "Try again" resume the conversation on screen while
 * it is still active, and start another only when it has ended.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../ai/useMayFlagConversation', () => ({ useMayFlagConversation: () => 'none' }));
vi.mock('@/stores/orgStore', () => ({ useOrgStore: { getState: () => ({ currentOrgId: null }) } }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/wispCheckInsApi', () => ({ listWispCheckIns: vi.fn(async () => []), cancelWispCheckIn: vi.fn() }));
vi.mock('../ai/AiChatMessages', () => ({
  default: (p: { messages: Array<{ id: string; content: string }> }) => (
    <ul data-testid="messages">{p.messages.map((m) => <li key={m.id}>{m.content}</li>)}</ul>
  ),
}));
vi.mock('../ai/AiChatInput', () => ({ default: () => <div data-testid="composer" /> }));
vi.mock('../ai/AiThinkingIndicator', () => ({ default: () => null, approvalWaitFromPending: () => null }));
vi.mock('../ai/AiModelPicker', () => ({ default: () => null }));
vi.mock('../ai/AiContinuationPrompt', () => ({ default: () => null }));
vi.mock('./WispEntityPicker', () => ({ default: () => null }));

import { fetchWithAuth } from '@/stores/auth';
import { useAiStore } from '@/stores/aiStore';
import WispHomeThread from './WispHomeThread';

const fetchMock = vi.mocked(fetchWithAuth);
const wisp = {
  grantId: 'g-1', threadId: 'th-1', scopeOrgId: null, focusOrgId: null, focusOrgName: null, status: 'active' as const,
  expiresAt: '2027-12-01T00:00:00Z', summary: '', budgetCentsPerDay: 200, floorTickMinutes: 30, wideningAvailable: false,
};
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;

/** The server's sessions: id → status and grant. A create adds `s-new-<n>`, unless `refuseCreate` answers it. */
let sessions: Record<string, { status: string; wispGrantId: string | null }>;
let refuseCreate: null | (() => Response);
let timeline: () => unknown[];
let created: string[];

const view = (lastSessionId: string | null) => (
  <WispHomeThread wisp={wisp} lastSessionId={lastSessionId} scopeLabel="All organizations" links={[]} onLinksChange={() => {}} />
);
const bound = () => useAiStore.getState().sessionId;
const pickInPanel = (id: string) => act(async () => { await useAiStore.getState().switchSession(id); });

beforeEach(() => {
  sessions = { 's-plain': { status: 'active', wispGrantId: null } };
  refuseCreate = null;
  timeline = () => [];
  created = [];
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  useAiStore.setState({
    sessionId: null, sessionOrgId: null, hydratedSessionId: null, sessionWispGrantId: null, messages: [], isLoading: false,
    isStreaming: false, error: null, errorCode: null, errorStatus: null, pageContext: null, wisp: null, wispTabResume: null,
  });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/ai/sessions' && init?.method === 'POST') {
      if (refuseCreate) return refuseCreate();
      const id = `s-new-${created.length + 1}`;
      created.push(id);
      sessions[id] = { status: 'active', wispGrantId: 'g-1' };
      return json({ id, orgId: null });
    }
    if (url.includes('/timeline')) return json({ data: { items: timeline(), nextCursor: null } });
    const id = /^\/ai\/sessions\/([^/?]+)$/.exec(url)?.[1];
    if (id) {
      const at = new Date(Date.now() - 60_000).toISOString();
      return sessions[id]
        ? json({ session: { id, type: 'general', orgId: null, createdAt: at, lastActivityAt: at, ...sessions[id] }, messages: [] })
        : json({ error: 'not found' }, 404);
    }
    return json({ data: [] });
  });
});

describe('Continue it here', () => {
  it('resumes the thread’s active conversation and creates none', async () => {
    sessions['s-live'] = { status: 'active', wispGrantId: 'g-1' };
    render(view('s-live'));
    await screen.findByTestId('composer');
    expect(bound()).toBe('s-live');

    await pickInPanel('s-plain');
    fireEvent.click(await screen.findByText('Continue it here'));
    await screen.findByTestId('composer');
    expect(bound()).toBe('s-live');
    expect(created).toEqual([]);
  });

  it('resumes the conversation that was started here, before the page has read its id', async () => {
    render(view(null));
    await screen.findByTestId('composer');
    expect(bound()).toBe('s-new-1');

    await pickInPanel('s-plain');
    fireEvent.click(await screen.findByText('Continue it here'));
    await screen.findByTestId('composer');
    expect(bound()).toBe('s-new-1');
    expect(created).toEqual(['s-new-1']);
  });

  it('starts a new conversation when the old one has ended', async () => {
    sessions['s-live'] = { status: 'active', wispGrantId: 'g-1' };
    render(view('s-live'));
    await screen.findByTestId('composer');

    await pickInPanel('s-plain');
    sessions['s-live'].status = 'closed';
    fireEvent.click(await screen.findByText('Continue it here'));
    await screen.findByTestId('composer');
    expect(created).toEqual(['s-new-1']);
    expect(bound()).toBe('s-new-1');
  });

  it('resumes the newer conversation of another window when the one shown here has ended', async () => {
    sessions['s-live'] = { status: 'active', wispGrantId: 'g-1' };
    const page = render(view('s-live'));
    await screen.findByTestId('composer');

    await pickInPanel('s-plain');
    sessions['s-live'].status = 'closed';
    sessions['s-other-window'] = { status: 'active', wispGrantId: 'g-1' };
    page.rerender(view('s-other-window'));
    fireEvent.click(await screen.findByText('Continue it here'));
    await screen.findByTestId('composer');
    expect(bound()).toBe('s-other-window');
    expect(created).toEqual([]);
  });
});

describe('Try again', () => {
  it.each([
    ['a failed open', { error: 'Busy' }, 500, 'wisp-home-thread-retry'],
    ['no model provider', { error: 'AI is not configured', code: 'ai_not_configured' }, 503, 'wisp-home-thread-not-configured-retry'],
  ])('after %s resumes the thread’s last conversation once it is active, and creates none', async (_name, body, status, button) => {
    refuseCreate = () => json(body, status);
    const page = render(view(null));
    const retry = await screen.findByTestId(button);

    // The page's next read names a conversation another window has started meanwhile.
    refuseCreate = null;
    sessions['s-live'] = { status: 'active', wispGrantId: 'g-1' };
    page.rerender(view('s-live'));
    fireEvent.click(retry);
    await screen.findByTestId('composer');
    expect(bound()).toBe('s-live');
    expect(created).toEqual([]);
  });

  it('starts a conversation when there is none to resume', async () => {
    refuseCreate = () => json({ error: 'Busy' }, 500);
    render(view(null));
    const retry = await screen.findByTestId('wisp-home-thread-retry');
    refuseCreate = null;
    fireEvent.click(retry);
    await waitFor(() => expect(bound()).toBe('s-new-1'));
  });
});

describe('why the conversation is not open here', () => {
  const MOVED = 'The side panel has moved on from this conversation.';
  const FAILED = 'Could not open the conversation.';
  const start = async () => {
    render(view(null));
    await screen.findByTestId('composer');
  };

  it.each([
    ['wisp_disabled', 'Wisp is off for this partner', 404, true],
    ['grant_inactive', 'The Wisp grant is not active', 409, true],
    ['grant_inactive', 'The Wisp grant is not active', 409, false],
  ])('a refused next session (%s) says that it could not be opened and why, not that the panel moved on', async (code, error, status, closedFirst) => {
    await start();
    refuseCreate = () => json({ error, code }, status);
    if (closedFirst) await act(async () => { await useAiStore.getState().closeSession(); });
    await act(async () => { await useAiStore.getState().createSession({ wispGrantId: 'g-1' }); });
    const notice = await screen.findByTestId('wisp-home-thread-failed');
    expect(notice).toHaveTextContent(FAILED);
    expect(notice).toHaveTextContent(error);
    expect(notice).not.toHaveTextContent(MOVED);
    expect(screen.getByTestId('wisp-home-thread-retry')).toHaveTextContent('Try again');

    // Dismissing the error in the panel does not turn it into "moved on".
    act(() => useAiStore.getState().clearError());
    expect(notice).toHaveTextContent(error);
    expect(notice).not.toHaveTextContent(MOVED);
  });

  it('a first open that is refused says why', async () => {
    refuseCreate = () => json({ error: 'The Wisp grant is not active', code: 'grant_inactive' }, 409);
    render(view(null));
    expect(await screen.findByTestId('wisp-home-thread-failed')).toHaveTextContent('The Wisp grant is not active');
  });

  it('another chat picked while the conversation opens is "moved on", not a failure', async () => {
    let answer!: (r: Response) => void;
    const held = new Promise<Response>((r) => { answer = r; });
    refuseCreate = () => held as unknown as Response;
    render(view(null));
    await screen.findByTestId('wisp-home-thread-binding');
    await pickInPanel('s-plain');
    await act(async () => { answer(json({ id: 's-late', orgId: null })); });
    const notice = await screen.findByTestId('wisp-home-thread-failed');
    expect(notice).toHaveTextContent(MOVED);
    expect(notice).not.toHaveTextContent(FAILED);
  });

  it('the panel leaving Wisp for its own empty tab is "moved on", also after an error in that tab', async () => {
    await start();
    await act(async () => { await useAiStore.getState().selectPanelTab('session'); });
    expect(await screen.findByTestId('wisp-home-thread-failed')).toHaveTextContent(MOVED);
    act(() => useAiStore.setState({ error: 'Failed to create session' }));
    expect(screen.getByTestId('wisp-home-thread-failed')).toHaveTextContent(MOVED);
    expect(screen.getByTestId('wisp-home-thread-failed')).not.toHaveTextContent('Failed to create session');
  });
});
