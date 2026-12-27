import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RemoteTerminal from './RemoteTerminal';
import { fetchWithAuth } from '@/stores/auth';

// A session whose agent moved to another API process is ended by the API with
// an AGENT_MOVED frame and close 4043; the terminal starts a new session by
// itself (apps/web/src/lib/agentMoved.ts). Every other ending is untouched.

const lines: string[] = [];

vi.mock('@xterm/xterm', () => ({
  Terminal: function () {
    return {
      loadAddon() {},
      open() {},
      write() {},
      writeln(line: string) {
        lines.push(line);
      },
      onData() {
        return { dispose() {} };
      },
      onResize() {
        return { dispose() {} };
      },
      dispose() {},
      focus() {},
      clear() {},
      rows: 24,
      cols: 80,
    };
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: function () {
    return { fit() {}, proposeDimensions: () => ({ cols: 80, rows: 24 }) };
  },
}));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: function () { return {}; } }));
vi.mock('@xterm/xterm/css/xterm.css?inline', () => ({ default: '' }));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const makeResponse = (payload: unknown = {}, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];
  static autoOpen = true;

  url: string;
  readyState = MockWebSocket.CONNECTING;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  closeCalls = 0;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
    if (MockWebSocket.autoOpen) queueMicrotask(() => this.fireOpen());
  }
  send() {}
  close(code?: number) {
    this.closeCalls += 1;
    const was = this.readyState === MockWebSocket.CLOSED;
    this.readyState = MockWebSocket.CLOSED;
    if (!was) this.onclose?.({ code: code ?? 1000 });
  }
  fireOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.({});
  }
  frame(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
  fireClose(code: number, reason = '') {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}

const sessionPosts = () =>
  fetchMock.mock.calls.filter(([u, o]) => u === '/remote/sessions' && (o as RequestInit | undefined)?.method === 'POST').length;
const ticketPosts = () => fetchMock.mock.calls.filter(([u]) => /\/ws-ticket$/.test(u as string)).map(([u]) => u as string);
const endPosts = () => fetchMock.mock.calls.filter(([u]) => /\/end$/.test(u as string)).map(([u]) => u as string);

let createStatus: () => number;
let ticketStatus: (sessionId: string) => number;
let nextId = 0;

const advance = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

const tick = () => advance(0);

const frame = (ws: MockWebSocket, data: unknown) => act(() => ws.frame(data));
/** The server is ready, and the device's shell answers. */
const connected = async (ws: MockWebSocket) => {
  await frame(ws, { type: 'connected' });
  await frame(ws, { type: 'output', data: '$' });
};
const close = (ws: MockWebSocket, code: number, reason = '') => act(() => ws.fireClose(code, reason));

const wsFor = (sessionId: string) => MockWebSocket.instances.filter((w) => w.url.includes(`/sessions/${sessionId}/ws`));

let onDisconnect: ReturnType<typeof vi.fn<() => void>>;

/** Mount, let the auto-connect fire, and bring the first socket to "connected". */
const mountConnected = async () => {
  const view = render(<RemoteTerminal deviceId="device-1" deviceHostname="host-1" onDisconnect={onDisconnect} />);
  await advance(0);
  await advance(600);
  await tick();
  const first = MockWebSocket.instances[0]!;
  await connected(first);
  return { view, first };
};

const AGENT_MOVED_FRAME = { type: 'error', code: 'AGENT_MOVED', message: 'The connection to the device was interrupted and this session ended.' };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  lines.length = 0;
  nextId = 0;
  MockWebSocket.instances = [];
  MockWebSocket.autoOpen = true;
  createStatus = () => 200;
  ticketStatus = () => 200;
  onDisconnect = vi.fn<() => void>();
  vi.stubGlobal('WebSocket', MockWebSocket);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
    if (url === '/remote/sessions' && opts?.method === 'POST') {
      const st = createStatus();
      return st === 200 ? makeResponse({ id: `session-${++nextId}` }) : makeResponse({ error: 'create refused' }, st);
    }
    const ticketMatch = /\/remote\/sessions\/([^/]+)\/ws-ticket$/.exec(url);
    if (ticketMatch) {
      const st = ticketStatus(ticketMatch[1]!);
      return st === 200
        ? makeResponse({ ticket: `TKT-${ticketPosts().length}`, slotUrl: '/i/api-2' })
        : makeResponse({ error: 'ticket refused' }, st);
    }
    return makeResponse({});
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('RemoteTerminal: the agent moved (close 4043)', () => {
  it('shows reconnecting, not failed, and never calls onDisconnect', async () => {
    const { first } = await mountConnected();
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');

    expect(screen.getByText('Reconnecting')).toBeInTheDocument();
    expect(screen.queryByText('Failed')).not.toBeInTheDocument();
    expect(screen.queryByTestId('terminal-disconnect-overlay')).not.toBeInTheDocument();
    expect(onDisconnect).not.toHaveBeenCalled();
  });

  it('writes one plain line, not the error frame as a red error', async () => {
    const { first } = await mountConnected();
    const before = lines.length;
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');

    const added = lines.slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]).toContain('new session is starting');
    expect(added.some((l) => l.includes('\x1b[1;31m'))).toBe(false);
  });

  it('starts a NEW session after the first wait: new POST, new ticket, its slot URL, never the old id', async () => {
    const { first } = await mountConnected();
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    expect(sessionPosts()).toBe(1);

    await advance(999);
    expect(sessionPosts()).toBe(1);
    await advance(1);
    await tick();

    expect(sessionPosts()).toBe(2);
    expect(ticketPosts()).toEqual(['/remote/sessions/session-1/ws-ticket', '/remote/sessions/session-2/ws-ticket']);
    const next = MockWebSocket.instances[1]!;
    expect(next.url).toContain('/i/api-2/api/v1/remote/sessions/session-2/ws?ticket=');
    expect(next.url).not.toContain('session-1');

    await connected(next);
    expect(screen.getByText('Connected')).toBeInTheDocument();
    expect(onDisconnect).not.toHaveBeenCalled();
    // The old session is not ended from here, and no further restart follows.
    await advance(120_000);
    expect(sessionPosts()).toBe(2);
    expect(endPosts()).toEqual([]);
  });

  it('a failed create waits for the next attempt; the schedule used up ends in today\'s failed state', async () => {
    const { first } = await mountConnected();
    createStatus = () => 500;
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');

    await advance(1000);
    expect(sessionPosts()).toBe(2);
    await advance(2000);
    expect(sessionPosts()).toBe(3);
    expect(screen.getByText('Reconnecting')).toBeInTheDocument();
    await advance(56_999);
    expect(sessionPosts()).toBe(7);
    expect(onDisconnect).not.toHaveBeenCalled();
    await advance(1);
    expect(sessionPosts()).toBe(8);

    expect(screen.getAllByText('Failed').length).toBeGreaterThan(0);
    expect(screen.getByTestId('terminal-overlay-reconnect')).toBeInTheDocument();
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    await advance(120_000);
    expect(sessionPosts()).toBe(8);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  it.each([400, 409, 503])('counts a create refusal of %i as a failed attempt and tries again', async (status) => {
    const { first } = await mountConnected();
    createStatus = () => status;
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    await advance(1000);
    createStatus = () => 200;
    await advance(2000);
    await tick();
    expect(sessionPosts()).toBe(3);
    await connected(MockWebSocket.instances[1]!);
    expect(screen.getByText('Connected')).toBeInTheDocument();
  });

  it.each([401, 403, 404])('stops at once on a create refusal of %i', async (status) => {
    const { first } = await mountConnected();
    createStatus = () => status;
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    await advance(1000);
    await tick();

    expect(screen.getAllByText('Failed').length).toBeGreaterThan(0);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    await advance(120_000);
    expect(sessionPosts()).toBe(2);
  });

  it('a ticket that is refused ends the session it was for and the next try creates a new one', async () => {
    const { first } = await mountConnected();
    ticketStatus = (id) => (id === 'session-2' ? 500 : 200);
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    await advance(1000);
    await tick();
    expect(endPosts()).toEqual(['/remote/sessions/session-2/end']);
    await advance(2000);
    await tick();

    expect(sessionPosts()).toBe(3);
    expect(ticketPosts().at(-1)).toBe('/remote/sessions/session-3/ws-ticket');
  });

  it('a ticket 404 is not final for the schedule: the next try creates a new session', async () => {
    const { first } = await mountConnected();
    ticketStatus = (id) => (id === 'session-2' ? 404 : 200);
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    await advance(1000);
    await advance(2000);
    await tick();
    expect(sessionPosts()).toBe(3);
    await connected(MockWebSocket.instances.at(-1)!);
    expect(screen.getByText('Connected')).toBeInTheDocument();
  });

  it.each([401, 403])('a ticket %i stays final', async (status) => {
    const { first } = await mountConnected();
    ticketStatus = () => status;
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    await advance(1000);
    await tick();
    expect(screen.getAllByText('Failed').length).toBeGreaterThan(0);
    await advance(120_000);
    expect(sessionPosts()).toBe(2);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  it('a session the server ended (close 4043) before connected is forgotten, not ended or reused', async () => {
    const { first } = await mountConnected();
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    await advance(1000);
    await tick();
    const second = MockWebSocket.instances[1]!;
    await close(second, 4043, 'agent_moved');
    await advance(2000);
    await tick();

    expect(sessionPosts()).toBe(3);
    expect(ticketPosts().at(-1)).toBe('/remote/sessions/session-3/ws-ticket');
    expect(endPosts()).toEqual([]);
  });

  it('reuses the created session when the socket closed 4002 before connected', async () => {
    const { first } = await mountConnected();
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    await advance(1000);
    await tick();
    const second = MockWebSocket.instances[1]!;
    await frame(second, { type: 'error', code: 'AGENT_OFFLINE', message: 'offline' });
    await close(second, 4002, 'agent_offline');
    expect(lines.some((l) => l.includes('offline'))).toBe(false);

    await advance(2000);
    await tick();
    expect(sessionPosts()).toBe(2);
    expect(wsFor('session-2')).toHaveLength(2);
    expect(onDisconnect).not.toHaveBeenCalled();
    expect(screen.getByText('Reconnecting')).toBeInTheDocument();
  });

  it('counts a refused handshake (error with no open) as a failed attempt', async () => {
    const { first } = await mountConnected();
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    MockWebSocket.autoOpen = false;
    await advance(1000);
    await tick();
    const second = MockWebSocket.instances[1]!;
    act(() => {
      second.onerror?.({});
      second.fireClose(1006);
    });
    expect(screen.getByText('Reconnecting')).toBeInTheDocument();
    expect(onDisconnect).not.toHaveBeenCalled();
    MockWebSocket.autoOpen = true;
    await advance(2000);
    await tick();
    expect(MockWebSocket.instances).toHaveLength(3);
  });

  it('never reuses a session the server ended after it was connected: a second move creates another', async () => {
    const { first } = await mountConnected();
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    await advance(1000);
    await tick();
    const second = MockWebSocket.instances[1]!;
    await connected(second);
    await advance(40_000);
    await frame(second, AGENT_MOVED_FRAME);
    await close(second, 4043, 'agent_moved');
    await advance(1000);
    await tick();

    expect(sessionPosts()).toBe(3);
    expect(ticketPosts().at(-1)).toBe('/remote/sessions/session-3/ws-ticket');
  });

  it('moves in a row (< 30 s apart) continue the schedule; after 30 s connected it starts over', async () => {
    const { first } = await mountConnected();
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    await advance(1000);
    await tick();
    const second = MockWebSocket.instances[1]!;
    await connected(second);
    await advance(5000);
    await frame(second, AGENT_MOVED_FRAME);
    await close(second, 4043, 'agent_moved');

    // The second wait of the schedule, not the first.
    await advance(1000);
    await tick();
    expect(sessionPosts()).toBe(2);
    await advance(1000);
    await tick();
    expect(sessionPosts()).toBe(3);
    const third = MockWebSocket.instances[2]!;
    await connected(third);

    // Connected for longer than 30 s: back to the first wait.
    await advance(31_000);
    await frame(third, AGENT_MOVED_FRAME);
    await close(third, 4043, 'agent_moved');
    await advance(1000);
    await tick();
    expect(sessionPosts()).toBe(4);
  });

  it('moves in a row use the schedule up and end in the failed state (no tight loop)', async () => {
    const { first } = await mountConnected();
    let current = first;
    let posts = 1;
    for (const wait of [1000, 2000, 4000, 8000, 15000, 15000, 15000]) {
      await frame(current, AGENT_MOVED_FRAME);
      await close(current, 4043, 'agent_moved');
      await advance(wait);
      await tick();
      expect(sessionPosts()).toBe(++posts);
      current = MockWebSocket.instances.at(-1)!;
      await connected(current);
      await advance(2000);
    }
    await frame(current, AGENT_MOVED_FRAME);
    await close(current, 4043, 'agent_moved');
    await advance(0);
    await tick();
    expect(screen.getAllByText('Failed').length).toBeGreaterThan(0);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  it('Disconnect during a restart cancels it and ends a session it created', async () => {
    const { first } = await mountConnected();
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    MockWebSocket.autoOpen = false;
    await advance(1000);
    await tick();
    expect(sessionPosts()).toBe(2);

    await act(async () => {
      screen.getByRole('button', { name: /disconnect/i }).click();
      await vi.advanceTimersByTimeAsync(0);
    });
    await tick();

    expect(endPosts()).toEqual(['/remote/sessions/session-2/end']);
    await advance(120_000);
    expect(sessionPosts()).toBe(2);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  it('Disconnect while waiting sends no request at all and no later attempt runs', async () => {
    const { first } = await mountConnected();
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    const callsBefore = fetchMock.mock.calls.length;

    await act(async () => {
      screen.getByRole('button', { name: /disconnect/i }).click();
      await vi.advanceTimersByTimeAsync(0);
    });
    await advance(120_000);

    expect(fetchMock.mock.calls.length).toBe(callsBefore);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a create that answers after Disconnect is ended, not leaked, and nothing connects', async () => {
    const { first } = await mountConnected();
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    let answer!: () => void;
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
      if (url === '/remote/sessions' && opts?.method === 'POST') {
        await new Promise<void>((r) => (answer = r));
        return makeResponse({ id: 'late-session' });
      }
      return base(url, opts);
    });
    await advance(1000);
    await tick();

    await act(async () => {
      screen.getByRole('button', { name: /disconnect/i }).click();
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      answer();
      await vi.advanceTimersByTimeAsync(0);
    });
    await tick();

    expect(endPosts()).toEqual(['/remote/sessions/late-session/end']);
    expect(ticketPosts().some((u) => u.includes('late-session'))).toBe(false);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('a create that answers after unmount is ended, not leaked, and nothing connects', async () => {
    const { view, first } = await mountConnected();
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    let answer!: () => void;
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
      if (url === '/remote/sessions' && opts?.method === 'POST') {
        await new Promise<void>((r) => (answer = r));
        return makeResponse({ id: 'late-session' });
      }
      return base(url, opts);
    });
    await advance(1000);
    await tick();
    view.unmount();
    await act(async () => {
      answer();
      await vi.advanceTimersByTimeAsync(0);
    });
    await tick();
    expect(endPosts()).toEqual(['/remote/sessions/late-session/end']);
    expect(ticketPosts().some((u) => u.includes('late-session'))).toBe(false);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('unmounting during the wait leaves no timer and no later request', async () => {
    const { view, first } = await mountConnected();
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    const callsBefore = fetchMock.mock.calls.length;
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
    await advance(120_000);
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('RemoteTerminal: an explicit action beats the restart', () => {
  it('a 4043 that lands while Disconnect is still ending the session starts nothing', async () => {
    const { first } = await mountConnected();
    const base = fetchMock.getMockImplementation()!;
    let endDone!: () => void;
    fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
      if (/\/end$/.test(url)) {
        await new Promise<void>((r) => (endDone = r));
        return makeResponse({});
      }
      return base(url, opts);
    });
    await act(async () => {
      screen.getByRole('button', { name: /disconnect/i }).click();
      await vi.advanceTimersByTimeAsync(0);
    });
    await close(first, 4043, 'agent_moved');
    await act(async () => {
      endDone();
      await vi.advanceTimersByTimeAsync(0);
    });
    await advance(120_000);

    expect(sessionPosts()).toBe(1);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  it('a 4043 that lands after unmount starts no schedule', async () => {
    const { view, first } = await mountConnected();
    // The close event arrives later than the unmount, as a real socket's does.
    first.close = function () {
      this.readyState = MockWebSocket.CLOSED;
    };
    const callsBefore = fetchMock.mock.calls.length;
    view.unmount();
    await close(first, 4043, 'agent_moved');

    expect(vi.getTimerCount()).toBe(0);
    await advance(120_000);
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });

  it('Reconnect after a Disconnect during the wait starts exactly one session, the schedule adds none', async () => {
    const { first } = await mountConnected();
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    await act(async () => {
      screen.getByRole('button', { name: /disconnect/i }).click();
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      screen.getByTestId('terminal-overlay-reconnect').click();
      await vi.advanceTimersByTimeAsync(0);
    });
    await advance(120_000);

    expect(sessionPosts()).toBe(2);
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('the replacement session reports only its own bytes when it ends', async () => {
    const { first } = await mountConnected();
    await frame(first, { type: 'output', data: 'hello' });
    await frame(first, AGENT_MOVED_FRAME);
    await close(first, 4043, 'agent_moved');
    await advance(1000);
    await tick();
    const second = MockWebSocket.instances[1]!;
    await frame(second, { type: 'connected' });
    await frame(second, { type: 'output', data: 'ab' });
    await act(async () => {
      screen.getByRole('button', { name: /disconnect/i }).click();
      await vi.advanceTimersByTimeAsync(0);
    });
    await tick();

    const end = fetchMock.mock.calls.find(([u]) => u === '/remote/sessions/session-2/end')!;
    expect(JSON.parse((end[1] as RequestInit).body as string)).toEqual({ bytesTransferred: 2 });
  });
});

describe('RemoteTerminal: every other ending is unchanged and sends nothing new', () => {
  it('an unexpected close (1006) after connected is failed, once, with no restart', async () => {
    const { first } = await mountConnected();
    const callsBefore = fetchMock.mock.calls.length;
    await close(first, 1006);

    expect(screen.getAllByText('Failed').length).toBeGreaterThan(0);
    expect(lines.at(-1)).toContain('\x1b[1;31m');
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    await advance(120_000);
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('a clean close (1000) after connected is disconnected, with no restart', async () => {
    const { first } = await mountConnected();
    const callsBefore = fetchMock.mock.calls.length;
    await close(first, 1000);

    expect(onDisconnect).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('terminal-disconnect-overlay')).toBeInTheDocument();
    await advance(120_000);
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });

  it('an AGENT_OFFLINE frame and close 4002 outside a restart still print and fail as before', async () => {
    const { first } = await mountConnected();
    const callsBefore = fetchMock.mock.calls.length;
    await frame(first, { type: 'error', code: 'AGENT_OFFLINE', message: 'offline' });
    expect(lines.at(-1)).toContain('\x1b[1;31m');
    expect(lines.at(-1)).toContain('offline');
    await close(first, 4002);
    expect(screen.getAllByText('Failed').length).toBeGreaterThan(0);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    await advance(120_000);
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });

  it('close 4043 with a refused handshake (never opened) is a rejected handshake, not a restart', async () => {
    MockWebSocket.autoOpen = false;
    render(<RemoteTerminal deviceId="device-1" deviceHostname="host-1" onDisconnect={onDisconnect} />);
    await advance(0);
    await advance(600);
    await tick();
    const ws = MockWebSocket.instances[0]!;
    const callsBefore = fetchMock.mock.calls.length;
    act(() => {
      ws.onerror?.({});
      ws.fireClose(4043);
    });
    expect(screen.getAllByText('Failed').length).toBeGreaterThan(0);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    await advance(120_000);
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });
});

describe('RemoteTerminal: a new session that never says it is connected', () => {
  const moveAndWait = async () => {
    const { first } = await mountConnected();
    await close(first, 4043, 'agent_moved');
    await advance(1000);
    return wsFor('session-2')[0]!;
  };

  it('counts as a failed try after 20 s, and the next one starts another session', async () => {
    const hung = await moveAndWait();
    expect(hung.readyState).toBe(MockWebSocket.OPEN);
    await advance(19_999);
    expect(hung.closeCalls).toBe(0);
    await advance(1);
    expect(hung.closeCalls).toBe(1);
    expect(screen.getByText('Reconnecting')).toBeInTheDocument();
    await advance(2000);
    expect(sessionPosts()).toBe(3);
    expect(wsFor('session-3')).toHaveLength(1);
  });

  it('one that connects in time is not touched by that limit', async () => {
    const slow = await moveAndWait();
    await advance(19_000);
    await connected(slow);
    await advance(5_000);
    expect(slow.closeCalls).toBe(0);
    expect(screen.getByText('Connected')).toBeInTheDocument();
    expect(sessionPosts()).toBe(2);
  });

  it('a refusal says why', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    createStatus = () => (nextId === 0 ? 200 : 403);
    const { first } = await mountConnected();
    await close(first, 4043, 'agent_moved');
    await advance(1000);
    expect(screen.getAllByText('Failed').length).toBeGreaterThan(0);
    expect(lines.at(-1)).toContain('create refused');
  });
});
