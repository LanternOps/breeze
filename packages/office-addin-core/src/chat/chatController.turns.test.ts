import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import type { SendMessageAccepted, SessionCreated } from '../api/types';
import { deferred, historyOf, historyRow, setup, texts, userTexts, write } from './chatTestStubs';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const flush = () => vi.advanceTimersByTimeAsync(0);
const question = (content = 'q1') => historyRow('user', { content });
const answer = (content = 'a1') => historyRow('assistant', { content, contentBlocks: [{ type: 'text', text: content }] });

describe('after a lost connection (Send must not stay off)', () => {
  it('a finished answer in the history ends the turn, and the next question is sent', async () => {
    const { controller, streams, api } = setup({
      api: { getSession: vi.fn(async () => historyOf([question(), answer('The whole answer')])) },
    });
    await controller.send('q1');
    controller.handleEvent({ type: 'message_delta', text: 'The wh' });
    await streams[0]!.onReconnect?.();
    expect(controller.getState()).toMatchObject({ busy: false, waiting: null, streamingText: '' });
    expect(texts(controller.getState().thread)).toEqual(['q1', 'The whole answer']);
    await controller.send('q2');
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the question alone', [question()]],
    ['a tool call without a result', [question(), historyRow('assistant', { content: 'Let me look', contentBlocks: [{ type: 'tool_use', id: 't' }] })]],
  ])('%s cannot say: Send waits, and comes back after a limit', async (_name, rows) => {
    const { controller, streams } = setup({ api: { getSession: vi.fn(async () => historyOf(rows)) } });
    await controller.send('q1');
    await streams[0]!.onReconnect?.();
    expect(controller.getState()).toMatchObject({ busy: true, waiting: 'unsure' });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(controller.getState()).toMatchObject({ busy: false, waiting: null });
    expect(controller.getState().thread.find((m) => m.kind === 'user')).toMatchObject({ delivery: 'unanswered' });
  });

  it('also when the history cannot be read', async () => {
    const { controller, streams } = setup({
      api: { getSession: vi.fn(async () => { throw new TypeError('Failed to fetch'); }) },
    });
    await controller.send('q1');
    await streams[0]!.onReconnect?.();
    expect(controller.getState()).toMatchObject({ busy: true, waiting: 'unsure' });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(controller.getState().busy).toBe(false);
  });

  it('a word of the answer shows that it runs: no limit, and the end brings the missed part', async () => {
    let rows = [question()];
    const { controller, streams } = setup({ api: { getSession: vi.fn(async () => historyOf(rows)) } });
    await controller.send('q1');
    controller.handleEvent({ type: 'message_delta', text: 'One ' });
    await streams[0]!.onReconnect?.();
    controller.handleEvent({ type: 'message_delta', text: 'three' });
    expect(controller.getState().waiting).toBeNull();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(controller.getState().busy).toBe(true);
    rows = [question(), answer('One two three')];
    controller.handleEvent({ type: 'turn_complete', usage: null });
    await flush();
    expect(controller.getState().busy).toBe(false);
    expect(texts(controller.getState().thread)).toEqual(['q1', 'One two three']);
  });

  it('the field of a newer Breeze decides, whatever the rows look like', async () => {
    const getSession = vi.fn(async () => historyOf([question()], { running: true }));
    const { controller, streams } = setup({ api: { getSession } });
    await controller.send('q1');
    await streams[0]!.onReconnect?.();
    expect(controller.getState()).toMatchObject({ busy: true, waiting: null });
    getSession.mockResolvedValueOnce(historyOf([question()], { running: false }));
    await streams[0]!.onReconnect?.();
    expect(controller.getState()).toMatchObject({ busy: false, waiting: null });
  });

  it('a waiting card means that Breeze waits for the person, not that something is lost', async () => {
    const { controller, streams } = setup({
      api: { getSession: vi.fn(async () => historyOf([question(), historyRow('tool_use', { toolName: 'write_range', toolUseId: 'tu-1' })])) },
    });
    await controller.send('q1');
    controller.handleEvent(write('tu-1'));
    await flush();
    await streams[0]!.onReconnect?.();
    expect(controller.getState()).toMatchObject({ busy: true, waiting: null });
    expect(controller.approvals.getPending()).toHaveLength(1);
    expect(texts(controller.getState().thread)).toEqual(['q1']);
  });

  it('a reconnect while the first question is still going out keeps the question and the turn', async () => {
    const going = deferred<SendMessageAccepted>();
    const { controller, streams } = setup({ api: { sendMessage: vi.fn(() => going.promise) } });
    const sending = controller.send('q1');
    await flush();
    await streams[0]!.onReconnect?.();
    expect(controller.getState().busy).toBe(true);
    expect(userTexts(controller.getState().thread)).toEqual(['q1']);
    going.resolve({ accepted: true });
    await sending;
    expect(controller.getState().busy).toBe(true);
  });

  it('does not replace a long chat by its oldest rows (the history stops at 500)', async () => {
    const rows = Array.from({ length: 500 }, (_, i) => question(`old ${i}`));
    const { controller, streams } = setup({ api: { getSession: vi.fn(async () => historyOf(rows)) } });
    await controller.send('newest');
    await streams[0]!.onReconnect?.();
    expect(userTexts(controller.getState().thread)).toEqual(['newest']);
  });
});

