// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react';

// jsdom doesn't implement scrollIntoView; ChatView's messages-end effect calls
// it unconditionally on every render, which would otherwise throw the moment
// the chat branch mounts.
Element.prototype.scrollIntoView = vi.fn();

// Module-level store stand-ins (mirrors App.test.tsx): a minimal zustand-hook
// substitute callable with or without a selector, plus getState/setState, so
// AppShell — and, when the Files branch renders, WorkspacePanel underneath it —
// can read/write store state without touching the real network-backed actions.
vi.mock('../../stores/chatStore', () => {
  let state: Record<string, unknown> = {};
  const useChatStore = ((selector?: (s: unknown) => unknown) =>
    (selector ? selector(state) : state)) as unknown as {
    (selector?: (s: unknown) => unknown): unknown;
    getState: () => Record<string, unknown>;
    setState: (partial: Record<string, unknown>) => void;
  };
  useChatStore.getState = () => state;
  useChatStore.setState = (partial) => {
    state = { ...state, ...partial };
  };
  return { useChatStore };
});

vi.mock('../../stores/workspaceStore', () => {
  let state: Record<string, unknown> = {};
  const useWorkspaceStore = ((selector?: (s: unknown) => unknown) =>
    (selector ? selector(state) : state)) as unknown as {
    (selector?: (s: unknown) => unknown): unknown;
    getState: () => Record<string, unknown>;
    setState: (partial: Record<string, unknown>) => void;
  };
  useWorkspaceStore.getState = () => state;
  useWorkspaceStore.setState = (partial) => {
    state = { ...state, ...partial };
  };
  return { useWorkspaceStore };
});

// The prompt notification list (#10190) comes from Rust; tests set it here.
const promptList = vi.hoisted(() => ({ entries: [] as unknown[], messages: [] as unknown[] }));
vi.mock('../../prompt/NotificationsTab', () => ({
  useNotificationList: () => ({ entries: promptList.entries, messages: promptList.messages, act: vi.fn(), error: null }),
  NotificationsTab: ({ entries, messages = [] }: { entries: unknown[]; messages?: unknown[] }) => (
    <div data-testid="notifications-tab">{entries.length + messages.length} notifications</div>
  ),
}));

// Tray events and commands come from Tauri; outside it `listen` is skipped.
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => ({ status: 500, body: '' })) }));

import { listen } from '@tauri-apps/api/event';
import { setUiContext } from '../../i18n/uiContext';
import { resetWelcomeForTests } from '../../welcome/Welcome';
import AppShell from './AppShell';
import { installDropGuard } from '../../shell/dropGuard';
import { CAPABILITIES_WAIT_MS, resetCapabilitiesForTests, useCapabilitiesStore } from '../../shell/capabilitiesStore';
import { useChatStore } from '../../stores/chatStore';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import { resetRequestsForTests, useRequestsStore } from '../../requests/requestsStore';
import { summary } from '../../requests/testFixtures';

function setChatState(overrides: Record<string, unknown> = {}) {
  const state = {
    connectionState: 'connected',
    connectionError: null,
    agentConfig: { api_url: 'https://example.test', os_username: 'todd' },
    sessionId: null,
    messages: [],
    isStreaming: false,
    error: null,
    username: 'todd',
    approvalNeeded: false,
    isFlagged: false,
    sessions: [],
    sessionsLoading: false,
    initialize: vi.fn(),
    sendMessage: vi.fn(),
    clearMessages: vi.fn(),
    flagSession: vi.fn(),
    principalChanged: vi.fn(),
    loadSession: vi.fn(),
    loadSessions: vi.fn(),
    ...overrides,
  };
  (useChatStore as unknown as { setState: (s: unknown) => void }).setState(state);
  return state;
}

