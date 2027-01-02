import { useEffect, useMemo, useRef, useCallback, useState } from 'react';
import { sessionTargetOf, type ConnectionInput, type SessionTarget } from '../connectionInput';
import { type EndedReason, type RemoteDesktopHost } from '../host';
import { clipboardWhile, componentOwnsTeardown, endedText, stopMedia } from '../hostTeardown';
import { MediaGate } from '../mediaGate';
import { dropUntrustedEvents } from '../trustedInput';
import { UnsentKeys } from '../unsentKeys';
import { endDesktopSession, exchangeDesktopConnectCode, exchangeVncConnectCode, fetchFromAgentOwner } from '../api';
import { createSessionHangUp, hangUpThenClose } from '../sessionHangUp';
import { scaleVideoCoords, isWebRTCSupported, announceViewerReconnect, AgentSessionError, RelayRequiredError, SessionEndedError, type AuthenticatedConnectionParams } from '../webrtc';
import { IceFailureBudget, iceFailureMessage, neverConnectedStopStep } from '../iceFailure';
import { errorCardFor, handleVncAgentMoved, parseSessionEndingMessage, serverEndReasonText, sessionEndedCardMessage, sessionEndingText, type ErrorCardKind } from '../sessionEnd';
import { startRevocationLeaseRenewal } from '../revocationLease';
import { connectWebRTC as connectWebRTCTransport, type WebRTCSessionWrapper } from '../transports/webrtc';
import { connectWebSocket as connectWebSocketTransport, type WebSocketSessionWrapper } from '../transports/websocket';
import { capabilitiesFor, type TransportCapabilities } from '../transports/types';
// VncSessionWrapper is type-only — no runtime import (avoids bundling novnc into the main chunk).
// connectVnc is loaded dynamically inside connectVncTransport so novnc's top-level await
// is deferred until the VNC path is actually invoked.
import type { VncSessionWrapper } from '../transports/vnc';
import { createVncTunnel, closeTunnel, retryVncTunnel, type VncTunnelInfo, TunnelRequestError } from '../tunnel';
import { pollDesktopAccess } from '../desktopAccess';
import { endUnusedTunnel } from '../unusedTunnel';
import { createAttemptGeneration } from '../attemptGeneration';
import {
  isNamedKey,
  mapKey,
  getModifiers,
  isModifierOnly,
  isCapsLock,
  getCapsLockState,
  extendedKeyFields,
  keyNameModeFor,
  resolveKeyUpName,
} from '../keymap';
import { sendPasteText, pasteFailureMessage } from '../pasteText';
import { createInputCapabilitiesGate } from '../inputCapabilities';
import { InputSequencer } from '../inputSequencer';
import { ReliableInputRouter } from '../reliableInput';
import { GeometryHold } from '../geometryHold';
import { DEFAULT_WHEEL_ACCUMULATOR, wheelDeltaToSteps } from '../wheel';
import { ClipboardReadRefusedError, ClipboardSync, type ClipboardSyncState } from '../clipboardSync';
import { clipboardFailureMessage, type ClipboardChipInput } from '../clipboardChip';
import { parseClipboardPolicy, type VncClipboardState } from '../vncClipboard';
import {
  detectViewerOs,
  defaultRemapCmdCtrl,
  mouseButtonName,
  shouldForwardKeyRepeat,
  chordRouting,
  modifiersReleasedByKeyPress,
  keysDownForRouting,
  viewerShortcut,
  shortcutLabel,
  isPasteChord,
  isCopyChord,
  countsAsOperatorInput,
} from '../inputSafety';
import { isServiceModeRefusal, serviceModeRefusalMessage } from '../serviceModeRefusal';
import { grantWithin } from '../switchGrant';
import { retryOverMessage, startAgainMessage, watchRetry } from '../retryWatch';
import { shouldAutoHandoffToVnc, shouldAutoHandoffToWebRTC } from '../autoHandoff';
import { startFrameCounter } from '../frameCounter';
import { mediaFocusRing, videoHasFrame } from '../mediaFocusRing';
import { createStatsReporter } from '../statsReporter';
import { suppressedByViewOnly } from '../viewOnly';
import {
  INITIAL_BLOCK_LOCAL_INPUT,
  BLOCK_LOCAL_INPUT_REPLY_TIMEOUT_MS,
  applyBlockLocalInputResult,
  blockLocalInputMessage,
  blockLocalInputRequested,
  blockLocalInputTimedOut,
  parseBlockLocalInputResult,
  type BlockLocalInputState,
} from '../blockLocalInput';
import { mediaClassName, scrollerClassName, scaleCanvasCoords, type ViewScaling } from '../displayScaling';
import type { StatsSample } from '../statsReporter';
import { statsOverlayRows } from '../statsOverlay';
import { loadDevicePrefs, loadKeyboardMode, saveDevicePrefs, saveKeyboardMode, type DevicePrefs } from '../devicePrefs';
import { DEFAULT_KEYBOARD_MODE, effectiveKeyboardMode, keyboardModeSupport, type KeyboardMode } from '../keyboardMode';
import { CompositionCapture, deliverComposedText } from '../compositionCapture';
import { OptionHold } from '../optionHold';
import { captureFramePng, screenshotFailureMessage } from '../screenshot';
import {
  createKeyboardLockController,
  getKeyboardLockApi,
  shouldLockKeyboard,
  type KeyboardLockController,
} from '../keyboardLock';
import { createFullscreen, useFullscreen, type Fullscreen } from '../fullscreen';
import { BRING_BACK_LIMIT_MS, BringBack, type RemoteUser } from '../bringBack';
import { ENGLISH, formatViewerString, type PlainStringKey, type ViewerStrings } from '../strings/types';
import { ViewerTextError, errorText, serverTextOr } from '../strings/viewerText';
import { ViewerStringsProvider, useLiveViewerStrings } from '../strings/StringsContext';
import ViewerToolbar from './ViewerToolbar';
import { ImeCaptureInput } from './ImeCaptureInput';
import CredentialsPromptModal from './CredentialsPromptModal';
import { EndSessionQuestion } from './EndSessionQuestion';
import { StateAnnouncer, StateCard, WaitingTime } from './SessionState';
import { UserAwayCard, type AwayUser } from './UserAwayCard';
import { ViewerWarnings, noticeTimeMs, useWarnings } from './ViewerWarnings';

const VIEWER_OS = detectViewerOs(typeof navigator === 'undefined' ? '' : navigator.userAgent);
/** The server says once that it refuses input, and goes on refusing for a while. */
const INPUT_REFUSED_TTL_MS = 10_000;
const HOLD_LINES: ReadonlySet<PlainStringKey | null> = new Set<PlainStringKey | null>([
  'inputWaitsForPicture', 'inputWaitsForUser', 'clickWaitsForPicture', 'keyHeldTooEarly', 'textTypedTooEarly',
]);
/** Longer than any session: this line goes when it is no longer true. */
const UNTIL_REMOVED_MS = 2 ** 31 - 1;
const SAS_SENT_TTL_MS = 2_000;

/** A press worth a notice when it is lost: no repeat, no modifier alone, not the shortcut that works anyway. */
function isDeliberateKey(e: KeyboardEvent): boolean {
  return !e.repeat && !isModifierOnly(e) && viewerShortcut(e, VIEWER_OS) !== 'fullscreen'
    && (mapKey(e) !== null || isNamedKey(e));
}

function toggleByShortcut(fullscreen: Fullscreen, e: KeyboardEvent): void {
  // The window changes later than it is asked to: a held key would go back and forth.
  if (fullscreen.form === 'window' && e.repeat) return;
  // Best-effort, but leave a breadcrumb (parity with ViewerToolbar's
  // toggleFullscreen) so a "hotkey does nothing" report is diagnosable.
  fullscreen.toggle().catch((err) => console.warn('Fullscreen hotkey failed:', err));
}

interface Props {
  connection: ConnectionInput;
  /** One per window, never a new object per render: effects depend on it. */
  host: RemoteDesktopHost;
  onDisconnect: () => void;
  onError: (msg: string) => void;
  /**
   * The component ended the session itself, for a reason the operator did not
   * choose. Called at once; End may still be on its way.
   */
  onEnded?: (reason: EndedReason) => void;
}

type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'error';
type Transport = 'webrtc' | 'websocket' | 'vnc';

const RECONNECT_TIMEOUT_MS = 30_000;
const RECONNECT_INTERVAL_MS = 3_000;
// How long a transport switch waits for the new session to be granted.
const SWITCH_REQUEST_LIMIT_MS = 30_000;

// How long Paste Text waits for the agent's input_capabilities reply before
// giving up and using per-character key synthesis. One control-channel
// round-trip; long enough to cover a paste fired the instant a session opens,
// short enough that an agent which never answers costs nothing noticeable.
const INPUT_CAPABILITIES_WAIT_MS = 500;

// The server rejected (re)connection because the session has ended (HTTP 401
// 'Session ended', Finding #5). The viewer holds a single-session token and
// cannot create a new session, so this is a terminal state — the operator must
// relaunch from the dashboard (enterSessionEnded adds that hint).
//
// #5300: a SessionEndedError carries a real server-provided reason (e.g. the
// no-video watchdog's swallowed capture error, or a `revoked:<reason>` code)
// as a string exactly when the caller found one via fetchSessionEndedReason —
// SessionEndedError otherwise names a text of the catalog.
function sessionEndedReasonText(err: SessionEndedError, strings: ViewerStrings): string {
  return typeof err.text === 'string' ? serverEndReasonText(err.text, strings) : err.text(strings);
}

// Why a VNC session that cannot get a new connection ended after a login
// (enterSessionEnded adds how to start it again).
const VNC_LOGIN_REJECTED_TEXT = {
  rejected: 'endedVncLoginRejected',
  submitted: 'endedVncLoginDropped',
} as const;

function remoteUserLabel(user: RemoteUser, strings: ViewerStrings): string {
  return user.username || formatViewerString(strings.sessionName, { id: user.sessionId });
}

/** What the error card or the disconnected card says. */
interface ShownError {
  message: string;
  /** Setup/troubleshooting link for a never-connected WebRTC stop. */
  docsUrl?: string;
  /** The reconnect limit was reached: the disconnected card says so. */
  timedOut?: boolean;
}

// Module-level dedupe for the one-time connect-code exchange.
// React strict-mode in dev mounts → unmounts → remounts the component
// synchronously; each mount has a fresh `useRef`, so a component-scoped
// guard wouldn't help. A module-level Map persists across mounts and
// keys on the (sessionId, code) pair so a second mount with the same
// deep-link returns the same in-flight (or resolved) promise instead of
// posting `/connect/exchange` twice. The server-side connect code is
// strictly single-use — without this guard, the second POST would 401.
// Entries are evicted on completion + a short safety TTL so a later
// genuine retry (e.g. user re-opens the deep link) is still allowed.
type ExchangeResult = Awaited<ReturnType<typeof exchangeDesktopConnectCode>>;
const EXCHANGE_DEDUPE_TTL_MS = 60_000;
const inFlightDesktopExchanges = new Map<string, { promise: Promise<ExchangeResult>; expiresAt: number }>();

function exchangeDesktopConnectCodeOnce(
  apiUrl: string,
  sessionId: string,
  code: string
): Promise<ExchangeResult> {
  // NUL separator, written as an escape rather than a raw byte: a literal
  // NUL in the source makes git classify this file as binary, so every diff
  // on it renders as "Binary files differ" and grep silently matches nothing.
  const key = `${sessionId}\u0000${code}`;
  const now = Date.now();
  const cached = inFlightDesktopExchanges.get(key);
  if (cached && now < cached.expiresAt) {
    return cached.promise;
  }
  const promise = exchangeDesktopConnectCode(apiUrl, sessionId, code);
  inFlightDesktopExchanges.set(key, { promise, expiresAt: now + EXCHANGE_DEDUPE_TTL_MS });
  // Best-effort cleanup so the map doesn't grow unbounded.
  setTimeout(() => {
    const entry = inFlightDesktopExchanges.get(key);
    if (entry && entry.promise === promise) inFlightDesktopExchanges.delete(key);
  }, EXCHANGE_DEDUPE_TTL_MS);
  return promise;
}

export default function DesktopViewer(props: Props) {
  return (
    <ViewerStringsProvider host={props.host}>
      <DesktopSession {...props} />
    </ViewerStringsProvider>
  );
}

