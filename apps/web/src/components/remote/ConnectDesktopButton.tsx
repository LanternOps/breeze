import { useState, useCallback, useRef, useEffect, useId, useLayoutEffect, type HTMLAttributes, type MouseEvent, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { Monitor, MonitorOff, ExternalLink, Download, X, Globe, ChevronDown } from 'lucide-react';
import * as Sentry from '@sentry/astro';
import type { DesktopAccessState, RemoteAccessPolicy } from '@breeze/shared';
import { isAllowedLauncherScheme } from '@breeze/shared';
import { useRecordFetch } from '@/hooks/useRecordOrg';
import { fetchFromAgentOwner } from '@/lib/agentOwnerFetch';
import { detectOS, getViewerDownloadInfo, getAllViewerDownloads, isPhoneOrTablet } from '@/lib/viewerDownload';
import { buildRemoteVncPageUrl } from '@/lib/remoteTunnelUrls';
import { buildBrowserDesktopUrl } from '@/lib/remoteDesktopUrls';
import { startSharedPreflight, useSharedPreflight } from '@/lib/remoteDesktop/sharedPreflight';
import { useFeaturesStore } from '@/stores/featuresStore';
import { extractApiError } from '@/lib/apiError';
import { showToast } from '@/components/shared/Toast';
import { ActionMenu, type ActionMenuItem } from '@/components/shared/ActionMenu';
import { runAction, ActionError } from '@/lib/runAction';
import { usePermissions } from '@/lib/permissions';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import SessionPickerModal from './SessionPickerModal';
import MaturityBadge from '../shared/MaturityBadge';
import { buildConnectMenu } from './connectMenuModel';
import { canFallbackToVNC, desktopAccessUnavailableReason } from './desktopAvailability';
import { CompactConnectItems, useConnectMenuItems, type ConnectChoice } from './ConnectMenuItems';

/**
 * A third-party remote tool this device can be opened with, as GET
 * /devices/:id reports it in `remoteAccessProviders` (#10922). `kind` says how
 * it opens: `web` in a new browser tab, `protocol` through the installed app.
 */
export interface RemoteToolOption {
  id: string;
  label: string;
  kind: 'web' | 'protocol';
}

// #11621: the 403 code every remote-access route (/remote/*, and POST
// /devices/:id/remote-access-launch) answers a caller without `remote:access`
// with. Mirrors REMOTE_ACCESS_PERMISSION_REQUIRED_CODE in
// apps/api/src/routes/remote/remoteAccessDenial.ts.
const REMOTE_ACCESS_PERMISSION_REQUIRED = 'REMOTE_ACCESS_PERMISSION_REQUIRED';

// 404 codes from POST /devices/:id/remote-access-launch meaning "the picked
// tool cannot launch on this device any more" (the API's skip reasons), as
// opposed to the device itself being gone.
const TOOL_UNAVAILABLE_CODES = new Set([
  'provider_not_available',
  'provider_disabled',
  'missing_device_identifier',
  'empty_url_template',
]);

/** Connect Desktop as an item of a menu that the host draws. */
export interface ConnectDesktopItem {
  label: string;
  hint?: string;
  /** Why it cannot start now; the item is disabled with it. */
  reason?: string;
  start: () => void;
  /** What it offers beside that, to stand right after it (#12361). */
  more: ActionMenuItem[];
}

interface Props {
  deviceId: string;
  className?: string;
  compact?: boolean;
  iconOnly?: boolean;
  disabled?: boolean;
  /** Tooltip shown while the button is disabled via the `disabled` prop (e.g. "Device is offline"). */
  disabledTitle?: string;
  isHeadless?: boolean;
  desktopAccess?: DesktopAccessState | null;
  remoteAccessPolicy?: RemoteAccessPolicy | null;
  /**
   * Helper lifecycle mode for this device (Task 12). When 'on-demand' the
   * device is an RDS host with per-session helpers: clicking connect opens a
   * session picker first so the tech targets a specific session, and the
   * chosen id is appended to the viewer deep link as &targetSessionId=N.
   * Absent / 'always-on' / null ⇒ unchanged behavior for non-RDS devices.
   */
  helperLifecycleMode?: 'always-on' | 'on-demand' | null;
  /**
   * #10922: the tools this device can be opened with, from GET /devices/:id.
   * When non-empty the full-size button becomes a split button whose menu
   * offers these plus the built-in viewer. The server re-checks every pick.
   */
  remoteAccessProviders?: RemoteToolOption[] | null;
  /** The tool the primary click launches (null = the built-in viewer). */
  remoteAccessDefaultProviderId?: string | null;
  /** From `hasNoDefaultTool`. Leave it out where the screen does not know: the click then asks the server. */
  noDefaultTool?: boolean;
  /** The compact button outside a menu. */
  standalone?: boolean;
  /**
   * Draws a menu that holds Connect Desktop, in place of a button (the device
   * record at phone width, #14902). That menu closes when the item is chosen,
   * so the progress and a failure are shown beside it. The cards anchor to the
   * nearest positioned ancestor of the host.
   */
  renderMenu?: (item: ConnectDesktopItem) => ReactNode;
  /**
   * Tells an owner that shows this button in something a person can close when
   * a connect is being prepared: from the click until the viewer was asked to
   * open or the start was refused. It then cannot be taken back. An owner that
   * listens keeps the messages on screen until the person closes them. It is
   * also told of the end when this button has gone in the meantime.
   */
  onPreparingChange?: (preparing: boolean) => void;
  /**
   * Starts the main click once, by itself: the person pressed Connect in a list
   * and this button was mounted for that press. Not while the button is
   * unavailable or disabled, and not when the main click opens a browser tab,
   * which needs a press of its own.
   */
  autoStart?: boolean;
  /** The viewer has connected, or a tool or a browser tab was opened: nothing is left to show here. */
  onConnected?: (how?: 'tab') => void;
  /** Shows why the full-size button cannot be used as text, not only to a screen reader. */
  showReason?: boolean;
}

/**
 * Launch a custom-protocol deep link. Uses an anchor click so the browser
 * hands the URL to the OS protocol handler without navigating the page.
 */
function tryDeepLink(url: string) {
  const a = document.createElement('a');
  a.href = url;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 100);
}

// Reason code the agent puts in a start_desktop refusal when the Mac is at the
// login window (agent/internal/heartbeat/desktop_login_window_gate.go). The API
// stores the agent's text as the session's errorMessage.
const LOGIN_WINDOW_REFUSAL_CODE = '(login_window)';

// How long the card of a viewer that did not open looks for a late start. The
// code in the link is valid for 2 minutes, so nothing starts after that.
const LATE_START_POLL_MS = 3_000;
const LATE_START_WATCH_MS = 150_000;

/** Between a card and the edge that would cut it. */
const CARD_MARGIN_PX = 8;

interface SessionAnswer {
  status?: string;
  terminationPhase?: string;
  errorMessage?: unknown;
  data?: { status?: string; terminationPhase?: string };
}

function sessionStatusOf(answer: SessionAnswer | null): string | undefined {
  return answer?.status ?? answer?.data?.status;
}

function isLoginWindowRefusal(errorMessage: string | null | undefined): boolean {
  return typeof errorMessage === 'string' && errorMessage.includes(LOGIN_WINDOW_REFUSAL_CODE);
}

/**
 * What came of a press on the button, as a card under it. It hangs from the
 * right edge of the button, and on a phone it is wider than the space to the
 * left of there: a pane that cuts what stands out of it would take its first
 * letters (the ticket does). Then the card moves to the right.
 */