describe('"Ask again"', () => {
  it('takes the answer when it is there by now, without a second question', async () => {
    const getSession = vi.fn(async () => historyOf([question()]));
    const { controller, streams, api } = setup({ api: { getSession } });
    await controller.send('q1');
    await streams[0]!.onReconnect?.();
    getSession.mockResolvedValue(historyOf([question(), answer()]));
    await controller.askAgain();
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({ busy: false, waiting: null });
    expect(texts(controller.getState().thread)).toEqual(['q1', 'a1']);
  });

  it('sends the question again when there is none; two presses send one', async () => {
    const { controller, streams, api } = setup({ api: { getSession: vi.fn(async () => historyOf([question()])) } });
    await controller.send('q1');
    await streams[0]!.onReconnect?.();
    await Promise.all([controller.askAgain(), controller.askAgain()]);
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
    expect(controller.getState()).toMatchObject({ busy: true, waiting: null });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(controller.getState().busy).toBe(true);
  });

  it('goes on waiting when Breeze still works on the question', async () => {
    const sendMessage = vi.fn(async (): Promise<void> => undefined);
    const { controller, streams } = setup({
      api: { sendMessage, getSession: vi.fn(async () => historyOf([question()])) },
    });
    await controller.send('q1');
    await streams[0]!.onReconnect?.();
    sendMessage.mockRejectedValueOnce(new ApiError(409, 'A message is already being processed for this session'));
    await controller.askAgain();
    expect(controller.getState()).toMatchObject({ busy: true, waiting: 'unsure' });
    expect(userTexts(controller.getState().thread)).toEqual(['q1']);
  });
});

describe('a turn that is over without an answer', () => {
  const longAgo = () => historyRow('user', { content: 'q1', createdAt: new Date(Date.now() - 11 * 60_000).toISOString() });

  it.each([
    ['is old', () => historyOf([longAgo()])],
    ['is over, as Breeze says', () => historyOf([question()], { running: false })],
  ])('the question that %s keeps "Ask again", and one press sends it', async (_name, history) => {
    const { controller, streams, api } = setup({ api: { getSession: vi.fn(async () => history()) } });
    await controller.send('q1');
    await streams[0]!.onReconnect?.();
    expect(controller.getState().busy).toBe(false);
    const asked = controller.getState().thread.at(-1)!;
    expect(asked).toMatchObject({ kind: 'user', delivery: 'unanswered' });
    await controller.retry(asked.id);
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
    expect(controller.getState().busy).toBe(true);
    expect(controller.getState().thread.every((m) => m.kind !== 'user' || !m.delivery)).toBe(true);
  });

  it('"Ask again" above the text field sends it with the same press', async () => {
    let over = false;
    const { controller, streams, api } = setup({
      api: { getSession: vi.fn(async () => historyOf([question()], over ? { running: false } : {})) },
    });
    await controller.send('q1');
    await streams[0]!.onReconnect?.();
    expect(controller.getState().waiting).toBe('unsure');
    over = true;
    await controller.askAgain();
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
    expect(controller.getState()).toMatchObject({ busy: true, waiting: null });
  });

  it('a history that never comes does not hold Send for good', async () => {
    const { controller, streams } = setup({ api: { getSession: vi.fn(() => new Promise<never>(() => {})) } });
    await controller.send('q1');
    void streams[0]!.onReconnect?.();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(controller.getState().waiting).toBe('unsure');
    void controller.askAgain();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(controller.getState().waiting).toBe('unsure');
    await vi.advanceTimersByTimeAsync(80_000);
    expect(controller.getState()).toMatchObject({ busy: false, waiting: null });
  });
});

