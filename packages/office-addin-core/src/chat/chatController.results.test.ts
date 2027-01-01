import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { AuthBlockedError } from '../auth/session';
import { completed, deferred, historyOf, historyRow, setup, write } from './chatTestStubs';

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const flush = () => vi.advanceTimersByTimeAsync(0);

async function withCard(options: Parameters<typeof setup>[0] = {}) {
  const pane = setup(options);
  await pane.controller.send('change it');
  pane.controller.handleEvent(write('tu-1'));
  await flush();
  expect(pane.controller.approvals.getPending()).toHaveLength(1);
  return pane;
}

describe('a change that Breeze stopped waiting for', () => {
  it('takes the card away and says so; Apply then changes nothing', async () => {
    const { controller, execute, api } = await withCard();
    controller.handleEvent(completed('tu-1', 'timeout'));
    expect(controller.approvals.getPending()).toHaveLength(0);
    expect(controller.getState().banner).toMatchObject({ kind: 'notice' });
    expect(controller.getState().banner?.text).toContain('This change was not applied in time.');
    await controller.approvals.apply('tu-1');
    expect(execute).not.toHaveBeenCalled();
    expect(api.postToolResult).not.toHaveBeenCalled();
  });

  it('a card whose preview is still being built never appears', async () => {
    const gate = deferred();
    const { controller, execute } = setup({
      host: {
        buildPreview: async (toolName) => {
          await gate.promise;
          return { kind: 'summary', toolName, target: 'A1', description: 'Write' };
        },
      },
    });
    await controller.send('change it');
    controller.handleEvent(write('tu-1'));
    controller.handleEvent(completed('tu-1', 'timeout'));
    gate.resolve();
    await flush();
    expect(controller.approvals.getPending()).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
    expect(controller.getState().banner?.text).toContain('not applied in time');
  });

  it('an Apply still confirming its target when the request closes does not run', async () => {
    const gate = deferred<string | null>();
    const { controller, execute } = await withCard({
      host: {
        buildPreview: async (toolName) => ({
          kind: 'summary', toolName, target: 'A1', description: 'Write', targetCheck: () => gate.promise,
        }),
      },
    });
    const applying = controller.approvals.apply('tu-1');
    controller.handleEvent(completed('tu-1', 'timeout'));
    gate.resolve(null);
    await applying;
    expect(execute).not.toHaveBeenCalled();
    expect(controller.getState().banner?.text).toContain('not applied in time');
  });

  it('refuses a card older than the waiting time although no message said so (the laptop slept)', async () => {
    const { controller, execute, api } = await withCard();
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await controller.approvals.apply('tu-1');
    expect(execute).not.toHaveBeenCalled();
    expect(api.postToolResult).toHaveBeenCalledWith('sess-1', expect.objectContaining({ toolUseId: 'tu-1', status: 'error' }));
    expect(controller.getState().banner?.text).toContain('not applied in time');
  });

  it('a card whose request was closed while the connection was gone goes away on reconnect', async () => {
    const { controller, streams } = await withCard({
      api: {
        getSession: vi.fn(async () => historyOf([
          historyRow('user', { content: 'change it' }),
          historyRow('tool_use', { toolName: 'write_range', toolUseId: 'tu-1' }),
          historyRow('tool_result', { toolName: 'write_range', toolUseId: 'tu-1', toolOutput: { error: 'timed out' } }),
          historyRow('assistant', { content: 'I went on without it.' }),
        ])),
      },
    });
    await streams[0]!.onReconnect?.();
    expect(controller.approvals.getPending()).toHaveLength(0);
    expect(controller.getState().banner?.text).toContain('not applied');
  });

  it('says nothing when the card was answered in time (honest path)', async () => {
    const { controller, execute } = await withCard();
    await controller.approvals.apply('tu-1');
    controller.handleEvent(completed('tu-1', 'success'));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(controller.getState().banner).toBeNull();
  });
});

