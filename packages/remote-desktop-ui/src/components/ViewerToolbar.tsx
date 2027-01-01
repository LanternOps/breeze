import { useState, useEffect, useRef } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { Monitor, Wifi, WifiOff, Maximize, Minimize, Keyboard, ClipboardPaste, ChevronDown, X, ArrowLeftRight, Volume2, VolumeX, MousePointer2, Check, Zap, MoreVertical, SlidersHorizontal, Eye, Lock, Camera, Activity } from 'lucide-react';
import type { TransportCapabilities } from '../transports/types';
import { transportHasQualityControls } from '../transportTuning';
import { webrtcSwitchUnavailableReason, shouldShowWebRTCSwitchPill } from '../transportAvailability';
import { detectViewerOs, shortcutLabel } from '../inputSafety';
import { keepInWindow } from './menuInWindow';
import { ClipboardChip } from './ClipboardChip';
import type { ClipboardChipInput } from '../clipboardChip';
import type { BlockLocalInputState } from '../blockLocalInput';
import type { ViewScaling } from '../displayScaling';
import type { KeyboardMode, KeyboardModeSupport } from '../keyboardMode';
import { KeyboardModeControl } from './KeyboardModeControl';
import { formatViewerString, type PlainStringKey, type ViewerStrings } from '../strings/types';
import { useViewerStrings } from '../strings/StringsContext';
import { useFullscreen, type Fullscreen } from '../fullscreen';

const VIEWER_OS = detectViewerOs(typeof navigator === 'undefined' ? '' : navigator.userAgent);

interface MonitorInfo {
  index: number;
  name: string;
  width: number;
  height: number;
  isPrimary: boolean;
}

interface Props {
  fullscreen: Fullscreen;
  status: 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'error';
  hostname: string;
  connectedAt: Date | null;
  reconnectSecondsLeft?: number;
  fps: number;
  transport: 'webrtc' | 'websocket' | 'vnc' | null;
  quality: number;
  scale: number;
  /** Null until the operator chose a limit. */
  maxFps: number | null;
  /** In kbit/s; null until the operator chose a limit. */
  bitrate: number | null;
  pasteProgress: { current: number; total: number } | null;
  /**
   * Set when a paste did not fully land on the remote machine. Without it the
   * progress indicator simply completing is indistinguishable from a paste the
   * agent dropped — see pasteFailureMessage in lib/pasteText.ts.
   */
  pasteNotice: string | null;
  /** Messages that stay until they are closed; under the bar, above the passing ones. */
  warnings?: ReactNode;
  /** A neutral confirmation (e.g. screenshot saved); shown when no error notice is. */
  statusNotice?: string | null;
  remapCmdCtrl: boolean;
  monitors: MonitorInfo[];
  activeMonitor: number;
  sessions: Array<{ sessionId: number; username: string; state: string; type: string; helperConnected: boolean }>;
  activeSessionId: number | null;
  onSwitchSession: (id: number) => void;
  audioEnabled: boolean;
  hasAudioTrack: boolean;
  showRemoteCursor: boolean;
  remoteOs: string | null;
  onRemapCmdCtrlChange: (v: boolean) => void;
  /** Sends a release for every key and mouse button held on the remote. */
  onReleaseAllKeys?: () => void;
  onShowRemoteCursorChange: (v: boolean) => void;
  onConfigChange: (quality: number, scale: number, maxFps: number | null) => void;
  onBitrateChange: (bitrate: number) => void;
  onSwitchMonitor: (index: number) => void;
  onToggleAudio: () => void;
  onSendKeys: (key: string, modifiers: string[]) => void;
  onSendSAS: () => void;
  /** Ctrl+Alt+Del went out a moment ago, and nothing said that it did not work. */
  sasSent?: boolean;
  onLockWorkstation: () => void;
  onPasteAsKeystrokes: () => void;
  onCancelPaste: () => void;
  /** True when a user session is active on the remote device and WebRTC is available (for Switch pill). */
  webRTCAvailable?: boolean;
  /**
   * Whether THIS WebView can construct an RTCPeerConnection at all — distinct
   * from `webRTCAvailable`, which is about the remote device. False on Linux
   * webkit2gtk builds without WebRTC, where offering the switch would produce a
   * dead control (issue #3410). Defaults to true so existing callers are
   * unaffected.
   */
  webrtcSupported?: boolean;
  /** The logged-in username on the remote end (for Switch pill label). */
  remoteUserName?: string | null;
  /** Current desktop state from agent control-channel events. */
  desktopState?: { state: 'loginwindow' | 'user_session' | null; username: string | null };
  /** Called when the user clicks a transport option in the dropdown or Switch pill. */
  onSwitchTransport?: (target: 'webrtc' | 'vnc') => void;
  /** Whether the host allows switching to VNC; without it there is nothing to switch to. */
  vncSwitchAllowed?: boolean;
  /** Capabilities of the active transport session; null = no session yet. */
  capabilities?: TransportCapabilities | null;
  /** Clipboard status chip and its explicit actions (clipboard v2, C4). */
  clipboardChip?: {
    input: ClipboardChipInput;
    onCopyRemote: () => void;
    onSendToRemote: () => void;
  };
  /** View-only (#8241): viewer-local, nothing is sent while on. */
  viewOnly?: boolean;
  onViewOnlyChange?: (v: boolean) => void;
  /** Fit (scale to window) or actual (100%, scroll). */
  viewScaling?: ViewScaling;
  onViewScalingChange?: (mode: ViewScaling) => void;
  /** Block the remote user's keyboard and mouse (#966), rendered from the agent's reply. */
  blockLocalInput?: BlockLocalInputState;
  onToggleBlockLocalInput?: () => void;
  /** Stats overlay (RTT, fps, bitrate, loss, codec, transport), off by default. */
  statsOverlay?: boolean;
  onStatsOverlayChange?: (on: boolean) => void;
  /** Keyboard mode in force (W06): "Type what I see" or "Physical keys". */
  keyboardMode?: KeyboardMode;
  keyboardModeSupport?: KeyboardModeSupport;
  onKeyboardModeChange?: (mode: KeyboardMode) => void;
  /** Screenshot of the current frame, kept on this machine. */
  onCopyScreenshot?: () => void;
  onSaveScreenshot?: () => void;
  /** Gives the keyboard focus back to the remote screen. Called after a mouse click that leaves no menu open. */
  onReturnFocus?: () => void;
  /** Ends the session. Without it there is no button: the page around the viewer has its own. */
  onEndSession?: (byPointer: boolean) => void;
}

