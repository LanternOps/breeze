import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { createRef, useState } from 'react';
import { createPortal } from 'react-dom';
import '../../lib/i18n';
import { Drawer } from './Drawer';

describe('Drawer', () => {
  it('renders nothing when closed', () => {
    render(
      <Drawer open={false} onClose={() => {}} title="Details">
        <p>body</p>
      </Drawer>,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('renders title, children, and dialog semantics when open', () => {
    render(
      <Drawer open onClose={() => {}} title="Details" dataTestId="my-drawer">
        <p>body</p>
      </Drawer>,
    );
    const panel = screen.getByTestId('my-drawer');
    expect(panel).toHaveAttribute('role', 'dialog');
    expect(panel).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByText('Details')).toBeInTheDocument();
    expect(screen.getByText('body')).toBeInTheDocument();
  });

  it('calls onClose on Escape and on backdrop click, but not on panel click', () => {
    const onClose = vi.fn();
    render(
      <Drawer open onClose={onClose} title="T" dataTestId="my-drawer">
        <button type="button">inner</button>
      </Drawer>,
    );
    fireEvent.click(screen.getByText('inner'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('my-drawer-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByTestId('my-drawer'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('suppresses backdrop close when closeDisabled', () => {
    const onClose = vi.fn();
    render(
      <Drawer open onClose={onClose} title="T" dataTestId="my-drawer" closeDisabled>
        <p>body</p>
      </Drawer>,
    );
    fireEvent.click(screen.getByTestId('my-drawer-backdrop'));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('applies a custom width class and the close button works', () => {
    const onClose = vi.fn();
    render(
      <Drawer open onClose={onClose} title="T" width="max-w-xl" dataTestId="my-drawer">
        <p>body</p>
      </Drawer>,
    );
    expect(screen.getByTestId('my-drawer').className).toContain('max-w-xl');
    fireEvent.click(screen.getByLabelText('Close'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // Review finding #4: every drawer used to focus its header Close button
  // first, because it's first in DOM under the FOCUSABLE query — initial
  // focus should land inside the body content instead, so a keyboard user
  // starts on the actual task, not on the exit.
  it('focuses the first focusable element in the body content, not the header close button', async () => {
    render(
      <Drawer open onClose={() => {}} title="T" dataTestId="my-drawer">
        <div>
          <button type="button">Body button</button>
        </div>
      </Drawer>,
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Body button' })),
    );
    expect(document.activeElement).not.toBe(screen.getByTestId('my-drawer-close'));
  });

  it('falls back to focusing the panel when the body has no focusable content', async () => {
    render(
      <Drawer open onClose={() => {}} title="T" dataTestId="my-drawer">
        <p>Nothing focusable here.</p>
      </Drawer>,
    );
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('my-drawer')));
    expect(document.activeElement).not.toBe(screen.getByTestId('my-drawer-close'));
  });

  // Review finding #4 (round 2): FOCUSABLE's `button:not([disabled])` clause
  // matches a button REGARDLESS of its tabindex, so the first node it found in
  // a body that opens with a roving-tabindex radiogroup was a `tabindex="-1"`
  // radio. Focus landed on an UNSELECTED option, and the group's own
  // ArrowRight handler then moved selection off it — one arrow key away from
  // silently selecting the most privileged mode in the AI-agent form.
  it('skips a tabindex="-1" node and focuses the first genuinely tabbable one', async () => {
    render(
      <Drawer open onClose={() => {}} title="T" dataTestId="my-drawer">
        <div>
          <button type="button" tabIndex={-1}>Roving radio</button>
          <button type="button">Real tab stop</button>
        </div>
      </Drawer>,
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Real tab stop' })),
    );
  });

  // Review finding #2: `closeDisabled` guarded ONLY the backdrop, so the two
  // other ways out of a drawer — Escape and the header X — sailed straight
  // past a call site's unsaved-work guard.
  it('suppresses Escape close when closeDisabled', () => {
    const onClose = vi.fn();
    render(
      <Drawer open onClose={onClose} title="T" dataTestId="my-drawer" closeDisabled>
        <p>body</p>
      </Drawer>,
    );
    fireEvent.keyDown(screen.getByTestId('my-drawer'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('renders the close button as aria-disabled with a readable reason when closeDisabled', () => {
    const onClose = vi.fn();
    render(
      <Drawer
        open
        onClose={onClose}
        title="T"
        dataTestId="my-drawer"
        closeDisabled
        closeDisabledReason="Finish the unsaved schedule first."
      >
        <p>body</p>
      </Drawer>,
    );

    const close = screen.getByTestId('my-drawer-close');
    fireEvent.click(close);
    expect(onClose).not.toHaveBeenCalled();
    // aria-disabled, not `disabled`: the control must stay focusable so the
    // reason below is reachable, and so it stays inside the focus trap.
    expect(close).toHaveAttribute('aria-disabled', 'true');
    expect(close).not.toBeDisabled();
    // The reason is a real described-by node, never a `title=` tooltip.
    expect(close).not.toHaveAttribute('title');
    const describedBy = close.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)).toHaveTextContent('Finish the unsaved schedule first.');
  });

  it('with yieldEscapeToModalsAbove, lets Escape through to a modal dialog layered above it', () => {
    const onClose = vi.fn();
    const onWindowEscape = vi.fn();
    const listener = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') onWindowEscape(); };
    window.addEventListener('keydown', listener);
    try {
      const view = render(
        <>
          <Drawer open onClose={onClose} title="T" dataTestId="my-drawer" yieldEscapeToModalsAbove>
            <button type="button">inner</button>
          </Drawer>
          <div role="dialog" aria-modal="true" data-testid="above">above</div>
        </>,
      );
      fireEvent.keyDown(screen.getByText('inner'), { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
      // Not swallowed: the layer above (listening on window) gets it.
      expect(onWindowEscape).toHaveBeenCalledTimes(1);

      view.rerender(
        <Drawer open onClose={onClose} title="T" dataTestId="my-drawer" yieldEscapeToModalsAbove>
          <button type="button">inner</button>
        </Drawer>,
      );
      fireEvent.keyDown(screen.getByText('inner'), { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onWindowEscape).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', listener);
    }
  });

  it('without yieldEscapeToModalsAbove, closes on Escape whatever else is open', () => {
    const onClose = vi.fn();
    render(
      <>
        <Drawer open onClose={onClose} title="T" dataTestId="my-drawer">
          <button type="button">inner</button>
        </Drawer>
        <div role="dialog" aria-modal="true">above</div>
      </>,
    );
    fireEvent.keyDown(screen.getByText('inner'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  describe('when focus leaves the panel', () => {
    function SelfRemoving() {
      const [shown, setShown] = useState(true);
      return (
        <>
          <button type="button">stays</button>
          {shown && <button type="button" onClick={() => setShown(false)}>goes</button>}
        </>
      );
    }

    it('brings focus back into the panel when the focused control unmounts', async () => {
      render(
        <Drawer open onClose={() => {}} title="T" dataTestId="my-drawer">
          <SelfRemoving />
        </Drawer>,
      );
      // Let the open-time focus frame land first, so it cannot mask the recovery.
      await waitFor(() => expect(document.activeElement).toBe(screen.getByText('stays')));
      const goes = screen.getByText('goes');
      goes.focus();
      fireEvent.click(goes);
      expect(screen.queryByText('goes')).toBeNull();
      await waitFor(() => expect(screen.getByTestId('my-drawer').contains(document.activeElement)).toBe(true));
    });

    it('closes on Escape and keeps Tab inside while focus is on the page body', () => {
      const onClose = vi.fn();
      render(
        <Drawer open onClose={onClose} title="T" dataTestId="my-drawer">
          <button type="button">first body</button>
          <button type="button">last body</button>
        </Drawer>,
      );
      (document.activeElement as HTMLElement | null)?.blur();
      expect(document.activeElement).toBe(document.body);
      fireEvent.keyDown(document.body, { key: 'Tab' });
      expect(document.activeElement).toBe(screen.getByTestId('my-drawer-close'));
      (document.activeElement as HTMLElement).blur();
      fireEvent.keyDown(document.body, { key: 'Tab', shiftKey: true });
      expect(document.activeElement).toBe(screen.getByText('last body'));
      (document.activeElement as HTMLElement).blur();
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    // Focus in an element outside the drawer is somewhere it was put (a
    // command palette that is not portaled after the drawer): its keys are
    // left to it. Only focus lost to the page body is the drawer's.
    it('leaves Escape and Tab alone when focus is in an element outside the drawer', () => {
      const onClose = vi.fn();
      render(
        <>
          <button type="button">behind</button>
          <Drawer open onClose={onClose} title="T" dataTestId="my-drawer">
            <button type="button">inner</button>
          </Drawer>
        </>,
      );
      const behind = screen.getByText('behind');
      behind.focus();
      expect(fireEvent.keyDown(behind, { key: 'Escape' })).toBe(true);
      expect(onClose).not.toHaveBeenCalled();
      expect(fireEvent.keyDown(behind, { key: 'Tab' })).toBe(true);
      expect(document.activeElement).toBe(behind);
    });

    it('keeps closeDisabled for Escape from the page body', () => {
      const onClose = vi.fn();
      render(
        <Drawer open onClose={onClose} title="T" dataTestId="my-drawer" closeDisabled>
          <button type="button">inner</button>
        </Drawer>,
      );
      (document.activeElement as HTMLElement | null)?.blur();
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
    });

    it('leaves Escape, Tab and its trap to a modal layered above it', () => {
      const onClose = vi.fn();
      render(
        <>
          <Drawer open onClose={onClose} title="T" dataTestId="my-drawer">
            <button type="button">inner last</button>
          </Drawer>
          {/* Portaled after the drawer, as every overlay above it is. */}
          {createPortal(<div role="dialog" aria-modal="true"><button type="button">above</button></div>, document.body)}
        </>,
      );
      (document.activeElement as HTMLElement | null)?.blur();
      fireEvent.keyDown(document.body, { key: 'Escape' });
      fireEvent.keyDown(document.body, { key: 'Tab' });
      expect(onClose).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(document.body);
      // Its own trap is off too: Tab from its last control is not wrapped.
      const last = screen.getByText('inner last');
      last.focus();
      const tab = fireEvent.keyDown(last, { key: 'Tab' });
      expect(tab).toBe(true); // not prevented
      expect(document.activeElement).toBe(last);
    });
  });

  it('does not mark the close button disabled when closing is allowed', () => {
    render(
      <Drawer open onClose={() => {}} title="T" dataTestId="my-drawer">
        <p>body</p>
      </Drawer>,
    );
    expect(screen.getByTestId('my-drawer-close')).not.toHaveAttribute('aria-disabled');
  });

  describe('open-time focus and headingRef (deterministic frames)', () => {
    afterEach(() => { vi.restoreAllMocks(); });

    /** Holds animation frames until the test flushes them. */
    function holdFrames() {
      const queue = new Map<number, FrameRequestCallback>();
      let next = 1;
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { queue.set(next, cb); return next++; });
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => { queue.delete(id); });
      return {
        pending: () => queue.size,
        flush: () => act(() => {
          const cbs = [...queue.values()];
          queue.clear();
          cbs.forEach((cb) => cb(performance.now()));
        }),
      };
    }

    it('moves focus to the first body control when focus is outside the panel', () => {
      const frames = holdFrames();
      render(
        <Drawer open onClose={() => {}} title="T" dataTestId="my-drawer">
          <button type="button">first</button>
          <button type="button">second</button>
        </Drawer>,
      );
      expect(screen.getByTestId('my-drawer').contains(document.activeElement)).toBe(false);
      expect(frames.pending()).toBe(1);
      frames.flush();
      expect(document.activeElement).toBe(screen.getByText('first'));
    });

    it('leaves focus alone when it is already inside the panel by the time the frame lands', () => {
      const frames = holdFrames();
      render(
        <Drawer open onClose={() => {}} title="T" dataTestId="my-drawer">
          <button type="button">first</button>
          <button type="button">second</button>
        </Drawer>,
      );
      screen.getByText('second').focus();
      frames.flush();
      expect(document.activeElement).toBe(screen.getByText('second'));
    });

    it('headingRef makes the heading programmatically focusable', () => {
      holdFrames();
      const ref = createRef<HTMLHeadingElement>();
      render(
        <Drawer open onClose={() => {}} title="Details" headingRef={ref}>
          <p>body</p>
        </Drawer>,
      );
      const heading = screen.getByRole('heading', { name: 'Details' });
      expect(ref.current).toBe(heading);
      expect(heading.getAttribute('tabindex')).toBe('-1');
      ref.current!.focus();
      expect(document.activeElement).toBe(heading);
    });

    it('a drawer without headingRef has no tabindex on its heading', () => {
      holdFrames();
      render(
        <Drawer open onClose={() => {}} title="Details">
          <p>body</p>
        </Drawer>,
      );
      expect(screen.getByRole('heading', { name: 'Details' }).hasAttribute('tabindex')).toBe(false);
    });
  });
});

describe('Drawer toast offset', () => {
  const attr = () => document.documentElement.hasAttribute('data-toast-drawer');

  it('stamps data-toast-drawer on <html> while open and clears it on close', () => {
    const { rerender } = render(<Drawer open onClose={() => {}} title="A" dataTestId="a"><p>x</p></Drawer>);
    expect(attr()).toBe(true);
    rerender(<Drawer open={false} onClose={() => {}} title="A" dataTestId="a"><p>x</p></Drawer>);
    expect(attr()).toBe(false);
  });

  it('is not set while closed', () => {
    render(<Drawer open={false} onClose={() => {}} title="A"><p>x</p></Drawer>);
    expect(attr()).toBe(false);
  });

  it('stays set while a second drawer is open, clears when the last closes', () => {
    const two = (a: boolean, b: boolean) => (
      <>
        <Drawer open={a} onClose={() => {}} title="A" dataTestId="a"><p>x</p></Drawer>
        <Drawer open={b} onClose={() => {}} title="B" dataTestId="b"><p>y</p></Drawer>
      </>
    );
    const { rerender } = render(two(true, true));
    rerender(two(false, true));
    expect(attr()).toBe(true);
    rerender(two(false, false));
    expect(attr()).toBe(false);
  });

  it('clears on unmount while open', () => {
    const { unmount } = render(<Drawer open onClose={() => {}} title="A"><p>x</p></Drawer>);
    expect(attr()).toBe(true);
    unmount();
    expect(attr()).toBe(false);
  });
});
