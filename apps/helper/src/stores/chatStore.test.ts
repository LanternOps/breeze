import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/helperFetch', () => ({
  helperRequest: vi.fn(),
  getTauriInvoke: vi.fn(async () => null),
  requireDevBearerToken: vi.fn(() => 'dev-token'),
}));

import { getTauriInvoke, helperRequest } from '../lib/helperFetch';
import { WORKSPACE_CHAT_TOOLS } from '../lib/workspaceChatTools';
import { processSSELines, useChatStore } from './chatStore';
import { useWorkspaceStore } from './workspaceStore';
import { useCapabilitiesStore } from '../shell/capabilitiesStore';

const helperRequestMock = vi.mocked(helperRequest);
const AGENT_CONFIG = { api_url: 'http://localhost:3001', agent_id: 'agent-1' };

function ok(body: unknown, status = 200) {
  return { ok: true, status, body: JSON.stringify(body) };
}

// A tiny set/setDirect bridge onto the real store, matching how sendMessage
// wires processSSELines in production.
function run(lines: string[], currentId = { value: null as string | null }) {
  const set = (fn: (s: never) => object) => useChatStore.setState(fn as never);
  const setDirect = (partial: object) => useChatStore.setState(partial as never);
  return processSSELines(lines, currentId, set as never, setDirect as never);
}

function sse(event: unknown): string {
  return `data: ${JSON.stringify(event)}`;
}

beforeEach(() => {
  vi.clearAllMocks();
  useChatStore.setState({
    agentConfig: AGENT_CONFIG,
    connectionState: 'connected',
    sessionId: null,
    messages: [],
    isStreaming: false,
    error: null,
    username: null,
    approvalNeeded: false,
  });
  useWorkspaceStore.setState({ available: null });
});

// ---------------------------------------------------------------------------
// processSSELines regression baseline (this is the first chatStore suite, so
// pin the existing content_delta/done behavior before layering the tool loop).
// ---------------------------------------------------------------------------

