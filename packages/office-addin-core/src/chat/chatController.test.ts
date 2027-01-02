import { describe, expect, it, vi } from 'vitest';
import { ChatController, type ChatApi } from './chatController';
import { ApiError, type StreamCallbacks } from '../api/client';
import { __resetSessionForTests, AuthBlockedError, signIn } from '../auth/session';
import type { HostAdapter } from '../host/types';
import type { WorkbookContext } from '../api/types';

function stubApi(overrides: Partial<ChatApi> = {}): ChatApi {
  return {
    createSession: vi.fn(async () => ({
      sessionId: 'sess-1',
      writeMode: 'readwrite' as const,
      writeApproval: 'ask' as const,
    })),
    sendMessage: vi.fn(async () => undefined),
    postToolResult: vi.fn(async () => undefined),
    // Mirror the real stream: signal "open" so the first send()'s streamReady
    // gate resolves immediately (a real stream gets the server's eager ping).
    streamEvents: vi.fn((_sessionId: string, callbacks: StreamCallbacks) => {
      callbacks.onOpen?.();
      return { stop: vi.fn() };
    }),
    getSession: vi.fn(async () => ({
      session: {
        id: 'sess-1',
        status: 'active',
        title: null,
        workbookName: null,
        model: 'm',
        turnCount: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCostCents: 0,
        createdAt: '',
        lastActivityAt: null,
      },
      messages: [],
    })),
    listSessions: vi.fn(async () => []),
    flagSession: vi.fn(async () => undefined),
    stopSession: vi.fn(async () => ({ stopped: true as const })),
    ...overrides,
  };
}

/**
 * A neutral fake host so the controller tests never touch the Excel path. The
 * controller now REQUIRES a host; capture/preview/tool execution all route
 * through it. Individual tests override pieces (e.g. toolExecutors) as needed.
 */
function fakeHost(overrides: Partial<HostAdapter> = {}): HostAdapter {
  return {
    captureContext: async () => undefined,
    captureName: async () => undefined,
    captureSelectionAddress: async () => undefined,
    subscribeSelectionChanged: () => () => {},
    toolExecutors: {},
    mutatingTools: new Set<string>(),
    buildPreview: async (toolName: string) => ({
      kind: 'summary' as const,
      toolName,
      target: 'x',
      description: 'x',
    }),
    ...overrides,
  };
}

/** Default deps: a deterministic workbook name so create-body assertions are stable. */
function deps(api: ChatApi, captureContext: () => Promise<WorkbookContext | undefined>) {
  return { api, host: fakeHost(), captureContext, captureName: async () => 'Q3 Budget.xlsx' };
}

const SELECTION_CONTEXT: WorkbookContext = {
  kind: 'selection',
  address: 'Sheet1!B2:C3',
  sheetName: 'Sheet1',
  cells: [
    ['Region', 'Q1'],
    ['EMEA', 1200],
  ],
};

describe('ChatController — streaming', () => {
  it('accumulates message_delta text and finalizes one assistant message on turn_complete', () => {
    const controller = new ChatController({ api: stubApi(), host: fakeHost() });
    controller.handleEvent({ type: 'message_delta', text: 'Hello ' });
    controller.handleEvent({ type: 'message_delta', text: 'world' });
    expect(controller.getState().streamingText).toBe('Hello world');
    controller.handleEvent({
      type: 'turn_complete',
      usage: { inputTokens: 10, outputTokens: 5, costCents: 1 },
    });
    const state = controller.getState();
    expect(state.streamingText).toBe('');
    expect(state.busy).toBe(false);
    expect(state.usage).toEqual({ inputTokens: 10, outputTokens: 5, costCents: 1 });
    expect(state.thread.filter((m) => m.kind === 'assistant')).toEqual([
      expect.objectContaining({ kind: 'assistant', text: 'Hello world' }),
    ]);
  });

  it('session_error raises the error banner and clears busy', () => {
    const controller = new ChatController({ api: stubApi(), host: fakeHost() });
    controller.handleEvent({ type: 'session_error', message: 'loop exploded' });
    expect(controller.getState().banner).toEqual({ kind: 'error', text: 'loop exploded' });
    expect(controller.getState().busy).toBe(false);
  });

  it('tool_completed appends an activity row with the redaction count and raises a block banner', () => {
    const controller = new ChatController({ api: stubApi(), host: fakeHost() });
    controller.handleEvent({
      type: 'tool_completed',
      toolUseId: 'tu-1',
      toolName: 'read_range',
      status: 'success',
      redactions: [
        { rule: 'creditCard', count: 2, location: 'cell[0][0]' },
        { rule: 'ssn', count: 1, location: 'cell[1][1]' },
      ],
      blockReason: null,
    });
    expect(controller.getState().thread.at(-1)).toMatchObject({
      kind: 'tool',
      toolName: 'read_range',
      status: 'success',
      redactions: 3,
    });
    controller.handleEvent({
      type: 'tool_completed',
      toolUseId: 'tu-2',
      toolName: 'read_range',
      status: 'error',
      redactions: [],
      blockReason: 'dlp_blocked:creditCard',
    });
    expect(controller.getState().banner?.kind).toBe('blocked');
    expect(controller.getState().banner?.text).toContain('(creditCard)');
    expect(controller.getState().banner?.text).not.toContain('dlp_blocked');
  });
});

