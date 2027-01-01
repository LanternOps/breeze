import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  class HttpError extends Error {
    constructor(message: string, readonly status: number, readonly body: unknown = null) { super(message); }
  }
  return {
    HttpError,
    streams: [] as any[],
    announce: vi.fn(),
    toast: vi.fn(),
    read: vi.fn(),
    create: vi.fn(),
    interrupt: vi.fn(),
    continue: vi.fn(),
    store: null as any,
    picker: {
      selection: () => null, pending: () => undefined, commit: vi.fn(), hasMenu: () => true, load: vi.fn(async () => true),
      lastLoadFailure: () => null, setSuggested: vi.fn(),
      setContinuation: vi.fn((c: unknown) => { h.picker.continuationRef.current = c; h.picker.continuation = c; }), clearSelection: vi.fn(),
      forgetPref: vi.fn(async () => undefined), reset: vi.fn(), continuation: null as unknown, continuationRef: { current: null as any },
      state: { selection: null },
    },
  };
});

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()), ...(await import('./screenHarness')).hooks,
}));
vi.mock('react-native', async () => ({
  AccessibilityInfo: { announceForAccessibility: h.announce },
  AppState: (await import('./screenHarness')).appState,
  Keyboard: { dismiss: vi.fn() }, KeyboardAvoidingView: 'KeyboardAvoidingView', Platform: { OS: 'ios' },
  ScrollView: 'ScrollView', Text: 'Text', View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@react-navigation/native', async () => ({ useFocusEffect: (await import('./screenHarness')).useFocusEffect }));
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('../../store', async () => {
  const { configureStore } = await import('@reduxjs/toolkit');
  const aiChat = (await import('../../store/aiChatSlice')).default;
  const make = () => configureStore({ reducer: { aiChat, auth: () => ({ user: { name: 'A' } }) } });
  h.store = make();
  return {
    store: { getState: () => h.store.getState() },
    useAppDispatch: () => h.store.dispatch,
    useAppSelector: (select: (s: unknown) => unknown) => select(h.store.getState()),
  };
});
vi.mock('../../components/toast/ToastHost', () => ({ useToast: () => ({ show: h.toast }) }));
vi.mock('../../theme', () => ({ useApprovalTheme: () => ({}), spacing: {}, type: {} }));
vi.mock('../../services/aiChat', () => ({
  AiHttpError: h.HttpError, StreamHttpError: h.HttpError,
  getAiSessionMessages: h.read, createAiSession: h.create, interruptAiSession: h.interrupt,
  streamChat: (opts: any) => {
    const stream = { ...opts, aborted: false };
    h.streams.push(stream);
    return { abort: () => { stream.aborted = true; } };
  },
  abortAiPlan: vi.fn(), continueAiSession: h.continue, decideAiPlan: vi.fn(),
}));
vi.mock('../../store/alertsSlice', () => {
  const unwrappable = () => Object.assign(Promise.resolve(), { unwrap: () => Promise.resolve() });
  return { fetchAlerts: () => unwrappable };
});
vi.mock('../../store/approvalsSlice', () => ({ fetchOne: () => ({ type: 'x' }), setFocus: () => ({ type: 'x' }) }));
vi.mock('../../lib/analytics', () => ({ track: vi.fn() }));
vi.mock('../../lib/errorReporting', () => ({ reportInternalError: vi.fn() }));
vi.mock('./components/ChatHeader', () => ({ ChatHeader: 'ChatHeader' }));
vi.mock('./components/ColdOpenChips', () => ({ ColdOpenChips: 'ColdOpenChips' }));
vi.mock('./components/Composer', () => ({ Composer: 'Composer' }));
vi.mock('./components/UserMessage', () => ({ UnsentMessages: 'UnsentMessages' }));
vi.mock('./components/ContinuationPrompt', () => ({ ContinuationPrompt: 'ContinuationPrompt' }));
vi.mock('./components/ConversationList', () => ({ ConversationList: 'ConversationList' }));
vi.mock('./components/HomeFleetStrip', () => ({ HomeFleetStrip: 'HomeFleetStrip' }));
vi.mock('./components/ModelPicker', () => ({ ModelPicker: 'ModelPicker' }));
vi.mock('./components/SessionsSheet', () => ({ SessionsSheet: 'SessionsSheet' }));
vi.mock('./components/SettingsSheet', () => ({ SettingsSheet: 'SettingsSheet' }));
vi.mock('./useChatModelPicker', () => ({ useChatModelPicker: () => h.picker }));

import { loadHistory, resetChat, unsentRemoved, type ChatMessage, type UnsentMessage } from '../../store/aiChatSlice';
import { HomeScreen } from './HomeScreen';
import { appState, mount } from './screenHarness';

const POLL = 3_000;
type Row = { id: string; role: 'user' | 'assistant' | 'tool_use'; content: string; createdAt: string; toolName?: string; toolUseId?: string };
const waits = (id: string): Row => ({ id, role: 'tool_use', content: '', createdAt: 't', toolName: 'restart', toolUseId: id });
const u = (id: string, content: string): Row => ({ id, role: 'user', content, createdAt: 't' });
const a = (id: string, content: string): Row => ({ id, role: 'assistant', content, createdAt: 't' });
const answers = (...rows: Row[]) => ({ session: { orgId: null }, messages: rows, lastTurnModel: null });
const chat = () => h.store.getState().aiChat;
const texts = () => chat().messages.map((m: ChatMessage) => `${m.role[0]}:${m.content}`);
const unsent = () => (chat().unsent as UnsentMessage[] | undefined)?.map((m) => [m.content, m.state]) ?? [];
const last = <T,>(xs: T[]) => xs[xs.length - 1];
const lost = () => new Error('Network error');

let screen: ReturnType<typeof mount>;
const open = () => { screen = mount(() => HomeScreen(), (changed) => h.store.subscribe(changed)); };
const poll = async () => { await vi.advanceTimersByTimeAsync(POLL); await screen.settle(); };
// The clock moves on: message ids are made from it.
const send = async (text: string) => { vi.advanceTimersByTime(1); screen.props('Composer').onSend(text); await screen.settle(); };
const event = async (ev: unknown) => { last(h.streams).onEvent(ev); await screen.settle(); };
const fail = async (err: Error) => { last(h.streams).onError(err); await screen.settle(); };
const done = async (end = { sawDone: true, stopped: false }) => { last(h.streams).onDone(end); await screen.settle(); };
const retryAnswer = async (i = -1) => {
  vi.advanceTimersByTime(1);
  const row = chat().messages.filter((m: any) => m.failed).at(i);
  void screen.props('ConversationList').onRetry(row.id);
  await screen.settle();
};
const retryUnsent = async () => {
  vi.advanceTimersByTime(1);
  void screen.props('UnsentMessages').onRetry(chat().unsent[0].id);
  await screen.settle();
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  h.streams = [];
  h.picker.continuation = h.picker.continuationRef.current = null;
  h.read.mockReset();
  h.create.mockReset();
  h.continue.mockReset();
  h.interrupt.mockReset().mockResolvedValue({ ok: true });
  for (const m of chat()?.unsent ?? []) h.store.dispatch(unsentRemoved({ id: m.id }));
  h.store.dispatch(resetChat());
  for (const m of chat()?.unsent ?? []) h.store.dispatch(unsentRemoved({ id: m.id }));
  h.store.dispatch(loadHistory({ sessionId: 's1', messages: [] }));
  open();
});
afterEach(() => { screen.unmount(); vi.useRealTimers(); });

describe('a message that did not reach the server (M11 a)', () => {
  it('stays as "Not sent" once the network is back, and Retry sends it once', async () => {
    await send('restart the spooler');
    h.read.mockResolvedValue(answers());
    await fail(lost());
    await poll();
    expect(unsent()).toEqual([['restart the spooler', 'not_sent']]);
    expect(chat().status).toBe('idle');
    expect(h.announce).toHaveBeenCalledWith(expect.stringMatching(/^Not sent/));

    await retryUnsent();
    expect(h.streams).toHaveLength(2);
    expect(last(h.streams)).toMatchObject({ content: 'restart the spooler', retry: false });
    expect(unsent()).toEqual([]);
    expect(texts()).toEqual(['u:restart the spooler', 'a:']);
  });

  it('that turns out to be stored is shown, not sent', async () => {
    await send('help');
    h.read.mockResolvedValue(answers());
    await fail(lost());
    await poll();
    h.read.mockResolvedValue(answers(u('1', 'help'), a('2', 'done')));
    await retryUnsent();
    await poll();
    expect(h.streams).toHaveLength(1);
    expect(unsent()).toEqual([]);
    expect(texts()).toEqual(['u:help', 'a:done']);
  });

  it('while there is no network at all says what it knows, and does not claim more', async () => {
    await send('help');
    h.read.mockRejectedValue(lost());
    await fail(lost());
    expect(unsent()).toEqual([['help', 'unknown']]);
    await retryUnsent();
    expect(h.streams).toHaveLength(1);
    expect(unsent()).toEqual([['help', 'unknown']]);
  });

  it('two taps on Retry send it once', async () => {
    await send('help');
    h.read.mockResolvedValue(answers());
    await fail(lost());
    await poll();
    const { onRetry } = screen.props('UnsentMessages');
    const { id } = chat().unsent[0];
    void onRetry(id);
    void onRetry(id);
    await screen.settle();
    expect(h.streams).toHaveLength(2);
  });
});

describe('the connection broke, the work went on (M11 b)', () => {
  const broken = async () => {
    await send('restart it');
    await event({ type: 'content_delta', delta: 'Working' });
    h.read.mockRejectedValue(lost());
    await done({ sawDone: false, stopped: false });
    expect(last(chat().messages as any[])).toMatchObject({ failed: true });
  };

  it('"Tap to retry" shows the finished answer and sends nothing', async () => {
    await broken();
    h.read.mockResolvedValue(answers(u('1', 'restart it'), a('2', 'Restarted.')));
    await retryAnswer();
    await poll();
    expect(h.streams).toHaveLength(1);
    expect(texts()).toEqual(['u:restart it', 'a:Restarted.']);
    expect(chat()).toMatchObject({ status: 'idle', error: null });
  });

  it('"Tap to retry" runs a stored message without an answer again, with the flag for it', async () => {
    await broken();
    h.read.mockResolvedValue(answers(u('1', 'restart it')));
    await retryAnswer();
    expect(h.streams).toHaveLength(2);
    expect(last(h.streams)).toMatchObject({ content: 'restart it', retry: true });
    expect(chat().messages.filter((m: ChatMessage) => m.role === 'user')).toHaveLength(1);
  });

  it('two taps on "Tap to retry" run it once', async () => {
    await broken();
    h.read.mockResolvedValue(answers(u('1', 'restart it')));
    const row = last(chat().messages as any[]);
    const { onRetry } = screen.props('ConversationList');
    void onRetry(row.id);
    void onRetry(row.id);
    await screen.settle();
    expect(h.streams).toHaveLength(2);
  });
});

describe('an answer that waits for an approval', () => {
  it('"Tap to retry" follows it to its end and never runs the request again', async () => {
    await send('restart it');
    await event({ type: 'content_delta', delta: 'I restart it.' });
    h.read.mockRejectedValue(lost());
    await done({ sawDone: false, stopped: false });
    h.read.mockResolvedValue(answers(u('1', 'restart it'), a('2', 'I restart it.'), waits('t1')));
    await retryAnswer();
    await poll();
    await poll();
    expect(h.streams).toHaveLength(1);
    expect(chat().status).toBe('streaming');
    h.read.mockResolvedValue(answers(u('1', 'restart it'), a('2', 'I restart it.'), a('3', 'Restarted.')));
    await poll();
    await poll();
    expect(h.streams).toHaveLength(1);
    expect(chat().status).toBe('idle');
    expect(texts().at(-1)).toBe('a:Restarted.');
  });
});

describe('a second run whose connection breaks too', () => {
  const half = answers(u('1', 'restart it'), a('2', 'half'));
  const rerun = async () => {
    await send('restart it');
    await event({ type: 'content_delta', delta: 'half' });
    await event({ type: 'error', message: 'The model took too long.', code: 'timeout' });
    await done();
    h.read.mockResolvedValue(half);
    await retryAnswer();
    expect(last(h.streams)).toMatchObject({ retry: true });
  };

  it('before its first event: the next Retry shows what it did, and does not run it a third time', async () => {
    await rerun();
    await fail(lost());
    await poll();
    expect(last(chat().messages as any[])).toMatchObject({ content: 'half', failed: true });
    h.read.mockResolvedValue(answers(u('1', 'restart it'), a('2', 'half'), a('3', 'Restarted.')));
    await retryAnswer();
    await poll();
    expect(h.streams).toHaveLength(2);
    expect(texts()).toEqual(['u:restart it', 'a:half', 'a:Restarted.']);
  });

  it('after its first event: the old answer does not pass for the new one', async () => {
    await rerun();
    await event({ type: 'message_start' });
    appState.go('background');
    appState.go('active');
    await screen.settle();
    await poll();
    await poll();
    expect(chat().status).toBe('streaming');
    h.read.mockResolvedValue(answers(u('1', 'restart it'), a('2', 'half'), a('3', 'Restarted.')));
    await poll();
    await poll();
    expect(chat().status).toBe('idle');
    expect(texts()).toEqual(['u:restart it', 'a:half', 'a:Restarted.']);
  });

  it('in a conversation that is over offers the message for a new chat', async () => {
    await rerun();
    await fail(new h.HttpError('x', 410, { code: 'session_expired' }));
    expect(chat().unsent).toMatchObject([{ content: 'restart it', needsNewChat: true }]);
    expect(texts()).toEqual(['u:restart it', 'a:half']);
  });
});

describe('a model switch that cannot continue the conversation', () => {
  const required = {
    error: 'switch', code: 'continuation_required', reason: 'cross_connection', recoverable: true,
    target: { offeringId: '7c9e6679-7425-40de-944b-e07fc1f90ae7', displayName: 'Other' },
  };
  const park = async () => {
    await send('help');
    await fail(new h.HttpError('switch', 409, required));
    expect(screen.has('ContinuationPrompt')).toBe(true);
  };

  it('keeps the message whatever happens to the prompt', async () => {
    await park();
    expect(unsent()).toEqual([['help', 'not_sent']]);
    screen.props('ChatHeader').onNewChat();
    await screen.settle();
    expect(chat().unsent).toMatchObject([{ content: 'help', sessionId: 's1' }]);
  });

  it('Retry answers the prompt too: nothing is left that could send the message again', async () => {
    await park();
    await retryUnsent();
    expect(screen.has('ContinuationPrompt')).toBe(false);
    await event({ type: 'content_delta', delta: 'ok' });
    await done();
    expect(h.streams.map((s) => s.content)).toEqual(['help', 'help']);
  });

  it('"Tap to retry" on a second run answers the prompt too', async () => {
    await send('help');
    await event({ type: 'error', message: 'The model took too long.', code: 'timeout' });
    await done();
    h.read.mockResolvedValue(answers(u('1', 'help')));
    await retryAnswer();
    await fail(new h.HttpError('switch', 409, required));
    expect(screen.has('ContinuationPrompt')).toBe(true);
    await retryAnswer();
    expect(h.streams).toHaveLength(3);
    expect(screen.has('ContinuationPrompt')).toBe(false);
  });

  it('Retry while "Continue" is on its way sends nothing: the new chat carries the message, once', async () => {
    await park();
    let answer!: (v: unknown) => void;
    h.continue.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    void screen.props('ContinuationPrompt').onContinue();
    await retryUnsent();
    expect(h.streams).toHaveLength(1);
    h.read.mockResolvedValue(answers());
    answer({ ok: true, sessionId: 's2' });
    await screen.settle();
    expect(h.streams.map((s) => [s.sessionId, s.content])).toEqual([['s1', 'help'], ['s2', 'help']]);
    expect(unsent()).toEqual([]);
  });

  it('"Continue" while Retry still reads sends nothing more', async () => {
    await send('help');
    await event({ type: 'error', message: 'The model took too long.', code: 'timeout' });
    await done();
    h.read.mockResolvedValue(answers(u('1', 'help')));
    await retryAnswer();
    await fail(new h.HttpError('switch', 409, required));
    let read!: (v: unknown) => void;
    h.read.mockReturnValueOnce(new Promise((r) => { read = r; }));
    await retryAnswer();
    void screen.props('ContinuationPrompt').onContinue();
    await screen.settle();
    expect(h.continue).not.toHaveBeenCalled();
    read(answers(u('1', 'help')));
    await screen.settle();
    expect(h.streams).toHaveLength(3);
  });

  it('"Keep" while another answer is written loses nothing, and later sends it once', async () => {
    await park();
    await send('other');
    screen.props('ContinuationPrompt').onKeep();
    await screen.settle();
    expect(unsent()).toEqual([['help', 'not_sent']]);
    await event({ type: 'content_delta', delta: 'ok' });
    await done();
    screen.props('ContinuationPrompt').onKeep();
    await screen.settle();
    expect(h.streams.map((s) => s.content)).toEqual(['help', 'other', 'help']);
    expect(unsent()).toEqual([]);
    expect(screen.has('ContinuationPrompt')).toBe(false);
  });

  it('"Keep" on a second run runs the stored message, with no second copy', async () => {
    await send('help');
    await event({ type: 'content_delta', delta: 'half' });
    await event({ type: 'error', message: 'The model took too long.', code: 'timeout' });
    await done();
    h.read.mockResolvedValue(answers(u('1', 'help'), a('2', 'half')));
    await retryAnswer();
    await fail(new h.HttpError('switch', 409, required));
    screen.props('ContinuationPrompt').onKeep();
    await screen.settle();
    expect(h.streams).toHaveLength(3);
    expect(last(h.streams)).toMatchObject({ content: 'help', retry: true });
  });
});

describe('another conversation opened from Systems', () => {
  const openOther = async () => {
    h.store.dispatch(loadHistory({ sessionId: 'b', messages: [] }));
    await screen.settle();
  };

  it('while a new chat is being started: the message is not sent into it', async () => {
    h.store.dispatch(resetChat());
    await screen.settle();
    let created!: (v: unknown) => void;
    h.create.mockReturnValueOnce(new Promise((r) => { created = r; }));
    await send('help');
    await openOther();
    created({ id: 's2', orgId: null });
    await screen.settle();
    expect(h.streams).toHaveLength(0);
    expect(chat().sessionId).toBe('b');
    expect(chat().unsent).toMatchObject([{ content: 'help', state: 'not_sent' }]);
  });

  it('while an answer is written: the answer does not appear there', async () => {
    await send('help');
    await openOther();
    await event({ type: 'content_delta', delta: 'x' });
    await done();
    expect(chat()).toMatchObject({ sessionId: 'b', messages: [], status: 'idle' });
    expect(chat().unsent).toMatchObject([{ content: 'help', sessionId: 's1', verify: true }]);
  });
});

describe('a conversation that cannot be started (M11 c)', () => {
  it('keeps the text with a retry', async () => {
    h.store.dispatch(resetChat());
    await screen.settle();
    h.create.mockRejectedValueOnce(new h.HttpError('HTTP 500', 500));
    await send('help');
    expect(unsent()).toEqual([['help', 'not_sent']]);
    expect(screen.props('UnsentMessages').messages).toHaveLength(1);

    h.create.mockResolvedValueOnce({ id: 's2', orgId: null });
    await retryUnsent();
    expect(last(h.streams)).toMatchObject({ sessionId: 's2', content: 'help' });
    expect(unsent()).toEqual([]);
  });
});

describe('Retry on an older answer (M11 d)', () => {
  it('sends the question of that answer, and a second tap finds nothing left to send', async () => {
    await send('first');
    await event({ type: 'error', message: 'The model is not available.', code: 'provider_error' });
    await done();
    await send('second');
    await event({ type: 'content_delta', delta: 'ok' });
    await done();
    h.read.mockResolvedValue(answers(u('1', 'first'), u('2', 'second'), a('3', 'ok')));
    await retryAnswer(0);
    expect(h.streams).toHaveLength(3);
    expect(last(h.streams).content).toBe('first');
    expect(chat().messages.filter((m: any) => m.failed)).toEqual([]);
  });
});

describe('History (M11 e)', () => {
  it('two quick taps open the last one, whichever arrives last', async () => {
    const waiting = new Map<string, (v: unknown) => void>();
    h.read.mockImplementation((sid: string) => new Promise((resolve) => waiting.set(sid, resolve)));
    const { onSelect } = screen.props('SessionsSheet');
    void onSelect('first');
    void onSelect('second');
    waiting.get('second')!(answers(u('1', 'of second')));
    await screen.settle();
    waiting.get('first')!(answers(u('2', 'of first')));
    await screen.settle();
    expect(chat().sessionId).toBe('second');
    expect(texts()).toEqual(['u:of second']);
  });

  it('a conversation that does not load leaves the running answer alone', async () => {
    await send('help');
    h.read.mockRejectedValue(lost());
    void screen.props('SessionsSheet').onSelect('other');
    await screen.settle();
    expect(h.streams[0].aborted).toBe(false);
    expect(chat()).toMatchObject({ sessionId: 's1', status: 'streaming' });
    // The toast speaks by itself: a second announcement would say it twice.
    expect(h.toast).toHaveBeenCalledWith({ kind: 'error', text: 'Could not load that conversation.' });
    expect(h.announce).not.toHaveBeenCalled();
  });
});

describe('Stop (M20)', () => {
  it('asks the server once, keeps what was written and takes the button away', async () => {
    expect(screen.props('Composer').onStop).toBeUndefined();
    await send('help');
    await event({ type: 'content_delta', delta: 'half an answer' });
    let answer!: (v: unknown) => void;
    h.interrupt.mockReturnValue(new Promise((r) => { answer = r; }));
    screen.props('Composer').onStop();
    expect(screen.props('Composer').stopping).toBe(true);
    answer({ ok: true });
    await done({ sawDone: true, stopped: true });
    expect(h.interrupt.mock.calls).toEqual([['s1']]);
    expect(texts()).toEqual(['u:help', 'a:half an answer']);
    expect(chat()).toMatchObject({ status: 'idle', error: null });
    expect(screen.props('Composer')).toMatchObject({ onStop: undefined, stopping: false });
  });

  it('pressed before the server has started asks again at the first event', async () => {
    await send('help');
    h.interrupt.mockResolvedValueOnce({ ok: false, status: 409, error: '' });
    screen.props('Composer').onStop();
    await screen.settle();
    expect(screen.props('Composer').stopping).toBe(true);
    await event({ type: 'message_start' });
    expect(h.interrupt).toHaveBeenCalledTimes(2);
  });

  it('that fails says so, and can be pressed again', async () => {
    await send('help');
    await event({ type: 'content_delta', delta: 'x' });
    h.interrupt.mockResolvedValueOnce({ ok: false, status: 0, error: '' });
    screen.props('Composer').onStop();
    await screen.settle();
    expect(h.toast).toHaveBeenCalledWith({ kind: 'error', text: 'Could not stop the answer. Try again.' });
    expect(h.announce).not.toHaveBeenCalled();
    expect(screen.props('Composer').stopping).toBe(false);
  });

  it('a new message while an answer is written does not cut it off', async () => {
    await send('help');
    await send('stop');
    expect(h.streams).toHaveLength(1);
    expect(h.streams[0].aborted).toBe(false);
  });
});

describe('an error with a reason (M20)', () => {
  it('is not replaced by "No reply."', async () => {
    await send('help');
    await event({ type: 'error', message: 'Monthly AI budget used up.', code: 'budget_exceeded' });
    await done();
    expect(chat().error).toBe('Monthly AI budget used up.');
    expect(screen.text()).toContain('Monthly AI budget used up.');
    expect(h.announce).toHaveBeenCalledWith('Monthly AI budget used up.');
  });

  it('a refused message keeps its text and the reason', async () => {
    await send('help');
    await fail(new h.HttpError('x', 402, { error: 'Monthly AI budget used up.' }));
    expect(chat().unsent).toMatchObject([{ content: 'help', reason: 'Monthly AI budget used up.' }]);
  });

  it('a conversation that is over offers a new chat for the same message', async () => {
    await send('help');
    await fail(new h.HttpError('x', 410, { error: 'Session expired', code: 'session_expired' }));
    expect(chat().unsent).toMatchObject([{ content: 'help', needsNewChat: true }]);
    h.create.mockResolvedValueOnce({ id: 's2', orgId: null });
    await retryUnsent();
    expect(last(h.streams)).toMatchObject({ sessionId: 's2', content: 'help' });
    expect(unsent()).toEqual([]);
  });
});

describe('coming back from the background', () => {
  it('reads the conversation in place of the silent stream', async () => {
    await send('help');
    await event({ type: 'content_delta', delta: 'hal' });
    h.read.mockResolvedValue(answers(u('1', 'help'), a('2', 'half and whole')));
    appState.go('background');
    appState.go('active');
    await screen.settle();
    await poll();
    expect(h.streams).toHaveLength(1);
    expect(h.streams[0].aborted).toBe(true);
    expect(texts()).toEqual(['u:help', 'a:half and whole']);
    expect(chat().status).toBe('idle');
  });
});
