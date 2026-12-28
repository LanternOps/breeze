import {
  ClipboardReadRefusedError,
  type ImageFormat,
  type LifecycleEvent,
  type LocalClipboardIO,
  type PeerMediaContext,
  type PrefsStore,
  type RemoteDesktopHost,
} from '@breeze/remote-desktop-ui';
import { downloadBlob } from '@/lib/downloadBlob';
import { useAuthStore } from '@/stores/auth';
import { registerLogoutHook } from '@/stores/logoutHooks';
import { createMediaWatchdog, isPicture } from './mediaWatchdog';
import { readInboundVideo } from './rawInboundVideo';

const AUTH_STORAGE_KEY = 'breeze-auth';
const PREFS_PREFIX = 'breeze-remote-desktop-prefs:';
const CHANNEL_PREFIX = 'breeze-remote-desktop:';
const STATS_INTERVAL_MS = 1_000;
/** Readings in a row with a picture and no frame callback before the picture itself counts. */
const SILENT_POLLS = 2;

/**
 * A new session makes the server end the older one, which this tab can notice
 * before the other tab's claim arrives. For this long the claim still counts.
 */
export const LATE_CLAIM_MS = 10_000;

export interface BrowserHostDeps {
  deviceId: string;
  /** The signed-in user; the auth store by default. */
  getUserId?: () => string | null;
  subscribeToUser?: (cb: () => void) => () => void;
  /** Loads the page again; for a page the browser restored from its back/forward cache. */
  reload?: () => void;
}

export type BrowserHost = RemoteDesktopHost & {
  /** Lets go of every listener, channel and timer. Ends no session. */
  dispose(): void;
};

/** Whether the browser does not let this page read the clipboard, as opposed to finding nothing on it. */
async function isRefusal(err: unknown): Promise<boolean> {
  if ((err as { name?: unknown } | null)?.name === 'NotAllowedError') return true;
  try {
    // Not every browser has this permission; one that does not throws.
    const { state } = await navigator.permissions.query({ name: 'clipboard-read' as PermissionName });
    return state === 'denied';
  } catch {
    return false;
  }
}

/** The tab is done with the session, or not in front: the local clipboard stays untouched. */
function clipboardWhile(isActive: () => boolean): LocalClipboardIO {
  const read = async <T>(from: () => Promise<T | null>): Promise<T | null> => {
    if (!isActive()) return null;
    try {
      const value = await from();
      return isActive() ? value : null;
    } catch (err) {
      // Also when the browser's own prompt has the focus now.
      if (await isRefusal(err)) throw new ClipboardReadRefusedError();
      return null; // Nothing of this kind on it.
    }
  };
  const requireActive = () => {
    if (!isActive()) throw new Error('The remote desktop tab is not in front.');
  };
  return {
    readText: () => read(async () => (await navigator.clipboard.readText()) || null),
    readImagePng: () => read(async () => {
      const item = (await navigator.clipboard.read()).find(({ types }) => types.includes('image/png'));
      return item ? new Uint8Array(await (await item.getType('image/png')).arrayBuffer()) : null;
    }),
    async writeText(text) {
      requireActive();
      await navigator.clipboard.writeText(text);
    },
    async writeImage(bytes, format) {
      requireActive();
      const png = await asPng(bytes, format);
      requireActive();
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    },
  };
}

/** Browsers take only PNG images on the clipboard. */
async function asPng(bytes: Uint8Array, format: ImageFormat): Promise<Blob> {
  const blob = new Blob([bytes as BlobPart], { type: `image/${format}` });
  if (format === 'png') return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('2D canvas unavailable');
    context.drawImage(bitmap, 0, 0);
    const png = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, 'image/png'); });
    if (!png) throw new Error('PNG encode failed');
    return png;
  } finally {
    bitmap.close();
  }
}

/** Preferences in localStorage; what cannot be stored there lasts as long as the page. */
function createPrefs(): PrefsStore {
  const unsaved = new Map<string, unknown>();
  // The component's own keys: `device:<id>`, and `defaults` for new devices.
  const storageKey = (key: string) => PREFS_PREFIX + key.replace(/^device:/, '');
  return {
    async get(key) {
      if (unsaved.has(key)) return unsaved.get(key);
      try {
        const stored = localStorage.getItem(storageKey(key));
        return stored === null ? undefined : JSON.parse(stored);
      } catch {
        return undefined;
      }
    },
    async set(key, value) {
      try {
        localStorage.setItem(storageKey(key), JSON.stringify(value));
        unsaved.delete(key);
      } catch {
        unsaved.set(key, value);
      }
    },
  };
}

