import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ readText: vi.fn(), open: vi.fn(), load: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({ getCurrentWebviewWindow: vi.fn() }));
vi.mock('@tauri-apps/plugin-shell', () => ({ open: mocks.open }));
vi.mock('@tauri-apps/plugin-store', () => ({ load: mocks.load }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ readText: mocks.readText }));

import { createTauriHost } from './tauriHost';
import source from './tauriHost.ts?raw';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const AUTH = { apiUrl: 'https://api.example.test', accessToken: 'tok', sessionId: 's1' };

function setup(userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)') {
  const invoke = vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => undefined);
  const listeners: Array<{ event: string; cb: () => void }> = [];
  const unlisten = vi.fn();
  const listen = vi.fn(async (event: string, cb: () => void) => {
    listeners.push({ event, cb });
    return unlisten;
  });
  const setFullscreen = vi.fn(async (_on: boolean) => {});
  const host = createTauriHost({ invoke, window: () => ({ listen, setFullscreen }), userAgent });
  return { host, invoke, listen, listeners, unlisten, setFullscreen };
}

let warn: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const m of Object.values(mocks)) m.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('createTauriHost (#12355)', () => {
  it('is the native host with every transport allowed, and touches nothing when created', () => {
    const { host, invoke, listen } = setup();
    expect(host.kind).toBe('tauri');
    expect(host.transports).toEqual({ websocketFallback: true, vncSwitch: true });
    expect(invoke).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it('setTitle calls update_session_hostname with the hostname', () => {
    const { host, invoke } = setup();
    host.setTitle('PC-1');
    expect(invoke.mock.calls).toEqual([['update_session_hostname', { hostname: 'PC-1' }]]);
  });

  it('registerSession / registerDevice / unregisterSession call their commands', () => {
    const { host, invoke } = setup();
    host.registerSession('s1');
    host.registerDevice('d1');
    host.unregisterSession();
    expect(invoke.mock.calls).toEqual([
      ['register_session', { sessionId: 's1' }],
      ['register_device', { deviceId: 'd1' }],
      ['unregister_session'],
    ]);
  });

  it('a rejected invoke is logged, never thrown, with the message of the call site', async () => {
    const { host, invoke } = setup();
    const err = new Error('no ipc');
    invoke.mockRejectedValue(err);
    host.setTitle('PC-1');
    host.registerSession('s1');
    host.registerDevice('d1');
    host.registerDevice('d1', 'vnc');
    host.unregisterSession();
    host.unregisterSession('unmount');
    host.unregisterSession('disconnect');
    await flush();
    expect(warn.mock.calls).toEqual([['Failed to update session hostname:', err]]);
    expect(error.mock.calls).toEqual([
      ['Failed to register desktop session:', err],
      ['Failed to register desktop device:', err],
      ['Failed to register vnc device:', err],
      ['Failed to unregister desktop session:', err],
      ['Failed to unregister desktop session on unmount:', err],
      ['Failed to unregister desktop session on disconnect:', err],
    ]);
  });

  it('saveScreenshot calls save_screenshot with the raw bytes and returns the saved path', async () => {
    const { host, invoke } = setup();
    invoke.mockResolvedValue('/pictures/shot.png');
    const bytes = new Uint8Array([1, 2, 3]);
    await expect(host.saveScreenshot(bytes, 'ignored.png')).resolves.toBe('/pictures/shot.png');
    expect(invoke.mock.calls).toEqual([['save_screenshot', bytes]]);
    expect(invoke.mock.calls[0][1]).toBe(bytes);
  });

  it('saveScreenshot rejects with the reason, so the caller can show it', async () => {
    const { host, invoke } = setup();
    invoke.mockRejectedValue('permission denied');
    await expect(host.saveScreenshot(new Uint8Array(), 'x.png')).rejects.toBe('permission denied');
  });

  describe('full screen (#15168)', () => {
    const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

    it.each([
      ['Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0'],
      ['macOS', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)'],
    ])('stays with the page on %s', (_os, userAgent) => {
      expect(setup(userAgent).host.windowFullscreen).toBeUndefined();
    });

    it('sets the window, and reads the real state from our command', async () => {
      const { host, invoke, setFullscreen } = setup(LINUX);
      await host.windowFullscreen!.setFullscreen(true);
      await host.windowFullscreen!.setFullscreen(false);
      expect(setFullscreen.mock.calls).toEqual([[true], [false]]);
      invoke.mockResolvedValue(true);
      await expect(host.windowFullscreen!.isFullscreen()).resolves.toBe(true);
      expect(invoke.mock.calls).toEqual([['is_window_fullscreen']]);
    });

    it('reports a change, and once when listening starts, until unsubscribed', async () => {
      const { host, listeners, unlisten } = setup(LINUX);
      const handler = vi.fn();
      const stop = host.windowFullscreen!.onChange(handler);
      expect(listeners.map((l) => l.event)).toEqual(['window-fullscreen-changed']);
      expect(handler).not.toHaveBeenCalled();
      await flush();
      expect(handler).toHaveBeenCalledTimes(1);
      listeners[0].cb();
      expect(handler).toHaveBeenCalledTimes(2);
      stop();
      expect(unlisten).toHaveBeenCalledTimes(1);
    });

    it('unsubscribed before listening started: stops then, and reports nothing', async () => {
      const { host, unlisten } = setup(LINUX);
      const handler = vi.fn();
      host.windowFullscreen!.onChange(handler)();
      await flush();
      expect(unlisten).toHaveBeenCalledTimes(1);
      expect(handler).not.toHaveBeenCalled();
    });

    it('logs when it cannot listen', async () => {
      const { host, listen } = setup(LINUX);
      const err = new Error('no ipc');
      listen.mockRejectedValue(err);
      host.windowFullscreen!.onChange(() => {});
      await flush();
      expect(warn.mock.calls).toEqual([['Could not listen for a change of full screen:', err]]);
    });
  });

  it('readPasteText reads through the plugin', async () => {
    mocks.readText.mockResolvedValue('native');
    await expect(setup().host.readPasteText()).resolves.toBe('native');
    expect(warn).not.toHaveBeenCalled();
  });

  it('readPasteText falls back to navigator.clipboard when the plugin throws', async () => {
    mocks.readText.mockRejectedValue(new Error('denied'));
    vi.stubGlobal('navigator', { clipboard: { readText: async () => 'browser' } });
    await expect(setup().host.readPasteText()).resolves.toBe('browser');
    expect(warn.mock.calls).toEqual([['Tauri clipboard read failed, trying browser API:', expect.any(Error)]]);
  });

  it('readPasteText is null when both clipboards refuse, and logs both', async () => {
    mocks.readText.mockRejectedValue(new Error('denied'));
    vi.stubGlobal('navigator', { clipboard: { readText: async () => { throw new Error('blocked'); } } });
    await expect(setup().host.readPasteText()).resolves.toBeNull();
    expect(warn.mock.calls.map(([m]: unknown[]) => m)).toEqual([
      'Tauri clipboard read failed, trying browser API:',
      'Browser clipboard read also failed:',
    ]);
  });

  it('sessionEnd.track arms with apiUrl, accessToken and sessionId; track(null) disarms', async () => {
    const { host, invoke } = setup();
    expect(host.sessionEnd.track(AUTH)).toBe(AUTH);
    await flush();
    expect(invoke.mock.calls).toEqual([['arm_session_end', AUTH]]);
    host.sessionEnd.track(null);
    await flush();
    expect(invoke.mock.calls[1]).toEqual(['disarm_session_end', { sessionId: 's1' }]);
  });

  it('sessionEnd.disarm disarms the given session and resolves when the call fails', async () => {
    const { host, invoke } = setup();
    invoke.mockRejectedValue(new Error('no ipc'));
    await expect(host.sessionEnd.disarm('s1')).resolves.toBeUndefined();
    expect(invoke.mock.calls).toEqual([['disarm_session_end', { sessionId: 's1' }]]);
  });

  it('openExternal opens through the shell plugin and leaves a failure to the caller', async () => {
    mocks.open.mockRejectedValue(new Error('no browser'));
    await expect(setup().host.openExternal('https://docs.example.test')).rejects.toThrow('no browser');
    expect(mocks.open).toHaveBeenCalledWith('https://docs.example.test');
  });
});

describe('onWindowClosing', () => {
  it('subscribes to session-window-closing and the unsubscribe stops it', async () => {
    const { host, listeners, unlisten } = setup();
    const handler = vi.fn(async () => {});
    const stop = host.onWindowClosing(handler);
    expect(listeners.map((l) => l.event)).toEqual(['session-window-closing']);
    await flush();
    listeners[0].cb();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(unlisten).not.toHaveBeenCalled();
    stop();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it('an unsubscribe before the subscription is ready still stops it', async () => {
    const { host, unlisten } = setup();
    host.onWindowClosing(async () => {})();
    expect(unlisten).not.toHaveBeenCalled();
    await flush();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it('a failed subscription is logged, never thrown', async () => {
    const { host, listen } = setup();
    const err = new Error('no ipc');
    listen.mockRejectedValue(err);
    const stop = host.onWindowClosing(async () => {});
    await flush();
    expect(warn.mock.calls).toEqual([['Could not listen for the window closing:', err]]);
    expect(stop).not.toThrow();
  });

  // #12129: with Tauri's own close listener registered, Tauri holds every
  // close until the page destroys the window, which a hung page never does.
  it('never registers the Tauri close listener', () => {
    expect(source).not.toMatch(/\.onCloseRequested\(/);
  });
});

describe('prefs', () => {
  // The store is a module-level singleton, so each case loads a fresh module.
  async function freshHost() {
    vi.resetModules();
    const mod = await import('./tauriHost');
    return mod.createTauriHost({ invoke: vi.fn(async () => undefined) });
  }

  it('reads and writes the Tauri store, opened once', async () => {
    const store = { get: vi.fn(async () => ({ audio: true })), set: vi.fn(async () => {}) };
    mocks.load.mockResolvedValue(store);
    const host = await freshHost();
    await expect(host.prefs.get('device:d1')).resolves.toEqual({ audio: true });
    await host.prefs.set('device:d1', { audio: false });
    expect(store.set).toHaveBeenCalledWith('device:d1', { audio: false });
    expect(mocks.load).toHaveBeenCalledTimes(1);
  });

  it('means defaults and a dropped write when the store is unavailable', async () => {
    mocks.load.mockRejectedValue(new Error('corrupt'));
    const host = await freshHost();
    await expect(host.prefs.get('defaults')).resolves.toBeUndefined();
    await expect(host.prefs.set('defaults', {})).resolves.toBeUndefined();
    expect(warn.mock.calls).toEqual([['[devicePrefs]', 'store unavailable: corrupt']]);
  });
});
