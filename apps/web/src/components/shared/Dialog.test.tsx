import { createPortal } from 'react-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { Dialog } from './Dialog';

function backdrop() {
  return document.querySelector('.dialog-backdrop') as HTMLElement;
}

describe('Dialog', () => {
  it('closes on a backdrop click and on Escape by default', () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="Example">
        <p>Body</p>
      </Dialog>,
    );

    fireEvent.click(backdrop());
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(2);
  });

  // The pressed button is disabled while the request runs, and the browser drops its focus to the page.
  it('takes focus back when the focused control is disabled, and Escape still closes', async () => {
    const onClose = vi.fn();
    const view = (busy: boolean) => (
      <Dialog open onClose={onClose} title="Example">
        <button type="button" disabled={busy}>Send</button>
      </Dialog>
    );
    const { rerender } = render(view(false));
    screen.getByRole('button').focus();
    screen.getByRole('button').blur();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    screen.getByRole('button').focus();
    screen.getByRole('button').blur();
    rerender(view(true));
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveFocus());
  });

  // Most callers hand over a plain `onClose`: closed in the middle of its request,
  // the window would take the refusal with it.
  it('stays open on Escape while the pressed button waits for its request', async () => {
    const onClose = vi.fn();
    const view = (busy: boolean) => (
      <Dialog open onClose={onClose} title="Example">
        <button type="button">Other</button>
        <button type="button" disabled={busy}>Send</button>
      </Dialog>
    );
    const { rerender } = render(view(false));
    const send = screen.getByRole('button', { name: 'Send' });
    const press = () => {
      send.focus();
      fireEvent.click(send);
      send.blur();
    };
    press();
    rerender(view(true));
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveFocus());
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    // Refused: the button works again, and so does Escape.
    rerender(view(false));
    screen.getByRole('dialog').focus();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Who has gone on to another control leaves from there.
    press();
    rerender(view(true));
    screen.getByRole('button', { name: 'Other' }).focus();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Other' }), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('leaves Escape on the page to the dialog on top', () => {
    const below = vi.fn();
    const above = vi.fn();
    render(
      <>
        <Dialog open onClose={below} title="Below"><p>Below</p></Dialog>
        <Dialog open onClose={above} title="Above"><p>Above</p></Dialog>
      </>,
    );
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(above).toHaveBeenCalledTimes(1);
    expect(below).not.toHaveBeenCalled();
  });

  it('does not close on a click inside the panel', () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="Example">
        <p>Body</p>
      </Dialog>,
    );

    fireEvent.click(screen.getByText('Body'));

    expect(onClose).not.toHaveBeenCalled();
  });

  // #12305: a stray click outside a long form must not throw the form away.
  it('ignores backdrop clicks when dismissOnBackdrop is false, but Escape still calls onClose', () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="Example" dismissOnBackdrop={false}>
        <p>Body</p>
      </Dialog>,
    );

    fireEvent.click(backdrop());
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('focuses the first control on the next frame when nothing inside has focus', async () => {
    render(
      <Dialog open onClose={vi.fn()} title="Example">
        <input data-testid="first" />
        <input data-testid="second" />
      </Dialog>,
    );
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    expect(screen.getByTestId('first')).toHaveFocus();
  });

  it('leaves focus where it is when a control inside already has it', async () => {
    render(
      <Dialog open onClose={vi.fn()} title="Example">
        <input data-testid="first" />
        <input data-testid="second" />
      </Dialog>,
    );
    // The user (or an autoFocus field) got there before the deferred focus ran.
    screen.getByTestId('second').focus();
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    expect(screen.getByTestId('second')).toHaveFocus();
  });

  it('keeps Shift+Tab inside when focus is on text before the first control', () => {
    render(
      <Dialog open onClose={vi.fn()} title="Example">
        <p tabIndex={-1} data-testid="result">Done</p>
        <button type="button" data-testid="first">First</button>
        <button type="button" data-testid="last">Last</button>
      </Dialog>,
    );
    screen.getByTestId('result').focus();
    // The browser would go to what stands before the dialog.
    expect(fireEvent.keyDown(screen.getByTestId('result'), { key: 'Tab', shiftKey: true })).toBe(false);
    expect(screen.getByTestId('last')).toHaveFocus();
    // Forward, the browser finds the first control itself.
    screen.getByTestId('result').focus();
    expect(fireEvent.keyDown(screen.getByTestId('result'), { key: 'Tab' })).toBe(true);
  });

  it('leaves Shift+Tab to an overlay of its content that is drawn elsewhere in the page', () => {
    const host = document.body.insertBefore(document.createElement('div'), document.body.firstChild);
    render(
      <Dialog open onClose={vi.fn()} title="Example">
        <button type="button">First</button>
        {createPortal(<button type="button" data-testid="option">Option</button>, host)}
        <button type="button">Last</button>
      </Dialog>,
    );
    const option = screen.getByTestId('option');
    option.focus();
    // React passes the key on to the dialog, although the overlay is not inside its panel.
    expect(fireEvent.keyDown(option, { key: 'Tab', shiftKey: true })).toBe(true);
    expect(option).toHaveFocus();
    host.remove();
  });

  it('keeps Shift+Tab inside when the panel itself has focus', () => {
    render(
      <Dialog open onClose={vi.fn()} title="Example">
        <button type="button">First</button>
        <button type="button" data-testid="last">Last</button>
      </Dialog>,
    );
    const panel = screen.getByRole('dialog');
    panel.focus();
    fireEvent.keyDown(panel, { key: 'Tab', shiftKey: true });
    expect(screen.getByTestId('last')).toHaveFocus();
  });
});

it('moves the toasts away from its buttons while it is open', () => {
  const marked = () => document.documentElement.hasAttribute('data-toast-drawer');
  const { rerender } = render(<Dialog open onClose={vi.fn()} title="Run"><button type="button">Execute</button></Dialog>);
  expect(marked()).toBe(true);
  rerender(<Dialog open={false} onClose={vi.fn()} title="Run"><button type="button">Execute</button></Dialog>);
  expect(marked()).toBe(false);
});