/** Watches one video track until the returned detach. */
function watchMedia(ctx: PeerMediaContext): () => void {
  const { pc, video } = ctx;
  let detached = false;
  let reading = false;
  let frameHandle: number | undefined;

  const watchdog = createMediaWatchdog({
    now: () => Date.now(),
    requestKeyframe: () => {
      try {
        ctx.requestKeyframe();
      } catch {
        // The channel is closing; the watchdog's next limit decides.
      }
    },
    onFirstFrame: () => ctx.markFirstFrame(),
    onTerminal: (kind) => ctx.failTerminal(kind),
    // Not the browser's fault: the component and the agent have their own
    // start-failure and no-video handling.
    onNoMedia: () => {},
  });

  // Frame callbacks say when a frame is shown. Some browsers have none, and some
  // WebKit views offer them but never call for a WebRTC stream (#5292), so a
  // video that has a picture while they stay silent is taken at its word.
  // The accepted price: a picture that is decoded and never displayed still opens input after the grace.
  const hasFrameCallback = typeof video.requestVideoFrameCallback === 'function';
  let pictureSeen = false;
  let silentPolls = 0;
  let lastTime = video.currentTime;
  const onFrame: VideoFrameRequestCallback = (_now, { width, height, receiveTime, presentationTime }) => {
    if (detached) return;
    frameHandle = video.requestVideoFrameCallback(onFrame);
    callbacksWork = true;
    silentPolls = 0;
    if (!isPicture({ width, height })) return;
    pictureSeen = true;
    watchdog.onFramePresented({ width, height });
    const now = performance.now();
    ctx.framePresented({ width, height, presentedAt: Math.min(presentationTime ?? now, now), receivedAt: receiveTime });
  };

  // For a monitor switch every frame counts, not only the first, and an old one
  // must not pass for a new one. So a picture is reported here only while its
  // clock moves, as old as the last look, and never where frame callbacks work.
  let callbacksWork = false;
  let lookedAt = performance.now();
  let clockThen = video.currentTime;
  const reportMovedPicture = () => {
    const since = lookedAt;
    const moved = video.currentTime !== clockThen;
    lookedAt = performance.now();
    clockThen = video.currentTime;
    const size = { width: video.videoWidth, height: video.videoHeight };
    if (callbacksWork || !moved || document.hidden || video.readyState < 2 || !isPicture(size)) return;
    ctx.framePresented({ ...size, presentedAt: since });
  };

  const checkPicture = () => {
    const size = { width: video.videoWidth, height: video.videoHeight };
    const hasPicture = video.readyState >= 2 && isPicture(size);
    silentPolls = hasPicture && !document.hidden ? silentPolls + 1 : 0;
    if (silentPolls < (hasFrameCallback ? SILENT_POLLS : 1)) return;
    // A frozen video keeps its picture; only its clock tells.
    const moved = video.currentTime !== lastTime;
    lastTime = video.currentTime;
    if (pictureSeen && !moved) return;
    pictureSeen = true;
    watchdog.onFramePresented(size);
  };
  if (hasFrameCallback) frameHandle = video.requestVideoFrameCallback(onFrame);

  const poll = async () => {
    checkPicture();
    reportMovedPicture();
    if (reading) {
      watchdog.onStats(null);
      return;
    }
    reading = true;
    const sample = await (async () => readInboundVideo(await pc.getStats()))().catch(() => null);
    reading = false;
    if (!detached) watchdog.onStats(sample);
  };
  const timer = setInterval(() => { void poll(); }, STATS_INTERVAL_MS);

  const onVisibility = () => watchdog.setHidden(document.hidden);
  onVisibility();
  document.addEventListener('visibilitychange', onVisibility);

  return () => {
    if (detached) return;
    detached = true;
    watchdog.dispose();
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibility);
    if (frameHandle !== undefined) video.cancelVideoFrameCallback(frameHandle);
  };
}

/** The user id in a persisted auth state, null when it names none, undefined when it cannot be read. */
function storedUserId(value: string): string | null | undefined {
  try {
    const { state } = JSON.parse(value) as { state?: { user?: { id?: string } | null } };
    return state?.user?.id ?? null;
  } catch {
    return undefined;
  }
}

/**
 * A browser tab as the host of the shared remote desktop component. Create one
 * per page and keep it: the component reconnects when the host changes.
 *
 * The host sends no End of its own. It has `lifecycle` and `media`, so the
 * component ends the session on every way out, once, with a request that
 * outlives the page.
 */
