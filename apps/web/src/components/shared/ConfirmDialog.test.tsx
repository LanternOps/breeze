import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { useLayoutEffect, useRef, useState } from 'react';
import { ConfirmDialog } from './ConfirmDialog';

/**
 * #3705 — the failure this file exists for.
 *
 * A ConfirmDialog closes by tearing its portal out of the DOM. On a REAL
 * double-click the second physical press is hit-tested AFTER that teardown,
 * against whatever now occupies those coordinates — a device row, a bulk
 * action bar, a grid card. So the hazard is not a duplicate of the action the
 * user just confirmed; it is an UNRELATED action firing from the second half
 * of the gesture.
 *
 * jsdom has no layout and no hit-testing, so it cannot decide for itself which
 * element the second press lands on. What it CAN pin is the part that is
 * actually ours: the browser hands that press to the element underneath
 * carrying `detail === 2` (the platform click counter is derived from the
 * button, time and distance between presses, never from the hit-test target),
 * and the guard must swallow it. These tests deliver that press explicitly,
 * which is what a browser does — only without asking jsdom to compute the
 * target.
 */

/** A brand-new, deliberate press. */
function firstPress(el: HTMLElement) {
  fireEvent.mouseDown(el, { detail: 1 });
  fireEvent.mouseUp(el, { detail: 1 });
  fireEvent.click(el, { detail: 1 });
}

/** The second half of a double-click, as the browser delivers it. */
function secondPress(el: HTMLElement) {
  fireEvent.mouseDown(el, { detail: 2 });
  fireEvent.mouseUp(el, { detail: 2 });
  fireEvent.click(el, { detail: 2 });
}

