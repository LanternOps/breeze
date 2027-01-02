import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const parsed = vi.hoisted(() => [] as string[]);
vi.mock('react-markdown', () => ({ default: ({ children }: { children: string }) => { parsed.push(children); return <p>{children}</p>; } }));

import { i18n, loadLocale } from '@/lib/i18n';
import { processScriptStreamEvent, useScriptAiStore } from '@/stores/scriptAiStore';
import ScriptAiMessages from './ScriptAiMessages';

let frames: Map<number, FrameRequestCallback>;
const nextFrame = () => act(() => { const due = [...frames.values()]; frames.clear(); due.forEach((f) => f(0)); });
const send = (event: unknown) => act(() => { processScriptStreamEvent(event as never, useScriptAiStore.setState, useScriptAiStore.getState, 'live', false); });

beforeEach(() => {
  frames = new Map();
  let id = 0;
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => { frames.set(++id, f); return id; });
  vi.stubGlobal('cancelAnimationFrame', (n: number) => { frames.delete(n); });
  const createdAt = new Date();
  useScriptAiStore.setState({
    isLoading: false, isStreaming: true, pendingApproval: null,
    messages: [
      { id: 'a1', role: 'assistant', content: 'First answer', createdAt },
      { id: 'r1', role: 'tool_result', toolName: 'apply_script_code', content: '', createdAt },
    ],
  });
  render(<ScriptAiMessages />);
  send({ type: 'message_start', messageId: 'live' });
  parsed.length = 0;
});
afterEach(async () => {
  vi.unstubAllGlobals();
  act(() => useScriptAiStore.setState({ messages: [], isStreaming: false }));
  await act(async () => { await i18n.changeLanguage('en'); });
});

describe('ScriptAiMessages while an answer streams', () => {
  it('parses the growing answer once per frame and no finished one', () => {
    send({ type: 'content_delta', delta: 'Second ' });
    send({ type: 'content_delta', delta: 'answer' });
    nextFrame();
    expect(parsed).toEqual(['Second answer']);
  });

  it('shows the whole answer as soon as it ends', () => {
    send({ type: 'content_delta', delta: 'Second answer' });
    send({ type: 'message_end' });
    expect(screen.getByText('Second answer')).toBeInTheDocument();
  });

  it('still changes a finished row: its text, and the language', async () => {
    act(() => useScriptAiStore.setState((s) => ({ messages: s.messages.map((m) => (m.id === 'a1' ? { ...m, content: 'Changed' } : m)) })));
    nextFrame();
    expect(screen.getByText('Changed')).toBeInTheDocument();
    await loadLocale('de-DE');
    await act(async () => { await i18n.changeLanguage('de-DE'); });
    expect(screen.getByText('Auf den Herausgeber angewendet')).toBeInTheDocument();
  });
});
