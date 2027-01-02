import { useEffect, useRef, useState, useCallback } from 'react';
import {
  Terminal as TerminalIcon,
  Maximize2,
  Minimize2,
  Copy,
  X,
  Wifi,
  WifiOff,
  Loader2,
  RefreshCw
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '@/stores/auth';
import { parseSlotUrl } from '@/lib/agentOwnerFetch';
import { ActionError, runAction } from '@/lib/runAction';
import { showToast } from '@/components/shared/Toast';
import { formatNumber } from '@/lib/i18n/format';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';
import {
  AGENT_MOVED_CLOSE_CODE,
  AGENT_MOVED_FRAME_CODE,
  MOVE_STREAK_MS,
  runRestartSchedule,
  statusError,
  type RestartRun,
  type StatusError,
} from '@/lib/agentMoved';

// xterm.js will be loaded dynamically
type XTermInstance = {
  getSelection: () => string;
  loadAddon: (addon: unknown) => void;
  open: (container: HTMLElement) => void;
  write: (data: string) => void;
  writeln: (data: string) => void;
  onData: (callback: (data: string) => void) => { dispose: () => void };
  onResize: (callback: (size: { cols: number; rows: number }) => void) => { dispose: () => void };
  dispose: () => void;
  focus: () => void;
  blur: () => void;
  clear: () => void;
  rows: number;
  cols: number;
};

type FitAddonInstance = {
  fit: () => void;
  proposeDimensions: () => { cols: number; rows: number } | undefined;
};

/** `waiting`: the server is ready and has asked the device for a shell; the device has not answered yet. */
export type ConnectionStatus = 'disconnected' | 'connecting' | 'waiting' | 'connected' | 'reconnecting' | 'failed';

/**
 * One try at starting a new session after the agent moved (agentMoved.ts).
 * `settle()` says it is connected; `settle(error)` that it failed.
 */
type RestartAttempt = { settle: (error?: Error) => void };

export type RemoteTerminalProps = {
  deviceId: string;
  /** Leave out until the name is known. */
  deviceHostname?: string;
  sessionId?: string;
  onSessionCreated?: (sessionId: string) => void;
  onDisconnect?: () => void;
  onError?: (error: string) => void;
  /** False while the page keeps the terminal behind another tab: it is then neither measured nor focused. */
  shown?: boolean;
  /** Says when a session starts to run and when it has ended. */
  onRunningChange?: (running: boolean) => void;
  className?: string;
};

// Client-side keepalive (issue #2871). The server pings every 30s and closes
// the socket when no liveness signal arrives within 40s — but it also accepts
// a client-initiated {type:'ping'} as liveness. Sending our own pings makes
// the keepalive survive a lost server→client ping, and expecting *some*
// server frame (ping, pong, or output) lets the client detect a half-dead
// connection instead of freezing silently.
//
// Contract with apps/api/src/routes/terminalWs.ts (PING_INTERVAL_MS = 30s,
// PONG_TIMEOUT_MS = 10s): CLIENT_PING_INTERVAL_MS must stay well under the
// server's 40s deadline, and SERVER_SILENCE_TIMEOUT_MS must stay above the
// server's ping interval — otherwise healthy idle sessions get killed on
// whichever side drifted.
// Identifies the single <style> element carrying xterm's stylesheet. The CSS
// is inlined into this component's chunk (see initTerminal), so it has to be
// attached to the document exactly once no matter how many times the terminal
// mounts.
const XTERM_STYLE_ELEMENT_ID = 'xterm-css';

const CLIENT_PING_INTERVAL_MS = 20_000;
const SERVER_SILENCE_TIMEOUT_MS = 45_000;
const LIVENESS_CHECK_INTERVAL_MS = 5_000;
// A new session started after a move that neither connects nor fails in this
// long counts as a failed try, so it cannot hold the schedule up.
const RESTART_ATTEMPT_TIMEOUT_MS = 20_000;

/** End a session row nobody is going to use. Best effort: the server reaper is the backstop. */
function endUnusedSession(sessionId: string): void {
  void fetchWithAuth(`/remote/sessions/${sessionId}/end`, {
    method: 'POST',
    body: JSON.stringify({ bytesTransferred: 0 })
  }).catch(() => {});
}

const statusConfig: Record<ConnectionStatus, { labelKey: string; color: string; icon: typeof Wifi }> = {
  disconnected: { labelKey: 'remoteTerminal.status.disconnected', color: 'text-gray-500', icon: WifiOff },
  connecting: { labelKey: 'remoteTerminal.status.connecting', color: 'text-yellow-500', icon: Loader2 },
  waiting: { labelKey: 'remoteTerminal.status.waiting', color: 'text-yellow-500', icon: Loader2 },
  connected: { labelKey: 'remoteTerminal.status.connected', color: 'text-green-500', icon: Wifi },
  reconnecting: { labelKey: 'remoteTerminal.status.reconnecting', color: 'text-yellow-500', icon: RefreshCw },
  failed: { labelKey: 'remoteTerminal.status.failed', color: 'text-red-500', icon: WifiOff }
};

export default function RemoteTerminal({
  deviceId,
  deviceHostname,
  sessionId: initialSessionId,
  onSessionCreated,
  onDisconnect,
  onError,
  shown = true,
  onRunningChange,
  className
}: RemoteTerminalProps) {
  const { t } = useTranslation('remote');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const terminalContainerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<XTermInstance | null>(null);
  const fitAddonRef = useRef<FitAddonInstance | null>(null);
  const webSocketRef = useRef<WebSocket | null>(null);
  const shownRef = useRef(shown);
  shownRef.current = shown;
  // Hidden it has no size: a measure would cut the screen of a running program to nothing.
  const fitIfShown = useCallback(() => { if (shownRef.current) fitAddonRef.current?.fit(); }, []);
  const focusIfShown = useCallback(() => { if (shownRef.current) terminalRef.current?.focus(); }, []);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const disconnectFiredRef = useRef(false);
  // Each connect() owns a generation. A ws-ticket is single use and is spent by
  // the handshake, so an attempt the server refused is dead the instant it is
  // refused — anything it reports afterwards (a late open, a late frame) must
  // not drive the UI or the wire.
  const connectAttemptRef = useRef(0);
  // The agent moved: the new-session schedule that is running, the session it
  // created and has not yet connected (reused by the next try, so one failed
  // ticket does not cost another row), and when the last restart connected.
  const restartRunRef = useRef<RestartRun | null>(null);
  const restartSessionIdRef = useRef<string | null>(null);
  const streakRef = useRef<{ nextIndex: number; connectedAt: number } | null>(null);
  const connectRef = useRef<(restart?: RestartAttempt) => Promise<void>>(async () => {});
  const startRestartRef = useRef<() => void>(() => {});
  const onDisconnectRef = useRef(onDisconnect);
  onDisconnectRef.current = onDisconnect;

  // initTerminal must be immune to prop-identity churn (deviceHostname flips
  // ~100-300ms after mount once the parent's device fetch resolves; onError/t
  // can also change identity across renders). These refs hold the latest
  // value for use inside the one-shot init routine without pulling them into
  // its dependency array — see initTerminal below and issue #4152.
  const deviceHostnameRef = useRef(deviceHostname);
  const onErrorRef = useRef(onError);
  const tRef = useRef(t);
  deviceHostnameRef.current = deviceHostname;
  onErrorRef.current = onError;
  tRef.current = t;
  // The hostname actually announced in the terminal's "connecting to" line so
  // far. Compared against the live prop by the effect below to decide whether
  // to write an updated line — never to decide whether to re-init.
  const announcedHostnameRef = useRef<string | null>(null);
  // Set synchronously the instant init starts (before the first await), so a
  // second invocation can never slip past the guard while the first is still
  // mid-flight — this is what actually prevents the double-init race, not the
  // terminalRef null-check alone (that check happens too late: it stays null
  // until well after the first `await import(...)`).
  const initStartedRef = useRef(false);

  const [status, setStatus] = useState<ConnectionStatus>('disconnected');
  // Tracks whether the one-shot auto-connect has already fired. This gates the
  // auto-connect effect so it runs exactly once, on initial mount: without it,
  // the disconnected+no-session state produced by a manual Disconnect (or a
  // clean server-side session end) re-satisfies the effect's condition and it
  // silently reconnects — defeating the Disconnect button (issue #2137). After
  // the first attempt, reconnecting requires an explicit user action (the
  // Reconnect / Retry button). It is state (not a ref) so the same flag also
  // reactively drives the Reconnect button's visibility.
  const [autoConnectAttempted, setAutoConnectAttempted] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(initialSessionId || null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [connectionTime, setConnectionTime] = useState<Date | null>(null);
  const [bytesTransferred, setBytesTransferred] = useState({ sent: 0, received: 0 });
  const [terminalReady, setTerminalReady] = useState(false);

  // Initialize xterm.js. Deliberately has no dependencies: this must run
  // exactly once per mount, immune to deviceHostname/onError/t identity
  // changes (issue #4152). Anything that can change after mount is read via
  // a ref (deviceHostnameRef/onErrorRef/tRef) instead of being captured in
  // the closure via the dependency array.
  const initTerminal = useCallback(async () => {
    if (!terminalContainerRef.current || initStartedRef.current) return;
    // Flip this synchronously, before any await, so a second invocation
    // triggered while this one is still mid-flight (e.g. a hostname prop
    // update landing between the dynamic imports below) can never pass the
    // guard and start a second terminal.
    initStartedRef.current = true;

    try {
      // Dynamic import of xterm.js
      const { Terminal } = await import('@xterm/xterm');
      const { FitAddon } = await import('@xterm/addon-fit');
      const { WebLinksAddon } = await import('@xterm/addon-web-links');

      // xterm's stylesheet ships INSIDE this lazy chunk (`?inline` hands us
      // the CSS as a string) instead of as a separate hashed .css asset, and
      // that is the actual fix for #4152.
      //
      // A plain `import '@xterm/xterm/css/xterm.css'` compiles to Vite's
      // preload helper injecting a `<link rel=stylesheet>` and awaiting its
      // `load` event — a promise that REJECTS on `error`. It does reject in
      // the field: after an upgrade a stale hashed URL returns the SPA's
      // index.html, which `nosniff` refuses to treat as CSS. Awaited bare,
      // that lone rejection unwound the rest of init and left a permanently
      // dead pane. Worse, the helper memoises attempted deps in a
      // module-level `seen` map, so the remount that appeared to "fix" it
      // (a tab round-trip) merely SKIPPED the stylesheet — the terminal came
      // back styleless, and xterm.css is not decorative: it positions
      // `.xterm-viewport`, absolutely stacks the `.xterm-screen` canvases and
      // hides `.xterm-helper-textarea`, the offscreen textarea that captures
      // keyboard/IME input.
      //
      // Inlining removes the whole failure class: there is no second asset to
      // go stale, and the CSS cannot arrive without the JS that needs it. The
      // catch is defence in depth only — a styling problem must never again be
      // able to take the session down with it.
      try {
        const { default: xtermCss } = await import('@xterm/xterm/css/xterm.css?inline');
        // Idempotent: remounts (every Remote Tools tab switch is one) and the
        // second terminal on a split view must not stack duplicate <style>
        // elements. Injecting a <style> is CSP-legal here — apps/web already
        // carries style-src 'unsafe-inline' for xterm's runtime inline styles.
        if (xtermCss && !document.getElementById(XTERM_STYLE_ELEMENT_ID)) {
          const style = document.createElement('style');
          style.id = XTERM_STYLE_ELEMENT_ID;
          style.textContent = xtermCss;
          document.head.appendChild(style);
        }
      } catch (cssError) {
        console.warn(
          'Terminal stylesheet failed to load; continuing with an unstyled terminal:',
          cssError
        );
      }

      const fitAddon = new FitAddon();
      const webLinksAddon = new WebLinksAddon();

      const terminal = new Terminal({
        cursorBlink: true,
        cursorStyle: 'block',
        fontFamily: 'JetBrains Mono, Menlo, Monaco, Consolas, monospace',
        fontSize: 14,
        lineHeight: 1.2,
        theme: {
          background: '#1a1b26',
          foreground: '#f8f8f2',
          cursor: '#f8f8f2',
          cursorAccent: '#1a1b26',
          selectionBackground: '#33467c',
          black: '#6b7394',
          red: '#f7768e',
          green: '#9ece6a',
          yellow: '#e0af68',
          blue: '#7aa2f7',
          magenta: '#bb9af7',
          cyan: '#7dcfff',
          white: '#f8f8f2',
          brightBlack: '#9aa5ce',
          brightRed: '#ff9e9e',
          brightGreen: '#c3e88d',
          brightYellow: '#ffc777',
          brightBlue: '#82aaff',
          brightMagenta: '#c8a8f7',
          brightCyan: '#89ddff',
          brightWhite: '#f0f2f8'
        },
        scrollback: 10000,
        allowProposedApi: true
      });

      terminal.loadAddon(fitAddon);
      terminal.loadAddon(webLinksAddon);

      terminal.open(terminalContainerRef.current);
      terminalRef.current = terminal as unknown as XTermInstance;
      fitAddonRef.current = fitAddon as unknown as FitAddonInstance;
      fitIfShown();

      // Handle window resize
      resizeObserverRef.current = new ResizeObserver(fitIfShown);
      resizeObserverRef.current.observe(terminalContainerRef.current);

      // Display welcome message. Read the hostname/translator via refs so
      // this stays correct even though this callback has no deps: it always
      // sees the latest value at the moment init actually runs.
      const hostnameAtInit = deviceHostnameRef.current;
      terminal.writeln(`\x1b[1;34m${tRef.current('remoteTerminal.welcome')}\x1b[0m`);
      terminal.writeln(`\x1b[90m${hostnameAtInit ? tRef.current('remoteTerminal.connectingTo', { hostname: hostnameAtInit }) : tRef.current('remoteTerminal.status.connecting')}\x1b[0m`);
      terminal.writeln('');
      announcedHostnameRef.current = hostnameAtInit ?? null;

      // Signal that terminal is ready for connection
      setTerminalReady(true);
    } catch (error) {
      console.error('Failed to initialize terminal:', error);
      // Release the one-shot guard so the user can retry without remounting.
      // It is only otherwise cleared by unmount cleanup, which is why a failed
      // cold mount used to need a tab round-trip to recover (#4152).
      initStartedRef.current = false;
      // Surface the failure. Without this the pane keeps the initial
      // 'disconnected' status while `autoConnectAttempted` stays false (the
      // auto-connect effect is gated on `terminalReady`, which never flips),
      // so the retry overlay's condition is never satisfied and the user is
      // left with an empty pane and nothing to click.
      setStatus('failed');
      onErrorRef.current?.(tRef.current('remoteTerminal.errors.initialize'));
    }
  }, [fitIfShown]);

  // Connect to remote session
  const connect = useCallback(async (restart?: RestartAttempt) => {
    if (!terminalRef.current) {
      restart?.settle(statusError('terminal not ready'));
      return;
    }

    const attempt = ++connectAttemptRef.current;
    const isStale = () => connectAttemptRef.current !== attempt;
    // Left while it connects: a session made for this attempt is ended, not
    // leaked. A restart does that for its own.
    let created: string | null = null;
    const endCreated = () => {
      if (created) endUnusedSession(created);
    };

    // A restart keeps the 'reconnecting' status until its socket is connected.
    if (!restart) {
      streakRef.current = null;
      setStatus('connecting');
    }

    try {
      // Create or use existing session. A restart never uses the ended one.
      let currentSessionId = restart ? restartSessionIdRef.current : sessionId;

      if (!currentSessionId) {
        const response = await fetchWithAuth('/remote/sessions', {
          method: 'POST',
          body: JSON.stringify({
            deviceId,
            type: 'terminal'
          })
        });

        if (!response.ok) {
          const error = restart ? await response.json().catch(() => ({})) : await response.json();
          throw statusError(error.error || stableT('remoteTerminal.errors.createSession'), response.status);
        }

        const session = await response.json();
        currentSessionId = session.id;
        if (restart) {
          if (isStale()) {
            // Cancelled while the create was in flight: end the row, do not leak it.
            if (currentSessionId) endUnusedSession(currentSessionId);
            return;
          }
          restartSessionIdRef.current = currentSessionId ?? null;
        } else {
          created = currentSessionId ?? null;
          if (isStale()) {
            endCreated();
            return;
          }
        }
        setSessionId(currentSessionId);
        if (currentSessionId) onSessionCreated?.(currentSessionId);
      }

      const ticketResponse = await fetchWithAuth(`/remote/sessions/${currentSessionId}/ws-ticket`, {
        method: 'POST'
      });
      if (!ticketResponse.ok) {
        const error = await ticketResponse.json().catch(() => ({ error: stableT('remoteTerminal.errors.createTicket') }));
        let status: number | undefined = ticketResponse.status;
        if (restart && currentSessionId) {
          // The session is no use without a ticket: end it, so the next try
          // creates a new one. A 404 here is the session, not the user, so it
          // is not final for the schedule (401 and 403 are).
          endUnusedSession(currentSessionId);
          restartSessionIdRef.current = null;
          if (status === 404) status = undefined;
        }
        throw statusError(error.error || stableT('remoteTerminal.errors.createTicket'), status);
      }
      const { ticket, slotUrl } = await ticketResponse.json() as { ticket?: string; slotUrl?: unknown };
      if (!ticket) {
        throw new Error(stableT('remoteTerminal.errors.invalidTicket'));
      }

      // Establish WebSocket connection for terminal data
      // Connect directly to API server for WebSocket (Astro SSR doesn't proxy WebSocket)
      const apiHost = import.meta.env.PUBLIC_API_URL || window.location.origin;
      const wsProtocol = apiHost.startsWith('https') ? 'wss:' : 'ws:';
      const apiHostname = apiHost.replace(/^https?:\/\//, '');
      const wsUrl = `${wsProtocol}//${apiHostname}${parseSlotUrl(slotUrl)}/api/v1/remote/sessions/${currentSessionId}/ws?ticket=${encodeURIComponent(ticket)}`;

      if (isStale()) {
        endCreated();
        return;
      }

      const ws = new WebSocket(wsUrl);
      webSocketRef.current = ws;

      // Track whether the server has confirmed the session is ready.
      // We must not send any messages (resize, data) until then.
      let serverReady = false;
      let deviceAnswered = false;
      // The server now decides admission *before* the HTTP 101 upgrade
      // (401/403/409/429). Browsers never surface that status to the WebSocket
      // API — the only observable signal is an error/close with no preceding
      // open — so track the open ourselves and treat a pre-open failure as a
      // rejected handshake rather than a mid-session disconnect.
      let opened = false;
      let attemptDisposed = false;
      const disposables: Array<{ dispose: () => void }> = [];
      // A restart that never reaches 'connected' must not hold the schedule up.
      let attemptTimer: ReturnType<typeof setTimeout> | null = null;
      const clearAttemptTimer = () => {
        if (attemptTimer) clearTimeout(attemptTimer);
        attemptTimer = null;
      };

      // Liveness bookkeeping for this attempt. Any frame from the server
      // (output, connected, ping, pong, error) proves the server→client leg
      // is alive; the watchdog below turns prolonged silence into a visible
      // disconnect instead of a frozen terminal.
      let lastServerFrameAt = Date.now();
      let keepaliveInterval: ReturnType<typeof setInterval> | null = null;
      let livenessInterval: ReturnType<typeof setInterval> | null = null;
      const clearKeepaliveTimers = () => {
        if (keepaliveInterval) clearInterval(keepaliveInterval);
        keepaliveInterval = null;
        if (livenessInterval) clearInterval(livenessInterval);
        livenessInterval = null;
      };

      /**
       * Tears down exactly this attempt: unhooks terminal input, detaches every
       * socket listener (so a late event is inert), and closes the socket. The
       * ticket in `wsUrl` is spent and is dropped with it.
       */
      const disposeAttempt = () => {
        // Always drain the list: listeners can be appended after a rejection
        // has already fired (the handshake can fail while they are being wired).
        for (const d of disposables) d.dispose();
        disposables.length = 0;
        clearKeepaliveTimers();
        clearAttemptTimer();
        if (attemptDisposed) return;
        attemptDisposed = true;
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        if (webSocketRef.current === ws) webSocketRef.current = null;
        try {
          ws.close();
        } catch {
          // Already closing/closed — nothing to unwind.
        }
      };

      // A restart that fails before 'connected' only counts as a failed try.
      const failRestartAttempt = (message: string) => {
        disposeAttempt();
        restart?.settle(statusError(message));
      };
      if (restart) {
        attemptTimer = setTimeout(() => {
          attemptTimer = null;
          if (isStale()) {
            disposeAttempt();
            return;
          }
          // Once open, the server ends this session when the socket closes.
          if (opened) restartSessionIdRef.current = null;
          if (!serverReady) failRestartAttempt(stableT('remoteTerminal.errors.failed'));
        }, RESTART_ATTEMPT_TIMEOUT_MS);
      }

      ws.onopen = () => {
        if (isStale()) {
          disposeAttempt();
          return;
        }
        opened = true;
        if (!restart) {
          setStatus('connecting');
          // "Connected!" waits for the server's ready frame: the agent-offline
          // error arrives after the socket opens.
          focusIfShown();
        }

        lastServerFrameAt = Date.now();
        // Client-initiated keepalive: the server records our ping as liveness
        // (and answers with a pong), so the session survives even if a
        // server→client ping frame is lost.
        keepaliveInterval = setInterval(() => {
          if (serverReady && ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify({ type: 'ping' }));
            } catch {
              // A dead socket is surfaced by the liveness watchdog below.
            }
          }
        }, CLIENT_PING_INTERVAL_MS);
        // Server-silence watchdog: a healthy session receives a server frame
        // at least every 30s (server ping) plus pong replies to our pings.
        // Prolonged silence means the connection is dead even if no TCP close
        // ever arrives — surface it instead of freezing (issue #2871).
        livenessInterval = setInterval(() => {
          if (isStale() || attemptDisposed) {
            clearKeepaliveTimers();
            return;
          }
          if (!serverReady) return;
          if (Date.now() - lastServerFrameAt <= SERVER_SILENCE_TIMEOUT_MS) return;
          disposeAttempt();
          setStatus('failed');
          setSessionId(null);
          terminalRef.current?.writeln(`\x1b[1;31m${stableT('remoteTerminal.errors.closedUnexpectedly')}\x1b[0m`);
          callOnDisconnect();
        }, LIVENESS_CHECK_INTERVAL_MS);
      };

      // The first output of the shell is the device's answer.
      const deviceAnswers = () => {
        if (deviceAnswered) return;
        deviceAnswered = true;
        setStatus('connected');
        setConnectionTime(new Date());
        terminalRef.current?.writeln(`\x1b[1;32m${stableT('remoteTerminal.connectedBang')}\x1b[0m`);
        terminalRef.current?.writeln('');
      };

      ws.onmessage = (event) => {
        if (isStale() || attemptDisposed) return;
        lastServerFrameAt = Date.now();
        if (terminalRef.current) {
          try {
            const message = JSON.parse(event.data);
            if (message.type === 'output' && message.data) {
              deviceAnswers();
              terminalRef.current.write(message.data);
              setBytesTransferred(prev => ({
                ...prev,
                received: prev.received + message.data.length
              }));
            } else if (message.type === 'error') {
              // The close that follows says it; a restart in progress says nothing per try.
              if (message.code === AGENT_MOVED_FRAME_CODE || (restart && !serverReady)) return;
              terminalRef.current.writeln(`\x1b[1;31m${stableT('remoteTerminal.errorMessage', { message: message.message })}\x1b[0m`);
            } else if (message.type === 'ping') {
              // Respond to server ping to keep connection alive
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }));
              }
            } else if (message.type === 'connected') {
              // Server has set up the session — now safe to send messages. It
              // asks the device for a shell only after this frame.
              serverReady = true;
              setStatus('waiting');
              if (restart) {
                clearAttemptTimer();
                // This session is now the server's to end; never reuse it.
                restartSessionIdRef.current = null;
                // The next End reports this session's bytes, not the old one's.
                setBytesTransferred({ sent: 0, received: 0 });
                restart.settle();
              }
              focusIfShown();

              // Send initial resize to match actual terminal dimensions
              if (terminalRef.current && ws.readyState === WebSocket.OPEN) {
                const cols = terminalRef.current.cols;
                const rows = terminalRef.current.rows;
                if (cols && rows) {
                  ws.send(JSON.stringify({ type: 'resize', cols, rows }));
                }
              }
            }
          } catch {
            // If not JSON, write raw data (backwards compatibility)
            deviceAnswers();
            terminalRef.current.write(event.data);
            setBytesTransferred(prev => ({
              ...prev,
              received: prev.received + event.data.length
            }));
          }
        }
      };

      // Reset the disconnect guard for new connections
      disconnectFiredRef.current = false;
      const callOnDisconnect = () => {
        if (!disconnectFiredRef.current) {
          disconnectFiredRef.current = true;
          onDisconnect?.();
        }
      };

      // A handshake the server refused. Dispose only this attempt and present
      // the retry affordance: the session row and the one-time ticket are both
      // spent, so retrying mints a fresh session and a fresh ticket through the
      // authenticated HTTP endpoints — it never replays this URL.
      const handleRejectedHandshake = () => {
        if (attemptDisposed) return;
        disposeAttempt();
        setStatus('failed');
        setSessionId(null);
        terminalRef.current?.writeln(`\x1b[1;31m${stableT('remoteTerminal.errors.connection')}\x1b[0m`);
        onError?.(stableT('remoteTerminal.errors.webSocket'));
        callOnDisconnect();
      };

      ws.onerror = () => {
        if (isStale()) {
          disposeAttempt();
          return;
        }
        if (restart && !serverReady) {
          failRestartAttempt(stableT('remoteTerminal.errors.webSocket'));
          return;
        }
        if (!opened) {
          handleRejectedHandshake();
          return;
        }
        clearKeepaliveTimers();
        setStatus('failed');
        setSessionId(null);
        terminalRef.current?.writeln(`\x1b[1;31m${stableT('remoteTerminal.errors.connection')}\x1b[0m`);
        onError?.(stableT('remoteTerminal.errors.webSocket'));
        callOnDisconnect();
      };

      ws.onclose = (event) => {
        if (isStale()) {
          disposeAttempt();
          return;
        }
        if (restart && !serverReady) {
          // The server ended the session itself (a second move): it is gone.
          // 4001/4002 and a refused handshake leave the row pending, so it is kept.
          if (event.code === AGENT_MOVED_CLOSE_CODE) restartSessionIdRef.current = null;
          failRestartAttempt(stableT('remoteTerminal.errors.closedUnexpectedly'));
          return;
        }
        if (!opened) {
          handleRejectedHandshake();
          return;
        }
        clearKeepaliveTimers();
        if (event.code === AGENT_MOVED_CLOSE_CODE) {
          // The agent moved: the API ended this session. Start a new one, but
          // not when the event comes after the unmount, which took the terminal.
          disposeAttempt();
          if (terminalRef.current) startRestartRef.current();
          return;
        }
        if (event.code !== 1000) {
          setStatus('failed');
          setSessionId(null);
          terminalRef.current?.writeln(`\x1b[1;31m${stableT('remoteTerminal.errors.closedUnexpectedly')}\x1b[0m`);
          callOnDisconnect();
        } else {
          setStatus('disconnected');
          setSessionId(null);
          terminalRef.current?.writeln(`\x1b[90m${stableT('remoteTerminal.sessionEnded')}\x1b[0m`);
          callOnDisconnect();
        }
      };

      // Handle terminal input — only forward after server confirms session
      const dataDisposable = terminalRef.current.onData((data: string) => {
        if (attemptDisposed || isStale()) return;
        if (serverReady && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'data', data }));
          setBytesTransferred(prev => ({
            ...prev,
            sent: prev.sent + data.length
          }));
        }
      });

      // Handle terminal resize — only forward after server confirms session
      const resizeDisposable = terminalRef.current.onResize((size: { cols: number; rows: number }) => {
        if (attemptDisposed || isStale()) return;
        if (serverReady && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: 'resize',
            cols: size.cols,
            rows: size.rows
          }));
        }
      });

      disposables.push(dataDisposable, resizeDisposable);
      // Store disposables for cleanup
      (ws as unknown as Record<string, unknown>)._disposables = disposables;

      // The handshake may already have been refused while the listeners above
      // were being wired; dispose now rather than leaving them attached.
      if (attemptDisposed || isStale()) {
        disposeAttempt();
      }
    } catch (error) {
      if (isStale()) {
        endCreated();
        return;
      }
      if (restart) {
        restart.settle(error instanceof Error ? error : statusError(String(error)));
        return;
      }
      setStatus('failed');
      const message = error instanceof Error ? error.message : stableT('remoteTerminal.errors.failed');
      terminalRef.current?.writeln(`\x1b[1;31m${stableT('remoteTerminal.errorMessage', { message })}\x1b[0m`);
      onError?.(message);
    }
  }, [deviceId, sessionId, onSessionCreated, onDisconnect, onError, stableT, focusIfShown]);

  // The agent moved and the API ended the session: start a new one on the
  // schedule of agentMoved.ts, through the ordinary connect flow.
  startRestartRef.current = () => {
    restartRunRef.current?.cancel();
    restartSessionIdRef.current = null;
    setStatus('reconnecting');
    setSessionId(null);
    setConnectionTime(null);
    terminalRef.current?.writeln(`\x1b[90m${tRef.current('remoteTerminal.agentMoved')}\x1b[0m`);
    // A session that ended by another move soon after its restart continues
    // the schedule where it was, so moves in a row cannot make a tight loop.
    const streak = streakRef.current;
    const startAt = streak && Date.now() - streak.connectedAt < MOVE_STREAK_MS ? streak.nextIndex : 0;
    streakRef.current = null;
    restartRunRef.current = runRestartSchedule({
      startAt,
      attempt: () =>
        new Promise<void>((resolve, reject) => {
          void connectRef.current({ settle: (error) => (error ? reject(error) : resolve()) });
        }),
      onSuccess: (index) => {
        restartRunRef.current = null;
        streakRef.current = { nextIndex: index + 1, connectedAt: Date.now() };
      },
      onGiveUp: (lastError) => {
        restartRunRef.current = null;
        console.warn('[RemoteTerminal] starting a new session after an interruption failed:', lastError);
        if (restartSessionIdRef.current) endUnusedSession(restartSessionIdRef.current);
        restartSessionIdRef.current = null;
        // The failed state of an unexpected close, with the reason when the API gave one.
        setStatus('failed');
        setSessionId(null);
        terminalRef.current?.writeln(`\x1b[1;31m${(lastError as StatusError | undefined)?.status !== undefined
          ? tRef.current('remoteTerminal.errorMessage', { message: (lastError as Error).message })
          : tRef.current('remoteTerminal.errors.closedUnexpectedly')}\x1b[0m`);
        if (!disconnectFiredRef.current) {
          disconnectFiredRef.current = true;
          onDisconnectRef.current?.();
        }
      },
    });
  };
  connectRef.current = connect;

  // Disconnect from session
  const disconnect = useCallback(async () => {
    // Retire the current attempt so its close/error events cannot re-enter the
    // connection state machine while we tear the session down here.
    connectAttemptRef.current += 1;
    // A restart after a move stops here; a session it created is ended below.
    restartRunRef.current?.cancel();
    restartRunRef.current = null;
    const endSessionId = sessionId ?? restartSessionIdRef.current;
    restartSessionIdRef.current = null;

    // End the session BEFORE closing the socket (#11839). The server ends the
    // row itself when the socket closes, recorded as the viewer closing it, and
    // an End sent after that finds a terminal row and is refused. Ending first
    // records the operator's End. A failed End (the session was already ended
    // elsewhere, or the API is unreachable) must not keep the socket open.
    if (endSessionId) {
      try {
        await runAction({
          request: () => fetchWithAuth(`/remote/sessions/${endSessionId}/end`, {
            method: 'POST',
            body: JSON.stringify({
              bytesTransferred: bytesTransferred.sent + bytesTransferred.received
            })
          }),
          errorFallback: stableT('remoteTerminal.errors.endSession'),
          // 400 = already ended, 404 = gone: the session is over either way.
          suppressErrorToast: (status) => status === 400 || status === 404,
        });
      } catch (error) {
        // ActionError is already toasted (or deliberately not); a 401 is the
        // auth redirect's. Either way the socket still has to close below.
        if (!(error instanceof ActionError)) {
          showToast({ type: 'error', message: stableT('remoteTerminal.errors.endSession') });
        }
      }
    }

    if (webSocketRef.current) {
      const disposables = (webSocketRef.current as unknown as Record<string, unknown[]>)._disposables;
      if (disposables) {
        for (const d of disposables) {
          (d as { dispose: () => void }).dispose();
        }
        // Same array the attempt holds — empty it so the close below can't
        // dispose the listeners a second time.
        disposables.length = 0;
      }
      webSocketRef.current.close(1000);
      webSocketRef.current = null;
    }

    setStatus('disconnected');
    // Clear the session id synchronously here rather than relying on the async
    // ws.onclose handler: disconnect() flips status to 'disconnected'
    // immediately (revealing the Reconnect button), so if the user clicks
    // Reconnect before onclose flushes, connect() would otherwise reuse the
    // just-ended sessionId and mint a ws-ticket for a dead session.
    setSessionId(null);
    setConnectionTime(null);
    if (!disconnectFiredRef.current) {
      disconnectFiredRef.current = true;
      onDisconnect?.();
    }
  }, [sessionId, bytesTransferred, onDisconnect, stableT]);

  // Copy terminal content to clipboard
  const copyToClipboard = useCallback(async () => {
    // The terminal keeps its own selection; the document's does not hold it.
    const selection = terminalRef.current?.getSelection();
    if (!selection) {
      showToast({ type: 'warning', message: stableT('remoteTerminal.copy.nothingSelected') });
      return;
    }
    try {
      await navigator.clipboard.writeText(selection);
      showToast({ type: 'success', message: stableT('remoteTerminal.copy.copied') });
    } catch (err) {
      console.warn('[RemoteTerminal] Copy failed:', err);
      showToast({ type: 'error', message: stableT('remoteTerminal.copy.failed') });
    }
  }, [stableT]);

  // Toggle fullscreen
  const toggleFullscreen = useCallback(() => {
    setIsFullscreen(prev => !prev);
    // Fit terminal after state change
    setTimeout(fitIfShown, 100);
  }, [fitIfShown]);

  // Its tab is shown again. A terminal that started hidden learns the size of its
  // letters only after the next frame, so it is measured once more.
  useEffect(() => {
    if (!shown) {
      // No key goes to a terminal that nobody sees.
      terminalRef.current?.blur();
      return;
    }
    fitIfShown();
    focusIfShown();
    const timer = setTimeout(fitIfShown, 100);
    return () => clearTimeout(timer);
  }, [shown, fitIfShown, focusIfShown]);

  const running = status === 'waiting' || status === 'connected' || status === 'reconnecting';
  useEffect(() => { onRunningChange?.(running); }, [running, onRunningChange]);

  // Initialize terminal on mount. initTerminal has no deps (see above), so
  // this effect's identity never changes across renders and it runs exactly
  // once per real mount/unmount — a deviceHostname/onError/t prop change
  // cannot re-trigger it (issue #4152).
  useEffect(() => {
    initTerminal();

    return () => {
      // Retire the try in flight; a row it created is ended, not leaked.
      connectAttemptRef.current += 1;
      if (restartRunRef.current) {
        restartRunRef.current.cancel();
        restartRunRef.current = null;
        if (restartSessionIdRef.current) endUnusedSession(restartSessionIdRef.current);
        restartSessionIdRef.current = null;
      }
      if (resizeObserverRef.current) {
        resizeObserverRef.current.disconnect();
        resizeObserverRef.current = null;
      }
      if (webSocketRef.current) {
        webSocketRef.current.close();
        webSocketRef.current = null;
      }
      if (terminalRef.current) {
        terminalRef.current.dispose();
        terminalRef.current = null;
      }
      fitAddonRef.current = null;
      // Reset the one-shot init guard and readiness flag so a genuine
      // remount (a fresh mount of this component, or React StrictMode's
      // dev-mode mount→cleanup→mount on the same instance) can re-init
      // cleanly instead of being permanently blocked by stale guard state.
      initStartedRef.current = false;
      announcedHostnameRef.current = null;
      setTerminalReady(false);
    };
  }, [initTerminal]);

  // The device hostname resolves asynchronously after mount (the page starts
  // with an empty name, announced as "Connecting..."). Once it changes to the real
  // value, update the terminal's "connecting to" line in place rather than
  // re-initializing the terminal — the line is display-only and never
  // affects the guard above.
  useEffect(() => {
    if (!terminalReady || !terminalRef.current) return;
    if (!deviceHostname || deviceHostname === announcedHostnameRef.current) return;
    announcedHostnameRef.current = deviceHostname;
    if (status === 'connected') return; // "Connecting to" is over
    terminalRef.current.writeln(`\x1b[90m${t('remoteTerminal.connectingTo', { hostname: deviceHostname })}\x1b[0m`);
  }, [deviceHostname, terminalReady, status, t]);

  // Auto-connect exactly once, on initial mount. The attempt flag is only set
  // when the timer actually fires (not when scheduled), so an effect re-run
  // caused by a changing `connect` identity during the delay reschedules
  // rather than dropping the initial connection. After this first attempt the
  // terminal never auto-reconnects — a manual Disconnect or a clean session
  // end leaves it disconnected until the user explicitly reconnects (#2137).
  useEffect(() => {
    if (terminalReady && status === 'disconnected' && !sessionId && !autoConnectAttempted) {
      // Small delay to ensure terminal is ready
      const timer = setTimeout(() => {
        setAutoConnectAttempted(true);
        connect();
      }, 500);
      return () => clearTimeout(timer);
    }
  }, [terminalReady, status, sessionId, autoConnectAttempted, connect]);

  // The overlay's button has to serve two different broken states. When a
  // session died, the terminal object still exists and reconnecting is the
  // whole job. When init itself failed there is no terminal at all, and
  // connect() early-returns on the null `terminalRef` — so the button silently
  // did nothing (#4152). Re-run init in that case; the auto-connect effect
  // takes it from there once `terminalReady` flips, which is also why the
  // status has to go back to 'disconnected' (that effect is gated on it).
  const handleOverlayRetry = useCallback(() => {
    if (terminalRef.current) {
      void connect();
      return;
    }
    setStatus('disconnected');
    void initTerminal();
  }, [connect, initTerminal]);

  // Format connection duration
  const getConnectionDuration = () => {
    if (!connectionTime) return '';
    const seconds = Math.floor((Date.now() - connectionTime.getTime()) / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    if (hours > 0) {
      return `${hours}h ${minutes % 60}m`;
    }
    if (minutes > 0) {
      return `${minutes}m ${seconds % 60}s`;
    }
    return `${seconds}s`;
  };

  // Format bytes
  const formatBytes = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${formatNumber(bytes / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} KB`;
    return `${formatNumber(bytes / (1024 * 1024), { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`;
  };

  const StatusIcon = statusConfig[status].icon;

  return (
    <div
      className={cn(
        // flex-1 min-h-0 (#4510): lets the pane grow to fill a flex-column
        // parent's available height (RemoteToolsPage's terminal tab panel)
        // instead of shrinking to the header + the inner 400px floor below.
        // Inert when the parent isn't a flex container (e.g. RemoteTerminalPage,
        // which sizes this via the `className` prop instead).
        'flex flex-1 min-h-0 flex-col rounded-lg border bg-card shadow-xs overflow-hidden',
        isFullscreen && 'fixed inset-4 z-50',
        className
      )}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b bg-muted/40 px-4 py-2">
        <div className="flex min-w-0 items-center gap-3">
          <TerminalIcon className="h-5 w-5 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <h3 className="text-sm font-semibold [overflow-wrap:anywhere]">{deviceHostname ?? t('remoteTerminalPage.title')}</h3>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <StatusIcon
                className={cn(
                  'h-3 w-3',
                  statusConfig[status].color,
                  (status === 'connecting' || status === 'waiting') && 'animate-spin',
                  status === 'reconnecting' && 'animate-spin'
                )}
              />
              <span className={statusConfig[status].color}>
                {t(/* i18n-dynamic */ statusConfig[status].labelKey)}
              </span>
              {status === 'connected' && connectionTime && (
                <>
                  <span className="text-muted-foreground">|</span>
                  <span>{getConnectionDuration()}</span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {status === 'connected' && (
            <div className="text-xs text-muted-foreground mr-2">
              <span className="text-green-600">{formatBytes(bytesTransferred.received)}</span>
              {' / '}
              <span className="text-blue-600">{formatBytes(bytesTransferred.sent)}</span>
            </div>
          )}

          <button
            type="button"
            onClick={copyToClipboard}
            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
            title={t('remoteTerminal.copySelection')}
          >
            <Copy className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={toggleFullscreen}
            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
            title={isFullscreen ? t('remoteTerminal.exitFullscreen') : t('remoteTerminal.fullscreen')}
          >
            {isFullscreen ? (
              <Minimize2 className="h-4 w-4" />
            ) : (
              <Maximize2 className="h-4 w-4" />
            )}
          </button>

          {status === 'connected' || status === 'waiting' || status === 'reconnecting' ? (
            <button
              type="button"
              onClick={disconnect}
              className="flex h-8 items-center gap-1.5 rounded-md bg-red-500/10 px-3 text-sm font-medium text-red-600 hover:bg-red-500/20"
            >
              <X className="h-4 w-4" />
              {t('remoteTerminal.disconnect')}
            </button>
          ) : null}
          {/* The retry/reconnect affordance lives in the disconnect overlay
              below (#2871) — a dead session must be unmissable, and a single
              button avoids duplicate controls for the same action. */}
        </div>
      </div>

      {/* Terminal Container */}
      <div className="relative flex-1 min-h-0 flex flex-col">
        <div
          ref={terminalContainerRef}
          className="flex-1 min-h-0 u-min-h-px-400 bg-[#1a1b26] text-[#f8f8f2] cursor-text p-2 overflow-hidden"
          onClick={() => terminalRef.current?.focus()}
        />
        {/* Disconnect overlay (issue #2871): a dead session must be unmissable,
            not a silent freeze. Shown for any post-connect terminal state that
            is no longer live, with an explicit reconnect affordance. The
            container is pointer-events-none (only the inner panel captures
            clicks) so the scrollback behind it stays selectable/copyable, and
            only a genuine failure dims the transcript. */}
        {(status === 'failed' || (status === 'disconnected' && autoConnectAttempted)) && (
          <div
            data-testid="terminal-disconnect-overlay"
            className={cn(
              'pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center',
              status === 'failed' && 'bg-black/40'
            )}
          >
            <div className="pointer-events-auto flex flex-col items-center gap-3 rounded-lg bg-black/80 px-6 py-4">
              <WifiOff className="h-8 w-8 text-red-400" />
              <span className="text-sm font-medium text-white">
                {t(/* i18n-dynamic */ statusConfig[status].labelKey)}
              </span>
              <button
                type="button"
                data-testid="terminal-overlay-reconnect"
                onClick={handleOverlayRetry}
                className="flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90"
              >
                <RefreshCw className="h-4 w-4" />
                {status === 'failed' ? t('common:actions.retry') : t('remoteTerminal.reconnect')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