describe('ChatController — send', () => {
  it('lazily creates the session, opens the stream once, and posts the pinned message body', async () => {
    const api = stubApi();
    const controller = new ChatController(deps(api, async () => SELECTION_CONTEXT));
    await controller.send('What does column B total to?');
    await controller.send('And C?');
    expect(api.createSession).toHaveBeenCalledTimes(1); // the busy guard makes the 2nd send a no-op
    expect(api.createSession).toHaveBeenCalledWith({ host: 'excel', workbookName: 'Q3 Budget.xlsx' });
    expect(api.streamEvents).toHaveBeenCalledTimes(1);
    expect(api.sendMessage).toHaveBeenCalledWith('sess-1', {
      content: 'What does column B total to?',
      workbookContext: SELECTION_CONTEXT,
    });
    expect(controller.getState().thread[0]).toMatchObject({
      kind: 'user',
      text: 'What does column B total to?',
    });
    expect(controller.getState().busy).toBe(true);
  });

  it('defers the first message until the stream signals open (first-turn race)', async () => {
    // The stream only signals "open" once we release this gate — simulating the
    // SSE still connecting while the first send() is in flight.
    let releaseOpen!: () => void;
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    const api = stubApi({
      streamEvents: vi.fn((_sessionId: string, callbacks: StreamCallbacks) => {
        void openGate.then(() => callbacks.onOpen?.());
        return { stop: vi.fn() };
      }),
    });
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    const sent = controller.send('hello');
    // Flush the createSession/capture microtasks — control now parks on streamReady.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(api.createSession).toHaveBeenCalledTimes(1);
    expect(api.streamEvents).toHaveBeenCalledTimes(1);
    expect(api.sendMessage).not.toHaveBeenCalled(); // gated until the stream opens
    releaseOpen();
    await sent;
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('surfaces budget rejections as a banner and clears busy', async () => {
    const api = stubApi({
      sendMessage: vi.fn(async () => {
        throw new ApiError(403, 'budget_exceeded');
      }),
    });
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.send('hi');
    expect(controller.getState().busy).toBe(false);
    expect(controller.getState().banner?.text).toContain('budget');
  });

  it('routes mutating tool_requests into the approval queue without posting', async () => {
    const api = stubApi();
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.send('write something'); // establishes sessionId
    controller.handleEvent({
      type: 'tool_request',
      toolUseId: 'tu-w1',
      toolName: 'write_range',
      input: { address: 'B2', cells: [['x']] },
      mutating: true,
    });
    await vi.waitFor(() => expect(controller.approvals.getPending()).toHaveLength(1));
    expect(api.postToolResult).not.toHaveBeenCalled();
  });

  it('routes tool execution through an injected HostAdapter (the seam, not the Excel default)', async () => {
    const api = stubApi();
    const executed: string[] = [];
    // A fake non-Excel host: a single non-mutating tool that records calls and
    // an empty mutating set. If the controller still used the Excel default it
    // would treat write_range as mutating and never hit this executor.
    const host = fakeHost({
      toolExecutors: {
        echo: async (input: Record<string, unknown>) => {
          executed.push(String(input.value));
          return { ok: true };
        },
      },
    });
    const controller = new ChatController({ api, host });
    await controller.send('go'); // establishes sessionId
    controller.handleEvent({
      type: 'tool_request',
      toolUseId: 'tu-echo',
      toolName: 'echo',
      input: { value: 'hi' },
      mutating: false,
    });
    await vi.waitFor(() =>
      expect(api.postToolResult).toHaveBeenCalledWith('sess-1', {
        toolUseId: 'tu-echo',
        status: 'success',
        output: { ok: true },
      }),
    );
    expect(executed).toEqual(['hi']);
    // Nothing parked: this host has no mutating tools.
    expect(controller.approvals.getPending()).toHaveLength(0);
  });

  it('keeps writeApproval=ask out of the pane state under the default policy', async () => {
    const api = stubApi();
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.send('hi');
    expect(controller.getState().writeApproval).toBe('ask');
  });

  it('surfaces writeApproval=allow_auto into pane state when the org opts in', async () => {
    const api = stubApi({
      createSession: vi.fn(async () => ({
        sessionId: 'sess-1',
        writeMode: 'readwrite' as const,
        writeApproval: 'allow_auto' as const,
      })),
    });
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.send('hi');
    expect(controller.getState().writeApproval).toBe('allow_auto');
  });

  it('ignores a setAutoApply request when the org policy is ask (server-side gate is the real one, but the pane refuses too)', async () => {
    const api = stubApi(); // writeApproval: 'ask'
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.send('hi');
    controller.setAutoApply(true);
    expect(controller.approvals.isAutoApply()).toBe(false);
  });

  it('honors setAutoApply once the org policy allows auto', async () => {
    const api = stubApi({
      createSession: vi.fn(async () => ({
        sessionId: 'sess-1',
        writeMode: 'readwrite' as const,
        writeApproval: 'allow_auto' as const,
      })),
    });
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.send('hi');
    controller.setAutoApply(true);
    expect(controller.approvals.isAutoApply()).toBe(true);
  });
});

describe('ChatController — flag conversation', () => {
  it('is a no-op before a session exists (nothing to flag)', async () => {
    const api = stubApi();
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.flagConversation('looks wrong');
    expect(api.flagSession).not.toHaveBeenCalled();
  });

  it('flags the current session with the reason and shows a confirmation banner', async () => {
    const api = stubApi();
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.send('hi'); // establishes sessionId
    await controller.flagConversation('looks wrong');
    expect(api.flagSession).toHaveBeenCalledWith('sess-1', 'looks wrong');
    expect(controller.getState().flagged).toBe(true);
  });

  it('surfaces an error banner and stays unflagged when flagging fails', async () => {
    const api = stubApi({
      flagSession: vi.fn(async () => {
        throw new ApiError(500, 'server_error');
      }),
    });
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.send('hi');
    await controller.flagConversation();
    expect(controller.getState().flagged).toBe(false);
    expect(controller.getState().banner?.kind).toBe('error');
  });
});

describe('ChatController — tool-result post failures', () => {
  /** Drive a mutating tool_request into the approval queue for the active session. */
  async function enqueueWrite(controller: ChatController, toolUseId = 'tu-w1') {
    controller.handleEvent({
      type: 'tool_request',
      toolUseId,
      toolName: 'write_range',
      input: { address: 'B2', cells: [['x']] },
      mutating: true,
    });
    await vi.waitFor(() => expect(controller.approvals.getPending()).toHaveLength(1));
  }

  it('swallows the benign post-timeout 404 unknown_tool_request (no banner)', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const api = stubApi({
      postToolResult: vi.fn(async () => {
        throw new ApiError(404, 'unknown_tool_request');
      }),
    });
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.send('write something'); // establishes sessionId
    await enqueueWrite(controller);

    await controller.approvals.apply('tu-w1');

    // Benign: the server already gave up, so no error is shown to the user.
    expect(controller.getState().banner).toBeNull();
    expect(debug).toHaveBeenCalled();
    debug.mockRestore();
  });

  it('surfaces an error banner when an Apply post fails with a 5xx', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const api = stubApi({
      postToolResult: vi.fn(async () => {
        throw new ApiError(503, 'server_error');
      }),
    });
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.send('write something');
    await enqueueWrite(controller);

    await controller.approvals.apply('tu-w1');

    expect(controller.getState().banner?.kind).toBe('error');
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('surfaces an error banner when an Apply post fails with a network error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const api = stubApi({
      postToolResult: vi.fn(async () => {
        throw new Error('Failed to fetch');
      }),
    });
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.send('write something');
    await enqueueWrite(controller);

    await controller.approvals.apply('tu-w1');

    expect(controller.getState().banner?.kind).toBe('error');
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('surfaces an error banner when a NON-mutating tool-result post fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let calls = 0;
    const api = stubApi({
      // First send establishes the session; the tool-result post is the one that fails.
      postToolResult: vi.fn(async () => {
        calls += 1;
        throw new ApiError(500, 'server_error');
      }),
    });
    const host = fakeHost({
      toolExecutors: { echo: async () => ({ ok: true }) },
      mutatingTools: new Set<string>(), // echo is non-mutating → posts directly
    });
    const controller = new ChatController({ api, host, captureContext: async () => undefined });
    await controller.send('go'); // establishes sessionId
    controller.handleEvent({
      type: 'tool_request',
      toolUseId: 'tu-echo',
      toolName: 'echo',
      input: {},
      mutating: false,
    });

    await vi.waitFor(() => expect(calls).toBeGreaterThan(0));
    await vi.waitFor(() => expect(controller.getState().banner?.kind).toBe('error'));
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('does NOT surface a banner for a benign 404 on a NON-mutating tool-result post', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    let calls = 0;
    const api = stubApi({
      postToolResult: vi.fn(async () => {
        calls += 1;
        throw new ApiError(404, 'unknown_tool_request');
      }),
    });
    const host = fakeHost({
      toolExecutors: { echo: async () => ({ ok: true }) },
      mutatingTools: new Set<string>(),
    });
    const controller = new ChatController({ api, host, captureContext: async () => undefined });
    await controller.send('go');
    controller.handleEvent({
      type: 'tool_request',
      toolUseId: 'tu-echo',
      toolName: 'echo',
      input: {},
      mutating: false,
    });

    await vi.waitFor(() => expect(calls).toBeGreaterThan(0));
    await vi.waitFor(() => expect(debug).toHaveBeenCalled());
    expect(controller.getState().banner).toBeNull();
    debug.mockRestore();
  });
});

describe('ChatController — conversation history', () => {
  it('createSession with no captured workbook name sends an empty body', async () => {
    const api = stubApi();
    const controller = new ChatController({
      api,
      host: fakeHost(),
      captureContext: async () => undefined,
      captureName: async () => undefined,
    });
    await controller.send('hello');
    expect(api.createSession).toHaveBeenCalledWith({ host: 'excel' });
  });

  it("never lets a captureName failure block session creation", async () => {
    const api = stubApi();
    const controller = new ChatController({
      api,
      host: fakeHost(),
      captureContext: async () => undefined,
      captureName: async () => {
        throw new Error('Office unavailable');
      },
    });
    await controller.send('hello');
    expect(api.createSession).toHaveBeenCalledWith({ host: 'excel' });
    expect(api.sendMessage).toHaveBeenCalled();
  });

  it('listSessions delegates to the api', async () => {
    const item = {
      id: 's9',
      title: 'Old chat',
      workbookName: 'Forecast.xlsx',
      status: 'active',
      createdAt: '',
      lastActivityAt: null,
      updatedAt: '',
      messageCount: 2,
    };
    const api = stubApi({ listSessions: vi.fn(async () => [item]) });
    const controller = new ChatController({ api, host: fakeHost() });
    await expect(controller.listSessions()).resolves.toEqual([item]);
  });

  it('threads clientHost through createSession and listSessions (Word pane → Word registry/prompt)', async () => {
    const api = stubApi();
    const controller = new ChatController({
      api,
      host: fakeHost(),
      clientHost: 'word',
      captureContext: async () => undefined,
      captureName: async () => undefined,
    });
    await controller.send('summarize this document');
    expect(api.createSession).toHaveBeenCalledWith({ host: 'word' });
    await controller.listSessions();
    expect(api.listSessions).toHaveBeenCalledWith('word');
  });

  it('defaults clientHost to excel and passes it to listSessions', async () => {
    const item = {
      id: 's1',
      title: null,
      workbookName: null,
      status: 'active',
      createdAt: '',
      lastActivityAt: null,
      updatedAt: '',
      messageCount: 0,
    };
    const api = stubApi({ listSessions: vi.fn(async () => [item]) });
    const controller = new ChatController({ api, host: fakeHost() });
    await controller.listSessions();
    expect(api.listSessions).toHaveBeenCalledWith('excel');
  });

  it('resumeSession adopts the id, rehydrates history, and opens the stream', async () => {
    const getSession = vi.fn(async () => ({
      session: {
        id: 'past-1',
        status: 'active',
        title: 'Budget review',
        workbookName: 'Q3 Budget.xlsx',
        model: 'm',
        turnCount: 1,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCostCents: 0,
        createdAt: '',
        lastActivityAt: null,
      },
      messages: [
        { id: 'm1', role: 'user', content: 'hi', contentBlocks: null, toolName: null, toolInput: null, toolOutput: null, toolUseId: null, createdAt: '' },
        { id: 'm2', role: 'assistant', content: 'hello', contentBlocks: null, toolName: null, toolInput: null, toolOutput: null, toolUseId: null, createdAt: '' },
      ],
    }));
    const api = stubApi({ getSession });
    const controller = new ChatController({ api, host: fakeHost() });

    await controller.resumeSession('past-1');

    expect(getSession).toHaveBeenCalledWith('past-1');
    expect(api.streamEvents).toHaveBeenCalledTimes(1);
    expect(api.streamEvents).toHaveBeenCalledWith('past-1', expect.anything());
    const thread = controller.getState().thread;
    expect(thread).toEqual([
      expect.objectContaining({ kind: 'user', text: 'hi' }),
      expect.objectContaining({ kind: 'assistant', text: 'hello' }),
    ]);
    // A subsequent send reuses the resumed session (no new create).
    await controller.send('next');
    expect(api.createSession).not.toHaveBeenCalled();
    expect(api.sendMessage).toHaveBeenCalledWith('past-1', expect.objectContaining({ content: 'next' }));
  });

  it('startNewSession clears the thread and forces a fresh session on next send', async () => {
    const api = stubApi();
    const controller = new ChatController(deps(api, async () => undefined));
    await controller.send('first'); // creates sess-1
    expect(api.createSession).toHaveBeenCalledTimes(1);

    controller.handleEvent({
      type: 'turn_complete',
      usage: { inputTokens: 1, outputTokens: 1, costCents: 0 },
    });
    controller.startNewSession();
    expect(controller.getState().thread).toEqual([]);
    expect(controller.getState().busy).toBe(false);

    await controller.send('second');
    expect(api.createSession).toHaveBeenCalledTimes(2); // a brand-new session
  });
});

describe('ChatController — draft & templates', () => {
  it('insertTemplate fills an empty draft and appends to a non-empty one', () => {
    const controller = new ChatController({ api: stubApi(), host: fakeHost() });
    controller.insertTemplate('Summarize this sheet.');
    expect(controller.getState().draft).toBe('Summarize this sheet.');
    controller.insertTemplate('Then list outliers.');
    expect(controller.getState().draft).toBe('Summarize this sheet.\n\nThen list outliers.');
  });
});

describe('ChatController — write policy follows the session', () => {
  const allowAuto = { sessionId: 'sess-1', writeMode: 'readwrite' as const, writeApproval: 'allow_auto' as const };
  const ask = { sessionId: 'sess-2', writeMode: 'readwrite' as const, writeApproval: 'ask' as const };
  const history = (writeApproval?: 'ask' | 'allow_auto') => ({
    session: {
      id: 'past-1', status: 'active', title: null, workbookName: null, model: 'm', turnCount: 0,
      totalInputTokens: 0, totalOutputTokens: 0, totalCostCents: 0, createdAt: '', lastActivityAt: null,
    },
    messages: [],
    ...(writeApproval ? { writeApproval } : {}),
  });

  it('clears Auto-apply when the next session comes back with the Ask policy (no pane reload)', async () => {
    const createSession = vi.fn().mockResolvedValueOnce(allowAuto).mockResolvedValueOnce(ask);
    const execute = vi.fn(async () => ({ written: true }));
    const host = fakeHost({ toolExecutors: { write_range: execute }, mutatingTools: new Set(['write_range']) });
    const api = stubApi({ createSession });
    const controller = new ChatController({ api, host, captureContext: async () => undefined });

    await controller.send('first');
    controller.setAutoApply(true);
    expect(controller.approvals.isAutoApply()).toBe(true);

    // The org switches to Ask; the user starts a new chat in the same pane.
    controller.startNewSession();
    await controller.send('second');

    expect(controller.getState().writeApproval).toBe('ask');
    expect(controller.approvals.isAutoApply()).toBe(false);
    expect(controller.getState().autoApply).toBe(false);

    // A write in the new session waits for a click instead of running.
    controller.handleEvent({
      type: 'tool_request', toolUseId: 'tu-new', toolName: 'write_range', input: { address: 'A1' }, mutating: true,
    });
    await vi.waitFor(() => expect(controller.approvals.getPending()).toHaveLength(1));
    expect(execute).not.toHaveBeenCalled();
  });

  it('keeps Auto-apply when the next session still allows it', async () => {
    const createSession = vi.fn().mockResolvedValue(allowAuto);
    const controller = new ChatController({ api: stubApi({ createSession }), host: fakeHost(), captureContext: async () => undefined });
    await controller.send('first');
    controller.setAutoApply(true);
    controller.startNewSession();
    await controller.send('second');
    expect(controller.approvals.isAutoApply()).toBe(true);
  });

  it('clears Auto-apply when a resumed session reports the Ask policy', async () => {
    const api = stubApi({
      createSession: vi.fn(async () => allowAuto),
      getSession: vi.fn(async () => history('ask')),
    });
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.send('first');
    controller.setAutoApply(true);

    await controller.resumeSession('past-1');

    expect(controller.getState().writeApproval).toBe('ask');
    expect(controller.approvals.isAutoApply()).toBe(false);
  });

  it('keeps Auto-apply on resume when the resumed session still allows it', async () => {
    const api = stubApi({
      createSession: vi.fn(async () => allowAuto),
      getSession: vi.fn(async () => history('allow_auto')),
    });
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.send('first');
    controller.setAutoApply(true);
    await controller.resumeSession('past-1');
    expect(controller.getState().writeApproval).toBe('allow_auto');
    expect(controller.approvals.isAutoApply()).toBe(true);
  });

  it('falls back to Ask when the resumed session history cannot be read', async () => {
    const api = stubApi({
      createSession: vi.fn(async () => allowAuto),
      getSession: vi.fn(async () => {
        throw new Error('offline');
      }),
    });
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.send('first');
    controller.setAutoApply(true);
    await controller.resumeSession('past-1');
    expect(controller.getState().writeApproval).toBe('ask');
    expect(controller.approvals.isAutoApply()).toBe(false);
  });
});

describe('ChatController — pending cards belong to their session', () => {
  function writeHost(execute: (input: Record<string, unknown>) => Promise<unknown>) {
    return fakeHost({ toolExecutors: { write_range: execute }, mutatingTools: new Set(['write_range']) });
  }

  it('a card from the old session does nothing after New chat', async () => {
    const execute = vi.fn(async () => ({ written: true }));
    const api = stubApi();
    const controller = new ChatController({ api, host: writeHost(execute), captureContext: async () => undefined });
    await controller.send('first');
    controller.handleEvent({
      type: 'tool_request', toolUseId: 'tu-old', toolName: 'write_range', input: { address: 'A1' }, mutating: true,
    });
    await vi.waitFor(() => expect(controller.approvals.getPending()).toHaveLength(1));

    controller.startNewSession();
    expect(controller.approvals.getPending()).toHaveLength(0);

    await controller.send('second');
    await controller.approvals.apply('tu-old');
    expect(execute).not.toHaveBeenCalled();
    expect(api.postToolResult).not.toHaveBeenCalled();
  });

  it('a card from the old session does nothing after Resume', async () => {
    const execute = vi.fn(async () => ({ written: true }));
    const api = stubApi();
    const controller = new ChatController({ api, host: writeHost(execute), captureContext: async () => undefined });
    await controller.send('first');
    controller.handleEvent({
      type: 'tool_request', toolUseId: 'tu-old', toolName: 'write_range', input: { address: 'A1' }, mutating: true,
    });
    await vi.waitFor(() => expect(controller.approvals.getPending()).toHaveLength(1));

    await controller.resumeSession('past-1');
    expect(controller.approvals.getPending()).toHaveLength(0);
    await controller.approvals.apply('tu-old');
    expect(execute).not.toHaveBeenCalled();
    expect(api.postToolResult).not.toHaveBeenCalled();
  });

  it('a card still being prepared when New chat is pressed never appears', async () => {
    let releasePreview!: () => void;
    const previewGate = new Promise<void>((r) => {
      releasePreview = r;
    });
    const execute = vi.fn(async () => ({ written: true }));
    const host = fakeHost({
      toolExecutors: { write_range: execute },
      mutatingTools: new Set(['write_range']),
      buildPreview: async (toolName: string) => {
        await previewGate;
        return { kind: 'summary' as const, toolName, target: 'A1', description: 'write' };
      },
    });
    const api = stubApi();
    const controller = new ChatController({ api, host, captureContext: async () => undefined });
    await controller.send('first');
    controller.handleEvent({
      type: 'tool_request', toolUseId: 'tu-slow', toolName: 'write_range', input: { address: 'A1' }, mutating: true,
    });
    controller.startNewSession();
    releasePreview();
    await new Promise((r) => setTimeout(r, 0));
    expect(controller.approvals.getPending()).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it('cards in the current session still apply (honest path)', async () => {
    const execute = vi.fn(async () => ({ written: true }));
    const api = stubApi();
    const controller = new ChatController({ api, host: writeHost(execute), captureContext: async () => undefined });
    await controller.send('first');
    controller.handleEvent({
      type: 'tool_request', toolUseId: 'tu-1', toolName: 'write_range', input: { address: 'A1' }, mutating: true,
    });
    await vi.waitFor(() => expect(controller.approvals.getPending()).toHaveLength(1));
    await controller.approvals.apply('tu-1');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(api.postToolResult).toHaveBeenCalledWith('sess-1', expect.objectContaining({ toolUseId: 'tu-1', status: 'success' }));
  });
});

describe('ChatController — a policy change reaches an open conversation', () => {
  const allowAuto = { sessionId: 'sess-1', writeMode: 'readwrite' as const, writeApproval: 'allow_auto' as const };
  const history = (writeApproval: 'ask' | 'allow_auto') => ({
    session: {
      id: 'sess-1', status: 'active', title: null, workbookName: null, model: 'm', turnCount: 0,
      totalInputTokens: 0, totalOutputTokens: 0, totalCostCents: 0, createdAt: '', lastActivityAt: null,
    },
    messages: [],
    writeApproval,
  });
  function writeHost(execute: (input: Record<string, unknown>) => Promise<unknown>, extra: Partial<HostAdapter> = {}) {
    return fakeHost({ toolExecutors: { write_range: execute }, mutatingTools: new Set(['write_range']), ...extra });
  }
  const write = (toolUseId: string, writeApproval?: 'ask' | 'allow_auto') => ({
    type: 'tool_request' as const,
    toolUseId,
    toolName: 'write_range',
    input: { address: 'A1' },
    mutating: true,
    ...(writeApproval ? { writeApproval } : {}),
  });

  it('a tool request carrying Ask switches Auto-apply off, shows a card instead of writing, and tells the user once', async () => {
    const execute = vi.fn(async () => ({ written: true }));
    const api = stubApi({ createSession: vi.fn(async () => allowAuto) });
    const controller = new ChatController({ api, host: writeHost(execute), captureContext: async () => undefined });
    await controller.send('first');
    controller.setAutoApply(true);

    controller.handleEvent(write('tu-1', 'ask'));
    await vi.waitFor(() => expect(controller.approvals.getPending()).toHaveLength(1));
    expect(execute).not.toHaveBeenCalled();
    expect(controller.approvals.isAutoApply()).toBe(false);
    expect(controller.getState()).toMatchObject({ writeApproval: 'ask', autoApply: false });
    expect(controller.getState().banner).toMatchObject({ kind: 'notice' });
    expect(controller.getState().banner?.text).toMatch(/approv/i);

    // Once: the next request under the same policy does not raise it again.
    controller.dismissBanner();
    controller.handleEvent(write('tu-2', 'ask'));
    await vi.waitFor(() => expect(controller.approvals.getPending()).toHaveLength(2));
    expect(controller.getState().banner).toBeNull();
  });

  it('the turn\'s start carrying Ask switches Auto-apply off before the first write of the turn', async () => {
    const sendMessage = vi
      .fn()
      .mockResolvedValueOnce({ accepted: true, writeApproval: 'allow_auto' })
      .mockResolvedValueOnce({ accepted: true, writeApproval: 'ask' });
    const api = stubApi({ createSession: vi.fn(async () => allowAuto), sendMessage });
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.send('first');
    controller.setAutoApply(true);
    controller.handleEvent({ type: 'turn_complete', usage: null });

    await controller.send('second');
    expect(controller.approvals.isAutoApply()).toBe(false);
    expect(controller.getState().writeApproval).toBe('ask');
    expect(controller.getState().banner).toMatchObject({ kind: 'notice' });
  });

  it('a write accepted under Auto that has not run yet when Ask arrives is not run', async () => {
    let release!: () => void;
    const checking = new Promise<void>((r) => {
      release = r;
    });
    const execute = vi.fn(async () => ({ written: true }));
    const host = writeHost(execute, {
      buildPreview: async (toolName: string) => ({
        kind: 'summary' as const,
        toolName,
        target: 'A1',
        description: 'write',
        targetCheck: async () => {
          await checking;
          return null;
        },
      }),
    });
    const api = stubApi({ createSession: vi.fn(async () => allowAuto) });
    const controller = new ChatController({ api, host, captureContext: async () => undefined });
    await controller.send('first');
    controller.setAutoApply(true);

    controller.handleEvent(write('tu-auto', 'allow_auto'));
    await new Promise((r) => setTimeout(r, 0));
    controller.handleEvent(write('tu-next', 'ask'));
    release();
    await vi.waitFor(() =>
      expect(api.postToolResult).toHaveBeenCalledWith('sess-1', expect.objectContaining({ toolUseId: 'tu-auto', status: 'error' })),
    );
    expect(execute).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(controller.approvals.getPending().map((p) => p.toolUseId)).toEqual(['tu-next']));
  });

  it('a write request that carries no write policy is treated as Ask: Auto-apply goes off and a card is shown', async () => {
    const execute = vi.fn(async () => ({ written: true }));
    const api = stubApi({ createSession: vi.fn(async () => allowAuto) });
    const controller = new ChatController({ api, host: writeHost(execute), captureContext: async () => undefined });
    await controller.send('first');
    controller.setAutoApply(true);

    controller.handleEvent(write('tu-bare'));
    await vi.waitFor(() => expect(controller.approvals.getPending()).toHaveLength(1));
    expect(execute).not.toHaveBeenCalled();
    expect(controller.approvals.isAutoApply()).toBe(false);
    expect(controller.getState()).toMatchObject({ writeApproval: 'ask', autoApply: false });
  });

  it('a read request that carries no write policy leaves Auto-apply as it was', async () => {
    const read = vi.fn(async () => ({ cells: [[1]] }));
    const api = stubApi({ createSession: vi.fn(async () => allowAuto) });
    const host = fakeHost({
      toolExecutors: { read_range: read, write_range: vi.fn() },
      mutatingTools: new Set(['write_range']),
    });
    const controller = new ChatController({ api, host, captureContext: async () => undefined });
    await controller.send('first');
    controller.setAutoApply(true);

    controller.handleEvent({ type: 'tool_request', toolUseId: 'tu-read', toolName: 'read_range', input: {}, mutating: false });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    expect(controller.approvals.isAutoApply()).toBe(true);
    expect(controller.getState().writeApproval).toBe('allow_auto');
  });

  it('a tool request carrying allow_auto keeps Auto-apply on and writes without a card (honest path)', async () => {
    const execute = vi.fn(async () => ({ written: true }));
    const api = stubApi({ createSession: vi.fn(async () => allowAuto) });
    const controller = new ChatController({ api, host: writeHost(execute), captureContext: async () => undefined });
    await controller.send('first');
    controller.setAutoApply(true);
    controller.handleEvent(write('tu-ok', 'allow_auto'));
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    expect(controller.approvals.isAutoApply()).toBe(true);
    expect(controller.getState().banner).toBeNull();
  });

  it('a reconnect whose history reports Ask turns Auto-apply off', async () => {
    let callbacks!: StreamCallbacks;
    const api = stubApi({
      createSession: vi.fn(async () => allowAuto),
      getSession: vi.fn(async () => history('ask')),
      streamEvents: vi.fn((_id: string, cb: StreamCallbacks) => {
        callbacks = cb;
        cb.onOpen?.();
        return { stop: vi.fn() };
      }),
    });
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.send('first');
    controller.setAutoApply(true);

    await callbacks.onReconnect?.();

    expect(api.getSession).toHaveBeenCalledWith('sess-1');
    expect(controller.approvals.isAutoApply()).toBe(false);
    expect(controller.getState()).toMatchObject({ writeApproval: 'ask', autoApply: false });
  });

  it('a reconnect whose history still allows Auto keeps it on (honest path)', async () => {
    let callbacks!: StreamCallbacks;
    const api = stubApi({
      createSession: vi.fn(async () => allowAuto),
      getSession: vi.fn(async () => history('allow_auto')),
      streamEvents: vi.fn((_id: string, cb: StreamCallbacks) => {
        callbacks = cb;
        cb.onOpen?.();
        return { stop: vi.fn() };
      }),
    });
    const controller = new ChatController({ api, host: fakeHost(), captureContext: async () => undefined });
    await controller.send('first');
    controller.setAutoApply(true);
    await callbacks.onReconnect?.();
    expect(controller.approvals.isAutoApply()).toBe(true);
  });
});

describe('ChatController — an automatic write running when the conversation changes', () => {
  it('posts nothing and raises no banner in the new chat', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((r) => {
      finish = r;
    });
    const execute = vi.fn(async () => {
      await gate;
      return { written: true };
    });
    const host = fakeHost({ toolExecutors: { write_range: execute }, mutatingTools: new Set(['write_range']) });
    const api = stubApi({
      createSession: vi.fn(async () => ({ sessionId: 'sess-1', writeMode: 'readwrite' as const, writeApproval: 'allow_auto' as const })),
    });
    const controller = new ChatController({ api, host, captureContext: async () => undefined });
    await controller.send('first');
    controller.setAutoApply(true);
    controller.handleEvent({
      type: 'tool_request', toolUseId: 'tu-run', toolName: 'write_range', input: { address: 'A1' }, mutating: true, writeApproval: 'allow_auto',
    });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

    controller.startNewSession();
    finish();
    await new Promise((r) => setTimeout(r, 0));

    expect(api.postToolResult).not.toHaveBeenCalled();
    expect(controller.getState().banner).toBeNull();
  });
});

describe('ChatController — a card refused because its target moved', () => {
  const moved = (toolName: string) => ({
    kind: 'summary' as const,
    toolName,
    target: 'selection',
    description: 'Insert',
    targetCheck: async () => 'The selection changed since this change was proposed.',
  });

  it('tells the user why on Apply, not only the model', async () => {
    const execute = vi.fn(async () => ({ written: true }));
    const host = fakeHost({ toolExecutors: { write_range: execute }, mutatingTools: new Set(['write_range']), buildPreview: async (t: string) => moved(t) });
    const api = stubApi();
    const controller = new ChatController({ api, host, captureContext: async () => undefined });
    await controller.send('first');
    controller.handleEvent({
      type: 'tool_request', toolUseId: 'tu-m', toolName: 'write_range', input: { address: 'A1' }, mutating: true,
    });
    await vi.waitFor(() => expect(controller.approvals.getPending()).toHaveLength(1));
    await controller.approvals.apply('tu-m');

    expect(execute).not.toHaveBeenCalled();
    expect(controller.getState().banner).toMatchObject({ kind: 'notice' });
    expect(controller.getState().banner?.text).toMatch(/not applied/i);
    expect(controller.getState().banner?.text).toContain('The selection changed since this change was proposed.');
  });

  it('tells the user why under Auto-apply too', async () => {
    const execute = vi.fn(async () => ({ written: true }));
    const host = fakeHost({ toolExecutors: { write_range: execute }, mutatingTools: new Set(['write_range']), buildPreview: async (t: string) => moved(t) });
    const api = stubApi({
      createSession: vi.fn(async () => ({ sessionId: 'sess-1', writeMode: 'readwrite' as const, writeApproval: 'allow_auto' as const })),
    });
    const controller = new ChatController({ api, host, captureContext: async () => undefined });
    await controller.send('first');
    controller.setAutoApply(true);
    controller.handleEvent({
      type: 'tool_request', toolUseId: 'tu-ma', toolName: 'write_range', input: { address: 'A1' }, mutating: true, writeApproval: 'allow_auto',
    });
    await vi.waitFor(() => expect(controller.getState().banner).toMatchObject({ kind: 'notice' }));
    expect(controller.getState().banner?.text).toContain('The selection changed since this change was proposed.');
  });
});

describe('ChatController — nobody is signed in any more', () => {
  const sendFails = async (err: unknown) => {
    const api = stubApi({ sendMessage: vi.fn(async () => Promise.reject(err)) });
    const controller = new ChatController(deps(api, async () => SELECTION_CONTEXT));
    controller.setDraft('my question');
    await controller.send();
    return controller;
  };

  it.each([
    ['401', new ApiError(401, 'no_session')],
    ['access switched off', new AuthBlockedError('disabled', 'disabled')],
  ])('%s: the question stays in the thread as "Not sent", and no banner lies under the screen', async (_n, err) => {
    const { draft, thread, busy, banner } = (await sendFails(err)).getState();
    expect({ draft, busy, banner }).toEqual({ draft: '', busy: false, banner: null });
    expect(thread).toMatchObject([{ kind: 'user', text: 'my question', delivery: 'failed' }]);
  });

  it('without a connection no screen comes, so it says that the question was not sent', async () => {
    const { draft, thread, banner } = (await sendFails(new ApiError(401, 'reconnecting', 'No connection. Try again.'))).getState();
    expect(draft).toBe('');
    expect(thread).toMatchObject([{ kind: 'user', text: 'my question', delivery: 'failed' }]);
    expect(banner).toEqual({ kind: 'notice', text: 'No connection. Try again.' });
  });

  it('leaves what was typed meanwhile as it is', async () => {
    let fail!: (e: unknown) => void;
    const sendMessage = vi.fn(() => new Promise<undefined>((_, reject) => (fail = reject)));
    const controller = new ChatController(deps(stubApi({ sendMessage }), async () => undefined));
    const sending = controller.send('first');
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalled());
    controller.setDraft('second');
    fail(new ApiError(401, 'unauthorized'));
    await sending;
    expect(controller.getState().draft).toBe('second');
    expect(controller.getState().thread).toMatchObject([{ text: 'first', delivery: 'failed' }]);
  });

  it('a question that fails after "New chat" does not come into the new one', async () => {
    let fail!: (e: unknown) => void;
    const sendMessage = vi.fn(() => new Promise<undefined>((_, reject) => (fail = reject)));
    const controller = new ChatController(deps(stubApi({ sendMessage }), async () => undefined));
    const sending = controller.send('old question');
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalled());
    controller.startNewSession();
    fail(new ApiError(401, 'reconnecting', 'x'));
    await sending;
    expect(controller.getState()).toMatchObject({ draft: '', thread: [], banner: null });
  });

  it("shows the server's own sentence for a code it does not know", async () => {
    const controller = await sendFails(new ApiError(409, 'locked', 'This conversation is closed.'));
    expect(controller.getState().banner?.text).toBe('This conversation is closed.');
  });

  describe('another person signs in while the first question still reads the document', () => {
    const signInAs = (id: string) =>
      signIn(
        { interactive: false },
        {
          entra: { getSsoToken: async () => 'e', getMsalToken: async () => 'e' },
          fetchImpl: (async () =>
            new Response(
              JSON.stringify({ accessToken: `tok-${id}`, expiresInSeconds: 3600, user: { id, email: `${id}@example.com`, name: id } }),
            )) as typeof fetch,
        },
      );

    it.each(['captureContext', 'captureName'] as const)('%s: no conversation is started as that person', async (step) => {
      __resetSessionForTests();
      sessionStorage.clear();
      await signInAs('anna');
      let read!: (v: undefined) => void;
      const reading = vi.fn(() => new Promise<undefined>((r) => (read = r)));
      const api = stubApi();
      const controller = new ChatController({ ...deps(api, async () => undefined), [step]: reading });
      const sending = controller.send('private');
      await vi.waitFor(() => expect(reading).toHaveBeenCalled());
      controller.setDraft('typed by anna');
      await signInAs('ben');
      read(undefined);
      await sending;
      expect(controller.getState().draft).toBe('');
      expect(api.createSession).not.toHaveBeenCalled();
      expect(controller.getState()).toMatchObject({ thread: [], busy: false, banner: null });
      expect(api.sendMessage).not.toHaveBeenCalled();
      __resetSessionForTests();
      sessionStorage.clear();
    });
  });
});
