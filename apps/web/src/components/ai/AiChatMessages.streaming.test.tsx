/**
 * What a streamed delta draws again. Every render of a reply parses its whole
 * markdown, so a finished reply must be parsed once, however long the thread,
 * and the reply being written at most once per frame.
 */
import { act, render, screen } from '@testing-library/react';
import { useState } from 'react';
import type { AiStreamEvent } from '@breeze/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const parsed = vi.hoisted(() => [] as string[]);
vi.mock('react-markdown', async (original) => {
  const { default: Real } = await original<typeof import('react-markdown')>();
  return { default: (props: Parameters<typeof Real>[0]) => { parsed.push(props.children ?? ''); return <Real {...props} />; } };
});

import { i18n, loadLocale } from '@/lib/i18n';
import { processStreamEvent, type AiMessage, type StreamableState } from '@/stores/processStreamEvent';
import AiChatMessages from './AiChatMessages';
import { ChatMentionsProvider } from './ChatMentions';
import { mentionIndex } from './mentionIndex';

const at = new Date('2026-12-29T00:00:00Z');
const thread: AiMessage[] = [
  { id: 'u1', role: 'user', content: 'Check the disk', createdAt: at },
  { id: 'a1', role: 'assistant', content: 'Disk on NW-FS-01 is **91%** full', createdAt: at },
  { id: 'u2', role: 'user', content: 'And the logs?', createdAt: at },
];

let frames: Map<number, FrameRequestCallback>;
const nextFrame = () => act(() => { const due = [...frames.values()]; frames.clear(); due.forEach((f) => f(0)); });

let state: StreamableState;
let publish: () => void;
let currentId: string | null;
const set = (fn: (s: StreamableState) => Partial<StreamableState>) => { state = { ...state, ...fn(state) }; publish(); };
const send = (event: unknown) => act(() => { currentId = processStreamEvent(event as AiStreamEvent, set, () => state, currentId); });

const NO_NAMES = mentionIndex([]);
function Chat({ names = NO_NAMES }) {
  const [messages, setMessages] = useState(state.messages);
  publish = () => setMessages(state.messages);
  return (
    <ChatMentionsProvider value={names}>
      <AiChatMessages messages={messages} pendingApproval={null} onApprove={() => {}} onReject={() => {}} />
    </ChatMentionsProvider>
  );
}
const replies = () => screen.getAllByTestId('ai-msg-assistant').map((el) => el.querySelector('.prose')!.textContent);

beforeEach(() => {
  frames = new Map();
  let id = 0;
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => { frames.set(++id, f); return id; });
  vi.stubGlobal('cancelAnimationFrame', (n: number) => { frames.delete(n); });
  state = { messages: thread, sessionId: 's1', sessions: [], chatRuns: {}, isStreaming: true } as unknown as StreamableState;
  currentId = null;
});
afterEach(async () => { vi.unstubAllGlobals(); await act(async () => { await i18n.changeLanguage('en'); }); });

describe('a streamed delta', () => {
  it('parses the reply being written and no finished one', () => {
    render(<Chat />);
    send({ type: 'message_start', messageId: 'live' });
    parsed.length = 0;

    send({ type: 'content_delta', delta: 'The logs ' });
    nextFrame();
    send({ type: 'content_delta', delta: 'are small' });
    nextFrame();

    expect(new Set(parsed)).toEqual(new Set(['The logs ', 'The logs are small']));
    expect(replies()[1]).toBe('The logs are small');
  });

  it('is drawn together with the others of its frame', () => {
    render(<Chat />);
    send({ type: 'message_start', messageId: 'live' });
    parsed.length = 0;

    for (const delta of ['The ', 'logs ', 'are ', 'small']) send({ type: 'content_delta', delta });
    expect(parsed).toEqual([]);
    nextFrame();

    expect(parsed).toEqual(['The logs are small']);
  });

  it('is on screen at once when the reply ends, without waiting for a frame', () => {
    render(<Chat />);
    send({ type: 'message_start', messageId: 'live' });
    send({ type: 'content_delta', delta: 'All **done**' });
    send({ type: 'message_end' });

    expect(replies()[1]).toBe('All done');
    expect(screen.queryByTestId('ai-msg-caret')).toBeNull();
  });

  it('is on screen at once when a tool call follows it, whose line then finishes', () => {
    render(<Chat />);
    send({ type: 'message_start', messageId: 'live' });
    send({ type: 'content_delta', delta: 'Looking now' });
    send({ type: 'tool_use_start', toolUseId: 't1', toolName: 'run_script', input: {} });
    expect(replies()[1]).toContain('Looking now');
    expect(screen.getByTestId('ai-tool-group')).toHaveAttribute('data-state', 'executing');

    send({ type: 'tool_result', toolUseId: 't1', output: 'ok', isError: false });
    expect(screen.getByTestId('ai-tool-group')).toHaveAttribute('data-state', 'done');
  });

  it('continues after the stream drops and resumes, and parses no finished reply again', () => {
    render(<Chat />);
    send({ type: 'message_start', messageId: 'live' });
    send({ type: 'content_delta', delta: 'The logs ' });
    // The connection drops before the frame; the reattach replays the turn so far.
    parsed.length = 0;
    send({
      type: 'attach_state', turn: 'running', turnId: 't', lastSeq: 3, turnUserMessageId: 'u2', partial: false,
      pendingCards: [], activePlan: null, turnModel: null,
      replay: [{ type: 'message_start', messageId: 'live' }, { type: 'content_delta', delta: 'The logs are ' }],
    });
    nextFrame();
    expect(replies()[1]).toMatch(/^The logs are/);

    send({ type: 'content_delta', delta: 'small' });
    send({ type: 'message_end' });
    expect(replies()).toEqual(['Disk on NW-FS-01 is 91% full', 'The logs are small']);
    expect(parsed).not.toContain(thread[1]!.content);
  });
});

describe('a finished reply still changes', () => {
  it('when its own text changes', () => {
    render(<Chat />);
    act(() => set((s) => ({ messages: s.messages.map((m) => (m.id === 'a1' ? { ...m, content: 'Corrected' } : m)) })));
    expect(replies()).toEqual(['Corrected']);
  });

  it('when a name in it is resolved', () => {
    const view = render(<Chat />);
    expect(screen.queryByTestId('wisp-mention-device')).toBeNull();
    view.rerender(<Chat names={mentionIndex([{ kind: 'device', name: 'NW-FS-01', label: 'NW-FS-01', href: '/devices/d1', status: 'online' } as never])} />);
    expect(screen.getByTestId('wisp-mention-device')).toHaveAttribute('href', '/devices/d1');
  });

  it('when the language changes, while a reply streams', async () => {
    state = { ...state, messages: thread.map((m) => (m.id === 'a1' ? { ...m, stopped: true } : m)) };
    render(<Chat />);
    send({ type: 'message_start', messageId: 'live' });
    await loadLocale('de-DE');
    await act(async () => { await i18n.changeLanguage('de-DE'); });
    expect(screen.getByTestId('ai-msg-stopped')).toHaveTextContent('Angehalten');
  });
});
