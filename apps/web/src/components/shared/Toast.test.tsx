import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/lib/i18n';
import ToastContainer, { showToast, _resetToastQueueForTests } from './Toast';
import { Dialog } from './Dialog';
import { Drawer } from './Drawer';

/** The live region a toast is drawn in; the toast itself is none, or it would be read twice. */
const regionOf = (toast: HTMLElement) => toast.closest('[role]');

describe('ToastContainer', () => {
  beforeEach(() => {
    _resetToastQueueForTests();
  });

  afterEach(() => {
    _resetToastQueueForTests();
  });

  it('renders an error toast with role=alert and aria-live=assertive so screen readers and Playwright role-selectors find it', () => {
    render(<ToastContainer />);

    act(() => {
      showToast({ type: 'error', message: 'NO_MACS: no MAC on file' });
    });

    const toast = screen.getByTestId('toast');
    expect(toast).toHaveAttribute('data-toast-type', 'error');
    expect(toast).toHaveTextContent('NO_MACS: no MAC on file');

    expect(regionOf(toast)).toBe(screen.getByRole('alert'));
    expect(screen.getByRole('alert')).toHaveAttribute('aria-live', 'assertive');
  });

  it('renders a success toast with role=status and aria-live=polite', () => {
    render(<ToastContainer />);

    act(() => {
      showToast({ type: 'success', message: 'Wake packet sent' });
    });

    const toast = screen.getByTestId('toast');
    expect(regionOf(toast)).toBe(screen.getByRole('status'));
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');
    expect(toast).toHaveAttribute('data-toast-type', 'success');
    expect(toast).toHaveTextContent('Wake packet sent');
  });

  it('renders an undo toast with role=status and exposes the Undo button', () => {
    render(<ToastContainer />);
    const onUndo = vi.fn();

    act(() => {
      showToast({ type: 'undo', message: 'Decommissioning...', onUndo });
    });

    const toast = screen.getByTestId('toast');
    expect(regionOf(toast)).toBe(screen.getByRole('status'));
    expect(toast).toHaveAttribute('data-toast-type', 'undo');

    const undoBtn = screen.getByRole('button', { name: /undo/i });
    expect(undoBtn).toBeInTheDocument();
  });

  it('flushes toasts queued before the container mounts (avoids silent-drop on early showToast calls)', async () => {
    // showToast called before any ToastContainer is mounted — the existing
    // production failure mode was that this silently no-op'd. The queue
    // change must surface the toast as soon as the container appears.
    showToast({ type: 'error', message: 'queued-error-message' });
    showToast({ type: 'success', message: 'queued-success-message' });

    render(<ToastContainer />);

    await waitFor(() => {
      const toasts = screen.getAllByTestId('toast');
      expect(toasts).toHaveLength(2);
    });

    expect(screen.getByText('queued-error-message')).toBeInTheDocument();
    expect(screen.getByText('queued-success-message')).toBeInTheDocument();
  });

  it('survives an unmount/remount cycle without losing toasts emitted in the gap', async () => {
    const { unmount } = render(<ToastContainer />);

    unmount();

    // Emit a toast while no container is mounted (e.g., between Astro view
    // transitions). It must land when the next container mounts.
    showToast({ type: 'error', message: 'between-mounts-message' });

    render(<ToastContainer />);

    await waitFor(() => {
      expect(screen.getByText('between-mounts-message')).toBeInTheDocument();
    });
    expect(regionOf(screen.getByTestId('toast'))).toBe(screen.getByRole('alert'));
  });

  it('with two mounted containers, a pre-mount queued toast lands in exactly one and the survivor keeps its registration after the other unmounts', async () => {
    // Model the Astro island duplication / view-transition overlap case:
    // a toast is queued before any container exists, then two containers
    // mount, then the older one unmounts. The newer container's
    // registration must survive.
    showToast({ type: 'error', message: 'pre-mount-queued' });

    const first = render(<ToastContainer />);
    const second = render(<ToastContainer />);

    // The pre-mount queued toast lands in exactly one container (the first
    // to mount drains the shared queue via splice).
    await waitFor(() => {
      const allToasts = screen.getAllByTestId('toast');
      expect(allToasts).toHaveLength(1);
      expect(allToasts[0]).toHaveTextContent('pre-mount-queued');
    });

    // Unmount the older container. Under the old cleanup (unconditional
    // null), this would clobber the second container's registration and
    // subsequent showToast calls would silently queue instead of render.
    first.unmount();

    act(() => {
      showToast({ type: 'success', message: 'after-first-unmount' });
    });

    await waitFor(() => {
      expect(
        within(second.container).getByText('after-first-unmount')
      ).toBeInTheDocument();
    });
  });

  it('with two containers both mounted, a single live showToast renders exactly one toast (#1301 duplicate-island symptom)', async () => {
    // The closest runtime analog of the #1301 "×2 toast" report: two
    // ToastContainers simultaneously mounted/registered (the Astro island
    // duplication / view-transition overlap case), then a SINGLE live
    // showToast call. The single module-level emitter slot means the second
    // mount overwrote the first's registration, so only one container renders
    // the toast — a single emit must produce exactly one DOM toast, never two.
    // (The pre-mount-queue test above exercises the splice-drain path; this
    // one exercises the live-emit path through addToastFn.)
    render(<ToastContainer />);
    render(<ToastContainer />);

    act(() => {
      showToast({ type: 'success', message: 'single-live-emit' });
    });

    await waitFor(() => {
      expect(screen.getByText('single-live-emit')).toBeInTheDocument();
    });
    expect(screen.getAllByTestId('toast')).toHaveLength(1);
  });

  it('renders a warning toast with role=status and the correct data-toast-type', () => {
    render(<ToastContainer />);

    act(() => {
      showToast({ type: 'warning', message: 'heads up' });
    });

    const toast = screen.getByTestId('toast');
    expect(toast).toHaveAttribute('data-toast-type', 'warning');
    // The triangle icon is the only visual cue distinguishing warning from success.
    expect(toast.querySelector('svg.lucide-triangle-alert, svg.lucide-alert-triangle')).not.toBeNull();
    expect(regionOf(toast)).toBe(screen.getByRole('status'));
    expect(toast).toHaveTextContent('heads up');
  });

  it('auto-dismisses after the default 5000ms', async () => {
    vi.useFakeTimers();
    try {
      render(<ToastContainer />);

      act(() => {
        showToast({ type: 'success', message: 'self-dismissing' });
      });

      expect(screen.getByTestId('toast')).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(5000);
      });

      expect(screen.queryByTestId('toast')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps the pre-mount queue and warns instead of growing it forever when nothing drains', async () => {
    // Queueing with no container mounted is legitimate (flush-on-mount, #720), so
    // it must stay silent. But a queue this deep means nothing is draining it —
    // the silent-forever version of that is what let #2014 hide until a manual QA
    // sweep caught it. Cap + warn so the next occurrence announces itself.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    for (let i = 0; i < 50; i++) {
      showToast({ type: 'success', message: `queued-${i}` });
    }
    expect(warn).not.toHaveBeenCalled(); // at the cap, still silent

    showToast({ type: 'success', message: 'queued-50' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/no ToastContainer registered/);

    // Oldest was dropped, newest retained, depth held at the cap.
    render(<ToastContainer />);
    await waitFor(() => {
      expect(screen.getAllByTestId('toast')).toHaveLength(50);
    });
    expect(screen.queryByText('queued-0')).not.toBeInTheDocument();
    expect(screen.getByText('queued-50')).toBeInTheDocument();

    warn.mockRestore();
  });

  // Nested so the registry churn is CONTAINED rather than merely "last in the
  // file": vi.resetModules() perturbs the module registry for everything after
  // it, and a comment is not enforcement — anyone appending a case below would
  // silently inherit a re-evaluated copy. The afterEach here resets the registry
  // back so that can't happen.
  describe('module duplication across Astro islands (#2014)', () => {
    afterEach(() => {
      vi.resetModules();
    });

    // Helper: a genuinely separate evaluation of this module, with the
    // anti-vacuity check baked in so no case can forget it. If the re-import ever
    // starts handing back the cached instance, every test here fails loudly
    // instead of silently degenerating into a same-copy duplicate.
    async function loadDuplicateModule() {
      vi.resetModules();
      const duplicate = await import('./Toast');
      expect(duplicate.default).not.toBe(ToastContainer);
      return duplicate;
    }

    it('delivers a live toast when showToast and ToastContainer come from DUPLICATED copies of this module', async () => {
      // Reproduces the dev-server failure mode directly: the duplicate is a
      // genuinely separate evaluation of Toast.tsx — the same split Astro 7 /
      // Vite 8 dev produces when two islands each get their own module graph.
      // Pre-fix, the container registered into copy B's module-scope `addToastFn`
      // while showToast pushed into copy A's `pendingToasts`, and nothing ever
      // drained it: the toast was silently swallowed. The globalThis-keyed bus
      // makes both copies talk to the same emitter slot.
      const duplicate = await loadDuplicateModule();

      const DuplicatedContainer = duplicate.default;
      render(<DuplicatedContainer />);

      act(() => {
        // Emitter from the ORIGINAL copy; container from the duplicate.
        showToast({ type: 'success', message: 'cross-module-emit' });
      });

      await waitFor(() => {
        expect(screen.getByText('cross-module-emit')).toBeInTheDocument();
      });
      expect(screen.getAllByTestId('toast')).toHaveLength(1);

      // The duplicate's reset must clear the same shared bus the original sees.
      duplicate._resetToastQueueForTests();
    });

    it('drains a pre-mount queued toast across duplicated module copies (queue half of the split)', async () => {
      // The other half of the same split: the toast is queued BEFORE any container
      // exists, then the container mounts from a different module copy. Pre-fix the
      // queue and the drain lived in two different arrays, so the drain found
      // nothing.
      showToast({ type: 'error', message: 'queued-across-copies' });

      const duplicate = await loadDuplicateModule();
      const DuplicatedContainer = duplicate.default;

      render(<DuplicatedContainer />);

      await waitFor(() => {
        expect(screen.getByText('queued-across-copies')).toBeInTheDocument();
      });
      expect(regionOf(screen.getByTestId('toast'))).toBe(screen.getByRole('alert'));

      duplicate._resetToastQueueForTests();
    });

    it('renders exactly ONE toast when containers from two different module copies are both mounted (#1301 must not regress)', async () => {
      // The case that justifies this whole design choice. Sharing the emitter
      // across module copies is only safe if it stays a single OVERWRITABLE slot:
      // had the fix used a window CustomEvent bus, each copy's container would
      // have added its own listener and a single emit would paint two toasts —
      // exactly the #1301 duplicate-toast report. Two containers from two
      // different copies + one emit must still be one toast.
      const duplicate = await loadDuplicateModule();
      const DuplicatedContainer = duplicate.default;

      render(<ToastContainer />);
      render(<DuplicatedContainer />);

      act(() => {
        showToast({ type: 'success', message: 'one-toast-across-copies' });
      });

      await waitFor(() => {
        expect(screen.getByText('one-toast-across-copies')).toBeInTheDocument();
      });
      expect(screen.getAllByTestId('toast')).toHaveLength(1);

      duplicate._resetToastQueueForTests();
    });

    it('keeps the surviving container registered when a container from the OTHER module copy unmounts', async () => {
      // Cross-copy version of the cleanup guard: the unmounting container must
      // only clear the shared slot if it still owns it. If copy A's cleanup
      // unconditionally nulled the bus, copy B's live container would go deaf and
      // every later toast would queue forever — the #2014 symptom re-introduced
      // through the back door.
      const duplicate = await loadDuplicateModule();
      const DuplicatedContainer = duplicate.default;

      const first = render(<ToastContainer />);
      const second = render(<DuplicatedContainer />);

      first.unmount();

      act(() => {
        showToast({ type: 'success', message: 'survives-other-copy-unmount' });
      });

      await waitFor(() => {
        expect(
          within(second.container).getByText('survives-other-copy-unmount')
        ).toBeInTheDocument();
      });

      duplicate._resetToastQueueForTests();
    });
  });
});

