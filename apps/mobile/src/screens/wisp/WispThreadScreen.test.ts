import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  class HttpError extends Error {
    constructor(message: string, readonly status: number, readonly body: unknown = null) { super(message); }
  }
  return {
    HttpError, streams: [] as any[], announce: vi.fn(), read: vi.fn(), create: vi.fn(), pause: vi.fn(),
    setOptions: vi.fn(), report: vi.fn(), toast: vi.fn(),
  };
});

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()), ...(await import('../chat/screenHarness')).hooks,
}));
vi.mock('react-native', async () => ({
  AccessibilityInfo: { announceForAccessibility: h.announce },
  AppState: (await import('../chat/screenHarness')).appState,
  ActivityIndicator: 'ActivityIndicator', KeyboardAvoidingView: 'KeyboardAvoidingView', Platform: { OS: 'ios' },
  Pressable: 'Pressable', RefreshControl: 'RefreshControl', ScrollView: 'ScrollView', Text: 'Text', View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@react-navigation/native', async () => ({
  useFocusEffect: (await import('../chat/screenHarness')).useFocusEffect,
}));
vi.mock('../../components/toast/ToastHost', () => {
  const toast = { show: h.toast };
  return { useToast: () => toast };
});
vi.mock('../../lib/errorReporting', () => ({ safeReportInternalError: h.report }));
vi.mock('../../navigation/navigationRef', () => ({ navigateToTicket: vi.fn() }));
vi.mock('../../services/aiChat', () => ({
  StreamHttpError: h.HttpError, createAiSession: h.create, getAiSessionMessages: h.read,
  streamChat: (opts: any) => {
    const stream = { ...opts, aborted: false };
    h.streams.push(stream);
    return { abort: () => { stream.aborted = true; } };
  },
}));
vi.mock('../../services/wisp', () => ({
  dismissWispConcern: vi.fn(), pauseWispGrant: h.pause, resumeWispGrant: vi.fn(),
  sendWispConcernFeedback: vi.fn(), snoozeWispConcern: vi.fn(),
  getWispActivity: async () => ({ items: [], nextCursor: null, current: null }),
  getWispHome: async () => { throw Object.assign(new Error('dark'), { status: 404 }); },
  listWispConcerns: async () => [],
  getWispThread: async () => ({
    id: 't1', grantId: 'g1', summary: 'Hello.', summaryUpdatedAt: null,
    grant: {
      id: 'g1', status: 'active', orgId: 'o1', expiresAt: '', pausedReason: null,
      budgetCentsPerDay: null, spentTodayCents: null, budgetResetsAt: null,
    },
  }),
}));
vi.mock('../../store', () => {
  const dispatch = vi.fn();
  return { store: { getState: () => ({ approvals: { pending: [] } }) }, useAppDispatch: () => dispatch };
});
vi.mock('../../store/approvalsSlice', () => ({ fetchOne: vi.fn(), refreshPending: vi.fn(), setFocus: vi.fn() }));
vi.mock('../../theme', () => ({ useApprovalTheme: () => ({}), radii: {}, spacing: {}, type: {} }));
vi.mock('../chat/components/Composer', () => ({ Composer: 'Composer' }));
vi.mock('../chat/components/ConversationList', () => ({ ConversationList: 'ConversationList' }));
vi.mock('../chat/components/UserMessage', () => ({ UnsentMessages: 'UnsentMessages' }));
vi.mock('./WispConcernSheet', () => ({ WispConcernSheet: 'WispConcernSheet' }));
vi.mock('./WispHomePanels', () => ({
  WispActivityTimeline: 'WispActivityTimeline', WispBriefCard: 'WispBriefCard', WispLinksList: 'WispLinksList',
}));

import type { ChatMessage, UnsentMessage } from '../../store/aiChatSlice';
import { appState, mount, textOf } from '../chat/screenHarness';
import { WispThreadScreen } from './WispThreadScreen';

