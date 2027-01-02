import { RFB } from '../novnc';
import type { TransportSession } from './types';
import { capabilitiesFor } from './types';
import type { VncTunnelInfo } from '../tunnel';
import { attachVncClipboard, type VncClipboardDeps, type VncClipboardHandle } from '../vncClipboard';
import { AGENT_MOVED_CLOSE_CODE } from '../sessionEnd';
import type { ViewScaling } from '../displayScaling';
import { formatViewerString, type ViewerStrings } from '../strings/types';

export type { VncTunnelInfo };

export interface VncDeps {
  container: HTMLDivElement | HTMLElement;
  strings: ViewerStrings;
  onStatus: (status: 'connecting' | 'connected' | 'disconnected' | 'error') => void;
  onError: (message: string) => void;
  /**
   * Fires when noVNC needs credentials. `requiresUsername=true` indicates ARD
   * (type 30) auth; the submit function routes to `rfb.sendCredentials()`.
   */
  onCredentialsRequired: (
    requiresUsername: boolean,
    submit: (creds: { username?: string; password: string }) => void,
  ) => void;
  /**
   * #15022: the device refused the name or password that was submitted. The
   * connection is over, but nothing was lost: ask again on a new tunnel.
   * Reported instead of an error or a disconnect; fires at most once.
   */
  onCredentialsRejected: () => void;
  /** #14258: the agent moved to another API process (tunnel closed 4043). Terminal; fires at most once. */
  onAgentMoved: () => void;
  /** Local clipboard access; the policy comes from the tunnel info. Omitted → no clipboard. */
  clipboard?: Omit<VncClipboardDeps, 'policy'>;
}

export interface VncSessionWrapper extends TransportSession {
  kind: 'vnc';
  vncContainer: HTMLDivElement;
  clipboard: VncClipboardHandle | null;
  /** View-only (#8241): noVNC stops sending and releases the keys it holds. */
  setViewOnly(viewOnly: boolean): void;
  /** Fit scales the framebuffer into the window; actual (100%) scrolls. */
  setScaling(mode: ViewScaling): void;
  /** The current framebuffer as PNG, or null when there is none to read. */
  captureFrame(): Promise<Blob | null>;
}

/**
 * Opens a noVNC session against the tunnel WS. Wraps the RFB lifecycle into
 * a TransportSession so DesktopViewer can treat it uniformly alongside
 * WebRTC and the JPEG WebSocket fallback.
 */
const KNOWN_VNC_REASONS = new Set([
  'authentication failed',
  'authentication failed.',
  'too many attempts',
  'unsupported security type',
  'unsupported protocol version',
]);

function friendlyReason(raw: string, strings: ViewerStrings): string {
  const lower = raw.toLowerCase().trim();
  if (KNOWN_VNC_REASONS.has(lower)) return lower;
  return strings.vncRefusedByRemote;
}