describe('ConfirmDialog — double-click safety (#3705)', () => {
  beforeEach(() => {
    // Testing Library unmounts the previous test's tree between tests, and an
    // unmounting Dialog can arm the guard. Retire it with a fresh single press
    // so no test inherits an armed guard from its predecessor.
    fireEvent.mouseDown(document.body, { detail: 1 });
  });

  describe('the confirm button itself fires once per open dialog', () => {
    function StayOpen({ onConfirm, isLoading }: { onConfirm: () => void; isLoading?: boolean }) {
      // Deliberately does NOT close on confirm — this isolates the latch from
      // the unmount. A call site that unmounts is protected by the unmount too;
      // one that keeps the dialog mounted behind a spinner has only the latch.
      return (
        <ConfirmDialog
          open
          onClose={() => {}}
          onConfirm={onConfirm}
          title="Reboot the fleet"
          message="This reboots every selected device."
          confirmTestId="confirm"
          isLoading={isLoading}
        />
      );
    }

    it('ignores the second click of a double-click on a dialog that stays mounted', () => {
      const onConfirm = vi.fn();
      render(<StayOpen onConfirm={onConfirm} />);

      const confirm = screen.getByTestId('confirm');
      firstPress(confirm);
      secondPress(confirm);

      // `disabled={isLoading}` cannot hold here — it reads a value captured at
      // render, still false on the second click. The ref reads current.
      expect(onConfirm).toHaveBeenCalledTimes(1);
    });

    it('releases the latch when an in-flight action settles, so a failure is retryable', () => {
      const onConfirm = vi.fn();
      const { rerender } = render(<StayOpen onConfirm={onConfirm} isLoading={false} />);

      firstPress(screen.getByTestId('confirm'));
      expect(onConfirm).toHaveBeenCalledTimes(1);

      // Action runs, then fails and leaves the dialog open. The call sites that
      // do this (ContractEditor, InvoiceActions, QuoteActions, …) rely on the
      // user being able to press Confirm again.
      rerender(<StayOpen onConfirm={onConfirm} isLoading />);
      rerender(<StayOpen onConfirm={onConfirm} isLoading={false} />);

      firstPress(screen.getByTestId('confirm'));
      expect(onConfirm).toHaveBeenCalledTimes(2);
    });

    it('releases the latch in the same commit that re-enables Confirm', () => {
      // A render driven by a network response (not by an event) commits the
      // enabled button, then runs passive effects in a later task. A press that
      // lands in between used to hit a still-held latch and do nothing. This
      // probe presses from a layout effect: after the DOM shows Confirm enabled,
      // before any passive effect has run.
      function PressWhenSettled({ isLoading }: { isLoading: boolean }) {
        const wasLoading = useRef(isLoading);
        useLayoutEffect(() => {
          if (wasLoading.current && !isLoading) {
            screen.getByTestId('confirm').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
          }
          wasLoading.current = isLoading;
        }, [isLoading]);
        return null;
      }
      const onConfirm = vi.fn();
      // The probe must come AFTER the dialog: layout effects run in tree order,
      // so the dialog's own release has run by the time the probe presses.
      const tree = (isLoading: boolean) => (
        <>
          <StayOpen onConfirm={onConfirm} isLoading={isLoading} />
          <PressWhenSettled isLoading={isLoading} />
        </>
      );
      const { rerender } = render(tree(false));

      firstPress(screen.getByTestId('confirm'));
      rerender(tree(true));
      rerender(tree(false));

      expect(onConfirm).toHaveBeenCalledTimes(2);
    });

    // React 19 does not propagate a handler throw back through dispatchEvent —
    // it re-reports it as a window `error` event. Swallowing that event keeps
    // the throw from failing the worker while still exercising the real path.
    it('releases the latch when onConfirm throws, instead of killing the button', () => {
      const swallow = (e: ErrorEvent) => e.preventDefault();
      window.addEventListener('error', swallow);
      try {
        const onConfirm = vi.fn(() => {
          throw new Error('boom');
        });
        render(<StayOpen onConfirm={onConfirm} />);
        const confirm = screen.getByTestId('confirm');

        // A synchronous throw never reaches the close or the isLoading toggle,
        // so a latch left set would make Confirm dead for the rest of its life.
        firstPress(confirm);
        firstPress(confirm);
        expect(onConfirm).toHaveBeenCalledTimes(2);
      } finally {
        window.removeEventListener('error', swallow);
      }
    });
  });

  describe('the tail of the gesture cannot reach what was underneath', () => {
    function Harness({ underneath }: { underneath: () => void }) {
      const [open, setOpen] = useState(true);
      return (
        <>
          {/* Stands in for the list the confirm button is centred over. */}
          <button type="button" data-testid="underneath" onClick={underneath}>
            wake
          </button>
          <ConfirmDialog
            open={open}
            onClose={() => setOpen(false)}
            onConfirm={() => setOpen(false)}
            title="Reboot host-alpha"
            message="This reboots host-alpha."
            confirmTestId="confirm"
          />
        </>
      );
    }

    it('swallows the second press after the dialog is torn down', () => {
      const underneath = vi.fn();
      render(<Harness underneath={underneath} />);

      firstPress(screen.getByTestId('confirm'));
      expect(screen.queryByTestId('confirm')).toBeNull();

      secondPress(screen.getByTestId('underneath'));

      // Without the guard this is 1: an unrelated fleet Wake, queued by the
      // half of a double-click the user never aimed at anything.
      expect(underneath).not.toHaveBeenCalled();
    });

    it('still lets the next deliberate click through', () => {
      const underneath = vi.fn();
      render(<Harness underneath={underneath} />);

      firstPress(screen.getByTestId('confirm'));
      firstPress(screen.getByTestId('underneath'));

      expect(underneath).toHaveBeenCalledTimes(1);
    });

    it('does not eat a deliberate double-click aimed at the list afterwards', () => {
      const underneath = vi.fn();
      render(<Harness underneath={underneath} />);

      firstPress(screen.getByTestId('confirm'));

      // A NEW gesture opens with detail 1, which stands the guard down before
      // its own second press arrives — so both clicks land.
      const target = screen.getByTestId('underneath');
      firstPress(target);
      secondPress(target);

      expect(underneath).toHaveBeenCalledTimes(2);
    });

    it('leaves keyboard-driven clicks alone (they report detail 0)', () => {
      const underneath = vi.fn();
      render(<Harness underneath={underneath} />);

      firstPress(screen.getByTestId('confirm'));
      fireEvent.click(screen.getByTestId('underneath'), { detail: 0 });

      expect(underneath).toHaveBeenCalledTimes(1);
    });

    it('guards a Cancel press too — same teardown, same hole', () => {
      const underneath = vi.fn();
      render(<Harness underneath={underneath} />);

      firstPress(screen.getByText('Cancel'));
      expect(screen.queryByTestId('confirm')).toBeNull();

      secondPress(screen.getByTestId('underneath'));
      expect(underneath).not.toHaveBeenCalled();
    });

    // The guard is scoped to teardowns a completed click could have caused. An
    // Escape close has no gesture in flight, so arming there would only create
    // the opposite bug: eating a deliberate click that the platform happens to
    // count as the second of a pair. Same reasoning covers an async settle and
    // a route change, and it is what keeps StrictMode's extra cleanup inert.
    //
    // The interesting ordering is a press that starts INSIDE the dialog and
    // never completes a click there — dragging out a text selection, then
    // dismissing with Escape. Keying the arm condition on `mousedown` would arm
    // here and eat the user's next click; keying it on `click` does not. A test
    // that reaches Escape without any preceding press inside the dialog passes
    // under either rule and so proves nothing, which is why this one presses
    // first.
    it('does NOT arm after a press inside the dialog that ends in Escape', () => {
      const underneath = vi.fn();
      render(<Harness underneath={underneath} />);

      const backdrop = document.querySelector('.dialog-backdrop') as HTMLElement;
      const message = screen.getByText('This reboots host-alpha.');
      fireEvent.mouseDown(message, { detail: 1 });
      fireEvent.mouseUp(message, { detail: 1 });

      fireEvent.keyDown(backdrop, { key: 'Escape' });
      expect(screen.queryByTestId('confirm')).toBeNull();

      secondPress(screen.getByTestId('underneath'));
      expect(underneath).toHaveBeenCalledTimes(1);
    });

    // The module keeps a single active guard (`disarmActiveGestureTailGuard`),
    // so two dialogs closing back to back must not leave a stale listener
    // behind or double-suppress.
    it('survives two dialogs closing back to back', () => {
      const underneath = vi.fn();
      const { unmount } = render(<Harness underneath={underneath} />);
      firstPress(screen.getByTestId('confirm'));
      unmount();

      render(<Harness underneath={underneath} />);
      firstPress(screen.getByTestId('confirm'));

      secondPress(screen.getByTestId('underneath'));
      expect(underneath).not.toHaveBeenCalled();

      firstPress(screen.getByTestId('underneath'));
      expect(underneath).toHaveBeenCalledTimes(1);
    });
  });
});