describe('a change that was made, but Breeze was not told', () => {
  it('says what is true and sends the result again by itself; the change is made once', async () => {
    let online = false;
    const postToolResult = vi.fn(async () => {
      if (!online) throw new TypeError('Failed to fetch');
    });
    const { controller, execute } = await withCard({ api: { postToolResult } });
    await controller.approvals.apply('tu-1');
    expect(controller.getState().banner?.text).toContain('The change is in your document. Breeze was not told.');
    expect(controller.getState().banner?.text).not.toMatch(/try again/i);

    online = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(postToolResult).toHaveBeenCalledTimes(2);
    expect(postToolResult).toHaveBeenLastCalledWith('sess-1', expect.objectContaining({ toolUseId: 'tu-1', status: 'success' }));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(controller.getState().banner).toBeNull();
  });

  it('one result that arrives does not take the message away for another one', async () => {
    const postToolResult = vi.fn(async (_s: string, r: { toolUseId: string }) => {
      if (r.toolUseId === 'tu-1' || postToolResult.mock.calls.length < 3) throw new TypeError('Failed to fetch');
    });
    const { controller } = await withCard({ api: { postToolResult } });
    controller.handleEvent(write('tu-2'));
    await vi.advanceTimersByTimeAsync(0);
    await controller.approvals.apply('tu-1');
    await controller.approvals.apply('tu-2');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(postToolResult.mock.calls.filter(([, r]) => r.toolUseId === 'tu-2')).toHaveLength(2);
    expect(controller.getState().banner?.text).toContain('Breeze was not told');
  });

  it('a dismissed message stays away while the sending goes on, and the sending ends', async () => {
    const postToolResult = vi.fn(async () => {
      throw new ApiError(503, 'http_503');
    });
    const { controller } = await withCard({ api: { postToolResult } });
    await controller.approvals.apply('tu-1');
    controller.dismissBanner();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(postToolResult.mock.calls.length).toBeGreaterThan(2);
    expect(controller.getState().banner).toBeNull();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const calls = postToolResult.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(postToolResult).toHaveBeenCalledTimes(calls);
  });

  it.each([
    ['the sign-in was lost', new ApiError(401, 'no_session')],
    ['there was no connection to renew it', new ApiError(401, 'reconnecting', 'There was no connection to Breeze. Try again.')],
    ['the access is switched off for a while', new AuthBlockedError('disabled', 'disabled')],
  ])('goes again when %s, for 5 minutes and not longer', async (_name, err) => {
    const { controller, api, execute } = setup();
    await controller.send('q');
    vi.mocked(api.postToolResult).mockRejectedValue(err);
    controller.handleEvent(write('w1'));
    await flush();
    await controller.approvals.apply('w1');
    expect(controller.getState().banner?.text).toBe('The change is in your document. Breeze was not told. Sending it again…');
    vi.mocked(api.postToolResult).mockResolvedValueOnce(undefined);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(api.postToolResult).toHaveBeenCalledTimes(2);
    expect(controller.getState().banner).toBeNull();

    controller.handleEvent(write('w2'));
    await flush();
    await controller.approvals.apply('w2');
    await vi.advanceTimersByTimeAsync(360_000);
    const calls = vi.mocked(api.postToolResult).mock.calls.length;
    expect(controller.getState().banner?.text).toBe('The change is in your document. Breeze was not told.');
    await vi.advanceTimersByTimeAsync(360_000);
    expect(api.postToolResult).toHaveBeenCalledTimes(calls);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('a refusal that cannot pass is not sent again', async () => {
    const postToolResult = vi.fn(async () => {
      throw new ApiError(400, 'bad_request');
    });
    const { controller } = await withCard({ api: { postToolResult } });
    await controller.approvals.apply('tu-1');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(postToolResult).toHaveBeenCalledTimes(1);
    expect(controller.getState().banner?.text).toContain('The change is in your document. Breeze was not told.');
  });

  it('says so too when Breeze had stopped waiting by the time the change was made', async () => {
    const { controller } = await withCard({
      api: {
        postToolResult: vi.fn(async () => {
          throw new ApiError(404, 'unknown_tool_request');
        }),
      },
    });
    await controller.approvals.apply('tu-1');
    expect(controller.getState().banner?.text).toContain('The change is in your document. Breeze was not told.');
  });

  it('a rejection that did not arrive does not claim a change', async () => {
    const { controller } = await withCard({
      api: {
        postToolResult: vi.fn(async () => {
          throw new TypeError('Failed to fetch');
        }),
      },
    });
    await controller.approvals.reject('tu-1');
    expect(controller.getState().banner?.text).not.toContain('The change is in your document');
    expect(controller.getState().banner?.text).toContain('Nothing was changed');
  });

  it('stops sending when the person starts a new chat', async () => {
    const postToolResult = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const { controller } = await withCard({ api: { postToolResult } });
    await controller.approvals.apply('tu-1');
    controller.startNewSession();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(postToolResult).toHaveBeenCalledTimes(1);
    expect(controller.getState().banner).toBeNull();
  });

  it('a result of the old chat that fails after "New chat" is not sent to the new one', async () => {
    const going = deferred();
    const postToolResult = vi.fn((): Promise<void> => going.promise);
    const { controller } = await withCard({ api: { postToolResult } });
    const applying = controller.approvals.apply('tu-1');
    await flush();
    expect(postToolResult).toHaveBeenCalledTimes(1);
    controller.startNewSession();
    await controller.send('new');
    going.reject(new TypeError('Failed to fetch'));
    await applying;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(postToolResult).toHaveBeenCalledTimes(1);
    expect(controller.getState().banner).toBeNull();
  });

  it('takes the sentence back when Breeze has the result and only the confirmation was lost', async () => {
    const postToolResult = vi.fn(async () => {
      throw postToolResult.mock.calls.length === 1
        ? new TypeError('Failed to fetch')
        : new ApiError(404, 'unknown_tool_request');
    });
    const { controller } = await withCard({ api: { postToolResult } });
    await controller.approvals.apply('tu-1');
    controller.handleEvent(completed('tu-1', 'success'));
    expect(controller.getState().banner).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(postToolResult).toHaveBeenCalledTimes(2);
    expect(controller.getState().banner).toBeNull();
  });

  it('a result for a turn that is gone (Breeze was restarted) does not leave Send off', async () => {
    const { controller } = await withCard({
      api: {
        postToolResult: vi.fn(async () => {
          throw new ApiError(404, 'unknown_tool_request');
        }),
        getSession: vi.fn(async () => historyOf([
          historyRow('user', { content: 'change it' }),
          historyRow('tool_use', { toolName: 'write_range', toolUseId: 'tu-1' }),
        ])),
      },
    });
    await controller.approvals.apply('tu-1');
    await vi.advanceTimersByTimeAsync(61_000);
    expect(controller.getState().busy).toBe(false);
  });
});

describe('cards do not outlive their answer', () => {
  it.each([
    ['its end', { type: 'turn_complete' as const, usage: null }],
    ['an error', { type: 'session_error' as const, message: 'The answer failed.' }],
  ])('%s takes every open card away, and says so', async (_name, end) => {
    const { controller, execute } = await withCard();
    controller.handleEvent(write('tu-2'));
    await flush();
    controller.handleEvent(end);
    expect(controller.approvals.getPending()).toHaveLength(0);
    expect(controller.getState().busy).toBe(false);
    expect(controller.getState().banner?.text).toContain('This change was not applied');
    if (end.type === 'session_error') expect(controller.getState().banner?.text).toContain('The answer failed.');
    await controller.approvals.apply('tu-1');
    expect(execute).not.toHaveBeenCalled();
  });

  it('an Apply that still checks its target when the answer ends does not run', async () => {
    const gate = deferred<string | null>();
    const { controller, execute } = await withCard({
      host: {
        buildPreview: async (toolName) => ({
          kind: 'summary', toolName, target: 'A1', description: 'Write', targetCheck: () => gate.promise,
        }),
      },
    });
    const applying = controller.approvals.apply('tu-1');
    controller.handleEvent({ type: 'session_error', message: 'The answer failed.' });
    gate.resolve(null);
    await applying;
    expect(execute).not.toHaveBeenCalled();
    expect(controller.getState().banner?.text).toContain('not applied');
  });

  it('a card whose preview is still being built at the end never appears', async () => {
    const gate = deferred();
    const { controller } = setup({
      host: {
        buildPreview: async (toolName) => {
          await gate.promise;
          return { kind: 'summary', toolName, target: 'A1', description: 'Write' };
        },
      },
    });
    await controller.send('change it');
    controller.handleEvent(write('tu-1'));
    controller.handleEvent({ type: 'turn_complete', usage: null });
    gate.resolve();
    await flush();
    expect(controller.approvals.getPending()).toHaveLength(0);
  });

  it('a history that says that nothing runs takes the card away', async () => {
    const { controller, streams } = await withCard({
      api: {
        getSession: vi.fn(async () => historyOf([
          historyRow('user', { content: 'change it' }),
          historyRow('tool_use', { toolName: 'write_range', toolUseId: 'tu-1' }),
        ], { running: false })),
      },
    });
    await streams[0]!.onReconnect?.();
    expect(controller.approvals.getPending()).toHaveLength(0);
    expect(controller.getState()).toMatchObject({ busy: false });
    expect(controller.getState().banner?.text).toContain('not applied');
  });

  it('does not mix its sentence with an older message', async () => {
    const { controller } = await withCard({
      api: { postToolResult: vi.fn(async () => { throw new TypeError('Failed to fetch'); }) },
    });
    controller.handleEvent(write('tu-2'));
    await flush();
    await controller.approvals.apply('tu-1');
    controller.handleEvent({ type: 'turn_complete', usage: null });
    expect(controller.getState().banner).toEqual({
      kind: 'notice', text: 'This change was not applied: Breeze no longer waits for it.',
    });
  });

  it('an end without a card says nothing', async () => {
    const { controller } = setup();
    await controller.send('q');
    controller.handleEvent({ type: 'turn_complete', usage: null });
    expect(controller.getState().banner).toBeNull();
  });

  it.each([
    ['the history knows nothing', async () => historyOf([historyRow('user', { content: 'change it' })], { running: null })],
    ['Breeze cannot be reached', async () => { throw new TypeError('Failed to fetch'); }],
  ])('a card goes by itself after 5 minutes without a message, and Send comes back (%s)', async (_name, getSession) => {
    const { controller, api } = await withCard({ api: { getSession: vi.fn(getSession as never) } });
    await vi.advanceTimersByTimeAsync(299_000);
    expect(controller.approvals.getPending()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(controller.approvals.getPending()).toHaveLength(0);
    expect(controller.getState().banner?.text).toContain('not applied in time');
    expect(controller.getState()).toMatchObject({ busy: true, waiting: 'unsure' });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(controller.getState()).toMatchObject({ busy: false, waiting: null });
    expect(api.postToolResult).not.toHaveBeenCalled();
  });

  it('a card that was answered has no clock any more', async () => {
    const { controller, api } = await withCard();
    await controller.approvals.reject('tu-1');
    await vi.advanceTimersByTimeAsync(400_000);
    expect(controller.getState().banner).toBeNull();
    expect(api.getSession).not.toHaveBeenCalled();
  });
});

describe('a pane that is closed', () => {
  it('keeps no card, no preview and no timer, also when a result fails later', async () => {
    const posting = deferred();
    const preview = deferred();
    const { controller, api } = await withCard({
      api: { postToolResult: vi.fn(() => posting.promise) },
      host: {
        buildPreview: async (toolName, input) => {
          if (input.slow) await preview.promise;
          return { kind: 'summary', toolName, target: 'A1', description: 'Write' };
        },
      },
    });
    controller.handleEvent(write('tu-2'));
    controller.handleEvent({ ...write('tu-3'), input: { slow: true } });
    await flush();
    const applying = controller.approvals.apply('tu-1');
    await flush();
    expect(api.postToolResult).toHaveBeenCalledTimes(1);
    controller.dispose();
    expect(controller.approvals.getPending()).toHaveLength(0);
    posting.reject(new TypeError('Failed to fetch'));
    preview.resolve();
    await applying;
    await flush();
    expect(controller.approvals.getPending()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(controller.getState().banner).toBeNull();
  });
});