describe('ToastContainer action button (#9840 W3)', () => {
  beforeEach(() => _resetToastQueueForTests());
  afterEach(() => _resetToastQueueForTests());

  it('renders a labelled action on any toast type; clicking runs it once and dismisses the toast', () => {
    render(<ToastContainer />);
    const onClick = vi.fn();
    act(() => {
      showToast({ type: 'warning', message: 'Investigations open from the topology map', action: { label: 'Open in side panel', onClick } });
    });
    const button = within(screen.getByTestId('toast')).getByRole('button', { name: 'Open in side panel' });
    act(() => { button.click(); });
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('toast')).not.toBeInTheDocument();
  });

  const showWithAction = (extra: Partial<Parameters<typeof showToast>[0]>) => {
    render(<ToastContainer />);
    const onClick = vi.fn();
    act(() => { showToast({ type: 'warning', message: 'the message', duration: 0, action: { label: 'Show', onClick }, ...extra }); });
    const buttons = within(screen.getByTestId('toast')).getAllByRole('button');
    return { onClick, buttons, action: screen.getByTestId('toast-action'), text: screen.getByText('the message').parentElement! };
  };

  it('with a detail the action stands under the text, before the dismiss button, and works as elsewhere', () => {
    const { onClick, buttons, action, text } = showWithAction({ detail: 'the detail' });
    expect(text).toContainElement(action);
    expect(screen.getByText('the detail').compareDocumentPosition(action)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    // A row of its own that starts at the left edge.
    expect(action.parentElement).toHaveClass('flex', 'justify-start');
    // The order of the Tab key.
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toBe(action);
    expect(buttons.map((button) => button.tabIndex)).toEqual([0, 0]);
    act(() => { action.click(); });
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('toast')).not.toBeInTheDocument();
  });

  it('without a detail the action stays beside the text', () => {
    const { buttons, action, text } = showWithAction({});
    expect(text).not.toContainElement(action);
    expect(action.parentElement).toBe(screen.getByTestId('toast'));
    expect(buttons[0]).toBe(action);
  });

  it('beside a long message the action would leave the text a third of the width, so it stands under it', () => {
    render(<ToastContainer />);
    const message = 'The script was sent to 12 devices. Three of them are offline and run it when they are back.';
    act(() => { showToast({ type: 'warning', message, duration: 0, action: { label: 'Show', onClick: vi.fn() } }); });
    const action = screen.getByTestId('toast-action');
    expect(screen.getByText(message).parentElement).toContainElement(action);
    expect(action.parentElement).toHaveClass('flex', 'justify-start');
    // The order of the Tab key.
    expect(within(screen.getByTestId('toast')).getAllByRole('button')).toEqual([action, screen.getByTestId('toast-dismiss')]);
  });

  const showUndo = (message: string) => {
    render(<ToastContainer />);
    const onUndo = vi.fn();
    act(() => { showToast({ type: 'undo', message, onUndo }); });
    return { onUndo, text: screen.getByText(message).parentElement!, button: screen.getByRole('button', { name: 'Undo' }) };
  };

  it('beside a long message Undo stands under the text too, and works as elsewhere', () => {
    const { onUndo, text, button } = showUndo('The device "reception-desk-04" was taken out of the group "Kiosks of the harbour".');
    expect(text).toContainElement(button);
    expect(button.parentElement).toHaveClass('flex', 'justify-start');
    // The order of the Tab key.
    expect(within(screen.getByTestId('toast')).getAllByRole('button')).toEqual([button, screen.getByTestId('toast-dismiss')]);
    act(() => { button.click(); });
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('toast')).not.toBeInTheDocument();
  });

  it('beside a short message Undo stays in the row', () => {
    const { text, button } = showUndo('Alert dismissed');
    expect(text).not.toContainElement(button);
    expect(button.parentElement).toBe(screen.getByTestId('toast'));
  });

  it('a long message breaks inside a word that is wider than the toast, and keeps the close button in it', () => {
    render(<ToastContainer />);
    act(() => { showToast({ type: 'error', message: `Copy it by hand: https://example.com/sign/${'a'.repeat(400)}` }); });
    expect(screen.getByText(/^Copy it by hand/).parentElement).toHaveClass('min-w-0', 'flex-1', '[overflow-wrap:anywhere]');
  });

  it('the detail is shown whole: nothing clamps it', () => {
    showWithAction({ detail: 'the detail' });
    expect(screen.getByText('the detail').className).not.toMatch(/line-clamp|truncate/);
  });

  it('a toast without an action renders no action button', () => {
    render(<ToastContainer />);
    act(() => { showToast({ type: 'warning', message: 'plain' }); });
    expect(screen.queryByTestId('toast-action')).not.toBeInTheDocument();
  });
});

