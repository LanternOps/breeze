import { createRef } from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, screen } from '@testing-library/react';
import { ChatThread } from './ChatThread';
import type { ChatState, ThreadMessage } from '../chat/chatController';
import type { PendingApproval } from '../approval/approvalStore';

afterEach(cleanup);

function baseState(overrides: Partial<ChatState> = {}): ChatState {
  return {
    thread: [],
    streamingText: '',
    busy: false,
    waiting: null,
    threadKey: 0,
    banner: null,
    canStop: false,
    stopping: false,
    announcement: '',
    ended: false,
    draft: '',
    contextKind: 'selection',
    usage: null,
    writeApproval: 'ask',
    autoApply: false,
    flagged: false,
    ...overrides,
  };
}

const NO_APPROVALS: PendingApproval[] = [];

function thread(state: ChatState, approvals = NO_APPROVALS, onRetry: (id: number) => void = () => {}) {
  return (
    <ChatThread
      state={state}
      approvals={approvals}
      onApply={() => {}}
      onReject={() => {}}
      onRetry={onRetry}
      onTakeBack={() => {}}
      areaRef={createRef<HTMLDivElement>()}
      documentNoun="email"
      contextLabels={[{ value: 'selection', label: 'This email' }]}
    />
  );
}

function renderThread(state: ChatState) {
  return render(thread(state));
}

describe('ChatThread markdown rendering', () => {
  it('renders an assistant message as markdown (bold + list)', () => {
    const { container } = renderThread(
      baseState({
        thread: [
          { kind: 'assistant', id: 1, text: 'Here is **bold** and:\n- one\n- two' },
        ],
      }),
    );
    const msg = container.querySelector('[data-testid="assistant-message"]');
    expect(msg).toBeTruthy();
    expect(msg?.querySelector('strong')?.textContent).toBe('bold');
    expect(msg?.querySelectorAll('li')).toHaveLength(2);
  });

  it('keeps a user message as plain text (no markdown parsing)', () => {
    const { container } = renderThread(
      baseState({
        thread: [{ kind: 'user', id: 1, text: 'send me **literally** this' }],
      }),
    );
    // user bubble should contain the raw asterisks, not a <strong>
    expect(container.querySelector('strong')).toBeNull();
    expect(container.textContent).toContain('**literally**');
  });

  it('sanitizes script injection in an assistant message', () => {
    const { container } = renderThread(
      baseState({
        thread: [
          { kind: 'assistant', id: 1, text: 'ok <script>window.__x=1</script>' },
        ],
      }),
    );
    expect(container.querySelector('script')).toBeNull();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((window as any).__x).toBeUndefined();
  });

  it('renders streaming text as markdown without crashing on partial input', () => {
    const { container } = renderThread(
      baseState({ streamingText: 'Generating **the rep' }),
    );
    const streaming = container.querySelector('[data-testid="streaming-message"]');
    expect(streaming).toBeTruthy();
    // cursor still present
    expect(streaming?.textContent).toContain('▍');
  });
});

const said = (id: number, text = `line ${id}`): ThreadMessage => ({ kind: 'assistant', id, text });
const asked = (id: number, extra: Partial<Extract<ThreadMessage, { kind: 'user' }>> = {}): ThreadMessage => ({
  kind: 'user', id, text: `question ${id}`, ...extra,
});
const card: PendingApproval = {
  toolUseId: 'tu-1', toolName: 'draft_reply', input: {}, requestedAt: 0,
  preview: { kind: 'summary', toolName: 'draft_reply', target: 'Reply', description: 'Write a reply' },
};

/** jsdom has no layout: give the scroll area a height of its own. */
function layout(el: HTMLElement, size: { scrollHeight: number; clientHeight: number }) {
  for (const [name, value] of Object.entries(size))
    Object.defineProperty(el, name, { configurable: true, value });
}

