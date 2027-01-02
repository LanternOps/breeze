// A message with a button: how long it stays, what stops its time, and where the focus goes (T9).
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSignOutPressedHooks } from '../../stores/logoutHooks';
import { sendAfterUndo } from '../scripts/sendAfterUndo';
import { Dialog } from './Dialog';
import ToastContainer, { showToast, _resetToastQueueForTests } from './Toast';

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const undoButton = () => screen.getByRole('button', { name: 'Undo' });
const messages = () => screen.queryAllByTestId('toast').length;
const setup = () => userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });

/** A removal as the pages do it: the request waits, and its message has the same clock. */
function removal(message = 'Removing pc-1') {
  const send = vi.fn();
  const undo = sendAfterUndo(send);
  const onUndo = vi.fn(() => { undo(); });
  act(() => showToast({ type: 'undo', message, clock: undo.clock, onUndo }));
  return { send, undo, onUndo };
}

beforeEach(() => {
  _resetToastQueueForTests();
  vi.useFakeTimers({ shouldAdvanceTime: true }); // userEvent waits for a timer of its own
});
afterEach(() => {
  _resetToastQueueForTests();
  vi.useRealTimers();
});

const page = (
  <>
    <button type="button">Row</button>
    <main id="main-content">Devices</main>
    <ToastContainer />
  </>
);

describe('how long a message stays', () => {
  it.each([
    ['Undo', { type: 'undo' as const, onUndo: () => {} }],
    ['Undo that asks for less', { type: 'undo' as const, onUndo: () => {}, duration: 5000 }],
    ['an action', { type: 'success' as const, action: { label: 'Open', onClick: () => {} } }],
    ['a value to copy', { type: 'success' as const, copyValue: 'https://example.com/invite' }],
  ])('20 seconds with %s', async (_name, toast) => {
    render(page);
    act(() => showToast({ message: 'Done', ...toast }));
    await pass(19_500);
    expect(messages()).toBe(1);
    await pass(600);
    expect(messages()).toBe(0);
  });

  it('five seconds without a button, also under the mouse', async () => {
    const user = setup();
    render(page);
    act(() => showToast({ type: 'success', message: 'Saved' }));
    await user.hover(screen.getByTestId('toast'));
    await pass(5000);
    expect(messages()).toBe(0);
  });

  it('a sticky message with a button stays until it is closed', async () => {
    const user = setup();
    render(page);
    act(() => showToast({ type: 'info', message: 'Update', duration: 0, action: { label: 'Open', onClick: () => {} } }));
    await pass(60_000);
    expect(messages()).toBe(1);
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(messages()).toBe(0);
  });
});