describe('processSSELines — SSE baseline (regression)', () => {
  it('appends content_delta to the current streaming assistant message', async () => {
    useChatStore.setState({
      messages: [
        {
          id: 'a1',
          role: 'assistant',
          content: 'Hello',
          isStreaming: true,
          createdAt: new Date(),
        },
      ],
    });
    await run([sse({ type: 'content_delta', delta: ' world' })], { value: 'a1' });
    expect(useChatStore.getState().messages[0].content).toBe('Hello world');
  });

  it('approval_required records that a step waits for approval', async () => {
    await run([sse({ type: 'approval_required', executionId: 'e1', toolName: 'run_script', input: {}, description: 'x' })]);
    expect(useChatStore.getState().approvalNeeded).toBe(true);
  });

  it('chatStore has no approveExecution', () => {
    const state = useChatStore.getState() as unknown as Record<string, unknown>;
    expect('approveExecution' in state).toBe(false);
    expect('pendingApproval' in state).toBe(false);
  });

  it('clears isStreaming on the done event', async () => {
    useChatStore.setState({ isStreaming: true });
    await run([sse({ type: 'done' })]);
    expect(useChatStore.getState().isStreaming).toBe(false);
  });

  it('ignores non-data and blank lines without throwing', async () => {
    await expect(run([': keep-alive', '', 'event: ping'])).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// client_tool_request round-trip
// ---------------------------------------------------------------------------

describe('processSSELines — client_tool_request round-trip', () => {
  it('executes a known tool and POSTs its output to /tool-results', async () => {
    useChatStore.setState({ sessionId: 'sess-1' });
    helperRequestMock.mockImplementation(async (_config, url) => {
      if (url.includes('/workspace/helper/search')) {
        return ok({ results: [{ id: 'f1', relPath: 'a.pdf', openPath: null }] });
      }
      return ok({ ok: true });
    });

    await run([
      sse({
        type: 'client_tool_request',
        toolUseId: 't1',
        toolName: 'search_workspace_files',
        input: { q: 'henderson' },
      }),
    ]);

    const post = helperRequestMock.mock.calls.find(([, url]) => url.endsWith('/tool-results'));
    expect(post).toBeDefined();
    const body = JSON.parse(post![2]!.body as string);
    expect(body.toolUseId).toBe('t1');
    expect(body.output.files[0].fileIndexId).toBe('f1');
    expect(body.error).toBeUndefined();
  });

  it('posts {error} (not output) for an unknown tool name', async () => {
    useChatStore.setState({ sessionId: 'sess-1' });
    helperRequestMock.mockResolvedValue(ok({ ok: true }));

    await run([
      sse({ type: 'client_tool_request', toolUseId: 't2', toolName: 'no_such_tool', input: {} }),
    ]);

    const post = helperRequestMock.mock.calls.find(([, url]) => url.endsWith('/tool-results'));
    expect(post).toBeDefined();
    const body = JSON.parse(post![2]!.body as string);
    expect(body.toolUseId).toBe('t2');
    expect(typeof body.error).toBe('string');
    expect(body.error).toContain('no_such_tool');
    expect(body.output).toBeUndefined();
    // The unknown tool must not have hit any workspace endpoint.
    expect(helperRequestMock.mock.calls.every(([, url]) => url.endsWith('/tool-results'))).toBe(true);
  });

  it('appends a tool_result transcript message carrying the executor output for a known tool', async () => {
    // The server never echoes a tool_result SSE event for client-declared tools,
    // so the client must record its own executed result in the transcript —
    // otherwise ChatView's resolution map and result cards see nothing.
    useChatStore.setState({ sessionId: 'sess-1' });
    helperRequestMock.mockImplementation(async (_config, url) => {
      if (url.includes('/workspace/helper/search')) {
        return ok({ results: [{ id: 'f1', relPath: 'a.pdf', openPath: null }] });
      }
      return ok({ ok: true });
    });

    await run([
      sse({
        type: 'client_tool_request',
        toolUseId: 't1',
        toolName: 'search_workspace_files',
        input: { q: 'henderson' },
      }),
    ]);

    const result = useChatStore.getState().messages.find((m) => m.role === 'tool_result');
    expect(result).toBeDefined();
    expect(result!.toolName).toBe('search_workspace_files');
    const output = result!.toolOutput as { files: Array<{ fileIndexId: string }> };
    expect(output.files[0].fileIndexId).toBe('f1');
  });

  it('appends NO transcript message for an unknown tool (only the error POST)', async () => {
    useChatStore.setState({ sessionId: 'sess-1' });
    helperRequestMock.mockResolvedValue(ok({ ok: true }));

    await run([
      sse({ type: 'client_tool_request', toolUseId: 't2', toolName: 'no_such_tool', input: {} }),
    ]);

    expect(useChatStore.getState().messages).toHaveLength(0);
    const post = helperRequestMock.mock.calls.find(([, url]) => url.endsWith('/tool-results'));
    expect(post).toBeDefined();
  });

  it('logs console.error when the tool-results POST responds not-ok', async () => {
    useChatStore.setState({ sessionId: 'sess-1' });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    helperRequestMock.mockImplementation(async (_config, url) => {
      if (url.includes('/workspace/helper/search')) {
        return { ok: true, status: 200, body: JSON.stringify({ results: [] }) };
      }
      // The /tool-results POST fails — helperRequest resolves (never throws).
      return { ok: false, status: 500, body: JSON.stringify({ error: 'boom' }) };
    });

    await run([
      sse({
        type: 'client_tool_request',
        toolUseId: 't9',
        toolName: 'search_workspace_files',
        input: { q: 'x' },
      }),
    ]);

    expect(errSpy).toHaveBeenCalledWith(
      '[Helper] tool-results POST failed:',
      500,
      expect.stringContaining('boom'),
    );
    errSpy.mockRestore();
  });

  it('does nothing when there is no active session', async () => {
    useChatStore.setState({ sessionId: null });
    await run([
      sse({
        type: 'client_tool_request',
        toolUseId: 't3',
        toolName: 'search_workspace_files',
        input: { q: 'x' },
      }),
    ]);
    expect(helperRequestMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Session-create body gating on workspace availability
// ---------------------------------------------------------------------------

describe('sendMessage — clientTools declaration', () => {
  function stubStream() {
    // sendMessage streams via native fetch in non-Tauri mode; return a body-less
    // response so the stream ends immediately (we only assert the create body).
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { forEach: () => {} },
      body: null,
    })) as unknown as typeof fetch;
  }

  function createBody() {
    const create = helperRequestMock.mock.calls.find(([, url]) => url.endsWith('/chat/sessions'));
    expect(create).toBeDefined();
    return JSON.parse(create![2]!.body as string) as { clientTools?: Array<{ name: string }> };
  }

  it('omits clientTools when the workspace is not available', async () => {
    useWorkspaceStore.setState({ available: false, contentEnabled: false });
    helperRequestMock.mockResolvedValue(ok({ id: 'sess-1' }));
    stubStream();

    await useChatStore.getState().sendMessage('hi');

    expect(createBody().clientTools).toBeUndefined();
  });

  it('declares only search_workspace_files when available but content preview is off', async () => {
    useWorkspaceStore.setState({ available: true, contentEnabled: false });
    helperRequestMock.mockResolvedValue(ok({ id: 'sess-1' }));
    stubStream();

    await useChatStore.getState().sendMessage('hi');

    const names = createBody().clientTools?.map((t) => t.name);
    expect(names).toEqual(['search_workspace_files']);
  });

  it('declares both tools when available and content preview is on', async () => {
    useWorkspaceStore.setState({ available: true, contentEnabled: true });
    helperRequestMock.mockResolvedValue(ok({ id: 'sess-1' }));
    stubStream();

    await useChatStore.getState().sendMessage('hi');

    expect(createBody().clientTools).toEqual(WORKSPACE_CHAT_TOOLS);
  });

  it('cold-start: awaits the capabilities probe when available is null and includes the tools it reports', async () => {
    useWorkspaceStore.setState({ available: null, contentEnabled: null });
    // The first message beats the startup probe: resolving it flips the estate
    // to available + content on, so the created session declares both tools.
    const probeSpy = vi
      .spyOn(useWorkspaceStore.getState(), 'probe')
      .mockImplementation(async () => {
        useWorkspaceStore.setState({ available: true, contentEnabled: true });
      });
    helperRequestMock.mockResolvedValue(ok({ id: 'sess-1' }));
    stubStream();

    await useChatStore.getState().sendMessage('hi');

    expect(probeSpy).toHaveBeenCalled();
    expect(createBody().clientTools).toEqual(WORKSPACE_CHAT_TOOLS);
  });
});

// ---------------------------------------------------------------------------
// loadSession maps a persisted tool_result (with toolOutput) back into the store
// ---------------------------------------------------------------------------

describe('loadSession — persisted tool_result rehydration', () => {
  it('maps a persisted tool_result row into a tool_result message carrying toolOutput', async () => {
    useChatStore.setState({ agentConfig: AGENT_CONFIG });
    helperRequestMock.mockResolvedValue(
      ok([
        { id: 'u1', role: 'user', content: 'find henderson', toolName: null, createdAt: '2026-07-19T00:00:00Z' },
        {
          id: 'r1',
          role: 'tool_result',
          content: '{}',
          toolName: 'search_workspace_files',
          toolOutput: { files: [{ fileIndexId: 'f1', relPath: 'a.pdf', openPath: null }] },
          createdAt: '2026-07-19T00:00:01Z',
        },
        { id: 'a1', role: 'assistant', content: 'See [file:f1|a.pdf].', toolName: null, createdAt: '2026-07-19T00:00:02Z' },
      ]),
    );

    await useChatStore.getState().loadSession('sess-1');

    const result = useChatStore.getState().messages.find((m) => m.role === 'tool_result');
    expect(result).toBeDefined();
    expect(result!.toolName).toBe('search_workspace_files');
    const output = result!.toolOutput as { files: Array<{ fileIndexId: string }> };
    expect(output.files[0].fileIndexId).toBe('f1');
  });
});

// ---------------------------------------------------------------------------
// initialize — helper token availability
// ---------------------------------------------------------------------------

describe('initialize — helper token availability', () => {
  const TAURI_CONFIG = {
    api_url: 'http://localhost:3001',
    agent_id: 'agent-1',
    has_mtls: false,
    os_username: 'alice',
    helper_version: 'test',
  };

  async function initializeWithTokenReady(ready: boolean) {
    useChatStore.setState({ agentConfig: null });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === 'read_agent_config') return TAURI_CONFIG;
      if (cmd === 'helper_token_ready') return ready;
      if (cmd === 'restart_ipc_if_stopped') return false;
      throw new Error(`unexpected command ${cmd}`);
    });
    vi.mocked(getTauriInvoke).mockResolvedValue(invoke as never);
    useChatStore.setState({ connectionState: 'disconnected', connectionError: null });
    vi.useFakeTimers();
    try {
      const done = useChatStore.getState().initialize();
      await vi.advanceTimersByTimeAsync(15_000);
      await done;
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
    return invoke;
  }

  it('connects once the agent has delivered the helper token', async () => {
    await initializeWithTokenReady(true);
    expect(useChatStore.getState().connectionState).toBe('connected');
  });

  it('Assist no longer asks for a name: the username is the OS account and a typed one is deleted', async () => {
    const getItem = vi.fn(() => 'Typed Name');
    const removeItem = vi.fn();
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === 'read_agent_config') return TAURI_CONFIG;
      if (cmd === 'helper_token_ready') return true;
      if (cmd === 'restart_ipc_if_stopped') return false;
      throw new Error(`unexpected command ${cmd}`);
    });
    vi.stubGlobal('localStorage', { getItem, setItem: vi.fn(), removeItem });
    vi.mocked(getTauriInvoke).mockResolvedValue(invoke as never);
    useChatStore.setState({ connectionState: 'disconnected', connectionError: null, username: null });
    try {
      await useChatStore.getState().initialize();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(useChatStore.getState().username).toBe('alice');
    expect(getItem).not.toHaveBeenCalledWith('breeze-helper-username');
    expect(removeItem).toHaveBeenCalledWith('breeze-helper-username');
    expect('setUsername' in useChatStore.getState()).toBe(false);
  });

  // Retry re-runs initialize. If the IPC client stopped after a permanent
  // reject (e.g. on Windows, it started outside the console session), Retry
  // must restart it or it could never receive a token.
  it('asks the Rust side to restart a stopped IPC client before waiting for the token', async () => {
    const invoke = await initializeWithTokenReady(true);
    const cmds = invoke.mock.calls.map(([cmd]) => cmd);
    expect(cmds).toContain('restart_ipc_if_stopped');
    expect(cmds.indexOf('restart_ipc_if_stopped')).toBeLessThan(cmds.indexOf('helper_token_ready'));
  });

  // The token can land after the initial wait (an Assist that started while
  // the agent was restarting sits in the IPC reconnect backoff). The window is
  // only hidden, never re-created, so nothing would call initialize again:
  // the error state must clear itself once the token shows up — without
  // restarting the IPC client on every background check.
  it('recovers from the error state on its own when the token arrives late', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
    let ready = false;
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === 'read_agent_config') return TAURI_CONFIG;
      if (cmd === 'helper_token_ready') return ready;
      if (cmd === 'restart_ipc_if_stopped') return false;
      throw new Error(`unexpected command ${cmd}`);
    });
    vi.mocked(getTauriInvoke).mockResolvedValue(invoke as never);
    useChatStore.setState({ connectionState: 'disconnected', connectionError: null });
    vi.useFakeTimers();
    try {
      const done = useChatStore.getState().initialize();
      await vi.advanceTimersByTimeAsync(15_000);
      await done;
      expect(useChatStore.getState().connectionState).toBe('error');
      const restarts = () => invoke.mock.calls.filter(([cmd]) => cmd === 'restart_ipc_if_stopped').length;

      // Still no token: keeps checking quietly, never restarts the IPC client.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(useChatStore.getState().connectionState).toBe('error');
      expect(restarts()).toBe(1);

      ready = true;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(useChatStore.getState().connectionState).toBe('connected');

      // Once connected the background check stops.
      const polls = invoke.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(invoke.mock.calls.length).toBe(polls);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('stops in an error state with a reason when no token ever arrives', async () => {
    const invoke = await initializeWithTokenReady(false);
    const state = useChatStore.getState();
    expect(state.connectionState).toBe('error');
    // A kind: the shell has the words for it in every language.
    expect(state.connectionError).toBe('agent');
    // Nothing may ask the server before there is access.
    expect(state.agentConfig).toBeNull();
    // It kept polling for the whole window rather than giving up at once.
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'helper_token_ready').length).toBeGreaterThan(1);
  });
});