function ConnectCard({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const place = () => {
      const card = ref.current;
      if (!card) return;
      card.style.right = '';
      let edge = 0;
      for (let at = card.parentElement; at && at !== document.body; at = at.parentElement) {
        if (/auto|scroll|hidden|clip/.test(getComputedStyle(at).overflowX)) edge = Math.max(edge, at.getBoundingClientRect().left);
      }
      const { left } = card.getBoundingClientRect();
      if (left < edge) card.style.right = `${left - edge - CARD_MARGIN_PX}px`;
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, []);
  return <div ref={ref} className={cn('absolute right-0 top-full z-50 mt-2 w-72 max-w-[calc(100vw-3rem)] rounded-lg border p-3 text-sm shadow-lg', className)} {...props} />;
}

export default function ConnectDesktopButton({ deviceId, className = '', compact = false, iconOnly = false, disabled = false, disabledTitle, isHeadless = false, desktopAccess = null, remoteAccessPolicy = null, helperLifecycleMode = null, remoteAccessProviders = null, remoteAccessDefaultProviderId = null, noDefaultTool = false, standalone = false, renderMenu, onPreparingChange, autoStart = false, onConnected, showReason = false }: Props) {
  const fetchWithAuth = useRecordFetch();
  const { t } = useTranslation('remote');
  // #11621: every Connect entry point renders this component, so the
  // `remote:access` gate lives here. Grants still loading (undefined) are not
  // treated as missing — the server re-checks, and a refusal flips
  // `serverDeniedRemoteAccess` so a stale client grant list can't keep
  // offering a click that cannot succeed.
  const { permissions, can } = usePermissions();
  const [serverDeniedRemoteAccess, setServerDeniedRemoteAccess] = useState(false);
  // A refusal reflects the grants as they were; a refreshed list (an admin
  // added the permission, the user switched context) decides afresh.
  useEffect(() => {
    setServerDeniedRemoteAccess(false);
  }, [permissions]);
  const lacksRemoteAccess = serverDeniedRemoteAccess || (permissions !== undefined && !can('remote', 'access'));
  // #9026: the full-size button stays focusable while unavailable
  // (aria-disabled) and points at this visually-hidden reason.
  const reasonId = useId();
  const [status, setStatus] = useState<'idle' | 'creating' | 'launching' | 'fallback' | 'denied' | 'ending' | 'revoked' | 'loginWindow' | 'unavailable' | 'startFailed'>('idle');
  // #7335: the agent's (server-redacted) reason for a failed start_desktop.
  const [startFailedReason, setStartFailedReason] = useState<string | null>(null);
  // The reason shown when the click-time desktop state refused the connect.
  const [unavailableMessage, setUnavailableMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Populated when the server-side revocation lease killed the session before
  // the viewer connected (#6120) — the raw RevocationReason parsed from the
  // session row's `errorMessage: 'revoked:<reason>'`.
  const [revokedReason, setRevokedReason] = useState<string | null>(null);
  // RDS hosts (helperLifecycleMode === 'on-demand') gate connect behind a
  // session picker so the tech targets a specific WTS session.
  const [pickerOpen, setPickerOpen] = useState(false);
  // What the picker's session should open: undefined = the primary click's
  // default, { kind: 'builtin' } = "Built-in viewer" chosen from the menu.
  const [pickerChoice, setPickerChoice] = useState<ConnectChoice | undefined>(undefined);
  // Populated when the VNC auto-fallback path times out — carries the info needed
  // for the "Open in Browser" fallback card so we don't navigate away automatically.
  const [vncFallback, setVncFallback] = useState<{ tunnelId: string } | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const readyAgainTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const goneRef = useRef(false);
  const sessionIdRef = useRef<string | null>(null);
  // The session whose viewer did not open in time, while it may still start.
  const [lateSessionId, setLateSessionId] = useState<string | null>(null);
  // The session that the card's download ended.
  const [endedSessionId, setEndedSessionId] = useState<string | null>(null);
  const attemptEnded = endedSessionId !== null && endedSessionId === lateSessionId;
  // The hand-off came from "Built-in viewer" in the menu, not from the main click.
  const [pickedBuiltIn, setPickedBuiltIn] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const onPreparingChangeRef = useRef(onPreparingChange);
  onPreparingChangeRef.current = onPreparingChange;
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;
  const autoStarted = useRef(false);
  // The Windows session that hand-off was for, on a host with several.
  const handOffTargetRef = useRef<number | undefined>(undefined);

  const connectInFlight = status === 'creating' || status === 'launching';
  // Read, never requested: the dashboard's header asks for the flags. Not known is off.
  const browserFlag = useFeaturesStore((s) => s.loaded && s.features.browserDesktop);
  const preflight = useSharedPreflight((s) => s.state);
  const toolOptions = remoteAccessProviders ?? [];
  const connectMenu = buildConnectMenu({
    providers: toolOptions,
    defaultProviderId: remoteAccessDefaultProviderId,
    noDefaultTool,
    browser: { flag: browserFlag, preflight },
    // No viewer runs on a phone, so there the browser comes first, as on Linux.
    os: !browserFlag ? null : isPhoneOrTablet() ? 'linux' : detectOS(),
    needsVnc: canFallbackToVNC(desktopAccess, remoteAccessPolicy),
    disabled,
    inFlight: connectInFlight,
  });
  const primaryChoice = connectMenu.primary;
  const browserItem = connectMenu.items.find((item) => item.kind === 'browser');
  const checkBrowser = browserItem ? { onPointerEnter: startSharedPreflight, onFocus: startSharedPreflight } : undefined;

  // Clean up timers on unmount
  useEffect(() => {
    goneRef.current = false;
    return () => {
      goneRef.current = true;
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
      clearTimeout(readyAgainTimerRef.current);
    };
  }, []);

  // Clear any stale "Connection failed" error once the button becomes disabled
  // (e.g. the device just went offline). Otherwise the leftover error label and
  // title would mask the `disabledTitle` ("Device is offline") tooltip.
  useEffect(() => {
    if (disabled) setError(null);
  }, [disabled]);

  const endSession = useCallback((sessionId: string) => {
    fetchWithAuth(`/remote/sessions/${sessionId}/end`, { method: 'POST' }).catch(() => {});
  }, []);

  // Ends a session whose viewer did not open, but only when it was really read
  // that it still waits: the viewer may have started just now. Answers what was
  // read, or null.
  const endWaitingSession = useCallback(async (sessionId: string): Promise<SessionAnswer | null> => {
    let answer: SessionAnswer | null = null;
    try {
      const res = await fetchWithAuth(`/remote/sessions/${sessionId}`);
      if (res.ok) answer = await res.json() as SessionAnswer | null;
    } catch { /* not known: nothing is ended */ }
    if (sessionStatusOf(answer) === 'pending') endSession(sessionId);
    return answer;
  }, [endSession, fetchWithAuth]);

  // Closes the card of a VNC hand-off by itself, so that it doesn't linger. Not
  // while a session is picked for the browser, and not for an owner that
  // listens (`onPreparingChange`): there the person closes it. The card with
  // the download always stays: installing takes longer.
  const pickingForBrowser = pickerOpen && pickerChoice?.kind === 'browser';
  useEffect(() => {
    if (status !== 'fallback' || !vncFallback || pickingForBrowser || onPreparingChangeRef.current) return;
    const timer = setTimeout(() => {
      setStatus('idle');
      setVncFallback(null);
    }, 30000);
    return () => clearTimeout(timer);
  }, [status, vncFallback, pickingForBrowser]);

  // Shows what the session says about the hand-off. False while it still waits
  // for the viewer. `late` is with the card on screen: a session that ended
  // without having started then leaves the card alone.
  const applySessionAnswer = useCallback((data: SessionAnswer, late = false): boolean => {
    const sessionStatus = sessionStatusOf(data);
    const terminationPhase = data.terminationPhase ?? data.data?.terminationPhase;
    if (terminationPhase === 'pending') {
      // The server has already ended this session but the
      // agent has not yet acknowledged the stop. This is NOT "viewer
      // connected" — say so, and stop polling.
      if (!late) setStatus('ending');
      return true;
    }
    if (sessionStatus === 'denied') {
      // End user denied the consent prompt — surface an explicit message
      setStatus('denied');
      return true;
    }
    // #6120: the revocation lease killed the session before the viewer
    // connected (permissions changed, MFA now required, site scope
    // lost, …). Without this check `disconnected` falls into the
    // generic "connected" branch below and the technician gets no
    // explanation — the viewer just silently reverts to idle.
    const revokedMessage = typeof data.errorMessage === 'string' ? data.errorMessage : undefined;
    // #7047: the agent refused the start because the Mac is at the
    // login window, where macOS drops remote input. Say so and point
    // to VNC Relay instead of reverting to idle as if it connected.
    if (sessionStatus === 'failed' && isLoginWindowRefusal(revokedMessage)) {
      setStatus('loginWindow');
      return true;
    }
    // #7335: any other failed start (fence refusal, capture/encoder
    // failure, …) must surface its reason, not read as "connected".
    if (sessionStatus === 'failed') {
      setStartFailedReason(revokedMessage?.trim() ? revokedMessage : null);
      setStatus('startFailed');
      return true;
    }
    if (sessionStatus === 'disconnected' && revokedMessage?.startsWith('revoked:')) {
      setRevokedReason(revokedMessage.slice('revoked:'.length));
      setStatus('revoked');
      return true;
    }
    if (late && sessionStatus === 'disconnected') return true;
    if (sessionStatus && sessionStatus !== 'pending') {
      // Viewer connected — silently go back to idle
      setStatus((cur) => cur === 'launching' || cur === 'fallback' ? 'idle' : cur);
      onConnectedRef.current?.();
      return true;
    }
    return false;
  }, []);

  // The viewer may open after the card has: it asks about a server it does not
  // know first. Leaving the card in any way stops this and drops its answer.
  const cardSessionId = status === 'fallback' && !vncFallback ? lateSessionId : null;
  const cardSessionIdRef = useRef(cardSessionId);
  cardSessionIdRef.current = cardSessionId;
  const waitsForLateStart = cardSessionId !== null && !attemptEnded;
  useEffect(() => {
    if (!waitsForLateStart) return;
    const until = Date.now() + LATE_START_WATCH_MS;
    let left = false;
    let timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      if (Date.now() > until) return;
      try {
        const res = await fetchWithAuth(`/remote/sessions/${cardSessionId}`);
        const answer = res.ok ? await res.json() as SessionAnswer : null;
        if (left || (answer && applySessionAnswer(answer, true))) return;
      } catch { /* network error — keep polling */ }
      if (!left) timer = setTimeout(look, LATE_START_POLL_MS);
    };
    timer = setTimeout(look, LATE_START_POLL_MS);
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [waitsForLateStart, cardSessionId, applySessionAnswer, fetchWithAuth]);

  // The button can change to another device while the card is open (Quick
  // Support). "Connect Desktop again" would then name the wrong one.
  const deviceIdRef = useRef(deviceId);
  useEffect(() => {
    if (deviceIdRef.current === deviceId) return;
    deviceIdRef.current = deviceId;
    sessionIdRef.current = null;
    setLateSessionId(null);
    setVncFallback(null);
    setStatus((cur) => cur === 'fallback' ? 'idle' : cur);
  }, [deviceId]);

  // Open a VNC Relay session through the existing tunnel plumbing: create the
  // tunnel, hand a one-time connect code to the Breeze Viewer, and fall back to
  // the "Open in Browser" card if the viewer does not pick it up. Throws on a
  // failed tunnel or code request so the caller owns the error surface.
  const connectViaVnc = useCallback(async () => {
    // Create VNC tunnel — user provides their macOS credentials in the noVNC prompt
    const tunnelRes = await fetchFromAgentOwner('/tunnels', {
      method: 'POST',
      body: JSON.stringify({ deviceId, type: 'vnc' }),
    });

    if (!tunnelRes.ok) {
      const err = await tunnelRes.json().catch(() => ({ error: t('connectDesktopButton.errors.createVncTunnel') }));
      throw new Error(err.error || t('connectDesktopButton.errors.createVncTunnel'));
    }

    const tunnel = await tunnelRes.json();

    // Issue a short-lived connect code for the Tauri viewer deep link (keeps JWT out of URL)
    const codeRes = await fetchWithAuth(`/tunnels/${tunnel.id}/connect-code`, { method: 'POST' });
    if (!codeRes.ok) {
      fetchWithAuth(`/tunnels/${tunnel.id}`, { method: 'DELETE' }).catch(() => {});
      throw new Error(t('connectDesktopButton.errors.issueVncCode'));
    }
    const { code } = await codeRes.json();

    const apiUrl = import.meta.env.PUBLIC_API_URL || window.location.origin;
    const deepLink = `breeze://vnc?tunnel=${encodeURIComponent(tunnel.id)}` +
      `&device=${encodeURIComponent(deviceId)}` +
      `&api=${encodeURIComponent(apiUrl)}` +
      `&code=${encodeURIComponent(code)}`;

    setStatus('launching');

    // Try to hand off to the Breeze Viewer first
    tryDeepLink(deepLink);

    // Poll the tunnel to detect whether the viewer picked it up.
    // Tunnel moves from 'pending' → 'active' once the viewer connects.
    // If it stays pending after ~7.5 s, show the "Open in Browser" card.
    let vncPollCount = 0;
    const vncMaxPolls = 5;

    // The button went to another device: this wait, its card and its failure belong to the earlier one.
    const leftDevice = () => {
      if (deviceIdRef.current === deviceId) return false;
      setStatus((cur) => cur === 'launching' ? 'idle' : cur);
      return true;
    };

    const pollVnc = async () => {
      if (leftDevice()) return;
      vncPollCount++;
      try {
        const res = await fetchWithAuth(`/tunnels/${tunnel.id}`);
        if (res.ok) {
          const data = await res.json();
          if (leftDevice()) return;
          if (data.status === 'active') {
            setStatus((cur) => cur === 'launching' || cur === 'fallback' ? 'idle' : cur);
            onConnectedRef.current?.();
            return;
          }
          if (data.status === 'failed') {
            setError(extractApiError(data, t('connectDesktopButton.errors.vncTunnelFailed')));
            setStatus('idle');
            return;
          }
        }
      } catch { /* network error — keep polling */ }
      if (leftDevice()) return;

      if (vncPollCount >= vncMaxPolls) {
        // Viewer didn't pick it up in time — show the fallback card so the
        // user can choose to open noVNC in the browser instead.
        setVncFallback({ tunnelId: tunnel.id });
        setStatus((cur) => cur === 'launching' ? 'fallback' : cur);
        return;
      }

      pollTimerRef.current = setTimeout(pollVnc, 1500);
    };

    pollTimerRef.current = setTimeout(pollVnc, 1500);
  }, [deviceId, t]);

  // Request a one-shot launch URL for a third-party tool (RustDesk,
  // ScreenConnect, TeamViewer, …) from POST /devices/:id/remote-access-launch
  // and hand it to the browser or the OS. With no `providerId` the server
  // resolves the default (technician preference, then partner default);
  // with one (#10922) it launches that tool or refuses — never another tool.
  //
  // The URL (with any preset password substituted and percent-encoded) is
  // never embedded in the GET response, so we only get it back in response to
  // an explicit click. Each issuance is audited server-side.
  //
  // Auto-detect launch mode by URL prefix:
  //   - http(s):// → open in a new browser tab (ScreenConnect, web-launchers)
  //   - any other scheme → hand off to the OS protocol handler (RustDesk, etc.)
  // Either way, the built-in WebRTC desktop flow does not run.
  //
  // Defense in depth: the API rejects javascript:, data:, vbscript:,
  // file:, etc. at write time AND re-checks the substituted URL before
  // returning 422. We still re-check on the client so a tampered
  // response can't execute a hostile scheme in the partner's origin.
  //
  // Every outcome is surfaced here (toast + inline label) rather than through
  // runAction, because the 422 and client-side scheme refusals need their own
  // Sentry capture and copy.
  const launchViaRemoteTool = useCallback(async (providerId?: string) => {
    const launchRes = await fetchWithAuth(
      `/devices/${deviceId}/remote-access-launch`,
      providerId === undefined
        ? { method: 'POST' }
        : { method: 'POST', body: JSON.stringify({ providerId }) },
    );

    if (launchRes.status === 422) {
      // Server detected a tampered template that resolved to a
      // disallowed scheme after substitution. The server already
      // emitted an audit event and Sentry capture. Surface a loud
      // user-facing error rather than silently falling back.
      const body = await launchRes.json().catch(() => ({} as { code?: string }));
      Sentry.captureMessage(
        'Remote-access launcher rejected by scheme policy',
        { level: 'warning', extra: { deviceId, code: body?.code } },
      );
      showToast({
        type: 'error',
        message: t('connectDesktopButton.errors.securityCheckToast'),
      });
      setError(t('connectDesktopButton.errors.securityPolicy'));
      setStatus('idle');
      return;
    }

    if (launchRes.ok) {
      const body = await launchRes.json() as { launchUrl?: string; scheme?: string };
      const url = body?.launchUrl;
      if (typeof url === 'string' && isAllowedLauncherScheme(url)) {
        setStatus('launching');
        const inTab = /^https?:\/\//i.test(url);
        if (inTab) {
          window.open(url, '_blank', 'noopener,noreferrer');
        } else {
          tryDeepLink(url);
        }
        // The answer may come after the button has gone: then no timer is left behind.
        if (!goneRef.current) readyAgainTimerRef.current = setTimeout(() => setStatus('idle'), 1500);
        onConnectedRef.current?.(inTab ? 'tab' : undefined);
        return;
      }
      // Defense in depth: server should have returned 422, but the
      // URL we got back has a disallowed scheme. Refuse the click.
      Sentry.captureMessage(
        'Remote-access launcher returned disallowed scheme client-side',
        { level: 'warning', extra: { deviceId } },
      );
      showToast({
        type: 'error',
        message: t('connectDesktopButton.errors.securityCheckToast'),
      });
      setError(t('connectDesktopButton.errors.securityPolicy'));
      setStatus('idle');
      return;
    }
    // Non-OK, non-422. Fail loudly to match the 422 path's "config
    // visibility over network-blip tolerance" framing. A 500 most
    // likely indicates a partner DB lookup error the admin needs to
    // see; a 404 means the device record (or, for a menu pick, the
    // chosen tool's setup) changed since this UI loaded and the user
    // should refresh. In every case, falling through to WebRTC would
    // mask the real failure mode.
    const failure = await launchRes.json().catch(() => ({})) as { code?: unknown };
    // #11621: the caller's role lacks remote:access. Expected, not a fault:
    // name the permission and switch the control to its unavailable state.
    if (launchRes.status === 403 && failure.code === REMOTE_ACCESS_PERMISSION_REQUIRED) {
      showToast({ type: 'error', message: t('connectDesktopButton.unavailable.remoteAccessPermission') });
      setServerDeniedRemoteAccess(true);
      setStatus('idle');
      return;
    }
    // A launcher-side 404 carries the resolver's skip reason as `code`; a
    // device that is gone ("Device not found") carries none.
    const toolGone = launchRes.status === 404
      && providerId !== undefined
      && typeof failure.code === 'string'
      && TOOL_UNAVAILABLE_CODES.has(failure.code);
    // A pick from a menu that went stale is an expected outcome, not a fault.
    if (!toolGone) {
      Sentry.captureMessage(
        'Remote-access launcher POST failed unexpectedly',
        { level: 'warning', extra: { deviceId, status: launchRes.status, explicitProvider: providerId !== undefined } },
      );
    }
    const friendly = toolGone
      ? t('connectDesktopButton.errors.providerUnavailable')
      : launchRes.status === 404
        ? t('connectDesktopButton.errors.deviceChanged')
        : t('connectDesktopButton.errors.server');
    showToast({ type: 'error', message: friendly });
    setError(t('connectDesktopButton.errors.http', { status: launchRes.status }));
    setStatus('idle');
  }, [deviceId, t]);

  const startConnect = useCallback(async (targetSessionId?: number, choice?: Exclude<ConnectChoice, { kind: 'browser' }>) => {
    handOffTargetRef.current = targetSessionId;
    setPickedBuiltIn(choice?.kind === 'builtin');
    setLateSessionId(null);
    // The card of an earlier VNC hand-off: this attempt is not about that tunnel.
    setVncFallback(null);
    setStatus('creating');
    setError(null);
    setStartFailedReason(null);
    onPreparingChangeRef.current?.(true);

    try {
      // #10922: a tool picked from the menu skips the device re-fetch below
      // (it only decides between the default launcher and the built-in path)
      // and goes straight to the launcher; the server re-checks the pick.
      if (choice?.kind === 'provider') {
        await launchViaRemoteTool(choice.id);
        return;
      }

      // The `desktopAccess` prop is fetched once when the Remote Tools page mounts
      // and never refreshed. On a slow helper-attach or after the user logs in
      // on the Mac, the snapshot goes stale and we'd route to VNC even when
      // WebRTC is now available. Re-fetch the device record right before
      // deciding so the click always uses fresh state.
      let liveDesktopAccess: DesktopAccessState | null = desktopAccess ?? null;
      let hasRemoteAccessLauncher = false;
      // Populated when the partner HAS a launcher configured but it can't fire
      // for THIS device (most often `missing_device_identifier`). We toast and
      // continue to WebRTC so the user understands why the third-party tool
      // didn't launch, rather than wondering why their RustDesk/ScreenConnect
      // default was silently ignored.
      let launcherSkipReason: string | null = null;
      try {
        const devRes = await fetchWithAuth(`/devices/${deviceId}`);
        if (devRes.ok) {
          const devBody = await devRes.json() as {
            desktopAccess?: DesktopAccessState | null;
            hasRemoteAccessLauncher?: boolean;
            remoteAccessLaunchSkipReason?: string | null;
          };
          liveDesktopAccess = devBody.desktopAccess ?? null;
          hasRemoteAccessLauncher = devBody.hasRemoteAccessLauncher === true;
          launcherSkipReason = devBody.remoteAccessLaunchSkipReason ?? null;
        }
      } catch {
        // Network blip — fall back to the prop so the connect flow still runs.
      }

      // The partner has a launcher configured but this specific device can't
      // use it. Toast the reason and fall through to WebRTC so the user
      // doesn't silently get the wrong remote tool. `no_provider_configured`
      // is intentionally NOT toasted — that's the expected-empty case.
      // `scheme_not_allowed` would be a 422 on the launch POST, so it's
      // surfaced loudly there rather than here.
      // Not when the built-in viewer was picked from the menu: the default
      // tool was deliberately passed over, so its skip reason is noise.
      if (choice === undefined && !hasRemoteAccessLauncher && launcherSkipReason && launcherSkipReason !== 'no_provider_configured') {
        const friendly =
          launcherSkipReason === 'missing_device_identifier'
            ? t('connectDesktopButton.launcherSkip.missingIdentifier')
            : launcherSkipReason === 'provider_disabled'
              ? t('connectDesktopButton.launcherSkip.providerDisabled')
              : launcherSkipReason === 'empty_url_template'
                ? t('connectDesktopButton.launcherSkip.emptyUrlTemplate')
                : launcherSkipReason === 'config_error'
                  ? t('connectDesktopButton.launcherSkip.configError')
                  : null;
        if (friendly) {
          // 'error' type matches the loud-failure styling the other launcher
          // paths in this component use (422 / 500). The Toast component
          // currently only supports success | error | undo (Toast.tsx:7);
          // 'error' is the closest match for "your preferred remote tool
          // didn't fire — here's why" without being a hard blocker.
          showToast({ type: 'error', message: friendly });
        }
      }

      // The partner has a third-party tool configured and this device carries
      // its identifier: launch the default tool (see launchViaRemoteTool). A
      // menu pick of "Built-in viewer" (#10922) skips the launcher entirely.
      if (choice === undefined && hasRemoteAccessLauncher) {
        await launchViaRemoteTool();
        return;
      }

      // Auto-detect: fall back to VNC when the WebRTC path can't work but VNC relay is enabled.
      // Covers old macOS (unsupported_os), stuck helper (helper_not_connected), and virtual
      // display unavailable — all cases where native Screen Sharing via kickstart can still connect.
      const needsVNC = canFallbackToVNC(liveDesktopAccess, remoteAccessPolicy);

      if (needsVNC) {
        await connectViaVnc();
        return;
      }

      // #7047: the fresh state says WebRTC desktop cannot work here and VNC
      // Relay is not an option, so refuse now — the same verdict the button
      // renders from the page-load snapshot, applied to the live state. Without
      // this a stale "available" snapshot (page loaded before the Mac rebooted
      // to its login window) started a video-only session that looked usable.
      const liveUnavailable = desktopAccessUnavailableReason(liveDesktopAccess, remoteAccessPolicy, (key) => t(/* i18n-dynamic */ key));
      if (liveUnavailable) {
        setUnavailableMessage(liveUnavailable);
        setStatus('unavailable');
        return;
      }

      // Do NOT sweep /remote/sessions/stale here. The unscoped sweep (no
      // deviceId, no type) revoked every live session the caller could see,
      // including a Terminal on the same device (close 4003 "Session revoked"),
      // and racing it against the POST could catch the brand-new desktop row
      // too (#4090). POST /remote/sessions already terminates stale rows
      // scoped to this device+type server-side.
      // runAction so the outcome always reaches the operator — and so the
      // fail-closed revocation-lease gate has somewhere to speak: an agent that
      // has not yet declared lease support answers 503 `agent_upgrade_required`,
      // which is a temporary "the agent is updating", NOT "the device is
      // offline" and NOT a generic connection failure.
      const session = await runAction<{ id: string }>({
        request: () =>
          fetchWithAuth('/remote/sessions', {
            method: 'POST',
            body: JSON.stringify({ deviceId, type: 'desktop' }),
          }),
        errorFallback: t('connectDesktopButton.errors.createDesktopSession'),
        // D13: runAction swaps in the generic errors:<CODE> catalog text
        // (e.g. "Not found", "Access denied") whenever one exists, which
        // would otherwise bury the specific server prose this route already
        // carries. Restore it for the two coded failures this endpoint sends.
        friendly: (code) => {
          if (code === 'agent_upgrade_required') return t('connectDesktopButton.errors.agentUpgradeRequired');
          if (code === 'NOT_FOUND') return t('connectDesktopButton.errors.deviceNotFoundOrAccessDenied');
          if (code === 'ACCESS_DENIED') return t('connectDesktopButton.errors.siteAccessDenied');
          if (code === REMOTE_ACCESS_PERMISSION_REQUIRED) return t('connectDesktopButton.unavailable.remoteAccessPermission');
          return undefined;
        },
        parseSuccess: (data) => data as { id: string },
      });
      sessionIdRef.current = session.id;

      // Create one-time desktop connect code for deep-link handoff
      const codeResponse = await fetchWithAuth(`/remote/sessions/${session.id}/desktop-connect-code`, {
        method: 'POST',
      });
      if (!codeResponse.ok) {
        const err = await codeResponse.json().catch(() => ({ error: t('connectDesktopButton.errors.createDesktopCode') }));
        endSession(session.id);
        throw new Error(err.error || t('connectDesktopButton.errors.createDesktopCode'));
      }
      const codeData = await codeResponse.json() as { code?: string };
      if (!codeData.code) {
        endSession(session.id);
        throw new Error(t('connectDesktopButton.errors.invalidDesktopCode'));
      }

      // Build deep link URL
      const apiUrl = import.meta.env.PUBLIC_API_URL || window.location.origin;
      const deepLink = `breeze://connect?session=${encodeURIComponent(session.id)}&code=${encodeURIComponent(codeData.code)}&api=${encodeURIComponent(apiUrl)}&device=${encodeURIComponent(deviceId)}`
        + (targetSessionId != null ? `&targetSessionId=${targetSessionId}` : '');

      setStatus('launching');

      // Use hidden iframe to trigger protocol handler without affecting the page
      tryDeepLink(deepLink);

      // Poll session status to detect whether the viewer actually opened.
      // The session starts as 'pending'; the viewer exchanges the connect code
      // almost immediately, moving it to 'connecting' then 'active'.
      // If it stays 'pending' after ~8s the viewer likely didn't launch.
      const pollSessionId = session.id;
      let pollCount = 0;
      const maxPolls = 5; // 5 polls × ~1.5s = ~7.5s window

      const poll = async () => {
        pollCount++;
        try {
          const res = await fetchWithAuth(`/remote/sessions/${pollSessionId}`);
          if (res.ok) {
            if (applySessionAnswer(await res.json() as SessionAnswer)) return;
          }
        } catch { /* network error — keep polling */ }

        if (pollCount >= maxPolls) {
          // Timed out still pending — viewer didn't open, show fallback
          setLateSessionId(pollSessionId);
          const card = deviceIdRef.current === deviceId ? 'fallback' : 'idle';
          setStatus((cur) => cur === 'launching' ? card : cur);
          return;
        }

        pollTimerRef.current = setTimeout(poll, 1500);
      };

      pollTimerRef.current = setTimeout(poll, 1500);
    } catch (err) {
      // A 401 is the auth redirect's business; a non-401 ActionError was
      // already toasted by runAction, so only the inline label is set here.
      if (err instanceof ActionError && err.status === 401) return;
      // #11621: a missing remote:access grant is not a connection failure —
      // runAction already toasted the reason; show the control as unavailable.
      if (err instanceof ActionError && err.code === REMOTE_ACCESS_PERMISSION_REQUIRED) {
        setServerDeniedRemoteAccess(true);
        setStatus('idle');
        return;
      }
      setError(
        err instanceof ActionError
          ? err.message
          : err instanceof Error
            ? err.message
            : t('connectDesktopButton.errors.connectionFailed'),
      );
      setStatus('idle');
    } finally {
      onPreparingChangeRef.current?.(false);
    }
  }, [deviceId, desktopAccess, remoteAccessPolicy, endSession, connectViaVnc, launchViaRemoteTool, applySessionAnswer, t]);

  // #9557: the desktop page in a new tab, which makes every check and request
  // itself. Nothing may be awaited before `window.open`, or the browser blocks
  // the tab. It answers null either way because of `noopener`.
  const openDesktopTab = useCallback((targetSessionId?: number) => {
    // The viewer did not open: its session would stay pending otherwise.
    if (status === 'fallback' && !vncFallback && sessionIdRef.current) {
      void endWaitingSession(sessionIdRef.current);
      sessionIdRef.current = null;
    }
    setVncFallback(null);
    setStatus('idle');
    setError(null);
    window.open(buildBrowserDesktopUrl(deviceId, { targetSessionId }), '_blank', 'noopener,noreferrer');
    onConnectedRef.current?.();
  }, [deviceId, status, vncFallback, endWaitingSession]);

  // Every connect click, with the pick from the menu (#10922) or without one
  // for the main click. RDS hosts open the session picker first, except for a
  // picked third-party tool, which opens on its own.
  // #11753: a connect already in flight swallows the click. The compact
  // menuitem only sets aria-disabled (it stays clickable), so without this a
  // double click created a second session and fired a second breeze:// link.
  const handleChoose = useCallback((choice?: ConnectChoice) => {
    if (disabled || connectInFlight) return;
    if (choice?.kind !== 'provider' && helperLifecycleMode === 'on-demand') {
      setPickerChoice(choice);
      setPickerOpen(true);
      return;
    }
    if (choice?.kind === 'browser') openDesktopTab();
    else void startConnect(undefined, choice);
  }, [disabled, connectInFlight, helperLifecycleMode, openDesktopTab, startConnect]);

  const handleClick = useCallback((event: MouseEvent) => {
    const opensTab = primaryChoice === 'browser';
    // The second click of a double click would open a second tab. By keyboard, detail is 0.
    if (opensTab && event.detail > 1) return;
    handleChoose(opensTab ? { kind: 'browser' } : undefined);
  }, [handleChoose, primaryChoice]);

  const handlePicked = (sessionId?: number) => {
    setPickerOpen(false);
    if (pickerChoice?.kind === 'browser') openDesktopTab(sessionId);
    else void startConnect(sessionId, pickerChoice);
  };

  // The picker calls this after a pick too.
  const handlePickerClosed = () => {
    setPickerOpen(false);
    setPickerChoice(undefined);
  };

  const handleDismiss = useCallback(() => {
    setVncFallback(null);
    setStatus('idle');
    // The button that was pressed is gone with the card.
    triggerRef.current?.focus();
  }, []);

  // The viewer didn't open, so its session is ended: it would count against the
  // session limits until the server gives it up, and its link is no longer valid
  // once the viewer is installed. The card stays, with the steps, and says so.
  const handleDownload = useCallback(async () => {
    const id = sessionIdRef.current;
    if (!id) return;
    sessionIdRef.current = null;
    // It may have started since the card last looked.
    const answer = await endWaitingSession(id);
    // Closed meanwhile, or a new attempt: there is no card to tell it to.
    if (cardSessionIdRef.current !== id) return;
    const sessionStatus = sessionStatusOf(answer);
    // Not read, so not ended: the next press tries again.
    if (!answer || !sessionStatus) sessionIdRef.current = id;
    else if (sessionStatus === 'pending' || sessionStatus === 'disconnected') setEndedSessionId(id);
    else applySessionAnswer(answer, true);
  }, [endWaitingSession, applySessionAnswer]);

  // VNC-specific: open noVNC in the browser when the viewer didn't pick up
  const handleOpenInBrowser = useCallback(() => {
    if (vncFallback) {
      window.open(buildRemoteVncPageUrl(vncFallback.tunnelId), '_blank');
      onConnectedRef.current?.();
    }
    setVncFallback(null);
    setStatus('idle');
  }, [vncFallback]);

  // VNC-specific: cancel — clean up the tunnel and dismiss
  const handleCancelVnc = useCallback(() => {
    if (vncFallback) {
      fetchWithAuth(`/tunnels/${vncFallback.tunnelId}`, { method: 'DELETE' }).catch(() => {});
      setVncFallback(null);
    }
    setStatus('idle');
  }, [vncFallback]);

  const handleDismissDenied = useCallback(() => {
    setStatus('idle');
  }, []);

  const handleDismissEnding = useCallback(() => {
    setStatus('idle');
  }, []);

  const handleDismissStartFailed = useCallback(() => {
    setStartFailedReason(null);
    setStatus('idle');
  }, []);

  const handleDismissLoginWindow = useCallback(() => {
    setUnavailableMessage(null);
    setStatus('idle');
  }, []);

  // From the login-window card: open VNC Relay through the same path the
  // automatic fallback uses.
  const handleConnectVncFromLoginWindow = useCallback(async () => {
    setStatus('creating');
    setError(null);
    onPreparingChangeRef.current?.(true);
    try {
      await connectViaVnc();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('connectDesktopButton.errors.createVncTunnel'));
      setStatus('idle');
    } finally {
      onPreparingChangeRef.current?.(false);
    }
  }, [connectViaVnc, t]);

  const handleDismissRevoked = useCallback(() => {
    setRevokedReason(null);
    setStatus('idle');
  }, []);

  // Shown when the session was ended server-side before the
  // viewer connected and the device has not yet confirmed the teardown.
  // Deliberately not the connected/idle state and not the denied card.
  const endingContent = status === 'ending' ? (
    <ConnectCard className="border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-950">
      <div className="flex items-start gap-2.5">
        <MonitorOff className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="flex-1">
          <p className="font-medium text-amber-800 dark:text-amber-300">
            {t('connectDesktopButton.ending.title')}
          </p>
          <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
            {t('connectDesktopButton.ending.description')}
          </p>
          <div className="mt-2.5">
            <button
              type="button"
              onClick={handleDismissEnding}
              className="text-xs text-muted-foreground transition hover:text-foreground"
            >
              {t('connectDesktopButton.dismiss')}
            </button>
          </div>
        </div>
        <button
          type="button"
          onClick={handleDismissEnding}
          aria-label={t('connectDesktopButton.dismiss')}
          className="flex h-5 w-5 items-center justify-center rounded hover:bg-amber-200 dark:hover:bg-amber-800"
        >
          <X className="h-3 w-3 text-amber-600 dark:text-amber-400" />
        </button>
      </div>
    </ConnectCard>
  ) : null;

  // #7047: the Mac is at the login window, where macOS drops remote keyboard
  // and mouse input. Shown when the agent refused the start ('loginWindow') or
  // when the click-time desktop state already said WebRTC cannot work
  // ('unavailable', with that state's reason). Points to VNC Relay: a button
  // when the device policy allows it, otherwise how to enable it.
  const vncRelayAllowed = remoteAccessPolicy?.vncRelay === true;
  const loginWindowContent = status === 'loginWindow' || status === 'unavailable' ? (
    <ConnectCard className="border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-950">
      <div className="flex items-start gap-2.5">
        <MonitorOff className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="flex-1">
          <p className="font-medium text-amber-800 dark:text-amber-300">
            {status === 'loginWindow'
              ? t('connectDesktopButton.loginWindow.title')
              : t('connectDesktopButton.loginWindow.unavailableTitle')}
            {status === 'loginWindow' && <MaturityBadge feature="remote_prelogin" className="ml-2 align-middle" />}
          </p>
          <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
            {status === 'loginWindow'
              ? t('connectDesktopButton.loginWindow.description')
              : unavailableMessage}
          </p>
          {status === 'loginWindow' && (
            <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
              {vncRelayAllowed
                ? t('connectDesktopButton.loginWindow.useVncRelay')
                : t('connectDesktopButton.loginWindow.enableVncRelay')}
            </p>
          )}
          <div className="mt-2.5 flex items-center gap-3">
            {status === 'loginWindow' && vncRelayAllowed && (
              <button
                type="button"
                onClick={() => { void handleConnectVncFromLoginWindow(); }}
                className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-blue-700"
              >
                <Monitor className="h-3.5 w-3.5" />
                {t('connectDesktopButton.loginWindow.connectVnc')}
              </button>
            )}
            <button
              type="button"
              onClick={handleDismissLoginWindow}
              className="text-xs text-muted-foreground transition hover:text-foreground"
            >
              {t('connectDesktopButton.dismiss')}
            </button>
          </div>
        </div>
        <button
          type="button"
          onClick={handleDismissLoginWindow}
          aria-label={t('connectDesktopButton.dismiss')}
          className="flex h-5 w-5 items-center justify-center rounded hover:bg-amber-200 dark:hover:bg-amber-800"
        >
          <X className="h-3 w-3 text-amber-600 dark:text-amber-400" />
        </button>
      </div>
    </ConnectCard>
  ) : null;

  // #7335: the agent failed the start for a reason other than the login window.
  // The button stays enabled (status is neither creating nor launching), so the
  // technician can retry straight away.
  const startFailedContent = status === 'startFailed' ? (
    <ConnectCard role="alert" className="border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-950">
      <div className="flex items-start gap-2.5">
        <MonitorOff className="mt-0.5 h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
        <div className="flex-1">
          <p className="font-medium text-red-800 dark:text-red-300">
            {t('connectDesktopButton.startFailed.title')}
          </p>
          <p className="mt-1 break-words text-xs text-red-700 dark:text-red-400">
            {startFailedReason ?? t('connectDesktopButton.startFailed.description')}
          </p>
          <div className="mt-2.5">
            <button
              type="button"
              onClick={handleDismissStartFailed}
              className="text-xs text-muted-foreground transition hover:text-foreground"
            >
              {t('connectDesktopButton.dismiss')}
            </button>
          </div>
        </div>
        <button
          type="button"
          onClick={handleDismissStartFailed}
          aria-label={t('connectDesktopButton.dismiss')}
          className="flex h-5 w-5 items-center justify-center rounded hover:bg-red-200 dark:hover:bg-red-800"
        >
          <X className="h-3 w-3 text-red-600 dark:text-red-400" />
        </button>
      </div>
    </ConnectCard>
  ) : null;

  // Shown when the end user on the managed device denied the consent prompt.
  const deniedContent = status === 'denied' ? (
    <ConnectCard className="border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-950">
      <div className="flex items-start gap-2.5">
        <MonitorOff className="mt-0.5 h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
        <div className="flex-1">
          <p className="font-medium text-red-800 dark:text-red-300">
            {t('connectDesktopButton.denied.title')}
          </p>
          <p className="mt-1 text-xs text-red-700 dark:text-red-400">
            {t('connectDesktopButton.denied.description')}
          </p>
          <div className="mt-2.5">
            <button
              type="button"
              onClick={handleDismissDenied}
              className="text-xs text-muted-foreground transition hover:text-foreground"
            >
              {t('connectDesktopButton.dismiss')}
            </button>
          </div>
        </div>
        <button
          type="button"
          onClick={handleDismissDenied}
          className="flex h-5 w-5 items-center justify-center rounded hover:bg-red-200 dark:hover:bg-red-800"
        >
          <X className="h-3 w-3 text-red-600 dark:text-red-400" />
        </button>
      </div>
    </ConnectCard>
  ) : null;

  // Shown when the revocation lease killed the session before the viewer
  // connected. Maps the server's `RevocationReason` (apps/api/src/services/
  // remoteRevocationLease.ts) to plain-language copy; unrecognized reasons
  // fall back to the generic message rather than showing nothing (#6120).
  const knownRevokedReasons = new Set([
    'session_ended', 'user_inactive', 'epoch_baseline_missing',
    'permissions_changed', 'membership_removed', 'site_scope_lost',
    'mfa_required', 'hard_deadline',
  ]);
  const revokedReasonKey = revokedReason && knownRevokedReasons.has(revokedReason)
    ? revokedReason
    : 'default';
  const revokedContent = status === 'revoked' ? (
    <ConnectCard className="border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-950">
      <div className="flex items-start gap-2.5">
        <MonitorOff className="mt-0.5 h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
        <div className="flex-1">
          <p className="font-medium text-red-800 dark:text-red-300">
            {t('connectDesktopButton.revoked.title')}
          </p>
          <p className="mt-1 text-xs text-red-700 dark:text-red-400">
            {t(/* i18n-dynamic */ `connectDesktopButton.revoked.reasons.${revokedReasonKey}`)}
          </p>
          {revokedReasonKey === 'mfa_required' && (
            <div className="mt-2.5">
              <a
                href="/auth/mfa/setup"
                className="inline-flex items-center rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-red-700"
              >
                {t('connectDesktopButton.revoked.setUpMfa')}
              </a>
            </div>
          )}
          <div className="mt-2.5">
            <button
              type="button"
              onClick={handleDismissRevoked}
              className="text-xs text-muted-foreground transition hover:text-foreground"
            >
              {t('connectDesktopButton.dismiss')}
            </button>
          </div>
        </div>
        <button
          type="button"
          onClick={handleDismissRevoked}
          aria-label={t('connectDesktopButton.dismiss')}
          className="flex h-5 w-5 items-center justify-center rounded hover:bg-red-200 dark:hover:bg-red-800"
        >
          <X className="h-3 w-3 text-red-600 dark:text-red-400" />
        </button>
      </div>
    </ConnectCard>
  ) : null;

  // Shared fallback content for both compact and full modes.
  // When the VNC auto-fallback path times out we show a "Open in Browser / Cancel"
  // card (blue). When the WebRTC deep-link path times
  // out we show the existing "download viewer" card (amber).
  const downloadInfo = status === 'fallback' ? getViewerDownloadInfo() : null;
  const fallbackContent = status === 'fallback' ? (
    vncFallback ? (
      // VNC path timed out — viewer didn't pick up the deep link
      <ConnectCard className="border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-950">
        <div className="flex items-start gap-2.5">
          <Monitor className="mt-0.5 h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
          <div className="flex-1">
            <p className="font-medium text-blue-800 dark:text-blue-300">
              {t('connectDesktopButton.fallback.title')}
            </p>
            <p className="mt-1 text-xs text-blue-700 dark:text-blue-400">
              {t('connectDesktopButton.fallback.vncDescription')}
            </p>
            <div className="mt-2.5 flex items-center gap-3">
              <button
                type="button"
                onClick={handleOpenInBrowser}
                className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-blue-700"
              >
                <Globe className="h-3.5 w-3.5" />
                {t('connectDesktopButton.openInBrowser')}
              </button>
              <button
                type="button"
                onClick={handleCancelVnc}
                className="text-xs text-muted-foreground transition hover:text-foreground"
              >
                {t('common:actions.cancel')}
              </button>
            </div>
          </div>
          <button
            type="button"
            onClick={handleDismiss}
            className="flex h-5 w-5 items-center justify-center rounded hover:bg-blue-200 dark:hover:bg-blue-800"
          >
            <X className="h-3 w-3 text-blue-600 dark:text-blue-400" />
          </button>
        </div>
      </ConnectCard>
    ) : (
      // WebRTC path timed out — viewer didn't pick up the deep link
      <ConnectCard className="border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-950">
        <div className="flex items-start gap-2.5">
          <Monitor className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="flex-1">
            <p role="alert" className="font-medium text-amber-800 dark:text-amber-300">
              {t('connectDesktopButton.fallback.title')}
            </p>
            <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
              {t('connectDesktopButton.fallback.viewerDescription')}
            </p>
            {browserItem && !browserItem.disabled && (
              <button
                type="button"
                data-testid="connect-desktop-fallback-browser"
                onClick={() => openDesktopTab(handOffTargetRef.current)}
                className="mt-2.5 inline-flex items-center gap-1.5 rounded-md border border-amber-300 px-3 py-1.5 text-xs font-medium text-amber-800 transition hover:bg-amber-100 dark:border-amber-700 dark:text-amber-300 dark:hover:bg-amber-900"
              >
                <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                {t('connectDesktopButton.fallback.openInBrowser')}
              </button>
            )}
            {/* The Linux viewer has no WebRTC, so it cannot open a
                device whose agent runs as a service, which is every
                Windows device (#9557, #11740). Say so before the
                download so nobody installs it for that purpose. */}
            {downloadInfo?.os === 'linux' && (
              <p className="mt-2 text-xs font-medium text-warning-ink">
                {t('connectDesktopButton.fallback.linuxLimitation')}
              </p>
            )}
            <ol className="mt-2.5 list-decimal space-y-2 pl-4 text-xs text-warning-ink">
              <li>
                <div className="flex flex-col items-start gap-1.5">
                  {(downloadInfo ? [downloadInfo] : getAllViewerDownloads()).map((dl) => (
                    <a
                      key={dl.os}
                      href={dl.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => { void handleDownload(); }}
                      className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 font-medium text-primary-foreground transition hover:bg-primary/90"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      {t('connectDesktopButton.downloadFor', { platform: dl.label })}
                    </a>
                  ))}
                </div>
              </li>
              <li>
                {downloadInfo?.os === 'windows' && t('connectDesktopButton.fallback.installWindows')}
                {downloadInfo?.os === 'macos' && t('connectDesktopButton.fallback.installMacos')}
                {!downloadInfo && <p>{t('connectDesktopButton.fallback.installOther')}</p>}
                {/* The Linux build ships as an AppImage, which the browser
                    saves without the executable bit and which registers the
                    breeze:// handler only once it has been run. Without
                    saying so, downloading looks like it did nothing and this
                    same card reappears on every attempt (issue #2614). */}
                {(!downloadInfo || downloadInfo.os === 'linux') && (
                  <p>{t('connectDesktopButton.fallback.linuxFirstRun')}</p>
                )}
                {/* The AppImage mounts itself with FUSE 2, which current
                    Debian/Ubuntu no longer ship by default. Worse, the
                    package was renamed by the t64 transition, so the
                    widely-quoted `apt install libfuse2` looks wrong when
                    apt answers "selecting 'libfuse2t64' instead". Without
                    naming the real package the run above just exits with
                    no window and the user is stuck (issue #3415). */}
                {downloadInfo?.os === 'linux' && (
                  <p className="mt-1.5">{t('connectDesktopButton.fallback.linuxFuse')}</p>
                )}
              </li>
              <li>
                {pickedBuiltIn
                  ? t('connectDesktopButton.fallback.chooseAgain', { choice: t('connectDesktopButton.split.builtInViewer') })
                  : t('connectDesktopButton.fallback.connectAgain', { action: t('connectDesktopButton.connectDesktop') })}
              </li>
            </ol>
            {/* Always there, so that a screen reader hears the text arrive. */}
            <p role="status" className={attemptEnded ? 'mt-2 text-xs font-medium text-warning-ink' : 'sr-only'}>
              {attemptEnded && t('connectDesktopButton.fallback.attemptEnded')}
            </p>
            <button
              type="button"
              onClick={handleDismiss}
              className="mt-2.5 text-xs text-muted-foreground transition hover:text-foreground"
            >
              {t('connectDesktopButton.dismiss')}
            </button>
          </div>
          <button
            type="button"
            onClick={handleDismiss}
            aria-label={t('connectDesktopButton.dismiss')}
            className="flex h-5 w-5 items-center justify-center rounded hover:bg-amber-200 dark:hover:bg-amber-800"
          >
            <X className="h-3 w-3 text-amber-600 dark:text-amber-400" />
          </button>
        </div>
      </ConnectCard>
    )
  ) : null;

  const menuItems = useConnectMenuItems(connectMenu, handleChoose);
  const hostItems = useConnectMenuItems({ ...connectMenu, items: connectMenu.compactItems }, handleChoose);
  const browserTitle = primaryChoice === 'browser' ? t('connectDesktopButton.split.connectInBrowser') : undefined;

  const headlessTitle = t('connectDesktopButton.unavailable.headless');
  const desktopAccessUnavailable = desktopAccessUnavailableReason(desktopAccess, remoteAccessPolicy, (key) => t(/* i18n-dynamic */ key));
  const policyDisabled = remoteAccessPolicy?.webrtcDesktop === false;
  const policyTitle = policyDisabled
    ? remoteAccessPolicy?.policyName
      ? t('connectDesktopButton.policyDisabledNamed', { name: remoteAccessPolicy.policyName })
      : t('connectDesktopButton.policyDisabled')
    : null;
  // #11621: the role-level reason wins — no device or policy state matters if
  // the user may not start remote access at all.
  const permissionTitle = lacksRemoteAccess ? t('connectDesktopButton.unavailable.remoteAccessPermission') : null;
  const unavailableTitle = permissionTitle ?? policyTitle ?? desktopAccessUnavailable ?? headlessTitle;
  // A device-side reason reads "Desktop unavailable"; a missing grant keeps
  // the action's own name so the reason explains why it can't be used.
  const unavailableLabel = permissionTitle
    ? t('connectDesktopButton.connectDesktop')
    : t('connectDesktopButton.desktopUnavailable');

  const unavailable = lacksRemoteAccess || policyDisabled || isHeadless || Boolean(desktopAccessUnavailable);
  useEffect(() => {
    if (!autoStart || autoStarted.current) return;
    autoStarted.current = true;
    if (!unavailable && primaryChoice !== 'browser') handleChoose();
  }, [autoStart, unavailable, primaryChoice, handleChoose]);
  const reasonClass = showReason ? 'mt-2 block text-sm text-warning-ink' : 'sr-only';
  if (unavailable && !renderMenu) {
    if (iconOnly) {
      return (
        <div className={`relative ${className}`}>
          <button
            type="button"
            disabled
            title={unavailableTitle}
            className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground cursor-not-allowed opacity-50"
          >
            <MonitorOff className="h-4 w-4" />
          </button>
        </div>
      );
    }

    if (compact) {
      return (
        <div className="relative">
          <button
            type="button"
            disabled
            title={unavailableTitle}
            className="flex w-full items-center gap-2 px-4 py-2 text-left text-sm text-muted-foreground cursor-not-allowed opacity-50"
          >
            <MonitorOff className="h-4 w-4" />
            {unavailableLabel}
          </button>
        </div>
      );
    }

    return (
      <div className={`relative ${className}`}>
        <button
          type="button"
          aria-disabled="true"
          title={unavailableTitle}
          aria-describedby={unavailableTitle ? reasonId : undefined}
          className="flex h-9 items-center gap-2 rounded-md border bg-background px-4 text-sm font-medium text-muted-foreground cursor-not-allowed"
        >
          <MonitorOff className="h-4 w-4" aria-hidden="true" />
          {unavailableLabel}
        </button>
        {unavailableTitle && <span id={reasonId} className={reasonClass}>{unavailableTitle}</span>}
      </div>
    );
  }

  // RDS host session picker — only mounted (isOpen-gated) for 'on-demand'
  // devices. onSelect threads the chosen WTS session id into the deep link;
  // the sign-in screen choice (#13072) omits it, so the agent's on-demand
  // start falls back to the console session.
  const pickerModal = (
    <SessionPickerModal
      isOpen={pickerOpen}
      deviceId={deviceId}
      purpose="desktop"
      onSelect={handlePicked}
      onSelectSignInScreen={() => handlePicked()}
      onClose={handlePickerClosed}
    />
  );

  if (renderMenu) {
    const progress = status === 'creating' ? t('connectDesktopButton.creatingSession')
      : status === 'launching' ? t('connectDesktopButton.launchingViewer') : undefined;
    return (
      <div className="contents" {...(unavailable ? undefined : checkBrowser)}>
        {renderMenu({
          label: unavailable ? unavailableLabel : t('connectDesktopButton.connectDesktop'),
          hint: browserTitle ?? t('connectDesktopButton.opensNewWindow'),
          reason: unavailable ? unavailableTitle : disabled ? disabledTitle : progress,
          start: () => handleChoose(primaryChoice === 'browser' ? { kind: 'browser' } : undefined),
          more: unavailable ? [] : hostItems,
        })}
        {/* Always there, so that a screen reader hears the text arrive. */}
        <p role="status" className={progress ? 'w-full text-xs text-muted-foreground' : 'sr-only'}>{progress}</p>
        {error && (
          <p role="alert" className="w-full text-xs text-destructive">
            {t('connectDesktopButton.errors.connectionFailed')}: {error}
          </p>
        )}
        {fallbackContent}
        {deniedContent}
        {endingContent}
        {revokedContent}
        {loginWindowContent}
        {startFailedContent}
        {pickerModal}
      </div>
    );
  }

  if (iconOnly) {
    const PrimaryIcon = primaryChoice === 'browser' ? Globe : Monitor;
    return (
      <div className={`relative ${browserItem ? 'flex ' : ''}${className}`} {...checkBrowser}>
        <button
          type="button"
          ref={triggerRef}
          onClick={handleClick}
          disabled={disabled || status === 'creating' || status === 'launching'}
          title={error || (disabled ? disabledTitle : undefined) || browserTitle || t('connectDesktopButton.connectDesktop')}
          className={`flex h-8 w-8 items-center justify-center rounded-md transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50 ${error ? 'text-red-500' : ''}`}
        >
          {status === 'creating' || status === 'launching' ? (
            <div className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          ) : (
            <PrimaryIcon className="h-4 w-4" />
          )}
        </button>
        <CompactConnectItems menu={connectMenu} iconOnly onChoose={handleChoose} />
        {fallbackContent}
        {deniedContent}
      {endingContent}
        {revokedContent}
        {loginWindowContent}
        {startFailedContent}
        {pickerModal}
      </div>
    );
  }

  if (compact) {
    // Outside a menu there are no arrow keys, so Tab has to reach every choice.
    const tabStop = standalone && browserItem !== undefined;
    return (
      <div className="relative print:hidden" {...checkBrowser}>
        <button
          type="button"
          role={tabStop ? undefined : 'menuitem'}
          tabIndex={tabStop ? undefined : -1}
          ref={triggerRef}
          onClick={handleClick}
          aria-disabled={disabled || status === 'creating' || status === 'launching' ? true : undefined}
          title={error || (disabled ? disabledTitle : undefined) || browserTitle}
          className={`flex w-full items-center gap-2 px-4 py-2 text-left text-sm hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50 ${error ? 'text-red-500' : ''}`}
        >
          <Monitor className="h-4 w-4" />
          {error ? t('connectDesktopButton.errors.connectionFailed') :
           status === 'creating' ? t('connectDesktopButton.connecting') :
           status === 'launching' ? t('connectDesktopButton.launching') :
           t('connectDesktopButton.connectDesktop')}
          {status === 'idle' && !error && (
            <span className="sr-only"> {t('connectDesktopButton.opensNewWindow')}</span>
          )}
        </button>
        <CompactConnectItems menu={connectMenu} standalone={standalone} onChoose={handleChoose} />
        {fallbackContent}
        {deniedContent}
      {endingContent}
        {revokedContent}
        {loginWindowContent}
        {startFailedContent}
        {pickerModal}
      </div>
    );
  }

  // #10922: split button. The menu offers every tool this device can be opened
  // with except the one the primary click already launches, plus the built-in
  // viewer. Hidden while the button is disabled (offline): nothing in it could
  // run, and the primary button already carries the reason.
  const showToolMenu = connectMenu.items.length > 0;
  const defaultTool = toolOptions.find((p) => p.id === remoteAccessDefaultProviderId);
  let primaryTitle = browserTitle;
  if (showToolMenu && defaultTool) primaryTitle = t('connectDesktopButton.split.connectWith', { name: defaultTool.label });
  // Not when the default is unknown: the click may then launch a tool.
  else if (showToolMenu && !browserTitle && (toolOptions.length > 0 || noDefaultTool)) {
    primaryTitle = t('connectDesktopButton.split.connectWithBuiltIn');
  }

  return (
    <div className={`relative ${className}`} {...checkBrowser}>
      <div className="flex">
      <button
        type="button"
        ref={triggerRef}
        onClick={handleClick}
        // #9026: `disabled` (offline etc.) keeps the button in the Tab order so
        // its reason is reachable; handleClick already ignores the click. Only
        // the in-flight states use the native attribute.
        disabled={connectInFlight}
        aria-disabled={disabled || undefined}
        title={error || (disabled ? disabledTitle : undefined) || primaryTitle}
        aria-describedby={disabled && disabledTitle ? reasonId : undefined}
        className={`flex h-9 items-center gap-2 border px-4 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:text-muted-foreground ${showToolMenu ? 'rounded-l-md' : 'rounded-md'} ${error ? 'border-red-300 bg-red-50 text-red-600 hover:bg-red-100 dark:border-red-800 dark:bg-red-950 dark:text-red-400 dark:hover:bg-red-900' : 'bg-background hover:bg-muted aria-disabled:hover:bg-background'}`}
      >
        <Monitor className="h-4 w-4" />
        {error ? t('connectDesktopButton.errors.connectionFailed') :
         status === 'creating' ? t('connectDesktopButton.creatingSession') :
         status === 'launching' ? t('connectDesktopButton.launchingViewer') :
         t('connectDesktopButton.connectDesktop')}
        {/* #9030: the icon is decorative, so the label itself says where it goes. */}
        {status === 'idle' && !error && (
          <>
            <span className="sr-only"> {t('connectDesktopButton.opensNewWindow')}</span>
            <ExternalLink className="w-3.5 h-3.5 opacity-60" aria-hidden="true" />
          </>
        )}
      </button>
      {showToolMenu && (
        <ActionMenu
          label={t('connectDesktopButton.split.menuLabel')}
          items={menuItems}
          testId="connect-desktop-tool-menu"
          trigger={<ChevronDown className="h-4 w-4" aria-hidden="true" />}
          triggerClassName="inline-flex h-9 items-center justify-center rounded-r-md border border-l-0 bg-background px-2 text-sm transition hover:bg-muted"
        />
      )}
      </div>
      {disabled && disabledTitle && <span id={reasonId} className={reasonClass}>{disabledTitle}</span>}

      {fallbackContent}
      {deniedContent}
      {endingContent}
      {revokedContent}
        {loginWindowContent}
        {startFailedContent}
      {pickerModal}
    </div>
  );
}
