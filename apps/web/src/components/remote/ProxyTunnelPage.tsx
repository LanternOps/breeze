import { useState, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { ArrowLeft, X, Globe, Network, ExternalLink, RefreshCw } from 'lucide-react';
import { fetchWithAuth } from '@/stores/auth';
import { fetchFromAgentOwner } from '@/lib/agentOwnerFetch';
import { extractApiError } from '@/lib/apiError';
import { AGENT_MOVED, runRestartSchedule, statusError, type RestartRun } from '@/lib/agentMoved';
import { EntityLink } from '../shared/EntityLink';
import { RemoteDeviceHeader } from './RemoteDeviceLine';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';
import { showToast } from '../shared/Toast';
import { runAction, ActionError } from '@/lib/runAction';
import { ErrorState, StateRegion } from '../shared/states';
import { ProxyTargetError } from './ProxyTargetError';
import { isNotAllowlisted, isProxyTargetCode, targetOnPort, type ProxyTargetCode } from './proxyTargetCodes';
import {
  HOST_MODE_SANDBOX,
  PATH_MODE_SANDBOX,
  resolveProxyTarget,
  type ProxyTarget,
  type ProxyTicketContext,
} from '@/lib/proxyTunnelUrl';

interface Props {
  tunnelId: string;
  target: string;
  /** Discovered-asset id carried from the entry point, if any — drives Back
   * navigation and is carried forward to any newly created tunnel. */
  assetId?: string;
}

// Terminal statuses returned by GET /tunnels/:id.
type TunnelStatus = 'connecting' | 'active' | 'disconnected' | 'failed';

// Fields needed to re-create a tunnel session from this row's own parameters
// (terminal reconnect / TLS retry). All present on GET /tunnels/:id.
interface SessionFields {
  deviceId: string;
  targetHost: string;
  targetPort: number;
  scheme: 'http' | 'https' | null;
  skipTlsVerify: boolean;
}

/**
 * The reason as the agent wrote it. `errorMessage` can also hold a code (such as
 * `agent_moved`), which says nothing to a reader.
 */
function readableReason(errorMessage: string | null): string | undefined {
  return errorMessage && !/^[a-z0-9_]+$/.test(errorMessage) ? errorMessage : undefined;
}

// Cookie TTL (300s, tunnelHttp.ts sliding refresh) + throttle/lazy-expiry
// slack (design spec A.5) — an idleSeconds reading past this means the
// client-visible "active" state is no longer honest even if the iframe never
// itself reported failure.
const IDLE_EXPIRY_SECONDS = 330;

// postMessage the tunnel host's `/__bz/enter` bootstrap page sends when the
// embedded session cannot work (apps/api/src/routes/tunnelHost.ts):
// `{ type, tunnelId, reason: 'cookie' | 'storage' }`.
const COOKIE_BLOCKED_MESSAGE_TYPE = 'breeze-tunnel-cookie-blocked';
type CookieBlockedReason = 'cookie' | 'storage';

// Until a frame has asked the device, the row can hold the code of the attempt
// before; the frame's load says that it has. Longer than the API waits for the
// agent (25 s), for a frame that never reports a load.
const ATTEMPT_SETTLED_AFTER_MS = 40_000;

/** No ticket, because the computer that carries the connection is offline. */
class BridgeOfflineError extends Error {}

// How long the way to the new session waits for the old one to close.
const CLOSE_WAIT_MS = 2_000;

/**
 * Network Proxy page. Renders the proxied device's web UI in an iframe. The
 * server picks the transport and returns the URL with each one-time
 * http-ticket (`{ ticket, url, mode }`):
 *   - path mode: the API reverse proxy (`/api/v1/tunnel-http/:id/*`), whose
 *     ticket is exchanged for a short-lived, path-scoped cookie;
 *   - host mode (#8155): a dedicated per-tunnel origin on a separate
 *     registrable domain, entered via `/__bz/enter`.
 * The URL is validated (resolveProxyTarget) before it is ever rendered, and
 * the iframe sandbox follows the validated mode.
 *
 * Note: unlike VNC/terminal there is no long-lived relay WebSocket, so the
 * `tunnel_sessions` status never flips to "active" from a relay's point of
 * view — `tunnelHttp.ts` sets it at ticket->cookie exchange instead. The
 * displayed status is the server's, from the 5s poll of `GET /tunnels/:id`
 * (which also carries `idleSeconds` for the expiry). The iframe's onLoad fires
 * for an error page too, so it proves nothing: it only asks the server at once.
 */
function apiBase(): string {
  return import.meta.env.PUBLIC_API_URL || window.location.origin;
}

// Fallback ONLY for an API that predates the server-built `url` (#8155 W01).
function legacyPathUrl(tunnelId: string, ticket: string): string {
  return `/api/v1/tunnel-http/${tunnelId}/?__bzt=${encodeURIComponent(ticket)}`;
}

export default function ProxyTunnelPage({ tunnelId, target, assetId }: Props) {
  const { t } = useTranslation('remote');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [status, setStatus] = useState<TunnelStatus>('connecting');
  const [proxyTarget, setProxyTarget] = useState<ProxyTarget | null>(null);
  // Set by the tunnel host's bootstrap page (host mode only) when the
  // embedded session cannot work in this browser; offers a new tab instead.
  const [blockedReason, setBlockedReason] = useState<CookieBlockedReason | null>(null);
  const [closing, setClosing] = useState(false);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  // The last poll failed: the status below is no longer known.
  const [statusUnread, setStatusUnread] = useState(false);
  // The ticket could not be minted; the tunnel itself is still there.
  const [error, setError] = useState<string | null>(null);
  const [bridgeOffline, setBridgeOffline] = useState(false);
  // Raw `errorMessage` code from the last poll (e.g. 'tls_cert_untrusted') —
  // distinguishes the in-place TLS retry screen from the generic expiry overlay.
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [idleSeconds, setIdleSeconds] = useState<number | null>(null);
  const [sessionFields, setSessionFields] = useState<SessionFields | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectError, setReconnectError] = useState<string | null>(null);
  const [portNotAllowed, setPortNotAllowed] = useState<number | null>(null);
  // The device's agent moved and the API ended this tunnel (`agent_moved`): a
  // new one is opened by itself on the schedule of agentMoved.ts.
  const [movedRestarting, setMovedRestarting] = useState(false);
  const moveRunRef = useRef<RestartRun | null>(null);
  const moveStartedRef = useRef(false);
  // The user pressed Close. Set before anything is awaited and never cleared: a
  // move that a poll sees after it must not open a tunnel again. (While a restart
  // runs the row has ended, and Close is disabled.)
  const closeIntentRef = useRef(false);

  // What the device did when its page was asked for, while the session is open.
  const [targetCode, setTargetCode] = useState<ProxyTargetCode | null>(null);
  const targetCodeRef = useRef<ProxyTargetCode | null>(null);
  const showTargetCode = useCallback((code: ProxyTargetCode | null) => {
    targetCodeRef.current = code;
    setTargetCode(code);
  }, []);
  // The device is asked again while the row still holds the code from before.
  const [askingAgain, setAskingAgain] = useState(false);
  // The API stores a code before it sends the page, so once the frame has loaded
  // (`loadsLeft` 0) the row is final: the first poll started after that decides
  // the attempt. A code stored later is about another window or an old load.
  const attemptRef = useRef({ loadsLeft: 0, decided: false });
  const attemptTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // A new session took this one's place, and the page is on its way to it: how
  // this one ends is no news.
  const leavingRef = useRef(false);

  // Poll GET /tunnels/:id — authoritative for both a server-side
  // failure/teardown AND honest idle detection (server-computed `idleSeconds`,
  // never diffed against the browser's own clock).
  const pollStatus = useCallback(async () => {
    const attempt = attemptRef.current;
    const settled = attempt.loadsLeft === 0;
    try {
      const res = await fetchWithAuth(`/tunnels/${tunnelId}`);
      if (leavingRef.current) return;
      if (res.ok) {
        const data = await res.json();
        if (leavingRef.current) return;
        if (typeof data.deviceId === 'string') {
          setSessionFields({
            deviceId: data.deviceId,
            targetHost: data.targetHost,
            targetPort: data.targetPort,
            scheme: data.scheme ?? null,
            skipTlsVerify: !!data.skipTlsVerify,
          });
        }
        setIdleSeconds(typeof data.idleSeconds === 'number' ? data.idleSeconds : null);
        setStatusUnread(false);
        if (data.status === 'failed' || data.status === 'disconnected') {
          setStatus(data.status);
          setErrorCode(typeof data.errorMessage === 'string' ? data.errorMessage : null);
        } else {
          // An ended tunnel stays ended: a slower answer from before must not revive it.
          const next = data.status === 'active' ? 'active' : 'connecting';
          setStatus((s) => (s === 'failed' || s === 'disconnected' ? s : next));
          const code = isProxyTargetCode(data.errorMessage) ? data.errorMessage : null;
          if (attempt !== attemptRef.current || attempt.decided) return;
          if (!settled) {
            if (code && attempt.loadsLeft > 0) setAskingAgain(true);
          } else {
            attempt.decided = true;
            setAskingAgain(false);
            // An error stays until this page asks again: the frame's ticket is
            // used up, and a row cleared elsewhere says nothing about it.
            if (code) showTargetCode(code);
          }
        }
      } else if (res.status !== 401) {
        setStatusUnread(true);
      }
    } catch {
      if (!leavingRef.current) setStatusUnread(true);
    }
  }, [tunnelId, showTargetCode]);

  // Ask the device again: from here no earlier poll says anything about it.
  // Host mode loads its own entry page first, then the device's.
  const startAttempt = useCallback((loadsLeft: number) => {
    clearTimeout(attemptTimerRef.current);
    const attempt = { loadsLeft, decided: false };
    attemptRef.current = attempt;
    if (loadsLeft > 0) {
      attemptTimerRef.current = setTimeout(() => { attempt.loadsLeft = 0; }, ATTEMPT_SETTLED_AFTER_MS);
    }
  }, []);
  useEffect(() => () => clearTimeout(attemptTimerRef.current), []);
  const handleFrameLoad = useCallback(() => {
    const attempt = attemptRef.current;
    if (attempt.loadsLeft > 0) attempt.loadsLeft -= 1;
    void pollStatus();
  }, [pollStatus]);

  useEffect(() => {
    pollStatus();
    const interval = setInterval(pollStatus, 5000);
    // Back from the page of the new session, out of the browser's own copy.
    const onShow = (event: PageTransitionEvent) => {
      if (!event.persisted || !leavingRef.current) return;
      leavingRef.current = false;
      setReconnecting(false);
      void pollStatus();
    };
    window.addEventListener('pageshow', onShow);
    return () => {
      clearInterval(interval);
      window.removeEventListener('pageshow', onShow);
    };
  }, [pollStatus]);

  // Tickets are one-time: every navigation that enters the proxy (the iframe,
  // a reconnect, a new tab) needs its own. In host mode each context also gets
  // its own cookie (`?mode=tab` → the unpartitioned top-level cookie).
  // Throws; it never touches iframe state, so the new-tab flow can reuse it.
  const requestTarget = useCallback(async (context: ProxyTicketContext): Promise<ProxyTarget> => {
    const res = await fetchWithAuth(
      `/tunnels/${tunnelId}/http-ticket${context === 'tab' ? '?mode=tab' : ''}`,
      { method: 'POST' },
    );
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      if (body?.reason === 'device_offline') throw new BridgeOfflineError(stableT('proxyTunnelPage.errors.bridgeOffline'));
      throw new Error(extractApiError(body, stableT('proxyTunnelPage.errors.obtainTicket')));
    }
    const body = await res.json();
    // The mint endpoint wraps the ticket: `{ ticket: { ticket, expiresInSeconds }, url, mode }`.
    const ticket = typeof body.ticket === 'string' ? body.ticket : body.ticket?.ticket;
    if (!ticket) {
      throw new Error(stableT('proxyTunnelPage.errors.invalidTicket'));
    }
    // A present-but-bad `url` is refused below; only a missing one falls back.
    const url: unknown = body.url === undefined ? legacyPathUrl(tunnelId, ticket) : body.url;
    const resolved = resolveProxyTarget({
      url,
      tunnelId,
      context,
      appOrigin: window.location.origin,
      apiBase: apiBase(),
    });
    if (!resolved) {
      // The user sees one generic message; leave operators the shape that was
      // refused (never the URL itself: it carries the one-time ticket).
      let host = typeof url === 'string' && url.startsWith('/') ? '(relative)' : '(unparseable)';
      try { if (typeof url === 'string' && !url.startsWith('/')) host = new URL(url).host; } catch { /* keep */ }
      console.warn('[network-proxy] refused the server-built proxy URL', {
        tunnelId, context, mode: body.mode, host, appOrigin: window.location.origin, apiBase: apiBase(),
      });
      throw new Error(stableT('proxyTunnelPage.errors.invalidProxyUrl'));
    }
    return resolved;
  }, [tunnelId, stableT]);

  // Mints (or re-mints) the one-time http-ticket and points the iframe at the
  // validated server URL. Reused by the initial mount AND the idle-reconnect
  // branch below.
  const mintTicket = useCallback(async (): Promise<boolean> => {
    startAttempt(1);
    try {
      const next = await requestTarget('frame');
      startAttempt(next.mode === 'host' ? 2 : 1);
      setBlockedReason(null);
      setProxyTarget(next);
      return true;
    } catch (err) {
      startAttempt(0);
      setBridgeOffline(err instanceof BridgeOfflineError);
      setError(err instanceof Error ? err.message : stableT('proxyTunnelPage.errors.prepareConnection'));
      return false;
    }
  }, [requestTarget, stableT, startAttempt]);

  // The iframe's ticket was consumed by the iframe, so the new tab mints its
  // own. The tab is opened synchronously inside the click (an `await` first
  // would get it popup-blocked), detached from this window so device content
  // can never reach it, and navigated once the validated ticket URL arrives.
  // A failure here never tears down a working iframe: it toasts instead.
  const handleOpenInNewTab = useCallback(async () => {
    const tab = window.open('about:blank', '_blank');
    if (!tab) {
      showToast({ type: 'error', message: stableT('proxyTunnelPage.errors.popupBlocked') });
      return;
    }
    tab.opener = null;
    try {
      tab.location.replace((await requestTarget('tab')).src);
    } catch (err) {
      tab.close();
      showToast({
        type: 'error',
        message: err instanceof Error ? err.message : stableT('proxyTunnelPage.errors.prepareConnection'),
      });
    }
  }, [requestTarget, stableT]);

  // Host mode only: the bootstrap page reports a blocked cookie or blocked web
  // storage. Accepted only from this iframe's window, on this tunnel's exact
  // origin, about this tunnel.
  useEffect(() => {
    if (proxyTarget?.mode !== 'host') return;
    const expectedOrigin = proxyTarget.origin;
    const expectedTunnelId = tunnelId.toLowerCase();
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== expectedOrigin) return;
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const data: unknown = event.data;
      if (!data || typeof data !== 'object') return;
      const msg = data as { type?: unknown; tunnelId?: unknown; reason?: unknown };
      if (msg.type !== COOKIE_BLOCKED_MESSAGE_TYPE) return;
      if (typeof msg.tunnelId !== 'string' || msg.tunnelId.toLowerCase() !== expectedTunnelId) return;
      setBlockedReason(msg.reason === 'storage' ? 'storage' : 'cookie');
      // This frame never asks the device, so no code on the row is about it.
      clearTimeout(attemptTimerRef.current);
      attemptRef.current = { loadsLeft: Infinity, decided: false };
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [proxyTarget, tunnelId]);

  useEffect(() => {
    mintTicket();
  }, [mintTicket]);

  // Creates a brand-new tunnel from THIS row's own target fields and
  // navigates to it — used by both the terminal-reconnect branch and the
  // TLS self-signed retry (which forces `skipTlsVerify:true` regardless of
  // the row's original value). `target`/`asset` query params are carried
  // forward so Back keeps working on the new page.
  // `port` opens the other web port of the same host instead, with its usual
  // scheme and with certificate checks on.
  const openNewTunnel = useCallback(async (forceSkipTlsVerify?: boolean, isCancelled?: () => boolean, port?: 80 | 443) => {
    if (!sessionFields) throw statusError(t('proxyTunnelPage.errors.tunnelFailed'));
    const res = await fetchFromAgentOwner('/tunnels', {
      method: 'POST',
      body: JSON.stringify({
        deviceId: sessionFields.deviceId,
        type: 'proxy',
        targetHost: sessionFields.targetHost,
        targetPort: port ?? sessionFields.targetPort,
        scheme: port ? (port === 443 ? 'https' : 'http') : sessionFields.scheme ?? undefined,
        skipTlsVerify: port ? false : forceSkipTlsVerify ?? sessionFields.skipTlsVerify,
      }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw statusError(extractApiError(body, t('proxyTunnelPage.errors.tunnelFailed')), res.status);
    }
    const newSession = await res.json();
    leavingRef.current = true;
    if (port) {
      // This session has no use any more. Best effort: the new one waits only briefly.
      const closed = fetchWithAuth(`/tunnels/${tunnelId}`, { method: 'DELETE' }).catch((err) => {
        console.error(`[network-proxy] Failed to close tunnel ${tunnelId}:`, err);
      });
      await Promise.race([closed, new Promise((resolve) => { setTimeout(resolve, CLOSE_WAIT_MS); })]);
    }
    if (isCancelled?.()) {
      // The page is gone: close what it made, and go nowhere.
      fetchWithAuth(`/tunnels/${newSession.id}`, { method: 'DELETE' }).catch((err) => {
        console.error(`[network-proxy] Failed to close tunnel ${newSession.id}:`, err);
      });
      return;
    }
    const params = new URLSearchParams();
    const newTarget = port ? targetOnPort(target, sessionFields.targetHost, sessionFields.targetPort, port) : target;
    if (newTarget) params.set('target', newTarget);
    if (assetId) params.set('asset', assetId);
    const qs = params.toString();
    window.location.href = `/remote/proxy/${newSession.id}${qs ? `?${qs}` : ''}`;
  }, [tunnelId, sessionFields, target, assetId, t]);

  const createTunnelAndNavigate = useCallback(async (forceSkipTlsVerify?: boolean, port?: 80 | 443) => {
    if (!sessionFields) return;
    setReconnecting(true);
    setReconnectError(null);
    setPortNotAllowed(null);
    try {
      await openNewTunnel(forceSkipTlsVerify, () => goneRef.current, port);
    } catch (err) {
      setReconnecting(false);
      if (port && isNotAllowlisted(err)) {
        setPortNotAllowed(port);
        return;
      }
      setReconnectError(err instanceof Error ? err.message : t('proxyTunnelPage.errors.tunnelFailed'));
    }
  }, [sessionFields, openNewTunnel, t]);

  // The poll saw `disconnected` + `agent_moved`: run the same path on the
  // schedule instead of waiting for a click. Once per page; later polls say
  // the same thing.
  const openNewTunnelRef = useRef(openNewTunnel);
  openNewTunnelRef.current = openNewTunnel;
  useEffect(() => {
    if (status !== 'disconnected' || errorCode !== AGENT_MOVED || !sessionFields) return;
    if (moveStartedRef.current || closeIntentRef.current) return;
    moveStartedRef.current = true;
    setMovedRestarting(true);
    moveRunRef.current = runRestartSchedule({
      attempt: () => openNewTunnelRef.current(undefined, () => goneRef.current),
      onGiveUp: (err) => {
        moveRunRef.current = null;
        setMovedRestarting(false);
        setReconnectError(err instanceof Error ? err.message : stableT('proxyTunnelPage.errors.tunnelFailed'));
      },
    });
  }, [status, errorCode, sessionFields, stableT]);
  const goneRef = useRef(false);
  useEffect(() => {
    goneRef.current = false;
    return () => {
      goneRef.current = true;
      moveRunRef.current?.cancel();
      // A remount of the same page (StrictMode) starts over.
      moveStartedRef.current = false;
    };
  }, []);

  // The button that asks again goes away with its panel: keyboard focus then goes
  // to what takes its place, the frame or, when it fails again, the next Retry.
  const contentRef = useRef<HTMLDivElement | null>(null);
  const followFocusRef = useRef(false);

  // Idle-but-connectable branch, and "Try again" after the device did not serve
  // its page: re-mint a ticket and reload the iframe in place — no new tunnel row.
  const handleReconnectIdle = useCallback(async () => {
    followFocusRef.current = true;
    setReconnecting(true);
    setReconnectError(null);
    setPortNotAllowed(null);
    const ok = await mintTicket();
    setReconnecting(false);
    if (ok) {
      setAskingAgain(targetCodeRef.current !== null);
      showTargetCode(null);
      setIdleSeconds(0);
      // A successful re-mint means the row is genuinely connectable again —
      // clear whatever error/errorCode a prior poll had recorded so the
      // overlay/TLS screen don't linger over a fresh iframe.
      setError(null);
      setBridgeOffline(false);
      setErrorCode(null);
    }
  }, [mintTicket, showTargetCode]);

  const handleReconnectTerminal = useCallback(() => {
    void createTunnelAndNavigate();
  }, [createTunnelAndNavigate]);

  const handleTryPort = useCallback((port: 80 | 443) => {
    void createTunnelAndNavigate(undefined, port);
  }, [createTunnelAndNavigate]);

  const handleReconnectSelfSigned = useCallback(() => {
    void createTunnelAndNavigate(true);
  }, [createTunnelAndNavigate]);

  // "Disconnected" only once the server confirms the close (spec §4): a failed
  // DELETE leaves the session live, so the page must not claim otherwise.
  /** The person closed the session here; it did not run out. */
  const [closedByUser, setClosedByUser] = useState(false);
  const handleClose = useCallback(async () => {
    closeIntentRef.current = true;
    setClosing(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/tunnels/${tunnelId}`, { method: 'DELETE' }),
        errorFallback: t('proxyTunnelPage.errors.closeFailed'),
      });
      setClosedByUser(true);
      setStatus('disconnected');
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) {
        console.error('[network-proxy] close failed', err);
        showToast({ type: 'error', message: t('proxyTunnelPage.errors.closeFailed') });
      }
    } finally {
      setClosing(false);
    }
  }, [tunnelId, t]);

  const isTerminal = status === 'failed' || status === 'disconnected';
  const isTlsUntrusted = status === 'failed' && errorCode === 'tls_cert_untrusted';
  const isIdleExpired = idleSeconds !== null && idleSeconds > IDLE_EXPIRY_SECONDS;
  // The TLS-untrusted screen has its own dedicated in-place retry (item 3) —
  // it never also shows the generic expiry overlay.
  // A tunnel that failed says why in its own panel.
  const showExpiredOverlay = status === 'disconnected' || (status !== 'failed' && isIdleExpired);
  const overlay = movedRestarting ? 'agentMoved' : closedByUser ? 'closedByUser' : 'sessionExpired';
  const isUnread = statusUnread && !isTerminal;
  // One state at a time, in this order: untrusted certificate, a tunnel or a
  // ticket that failed, the overlay (moved, closed, expired), what the device
  // did, the device page. A failed page is not put back behind the overlay:
  // its ticket is used up.
  const showTargetError = targetCode !== null && !isTerminal && !error && !showExpiredOverlay;
  // Before StateRegion looks for lost focus, which it does right after the change.
  useLayoutEffect(() => {
    if (!followFocusRef.current || showExpiredOverlay) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    const next = contentRef.current?.querySelector<HTMLElement>('iframe, [data-state-retry]');
    next?.focus();
    if (next && next.tagName !== 'IFRAME') followFocusRef.current = false;
  }, [showTargetError, showExpiredOverlay, error, proxyTarget]);
  // "Connected" would be about the session; the person asked for the page.
  const shownStatus = askingAgain && status === 'active' ? 'connecting' : status;

  const statusColor = isUnread ? 'text-amber-500' : {
    connecting: 'text-amber-500',
    active: 'text-green-500',
    disconnected: 'text-gray-500',
    failed: 'text-red-500',
  }[shownStatus];

  const statusLabel = isUnread ? t('proxyTunnelPage.status.unread') : {
    connecting: t('proxyTunnelPage.status.connecting'),
    active: t('proxyTunnelPage.status.connected'),
    disconnected: t('proxyTunnelPage.status.disconnected'),
    failed: t('proxyTunnelPage.status.failed'),
  }[shownStatus];

  const backHref = assetId ? `/devices/network/${assetId}` : '/remote';

  return (
    <div className="flex h-full flex-col bg-background">
      <div className="flex items-center justify-between gap-4 border-b px-6 py-3">
        <div className="flex items-center gap-3 min-w-0">
          <a
            href={backHref}
            className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition"
          >
            <ArrowLeft className="h-4 w-4" />
            {t('common:actions.back')}
          </a>
          <span className="text-muted-foreground">|</span>
          <Globe className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="text-sm font-medium">{t('proxyTunnelPage.title')}</span>
          <span className="text-muted-foreground">·</span>
          {assetId && target ? (
            <EntityLink kind="networkDevice" id={assetId} name={target} tone="muted" className="font-mono text-xs" />
          ) : (
            <span className="truncate font-mono text-xs text-muted-foreground">{target || '—'}</span>
          )}
          {/* The device whose agent carries the connection. */}
          <RemoteDeviceHeader deviceId={sessionFields?.deviceId ?? null} />
          {/* A badge left showing "Connected" here would be stale once the row is
              actually terminal or idle-expired — the overlay below is the source
              of truth in that case, so the badge steps aside for it. Likewise
              for the cookie/storage-blocked notice: the iframe "loaded" (the
              bootstrap page), but the embedded session cannot work. And for a
              page the device did not serve, or a bridge computer that is offline:
              both say so themselves. */}
          {!showExpiredOverlay && !blockedReason && !showTargetError && !(bridgeOffline && !isTerminal) && (
            <span data-testid="proxy-status" className={`shrink-0 text-xs font-medium ${statusColor}`}>{statusLabel}</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {proxyTarget && (
            <button
              type="button"
              data-testid="proxy-open-new-tab"
              onClick={() => void handleOpenInNewTab()}
              className="flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm text-muted-foreground transition hover:bg-muted hover:text-foreground"
            >
              <ExternalLink className="h-4 w-4" />
              {t('proxyTunnelPage.openInNewTab')}
            </button>
          )}
          <button
            type="button"
            data-testid="proxy-close"
            onClick={() => void handleClose()}
            disabled={closing || status === 'disconnected' || status === 'failed'}
            className="flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
          >
            <X className="h-4 w-4" />
            {t('common:actions.close')}
          </button>
        </div>
      </div>

      <div ref={contentRef} className="relative flex-1 min-h-0">
        {isTlsUntrusted ? (
          <div className="flex h-full items-start justify-center overflow-auto p-8">
            <div className="w-full max-w-lg rounded-lg border bg-card p-6 shadow-xs">
              <h2 className="flex items-center gap-2 text-lg font-semibold">
                <Network className="h-5 w-5" />
                {t('proxyTunnelPage.tunnelDetails')}
              </h2>
              <dl className="mt-4 space-y-3 text-sm">
                <div className="flex justify-between">
                  <dt className="text-muted-foreground">{t('proxyTunnelPage.target')}</dt>
                  <dd className="font-mono font-medium">{target || '—'}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-muted-foreground">{t('proxyTunnelPage.tunnelId')}</dt>
                  <dd className="font-mono text-xs text-muted-foreground">{tunnelId}</dd>
                </div>
              </dl>
              <div className="mt-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-400">
                {t('proxyTunnelPage.errors.tlsUntrusted')}
              </div>
              <button
                type="button"
                onClick={handleReconnectSelfSigned}
                disabled={reconnecting || !sessionFields}
                className="mt-4 flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm font-medium transition hover:bg-muted disabled:opacity-50"
              >
                <RefreshCw className="h-4 w-4" />
                {t('proxyTunnelPage.reconnectSelfSigned')}
              </button>
              {reconnectError && (
                <p className="mt-2 text-sm text-red-600 dark:text-red-400">{reconnectError}</p>
              )}
            </div>
          </div>
        ) : status === 'failed' || error ? (
          <div className="flex h-full items-start justify-center overflow-auto p-8">
            <div className="w-full max-w-lg rounded-lg border bg-card p-6 shadow-xs">
              <h2 className="flex items-center gap-2 text-lg font-semibold">
                <Network className="h-5 w-5" />
                {t('proxyTunnelPage.tunnelDetails')}
              </h2>
              <dl className="mt-4 space-y-3 text-sm">
                <div className="flex justify-between">
                  <dt className="text-muted-foreground">{t('proxyTunnelPage.target')}</dt>
                  <dd className="font-mono font-medium">{target || '—'}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-muted-foreground">{t('proxyTunnelPage.tunnelId')}</dt>
                  <dd className="font-mono text-xs text-muted-foreground">{tunnelId}</dd>
                </div>
              </dl>
              <div className="mt-4">
                <StateRegion label={t('proxyTunnelPage.tunnelDetails')}>
                  {status === 'failed' ? (
                    <ErrorState
                      testId="proxy-open-error"
                      title={t('proxyTunnelPage.errors.tunnelFailed')}
                      message={reconnectError ?? readableReason(errorCode)}
                      busy={reconnecting}
                      onRetry={sessionFields ? handleReconnectTerminal : undefined}
                    />
                  ) : (
                    <ErrorState
                      testId="proxy-open-error"
                      title={t('proxyTunnelPage.errors.prepareConnection')}
                      message={error ?? undefined}
                      busy={reconnecting}
                      onRetry={() => void handleReconnectIdle()}
                    />
                  )}
                </StateRegion>
              </div>
            </div>
          </div>
        ) : (
          <StateRegion label={t('proxyTunnelPage.proxiedService')} className="h-full">
            {targetCode ? (
              showTargetError && (
                <ProxyTargetError
                  code={targetCode}
                  bridgeDeviceId={sessionFields?.deviceId ?? null}
                  port={sessionFields?.targetPort ?? 0}
                  busy={reconnecting}
                  actionError={reconnectError}
                  portNotAllowed={portNotAllowed}
                  assetId={assetId}
                  onRetry={() => void handleReconnectIdle()}
                  onTryPort={handleTryPort}
                />
              )
            ) : proxyTarget ? (
              <iframe
                ref={frameRef}
                src={proxyTarget.src}
                title={t('proxyTunnelPage.proxiedService')}
                data-testid="network-proxy-frame"
                data-proxy-mode={proxyTarget.mode}
                // The proxied device is untrusted.
                // Host mode: allow-same-origin is safe ONLY because resolveProxyTarget
                // proved the URL is this tunnel's own origin, not on or under the
                // app/API host (spec §6); the device keeps its origin so its SPA works.
                // Path mode: the device shares the API origin, so omitting
                // allow-same-origin forces it into an opaque origin that cannot read
                // this app's cookies/storage or reach the parent frame (defense in
                // depth with the server-set sandbox CSP).
                sandbox={proxyTarget.mode === 'host' ? HOST_MODE_SANDBOX : PATH_MODE_SANDBOX}
                className="h-full w-full border-0"
                onLoad={handleFrameLoad}
              />
            ) : (
              <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
                {t('proxyTunnelPage.preparingConnection')}
              </div>
            )}
          </StateRegion>
        )}

        {blockedReason && !showExpiredOverlay && (
          <div
            data-testid="proxy-cookie-blocked-notice"
            data-reason={blockedReason}
            role="alert"
            className="absolute inset-x-0 top-0 z-10 border-b border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
          >
            <strong>{t('proxyTunnelPage.cookieBlocked.title')}</strong>{' '}
            {blockedReason === 'storage'
              ? t('proxyTunnelPage.cookieBlocked.storageBody')
              : t('proxyTunnelPage.cookieBlocked.body')}
            <button
              type="button"
              data-testid="proxy-cookie-blocked-open-new-tab"
              onClick={() => void handleOpenInNewTab()}
              className="ml-2 font-medium underline"
            >
              {t('proxyTunnelPage.openInNewTab')}
            </button>
          </div>
        )}

        {showExpiredOverlay && (
          <div
            className="absolute inset-0 flex items-center justify-center bg-background/90 p-8 backdrop-blur-sm"
            data-testid="proxy-session-expired-overlay"
          >
            <div className="w-full max-w-sm rounded-lg border bg-card p-6 text-center shadow-lg">
              <h2 className="text-lg font-semibold">
                {t(/* i18n-dynamic */ `proxyTunnelPage.${overlay}.title`)}
              </h2>
              <p className="mt-2 text-sm text-muted-foreground">
                {t(/* i18n-dynamic */ `proxyTunnelPage.${overlay}.body`)}
              </p>
              <button
                type="button"
                onClick={isTerminal ? handleReconnectTerminal : handleReconnectIdle}
                disabled={reconnecting || movedRestarting || (isTerminal && !sessionFields)}
                className="mt-4 inline-flex items-center gap-1.5 rounded-md border px-4 py-2 text-sm font-medium transition hover:bg-muted disabled:opacity-50"
              >
                <RefreshCw className="h-4 w-4" />
                {t('proxyTunnelPage.sessionExpired.reconnect')}
              </button>
              {/* The panel with a failed re-mint stands behind this overlay. */}
              {(reconnectError ?? error) && (
                <p className="mt-2 text-sm text-red-600 dark:text-red-400">{reconnectError ?? error}</p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