describe('initialize — the reason it failed', () => {
  it('settings that cannot be read are the kind settings, kept while it tries again, gone once connected', async () => {
    vi.stubGlobal('localStorage', { removeItem: () => {} });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let read: () => Promise<unknown> = async () => {
      throw 'Agent configuration is corrupt.';
    };
    vi.mocked(getTauriInvoke).mockResolvedValue((async (cmd: string) =>
      cmd === 'read_agent_config' ? read() : cmd === 'helper_token_ready') as never);
    useChatStore.setState({ connectionState: 'disconnected', connectionError: null, agentConfig: null });
    try {
      await useChatStore.getState().initialize();
      expect(useChatStore.getState()).toMatchObject({ connectionState: 'error', connectionError: 'settings' });
      read = async () => AGENT_CONFIG;
      const again = useChatStore.getState().initialize();
      expect(useChatStore.getState()).toMatchObject({ connectionState: 'connecting', connectionError: 'settings' });
      await again;
      expect(useChatStore.getState()).toMatchObject({ connectionState: 'connected', connectionError: null, agentConfig: AGENT_CONFIG });
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      vi.mocked(getTauriInvoke).mockResolvedValue(null);
    }
  });
});

describe('sendMessage — assistant turned off by policy (403 assistant_off)', () => {
  const OFF = { error: 'The assistant is turned off for this device.', code: 'assistant_off' };

  beforeEach(() => {
    useChatStore.setState({ assistantOff: false });
    useWorkspaceStore.setState({ available: false, contentEnabled: false });
  });

  it('on create session: marks the assistant off instead of showing a chat error', async () => {
    helperRequestMock.mockResolvedValue({ ok: false, status: 403, body: JSON.stringify(OFF) });
    await useChatStore.getState().sendMessage('hi');
    const s = useChatStore.getState();
    expect(s.assistantOff).toBe(true);
    expect(s.error).toBeNull();
    expect(s.isStreaming).toBe(false);
    expect(s.messages).toEqual([]);
  });

  it('on send message: marks the assistant off instead of showing a chat error', async () => {
    useChatStore.setState({ sessionId: 'sess-1' });
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 403,
      headers: { forEach: () => {} },
      text: async () => JSON.stringify(OFF),
    })) as unknown as typeof fetch;
    await useChatStore.getState().sendMessage('hi');
    const s = useChatStore.getState();
    expect(s.assistantOff).toBe(true);
    expect(s.error).toBeNull();
    expect(s.messages).toEqual([]);
  });

  it('any other 403 is still the chat error', async () => {
    helperRequestMock.mockResolvedValue({ ok: false, status: 403, body: JSON.stringify({ error: 'Forbidden' }) });
    await useChatStore.getState().sendMessage('hi');
    expect(useChatStore.getState().assistantOff).toBe(false);
    expect(useChatStore.getState().error).toBe('Forbidden');
  });
});