describe('ChatThread follows the answer', () => {
  function start() {
    const view = renderThread(baseState({ thread: [asked(1)], busy: true }));
    const area = screen.getByTestId('chat-scroll');
    layout(area, { scrollHeight: 3000, clientHeight: 400 });
    return { ...view, area };
  }

  it('stays at the end while words come', () => {
    const { rerender, area } = start();
    rerender(thread(baseState({ thread: [asked(1)], busy: true, streamingText: 'a' })));
    expect(area.scrollTop).toBe(3000);
    expect(screen.queryByTestId('go-to-newest')).toBeNull();
  });

  it('leaves a person alone who scrolled up, and offers the way back', () => {
    const { rerender, area } = start();
    area.scrollTop = 100;
    fireEvent.scroll(area);
    rerender(thread(baseState({ thread: [asked(1)], busy: true, streamingText: 'a' })));
    expect(area.scrollTop).toBe(100);
    fireEvent.click(screen.getByTestId('go-to-newest'));
    expect(area.scrollTop).toBe(3000);
    expect(screen.queryByTestId('go-to-newest')).toBeNull();
    expect(document.activeElement).toBe(area);
  });

  it('goes to the end for a new question of the person', () => {
    const { rerender, area } = start();
    area.scrollTop = 100;
    fireEvent.scroll(area);
    rerender(thread(baseState({ thread: [asked(1), said(2), { ...asked(3), delivery: 'sending' } as ThreadMessage], busy: true })));
    expect(area.scrollTop).toBe(3000);
  });

  it('stays where the person reads when the history only gives a question a new number', () => {
    const { rerender, area } = start();
    area.scrollTop = 100;
    fireEvent.scroll(area);
    rerender(thread(baseState({ thread: [asked(7), said(8)], busy: true })));
    expect(area.scrollTop).toBe(100);
  });

  it('a small step up is enough to stop following', () => {
    const { rerender, area } = start();
    area.scrollTop = 2600;
    fireEvent.scroll(area);
    area.scrollTop = 2590;
    fireEvent.scroll(area);
    rerender(thread(baseState({ thread: [asked(1)], busy: true, streamingText: 'more' })));
    expect(area.scrollTop).toBe(2590);
  });

  it('goes to a card that appears, also when the person scrolled up; a tall one shows its start', () => {
    const { rerender, area } = start();
    area.scrollTop = 100;
    fireEvent.scroll(area);
    const offset = vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockReturnValue(2000);
    rerender(thread(baseState({ thread: [asked(1)], busy: true }), [card]));
    expect(area.scrollTop).toBeGreaterThan(1900);
    expect(area.scrollTop).toBeLessThanOrEqual(2000);
    offset.mockRestore();
  });
});

