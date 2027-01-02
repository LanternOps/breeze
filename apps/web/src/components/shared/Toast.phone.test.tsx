import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ToastContainer, { _resetToastQueueForTests, showToast } from './Toast';
import { Dialog } from './Dialog';
import { Drawer } from './Drawer';

const HEIGHT = 740;
/** What a browser measures: the window on top and the bar by these, the stack by its height. */
let panel = { top: 0, bottom: 0 };
let bar = { top: 0, bottom: 0 };
let stackHeight = 50;

const rect = ({ top, bottom }: { top: number; bottom: number }) =>
  ({ top, bottom, left: 0, right: 360, width: 360, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

beforeEach(() => {
  _resetToastQueueForTests();
  vi.stubGlobal('innerWidth', 360);
  vi.stubGlobal('innerHeight', HEIGHT);
  stackHeight = 50;
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.dataset.testid === 'toast-container' ? stackHeight : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.getAttribute('role') === 'dialog') return rect(panel);
    if (this.getAttribute('role') === 'toolbar' || this.hasAttribute('data-selection-bar')) return rect(bar);
    return rect({ top: 0, bottom: 0 });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

const say = () => act(() => showToast({ type: 'success', message: 'Saved', duration: 0 }));
const stack = () => screen.getByTestId('toast-container').style;
const windowOf = (open = true) => (
  <><Dialog open={open} onClose={() => {}} title="Send invoice"><button type="button">Send</button></Dialog><ToastContainer /></>
);

describe('messages on a phone', () => {
  it('a wide message leaves the same room on the left as on the right', () => {
    render(<ToastContainer />);
    say();
    const room = 'calc(100vw - var(--breeze-toast-right, 1.5rem) - 1.5rem)';
    const message = screen.getByText('Saved').closest<HTMLElement>('.shadow-lg')!;
    expect(message.style.maxWidth).toBe(`min(400px, ${room})`);
    expect(message.style.minWidth).toBe(`min(280px, ${room})`);
  });

  it('stand above a window that leaves room there', async () => {
    panel = { top: 290, bottom: 450 };
    render(windowOf());
    say();
    await vi.waitFor(() => expect(stack().top).toBe('8px'));
    expect(stack().bottom).toBe('auto');
  });

  it('stand right under a short window at the top, where the keyboard on the screen does not cover them', async () => {
    panel = { top: 0, bottom: 300 };
    render(windowOf());
    say();
    await vi.waitFor(() => expect(stack().top).toBe('308px'));
    expect(stack().bottom).toBe('auto');
  });

  it('stand in the window when the keyboard leaves no room under it', async () => {
    vi.stubGlobal('visualViewport', Object.assign(new EventTarget(), { height: 340 }));
    panel = { top: 0, bottom: 300 };
    render(windowOf());
    say();
    await vi.waitFor(() => expect(stack().top).toBe('125px'));
  });

  it('stand in the middle of a window that leaves none, off its head and its buttons', async () => {
    panel = { top: 50, bottom: 690 };
    render(windowOf());
    say();
    await vi.waitFor(() => expect(stack().top).toBe('345px'));
  });

  it('stay off the buttons of a small window that several messages do not fit beside', async () => {
    panel = { top: 240, bottom: 500 };
    stackHeight = 300;
    render(windowOf());
    say();
    await vi.waitFor(() => expect(stack().top).toBe('112px'));
  });

  it('stand in the middle of a drawer', async () => {
    panel = { top: 0, bottom: HEIGHT };
    render(<><Drawer open onClose={() => {}} title="Edit">text</Drawer><ToastContainer /></>);
    say();
    await vi.waitFor(() => expect(stack().top).toBe('345px'));
  });

  it('move when a window opens under them, and back when it closes', async () => {
    panel = { top: 50, bottom: 690 };
    const { rerender } = render(windowOf(false));
    say();
    expect(stack().bottom).toBe('var(--breeze-toast-bottom, 1.5rem)');
    rerender(windowOf(true));
    await vi.waitFor(() => expect(stack().top).toBe('345px'));
    rerender(windowOf(false));
    await vi.waitFor(() => expect(stack().bottom).toBe('var(--breeze-toast-bottom, 1.5rem)'));
  });

  it('still move for a window that opens after a page change, which puts a new body in place', async () => {
    panel = { top: 50, bottom: 690 };
    render(<ToastContainer />);
    say();
    const place = stack();
    const old = document.body;
    const next = document.createElement('body');
    next.append(...old.childNodes);
    old.replaceWith(next);
    const dialog = document.createElement('div');
    try {
      await new Promise((done) => { setTimeout(done, 50); });
      dialog.className = 'dialog-panel';
      dialog.setAttribute('role', 'dialog');
      next.append(dialog);
      await vi.waitFor(() => expect(place.top).toBe('345px'));
    } finally {
      dialog.remove();
      old.append(...next.childNodes);
      next.replaceWith(old);
    }
  });

  it('are measured again once the window has finished coming in', async () => {
    // It grows from 95 %: at first there seems to be room above it.
    panel = { top: 70, bottom: 670 };
    render(windowOf());
    say();
    await vi.waitFor(() => expect(stack().top).toBe('8px'));
    await new Promise((done) => { setTimeout(done, 50); });
    panel = { top: 55, bottom: 685 };
    act(() => { screen.getByRole('dialog').dispatchEvent(new Event('animationend', { bubbles: true })); });
    await vi.waitFor(() => expect(stack().top).toBe('345px'));
  });

  it('stand above the bar that is docked to the lower edge', async () => {
    bar = { top: 635, bottom: HEIGHT };
    render(<><div role="toolbar" style={{ position: 'fixed' }} /><ToastContainer /></>);
    say();
    await vi.waitFor(() => expect(stack().bottom).toBe('113px'));
  });

  it('stand above a bar that leaves the row of an iPhone\'s own bar free', async () => {
    bar = { top: 601, bottom: HEIGHT - 34 };
    render(<><div role="toolbar" style={{ position: 'fixed' }} /><ToastContainer /></>);
    say();
    await vi.waitFor(() => expect(stack().bottom).toBe('147px'));
  });

  it('stand above a bar for selected rows that is no toolbar', async () => {
    bar = { top: 635, bottom: HEIGHT };
    render(<><div data-selection-bar="" style={{ position: 'fixed' }} /><ToastContainer /></>);
    say();
    await vi.waitFor(() => expect(stack().bottom).toBe('113px'));
  });

  it('are no higher than the room above a tall bar when there are many', async () => {
    bar = { top: 500, bottom: HEIGHT };
    render(<><div role="toolbar" style={{ position: 'fixed' }} /><ToastContainer /></>);
    for (let i = 0; i < 5; i += 1) act(() => showToast({ type: 'success', message: `Saved ${i}`, duration: 0 }));
    await vi.waitFor(() => expect(stack().maxHeight).toMatch(/^min\(100dvh - 8rem, 100dvh - 248px /));
  });

  it('take no notice of a toolbar inside the page', async () => {
    bar = { top: 635, bottom: HEIGHT };
    render(<><div role="toolbar" /><ToastContainer /></>);
    say();
    await new Promise((done) => { setTimeout(done, 50); });
    expect(stack().bottom).toBe('var(--breeze-toast-bottom, 1.5rem)');
  });

  it('stay where they were on a wide screen', async () => {
    vi.stubGlobal('innerWidth', 1280);
    panel = { top: 50, bottom: 690 };
    render(windowOf());
    say();
    await new Promise((done) => { setTimeout(done, 50); });
    expect(stack().top).toBe('var(--breeze-toast-top, auto)');
  });
});
