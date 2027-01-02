import { useEffect, useRef, useState, useCallback } from 'react';
import {
  Maximize2,
  Minimize2,
  Clipboard,
  MonitorOff,
  Loader2,
  Scaling,
  Wifi,
  WifiOff,
  Lock,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { showToast } from '@/components/shared/Toast';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';
import { clipboardCarries } from '@/lib/novncClipboard';

type ConnectionStatus = 'connecting' | 'connected' | 'disconnected' | 'error' | 'password_required';

/**
 * Why the session went away. The browser never exposes the HTTP status behind
 * a failed WebSocket upgrade, so `opened` is the only way for a caller to tell
 * a handshake the server refused before the `101` (`opened: false`) from an
 * ordinary end-of-session (`opened: true`). `clean` mirrors noVNC's
 * `disconnect` detail, and is always true for a teardown this component
 * initiated itself (the toolbar Disconnect, the credentials Cancel).
 */
export interface VncDisconnectInfo {
  /** True once noVNC reported `connect` — i.e. the upgrade succeeded. */
  opened: boolean;
  /** True for an orderly shutdown; false for a refused or dropped connection. */
  clean: boolean;
  /**
   * The WebSocket close code, when the socket closed and said so (noVNC's own
   * `disconnect` event carries none). 4043 = the device's agent moved
   * (apps/web/src/lib/agentMoved.ts).
   */
  closeCode?: number;
  /** The operator ended it here (the toolbar Disconnect, the credentials Cancel). */
  byUser?: boolean;
  /**
   * The device refused the sign-in: noVNC's `securityfailure`, which it reports
   * before the `disconnect` that follows. Status 1 = a wrong password.
   */
  refused?: { status?: number; reason?: string };
}

interface VncViewerProps {
  wsUrl: string;
  tunnelId: string;
  onDisconnect?: (info: VncDisconnectInfo) => void;
  className?: string;
}

const statusConfig: Record<ConnectionStatus, { labelKey: string; color: string }> = {
  connecting: { labelKey: 'vncViewer.status.connecting', color: 'text-warning-ink' },
  connected: { labelKey: 'vncViewer.status.connected', color: 'text-success-ink' },
  disconnected: { labelKey: 'vncViewer.status.disconnected', color: 'text-muted-foreground' },
  error: { labelKey: 'vncViewer.status.error', color: 'text-destructive-ink' },
  password_required: { labelKey: 'vncViewer.status.passwordRequired', color: 'text-warning-ink' },
};

export default function VncViewer({ wsUrl, tunnelId, onDisconnect, className }: VncViewerProps) {
  const { t } = useTranslation('remote');
  const stableT = useStableT(t);

  // `t` must NOT be an effect dependency. react-i18next returns a NEW `t`
  // identity on `languageChanged`, and the connection effect's cleanup calls
  // `rfb.disconnect()` — so a locale change tore down a LIVE RFB session. That
  // is reachable without touching the language picker:
  // `scheduleStoredLocaleAfterHydration()` fires `changeLanguage` after mount
  // on every page load for any user with a saved non-English locale (#3632).
  //
  // Error strings still need the current translator, so keep it in a ref: read
  // at call time, never a dependency.
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  const containerRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<any>(null);
  // Whether noVNC ever reported `connect` for the CURRENT wsUrl. A ws-ticket is
  // single use and is spent by the handshake, so "never opened" is exactly the
  // signal a caller needs to tell a refused upgrade from a session that ended.
  const openedRef = useRef(false);
  // Close code of the CURRENT socket, read from the socket itself.
  const closeCodeRef = useRef<number | null>(null);
  const byUserRef = useRef(false);
  const refusedRef = useRef<VncDisconnectInfo['refused']>(undefined);

  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [scaleViewport, setScaleViewport] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [passwordInput, setPasswordInput] = useState('');
  const [usernameInput, setUsernameInput] = useState('');
  const [needsUsername, setNeedsUsername] = useState(false);

  // Connect RFB on mount
  useEffect(() => {
    if (!containerRef.current) return;

    let rfb: any = null;
    let disposed = false;
    // Each wsUrl carries its own one-time ticket, so the open flag is per-URL.
    openedRef.current = false;
    closeCodeRef.current = null;
    byUserRef.current = false;
    refusedRef.current = undefined;

    async function connect() {
      const { RFB } = await import('@/lib/novnc');
      if (disposed || !containerRef.current) return;

      const c = containerRef.current;
      console.log('[VNC] container size at connect:', c.clientWidth, 'x', c.clientHeight);

      // noVNC's `disconnect` event has no close code, so open the socket here
      // (same URL, same subprotocol noVNC would use) and hand it over. This
      // listener is added first, so the code is known when noVNC reports.
      const channel = new WebSocket(wsUrl, ['binary']);
      channel.addEventListener('close', (e) => {
        if (!disposed) closeCodeRef.current = typeof e.code === 'number' ? e.code : null;
      });
      try {
        rfb = new RFB(c, channel, {
          wsProtocols: ['binary'],
        });
      } catch (err) {
        // noVNC opened its own socket last, so a failed construction left none.
        channel.close();
        throw err;
      }

      rfb.scaleViewport = true;
      rfb.resizeSession = false;
      rfb.showDotCursor = true;

      rfb.addEventListener('connect', () => {
        if (!disposed) {
          openedRef.current = true;
          setStatus('connected');
        }
        console.log('[VNC] connected; framebuffer:',
          rfb._fbWidth || 'unknown', 'x', rfb._fbHeight || 'unknown',
          'scheme:', rfb._rfbAuthScheme);
      });

      rfb.addEventListener('disconnect', (e: CustomEvent) => {
        console.log('[VNC] disconnect', e.detail);
        if (disposed) return;
        const clean = e.detail?.clean === true;
        if (clean) {
          setStatus('disconnected');
        } else {
          setStatus('error');
          // After a refusal the reason is already on screen, and it is the cause.
          if (!refusedRef.current) setErrorMessage(tRef.current('vncViewer.errors.connectionLost'));
        }
        // An unclean disconnect with no preceding `connect` is a handshake the
        // server refused before the upgrade — the caller needs to tell that
        // apart from a session that ended.
        onDisconnect?.({
          opened: openedRef.current,
          clean,
          ...(closeCodeRef.current !== null ? { closeCode: closeCodeRef.current } : {}),
          ...(byUserRef.current ? { byUser: true } : {}),
          ...(refusedRef.current ? { refused: refusedRef.current } : {}),
        });
      });

      rfb.addEventListener('credentialsrequired', (e: CustomEvent) => {
        if (disposed) return;
        // `detail.types` tells us what the selected security scheme needs.
        // Apple Remote Desktop auth (type 30) requires ["username", "password"];
        // standard VNC auth (type 2) requires just ["password"].
        // Always prompt the operator — the agent no longer generates ephemeral passwords.
        const types = (e.detail?.types ?? ['password']) as string[];
        console.debug('[VNC] credentials required', { fields: types });
        const requiresUsername = types.includes('username');
        setNeedsUsername(requiresUsername);
        setStatus('password_required');
      });

      // Diagnostic: framebuffer updates, resize, errors
      rfb.addEventListener('desktopname', (e: CustomEvent) => {
        console.log('[VNC] desktopname:', e.detail);
      });
      rfb.addEventListener('capabilities', (e: CustomEvent) => {
        console.log('[VNC] capabilities:', e.detail);
      });
      rfb.addEventListener('securityfailure', (e: CustomEvent) => {
        console.warn('[VNC] securityfailure:', e.detail);
        if (disposed) return;
        refusedRef.current = { status: e.detail?.status, reason: e.detail?.reason || undefined };
        const reason = e.detail?.reason || tRef.current('vncViewer.errors.authenticationFailed');
        setStatus('error');
        setErrorMessage(
          e.detail?.status === 1 ? tRef.current('vncViewer.errors.authenticationDetail', { reason })
          : e.detail?.status === 2 ? tRef.current('vncViewer.errors.securityType', { reason })
          : tRef.current('vncViewer.errors.securityFailure', { reason })
        );
      });
      rfb.addEventListener('clipboard', (e: CustomEvent) => {
        console.log('[VNC] clipboard:', e.detail?.text?.length, 'bytes');
      });

      // Hook the socket's raw send to count outgoing bytes and spot fbUpdateRequests.
      let bytesSent = 0;
      let bytesRecv = 0;
      let fbuRequestsSent = 0;
      let fbuReceived = 0;
      const origSend = rfb._sock.flush?.bind(rfb._sock);
      if (origSend) {
        rfb._sock.flush = function () {
          const q = this._sQ;
          const len = this._sQlen || 0;
          bytesSent += len;
          // FramebufferUpdateRequest starts with type byte 3.
          if (len >= 10 && q && q[0] === 3) fbuRequestsSent++;
          return origSend();
        };
      }
      // Hook message handler to count bytes received.
      const origHandleMessage = rfb._handleMessage?.bind(rfb);
      if (origHandleMessage) {
        rfb._handleMessage = function () {
          try {
            const before = this._sock?._rQlen || 0;
            const ret = origHandleMessage();
            const after = this._sock?._rQlen || 0;
            bytesRecv += Math.max(0, before - after);
            return ret;
          } catch (e) {
            return origHandleMessage();
          }
        };
      }
      // Hook _framebufferUpdate completion to count received frames.
      const origFBU = rfb._framebufferUpdate?.bind(rfb);
      if (origFBU) {
        rfb._framebufferUpdate = function () {
          const ret = origFBU();
          if (ret && this._FBU.rects === 0) fbuReceived++;
          return ret;
        };
      }

      // Diagnostic: poll WebSocket byte counts + canvas element state every 2s.
      const diagInterval = setInterval(() => {
        if (disposed) return;
        try {
          const sock = rfb._sock;
          const display = rfb._display;
          const canvas = display?._target as HTMLCanvasElement | undefined;
          const wsState = sock?._websocket?.readyState ?? 'n/a';
          console.log('[VNC-diag]',
            'ws:', wsState,
            'canvas:', canvas ? `${canvas.width}x${canvas.height}` : 'no-canvas',
            'fb:', `${rfb._fbWidth}x${rfb._fbHeight}`,
            'FBUs-recv:', fbuReceived,
            'FBU-reqs-sent:', fbuRequestsSent,
            'bytes recv/sent:', bytesRecv, '/', bytesSent,
            'pending-rects:', rfb._FBU?.rects,
            'rQ-len:', sock?._rQlen,
            'flushing:', rfb._flushing);
        } catch {
          // noVNC internals changed — diagnostics degraded, not fatal
        }
      }, 2000);

      const cleanupDiag = () => clearInterval(diagInterval);
      rfb.addEventListener('disconnect', cleanupDiag);

      rfbRef.current = rfb;
    }

    connect().catch((err) => {
      if (!disposed) {
        setStatus('error');
        setErrorMessage(err instanceof Error ? err.message : tRef.current('vncViewer.errors.loadViewer'));
      }
    });

    return () => {
      disposed = true;
      if (rfb) {
        rfb.disconnect();
        rfb = null;
      }
      rfbRef.current = null;
    };
  }, [wsUrl, onDisconnect]);

  // Sync scale setting to RFB instance
  useEffect(() => {
    if (rfbRef.current) {
      rfbRef.current.scaleViewport = scaleViewport;
      rfbRef.current.resizeSession = !scaleViewport;
    }
  }, [scaleViewport]);

  // When the container resizes (fullscreen, window resize, etc.), nudge noVNC
  // to recompute its scaled viewport — otherwise the canvas stays at the size
  // from first connect and you get a tiny canvas with huge black margins.
  useEffect(() => {
    if (!containerRef.current) return;
    const ro = new ResizeObserver(() => {
      const rfb = rfbRef.current;
      if (rfb && rfb.scaleViewport) {
        // Toggling scaleViewport forces noVNC to re-run its viewport math.
        rfb.scaleViewport = false;
        rfb.scaleViewport = true;
      }
    });
    ro.observe(containerRef.current);
    return () => ro.disconnect();
  }, []);

  const handleDisconnect = useCallback(() => {
    byUserRef.current = true;
    rfbRef.current?.disconnect();
    rfbRef.current = null;
    setStatus('disconnected');
    // Operator-initiated teardown (toolbar Disconnect / credentials Cancel).
    // Always orderly, never a refused handshake, even if it happens before the
    // session opened.
    onDisconnect?.({ opened: openedRef.current, clean: true, byUser: true });
  }, [onDisconnect]);

  const submitPassword = useCallback(() => {
    if (!rfbRef.current || !passwordInput) return;
    if (needsUsername && !usernameInput) return;
    const creds: { password: string; username?: string } = { password: passwordInput };
    if (needsUsername) creds.username = usernameInput;
    rfbRef.current.sendCredentials(creds);
    setStatus('connecting');
    setPasswordInput('');
    setUsernameInput('');
  }, [passwordInput, usernameInput, needsUsername]);

  const toggleFullscreen = useCallback(() => {
    setIsFullscreen((prev) => !prev);
  }, []);

  const toggleScaling = useCallback(() => {
    setScaleViewport((prev) => !prev);
  }, []);

  const syncClipboard = useCallback(async () => {
    if (!rfbRef.current) return;
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        showToast({ type: 'warning', message: stableT('vncViewer.clipboard.empty') });
        return;
      }
      // The session can end while the browser asks for permission.
      if (!rfbRef.current) throw new Error('session ended');
      const whole = clipboardCarries(rfbRef.current, text);
      rfbRef.current.clipboardPasteFrom(text);
      showToast(whole
        ? { type: 'success', message: stableT('vncViewer.clipboard.sent') }
        : { type: 'warning', message: stableT('vncViewer.clipboard.partlySent') });
    } catch (err) {
      console.warn('[VNC] Clipboard sync failed:', err);
      showToast({ type: 'error', message: stableT('vncViewer.clipboard.failed') });
    }
  }, [stableT]);

  const StatusIcon = status === 'connecting' ? Loader2
    : status === 'connected' ? Wifi
    : status === 'password_required' ? Lock
    : WifiOff;

  return (
    <div
      className={cn(
        'flex h-full min-h-0 flex-col rounded-lg border bg-card shadow-xs overflow-hidden',
        isFullscreen && 'fixed inset-4 z-50',
        className,
      )}
    >
      {/* Toolbar */}
      <div className="flex items-center justify-between border-b bg-muted/40 px-4 py-2">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2 text-xs">
            <StatusIcon
              className={cn(
                'h-3.5 w-3.5',
                statusConfig[status].color,
                status === 'connecting' && 'animate-spin',
              )}
            />
            <span className={statusConfig[status].color}>
              {t(/* i18n-dynamic */ statusConfig[status].labelKey)}
            </span>
          </div>
          {status === 'connected' && (
            <span className="text-xs text-muted-foreground">
              {t('vncViewer.tunnel', { id: tunnelId.slice(0, 8) })}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={syncClipboard}
            disabled={status !== 'connected'}
            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed"
            title={t('vncViewer.syncClipboard')}
          >
            <Clipboard className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={toggleScaling}
            disabled={status !== 'connected'}
            className={cn(
              'flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed',
              scaleViewport && 'bg-muted',
            )}
            title={scaleViewport ? t('vncViewer.scalingFit') : t('vncViewer.scalingNative')}
          >
            <Scaling className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={toggleFullscreen}
            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
            title={isFullscreen ? t('vncViewer.exitFullscreen') : t('vncViewer.fullscreen')}
          >
            {isFullscreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
          </button>

          <button
            type="button"
            onClick={handleDisconnect}
            disabled={status === 'disconnected'}
            className="flex h-8 items-center gap-1.5 rounded-md bg-destructive/10 px-3 text-sm font-medium text-destructive-ink hover:bg-destructive/20 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <MonitorOff className="h-4 w-4" />
            {t('vncViewer.disconnect')}
          </button>
        </div>
      </div>

      {/* VNC canvas container */}
      <div
        ref={containerRef}
        className="flex-1 min-h-0 bg-black overflow-hidden relative flex items-center justify-center"
      >
        {status === 'password_required' && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/60 backdrop-blur-xs z-10">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                submitPassword();
              }}
              className="w-full max-w-sm rounded-lg border border-gray-700 bg-gray-900 p-6 shadow-xl"
            >
              <div className="mb-4 flex items-center gap-2 text-gray-100">
                <Lock className="h-5 w-5 text-amber-400" />
                <h3 className="text-base font-semibold">
                  {needsUsername ? t('vncViewer.credentials.macLoginRequired') : t('vncViewer.credentials.passwordRequired')}
                </h3>
              </div>
              <p className="mb-4 text-sm text-gray-400">
                {needsUsername
                  ? t('vncViewer.credentials.macDescription')
                  : t('vncViewer.credentials.vncDescription')}
              </p>
              {needsUsername && (
                <input
                  autoFocus
                  type="text"
                  autoComplete="username"
                  value={usernameInput}
                  onChange={(e) => setUsernameInput(e.target.value)}
                  placeholder={t('vncViewer.credentials.macUsername')}
                  aria-label={t('vncViewer.credentials.macUsername')}
                  className="mb-3 w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100 focus:border-amber-500 focus:outline-hidden focus:ring-1 focus:ring-amber-500"
                />
              )}
              <input
                autoFocus={!needsUsername}
                type="password"
                autoComplete="current-password"
                value={passwordInput}
                onChange={(e) => setPasswordInput(e.target.value)}
                placeholder={needsUsername ? t('vncViewer.credentials.macPassword') : t('vncViewer.credentials.password')}
                aria-label={needsUsername ? t('vncViewer.credentials.macPassword') : t('vncViewer.credentials.password')}
                className="mb-4 w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100 focus:border-amber-500 focus:outline-hidden focus:ring-1 focus:ring-amber-500"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={handleDisconnect}
                  className="rounded-md px-3 py-1.5 text-sm text-gray-400 hover:bg-gray-800 hover:text-white"
                >
                  {t('common:actions.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={!passwordInput || (needsUsername && !usernameInput)}
                  className="rounded-md bg-amber-500 px-3 py-1.5 text-sm font-medium text-gray-900 hover:bg-amber-400 disabled:opacity-50"
                >
                  {t('vncViewer.connect')}
                </button>
              </div>
            </form>
          </div>
        )}
      </div>

      {/* Error banner */}
      {status === 'error' && errorMessage && (
        <div className="border-t border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive-ink">
          {errorMessage}
        </div>
      )}
    </div>
  );
}
