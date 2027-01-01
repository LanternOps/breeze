import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { AuthBlockedError, InvalidEntraTokenError } from '../auth/session';
import type { ChatController } from './chatController';
import { errorSentence } from './chatErrors';
import { completed, historyOf, historyRow, setup, texts } from './chatTestStubs';

const refusedWith = async (err: unknown) => {
  const { controller } = setup({ api: { sendMessage: vi.fn(async () => { throw err; }) } });
  await controller.send('q');
  return controller.getState().banner?.text ?? '';
};

describe('a refusal is a sentence', () => {
  it('shows the sentence of Breeze without a wrapping', async () => {
    const sentence = 'Daily AI budget for your organization has been reached ($5.00). Try again tomorrow or contact your IT provider.';
    expect(await refusedWith(new ApiError(402, sentence))).toBe(sentence);
  });

  it('prefers the sentence that comes beside a code', async () => {
    const err = Object.assign(new ApiError(400, 'dlp_blocked'), { sentence: 'Your message was blocked (card numbers).' });
    expect(await refusedWith(err)).toBe('Your message was blocked (card numbers).');
  });

  it('turns the raw date into a local time', async () => {
    const at = '2026-06-13T17:30:05.123Z';
    const text = await refusedWith(new ApiError(429, `You are sending messages too quickly. Try again at ${at}.`));
    expect(text).not.toContain('T17:30');
    expect(text).toContain(new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }));
  });

  it.each(['dlp_blocked', 'ai_unavailable', 'user_not_permitted', 'http_500', 'something_new'])(
    'never shows the bare code %s', async (code) => {
      const text = await refusedWith(new ApiError(500, code));
      expect(text).not.toContain(code);
      expect(text).toMatch(/^[A-Z].*\.$/);
    },
  );

  it.each([
    new AuthBlockedError('retryable', 'http_503'),
    new AuthBlockedError('disabled', 'disabled'),
    new InvalidEntraTokenError(),
    new ApiError(401, 'no_session'),
    new ApiError(401, 'unauthorized'),
  ])('a screen over the pane says it, so the pane itself stays silent: %s', async (err) => {
    expect(await refusedWith(err)).toBe('');
    // The sentence is there for the places that have no screen over them.
    expect(errorSentence(err)).toMatch(/^[A-Z].*\.$/);
    expect(errorSentence(err)).not.toMatch(/blocked|token|reload|no_session|http_/i);
  });

  it('a person without access is not told to sign in again', () => {
    expect(errorSentence(new AuthBlockedError('disabled', 'disabled'))).toMatch(/turned off.*IT provider/);
  });

  it.each([
    ['a flag', (c: ChatController) => c.flagConversation()],
    ['"Try again" that first looks at the history', async (c: ChatController) => {
      await c.retry(c.getState().thread.find((m) => m.kind === 'user')!.id);
    }],
  ])('%s without a sign-in leaves no banner that outlives the screen', async (_name, act) => {
    const { api, controller } = setup({ api: { flagSession: vi.fn(async () => Promise.reject(new ApiError(401, 'no_session'))) } });
    vi.mocked(api.sendMessage).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await controller.send('q');
    controller.dismissBanner();
    vi.mocked(api.getSession).mockRejectedValue(new ApiError(401, 'no_session'));
    await act(controller);
    expect(controller.getState()).toMatchObject({ busy: false, banner: null });
  });

  it.each([
    new ApiError(400, 'workbookContext.address: Too big: expected string to have <=100 characters'),
    new ApiError(400, 'Unrecognized key: "x"'),
    new Error('No active session for tool result'),
  ])('never shows the words of a check: %s', async (err) => {
    const text = await refusedWith(err);
    expect(text).not.toMatch(/Too big|Unrecognized|active session/);
    expect(text).toMatch(/^[A-Z].*\.$/);
  });

  // As the request layer builds them: it puts every `error` with a space into `sentence`.
  it.each([
    [400, 'workbookContext.address: Too big: expected string to have <=100 characters'],
    [400, 'Unrecognized key: "x"'],
    [500, 'Internal Server Error'],
    [500, 'Internal server error'],
    [503, 'Service Unavailable'],
    [502, 'Cannot read properties of undefined'],
  ])('never shows raw words that came without a code: %s %s', async (status, words) => {
    const text = await refusedWith(new ApiError(status, words, words));
    expect(text).not.toContain(words);
    expect(text).toMatch(/^[A-Z].*\.$/);
  });

  it('shows the sentence that comes beside a code, also of a 5xx', async () => {
    const sentence = 'The assistant is being updated. Try again at 10:00.';
    expect(await refusedWith(new ApiError(503, 'ai_unavailable', sentence))).toBe(sentence);
    // …and no raw words beside one.
    expect(await refusedWith(new ApiError(400, 'invalid_request', 'content: Too small: expected string'))).not.toContain('Too small');
  });

  it('a lost connection is told as one', async () => {
    const text = await refusedWith(new TypeError('Failed to fetch'));
    expect(text).not.toContain('fetch');
    expect(text).toMatch(/connection/i);
  });

  it('keeps the exact sentence of the event when the answer only has the code', async () => {
    const pane = setup();
    vi.mocked(pane.api.sendMessage).mockImplementationOnce(async () => {
      pane.controller.handleEvent({ type: 'session_error', message: 'Your message was blocked (card numbers).' });
      throw new ApiError(400, 'dlp_blocked');
    });
    await pane.controller.send('q');
    expect(pane.controller.getState().banner?.text).toBe('Your message was blocked (card numbers).');
  });
});