describe('ConfirmDialog focus while loading', () => {
  it('keeps the confirm button focusable (aria-disabled) so focus never drops to body mid-request', () => {
    const { rerender } = render(
      <ConfirmDialog open onClose={() => {}} onConfirm={() => {}} title="t" message="m" isLoading={false} confirmTestId="cd-confirm" />,
    );
    const confirm = screen.getByTestId('cd-confirm');
    confirm.focus();
    rerender(
      <ConfirmDialog open onClose={() => {}} onConfirm={() => {}} title="t" message="m" isLoading confirmTestId="cd-confirm" />,
    );
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    expect(confirm).not.toBeDisabled();
    expect(document.activeElement).toBe(confirm);
  });
});

describe('ConfirmDialog — confirmDisabled (#2787)', () => {
  it('blocks Confirm while confirmDisabled, without claiming a request is in flight', () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        open
        onClose={vi.fn()}
        onConfirm={onConfirm}
        title="Delete"
        message="Sure?"
        confirmLabel="Delete"
        confirmDisabled
        confirmTestId="confirm-btn"
      />,
    );

    const confirm = screen.getByTestId('confirm-btn');
    fireEvent.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    // Not `aria-busy`, and still labelled Delete: nothing is happening, the
    // precondition simply is not met yet.
    expect(confirm).toHaveAttribute('aria-busy', 'false');
    expect(confirm).toHaveTextContent('Delete');
  });

  it('allows Confirm once confirmDisabled clears', () => {
    const onConfirm = vi.fn();
    const view = render(
      <ConfirmDialog
        open
        onClose={vi.fn()}
        onConfirm={onConfirm}
        title="Delete"
        message="Sure?"
        confirmDisabled
        confirmTestId="confirm-btn"
      />,
    );
    view.rerender(
      <ConfirmDialog
        open
        onClose={vi.fn()}
        onConfirm={onConfirm}
        title="Delete"
        message="Sure?"
        confirmDisabled={false}
        confirmTestId="confirm-btn"
      />,
    );
    fireEvent.click(screen.getByTestId('confirm-btn'));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

describe('ConfirmDialog — a dangerous control in its content', () => {
  const Host = ({ startOnCancel }: { startOnCancel?: boolean }) => {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>Open</button>
        <ConfirmDialog open={open} onClose={() => setOpen(false)} onConfirm={vi.fn()} title="Stop" message="Sure?" startOnCancel={startOnCancel}>
          <button type="button">Force</button>
        </ConfirmDialog>
      </>
    );
  };
  const nextFrame = () => act(async () => { await new Promise((resolve) => requestAnimationFrame(() => resolve(null))); });

  it('starts on Cancel when asked to, and gives the focus back to the button that opened it', async () => {
    render(<Host startOnCancel />);
    screen.getByText('Open').focus();
    fireEvent.click(screen.getByText('Open'));
    expect(screen.getByText('Cancel')).toHaveFocus();
    await nextFrame();
    expect(screen.getByText('Cancel')).toHaveFocus();
    fireEvent.click(screen.getByText('Cancel'));
    expect(screen.getByText('Open')).toHaveFocus();
  });

  it('starts on the first control of its content otherwise, such as a note field', async () => {
    render(<Host />);
    fireEvent.click(screen.getByText('Open'));
    await nextFrame();
    expect(screen.getByText('Force')).toHaveFocus();
  });
});

describe('ConfirmDialog — a message with a list', () => {
  it('is valid HTML: nothing for the browser to repair', () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const message = <><ul><li>Zoom 6.4</li></ul><p>Install it anyway?</p></>;
    render(<ConfirmDialog open onClose={vi.fn()} onConfirm={vi.fn()} title="Held" message={message} />);
    expect(screen.getByRole('listitem')).toHaveTextContent('Zoom 6.4');
    expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([]);
    warn.mockRestore();
    expect(screen.getByRole('list').closest('p')).toBeNull();
    // The look of the message is the same as for plain text.
    expect(screen.getByRole('list').parentElement).toHaveClass('mt-1', 'text-sm', 'text-muted-foreground');
  });
});