describe('the time stands still', () => {
  it('while the focus is in the message, and goes on where it was', async () => {
    const user = setup();
    render(page);
    const { send } = removal();
    await pass(15_000);
    act(() => screen.getByRole('button', { name: 'Row' }).focus());
    await user.tab();
    expect(undoButton()).toHaveFocus();
    await user.tab(); // the close button of the same message
    await pass(120_000);
    expect(messages()).toBe(1);
    expect(send).not.toHaveBeenCalled();

    act(() => screen.getByRole('button', { name: 'Row' }).focus());
    await pass(4_500);
    expect(send).not.toHaveBeenCalled();
    await pass(600);
    expect(send).toHaveBeenCalledExactlyOnceWith(false);
    expect(messages()).toBe(0);
  });

  it('while the mouse is on it, and until both the mouse and the focus are gone', async () => {
    const user = setup();
    render(page);
    const { send } = removal();
    await user.hover(screen.getByTestId('toast'));
    act(() => undoButton().focus());
    await user.unhover(screen.getByTestId('toast'));
    await pass(60_000);
    expect(messages()).toBe(1);
    await user.hover(screen.getByTestId('toast'));
    act(() => undoButton().blur());
    await pass(60_000);
    expect(send).not.toHaveBeenCalled();
    await user.unhover(screen.getByTestId('toast'));
    await pass(20_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(messages()).toBe(0);
  });

  it('when another window takes the focus while it is on Undo', async () => {
    render(page);
    const { send } = removal();
    act(() => undoButton().focus());
    // The browser fires blur, and the button stays the active element.
    act(() => { undoButton().dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
    await pass(60_000);
    expect(send).not.toHaveBeenCalled();
    expect(undoButton()).toHaveFocus();
  });

  it('only for the message they are on', async () => {
    render(page);
    const first = removal('Removing pc-1');
    const second = removal('Removing pc-2');
    act(() => screen.getAllByRole('button', { name: 'Undo' })[0]!.focus());
    await pass(20_000);
    expect(first.send).not.toHaveBeenCalled();
    expect(second.send).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('toast')).toHaveTextContent('Removing pc-1');
  });

  it('not for ever: the request goes when the messages are taken off the page', async () => {
    const { rerender } = render(page);
    const { send } = removal();
    act(() => undoButton().focus());
    rerender(<p>Sign in</p>);
    await pass(20_000);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('one clock for the message and its request', () => {
  it('Undo pressed in the last moment is in time, and is run once', async () => {
    const user = setup();
    render(page);
    const { send, onUndo } = removal();
    await pass(19_500);
    act(() => undoButton().focus());
    await user.keyboard('{Enter}');
    await pass(60_000);
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(messages()).toBe(0);
  });

  it('closing the message sends at once', async () => {
    const user = setup();
    render(page);
    const { send } = removal();
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(send).toHaveBeenCalledExactlyOnceWith(false);
    await pass(60_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the page goes away', () => window.dispatchEvent(new Event('pagehide'))],
    ['a sign-out is pressed', () => runSignOutPressedHooks()],
  ])('when %s the request goes at once, also with the focus on Undo, and no Undo is left', async (_name, leave) => {
    render(page);
    const { send, undo } = removal();
    act(() => undoButton().focus());
    act(() => { leave(); });
    expect(send).toHaveBeenCalledExactlyOnceWith(true);
    expect(messages()).toBe(0);
    expect(undo()).toBe(false);
  });

  it('a message that was queued until its request had gone is not shown', async () => {
    const undo = sendAfterUndo(vi.fn());
    showToast({ type: 'undo', message: 'Removing', clock: undo.clock, onUndo: () => undo() });
    await pass(20_000);
    render(page);
    expect(messages()).toBe(0);
  });
});

describe('the keyboard', () => {
  it('F8 goes to the newest message with a button, again to the one before, and Escape back', async () => {
    const user = setup();
    render(page);
    removal('Removing pc-1');
    removal('Removing pc-2');
    act(() => showToast({ type: 'success', message: 'Saved' }));
    screen.getByRole('button', { name: 'Row' }).focus();
    await user.keyboard('{F8}');
    expect(undoButtonOf('Removing pc-2')).toHaveFocus();
    await user.keyboard('{F8}');
    expect(undoButtonOf('Removing pc-1')).toHaveFocus();
    await user.keyboard('{F8}');
    expect(undoButtonOf('Removing pc-2')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: 'Row' })).toHaveFocus();
    expect(messages()).toBe(3);
  });

  it('F8 follows the order in which the messages came, errors too', async () => {
    const user = setup();
    render(page);
    removal('Removing pc-1');
    act(() => showToast({ type: 'error', message: 'Not sent', action: { label: 'Details', onClick: () => {} } }));
    await user.keyboard('{F8}');
    expect(screen.getByRole('button', { name: 'Details' })).toHaveFocus();
    await user.keyboard('{F8}');
    expect(undoButton()).toHaveFocus();
  });

  it('F8 is the page\'s own when no message has a button, or when the page took it', async () => {
    const user = setup();
    render(page);
    act(() => showToast({ type: 'success', message: 'Saved' }));
    const seen = vi.fn();
    const look = (event: KeyboardEvent) => seen(event.defaultPrevented);
    window.addEventListener('keydown', look);
    await user.keyboard('{F8}');
    window.removeEventListener('keydown', look);
    expect(seen).toHaveBeenCalledWith(false);
    expect(document.body).toHaveFocus();

    removal();
    const take = (event: Event) => event.preventDefault();
    document.body.addEventListener('keydown', take);
    await user.keyboard('{F8}');
    document.body.removeEventListener('keydown', take);
    expect(document.body).toHaveFocus();
  });

  it('Undo says what it belongs to, and which key goes to it', () => {
    render(page);
    removal('Removing pc-1');
    expect(undoButton()).toHaveAccessibleDescription('Removing pc-1');
    expect(undoButton()).toHaveAttribute('aria-keyshortcuts', 'F8');
  });

  it.each(['{Enter}', 'dismiss'])('the focus goes back to where it came from after %s', async (how) => {
    const user = setup();
    render(page);
    removal();
    screen.getByRole('button', { name: 'Row' }).focus();
    await user.keyboard('{F8}');
    if (how === 'dismiss') await user.tab();
    await user.keyboard('{Enter}');
    expect(messages()).toBe(0);
    expect(screen.getByRole('button', { name: 'Row' })).toHaveFocus();
  });

  it('the focus goes to the page when what had it is gone', async () => {
    const user = setup();
    const view = render(page);
    removal();
    screen.getByRole('button', { name: 'Row' }).focus();
    await user.keyboard('{F8}');
    screen.getByRole('button', { name: 'Row' }).hidden = true;
    view.rerender(<>{null}<main id="main-content">Devices</main><ToastContainer /></>);
    await user.keyboard('{Enter}');
    expect(screen.getByRole('main')).toHaveFocus();
  });

  it('a dialog that the action opens keeps the focus it takes', async () => {
    const user = setup();
    function Page({ open }: { open: boolean }) {
      return <>{page}<Dialog open={open} onClose={() => {}} title="Result"><button type="button">Close</button></Dialog></>;
    }
    const view = render(<Page open={false} />);
    act(() => showToast({ type: 'success', message: 'Done', action: { label: 'Show all', onClick: () => view.rerender(<Page open />) } }));
    await user.click(screen.getByRole('button', { name: 'Show all' }));
    await pass(50);
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
  });
});

function undoButtonOf(message: string): HTMLElement {
  return screen.getAllByRole('button', { name: 'Undo' }).find((button) => button.closest('[data-testid="toast"]')?.textContent?.includes(message))!;
}

it('the description of a button is the message and its detail, without the buttons', () => {
  render(page);
  act(() => showToast({ type: 'success', message: 'Done', detail: '2 of 3', copyValue: 'x', action: { label: 'Show all', onClick: () => {} } }));
  expect(screen.getByRole('button', { name: 'Dismiss' })).toHaveAccessibleDescription(/^Done\s*2 of 3$/);
});
