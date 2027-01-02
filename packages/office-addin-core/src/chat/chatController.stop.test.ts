import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import type { SendMessageAccepted, SessionHistory, SessionStopped } from '../api/types';
import { completed, deferred, historyOf, historyRow, setup, texts, write } from './chatTestStubs';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const flush = () => vi.advanceTimersByTimeAsync(0);
const question = (content = 'q1') => historyRow('user', { content });
const answer = (content = 'a1') => historyRow('assistant', { content, contentBlocks: [{ type: 'text', text: content }] });
const words = (text: string) => ({ type: 'message_delta' as const, text });
const end = { type: 'turn_complete' as const, usage: null };
const FAILED = 'The answer could not be stopped. Try again.';

/** A chat whose answer is being written, with a Stop that answers when told to. */
async function answering(options: Parameters<typeof setup>[0] = {}) {
  const stopped = deferred<SessionStopped>();
  const pane = setup({ ...options, api: { stopSession: vi.fn(() => stopped.promise), ...options.api } });
  await pane.controller.send('q1');
  pane.controller.handleEvent(words('The text so far'));
  return { ...pane, stopped, state: () => pane.controller.getState() };
}

describe('when Stop is offered', () => {
  it('only after Breeze has taken the question, and not after the end of the answer', async () => {
    const taken = deferred<SendMessageAccepted>();
    const { controller, api } = setup({ api: { sendMessage: vi.fn(() => taken.promise) } });
    void controller.send('q1');
    await flush();
    controller.handleEvent(words('The'));
    expect(controller.getState()).toMatchObject({ busy: true, canStop: false });
    await controller.stop();
    expect(api.stopSession).not.toHaveBeenCalled();
    taken.resolve({ accepted: true });
    await flush();
    expect(controller.getState()).toMatchObject({ busy: true, canStop: true, stopping: false });
    controller.handleEvent(end);
    expect(controller.getState()).toMatchObject({ busy: false, canStop: false });
  });

  it('not when the question was refused, and not when the answer ended before Breeze confirmed the question', async () => {
    const refused = setup({ api: { sendMessage: vi.fn(async () => { throw new ApiError(429, 'rate_limited'); }) } });
    await refused.controller.send('q1');
    expect(refused.controller.getState()).toMatchObject({ busy: false, canStop: false });

    const taken = deferred<SendMessageAccepted>();
    const quick = setup({ api: { sendMessage: vi.fn(() => taken.promise) } });
    void quick.controller.send('q1');
    await flush();
    quick.controller.handleEvent(end);
    taken.resolve({ accepted: true });
    await flush();
    expect(quick.controller.getState()).toMatchObject({ busy: false, canStop: false });
  });

  it('in a chat opened from the history whose answer still runs, not while nobody knows', async () => {
    let running: boolean | null = true;
    const { controller } = setup({ api: { getSession: vi.fn(async () => historyOf([question()], { running })) } });
    await controller.resumeSession('past-1');
    expect(controller.getState()).toMatchObject({ busy: true, waiting: null, canStop: true });
    running = null;
    await controller.resumeSession('past-2');
    expect(controller.getState()).toMatchObject({ busy: true, waiting: 'unsure', canStop: false });
  });
});

describe('which answer Stop names when the chat is open in two windows', () => {
  it('the one of the history, also when words of it came while the history was read', async () => {
    const reading = deferred<SessionHistory>();
    const getSession = vi.fn<() => Promise<SessionHistory>>(async () => { throw new TypeError('Failed to fetch'); });
    const { controller, api, streams } = setup({
      api: { getSession, sendMessage: vi.fn(async () => ({ accepted: true as const, turnId: 'turn-1' })) },
    });
    await controller.send('q1');
    await streams[0]!.onReconnect?.();
    // The other window has asked since.
    getSession.mockImplementation(() => reading.promise);
    const reconnected = streams[0]!.onReconnect?.();
    controller.handleEvent(words('The answer to'));
    reading.resolve(historyOf([question()], { running: true, turnId: 'turn-2' }));
    await reconnected;
    await controller.stop();
    expect(vi.mocked(api.stopSession).mock.calls[0]![1]?.turnId).toBe('turn-2');
  });

  it('a history that is older than the question does not rename its answer', async () => {
    const reading = deferred<SessionHistory>();
    let n = 0;
    const { controller, api, streams } = setup({
      api: {
        getSession: vi.fn(() => reading.promise),
        sendMessage: vi.fn(async () => ({ accepted: true as const, turnId: `turn-${++n}` })),
      },
    });
    await controller.send('q1');
    controller.handleEvent(end);
    const reconnected = streams[0]!.onReconnect?.();
    await controller.send('q2');
    reading.resolve(historyOf([question()], { running: true, turnId: 'turn-1' }));
    await reconnected;
    await controller.stop();
    expect(vi.mocked(api.stopSession).mock.calls[0]![1]?.turnId).toBe('turn-2');
  });
});