interface KeyCombo {
  label: PlainStringKey;
  key: string;
  modifiers: string[];
  description: PlainStringKey;
  action?: 'sas' | 'lock';
}

const WINDOWS_KEY_COMBOS: KeyCombo[] = [
  { label: 'keysCtrlAltDel',  key: 'delete', modifiers: ['ctrl', 'alt'],  description: 'actionSecurityScreen', action: 'sas' },
  { label: 'keysCtrlShiftEsc', key: 'escape', modifiers: ['ctrl', 'shift'], description: 'actionTaskManager' },
  { label: 'keysAltTab',      key: 'tab',    modifiers: ['alt'],           description: 'actionSwitchWindows' },
  { label: 'keysAltF4',       key: 'f4',     modifiers: ['alt'],           description: 'actionCloseWindow' },
  { label: 'keysWinL',        key: 'l',      modifiers: ['win'],           description: 'actionLockWorkstation', action: 'lock' },
  { label: 'keysWinR',        key: 'r',      modifiers: ['win'],           description: 'actionRunDialog' },
  { label: 'keysWinE',        key: 'e',      modifiers: ['win'],           description: 'actionFileExplorer' },
  { label: 'keysWinD',        key: 'd',      modifiers: ['win'],           description: 'actionShowDesktop' },
];

const MACOS_KEY_COMBOS: KeyCombo[] = [
  { label: 'keysCmdOptEsc',   key: 'escape', modifiers: ['cmd', 'alt'],           description: 'actionForceQuit' },
  { label: 'keysCmdTab',      key: 'tab',    modifiers: ['cmd'],                  description: 'actionSwitchApps' },
  { label: 'keysCmdW',        key: 'w',      modifiers: ['cmd'],                  description: 'actionCloseWindow' },
  { label: 'keysCmdQ',        key: 'q',      modifiers: ['cmd'],                  description: 'actionQuitApp' },
  { label: 'keysCmdSpace',    key: 'space',  modifiers: ['cmd'],                  description: 'actionSpotlight' },
  { label: 'keysCmdShift3',   key: '3',      modifiers: ['cmd', 'shift'],         description: 'actionScreenshot' },
  { label: 'keysCtrlCmdQ',    key: 'q',      modifiers: ['ctrl', 'cmd'],          description: 'actionLockScreen' },
  { label: 'keysCmdOptD',     key: 'd',      modifiers: ['cmd', 'alt'],           description: 'actionToggleDock' },
];

const LINUX_KEY_COMBOS: KeyCombo[] = [
  { label: 'keysCtrlAltDel',  key: 'delete', modifiers: ['ctrl', 'alt'],  description: 'actionSystemMenu' },
  { label: 'keysCtrlAltT',    key: 't',      modifiers: ['ctrl', 'alt'],  description: 'actionTerminal' },
  { label: 'keysAltTab',      key: 'tab',    modifiers: ['alt'],           description: 'actionSwitchWindows' },
  { label: 'keysAltF4',       key: 'f4',     modifiers: ['alt'],           description: 'actionCloseWindow' },
  { label: 'keysSuperL',      key: 'l',      modifiers: ['win'],           description: 'actionLockScreen' },
  { label: 'keysSuperE',      key: 'e',      modifiers: ['win'],           description: 'actionFileManager' },
];

function getKeyCombos(osType: string | null): KeyCombo[] {
  switch (osType) {
    case 'macos': return MACOS_KEY_COMBOS;
    case 'linux': return LINUX_KEY_COMBOS;
    case 'windows': case null: return WINDOWS_KEY_COMBOS;
    default:
      console.warn(`Unrecognized remote OS type "${osType}", falling back to Windows key combos`);
      return WINDOWS_KEY_COMBOS;
  }
}

function UserIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM2 14s-1 0-1-1 1-4 7-4 7 3 7 4-1 1-1 1H2Z" />
    </svg>
  );
}