let screen: ReturnType<typeof mount>;
const last = <T,>(xs: T[]) => xs[xs.length - 1];
const rows = (): any[] => (screen.has('ConversationList') ? screen.props('ConversationList').messages : []);
const texts = () => rows().map((m: ChatMessage) => `${m.role[0]}:${m.content}`);
const unsent = (): UnsentMessage[] => (screen.has('UnsentMessages') ? screen.props('UnsentMessages').messages : []);
const errorLine = () => textOf(screen.find((n) => n.props.testID === 'wisp-thread-error'));
const send = async (text: string) => {
  vi.advanceTimersByTime(1);
  screen.props('Composer').onSend(text);
  await screen.settle();
};
const event = async (ev: unknown) => { last(h.streams).onEvent(ev); await screen.settle(); };
const fail = async (err: Error) => { last(h.streams).onError(err); await screen.settle(); };
const done = async (end = { sawDone: true, stopped: false }) => { last(h.streams).onDone(end); await screen.settle(); };
const retry = async () => {
  vi.advanceTimersByTime(1);
  screen.props('ConversationList').onRetry(rows().find((m) => m.failed).id);
  await screen.settle();
};
const retryUnsent = async () => {
  vi.advanceTimersByTime(1);
  void screen.props('UnsentMessages').onRetry(unsent()[0].id);
  await screen.settle();
};
const poll = async () => { await vi.advanceTimersByTimeAsync(3_000); await screen.settle(); };
const answers = (...messages: [string, 'user' | 'assistant' | 'tool_use', string][]) => ({
  messages: messages.map(([id, role, content]) => ({
    id, role, content, createdAt: 't', ...(role === 'tool_use' ? { toolName: 'restart', toolUseId: id } : {}),
  })),
  lastTurnModel: null,
});
const expired = () => new h.HttpError('x', 410, { error: 'Session expired', code: 'session_expired' });

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  h.streams = [];
  let n = 0;
  h.create.mockReset().mockImplementation(async () => ({ id: `s${++n}` }));
  h.read.mockReset();
  const props = { route: { params: { threadId: 't1', grantId: 'g1' } }, navigation: { setOptions: h.setOptions } };
  screen = mount(() => WispThreadScreen(props as never));
  await screen.settle();
});
afterEach(() => { screen.unmount(); vi.useRealTimers(); });

describe('a conversation the server has ended (M24)', () => {
  const idleForHours = async () => {
    await send('first');
    await event({ type: 'content_delta', delta: 'ok' });
    await done();
  };

  it('goes on in a new one with the same reply, once', async () => {
    await idleForHours();
    await send('second');
    expect(last(h.streams).sessionId).toBe('s1');
    await fail(expired());
    expect(h.streams).toHaveLength(3);
    expect(last(h.streams)).toMatchObject({ sessionId: 's2', content: 'second' });
    expect(texts()).toEqual(['u:first', 'a:ok', 'u:second', 'a:']);
    expect(unsent()).toEqual([]);
    await event({ type: 'content_delta', delta: 'here' });
    await done();
    await send('third');
    expect(last(h.streams).sessionId).toBe('s2');
  });

  it('does not go round in circles when the new one is refused too', async () => {
    await idleForHours();
    await send('second');
    await fail(expired());
    await fail(expired());
    expect(h.streams).toHaveLength(3);
    expect(unsent()).toMatchObject([{ content: 'second', state: 'not_sent' }]);
  });

  it('keeps the reply when Wisp was paused meanwhile', async () => {
    await idleForHours();
    await send('second');
    h.pause.mockResolvedValue({ status: 'paused', pausedReason: null });
    last(h.setOptions.mock.calls)[0].headerRight().props.onPress();
    await screen.settle();
    await fail(expired());
    expect(unsent()).toMatchObject([{ content: 'second', state: 'not_sent' }]);
    await retryUnsent();
    expect(unsent()).toMatchObject([{ content: 'second' }]);
    expect(h.streams).toHaveLength(2);
  });
});