// Full WorkspaceState shape (mirrors App.test.tsx / the real store's defaults)
// so that when `available: true` renders WorkspacePanel underneath the shell,
// its destructure doesn't hit undefined.
function setWorkspaceState(overrides: Record<string, unknown> = {}) {
  const state = {
    available: null,
    features: [],
    contentEnabled: false,
    contentFeatures: [],
    sources: [],
    results: [],
    entries: [],
    recent: [],
    department: [],
    filings: [],
    projects: [],
    loading: false,
    error: null,
    filingBusy: null,
    browsePath: null,
    filters: {},
    sort: { search: null, browse: { col: 'name', dir: 'asc' }, recents: { col: 'mtime', dir: 'desc' } },
    probe: vi.fn(),
    search: vi.fn(),
    browse: vi.fn(),
    loadRecents: vi.fn(),
    recordActivity: vi.fn(),
    loadFilings: vi.fn(),
    classifyEmail: vi.fn(),
    assignFiling: vi.fn(),
    fileByDrop: vi.fn(),
    setSort: vi.fn(),
    setFilter: vi.fn(),
    clearFilter: vi.fn(),
    ...overrides,
  };
  (useWorkspaceStore as unknown as { setState: (s: unknown) => void }).setState(state);
  return state;
}

// Drive the shell's `useSyncExternalStore` width tracking. jsdom's innerWidth is
// writable; a `resize` event flushes the external-store snapshot.
function setWidth(px: number) {
  (window as unknown as { innerWidth: number }).innerWidth = px;
  fireEvent(window, new Event('resize'));
}

beforeEach(() => {
  vi.clearAllMocks();
  // Welcome has been seen unless a test says otherwise (#13240 W01 Task 5).
  localStorage.setItem('breeze-assist-welcome-seen', '1');
  setChatState();
  setWorkspaceState();
});

// jsdom's default innerWidth (1024) is "wide"; restore it so width tweaks in one
// test don't leak into the next.
afterEach(() => {
  setWidth(1024);
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

const tab = (name: string | RegExp) => screen.getByRole('tab', { name });
const header = () => screen.getByTestId('shell-header');

it('renders exactly one shell header, even with the Files panel embedded', () => {
  setWorkspaceState({ available: true });
  render(<AppShell />);
  fireEvent.click(tab('Files'));
  expect(screen.getAllByTestId('shell-header')).toHaveLength(1);
});

it('opens on Home by default, even when Files is available', () => {
  setWorkspaceState({ available: true });
  render(<AppShell />);
  expect(tab('Home')).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByTestId('home-tab')).toBeInTheDocument();
  expect(screen.queryByTestId('workspace-panel')).not.toBeInTheDocument();
});

it('shows Home, Assistant, This computer and Files tabs; Requests stays hidden while off', () => {
  setWorkspaceState({ available: true });
  render(<AppShell />);
  expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
    'Home',
    'Assistant',
    'This computer',
    'Files',
  ]);
});

it('hides the Files tab when the workspace capability is unavailable', () => {
  setWorkspaceState({ available: false });
  render(<AppShell />);
  expect(screen.queryByRole('tab', { name: 'Files' })).not.toBeInTheDocument();
});

it('the header shows the logo, the app name and the tabs the same way on every tab; the band only on Home', () => {
  setWorkspaceState({ available: true });
  render(<AppShell />);
  const look = () => ({
    className: header().className,
    style: header().getAttribute('style'),
    variant: header().getAttribute('data-variant'),
    firstTwo: Array.from(header().children)
      .slice(0, 2)
      .map((el) => `${el.tagName}.${el.className}`),
  });
  const home = look();
  expect(home.firstTwo[1]).toMatch(/^NAV\.ws-shell-tabs/);
  expect(screen.getByTestId('home-band')).toBeInTheDocument();
  for (const name of ['Assistant', 'This computer', 'Files']) {
    fireEvent.click(tab(name));
    expect(look()).toEqual(home);
    expect(screen.queryByTestId('home-band')).not.toBeInTheDocument();
    expect(within(header()).getByTestId('shell-logo')).toBeInTheDocument();
    expect(within(header()).getByText('Breeze Assist')).toBeInTheDocument();
    expect(within(header()).getByRole('tablist')).toBeInTheDocument();
  }
  fireEvent.click(tab('Home'));
  expect(look()).toEqual(home);
  expect(screen.getByTestId('home-band')).toBeInTheDocument();
});

it('switches tabs without unmounting the shell header', () => {
  render(<AppShell />);
  const before = header();
  fireEvent.click(tab('Assistant'));
  expect(screen.getByTestId('chat-view')).toBeInTheDocument();
  fireEvent.click(tab('This computer'));
  expect(screen.getByTestId('computer-tab')).toBeInTheDocument();
  expect(header()).toBe(before);
});