export function createBrowserHost({
  deviceId,
  getUserId = () => useAuthStore.getState().user?.id ?? null,
  subscribeToUser = (cb) => useAuthStore.subscribe(cb),
  reload = () => window.location.reload(),
}: BrowserHostDeps): BrowserHost {
  /** The component reports the session as connected (or reconnecting). */
  let connected = false;
  const closingHandlers = new Set<() => Promise<void>>();
  const lifecycleListeners = new Set<(event: LifecycleEvent) => void>();
  const mediaDetachers = new Set<() => void>();

  const emit = (event: LifecycleEvent) => {
    for (const listener of [...lifecycleListeners]) {
      try {
        listener(event);
      } catch (err) {
        console.error('[remoteDesktop] A lifecycle listener failed:', err);
      }
    }
  };

  // ── Leaving the page ───────────────────────────────────────────────

  // Only asks. The operator can still stay, so nothing ends here.
  const onBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();

  const setConnected = (next: boolean) => {
    connected = next;
    // Listening only while connected keeps an idle page eligible for the back/forward cache.
    if (next) window.addEventListener('beforeunload', onBeforeUnload);
    else window.removeEventListener('beforeunload', onBeforeUnload);
  };

  const onPageHide = () => {
    setConnected(false);
    closeChannel();
    for (const handler of [...closingHandlers]) {
      handler().catch((err) => console.error('[remoteDesktop] Closing the session failed:', err));
    }
  };

  // A page from the back/forward cache comes back as it was left, and its
  // session is over. Load it again: a restored page starts at "ready".
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) reload();
  };

  // ── One tab per device ─────────────────────────────────────────────

  let channel: BroadcastChannel | null = null;
  let claimedSession: string | null = null;
  let claimedAt = 0;
  /** When the component let go of the session, while its card is still up. */
  let releasedAt: number | null = null;

  function closeChannel() {
    channel?.close();
    channel = null;
  }

  const onClaim = ({ data }: MessageEvent) => {
    const claim = data as { type?: unknown; at?: unknown } | null;
    if (claim?.type !== 'claim' || typeof claim.at !== 'number' || claim.at <= claimedAt) return;
    if (releasedAt !== null && claim.at - releasedAt > LATE_CLAIM_MS) return;
    closeChannel();
    emit({ kind: 'replaced' });
  };

  /** Tells older tabs for this device that this one took over. */
  const claim = (sessionId: string) => {
    if (channel && claimedSession === sessionId) return;
    closeChannel();
    claimedSession = sessionId;
    claimedAt = Date.now();
    releasedAt = null;
    try {
      channel = new BroadcastChannel(CHANNEL_PREFIX + deviceId);
      channel.onmessage = onClaim;
      channel.postMessage({ type: 'claim', at: claimedAt });
    } catch {
      // Without it the older tab shows the server's reason instead.
    }
  };

  // ── Sign-out ───────────────────────────────────────────────────────

  /** Whose session this is; null until someone is signed in, and after a sign-out. */
  let sessionUser = getUserId();

  const signedOut = () => {
    sessionUser = null;
    emit({ kind: 'signed-out' });
  };
  const checkUser = (userId: string | null) => {
    if (sessionUser !== null && userId !== sessionUser) signedOut();
  };
  // Another tab signed out, or signed in as someone else. A null key is a cleared storage.
  const onStorage = ({ key, newValue }: StorageEvent) => {
    if (key !== null && key !== AUTH_STORAGE_KEY) return;
    const userId = newValue === null ? null : storedUserId(newValue);
    if (userId !== undefined) checkUser(userId);
  };

  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onPageShow);
  window.addEventListener('storage', onStorage);
  const offLogout = registerLogoutHook(signedOut);
  const offUser = subscribeToUser(() => checkUser(getUserId()));

  return {
    kind: 'browser',
    transports: { websocketFallback: false, vncSwitch: false },
    dropUntrustedInput: true,

    clipboard: clipboardWhile(() => connected && document.hasFocus()),

    async readPasteText() {
      try {
        return await navigator.clipboard.readText();
      } catch (err) {
        if (await isRefusal(err)) throw new ClipboardReadRefusedError();
        return null;
      }
    },

    prefs: createPrefs(),

    setTitle(hostname) {
      document.title = hostname;
    },

    registerSession(sessionId) {
      claim(sessionId);
      releasedAt = null;
      setConnected(true);
    },
    unregisterSession(during) {
      setConnected(false);
      releasedAt = Date.now();
      if (during) closeChannel();
    },
    // `track` claimed the device already: the server ends the older session
    // when the new one is created, long before this one is connected.
    registerDevice() {},

    sessionEnd: {
      track(auth) {
        if (auth?.sessionId) {
          sessionUser ??= getUserId();
          claim(auth.sessionId);
        }
        return auth;
      },
      disarm: async () => {},
    },

    onWindowClosing(handler) {
      closingHandlers.add(handler);
      return () => { closingHandlers.delete(handler); };
    },

    async saveScreenshot(bytes, suggestedName) {
      downloadBlob(new Blob([bytes as BlobPart], { type: 'image/png' }), suggestedName);
      return suggestedName;
    },

    async openExternal(url) {
      if (!/^https?:$/.test(new URL(url).protocol)) throw new Error('Only web pages can be opened.');
      // With noopener the browser returns null whether or not it opened.
      window.open(url, '_blank', 'noopener,noreferrer');
    },

    lifecycle: {
      subscribe(cb) {
        lifecycleListeners.add(cb);
        return () => { lifecycleListeners.delete(cb); };
      },
    },

    media: {
      attach(ctx) {
        const stop = watchMedia(ctx);
        const detach = () => {
          mediaDetachers.delete(detach);
          stop();
        };
        mediaDetachers.add(detach);
        return detach;
      },
    },

    dispose() {
      setConnected(false);
      closeChannel();
      for (const detach of [...mediaDetachers]) detach();
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('storage', onStorage);
      offLogout();
      offUser();
      closingHandlers.clear();
      lifecycleListeners.clear();
    },
  };
}