describe('one row for each action', () => {
  const pair = (id: string, output: unknown, extra = {}) => [
    historyRow('tool_use', { toolName: 'write_range', toolUseId: id }),
    historyRow('tool_result', { toolName: 'write_range', toolUseId: id, toolOutput: output, ...extra }),
  ];

  it('joins request and result, and calls only what Breeze says was made "done"', async () => {
    const { controller } = setup({
      api: {
        getSession: vi.fn(async () => historyOf([
          historyRow('user', { content: 'q' }),
          ...pair('t1', { written: true }),
          ...pair('t2', { error: 'The user rejected this action' }),
          ...pair('t3', { error: 'x' }, { toolStatus: 'rejected' }),
          ...pair('t4', { error: 'x' }, { toolStatus: 'failed' }),
          ...pair('t5', { error: 'x' }, { toolStatus: 'timed_out' }),
          ...pair('t6', { written: true }, { toolStatus: null }),
          ...pair('t7', { error: 'x' }, { toolStatus: null }),
          historyRow('assistant', { content: 'done' }),
        ])),
      },
    });
    await controller.resumeSession('past-1');
    expect(texts(controller.getState().thread)).toEqual([
      'q', '[write_range:unknown]', '[write_range:unknown]', '[write_range:rejected]', '[write_range:error]',
      '[write_range:timeout]', '[write_range:unknown]', '[write_range:unknown]', 'done',
    ]);
  });

  it('a result that comes after the history was read changes the row, it does not add one', async () => {
    const { controller } = setup({
      api: {
        getSession: vi.fn(async () => historyOf([
          historyRow('user', { content: 'q' }),
          historyRow('tool_use', { toolName: 'write_range', toolUseId: 't1' }),
        ])),
      },
    });
    await controller.resumeSession('past-1');
    expect(texts(controller.getState().thread)).toEqual(['q', '[write_range:open]']);
    controller.handleEvent(completed('t1', 'rejected'));
    expect(texts(controller.getState().thread)).toEqual(['q', '[write_range:rejected]']);
  });
});

describe('what went with the question', () => {
  const sentOf = (pane: ReturnType<typeof setup>) => {
    const first = pane.controller.getState().thread[0]!;
    return first.kind === 'user' ? first.sent : undefined;
  };

  it('keeps the address, and the cells themselves only go to Breeze', async () => {
    const context = { kind: 'selection' as const, address: 'Sheet1!A1:C20', sheetName: 'Sheet1', cells: [[1]] };
    const pane = setup({ host: { captureContext: async () => context } });
    await pane.controller.send('q');
    expect(sentOf(pane)).toEqual({ what: 'content', kind: 'selection', address: 'Sheet1!A1:C20', sheetName: 'Sheet1' });
    expect(pane.api.sendMessage).toHaveBeenCalledWith('sess-1', { content: 'q', workbookContext: context });
  });

  it('notes a range that was too large, and does not send the note', async () => {
    const pane = setup({
      host: { captureContext: async () => ({ kind: 'selection', address: 'A1:Z900', tooLarge: true }) },
    });
    await pane.controller.send('q');
    expect(sentOf(pane)).toMatchObject({ what: 'address_only', address: 'A1:Z900' });
    expect(pane.api.sendMessage).toHaveBeenCalledWith('sess-1', {
      content: 'q', workbookContext: { kind: 'selection', address: 'A1:Z900' },
    });
  });

  it('notes a document that could not be read', async () => {
    const pane = setup({ host: { captureContext: async () => { throw new Error('busy'); } } });
    await pane.controller.send('q');
    expect(sentOf(pane)).toMatchObject({ what: 'unreadable' });
    expect(pane.api.sendMessage).toHaveBeenCalledWith('sess-1', { content: 'q' });
  });

  it('notes that nothing was chosen, and that the chosen text was empty', async () => {
    const none = setup({ host: { captureContext: async (kind) => ({ kind }) } });
    none.controller.setContextKind('none');
    await none.controller.send('q');
    expect(sentOf(none)).toMatchObject({ what: 'nothing' });
    const empty = setup({ host: { captureContext: async () => ({ kind: 'selection', text: '' }) } });
    await empty.controller.send('q');
    expect(sentOf(empty)).toMatchObject({ what: 'empty' });
  });

  it('reads it back from the history', async () => {
    const block = { type: 'workbook_context', kind: 'sheet', address: 'S!A1:B2', sheetName: 'S', cells: null, text: null };
    const pane = setup({
      api: {
        getSession: vi.fn(async () => historyOf([
          historyRow('user', { content: 'q', contentBlocks: [block] }),
          historyRow('assistant', { content: 'a' }),
        ])),
      },
    });
    await pane.controller.resumeSession('past-1');
    expect(sentOf(pane)).toEqual({ what: 'address_only', kind: 'sheet', address: 'S!A1:B2', sheetName: 'S' });
  });
});