export async function connectVnc(
  info: VncTunnelInfo,
  deps: VncDeps,
): Promise<VncSessionWrapper> {
  deps.onStatus('connecting');

  // The socket is opened here and handed to RFB as its channel (RFB would
  // open the same one: same URL, 'binary' subprotocol), because noVNC's
  // disconnect event carries no close code. Our listener is added before RFB
  // attaches, so it runs first and the disconnect handler below can tell.
  const socket = new WebSocket(info.wsUrl, ['binary']);
  let agentMoved = false;
  socket.addEventListener('close', (e: CloseEvent) => {
    if (e.code === AGENT_MOVED_CLOSE_CODE) agentMoved = true;
  });
  let rfb: any;
  try {
    rfb = new (RFB as any)(deps.container, socket, { wsProtocols: ['binary'] });
  } catch (err) {
    // RFB opened its own socket last, so a failed construction left none.
    socket.close();
    throw err;
  }
  rfb.scaleViewport = true;
  // Ask the server to resize its framebuffer to match our viewport. Without
  // this a Retina Mac sends raw 2940x1912 frames (~22 MB each) that WKWebView's
  // message pump can't keep up with — the rect never completes before the next
  // update arrives, and the canvas stays dark.
  rfb.resizeSession = true;
  rfb.showDotCursor = true;

  rfb.addEventListener('connect', () => deps.onStatus('connected'));

  // Capture phase on the container, so a paste key can be held back from
  // noVNC's own keyboard handler on the canvas inside it.
  const clipboard = deps.clipboard
    ? attachVncClipboard(rfb, deps.container, { ...deps.clipboard, policy: info.clipboard })
    : null;

  let credentialsSubmitted = false;
  let credentialsRejected = false;

  rfb.addEventListener('disconnect', (e: CustomEvent) => {
    // The end of a refused login, already reported as one.
    if (credentialsRejected) return;
    if (agentMoved) {
      // Not a drop to recover from: no 'disconnected' (that starts the
      // reconnect loop) and no 'error'.
      agentMoved = false;
      deps.onAgentMoved();
      return;
    }
    const clean = e.detail?.clean === true;
    if (clean) {
      deps.onStatus('disconnected');
    } else {
      deps.onStatus('error');
      deps.onError(deps.strings.vncConnectionLost);
    }
  });

  rfb.addEventListener('credentialsrequired', (e: CustomEvent) => {
    const types = (e.detail?.types ?? ['password']) as string[];
    const requiresUsername = types.includes('username');
    deps.onCredentialsRequired(requiresUsername, (creds) => {
      credentialsSubmitted = true;
      rfb.sendCredentials(creds);
    });
  });

  rfb.addEventListener('securityfailure', (e: CustomEvent) => {
    const status = e.detail?.status;
    if (status === 1 && credentialsSubmitted) {
      if (credentialsRejected) return;
      credentialsRejected = true;
      deps.onCredentialsRejected();
      return;
    }
    const { strings } = deps;
    const reason = friendlyReason(e.detail?.reason ?? '', strings);
    const msg =
      status === 1
        ? formatViewerString(strings.vncAuthenticationFailed, { reason })
        : status === 2
        ? formatViewerString(strings.vncSecurityUnsupported, { reason })
        : formatViewerString(strings.vncSecurityFailure, { reason });
    deps.onError(msg);
    deps.onStatus('error');
  });

  // When the container resizes (first layout pass, fullscreen toggle, window
  // resize), nudge noVNC to recompute its scaled viewport. Without this the
  // canvas stays at whatever size it cached at construction — often 0x0 if the
  // container was display:none when RFB was created — and frames never render.
  // Toggling scaleViewport forces the viewport math to re-run.
  const resizeObserver = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => {
        if (rfb.scaleViewport) {
          rfb.scaleViewport = false;
          rfb.scaleViewport = true;
        }
      })
    : null;
  resizeObserver?.observe(deps.container);

  let disposed = false;

  // WKWebView batches WebSocket message delivery, so noVNC's _handleMessage
  // fires in bursts rather than incrementally. Between bursts the RFB decoder
  // sits with a partially-read rect while the receive queue fills to its 4 MB
  // cap. Poking _handleMessage on a short interval keeps the decoder draining
  // continuously. Cheap: when there's nothing to do the handler returns
  // immediately. No-op in jsdom (test mocks don't have _handleMessage).
  const pumpInterval = typeof rfb._handleMessage === 'function'
    ? setInterval(() => {
        if (disposed) return;
        const sock = rfb._sock;
        if (!sock || (sock._rQlen ?? 0) - (sock._rQi ?? 0) <= 0) return;
        try {
          rfb._handleMessage();
        } catch (err) {
          console.warn('[VNC] pump _handleMessage threw:', err);
        }
      }, 16)
    : null;
  const cleanupPump = () => { if (pumpInterval !== null) clearInterval(pumpInterval); };
  rfb.addEventListener('disconnect', cleanupPump);

  // macOS screensharingd sometimes stops emitting framebuffer updates while
  // the TCP pipe stays open — the client sits forever waiting on its
  // FramebufferUpdateRequest(incremental=1). Input still flows (bytesSent
  // climbs on the agent) but bytesRecv goes flat. To recover without
  // flooding the pipe with full-screen refreshes, use a tiered watchdog:
  //   * 1.5s silent → send another incremental request (near-zero cost, just
  //     nudges the server to send whatever it has been holding back)
  //   * 5s silent → fall back to a non-incremental refresh (whole framebuffer)
  //   * after a non-incremental fires, cool down for 10s before another full
  //     refresh — incremental nudges are still allowed during cooldown
  const INCREMENTAL_STALE_MS = 1500;
  const FULL_STALE_MS = 5000;
  const FULL_COOLDOWN_MS = 10_000;
  let lastMessageAt = Date.now();
  let lastIncrementalNudgeAt = 0;
  let lastFullRefreshAt = 0;

  // noVNC's Websock stores exactly one handler per event in `_eventHandlers`.
  // RFB's constructor set `message` to its own `_handleMessage`, which drives
  // the decoder. We wrap it (not replace) so our arrival marker runs after
  // every incoming batch without starving noVNC's pipeline.
  if (rfb._sock && rfb._sock._eventHandlers) {
    const origMessage = rfb._sock._eventHandlers.message;
    rfb._sock.on('message', () => {
      if (typeof origMessage === 'function') origMessage();
      lastMessageAt = Date.now();
    });
  }

  const watchdogInterval = setInterval(() => {
    if (disposed) return;
    if (rfb._rfbConnectionState !== 'connected') return;
    const fbW = rfb._fbWidth | 0;
    const fbH = rfb._fbHeight | 0;
    if (fbW <= 0 || fbH <= 0) return;

    const now = Date.now();
    const silentFor = now - lastMessageAt;

    if (silentFor >= FULL_STALE_MS && now - lastFullRefreshAt >= FULL_COOLDOWN_MS) {
      try {
        (RFB as any).messages.fbUpdateRequest(rfb._sock, false, 0, 0, fbW, fbH);
        lastFullRefreshAt = now;
        lastIncrementalNudgeAt = now;
      } catch (err) {
        console.warn('[VNC] full refresh failed:', err);
      }
      return;
    }

    if (silentFor >= INCREMENTAL_STALE_MS && now - lastIncrementalNudgeAt >= INCREMENTAL_STALE_MS) {
      try {
        (RFB as any).messages.fbUpdateRequest(rfb._sock, true, 0, 0, fbW, fbH);
        lastIncrementalNudgeAt = now;
      } catch (err) {
        console.warn('[VNC] incremental nudge failed:', err);
      }
    }
  }, 500);
  const cleanupWatchdog = () => clearInterval(watchdogInterval);
  rfb.addEventListener('disconnect', cleanupWatchdog);

  return {
    kind: 'vnc',
    capabilities: capabilitiesFor('vnc'),
    vncContainer: deps.container as HTMLDivElement,
    clipboard,
    setViewOnly: (viewOnly) => {
      rfb.viewOnly = viewOnly;
    },
    // resizeSession is deliberately left as it is in both modes: it is what
    // keeps a Retina Mac from sending full-resolution frames (see above).
    setScaling: (mode) => {
      if (mode === 'actual') {
        rfb.clipViewport = false;
        rfb.scaleViewport = false;
      } else {
        rfb.scaleViewport = true;
      }
    },
    captureFrame: () => new Promise<Blob | null>((resolve) => {
      try {
        rfb.toBlob((blob: Blob | null) => resolve(blob), 'image/png');
      } catch (err) {
        console.warn('[vnc] frame capture failed:', err);
        resolve(null);
      }
    }),
    close: () => {
      if (disposed) return;
      disposed = true;
      clipboard?.detach();
      cleanupPump();
      cleanupWatchdog();
      resizeObserver?.disconnect();
      try {
        rfb.disconnect();
      } catch {
        /* idempotent */
      }
    },
  };
}