describe('a connection lost in the middle of an answer', () => {
  it('shows the whole answer once: the half that was heard never enters the thread', async () => {
    let rows = [question()];
    const { controller, streams } = setup({ api: { getSession: vi.fn(async () => historyOf(rows)) } });
    await controller.send('q1');
    controller.handleEvent({ type: 'message_delta', text: 'First half. ' });
    await streams[0]!.onReconnect?.();
    controller.handleEvent({ type: 'message_delta', text: 'Second half.' });
    const seen = new Set<string>();
    controller.subscribe(() => {
      for (const m of controller.getState().thread) if (m.kind === 'assistant') seen.add(`${m.id} ${m.text}`);
    });
    rows = [question(), answer('First half. Second half.')];
    controller.handleEvent({ type: 'turn_complete', usage: null });
    await flush();
    expect([...seen].map((s) => s.replace(/^\d+ /, ''))).toEqual(['First half. Second half.']);
    expect(controller.getState()).toMatchObject({ busy: false, streamingText: '' });
  });

  it('an action in between does not put the half into the thread either', async () => {
    const { controller, streams } = setup({ api: { getSession: vi.fn(async () => historyOf([question()])) } });
    await controller.send('q1');
    await streams[0]!.onReconnect?.();
    controller.handleEvent({ type: 'message_delta', text: 'Second half.' });
    controller.handleEvent({ type: 'tool_completed', toolUseId: 'r', toolName: 'read_range', status: 'success', redactions: [], blockReason: null });
    expect(controller.getState().thread.some((m) => m.kind === 'assistant')).toBe(false);
    expect(controller.getState().streamingText).toContain('Second half.');
  });

  it.each([
    ['cannot be read', async () => { throw new TypeError('Failed to fetch'); }],
    ['does not have the answer', async () => historyOf([question()])],
  ])('keeps the half when the history %s', async (_name, getSession) => {
    const { controller, streams } = setup({ api: { getSession: vi.fn(getSession as never) } });
    await controller.send('q1');
    await streams[0]!.onReconnect?.();
    controller.handleEvent({ type: 'message_delta', text: 'Second half.' });
    controller.handleEvent({ type: 'turn_complete', usage: null });
    await flush();
    expect(texts(controller.getState().thread)).toEqual(['q1', 'Second half.']);
    expect(controller.getState()).toMatchObject({ busy: false, waiting: null, streamingText: '' });
  });

  it.each([
    ['the error first', ['session_error', 'turn_complete']],
    ['the end first', ['turn_complete', 'session_error']],
  ])('error and end of one failed answer after a gap read the history once, and the whole answer stands there: %s', async (_name, order) => {
    const late = deferred<ReturnType<typeof historyOf>>();
    const getSession = vi.fn(async () => historyOf([question()], { running: true }));
    const { controller, streams } = setup({ api: { getSession } });
    await controller.send('q1');
    await streams[0]!.onReconnect?.();
    controller.handleEvent({ type: 'message_delta', text: 'second half' });
    getSession.mockClear();
    getSession.mockImplementation(() => late.promise);
    for (const type of order)
      controller.handleEvent(type === 'session_error' ? { type, message: 'The assistant stopped.' } : { type: 'turn_complete', usage: null });
    expect(controller.getState().busy).toBe(true);
    late.resolve(historyOf([question(), answer('First half, second half')], { running: false }));
    await flush();
    expect(getSession).toHaveBeenCalledTimes(1);
    expect(texts(controller.getState().thread)).toEqual(['q1', 'First half, second half']);
    expect(controller.getState()).toMatchObject({ busy: false, streamingText: '', banner: { kind: 'error', text: 'The assistant stopped.' } });
  });

  it('the sign-in was lost, the same person is back, the answer still runs: its card and Send stay as they are', async () => {
    const getSession = vi.fn(async () => historyOf([question()], { running: true }));
    const { controller, streams, execute } = setup({ api: { getSession } });
    await controller.send('q1');
    controller.handleEvent({ type: 'message_delta', text: 'Half. ' });
    controller.handleEvent(write('w1'));
    await flush();
    await streams[0]!.onReconnect?.();
    expect(controller.getState()).toMatchObject({ busy: true, waiting: null, banner: null });
    expect(controller.approvals.getPending().map((p) => p.toolUseId)).toEqual(['w1']);
    await controller.approvals.apply('w1');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('a pane that is free takes "running" from the history, and its end frees it again', async () => {
    const getSession = vi.fn(async () => historyOf([question()], { running: true }));
    const { controller, streams } = setup({ api: { getSession } });
    await controller.send('q1');
    controller.handleEvent({ type: 'turn_complete', usage: null });
    await streams[0]!.onReconnect?.();
    expect(controller.getState()).toMatchObject({ busy: true, waiting: null });
    getSession.mockResolvedValue(historyOf([question(), answer('All.')], { running: false }));
    controller.handleEvent({ type: 'turn_complete', usage: null });
    await flush();
    expect(controller.getState().busy).toBe(false);
    expect(texts(controller.getState().thread)).toEqual(['q1', 'All.']);
  });

  it('"running" from the history without any sign of life is looked up again, so it cannot last for good', async () => {
    const getSession = vi.fn(async () => historyOf([question()], { running: true }));
    const { controller, streams } = setup({ api: { getSession } });
    await controller.send('q1');
    await streams[0]!.onReconnect?.();
    getSession.mockResolvedValue(historyOf([question(), answer('All.')], { running: false }));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(controller.getState()).toMatchObject({ busy: false, waiting: null });
    expect(texts(controller.getState().thread)).toEqual(['q1', 'All.']);
  });

  it('the rest of an answer that the history has brought already does not appear a second time', async () => {
    const all = [question(), answer('The whole answer')];
    const { controller, streams } = setup({ api: { getSession: vi.fn(async () => historyOf(all, { running: false })) } });
    await controller.send('q1');
    controller.handleEvent({ type: 'message_delta', text: 'The ' });
    await streams[0]!.onReconnect?.();
    expect(controller.getState().busy).toBe(false);
    // This waited in the new stream while the history was read.
    controller.handleEvent({ type: 'message_delta', text: 'answer' });
    controller.handleEvent({ type: 'turn_complete', usage: null });
    await flush();
    expect(controller.getState()).toMatchObject({ busy: false, waiting: null, streamingText: '' });
    expect(texts(controller.getState().thread)).toEqual(['q1', 'The whole answer']);
  });

  it('nor when the history cannot be read that second time; a rest that is new stays', async () => {
    const all = [question(), answer('The whole answer')];
    const getSession = vi.fn(async () => historyOf(all, { running: false }));
    const { controller, streams } = setup({ api: { getSession } });
    await controller.send('q1');
    controller.handleEvent({ type: 'message_delta', text: 'The ' });
    await streams[0]!.onReconnect?.();
    getSession.mockRejectedValue(new TypeError('Failed to fetch'));
    controller.handleEvent({ type: 'message_delta', text: 'answer' });
    controller.handleEvent({ type: 'turn_complete', usage: null });
    await flush();
    expect(controller.getState()).toMatchObject({ busy: false, streamingText: '' });
    expect(texts(controller.getState().thread)).toEqual(['q1', 'The whole answer']);

    await controller.send('q2');
    controller.handleEvent({ type: 'message_delta', text: 'answer' });
    controller.handleEvent({ type: 'turn_complete', usage: null });
    await flush();
    expect(texts(controller.getState().thread)).toEqual(['q1', 'The whole answer', 'q2', 'answer']);
  });

  describe('beside an older question that was not sent', () => {
    const NOT_SENT = { kind: 'user', text: 'A', delivery: 'failed' };
    /** A is refused; B goes, its answer begins, the connection drops and comes back. */
    async function refusedThenAsked(getSession: () => Promise<ReturnType<typeof historyOf>>, rest = 'answer') {
      const sendMessage = vi.fn(async () => undefined as void);
      sendMessage.mockRejectedValueOnce(new ApiError(429, 'rate_limited'));
      const pane = setup({ api: { sendMessage, getSession: vi.fn(getSession) } });
      await pane.controller.send('A');
      await pane.controller.send('B');
      pane.controller.handleEvent({ type: 'message_delta', text: 'The ' });
      await pane.streams[0]!.onReconnect?.();
      if (rest) pane.controller.handleEvent({ type: 'message_delta', text: rest });
      return pane;
    }

    it('a history without the answer: the rest goes under its own question, and the other one keeps "Not sent"', async () => {
      let running = true;
      const { controller } = await refusedThenAsked(async () => historyOf([question('B')], { running }));
      running = false;
      controller.handleEvent({ type: 'turn_complete', usage: null });
      await flush();
      const { thread, busy } = controller.getState();
      expect(busy).toBe(false);
      expect(thread.find((m) => m.kind === 'user' && m.text === 'A')).toMatchObject(NOT_SENT);
      expect(texts(thread)).toEqual(['B', 'answer', 'A']);
      expect(thread[0]).not.toHaveProperty('delivery', 'unanswered');
    });

    it('the rest of an answer that stands there already is not added when the history cannot be read again', async () => {
      let fails = false;
      const { controller } = await refusedThenAsked(async () => {
        if (fails) throw new TypeError('Failed to fetch');
        return historyOf([question('B'), answer('The whole answer')], { running: false });
      });
      fails = true;
      controller.handleEvent({ type: 'turn_complete', usage: null });
      await flush();
      const { thread } = controller.getState();
      expect(texts(thread)).toEqual(['B', 'The whole answer', 'A']);
      expect(thread[2]).toMatchObject(NOT_SENT);
    });

    it('a question whose answer never came is marked, although one that was not sent stands below it', async () => {
      const { controller } = await refusedThenAsked(async () => historyOf([question('B')], { running: false }), '');
      expect(controller.getState().thread).toMatchObject([{ text: 'B', delivery: 'unanswered' }, NOT_SENT]);
    });
  });

  it('a connection that came back between two answers costs no second reading', async () => {
    const getSession = vi.fn(async () => historyOf([question(), answer('a1')], { running: false }));
    const { controller, streams } = setup({ api: { getSession } });
    await controller.send('q1');
    controller.handleEvent({ type: 'message_delta', text: 'a1' });
    controller.handleEvent({ type: 'turn_complete', usage: null });
    await streams[0]!.onReconnect?.();
    await controller.send('q2');
    controller.handleEvent({ type: 'message_delta', text: 'a2' });
    controller.handleEvent({ type: 'turn_complete', usage: null });
    expect(getSession).toHaveBeenCalledTimes(1);
    expect(texts(controller.getState().thread)).toEqual(['q1', 'a1', 'q2', 'a2']);
  });

  it.each([400, 404, 410])('a chat that Breeze does not keep any more (%i) says so and is not busy', async (status) => {
    const { controller, streams } = setup({
      api: { getSession: vi.fn(async () => historyOf([question(), answer('a1')], { running: false }, 'closed')) },
    });
    await controller.send('q1');
    controller.handleEvent({ type: 'message_delta', text: 'a' });
    streams[0]!.onPermanentError?.(new ApiError(status, 'Session is no longer active'));
    await flush();
    expect(controller.getState()).toMatchObject({
      busy: false, waiting: null, banner: { kind: 'notice', text: 'This chat has ended. Start a new chat to go on.' },
    });
    expect(texts(controller.getState().thread)).toEqual(['q1', 'a1']);
  });

  it.each([[410, 'Session is no longer active'], [404, 'Session not found']])('a question in a chat that has ended (%i) gets the same sentence', async (status, code) => {
    const { controller } = setup({ api: { sendMessage: vi.fn(async () => { throw new ApiError(status, code); }) } });
    await controller.send('q1');
    expect(controller.getState()).toMatchObject({ busy: false, banner: { text: 'This chat has ended. Start a new chat to go on.' } });
  });

  it('a sign-in that ended marks the question, and "Try again" opens the stream anew', async () => {
    const { controller, streams, api } = setup({ api: { getSession: vi.fn(async () => historyOf([question()], { running: false })) } });
    await controller.send('q1');
    streams[0]!.onPermanentError?.(new ApiError(401, 'unauthorized'));
    expect(controller.getState().banner?.text).toContain('Sign in again, then press Try again.');
    const asked = controller.getState().thread[0]!;
    expect(asked).toMatchObject({ delivery: 'unanswered' });
    await controller.retry(asked.id);
    expect(api.streamEvents).toHaveBeenCalledTimes(2);
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
  });
});

describe('a chat that has ended', () => {
  const gone = new ApiError(410, 'Session is no longer active');

  it('a question it refuses cannot be tried again there, and "New chat" takes it along with the typed text', async () => {
    const { controller, api } = setup({ api: { sendMessage: vi.fn(async () => { throw gone; }) } });
    await controller.send('What is new?');
    controller.setDraft('And why?');
    expect(controller.getState()).toMatchObject({ ended: true, thread: [{ text: 'What is new?', delivery: 'failed' }] });
    await controller.retry(controller.getState().thread[0]!.id);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);

    controller.startNewSession();
    expect(controller.getState()).toMatchObject({ ended: false, thread: [], banner: null, draft: 'What is new?\n\nAnd why?' });
  });

  it('is known from the event stream and from the history too', async () => {
    const byStream = setup();
    await byStream.controller.send('q1');
    byStream.streams[0]!.onPermanentError?.(gone);
    await flush();
    expect(byStream.controller.getState().ended).toBe(true);

    const byHistory = setup({ api: { getSession: vi.fn(async () => { throw gone; }) } });
    await byHistory.controller.send('q1');
    await byHistory.streams[0]!.onReconnect?.();
    expect(byHistory.controller.getState().ended).toBe(true);
    await byHistory.controller.resumeSession('past-1');
    byHistory.controller.startNewSession();
    expect(byHistory.controller.getState().ended).toBe(false);
  });
});

describe('"New chat"', () => {
  it('keeps the typed text, and leaves a refused question of a chat that goes on behind', async () => {
    const { controller } = setup({ api: { sendMessage: vi.fn(async () => { throw new ApiError(429, 'rate_limited'); }) } });
    await controller.send('refused');
    controller.setDraft('typed');
    controller.startNewSession();
    expect(controller.getState()).toMatchObject({ thread: [], draft: 'typed' });
  });
});

describe('"New chat" keeps nothing of the old one', () => {
  it('a read of the old chat that ends late says and sends nothing', async () => {
    const reading = deferred<unknown>();
    const { controller, api } = setup({
      api: { postToolResult: vi.fn(async () => { throw new TypeError('Failed to fetch'); }) },
      host: { toolExecutors: { read_range: () => reading.promise } },
    });
    await controller.send('old');
    controller.handleEvent({ type: 'tool_request', toolUseId: 'r1', toolName: 'read_range', input: {}, mutating: false });
    controller.startNewSession();
    await controller.send('new');
    reading.resolve({ cells: [] });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(api.postToolResult).not.toHaveBeenCalled();
    expect(controller.getState()).toMatchObject({ banner: null, busy: true, waiting: null });
  });

  it('pressed while the session is being made: the old question is not sent, the next one starts its own', async () => {
    const first = deferred<SessionCreated>();
    const createSession = vi.fn<() => Promise<SessionCreated>>(() => first.promise);
    const { controller, api } = setup({ api: { createSession } });
    const old = controller.send('old');
    await flush();
    controller.startNewSession();
    createSession.mockResolvedValueOnce({ sessionId: 'sess-new', writeMode: 'readwrite', writeApproval: 'ask' });
    await controller.send('new');
    first.resolve({ sessionId: 'sess-old', writeMode: 'readwrite', writeApproval: 'allow_auto' });
    await old;
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(api.sendMessage).toHaveBeenCalledWith('sess-new', { content: 'new' });
    expect(controller.getState().writeApproval).toBe('ask');
    expect(userTexts(controller.getState().thread)).toEqual(['new']);
  });

  it('pressed while the question is being sent: a late refusal and late words are dropped', async () => {
    const going = deferred<SendMessageAccepted>();
    const { controller, streams } = setup({ api: { sendMessage: vi.fn(() => going.promise) } });
    const old = controller.send('old');
    await flush();
    controller.startNewSession();
    going.reject(new ApiError(402, 'No budget'));
    await old;
    streams[0]!.onEvent({ type: 'message_delta', text: 'old answer' });
    streams[0]!.onPermanentError?.(new Error('gone'));
    expect(controller.getState()).toMatchObject({ thread: [], streamingText: '', banner: null, busy: false });
  });

  it('a history that arrives late does not fill the new chat', async () => {
    const late = deferred<ReturnType<typeof historyOf>>();
    const { controller, api } = setup({ api: { getSession: vi.fn(() => late.promise) } });
    const resuming = controller.resumeSession('past-1');
    controller.startNewSession();
    late.resolve(historyOf([question('past'), answer()]));
    await resuming;
    expect(controller.getState().thread).toEqual([]);
    expect(api.streamEvents).not.toHaveBeenCalled();
  });

  it('the flag stays with the old chat, also when its answer comes late', async () => {
    const flagging = deferred();
    const flagSession = vi.fn(async () => undefined);
    const { controller } = setup({ api: { flagSession } });
    await controller.send('q');
    await controller.flagConversation();
    expect(controller.getState().flagged).toBe(true);
    controller.startNewSession();
    expect(controller.getState().flagged).toBe(false);

    await controller.send('q');
    flagSession.mockImplementationOnce(() => flagging.promise as Promise<undefined>);
    const late = controller.flagConversation();
    controller.startNewSession();
    flagging.resolve();
    await late;
    expect(controller.getState().flagged).toBe(false);
  });

  it('an error in the middle of an answer closes the half sentence', async () => {
    const { controller } = setup();
    await controller.send('q1');
    controller.handleEvent({ type: 'message_delta', text: 'Half an ans' });
    controller.handleEvent({ type: 'session_error', message: 'Stream failed' });
    controller.handleEvent({ type: 'message_delta', text: 'Second answer' });
    controller.handleEvent({ type: 'turn_complete', usage: null });
    expect(texts(controller.getState().thread)).toEqual(['q1', 'Half an ans', 'Second answer']);
  });
});

describe('the typed question', () => {
  const offline = () => {
    throw new TypeError('Failed to fetch');
  };

  it('one press, one question: a second press while the document is read does nothing', async () => {
    const reading = deferred<undefined>();
    const { controller, api } = setup({ host: { captureContext: () => reading.promise } });
    controller.setDraft('hello');
    const first = controller.send();
    expect(controller.getState()).toMatchObject({ busy: true, draft: '' });
    const second = controller.send('hello');
    reading.resolve(undefined);
    await Promise.all([first, second]);
    expect(api.createSession).toHaveBeenCalledTimes(1);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('a question that was refused stays with "Not sent"; "Try again" sends it once', async () => {
    const sendMessage = vi.fn(async (): Promise<void> => undefined);
    const { controller } = setup({ api: { sendMessage } });
    sendMessage.mockRejectedValueOnce(new ApiError(402, 'No budget left today.'));
    await controller.send('q1');
    const failed = controller.getState().thread[0]!;
    expect(failed).toMatchObject({ kind: 'user', text: 'q1', delivery: 'failed' });
    expect(controller.getState().busy).toBe(false);

    await Promise.all([controller.retry(failed.id), controller.retry(failed.id)]);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(userTexts(controller.getState().thread)).toEqual(['q1']);
    expect(controller.getState().thread[0]).not.toHaveProperty('delivery', 'failed');
    expect(controller.getState()).toMatchObject({ busy: true, banner: null });
  });

  it('a question that arrived although its answer was lost is not sent a second time', async () => {
    const { controller, api } = setup({
      api: {
        sendMessage: vi.fn(async () => offline()),
        getSession: vi.fn(async () => historyOf([question('q1'), answer()])),
      },
    });
    await controller.send('q1');
    await controller.retry(controller.getState().thread[0]!.id);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(texts(controller.getState().thread)).toEqual(['q1', 'a1']);
    expect(controller.getState().busy).toBe(false);
  });

  it('also when a proxy lost the confirmation, and a data rule changed the stored words', async () => {
    const { controller, api } = setup({
      api: {
        sendMessage: vi.fn(async () => { throw new ApiError(504, 'http_504'); }),
        getSession: vi.fn(async () => historyOf([question('card [REDACTED]'), answer()])),
      },
    });
    await controller.send('card 1234');
    await controller.retry(controller.getState().thread[0]!.id);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(texts(controller.getState().thread)).toEqual(['card [REDACTED]', 'a1']);
  });

  it('"Try again" sends what was chosen for that question, not what is chosen now', async () => {
    const captureContext = vi.fn(async (kind: string) => ({ kind }) as never);
    const { controller, api } = setup({ host: { captureContext } });
    vi.mocked(api.sendMessage).mockRejectedValueOnce(new ApiError(429, 'rate_limited'));
    controller.setContextKind('none');
    await controller.send('q1');
    controller.setContextKind('selection');
    await controller.retry(controller.getState().thread[0]!.id);
    expect(api.sendMessage).toHaveBeenLastCalledWith('sess-1', { content: 'q1', workbookContext: { kind: 'none' } });
  });

  it('a question that did not arrive survives the reconnect', async () => {
    const sendMessage = vi.fn(async (): Promise<void> => undefined);
    const { controller, streams } = setup({
      api: { sendMessage, getSession: vi.fn(async () => historyOf([question('same'), answer()])) },
    });
    await controller.send('same');
    controller.handleEvent({ type: 'message_delta', text: 'a1' });
    controller.handleEvent({ type: 'turn_complete', usage: null });
    sendMessage.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await controller.send('same');
    await streams[0]!.onReconnect?.();
    expect(controller.getState().thread.map((m) => (m.kind === 'user' ? (m.delivery ?? 'sent') : m.kind)))
      .toEqual(['sent', 'assistant', 'failed']);
  });

  it('a suggestion leaves the typed text alone', async () => {
    const { controller } = setup();
    controller.setDraft('my own words');
    await controller.send('Draft a reply');
    expect(controller.getState().draft).toBe('my own words');
  });

  it('text typed while the question goes out is kept', async () => {
    const going = deferred<SendMessageAccepted>();
    const { controller } = setup({ api: { sendMessage: vi.fn(() => going.promise) } });
    controller.setDraft('q1');
    const sending = controller.send();
    await flush();
    controller.setDraft('next');
    going.reject(new ApiError(429, 'Slow down.'));
    await sending;
    expect(controller.getState().draft).toBe('next');
  });

  it('a document that never answers does not hold the question back for good', async () => {
    const { controller, api } = setup({ host: { captureContext: () => new Promise(() => {}) } });
    void controller.send('q1');
    await vi.advanceTimersByTimeAsync(11_000);
    expect(api.sendMessage).toHaveBeenCalledWith('sess-1', { content: 'q1' });
  });

  it('a file name that never comes does not hold the first question back for good', async () => {
    const { controller, api } = setup({ host: { captureName: () => new Promise(() => {}) } });
    void controller.send('q1');
    await vi.advanceTimersByTimeAsync(11_000);
    expect(api.createSession).toHaveBeenCalledWith({ host: 'excel' });
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('a question without an answer keeps the subject of its email when the history is read again', async () => {
    const { controller, streams } = setup({
      api: { getSession: vi.fn(async () => historyOf([question()], { running: false })) },
      host: { captureContext: async () => ({ kind: 'selection', text: 'body', title: 'Invoice', itemId: 'a' }) },
    });
    await controller.send('q1');
    await streams[0]!.onReconnect?.();
    await streams[0]!.onReconnect?.();
    expect(controller.getState().thread[0]).toMatchObject({ delivery: 'unanswered', sent: { title: 'Invoice' } });
  });

  it('a question that is too long is not sent, and its text goes back into the field', async () => {
    const { controller, api } = setup();
    const long = 'x'.repeat(20_001);
    await controller.send(long);
    expect(api.createSession).not.toHaveBeenCalled();
    expect(controller.getState().banner?.text).toMatch(/too long.*shorter/i);
    const item = controller.getState().thread[0]!;
    expect(item).toMatchObject({ delivery: 'failed', tooLong: true });
    await controller.retry(item.id);
    expect(api.sendMessage).not.toHaveBeenCalled();

    controller.setDraft('my next words');
    controller.takeBack(item.id);
    expect(controller.getState()).toMatchObject({ thread: [], draft: `${long}\n\nmy next words`, banner: null });
  });

  it('the same when only Breeze finds it too long', async () => {
    const { controller } = setup({
      api: { sendMessage: vi.fn(async () => { throw new ApiError(400, 'content: Too big: expected string to have <=10 characters'); }) },
    });
    await controller.send('eleven chars');
    expect(controller.getState().thread[0]).toMatchObject({ delivery: 'failed', tooLong: true });
    expect(controller.getState().banner?.text).toMatch(/too long.*shorter/i);
  });

  it('says which email goes when another one is open at "Try again"', async () => {
    let open = { title: 'Invoice', itemId: 'a' };
    const { controller, api } = setup({
      host: { captureContext: async () => ({ kind: 'selection', text: 'body', ...open }), documentNoun: 'email' },
    });
    vi.mocked(api.sendMessage).mockRejectedValue(new ApiError(429, 'rate_limited'));
    await controller.send('q1');
    const first = () => controller.getState().thread[0]!;
    expect(first()).toMatchObject({ sent: { title: 'Invoice' } });
    await controller.retry(first().id);
    expect(first()).not.toHaveProperty('sent.another');

    open = { title: 'Invoice', itemId: 'b' }; // the next message of the same conversation
    vi.mocked(api.sendMessage).mockResolvedValue(undefined);
    await controller.retry(first().id);
    expect(first()).toMatchObject({ sent: { title: 'Invoice', another: true } });
    expect(controller.getState().banner?.text).toBe('Another email is open now: "Invoice". It goes with your question.');
    expect(api.sendMessage).toHaveBeenLastCalledWith('sess-1', { content: 'q1', workbookContext: { kind: 'selection', text: 'body' } });
  });

  it('an answer that is complete before the send is confirmed does not leave Send off', async () => {
    const going = deferred<SendMessageAccepted>();
    const { controller } = setup({ api: { sendMessage: vi.fn(() => going.promise) } });
    const sending = controller.send('q1');
    await flush();
    controller.handleEvent({ type: 'message_delta', text: 'quick' });
    controller.handleEvent({ type: 'turn_complete', usage: null });
    going.resolve({ accepted: true });
    await sending;
    expect(controller.getState().busy).toBe(false);
  });
});

describe('a chat opened from the history', () => {
  it('whose answer is still running keeps Send off and takes the words as they come', async () => {
    const { controller, streams } = setup({ api: { getSession: vi.fn(async () => historyOf([question()])) } });
    await controller.resumeSession('past-1');
    expect(controller.getState()).toMatchObject({ busy: true, waiting: 'unsure' });
    streams[0]!.onEvent({ type: 'message_delta', text: 'x' });
    expect(controller.getState()).toMatchObject({ busy: true, waiting: null });
  });

  it('whose last question is old is free at once', async () => {
    const old = new Date(Date.now() - 3_600_000).toISOString();
    const { controller } = setup({
      api: { getSession: vi.fn(async () => historyOf([historyRow('user', { content: 'q', createdAt: old })])) },
    });
    await controller.resumeSession('past-1');
    expect(controller.getState()).toMatchObject({ busy: false, waiting: null });
  });

  it('that cannot be read says so', async () => {
    const { controller } = setup({ api: { getSession: vi.fn(async () => { throw new TypeError('Failed to fetch'); }) } });
    await controller.resumeSession('past-1');
    expect(controller.getState().banner).toMatchObject({ kind: 'error' });
    expect(controller.getState().busy).toBe(false);
  });

  it('whose answer ends between the history and the stream is free', async () => {
    const getSession = vi.fn(async () => historyOf([question(), answer()], { running: false }));
    getSession.mockResolvedValueOnce(historyOf([question()], { running: true }));
    const { controller } = setup({ api: { getSession } });
    await controller.resumeSession('past-1');
    expect(controller.getState().busy).toBe(false);
    expect(texts(controller.getState().thread)).toEqual(['q1', 'a1']);
  });

  it('with more rows than the history holds is free at once when it is old', async () => {
    const rows = Array.from({ length: 500 }, (_, i) => question(`old ${i}`));
    const history = historyOf(rows);
    history.session.lastActivityAt = new Date(Date.now() - 3_600_000).toISOString();
    const { controller } = setup({ api: { getSession: vi.fn(async () => history) } });
    await controller.resumeSession('past-1');
    expect(controller.getState().busy).toBe(false);
  });
});

describe('what comes after the end of a turn', () => {
  it('a late end of an action does not switch Send off again', async () => {
    const { controller } = setup();
    await controller.send('q1');
    controller.handleEvent({ type: 'turn_complete', usage: null });
    controller.handleEvent({
      type: 'tool_completed', toolUseId: 't', toolName: 'write_range', status: 'timeout', redactions: [], blockReason: null,
    });
    expect(controller.getState().busy).toBe(false);
  });

  it('a history that still says "running" right after the end does not either', async () => {
    const { controller, streams } = setup({
      api: { getSession: vi.fn(async () => historyOf([question()], { running: true })) },
    });
    await controller.send('q1');
    await streams[0]!.onReconnect?.();
    controller.handleEvent({ type: 'turn_complete', usage: null });
    await flush();
    expect(controller.getState().busy).toBe(false);
  });
});

describe('what a slow connection hides', () => {
  it('the stream opens only after the answer is over: the history brings it, and Send comes back', async () => {
    let rows = [question()];
    const callbacks: Array<{ onOpen?: () => void }> = [];
    const { controller } = setup({
      api: {
        getSession: vi.fn(async () => historyOf(rows, { running: rows.length < 2 })),
        streamEvents: vi.fn((_id, given) => {
          callbacks.push(given);
          return { stop: vi.fn() };
        }),
      },
    });
    void controller.send('q1');
    await vi.advanceTimersByTimeAsync(2_500);
    expect(controller.getState()).toMatchObject({ busy: true, canStop: true });
    rows = [question(), answer('The whole answer')];
    callbacks[0]!.onOpen?.();
    await flush();
    expect(controller.getState()).toMatchObject({ busy: false, waiting: null });
    expect(texts(controller.getState().thread)).toEqual(['q1', 'The whole answer']);
  });

  it('the stream opens in the middle of an answer: the end brings the beginning', async () => {
    let rows = [question()];
    const callbacks: Array<{ onOpen?: () => void }> = [];
    const { controller } = setup({
      api: {
        getSession: vi.fn(async () => historyOf(rows, { running: rows.length < 2 })),
        streamEvents: vi.fn((_id, given) => {
          callbacks.push(given);
          return { stop: vi.fn() };
        }),
      },
    });
    void controller.send('q1');
    await vi.advanceTimersByTimeAsync(2_500);
    callbacks[0]!.onOpen?.();
    await flush();
    controller.handleEvent({ type: 'message_delta', text: 'the end' });
    rows = [question(), answer('The beginning and the end')];
    controller.handleEvent({ type: 'turn_complete', usage: null });
    await flush();
    expect(texts(controller.getState().thread)).toEqual(['q1', 'The beginning and the end']);
  });

  it('the whole answer came, only the confirmation of the question did not: it is not "Not sent"', async () => {
    const taken = deferred<SendMessageAccepted>();
    const { controller } = setup({
      api: {
        sendMessage: vi.fn(() => taken.promise),
        getSession: vi.fn(async () => historyOf([question(), answer('The answer')], { running: false })),
      },
    });
    void controller.send('q1');
    await flush();
    controller.handleEvent({ type: 'message_delta', text: 'The answer' });
    controller.handleEvent({ type: 'turn_complete', usage: null });
    taken.reject(new TypeError('Failed to fetch'));
    await flush();
    expect(controller.getState()).toMatchObject({ busy: false, banner: null });
    expect(texts(controller.getState().thread)).toEqual(['q1', 'The answer']);
    expect(controller.getState().thread[0]).not.toHaveProperty('delivery', 'failed');
  });

  it('the end was that of the former answer and the question did not arrive: it stays "Not sent"', async () => {
    const taken = deferred<SendMessageAccepted>();
    const { controller } = setup({
      api: { sendMessage: vi.fn(() => taken.promise), getSession: vi.fn(async () => historyOf([], { running: false })) },
    });
    void controller.send('q1');
    await flush();
    controller.handleEvent({ type: 'turn_complete', usage: null });
    taken.reject(new TypeError('Failed to fetch'));
    await flush();
    expect(controller.getState()).toMatchObject({ busy: false, banner: { kind: 'error' } });
    expect(controller.getState().thread).toMatchObject([{ text: 'q1', delivery: 'failed' }]);
  });
});