// ---------------------------------------------------------------------------
// #13240 W04: the per-person credential. A personal route that cannot carry it
// puts the assistant in its reconnecting state (no error banner), and the
// failed step runs again by itself once the credential is back.
// ---------------------------------------------------------------------------

describe('per-person credential — reconnecting', () => {
  beforeEach(() => {
    useChatStore.setState({ principalBlocked: false, principalStatus: 'not_supported', pendingRetry: null });
  });

  it('principal_unavailable from helper_fetch blocks instead of showing an error', async () => {
    helperRequestMock.mockRejectedValueOnce('principal_unavailable');
    await useChatStore.getState().loadSessions();
    expect(useChatStore.getState().principalBlocked).toBe(true);
    expect(useChatStore.getState().error).toBeNull();
  });

  it('401 principal_required blocks', async () => {
    helperRequestMock.mockResolvedValueOnce({ ok: false, status: 401, body: JSON.stringify({ code: 'principal_required' }) });
    await useChatStore.getState().loadSession('s1');
    expect(useChatStore.getState().principalBlocked).toBe(true);
    expect(useChatStore.getState().error).toBeNull();
  });

  it('a refused per-person credential blocks; a 401 with no credential in play stays an error', async () => {
    helperRequestMock.mockResolvedValueOnce({ ok: false, status: 401, body: JSON.stringify({ error: 'Invalid agent credentials' }) });
    await useChatStore.getState().loadSession('s1');
    expect(useChatStore.getState().principalBlocked).toBe(false);
    expect(useChatStore.getState().error).toBe('Invalid agent credentials');

    useChatStore.setState({ error: null, principalStatus: 'ready' });
    helperRequestMock.mockResolvedValueOnce({ ok: false, status: 401, body: JSON.stringify({ error: 'Invalid agent credentials' }) });
    await useChatStore.getState().loadSession('s1');
    expect(useChatStore.getState().principalBlocked).toBe(true);
    expect(useChatStore.getState().error).toBeNull();
  });

  it('the failed step runs again once, when the credential is ready', async () => {
    helperRequestMock.mockRejectedValueOnce('principal_unavailable');
    await useChatStore.getState().loadSession('s1');
    expect(useChatStore.getState().principalBlocked).toBe(true);

    helperRequestMock.mockResolvedValue(ok([]));
    useChatStore.getState().principalChanged('unavailable');
    expect(helperRequestMock).toHaveBeenCalledTimes(1);

    useChatStore.getState().principalChanged('ready');
    await vi.waitFor(() => expect(helperRequestMock).toHaveBeenCalledTimes(2));
    expect(helperRequestMock.mock.calls[1][1]).toBe('http://localhost:3001/api/v1/helper/chat/sessions/s1/messages');
    await vi.waitFor(() => expect(useChatStore.getState().sessionId).toBe('s1'));
    expect(useChatStore.getState().principalBlocked).toBe(false);

    useChatStore.getState().principalChanged('ready');
    await Promise.resolve();
    expect(helperRequestMock).toHaveBeenCalledTimes(2);
  });

  it('a message that could not be sent is sent once the credential is back', async () => {
    helperRequestMock.mockRejectedValueOnce('principal_unavailable');
    await useChatStore.getState().sendMessage('my printer is offline');
    const state = useChatStore.getState();
    expect(state.principalBlocked).toBe(true);
    expect(state.error).toBeNull();
    expect(state.isStreaming).toBe(false);
    expect(state.messages.map((m) => m.content)).toEqual(['my printer is offline']);

    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { forEach: () => {} },
      body: null,
    })) as unknown as typeof fetch;
    helperRequestMock.mockResolvedValueOnce(ok({ id: 'sess-2' }));
    useChatStore.getState().principalChanged('ready');
    await vi.waitFor(() => expect(helperRequestMock).toHaveBeenCalledTimes(2));
    expect(helperRequestMock.mock.calls[1][1]).toBe('http://localhost:3001/api/v1/helper/chat/sessions');
    // Sent once: the optimistic copy is replaced, not duplicated.
    await vi.waitFor(() => expect(useChatStore.getState().sessionId).toBe('sess-2'));
    expect(useChatStore.getState().messages.filter((m) => m.content === 'my printer is offline')).toHaveLength(1);
  });

  it('retryPersonal runs the waiting step while the credential stays ready (a refused one)', async () => {
    useChatStore.setState({ principalStatus: 'ready' });
    helperRequestMock.mockResolvedValueOnce({ ok: false, status: 401, body: '{"error":"Invalid agent credentials"}' });
    await useChatStore.getState().loadSessions();
    expect(useChatStore.getState().principalBlocked).toBe(true);
    // Already ready: no transition, so principalChanged alone does not retry.
    useChatStore.getState().principalChanged('ready');
    expect(helperRequestMock).toHaveBeenCalledTimes(1);
    helperRequestMock.mockResolvedValueOnce(ok([]));
    useChatStore.getState().retryPersonal();
    await vi.waitFor(() => expect(helperRequestMock).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(useChatStore.getState().sessionsLoading).toBe(false));
    expect(useChatStore.getState().principalBlocked).toBe(false);
  });

  it('not_supported: any other error still shows, as a kind and not its raw text', async () => {
    helperRequestMock.mockRejectedValueOnce(new Error('network down'));
    await useChatStore.getState().loadSession('s1');
    expect(useChatStore.getState().principalBlocked).toBe(false);
    expect(useChatStore.getState().error).toBe('failed');
  });
});