describe('ToastContainer bottom anchor (#2151)', () => {
  beforeEach(() => _resetToastQueueForTests());
  afterEach(() => {
    _resetToastQueueForTests();
    document.documentElement.removeAttribute('data-toast-rail');
  });

  it('anchors off the --breeze-toast-bottom variable instead of hardcoding one page’s rail clearance', () => {
    render(<ToastContainer />);
    act(() => {
      showToast({ type: 'success', message: 'anchored' });
    });

    const container = screen.getByTestId('toast-container');
    // The lift belongs to the page that has the rail (useToastRailOffset), not
    // to this shared container: a baked-in class moved EVERY page's toasts.
    expect(container.className).not.toMatch(/bottom-24/);
    expect(container.style.bottom).toBe('var(--breeze-toast-bottom, 1.5rem)');
    // Still bottom-right by default — only the offsets became variables.
    expect(container.className).toContain('fixed');
    expect(container.style.right).toBe('var(--breeze-toast-right, 1.5rem)');
  });

  it('reads every edge from a variable, so an open dock can move the stack clear of its composer (#14085)', () => {
    render(<ToastContainer />);
    act(() => {
      showToast({ type: 'success', message: 'T-1 created' });
    });
    const container = screen.getByTestId('toast-container');
    expect(container.style.right).toBe('var(--breeze-toast-right, 1.5rem)');
    expect(container.style.top).toBe('var(--breeze-toast-top, auto)');
    expect(container.style.left).toBe('var(--breeze-toast-left, auto)');
    expect(container.className).not.toContain('right-6');
    // 280px wide at least, unless the screen is narrower than that beside the
    // stack's right edge. Not a percentage: the shrink-wrapped stack would
    // resolve it against itself and let a short toast fall below 280px.
    expect(screen.getByTestId('toast').style.minWidth).toBe('min(280px, calc(100vw - var(--breeze-toast-right, 1.5rem) - 1rem))');
  });

  it('duration 0 keeps the toast until dismissed and copyValue renders a copyable field (#9603)', () => {
    vi.useFakeTimers();
    try {
      render(<ToastContainer />);
      act(() => {
        showToast({ type: 'warning', message: 'Share this link', duration: 0, copyValue: 'https://x.test/i', copyLabel: 'Copy link', copiedLabel: 'Copied' });
      });
      act(() => { vi.advanceTimersByTime(60_000); });
      expect(screen.getByTestId('toast')).toBeInTheDocument();
      expect(screen.getByDisplayValue('https://x.test/i')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ToastContainer over overlays (#11821)', () => {
  beforeEach(() => _resetToastQueueForTests());
  afterEach(() => _resetToastQueueForTests());

  // jsdom does no stacking, so compare the Tailwind z-index each layer
  // carries: the overlays portal after the toast, so a tie puts the toast under.
  const z = (el: Element) => Number(/\bz-\[?(\d+)\]?/.exec(el.className)?.[1]);

  it('stacks above an open Drawer and Dialog, so an error raised from one is visible', () => {
    render(
      <>
        <ToastContainer />
        <Drawer open onClose={() => {}} title="Drawer"><p>body</p></Drawer>
        <Dialog open onClose={() => {}} title="Dialog"><p>body</p></Dialog>
      </>,
    );
    act(() => {
      showToast({ type: 'error', message: 'Unknown tool' });
    });

    const toastZ = z(screen.getByTestId('toast-container'));
    const overlays = document.querySelectorAll('.dialog-backdrop');
    expect(overlays).toHaveLength(2);
    overlays.forEach((overlay) => expect(toastZ).toBeGreaterThan(z(overlay)));
  });

  it('lies under an open menu, so a message that stays does not cover its entries (#14905)', async () => {
    render(<ToastContainer />);
    act(() => showToast({ type: 'warning', message: 'Share this link', duration: 0 }));
    expect(z(screen.getByTestId('toast-container'))).toBe(70);
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    document.body.append(menu);
    await waitFor(() => expect(z(screen.getByTestId('toast-container'))).toBe(10));
    menu.remove();
    await waitFor(() => expect(z(screen.getByTestId('toast-container'))).toBe(70));
  });

  it('lies above an open menu while the keyboard is in it, so its buttons are seen', () => {
    render(<ToastContainer />);
    expect(screen.getByTestId('toast-container')).toHaveClass('focus-within:z-70!');
  });

  it('closes by its Dismiss button', () => {
    render(<ToastContainer />);
    act(() => showToast({ type: 'warning', message: 'Share this link', duration: 0 }));
    expect(screen.getByTestId('toast-dismiss')).toHaveAccessibleName('Dismiss');
    fireEvent.click(screen.getByTestId('toast-dismiss'));
    expect(screen.queryByTestId('toast')).toBeNull();
  });
});

it('announces info politely with a neutral message icon', () => {
  render(<ToastContainer />);
  act(() => showToast({ type: 'info', message: 'New reply' }));
  const toast = screen.getByTestId('toast');
  expect(regionOf(toast)).toBe(screen.getByRole('status'));
  expect(toast.querySelector('.lucide-message-square')).toHaveClass('text-muted-foreground');
});

describe('ToastContainer live regions', () => {
  beforeEach(() => _resetToastQueueForTests());
  afterEach(() => _resetToastQueueForTests());
  const show = (...args: Parameters<typeof showToast>) => act(() => showToast(...args));

  it('has an empty status and an empty alert before the first toast, and both stay after the last one', () => {
    render(<ToastContainer />);
    const status = screen.getByRole('status');
    const alert = screen.getByRole('alert');
    expect(status).toBeEmptyDOMElement();
    expect(alert).toBeEmptyDOMElement();
    show({ type: 'success', message: 'Saved' });
    show({ type: 'error', message: 'Refused' });
    expect(status).toHaveTextContent(/^Saved$/);
    expect(alert).toHaveTextContent(/^Refused$/);
    for (const button of screen.getAllByRole('button', { name: /dismiss/i })) act(() => button.click());
    expect(screen.getByRole('status')).toBe(status);
    expect(screen.getByRole('alert')).toBe(alert);
    expect(status).toBeEmptyDOMElement();
    expect(alert).toBeEmptyDOMElement();
  });

  it('reads one toast, whole, and not the others again', () => {
    render(<ToastContainer />);
    show({ type: 'success', message: 'first' });
    show({ type: 'success', message: 'second' });
    expect(screen.getByRole('status')).toHaveAttribute('aria-atomic', 'false');
    for (const toast of screen.getAllByTestId('toast')) {
      expect(toast).toHaveAttribute('aria-atomic', 'true');
      expect(toast).not.toHaveAttribute('role');
      expect(toast).not.toHaveAttribute('aria-live');
    }
  });

  it('keeps the toasts on screen in the order in which they came, whatever their kind', () => {
    render(<ToastContainer />);
    show({ type: 'success', message: 'one' });
    show({ type: 'error', message: 'two' });
    show({ type: 'success', message: 'three' });
    const order = screen.getAllByTestId('toast').sort((a, b) => Number(a.style.order) - Number(b.style.order)).map((toast) => toast.textContent);
    expect(order).toEqual(['one', 'two', 'three']);
  });

  it('on the red of an error the action takes the colour of its text, elsewhere it is as before', () => {
    render(<ToastContainer />);
    const action = { label: 'Sign in again', onClick: () => {} };
    show({ type: 'error', message: 'Refused', action });
    expect(screen.getByTestId('toast-action')).toHaveClass('text-destructive-foreground', 'underline');
    expect(screen.getByTestId('toast-action')).not.toHaveClass('text-primary');
    show({ type: 'warning', message: 'Careful', action });
    const warning = screen.getAllByTestId('toast-action').find((button) => button.closest('[role="status"]'))!;
    expect(warning).toHaveClass('text-primary');
  });
});

it('makes the message again in the language that arrives later', async () => {
  _resetToastQueueForTests();
  render(<ToastContainer />);
  act(() => showToast({ type: 'error', message: 'No answer came within the time limit. Try again.', messageNow: () => i18n.t('common:loadErrors.timeout') }));
  expect(screen.getByTestId('toast')).toHaveTextContent('No answer came within the time limit. Try again.');
  i18n.addResourceBundle('de-DE', 'common', { loadErrors: { timeout: 'Keine Antwort' } });
  await act(async () => { await i18n.changeLanguage('de-DE'); });
  expect(screen.getByTestId('toast')).toHaveTextContent('Keine Antwort');
  await act(async () => { await i18n.changeLanguage('en'); });
});
