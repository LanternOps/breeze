/**
 * #9840 W5 (Task 17, placement pass): the side panel is `fixed right-0
 * w-[400px]` with no backdrop on `lg+`, so while it is open it covers the right
 * end of the workspace header — "Continue in side panel" and "Create Ticket"
 * were unreachable. While the panel is open `<main>` reserves the
 * panel's width on `lg+` (below `lg` the panel has its backdrop and is an
 * overlay, so nothing is reserved there). Breeze AI, Help and Ticket reply
 * share that one panel. Real stores, and the real dock around stub tools.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const perms = vi.hoisted(() => ({ allow: true, loaded: true }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({
    permissions: !perms.loaded ? undefined : perms.allow ? [{ resource: 'ai_sessions', action: 'use' }] : [],
    can: (resource: string, action: string) => perms.loaded && perms.allow && resource === 'ai_sessions' && action === 'use',
  }),
}));
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: { subscribe: vi.fn(), getState: () => ({}) },
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/ai/AiChatSidebar', () => ({ default: () => null }));
vi.mock('@/components/help/HelpPanel', () => ({ default: () => null }));
vi.mock('@/components/tickets/TicketReplyTool', () => ({ default: () => null }));
vi.mock('./WorkspaceTabBar', () => ({
  default: ({ tabs }: { tabs: Array<{ id: string }> }) => (
    <div data-testid="workspace-tab-bar">
      {tabs.map((t) => <span key={t.id} data-testid={`mock-tab-${t.id}`} />)}
    </div>
  ),
}));
vi.mock('./WorkspaceChatPanel', () => ({ default: () => <div data-testid="workspace-chat-panel" /> }));
vi.mock('./WorkspaceEmptyState', () => ({ default: () => <div data-testid="workspace-empty-state" /> }));

import { fetchWithAuth } from '@/stores/auth';
import { useAiStore } from '@/stores/aiStore';
import { useDockStore } from '@/stores/dockStore';
import { useHelpStore } from '@/stores/helpStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { abortAllAttaches } from '@/stores/aiSessionAttach';
import DockShell from '../layout/DockShell';
import WorkspacePage from './WorkspacePage';

const fetchMock = vi.mocked(fetchWithAuth);
const PAD = 'lg:pr-[424px]';

beforeEach(() => {
  vi.clearAllMocks();
  perms.allow = true;
  perms.loaded = true;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () =>
    ({ ok: false, status: 404, json: vi.fn().mockResolvedValue({}), body: null }) as unknown as Response);
  localStorage.clear();
  useWorkspaceStore.getState().cleanupAllStreams();
  useWorkspaceStore.setState({ tabs: [], activeTabId: null });
  useAiStore.setState({ isOpen: false, sessionId: null, composerDraft: '', isStreaming: false });
  useHelpStore.setState({ isOpen: false });
  useDockStore.setState(useDockStore.getInitialState());
  window.history.replaceState(null, '', '/ai/chat');
});

afterEach(() => {
  useWorkspaceStore.getState().cleanupAllStreams();
  abortAllAttaches();
});

describe('the page while the side panel is open', () => {
  // `<main>` of the frame holds the page and, above it, the notices (the line about MFA): both make room.
  const main = () => screen.getByRole('main').className.split(/\s+/);
  const inMain = (page: React.ReactNode) => <main className="p-4 md:p-6"><p>A notice</p>{page}</main>;

  it('reserves the panel width on lg+ while the panel is open', () => {
    useDockStore.setState({ shown: 'ai' });
    render(inMain(<WorkspacePage />));
    // 400px for the panel, and the 24px that `md:p-6` leaves beside it.
    expect(main()).toEqual(['p-4', 'md:p-6', 'transition-[padding]', 'duration-300', PAD]);
    // Not twice.
    expect(screen.getByTestId('workspace-page').className).not.toContain('pr-[');
  });

  it('reserves nothing while the panel is closed', () => {
    render(inMain(<WorkspacePage />));
    expect(main().filter((name) => name.includes('pr-'))).toEqual([]);
  });

  it.each([
    ['Breeze AI', () => useAiStore.getState().open(), () => useAiStore.getState().close()],
    ['Help', () => useHelpStore.getState().open(), () => useHelpStore.getState().close()],
  ])('makes room for %s as it opens and closes', (_tool, open, close) => {
    render(<><DockShell />{inMain(<WorkspacePage />)}</>);
    expect(main()).not.toContain(PAD);
    act(open);
    expect(main()).toContain(PAD);
    act(close);
    expect(main()).not.toContain(PAD);
  });

  it('gives the room back when the page goes', () => {
    useDockStore.setState({ shown: 'ai' });
    const view = render(inMain(<WorkspacePage />));
    view.rerender(inMain(null));
    expect(main()).toEqual(['p-4', 'md:p-6']);
  });

  it('the access-denied branch renders without the workspace root', () => {
    perms.allow = false;
    useAiStore.setState({ isOpen: true });
    render(<WorkspacePage />);
    expect(screen.getByTestId('workspace-access-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('workspace-page')).toBeNull();
  });
});

describe('the height of the page', () => {
  // A window 800 high: 64 of top bar, then main with 24 of padding, a notice of 52, and the page.
  const box = (top: number, height: number) => ({ top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
  const measured = (noticeHeight: number) => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.tagName === 'MAIN' ? 736 : 0; });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.tagName === 'MAIN' ? box(64, 736) : box(64 + 24 + noticeHeight, 0);
    });
  };
  const page = (notice: boolean) => <main style={{ paddingBottom: 24 }}>{notice && <p>A notice</p>}<WorkspacePage /></main>;
  afterEach(() => vi.restoreAllMocks());

  it('ends at the bottom of the window below a notice, also when the permissions come late', () => {
    measured(52);
    perms.loaded = false;
    const view = render(page(true));
    expect(screen.queryByTestId('workspace-page')).toBeNull();
    perms.loaded = true;
    view.rerender(page(true));
    // 736 of main, less 24 + 52 above and 24 below.
    expect(screen.getByTestId('workspace-page')).toHaveStyle({ height: '636px' });
  });

  it('takes the room back when the notice goes', async () => {
    measured(52);
    const view = render(page(true));
    measured(0);
    view.rerender(page(false));
    await waitFor(() => expect(screen.getByTestId('workspace-page')).toHaveStyle({ height: '688px' }));
  });

  it('a chat without messages keeps the height that it needs in a low window, and one with messages does not', () => {
    measured(300);
    const tab = (messages: unknown[]) => ({ tabs: [{ id: 't1', sessionId: null, title: 'Chat', messages }], activeTabId: 't1' }) as unknown as Partial<ReturnType<typeof useWorkspaceStore.getState>>;
    useWorkspaceStore.setState(tab([]));
    render(page(true));
    expect(screen.getByTestId('workspace-page')).toHaveStyle({ height: '576px' });
    act(() => useWorkspaceStore.setState(tab([{ id: 'm1', role: 'user', content: 'Hello' }])));
    expect(screen.getByTestId('workspace-page')).toHaveStyle({ height: '420px' });
  });

  it('is as high as its content on paper', () => {
    measured(52);
    render(page(true));
    expect(screen.getByTestId('workspace-page')).toHaveClass('print:h-auto!');
  });
});

describe('persisted workspace tabs', () => {
  it('five persisted breeze-workspace tabs survive the move to /ai/chat', async () => {
    const ids = ['t1', 't2', 't3', 't4', 't5'];
    localStorage.setItem('breeze-workspace', JSON.stringify({
      state: {
        tabs: ids.map((id, i) => ({
          id,
          sessionId: null,
          title: `Chat ${i + 1}`,
          isTitleCustom: false,
          contextLabel: null,
          pageContext: null,
        })),
        activeTabId: 't3',
      },
      version: 0,
    }));
    window.history.replaceState(null, '', '/ai/chat');
    await act(async () => {
      await useWorkspaceStore.persist.rehydrate();
    });
    expect(useWorkspaceStore.getState().tabs).toHaveLength(5);

    render(<WorkspacePage />);
    await waitFor(() => expect(screen.getByTestId('workspace-tab-bar')).toBeInTheDocument());
    for (const id of ids) expect(screen.getByTestId(`mock-tab-${id}`)).toBeInTheDocument();
    expect(useWorkspaceStore.getState().activeTabId).toBe('t3');
  });
});