describe('ChatThread shows what happens', () => {
  it('"Working…" from the press to the first words, not beside them and not beside a card', () => {
    const { rerender } = renderThread(baseState({ thread: [asked(1)], busy: true }));
    expect(screen.getByTestId('chat-working').textContent).toContain('Working…');
    rerender(thread(baseState({ thread: [asked(1)], busy: true, streamingText: 'a' })));
    expect(screen.queryByTestId('chat-working')).toBeNull();
    rerender(thread(baseState({ thread: [asked(1)], busy: true }), [card]));
    expect(screen.queryByTestId('chat-working')).toBeNull();
    rerender(thread(baseState({ thread: [asked(1), said(2)] })));
    expect(screen.queryByTestId('chat-working')).toBeNull();
  });

  it('a question that was not sent says so and can be sent again', () => {
    const onRetry = vi.fn();
    render(thread(baseState({ thread: [asked(7, { delivery: 'failed', sent: { what: 'content', kind: 'selection' } })] }), [], onRetry));
    expect(screen.getByTestId('question-not-sent').textContent).toContain('Not sent');
    expect(screen.queryByTestId('question-context')).toBeNull();
    fireEvent.click(screen.getByText('Try again'));
    expect(onRetry).toHaveBeenCalledWith(7);
  });

  it('a question without an answer can be asked again; while a turn runs the button is off', () => {
    const question = asked(7, { delivery: 'unanswered' });
    const { rerender } = renderThread(baseState({ thread: [question] }));
    expect(screen.getByTestId('question-not-sent').textContent).toContain('No answer');
    rerender(thread(baseState({ thread: [question], busy: true })));
    expect((screen.getByText('Try again') as HTMLButtonElement).disabled).toBe(true);
  });

  it('offers no "Try again" in a chat that has ended; what is too long can still be put back', () => {
    const view = render(thread(baseState({ ended: true, thread: [asked(7, { delivery: 'failed' }), asked(8, { delivery: 'unanswered' })] })));
    expect(screen.getByText('Not sent')).toBeTruthy();
    expect(screen.getByText('No answer came')).toBeTruthy();
    expect(screen.queryByText('Try again')).toBeNull();
    view.rerender(thread(baseState({ ended: true, thread: [asked(7, { delivery: 'failed', tooLong: true })] })));
    expect(screen.getByText('Put it back to shorten it')).toBeTruthy();
  });

  it('a question that is too long can be taken back, not sent again', () => {
    const onTakeBack = vi.fn();
    render(
      <ChatThread
        state={baseState({ thread: [asked(7, { delivery: 'failed', tooLong: true })] })}
        approvals={NO_APPROVALS}
        onApply={() => {}}
        onReject={() => {}}
        onRetry={() => {}}
        onTakeBack={onTakeBack}
        areaRef={createRef<HTMLDivElement>()}
        documentNoun="email"
        contextLabels={[]}
      />,
    );
    expect(screen.queryByText('Try again')).toBeNull();
    fireEvent.click(screen.getByText('Put it back to shorten it'));
    expect(onTakeBack).toHaveBeenCalledWith(7);
  });

  it.each([
    [{ what: 'content', kind: 'selection', address: 'Sheet1!A1:C20', sheetName: 'Sheet1' }, 'Sent with: Sheet1 A1:C20'],
    [{ what: 'address_only', kind: 'selection', address: "'My!Sheet'!A1:Z900", sheetName: 'My!Sheet' }, 'My!Sheet A1:Z900 is too large, only the address was sent'],
    [{ what: 'content', kind: 'selection' }, 'Sent with: This email'],
    [{ what: 'content', kind: 'selection', title: 'Re: Urgent!' }, 'Sent with: the email "Re: Urgent!"'],
    [{ what: 'content', kind: 'selection', title: 'Re: Urgent!', another: true }, 'Sent with: the email "Re: Urgent!" (not the one from your first try)'],
    // A draft has no subject to show.
    [{ what: 'content', kind: 'selection', itemId: 'draft 2', another: true }, 'Sent with: This email (not the one from your first try)'],
    [{ what: 'empty', kind: 'selection' }, 'Sent with: This email (nothing in it)'],
    [{ what: 'nothing', kind: 'none' }, 'Sent with: (none)'],
    [{ what: 'unreadable', kind: 'selection' }, 'The email could not be read, only your question was sent'],
  ] as const)('the line under a question: %j', (sent, line) => {
    renderThread(baseState({ thread: [asked(1, { sent })] }));
    expect(screen.getByTestId('question-context').textContent).toBe(line);
  });

  it('actions have plain names and a true ending', () => {
    const tool = (id: number, status: 'success' | 'open' | 'unknown'): ThreadMessage => ({
      kind: 'tool', id, toolUseId: `t${id}`, toolName: 'find_replace', status, redactions: 0, blockReason: null,
    });
    renderThread(baseState({ thread: [tool(1, 'success'), tool(2, 'open'), tool(3, 'unknown')] }));
    expect(screen.getAllByTestId('tool-activity').map((row) => row.textContent)).toEqual([
      'Find replacedone', 'Find replaceResult not known', 'Find replaceResult not known',
    ]);
  });
});

describe('ChatThread for a screen reader', () => {
  it('says "Answer stopped" in the region that says "Working…"', () => {
    renderThread(baseState({ thread: [asked(1), said(2)], announcement: 'Answer stopped' }));
    expect(screen.getByRole('status').textContent).toBe('Answer stopped');
  });

  it('finished messages are in a log; the half-written answer is not', () => {
    renderThread(baseState({ thread: [asked(1), said(2)], streamingText: 'half' }));
    const log = screen.getByRole('log');
    expect(log.contains(screen.getByTestId('assistant-message'))).toBe(true);
    expect(log.contains(screen.getByTestId('streaming-message'))).toBe(false);
  });

  it('a waiting card is announced in one sentence', () => {
    render(thread(baseState({ thread: [asked(1)], busy: true }), [card]));
    expect(screen.getByRole('alert').textContent).toMatch(/Draft reply.*Reply.*Apply or Reject/);
  });

  it('after Apply the focus stays in the chat', () => {
    render(thread(baseState({ thread: [asked(1)], busy: true }), [card]));
    fireEvent.click(screen.getByTestId('approval-apply'));
    expect(document.activeElement).toBe(screen.getByTestId('chat-scroll'));
  });
});
