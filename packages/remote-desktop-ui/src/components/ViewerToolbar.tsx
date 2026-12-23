import { useState, useEffect, useRef } from 'react';
import type { ComponentType } from 'react';
import { Monitor, Wifi, WifiOff, Maximize, Minimize, Keyboard, ClipboardPaste, ChevronDown, X, ArrowLeftRight, Volume2, VolumeX, MousePointer2, Check, Zap, MoreVertical, SlidersHorizontal, Eye, Lock, Camera, Activity } from 'lucide-react';
import type { TransportCapabilities } from '../transports/types';
import { transportHasQualityControls } from '../transportTuning';
import { webrtcSwitchUnavailableReason, shouldShowWebRTCSwitchPill } from '../transportAvailability';
import { detectViewerOs, shortcutLabel } from '../inputSafety';
import { ClipboardChip } from './ClipboardChip';
import type { ClipboardChipInput } from '../clipboardChip';
import type { BlockLocalInputState } from '../blockLocalInput';
import type { ViewScaling } from '../displayScaling';
import type { KeyboardMode, KeyboardModeSupport } from '../keyboardMode';
import { KeyboardModeControl } from './KeyboardModeControl';

const VIEWER_OS = detectViewerOs(typeof navigator === 'undefined' ? '' : navigator.userAgent);

interface MonitorInfo {
  index: number;
  name: string;
  width: number;
  height: number;
  isPrimary: boolean;
}

interface Props {
  status: 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'error';
  hostname: string;
  connectedAt: Date | null;
  reconnectSecondsLeft?: number;
  fps: number;
  transport: 'webrtc' | 'websocket' | 'vnc' | null;
  quality: number;
  scale: number;
  maxFps: number;
  bitrate: number;
  pasteProgress: { current: number; total: number } | null;
  /**
   * Set when a paste did not fully land on the remote machine. Without it the
   * progress indicator simply completing is indistinguishable from a paste the
   * agent dropped — see pasteFailureMessage in lib/pasteText.ts.
   */
  pasteNotice: string | null;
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
  onConfigChange: (quality: number, scale: number, maxFps: number) => void;
  onBitrateChange: (bitrate: number) => void;
  onSwitchMonitor: (index: number) => void;
  onToggleAudio: () => void;
  onSendKeys: (key: string, modifiers: string[]) => void;
  onSendSAS: () => void;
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
  /**
   * The server previews the multi-display picker (`remote_multi_monitor` in the connect exchange's
   * `previewFeatures`). Absent (an older API) means hidden.
   */
  multiMonitorAvailable?: boolean;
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
}

interface KeyCombo {
  label: string;
  key: string;
  modifiers: string[];
  description: string;
  action?: 'sas' | 'lock';
}

const WINDOWS_KEY_COMBOS: KeyCombo[] = [
  { label: 'Ctrl+Alt+Del',    key: 'delete', modifiers: ['ctrl', 'alt'],  description: 'Security screen', action: 'sas' },
  { label: 'Ctrl+Shift+Esc',  key: 'escape', modifiers: ['ctrl', 'shift'], description: 'Task Manager' },
  { label: 'Alt+Tab',         key: 'tab',    modifiers: ['alt'],           description: 'Switch windows' },
  { label: 'Alt+F4',          key: 'f4',     modifiers: ['alt'],           description: 'Close window' },
  { label: 'Win+L',           key: 'l',      modifiers: ['win'],           description: 'Lock workstation', action: 'lock' },
  { label: 'Win+R',           key: 'r',      modifiers: ['win'],           description: 'Run dialog' },
  { label: 'Win+E',           key: 'e',      modifiers: ['win'],           description: 'File Explorer' },
  { label: 'Win+D',           key: 'd',      modifiers: ['win'],           description: 'Show desktop' },
];

const MACOS_KEY_COMBOS: KeyCombo[] = [
  { label: 'Cmd+Opt+Esc',     key: 'escape', modifiers: ['cmd', 'alt'],           description: 'Force Quit' },
  { label: 'Cmd+Tab',         key: 'tab',    modifiers: ['cmd'],                  description: 'Switch apps' },
  { label: 'Cmd+W',           key: 'w',      modifiers: ['cmd'],                  description: 'Close window' },
  { label: 'Cmd+Q',           key: 'q',      modifiers: ['cmd'],                  description: 'Quit app' },
  { label: 'Cmd+Space',       key: 'space',  modifiers: ['cmd'],                  description: 'Spotlight' },
  { label: 'Cmd+Shift+3',     key: '3',      modifiers: ['cmd', 'shift'],         description: 'Screenshot' },
  { label: 'Ctrl+Cmd+Q',      key: 'q',      modifiers: ['ctrl', 'cmd'],          description: 'Lock screen' },
  { label: 'Cmd+Opt+D',       key: 'd',      modifiers: ['cmd', 'alt'],           description: 'Show/hide Dock' },
];

