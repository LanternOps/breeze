import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFullscreen, type WindowFullscreen } from './fullscreen';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe('no component goes around the module', () => {
  const components = (import.meta as unknown as { glob(paths: string[], options: object): Record<string, string> })
    .glob(['./components/*.tsx', '!./components/*.test.tsx'], { query: '?raw', import: 'default', eager: true });

  it('the components do not touch the page full screen themselves', () => {
    expect(Object.keys(components)).toContain('./components/DesktopViewer.tsx');
    expect(Object.keys(components)).toContain('./components/ViewerToolbar.tsx');
    for (const [name, source] of Object.entries(components)) {
      expect(source, name).not.toMatch(/fullscreenElement|requestFullscreen|document\.exitFullscreen|fullscreenchange/);
    }
  });
});

describe('the page form', () => {
  let element: Element | null;
  const request = vi.fn(async () => {});
  const exit = vi.fn(async () => {});
  beforeEach(() => {
    element = null;
    request.mockClear();
    exit.mockClear();
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => element });
    Object.assign(document.documentElement, { requestFullscreen: request });
    Object.assign(document, { exitFullscreen: exit });
  });
  afterEach(() => {
    Reflect.deleteProperty(document, 'fullscreenElement');
    Reflect.deleteProperty(document, 'exitFullscreen');
    Reflect.deleteProperty(document.documentElement, 'requestFullscreen');
  });

  it('is what a host without a window form gets', () => {
    expect(createFullscreen(undefined).form).toBe('page');
  });

  it('asks the page within the call, while the click or key still counts as a user gesture', () => {
    const fullscreen = createFullscreen(undefined);
    void fullscreen.toggle();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.contexts[0]).toBe(document.documentElement);
    element = document.documentElement;
    void fullscreen.toggle();
    expect(exit).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('hands a refusal to the caller', async () => {
    request.mockRejectedValueOnce(new Error('no gesture'));
    await expect(createFullscreen(undefined).toggle()).rejects.toThrow('no gesture');
  });

  it('reads the page, and reports fullscreenchange until unsubscribed', () => {
    const fullscreen = createFullscreen(undefined);
    const changed = vi.fn();
    const stop = fullscreen.subscribe(changed);
    expect(fullscreen.active()).toBe(false);
    element = document.body;
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(fullscreen.active()).toBe(true);
    expect(changed).toHaveBeenCalledTimes(1);
    stop();
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('leaves the page as it is when the viewer goes away', () => {
    element = document.documentElement;
    createFullscreen(undefined).leave();
    expect(exit).not.toHaveBeenCalled();
  });
});

describe('the window form', () => {
  /** A window whose state also changes from outside, as with a window manager's key. */
  function fakeWindow(start = false) {
    let state = start;
    const handlers = new Set<() => void>();
    const become = async (next: boolean) => {
      state = next;
      for (const h of [...handlers]) h();
      await flush();
    };
    const win = {
      isFullscreen: vi.fn(async () => state),
      setFullscreen: vi.fn(async (on: boolean) => { void become(on); }),
      onChange: vi.fn((handler: () => void) => {
        handlers.add(handler);
        return () => { handlers.delete(handler); };
      }),
    } satisfies WindowFullscreen;
    return { win, become, handlers };
  }

  it('turns the window on and off and never asks the page', async () => {
    const request = vi.fn(async () => {});
    Object.assign(document.documentElement, { requestFullscreen: request });
    const { win } = fakeWindow();
    const fullscreen = createFullscreen(win);
    expect(fullscreen.form).toBe('window');
    fullscreen.subscribe(() => {});
    await fullscreen.toggle();
    await flush();
    expect(fullscreen.active()).toBe(true);
    await fullscreen.toggle();
    await flush();
    expect(fullscreen.active()).toBe(false);
    expect(win.setFullscreen.mock.calls).toEqual([[true], [false]]);
    expect(request).not.toHaveBeenCalled();
    Reflect.deleteProperty(document.documentElement, 'requestFullscreen');
  });

  it('follows a change made outside, and the next toggle goes out of it', async () => {
    const { win, become } = fakeWindow();
    const fullscreen = createFullscreen(win);
    const changed = vi.fn();
    fullscreen.subscribe(changed);
    await become(true);
    expect(fullscreen.active()).toBe(true);
    expect(changed).toHaveBeenCalledTimes(1);
    await fullscreen.toggle();
    expect(win.setFullscreen).toHaveBeenLastCalledWith(false);
  });

  it('toggles from the real state, also when no change was reported', async () => {
    const { win } = fakeWindow(true);
    await createFullscreen(win).toggle();
    expect(win.setFullscreen.mock.calls).toEqual([[false]]);
  });

  it('knows a window that starts in full screen', async () => {
    const fullscreen = createFullscreen(fakeWindow(true).win);
    const changed = vi.fn();
    fullscreen.subscribe(changed);
    await flush();
    expect(fullscreen.active()).toBe(true);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('reports only real changes', async () => {
    const { win, become } = fakeWindow();
    const changed = vi.fn();
    createFullscreen(win).subscribe(changed);
    await become(false);
    await become(true);
    await become(true);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('an answer that arrives late does not undo a newer one', async () => {
    const answers: Array<(on: boolean) => void> = [];
    let changedOutside = () => {};
    const fullscreen = createFullscreen({
      isFullscreen: () => new Promise((resolve) => { answers.push(resolve); }),
      setFullscreen: async () => {},
      onChange: (handler) => { changedOutside = handler; return () => {}; },
    });
    fullscreen.subscribe(() => {});
    changedOutside();
    expect(answers).toHaveLength(2);
    answers[1](true);
    await flush();
    answers[0](false);
    await flush();
    expect(fullscreen.active()).toBe(true);
  });

  it('listens to the window once for all subscribers, and stops with the last', async () => {
    const { win, handlers } = fakeWindow();
    const fullscreen = createFullscreen(win);
    const [a, b] = [vi.fn(), vi.fn()];
    const stopA = fullscreen.subscribe(a);
    const stopB = fullscreen.subscribe(b);
    expect(win.onChange).toHaveBeenCalledTimes(1);
    stopA();
    expect(handlers.size).toBe(1);
    stopB();
    expect(handlers.size).toBe(0);
    fullscreen.subscribe(a);
    expect(handlers.size).toBe(1);
  });

  it('takes the window out of full screen when the viewer goes away, also before the change was reported', async () => {
    const { win, become } = fakeWindow();
    const fullscreen = createFullscreen(win);
    fullscreen.subscribe(() => {});
    await become(true);
    fullscreen.leave();
    expect(win.setFullscreen.mock.calls).toEqual([[false]]);

    win.setFullscreen.mockReset().mockResolvedValue(undefined); // asked for, not there yet
    await become(false);
    await fullscreen.toggle();
    expect(fullscreen.active()).toBe(false);
    fullscreen.leave();
    expect(win.setFullscreen.mock.calls).toEqual([[true], [false]]);
  });

  it('logs a state it cannot read and a window it cannot reset; a failed toggle goes to the caller', async () => {
    const { win, become } = fakeWindow();
    const fullscreen = createFullscreen(win);
    fullscreen.subscribe(() => {});
    await become(true);
    const err = new Error('no ipc');
    win.isFullscreen.mockRejectedValueOnce(err);
    await become(false);
    expect(warn).toHaveBeenLastCalledWith('Could not read whether the window is in full screen:', err);
    win.setFullscreen.mockRejectedValue(err);
    fullscreen.leave();
    await flush();
    expect(warn).toHaveBeenLastCalledWith('Could not take the window out of full screen:', err);
    await expect(fullscreen.toggle()).rejects.toBe(err);
  });
});
