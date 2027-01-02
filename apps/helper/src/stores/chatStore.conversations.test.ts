import { beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * An answer belongs to its conversation: the assistant stays busy until the
 * server says the answer is done (or the connection is gone), parts for a
 * conversation that is not on screen are kept for it, and nothing the person
 * typed is lost when a question does not go through.
 */

vi.mock('../lib/helperFetch', () => ({
  helperRequest: vi.fn(),
  getTauriInvoke: vi.fn(async () => null),
  requireDevBearerToken: vi.fn(() => 'dev-token'),
}));

import { sendProposal } from '../assistant/proposalActions';
import { getTauriInvoke, helperRequest } from '../lib/helperFetch';
import { summary } from '../requests/testFixtures';
import { useCapabilitiesStore } from '../shell/capabilitiesStore';
import { APPROVAL_SILENCE_MS, CREATE_TIMEOUT_MS, STREAM_SILENCE_MS, useChatStore } from './chatStore';
import { useWorkspaceStore } from './workspaceStore';

const request = vi.mocked(helperRequest);
const fetchMock = vi.fn();
const store = () => useChatStore.getState();
const texts = () => store().messages.map((m) => m.content);
const ok = (body: unknown) => ({ ok: true, status: 200, body: JSON.stringify(body) });
const NO_ANSWER = 'The Breeze server did not answer. It is not known whether the request arrived.';
const row = (role: string, content: string, id = content) => ({ id, role, content, toolName: null, createdAt: '2026-07-19T00:00:00Z' });
const OFFLINE = 'Cannot connect to the Breeze server. Check your network connection.';

/** One open answer: push events, then end or break the connection. */
function openStream() {
  const queue: Array<{ done: boolean; value?: Uint8Array } | Error> = [];
  let wake: (() => void) | null = null;
  const push = (item: (typeof queue)[number]) => {
    queue.push(item);
    wake?.();
  };
  const reader = {
    read: async () => {
      while (queue.length === 0) await new Promise<void>((r) => (wake = r));
      const next = queue.shift()!;
      if (next instanceof Error) throw next;
      return next;
    },
    cancel: vi.fn(async () => {}),
  };
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  return {
    reader,
    response: { ok: true, status: 200, headers: { forEach: () => {} }, body: { getReader: () => reader } },
    send: async (...events: unknown[]) => {
      push({ done: false, value: new TextEncoder().encode(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')) });
      await flush();
    },
    end: async () => {
      push({ done: true });
      await flush();
    },
    drop: async () => {
      push(new Error('reset'));
      await flush();
    },
  };
}
const refused = (status: number, body: unknown) => ({
  ok: false,
  status,
  headers: { forEach: () => {} },
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

const START = { type: 'message_start', messageId: 'a1' };
const delta = (text: string) => ({ type: 'content_delta', delta: text });
const TOOL = { type: 'tool_use_start', toolUseId: 't1', toolName: 'get_device_details', input: {} };
const PROPOSAL = {
  type: 'request_proposal',
  proposalId: '11111111-1111-4111-8111-111111111111',
  subject: 'Printer offline',
  summary: 'The printer does not answer.',
  wantsPerson: false,
};

beforeEach(async () => {
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.mocked(getTauriInvoke).mockResolvedValue(null);
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  request.mockResolvedValue(ok([]));
  await store().clearMessages();
  request.mockClear();
  useWorkspaceStore.setState({ available: false });
  useCapabilitiesStore.setState({ server: null });
  useChatStore.setState({
    agentConfig: { api_url: 'https://api.example.com', agent_id: 'agent-1' },
    connectionState: 'connected',
    sessionId: 's1',
    username: null,
    principalStatus: 'not_supported',
    principalBlocked: false,
    pendingRetry: null,
    assistantOff: false,
    sessions: [],
    sessionsFailed: false,
    parked: {},
    flagged: {},
    returnedText: null,
  });
});

describe('busy until the answer is done', () => {
  it('stays busy through steps and text, until the done event', async () => {
    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    await store().sendMessage('why is it slow?');
    expect(store().isStreaming).toBe(true);
    await a.send(TOOL, START, delta('Checking'), { type: 'message_end' });
    expect(store().isStreaming).toBe(true);
    await a.send({ type: 'done' });
    expect(store().isStreaming).toBe(false);
    expect(store().error).toBeNull();
    await a.end();
    expect(store().error).toBeNull();
  });

  it.each(['drop', 'end'] as const)('a connection that is gone (%s) ends the answer and says so', async (how) => {
    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    await store().sendMessage('q');
    await a.send(START, delta('Half'));
    await a[how]();
    expect(store().isStreaming).toBe(false);
    expect(store().error).toBe('interrupted');
    expect(store().messages.every((m) => !m.isStreaming)).toBe(true);
    expect(texts()).toEqual(['q', 'Half']);
  });

  it('an error the server sent is kept when the connection then ends', async () => {
    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    await store().sendMessage('q');
    await a.send({ type: 'error', message: 'The model is overloaded.' });
    await a.end();
    expect(store().error).toBe('The model is overloaded.');
    expect(store().isStreaming).toBe(false);
  });

  it('a connection silent for longer than any turn can last is given up', async () => {
    vi.useFakeTimers();
    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    await store().sendMessage('q');
    await vi.advanceTimersByTimeAsync(STREAM_SILENCE_MS - 1000);
    await a.send(START);
    await vi.advanceTimersByTimeAsync(STREAM_SILENCE_MS - 1000);
    expect(store().isStreaming).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(store().isStreaming).toBe(false);
    expect(store().error).toBe('interrupted');
    expect(a.reader.cancel).toHaveBeenCalled();
  });

  it('a step that waits for approval may stay silent for the longest approval wait', async () => {
    vi.useFakeTimers();
    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    await store().sendMessage('q');
    await a.send({ type: 'approval_required' });
    await vi.advanceTimersByTimeAsync(APPROVAL_SILENCE_MS - 1000);
    expect(store().isStreaming).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(store().error).toBe('interrupted');
  });

  it('a second press while busy sends nothing', async () => {
    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    void store().sendMessage('q');
    await store().sendMessage('q');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(texts()).toEqual(['q']);
  });

  it('the end of an earlier connection does not end the next answer', async () => {
    const a = openStream();
    const b = openStream();
    fetchMock.mockResolvedValueOnce(a.response).mockResolvedValueOnce(b.response);
    await store().sendMessage('one');
    await a.send({ type: 'done' });
    await store().sendMessage('two');
    await a.end();
    expect(store().isStreaming).toBe(true);
    expect(store().error).toBeNull();
  });

  it('tells the agent the chat is active until the last answer is done', async () => {
    const invoke = vi.fn(async () => null);
    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    // The stand-in invoke must not take the Tauri stream path: no __TAURI_INTERNALS__ here, so `listen` is null.
    vi.mocked(getTauriInvoke).mockResolvedValue(invoke as never);
    vi.stubGlobal('window', {});
    try {
      await store().sendMessage('q');
      await a.send(START);
      expect(invoke).toHaveBeenLastCalledWith('update_chat_active', { active: true });
      await store().loadSession('s2');
      await a.send(delta('x'));
      expect(invoke).toHaveBeenLastCalledWith('update_chat_active', { active: true });
      await a.send({ type: 'done' });
      expect(invoke).toHaveBeenLastCalledWith('update_chat_active', { active: false });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('a question that did not go through', () => {
  it('a 409 gives the text back and says the assistant is busy', async () => {
    fetchMock.mockResolvedValue(refused(409, { error: 'A message is already being processed for this session' }));
    await store().sendMessage('a long question');
    expect(store().returnedText).toBe('a long question');
    expect(texts()).toEqual([]);
    expect(store().error).toBe('busy');
    expect(store().isStreaming).toBe(false);
  });

  it('any other refusal gives the text back with the server sentence', async () => {
    fetchMock.mockResolvedValue(refused(429, { error: 'Rate limit exceeded. Please wait.' }));
    await store().sendMessage('a long question');
    expect(store().returnedText).toBe('a long question');
    expect(texts()).toEqual([]);
    expect(store().error).toBe('Rate limit exceeded. Please wait.');
  });

  it.each([
    ['<html>502</html>', 'failed'],
    [{ error: 'AI_BUDGET_LOCK_TIMEOUT' }, 'failed'],
    [{ error: { issues: [] } }, 'failed'],
    [{ error: 'ai_unavailable' }, 'ai_unavailable'],
  ])('an answer with no sentence in it is a kind, not its raw text: %j', async (body, kind) => {
    fetchMock.mockResolvedValue(refused(503, body));
    await store().sendMessage('q');
    expect(store().error).toBe(kind);
    expect(store().returnedText).toBe('q');
  });

  it('a refused first question gives the text back too', async () => {
    useChatStore.setState({ sessionId: null });
    request.mockResolvedValue({ ok: false, status: 500, body: '' });
    await store().sendMessage('q');
    expect(store().returnedText).toBe('q');
    expect(store().error).toBe('failed');
  });

  it('with no connection the question stays, marked not sent, and Try again sends it once', async () => {
    fetchMock.mockRejectedValueOnce(OFFLINE);
    await store().sendMessage('q');
    expect(store().error).toBe('network');
    expect(store().messages).toMatchObject([{ content: 'q', unsent: true }]);
    expect(store().returnedText).toBeNull();

    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    const id = store().messages[0]!.id;
    store().retryMessage(id);
    store().retryMessage(id);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(store().messages).toHaveLength(1);
    expect(store().messages[0]!.unsent).toBeFalsy();
    expect(store().error).toBeNull();
    expect(store().isStreaming).toBe(true);
  });

  it.each([
    ["Cannot connect to the Breeze server: its TLS certificate is not trusted on this computer. If…", 'secure'],
    ["Cannot connect to the Breeze server: the server rejected this computer's TLS client certificate. The Breeze agent may need to be re-enrolled.", 'secure'],
    ['Breeze Assist has not received its credentials from the Breeze agent. Check that the Breeze agent is running, then retry. If this keeps happening, contact your administrator.', 'agent'],
  ])('%s is the kind %s', async (thrown, kind) => {
    fetchMock.mockRejectedValue(thrown);
    await store().sendMessage('q');
    expect(store().error).toBe(kind);
  });

  it('a question typed before there is a connection is given back', async () => {
    useChatStore.setState({ connectionState: 'error' });
    await store().sendMessage('q');
    expect(store().returnedText).toBe('q');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('each part belongs to its conversation', () => {
  const history = (id: string) => [{ id: `${id}-u`, role: 'user', content: `old ${id}`, toolName: null, createdAt: '2026-07-19T00:00:00Z' }];
  const serveHistory = () =>
    request.mockImplementation(async (_c, url) => ok(history(/sessions\/([^/]+)\/messages/.exec(url)?.[1] ?? '')));

  it('parts are not drawn in another conversation, and are there on return', async () => {
    serveHistory();
    useCapabilitiesStore.setState({ server: { assistant: 'on', requests: 'on', firstTab: 'home' } });
    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    await store().sendMessage('mine');
    await a.send(START, delta('first '));
    await store().loadSession('s2');
    await a.send(delta('half'), TOOL, { type: 'approval_required' }, { ...START, messageId: 'a2' }, delta('second'), PROPOSAL);
    expect(texts()).toEqual(['old s2']);
    expect(store()).toMatchObject({ sessionId: 's2', isStreaming: false, approvalNeeded: false, proposals: {} });

    await store().loadSession('s1');
    expect(texts()).toEqual(['mine', 'first half', '', 'second', '']);
    expect(store()).toMatchObject({ sessionId: 's1', isStreaming: true, approvalNeeded: true });
    expect(Object.keys(store().proposals)).toEqual([PROPOSAL.proposalId]);
    await a.send(delta(' part'), { type: 'done' });
    expect(texts()[3]).toBe('second part');
    expect(store().isStreaming).toBe(false);
  });

  it('an answer that finished meanwhile is complete on return, without asking the server', async () => {
    serveHistory();
    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    await store().sendMessage('mine');
    await store().loadSession('s2');
    await a.send(START, delta('all'), { type: 'message_end' }, { type: 'done' });
    request.mockClear();
    await store().loadSession('s1');
    expect(texts()).toEqual(['mine', 'all']);
    expect(store().isStreaming).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it('one whose connection was lost meanwhile is read from the server again, and the error stays out of the other', async () => {
    serveHistory();
    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    await store().sendMessage('mine');
    await store().loadSession('s2');
    await a.drop();
    expect(store().error).toBeNull();
    await store().loadSession('s1');
    expect(texts()).toEqual(['old s1']);
  });

  it('two conversations can each have an answer running', async () => {
    serveHistory();
    const a = openStream();
    const b = openStream();
    fetchMock.mockResolvedValueOnce(a.response).mockResolvedValueOnce(b.response);
    await store().sendMessage('one');
    await store().loadSession('s2');
    await store().sendMessage('two');
    await a.send(START, delta('for one'), { type: 'done' });
    expect(store().isStreaming).toBe(true);
    await b.send({ ...START, messageId: 'b1' }, delta('for two'), { type: 'done' });
    expect(texts()).toEqual(['old s2', 'two', 'for two']);
  });

  it('New leaves a clean conversation at once; late parts go nowhere', async () => {
    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    await store().sendMessage('mine');
    request.mockReturnValue(new Promise(() => {}));
    void store().clearMessages();
    expect(store()).toMatchObject({ sessionId: null, messages: [], isStreaming: false });
    expect(request.mock.calls[request.mock.calls.length - 1]![2]).toEqual({ method: 'DELETE' });
    await a.send(START, delta('late'), { type: 'error', message: 'x' });
    await a.end();
    expect(store()).toMatchObject({ messages: [], error: null });
  });

  it('New while the first question is still opening its conversation sends nothing', async () => {
    useChatStore.setState({ sessionId: null });
    let created!: (v: unknown) => void;
    request.mockReturnValueOnce(new Promise((r) => (created = r)) as never);
    const sending = store().sendMessage('q');
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await store().clearMessages();
    created(ok({ id: 's9' }));
    await sending;
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store()).toMatchObject({ sessionId: null, messages: [] });
    expect(request).toHaveBeenLastCalledWith(expect.anything(), 'https://api.example.com/api/v1/helper/chat/sessions/s9', { method: 'DELETE' });
  });

  it('a first question that fails after the person moved on comes back into the box', async () => {
    serveHistory();
    useChatStore.setState({ sessionId: null });
    let fail!: (e: unknown) => void;
    request.mockReturnValueOnce(new Promise((_, r) => (fail = r)) as never);
    const sending = store().sendMessage('lost?');
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await store().loadSession('s2');
    fail(OFFLINE);
    await sending;
    expect(store()).toMatchObject({ sessionId: 's2', returnedText: 'lost?', error: 'network' });
    expect(texts()).toEqual(['old s2']);
    expect(store().parked).toEqual({});
  });

  it('a question not sent in a conversation that never opened comes along into the box', async () => {
    serveHistory();
    useChatStore.setState({ sessionId: null });
    request.mockRejectedValueOnce(OFFLINE);
    await store().sendMessage('q');
    await store().loadSession('s2');
    expect(store()).toMatchObject({ returnedText: 'q', error: null, parked: {} });
  });

  it('a question not sent in an opened conversation is still there on return', async () => {
    serveHistory();
    fetchMock.mockRejectedValueOnce(OFFLINE);
    await store().sendMessage('q');
    await store().loadSession('s2');
    expect(store()).toMatchObject({ error: null, returnedText: null });
    await store().loadSession('s1');
    expect(store().messages).toMatchObject([{ content: 'q', unsent: true }]);
    await store().loadSession('s1');
    expect(store().messages).toMatchObject([{ content: 'q', unsent: true }]);
  });

  it('only the conversation opened last is shown, whichever answers last', async () => {
    const answers: Record<string, (v: unknown) => void> = {};
    request.mockImplementation((_c, url) => new Promise((r) => (answers[/sessions\/([^/]+)/.exec(url)![1]!] = r as never)));
    const first = store().loadSession('s2');
    const second = store().loadSession('s3');
    answers.s3!(ok(history('s3')));
    await second;
    answers.s2!(ok(history('s2')));
    await first;
    expect(store().sessionId).toBe('s3');
  });

  it('a conversation that arrives after the person asked something does not replace it', async () => {
    let answer!: (v: unknown) => void;
    request.mockReturnValueOnce(new Promise((r) => (answer = r)) as never);
    const loading = store().loadSession('s2');
    fetchMock.mockResolvedValue(openStream().response);
    await store().sendMessage('q');
    answer(ok(history('s2')));
    await loading;
    expect(store().sessionId).toBe('s1');
    expect(texts()).toEqual(['q']);
  });

  it('a workspace step of another conversation posts and records there', async () => {
    request.mockImplementation(async (_c, url) =>
      url.includes('/workspace/helper/search') ? ok({ results: [{ id: 'f1', relPath: 'a.pdf', openPath: null }] }) : ok([]),
    );
    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    await store().sendMessage('mine');
    await store().loadSession('s2');
    await a.send({ type: 'client_tool_request', toolUseId: 't1', toolName: 'search_workspace_files', input: { q: 'x' } });
    await vi.waitFor(() => expect(request.mock.calls.some(([, u]) => u.endsWith('/s1/tool-results'))).toBe(true));
    expect(store().messages).toEqual([]);
    await store().loadSession('s1');
    expect(store().messages.map((m) => m.role)).toEqual(['user', 'tool_result']);
  });
});

const WAIT = { type: 'approval_required', executionId: 'e1' };
const resolved = (executionId: string, outcome = 'approved') => ({ type: 'approval_resolved', executionId, outcome });

describe('a step that waits for approval', () => {
  it.each(['approved', 'not_approved', 'expired', 'ended'])('the line goes when the wait ended: %s', async (outcome) => {
    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    await store().sendMessage('q');
    await a.send(WAIT);
    expect(store().approvalNeeded).toBe(true);
    await a.send(resolved('e1', outcome));
    expect(store()).toMatchObject({ approvalNeeded: false, isStreaming: true });
  });

  it('a step approved by itself leaves no line', async () => {
    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    await store().sendMessage('q');
    await a.send(WAIT, resolved('e1'), { type: 'done' });
    expect(store().approvalNeeded).toBe(false);
  });

  it('two steps: the line stays until the last one is decided', async () => {
    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    await store().sendMessage('q');
    await a.send(WAIT, { ...WAIT, executionId: 'e2' }, resolved('e1'));
    expect(store().approvalNeeded).toBe(true);
    await a.send(resolved('e2'));
    expect(store().approvalNeeded).toBe(false);
  });

  it.each([
    ['the answer is done', (a: ReturnType<typeof openStream>) => a.send({ type: 'done' })],
    ['the connection is gone', (a: ReturnType<typeof openStream>) => a.drop()],
  ])('the line goes when %s', async (_name, end) => {
    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    await store().sendMessage('q');
    await a.send(WAIT);
    await end(a);
    expect(store()).toMatchObject({ approvalNeeded: false, isStreaming: false });
  });

  it('a new question may be sent meanwhile: the old answer ends above it, and the new one stays busy', async () => {
    const a = openStream();
    const b = openStream();
    fetchMock.mockResolvedValueOnce(a.response).mockResolvedValueOnce(b.response);
    await store().sendMessage('one');
    await a.send(WAIT);
    await store().sendMessage('two');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await a.send(resolved('e1', 'ended'), START, delta('That step was not done.'), { type: 'message_end' }, { type: 'done' });
    expect(texts()).toEqual(['one', 'That step was not done.', 'two']);
    expect(store()).toMatchObject({ isStreaming: true, approvalNeeded: false, error: null });
    await b.send({ ...START, messageId: 'b1' }, delta('Second'), { type: 'done' });
    expect(texts()).toEqual(['one', 'That step was not done.', 'two', 'Second']);
    expect(store().isStreaming).toBe(false);
  });

  it('only one question goes along: a third is not sent', async () => {
    fetchMock.mockResolvedValueOnce(openStream().response);
    await store().sendMessage('one');
    useChatStore.setState({ approvalNeeded: true });
    fetchMock.mockReturnValueOnce(new Promise(() => {}));
    void store().sendMessage('two');
    await store().sendMessage('three');
    expect(texts()).toEqual(['one', 'two']);
  });

  it('a refused new question comes back, and the step still waits', async () => {
    const a = openStream();
    fetchMock.mockResolvedValueOnce(a.response).mockResolvedValueOnce(refused(409, { error: 'The assistant is wrapping up' }));
    await store().sendMessage('one');
    await a.send(WAIT);
    await store().sendMessage('two');
    expect(store()).toMatchObject({ returnedText: 'two', error: 'busy', isStreaming: true, approvalNeeded: true });
    await a.send(resolved('e1'), { type: 'done' });
    expect(store()).toMatchObject({ isStreaming: false, approvalNeeded: false });
  });

  it('the old connection may simply end once a new question was sent', async () => {
    const a = openStream();
    fetchMock.mockResolvedValueOnce(a.response).mockResolvedValueOnce(openStream().response);
    await store().sendMessage('one');
    await a.send(WAIT);
    await store().sendMessage('two');
    await a.end();
    expect(store()).toMatchObject({ isStreaming: true, error: null, approvalNeeded: false });
  });
});

describe('a lost connection: the conversation can be read again', () => {
  const lose = async () => {
    const a = openStream();
    fetchMock.mockResolvedValueOnce(a.response);
    await store().sendMessage('q');
    await a.send(START, delta('Half'));
    await a.drop();
    expect(store()).toMatchObject({ error: 'interrupted', unread: true });
  };

  it('reads the finished answer, once for two presses, and the error goes', async () => {
    await lose();
    request.mockResolvedValueOnce(ok([row('user', 'q'), row('assistant', 'The whole answer')]));
    await Promise.all([store().readAgain(), store().readAgain()]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(texts()).toEqual(['q', 'The whole answer']);
    expect(store()).toMatchObject({ error: null, unread: false, reading: false, sessionId: 's1' });
  });

  it('an answer still being written says so, and can be read again', async () => {
    await lose();
    request.mockResolvedValueOnce(ok([row('user', 'q')]));
    await store().readAgain();
    expect(store()).toMatchObject({ error: 'unfinished', unread: true, reading: false });
    // The server has no part of the answer yet: what was already shown stays.
    expect(texts()).toEqual(['q', 'Half']);
  });

  it('with no connection the parts stay, and it can be tried again', async () => {
    await lose();
    request.mockRejectedValueOnce(OFFLINE);
    await store().readAgain();
    expect(texts()).toEqual(['q', 'Half']);
    expect(store()).toMatchObject({ error: 'network', unread: true, reading: false });
  });

  it('a read that never comes back is given up', async () => {
    await lose();
    vi.useFakeTimers();
    request.mockReturnValueOnce(new Promise(() => {}));
    const reading = store().readAgain();
    await vi.advanceTimersByTimeAsync(CREATE_TIMEOUT_MS);
    await reading;
    expect(store()).toMatchObject({ error: 'network', unread: true, reading: false });
  });

  it('a late copy does not replace a question asked meanwhile', async () => {
    await lose();
    let answer!: (v: unknown) => void;
    request.mockReturnValueOnce(new Promise((r) => (answer = r)) as never);
    const reading = store().readAgain();
    fetchMock.mockResolvedValueOnce(openStream().response);
    await store().sendMessage('next');
    answer(ok([row('user', 'q')]));
    await reading;
    expect(texts()).toEqual(['q', 'Half', 'next']);
    expect(store()).toMatchObject({ isStreaming: true, error: null, reading: false });
  });

  it('a missing credential is waited for, then it is read', async () => {
    await lose();
    request.mockRejectedValueOnce('principal_unavailable');
    await store().readAgain();
    expect(store().principalBlocked).toBe(true);
    request.mockResolvedValueOnce(ok([row('user', 'q'), row('assistant', 'A')]));
    store().retryPersonal();
    await vi.waitFor(() => expect(texts()).toEqual(['q', 'A']));
  });

  it('a request card of the conversation stays', async () => {
    useCapabilitiesStore.setState({ server: { assistant: 'on', requests: 'on', firstTab: 'home' } });
    const a = openStream();
    fetchMock.mockResolvedValueOnce(a.response);
    await store().sendMessage('q');
    await a.send(PROPOSAL);
    await a.drop();
    request.mockResolvedValueOnce(ok([row('user', 'q'), row('assistant', 'A')]));
    await store().readAgain();
    expect(store().messages.map((m) => m.role)).toEqual(['user', 'assistant', 'request_proposal']);
  });
});

describe('a question of which nobody knows whether it was sent', () => {
  const unknown = async (thrown: unknown = NO_ANSWER) => {
    fetchMock.mockRejectedValueOnce(thrown);
    await store().sendMessage('q');
  };

  it.each([NO_ANSWER, 'Failed to read response body: reset', 'something nobody expected', new TypeError('fetch failed')])(
    'no answer and not known to be unreached (%s)',
    async (thrown) => {
      await unknown(thrown);
      expect(store().messages).toMatchObject([{ content: 'q', unsent: true, uncertain: true }]);
      expect(store()).toMatchObject({ error: 'unknown', isStreaming: false });
    },
  );

  it('a server that was never reached is plainly "not sent"', async () => {
    await unknown(OFFLINE);
    expect(store().messages[0]!.uncertain).toBeFalsy();
    expect(store().error).toBe('network');
  });

  it('a first question whose conversation never opened was not sent, whatever the reason', async () => {
    useChatStore.setState({ sessionId: null });
    request.mockRejectedValueOnce(NO_ANSWER);
    await store().sendMessage('q');
    expect(store().messages[0]).toMatchObject({ unsent: true });
    expect(store().messages[0]!.uncertain).toBeFalsy();
  });

  it('silence before the server took it counts as unknown too, and its late answer is let go', async () => {
    vi.useFakeTimers();
    const a = openStream();
    let respond!: (v: unknown) => void;
    fetchMock.mockReturnValueOnce(new Promise((r) => (respond = r)));
    const sending = store().sendMessage('q');
    await vi.advanceTimersByTimeAsync(STREAM_SILENCE_MS);
    expect(store().messages).toMatchObject([{ content: 'q', uncertain: true }]);
    respond(a.response);
    await sending;
    expect(a.reader.cancel).toHaveBeenCalled();
  });

  it('reading again finds it: the server copy replaces it, not a second one', async () => {
    await unknown();
    request.mockResolvedValueOnce(ok([row('user', 'q'), row('assistant', 'A')]));
    await store().readAgain();
    expect(texts()).toEqual(['q', 'A']);
    expect(store().messages.some((m) => m.unsent)).toBe(false);
  });

  it('reading again does not find it: it was not sent, and can be tried again', async () => {
    useChatStore.setState({ messages: [{ id: 'older', role: 'user', content: 'older', createdAt: new Date() }] });
    await unknown();
    request.mockResolvedValueOnce(ok([row('user', 'older'), row('assistant', 'B')]));
    await store().readAgain();
    expect(texts()).toEqual(['older', 'B', 'q']);
    expect(store().messages[2]).toMatchObject({ unsent: true, uncertain: false });
    expect(store().error).toBeNull();
  });

  it('the same words asked earlier do not count as this question', async () => {
    useChatStore.setState({ messages: [{ id: 'x', role: 'user', content: 'q', createdAt: new Date() }] });
    await unknown();
    request.mockResolvedValueOnce(ok([row('user', 'q', 'x'), row('assistant', 'A')]));
    await store().readAgain();
    expect(store().messages[2]).toMatchObject({ content: 'q', unsent: true, uncertain: false });
  });

  it('a question on the server that matches nothing keeps it unknown', async () => {
    await unknown();
    request.mockResolvedValueOnce(ok([row('user', 'q with something taken out'), row('assistant', 'A')]));
    await store().readAgain();
    expect(store().messages[2]).toMatchObject({ content: 'q', uncertain: true });
  });

  it('left and opened again, it is read by itself', async () => {
    await unknown();
    await store().loadSession('s2');
    request.mockResolvedValueOnce(ok([row('user', 'q'), row('assistant', 'A')]));
    await store().loadSession('s1');
    await vi.waitFor(() => expect(texts()).toEqual(['q', 'A']));
  });

  it('Send again sends it', async () => {
    await unknown();
    fetchMock.mockResolvedValueOnce(openStream().response);
    store().retryMessage(store().messages[0]!.id);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(store().messages).toHaveLength(1);
    expect(store().messages[0]!.uncertain).toBeFalsy();
  });
});

describe('New does not throw a question away', () => {
  it.each([null, 's1'])('a question that was not sent comes back into the box (conversation: %s)', async (sessionId) => {
    useChatStore.setState({ sessionId });
    (sessionId ? fetchMock : request).mockRejectedValueOnce(OFFLINE);
    await store().sendMessage('q');
    await store().clearMessages();
    expect(store()).toMatchObject({ messages: [], returnedText: 'q', error: null });
    useChatStore.setState({ returnedText: null });
    await store().clearMessages();
    expect(store().returnedText).toBeNull();
  });

  it('one that may have been sent does not', async () => {
    fetchMock.mockRejectedValueOnce(NO_ANSWER);
    await store().sendMessage('q');
    await store().clearMessages();
    expect(store().returnedText).toBeNull();
  });
});

describe('left while something was on its way', () => {
  /** The card of s1, sent and still without an answer. `done`: the assistant's own answer had ended before. */
  async function sendCard(done: boolean) {
    useCapabilitiesStore.setState({ server: { assistant: 'on', requests: 'on', firstTab: 'home' } });
    const a = openStream();
    fetchMock.mockResolvedValue(a.response);
    await store().sendMessage('mine');
    await a.send(PROPOSAL, ...(done ? [{ type: 'done' }] : []));
    let answer!: (r: unknown) => void;
    request.mockImplementation((async (_c: unknown, url: string, o: { method: string }) =>
      o.method === 'POST' && url.endsWith('/requests') ? new Promise((r) => (answer = r)) : ok([])) as never);
    const onSent = vi.fn();
    const sent = sendProposal(PROPOSAL.proposalId, onSent);
    return {
      stream: a,
      onSent,
      answer: async (r: unknown) => {
        answer(r);
        await sent;
      },
      posts: () => request.mock.calls.filter(([, url, o]) => o.method === 'POST' && url.endsWith('/requests')),
    };
  }
  const shownCard = () => store().proposals[PROPOSAL.proposalId];

  it.each([true, false])('the answer of a request card reaches it while another conversation is on screen (answer done: %s)', async (done) => {
    const c = await sendCard(done);
    await store().loadSession('s2');
    expect(store().proposals).toEqual({});
    await c.answer({ ...ok(summary()), status: 201 });
    expect(c.onSent).not.toHaveBeenCalled();
    expect(store()).toMatchObject({ sessionId: 's2', proposals: {} });
    await store().loadSession('s1');
    expect(shownCard()).toMatchObject({ status: 'sent', sending: false, requestId: summary().id });
    expect(c.posts()).toHaveLength(1);
  });

  it('a refusal reaches it there too', async () => {
    const c = await sendCard(true);
    await store().loadSession('s2');
    await c.answer({ ok: false, status: 404, body: '{}' });
    await store().loadSession('s1');
    expect(shownCard()).toMatchObject({ status: 'shown', sending: false, error: 'gone', detached: true });
  });

  it('is still sending on return, and a second press sends nothing', async () => {
    const c = await sendCard(true);
    await store().loadSession('s2');
    await store().loadSession('s1');
    expect(shownCard()).toMatchObject({ sending: true, error: null });
    await sendProposal(PROPOSAL.proposalId, vi.fn());
    expect(c.posts()).toHaveLength(1);
    await c.answer({ ...ok(summary()), status: 201 });
    expect(shownCard()).toMatchObject({ status: 'sent', sending: false });
  });

  it('a sent card is kept when the connection of the conversation left behind is gone', async () => {
    const c = await sendCard(false);
    await store().loadSession('s2');
    await c.answer({ ...ok(summary()), status: 201 });
    await c.stream.drop();
    await store().loadSession('s1');
    expect(shownCard()).toMatchObject({ status: 'sent' });
  });

  it('every question of a conversation that never opened comes back, not only the last', async () => {
    useChatStore.setState({ sessionId: null });
    request.mockRejectedValueOnce(OFFLINE);
    await store().sendMessage('one');
    let fail!: (e: unknown) => void;
    request.mockReturnValueOnce(new Promise((_, r) => (fail = r)) as never);
    const sending = store().sendMessage('two');
    await store().loadSession('s2');
    fail(OFFLINE);
    await sending;
    expect(store().returnedText).toBe('one\n\ntwo');
  });

  it('a conversation that cannot be opened for a minute is given up, and closed if it opens late', async () => {
    vi.useFakeTimers();
    useChatStore.setState({ sessionId: null });
    let created!: (v: unknown) => void;
    request.mockReturnValueOnce(new Promise((r) => (created = r)) as never);
    const sending = store().sendMessage('q');
    await vi.advanceTimersByTimeAsync(CREATE_TIMEOUT_MS);
    await sending;
    expect(store()).toMatchObject({ isStreaming: false, error: 'network', messages: [{ content: 'q', unsent: true }] });
    created(ok({ id: 's9' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenLastCalledWith(expect.anything(), 'https://api.example.com/api/v1/helper/chat/sessions/s9', { method: 'DELETE' });
  });
});

describe('the flag belongs to its conversation', () => {
  it('opening another conversation clears it, and going back shows it', async () => {
    await store().flagSession();
    expect(store().isFlagged).toBe(true);
    await store().loadSession('s2');
    expect(store().isFlagged).toBe(false);
    await store().loadSession('s1');
    expect(store().isFlagged).toBe(true);
  });

  it('a flag answered after the person moved on does not mark the other one', async () => {
    let answer!: (v: unknown) => void;
    request.mockReturnValueOnce(new Promise((r) => (answer = r)) as never);
    const flagging = store().flagSession();
    await store().loadSession('s2');
    answer(ok({ success: true }));
    await flagging;
    expect(store().isFlagged).toBe(false);
    await store().loadSession('s1');
    expect(store().isFlagged).toBe(true);
  });

  it('a flag that waited for the credential marks the conversation it was pressed in', async () => {
    request.mockRejectedValueOnce('principal_unavailable');
    await store().flagSession();
    await store().loadSession('s2');
    store().retryPersonal();
    await vi.waitFor(() => expect(request.mock.calls.some(([, u]) => u.endsWith('/flag'))).toBe(true));
    const flags = () => request.mock.calls.filter(([, u]) => u.endsWith('/flag')).map(([, u]) => u);
    await vi.waitFor(() => expect(flags()).toHaveLength(2));
    expect(flags().every((u) => u.endsWith('/s1/flag'))).toBe(true);
  });
});

describe('past conversations that could not be loaded', () => {
  const row = { id: 's1', title: 'T', turnCount: 1 };
  it.each([
    ['no connection', () => request.mockRejectedValueOnce(OFFLINE)],
    ['a refusal', () => request.mockResolvedValueOnce({ ok: false, status: 500, body: '' })],
    ['a body that is no list', () => request.mockResolvedValueOnce(ok({ error: 'x' }))],
  ])('%s: says so, keeps the last list, and a good answer clears it', async (_name, fail) => {
    request.mockResolvedValueOnce(ok([row]));
    await store().loadSessions();
    fail();
    await store().loadSessions();
    expect(store()).toMatchObject({ sessionsFailed: true, sessions: [row], sessionsLoading: false });
    request.mockResolvedValueOnce(ok([]));
    await store().loadSessions();
    expect(store()).toMatchObject({ sessionsFailed: false, sessions: [] });
  });
});