describe('a failure is seen and can be retried (M24)', () => {
  it('a refusal shows the reason next to the reply', async () => {
    await send('hi');
    await fail(new h.HttpError('x', 402, { error: 'Monthly AI budget used up.' }));
    expect(unsent()).toMatchObject([{ content: 'hi', reason: 'Monthly AI budget used up.' }]);
    expect(h.announce).toHaveBeenCalledWith('Not sent. Monthly AI budget used up.');
    await retryUnsent();
    expect(h.streams).toHaveLength(2);
    expect(texts()).toEqual(['u:hi', 'a:']);
  });

  it('a conversation that cannot be started keeps the reply', async () => {
    h.create.mockReset().mockRejectedValueOnce(new Error('HTTP 500')).mockResolvedValueOnce({ id: 's9' });
    await send('hi');
    expect(unsent()).toMatchObject([{ content: 'hi', state: 'not_sent' }]);
    await retryUnsent();
    expect(last(h.streams)).toMatchObject({ sessionId: 's9', content: 'hi' });
  });

  it('an error in the middle of an answer is drawn, and Retry runs the reply again', async () => {
    await send('hi');
    await event({ type: 'content_delta', delta: 'half' });
    await event({ type: 'error', message: 'The model took too long.', code: 'timeout' });
    await done();
    expect(errorLine()).toBe('The model took too long.');
    h.read.mockResolvedValue(answers(['1', 'user', 'hi'], ['2', 'assistant', 'half']));
    await retry();
    expect(h.streams).toHaveLength(2);
    expect(last(h.streams)).toMatchObject({ sessionId: 's1', content: 'hi', retry: true });
    expect(texts()).toEqual(['u:hi', 'a:half', 'a:']);
    expect(errorLine()).toBe('');
  });

  it('an answer that was finished without the phone is shown, not asked for again', async () => {
    await send('hi');
    await event({ type: 'content_delta', delta: 'half' });
    await done({ sawDone: false, stopped: false });
    expect(errorLine()).toBe('The connection was lost. Tap to retry.');
    h.read.mockResolvedValue(answers(['1', 'user', 'hi'], ['2', 'assistant', 'half and whole']));
    await retry();
    await poll();
    expect(h.streams).toHaveLength(1);
    expect(texts()).toEqual(['u:hi', 'a:half and whole']);
  });

  it('a reply lost on the way is checked before it goes out again', async () => {
    await send('hi');
    await fail(new Error('Network error'));
    expect(unsent()).toMatchObject([{ content: 'hi', state: 'unknown' }]);
    h.read.mockResolvedValue(answers(['1', 'user', 'hi'], ['2', 'assistant', 'hello']));
    await retryUnsent();
    await poll();
    expect(h.streams).toHaveLength(1);
    expect(unsent()).toEqual([]);
    expect(texts()).toEqual(['u:hi', 'a:hello']);
  });

  it('an answer that Wisp is still writing is followed to its end', async () => {
    await send('hi');
    await event({ type: 'content_delta', delta: 'half' });
    await done({ sawDone: false, stopped: false });
    h.read.mockResolvedValue(answers(['1', 'user', 'hi'], ['2', 'assistant', 'First I look.']));
    await retry();
    expect(screen.props('Composer').disabled).toBe(true);
    h.read.mockResolvedValue(answers(['1', 'user', 'hi'], ['2', 'assistant', 'First I look.'], ['3', 'assistant', 'Done.']));
    await poll();
    await poll();
    expect(texts()).toEqual(['u:hi', 'a:First I look.', 'a:Done.']);
    expect(last(rows())).toMatchObject({ isStreaming: false });
    expect(screen.props('Composer').disabled).toBe(false);
  });

  describe('an answer that waits for an approval', () => {
    const waiting = answers(['1', 'user', 'hi'], ['2', 'assistant', 'I restart it.'], ['t1', 'tool_use', '']);
    const comeBack = async () => {
      await send('hi');
      await event({ type: 'content_delta', delta: 'I restart it.' });
      appState.go('background');
      appState.go('active');
      await screen.settle();
      h.read.mockResolvedValue(waiting);
      await retry();
    };

    it('is followed after the background, never run again', async () => {
      await comeBack();
      // The server waits five minutes for an approval.
      for (let i = 0; i < 60; i++) await poll();
      expect(h.streams).toHaveLength(1);
      expect(screen.props('Composer').disabled).toBe(true);
      h.read.mockResolvedValue(answers(['1', 'user', 'hi'], ['2', 'assistant', 'I restart it.'], ['3', 'assistant', 'Done.']));
      await poll();
      await poll();
      expect(h.streams).toHaveLength(1);
      expect(texts().at(-1)).toBe('a:Done.');
      expect(screen.props('Composer').disabled).toBe(false);
    });

    it('that never ends says so, and another Retry looks again', async () => {
      await comeBack();
      for (let i = 0; i < 101; i++) await poll();
      expect(errorLine()).toBe('Lost track of this reply. Tap to retry.');
      expect(screen.props('Composer').disabled).toBe(false);
      await retry();
      expect(h.streams).toHaveLength(1);
    });
  });

  describe('while Retry reads the conversation', () => {
    let read: (v: unknown) => void;
    const reading = async () => {
      await send('hi');
      await fail(new Error('Network error'));
      h.read.mockReturnValueOnce(new Promise((r) => { read = r; }));
      await retryUnsent();
    };

    it('sending is off, says why, and the text is not taken', async () => {
      await reading();
      expect(screen.props('Composer')).toMatchObject({
        disabled: false, sendBlocked: 'Checking your last reply. You can send in a moment.',
      });
      expect(screen.props('Composer').onSend('new text')).toBe(false);
      read(answers());
      await screen.settle();
      expect(screen.props('Composer').sendBlocked).toBeUndefined();
      expect(h.streams.map((s) => s.content)).toEqual(['hi', 'hi']);
    });

    it('a failed read turns sending on again, and is told once', async () => {
      await send('hi');
      await fail(new Error('Network error'));
      vi.clearAllMocks();
      h.read.mockRejectedValueOnce(new Error('Network error'));
      await retryUnsent();
      expect(screen.props('Composer').sendBlocked).toBeUndefined();
      expect(h.announce.mock.calls.length + h.toast.mock.calls.length).toBe(1);
    });

    it('Wisp paused in that time keeps the reply', async () => {
      await reading();
      h.pause.mockResolvedValue({ status: 'paused', pausedReason: null });
      last(h.setOptions.mock.calls)[0].headerRight().props.onPress();
      await screen.settle();
      read(answers());
      await screen.settle();
      expect(h.streams).toHaveLength(1);
      expect(unsent()).toMatchObject([{ content: 'hi', state: 'not_sent' }]);
    });

    it('a failed read on a failed answer is a toast alone, which speaks by itself', async () => {
      await send('hi');
      await event({ type: 'content_delta', delta: 'half' });
      await done({ sawDone: false, stopped: false });
      vi.clearAllMocks();
      h.read.mockRejectedValueOnce(new Error('Network error'));
      await retry();
      expect(h.toast).toHaveBeenCalledWith({ kind: 'error', text: 'Could not reach the server. Try again.' });
      expect(h.announce).not.toHaveBeenCalled();
    });
  });

  it('a refused second run keeps the retry that runs it again', async () => {
    await send('hi');
    await event({ type: 'content_delta', delta: 'half' });
    await event({ type: 'error', message: 'The model took too long.', code: 'timeout' });
    await done();
    h.read.mockResolvedValue(answers(['1', 'user', 'hi'], ['2', 'assistant', 'half']));
    await retry();
    await fail(new h.HttpError('x', 503, { error: 'Try again later.' }));
    expect(errorLine()).toBe('Try again later.');
    await retry();
    expect(h.streams).toHaveLength(3);
    expect(last(h.streams)).toMatchObject({ content: 'hi', retry: true });
  });

  it('a lost reply of an ended conversation is looked for there, not sent again', async () => {
    await send('A');
    await fail(new Error('Network error'));
    await send('B');
    await fail(expired());
    await event({ type: 'content_delta', delta: 'b' });
    await done();
    expect(h.streams).toHaveLength(3);
    h.read.mockImplementation(async (sid: string) => {
      expect(sid).toBe('s1');
      return answers(['1', 'user', 'A'], ['2', 'assistant', 'answer to A']);
    });
    await retryUnsent();
    expect(h.streams).toHaveLength(3);
    expect(unsent()).toEqual([]);
    expect(texts()).toEqual(['u:A', 'a:answer to A', 'u:B', 'a:b']);
  });

  it('two taps on Send send one reply', async () => {
    const { onSend } = screen.props('Composer');
    onSend('hi');
    onSend('hi');
    await screen.settle();
    expect(h.streams).toHaveLength(1);
    expect(h.create).toHaveBeenCalledTimes(1);
  });

  it('coming back from the background, a silent answer counts as broken off', async () => {
    await send('hi');
    await event({ type: 'content_delta', delta: 'half' });
    appState.go('background');
    appState.go('active');
    await screen.settle();
    expect(h.streams[0].aborted).toBe(true);
    expect(errorLine()).toBe('The connection was lost. Tap to retry.');
    expect(screen.props('Composer').disabled).toBe(false);
  });
});
