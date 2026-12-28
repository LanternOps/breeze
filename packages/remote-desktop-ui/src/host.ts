import type { LocalClipboardIO } from './clipboardSync';
import type { AuthenticatedConnectionParams } from './webrtc';
import type { ViewerStringOverrides } from './strings/types';
import type { WindowFullscreen } from './fullscreen';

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
  /**
   * Which transports the host allows besides WebRTC. Without
   * `websocketFallback` a WebRTC failure is shown and no WebSocket is opened;
   * without `vncSwitch` nothing switches to VNC, by hand or automatically.
   */
  transports: { websocketFallback: boolean; vncSwitch: boolean };
  clipboard: LocalClipboardIO;
  /**
   * The text to paste as keystrokes; null when the clipboard cannot be read.
   * Rejects with ClipboardReadRefusedError when the browser does not allow it.
   */
  readPasteText(): Promise<string | null>;
  prefs: PrefsStore;
  setTitle(hostname: string): void;
  registerSession(sessionId: string): void;
  /** `during` only tells the host's failure log where the call came from. */
  unregisterSession(during?: 'unmount' | 'disconnect'): void;
  /** One window per device. `mode` only tells the failure log what was registered. */
  registerDevice(deviceId: string, mode?: 'desktop' | 'vnc'): void;
  /**
   * Ends the session when the window closes without the component's own hang-up.
   * With `lifecycle` or `media` the component always sends End itself, so the
   * host sends none.
   */
  sessionEnd: {
    /** Called with every auth the component adopts; hands the same value back. */
    track<T extends AuthenticatedConnectionParams | null>(auth: T): T;
    /** The component sent End itself. Resolves in bounded time, never rejects. */
    disarm(sessionId: string | null | undefined): Promise<void>;
  };
  /**
   * Tells the component that the window is closing. It cannot hold the close.
   * Returns the unsubscribe, which is safe to call before the subscription is up.
   *
   * With `lifecycle` or `media` the handler ends the session, with a request
   * that outlives the page. A page therefore reports `pagehide`, never
   * `beforeunload`: there the operator can still choose "Stay", and the session
   * would already be over.
   */
  onWindowClosing(handler: () => Promise<void>): () => void;
  /**
   * Saves a PNG and returns where it went, for the notice. The host may pick
   * its own file name. Rejects with the reason when it could not save.
   */
  saveScreenshot(bytes: Uint8Array, suggestedName: string): Promise<string>;
  /** Opens a web page outside this window. Rejects when it could not. */
  openExternal(url: string): Promise<void>;
  /**
   * Events outside the component that end the session. A host that passes this
   * leaves the whole teardown to the component, also on unmount and when the
   * window closes: held input is released, media and clipboard stop, End is
   * sent once, then `sessionEnd.disarm` is called. Absent on the native viewer.
   */
  lifecycle?: { subscribe(cb: (event: LifecycleEvent) => void): () => void };
  /**
   * Watches the remote video. `attach` is called for each new WebRTC video
   * track and returns its detach; neither may throw. With it, no keyboard,
   * pointer or paste input reaches the remote until `markFirstFrame()` was
   * called for the current track, and during a monitor switch until
   * `framePresented()` reported a frame of the new monitor, so it is only for a
   * host without the other transports. Session controls are not input and work
   * before any picture, "Block remote input" among them.
   * It also gives the component the whole teardown, as `lifecycle` does.
   * Absent on the native viewer: input opens as soon as the peer connects.
   */
  media?: { attach(ctx: PeerMediaContext): () => void };
  /**
   * Makes the window full screen instead of the page. For the Linux viewer,
   * where WebKitGTK ends the program on the page's full screen or keeps "f" and
   * Esc for itself (#15168). Absent elsewhere: Keyboard Lock works only in the
   * page's own full screen.
   */
  windowFullscreen?: WindowFullscreen;
  /**
   * Ignore keyboard, pointer, wheel, composition and click events that a script
   * made (`isTrusted` false), in the picture and in the toolbar.
   */
  dropUntrustedInput?: boolean;
  /**
   * Texts to show instead of the English ones; see strings/en.ts for the keys
   * and their placeholders. Another object on the same host, for example after
   * a change of the language, shows from the next render on; the session goes on.
   */
  strings?: ViewerStringOverrides;
}

/** What went wrong with the video: never decoded, never shown, or stopped. */
export type MediaFailure = 'decode' | 'present' | 'stall';

/** One video track. Every call is ignored once the track was replaced. */
export interface PeerMediaContext {
  pc: RTCPeerConnection;
  video: HTMLVideoElement;
  requestKeyframe(): void;
  /** The first frame of this track is on screen: opens input. */
  markFirstFrame(): void;
  /**
   * A frame of this track is on screen. Call it for every one, the first
   * included: without it a monitor switch never opens input again.
   */
  framePresented(frame: PresentedFrame): void;
  /** The video cannot be used: ends the session, with no reconnect. */
  failTerminal(kind: MediaFailure): void;
}

/** A frame on the screen. The times are those of `performance.now()`. */
export interface PresentedFrame {
  width: number;
  height: number;
  /** When it was shown; the earliest possible time where the host cannot tell exactly. */
  presentedAt: number;
  /** When its last packet arrived; left out where the browser does not say. */
  receivedAt?: number;
}

/** The same device was opened elsewhere, or the operator signed out. */
export type LifecycleEvent = { kind: 'replaced' } | { kind: 'signed-out' };

/** Why the component ended the session without the operator asking. */
export type EndedReason = LifecycleEvent | { kind: 'media'; detail: MediaFailure };