describe('tray events', () => {
  type Handler = (event?: { payload: unknown }) => void;
  const handlers = new Map<string, Handler>();
  beforeEach(() => {
    handlers.clear();
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    vi.mocked(listen).mockImplementation(async (event: string, cb: unknown) => {
      handlers.set(event, cb as Handler);
      return () => handlers.delete(event);
    });
  });

  it('show-device-info opens the computer tab', async () => {
    render(<AppShell />);
    await act(async () => {});
    act(() => handlers.get('show-device-info')!());
    expect(tab('This computer')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('computer-tab')).toBeInTheDocument();
  });

  it('show-assistant opens the assistant tab', async () => {
    render(<AppShell />);
    await act(async () => {});
    act(() => handlers.get('show-assistant')!());
    expect(tab('Assistant')).toHaveAttribute('aria-selected', 'true');
  });

  it('show-welcome (a click on the first-run notice) shows Welcome', async () => {
    render(<AppShell />);
    await act(async () => {});
    expect(screen.queryByTestId('welcome')).toBeNull();
    act(() => handlers.get('show-welcome')!());
    expect(screen.getByTestId('welcome')).toBeInTheDocument();
    resetWelcomeForTests();
  });

  it('show-send-request (tray "Send a request") opens the form when requests are on and the assistant when off', async () => {
    const { unmount } = render(<AppShell />);
    await act(async () => {});
    act(() => handlers.get('show-send-request')!());
    expect(tab('Assistant')).toHaveAttribute('aria-selected', 'true');
    unmount();

    localStorage.setItem('breeze-assist-capabilities', JSON.stringify({ assistant: 'on', requests: 'on', firstTab: 'home' }));
    resetCapabilitiesForTests({ keepStorage: true });
    render(<AppShell />);
    await act(async () => {});
    act(() => handlers.get('show-send-request')!());
    expect(tab(/^Requests/)).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('request-form')).toBeInTheDocument();
    localStorage.removeItem('breeze-assist-capabilities');
    resetCapabilitiesForTests();
  });

  it('show-requests bypasses unseen Welcome and opens the Requests tab', async () => {
    localStorage.removeItem('breeze-assist-welcome-seen');
    localStorage.setItem('breeze-assist-capabilities', JSON.stringify({ assistant: 'on', requests: 'on', firstTab: 'home' }));
    resetCapabilitiesForTests({ keepStorage: true });
    render(<AppShell />);
    await act(async () => {});
    act(() => handlers.get('show-requests')!());
    expect(screen.queryByTestId('welcome')).toBeNull();
    expect(tab(/^Requests/)).toHaveAttribute('aria-selected', 'true');
    localStorage.removeItem('breeze-assist-capabilities');
    resetCapabilitiesForTests();
  });

  it('show-requests (tray "My requests", a click on a reply notice) opens the Requests tab', async () => {
    localStorage.setItem('breeze-assist-capabilities', JSON.stringify({ assistant: 'on', requests: 'on', firstTab: 'home' }));
    resetCapabilitiesForTests({ keepStorage: true });
    render(<AppShell />);
    await act(async () => {});
    expect(handlers.has('requests-unread-updated')).toBe(true);
    act(() => handlers.get('show-requests')!());
    expect(tab(/^Requests/)).toHaveAttribute('aria-selected', 'true');
    localStorage.removeItem('breeze-assist-capabilities');
    resetCapabilitiesForTests();
  });

  describe('open-request', () => {
    const originalOpen = useRequestsStore.getState().open;
    const open = vi.fn(originalOpen);
    beforeEach(async () => {
      localStorage.setItem('breeze-assist-capabilities', JSON.stringify({ assistant: 'on', requests: 'on', firstTab: 'home' }));
      resetCapabilitiesForTests({ keepStorage: true });
      useRequestsStore.setState({ open });
      render(<AppShell />);
      await act(async () => {});
    });

    afterEach(() => {
      useRequestsStore.setState({ open: originalOpen });
      resetRequestsForTests();
      resetCapabilitiesForTests();
    });

    it("open-request opens that request's thread", async () => {
      const id = 'abcdef01-2345-4678-9abc-def012345678';
      await act(async () => handlers.get('open-request')!({ payload: { requestId: id.toUpperCase() } }));
      expect(tab(/^Requests/)).toHaveAttribute('aria-selected', 'true');
      expect(open).toHaveBeenCalledWith(id);
      expect(useRequestsStore.getState().view).toEqual({ kind: 'thread', id });
    });

    it('ignores malformed payloads without navigating or opening a thread', () => {
      for (const payload of [{ requestId: '../x' }, { requestId: '' }, { requestId: 42 }, {}, null]) {
        act(() => handlers.get('open-request')!({ payload }));
      }
      expect(tab('Home')).toHaveAttribute('aria-selected', 'true');
      expect(open).not.toHaveBeenCalled();
    });
  });

  it('does not follow the unread count while requests are off', async () => {
    render(<AppShell />);
    await act(async () => {});
    expect(handlers.has('requests-unread-updated')).toBe(false);
  });

  it("names the Notifications tab in the person's language before the agent has sent one", async () => {
    act(() => setUiContext({ locale: 'de-DE' }));
    render(<AppShell />);
    await act(async () => {});
    act(() => handlers.get('show-notifications')!());
    expect(tab('Benachrichtigungen')).toHaveAttribute('aria-selected', 'true');
    act(() => setUiContext({ locale: 'en' }));
  });

  it('show-notifications opens the notifications list', async () => {
    promptList.entries = [{ promptId: 'notice:a:1' }];
    render(<AppShell />);
    await act(async () => {});
    act(() => handlers.get('show-notifications')!());
    expect(screen.getByTestId('notifications-tab')).toHaveTextContent('1 notifications');
    promptList.entries = [];
  });
});

