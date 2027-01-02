import { createPortal } from 'react-dom';
import { useState, type ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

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

  // Save while it saves, or for good after an error: the window still has a way out.
  it('closes on Escape while the button used last is disabled', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    function Example() {
      const [off, setOff] = useState(false);
      return (
        <Dialog open onClose={onClose} title="Example">
          <button type="button">Other</button>
          <button type="button" disabled={off} onClick={() => setOff(true)}>Save</button>
        </Dialog>
      );
    }
    render(<Example />);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);

    // And from the page itself, where a browser leaves the focus.
    (document.activeElement as HTMLElement).blur();
    expect(document.body).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(2);

    // Tab stays inside.
    (document.activeElement as HTMLElement).blur();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Other' })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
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

  it('keeps Tab inside when nothing in it can take the focus', () => {
    render(
      <Dialog open onClose={vi.fn()} title="Example">
        <button type="button" disabled>Saving</button>
      </Dialog>,
    );
    const panel = screen.getByRole('dialog');
    panel.focus();
    for (const shiftKey of [false, true]) {
      expect(fireEvent.keyDown(panel, { key: 'Tab', shiftKey })).toBe(false);
      expect(panel).toHaveFocus();
    }
  });

  // #14905: the first control of a list that is still read is its pager, at the bottom.
  describe('opened while its body is still loading', () => {
    const frame = () => act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
    const view = (body: ReactNode, control: ReactNode = <select aria-label="Rows per page" />) => (
      <Dialog open onClose={vi.fn()} title="Alerts"><h2>Alerts</h2><div>{body}</div>{control}</Dialog>
    );

    it.each([
      ['a skeleton', <div key="s" data-state-loading="" />],
      ['a spinner', <div key="p" className="animate-spin" />],
      ['a busy part', <div key="b" aria-busy="true" />],
    ])('the window has the focus with %s, and keeps it when the body comes', async (_what, loading) => {
      const { rerender } = render(view(loading));
      await frame();
      expect(screen.getByRole('dialog')).toHaveFocus();
      rerender(view(<button type="button">Disk is full</button>));
      await frame();
      expect(screen.getByRole('dialog')).toHaveFocus();
    });

    // `LoadingState` draws nothing for its first 300 ms.
    it('the window takes the focus when the body comes before anything said that it loads', async () => {
      const { rerender } = render(view(null));
      await frame();
      expect(screen.getByRole('combobox')).toHaveFocus();
      rerender(view(<p>Disk is full</p>));
      await waitFor(() => expect(screen.getByRole('dialog')).toHaveFocus());
    });

    it('the focus stays where it is once the person has pressed a key', async () => {
      const { rerender } = render(view(null));
      await frame();
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' });
      rerender(view(<p>Disk is full</p>));
      await frame();
      expect(screen.getByRole('combobox')).toHaveFocus();
    });

    it('a field to type in has the focus at once, and keeps it', async () => {
      const search = <input type="search" aria-label="Search" />;
      const { rerender } = render(view(<div data-state-loading="" />, search));
      await frame();
      expect(screen.getByRole('searchbox')).toHaveFocus();
      rerender(view(<p>Disk is full</p>, search));
      await frame();
      expect(screen.getByRole('searchbox')).toHaveFocus();
    });

    it('a button that is busy by itself is not a body that loads', async () => {
      render(view(<p>Text</p>, <><button type="button">First</button><button type="button" aria-busy="true"><i className="animate-spin" /></button></>));
      await frame();
      expect(screen.getByRole('button', { name: 'First' })).toHaveFocus();
    });
  });

  describe('whose first control stands far down', () => {
    const frame = () => act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
    /** Where the browser would draw each part; everything else is at 0. */
    const drawnAt = (places: Record<string, [top: number, bottom: number]>) =>
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const [top, bottom] = places[this.dataset.testid ?? ''] ?? [0, 0];
        return { top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      });
    afterEach(() => vi.restoreAllMocks());

    it.each([
      ['a button', <button key="b" type="button" data-testid="first">Accept</button>],
      ['a field', <input key="i" data-testid="first" />],
    ])('below the window: the panel has the focus, and Tab goes on from it (%s)', async (_what, control) => {
      drawnAt({ first: [window.innerHeight + 200, window.innerHeight + 240] });
      render(<Dialog open onClose={vi.fn()} title="Terms"><p>Long text</p>{control}</Dialog>);
      await frame();
      expect(screen.getByRole('dialog')).toHaveFocus();
      await userEvent.tab();
      expect(screen.getByTestId('first')).toHaveFocus();
    });

    it('a high field that begins in view has the focus as ever', async () => {
      drawnAt({ first: [window.innerHeight - 100, window.innerHeight + 200] });
      render(<Dialog open onClose={vi.fn()} title="Note"><textarea data-testid="first" /></Dialog>);
      await frame();
      expect(screen.getByTestId('first')).toHaveFocus();
    });

    // `dialog-panel-in` begins at 95 %: in the first frame the button is still drawn inside the window.
    it('below the window once the panel has its full size: the panel has the focus', async () => {
      const height = window.innerHeight * 2;
      vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(height);
      // Around the middle of a panel that ends with the window: 20 px too far down, drawn smaller.
      const top = -window.innerHeight, middle = top + height / 2;
      const drawn = (y: number) => middle + (y - middle) * 0.95;
      const end = window.innerHeight + 20;
      expect(drawn(end)).toBeLessThan(window.innerHeight);
      const places = { first: [drawn(end - 30), drawn(end)] } as Record<string, [number, number]>;
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const [from, to] = this.getAttribute('role') === 'dialog' ? [drawn(top), drawn(top + height)] : places[this.dataset.testid ?? ''] ?? [0, 0];
        return { top: from, bottom: to, left: 0, right: 0, width: 0, height: to - from, x: 0, y: from, toJSON: () => ({}) } as DOMRect;
      });
      render(<Dialog open onClose={vi.fn()} title="Terms"><p>Long text</p><button type="button" data-testid="first">Accept</button></Dialog>);
      await frame();
      expect(screen.getByRole('dialog')).toHaveFocus();
    });

    it('below the part that scrolls in the window: the panel has the focus', async () => {
      drawnAt({ body: [50, 300], first: [350, 380] });
      render(
        <Dialog open onClose={vi.fn()} title="Terms">
          <div data-testid="body" style={{ overflowY: 'auto' }}><p>Long text</p><button type="button" data-testid="first">Accept</button></div>
        </Dialog>,
      );
      await frame();
      expect(screen.getByRole('dialog')).toHaveFocus();
    });

    it('in view: it has the focus as ever', async () => {
      drawnAt({ body: [50, 300], first: [260, 300] });
      render(
        <Dialog open onClose={vi.fn()} title="Terms">
          <div data-testid="body" style={{ overflowY: 'auto' }}><p>Text</p><button type="button" data-testid="first">Accept</button></div>
        </Dialog>,
      );
      await frame();
      expect(screen.getByTestId('first')).toHaveFocus();
    });
  });

  // jsdom has no layout. That every button can be reached was measured in a browser.
  it('scrolls its layer when it is taller than the window, and stands in the middle otherwise', () => {
    const { rerender } = render(<Dialog open onClose={vi.fn()} title="Example">Body</Dialog>);
    expect(backdrop()).toHaveClass('overflow-y-auto', 'items-start');
    expect(backdrop()).not.toHaveClass('items-center');
    expect(screen.getByRole('dialog')).toHaveClass('my-auto');
    rerender(<Dialog open alignTop onClose={vi.fn()} title="Example">Body</Dialog>);
    expect(backdrop()).toHaveClass('overflow-y-auto', 'items-start');
    expect(screen.getByRole('dialog')).not.toHaveClass('my-auto');
  });

  it('does not close on a click on the scroll bar of its layer', () => {
    const onClose = vi.fn();
    render(<Dialog open onClose={onClose} title="Example">Body</Dialog>);
    Object.defineProperty(backdrop(), 'offsetWidth', { value: 1000 });
    Object.defineProperty(backdrop(), 'clientWidth', { value: 985 });
    fireEvent.click(backdrop(), { clientX: 990 });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(backdrop(), { clientX: 980 });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

it('moves the toasts away from its buttons while it is open', () => {
  const marked = () => document.documentElement.hasAttribute('data-toast-drawer');
  const { rerender } = render(<Dialog open onClose={vi.fn()} title="Run"><button type="button">Execute</button></Dialog>);
  expect(marked()).toBe(true);
  rerender(<Dialog open={false} onClose={vi.fn()} title="Run"><button type="button">Execute</button></Dialog>);
  expect(marked()).toBe(false);
});