// ---------------------------------------------------------------------------
// #13240 W07: each chat turn declares the cards this window can show.
// ---------------------------------------------------------------------------

describe('sendMessage — turn capabilities', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200, headers: { forEach: () => {} }, body: null });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    useChatStore.setState({ sessionId: 's1', principalBlocked: false, principalStatus: 'not_supported', pendingRetry: null });
  });
  const requestsOn = (on: boolean) =>
    useCapabilitiesStore.setState({ server: { assistant: 'on', requests: on ? 'on' : 'off', firstTab: 'home' } });
  const turnBodies = () =>
    fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/messages'))
      .map(([, init]) => JSON.parse((init as { body: string }).body) as Record<string, unknown>);

  it('declares request_proposal while requests are on', async () => {
    requestsOn(true);
    await useChatStore.getState().sendMessage('my printer is offline');
    expect(turnBodies()).toEqual([{ content: 'my printer is offline', capabilities: ['request_proposal'] }]);
  });

  it('omits capabilities while requests are off', async () => {
    requestsOn(false);
    await useChatStore.getState().sendMessage('my printer is offline');
    expect(turnBodies()).toEqual([{ content: 'my printer is offline' }]);
  });

  it('a retried turn declares it too', async () => {
    requestsOn(true);
    useChatStore.setState({ sessionId: null });
    helperRequestMock.mockRejectedValueOnce('principal_unavailable');
    await useChatStore.getState().sendMessage('my printer is offline');
    expect(useChatStore.getState().principalBlocked).toBe(true);
    expect(turnBodies()).toEqual([]);

    helperRequestMock.mockResolvedValueOnce(ok({ id: 'sess-2' }));
    useChatStore.getState().principalChanged('ready');
    await vi.waitFor(() => expect(turnBodies()).toHaveLength(1));
    expect(turnBodies()[0]).toEqual({ content: 'my printer is offline', capabilities: ['request_proposal'] });
  });
});