const LINUX_KEY_COMBOS: KeyCombo[] = [
  { label: 'Ctrl+Alt+Del',    key: 'delete', modifiers: ['ctrl', 'alt'],  description: 'System menu' },
  { label: 'Ctrl+Alt+T',      key: 't',      modifiers: ['ctrl', 'alt'],  description: 'Terminal' },
  { label: 'Alt+Tab',         key: 'tab',    modifiers: ['alt'],           description: 'Switch windows' },
  { label: 'Alt+F4',          key: 'f4',     modifiers: ['alt'],           description: 'Close window' },
  { label: 'Super+L',         key: 'l',      modifiers: ['win'],           description: 'Lock screen' },
  { label: 'Super+E',         key: 'e',      modifiers: ['win'],           description: 'File manager' },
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

function formatDuration(startDate: Date): string {
  const seconds = Math.floor((Date.now() - startDate.getTime()) / 1000);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export default function ViewerToolbar({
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
  multiMonitorAvailable = false,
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
}: Props) {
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

  const [isFullscreen, setIsFullscreen] = useState(!!document.fullscreenElement);
  const [duration, setDuration] = useState('0:00');
  const [keysOpen, setKeysOpen] = useState(false);
  const [sasFlash, setSasFlash] = useState(false);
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

  // Sync fullscreen state with browser (handles Escape key exit, etc.)
  useEffect(() => {
    function onFullscreenChange() {
      setIsFullscreen(!!document.fullscreenElement);
    }
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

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
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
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

  return (
    <div
      ref={rootRef}
      className="flex items-center gap-3 px-3 py-1.5 bg-gray-800 border-b border-gray-700 text-sm select-none"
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
      <div className="flex items-center gap-2">
        <MonitorIcon className="w-4 h-4 text-gray-400" />
        <span className="text-gray-200 font-medium">{hostname || 'Connecting…'}</span>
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
                title="Switch transport"
                aria-expanded={transportDropdownOpen}
              >
                <span className="flex items-center gap-1">{renderTransport(transport)}</span>
                <ChevronDownIcon className="w-3 h-3" />
              </button>

              {transportDropdownOpen && (
                <div className="absolute left-0 top-full mt-1 w-40 bg-gray-800 border border-gray-600 rounded-lg shadow-xl z-50 py-1">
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
                        title={unavailableReason ?? undefined}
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
                title="Switch to WebRTC"
              >
                {remoteUserName ? `${remoteUserName} logged in — Switch to WebRTC` : 'User logged in — Switch to WebRTC'}
              </button>
              <button
                onClick={() => setPillDismissed(true)}
                className="ml-1 text-green-500 hover:text-green-200"
                title="Dismiss"
              >
                <XIcon className="w-3 h-3" />
              </button>
            </div>
          )}

          <div className="w-px h-5 bg-gray-600" />
        </>
      )}

      {/* FPS (read-only telemetry) */}
      <span className="text-gray-400 text-xs tabular-nums">{fps} FPS</span>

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
              title="Stream quality"
              aria-haspopup="menu"
              aria-expanded={qualityOpen}
            >
              <SlidersIcon className="w-3.5 h-3.5" />
              <span>Quality</span>
              <ChevronDownIcon className="w-3 h-3" />
            </button>

            {qualityOpen && (
              <div role="menu" className="absolute left-0 top-full mt-1 w-60 bg-gray-800 border border-gray-600 rounded-lg shadow-xl z-50 p-3 flex flex-col gap-3">
                {/* WebRTC: Max bitrate */}
                {capabilities?.bitrateControl && transport === 'webrtc' && (
                  <label className="flex flex-col gap-1.5">
                    <span className="flex items-center justify-between text-gray-300 text-xs">
                      <span>Max bitrate</span>
                      <span className="text-gray-400 tabular-nums">
                        {bitrate >= 1000 ? `${(bitrate / 1000).toFixed(1)} Mbps` : `${bitrate} Kbps`}
                      </span>
                    </span>
                    <input
                      type="range"
                      min="500"
                      max="15000"
                      step="250"
                      value={bitrate}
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
                        <span>Quality</span>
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
                      <span>Scale</span>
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
                      <span>FPS limit</span>
                      <select
                        value={maxFps}
                        onChange={(e) => onConfigChange(quality, scale, parseInt(e.target.value))}
                        className="bg-gray-700 text-gray-200 text-xs rounded px-2 py-1 border border-gray-600"
                      >
                        <option value={5}>5</option>
                        <option value={10}>10</option>
                        <option value={15}>15</option>
                        <option value={20}>20</option>
                        <option value={30}>30</option>
                        <option value={60}>60</option>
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
      {multiMonitorAvailable && capabilities?.monitors && monitors.length > 1 && (
        <>
          <div className="w-px h-5 bg-gray-600" />
          <div className="flex items-center gap-1">
            {monitors.map((m) => (
              <button
                key={m.index}
                onClick={() => onSwitchMonitor(m.index)}
                title={`${m.name || `Display ${m.index + 1}`}${m.isPrimary ? ' (Primary)' : ''} ${m.width}x${m.height}`}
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
              aria-label="Session"
              value={activeSessionId ?? ''}
              onChange={(e) => onSwitchSession(Number(e.target.value))}
              className="bg-gray-700 text-gray-300 text-xs rounded px-1 py-0.5 border border-gray-600"
            >
              {/* The viewer is not told which session it attached to; never show another user as current. */}
              {activeSessionId == null && <option value="" disabled>Session</option>}
              {sessions.map((s) => (
                <option key={s.sessionId} value={s.sessionId}>
                  {s.username || `Session ${s.sessionId}`}
                  {s.type === 'rdp' ? ' (RDP)' : ''}
                  {s.state === 'disconnected' ? ' - disconnected' : ''}
                </option>
              ))}
            </select>
          </div>
        </>
      )}

      <div className="flex-1" />

      {/* Reconnecting indicator */}
      {status === 'reconnecting' && reconnectSecondsLeft != null && (
        <span className="text-xs text-retry animate-pulse">
          Reconnecting… ({reconnectSecondsLeft}s)
        </span>
      )}

      {/* SAS sent flash */}
      {sasFlash && (
        <span className="text-xs text-pending animate-pulse">Ctrl+Alt+Del sent</span>
      )}

      {/* Paste progress indicator */}
      {pasteProgress && (
        <div className="flex items-center gap-1.5 text-xs text-pending">
          <span>Pasting {pasteProgress.current}/{pasteProgress.total}</span>
          <button
            onClick={onCancelPaste}
            className="p-0.5 hover:bg-gray-700 rounded"
            title="Cancel paste"
          >
            <XIcon className="w-3 h-3" />
          </button>
        </div>
      )}

      {/* Paste failure notice — transient, cleared on a timer by DesktopViewer */}
      {pasteNotice && (
        <span className="text-xs text-red-400 max-w-xs truncate" title={pasteNotice}>
          {pasteNotice}
        </span>
      )}
      {!pasteNotice && statusNotice && (
        <span role="status" className="text-xs text-gray-300 max-w-xs truncate" title={statusNotice}>
          {statusNotice}
        </span>
      )}

      {/* Divider between status/telemetry and the primary action group */}
      <div className="w-px h-5 bg-gray-600" />

      {/* ── Primary actions: the controls a tech reaches for every session ── */}

      {clipboardChip && (
        <ClipboardChip
          input={clipboardChip.input}
          onCopyRemote={clipboardChip.onCopyRemote}
          onSendToRemote={clipboardChip.onSendToRemote}
        />
      )}

      {/* Paste as Keystrokes */}
      <button
        onClick={onPasteAsKeystrokes}
        disabled={!!pasteProgress || viewOnly}
        className="flex items-center gap-1 px-2 py-1 text-xs text-gray-300 hover:text-white hover:bg-gray-700 rounded disabled:opacity-40 disabled:cursor-not-allowed"
        title={`Paste clipboard text as keystrokes (${shortcutLabel('V', VIEWER_OS)})`}
      >
        <PasteIcon className="w-3.5 h-3.5" />
        <span>Paste Text</span>
      </button>

      {/* Send Keys dropdown */}
      <div className="relative" ref={keysDropdownRef}>
        <button
          onClick={() => setKeysOpen(!keysOpen)}
          disabled={viewOnly}
          className="flex items-center gap-1 px-2 py-1 text-xs text-gray-300 hover:text-white hover:bg-gray-700 rounded disabled:opacity-40 disabled:cursor-not-allowed"
          title={viewOnly ? 'Unavailable in view-only mode' : 'Send key combination'}
          aria-expanded={keysOpen}
        >
          <KeyboardIcon className="w-3.5 h-3.5" />
          <span>Send Keys</span>
          <ChevronDownIcon className="w-3 h-3" />
        </button>

        {keysOpen && (
          <div className="absolute right-0 top-full mt-1 w-56 bg-gray-800 border border-gray-600 rounded-lg shadow-xl z-50 py-1">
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
                        setSasFlash(true);
                        setTimeout(() => setSasFlash(false), 2000);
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
                  <span className="text-gray-200 font-mono">{combo.label}</span>
                  <span className="text-gray-500">{combo.description}</span>
                </button>
              ))}
          </div>
        )}
      </div>

      {/* Keyboard mode (W06): type what I see vs physical keys */}
      {keyboardModeSupport && onKeyboardModeChange && (
        <KeyboardModeControl
          mode={keyboardMode}
          support={keyboardModeSupport}
          onChange={onKeyboardModeChange}
          disabled={viewOnly}
        />
      )}

      <button
        onClick={toggleFullscreen}
        className="p-1 text-gray-400 hover:text-white hover:bg-gray-700 rounded"
        title={`${isFullscreen ? 'Exit fullscreen' : 'Fullscreen'} (${shortcutLabel('F', VIEWER_OS)})`}
      >
        {isFullscreen ? <MinimizeIcon className="w-4 h-4" /> : <MaximizeIcon className="w-4 h-4" />}
      </button>

      {/* ── Overflow menu: set-once session toggles ──────────────────────── */}
      <div className="w-px h-5 bg-gray-600" />
      <div className="relative" ref={moreDropdownRef}>
        <button
          onClick={() => setMoreOpen(!moreOpen)}
          className={`p-1 rounded ${moreOpen ? 'text-white bg-gray-700' : 'text-gray-400 hover:text-white hover:bg-gray-700'}`}
          title="More options"
          aria-haspopup="menu"
          aria-expanded={moreOpen}
        >
          <MoreIcon className="w-4 h-4" />
        </button>

        {moreOpen && (
          <div role="menu" className="absolute right-0 top-full mt-1 w-56 bg-gray-800 border border-gray-600 rounded-lg shadow-xl z-50 py-1">
            <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">Session options</div>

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
                  Remote audio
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
                Cmd↔Ctrl remap
              </span>
              {remapCmdCtrl && <CheckIcon className="w-3 h-3 text-accent-soft" />}
            </button>

            {/* Unstick keys: a release for everything the remote believes is held */}
            {onReleaseAllKeys && (
              <button
                role="menuitem"
                onClick={() => { onReleaseAllKeys(); setMoreOpen(false); }}
                title={`Use if a key or mouse button seems stuck down on the remote (${shortcutLabel('R', VIEWER_OS)})`}
                className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-left text-gray-200 hover:bg-gray-700"
              >
                <KeyboardIcon className="w-3.5 h-3.5" />
                Release stuck keys
              </button>
            )}

            {/* View-only: viewer-local guard against accidental input */}
            {onViewOnlyChange && (
              <button
                role="menuitemcheckbox"
                aria-checked={viewOnly}
                data-testid="toggle-view-only"
                onClick={() => onViewOnlyChange(!viewOnly)}
                title="Stop sending your keyboard and mouse to the remote"
                className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-xs text-left text-gray-200 hover:bg-gray-700"
              >
                <span className="flex items-center gap-2">
                  <EyeIcon className="w-3.5 h-3.5" />
                  View only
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
                  ? 'The remote device does not support blocking local input'
                  : 'Block the keyboard and mouse at the remote device while you work'}
                className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-xs text-left text-gray-200 hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
              >
                <span className="flex items-center gap-2">
                  <LockIcon className="w-3.5 h-3.5" />
                  {blockLocalInput?.pending ? 'Block remote input…' : 'Block remote input'}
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
                  Stats overlay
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
                Copy screenshot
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
                Save screenshot
              </button>
            )}

            {/* View scaling: fit to window or 100% with scrolling */}
            {onViewScalingChange && (
              <>
                <div className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">Scaling</div>
                {(['fit', 'actual'] as const).map((mode) => (
                  <button
                    key={mode}
                    role="menuitemradio"
                    aria-checked={viewScaling === mode}
                    data-testid={`view-scaling-${mode}`}
                    onClick={() => onViewScalingChange(mode)}
                    className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-xs text-left text-gray-200 hover:bg-gray-700"
                  >
                    <span>{mode === 'fit' ? 'Fit to window' : '100% (scroll)'}</span>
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
              title={transport !== 'webrtc' ? 'Remote cursor overlay requires WebRTC' : undefined}
              className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-xs text-left text-gray-200 hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
            >
              <span className="flex items-center gap-2">
                <CursorIcon className="w-3.5 h-3.5" />
                Remote cursor
              </span>
              {showRemoteCursor && transport === 'webrtc' && <CheckIcon className="w-3 h-3 text-accent-soft" />}
            </button>
          </div>
        )}
      </div>

    </div>
  );
}