function DesktopSession({ connection, host, onDisconnect, onError: onErrorProp, onEnded }: Props) {
  // Always the same object, so it is safe as a dependency of the connect effect:
  // other texts must not end a session.
  const strings = useLiveViewerStrings();
  // For the closures that are made once.
  const stringsRef = useRef(strings);
  stringsRef.current = strings;
  // Effects depend on it: a new callback must not reconnect, least of all a
  // session that has ended.
  const onErrorRef = useRef(onErrorProp);
  onErrorRef.current = onErrorProp;
  const onError = useCallback((msg: string) => onErrorRef.current(msg), []);
  // The same object for as long as `connection` names the same session, so an
  // object built during render re-runs no effect.
  const paramsRef = useRef<SessionTarget | null>(null);
  const params = paramsRef.current = sessionTargetOf(connection, paramsRef.current);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const wsRef = useRef<WebSocketSessionWrapper | null>(null);
  const webrtcRef = useRef<WebRTCSessionWrapper | null>(null);
  // Which connectWebRTC call owns the next install into webrtcRef (#8947).
  // Every call begins an attempt; teardown sites whose owner is gone
  // invalidate it, so a late result is closed instead of installed.
  const webrtcAttemptsRef = useRef(createAttemptGeneration());
  const transportRef = useRef<Transport | null>(null);
  const wsCleanupRef = useRef<(() => void) | null>(null);
  // #12129: every assignment goes through host.sessionEnd.track, which tells the
  // host which session to end when the window closes.
  const authRef = useRef<AuthenticatedConnectionParams | null>(null);
  const cancelledRef = useRef(false);
  const webrtcFallbackAttemptedRef = useRef(false);
  // Keys sent as key_down whose key_up is still owed.
  const pressedKeysRef = useRef<Set<string>>(new Set());
  // Those of them a key_press may have released on the remote. It matters only
  // for routing the next chord; the key_up is still owed (#15001).
  const maybeReleasedRef = useRef<Set<string>>(new Set());
  // A Mac viewer's Option whose key_down waits for what it is used for (#15055).
  const [optionHold] = useState(() => new OptionHold());
  // Physical key (KeyboardEvent.code) → name sent on its key_down, so key_up
  // releases the same name even if e.key changed while held (#7809).
  const heldKeyNameByCodeRef = useRef<Map<string, string>>(new Map());
  // Mouse buttons sent as mouse_down and not yet released, and where the
  // pointer last was, so a focus loss can release them in place.
  const pressedButtonsRef = useRef<Set<string>>(new Set());
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  // Releases that could not be sent because the input channel was down. Keys
  // are held at the OS level on the remote, not per session, so the next live
  // channel to the SAME device sends them before anything else. Bound to the
  // device: a deep link that retargets this window must not release keys on a
  // machine that never pressed them.
  const strandedReleasesRef = useRef<{ destination: string; events: Array<Record<string, unknown>> } | null>(null);
  const inputDestination = params.deviceId ?? (params.mode === 'desktop' ? params.sessionId : params.tunnelId);
  const inputDestinationRef = useRef(inputDestination);
  inputDestinationRef.current = inputDestination;
  // Inputs to the remote→local clipboard rule (remoteClipboardDecision): a
  // remote change is applied only within 2 s of a key or click sent to the
  // remote, or of a copy chord (#11310).
  const lastCopyIntentAtRef = useRef<number | null>(null);
  const lastRemoteInputAtRef = useRef<number | null>(null);
  const wheelAccRef = useRef(DEFAULT_WHEEL_ACCUMULATOR);
  // #11754: after the agent announces a resolution change, pointer input is
  // held until the video decodes a frame at the new size. Lifecycle is
  // unit-tested in lib/geometryHold.test.ts.
  const [geometryHold] = useState(() => new GeometryHold());
  const pasteCancelRef = useRef(false);
  // What the connected agent said it can do with injected text. An agent that
  // predates the input_capabilities handshake never answers, so this stays
  // unsupported and Paste Text keeps using per-character key synthesis
  // (issue #4089). Lifecycle is unit-tested in lib/inputCapabilities.test.ts.
  const inputCapabilitiesRef = useRef(createInputCapabilitiesGate());
  // Agent key name → physical code sent on its key_down, so every release of
  // it (key_up, focus-loss release) carries the same code (W2c key codes).
  const heldCodeByKeyRef = useRef<Map<string, string>>(new Map());
  const wheelAccXRef = useRef(DEFAULT_WHEEL_ACCUMULATOR);
  // Reliable input protocol (W03, #8239): routes input to `input` or `input-r`
  // and stamps seq/epoch once the agent advertises reliableInput. With any
  // other agent it passes events through unchanged. One per viewer window, so
  // seq never restarts (the agent silently drops a seq that goes backwards).
  // Lifecycle is unit-tested in lib/reliableInput.test.ts.
  const reliableInputRef = useRef<ReliableInputRouter | null>(null);
  if (reliableInputRef.current === null) {
    reliableInputRef.current = new ReliableInputRouter(new InputSequencer(), {
      lossyChannel: () => webrtcRef.current?.inputChannel ?? null,
      openReliableChannel: () => webrtcRef.current?.openReliableInput() ?? null,
      // The agent released (or is releasing) everything it held: forget ours,
      // so no release goes out for a press it no longer knows about.
      reconcileHeld: () => {
        const held = pressedKeysRef.current.size + pressedButtonsRef.current.size;
        pressedKeysRef.current.clear();
        maybeReleasedRef.current.clear();
        optionHold.clear();
        heldKeyNameByCodeRef.current.clear();
        heldCodeByKeyRef.current.clear();
        pressedButtonsRef.current.clear();
        if (held > 0) setInputNotice(stringsRef.current.heldInputReleased);
      },
      onNotice: (text) => setInputNotice(stringsRef.current[text]),
    });
  }
  const reliableInput = reliableInputRef.current;
  const userDisconnectRef = useRef(false);
  const ownsTeardown = componentOwnsTeardown(host);
  // The component tore this session down for its host (never set on the native
  // viewer): whatever is still in flight must not touch the session or its card.
  const tornDownRef = useRef(false);
  // tearDown is defined last; ref breaks the TDZ.
  const tearDownRef = useRef<(during: 'disconnect' | 'unmount' | 'ended') => void>(() => {});
  const [endedReason, setEndedReason] = useState<EndedReason | null>(null);
  const onEndedRef = useRef(onEnded);
  onEndedRef.current = onEnded;
  // Holds input until the host has seen a frame. Never attached without `host.media`.
  const mediaGateRef = useRef<MediaGate | null>(null);
  mediaGateRef.current ??= new MediaGate({
    onClosing: () => dropPendingInputRef.current(),
    // Sends releases left over from the previous peer.
    onOpened: () => { getInputSenderRef.current(); },
    onSwitchStalled: (stalled) => {
      if (stalled) showHeldLine();
      else if (lineRef.current === 'monitorSwitchStalled') setInputNotice(null);
    },
    onTerminal: (detail) => endForRef.current({ kind: 'media', detail }),
  });
  const mediaGate = mediaGateRef.current;
  const dropPendingInputRef = useRef<() => void>(() => {});
  // Counts how often input closed; a paste begun before that is not finished after it.
  const inputClosuresRef = useRef(0);
  const unsentKeysRef = useRef(new UnsentKeys());
  const getInputSenderRef = useRef<() => unknown>(() => null);
  // The line on the screen that sayLost or saySmall put there.
  const lineRef = useRef<PlainStringKey | null>(null);
  const { warnings, warn, dismiss: dismissWarning, clear: clearWarnings } = useWarnings();
  /** Says that something did not arrive, also over a paste or clipboard line, which would hide it. */
  const sayLost = useCallback((text: PlainStringKey, ttlMs?: number) => {
    setPasteNotice(null);
    setInputNotice(stringsRef.current[text], ttlMs);
    lineRef.current = text;
    if (text === 'sasFailed') setSasSent(false);
  }, []);
  /** Whether the operator expects input to arrive: not in view only, and not once the session is over. */
  const expectsInput = useCallback(() => !viewOnlyRef.current && !tornDownRef.current && !userDisconnectRef.current, []);
  /** Says why one click or key was not sent, unless a line says that no input arrives at all. */
  const saySmall = useCallback((text: PlainStringKey) => {
    if (!expectsInput() || lineRef.current === 'inputRefused') return;
    sayLost(text);
  }, []);
  /**
   * A deliberate click or key was dropped because of a hold. The line that is there
   * is not renewed; once it has gone, the next click or key shows it again.
   * Without a peer the overlay or the card says why.
   */
  const sayHeld = useCallback((text: PlainStringKey) => {
    if (webrtcRef.current && lineRef.current !== text) saySmall(text);
  }, []);
  // What a new connection must bring back: the user, the screen, the limits.
  const [bringBack] = useState(() => new BringBack());
  /** Whether the picture may be that of another user than the one who was chosen. */
  const waitsForUser = useCallback(() => transportRef.current !== 'vnc' && bringBack.holdsInput(), [bringBack]);
  // The user who is not there any more; the operator decides how to go on.
  const [awayUser, setAwayUser] = useState<AwayUser | null>(null);
  /** The name of a user the operator could not change to, until the session before is back. */
  const failedSwitchRef = useRef<string | null>(null);
  /** Why input is blocked: whose picture it is, no picture yet, or not yet that of the monitor that was asked for. */
  const heldText = useCallback((): PlainStringKey => {
    if (waitsForUser()) return 'inputWaitsForUser';
    if (mediaGate.isSwitchStalled()) return 'monitorSwitchStalled';
    return mediaGate.isSwitching() ? 'clickWaitsForPicture' : 'inputWaitsForPicture';
  }, [mediaGate, waitsForUser]);
  /** The same, for a toolbar action: shown each time, beside a line about a paste. */
  const showHeldLine = useCallback(() => {
    const text = heldText();
    setInputNotice(stringsRef.current[text], text === 'monitorSwitchStalled' ? UNTIL_REMOVED_MS : undefined);
    if (text !== 'inputWaitsForPicture') lineRef.current = text;
  }, [heldText]);
  /** A new hold: its first click or key gets the line for its full time. */
  const startHold = useCallback(() => {
    if (HOLD_LINES.has(lineRef.current)) lineRef.current = null;
  }, []);
  /** The connection that refused input is gone, and its line with it. */
  const endRefusal = useCallback(() => {
    if (lineRef.current === 'inputRefused') setInputNotice(null);
  }, []);
  const endForRef = useRef<(reason: EndedReason) => void>(() => {});
  /** Whether input must stay local: on the native viewer only while it is not clear whose picture it is. */
  const inputBlocked = useCallback(
    () => tornDownRef.current || (host.media !== undefined && !mediaGate.isOpen()) || waitsForUser(),
    [host, mediaGate, waitsForUser],
  );
  // #11931: sends End once per session from the viewer's own Disconnect.
  // Where the component owns the teardown, End must outlive the page that sends it.
  const hangUpRef = useRef(createSessionHangUp(ownsTeardown
    ? (apiUrl, token, sessionId) => endDesktopSession(apiUrl, token, sessionId, undefined, { keepalive: true })
    : undefined));
  // Set while handleDisconnect waits for End, so a second click does nothing.
  const hangingUpRef = useRef(false);
  // #12129: bumped by every connect effect run (a new session, or this window
  // reused for a new deep link), so a hang-up that settles late can tell it no
  // longer owns the window.
  const sessionGenerationRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const reconnectDeadlineRef = useRef<number | null>(null);
  const reconnectInFlightRef = useRef(false);
  // Changes whenever an outage ends, so an attempt that began in an older one
  // can tell that its result is no longer wanted.
  const reconnectRunRef = useRef(0);
  // #15056: the peer whose offer was answered but which is not connected yet.
  // The outage and its limit go on while it tries.
  const reconnectPeerRef = useRef<WebRTCSessionWrapper | null>(null);
  // Since when the device's user has been asked to allow the current attempt.
  const approvalSinceRef = useRef<number | null>(null);
  const startReconnectRef = useRef<() => void>(() => {});
  // #11838: whether this session has connected, and the count of peers in a
  // row that failed before connecting while it never has. New session on
  // every connect effect run; failures reset on a transport switch and on a
  // manual Retry.
  const iceBudgetRef = useRef(new IceFailureBudget());
  // handlePeerFailed is defined after connectWebRTC; the ref breaks the TDZ,
  // like startReconnectRef.
  const handlePeerFailedRef = useRef<(wrapper: WebRTCSessionWrapper) => void>(() => {});
  // enterSessionEnded is defined after the transports; same TDZ break (#14258).
  const enterSessionEndedRef = useRef<(reasonText: string) => void>(() => {});
  const switchTransportRef = useRef<(
    target: Transport, reason?: 'user' | 'auto', gaveUp?: { message: string; docsUrl?: string },
  ) => Promise<void>>(async () => {});
  // The switch in progress. `onRefused` replaces the notice's default follow-up
  // for something that must wait until the new session is granted or refused.
  const switchRef = useRef<{ onRefused: (() => void) | null } | null>(null);
  const attemptReconnectRef = useRef<() => Promise<void>>(async () => {});
  const lastUserTransportChoiceAtRef = useRef<number>(0);
  const sessionRegisteredRef = useRef(false);

  // Connection-attempt generations. Both transports hand out one-time tickets,
  // so an attempt whose handshake the server refused is dead the moment it is
  // refused — anything it reports afterwards must not touch the live attempt.
  const wsAttemptRef = useRef(0);
  /** The WebSocket attempt that a switch to another transport replaced. */
  const wsSwitchedAwayRef = useRef<number | null>(null);
  const vncAttemptRef = useRef(0);

  // VNC session + tunnel lifecycle
  const vncContainerRef = useRef<HTMLDivElement>(null);
  const vncSessionRef = useRef<VncSessionWrapper | null>(null);
  const activeVncTunnelIdRef = useRef<string | null>(null);
  // #15022: how the macOS login of the VNC connection stands: sent and not yet
  // accepted, or refused. Null before it is asked for and once it is accepted.
  const vncLoginRef = useRef<'submitted' | 'rejected' | null>(null);
  const switchingToRef = useRef<Transport | null>(null);
  // The viewer changed to VNC by itself, not the operator.
  const cameToVncByItselfRef = useRef(false);

  // One controller per WebRTC clipboard channel (lib/clipboardSync.ts).
  const clipboardSyncRef = useRef<ClipboardSync | null>(null);
  const clipboardChannelRef = useRef<RTCDataChannel | null>(null);
  const [clipboardState, setClipboardState] = useState<ClipboardSyncState | null>(null);
  const [vncClipboardState, setVncClipboardState] = useState<VncClipboardState | null>(null);
  const webrtcMouseMovePendingRef = useRef<{ x: number; y: number } | null>(null);
  const webrtcMouseMoveRafRef = useRef<number | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  /** There was a picture to type into since the last connection the operator asked for. */
  const wasConnectedRef = useRef(false);
  if (status === 'connected') wasConnectedRef.current = true;
  // #6818: since when the end user has been asked to allow the connect attempt
  // that is under way.
  const [askingSince, setAskingSince] = useState<number | null>(null);
  const [reconnectSecondsLeft, setReconnectSecondsLeft] = useState(0);
  const [transport, setTransport] = useState<Transport | null>(null);
  const [fps, setFps] = useState(0);
  const [quality, setQuality] = useState(60);
  const [scale, setScale] = useState(1.0);
  // Null until the operator chose one: the agent or the server decides.
  const [maxFps, setMaxFps] = useState<number | null>(null);
  const [bitrate, setBitrate] = useState<number | null>(null);
  const [hostname, setHostname] = useState('');
  const [remoteOs, setRemoteOs] = useState<string | null>(null);
  // Letter keys go by produced char or physical position depending on how the
  // remote agent injects them (#7809 — see KeyNameMode).
  const keyNameMode = keyNameModeFor(remoteOs);
  // An authorized connection brings the OS the exchange would have reported.
  const isAuthorized = connection.kind === 'authorized';
  const authorizedOs = isAuthorized ? connection.osType : undefined;
  useEffect(() => {
    if (isAuthorized) setRemoteOs(authorizedOs ?? null);
  }, [params, isAuthorized, authorizedOs]);
  const [connectedAt, setConnectedAt] = useState<Date | null>(null);
  const [shownError, setShownError] = useState<ShownError | null>(null);
  // The link and the limit belong to one message: the next one replaces them.
  const setErrorMessage = useCallback((message: string | null, about: Omit<ShownError, 'message'> = {}) => {
    setShownError(message === null ? null : { message, ...about });
  }, []);
  // #10421: an ended session is terminal (no Retry); any other error is not.
  // Only enterSessionEnded sets 'session_ended'; leaving 'error' resets it.
  const [errorKind, setErrorKind] = useState<ErrorCardKind>('error');
  useEffect(() => {
    if (status !== 'error') setErrorKind('error');
  }, [status]);
  // #6818: the consent notice belongs to one connect attempt, which ends when
  // the viewer is connected or gives up.
  useEffect(() => {
    if (status !== 'connecting' && status !== 'reconnecting') setAskingSince(null);
  }, [status]);
  const [pasteProgress, setPasteProgress] = useState<{ current: number; total: number } | null>(null);
  // Transient toolbar notice about the clipboard or a screenshot.
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  // A paste that did not fully land: text is missing on the remote, so this
  // stays. Deliberately NOT shownError — that only renders behind the
  // full-screen connection-error overlay, and a failed paste must not tear
  // down a working session.
  const warnAboutPaste = useCallback((text: string) => {
    setPasteNotice(null);
    warn('paste', text);
  }, [warn]);
  // null = follow the viewer/remote OS default. Only a Mac on exactly one side
  // needs the swap; on Windows → Windows it turned a held Ctrl into the Win key.
  const [remapOverride, setRemapOverride] = useState<boolean | null>(null);
  // On a Mac viewer Option types characters (#15055). Only for a Windows device:
  // a Mac types them itself, and the Linux agent cannot type outside ASCII.
  const optionTypesRef = useRef(false);
  optionTypesRef.current = VIEWER_OS === 'macos' && remoteOs === 'windows';
  const remapCmdCtrl = remapOverride ?? defaultRemapCmdCtrl(VIEWER_OS, remoteOs);
  // Transient toolbar notice for input that could not be delivered.
  const [inputNotice, setInputNoticeText] = useState<string | null>(null);
  const inputNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // The same text again keeps the line that is there and gives it its full time.
  const setInputNotice = useCallback((text: string | null, ttlMs?: number) => {
    clearTimeout(inputNoticeTimerRef.current);
    lineRef.current = null;
    setInputNoticeText(text);
    if (text) inputNoticeTimerRef.current = setTimeout(() => setInputNotice(null), ttlMs ?? noticeTimeMs(text));
  }, []);
  const [sasSent, setSasSent] = useState(false);
  const sasSentTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {
    clearTimeout(inputNoticeTimerRef.current);
    clearTimeout(sasSentTimerRef.current);
  }, []);
  // Neutral confirmations (screenshot copied/saved); the notices above are errors.
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [inputFocused, setInputFocused] = useState(false);
  // #10424: the focus ring waits for a frame; an empty media element is a
  // 300x150 box, so a ring on it is a stray box mid-screen while connecting.
  const [videoFrameReady, setVideoFrameReady] = useState(false);
  const [canvasFrameReady, setCanvasFrameReady] = useState(false);
  const [cursorStreamActive, setCursorStreamActive] = useState(false);
  const [monitors, setMonitors] = useState<Array<{ index: number; name: string; width: number; height: number; isPrimary: boolean }>>([]);
  const [activeMonitor, setActiveMonitor] = useState(0);
  const [sessions, setSessions] = useState<Array<{ sessionId: number; username: string; state: string; type: string; helperConnected: boolean }>>([]);
  const [activeSessionId, setActiveSessionId] = useState<number | null>(
    params.mode === 'desktop' ? (params.targetSessionId ?? null) : null
  );
  const [switchingSession, setSwitchingSession] = useState<string | null>(null);
  const switchingSessionRef = useRef(false);
  // VNC / transport-switcher state
  const [switchingTo, setSwitchingTo] = useState<Transport | null>(null);
  // Why the last switch was refused; the session it wanted to leave goes on.
  const [switchNotice, setSwitchNotice] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<TransportCapabilities | null>(null);
  const [desktopState, setDesktopState] = useState<{ state: 'loginwindow' | 'user_session' | null; username: string | null }>({ state: null, username: null });
  const [webRTCAvailable, setWebRTCAvailable] = useState(false);
  // Whether THIS WebView can do WebRTC at all (issue #3410). Deliberately
  // distinct from `webRTCAvailable` above, which tracks whether the REMOTE
  // macOS device is in a state where WebRTC capture works.
  //
  // Two parts, because the capability is discovered in two stages. The cheap
  // `typeof` probe runs once up front; but a webkit2gtk build missing its
  // GStreamer plugins exposes the constructor and only throws on use, so the
  // rest is learned from the first real attempt.
  const [webrtcSupported] = useState(isWebRTCSupported);
  const [webrtcRuntimeUnusable, setWebrtcRuntimeUnusable] = useState(false);
  const webrtcUsable = webrtcSupported && !webrtcRuntimeUnusable;
  // The ref is what the connect/reconnect/switch paths read. They must NOT take
  // `webrtcUsable` as a dependency: it is in the connect effect's closure, and
  // flipping it would re-run that effect — a full teardown plus a second
  // connect-code exchange — at the exact moment WebRTC just failed.
  const webrtcUsableRef = useRef(webrtcSupported);
  const markWebRTCUnusable = useCallback(() => {
    webrtcUsableRef.current = false;
    setWebrtcRuntimeUnusable(true);
  }, []);
  const [webrtcNoticeDismissed, setWebrtcNoticeDismissed] = useState(false);
  const [remoteUserName, setRemoteUserName] = useState<string | null>(null);
  const [credentialsPrompt, setCredentialsPrompt] = useState<{ requiresUsername: boolean; rejected: boolean; submit: (creds: { username?: string; password: string }) => void } | null>(null);
  // Bumped every time a new WebRTC connection is established (initial connect
  // AND auto-reconnect). Effects that attach listeners to the control channel
  // must depend on this: `transport` alone stays 'webrtc' across a reconnect,
  // which previously left them bound to the dead channel — monitor list,
  // desktop-state events, and cursor-stream sync all silently stopped working
  // after any reconnect.
  const [webrtcEpoch, setWebrtcEpoch] = useState(0);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const [audioEnabled, setAudioEnabled] = useState(false);
  const [hasAudioTrack, setHasAudioTrack] = useState(false);
  const [showRemoteCursor, setShowRemoteCursor] = useState(false);
  const cursorOverlayRef = useRef<HTMLDivElement>(null);
  const showRemoteCursorRef = useRef(false);
  // Tracks the current remote cursor CSS shape (e.g. "default", "pointer", "text").
  // Updated from the cursor data channel; applied to the video element style.
  const remoteCursorShapeRef = useRef<string>('default');
  // View-only (#8241): read by the send path on every event, so a ref; the
  // state copy drives the indicator and toolbar.
  const viewOnlyRef = useRef(false);
  const [viewOnly, setViewOnly] = useState(false);
  // Keyboard mode (W06, #8242): the operator's choice, remembered per device.
  // What is in force also depends on the session (see keyboardModeSupport).
  const [keyboardMode, setKeyboardMode] = useState<KeyboardMode>(DEFAULT_KEYBOARD_MODE);
  // The agent's input_capabilities reply, as render state for the mode UI.
  // Event handlers keep reading the gate / router directly.
  const [inputCaps, setInputCaps] = useState({ typeText: false, keyCodes: false });
  const syncInputCaps = useCallback(() => {
    const snap = inputCapabilitiesRef.current.snapshot();
    setInputCaps({ typeText: snap.typeText, keyCodes: snap.extended.keyCodes });
  }, []);
  // Read from key handlers without re-creating them on every mode change.
  const effectiveKeyboardModeRef = useRef<KeyboardMode>(DEFAULT_KEYBOARD_MODE);
  const captureEnabledRef = useRef(false);
  const imeInputRef = useRef<HTMLTextAreaElement | null>(null);
  // sendComposedText is defined after sendInputFn; ref breaks the TDZ.
  const sendComposedTextRef = useRef<(text: string) => void>(() => {});
  // Keyboard focus goes to the hidden composition input while capture is on
  // (IME only composes into an editable element), else to the media element.
  const focusKeyboardTarget = useCallback((fallback: HTMLElement | null | undefined) => {
    const ime = imeInputRef.current;
    if (captureEnabledRef.current && ime) ime.focus({ preventScroll: true });
    else fallback?.focus();
  }, []);
  // "End session" was clicked while something was being transferred.
  const [endQuestion, setEndQuestion] = useState<{ byPointer: boolean } | null>(null);
  const endQuestionRef = useRef(endQuestion);
  endQuestionRef.current = endQuestion;
  useEffect(() => {
    if (status === 'error' || status === 'disconnected') setEndQuestion(null);
  }, [status]);
  // After a click in the toolbar the keyboard goes back to the remote screen
  // (#15023); an open dialog keeps it.
  const returnFocusToRemote = useCallback(() => {
    if (status !== 'connected' || credentialsPrompt || endQuestion) return;
    if (transportRef.current === 'webrtc') focusKeyboardTarget(videoRef.current);
    else if (transportRef.current === 'websocket') focusKeyboardTarget(canvasRef.current);
    // noVNC draws on, and listens to, its own canvas.
    else focusKeyboardTarget(vncContainerRef.current?.querySelector('canvas'));
  }, [status, credentialsPrompt, endQuestion, focusKeyboardTarget]);
  // WebRTC and WebSocket take the keyboard when they connect; noVNC waits for a click.
  useEffect(() => {
    if (transport !== 'vnc' || status !== 'connected') return;
    if (!document.activeElement || document.activeElement === document.body) returnFocusToRemote();
  }, [transport, status, returnFocusToRemote]);

  // One per viewer window; its state is reset on blur and on mode changes.
  const [composition] = useState(() => new CompositionCapture({
    sendText: (text) => sendComposedTextRef.current(text),
    enabled: () => captureEnabledRef.current && !viewOnlyRef.current,
    onDropped: () => setInputNotice(stringsRef.current.typedTextDropped),
    // Not while Alt is down on the remote: then the key belongs to that chord.
    optionTypesText: () => optionTypesRef.current && !pressedKeysRef.current.has('alt'),
    onCapture: () => optionHold.usedForText(),
  }));
  // Set once the operator picks a mode, so the async prefs restore cannot undo it.
  const keyboardModeChosenRef = useRef(false);
  const viewScalingRef = useRef<ViewScaling>('fit');
  const [viewScaling, setViewScaling] = useState<ViewScaling>('fit');
  const [blockLocalInput, setBlockLocalInput] = useState<BlockLocalInputState>(INITIAL_BLOCK_LOCAL_INPUT);
  const blockLocalInputTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Stats overlay (#8241): off by default; the reporter only pushes samples
  // into state while it is on.
  const [statsOverlay, setStatsOverlay] = useState(false);
  const statsOverlayRef = useRef(false);
  const [statsSample, setStatsSample] = useState<StatsSample | null>(null);
  const keyboardLockRef = useRef<KeyboardLockController | null>(null);
  const fullscreen = useMemo(() => createFullscreen(host.windowFullscreen), [host]);
  const isFullscreen = useFullscreen(fullscreen);
  // Remembered audio is turned back on once the session has a track (#8241).
  // State, so a prefs read that lands after the track still triggers it.
  const [pendingAudioRestore, setPendingAudioRestore] = useState(false);
  if (!keyboardLockRef.current) keyboardLockRef.current = createKeyboardLockController(getKeyboardLockApi());

  /** Shows what the list of sessions said about the user who was asked for. */
  const showUser = useCallback(() => {
    const { user } = bringBack;
    const away = bringBack.userIsAway();
    setActiveSessionId(away ? null : user?.sessionId ?? null);
    setAwayUser(away ? { name: user && remoteUserLabel(user, stringsRef.current), silent: bringBack.userIsSilent() } : null);
    // "Restored previous session" would not be true.
    if (away) dismissWarning('user');
    if (bringBack.holdsInput()) return;
    if (lineRef.current === 'inputWaitsForUser') setInputNotice(null);
    // Sends releases left over from the previous peer.
    getInputSenderRef.current();
  }, [bringBack, dismissWarning, setInputNotice]);

  /** A new connection is up: says what it did not bring back. */
  const sayWhatChanged = useCallback(() => {
    if (bringBack.takeEndedBlock()) warn('block', stringsRef.current.blockEnded);
    if (failedSwitchRef.current !== null) {
      warn('user', formatViewerString(stringsRef.current.switchRestored, { name: failedSwitchRef.current }));
      failedSwitchRef.current = null;
    }
    if (bringBack.userIsAway()) showUser();
  }, [bringBack, warn, showUser]);

  const setTransportState = useCallback((t: Transport | null) => {
    transportRef.current = t;
    setTransport(t);
    setCapabilities(t ? capabilitiesFor(t) : null);
  }, []);

  // Ends the current outage: its timer, its limit and any claim an attempt
  // still in flight has on them.
  const stopReconnect = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearInterval(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    reconnectDeadlineRef.current = null;
    reconnectRunRef.current += 1;
    reconnectPeerRef.current = null;
    setReconnectSecondsLeft(0);
  }, []);

  // ── VNC connect helper ─────────────────────────────────────────────

  const connectVncTransport = useCallback(async (tunnel: VncTunnelInfo): Promise<boolean> => {
    const container = vncContainerRef.current;
    if (!container || tornDownRef.current) return false;

    // Every connect attempt owns a generation. Anything an abandoned attempt
    // reports later (noVNC keeps emitting on its own RFB) is ignored so it can
    // never drive the current attempt's UI or transport.
    const attempt = ++vncAttemptRef.current;
    const isStale = () => vncAttemptRef.current !== attempt;
    // The tunnel ws-ticket is single use and is consumed by the handshake, so
    // an error that arrives before noVNC ever reported `connected` means the
    // server refused the upgrade (401/403/409/429 — a status the browser never
    // exposes). That attempt is dead and its URL can never be replayed.
    let vncOpened = false;
    // What the device itself said about the refusal, when it said something.
    let refusal: string | null = null;
    let ownSession: VncSessionWrapper | null = null;

    // Tears down only this attempt's session; an older attempt's session (or a
    // session this attempt never got as far as creating) is left untouched.
    const disposeOwnSession = () => {
      const session = ownSession;
      ownSession = null;
      if (!session) return;
      if (vncSessionRef.current === session) vncSessionRef.current = null;
      session.close();
    };

    // The agent moved before connectVnc handed the wrapper back: close it on arrival.
    let closeOnArrival = false;
    const closeOwnSessionIfAny = () => {
      if (!ownSession) return false;
      disposeOwnSession();
      return true;
    };

    try {
      // Lazy-load the VNC transport so novnc (which uses top-level await) is only
      // bundled into a separate async chunk and doesn't land in the main bundle.
      const { connectVnc } = await import('../transports/vnc');
      if (isStale()) return false;
      // Set transport BEFORE RFB construction so the container <div> is visible
      // (the JSX hides it with `hidden` when transport !== 'vnc'). Otherwise RFB
      // initializes against a 0×0 container and the canvas never renders frames.
      setTransportState('vnc');
      const session = await connectVnc(tunnel, {
        container,
        strings,
        onStatus: (s) => {
          if (isStale()) return;
          if (s === 'connecting') setStatus('connecting');
          else if (s === 'connected') {
            vncOpened = true;
            vncLoginRef.current = null;
            setStatus('connected');
            setConnectedAt(new Date());
            setErrorMessage(null);
            sayWhatChanged();
          } else if (s === 'disconnected') {
            setCredentialsPrompt(null);
            if (userDisconnectRef.current) {
              setStatus('disconnected');
              setConnectedAt(null);
            } else {
              // Unexpected disconnect — kick off reconnect (mirrors WebRTC/WebSocket behavior).
              startReconnectRef.current();
            }
          } else if (s === 'error') {
            setCredentialsPrompt(null);
            setStatus('error');
            setConnectedAt(null);
            if (!vncOpened) {
              // Rejected handshake: dispose only this attempt.
              vncAttemptRef.current += 1;
              disposeOwnSession();
              setErrorMessage(refusal ?? (vncLoginRef.current === 'submitted' ? strings.vncLoginDropped : strings.vncRefused));
            }
          }
        },
        onError: (message) => {
          if (isStale()) return;
          refusal = message;
          setErrorMessage(message);
        },
        onCredentialsRejected: () => {
          if (isStale()) return;
          // The connection is spent. A new one asks for the login again.
          vncAttemptRef.current += 1;
          vncLoginRef.current = 'rejected';
          setCredentialsPrompt(null);
          disposeOwnSession();
          startReconnectRef.current();
        },
        onAgentMoved: () => {
          if (isStale()) return;
          closeOnArrival = handleVncAgentMoved({
            endSession: () => enterSessionEndedRef.current(strings.endedAgentMoved),
            clearCredentialsPrompt: () => setCredentialsPrompt(null),
            retire: () => { vncAttemptRef.current += 1; },
            closeSession: closeOwnSessionIfAny,
          });
        },
        onCredentialsRequired: (requiresUsername, submit) => {
          if (isStale()) return;
          setCredentialsPrompt({
            requiresUsername,
            rejected: vncLoginRef.current === 'rejected',
            submit: (creds) => {
              vncLoginRef.current = 'submitted';
              submit(creds);
            },
          });
        },
        // The policy rides on the tunnel info; without one the clipboard stays off.
        clipboard: {
          readLocalText: () => host.clipboard.readText(),
          writeLocalText: (text) => host.clipboard.writeText(text),
          hasFocus: () => document.hasFocus(),
          onChange: (s) => {
            if (!isStale()) setVncClipboardState(s);
          },
          onPasteFailed: (reason) => {
            if (!isStale()) warnAboutPaste(clipboardFailureMessage(reason, 'paste', strings));
          },
        },
      });
      ownSession = session;
      if (closeOnArrival) {
        disposeOwnSession();
        return true;
      }
      if (isStale() || userDisconnectRef.current) {
        disposeOwnSession();
        return false;
      }
      vncSessionRef.current = session;
      // A session opened (or reopened) while view-only or 100% is on starts
      // in that mode; noVNC defaults to sending input and to fit.
      session.setViewOnly(viewOnlyRef.current);
      session.setScaling(viewScalingRef.current);
      setVncClipboardState(session.clipboard?.state ?? null);
      return true;
    } catch (err) {
      if (isStale()) return false;
      setErrorMessage(err instanceof Error ? errorText(err, strings) : strings.vncConnectFailed);
      return false;
    }
  }, [host, strings, setTransportState]);

  useEffect(() => {
    showRemoteCursorRef.current = showRemoteCursor;
    if (!showRemoteCursor && cursorOverlayRef.current) {
      cursorOverlayRef.current.style.display = 'none';
    }
    // When switching between cursor modes, update the video element's CSS cursor.
    // In overlay mode the local cursor is hidden; otherwise show the remote shape.
    const videoEl = videoRef.current;
    if (videoEl) {
      if (showRemoteCursor) {
        videoEl.style.cursor = 'none';
      } else {
        videoEl.style.cursor = remoteCursorShapeRef.current || 'default';
      }
    }
  }, [showRemoteCursor]);

  // Frame rate tracking
  const frameCountRef = useRef(0);
  // React 19 removed the no-arg useRef overload; explicit `undefined` init.
  const fpsIntervalRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);

  // Remote screen size (actual pixels from agent)
  const remoteScreenRef = useRef({ width: 1920, height: 1080 });

  // WebSocket JPEG decode backpressure: keep at most one decode in-flight and
  // always prefer the latest pending frame.
  const jpegDecodeInFlightRef = useRef(false);
  const jpegPendingFrameRef = useRef<ArrayBuffer | null>(null);
  // renderFrame is defined after connectWebSocket; use a ref to break the TDZ.
  const renderFrameRef = useRef<(data: ArrayBuffer) => void>(() => {});

  // ── Transport switcher ─────────────────────────────────────────────
  // Forward-declared ref so switchTransport can call connectWebRTC before
  // connectWebRTC is defined in this scope (they are mutually recursive via
  // auto-handoff).  The ref is kept in sync below after connectWebRTC is defined.
  const connectWebRTCRef = useRef<(auth: AuthenticatedConnectionParams) => Promise<boolean>>(async () => false);

  /** Gives up the switch in progress. A session granted to it later is ended. */
  const cancelSwitch = useCallback(() => {
    switchRef.current = null;
    switchingToRef.current = null;
    setSwitchingTo(null);
  }, []);

  /**
   * #14990: asks for the new session first. Until it is granted nothing of the
   * old one is touched, so a refusal leaves the old session usable. Once
   * granted, the new session is the live one and the old one is closed.
   *
   * `gaveUp`: the old session is already given up as lost. A refusal then shows
   * this message, with the reason of the refusal, instead of a notice.
   */
  const switchTransport = useCallback(async (
    target: Transport,
    reason: 'user' | 'auto' = 'auto',
    gaveUp?: { message: string; docsUrl?: string },
  ) => {
    if (reason === 'user') {
      lastUserTransportChoiceAtRef.current = Date.now();
    }
    if (switchingToRef.current !== null) {
      // Another switch is in progress — don't start a competing one.
      return;
    }
    if (transportRef.current === target) return;
    if (target === 'vnc' && !host.transports.vncSwitch) return;
    // websocket switching not wired here — only webrtc/vnc are in the switcher
    if (target === 'websocket') return;
    // Never tear down a working session to switch to a transport this WebView
    // cannot run (issue #3410). Backstop only: the toolbar already hides or
    // disables both WebRTC affordances via `transportAvailability`, and the
    // macOS auto-handoff is gated the same way, so reaching this means one of
    // those gates has drifted — hence error, not warn. A silent return here
    // would be a dead click with no feedback at all.
    if (target === 'webrtc' && !webrtcUsableRef.current) {
      console.error('Ignoring switch to WebRTC: this WebView has no RTCPeerConnection. A UI gate should have prevented this.');
      return;
    }
    const auth = authRef.current;
    if (!auth) return;

    const mine: { onRefused: (() => void) | null } = { onRefused: null };
    switchRef.current = mine;
    // Also makes the reconnect loop skip its attempts; an outage and its limit
    // go on, and end when the new session takes over.
    switchingToRef.current = target;
    setSwitchingTo(target);
    setSwitchNotice(null);
    const abandoned = () => switchRef.current !== mine;
    const outageRun = reconnectRunRef.current;
    const label = target === 'vnc' ? 'VNC' : 'WebRTC';

    // ── 1. Ask for the new session and its token ──
    type Grant = { auth: AuthenticatedConnectionParams; tunnel?: VncTunnelInfo };
    const requestGrant = async (): Promise<Grant> => {
      if (target === 'vnc') {
        if (!auth.deviceId) throw new ViewerTextError((s) => s.switchNeedsDevice);
        // Browser-originated viewers carry a full JWT and go through the
        // public POST /tunnels route. Deep-link viewers carry a purpose=
        // 'viewer' token which POST /tunnels rejects (authMiddleware); use
        // the viewer-token downgrade endpoint instead. We detect viewer
        // tokens by the presence of a sessionId — the initial VNC deep
        // link arrives with sessionId=='', which also works but that path
        // already has an open tunnel so it doesn't hit this branch.
        if (auth.sessionId) {
          const { response: res } = await fetchFromAgentOwner(auth.apiUrl, (url) => fetch(`${url}/api/v1/vnc-viewer/downgrade-to-vnc`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${auth.accessToken}` },
          }));
          if (!res.ok) {
            const body = await res.json().catch(() => null) as { error?: string } | null;
            throw new ViewerTextError(serverTextOr(body?.error, (s: ViewerStrings) => formatViewerString(s.switchToVncStatus, { status: res.status })));
          }
          const body = await res.json() as { tunnelId: string; wsUrl: string; accessToken: string };
          return {
            tunnel: { tunnelId: body.tunnelId, wsUrl: body.wsUrl, clipboard: parseClipboardPolicy(body) },
            // sessionId stays '' after a VNC switch so the next WebRTC
            // handoff knows to mint a fresh desktop session via the upgrade
            // endpoint instead of reusing a stale (or worse, tunnel-shaped)
            // id. The tunnel id is tracked in activeVncTunnelIdRef below.
            auth: { ...auth, sessionId: '', accessToken: body.accessToken },
          };
        }
        return { auth, tunnel: await createVncTunnel(auth.deviceId, { apiUrl: auth.apiUrl, accessToken: auth.accessToken }) };
      }
      // VNC-originated viewers arrive with sessionId='' (see the vnc mode
      // branch in the connect effect). To hand off to WebRTC we need a real
      // `remote_sessions.id` and a desktop-scoped viewer token. The
      // upgrade endpoint creates both using the current viewer token.
      if (auth.sessionId) return { auth };
      const res = await fetch(`${auth.apiUrl}/api/v1/vnc-viewer/upgrade-to-webrtc`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth.accessToken}` },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: string } | null;
        throw new ViewerTextError(serverTextOr(body?.error, (s: ViewerStrings) => formatViewerString(s.switchToWebRTCStatus, { status: res.status })));
      }
      const { sessionId, accessToken } = await res.json() as { sessionId: string; accessToken: string };
      return { auth: { ...auth, sessionId, accessToken } };
    };
    // A session granted to a switch that is over: nothing else would end it.
    const release = (grant: Grant) => {
      if (grant.tunnel) endUnusedTunnel(grant.tunnel.wsUrl);
      else if (grant.auth.sessionId !== auth.sessionId) void hangUpRef.current(grant.auth);
    };

    let grant: Grant;
    try {
      grant = await grantWithin(requestGrant(), SWITCH_REQUEST_LIMIT_MS, release);
    } catch (err) {
      if (abandoned()) return;
      const onRefused = mine.onRefused;
      cancelSwitch();
      console.warn(`Switch to ${label} refused; keeping the current session:`, err);
      // A changed run means that the old session connected again meanwhile.
      if (gaveUp && reconnectRunRef.current === outageRun) {
        // The peer may have failed during the request and begun a new outage.
        stopReconnect();
        webrtcAttemptsRef.current.invalidate();
        reconnectInFlightRef.current = false;
        mediaGate.detach();
        const peer = webrtcRef.current;
        webrtcRef.current = null;
        peer?.close();
        const message = formatViewerString(strings.switchAlsoFailed, {
          message: gaveUp.message, transport: label, reason: errorText(err, strings),
        });
        setStatus('error');
        setConnectedAt(null);
        setErrorMessage(message, { docsUrl: gaveUp.docsUrl });
        onError(message);
        return;
      }
      setSwitchNotice(formatViewerString(strings.switchRefused, { transport: label, reason: errorText(err, strings) }));
      if (onRefused) onRefused();
      // An outage that began before or during the request goes on at once.
      else if (reconnectTimerRef.current) void attemptReconnectRef.current();
      return;
    }
    if (abandoned()) {
      release(grant);
      return;
    }

    // ── 2. The new session is the live one; close the old ──
    releaseAllKeysRef.current();
    authRef.current = host.sessionEnd.track(grant.auth);
    // #11838: a switch starts a new run of attempts. A leftover never-connected
    // count would make the next failure stop with no retry. A manual choice
    // also lets the automatic VNC→WebRTC handoff run again.
    if (reason === 'user') iceBudgetRef.current.userChoseTransport();
    else iceBudgetRef.current.resetFailures();
    // WebRTC was given up: only the operator goes back to it (that would cycle).
    if (gaveUp) iceBudgetRef.current.handedOffToVnc();
    cameToVncByItselfRef.current = target === 'vnc' && reason === 'auto';
    stopReconnect();
    reconnectInFlightRef.current = false;
    approvalSinceRef.current = null;
    setAskingSince(null);
    userDisconnectRef.current = false;
    setCredentialsPrompt(null);
    setErrorMessage(null);
    if (target === 'webrtc') setWebRTCAvailable(false);
    setStatus('connecting');

    // Retire every old transport before closing it: what it reports about its
    // own close must not start a reconnect of the new session.
    mediaGate.detach();
    if (webrtcMouseMoveRafRef.current !== null) {
      cancelAnimationFrame(webrtcMouseMoveRafRef.current);
      webrtcMouseMoveRafRef.current = null;
    }
    webrtcMouseMovePendingRef.current = null;
    clipboardSyncRef.current?.close();
    clipboardSyncRef.current = null;
    setClipboardState(null);
    webrtcAttemptsRef.current.invalidate();
    vncAttemptRef.current += 1;
    vncLoginRef.current = null;
    wsSwitchedAwayRef.current = wsAttemptRef.current;
    endRefusal();
    wsAttemptRef.current += 1;
    const prevVnc = vncSessionRef.current;
    vncSessionRef.current = null;
    const prevTunnelId = activeVncTunnelIdRef.current;
    activeVncTunnelIdRef.current = grant.tunnel?.tunnelId ?? null;
    const prevRtc = webrtcRef.current;
    webrtcRef.current = null;
    const prevWs = wsRef.current;
    wsRef.current = null;
    wsCleanupRef.current = null;
    setTransportState(null);
    if (target === 'vnc') {
      bringBack.leaveWebRTC();
      setActiveSessionId(null);
      setAwayUser(null);
      dismissWarning('monitor');
      dismissWarning('user');
    }

    const closers: Array<readonly [string, () => void]> = [];
    if (prevVnc) closers.push(['VNC session', () => prevVnc.close()]);
    if (prevTunnelId) closers.push(['VNC tunnel', () => { void closeTunnel(prevTunnelId, auth); }]);
    if (prevRtc) closers.push(['WebRTC session', () => prevRtc.close()]);
    if (prevWs) closers.push(['WebSocket session', () => prevWs.close()]);
    const closed = hangUpThenClose({
      hangUp: () => (auth.sessionId !== grant.auth.sessionId ? hangUpRef.current(auth) : Promise.resolve()),
      closers,
      isCurrent: () => false,
      onDone: () => {},
    });

    // ── 3. Connect the new session ──
    try {
      if (grant.tunnel) {
        const ok = await connectVncTransport(grant.tunnel);
        if (!ok) throw new ViewerTextError((s) => s.vncConnectFailed);
      } else {
        // The same session on another transport: the old one must be gone first.
        if (auth.sessionId === grant.auth.sessionId) await closed;
        if (abandoned()) return;
        const ok = await connectWebRTCRef.current(grant.auth);
        if (!ok) throw new ViewerTextError((s) => s.webrtcConnectFailed);
      }
    } catch (err) {
      if (abandoned()) return;
      stopReconnect();
      if (grant.tunnel) {
        if (activeVncTunnelIdRef.current === grant.tunnel.tunnelId) activeVncTunnelIdRef.current = null;
        endUnusedTunnel(grant.tunnel.wsUrl);
        // Retry must come back as VNC: there is no desktop session to offer to.
        setTransportState('vnc');
      }
      if (err instanceof SessionEndedError) {
        enterSessionEndedRef.current(sessionEndedReasonText(err, strings));
        return;
      }
      setErrorMessage(formatViewerString(strings.switchFailed, { name: label, reason: errorText(err, strings) }));
      setStatus('error');
      setConnectedAt(null);
    } finally {
      if (!abandoned()) cancelSwitch();
    }
  }, [host, strings, mediaGate, connectVncTransport, setTransportState, stopReconnect, cancelSwitch, onError]);

  // ── WebRTC connection ──────────────────────────────────────────────

  const connectWebRTC = useCallback(async (auth: AuthenticatedConnectionParams): Promise<boolean> => {
    const videoEl = videoRef.current;
    if (!videoEl || tornDownRef.current) return false;
    const media = host.media;
    mediaGate.detach();

    // The previous peer connection's clipboard session is over; the chip must
    // not keep describing it if this one brings no clipboard channel.
    clipboardSyncRef.current?.close();
    clipboardSyncRef.current = null;
    setClipboardState(null);

    // Taken before the await: anything that supersedes this call while the
    // transport is negotiating (a newer call, a cancelled connect effect, a
    // user disconnect) makes it stale (#8947).
    const attempt = webrtcAttemptsRef.current.begin();
    setAskingSince(null);

    let sessionWrapper: WebRTCSessionWrapper | null;
    try {
      sessionWrapper = await connectWebRTCTransport(auth, {
        videoElement: videoEl,
        cursorOverlayRef,
        targetSessionId: bringBack.userToAskFor(),
        showRemoteCursorRef,
        remoteCursorShapeRef,
        onAwaitingUserApproval: () => {
          if (attempt.isStale()) return;
          approvalSinceRef.current = Date.now();
          setAskingSince(approvalSinceRef.current);
        },
        onConnected: () => {
          // Guard: ignore stale session events after the ref has moved on
          if (webrtcRef.current !== sessionWrapper) return;
          iceBudgetRef.current.peerConnected();
          // #15056: only a connected peer ends an outage, not an answer.
          stopReconnect();
          setStatus('connected');
          setConnectedAt(new Date());
          setErrorMessage(null);
          sayWhatChanged();
          // Ensure keyboard input is captured without an extra click.
          if (!endQuestionRef.current) focusKeyboardTarget(videoRef.current);
        },
        onDisconnected: () => {
          if (webrtcRef.current !== sessionWrapper) return;
          if (userDisconnectRef.current) return;
          startReconnectRef.current();
        },
        onFailed: () => {
          if (webrtcRef.current !== sessionWrapper) return;
          if (userDisconnectRef.current) return;
          // #11838: an answer is not a connection. A session that has
          // connected reconnects at once, as before; one that never has stops
          // after a retry instead of re-offering forever.
          if (sessionWrapper) handlePeerFailedRef.current(sessionWrapper);
        },
        onClosed: () => {
          if (webrtcRef.current !== sessionWrapper) return;
          if (userDisconnectRef.current) return;
          mediaGate.detach();
          setStatus('disconnected');
          setConnectedAt(null);
        },
        onVideoTrack: media && ((peer) => {
          if (!attempt.isStale()) mediaGate.attach(media, peer, videoEl);
        }),
        onAudioTrack: (audioEl) => {
          // The peer stays open while End is sent.
          if (tornDownRef.current) {
            stopMedia(audioEl);
            return;
          }
          audioElRef.current = audioEl;
          setHasAudioTrack(true);
        },
        onClipboardChannel: (channel) => {
          if (tornDownRef.current) {
            channel.close();
            return;
          }
          // A new channel is a new session as far as the clipboard is concerned:
          // anything the old one was doing (a paste waiting on its ack) must
          // never complete into this one.
          clipboardSyncRef.current?.close();
          clipboardChannelRef.current = channel;
          const sync: ClipboardSync = new ClipboardSync({
            channel,
            io: ownsTeardown
              ? clipboardWhile(() => clipboardSyncRef.current === sync, host.clipboard)
              : host.clipboard,
            hasFocus: () => document.hasFocus(),
            // What was typed before the loss was not for somebody who is not confirmed.
            lastInputAt: () => (waitsForUser() ? null : lastRemoteInputAtRef.current),
            lastCopyIntentAt: () => (waitsForUser() ? null : lastCopyIntentAtRef.current),
            onChange: (state) => {
              if (clipboardSyncRef.current === sync) setClipboardState(state);
            },
          });
          clipboardSyncRef.current = sync;
          setClipboardState(sync.state);
        },
        onCursorChannelOpen: () => setCursorStreamActive(true),
        onCursorChannelClose: () => setCursorStreamActive(false),
        onWebRTCUnsupported: markWebRTCUnusable,
      });
    } catch (err) {
      // A superseded attempt's failure belongs to nobody: its owner has moved
      // on and must not be told this attempt failed.
      if (attempt.isStale()) return false;
      setAskingSince(null);
      mediaGate.detach();
      throw err;
    }
    if (!attempt.isStale()) setAskingSince(null);

    if (!sessionWrapper) {
      if (!attempt.isStale()) mediaGate.detach();
      return false;
    }
    // The owner moved on while this attempt was negotiating. Close this
    // attempt's own peer and leave webrtcRef to whoever owns it now — closing
    // or overwriting it here is what orphaned the live peer (#8947).
    if (!attempt.adopt(sessionWrapper)) return false;

    bringBack.newConnection();
    setAwayUser(null);
    // Nothing that was meant for the old connection may go on into this one.
    dropPendingInputRef.current();
    // Close the old transport's input-r; this one runs its own handshake.
    reliableInput.detach();
    webrtcRef.current = sessionWrapper;
    setWebrtcEpoch((e) => e + 1);
    // A new session starts on display 0, and its own channel fills the picker (#15083).
    setMonitors([]);
    setActiveMonitor(0);

    // Reduce input lag under loss: coalesce mouse moves, avoid unbounded buffering.
    try {
      sessionWrapper.inputChannel.onbufferedamountlow = () => {
        if (webrtcMouseMovePendingRef.current && webrtcMouseMoveRafRef.current === null) {
          webrtcMouseMoveRafRef.current = requestAnimationFrame(flushWebRTCMouseMove);
        }
      };
    } catch {
      // Some environments may not support onbufferedamountlow.
    }

    setTransportState('webrtc');
    // Hostname is already set from the exchange response before connectWebRTC is called.
    // Connection state will flip to 'connected' via onConnected callback.
    return true;
  }, [host, bringBack, markWebRTCUnusable, stopReconnect, sayWhatChanged]);

  // Keep the forward ref in sync so switchTransport can call the latest version.
  connectWebRTCRef.current = connectWebRTC;

  // ── WebSocket connection (fallback) ────────────────────────────────

  const connectWebSocket = useCallback(async (auth: AuthenticatedConnectionParams) => {
    const canvasEl = canvasRef.current;
    if (!canvasEl || tornDownRef.current) return null;

    // The transport now resolves only after the socket has opened, so the
    // callbacks below can fire before `wsRef` has been pointed at this
    // wrapper. Gate on the attempt generation instead of wrapper identity:
    // it is valid from construction, and `wsCleanupRef` bumps it on teardown
    // so a disposed attempt goes inert.
    const attempt = ++wsAttemptRef.current;
    const isStale = () => wsAttemptRef.current !== attempt;
    // The server takes the chosen limits only once it has accepted the stream.
    let accepted = false;
    bringBack.newWebSocket();
    setAwayUser(null);
    const sendLimits = () => {
      const config = accepted && bringBack.webSocketConfig();
      if (config) wsRef.current?.sendRaw(JSON.stringify(config));
    };

    const sessionWrapper = await connectWebSocketTransport(auth, {
      canvasElement: canvasEl,
      strings,
      onConnected: ({ hostname: deviceHostname, osType }) => {
        if (isStale()) return;
        setStatus('connected');
        setHostname(deviceHostname);
        if (osType) setRemoteOs(osType);
        host.setTitle(deviceHostname);
        setConnectedAt(new Date());
        setErrorMessage(null);
        accepted = true;
        sendLimits();
        sayWhatChanged();
        if (!endQuestionRef.current) canvasRef.current?.focus();
      },
      onDisconnected: () => {
        if (isStale()) return;
        endRefusal();
        setConnectedAt(null);
        if (!userDisconnectRef.current) {
          startReconnectRef.current();
        } else {
          setStatus('disconnected');
        }
      },
      onAgentMoved: () => {
        if (isStale()) return;
        enterSessionEndedRef.current(strings.endedAgentMoved);
      },
      onClickLate: () => saySmall('clickTooLate'),
      onInputRefused: () => {
        if (!isStale() && expectsInput()) sayLost('inputRefused', INPUT_REFUSED_TTL_MS);
      },
      onInputLost: () => {
        // Also when a switch to another transport cut a paste short: that session goes on.
        if ((!isStale() || wsSwitchedAwayRef.current === attempt) && expectsInput()) warn('input', strings.inputLost);
      },
      onError: (rawMessage) => {
        if (isStale()) return;
        // A service-mode agent always refuses the WebSocket relay (#7415) —
        // replace the agent's terse refusal with what to do about it.
        const message = isServiceModeRefusal(rawMessage)
          ? serviceModeRefusalMessage(webrtcUsableRef.current, strings)
          : rawMessage;
        endRefusal();
        setStatus('error');
        setConnectedAt(null);
        setErrorMessage(message);
        onError(message);
      },
      onFrame: (data) => {
        if (isStale()) return;
        renderFrameRef.current(data);
      },
    });

    // A stale attempt's result must never be installed — the caller has
    // already moved on to a newer connection.
    if (isStale() || userDisconnectRef.current) {
      sessionWrapper?.close();
      return null;
    }

    if (!sessionWrapper) {
      // Either the ticket could not be minted or the handshake was refused
      // before the upgrade. Both leave the one-time ticket spent; a retry
      // re-enters this function and mints a fresh one.
      setStatus('error');
      setErrorMessage(strings.handshakeRejected);
      onError(strings.handshakeRejected);
      return null;
    }

    wsRef.current = sessionWrapper;
    wsCleanupRef.current = () => {
      wsAttemptRef.current += 1;
      wsRef.current = null;
      wsCleanupRef.current = null;
      sessionWrapper.close();
    };

    sendLimits();

    setTransportState('websocket');

    return wsCleanupRef.current;
  }, [host, strings, onError]);

  // ── Reconnect logic (refs to break circular deps with hooks defined later) ──

  // #11838: a WebRTC peer failed. A session that has connected reconnects at
  // once (synchronously, as before). One that never has reads the candidates
  // each side offered, then retries once or stops with a reason the operator
  // can act on, instead of re-offering forever.
  const handlePeerFailed = useCallback((wrapper: WebRTCSessionWrapper) => {
    void iceBudgetRef.current.peerFailed(
      wrapper.pc,
      // The owner may have moved on during the stats read. A superseded peer's
      // failure must not spend the current owner's budget.
      () => webrtcRef.current === wrapper && !userDisconnectRef.current && !cancelledRef.current,
      {
        reconnect: () => startReconnectRef.current(),
        stop: function stop(decision) {
          if (switchRef.current && webrtcRef.current === wrapper) {
            // The switch may be the way out; stop only when it is refused.
            switchRef.current.onRefused = () => { if (webrtcRef.current === wrapper) stop(decision); };
            return;
          }
          stopReconnect();
          const message = iceFailureMessage(decision.cause, strings);
          // Same handoff the reconnect deadline takes: a macOS device may
          // still be reachable over VNC.
          const step = host.transports.vncSwitch && neverConnectedStopStep({
            remoteOs,
            deviceId: authRef.current?.deviceId,
            currentTransport: transportRef.current,
            userJustSwitchedAt: lastUserTransportChoiceAtRef.current,
          });
          if (step === 'handoff_to_vnc') {
            console.warn(`WebRTC never connected; handing off to VNC. ${iceFailureMessage(decision.cause, ENGLISH)}`);
            void switchTransportRef.current('vnc', 'auto', { message, docsUrl: decision.docsUrl });
            return;
          }
          mediaGate.detach();
          webrtcRef.current = null;
          wrapper.close();
          setStatus('error');
          setConnectedAt(null);
          setErrorMessage(message, { docsUrl: decision.docsUrl });
          onError(message);
        },
      },
    );
  }, [host, strings, stopReconnect, onError, remoteOs]);
  handlePeerFailedRef.current = handlePeerFailed;

  // #10421: the session is over for good — the agent said so on the control
  // channel (idle timeout, max length, revoked lease) or the server 401'd a
  // (re)connect. Stop the reconnect loop, suppress every auto-reconnect
  // trigger, and show the reason on a card that offers Close, not Retry.
  const enterSessionEnded = useCallback((reasonText: string) => {
    if (tornDownRef.current) return;
    userDisconnectRef.current = true;
    endRefusal();
    cancelSwitch();
    stopReconnect();
    mediaGate.detach();
    setErrorKind('session_ended');
    setStatus('error');
    setConnectedAt(null);
    const msg = sessionEndedCardMessage(reasonText, strings);
    setErrorMessage(msg);
    onError(msg);
  }, [strings, cancelSwitch, stopReconnect, onError]);
  enterSessionEndedRef.current = enterSessionEnded;

  // releaseAllKeys is defined after sendInputFn; use ref to break TDZ
  const releaseAllKeysRef = useRef<() => void>(() => {});

  // The outage reached its limit.
  const giveUpReconnect = useCallback((auth: AuthenticatedConnectionParams) => {
    stopReconnect();
    const seconds = RECONNECT_TIMEOUT_MS / 1000;
    // Auto-handoff to VNC on macOS when WebRTC reconnect times out
    if (host.transports.vncSwitch && shouldAutoHandoffToVnc({
      remoteOs,
      deviceId: auth.deviceId,
      currentTransport: transportRef.current,
      desktopState: null,
      userJustSwitchedAt: lastUserTransportChoiceAtRef.current,
    })) {
      void switchTransportRef.current('vnc', 'auto', { message: formatViewerString(strings.reconnectFailed, { seconds }) });
      return;
    }
    // Nothing that is still being set up may come up over the card.
    webrtcAttemptsRef.current.invalidate();
    wsAttemptRef.current += 1;
    vncAttemptRef.current += 1;
    reconnectInFlightRef.current = false;
    mediaGate.detach();
    const peer = webrtcRef.current;
    webrtcRef.current = null;
    peer?.close();
    setCredentialsPrompt(null);
    setStatus('disconnected');
    setConnectedAt(null);
    setErrorMessage(formatViewerString(strings.reconnectTimedOut, { seconds }), { timedOut: true });
  }, [host, strings, mediaGate, remoteOs, stopReconnect]);

  const attemptReconnect = useCallback(async () => {
    const auth = authRef.current;
    if (!auth || cancelledRef.current || userDisconnectRef.current) {
      stopReconnect();
      return;
    }
    if (switchingToRef.current !== null) {
      // A transport switch is in progress — skip this reconnect tick.
      // The switch will either install a new session or restore the previous.
      return;
    }

    // Check the limit, also while an attempt or its peer is still at work.
    const deadline = reconnectDeadlineRef.current;
    if (deadline) setReconnectSecondsLeft(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
    if (!deadline || Date.now() >= deadline) {
      // The person at the device is being asked: that wait has its own bound.
      if (deadline && approvalSinceRef.current !== null) return;
      // A session that never connected stops with a reason once its peer has
      // failed (#11838). Wait for that, but not without end.
      if (deadline && reconnectPeerRef.current && !iceBudgetRef.current.sessionConnected
        && Date.now() < deadline + RECONNECT_TIMEOUT_MS) return;
      giveUpReconnect(auth);
      return;
    }
    if (reconnectInFlightRef.current || reconnectPeerRef.current) return;
    const run = reconnectRunRef.current;
    const isOver = () => reconnectRunRef.current !== run || cancelledRef.current || userDisconnectRef.current;

    // Tear down old connections
    releaseAllKeysRef.current();
    mediaGate.detach();
    if (webrtcMouseMoveRafRef.current !== null) {
      cancelAnimationFrame(webrtcMouseMoveRafRef.current);
      webrtcMouseMoveRafRef.current = null;
    }
    webrtcMouseMovePendingRef.current = null;
    wsCleanupRef.current?.();
    wsCleanupRef.current = null;
    const oldRtc = webrtcRef.current;
    webrtcRef.current = null;

    reconnectInFlightRef.current = true;
    if (oldRtc) {
      // #10542: mark the reconnect with the API before closing the old peer.
      // The close makes the agent report a peer drop at once; with the mark in
      // place the API holds that report for this reconnect's offer instead of
      // ending the session under it. Bounded and best effort.
      await announceViewerReconnect(auth);
    }
    oldRtc?.close();
    if (isOver()) {
      // A newer outage may have an attempt of its own in flight by now.
      if (reconnectRunRef.current === run || !reconnectTimerRef.current) reconnectInFlightRef.current = false;
      return;
    }
    // Without a session id there is only a tunnel to come back to.
    const recordedTransport = transportRef.current ?? (auth.sessionId ? null : 'vnc');
    // No transport recorded — the drop beat the first successful connect. Default
    // to WebRTC, except on a WebView that has none: there WebSocket is the only
    // transport that can ever come back, and retrying WebRTC would burn the
    // entire 30s reconnect window on attempts that cannot succeed (issue #3410).
    const originalTransport: Transport = recordedTransport
      ?? (webrtcUsableRef.current || !host.transports.websocketFallback ? 'webrtc' : 'websocket');
    if (!recordedTransport) {
      console.warn(`Reconnect: transport ref was null, defaulting to ${originalTransport}`);
    }
    try {
      if (originalTransport === 'websocket') {
        // Original connection was WebSocket — reconnect with WS only
        const cleanup = await connectWebSocket(auth);
        if (cancelledRef.current || userDisconnectRef.current) {
          cleanup?.();
          return;
        }
        if (cleanup) {
          wsCleanupRef.current = cleanup;
          stopReconnect();
        }
      } else if (originalTransport === 'vnc') {
        // Original connection was VNC — tear down stale session/tunnel and re-establish
        if (!auth.deviceId) {
          stopReconnect();
          setStatus('disconnected');
          return;
        }
        vncSessionRef.current?.close();
        vncSessionRef.current = null;
        const burntTunnelId = activeVncTunnelIdRef.current;
        activeVncTunnelIdRef.current = null;
        if (cancelledRef.current || userDisconnectRef.current) {
          if (burntTunnelId) {
            void closeTunnel(burntTunnelId, { apiUrl: auth.apiUrl, accessToken: auth.accessToken });
          }
          return;
        }
        // Discards the spent tunnel/ticket first — the previous wsUrl carried a
        // one-time ticket and can never be replayed, whether the handshake was
        // refused or the session simply dropped.
        const tunnel = await retryVncTunnel(burntTunnelId, auth.deviceId, {
          apiUrl: auth.apiUrl,
          accessToken: auth.accessToken,
        });
        if (isOver()) {
          endUnusedTunnel(tunnel.wsUrl);
          return;
        }
        activeVncTunnelIdRef.current = tunnel.tunnelId;
        const ok = await connectVncTransport(tunnel);
        if (cancelledRef.current || userDisconnectRef.current) return;
        if (ok) stopReconnect();
        // If !ok, the next interval tick retries.
      } else {
        // Original connection was WebRTC (or unknown) — reconnect with WebRTC only
        approvalSinceRef.current = null;
        let webrtcOk: boolean;
        try {
          webrtcOk = await connectWebRTC(auth);
        } finally {
          // The time the device's user took to answer is not part of the outage.
          const askedAt = approvalSinceRef.current as number | null;
          approvalSinceRef.current = null;
          if (askedAt !== null && !isOver() && reconnectDeadlineRef.current) {
            reconnectDeadlineRef.current += Date.now() - askedAt;
          }
        }
        if (isOver()) return;

        // Answered, not connected: onConnected ends the outage, and a failure
        // of this peer starts the next attempt within the same limit.
        if (webrtcOk) reconnectPeerRef.current = webrtcRef.current;
        // If WebRTC fails, let the interval retry — don't fall back to WS
      }
    } catch (err) {
      // Also when a switch took over: the session this attempt was for is gone.
      if (tornDownRef.current || reconnectRunRef.current !== run) return;
      // Session ended/revoked server-side (401) — retrying the same sessionId
      // is futile. Stop the loop and surface a clear terminal state so the
      // operator knows to relaunch from the dashboard instead of seeing an
      // opaque error or the loop hammering the dead endpoint (Finding #5, C2).
      if (err instanceof SessionEndedError) {
        enterSessionEnded(sessionEndedReasonText(err, strings));
        reconnectInFlightRef.current = false;
        return;
      }
      // #15022: this viewer may not open a new tunnel, so no attempt can work.
      if (err instanceof TunnelRequestError && err.status === 401) {
        enterSessionEnded(strings[vncLoginRef.current ? VNC_LOGIN_REJECTED_TEXT[vncLoginRef.current] : 'endedVncClosed']);
        reconnectInFlightRef.current = false;
        return;
      }
      if (err instanceof AgentSessionError) {
        stopReconnect();
        let message = errorText(err, strings);
        // The relay has nothing to do with the user.
        if (bringBack.user && !(err instanceof RelayRequiredError)) {
          message = formatViewerString(strings.userNotReconnected, { name: remoteUserLabel(bringBack.user, strings), reason: message });
          setActiveSessionId(null);
        }
        setStatus('error');
        setConnectedAt(null);
        setErrorMessage(message);
        onError(message);
        reconnectInFlightRef.current = false;
        return;
      }
      console.warn('Reconnect attempt failed (will retry):', err);
    } finally {
      if (reconnectRunRef.current === run || !reconnectTimerRef.current) reconnectInFlightRef.current = false;
    }
  }, [host, strings, connectWebRTC, connectWebSocket, connectVncTransport, stopReconnect, giveUpReconnect, enterSessionEnded]);

  const startReconnect = useCallback(() => {
    if (!authRef.current || userDisconnectRef.current || tornDownRef.current) return;

    if (reconnectTimerRef.current) {
      // Already reconnecting. When it is this attempt's own peer that failed,
      // make the next offer, still within the limit of the same outage.
      if (reconnectPeerRef.current) {
        reconnectPeerRef.current = null;
        void attemptReconnect();
      }
      return;
    }

    setStatus('reconnecting');
    // Only a prompt of this outage's own attempts counts.
    approvalSinceRef.current = null;
    const deadline = Date.now() + RECONNECT_TIMEOUT_MS;
    reconnectDeadlineRef.current = deadline;
    setReconnectSecondsLeft(Math.ceil(RECONNECT_TIMEOUT_MS / 1000));

    // First attempt immediately
    void attemptReconnect();

    // Then retry every interval
    reconnectTimerRef.current = setInterval(() => {
      void attemptReconnect();
    }, RECONNECT_INTERVAL_MS);
  }, [attemptReconnect]);

  // Keep refs in sync so callbacks inside earlier useCallback closures use the latest version
  startReconnectRef.current = startReconnect;
  attemptReconnectRef.current = attemptReconnect;
  switchTransportRef.current = switchTransport;

  // ── Connection lifecycle ───────────────────────────────────────────

  useEffect(() => {
    // Per-invocation cancel flag. Using a local variable (not the shared ref)
    // ensures that when params change, the OLD connect() sees cancelled=true
    // even after the NEW effect body resets cancelledRef for its own connect().
    let cancelled = false;
    cancelledRef.current = false;
    webrtcFallbackAttemptedRef.current = false;
    // #11838: a new session, or this window reused for a new deep link.
    iceBudgetRef.current.newSession();
    cameToVncByItselfRef.current = false;
    wsSwitchedAwayRef.current = null;
    // What was said was about the session before.
    setPasteNotice(null);
    setInputNotice(null);
    clearWarnings();
    setEndQuestion(null);
    const linkedSessionId = params.mode === 'desktop' ? params.targetSessionId : undefined;
    bringBack.reset(linkedSessionId);
    failedSwitchRef.current = null;
    switchingSessionRef.current = false;
    setSwitchingSession(null);
    wasConnectedRef.current = false;
    setAwayUser(null);
    setSessions([]);
    setActiveSessionId(linkedSessionId ?? null);
    setBitrate(null);
    setQuality(60);
    setScale(1);
    setMaxFps(null);
    userDisconnectRef.current = false;
    // The operator cancelled, or the host tore it down: no fallback and no error card.
    const isCancelled = () => tornDownRef.current || userDisconnectRef.current;
    // #12129: a hang-up still in flight belongs to the previous session.
    sessionGenerationRef.current += 1;
    hangingUpRef.current = false;
    tornDownRef.current = false;
    setEndedReason(null);
    cancelSwitch();
    setSwitchNotice(null);
    vncLoginRef.current = null;
    reconnectInFlightRef.current = false;
    authRef.current = host.sessionEnd.track(null);
    wheelAccRef.current = DEFAULT_WHEEL_ACCUMULATOR;
    setCursorStreamActive(false);

    // Kill any stale reconnect timer from a previous session (e.g. when
    // App.tsx replaces params via a new deep link while reconnecting).
    stopReconnect();

    // Ensure any previous transport is fully torn down before connecting.
    releaseAllKeys();
    wsCleanupRef.current?.();
    wsCleanupRef.current = null;
    wsRef.current?.close();
    wsRef.current = null;
    // Null ref before close to prevent stale onconnectionstatechange handlers
    webrtcAttemptsRef.current.invalidate();
    const prevWebrtc = webrtcRef.current;
    webrtcRef.current = null;
    prevWebrtc?.close();

    setStatus('connecting');
    setTransportState(null);
    setHostname('');
    setConnectedAt(null);
    setErrorMessage(null);

    async function connectDesktop(auth: AuthenticatedConnectionParams) {
      // Try WebRTC first — unless this WebView has no WebRTC at all, in which
      // case skip straight to WebSocket rather than paying a doomed signalling
      // round trip on every connect and reconnect (issue #3410).
      const webrtcOk = webrtcUsableRef.current ? await connectWebRTC(auth) : false;
      // Cancelled: the cleanup below invalidated this run's WebRTC attempt,
      // so connectWebRTC already closed its own peer instead of installing
      // it. webrtcRef now belongs to the newer run — never touch it here
      // (#8947: closing it orphaned the newer run's live peer).
      if (cancelled || isCancelled()) return;
      // A switch took over meanwhile: this session is over, so no fallback for it.
      if (authRef.current?.sessionId !== auth.sessionId) return;

      if (!webrtcOk) {
        if (!host.transports.websocketFallback) {
          const usable = webrtcUsableRef.current;
          throw new ViewerTextError((s) => (usable ? s.webrtcOnlyFailed : s.webrtcOnlyUnsupported));
        }
        // Fall back to WebSocket
        const cleanup = await connectWebSocket(auth);
        if (cancelled) {
          cleanup?.();
          return;
        }
        wsCleanupRef.current = cleanup;
      }
    }

    async function connect() {
      // VNC deep link — exchange the short-lived connect code for credentials + tunnel info.
      if (params.mode === 'vnc') {
        const exchange = await exchangeVncConnectCode(params.apiUrl, params.code);
        if (cancelled) return;
        if (isCancelled()) {
          if (exchange) endUnusedTunnel(exchange.wsUrl);
          return;
        }
        if (!exchange) {
          setStatus('error');
          setErrorMessage(strings.vncConnectCodeInvalid);
          onError(strings.vncConnectCodeInvalid);
          return;
        }
        authRef.current = host.sessionEnd.track({
          sessionId: '',
          apiUrl: params.apiUrl,
          accessToken: exchange.accessToken,
          deviceId: exchange.deviceId,
        });
        setRemoteOs('macos'); // VNC is macOS-only for now
        activeVncTunnelIdRef.current = exchange.tunnelId;
        const ok = await connectVncTransport({
          tunnelId: exchange.tunnelId,
          wsUrl: exchange.wsUrl,
          clipboard: parseClipboardPolicy(exchange),
        });
        if (cancelled || isCancelled()) return;
        if (!ok) {
          // Viewer stays mounted on error; close the tunnel we own so it doesn't
          // linger on the server until idle-reaper TTL.
          if (activeVncTunnelIdRef.current) {
            endUnusedTunnel(exchange.wsUrl);
            activeVncTunnelIdRef.current = null;
          }
          setStatus('error');
          onError(strings.vncStartFailed);
        }
        return;
      }

      try {
        // Already exchanged by the page: connect directly. Adopted before the
        // first await, which is what lets a remount claim its session back.
        if ('auth' in params) {
          authRef.current = host.sessionEnd.track(params.auth);
          if (params.hostname) {
            setHostname(params.hostname);
            host.setTitle(params.hostname);
          }
          await connectDesktop(params.auth);
          return;
        }

        // Desktop connect-code flow.
        // Use the module-level dedupe wrapper so React strict-mode double-mount
        // (dev) doesn't fire a second POST against the now-consumed code.
        const exchange = await exchangeDesktopConnectCodeOnce(
          params.apiUrl,
          params.sessionId,
          params.connectCode
        );
        if (cancelled) return;
        if (isCancelled()) {
          // Cancelled before there was a token to end the session with.
          if (exchange?.accessToken) {
            void hangUpRef.current({ sessionId: params.sessionId, apiUrl: params.apiUrl, accessToken: exchange.accessToken });
          }
          return;
        }

        if (!exchange?.accessToken) {
          setStatus('error');
          setErrorMessage(strings.connectCodeInvalid);
          setConnectedAt(null);
          onError(strings.connectCodeInvalid);
          return;
        }

        const authParams: AuthenticatedConnectionParams = {
          sessionId: params.sessionId,  // narrowed: params.mode === 'desktop' guard above
          apiUrl: params.apiUrl,
          accessToken: exchange.accessToken,
          ...(params.deviceId ? { deviceId: params.deviceId } : {}),
        };
        authRef.current = host.sessionEnd.track(authParams);

        // Set hostname + OS from exchange response (available for all transports)
        if (exchange.hostname) {
          setHostname(exchange.hostname);
          host.setTitle(exchange.hostname);
        }
        if (exchange.osType) {
          setRemoteOs(exchange.osType);
        }

        await connectDesktop(authParams);
      } catch (err) {
        if (cancelled || isCancelled()) return;
        console.error('Remote desktop connect failed:', err);
        // A SessionEndedError on the initial connect means the session was
        // already ended/revoked — show the terminal message and don't let the
        // reconnect loop spin on a dead sessionId (Finding #5, C2).
        if (err instanceof SessionEndedError) {
          enterSessionEnded(sessionEndedReasonText(err, strings));
          return;
        }
        const msg = err instanceof Error ? errorText(err, strings) : strings.connectionFailed;
        setStatus('error');
        setErrorMessage(msg);
        setConnectedAt(null);
        onError(msg);
      }
    }

    connect();

    // FPS counter
    fpsIntervalRef.current = setInterval(() => {
      setFps(frameCountRef.current);
      frameCountRef.current = 0;
    }, 1000);

    return () => {
      cancelled = true;
      cancelledRef.current = true;
      cancelSwitch();
      // An in-flight connectWebRTC from this run must not install itself
      // after this cleanup has run (#8947).
      webrtcAttemptsRef.current.invalidate();
      stopReconnect();
      reconnectInFlightRef.current = false;

      // Takes the transports and ends the session; the rest finds nothing left.
      if (ownsTeardown) tearDownRef.current('unmount');

      // Best-effort: release keys before closing the transport.
      releaseAllKeys();

      if (webrtcMouseMoveRafRef.current !== null) {
        cancelAnimationFrame(webrtcMouseMoveRafRef.current);
        webrtcMouseMoveRafRef.current = null;
      }
      webrtcMouseMovePendingRef.current = null;

      clearInterval(fpsIntervalRef.current);
      wsCleanupRef.current?.();
      wsCleanupRef.current = null;
      // Null the ref BEFORE close() so the onconnectionstatechange guard
      // (webrtcRef.current !== session) catches any synchronous state
      // change events and prevents stale reconnect triggers.
      const oldWebrtc = webrtcRef.current;
      webrtcRef.current = null;
      oldWebrtc?.close();

      // Close VNC session and tunnel on unmount
      const oldVnc = vncSessionRef.current;
      vncSessionRef.current = null;
      oldVnc?.close();
      if (activeVncTunnelIdRef.current) {
        const tunnelId = activeVncTunnelIdRef.current;
        activeVncTunnelIdRef.current = null;
        const auth = authRef.current;
        if (auth) {
          void closeTunnel(tunnelId, { apiUrl: auth.apiUrl, accessToken: auth.accessToken });
        }
      }

      clipboardSyncRef.current?.close();
      clipboardSyncRef.current = null;

	      if (sessionRegisteredRef.current) {
	        sessionRegisteredRef.current = false;
	        host.unregisterSession('unmount');
	      }
	    };
	  }, [host, strings, connectWebRTC, connectWebSocket, connectVncTransport, onError, params, stopReconnect, cancelSwitch, enterSessionEnded]);

  // Mark a window as "session active" only when fully connected.
  // Pass session_id so Rust can detect duplicate deep links for the same session.
	  useEffect(() => {
	    if (status === 'connected' && !sessionRegisteredRef.current) {
	      sessionRegisteredRef.current = true;
	      if (params.mode === 'desktop') {
	        host.registerSession(params.sessionId);
	        if (params.deviceId) {
	          host.registerDevice(params.deviceId);
	        }
	      } else {
	        // VNC mode: register by deviceId so duplicate-link detection works.
	        host.registerDevice(params.deviceId, 'vnc');
	      }
	      return;
	    }
	    if (status !== 'connected' && status !== 'reconnecting' && sessionRegisteredRef.current) {
	      sessionRegisteredRef.current = false;
	      host.unregisterSession();
	    }
	  }, [
	    host,
	    status,
	    params.mode,
	    params.mode === 'desktop' ? params.sessionId : params.tunnelId,
	    params.deviceId,
	  ]);

  // #15057: the error card offers Retry only while the API still has the
  // session. Once it is over the card keeps its reason and says to start again.
  const watchesRetry = status === 'error' && errorKind === 'error'
    && (connection.kind !== 'authorized' || host.transports.vncSwitch);
  useEffect(() => {
    const auth = authRef.current;
    // A VNC connection has no desktop session to ask about.
    if (!watchesRetry || !auth?.sessionId || !auth.accessToken) return;
    return watchRetry(auth, () => {
      userDisconnectRef.current = true;
      setErrorKind('session_ended');
      setShownError((error) => ({ message: retryOverMessage(error?.message ?? null, strings), docsUrl: error?.docsUrl }));
    });
  }, [watchesRetry, strings]);

  // Revocation-lease renewal. A live session is peer-to-peer, so once the
  // answer arrives the server has no other way to reach this viewer: every 25s
  // we ask it to re-verify that this operator is still authorized for this
  // session. A definitive "no" (403/410) closes the connection here as well as
  // agent-side; an inconclusive answer rides the 90s grace window, so an API or
  // network blip cannot end a session.
  //
  // Runs for every desktop transport (WebRTC and the WebSocket fallback) —
  // both stream the screen and inject input, so both must be revokable.
  useEffect(() => {
    if (params.mode !== 'desktop') return;
    if (status !== 'connected') return;
    const auth = authRef.current;
    if (!auth?.sessionId || !auth.accessToken) return;

    const endSession = (message: string) => {
      userDisconnectRef.current = true; // no auto-reconnect onto a dead session
      webrtcAttemptsRef.current.invalidate();
      const prevRtc = webrtcRef.current;
      webrtcRef.current = null;
      prevRtc?.close();
      wsCleanupRef.current?.();
      wsCleanupRef.current = null;
      // Terminal: Retry would only replay the revoked session (#10421).
      enterSessionEnded(message);
    };

    return startRevocationLeaseRenewal(
      {
        apiUrl: auth.apiUrl,
        sessionId: auth.sessionId,
        accessToken: auth.accessToken,
      },
      {
        onRevoked: (reason) => endSession(sessionEndingText({ reason: 'revoked', detail: reason }, strings)),
        onLost: () => endSession(strings.endedLeaseLost),
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, params.mode, enterSessionEnded, strings]);

  // Count WebRTC video frames for the FPS readout. See lib/frameCounter.ts
  // for the rVFC-with-watchdog-fallback strategy: some WebViews (notably
  // WKWebView on macOS) expose requestVideoFrameCallback but never invoke it
  // for a WebRTC MediaStream, which otherwise left this reading a permanent
  // 0 FPS while the picture was visibly updating (issue #5292).
  useEffect(() => {
    if (transport !== 'webrtc') return;
    const videoEl = videoRef.current;
    if (!videoEl) return;

    const counter = startFrameCounter({
      video: videoEl,
      onFrame: () => { frameCountRef.current++; },
      log: (message) => console.debug('[DesktopViewer]', message),
    });
    return () => counter.stop();
  }, [transport]);

  // Request a keyframe when the viewer window/tab regains focus so the
  // picture is immediately sharp (avoids stale/artifact-y decoded frames).
  useEffect(() => {
    if (transport !== 'webrtc') return;
    const onFocus = () => {
      const ch = webrtcRef.current?.controlChannel;
      if (ch && ch.readyState === 'open') {
        ch.send(JSON.stringify({ type: 'request_keyframe' }));
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') onFocus();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [transport]);

  // WebRTC stats polling — reports ICE candidate pair, RTT, jitter, and packet
  // loss every second. Sends stats to the agent via the control channel so they
  // ship through the agent's log pipeline AND drive the agent's adaptive
  // bitrate controller (its only input — if these stop, bitrate freezes).
  // The reporter re-reads webrtcRef on every tick so it follows auto-reconnects
  // to the new PeerConnection instead of polling the dead one (see
  // lib/statsReporter.ts).
  useEffect(() => {
    if (transport !== 'webrtc') return;
    const stop = createStatsReporter({
      getConnection: () => webrtcRef.current,
      log: (summary) => console.log(`[WebRTC stats] ${summary}`),
      onSample: (sample) => {
        if (statsOverlayRef.current) setStatsSample(sample);
      },
    });
    return stop;
  }, [transport]);

  // Keyboard Lock (K9, #8241): in fullscreen, Alt-Tab / Win / Esc go to the
  // remote where the webview supports it (WebView2); a no-op elsewhere.
  useEffect(() => {
    const keyboardLock = keyboardLockRef.current;
    if (!keyboardLock) return;
    const sync = (focused = document.hasFocus()) => keyboardLock.sync(shouldLockKeyboard({
      fullscreen: fullscreen.active(),
      focused,
      connected: status === 'connected',
      viewOnly,
    }));
    const onChange = () => sync();
    const onBlur = () => {
      sync(false);
      keyboardLock.noteModifiers(null);
    };
    const onInput = (event: KeyboardEvent | PointerEvent) => keyboardLock.noteModifiers(event);
    sync();
    const unsubscribe = fullscreen.subscribe(onChange);
    window.addEventListener('keydown', onInput, true);
    window.addEventListener('keyup', onInput, true);
    window.addEventListener('pointerdown', onInput, true);
    window.addEventListener('focus', onChange);
    window.addEventListener('blur', onBlur);
    return () => {
      unsubscribe();
      window.removeEventListener('keydown', onInput, true);
      window.removeEventListener('keyup', onInput, true);
      window.removeEventListener('pointerdown', onInput, true);
      window.removeEventListener('focus', onChange);
      window.removeEventListener('blur', onBlur);
    };
  }, [status, viewOnly, fullscreen]);

  useEffect(() => () => { keyboardLockRef.current?.release(); }, []);

  useEffect(() => () => fullscreen.leave(), [fullscreen]);

  // The browser says how to leave the page's full screen. For the window nobody
  // does, and Esc goes to the remote. noVNC takes every key, the shortcut too,
  // and without a transport nothing listens: there only the button leaves it.
  const shortcutReachesUs = transport === 'webrtc' || transport === 'websocket';
  useEffect(() => {
    if (fullscreen.form !== 'window' || !isFullscreen) return;
    const text = shortcutReachesUs
      ? formatViewerString(stringsRef.current.fullscreenExitShortcut, { shortcut: shortcutLabel('F', VIEWER_OS, stringsRef.current) })
      : stringsRef.current.fullscreenExitButton;
    setStatusNotice(text);
    return () => setStatusNotice((shown) => (shown === text ? null : shown));
  }, [fullscreen, isFullscreen, shortcutReachesUs]);

  // requestMonitor is defined with the toolbar's handlers; ref breaks the TDZ.
  const requestMonitorRef = useRef<(index: number) => void>(() => {});

  // Request monitor list and listen for control channel responses (WebRTC only)
	  useEffect(() => {
	    if (transport !== 'webrtc') return;
	    const ch = webrtcRef.current?.controlChannel;
	    if (!ch) return;

    let answerTimer: ReturnType<typeof setTimeout> | undefined;
    const onOpen = () => {
      for (const message of bringBack.webrtcMessages()) ch.send(JSON.stringify(message));
      answerTimer = setTimeout(() => {
        const missing = bringBack.timeIsUp();
        if (missing.user) showUser();
        if (missing.monitor) warn('monitor', stringsRef.current.monitorNotRestored);
      }, BRING_BACK_LIMIT_MS);
      ch.send(JSON.stringify({ type: 'list_monitors' }));
	      ch.send(JSON.stringify({ type: 'list_sessions' }));
	      // Ask what this agent can do with pasted text. An agent that predates
	      // type_text has no case for this and no default branch, so it simply
	      // never answers and Paste Text keeps its old behaviour.
	      inputCapabilitiesRef.current.arm();
	      syncInputCaps();
	      ch.send(JSON.stringify({ type: 'input_capabilities' }));
	    };
    // This listener outlives its session until React runs the cleanup below; the
    // display picker must not take a late message from the old channel (#15083).
    const isCurrentChannel = () => webrtcRef.current?.controlChannel === ch;
    const onMessage = (e: MessageEvent) => {
      try {
        const msg = JSON.parse(e.data);
        switch (msg.type) {
          case 'monitors':
            if (Array.isArray(msg.monitors) && isCurrentChannel()) {
              setMonitors(msg.monitors);
              const chosen = bringBack.onMonitors(msg.monitors);
              if (chosen === 'gone') warn('monitor', stringsRef.current.monitorGone);
              else if (chosen !== null) requestMonitorRef.current(chosen);
            }
            break;
          case 'sessions':
            if (Array.isArray(msg.sessions) && isCurrentChannel()) {
              setSessions(msg.sessions);
              if (bringBack.onSessions(msg.sessions)) showUser();
            }
            break;
          case 'monitor_switched':
            if (isCurrentChannel()) {
              setActiveMonitor(msg.index ?? 0);
              const answer = bringBack.onMonitorSwitched(msg);
              if (answer === 'restored') dismissWarning('monitor');
              else if (answer === 'refused') warn('monitor', stringsRef.current.monitorNotRestored);
            }
            // Before the new epochs: what is held is released under the old ones.
            if (host.media && isCurrentChannel()) mediaGate.onMonitorSwitched(msg);
            // Carries the new geometry epoch (and reset epoch) for input.
            reliableInput.onControlMessage(msg);
            // A resolution change holds pointer input until the new size
            // is on screen (#11754).
            geometryHold.onControlMessage(msg, performance.now());
            // The answer to a switch is part of the same hold.
            if (lineRef.current === 'clickWaitsForPicture' && !mediaGate.isSwitching()) startHold();
            // Request a keyframe so the browser decoder gets a fresh IDR
            // with the new resolution's SPS/PPS immediately.
            ch.send(JSON.stringify({ type: 'request_keyframe' }));
            break;
          case 'sas_result':
            if (!msg.ok) {
              console.warn('SAS failed:', msg.error);
              sayLost('sasFailed');
            }
            if (msg.ok && msg.verificationSupported && !msg.verified) {
              console.warn('SAS request was sent but secure-desktop transition was not observed');
            }
            break;
          case 'lock_result':
            if (!msg.ok) {
              console.warn('Lock workstation failed:', msg.error);
              warn('lock', stringsRef.current.lockFailed);
            }
            break;
          case 'block_local_input_result': {
            const result = parseBlockLocalInputResult(msg);
            if (!result) break;
            if (blockLocalInputTimerRef.current !== null) {
              clearTimeout(blockLocalInputTimerRef.current);
              blockLocalInputTimerRef.current = null;
            }
            setBlockLocalInput(state => applyBlockLocalInputResult(state, result, stringsRef.current));
            if (isCurrentChannel()) bringBack.onBlock(result.blocked);
            if (result.blocked) dismissWarning('block');
            break;
          }
          // #10421: the agent is about to stop this session on purpose. Go
          // terminal now, so the peer drop that follows is not mistaken for a
          // network blip and fed to the reconnect loop.
          case 'session_ending': {
            const notice = parseSessionEndingMessage(msg);
            if (notice) enterSessionEnded(sessionEndingText(notice, stringsRef.current));
            break;
          }
          case 'input_capabilities':
            inputCapabilitiesRef.current.apply(msg);
            reliableInput.onCapabilities(inputCapabilitiesRef.current.snapshot());
            syncInputCaps();
            break;
          // The agent released all held input and moved to a new reset epoch.
          case 'input_epoch':
            reliableInput.onControlMessage(msg);
            break;
          // Sent only when a paste did NOT fully land. The progress indicator
          // completes on send, not on delivery, so without this the operator
          // could not tell a dropped paste from a successful one.
          case 'type_text_result':
            if (msg.ok === false) warnAboutPaste(pasteFailureMessage(msg, stringsRef.current));
            break;
          // Agent's live WebRTC control-channel event uses `'loginwindow'` (no underscore).
          // The persisted DesktopAccessMode enum uses `'login_window'` (with underscore).
          // Do NOT unify without updating both producers. See:
          //   - agent/internal/remote/desktop/desktop_state_broadcast.go (event)
          //   - packages/shared/src/types/index.ts (DesktopAccessMode)
          case 'desktop_state':
            setDesktopState({ state: msg.state ?? null, username: msg.username ?? null });
            if (
              msg.state === 'loginwindow' &&
              host.transports.vncSwitch &&
              shouldAutoHandoffToVnc({
                remoteOs,
                deviceId: authRef.current?.deviceId,
                currentTransport: transportRef.current,
                desktopState: 'loginwindow',
                userJustSwitchedAt: lastUserTransportChoiceAtRef.current,
              })
            ) {
              // #15058: a drop of the old peer, before or after this message,
              // waits for the switch: a grant ends its outage, a refusal goes on
              // with it. So nothing is stopped here.
              void switchTransportRef.current?.('vnc', 'auto');
            }
            break;
        }
      } catch (err) {
        console.warn('Failed to parse control message:', err);
      }
    };

    if (ch.readyState === 'open') {
      onOpen();
    }
    ch.addEventListener('open', onOpen);
    ch.addEventListener('message', onMessage);

    const sessionPollInterval = setInterval(() => {
      if (ch.readyState === 'open') {
        ch.send(JSON.stringify({ type: 'list_sessions' }));
      }
    }, 30_000);

	    return () => {
	      clearTimeout(answerTimer);
	      ch.removeEventListener('open', onOpen);
	      ch.removeEventListener('message', onMessage);
	      clearInterval(sessionPollInterval);
	      // The agent releases a local-input block when its session ends; a new
	      // control channel starts from off until the agent says otherwise.
	      if (blockLocalInputTimerRef.current !== null) {
	        clearTimeout(blockLocalInputTimerRef.current);
	        blockLocalInputTimerRef.current = null;
	      }
	      setBlockLocalInput(INITIAL_BLOCK_LOCAL_INPUT);
	      // This control channel is gone; the next one re-runs the handshake.
	      // Release anything waiting on the old answer so a paste can't hang.
	      inputCapabilitiesRef.current.release();
	      reliableInput.detach();
	      syncInputCaps();
	    };
	    // webrtcEpoch: re-attach to the NEW control channel after an
	    // auto-reconnect — without it this stays bound to the dead channel and
	    // monitor list / sessions / desktop_state silently stop updating.
	  }, [transport, webrtcEpoch, host, mediaGate]);

  // Keep agent cursor streaming in sync with the local Remote Cursor toggle.
  useEffect(() => {
    if (transport !== 'webrtc') return;
    const ch = webrtcRef.current?.controlChannel;
    if (!ch) return;
    const syncCursorStream = () => {
      if (ch.readyState !== 'open') return;
      ch.send(JSON.stringify({ type: 'set_cursor_stream', value: showRemoteCursor ? 1 : 0 }));
    };
    syncCursorStream();
    ch.addEventListener('open', syncCursorStream);
    return () => {
      ch.removeEventListener('open', syncCursorStream);
    };
    // webrtcEpoch: re-sync on the NEW channel after an auto-reconnect.
  }, [showRemoteCursor, transport, webrtcEpoch]);

  // ── Desktop-access polling (VNC + macOS only) ──────────────────────
  // While connected via VNC, poll every 2s to check if WebRTC has become
  // available again (e.g. user logged back in). Surfaces to toolbar via
  // webRTCAvailable + remoteUserName state, and auto-hands off to WebRTC
  // the first time the mode transitions to `user_session`. 2s is fast
  // enough for the handoff to feel prompt while still cheap for the API.
  useEffect(() => {
    if (transport !== 'vnc' || remoteOs !== 'macos' || status !== 'connected') return;
    const auth = authRef.current;
    if (!auth?.deviceId) return;

    let cancelled = false;
    const deviceId = auth.deviceId;
    // Tracked locally so a fresh VNC session always starts with "unknown"
    // previous mode — a user who logged in before opening the viewer still
    // triggers the auto-switch on the first successful poll. Not after the
    // viewer changed to VNC by itself: that answer can be older than the change.
    let previousMode: 'user_session' | 'login_window' | 'unavailable' | null = null;

    const pollOnce = async () => {
      const result = await pollDesktopAccess(deviceId, { apiUrl: auth.apiUrl, accessToken: auth.accessToken });
      if (cancelled) return;
      if (!result.ok) {
        if (result.reason === 'unauthorized') {
          // Token has expired or been revoked mid-session — stop polling; the user
          // will need to reconnect. Don't flip webRTCAvailable; leave the last
          // known state so the pill doesn't flicker.
          console.warn('pollDesktopAccess: authorization failed — stopping poll');
          clearInterval(interval);
          cancelled = true;
        }
        // For 'network' and 'error', silently keep trying on the next tick.
        return;
      }
      const mode = result.poll.mode;
      setWebRTCAvailable(mode === 'user_session');
      setRemoteUserName(result.poll.username);

      // Capability first, so a WebRTC-less WebView never proposes the handoff
      // at all. `shouldAutoHandoffToWebRTC` already latches on previousMode, so
      // this saves a stray backstop log per login transition rather than one
      // per 2s tick — but it keeps the decision where the other gates live
      // instead of relying on the backstop to clean up (issue #3410).
      // Not after a given-up WebRTC connection handed off to VNC (#11838, #14990).
      if (webrtcUsableRef.current && iceBudgetRef.current.autoWebRTCHandoffAllowed && shouldAutoHandoffToWebRTC({
        remoteOs,
        deviceId,
        currentTransport: transportRef.current,
        userJustSwitchedAt: lastUserTransportChoiceAtRef.current,
        previousMode,
        currentMode: mode,
        cameToVncByItself: cameToVncByItselfRef.current,
      })) {
        void switchTransportRef.current?.('webrtc', 'auto');
      }
      previousMode = mode;
    };

    void pollOnce();
    const interval = setInterval(pollOnce, 2000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [transport, remoteOs, status]);

  // ── Frame rendering (WebSocket JPEG path) ──────────────────────────

  const processJpegFrames = useCallback(async () => {
    if (jpegDecodeInFlightRef.current) return;
    jpegDecodeInFlightRef.current = true;

    try {
      while (true) {
        const data = jpegPendingFrameRef.current;
        jpegPendingFrameRef.current = null;
        if (!data) break;

        const blob = new Blob([data], { type: 'image/jpeg' });
        let bitmap: ImageBitmap;
        try {
          bitmap = await createImageBitmap(blob);
        } catch (err) {
          console.warn('JPEG frame decode failed, skipping corrupted frame:', err);
          continue;
        }

        const canvas = canvasRef.current;
        if (!canvas) {
          bitmap.close();
          continue;
        }

        const ctx = canvas.getContext('2d');
        if (!ctx) {
          bitmap.close();
          continue;
        }

        remoteScreenRef.current.width = bitmap.width;
        remoteScreenRef.current.height = bitmap.height;

        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
        }

        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        frameCountRef.current++;
        setCanvasFrameReady(true);
      }
    } finally {
      jpegDecodeInFlightRef.current = false;

      // If a frame arrived right as we finished, kick the loop again.
      if (jpegPendingFrameRef.current) {
        Promise.resolve().then(() => { void processJpegFrames(); });
      }
    }
  }, []);

  const renderFrame = useCallback((data: ArrayBuffer) => {
    // Overwrite any pending frame; we only care about the latest.
    jpegPendingFrameRef.current = data;
    if (!jpegDecodeInFlightRef.current) {
      void processJpegFrames();
    }
  }, [processJpegFrames]);
  // Keep the ref in sync so connectWebSocket (defined earlier) always calls the latest version.
  renderFrameRef.current = renderFrame;

  // Map browser pixel coordinates to remote screen coordinates.
  const scaleCoordsFn = useCallback((clientX: number, clientY: number) => {
    if (transport === 'webrtc') {
      const videoEl = videoRef.current;
      if (!videoEl) return { x: 0, y: 0 };
      return scaleVideoCoords(clientX, clientY, videoEl);
    }

    // WebSocket canvas path
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };

    // Clamped: pointer capture delivers moves from outside the canvas mid-drag.
    return scaleCanvasCoords(clientX, clientY, canvas.getBoundingClientRect(), canvas.width, canvas.height, scale);
  }, [scale, transport]);

  // ── Input: keyboard mode (W06, #8242) ──────────────────────────────

  const keyboardSupport = keyboardModeSupport({
    transport,
    keyCodes: inputCaps.keyCodes,
    typeText: inputCaps.typeText,
  });
  const effectiveMode = effectiveKeyboardMode(keyboardMode, keyboardSupport);
  // IME / dead-key capture: "Type what I see" on a session that can carry type_text.
  const captureEnabled = effectiveMode === 'text' && keyboardSupport.composition;
  effectiveKeyboardModeRef.current = effectiveMode;
  captureEnabledRef.current = captureEnabled;

  // ── Input: send event ──────────────────────────────────────────────

  // The live input channel's send, with any stranded releases flushed first,
  // or null when no channel is open.
  const getInputSender = useCallback((): ((event: Record<string, unknown>) => void) | null => {
    if (inputBlocked()) return null;
    let send: ((event: Record<string, unknown>) => void) | null = null;
    if (transportRef.current === 'webrtc') {
      const lossy = webrtcRef.current?.inputChannel;
      // The router picks input or input-r; against an agent without
      // reliableInput it sends exactly what was sent before, on input.
      // View-only is checked here, before the router assigns a seq, so a
      // suppressed event never consumes one (on input or input-r).
      if (lossy && lossy.readyState === 'open') send = (event) => {
        if (suppressedByViewOnly(event, viewOnlyRef.current)) return;
        reliableInput.send(event);
      };
    } else {
      const wsSession = wsRef.current;
      if (wsSession) send = (event) => {
        if (suppressedByViewOnly(event, viewOnlyRef.current)) return;
        wsSession.inputChannel.send(JSON.stringify(event));
      };
    }
    if (!send) return null;
    const stranded = strandedReleasesRef.current;
    if (stranded) {
      strandedReleasesRef.current = null;
      if (stranded.destination === inputDestinationRef.current) {
        for (const ev of stranded.events) send(ev);
      }
    }
    return send;
  }, [reliableInput, inputBlocked]);
  getInputSenderRef.current = getInputSender;

  const sendInputFn = useCallback((event: Record<string, unknown>): boolean => {
    // Not delivered, but not a fault either: no "connection down" notice.
    if (suppressedByViewOnly(event, viewOnlyRef.current)) return false;
    if (inputBlocked()) return false;
    // A WebSocket that has closed takes nothing, also before its close is reported.
    const closed = transportRef.current === 'websocket' && wsRef.current?.inputChannel.readyState === 'closed';
    const send = closed ? null : getInputSender();
    if (!send) {
      // Pointer motion, a wheel step and the release of a key are disposable; a
      // dropped click or keystroke is not, and the operator should know it went nowhere.
      if (event.type !== 'mouse_move' && event.type !== 'mouse_scroll' && event.type !== 'key_up') {
        setInputNotice(strings.inputNotDelivered);
      }
      return false;
    }
    send(event);
    if (countsAsOperatorInput(event)) lastRemoteInputAtRef.current = Date.now();
    return true;
  }, [getInputSender, inputBlocked, strings]);

  // Alt goes down on the remote just before the event that needs it.
  const pressAlt = useCallback((keyDown: Record<string, unknown> | null) => {
    if (!keyDown) return;
    pressedKeysRef.current.add('alt');
    maybeReleasedRef.current.delete('alt');
    sendInputFn(keyDown);
  }, [sendInputFn]);

  // Composed text (IME commit, dead-key result) as type_text on the reliable
  // control channel, chunked like Paste Text. Not on the input sender, so
  // view-only is checked here. Never logged.
  const sendComposedText = useCallback((text: string) => {
    if (viewOnlyRef.current) return;
    if (inputBlocked()) {
      sayHeld(heldText());
      return;
    }
    const control = transportRef.current === 'webrtc' ? webrtcRef.current?.controlChannel : undefined;
    const delivered = deliverComposedText(
      text,
      control && control.readyState === 'open' ? (json: string) => control.send(json) : null,
    );
    if (!delivered) setInputNotice(strings.typedTextNotDelivered);
  }, [inputBlocked, strings]);
  sendComposedTextRef.current = sendComposedText;

  // Releases every key and mouse button the remote believes is held. Called
  // when focus leaves the session, on reconnect, session switch, disconnect and
  // unmount: a key released while the viewer is not listening never produces a
  // key_up, so the remote would keep it down.
  const releaseAllKeys = useCallback(() => {
    const releases: Array<Record<string, unknown>> = [];
    const withCodes = reliableInput.extended().keyCodes;
    for (const key of pressedKeysRef.current) {
      const code = withCodes ? heldCodeByKeyRef.current.get(key) : undefined;
      releases.push(code ? { type: 'key_up', key, code } : { type: 'key_up', key });
    }
    const at = lastPointerRef.current;
    if (at) {
      for (const button of pressedButtonsRef.current) {
        releases.push({ type: 'mouse_up', x: at.x, y: at.y, button });
      }
    }
    pressedKeysRef.current.clear();
    maybeReleasedRef.current.clear();
    optionHold.clear();
    heldKeyNameByCodeRef.current.clear();
    heldCodeByKeyRef.current.clear();
    pressedButtonsRef.current.clear();
    if (releases.length === 0) {
      // Reliable input: ask the agent to release anything it still holds
      // (no-op otherwise). Same at the end of the releases below.
      if (inputBlocked()) return;
      reliableInput.resetHeld();
      return;
    }
    const send = getInputSender();
    if (send) {
      for (const ev of releases) send(ev);
      reliableInput.resetHeld();
      return;
    }
    const destination = inputDestinationRef.current;
    const prior = strandedReleasesRef.current;
    strandedReleasesRef.current = {
      destination,
      events: prior?.destination === destination ? [...prior.events, ...releases] : releases,
    };
  }, [getInputSender, reliableInput, inputBlocked]);
  releaseAllKeysRef.current = releaseAllKeys;
  // Input closes for a new track: nothing held, half typed or queued may pass to it.
  dropPendingInputRef.current = () => {
    releaseAllKeys();
    composition.reset();
    webrtcMouseMovePendingRef.current = null;
    pasteCancelRef.current = true;
    inputClosuresRef.current += 1;
    startHold();
  };

  // "Release stuck keys" (toolbar and shortcut). releaseAllKeys only covers
  // what this viewer believes is held, and its agent-side reset is sequenced
  // input only; a key the bookkeeping lost stays down (#9595). An agent that
  // takes release_held_input releases everything it holds and clears OS
  // modifier state, so the viewer just forgets its own: key_ups sent on
  // `input` could land after the release on `control` as stray key-ups.
  const handleReleaseStuckKeys = useCallback(() => {
    if (inputBlocked()) {
      showHeldLine();
      return;
    }
    const control = transportRef.current === 'webrtc' ? webrtcRef.current?.controlChannel : undefined;
    if (viewOnlyRef.current || !inputCapabilitiesRef.current.snapshot().releaseHeldOnRequest
      || !control || control.readyState !== 'open') {
      releaseAllKeys();
      // releaseAllKeys strands its key_ups when the input channel is down;
      // say so rather than reporting a release that has not happened.
      setInputNotice(getInputSender()
        ? strings.keysReleased
        : strings.keysReleaseQueued);
      return;
    }
    // Send first, forget second: a send that throws (the channel closing
    // between the readyState check and here) must not leave this viewer
    // believing nothing is held while the remote still holds keys.
    try {
      control.send(JSON.stringify({ type: 'release_held_input' }));
    } catch (err) {
      console.warn('Release stuck keys request failed:', err);
      releaseAllKeys();
      setInputNotice(strings.keysReleasedLocally);
      return;
    }
    pressedKeysRef.current.clear();
    maybeReleasedRef.current.clear();
    optionHold.clear();
    heldKeyNameByCodeRef.current.clear();
    heldCodeByKeyRef.current.clear();
    pressedButtonsRef.current.clear();
    // Fire-and-forget: the agent sends no ack, so this reports the request.
    setInputNotice(strings.keysReleaseRequested);
  }, [releaseAllKeys, getInputSender, inputBlocked, strings]);

  // A new session's channel may open with releases still stranded from the
  // last one; send them as soon as it can carry them rather than waiting for
  // the next input event. 'connected' can precede the input channel opening.
  useEffect(() => {
    if (status !== 'connected' || !strandedReleasesRef.current) return;
    if (getInputSender()) return;
    const ch = transport === 'webrtc' ? webrtcRef.current?.inputChannel : null;
    if (!ch) return;
    const onOpen = () => { getInputSender(); };
    ch.addEventListener('open', onOpen, { once: true });
    return () => ch.removeEventListener('open', onOpen);
  }, [status, transport, getInputSender]);

  // Focus leaving the window (Alt-Tab, Cmd-Tab, minimise) means key-ups for
  // anything held will be delivered elsewhere. Release now (gotcha K1).
  useEffect(() => {
    const onWindowBlur = () => releaseAllKeysRef.current();
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') releaseAllKeysRef.current();
    };
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  useEffect(() => {
    if (!statusNotice) return;
    const timer = setTimeout(() => setStatusNotice(null), noticeTimeMs(statusNotice));
    return () => clearTimeout(timer);
  }, [statusNotice]);

  // A block-input failure is shown like any other input notice, and expires.
  useEffect(() => {
    if (blockLocalInput.error) setInputNotice(blockLocalInput.error);
  }, [blockLocalInput.error]);

  // #11754: true while the video still shows the size from before an announced
  // resolution change. Pointer coordinates are mapped from the decoded size, so
  // a move, press or scroll now would land in the wrong place on the remote.
  const pointerHeldForGeometry = useCallback(() => {
    if (transport !== 'webrtc') return false;
    const videoEl = videoRef.current;
    return !!videoEl && geometryHold.shouldHold(videoEl.videoWidth, videoEl.videoHeight, performance.now());
  }, [transport, geometryHold]);

  const flushWebRTCMouseMove = useCallback(() => {
    webrtcMouseMoveRafRef.current = null;
    const pending = webrtcMouseMovePendingRef.current;
    if (!pending) return;

    const session = webrtcRef.current;
    if (!session) return;
    const ch = session.inputChannel;
    if (!ch || ch.readyState !== 'open') return;

    const maxBuffered = 512 * 1024;
    if (ch.bufferedAmount > maxBuffered) return; // wait for bufferedamountlow

    // Stranded releases must reach the remote before any new motion.
    if (strandedReleasesRef.current) getInputSender();

    webrtcMouseMovePendingRef.current = null;
    if (viewOnlyRef.current) return;
    if (inputBlocked()) return;
    if (pointerHeldForGeometry()) return;
    reliableInput.send({ type: 'mouse_move', x: pending.x, y: pending.y });
  }, [getInputSender, reliableInput, pointerHeldForGeometry, inputBlocked]);

  // Native wheel handler to enable preventDefault on non-passive listener
  useEffect(() => {
    if (!transport) return;
    const el = transport === 'webrtc' ? videoRef.current : canvasRef.current;
    if (!el) return;

    function onWheel(event: Event) {
      // View-only: leave the wheel to the page, which scrolls the view at 100%.
      if (viewOnlyRef.current) return;
      const e = event as WheelEvent;
      e.preventDefault();
      if (inputBlocked()) return;
      const r = wheelDeltaToSteps(wheelAccRef.current, e.deltaY, e.deltaMode);
      wheelAccRef.current = r.acc;
      // Horizontal wheel only for an agent that injects it (W2c); otherwise
      // deltaX is dropped here, as it always was. Positive = right.
      let stepsX = 0;
      if (reliableInput.extended().horizontalWheel) {
        const rx = wheelDeltaToSteps(wheelAccXRef.current, e.deltaX, e.deltaMode);
        wheelAccXRef.current = rx.acc;
        stepsX = rx.steps;
      }
      if (r.steps === 0 && stepsX === 0) return;
      if (pointerHeldForGeometry()) return;
      const { x, y } = scaleCoordsFn(e.clientX, e.clientY);
      pressAlt(optionHold.take());
      sendInputFn(stepsX !== 0
        ? { type: 'mouse_scroll', x, y, delta: r.steps, deltaX: stepsX }
        : { type: 'mouse_scroll', x, y, delta: r.steps });
    }

    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [transport, scaleCoordsFn, sendInputFn, pressAlt, optionHold, reliableInput, pointerHeldForGeometry, inputBlocked]);

  // ── Input: mouse handlers ──────────────────────────────────────────

  const handleMouseMove = useCallback((e: React.MouseEvent) => {
    if (viewOnlyRef.current) return;
    if (inputBlocked()) return;
    const { x, y } = scaleCoordsFn(e.clientX, e.clientY);
    lastPointerRef.current = { x, y };
    if (transport === 'webrtc') {
      webrtcMouseMovePendingRef.current = { x, y };
      if (webrtcMouseMoveRafRef.current === null) {
        webrtcMouseMoveRafRef.current = requestAnimationFrame(flushWebRTCMouseMove);
      }
      return;
    }
    sendInputFn({ type: 'mouse_move', x, y });
  }, [flushWebRTCMouseMove, scaleCoordsFn, sendInputFn, transport, inputBlocked]);

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    // preventDefault on mousedown suppresses the browser's default focus behavior,
    // so explicitly re-focus the video/canvas to ensure keyboard events are captured
    // (or the composition input, while IME capture is on).
    focusKeyboardTarget(e.currentTarget as HTMLElement);
    if (viewOnlyRef.current) return;
    if (inputBlocked()) {
      sayHeld(heldText());
      return;
    }
    // Back/forward only for an agent that injects them (W2c); otherwise they
    // are dropped (they used to arrive as a left click).
    const button = mouseButtonName(e.button, { extraButtons: reliableInput.extended().extraButtons });
    if (!button) {
      saySmall('mouseButtonNotSent');
      return;
    }
    // #11754: a press mapped against the old size would land in the wrong
    // place. Drop it (and the pending move); its release then finds no pressed
    // button and is not sent either.
    if (pointerHeldForGeometry()) {
      webrtcMouseMovePendingRef.current = null;
      sayHeld('clickWaitsForPicture');
      return;
    }
    // Flush any pending RAF mouse_move so the cursor is at the correct
    // position when the button press fires (consistent with mouseup).
    if (webrtcMouseMoveRafRef.current !== null) {
      cancelAnimationFrame(webrtcMouseMoveRafRef.current);
      webrtcMouseMoveRafRef.current = null;
    }
    const pending = webrtcMouseMovePendingRef.current;
    if (pending) {
      webrtcMouseMovePendingRef.current = null;
      sendInputFn({ type: 'mouse_move', x: pending.x, y: pending.y });
    }
    const { x, y } = scaleCoordsFn(e.clientX, e.clientY);
    lastPointerRef.current = { x, y };
    pressedButtonsRef.current.add(button);
    pressAlt(optionHold.take());
    sendInputFn({ type: 'mouse_down', x, y, button });
  }, [scaleCoordsFn, sendInputFn, pressAlt, optionHold, reliableInput, focusKeyboardTarget, pointerHeldForGeometry, inputBlocked]);

  const handleMouseUp = useCallback((e: React.MouseEvent) => {
    if (viewOnlyRef.current) return;
    if (inputBlocked()) return;
    const button = mouseButtonName(e.button, { extraButtons: reliableInput.extended().extraButtons });
    // A release for a press that started elsewhere (toolbar, another window)
    // or was already released on focus loss is not ours to send.
    if (!button || !pressedButtonsRef.current.has(button)) return;
    // Flush any pending RAF mouse_move so the final drag position arrives
    // before mouse_up — ensures the selection endpoint is correct.
    if (webrtcMouseMoveRafRef.current !== null) {
      cancelAnimationFrame(webrtcMouseMoveRafRef.current);
      webrtcMouseMoveRafRef.current = null;
    }
    const pending = webrtcMouseMovePendingRef.current;
    if (pending) {
      webrtcMouseMovePendingRef.current = null;
      sendInputFn({ type: 'mouse_move', x: pending.x, y: pending.y });
    }
    const { x, y } = scaleCoordsFn(e.clientX, e.clientY);
    lastPointerRef.current = { x, y };
    pressedButtonsRef.current.delete(button);
    sendInputFn({ type: 'mouse_up', x, y, button });
  }, [scaleCoordsFn, sendInputFn, reliableInput, inputBlocked]);

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
  }, []);

  // Pointer capture keeps the mouseup of a drag released outside the video
  // (letterbox, another window) on this element, so the remote button is
  // released instead of staying down (gotcha M2).
  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Not capturable (pointer already gone); the blur release still covers it.
    }
  }, []);

  const handleInputFocus = useCallback((e?: React.FocusEvent) => {
    setInputFocused(true);
    // Tabbing onto the video while capture is on: move on to the composition input.
    if (e && e.currentTarget !== imeInputRef.current) focusKeyboardTarget(null);
  }, [focusKeyboardTarget]);
  const handleInputBlur = useCallback(() => {
    setInputFocused(false);
    releaseAllKeys();
    composition.reset();
  }, [releaseAllKeys]);

  // Keyboard mode or capture changed (operator choice, agent capabilities,
  // transport): keys held under the old mode are released through the normal
  // send path, the capture forgets its state, and focus follows the target.
  const prevKeyboardRef = useRef({ mode: effectiveMode, capture: captureEnabled });
  useEffect(() => {
    const prev = prevKeyboardRef.current;
    if (prev.mode === effectiveMode && prev.capture === captureEnabled) return;
    prevKeyboardRef.current = { mode: effectiveMode, capture: captureEnabled };
    releaseAllKeysRef.current();
    composition.interrupt();
    // The composition input may just have unmounted with focus (focus falls
    // to <body>): hand it to the media element rather than lose the keyboard.
    const active = document.activeElement;
    if (!active || active === document.body || active === imeInputRef.current || active === videoRef.current) {
      focusKeyboardTarget(videoRef.current);
    }
  }, [effectiveMode, captureEnabled, focusKeyboardTarget]);

  // ── Input: paste as keystrokes ────────────────────────────────────

  // Pastes and clipboard transfers that "End session" would cut off.
  const runningRef = useRef(0);
  const whileRunning = useCallback(async <T,>(work: Promise<T>): Promise<T> => {
    runningRef.current += 1;
    try {
      return await work;
    } finally {
      runningRef.current -= 1;
    }
  }, []);

  const handlePasteAsKeystrokes = useCallback(async () => {
    if (viewOnlyRef.current) return;
    if (inputBlocked()) {
      setPasteNotice(strings[heldText()]);
      return;
    }
    // Reset before the awaits below: view-only switched on during them sets
    // it, and that must not be undone here.
    pasteCancelRef.current = false;
    const closures = inputClosuresRef.current;
    /** Input closed since the paste began, so all or part of it is not sent. */
    const sayStopped = () => {
      if (closures !== inputClosuresRef.current && expectsInput()) warnAboutPaste(strings.pasteStopped);
    };
    let text: string | null;
    try {
      text = await host.readPasteText();
    } catch (err) {
      if (!(err instanceof ClipboardReadRefusedError)) throw err;
      if (expectsInput()) warnAboutPaste(clipboardFailureMessage('refused', 'paste', strings));
      return;
    }
    if (!text) return;

    // The handshake is sent the moment the control channel opens, but a paste
    // fired immediately after (re)connect can still beat the reply. Wait
    // briefly for it rather than silently dropping to the lossy fallback.
    await inputCapabilitiesRef.current.settled(INPUT_CAPABILITIES_WAIT_MS);
    if (viewOnlyRef.current) return;
    // A paste belongs to the connection it began on.
    if (inputBlocked() || closures !== inputClosuresRef.current) {
      sayStopped();
      return;
    }

    const control = transportRef.current === 'webrtc' ? webrtcRef.current?.controlChannel : undefined;
    setPasteNotice(null);
    dismissWarning('paste');

    try {
      await sendPasteText({
        text,
        supportsTypeText: inputCapabilitiesRef.current.supportsTypeText(),
        // type_text rides the reliable control channel: the input channel is
        // created with maxRetransmits: 0, so a dropped datagram would silently
        // truncate the paste.
        // type_text is not on the input sender, so view-only is checked here too.
        sendControl: control && control.readyState === 'open' ? (json: string) => {
          if (viewOnlyRef.current) return;
          control.send(json);
        } : null,
        sendInput: event => sendInputFn({ ...event }),
        onProgress: setPasteProgress,
        isCancelled: () => pasteCancelRef.current || viewOnlyRef.current || closures !== inputClosuresRef.current,
        yieldToUi: () => new Promise(r => setTimeout(r, 5)),
      });
      sayStopped();
    } catch (err) {
      // sendPasteText clears the progress indicator before rethrowing, so the
      // toolbar is never left showing a paste that stopped — but the operator
      // still needs to be told, or a half-delivered shell command looks like a
      // finished one.
      console.warn('Paste Text failed:', err);
      warnAboutPaste(strings.pasteNotSent);
    }
  }, [host, strings, sendInputFn, inputBlocked]);
  const pasteText = useCallback(() => whileRunning(handlePasteAsKeystrokes()), [whileRunning, handlePasteAsKeystrokes]);

  // Clear the notice on a timer so it reads as a transient alert rather
  // than sticky chrome the operator has to dismiss.
  useEffect(() => {
    if (!pasteNotice) return;
    const timer = setTimeout(() => setPasteNotice(null), noticeTimeMs(pasteNotice));
    return () => clearTimeout(timer);
  }, [pasteNotice]);

  const handleCancelPaste = useCallback(() => {
    pasteCancelRef.current = true;
  }, []);

  // ── Clipboard chip actions ─────────────────────────────────────────

  const activeClipboard = useCallback(() => (
    transport === 'vnc' ? vncSessionRef.current?.clipboard ?? null : clipboardSyncRef.current
  ), [transport]);

  // "Copy remote clipboard": the latest remote item, including one a
  // background window skipped under the focus rule.
  const handleCopyRemoteClipboard = useCallback(async () => {
    const target = activeClipboard();
    if (!target) return;
    if (inputBlocked()) {
      setPasteNotice(strings[waitsForUser() ? 'copyWaitsForUser' : heldText()]);
      return;
    }
    if (!(await whileRunning(target.copyRemoteClipboard())) && !tornDownRef.current) {
      setPasteNotice(strings.clipboardRemoteNotCopied);
    }
  }, [activeClipboard, inputBlocked, waitsForUser, heldText, strings]);

  // "Send clipboard to remote": for pasting from a menu on the remote, which
  // no keystroke here can detect.
  const handleSendClipboardToRemote = useCallback(async () => {
    if (viewOnlyRef.current) {
      setPasteNotice(strings.clipboardViewOnly);
      return;
    }
    if (inputBlocked()) {
      setPasteNotice(strings[heldText()]);
      return;
    }
    const target = activeClipboard();
    if (!target) return;
    const closures = inputClosuresRef.current;
    const outcome = await whileRunning(target.sendLocalClipboard(() => closures === inputClosuresRef.current));
    if (tornDownRef.current) return;
    if (outcome.result === 'stopped') setPasteNotice(strings.clickWaitsForPicture);
    else if (outcome.result === 'failed') setPasteNotice(clipboardFailureMessage(outcome.reason, 'send', strings));
    else if (outcome.result === 'empty') setPasteNotice(strings.clipboardEmpty);
  }, [activeClipboard, inputBlocked, strings]);

  const clipboardChipInput: ClipboardChipInput =
    transport === 'vnc'
      ? (vncClipboardState ? { kind: 'vnc', ...vncClipboardState } : { kind: 'hidden' })
      : transport === 'webrtc'
        ? (clipboardState
          ? { kind: 'webrtc', state: clipboardState }
          : status === 'connected'
            ? { kind: 'unavailable', reason: strings.clipboardNoChannel }
            : { kind: 'hidden' })
        : transport === 'websocket' && status === 'connected'
          ? { kind: 'unavailable', reason: strings.clipboardNotOnWebSocket }
          : { kind: 'hidden' };

  // ── Input: keyboard handlers ───────────────────────────────────────

  // An older agent's key_press presses its modifiers around the key and then
  // releases them, so a modifier we had sent as key_down may no longer be down
  // on the remote. Do not count on it, or the next chord would take the 'held'
  // route and lose it (Shift+A arriving as a lowercase a). Its key_up is still
  // sent when the operator lets go: a current agent left it down (#9595, #15001).
  const noteModifiersReleasedByKeyPress = useCallback((modifiers: string[]) => {
    for (const m of modifiersReleasedByKeyPress(modifiers, inputCapabilitiesRef.current.snapshot().releasesHeldInput)) {
      if (pressedKeysRef.current.has(m)) maybeReleasedRef.current.add(m);
    }
  }, []);

  // A key that must not reach the remote: only the fullscreen shortcut works.
  const keepKeyLocal = useCallback((e: React.KeyboardEvent) => {
    e.preventDefault();
    if (viewerShortcut(e.nativeEvent, VIEWER_OS) === 'fullscreen') toggleByShortcut(fullscreen, e.nativeEvent);
  }, [fullscreen]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    const ne = e.nativeEvent;
    if (inputBlocked()) {
      unsentKeysRef.current.add(ne);
      if (isDeliberateKey(ne)) sayHeld(heldText());
      return keepKeyLocal(e);
    }
    if (unsentKeysRef.current.blocks(ne)) {
      if (isDeliberateKey(ne)) sayHeld('keyHeldTooEarly');
      return keepKeyLocal(e);
    }
    // IME / dead-key keystrokes are left to the browser (not prevented, not
    // forwarded): their text is sent once, as type_text, by the capture.
    if (!viewOnlyRef.current && composition.keyDown(ne) === 'capture') return;
    e.preventDefault();

    // View-only: nothing is forwarded. The fullscreen host key still works;
    // paste-as-keystrokes would be input, and there is nothing held to release.
    if (viewOnlyRef.current) {
      if (viewerShortcut(ne, VIEWER_OS) === 'fullscreen') toggleByShortcut(fullscreen, ne);
      return;
    }
    // Every forwarded keyboard event states the Caps Lock state it was typed
    // under, so the agent sets the remote modifier flags explicitly instead of
    // inheriting whatever the remote machine had latched (issue #3595).
    const capsLock = getCapsLockState(ne);
    // W2c physical key + Num Lock; empty for every agent without key codes.
    const keyCodes = reliableInput.extended().keyCodes;
    // `code` only in Physical keys mode; "Type what I see" goes by key name.
    const sendKeyCodes = effectiveKeyboardModeRef.current === 'physical';
    const keyFields = extendedKeyFields(ne, keyCodes, { omitCode: !sendKeyCodes });

    // Modifier keys pressed alone: forward as key_down so Shift+Click,
    // Ctrl+Click, etc. hold the modifier on the remote machine for
    // multi-select. Skip the rest of the handler (no modifiers bundle,
    // no paste shortcut — those are handled when a non-modifier follows).
    if (isModifierOnly(ne)) {
      let modKey = mapKey(ne);
      if (!modKey) return;
      const remapped = remapCmdCtrl && (modKey === 'ctrl' || modKey === 'meta');
      if (remapCmdCtrl) {
        if (modKey === 'ctrl') modKey = 'meta';
        else if (modKey === 'meta') modKey = 'ctrl';
      }
      if (e.repeat) return;
      // Down already, unless a key_press may have released it: then press it again.
      if (pressedKeysRef.current.has(modKey) && !maybeReleasedRef.current.has(modKey)) return;
      // Nothing to wait for under a shortcut or during a drag: that is Alt.
      if (modKey === 'alt' && captureEnabledRef.current && optionTypesRef.current
        && !ne.ctrlKey && !ne.metaKey && pressedButtonsRef.current.size === 0) {
        optionHold.hold({ type: 'key_down', key: 'alt', capsLock, ...keyFields });
        return;
      }
      // Shift may still make a character with Option; Ctrl and Cmd make a shortcut.
      if (modKey === 'shift') optionHold.shiftDown();
      else pressAlt(optionHold.take());
      pressedKeysRef.current.add(modKey);
      maybeReleasedRef.current.delete(modKey);
      const modFields = extendedKeyFields(ne, keyCodes, { omitCode: remapped || !sendKeyCodes });
      if (modFields.code) heldCodeByKeyRef.current.set(modKey, modFields.code);
      sendInputFn({ type: 'key_down', key: modKey, capsLock, ...modFields });
      return;
    }

    // Caps Lock is a toggle, so it is deliberately kept OUT of pressedKeysRef:
    // it is never "held", and macOS reports it as keydown-on-engage /
    // keyup-on-disengage rather than a matched pair, so pairing bookkeeping
    // would strand it in the set and later emit a bogus release. The event is
    // still forwarded — an agent that predates #3595 keeps doing what it does
    // today with it, while a current agent reads the capsLock field and skips
    // injecting the key entirely.
    if (isCapsLock(ne)) {
      if (e.repeat) return;
      sendInputFn({ type: 'key_down', key: 'capslock', capsLock, ...keyFields });
      return;
    }

    // Viewer shortcuts: Ctrl+Alt+Shift+<key> (Windows/Linux) or Ctrl+Opt+Cmd+<key>
    // (macOS), handled here and never forwarded. Kept to a prefix no remote app
    // uses: every locally intercepted chord is one the remote can never receive.
    const shortcut = viewerShortcut(ne, VIEWER_OS);
    if (shortcut) {
      // The prefix modifiers already went down on the remote as key_downs.
      // Release them first, or paste-as-keystrokes would type into a held
      // Ctrl+Alt+Shift and fire shortcuts there.
      if (shortcut === 'release-keys') {
        handleReleaseStuckKeys();
        return;
      }
      releaseAllKeys();
      if (shortcut === 'paste-keystrokes') {
        pasteText();
      } else {
        toggleByShortcut(fullscreen, ne);
      }
      return;
    }

    // A copy the operator makes here may be read back after they switch
    // away (copy, then Alt-Tab): see remoteClipboardDecision.
    if (isCopyChord(ne)) lastCopyIntentAtRef.current = Date.now();

    // Paste chords (Ctrl/Cmd+V, Ctrl/Cmd+Shift+V, Shift+Insert) → push the
    // local clipboard to the remote before pasting. Must await the clipboard
    // sync BEFORE dispatching the keystroke, or it lands on the agent ahead of
    // the clipboard payload and pastes the previous contents.
    if (isPasteChord(ne)) {
      // Positional on purpose: this branch is detected by physical key (KeyV,
      // Insert), so the remote must get that key whatever the local layout
      // puts there.
      const pasteKey = mapKey(ne, 'positional');
      let pasteModifiers = getModifiers(ne);
      if (remapCmdCtrl && pasteModifiers.length > 0) {
        pasteModifiers = pasteModifiers.map(m =>
          m === 'ctrl' ? 'meta' : m === 'meta' ? 'ctrl' : m
        );
      }
      const closures = inputClosuresRef.current;
      const maySend = () => closures === inputClosuresRef.current;
      const sayStopped = () => { if (expectsInput()) warnAboutPaste(strings.pasteStopped); };
      const dispatchPaste = () => {
        if (!maySend()) {
          sayStopped();
          return;
        }
        // capsLock is captured from the original event: this dispatches after
        // an await, by which point the live modifier state may have moved on.
        if (!pasteKey) return;
        // Same routing as any other chord: re-pressing an already-held Ctrl
        // inside key_press would release it on the remote.
        const routing = chordRouting({
          modifiers: pasteModifiers,
          heldKeys: keysDownForRouting(pressedKeysRef.current, maybeReleasedRef.current),
          remoteOs,
          viewerOs: VIEWER_OS,
          physicalMeta: ne.metaKey,
          remapActive: remapCmdCtrl,
        });
        if (routing === 'held') {
          sendInputFn({ type: 'key_down', key: pasteKey, capsLock, ...keyFields });
          sendInputFn({ type: 'key_up', key: pasteKey, capsLock, ...keyFields });
        } else {
          sendInputFn({ type: 'key_press', key: pasteKey, modifiers: pasteModifiers, capsLock, ...keyFields });
          noteModifiersReleasedByKeyPress(pasteModifiers);
        }
      };
      const sync = clipboardSyncRef.current;
      if (!sync) {
        dispatchPaste();
        return;
      }
      dismissWarning('paste');
      void whileRunning(sync.pasteTransaction(dispatchPaste, maySend)).then((outcome) => {
        if (tornDownRef.current) return;
        if (outcome.result === 'stopped') sayStopped();
        if (outcome.result === 'failed') warnAboutPaste(clipboardFailureMessage(outcome.reason, 'paste', strings));
      });
      return;
    }

    const key = mapKey(ne, keyNameMode);
    if (!key) {
      if (isDeliberateKey(ne)) saySmall('keyNotSent');
      return;
    }
    // Not a character (the capture took those): a held-back Option is Alt.
    pressAlt(optionHold.take());

    let modifiers = getModifiers(ne);
    // Swap ctrl↔meta so Mac Cmd+C → Ctrl+C on Windows and vice versa
    if (remapCmdCtrl && modifiers.length > 0) {
      modifiers = modifiers.map(m =>
        m === 'ctrl' ? 'meta' : m === 'meta' ? 'ctrl' : m
      );
    }

    // A chord goes as key_press (the agent presses and releases the modifiers
    // around the key) unless its modifiers are already held on the remote; see
    // chordRouting for when re-pressing them would release them early.
    if (modifiers.length > 0 && chordRouting({
      modifiers,
      heldKeys: keysDownForRouting(pressedKeysRef.current, maybeReleasedRef.current),
      remoteOs,
      viewerOs: VIEWER_OS,
      physicalMeta: ne.metaKey,
      remapActive: remapCmdCtrl,
    }) === 'key_press') {
      sendInputFn({ type: 'key_press', key, modifiers, capsLock, ...keyFields });
      noteModifiersReleasedByKeyPress(modifiers);
      return;
    }

    // Plain key, or a chord whose modifiers are held: key_down/key_up keeps
    // "held key" semantics. Injected key-downs do not autorepeat on Windows or
    // macOS, so OS repeats are forwarded there (Linux's X server repeats itself).
    if (pressedKeysRef.current.has(key)) {
      if (e.repeat && shouldForwardKeyRepeat(remoteOs)) {
        sendInputFn({ type: 'key_down', key, capsLock, ...keyFields });
      }
      return;
    }
    if (e.repeat) return;
    pressedKeysRef.current.add(key);
    if (ne.code) heldKeyNameByCodeRef.current.set(ne.code, key);
    if (keyFields.code) heldCodeByKeyRef.current.set(key, keyFields.code);
    sendInputFn({ type: 'key_down', key, capsLock, ...keyFields });
  }, [strings, sendInputFn, pressAlt, optionHold, pasteText, releaseAllKeys, handleReleaseStuckKeys, noteModifiersReleasedByKeyPress, remapCmdCtrl, keyNameMode, remoteOs, reliableInput, inputBlocked, keepKeyLocal, fullscreen]);

  const handleKeyUp = useCallback((e: React.KeyboardEvent) => {
    e.preventDefault();
    if (unsentKeysRef.current.release(e.nativeEvent)) return;
    if (viewOnlyRef.current) return;
    if (inputBlocked()) return;

    const ne = e.nativeEvent;
    // The release of a key the composition capture kept from the remote.
    if (composition.keyUp(ne) === 'suppress') return;
    const capsLock = getCapsLockState(ne);
    const keyCodes = reliableInput.extended().keyCodes;
    const sendKeyCodes = effectiveKeyboardModeRef.current === 'physical';

    // Caps Lock never enters pressedKeysRef (see handleKeyDown), so its release
    // is forwarded unconditionally rather than gated on membership. On macOS
    // this is the ONLY event fired when Caps Lock is disengaged.
    if (isCapsLock(ne)) {
      sendInputFn({ type: 'key_up', key: 'capslock', capsLock, ...extendedKeyFields(ne, keyCodes, { omitCode: !sendKeyCodes }) });
      return;
    }

    let key = resolveKeyUpName(ne, heldKeyNameByCodeRef.current, keyNameMode);
    if (!key) return;

    // Apply the same ctrl↔meta remap used on key_down so the agent sees
    // the matching release for the key that was pressed.
    const remapped = isModifierOnly(ne) && remapCmdCtrl && (key === 'ctrl' || key === 'meta');
    if (isModifierOnly(ne) && remapCmdCtrl) {
      if (key === 'ctrl') key = 'meta';
      else if (key === 'meta') key = 'ctrl';
    }

    // An Option still held back: nothing to release, unless it was pressed for its own sake.
    if (key === 'alt') pressAlt(optionHold.release());
    else if (key === 'shift') pressAlt(optionHold.shiftUp());

    if (!pressedKeysRef.current.has(key)) return;
    pressedKeysRef.current.delete(key);
    maybeReleasedRef.current.delete(key);
    heldCodeByKeyRef.current.delete(key);
    sendInputFn({ type: 'key_up', key, capsLock, ...extendedKeyFields(ne, keyCodes, { omitCode: remapped || !sendKeyCodes }) });
  }, [sendInputFn, pressAlt, optionHold, remapCmdCtrl, keyNameMode, reliableInput, inputBlocked]);

  // ── Toolbar: config changes ────────────────────────────────────────

  const handleConfigChange = useCallback((newQuality: number, newScale: number, newMaxFps: number | null) => {
    setQuality(newQuality);
    setScale(newScale);
    setMaxFps(newMaxFps);

    bringBack.picture = { quality: newQuality, scale: newScale, maxFps: newMaxFps };

    if (transport === 'websocket') {
      wsRef.current?.sendRaw(JSON.stringify(bringBack.webSocketConfig()));
    } else if (transport === 'webrtc' && newMaxFps !== null) {
      const ch = webrtcRef.current?.controlChannel;
      if (ch && ch.readyState === 'open') {
        ch.send(JSON.stringify({ type: 'set_fps', value: newMaxFps }));
      }
    }
  }, [transport, bringBack]);

  const handleBitrateChange = useCallback((newBitrate: number) => {
    setBitrate(newBitrate);
    bringBack.bitrate = newBitrate;
    const ch = webrtcRef.current?.controlChannel;
    if (ch && ch.readyState === 'open') {
      for (const message of bringBack.webrtcMessages()) ch.send(JSON.stringify(message));
    }
  }, [bringBack]);

  /** Asks for a screen: the operator, or the viewer for the one chosen before the connection was lost. */
  const requestMonitor = useCallback((index: number, monitor?: { index: number; name: string }) => {
    const ch = webrtcRef.current?.controlChannel;
    if (!ch || ch.readyState !== 'open') return;
    if (monitor) bringBack.askForMonitor(monitor);
    else bringBack.askAgain(index);
    if (host.media) mediaGate.requestSwitch(index);
    ch.send(JSON.stringify({ type: 'switch_monitor', value: index }));
  }, [host, mediaGate, bringBack]);
  requestMonitorRef.current = requestMonitor;

  const handleSwitchMonitor = useCallback((index: number) => {
    dismissWarning('monitor');
    requestMonitor(index, monitors.find((m) => m.index === index) ?? { index, name: '' });
  }, [monitors, requestMonitor, dismissWarning]);

  // Reconnects over WebRTC unconditionally, and deliberately carries no
  // `webrtcSupported` guard: it is unreachable on a WebView without WebRTC.
  // `sessions` is only ever populated from the WebRTC control channel, and the
  // toolbar hides the session switcher behind `capabilities.sessionSwitch`,
  // which is false for both fallback transports (issue #3410).
  const handleSwitchSession = useCallback(async (sessionId: number) => {
    if (switchingSessionRef.current) return;
    const auth = authRef.current;
    if (!auth) return;
    const target = sessions.find(s => s.sessionId === sessionId);
    const user: RemoteUser = { sessionId, username: target?.username ?? null };
    const label = remoteUserLabel(user, strings);
    const backToUserBefore = bringBack.switchUser(user);
    // Another session of this window, or the end: nothing below concerns it.
    const generation = sessionGenerationRef.current;
    const isOver = () => userDisconnectRef.current || sessionGenerationRef.current !== generation;
    failedSwitchRef.current = null;
    dismissWarning('user');
    if (sessionId !== activeSessionId) dismissWarning('monitor');
    setAwayUser(null);

    switchingSessionRef.current = true;
    setSwitchingSession(label);
    stopReconnect();

    // Tear down current WebRTC session
    releaseAllKeys();
    mediaGate.detach();

    if (webrtcMouseMoveRafRef.current !== null) {
      cancelAnimationFrame(webrtcMouseMoveRafRef.current);
      webrtcMouseMoveRafRef.current = null;
    }
    webrtcMouseMovePendingRef.current = null;

    const prevSession = webrtcRef.current;
    webrtcRef.current = null;
    const audioEl = audioElRef.current;
    if (audioEl) {
      audioEl.pause();
      audioEl.srcObject = null;
      audioElRef.current = null;
    }
    prevSession?.close();

    // Reset display state
    setMonitors([]);
    setActiveMonitor(0);
    setTransportState(null);

    try {
      const ok = await connectWebRTC(auth);
      if (!ok) throw new Error('WebRTC connection failed');
      setActiveSessionId(sessionId);
    } catch (err) {
      if (isOver()) return;
      backToUserBefore();
      if (err instanceof RelayRequiredError) {
        setStatus('error');
        setConnectedAt(null);
        setErrorMessage(errorText(err, strings));
        onError(errorText(err, strings));
        return;
      }
      // Try to reconnect to the previous session so the viewer isn't dead
      failedSwitchRef.current = label;
      const notRestored = () => {
        warn('user', formatViewerString(strings.switchNotRestored, { name: label }));
        startReconnectRef.current();
      };
      try {
        // Says that it is back once it is connected.
        if (!await connectWebRTC(auth) && !isOver()) notRestored();
      } catch (err) {
        if (isOver()) return;
        if (err instanceof RelayRequiredError) {
          setStatus('error');
          setConnectedAt(null);
          setErrorMessage(errorText(err, strings));
          onError(errorText(err, strings));
          return;
        }
        notRestored();
      }
    } finally {
      if (sessionGenerationRef.current === generation) {
        switchingSessionRef.current = false;
        setSwitchingSession(null);
      }
    }
  }, [strings, sessions, activeSessionId, bringBack, connectWebRTC, releaseAllKeys, setTransportState, stopReconnect, warn, dismissWarning]);

  // Per-device prefs (#8241): local only, keyed by the deep link's device id.
  const rememberDevicePrefs = useCallback((patch: DevicePrefs) => {
    void saveDevicePrefs(host.prefs, params.deviceId, patch);
  }, [host, params.deviceId]);

  const handleToggleAudio = useCallback(() => {
    const newEnabled = !audioEnabled;
    setAudioEnabled(newEnabled);
    rememberDevicePrefs({ audio: newEnabled });
    // Mute/unmute the audio element
    const audioEl = audioElRef.current;
    if (audioEl) {
      audioEl.muted = !newEnabled;
      if (newEnabled) audioEl.play().catch((err) => {
        console.warn('Failed to play remote audio:', err.message);
        setAudioEnabled(false); // reset UI to reflect actual state
        // Don't keep restoring an audio the webview refuses to play.
        rememberDevicePrefs({ audio: false });
      });
    }
    // Tell the agent to start/stop sending audio frames
    const ch = webrtcRef.current?.controlChannel;
    if (ch && ch.readyState === 'open') {
      ch.send(JSON.stringify({ type: 'toggle_audio', value: newEnabled ? 1 : 0 }));
    }
  }, [audioEnabled, rememberDevicePrefs]);

  // For a toolbar action: says why nothing is sent.
  const refuseBlockedInput = useCallback((): boolean => {
    if (!inputBlocked()) return false;
    showHeldLine();
    return true;
  }, [showHeldLine, inputBlocked]);

  const handleSendKeys = useCallback((key: string, modifiers: string[]) => {
    if (viewOnlyRef.current) return;
    if (refuseBlockedInput()) return;
    sendInputFn({ type: 'key_press', key, modifiers });
  }, [sendInputFn, refuseBlockedInput]);

  const handleSendSAS = useCallback(() => {
    if (viewOnlyRef.current) return;
    if (refuseBlockedInput()) return;
    const ch = webrtcRef.current?.controlChannel;
    if (ch && ch.readyState === 'open') {
      ch.send(JSON.stringify({ type: 'send_sas' }));
      if (lineRef.current === 'sasFailed') setInputNotice(null); // it was about the time before
      setSasSent(true);
      clearTimeout(sasSentTimerRef.current);
      sasSentTimerRef.current = setTimeout(() => setSasSent(false), SAS_SENT_TTL_MS);
      return;
    }
    console.warn('Ctrl+Alt+Del (SAS) requires WebRTC transport');
    sayLost('sasFailed');
  }, [strings, refuseBlockedInput]);

  const handleLockWorkstation = useCallback(() => {
    if (viewOnlyRef.current) return;
    if (refuseBlockedInput()) return;
    const ch = webrtcRef.current?.controlChannel;
    if (ch && ch.readyState === 'open') {
      ch.send(JSON.stringify({ type: 'lock_workstation' }));
      dismissWarning('lock'); // it was about the time before
    } else {
      console.warn('Lock workstation requires WebRTC transport');
      warn('lock', strings.lockFailed);
    }
  }, [strings, refuseBlockedInput]);

  // View-only (#8241). Releases go out before the gate closes: once it is
  // closed only releases could pass anyway, but a held key must not depend on
  // that. Viewer-local by design; the agent is not told.
  const handleViewOnlyChange = useCallback((next: boolean) => {
    if (next === viewOnlyRef.current) return;
    if (next) {
      releaseAllKeys();
      composition.reset();
      if (webrtcMouseMoveRafRef.current !== null) {
        cancelAnimationFrame(webrtcMouseMoveRafRef.current);
        webrtcMouseMoveRafRef.current = null;
      }
      webrtcMouseMovePendingRef.current = null;
      // A paste in progress is input too.
      pasteCancelRef.current = true;
    }
    viewOnlyRef.current = next;
    setViewOnly(next);
    vncSessionRef.current?.setViewOnly(next);
  }, [releaseAllKeys]);

  const handleStatsOverlayChange = useCallback((on: boolean) => {
    statsOverlayRef.current = on;
    setStatsOverlay(on);
    if (!on) setStatsSample(null);
  }, []);

  // Screenshot (#8241): the frame on screen, from whichever transport is live.
  const captureScreenshot = useCallback(async (): Promise<Blob | null> => {
    switch (transportRef.current) {
      case 'webrtc': {
        const video = videoRef.current;
        return video ? captureFramePng({ kind: 'video', video }) : null;
      }
      case 'websocket': {
        const canvas = canvasRef.current;
        return canvas ? captureFramePng({ kind: 'canvas', canvas }) : null;
      }
      case 'vnc': {
        const vnc = vncSessionRef.current;
        return vnc ? captureFramePng({ kind: 'vnc', capture: () => vnc.captureFrame() }) : null;
      }
      default:
        return null;
    }
  }, []);

  const handleCopyScreenshot = useCallback(async () => {
    const blob = await captureScreenshot();
    if (tornDownRef.current) return;
    if (!blob) {
      setPasteNotice(screenshotFailureMessage('no-frame', strings));
      return;
    }
    try {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (tornDownRef.current) return;
      await host.clipboard.writeImage(bytes, 'png');
      setStatusNotice(strings.screenshotCopied);
    } catch (err) {
      console.warn('Screenshot copy failed:', err);
      setPasteNotice(screenshotFailureMessage('copy', strings, err));
    }
  }, [host, strings, captureScreenshot]);

  // The host picks where it goes (the native viewer also picks the file
  // name) and says where that was. Nothing leaves this machine.
  const handleSaveScreenshot = useCallback(async () => {
    const blob = await captureScreenshot();
    if (tornDownRef.current) return;
    if (!blob) {
      setPasteNotice(screenshotFailureMessage('no-frame', strings));
      return;
    }
    try {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (tornDownRef.current) return;
      const path = await host.saveScreenshot(bytes, 'breeze-screenshot.png');
      setStatusNotice(formatViewerString(strings.screenshotSaved, { path }));
    } catch (err) {
      console.warn('Screenshot save failed:', err);
      setPasteNotice(screenshotFailureMessage('save', strings, err));
    }
  }, [host, strings, captureScreenshot]);

  const applyViewScaling = useCallback((mode: ViewScaling) => {
    viewScalingRef.current = mode;
    setViewScaling(mode);
    vncSessionRef.current?.setScaling(mode);
  }, []);

  const handleKeyboardModeChange = useCallback((mode: KeyboardMode) => {
    keyboardModeChosenRef.current = true;
    // The release and capture reset run in the mode-change effect.
    setKeyboardMode(mode);
    void saveKeyboardMode(host.prefs, params.deviceId, mode);
  }, [host, params.deviceId]);

  const handleViewScalingChange = useCallback((mode: ViewScaling) => {
    applyViewScaling(mode);
    rememberDevicePrefs({ viewScaling: mode });
  }, [applyViewScaling, rememberDevicePrefs]);

  // Restore what was remembered for this device. Defaults stand when nothing
  // was, or when the store cannot be read.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const prefs = await loadDevicePrefs(host.prefs, params.deviceId);
      if (cancelled) return;
      if (prefs.remapCmdCtrl !== undefined) {
        // Anything held went down under the old mapping.
        releaseAllKeysRef.current();
        setRemapOverride(prefs.remapCmdCtrl);
      }
      if (prefs.viewScaling) applyViewScaling(prefs.viewScaling);
      if (prefs.audio) setPendingAudioRestore(true);
      const mode = await loadKeyboardMode(host.prefs, params.deviceId);
      if (!cancelled && !keyboardModeChosenRef.current) setKeyboardMode(mode);
    })();
    return () => { cancelled = true; };
  }, [host, params.deviceId, applyViewScaling]);

  // Audio goes back on through the toggle itself, so the agent is told and
  // a refused play() resets the button, exactly as for a click.
  useEffect(() => {
    if (!pendingAudioRestore) return;
    if (!hasAudioTrack || status !== 'connected' || audioEnabled) return;
    setPendingAudioRestore(false);
    handleToggleAudio();
  }, [pendingAudioRestore, hasAudioTrack, status, audioEnabled, handleToggleAudio]);

  // Block local input (#966): the toolbar shows what the agent replies, never
  // what was asked for.
  const handleToggleBlockLocalInput = useCallback(() => {
    // One request at a time: a second click would send a stale value.
    if (blockLocalInput.pending) return;
    // It would be the keyboard of somebody who was not chosen.
    if (waitsForUser()) {
      showHeldLine();
      return;
    }
    const ch = webrtcRef.current?.controlChannel;
    if (!ch || ch.readyState !== 'open') {
      setInputNotice(strings.blockInputNotConnected);
      return;
    }
    try {
      ch.send(blockLocalInputMessage(!blockLocalInput.blocked));
    } catch (err) {
      console.warn('Block local input request failed:', err);
      setInputNotice(strings.blockInputNotSent);
      return;
    }
    if (!blockLocalInput.blocked) bringBack.onBlock(true);
    setBlockLocalInput(blockLocalInputRequested);
    if (blockLocalInputTimerRef.current !== null) clearTimeout(blockLocalInputTimerRef.current);
    blockLocalInputTimerRef.current = setTimeout(() => {
      blockLocalInputTimerRef.current = null;
      setBlockLocalInput(state => blockLocalInputTimedOut(state, strings));
    }, BLOCK_LOCAL_INPUT_REPLY_TIMEOUT_MS);
  }, [strings, bringBack, waitsForUser, showHeldLine, blockLocalInput.blocked, blockLocalInput.pending]);

  // #11931 / #12129: closing the window (title-bar close, Close Window, and
  // the close that handleDisconnect ends with) is how a technician usually
  // hangs up. Rust owns that close (src-tauri/src/session_end.rs): it holds
  // it, sends End for the session armed through host.sessionEnd, then
  // destroys the window, so this works even when the page is hung.
  // host.onWindowClosing only reports that close; it never holds it. Quitting
  // the app does not come through the close and still ends as
  // `peer_disconnected`.
  //
  // While Rust waits for End (at most END_DESKTOP_SESSION_TIMEOUT_MS), the
  // session may already have ended on the API; stop reconnecting meanwhile.
  useEffect(() => {
    return host.onWindowClosing(async () => {
      userDisconnectRef.current = true;
      cancelSwitch();
      stopReconnect();
      if (ownsTeardown) tearDownRef.current('ended');
    });
  }, [host, ownsTeardown, cancelSwitch, stopReconnect]);

  // The part of a teardown that only a host with lifecycle hooks needs: its
  // page stays, so nothing local may keep running or stay on screen. Runs
  // after the releases, while the transports are still installed.
  const stopLocalSession = useCallback(() => {
    tornDownRef.current = true;
    mediaGate.detach();
    pasteCancelRef.current = true;
    composition.reset();
    clipboardSyncRef.current?.close();
    clipboardSyncRef.current = null;
    clipboardChannelRef.current?.close();
    clipboardChannelRef.current = null;
    // videoRef is already empty when this runs from an unmount.
    stopMedia(webrtcRef.current?.videoElement ?? videoRef.current);
    stopMedia(audioElRef.current);
    // Attempts still being negotiated close themselves when they arrive.
    wsAttemptRef.current += 1;
    vncAttemptRef.current += 1;
    clearInterval(fpsIntervalRef.current);
    setClipboardState(null);
    setPasteNotice(null);
    setInputNotice(null);
    setStatusNotice(null);
    clearWarnings();
    setAwayUser(null);
    setSwitchNotice(null);
    setCredentialsPrompt(null);
    setErrorMessage(null);
    setTransportState(null);
    setConnectedAt(null);
    setStatus('disconnected');
  }, [composition, mediaGate, setTransportState]);

  // Ends the session, once per session whatever asks first: the operator's
  // Disconnect and, for a host with lifecycle hooks, an event from the host, a
  // closing window or an unmount.
  const tearDown = useCallback((during: 'disconnect' | 'unmount' | 'ended') => {
    if (hangingUpRef.current) return;
    hangingUpRef.current = true;
    userDisconnectRef.current = true;
    pasteCancelRef.current = true;
    cancelSwitch();
    stopReconnect();
    reconnectInFlightRef.current = false;
    if (sessionRegisteredRef.current) {
      sessionRegisteredRef.current = false;
      host.unregisterSession(during === 'ended' ? undefined : during);
    }
    releaseAllKeys();
    if (ownsTeardown) stopLocalSession();

    if (webrtcMouseMoveRafRef.current !== null) {
      cancelAnimationFrame(webrtcMouseMoveRafRef.current);
      webrtcMouseMoveRafRef.current = null;
    }
    webrtcMouseMovePendingRef.current = null;

    // Clean up audio element to release MediaStream resources
    const audioEl = audioElRef.current;
    if (audioEl) {
      audioEl.pause();
      audioEl.srcObject = null;
      audioElRef.current = null;
    }
    // Detach every transport now, so no more input is sent and nothing
    // reconnects, but close them only after End below.
    webrtcAttemptsRef.current.invalidate();
    const wsCleanup = wsCleanupRef.current;
    wsCleanupRef.current = null;
    const rtcSession = webrtcRef.current;
    webrtcRef.current = null;
    const vncSession = vncSessionRef.current;
    vncSessionRef.current = null;
    const vncTunnelId = activeVncTunnelIdRef.current;
    activeVncTunnelIdRef.current = null;
    const auth = authRef.current;

    // #11931: tell the API the technician hung up BEFORE closing the peer, so
    // the row ends as `operator_ended`, not `peer_disconnected`. A VNC tunnel
    // has no session to end. #12129: if this window is reused for a newer
    // session while End is in flight, the late continuation still closes this
    // session's transports but leaves the window alone.
    const generation = sessionGenerationRef.current;
    const closers: Array<readonly [string, () => void]> = [];
    if (wsCleanup) closers.push(['WebSocket session', wsCleanup]);
    if (rtcSession) closers.push(['WebRTC session', () => rtcSession.close()]);
    if (vncSession) closers.push(['VNC session', () => vncSession.close()]);
    if (vncTunnelId && auth) {
      closers.push(['VNC tunnel', () => {
        void closeTunnel(vncTunnelId, { apiUrl: auth.apiUrl, accessToken: auth.accessToken });
      }]);
    }
    // An unmount that is followed by a mount for the same session (StrictMode, a
    // changed callback) is a reconnect, not the end of it.
    const resumed = async () => {
      await Promise.resolve();
      return sessionGenerationRef.current !== generation && authRef.current?.sessionId === auth?.sessionId;
    };
    void hangUpThenClose({
      // End sent here; tell Rust not to send it again on the close that
      // onDisconnect ends with. Disarmed even when End failed: the closers
      // tear the peer down before that close, so a second End could not
      // change the record and would only delay the close by up to 2 s.
      hangUp: async () => {
        if (during === 'unmount' && await resumed()) return;
        await hangUpRef.current(auth);
        await host.sessionEnd.disarm(auth?.sessionId);
      },
      closers,
      isCurrent: () => sessionGenerationRef.current === generation
        // A page that unmounted the component meanwhile may already show the next session.
        && !(ownsTeardown && cancelledRef.current),
      onDone: during === 'disconnect' ? onDisconnect : () => {},
    });
  }, [host, ownsTeardown, onDisconnect, releaseAllKeys, stopLocalSession, cancelSwitch, stopReconnect]);
  tearDownRef.current = tearDown;

  const handleDisconnect = useCallback(() => tearDown('disconnect'), [tearDown]);

  const handleEndSession = useCallback((byPointer: boolean) => {
    if (runningRef.current > 0) setEndQuestion({ byPointer });
    else handleDisconnect();
  }, [handleDisconnect]);
  const returnFocusRef = useRef(returnFocusToRemote);
  returnFocusRef.current = returnFocusToRemote;
  useEffect(() => {
    if (endQuestion?.byPointer) return () => returnFocusRef.current();
  }, [endQuestion]);

  /** Ends the session for a reason the operator did not choose, and says which. */
  const endFor = useCallback((reason: EndedReason) => {
    if (hangingUpRef.current) return;
    tearDownRef.current('ended');
    setEndedReason(reason);
    onEndedRef.current?.(reason);
  }, []);

  endForRef.current = endFor;

  useEffect(() => host.lifecycle?.subscribe(endFor), [host, endFor]);

  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (host.dropUntrustedInput && rootRef.current) return dropUntrustedEvents(rootRef.current);
  }, [host]);

  // ── Render ─────────────────────────────────────────────────────────

  const interactionProps = {
    onMouseMove: handleMouseMove,
    onMouseDown: handleMouseDown,
    onMouseUp: handleMouseUp,
    onContextMenu: handleContextMenu,
    onPointerDown: handlePointerDown,
    onKeyDown: handleKeyDown,
    onKeyUp: handleKeyUp,
    onFocus: handleInputFocus,
    onBlur: handleInputBlur,
  };
  // Shows when keystrokes are going to the remote. Without it, typing after a
  // click on the toolbar silently goes nowhere.
  const focusRing = inputFocused ? 'ring-1 ring-inset ring-accent-soft/60' : '';

  // A viewer opened by a link holds only a viewer token. With it Retry can
  // reconnect a desktop session, but not open a new VNC tunnel (#14393).
  const errorCard = errorCardFor(errorKind, isAuthorized || !!authRef.current?.sessionId);
  const errorMessage = shownError?.message ?? null;
  const errorDocsUrl = shownError?.docsUrl;
  const errorCardText = errorKind === 'error' && !errorCard.showRetry ? startAgainMessage(errorMessage, strings) : errorMessage;

  const endedCardText = endedReason
    ? endedText(endedReason, strings)
    : shownError?.timedOut ? shownError.message : strings.disconnected;
  // A page says by itself that it connects, is connected, has a problem, and is at the end.
  const pageSpeaks = host.kind === 'browser';
  const stateText = () => {
    if (pageSpeaks && (status === 'disconnected' || status === 'error')) return '';
    if (status === 'disconnected') return formatViewerString(strings.stateEnded, { message: endedCardText });
    if (status === 'error') {
      return formatViewerString(errorKind === 'error' ? strings.stateError : strings.stateEnded, { message: errorCardText ?? '' }).trim();
    }
    if (askingSince !== null) return strings.stateAsking;
    if (switchingSession || switchingTo) return strings.stateSwitching;
    if (status === 'connecting') return pageSpeaks ? '' : strings.stateConnecting;
    return status === 'reconnecting' ? strings.stateReconnecting : strings.stateConnected;
  };
  // Without a connection only what was lost still matters.
  const isOver = status === 'error' || status === 'disconnected';
  const shownWarnings = isOver ? warnings.filter(({ kind }) => kind !== 'block' && kind !== 'monitor') : warnings;

  return (
    <div ref={rootRef} className="flex flex-col h-screen bg-gray-900">
      <ViewerToolbar
        fullscreen={fullscreen}
        clipboardChip={{
          input: clipboardChipInput,
          onCopyRemote: () => { void handleCopyRemoteClipboard(); },
          onSendToRemote: () => { void handleSendClipboardToRemote(); },
        }}
        status={status}
        hostname={hostname}
        connectedAt={connectedAt}
        fps={fps}
        transport={transport}
        quality={quality}
        scale={scale}
        maxFps={maxFps}
        bitrate={bitrate}
        pasteProgress={pasteProgress}
        pasteNotice={pasteNotice ?? inputNotice}
        warnings={<ViewerWarnings warnings={shownWarnings} onDismiss={dismissWarning} />}
        statusNotice={statusNotice}
        remapCmdCtrl={remapCmdCtrl}
        monitors={monitors}
        activeMonitor={activeMonitor}
        sessions={sessions}
        activeSessionId={activeSessionId}
        onSwitchSession={handleSwitchSession}
        audioEnabled={audioEnabled}
        hasAudioTrack={hasAudioTrack}
        showRemoteCursor={showRemoteCursor}
        remoteOs={remoteOs}
        onRemapCmdCtrlChange={(v) => {
          // Held keys were sent under the old mapping; their key_up names
          // would no longer match.
          releaseAllKeys();
          setRemapOverride(v);
          rememberDevicePrefs({ remapCmdCtrl: v });
        }}
        onReleaseAllKeys={handleReleaseStuckKeys}
        onShowRemoteCursorChange={setShowRemoteCursor}
        onConfigChange={handleConfigChange}
        onBitrateChange={handleBitrateChange}
        onSwitchMonitor={handleSwitchMonitor}
        onToggleAudio={handleToggleAudio}
        onSendKeys={handleSendKeys}
        onSendSAS={handleSendSAS}
        sasSent={sasSent}
        onLockWorkstation={handleLockWorkstation}
        onPasteAsKeystrokes={pasteText}
        onCancelPaste={handleCancelPaste}
        reconnectSecondsLeft={reconnectSecondsLeft}
        webRTCAvailable={webRTCAvailable}
        webrtcSupported={webrtcUsable}
        remoteUserName={remoteUserName}
        desktopState={desktopState}
        vncSwitchAllowed={host.transports.vncSwitch}
        onSwitchTransport={(target) => switchTransport(target, 'user')}
        capabilities={capabilities}
        viewOnly={viewOnly}
        onViewOnlyChange={handleViewOnlyChange}
        viewScaling={viewScaling}
        onViewScalingChange={handleViewScalingChange}
        blockLocalInput={blockLocalInput}
        onToggleBlockLocalInput={handleToggleBlockLocalInput}
        statsOverlay={statsOverlay}
        onStatsOverlayChange={handleStatsOverlayChange}
        keyboardMode={effectiveMode}
        keyboardModeSupport={keyboardSupport}
        onKeyboardModeChange={handleKeyboardModeChange}
        onCopyScreenshot={() => { void handleCopyScreenshot(); }}
        onSaveScreenshot={() => { void handleSaveScreenshot(); }}
        onReturnFocus={returnFocusToRemote}
        // A page has a button of its own.
        onEndSession={host.kind === 'tauri' && !isOver ? handleEndSession : undefined}
      />
      <StateAnnouncer text={stateText()} onlyAfterAnother={pageSpeaks ? strings.stateConnected : undefined} />
      <div className="flex-1 overflow-hidden flex items-center justify-center bg-black relative">
        {/* Holds the video/canvas; scrolls them at 100% (view scaling, #8241).
            Hidden for VNC so it never sits over noVNC's own container. */}
        <div className={`absolute inset-0 ${scrollerClassName(viewScaling)} ${transport === 'vnc' ? 'hidden' : ''}`}>
          {/* WebRTC: <video> element (hardware H264 decode) */}
          <video
            ref={videoRef}
            tabIndex={0}
            autoPlay
            playsInline
            muted
            className={`${mediaClassName(viewScaling)} outline-hidden ${mediaFocusRing(focusRing, videoFrameReady)} ${transport !== 'webrtc' ? 'hidden' : ''}`}
            style={{ cursor: cursorStreamActive && showRemoteCursor ? 'none' : 'default' }}
            onLoadedMetadata={(e) => setVideoFrameReady(videoHasFrame(e.currentTarget))}
            onResize={(e) => setVideoFrameReady(videoHasFrame(e.currentTarget))}
            onEmptied={() => setVideoFrameReady(false)}
            {...interactionProps}
          />

          {/* IME / dead-key composition input (W06): holds keyboard focus while capture is on. */}
          {captureEnabled && transport === 'webrtc' && (
            <ImeCaptureInput
              ref={imeInputRef}
              capture={composition}
              blocked={inputBlocked}
              onDropped={() => sayHeld(inputBlocked() ? heldText() : 'textTypedTooEarly')}
              onKeyDown={handleKeyDown}
              onKeyUp={handleKeyUp}
              onFocus={handleInputFocus}
              onBlur={handleInputBlur}
            />
          )}

          {/* WebSocket: <canvas> element (JPEG software decode) */}
          <canvas
            ref={canvasRef}
            tabIndex={0}
            className={`${mediaClassName(viewScaling)} outline-hidden cursor-default ${mediaFocusRing(focusRing, canvasFrameReady)} ${transport !== 'websocket' ? 'hidden' : ''}`}
            {...interactionProps}
          />
        </div>

        {statsOverlay && transport && (
          <div
            data-testid="stats-overlay"
            className="absolute top-3 right-3 z-30 pointer-events-none px-2 py-1.5 rounded bg-black/75 border border-gray-700 text-[11px] font-mono text-gray-200 shadow-lg"
          >
            {statsOverlayRows({ transport, fps, sample: statsSample }, strings).map(([label, value], row) => (
              <div key={row} className="flex gap-3 justify-between">
                <span className="text-gray-500">{label}</span>
                <span>{value}</span>
              </div>
            ))}
          </div>
        )}

        {viewOnly && (
          <div
            data-testid="view-only-indicator"
            role="status"
            className="absolute top-3 left-3 z-30 pointer-events-none px-2 py-1 rounded bg-amber-900/90 border border-amber-700 text-amber-100 text-xs shadow-lg"
          >
            {strings.viewOnlyIndicator}
          </div>
        )}

        {/* Session switching overlay */}
        {switchingSession && (
          <div className="absolute inset-0 bg-black/80 flex items-center justify-center z-20">
            <div className="text-center">
              <div className="animate-spin w-8 h-8 border-2 border-accent-soft border-t-transparent rounded-full mx-auto mb-3" />
              <p className="text-white text-sm">{formatViewerString(strings.switchingSession, { name: switchingSession })}</p>
              {askingSince !== null && (
                <>
                  <p className="mt-2 text-sm text-gray-300">{strings.awaitingApproval}</p>
                  <WaitingTime since={askingSince} />
                </>
              )}
            </div>
          </div>
        )}

        {/* Remote cursor overlay — streamed at 120Hz independent of video frame rate */}
        <div
          ref={cursorOverlayRef}
          className="absolute top-0 left-0 pointer-events-none z-50"
          style={{ display: 'none', willChange: 'transform' }}
        >
          <svg width="12" height="16" viewBox="0 0 16 22" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M0 0V19L5.5 14L9 22L12 20.5L8.5 13H15L0 0Z" fill="white" stroke="black" strokeWidth="1.5"/>
          </svg>
        </div>

        {/* VNC: noVNC container (shown only when transport is VNC) */}
        <div
          ref={vncContainerRef}
          className={`flex-1 min-h-0 w-full h-full bg-black overflow-hidden relative flex items-center justify-center ${transport !== 'vnc' ? 'hidden' : ''}`}
        />

        {/* VNC credentials prompt */}
        {credentialsPrompt && (
          <CredentialsPromptModal
            requiresUsername={credentialsPrompt.requiresUsername}
            rejected={credentialsPrompt.rejected}
            onSubmit={(creds) => {
              credentialsPrompt.submit(creds);
              setCredentialsPrompt(null);
            }}
            onCancel={() => {
              setCredentialsPrompt(null);
              handleDisconnect();
            }}
          />
        )}

        {endQuestion && (
          <EndSessionQuestion onKeep={() => setEndQuestion(null)} onEnd={handleDisconnect} />
        )}

        {/* WebRTC-unsupported notice (issue #3410).
            Non-modal and dismissible: the session works, so this explains the
            degraded quality rather than blocking on it.

            Gated on the capability, NOT on the resulting transport. Keying it to
            `transport === 'websocket'` hid it from every VNC session (including
            VNC deep links, which never attempt WebRTC at all) and made it vanish
            mid-session on the macOS websocket→VNC auto-handoff. Suppressed while
            a full-screen overlay owns the view — the fatal error card and the
            "Session Ended" card. */}
        {!webrtcUsable && host.transports.websocketFallback && status !== 'error' && status !== 'disconnected' && !webrtcNoticeDismissed && (
          <div
            role="status"
            aria-live="polite"
            className="absolute top-3 left-1/2 -translate-x-1/2 z-30 max-w-xl flex items-start gap-2 px-3 py-2 rounded bg-amber-900/90 border border-amber-700 text-amber-100 text-xs shadow-lg"
          >
            <span className="flex-1">{strings.webrtcUnsupportedNotice}</span>
            <button
              type="button"
              onClick={(e) => {
                setWebrtcNoticeDismissed(true);
                if (e.detail > 0) returnFocusToRemote();
              }}
              className="shrink-0 text-amber-400 hover:text-amber-100"
              title={strings.dismiss}
              aria-label={strings.webrtcUnsupportedNoticeDismiss}
            >
              ✕
            </button>
          </div>
        )}

        {awayUser && transport !== 'vnc' && status === 'connected' && (
          <UserAwayCard
            {...awayUser}
            canChoose={transport === 'webrtc' && sessions.length > 1}
            onContinue={() => {
              bringBack.acceptUser();
              showUser();
              returnFocusToRemote();
            }}
          />
        )}

        {/* A refused switch. Not the error card: the current session goes on. */}
        {switchNotice && status !== 'disconnected' && (
          <div
            role="alert"
            className="absolute bottom-3 left-1/2 -translate-x-1/2 z-30 max-w-xl flex items-start gap-2 px-3 py-2 rounded bg-amber-900/90 border border-amber-700 text-amber-100 text-xs shadow-lg"
          >
            <span className="flex-1">{switchNotice}</span>
            <button
              type="button"
              onClick={() => setSwitchNotice(null)}
              className="shrink-0 text-amber-400 hover:text-amber-100"
              title={strings.dismiss}
              aria-label={strings.switchNoticeDismiss}
            >
              ✕
            </button>
          </div>
        )}

        {/* Transport-switching overlay */}
        {switchingTo && (
          <div className="absolute inset-0 bg-black/80 flex items-center justify-center z-20">
            <div className="text-center">
              <div className="animate-spin w-8 h-8 border-2 border-accent-soft border-t-transparent rounded-full mx-auto mb-3" />
              <p className="text-white text-sm">{formatViewerString(strings.switchingTransport, { transport: switchingTo === 'vnc' ? 'VNC' : 'WebRTC' })}</p>
            </div>
          </div>
        )}

        {status === 'connecting' && (
          <StateCard label={strings.stateConnecting} leavesFocus={wasConnectedRef.current} className="bg-gray-900/80">
            <div className="text-center">
              <div className="animate-spin w-8 h-8 border-2 border-accent border-t-transparent rounded-full mx-auto mb-4" />
              <p className="text-gray-300">{askingSince !== null ? strings.awaitingApproval : strings.connecting}</p>
              <WaitingTime key={askingSince} since={askingSince} />
              <button
                onClick={handleDisconnect}
                className="px-4 py-2 bg-gray-700 hover:bg-gray-600 rounded text-white text-sm"
              >
                {strings.cancel}
              </button>
            </div>
          </StateCard>
        )}
        {status === 'reconnecting' && (
          <StateCard label={strings.stateReconnecting} leavesFocus={wasConnectedRef.current} className="bg-gray-900/60 backdrop-blur-[2px]">
            <div className="text-center bg-gray-900/80 rounded-xl px-8 py-6 shadow-2xl border border-retry/50">
              <div className="animate-spin w-8 h-8 border-2 border-retry border-t-transparent rounded-full mx-auto mb-4" />
              <p className="text-gray-200 font-medium mb-1">{strings.reconnecting}</p>
              {askingSince !== null ? (
                <>
                  <p className="text-gray-400 text-sm">{strings.awaitingApproval}</p>
                  <WaitingTime since={askingSince} />
                </>
              ) : (
                <p className="text-gray-400 text-sm mb-4">
                  {reconnectSecondsLeft > 0
                    ? formatViewerString(strings.reconnectingRemaining, { seconds: reconnectSecondsLeft })
                    : strings.reconnectingAttempt}
                </p>
              )}
              <button
                onClick={handleDisconnect}
                className="px-4 py-2 bg-gray-700 hover:bg-gray-600 rounded text-white text-sm"
              >
                {strings.cancel}
              </button>
            </div>
          </StateCard>
        )}
        {status === 'error' && (
          <StateCard label={strings[errorCard.title]} className="bg-gray-900/80">
            <div className="text-center">
              <p className={errorKind === 'error' ? 'text-red-400 mb-2' : 'text-gray-200 font-medium mb-2'}>{strings[errorCard.title]}</p>
              {errorCardText && <p className="text-gray-400 text-sm mb-4 max-w-md">{errorCardText}</p>}
              <div className="flex items-center justify-center gap-2">
                {/* A refused handshake is recoverable: retrying re-enters the
                    connect path, which always mints a brand new one-time
                    ticket rather than replaying the rejected URL. An ended
                    session is not (#10421): the token cannot reconnect it. */}
                {errorCard.showRetry && <button
                  onClick={() => {
                    wasConnectedRef.current = false;
                    setErrorMessage(null);
                    userDisconnectRef.current = false;
                    iceBudgetRef.current.resetFailures();
                    startReconnectRef.current();
                  }}
                  className="px-4 py-2 bg-accent hover:bg-accent-hover rounded text-white"
                >
                  {strings.retry}
                </button>}
                {errorDocsUrl && <button
                  onClick={() => {
                    host.openExternal(errorDocsUrl).catch((err) => console.warn('Could not open the docs link:', err));
                  }}
                  className="px-4 py-2 bg-gray-700 hover:bg-gray-600 rounded text-white"
                >
                  {strings.setupGuide}
                </button>}
                <button
                  onClick={onDisconnect}
                  className="px-4 py-2 bg-gray-700 hover:bg-gray-600 rounded text-white"
                >
                  {strings.close}
                </button>
              </div>
            </div>
          </StateCard>
        )}
        {status === 'disconnected' && (
          <StateCard label={strings.disconnectedTitle} className="bg-gray-900/50 backdrop-blur-xs">
            <div className="text-center bg-gray-900/70 rounded-xl px-8 py-6 shadow-2xl border border-gray-700/50">
              <p className="text-gray-200 font-medium mb-1">{strings.disconnectedTitle}</p>
              <p className="text-gray-400 text-sm mb-4">{endedCardText}</p>
              <button
                onClick={onDisconnect}
                className="px-4 py-2 bg-accent hover:bg-accent-hover rounded text-white text-sm"
              >
                {strings.close}
              </button>
            </div>
          </StateCard>
        )}
      </div>
    </div>
  );
}