/** "1:05", and "1:00:05" from an hour on. */
export function formatDuration(startDate: Date): string {
  const seconds = Math.floor((Date.now() - startDate.getTime()) / 1000);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function monitorTitle(m: MonitorInfo, strings: ViewerStrings): string {
  const name = m.name || formatViewerString(strings.displayName, { number: m.index + 1 });
  return formatViewerString(m.isPrimary ? strings.displayTitlePrimary : strings.displayTitle, { name, width: m.width, height: m.height });
}

function sessionLabel(s: { sessionId: number; username: string; state: string; type: string }, strings: ViewerStrings): string {
  let name = s.username || formatViewerString(strings.sessionName, { id: s.sessionId });
  if (s.type === 'rdp') name = formatViewerString(strings.sessionRdp, { name });
  if (s.state === 'disconnected') name = formatViewerString(strings.sessionDisconnected, { name });
  return name;
}

export default function ViewerToolbar({
  fullscreen,
  status,
  hostname,
  connectedAt,
  fps,
  transport,
  quality,
  scale,
  maxFps,
  bitrate,
  pasteProgress,
  pasteNotice,
  warnings,
  remapCmdCtrl,
  monitors,
  activeMonitor,
  audioEnabled,
  hasAudioTrack,
  showRemoteCursor,
  remoteOs,
  onRemapCmdCtrlChange,
  onReleaseAllKeys,
  onShowRemoteCursorChange,
  onConfigChange,
  onBitrateChange,
  onSwitchMonitor,
  sessions,
  activeSessionId,
  onSwitchSession,
  onToggleAudio,
  onSendKeys,
  onSendSAS,
  sasSent = false,
  onLockWorkstation,
  onPasteAsKeystrokes,
  onCancelPaste,
  clipboardChip,
  reconnectSecondsLeft,
  webRTCAvailable = false,
  webrtcSupported = true,
  remoteUserName = null,
  desktopState,
  onSwitchTransport,
  vncSwitchAllowed = true,
  capabilities = null,
  viewOnly = false,
  onViewOnlyChange,
  viewScaling = 'fit',
  onViewScalingChange,
  blockLocalInput,
  onToggleBlockLocalInput,
  statusNotice = null,
  statsOverlay = false,
  onStatsOverlayChange,
  onCopyScreenshot,
  onSaveScreenshot,
  keyboardMode = 'text',
  keyboardModeSupport,
  onKeyboardModeChange,
  onReturnFocus,
  onEndSession,
}: Props) {
  const strings = useViewerStrings();
  const MonitorIcon = Monitor as unknown as ComponentType<{ className?: string }>;
  const ConnectedIcon = Wifi as unknown as ComponentType<{ className?: string }>;
  const DisconnectedIcon = WifiOff as unknown as ComponentType<{ className?: string }>;
  const MinimizeIcon = Minimize as unknown as ComponentType<{ className?: string }>;
  const MaximizeIcon = Maximize as unknown as ComponentType<{ className?: string }>;
  const KeyboardIcon = Keyboard as unknown as ComponentType<{ className?: string }>;
  const PasteIcon = ClipboardPaste as unknown as ComponentType<{ className?: string }>;
  const ChevronDownIcon = ChevronDown as unknown as ComponentType<{ className?: string }>;
  const XIcon = X as unknown as ComponentType<{ className?: string }>;
  const SwapIcon = ArrowLeftRight as unknown as ComponentType<{ className?: string }>;
  const VolumeOnIcon = Volume2 as unknown as ComponentType<{ className?: string }>;
  const VolumeOffIcon = VolumeX as unknown as ComponentType<{ className?: string }>;
  const CursorIcon = MousePointer2 as unknown as ComponentType<{ className?: string }>;
  const CheckIcon = Check as unknown as ComponentType<{ className?: string }>;
  const ZapIcon = Zap as unknown as ComponentType<{ className?: string }>;
  const MoreIcon = MoreVertical as unknown as ComponentType<{ className?: string }>;
  const SlidersIcon = SlidersHorizontal as unknown as ComponentType<{ className?: string }>;
  const EyeIcon = Eye as unknown as ComponentType<{ className?: string }>;
  const LockIcon = Lock as unknown as ComponentType<{ className?: string }>;
  const CameraIcon = Camera as unknown as ComponentType<{ className?: string }>;
  const ActivityIcon = Activity as unknown as ComponentType<{ className?: string }>;

  // Transport label: a crisp lucide glyph + text, replacing emoji so the badge
  // matches the rest of the toolbar's monochrome icon vocabulary.
  const renderTransport = (t: 'webrtc' | 'vnc' | 'websocket' | null) => {
    if (t === 'webrtc') return (<><ZapIcon className="w-3 h-3" /><span>WebRTC</span></>);
    if (t === 'vnc') return (<><MonitorIcon className="w-3 h-3" /><span>VNC</span></>);
    return <span>WS</span>;
  };

  const isFullscreen = useFullscreen(fullscreen);
  const [duration, setDuration] = useState('0:00');
  const [keysOpen, setKeysOpen] = useState(false);
  const [transportDropdownOpen, setTransportDropdownOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [qualityOpen, setQualityOpen] = useState(false);
  const [pillDismissed, setPillDismissed] = useState(false);
  const keysDropdownRef = useRef<HTMLDivElement>(null);
  const transportDropdownRef = useRef<HTMLDivElement>(null);
  const moreDropdownRef = useRef<HTMLDivElement>(null);
  const qualityDropdownRef = useRef<HTMLDivElement>(null);

  // A clicked button keeps the browser's focus, so the next letters would be
  // lost and the space bar would press it again (#15023). After a mouse click
  // the focus goes back to the remote screen, unless a menu is open. An
  // operator who works with the keyboard keeps their place in the toolbar.
  const rootRef = useRef<HTMLDivElement>(null);
  const usingPointerRef = useRef(false);
  const [focusReturns, setFocusReturns] = useState(0);
  const returnFocusAfterPointer = () => {
    if (usingPointerRef.current) setFocusReturns((n) => n + 1);
  };
  const onReturnFocusRef = useRef(onReturnFocus);
  onReturnFocusRef.current = onReturnFocus;
  // In an effect: the click's own state change (a menu opening or closing) is on the page by then.
  useEffect(() => {
    if (focusReturns === 0 || rootRef.current?.querySelector('[aria-expanded="true"]')) return;
    onReturnFocusRef.current?.();
  }, [focusReturns]);

  // Update duration every second
  useEffect(() => {
    if (!connectedAt) return;
    const interval = setInterval(() => {
      setDuration(formatDuration(connectedAt));
    }, 1000);
    return () => clearInterval(interval);
  }, [connectedAt]);

  // Close keys dropdown when clicking outside
  useEffect(() => {
    if (!keysOpen) return;
    function onPointerDown(e: PointerEvent) {
      if (keysDropdownRef.current && !keysDropdownRef.current.contains(e.target as Node)) {
        setKeysOpen(false);
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [keysOpen]);

  // Close transport dropdown when clicking outside
  useEffect(() => {
    if (!transportDropdownOpen) return;
    function onPointerDown(e: PointerEvent) {
      if (transportDropdownRef.current && !transportDropdownRef.current.contains(e.target as Node)) {
        setTransportDropdownOpen(false);
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [transportDropdownOpen]);

  // Close the overflow ("More") menu when clicking outside
  useEffect(() => {
    if (!moreOpen) return;
    function onPointerDown(e: PointerEvent) {
      if (moreDropdownRef.current && !moreDropdownRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [moreOpen]);

  // Close the quality popover when clicking outside
  useEffect(() => {
    if (!qualityOpen) return;
    function onPointerDown(e: PointerEvent) {
      if (qualityDropdownRef.current && !qualityDropdownRef.current.contains(e.target as Node)) {
        setQualityOpen(false);
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [qualityOpen]);

  // Close any open menu on Escape (keyboard escape from the toolbar)
  useEffect(() => {
    if (!keysOpen && !transportDropdownOpen && !moreOpen && !qualityOpen) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setKeysOpen(false);
        setTransportDropdownOpen(false);
        setMoreOpen(false);
        setQualityOpen(false);
        returnFocusAfterPointer();
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [keysOpen, transportDropdownOpen, moreOpen, qualityOpen]);

  // Reset pill dismissed state when webRTCAvailable toggles off then back on
  useEffect(() => {
    if (!webRTCAvailable) {
      setPillDismissed(false);
    }
  }, [webRTCAvailable]);

  // Auto-dismiss the "Switch to WebRTC" pill after 30 seconds
  const showSwitchPill = shouldShowWebRTCSwitchPill({
    transport,
    remoteOs,
    webRTCAvailable,
    webrtcSupported,
    pillDismissed,
  });

  useEffect(() => {
    if (!showSwitchPill) return;
    const timer = setTimeout(() => setPillDismissed(true), 30_000);
    return () => clearTimeout(timer);
  }, [showSwitchPill]);

  const toggleFullscreen = async () => {
    try {
      await fullscreen.toggle();
    } catch (err) {
      console.warn('Fullscreen toggle failed:', err);
    }
  };

  const statusColor = {
    connecting: 'text-pending',
    connected: 'text-ok',
    reconnecting: 'text-retry',
    disconnected: 'text-gray-400',
    error: 'text-danger',
  }[status];

  const StatusIcon = status === 'connected' ? ConnectedIcon : DisconnectedIcon;

  const isWebRTC = transport === 'webrtc';

  // Whether the active transport exposes any stream-tuning controls (grouped
  // into the Quality popover so the bar isn't a row of loose sliders/selects).
  const hasQualityControls = transportHasQualityControls(transport, capabilities);

  /** In a narrow window the menu of this control opens at the edge of the bar, not of its button. */
  const menuAtBarEdge = 'max-md:[&>.relative]:static';
  const notice = 'max-w-xl break-words rounded bg-gray-900/95 px-3 py-2 text-xs shadow-lg';

  return (
    <div
      ref={rootRef}
      className="relative flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 bg-gray-800 border-b border-gray-700 text-sm select-none"
      onPointerDownCapture={() => { usingPointerRef.current = true; }}
      onKeyDownCapture={(e) => { if (e.key !== 'Escape') usingPointerRef.current = false; }}
      onClick={(e) => {
        // detail 0: the button was pressed with Enter, Space or an assistive tool.
        if (e.detail === 0) return;
        // A list or a slider is still in use after the click on it.
        if ((e.target as Element).closest('select, input, label')) return;
        returnFocusAfterPointer();
      }}
    >
      {/* Connection info */}
      <div className="flex min-w-0 items-center gap-2">
        <MonitorIcon className="w-4 h-4 shrink-0 text-gray-400" />
        <span className="min-w-0 break-all text-gray-200 font-medium">{hostname || strings.hostnamePending}</span>
        <StatusIcon className={`w-3.5 h-3.5 ${statusColor}`} />
        {connectedAt && (
          <span className="text-gray-500 text-xs">{duration}</span>
        )}
      </div>

      <div className="w-px h-5 bg-gray-600" />

      {/* Transport indicator — dropdown on macOS, static badge elsewhere */}
      {transport && (
        <>
          {remoteOs === 'macos' && vncSwitchAllowed ? (
            <div className="relative" ref={transportDropdownRef}>
              <button
                onClick={() => setTransportDropdownOpen(!transportDropdownOpen)}
                className={`flex items-center gap-1 text-xs px-1.5 py-0.5 rounded font-medium border ${
                  transport === 'webrtc'
                    ? 'bg-green-900/50 text-green-400 border-green-800 hover:bg-green-900/70'
                    : 'bg-blue-900/50 text-blue-400 border-blue-800 hover:bg-blue-900/70'
                }`}
                title={strings.switchTransport}
                aria-expanded={transportDropdownOpen}
              >
                <span className="flex items-center gap-1">{renderTransport(transport)}</span>
                <ChevronDownIcon className="w-3 h-3" />
              </button>

              {transportDropdownOpen && (
                <div ref={keepInWindow} className="absolute left-0 top-full mt-1 w-40 bg-gray-800 border border-gray-600 rounded-lg shadow-xl z-50 py-1">
                  {(['webrtc', 'vnc'] as const).map((opt) => {
                    const isActive = transport === opt;
                    // Non-null only for 'webrtc', and only when something makes
                    // the switch impossible — a WebView with no WebRTC, or a
                    // remote sitting at the login window. Doubles as the tooltip
                    // so a greyed-out row always says why (issue #3410).
                    const unavailableReason =
                      opt === 'webrtc'
                        ? webrtcSwitchUnavailableReason({
                            webrtcSupported,
                            desktopState: desktopState?.state,
                          })
                        : null;
                    const isUnavailable = unavailableReason !== null;
                    return (
                      <button
                        key={opt}
                        // Deliberately NOT `disabled` when unavailable: browsers
                        // suppress pointer events on disabled controls, so the
                        // `title` explaining WHY would never appear and the row
                        // would be an unfocusable grey blank. aria-disabled +
                        // the no-op click below gives the same semantics while
                        // keeping the tooltip and screen-reader text.
                        disabled={isActive}
                        aria-disabled={isUnavailable || undefined}
                        onClick={() => {
                          if (!isActive && !isUnavailable) {
                            onSwitchTransport?.(opt);
                          }
                          setTransportDropdownOpen(false);
                        }}
                        title={unavailableReason ? strings[unavailableReason] : undefined}
                        className={`w-full flex items-center justify-between px-3 py-1.5 text-xs text-left ${
                          isActive
                            ? 'text-gray-200 cursor-default'
                            : isUnavailable
                            ? 'text-gray-500 cursor-not-allowed'
                            : 'text-gray-300 hover:bg-gray-700'
                        }`}
                      >
                        <span className="flex items-center gap-1.5">{renderTransport(opt)}</span>
                        {isActive && <CheckIcon className="w-3 h-3 text-ok" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <span className={`inline-flex items-center gap-1 text-xs px-1.5 py-0.5 rounded font-medium ${
              isWebRTC
                ? 'bg-green-900/50 text-green-400 border border-green-800'
                : 'bg-blue-900/50 text-blue-400 border border-blue-800'
            }`}>
              {renderTransport(transport)}
            </span>
          )}

          {/* "Switch to WebRTC" pill — VNC + macOS + webRTCAvailable */}
          {showSwitchPill && (
            <div className="flex items-center gap-1 px-2 py-0.5 bg-green-900/40 border border-green-700 rounded text-xs text-green-300">
              <button
                onClick={() => {
                  onSwitchTransport?.('webrtc');
                  setPillDismissed(true);
                }}
                className="hover:text-green-100"
                title={strings.switchToWebRTC}
              >
                {remoteUserName ? formatViewerString(strings.userLoggedIn, { user: remoteUserName }) : strings.unknownUserLoggedIn}
              </button>
              <button
                onClick={() => setPillDismissed(true)}
                className="ml-1 text-green-500 hover:text-green-200"
                title={strings.dismiss}
              >
                <XIcon className="w-3 h-3" />
              </button>
            </div>
          )}

          <div className="w-px h-5 bg-gray-600" />
        </>
      )}

      {/* FPS (read-only telemetry) */}
      <span className="text-gray-400 text-xs tabular-nums">{formatViewerString(strings.fps, { fps })}</span>

      {/* Quality popover — groups the per-transport stream tuning so the bar
          shows read-only telemetry, not a row of loose sliders and selects. */}
      {hasQualityControls && (
        <>
          <div className="w-px h-5 bg-gray-600" />
          <div className="relative" ref={qualityDropdownRef}>
            <button
              onClick={() => setQualityOpen(!qualityOpen)}
              className={`flex items-center gap-1 px-2 py-1 text-xs rounded ${
                qualityOpen ? 'text-white bg-gray-700' : 'text-gray-300 hover:text-white hover:bg-gray-700'
              }`}
              title={strings.streamQuality}
              aria-haspopup="menu"
              aria-expanded={qualityOpen}
            >
              <SlidersIcon className="w-3.5 h-3.5" />
              <span>{strings.quality}</span>
              <ChevronDownIcon className="w-3 h-3" />
            </button>

            {qualityOpen && (
              <div ref={keepInWindow} role="menu" className="absolute left-0 top-full mt-1 w-60 bg-gray-800 border border-gray-600 rounded-lg shadow-xl z-50 p-3 flex flex-col gap-3">
                {/* WebRTC: Max bitrate */}
                {capabilities?.bitrateControl && transport === 'webrtc' && (
                  <label className="flex flex-col gap-1.5">
                    <span className="flex items-center justify-between text-gray-300 text-xs">
                      <span>{strings.maxBitrate}</span>
                      <span className="text-gray-400 tabular-nums">
                        {bitrate === null ? strings.automatic : bitrate >= 1000
                          ? formatViewerString(strings.maxBitrateMbps, { value: (bitrate / 1000).toFixed(1) })
                          : formatViewerString(strings.maxBitrateKbps, { value: bitrate })}
                      </span>
                    </span>
                    <input
                      type="range"
                      min="500"
                      max="15000"
                      step="250"
                      // Without a limit at the end of the range; only a move chooses one.
                      value={bitrate ?? 15000}
                      aria-valuetext={bitrate === null ? strings.automatic : undefined}
                      onChange={(e) => onBitrateChange(parseInt(e.target.value))}
                      className="w-full h-1 accent-accent"
                    />
                  </label>
                )}

                {/* WebSocket: Quality / Scale / FPS limit */}
                {transport === 'websocket' && (
                  <>
                    <label className="flex flex-col gap-1.5">
                      <span className="flex items-center justify-between text-gray-300 text-xs">
                        <span>{strings.jpegQuality}</span>
                        <span className="text-gray-400 tabular-nums">{quality}</span>
                      </span>
                      <input
                        type="range"
                        min="10"
                        max="100"
                        step="5"
                        value={quality}
                        onChange={(e) => onConfigChange(parseInt(e.target.value), scale, maxFps)}
                        className="w-full h-1 accent-accent"
                      />
                    </label>

                    <label className="flex items-center justify-between gap-3 text-gray-300 text-xs">
                      <span>{strings.scale}</span>
                      <select
                        value={scale}
                        onChange={(e) => onConfigChange(quality, parseFloat(e.target.value), maxFps)}
                        className="bg-gray-700 text-gray-200 text-xs rounded px-2 py-1 border border-gray-600"
                      >
                        <option value={0.25}>25%</option>
                        <option value={0.5}>50%</option>
                        <option value={0.75}>75%</option>
                        <option value={1.0}>100%</option>
                      </select>
                    </label>

                    <label className="flex items-center justify-between gap-3 text-gray-300 text-xs">
                      <span>{strings.fpsLimit}</span>
                      <select
                        value={maxFps ?? ''}
                        onChange={(e) => onConfigChange(quality, scale, parseInt(e.target.value))}
                        className="bg-gray-700 text-gray-200 text-xs rounded px-2 py-1 border border-gray-600"
                      >
                        {maxFps === null && <option value="" disabled>{strings.automatic}</option>}
                        <option value={5}>5</option>
                        <option value={10}>10</option>
                        <option value={15}>15</option>
                        <option value={20}>20</option>
                        <option value={30}>30</option>
                      </select>
                    </label>
                  </>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {/* Monitor picker (only shown with 2+ monitors when transport supports it) */}
      {capabilities?.monitors && monitors.length > 1 && (
        <>
          <div className="w-px h-5 bg-gray-600" />
          <div className="flex items-center gap-1">
            {monitors.map((m) => (
              <button
                key={m.index}
                onClick={() => onSwitchMonitor(m.index)}
                title={monitorTitle(m, strings)}
                aria-pressed={activeMonitor === m.index}
                className={`p-1 rounded transition-colors ${
                  activeMonitor === m.index
                    ? 'text-accent-soft bg-accent/20'
                    : 'text-gray-500 hover:text-gray-300 hover:bg-gray-700'
                }`}
              >
                <span className="relative inline-flex items-center justify-center w-4 h-4">
                  <MonitorIcon className="w-4 h-4" />
                  <span className="absolute text-[7px] font-bold leading-none" style={{ marginTop: '-2px' }}>{m.index + 1}</span>
                </span>
              </button>
            ))}
          </div>
        </>
      )}

      {/* Session picker dropdown (only shown with 2+ sessions when transport supports it) */}
      {capabilities?.sessionSwitch && sessions.length > 1 && (
        <>
          <div className="w-px h-5 bg-gray-600" />
          <div className="flex items-center gap-1.5">
            <UserIcon className="w-3 h-3 text-gray-400" />
            <select
              aria-label={strings.session}
              value={activeSessionId ?? ''}
              onChange={(e) => onSwitchSession(Number(e.target.value))}
              className="bg-gray-700 text-gray-300 text-xs rounded px-1 py-0.5 border border-gray-600"
            >
              {/* The viewer is not told which session it attached to; never show another user as current. */}
              {activeSessionId == null && <option value="" disabled>{strings.session}</option>}
              {sessions.map((s) => (
                <option key={s.sessionId} value={s.sessionId}>
                  {sessionLabel(s, strings)}
                </option>
              ))}
            </select>
          </div>
        </>
      )}

      {/* Reconnecting indicator */}
      {status === 'reconnecting' && reconnectSecondsLeft != null && (
        <span className="text-xs text-retry animate-pulse">
          {formatViewerString(strings.reconnectingSeconds, { seconds: reconnectSecondsLeft })}
        </span>
      )}

      {/* On a line of its own when the window is narrow. At the right side, where its menus open. */}
      <div className="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
      {/* ── Primary actions: the controls a tech reaches for every session ── */}

      {clipboardChip && (
        <div className={menuAtBarEdge}>
        <ClipboardChip
          input={clipboardChip.input}
          onCopyRemote={clipboardChip.onCopyRemote}
          onSendToRemote={clipboardChip.onSendToRemote}
        />
        </div>
      )}

      {/* Paste as Keystrokes */}
      <button
        onClick={onPasteAsKeystrokes}
        disabled={!!pasteProgress || viewOnly}
        className="flex items-center gap-1 px-2 py-1 text-xs text-gray-300 hover:text-white hover:bg-gray-700 rounded disabled:opacity-40 disabled:cursor-not-allowed"
        title={formatViewerString(strings.pasteTextTitle, { shortcut: shortcutLabel('V', VIEWER_OS, strings) })}
      >
        <PasteIcon className="w-3.5 h-3.5" />
        <span>{strings.pasteText}</span>
      </button>

      {/* Send Keys dropdown */}
      <div className="relative" ref={keysDropdownRef}>
        <button
          onClick={() => setKeysOpen(!keysOpen)}
          disabled={viewOnly}
          className="flex items-center gap-1 px-2 py-1 text-xs text-gray-300 hover:text-white hover:bg-gray-700 rounded disabled:opacity-40 disabled:cursor-not-allowed"
          title={viewOnly ? strings.unavailableInViewOnly : strings.sendKeysTitle}
          aria-expanded={keysOpen}
        >
          <KeyboardIcon className="w-3.5 h-3.5" />
          <span>{strings.sendKeys}</span>
          <ChevronDownIcon className="w-3 h-3" />
        </button>

        {keysOpen && (
          <div ref={keepInWindow} className="absolute right-0 top-full mt-1 w-56 bg-gray-800 border border-gray-600 rounded-lg shadow-xl z-50 py-1">
            {getKeyCombos(remoteOs)
              .filter((combo) => {
                // SAS requires sas capability; lock workstation also requires it (Windows only anyway)
                if (combo.action === 'sas' && !capabilities?.sas) return false;
                if (combo.action === 'lock' && !capabilities?.sas) return false;
                return true;
              })
              .map((combo) => (
                <button
                  key={combo.label}
                  onClick={() => {
                    switch (combo.action) {
                      case 'sas':
                        onSendSAS();
                        break;
                      case 'lock':
                        onLockWorkstation();
                        break;
                      default:
                        onSendKeys(combo.key, combo.modifiers);
                    }
                    setKeysOpen(false);
                  }}
                  className="w-full flex items-center justify-between px-3 py-1.5 text-xs hover:bg-gray-700 text-left"
                >
                  <span className="text-gray-200 font-mono">{strings[combo.label]}</span>
                  <span className="text-gray-500">{strings[combo.description]}</span>
                </button>
              ))}
          </div>
        )}
      </div>

      {/* Keyboard mode (W06): type what I see vs physical keys */}
      {keyboardModeSupport && onKeyboardModeChange && (
        <div className={menuAtBarEdge}>
        <KeyboardModeControl
          mode={keyboardMode}
          support={keyboardModeSupport}
          onChange={onKeyboardModeChange}
          disabled={viewOnly}
        />
        </div>
      )}

      <button
        data-testid="toggle-fullscreen"
        onClick={toggleFullscreen}
        className="p-1 text-gray-400 hover:text-white hover:bg-gray-700 rounded"
        title={formatViewerString(isFullscreen ? strings.exitFullscreen : strings.fullscreen, { shortcut: shortcutLabel('F', VIEWER_OS, strings) })}
      >
        {isFullscreen ? <MinimizeIcon className="w-4 h-4" /> : <MaximizeIcon className="w-4 h-4" />}
      </button>

      {/* ── Overflow menu: set-once session toggles ──────────────────────── */}
      <div className="w-px h-5 bg-gray-600" />
      <div className="relative" ref={moreDropdownRef}>
        <button
          onClick={() => setMoreOpen(!moreOpen)}
          className={`p-1 rounded ${moreOpen ? 'text-white bg-gray-700' : 'text-gray-400 hover:text-white hover:bg-gray-700'}`}
          title={strings.moreOptions}
          aria-haspopup="menu"
          aria-expanded={moreOpen}
        >
          <MoreIcon className="w-4 h-4" />
        </button>

        {moreOpen && (
          <div ref={keepInWindow} role="menu" className="absolute right-0 top-full mt-1 w-56 bg-gray-800 border border-gray-600 rounded-lg shadow-xl z-50 py-1">
            <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">{strings.sessionOptions}</div>

            {/* Remote audio (only when the transport carries an audio track) */}
            {capabilities?.audio && hasAudioTrack && (
              <button
                role="menuitemcheckbox"
                aria-checked={audioEnabled}
                onClick={onToggleAudio}
                className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-xs text-left text-gray-200 hover:bg-gray-700"
              >
                <span className="flex items-center gap-2">
                  {audioEnabled ? <VolumeOnIcon className="w-3.5 h-3.5" /> : <VolumeOffIcon className="w-3.5 h-3.5" />}
                  {strings.remoteAudio}
                </span>
                {audioEnabled && <CheckIcon className="w-3 h-3 text-accent-soft" />}
              </button>
            )}

            {/* Cmd↔Ctrl remap */}
            <button
              role="menuitemcheckbox"
              aria-checked={remapCmdCtrl}
              onClick={() => onRemapCmdCtrlChange(!remapCmdCtrl)}
              className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-xs text-left text-gray-200 hover:bg-gray-700"
            >
              <span className="flex items-center gap-2">
                <SwapIcon className="w-3.5 h-3.5" />
                {strings.remapCmdCtrl}
              </span>
              {remapCmdCtrl && <CheckIcon className="w-3 h-3 text-accent-soft" />}
            </button>

            {/* Unstick keys: a release for everything the remote believes is held */}
            {onReleaseAllKeys && (
              <button
                role="menuitem"
                onClick={() => { onReleaseAllKeys(); setMoreOpen(false); }}
                title={formatViewerString(strings.releaseStuckKeysTitle, { shortcut: shortcutLabel('R', VIEWER_OS, strings) })}
                className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-left text-gray-200 hover:bg-gray-700"
              >
                <KeyboardIcon className="w-3.5 h-3.5" />
                {strings.releaseStuckKeys}
              </button>
            )}

            {/* View-only: viewer-local guard against accidental input */}
            {onViewOnlyChange && (
              <button
                role="menuitemcheckbox"
                aria-checked={viewOnly}
                data-testid="toggle-view-only"
                onClick={() => onViewOnlyChange(!viewOnly)}
                title={strings.viewOnlyTitle}
                className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-xs text-left text-gray-200 hover:bg-gray-700"
              >
                <span className="flex items-center gap-2">
                  <EyeIcon className="w-3.5 h-3.5" />
                  {strings.viewOnly}
                </span>
                {viewOnly && <CheckIcon className="w-3 h-3 text-accent-soft" />}
              </button>
            )}

            {/* Block the remote user's input (#966): WebRTC control channel only */}
            {onToggleBlockLocalInput && transport === 'webrtc' && (
              <button
                role="menuitemcheckbox"
                aria-checked={!!blockLocalInput?.blocked}
                data-testid="toggle-block-local-input"
                onClick={onToggleBlockLocalInput}
                disabled={blockLocalInput?.pending || blockLocalInput?.supported === false}
                title={blockLocalInput?.supported === false
                  ? strings.blockRemoteInputUnsupported
                  : strings.blockRemoteInputTitle}
                className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-xs text-left text-gray-200 hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
              >
                <span className="flex items-center gap-2">
                  <LockIcon className="w-3.5 h-3.5" />
                  {blockLocalInput?.pending ? strings.blockRemoteInputPending : strings.blockRemoteInput}
                </span>
                {blockLocalInput?.blocked && <CheckIcon className="w-3 h-3 text-accent-soft" />}
              </button>
            )}

            {/* Stats overlay */}
            {onStatsOverlayChange && (
              <button
                role="menuitemcheckbox"
                aria-checked={statsOverlay}
                data-testid="toggle-stats-overlay"
                onClick={() => onStatsOverlayChange(!statsOverlay)}
                className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-xs text-left text-gray-200 hover:bg-gray-700"
              >
                <span className="flex items-center gap-2">
                  <ActivityIcon className="w-3.5 h-3.5" />
                  {strings.statsOverlay}
                </span>
                {statsOverlay && <CheckIcon className="w-3 h-3 text-accent-soft" />}
              </button>
            )}

            {/* Screenshot of the current frame: local only */}
            {onCopyScreenshot && (
              <button
                role="menuitem"
                data-testid="copy-screenshot"
                disabled={status !== 'connected'}
                onClick={() => { onCopyScreenshot(); setMoreOpen(false); }}
                className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-left text-gray-200 hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
              >
                <CameraIcon className="w-3.5 h-3.5" />
                {strings.copyScreenshot}
              </button>
            )}
            {onSaveScreenshot && (
              <button
                role="menuitem"
                data-testid="save-screenshot"
                disabled={status !== 'connected'}
                onClick={() => { onSaveScreenshot(); setMoreOpen(false); }}
                className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-left text-gray-200 hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
              >
                <CameraIcon className="w-3.5 h-3.5" />
                {strings.saveScreenshot}
              </button>
            )}

            {/* View scaling: fit to window or 100% with scrolling */}
            {onViewScalingChange && (
              <>
                <div className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">{strings.scaling}</div>
                {(['fit', 'actual'] as const).map((mode) => (
                  <button
                    key={mode}
                    role="menuitemradio"
                    aria-checked={viewScaling === mode}
                    data-testid={`view-scaling-${mode}`}
                    onClick={() => onViewScalingChange(mode)}
                    className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-xs text-left text-gray-200 hover:bg-gray-700"
                  >
                    <span>{mode === 'fit' ? strings.scalingFit : strings.scalingActual}</span>
                    {viewScaling === mode && <CheckIcon className="w-3 h-3 text-accent-soft" />}
                  </button>
                ))}
              </>
            )}

            {/* Remote cursor overlay (WebRTC only) */}
            <button
              role="menuitemcheckbox"
              aria-checked={showRemoteCursor}
              onClick={() => onShowRemoteCursorChange(!showRemoteCursor)}
              disabled={transport !== 'webrtc'}
              title={transport !== 'webrtc' ? strings.remoteCursorNeedsWebRTC : undefined}
              className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-xs text-left text-gray-200 hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
            >
              <span className="flex items-center gap-2">
                <CursorIcon className="w-3.5 h-3.5" />
                {strings.remoteCursor}
              </span>
              {showRemoteCursor && transport === 'webrtc' && <CheckIcon className="w-3 h-3 text-accent-soft" />}
            </button>
          </div>
        )}
      </div>

      {onEndSession && (
        <button
          data-testid="end-session"
          onClick={(e) => onEndSession(e.detail > 0)}
          className="rounded bg-red-900/60 px-2 py-1 text-xs text-red-100 hover:bg-red-700 hover:text-white"
        >
          {strings.endSession}
        </button>
      )}
      </div>

      {/* Over the picture, so that no message moves it under the mouse. */}
      <div className="pointer-events-none absolute right-3 top-full z-40 mt-2 flex max-w-[calc(100%-1.5rem)] flex-col items-end gap-1">
        {warnings}
        {/* SAS sent flash */}
        {sasSent && (
          <span className={`${notice} text-pending`}>{strings.sasSent}</span>
        )}

        {/* Paste progress indicator */}
        {pasteProgress && (
          <div className={`${notice} pointer-events-auto flex items-center gap-1.5 text-pending`}>
            <span>{formatViewerString(strings.pasting, { current: pasteProgress.current, total: pasteProgress.total })}</span>
            <button
              onClick={onCancelPaste}
              className="p-0.5 hover:bg-gray-700 rounded"
              title={strings.cancelPaste}
            >
              <XIcon className="w-3 h-3" />
            </button>
          </div>
        )}

        {/* Paste or input notice — transient, cleared on a timer by DesktopViewer. Always
            there and never `hidden`, so that a screen reader hears of the text. */}
        <span
          role="status"
          data-testid="input-notice"
          className={`${notice} text-red-300 empty:sr-only`}
        >
          {pasteNotice}
        </span>
        {!pasteNotice && statusNotice && (
          <span role="status" className={`${notice} text-gray-200`}>
            {statusNotice}
          </span>
        )}
      </div>
    </div>
  );
}