describe('assistant', () => {
  it('renders the Flag and New actions in the assistant header', () => {
    setChatState({ sessionId: 's1' });
    render(<AppShell />);
    expect(screen.queryByRole('button', { name: 'Flag' })).not.toBeInTheDocument();
    fireEvent.click(tab('Assistant'));
    expect(screen.getByRole('button', { name: 'Flag' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New' })).toBeInTheDocument();
  });

  it('past conversations open from the assistant header and go back to the chat', () => {
    setChatState({
      sessions: [{ id: 's1', title: 'Past conversation', updatedAt: new Date().toISOString(), turnCount: 2 }],
    });
    render(<AppShell />);
    fireEvent.click(tab('Assistant'));
    fireEvent.click(screen.getByRole('button', { name: 'Past conversations' }));
    expect(screen.getByText('Past conversation')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-view')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByTestId('chat-view')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Past conversations' }));
    fireEvent.click(screen.getByText('Past conversation'));
    expect(useChatStore.getState().loadSession).toHaveBeenCalledWith('s1');
    expect(screen.getByTestId('chat-view')).toBeInTheDocument();
  });

  it('shows the chat error banner on the assistant tab', () => {
    setChatState({ error: 'stream disconnected' });
    render(<AppShell />);
    fireEvent.click(tab('Assistant'));
    expect(screen.getByText('stream disconnected')).toBeInTheDocument();
  });
});

describe('files and the chat side panel', () => {
  const openFiles = () => {
    render(<AppShell />);
    fireEvent.click(tab('Files'));
  };

  it('opens a chat side panel on wide windows while the Files panel stays mounted', () => {
    setWidth(1000);
    setWorkspaceState({ available: true });
    openFiles();
    expect(screen.queryByTestId('chat-panel')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('chat-toggle'));
    const panel = screen.getByTestId('chat-panel');
    expect(within(panel).getByTestId('chat-view')).toBeInTheDocument();
    expect(screen.getByTestId('workspace-panel')).toBeInTheDocument();
  });

  it('closing the chat panel unmounts it while the Files panel stays put', () => {
    setWidth(1000);
    setWorkspaceState({ available: true });
    openFiles();
    fireEvent.click(screen.getByTestId('chat-toggle'));
    fireEvent.click(screen.getByTestId('chat-toggle'));
    expect(screen.queryByTestId('chat-panel')).not.toBeInTheDocument();
    expect(screen.getByTestId('workspace-panel')).toBeInTheDocument();
  });

  it('on narrow windows the chat toggle opens the assistant tab instead of a panel', () => {
    setWidth(500);
    setWorkspaceState({ available: true });
    openFiles();
    fireEvent.click(screen.getByTestId('chat-toggle'));
    expect(tab('Assistant')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('chat-view')).toBeInTheDocument();
    expect(screen.queryByTestId('workspace-panel')).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-panel')).not.toBeInTheDocument();
  });

  it('converts an open panel to the assistant tab across the breakpoint without losing composer text', () => {
    setWidth(1000);
    setWorkspaceState({ available: true });
    openFiles();
    fireEvent.click(screen.getByTestId('chat-toggle'));
    fireEvent.change(screen.getByPlaceholderText('Ask me anything...'), { target: { value: 'draft in flight' } });
    setWidth(500);
    expect(screen.queryByTestId('chat-panel')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-view')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Ask me anything...')).toHaveValue('draft in flight');
  });

  it('shows the approval line when a chat panel is open on Files', () => {
    setWidth(1000);
    setChatState({ approvalNeeded: true });
    setWorkspaceState({ available: true });
    openFiles();
    fireEvent.click(screen.getByTestId('chat-toggle'));
    expect(screen.getByText('This step needs approval from your IT team.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(allow|deny)$/i })).toBeNull();
  });
});

// #10190 (W02, dormant): Notifications appears only while the list has entries.
it('Notifications appears only when there are entries', () => {
  promptList.entries = [];
  const { unmount } = render(<AppShell />);
  expect(screen.queryByRole('tab', { name: 'Notifications' })).not.toBeInTheDocument();
  unmount();

  promptList.entries = [{ promptId: 'notice:a:1' }];
  render(<AppShell />);
  fireEvent.click(tab('Notifications'));
  expect(screen.getByTestId('notifications-tab')).toHaveTextContent('1 notifications');
  promptList.entries = [];
});

// #10190 W04: message cards are in the one list, so a message alone shows it.
it('shows the Notifications tab for a message card alone', () => {
  promptList.messages = [{ messageId: 'm-1' }];
  render(<AppShell />);
  fireEvent.click(tab('Notifications'));
  expect(screen.getByTestId('notifications-tab')).toHaveTextContent('1 notifications');
  promptList.messages = [];
});

// #10190 W06 (OD-6 (b)): "Report a problem" on the remote-session pill. Rust
// sets `#request-support/<locale>/<sessionId>` and shows the window; the shell
// opens the assistant with a draft in that locale naming the session, then
// clears the hash so a reload does not repeat it.
describe('Request Support from the session pill', () => {
  const SESSION = '8d1f6c2e-0b5a-4f7e-9a3c-2e4b6d8f0a1c';
  const box = () => screen.getByPlaceholderText('Ask me anything...') as HTMLTextAreaElement;
  afterEach(() => {
    window.history.replaceState(null, '', window.location.pathname);
  });

  it('the request-support hash still opens the assistant with the report draft', async () => {
    window.history.replaceState(null, '', `#request-support/en/${SESSION}`);
    render(<AppShell />);
    await act(async () => {});
    expect(tab('Assistant')).toHaveAttribute('aria-selected', 'true');
    expect(box().value).toBe(`Problem with remote session ${SESSION}: `);
    expect(window.location.hash).toBe('');
  });

  it('the request-support hash opens the form when requests are on and the assistant when off', async () => {
    localStorage.setItem('breeze-assist-capabilities', JSON.stringify({ assistant: 'on', requests: 'on', firstTab: 'home' }));
    resetCapabilitiesForTests({ keepStorage: true });
    resetRequestsForTests();
    window.history.replaceState(null, '', `#request-support/de-DE/${SESSION}`);
    render(<AppShell />);
    await act(async () => {});
    expect(tab(/^Requests/)).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByLabelText('What do you need help with?')).toHaveValue(`Problem mit der Remotesitzung ${SESSION}: `);
    expect(screen.queryByTestId('chat-view')).not.toBeInTheDocument();
    expect(window.location.hash).toBe('');
    // Cancel keeps the draft: reporting the same session again adds nothing.
    act(() => useRequestsStore.getState().show({ kind: 'list' }));
    await act(async () => {
      window.history.replaceState(null, '', `#request-support/de-DE/${SESSION}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(screen.getByLabelText('What do you need help with?')).toHaveValue(`Problem mit der Remotesitzung ${SESSION}: `);
    localStorage.removeItem('breeze-assist-capabilities');
    resetCapabilitiesForTests();
    resetRequestsForTests();
  });

  it("pre-fills the draft in the session prompt's locale", async () => {
    window.history.replaceState(null, '', `#request-support/de-DE/${SESSION}`);
    render(<AppShell />);
    await act(async () => {});
    expect(box().value).toBe(`Problem mit der Remotesitzung ${SESSION}: `);
  });

  it('reporting the same session again adds nothing to the question in the assistant', async () => {
    window.history.replaceState(null, '', `#request-support/en/${SESSION}`);
    render(<AppShell />);
    await act(async () => {});
    fireEvent.change(box(), { target: { value: `Problem with remote session ${SESSION}: no picture` } });
    await act(async () => {
      window.history.replaceState(null, '', `#request-support/en/${SESSION}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(box().value).toBe(`Problem with remote session ${SESSION}: no picture`);
  });

  it('opens it when the hash arrives while the window is already up', async () => {
    render(<AppShell />);
    await act(async () => {});
    expect(screen.getByTestId('home-tab')).toBeInTheDocument();
    await act(async () => {
      window.history.replaceState(null, '', `#request-support/pt-BR/${SESSION}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(screen.getByTestId('chat-view')).toBeInTheDocument();
    expect(box().value).toBe(`Problema com a sessão remota ${SESSION}: `);
    expect(window.location.hash).toBe('');
  });

  describe('on a cold start, before the server has answered', () => {
    const hold = () => useCapabilitiesStore.setState({ refresh: () => new Promise<void>(() => {}) });
    afterEach(() => {
      vi.useRealTimers();
      resetCapabilitiesForTests();
      resetRequestsForTests();
    });

    it('the hash waits for the capabilities and opens the form when they say requests are on', async () => {
      resetCapabilitiesForTests();
      resetRequestsForTests();
      hold();
      window.history.replaceState(null, '', `#request-support/en/${SESSION}`);
      render(<AppShell />);
      await act(async () => {});
      expect(screen.getByTestId('home-tab')).toBeInTheDocument();
      await act(async () =>
        useCapabilitiesStore.setState({ server: { assistant: 'on', requests: 'on', firstTab: 'home' }, answered: true }),
      );
      expect(tab(/^Requests/)).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByLabelText('What do you need help with?')).toHaveValue(`Problem with remote session ${SESSION}: `);
    });

    it('with no answer it opens the assistant after a bounded wait, as today', async () => {
      vi.useFakeTimers();
      resetCapabilitiesForTests();
      hold();
      window.history.replaceState(null, '', `#request-support/en/${SESSION}`);
      render(<AppShell />);
      await act(async () => {});
      expect(screen.queryByTestId('chat-view')).not.toBeInTheDocument();
      await act(async () => vi.advanceTimersByTimeAsync(CAPABILITIES_WAIT_MS));
      expect(tab('Assistant')).toHaveAttribute('aria-selected', 'true');
      expect(box().value).toBe(`Problem with remote session ${SESSION}: `);
    });
  });

  it('the hash waits in the address while Assist is still connecting, and is taken once that is settled', async () => {
    setChatState({ connectionState: 'connecting' });
    window.history.replaceState(null, '', `#request-support/en/${SESSION}`);
    const view = render(<AppShell />);
    await act(async () => {});
    expect(window.location.hash).not.toBe('');
    setChatState({ connectionState: 'connected' });
    view.rerender(<AppShell />);
    await act(async () => {});
    expect(window.location.hash).toBe('');
    expect(box().value).toBe(`Problem with remote session ${SESSION}: `);
  });

  it('a request opened from a notice before there is a connection is loaded once there is one', async () => {
    resetRequestsForTests();
    const open = vi.fn(async () => {});
    useRequestsStore.setState({ view: { kind: 'thread', id: 'r1' }, thread: null, open });
    setChatState({ connectionState: 'connecting' });
    const view = render(<AppShell />);
    expect(open).not.toHaveBeenCalled();
    setChatState({ connectionState: 'connected' });
    view.rerender(<AppShell />);
    await act(async () => {});
    expect(open).toHaveBeenCalledWith('r1');
    resetRequestsForTests();
  });

  it('ignores any other hash, a malformed locale and a malformed session id', async () => {
    for (const hash of [
      '#request-support/en/bad<id>',
      `#request-support/EN/${SESSION}`,
      `#request-support/${SESSION}`,
      `#request-support/en/${SESSION}/x`,
    ]) {
      window.history.replaceState(null, '', hash);
      const { unmount } = render(<AppShell />);
      await act(async () => {});
      expect(screen.getByTestId('home-tab')).toBeInTheDocument();
      expect(screen.queryByTestId('chat-view')).not.toBeInTheDocument();
      unmount();
    }
  });
});

// #13240 W02 (Task 12): the shell follows what the server says Assist may
// offer (last answer kept in localStorage, read at start).
describe('server capabilities', () => {
  const seed = (caps: Record<string, unknown>) => {
    localStorage.setItem('breeze-assist-capabilities', JSON.stringify(caps));
    resetCapabilitiesForTests({ keepStorage: true });
  };
  afterEach(() => {
    localStorage.removeItem('breeze-assist-capabilities');
    resetCapabilitiesForTests();
  });

  it('the first tab follows the server\'s firstTab', () => {
    seed({ assistant: 'on', requests: 'off', firstTab: 'computer' });
    render(<AppShell />);
    expect(tab('This computer')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('computer-tab')).toBeInTheDocument();
  });

  it('opens on Home when the first tab is unavailable', () => {
    seed({ assistant: 'off', requests: 'off', firstTab: 'assistant' });
    render(<AppShell />);
    expect(tab('Home')).toHaveAttribute('aria-selected', 'true');
  });

  it('the assistant tab and tile are hidden when the server says off', () => {
    seed({ assistant: 'off', requests: 'off', firstTab: 'home' });
    render(<AppShell />);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Home', 'This computer']);
    expect(screen.queryByRole('button', { name: /Ask the assistant/ })).toBeNull();
    // Home and This computer keep working.
    expect(screen.getByTestId('home-computer')).toBeInTheDocument();
    fireEvent.click(tab('This computer'));
    expect(screen.getByTestId('computer-tab')).toBeInTheDocument();
  });

  it('the Requests tab appears when requests are on, with Home tiles in place of the contact card', () => {
    seed({ assistant: 'on', requests: 'on', firstTab: 'home' });
    render(<AppShell />);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Home', 'Assistant', 'Requests', 'This computer']);
    expect(screen.getByRole('button', { name: /My requests/ })).toBeInTheDocument();
  });

  it('the Requests tab badge counts requests with unread replies', async () => {
    seed({ assistant: 'on', requests: 'on', firstTab: 'home' });
    resetRequestsForTests();
    useRequestsStore.setState({
      requests: [
        summary({ id: 'a', unread: true }),
        summary({ id: 'b', unread: true, state: 'waiting' }),
        summary({ id: 'c', unread: false }),
      ],
    });
    render(<AppShell />);
    await act(async () => {});
    const requests = tab(/^Requests/);
    expect(within(requests).getByTestId('tab-badge')).toHaveTextContent('2');
    expect(requests).toHaveAccessibleName('Requests 2 requests with new replies');
    act(() => useRequestsStore.setState({ requests: [summary({ id: 'a', unread: true })] }));
    expect(tab(/^Requests/)).toHaveAccessibleName('Requests 1 request with a new reply');
    act(() => useRequestsStore.setState({ requests: [summary({ id: 'a', unread: false })] }));
    expect(within(tab(/^Requests/)).queryByTestId('tab-badge')).toBeNull();
    resetRequestsForTests();
  });

  it('paused keeps the tab and shows the unavailable line', () => {
    seed({ assistant: 'paused', requests: 'off', firstTab: 'home' });
    render(<AppShell />);
    fireEvent.click(tab('Assistant'));
    expect(screen.getByText("The assistant isn't available right now.")).toBeInTheDocument();
    expect(screen.queryByTestId('chat-view')).not.toBeInTheDocument();
    // Requests are off: no button to a tab that does not exist.
    expect(screen.queryByRole('button', { name: 'Send a request' })).toBeNull();
  });
});

describe('drops never navigate the window', () => {
  let removeGuard: () => void = () => {};
  beforeEach(() => {
    removeGuard = installDropGuard();
  });
  afterEach(() => {
    removeGuard();
    localStorage.removeItem('breeze-assist-capabilities');
    resetCapabilitiesForTests();
  });

  /** Drop `types` on `target` and say whether the page cancelled it. */
  function dropOn(target: Element, types: string[], files: File[] = []): { over: boolean; drop: boolean } {
    const fire = (type: 'dragover' | 'drop') => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { types, files } });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    let over = false;
    let drop = false;
    act(() => {
      over = fire('dragover');
      drop = fire('drop');
    });
    return { over, drop };
  }

  it.each([
    ['a link', ['text/uri-list', 'text/plain'], [] as File[]],
    ['text', ['text/plain'], [] as File[]],
    ['a file', ['Files'], [new File(['x'], 'doc.pdf', { type: 'application/pdf' })]],
  ])('%s dropped on the Assistant tab is cancelled', (_name, types, files) => {
    localStorage.setItem('breeze-assist-capabilities', JSON.stringify({ assistant: 'on', requests: 'on', firstTab: 'home' }));
    resetCapabilitiesForTests({ keepStorage: true });
    render(<AppShell />);
    fireEvent.click(tab('Assistant'));
    expect(dropOn(screen.getByRole('main'), types, files)).toEqual({ over: true, drop: true });
  });

  it.each([
    ['a link', ['text/uri-list'], [] as File[]],
    ['a file', ['Files'], [new File(['x'], 'shot.png', { type: 'image/png' })]],
  ])('%s dropped on the Requests tab outside the picker is cancelled', (_name, types, files) => {
    localStorage.setItem('breeze-assist-capabilities', JSON.stringify({ assistant: 'on', requests: 'on', firstTab: 'requests' }));
    resetCapabilitiesForTests({ keepStorage: true });
    resetRequestsForTests();
    render(<AppShell />);
    expect(screen.getByTestId('requests-tab')).toBeInTheDocument();
    expect(screen.queryByTestId('screenshot-picker')).toBeNull();
    expect(dropOn(screen.getByTestId('requests-tab'), types, files)).toEqual({ over: true, drop: true });
  });

  it('text dragged into the chat composer is left to the browser; a file is cancelled', () => {
    localStorage.setItem('breeze-assist-capabilities', JSON.stringify({ assistant: 'on', requests: 'on', firstTab: 'home' }));
    resetCapabilitiesForTests({ keepStorage: true });
    render(<AppShell />);
    fireEvent.click(tab('Assistant'));
    const composer = within(screen.getByRole('main')).getByRole('textbox');
    expect(dropOn(composer, ['text/plain'])).toEqual({ over: false, drop: false });
    expect(dropOn(composer, ['Files'], [new File(['x'], 'doc.pdf', { type: 'application/pdf' })])).toEqual({ over: true, drop: true });
  });

  it('text dragged into the request text box is left to the browser; a file is cancelled', () => {
    localStorage.setItem('breeze-assist-capabilities', JSON.stringify({ assistant: 'on', requests: 'on', firstTab: 'requests' }));
    resetCapabilitiesForTests({ keepStorage: true });
    resetRequestsForTests();
    useRequestsStore.setState({ view: { kind: 'form' } });
    render(<AppShell />);
    const text = within(screen.getByTestId('request-form')).getAllByRole('textbox')[0]!;
    expect(text.tagName).toBe('TEXTAREA');
    expect(dropOn(text, ['text/plain'])).toEqual({ over: false, drop: false });
    expect(dropOn(text, ['Files'], [new File(['x'], 'doc.pdf', { type: 'application/pdf' })])).toEqual({ over: true, drop: true });
  });

  it('a drop on the header is cancelled too', () => {
    render(<AppShell />);
    expect(dropOn(header(), ['text/uri-list'])).toEqual({ over: true, drop: true });
  });
});