describe('Stop', () => {
  it('stays busy until the answer has ended, keeps the text, and says so once', async () => {
    const { controller, stopped, state, api } = await answering();
    void controller.stop();
    expect(state()).toMatchObject({ busy: true, stopping: true });
    expect(api.stopSession).toHaveBeenCalledWith('sess-1', { signal: expect.any(AbortSignal) });
    stopped.resolve({ stopped: true });
    await flush();
    expect(state()).toMatchObject({ busy: true, stopping: false, canStop: true, announcement: '' });
    controller.handleEvent(end);
    expect(state()).toMatchObject({ busy: false, canStop: false, banner: null, announcement: 'Answer stopped' });
    expect(texts(state().thread)).toEqual(['q1', 'The text so far']);
    await controller.send('q2');
    expect(state()).toMatchObject({ announcement: '', canStop: true });
    controller.handleEvent(end);
    expect(state().announcement).toBe('');
  });

  it('pressed twice sends one request', async () => {
    const { controller, stopped, api } = await answering();
    void controller.stop();
    void controller.stop();
    stopped.resolve({ stopped: true });
    await flush();
    expect(api.stopSession).toHaveBeenCalledTimes(1);
  });

  it('the answer ends before Stop has answered: Send stays off until then', async () => {
    const { controller, stopped, state, api } = await answering();
    void controller.stop();
    controller.handleEvent(end);
    expect(state()).toMatchObject({ busy: true, stopping: true });
    await controller.send('q2');
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    stopped.resolve({ stopped: true });
    await flush();
    expect(state()).toMatchObject({ busy: false, stopping: false, announcement: 'Answer stopped' });
  });

  it('pressed as the answer ends by itself: nothing was stopped, and nothing says so', async () => {
    const { controller, stopped, state } = await answering();
    void controller.stop();
    controller.handleEvent(end);
    stopped.resolve({ stopped: false, reason: 'not_running' });
    await flush();
    expect(state()).toMatchObject({ busy: false, stopping: false, banner: null, announcement: '' });
    expect(texts(state().thread)).toEqual(['q1', 'The text so far']);
  });

  it('nothing ran any more and the end was missed: the history brings the answer and the end', async () => {
    const { controller, stopped, state } = await answering({
      api: { getSession: vi.fn(async () => historyOf([question(), answer('The whole answer')], { running: false })) },
    });
    void controller.stop();
    stopped.resolve({ stopped: false, reason: 'not_running' });
    await flush();
    expect(state()).toMatchObject({ busy: false, stopping: false, canStop: false, banner: null });
    expect(texts(state().thread)).toEqual(['q1', 'The whole answer']);
  });

  it('"not running" and a history that says "running": still busy, and Stop can be pressed again', async () => {
    const { controller, stopped, state } = await answering({
      api: { getSession: vi.fn(async () => historyOf([question()], { running: true })) },
    });
    void controller.stop();
    stopped.resolve({ stopped: false, reason: 'not_running' });
    await flush();
    expect(state()).toMatchObject({ busy: true, stopping: false, canStop: true, banner: { kind: 'error', text: FAILED } });
  });

  it('names the answer that runs: from the question, from the history, and nothing when Breeze did not say', async () => {
    let n = 0;
    const turn = { stopped: false as const, reason: 'not_running' as const };
    const { controller, api } = setup({
      api: {
        sendMessage: vi.fn(async () => (++n < 3 ? { accepted: true as const, turnId: `turn-${n}` } : { accepted: true as const })),
        getSession: vi.fn(async () => historyOf([question()], { running: true, turnId: 'turn-h' })),
        stopSession: vi.fn(async () => turn),
      },
    });
    const named = () => vi.mocked(api.stopSession).mock.calls.at(-1)![1]?.turnId;
    await controller.send('q1');
    controller.handleEvent(end);
    await controller.send('q2');
    await controller.stop();
    expect(named()).toBe('turn-2');
    // The history named another one that runs.
    await controller.stop();
    expect(named()).toBe('turn-h');
    controller.handleEvent(end);
    await flush();
    await controller.startNewSession();
    await controller.send('q3');
    await controller.stop();
    expect(named()).toBeUndefined();
  });

  it('the end of a stopped answer never comes: the history is asked, and Send comes back', async () => {
    const { controller, stopped, state } = await answering({
      api: { getSession: vi.fn(async () => historyOf([question(), answer('The text')], { running: false })) },
    });
    void controller.stop();
    stopped.resolve({ stopped: true });
    await vi.advanceTimersByTimeAsync(31_000);
    expect(state()).toMatchObject({ busy: false, canStop: false, announcement: 'Answer stopped' });
  });

  it('another chat is opened meanwhile: the old Stop changes nothing in it', async () => {
    const { controller, stopped, state } = await answering();
    void controller.stop();
    controller.startNewSession();
    expect(state()).toMatchObject({ busy: false, stopping: false, canStop: false });
    stopped.reject(new ApiError(500, 'stop_failed'));
    await flush();
    expect(state()).toMatchObject({ busy: false, stopping: false, banner: null, announcement: '' });
  });
});

