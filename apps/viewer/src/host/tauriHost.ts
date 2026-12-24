import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { open } from '@tauri-apps/plugin-shell';
import { detectViewerOs, type RemoteDesktopHost } from '@breeze/remote-desktop-ui';
import { createTauriClipboardIO } from '../lib/clipboardIO';
import { createNativeSessionEnd } from '../lib/nativeSessionEnd';
import { getTauriPrefsStore } from '../lib/tauriPrefsStore';

type Invoke = (cmd: string, args?: Record<string, unknown> | Uint8Array) => Promise<unknown>;

/** The part of the Tauri window the host uses. */
export interface WebviewWindowLike {
  listen(event: string, handler: () => void): Promise<() => void>;
  setFullscreen(on: boolean): Promise<void>;
}

export interface TauriHostDeps {
  invoke?: Invoke;
  window?: () => WebviewWindowLike;
  userAgent?: string;
}

/**
 * The native viewer as a RemoteDesktopHost (#12355). Create one per window and
 * keep it: DesktopViewer re-runs its effects when the host changes.
 */
export function createTauriHost({
  invoke = tauriInvoke,
  window: currentWindow = getCurrentWebviewWindow,
  userAgent = navigator.userAgent,
}: TauriHostDeps = {}): RemoteDesktopHost {
  /** Listens on this window. The unsubscribe is safe to call before the subscription is up. */
  const listen = (event: string, handler: () => void, what: string, onReady?: () => void) => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    currentWindow().listen(event, handler).then((fn) => {
      if (disposed) {
        fn();
        return;
      }
      unlisten = fn;
      onReady?.();
    }).catch((err) => {
      console.warn(`Could not listen for ${what}:`, err);
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  };

  return {
    kind: 'tauri',
    transports: { websocketFallback: true, vncSwitch: true },
    clipboard: createTauriClipboardIO(),

    async readPasteText() {
      try {
        // Use Tauri native clipboard to bypass macOS "Allow Paste" prompt
        const { readText } = await import('@tauri-apps/plugin-clipboard-manager');
        return await readText();
      } catch (tauriErr) {
        console.warn('Tauri clipboard read failed, trying browser API:', tauriErr);
        try {
          return await navigator.clipboard.readText();
        } catch (browserErr) {
          console.warn('Browser clipboard read also failed:', browserErr);
          return null;
        }
      }
    },

    // Opened on first use. An unavailable store (logged once by
    // getTauriPrefsStore) means defaults, and writes are dropped.
    prefs: {
      get: async (key) => (await getTauriPrefsStore())?.get(key),
      set: async (key, value) => { await (await getTauriPrefsStore())?.set(key, value); },
    },

    // Window title set from Rust in update_session_hostname
    setTitle(hostname) {
      invoke('update_session_hostname', { hostname }).catch((err) => {
        console.warn('Failed to update session hostname:', err);
      });
    },

    registerSession(sessionId) {
      invoke('register_session', { sessionId }).catch((err) => {
        console.error('Failed to register desktop session:', err);
      });
    },

    unregisterSession(during) {
      invoke('unregister_session').catch((err) => {
        console.error(`Failed to unregister desktop session${during ? ` on ${during}` : ''}:`, err);
      });
    },

    registerDevice(deviceId, mode = 'desktop') {
      invoke('register_device', { deviceId }).catch((err) => {
        console.error(`Failed to register ${mode} device:`, err);
      });
    },

    // #12129: tells the native close hook which session to end when the window
    // closes.
    sessionEnd: createNativeSessionEnd(invoke),

    // #12129: Rust owns the close. Do NOT use the window's own close listener
    // here: with one registered, Tauri holds every close until the page
    // destroys the window itself, which a hung page never does.
    onWindowClosing: (handler) =>
      listen('session-window-closing', () => { void handler(); }, 'the window closing'),

    // The save command picks the folder and the file name itself.
    async saveScreenshot(bytes) {
      return (await invoke('save_screenshot', bytes)) as string;
    },

    openExternal: (url) => open(url),

    // #15168: on Linux the window goes full screen, not the page. The state is
    // asked from our own command: Tauri's isFullscreen() there only repeats what
    // was last set, so it misses the window manager's full screen key.
    windowFullscreen: detectViewerOs(userAgent) !== 'linux' ? undefined : {
      isFullscreen: async () => (await invoke('is_window_fullscreen')) as boolean,
      setFullscreen: (on) => currentWindow().setFullscreen(on),
      // Once more when listening starts: a change before that had no listener.
      onChange: (handler) =>
        listen('window-fullscreen-changed', handler, 'a change of full screen', handler),
    },
  };
}
