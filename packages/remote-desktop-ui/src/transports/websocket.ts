/**
 * WebSocket JPEG-frame fallback transport for remote desktop.
 * Extracted from DesktopViewer.tsx — pure connection logic, no React.
 * React refs/state are threaded in via WebSocketDeps callbacks.
 */

import { buildWsUrl } from '../protocol';
import { createDesktopWsTicket } from '../api';
import type { AuthenticatedConnectionParams } from '../webrtc';
import { AGENT_MOVED_CLOSE_CODE } from '../sessionEnd';
import { PasteHold, type PasteHoldEvent } from '../pasteHold';
import type { TransportSession } from './types';
import { capabilitiesFor } from './types';
import type { ViewerStrings } from '../strings/types';
import { serverTextOr } from '../strings/viewerText';

export interface WebSocketDeps {
  strings: ViewerStrings;
  canvasElement: HTMLCanvasElement;
  // Lifecycle
  onConnected: (info: { hostname: string; osType: string | null }) => void;
  onDisconnected: () => void;
  onError: (message: string) => void;
  /** #14258: the agent moved to another API process; the session is over for good. Fires at most once. */
  onAgentMoved: () => void;
  /** The server began to refuse clicks and keys, and goes on for a while. The session goes on. */
  onInputRefused: () => void;
  /** The server skipped a click that had waited too long. */
  onClickLate: () => void;
  /** A paste, or keys typed during one, will not be sent any more. */
  onInputLost: () => void;
  // Frames
  onFrame: (data: ArrayBuffer) => void;
}

export interface WebSocketSessionWrapper extends TransportSession {
  kind: 'websocket';
  canvasElement: HTMLCanvasElement;
  /**
   * `send` returns false when the socket is closed and the event is lost. Keys
   * typed during a paced paste are sent after it (see pasteHold.ts).
   */
  inputChannel: { send(json: string): boolean; readonly readyState: 'open' | 'closed' };
  /** For non-input messages like {type:'config', ...} */
  sendRaw(text: string): void;
}

/**
 * Connects a JPEG-over-WebSocket fallback session.
 *
 * Resolves a usable wrapper **only after the socket has opened**. It resolves
 * `null` when the ticket exchange fails, or when the server rejected the
 * handshake before the HTTP 101 upgrade (401/403/409/429). The browser
 * WebSocket API never exposes that status — the only observable signal is an
 * `error`/`close` that arrives with no preceding `open` — so a pre-open
 * failure is treated as one-shot: the attempt is disposed (timers cleared,
 * listeners detached, socket closed) and the burnt one-time ticket is
 * discarded. A retry must call this function again, which mints a brand new
 * ticket; the rejected URL is never replayed.
 *
 * Lifecycle callbacks describe an *established* session only. A pre-open
 * rejection is reported solely through the resolved `null`, so it can never
 * drive the session UI or the caller's auto-reconnect loop.
 * React stale-session guards belong in the caller.
 */
export async function connectWebSocket(
  auth: AuthenticatedConnectionParams,
  deps: WebSocketDeps,
): Promise<WebSocketSessionWrapper | null> {
  const wsTicket = await createDesktopWsTicket(auth.apiUrl, auth.accessToken, auth.sessionId);
  if (!wsTicket) {
    return null;
  }

  const wsUrl = buildWsUrl(wsTicket.apiUrl, auth.sessionId, wsTicket.ticket);
  const ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';

  let opened = false;
  let closed = false;
  let hadError = false;
  let pingInterval: ReturnType<typeof setInterval> | null = null;

  const hold = new PasteHold((event) => {
    if (ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify({ type: 'input', event }));
    return true;
  }, deps.onInputLost);

  const clearPing = () => {
    if (pingInterval !== null) {
      clearInterval(pingInterval);
      pingInterval = null;
    }
  };

  const reportAgentMoved = () => {
    if (closed) return;
    cleanup();
    deps.onAgentMoved();
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearPing();
    hold.drop();
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close();
    }
  };

  /**
   * Disposes an attempt the server refused before the upgrade. Detaching every
   * handler is what makes the attempt inert: a late `open`, frame, or `close`
   * from this socket must not touch the caller's state.
   */
  const disposeRejectedHandshake = () => {
    closed = true;
    clearPing();
    hold.drop();
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      ws.close();
    } catch {
      // Already closing/closed — nothing to unwind.
    }
  };

  ws.onmessage = (event) => {
    if (event.data instanceof ArrayBuffer) {
      deps.onFrame(event.data);
      return;
    }

    try {
      const msg = JSON.parse(event.data as string) as Record<string, unknown>;
      switch (msg.type) {
        case 'connected': {
          const device = msg.device as Record<string, unknown> | undefined;
          const hostname = (device?.hostname as string) || deps.strings.hostnameUnknown;
          const osType = (device?.osType as string | null) ?? null;
          deps.onConnected({ hostname, osType });
          break;
        }
        case 'pong':
          break;
        case 'notice':
          console.warn('Server notice:', msg.code, msg.message);
          // Sent for more than one reason; the text of the viewer fits them all.
          if (msg.code === 'INPUT_OVERFLOW') deps.onInputRefused();
          if (msg.code === 'INPUT_CLICK_LATE') deps.onClickLate();
          break;
        case 'error': {
          if (msg.code === 'AGENT_MOVED') {
            reportAgentMoved();
            break;
          }
          console.error('Server error:', msg.message);
          hadError = true;
          cleanup();
          deps.onError(serverTextOr(msg.message as string | undefined, deps.strings.remoteDesktopError));
          break;
        }
      }
    } catch (err) {
      console.warn('Failed to parse websocket message:', err);
    }
  };

  const wrapper: WebSocketSessionWrapper = {
    kind: 'websocket',
    capabilities: capabilitiesFor('websocket'),
    canvasElement: deps.canvasElement,
    inputChannel: {
      send: (json: string) => hold.send(JSON.parse(json) as PasteHoldEvent),
      get readyState() {
        return ws.readyState === WebSocket.OPEN ? 'open' as const : 'closed' as const;
      },
    },
    sendRaw: (text: string) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(text);
      }
    },
    close: cleanup,
  };

  return await new Promise<WebSocketSessionWrapper | null>((resolve) => {
    let settled = false;
    const settle = (value: WebSocketSessionWrapper | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    ws.onopen = () => {
      console.log('Desktop WebSocket connected');
      opened = true;
      // Keep-alive starts only once the upgrade succeeded, so a refused
      // handshake can never leave a ping timer behind.
      pingInterval = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping' }));
        }
      }, 15000);
      settle(wrapper);
    };

    ws.onclose = (event) => {
      if (!opened) {
        disposeRejectedHandshake();
        settle(null);
        return;
      }
      // The frame was lost: the close code alone says it. When the frame did
      // arrive, cleanup() already ran and this is a teardown close.
      if ((event as { code?: number } | undefined)?.code === AGENT_MOVED_CLOSE_CODE) {
        reportAgentMoved();
        return;
      }
      // If the caller already invoked cleanup() (closed=true), this is a
      // teardown close, not a network disconnection — skip disconnect callback.
      const wasCleanedUp = closed;
      cleanup();
      if (wasCleanedUp) return;
      if (!hadError) {
        deps.onDisconnected();
      }
    };

    ws.onerror = () => {
      if (!opened) {
        disposeRejectedHandshake();
        settle(null);
        return;
      }
      hadError = true;
      cleanup();
      deps.onError(deps.strings.webSocketError);
    };
  });
}