describe('ConfirmDialog while its request runs', () => {
  const ways: Array<[string, () => void]> = [
    ['Escape', () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })],
    // The pressed button lost the focus: the key reaches the page, not the window.
    ['Escape without focus in it', () => { (document.activeElement as HTMLElement | null)?.blur(); fireEvent.keyDown(document.body, { key: 'Escape' }); }],
    ['a click beside it', () => fireEvent.click(screen.getByRole('dialog').parentElement!)],
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
  ];
  const ask = (props: { isLoading?: boolean; closeWhileLoading?: boolean }) => {
    const onClose = vi.fn();
    const draw = (more: typeof props) => (
      <ConfirmDialog open onClose={onClose} onConfirm={vi.fn()} title="Delete 2 drafts" message="They are gone for good." confirmTestId="confirm" {...more} />
    );
    const view = render(draw(props));
    return { onClose, change: (more: typeof props) => view.rerender(draw(more)) };
  };

  it.each(ways)('stays open on %s, and closes that way once the request has ended', (_name, close) => {
    const { onClose, change } = ask({ isLoading: true });
    close();
    expect(onClose).not.toHaveBeenCalled();
    change({ isLoading: false });
    close();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each(ways)('a question that only waits for something it reads closes on %s', (_name, close) => {
    const { onClose } = ask({ isLoading: true, closeWhileLoading: true });
    expect(screen.getByRole('button', { name: 'Cancel' })).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('confirm')).toHaveAttribute('aria-disabled', 'true');
    close();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('ConfirmDialog on a narrow screen', () => {
  // Without it a long word, a table or a field widens the column past the window, which cuts it off.
  it.each([false, true])('lets its text column get narrower than what is in it (scrollBody %s)', (scrollBody) => {
    render(<ConfirmDialog open onClose={vi.fn()} onConfirm={vi.fn()} title="Delete 2 drafts" message="text" scrollBody={scrollBody} />);
    expect(screen.getByRole('heading', { name: 'Delete 2 drafts' }).parentElement).toHaveClass('min-w-0', 'flex-1', 'break-words');
  });
});

describe('what a screen reader says when the question opens', () => {
  it.each([
    ['a text', 'This cannot be undone.', 'This cannot be undone.'],
    ['more than a text', <><p>5 devices are still there.</p><ul><li>pc-1</li></ul></>, /5 devices are still there\.\s*pc-1/],
  ])('the message belongs to the dialog when it is %s', async (_name, message, said) => {
    render(
      <ConfirmDialog open onClose={vi.fn()} onConfirm={vi.fn()} title="Delete site" message={message}>
        <label>Note<input /></label>
      </ConfirmDialog>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Delete site' });
    expect(dialog).toHaveAccessibleDescription(said);
    // The note is a field of its own, read when the person gets there.
    expect(dialog).not.toHaveAccessibleDescription(/Note/);
  });

  it('two questions on one page have each their own message', () => {
    render(
      <>
        <ConfirmDialog open onClose={vi.fn()} onConfirm={vi.fn()} title="One" message="First" />
        <ConfirmDialog open onClose={vi.fn()} onConfirm={vi.fn()} title="Two" message="Second" />
      </>,
    );
    expect(screen.getByRole('dialog', { name: 'One' })).toHaveAccessibleDescription('First');
    expect(screen.getByRole('dialog', { name: 'Two' })).toHaveAccessibleDescription('Second');
  });
});

describe('how a question looks', () => {
  it.each([
    ['destructive', 1, 'bg-destructive'],
    ['warning', 1, 'bg-warning'],
    ['neutral', 0, 'bg-primary'],
  ] as const)('%s', (variant, icons, button) => {
    render(<ConfirmDialog open onClose={vi.fn()} onConfirm={vi.fn()} title="Dismiss" message="Why?" variant={variant} confirmTestId="confirm" />);
    expect(screen.getByRole('dialog', { name: 'Dismiss' }).querySelectorAll('svg')).toHaveLength(icons);
    expect(screen.getByTestId('confirm')).toHaveClass(button);
  });
});