describe('Stop and the changes in the document', () => {
  it('an open card goes at once, and none that Breeze still asks for comes', async () => {
    const { controller, stopped, state, api, execute } = await answering();
    controller.handleEvent(write('t1'));
    await flush();
    expect(controller.approvals.getPending()).toHaveLength(1);
    void controller.stop();
    expect(controller.approvals.getPending()).toHaveLength(0);
    controller.handleEvent(write('t2'));
    controller.handleEvent({ type: 'tool_request', toolUseId: 'r1', toolName: 'read_range', input: {}, mutating: false });
    await controller.approvals.apply('t1');
    stopped.resolve({ stopped: true });
    await flush();
    controller.handleEvent(write('t3'));
    controller.handleEvent(completed('t1', 'error'));
    controller.handleEvent(end);
    await flush();
    expect(controller.approvals.getPending()).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
    expect(api.postToolResult).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ busy: false, banner: null });
    // The next answer may ask again.
    await controller.send('q2');
    controller.handleEvent(write('t4'));
    await flush();
    expect(controller.approvals.getPending()).toHaveLength(1);
  });

  it('a card whose preview is still being made does not come either', async () => {
    const preview = deferred<never>();
    const { controller, stopped } = await answering({ host: { buildPreview: () => preview.promise } });
    controller.handleEvent(write('t1'));
    void controller.stop();
    preview.resolve({ kind: 'summary', toolName: 'write_range', target: 'A1', description: 'Write' } as never);
    stopped.resolve({ stopped: true });
    await flush();
    expect(controller.approvals.getPending()).toHaveLength(0);
  });

  it.each(['before', 'after'] as const)(
    'a change that is being made when Stop is pressed stays, and is shown as done (Breeze tells its end %s)',
    async (order) => {
      const written = deferred<unknown>();
      const { controller, stopped, state } = await answering({
        host: { toolExecutors: { write_range: () => written.promise } },
        api: {
          postToolResult: vi.fn(async () => { throw new ApiError(404, 'unknown_tool_request'); }),
          getSession: vi.fn(async () => historyOf([])),
        },
      });
      controller.handleEvent(write('t1'));
      await flush();
      void controller.approvals.apply('t1');
      await flush();
      void controller.stop();
      if (order === 'before') controller.handleEvent(completed('t1', 'error'));
      written.resolve({ written: true });
      await flush();
      if (order === 'after') controller.handleEvent(completed('t1', 'error'));
      stopped.resolve({ stopped: true });
      await flush();
      controller.handleEvent(end);
      expect(controller.approvals.getAppliedChanges()).toHaveLength(1);
      expect(texts(state().thread)).toEqual(['q1', 'The text so far', '[write_range:success]']);
      expect(state()).toMatchObject({ busy: false, banner: null, announcement: 'Answer stopped' });
    },
  );
});

