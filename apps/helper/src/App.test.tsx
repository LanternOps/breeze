// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';

// jsdom doesn't implement scrollIntoView; ChatView's messages-end effect
// calls it unconditionally on every render, which would otherwise throw the
// moment the chat branch mounts.
Element.prototype.scrollIntoView = vi.fn();

// Module-level store mocks: a minimal zustand-hook stand-in (callable with
// or without a selector, plus getState/setState) so App — and, when the
// Files branch renders, WorkspacePanel underneath it — can read/write store
// state without touching the real network-backed actions. Tests configure
// state per-case via the factories below instead of driving the real
// initialize()/probe() implementations.
vi.mock('./stores/chatStore', () => {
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

vi.mock('./stores/workspaceStore', () => {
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

import App from './App';
import { resetCapabilitiesForTests, useCapabilitiesStore } from './shell/capabilitiesStore';
import { useChatStore } from './stores/chatStore';
import { useWorkspaceStore } from './stores/workspaceStore';
import { setUiContext } from './i18n/uiContext';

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
    initialize: vi.fn(),
    sendMessage: vi.fn(),
    clearMessages: vi.fn(),
    flagSession: vi.fn(),
    principalChanged: vi.fn(),
    ...overrides,
  };
  (useChatStore as unknown as { setState: (s: unknown) => void }).setState(state);
  return state;
}

// Full WorkspaceState shape (mirrors the real store's defaults — see
// WorkspacePanel.test.tsx) so that when `available: true` renders
// WorkspacePanel underneath App, its destructure doesn't hit undefined.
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

beforeEach(() => {
  vi.clearAllMocks();
  setUiContext(null);
  // Welcome has been seen unless a test says otherwise (#13240 W01 Task 5).
  localStorage.setItem('breeze-assist-welcome-seen', '1');
  setChatState();
  setWorkspaceState();
});

it('probes the workspace capability once connected with an unknown availability', () => {
  setChatState({ connectionState: 'connected', username: 'todd' });
  const ws = setWorkspaceState({ available: null });

  render(<App />);

  expect(ws.probe).toHaveBeenCalledTimes(1);
});

it.each([true, false])('opens on Home once connected (workspace available: %s)', (available) => {
  setChatState({ connectionState: 'connected', username: 'todd' });
  setWorkspaceState({ available });

  render(<App />);

  expect(screen.getByTestId('home-tab')).toBeInTheDocument();
  expect(screen.queryByTestId('workspace-panel')).not.toBeInTheDocument();
});

describe('without the agent', () => {
  const contact = { partnerName: 'Northwind IT', support: { phone: '+1 555 0100', email: null, hours: null } };
  const tab = (name: string | RegExp) => screen.getByRole('tab', { name });
  beforeEach(() => {
    localStorage.setItem('breeze-assist-contact', JSON.stringify(contact));
    localStorage.setItem('breeze-assist-capabilities', JSON.stringify({ assistant: 'on', requests: 'on', firstTab: 'home' }));
    resetCapabilitiesForTests({ keepStorage: true });
  });
  afterEach(() => {
    localStorage.clear();
    resetCapabilitiesForTests();
  });

  it.each(['disconnected', 'connecting', 'waiting-for-token', 'error'])('%s: the window opens on Home', (connectionState) => {
    setChatState({ connectionState });
    const ws = setWorkspaceState();
    render(<App />);
    expect(screen.getByTestId('home-tab')).toBeInTheDocument();
    expect(ws.probe).not.toHaveBeenCalled();
  });

  it('Home and This computer show the phone number, also where requests would take its place', () => {
    setChatState({ connectionState: 'error', connectionError: 'agent' });
    render(<App />);
    expect(screen.getByText('+1 555 0100')).toBeInTheDocument();
    fireEvent.click(tab('This computer'));
    expect(screen.getByTestId('computer-tab')).toBeInTheDocument();
    expect(screen.getByText('+1 555 0100')).toBeInTheDocument();
  });

  it.each([
    ['Assistant', "The assistant isn't available right now."],
    ['Requests', "Requests aren't available right now."],
  ])('%s says that it is not available, why, and whom to call', (name, title) => {
    const state = setChatState({ connectionState: 'error', connectionError: 'agent' });
    render(<App />);
    fireEvent.click(tab(name));
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent(title);
    expect(status).toHaveTextContent("The support program that looks after this computer isn't answering.");
    expect(status).toHaveTextContent('You can still call +1 555 0100.');
    expect(screen.queryByTestId('chat-view')).toBeNull();
    expect(screen.queryByTestId('requests-tab')).toBeNull();
    state.initialize.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(state.initialize).toHaveBeenCalledTimes(1);
  });

  it('damaged settings have their own reason', () => {
    setChatState({ connectionState: 'error', connectionError: 'settings' });
    render(<App />);
    fireEvent.click(tab('Assistant'));
    expect(screen.getByRole('status')).toHaveTextContent('are missing or damaged');
  });

  it('while it tries again the reason and the button stay, and a second press does nothing', () => {
    const state = setChatState({ connectionState: 'waiting-for-token', connectionError: 'agent' });
    render(<App />);
    fireEvent.click(tab('Assistant'));
    state.initialize.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(state.initialize).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Connecting to Breeze…');
    expect(screen.getByRole('status')).toHaveTextContent('You can still call +1 555 0100.');
  });

  it('a normal start only says that it is connecting', () => {
    setChatState({ connectionState: 'connecting' });
    render(<App />);
    fireEvent.click(tab('Assistant'));
    expect(screen.getByRole('status')).toHaveTextContent('Connecting to Breeze…');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('asks the server what Assist may offer only once connected, and then at once', () => {
    const refresh = vi.fn(async () => {});
    const loadLocal = vi.fn(async () => {});
    useCapabilitiesStore.setState({ refresh, loadLocal });
    setChatState({ connectionState: 'connecting' });
    const view = render(<App />);
    expect(loadLocal).toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    setChatState({ connectionState: 'connected' });
    view.rerender(<App key="again" />);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

// #13240 W01 Task 5: the name prompt is gone; the first open shows Welcome.
describe('Welcome replaces the name prompt', () => {
  beforeEach(() => localStorage.clear());

  it('Assist no longer asks for a name', () => {
    localStorage.setItem('breeze-assist-welcome-seen', '1');
    setChatState({ connectionState: 'connected', username: null });
    render(<App />);
    expect(screen.queryByText("What's your name?")).toBeNull();
    expect(screen.queryByRole('textbox', { name: /name/i })).toBeNull();
    expect(screen.getByTestId('home-tab')).toBeInTheDocument();
  });

  it('Welcome shows on first open and not after Get started', () => {
    setChatState({ connectionState: 'connected', username: null });
    const { unmount } = render(<App />);
    expect(screen.getByTestId('welcome')).toBeInTheDocument();
    expect(screen.getByText('Welcome.')).toBeInTheDocument();
    expect(screen.getByText('Your IT team looks after this computer. This app is how you reach them.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Get started' }));
    expect(screen.queryByTestId('welcome')).toBeNull();
    expect(screen.getByTestId('home-tab')).toBeInTheDocument();
    expect(localStorage.getItem('breeze-assist-welcome-seen')).toBe('1');
    unmount();

    render(<App />);
    expect(screen.queryByTestId('welcome')).toBeNull();
  });

  it('What is this app? reopens Welcome', () => {
    localStorage.setItem('breeze-assist-welcome-seen', '1');
    setChatState({ connectionState: 'connected', username: null });
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'What is this app?' }));
    expect(screen.getByTestId('welcome')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Get started' }));
    expect(screen.getByTestId('home-tab')).toBeInTheDocument();
  });

  it('Welcome uses the MSP welcomeTitle and welcomeMessage when set', () => {
    setUiContext({ locale: 'en', branding: { welcomeTitle: 'Hi from Example', welcomeMessage: 'Your IT team is here.' } });
    setChatState({ connectionState: 'connected', username: null });
    render(<App />);
    expect(screen.getByText('Hi from Example')).toBeInTheDocument();
    expect(screen.getByText('Your IT team is here.')).toBeInTheDocument();
    expect(screen.queryByText('Welcome.')).toBeNull();
  });

  it('Welcome follows the session locale', () => {
    setUiContext({ locale: 'pt-BR' });
    setChatState({ connectionState: 'connected', username: null });
    render(<App />);
    expect(screen.getByText('Boas-vindas.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Começar' })).toBeInTheDocument();
  });

  it('invalid branding sent to the webview is dropped, not rendered', () => {
    setUiContext({ branding: { displayName: 'x'.repeat(200), welcomeMessage: 'a\nb' } });
    setChatState({ connectionState: 'connected', username: null });
    render(<App />);
    expect(screen.getByText('Welcome.')).toBeInTheDocument();
    expect(screen.queryByText('a\nb')).toBeNull();
    expect(screen.getAllByText('Breeze Assist').length).toBeGreaterThan(0);
  });
});

describe('drops before the shell', () => {
  it('a link dropped on the connecting screen is cancelled, and text in no text box either', () => {
    setChatState({ connectionState: 'connecting' });
    setWorkspaceState();
    const view = render(<App />);
    const fire = (type: 'dragover' | 'drop', types: string[]) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { types, files: [] } });
      view.container.firstElementChild!.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(fire('dragover', ['text/uri-list'])).toBe(true);
    expect(fire('drop', ['text/uri-list'])).toBe(true);
    expect(fire('drop', ['text/plain'])).toBe(true);
    view.unmount();
  });
});
