import { describe, it, expect, afterEach, vi } from 'vitest';
import { act, render, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { ChatPane } from './ChatPane';
import { ChatController } from '../chat/chatController';
import type { HostAdapter } from '../host/types';
import type { ClientSession } from '../auth/session';

afterEach(cleanup);

function fakeHost(overrides: Partial<HostAdapter> = {}): HostAdapter {
  return {
    captureContext: async () => undefined,
    captureName: async () => undefined,
    captureSelectionAddress: vi.fn(async () => undefined),
    subscribeSelectionChanged: vi.fn(() => () => {}),
    toolExecutors: {},
    mutatingTools: new Set<string>(),
    buildPreview: async (toolName: string) => ({
      kind: 'summary' as const,
      toolName,
      target: 'x',
      description: 'x',
    }),
    ...overrides,
  };
}

const SESSION: ClientSession = {
  v: 2,
  persona: 'client',
  sessionToken: 'tok',
  expiresAt: Date.now() + 60_000,
  user: { id: 'u1', email: 'u@x.com', name: 'U' },
  org: null,
  branding: null,
};

describe('ChatPane (core, host-parameterized)', () => {
  it('mounts the pane shell (new-chat button + composer) from the injected host', () => {
    render(<ChatPane session={SESSION} host={fakeHost()} clientHost="word" />);
    expect(screen.getByTestId('new-chat-button')).toBeTruthy();
    expect(screen.getByTestId('composer-input')).toBeTruthy();
  });

  it('drives the live selection chip through host.captureSelectionAddress / subscribeSelectionChanged', async () => {
    const host = fakeHost({
      captureSelectionAddress: vi.fn(async () => 'B2'),
      subscribeSelectionChanged: vi.fn(() => () => {}),
    });
    render(<ChatPane session={SESSION} host={host} clientHost="word" />);
    await waitFor(() => expect(host.captureSelectionAddress).toHaveBeenCalled());
    expect(host.subscribeSelectionChanged).toHaveBeenCalled();
  });
});

function mounted() {
  let controller!: ChatController;
  const subscribe = vi.spyOn(ChatController.prototype, 'subscribe').mockImplementation(function (this: ChatController, cb) {
    controller = this;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const listeners = (this as any).listeners as Set<() => void>;
    listeners.add(cb);
    return () => listeners.delete(cb);
  });
  render(<ChatPane session={SESSION} host={fakeHost()} clientHost="outlook" />);
  subscribe.mockRestore();
  return controller;
}

describe('ChatPane — messages stand above the text field', () => {
  it('an error is an alert, outside the thread, and can be dismissed', () => {
    const controller = mounted();
    act(() => controller.handleEvent({ type: 'session_error', message: 'No budget left.' }));
    const banner = screen.getByTestId('chat-banner');
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain('No budget left.');
    expect(screen.getByTestId('chat-scroll').contains(banner)).toBe(false);
    expect(banner.compareDocumentPosition(screen.getByTestId('composer-input')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Dismiss'));
    expect(screen.queryByTestId('chat-banner')).toBeNull();
  });

  it('keeps the focus in the chat when the pressed button goes away', () => {
    const controller = mounted();
    vi.spyOn(controller, 'askAgain').mockResolvedValue();
    act(() => controller.handleEvent({ type: 'session_error', message: 'No budget left.' }));
    screen.getByLabelText('Dismiss').focus();
    fireEvent.click(screen.getByLabelText('Dismiss'));
    expect(document.activeElement).toBe(screen.getByTestId('chat-scroll'));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    act(() => (controller as any).update({ busy: true, waiting: 'unsure' }));
    screen.getByTestId('ask-again').focus();
    fireEvent.click(screen.getByTestId('ask-again'));
    expect(document.activeElement).toBe(screen.getByTestId('chat-scroll'));
  });

  it('offers "Ask again" only while it is unsure', () => {
    const controller = mounted();
    const askAgain = vi.spyOn(controller, 'askAgain').mockResolvedValue();
    expect(screen.queryByTestId('ask-again')).toBeNull();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    act(() => (controller as any).update({ busy: true, waiting: 'unsure' }));
    fireEvent.click(screen.getByTestId('ask-again'));
    expect(askAgain).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    act(() => (controller as any).update({ waiting: 'asking' }));
    expect((screen.getByTestId('ask-again') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('ChatPane — Stop', () => {
  it('is offered while an answer runs and calls the controller', () => {
    const stop = vi.spyOn(ChatController.prototype, 'stop').mockResolvedValue();
    const controller = mounted();
    expect(screen.queryByRole('button', { name: 'Stop answer' })).toBeNull();
    act(() => controller.handleEvent({ type: 'message_delta', text: 'The' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stop answer' }));
    expect(stop).toHaveBeenCalledTimes(1);
    stop.mockRestore();
    act(() => controller.handleEvent({ type: 'turn_complete', usage: null }));
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
  });
});

describe('ChatPane — a question that is too long', () => {
  it('goes back into the text field, and the focus with it', async () => {
    render(<ChatPane session={SESSION} host={fakeHost()} clientHost="outlook" />);
    const field = screen.getByTestId('composer-input') as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: 'x'.repeat(20_001) } });
    fireEvent.click(screen.getByTestId('composer-send'));
    fireEvent.click(await screen.findByText('Put it back to shorten it'));
    expect(field.value).toHaveLength(20_001);
    expect(document.activeElement).toBe(field);
  });
});

describe('ChatPane — suggestions', () => {
  it('keeps the focus in the chat when a pressed suggestion goes away', async () => {
    const send = vi.spyOn(ChatController.prototype, 'send').mockResolvedValue();
    const quickActions = () => [{ id: 'a', label: 'Summarize', prompt: 'Summarize this' }];
    render(<ChatPane session={SESSION} host={fakeHost({ quickActions })} clientHost="outlook" />);
    fireEvent.click(await screen.findByText('Summarize'));
    expect(send).toHaveBeenCalledWith('Summarize this');
    expect(document.activeElement).toBe(screen.getByTestId('chat-scroll'));
    send.mockRestore();
  });
});

describe('ChatPane — History and Changes are windows', () => {
  it.each([
    ['changes-button', 'changes-panel', 'changes-close'],
    ['history-button', 'history-panel', 'history-close'],
  ])('%s: focus in, the rest out of reach, Escape closes, focus back', (button, panel, close) => {
    render(<ChatPane session={SESSION} host={fakeHost({ documentNoun: 'email' })} clientHost="outlook" />);
    // Not focused by the click, as in the web view of Office on a Mac.
    fireEvent.click(screen.getByTestId(button));
    const dialog = screen.getByRole('dialog');
    expect(screen.getByTestId(panel)).toBe(dialog);
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-labelledby')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByTestId(close));
    expect(screen.getByTestId('composer-input').closest('[inert]')).toBeTruthy();
    expect(dialog.closest('[inert]')).toBeNull();

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('composer-input').closest('[inert]')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId(button));
  });

  it('the empty list of changes names what is open', () => {
    render(<ChatPane session={SESSION} host={fakeHost({ documentNoun: 'email' })} clientHost="outlook" />);
    fireEvent.click(screen.getByTestId('changes-button'));
    expect(screen.getByTestId('changes-empty').textContent).toContain('edits this email');
  });
});
