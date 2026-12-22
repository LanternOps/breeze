import type { LocalClipboardIO } from './clipboardSync';
import type { AuthenticatedConnectionParams } from './webrtc';

/** Where per-device viewer preferences are kept. Callers handle a rejection. */
export interface PrefsStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

/**
 * What the remote desktop component needs from the program it runs in: the
 * native viewer window today, a browser tab later (#12350).
 *
 * Create ONE host per window and keep it: the component lists it as an effect
 * dependency, so a new object drops the session and connects again.
 *
 * A member that returns void never throws; the host logs its own failure. The
 * others reject, and the component decides what to show.
 */
export interface RemoteDesktopHost {
  kind: 'tauri' | 'browser';
  /** Which transports the host allows. Not read by the component yet. */
  transports: { websocketFallback: boolean; vncSwitch: boolean };
  clipboard: LocalClipboardIO;
  /** The text to paste as keystrokes; null when the clipboard cannot be read. */
  readPasteText(): Promise<string | null>;
  prefs: PrefsStore;
  setTitle(hostname: string): void;
  registerSession(sessionId: string): void;
  /** `during` only tells the host's failure log where the call came from. */
  unregisterSession(during?: 'unmount' | 'disconnect'): void;
  /** One window per device. `mode` only tells the failure log what was registered. */
  registerDevice(deviceId: string, mode?: 'desktop' | 'vnc'): void;
  /** Ends the session when the window closes without the component's own hang-up. */
  sessionEnd: {
    /** Called with every auth the component adopts; hands the same value back. */
    track<T extends AuthenticatedConnectionParams | null>(auth: T): T;
    /** The component sent End itself. Resolves in bounded time, never rejects. */
    disarm(sessionId: string | null | undefined): Promise<void>;
  };
  /**
   * Tells the component that the window is closing. It cannot hold the close.
   * Returns the unsubscribe, which is safe to call before the subscription is up.
   */
  onCloseRequested(handler: () => Promise<void>): () => void;
  /**
   * Saves a PNG and returns where it went, for the notice. The host may pick
   * its own file name. Rejects with the reason when it could not save.
   */
  saveScreenshot(bytes: Uint8Array, suggestedName: string): Promise<string>;
  /** Opens a web page outside this window. Rejects when it could not. */
  openExternal(url: string): Promise<void>;
}