describe('Stop that does not go through', () => {
  it.each([
    ['refused', new ApiError(429, 'Too many stops. Wait until 2026-01-01T00:00:00.000Z.')],
    ['failed', new ApiError(500, 'stop_failed')],
    ['without a connection', new TypeError('Failed to fetch')],
    ['while the sign-in could not be renewed', new ApiError(401, 'reconnecting')],
  ])('%s: still busy, Stop can be pressed again, the card does not come back', async (_name, err) => {
    const stopSession = vi.fn(async (): Promise<SessionStopped> => { throw err; });
    const { controller, state } = await answering({ api: { stopSession } });
    controller.handleEvent(write('t1'));
    await flush();
    await controller.stop();
    expect(state()).toMatchObject({ busy: true, stopping: false, canStop: true, banner: { kind: 'error', text: FAILED } });
    expect(controller.approvals.getPending()).toHaveLength(0);
    stopSession.mockResolvedValueOnce({ stopped: true });
    await controller.stop();
    expect(state()).toMatchObject({ busy: true, banner: null });
    controller.handleEvent(end);
    expect(state()).toMatchObject({ busy: false, announcement: 'Answer stopped' });
  });

  it('no answer at all counts as no connection, and the request is taken back: it must not stop a later answer', async () => {
    let signal: AbortSignal | undefined;
    const stopSession = vi.fn((_id: string, given?: { signal?: AbortSignal }) => {
      signal = given?.signal;
      return new Promise<never>(() => {});
    });
    const { controller, state } = await answering({ api: { stopSession } });
    void controller.stop();
    await vi.advanceTimersByTimeAsync(19_000);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(state()).toMatchObject({ busy: true, stopping: false, banner: { text: FAILED } });
    expect(signal?.aborted).toBe(true);
  });

  it.each([
    ['failed', new ApiError(500, 'stop_failed')],
    ['not available', new ApiError(404, 'http_404')],
  ])('%s, and then the answer ends by itself: the sentence goes with it', async (_name, err) => {
    const { controller, state } = await answering({ api: { stopSession: vi.fn(async () => { throw err; }) } });
    await controller.stop();
    expect(state().banner).not.toBeNull();
    controller.handleEvent(end);
    expect(state()).toMatchObject({ busy: false, banner: null });
  });

  it('the answer ended meanwhile: nothing is left to stop, so nothing is said', async () => {
    const { controller, stopped, state } = await answering();
    void controller.stop();
    controller.handleEvent(end);
    stopped.reject(new ApiError(500, 'stop_failed'));
    await flush();
    expect(state()).toMatchObject({ busy: false, stopping: false, banner: null, announcement: '' });
  });

  it('an older server: says so, offers it no more for this answer, and the answer goes on as before', async () => {
    const { controller, state, api } = await answering({
      api: { stopSession: vi.fn(async () => { throw new ApiError(404, 'http_404'); }) },
    });
    controller.handleEvent(write('t1'));
    await flush();
    const pressed = controller.stop();
    controller.handleEvent(write('t2'));
    await pressed;
    await flush();
    expect(state()).toMatchObject({
      busy: true, stopping: false, canStop: false,
      banner: { kind: 'notice', text: 'Stopping an answer is not available yet. This answer goes on.' },
    });
    // The server still waits for the card that went, and would hold the answer for it.
    expect(api.postToolResult).toHaveBeenCalledWith('sess-1', expect.objectContaining({ toolUseId: 't1', status: 'rejected' }));
    expect(controller.approvals.getPending().map((p) => p.toolUseId)).toEqual(['t2']);
    controller.handleEvent(words(' more'));
    expect(state().canStop).toBe(false);
  });
});

describe('a chat whose state is not known', () => {
  it('`running: null` is asked again after 3, 10 and 30 seconds, whatever the last row is', async () => {
    const getSession = vi.fn(async (): Promise<SessionHistory> => historyOf([question(), answer()], { running: null }));
    const { controller } = setup({ api: { getSession } });
    await controller.resumeSession('past-1');
    const first = getSession.mock.calls.length;
    expect(controller.getState()).toMatchObject({ busy: true, waiting: 'unsure' });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(getSession).toHaveBeenCalledTimes(first + 1);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(getSession).toHaveBeenCalledTimes(first + 2);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(getSession).toHaveBeenCalledTimes(first + 3);
    expect(controller.getState()).toMatchObject({ busy: false, waiting: null });
  });
});
