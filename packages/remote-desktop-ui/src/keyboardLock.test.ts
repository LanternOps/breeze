import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { getKeyboardLockApi, shouldLockKeyboard, createKeyboardLockController, type KeyboardLockApi } from './keyboardLock';

function fakeApi(lockImpl: () => Promise<void> = async () => {}) {
  return { lock: vi.fn(lockImpl), unlock: vi.fn() } satisfies KeyboardLockApi;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('getKeyboardLockApi', () => {
  it('feature-detects navigator.keyboard.lock (absent on WKWebView and WebKitGTK)', () => {
    expect(getKeyboardLockApi({} as Navigator)).toBeNull();
    expect(getKeyboardLockApi({ keyboard: {} } as unknown as Navigator)).toBeNull();
    const keyboard = { lock: async () => {}, unlock: () => {} };
    expect(getKeyboardLockApi({ keyboard } as unknown as Navigator)).not.toBeNull();
  });
});

describe('shouldLockKeyboard', () => {
  const on = { fullscreen: true, focused: true, connected: true, viewOnly: false };
  it('locks only in fullscreen, focused, connected, sending input', () => {
    expect(shouldLockKeyboard(on)).toBe(true);
    expect(shouldLockKeyboard({ ...on, fullscreen: false })).toBe(false);
    expect(shouldLockKeyboard({ ...on, focused: false })).toBe(false);
    expect(shouldLockKeyboard({ ...on, connected: false })).toBe(false);
    // View-only would swallow Alt-Tab/Win and send them nowhere.
    expect(shouldLockKeyboard({ ...on, viewOnly: true })).toBe(false);
  });
});

describe('keyboard lock controller', () => {
  it('locks once and unlocks once as the condition flips', async () => {
    const api = fakeApi();
    const c = createKeyboardLockController(api);
    c.sync(true);
    c.sync(true);
    await flush();
    expect(api.lock).toHaveBeenCalledTimes(1);
    expect(c.locked()).toBe(true);
    c.sync(false);
    c.sync(false);
    expect(api.unlock).toHaveBeenCalledTimes(1);
    expect(c.locked()).toBe(false);
  });

  it('locks again each time the condition comes back', async () => {
    const api = fakeApi();
    const c = createKeyboardLockController(api);
    for (const want of [true, false, true]) {
      c.sync(want);
      await flush();
    }
    expect(api.lock).toHaveBeenCalledTimes(2);
    expect(c.locked()).toBe(true);
  });

  it('without the API it is a silent no-op (the Send Keys menu remains the way in)', () => {
    const c = createKeyboardLockController(null);
    expect(() => { c.sync(true); c.sync(false); c.release(); }).not.toThrow();
    expect(c.locked()).toBe(false);
  });

  it('a refused lock leaves it unlocked and does not throw', async () => {
    const log = vi.fn();
    const api = fakeApi(async () => { throw new Error('not fullscreen'); });
    const c = createKeyboardLockController(api, log);
    c.sync(true);
    await flush();
    expect(c.locked()).toBe(false);
    expect(log).toHaveBeenCalled();
  });

  it('a lock that resolves after the condition already ended is undone', async () => {
    let resolveLock: () => void = () => {};
    const api = fakeApi(() => new Promise<void>((r) => { resolveLock = r; }));
    const c = createKeyboardLockController(api);
    c.sync(true);
    c.sync(false);
    resolveLock();
    await flush();
    expect(c.locked()).toBe(false);
    expect(api.unlock).toHaveBeenCalled();
  });

  it('release() always unlocks (session end)', async () => {
    const api = fakeApi();
    const c = createKeyboardLockController(api);
    c.sync(true);
    await flush();
    c.release();
    expect(api.unlock).toHaveBeenCalledTimes(1);
    expect(c.locked()).toBe(false);
  });

  describe('with Ctrl, Alt or the Windows key down', () => {
    const none = { ctrlKey: false, altKey: false, metaKey: false };

    it('takes the lock only once all of them are up', async () => {
      const api = fakeApi();
      const c = createKeyboardLockController(api);
      c.noteModifiers({ ...none, ctrlKey: true, altKey: true });
      c.sync(true);
      c.noteModifiers({ ...none, altKey: true });
      await flush();
      expect(api.lock).not.toHaveBeenCalled();
      c.noteModifiers(none);
      await flush();
      expect(api.lock).toHaveBeenCalledTimes(1);
      expect(c.locked()).toBe(true);
    });

    it.each(['ctrlKey', 'altKey', 'metaKey'] as const)('waits for %s when it is the last one', async (last) => {
      const api = fakeApi();
      const c = createKeyboardLockController(api);
      c.noteModifiers({ ...none, [last]: true });
      c.sync(true);
      await flush();
      expect(api.lock).not.toHaveBeenCalled();
      c.noteModifiers(none);
      expect(api.lock).toHaveBeenCalledTimes(1);
    });

    it('keeps a lock it already has', async () => {
      const api = fakeApi();
      const c = createKeyboardLockController(api);
      c.sync(true);
      await flush();
      c.noteModifiers({ ...none, altKey: true });
      c.sync(true);
      c.noteModifiers(none);
      await flush();
      expect(api.lock).toHaveBeenCalledTimes(1);
      expect(api.unlock).not.toHaveBeenCalled();
    });

    it('takes no lock when full screen ended before the keys were up', async () => {
      const api = fakeApi();
      const c = createKeyboardLockController(api);
      c.noteModifiers({ ...none, metaKey: true });
      c.sync(true);
      c.sync(false);
      c.noteModifiers(none);
      await flush();
      expect(api.lock).not.toHaveBeenCalled();
    });

    describe('after the focus was away', () => {
      beforeEach(() => { vi.useFakeTimers(); });
      afterEach(() => { vi.useRealTimers(); });
      const returned = () => {
        const api = fakeApi();
        const c = createKeyboardLockController(api);
        c.noteModifiers({ ...none, altKey: true });
        c.noteModifiers(null);
        c.sync(true);
        return { api, c };
      };

      it('waits for an event that says the keys are up', () => {
        const { api, c } = returned();
        expect(api.lock).not.toHaveBeenCalled();
        c.noteModifiers({ ...none, metaKey: true });
        vi.advanceTimersByTime(5000);
        expect(api.lock).not.toHaveBeenCalled();
        c.noteModifiers(none);
        expect(api.lock).toHaveBeenCalledTimes(1);
      });

      it('locks after a short time when no event comes', () => {
        const { api } = returned();
        vi.advanceTimersByTime(499);
        expect(api.lock).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(api.lock).toHaveBeenCalledTimes(1);
      });

      it('starts the wait again when the focus went once more', () => {
        const { api, c } = returned();
        vi.advanceTimersByTime(400);
        c.sync(false);
        c.noteModifiers(null);
        c.sync(true);
        vi.advanceTimersByTime(400);
        expect(api.lock).not.toHaveBeenCalled();
        vi.advanceTimersByTime(100);
        expect(api.lock).toHaveBeenCalledTimes(1);
      });

      it('takes no lock after the session ended in that time', () => {
        const { api, c } = returned();
        c.release();
        vi.advanceTimersByTime(5000);
        expect(api.lock).not.toHaveBeenCalled();
      });
    });

    it('does not ask again on every key after a refused lock', async () => {
      const api = fakeApi(async () => { throw new Error('not fullscreen'); });
      const c = createKeyboardLockController(api, vi.fn());
      c.sync(true);
      await flush();
      c.noteModifiers({ ...none, ctrlKey: true });
      c.noteModifiers(none);
      await flush();
      expect(api.lock).toHaveBeenCalledTimes(1);
    });
  });
});
